import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  ForbiddenException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AccessoryAnchorZone,
  computeModelComboHash,
  GenderSwitchMode,
  LookbookPresetDtoSchema,
  LookbookPresetStatus,
  ModelComboRenderSource,
  ModelGender,
  ModelRenderTier,
  OutfitOccasion,
  OutfitSlot,
  ResolveOutfitAction,
  ResolveOutfitSlotsResponseDtoSchema,
  StudioModelDtoSchema,
  WardrobeSubCategory,
} from '@atelier/contracts';
import { createIsolatedPgClient, type AtelierDbClient } from '@atelier/db-client';
import type { CatalogLookbookConfig } from '../config/env';
import type { CatalogDbService } from '../db/catalog-db.service';
import { ModelStylingController } from './model-styling.controller';
import { normalizePublicGlbStorageUrl } from './model-styling-prebake.helper';
import {
  DEFAULT_STUDIO_LOOK_ASSETS,
  normalizeModelStylingAssetUrl,
  repairLegacyModelStylingAssetUrls,
  seedModelStylingDefaults,
  STUDIO_MODEL_MALE_02_CODE,
  STUDIO_MODEL_MALE_CODE,
  STUDIO_MODEL_MALE_ID,
} from './model-styling-seed';
import { ModelStylingService } from './model-styling.service';

function createTestConfig(): CatalogLookbookConfig {
  return {
    serviceName: '@atelier/catalog-lookbook',
    boundedContext: 'catalog-lookbook',
    port: 4002,
    nodeEnv: 'test',
    database: {
      envVar: 'CATALOG_DATABASE_URL',
      url: 'postgresql://svc_catalog:test@127.0.0.1:5432/catalog_model_styling_test',
      configured: false,
      targetDatabase: 'catalog_model_styling_test',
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

const FORBIDDEN_COST_KEYS = new Set([
  'cost_price_vnd',
  'costPriceVnd',
  'weighted_avg_cost_vnd',
  'weightedAvgCostVnd',
  'unit_cost_snapshot_vnd',
  'unitCostSnapshotVnd',
  'supplier_id',
  'supplierId',
  'marginPct',
  'cogs',
]);

function assertNoForbiddenCostKeys(payload: unknown, pathPrefix = 'root'): void {
  if (!payload || typeof payload !== 'object') return;
  if (Array.isArray(payload)) {
    payload.forEach((item, idx) =>
      assertNoForbiddenCostKeys(item, `${pathPrefix}[${idx}]`),
    );
    return;
  }
  for (const [key, val] of Object.entries(payload as Record<string, unknown>)) {
    expect(
      FORBIDDEN_COST_KEYS.has(key),
      `Forbidden Layer-5 cost key "${key}" leaked at ${pathPrefix}.${key}`,
    ).toBe(false);
    assertNoForbiddenCostKeys(val, `${pathPrefix}.${key}`);
  }
}

describe('YaMe Men’s Model Styling Studio — DDL, Idempotent Male Seed, Resolve Slots, Multi-Category Wardrobe & Admin CRUD (Real PGlite)', () => {
  let db: AtelierDbClient;
  let dataDir: string;
  let service: ModelStylingService;
  let controller: ModelStylingController;

  const preExistingCategoryId = crypto.randomUUID();
  const preExistingCuratedProductId = crypto.randomUUID();
  const preExistingUnassignedProductId = crypto.randomUUID();

  beforeAll(async () => {
    const uniqueDbName = `catalog_ms_${crypto.randomBytes(4).toString('hex')}`;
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

    await db.exec(schemaSql);

    await db.query(
      `INSERT INTO categories (id, slug, name, description, sort_order, is_active)
       VALUES ($1::uuid, 'ao-khoac-preexisting', 'Áo Khoác Nam', 'Danh mục kiểm thử backfill', 99, TRUE)`,
      [preExistingCategoryId],
    );

    await db.query(
      `INSERT INTO products (
         id, category_id, slug, name, description, fabric_composition,
         min_price_vnd, stock_status_summary, status, is_active,
         outfit_slot, gender_affinity
       ) VALUES (
         $1::uuid, $2::uuid, 'ao-curated-manual', 'Áo Thun Nam Curated', 'Mô tả', '100% Cotton Coolmax',
         177000, 'IN_STOCK', 'PUBLISHED', TRUE,
         'TOP', 'UNISEX'
       )`,
      [preExistingCuratedProductId, preExistingCategoryId],
    );

    await db.query(
      `INSERT INTO products (
         id, category_id, slug, name, description, fabric_composition,
         gender, min_price_vnd, stock_status_summary, status, is_active,
         outfit_slot
       ) VALUES (
         $1::uuid, $2::uuid, 'ao-khoac-trench-unassigned', 'Áo Khoác Trench Nam Test', 'Mô tả', '100% Cotton Gabardine',
         'UNISEX', 497000, 'IN_STOCK', 'PUBLISHED', TRUE,
         NULL
       )`,
      [preExistingUnassignedProductId, preExistingCategoryId],
    );

    const vId = crypto.randomUUID();
    await db.query(
      `INSERT INTO product_variants (id, product_id, color_name, color_family, color_hex, lookbook_main_url)
       VALUES ($1::uuid, $2::uuid, 'Be Cát', 'Kem', '#C9B596', '/studio-looks/items/trench-test.jpg')`,
      [vId, preExistingUnassignedProductId],
    );
    await db.query(
      `INSERT INTO skus (id, variant_id, sku_code, size_code, base_price_vnd, cost_price_vnd, in_stock, is_active)
       VALUES ($1::uuid, $2::uuid, 'AT-TRENCH-TEST-M', 'M', 497000, 185000, TRUE, TRUE)`,
      [crypto.randomUUID(), vId],
    );

    // Run schema.sql + seedModelStylingDefaults TWICE to verify 100% idempotency
    await db.exec(schemaSql);
    await seedModelStylingDefaults(db);
    const secondSeed = await seedModelStylingDefaults(db);
    expect(secondSeed.fallbackProductsInserted).toBe(0);

    const mockDbService = {
      getClient: async () => db,
    } as unknown as CatalogDbService;

    service = new ModelStylingService(mockDbService);
    controller = new ModelStylingController(createTestConfig(), service);
  }, 90_000);

  afterAll(async () => {
    await db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('DoD 1 — DDL backfill preserves curated products, fills NULL outfit_slot, and seeds Male-only ATELIER_MALE_01 & ATELIER_MALE_02 + 4 PUBLISHED Men’s presets with 0 cost leakage', async () => {
    const backfilledRes = await db.query<{
      id: string;
      outfit_slot: string;
      gender_affinity: string;
      fabric_composition_vi: string | null;
    }>(
      `SELECT id, outfit_slot, gender_affinity, fabric_composition_vi
       FROM products
       WHERE id IN ($1::uuid, $2::uuid)`,
      [preExistingCuratedProductId, preExistingUnassignedProductId],
    );
    const curatedRow = backfilledRes.rows.find(
      (r) => r.id === preExistingCuratedProductId,
    );
    const backfilledRow = backfilledRes.rows.find(
      (r) => r.id === preExistingUnassignedProductId,
    );
    expect(curatedRow?.outfit_slot).toBe('TOP');
    expect(curatedRow?.gender_affinity).toBe('UNISEX');
    expect(backfilledRow?.outfit_slot).toBe('OUTERWEAR');
    expect(backfilledRow?.gender_affinity).toBe('UNISEX');
    expect(backfilledRow?.fabric_composition_vi).toContain('Cotton Gabardine');

    const bootstrapRes = await controller.getBootstrap({}, {});
    expect(bootstrapRes.success).toBe(true);
    const bootstrap = bootstrapRes.data!;
    assertNoForbiddenCostKeys(bootstrap, 'bootstrap');

    expect(bootstrap.studioModels).toHaveLength(1);
    expect(bootstrap.studioModels.every((m) => m.gender === ModelGender.MALE)).toBe(true);
    const maleModel01 = bootstrap.studioModels.find(
      (m) => m.code === STUDIO_MODEL_MALE_CODE,
    )!;
    expect(maleModel01.id).toBe(STUDIO_MODEL_MALE_ID);
    expect(maleModel01.isDefault).toBe(true);
    expect(maleModel01.isActive).toBe(true);
    expect(maleModel01.statsLabelVi).toBe('NGƯỜI MẪU NAM · 178 CM · 70 KG');
    expect(maleModel01.baseFrontImageUrl).toBe(DEFAULT_STUDIO_LOOK_ASSETS.maleFront);
    expect(maleModel01.baseBackImageUrl).toBe(DEFAULT_STUDIO_LOOK_ASSETS.maleBack);
    expect(maleModel01.defaultCompanionTopId).toBeTruthy();
    expect(maleModel01.defaultCompanionBottomId).toBeTruthy();
    expect(StudioModelDtoSchema.safeParse(maleModel01).success).toBe(true);

    const adminModels = (
      await controller.listAdminModels({ 'x-internal-secret': 'test-internal-secret' })
    ).data!;
    const maleModel02 = adminModels.studioModels.find(
      (m) => m.code === STUDIO_MODEL_MALE_02_CODE,
    )!;
    expect(maleModel02.isActive).toBe(false);
    expect(maleModel02.isDefault).toBe(false);
    expect(maleModel02.statsLabelVi).toBe('NGƯỜI MẪU NAM · 173 CM · 65 KG');
    expect(StudioModelDtoSchema.safeParse(maleModel02).success).toBe(true);

    expect(bootstrap.presets.length).toBeGreaterThanOrEqual(4);
    for (const preset of bootstrap.presets) {
      expect(preset.status).toBe(LookbookPresetStatus.PUBLISHED);
      expect(preset.modelGender).toBe(ModelGender.MALE);
      expect(preset.studioModelId).toBe(STUDIO_MODEL_MALE_ID);
      expect(preset.resolvedProducts.length).toBeGreaterThan(0);
      expect(LookbookPresetDtoSchema.safeParse(preset).success).toBe(true);
    }
  });

  it('resolve-slots — hits pre-baked Men’s preset combo with hotspots, preserves cacheHit & comboHash on ACCESSORY swap, and keeps active Male model', async () => {
    const bootstrap = (await controller.getBootstrap({}, {})).data!;
    const maleModel = bootstrap.studioModels.find(
      (m) => m.code === STUDIO_MODEL_MALE_CODE,
    )!;
    const congSoPreset = bootstrap.presets.find(
      (p) => p.occasion === OutfitOccasion.CONG_SO,
    )!;

    const applyRes = (
      await controller.resolveSlots(
        {
          action: ResolveOutfitAction.APPLY_PRESET,
          activeStudioModelId: maleModel.id,
          genderSwitchMode: GenderSwitchMode.AUTO,
          presetId: congSoPreset.id,
        },
        {},
      )
    ).data!;

    assertNoForbiddenCostKeys(applyRes, 'applyPreset');
    expect(ResolveOutfitSlotsResponseDtoSchema.safeParse(applyRes).success).toBe(true);
    expect(applyRes.applied).toBe(true);
    expect(applyRes.cacheHit).toBe(true);
    expect(applyRes.activeModelGender).toBe(ModelGender.MALE);
    expect(applyRes.comboHash).toBe(congSoPreset.comboHash);

    const backpackRow = await db.query<{ id: string }>(
      `SELECT id FROM products WHERE slug = 'balo-laptop-nam-chong-tham-156' LIMIT 1`,
    );
    const backpackId = backpackRow.rows[0]!.id;

    const swapAccRes = (
      await controller.resolveSlots(
        {
          action: ResolveOutfitAction.SELECT_GARMENT,
          activeStudioModelId: maleModel.id,
          genderSwitchMode: GenderSwitchMode.AUTO,
          currentSlots: applyRes.slots,
          targetSlot: OutfitSlot.ACCESSORY,
          targetProductId: backpackId,
        },
        {},
      )
    ).data!;

    assertNoForbiddenCostKeys(swapAccRes, 'swapAccessory');
    expect(swapAccRes.applied).toBe(true);
    expect(swapAccRes.comboHash).toBe(applyRes.comboHash);
    expect(swapAccRes.cacheHit).toBe(true);
    expect(swapAccRes.slots.accessoryProductId).toBe(backpackId);
  });

  it('wardrobe-candidates — computes isInstantPrebaked accurately and filters across YaMe Men’s subCategories (SHOES_SANDALS, PERFUME, BACKPACKS_BAGS, WALLETS_BELTS, CAPS_SOCKS_BOXERS)', async () => {
    const bootstrap = (await controller.getBootstrap({}, {})).data!;
    const maleModel = bootstrap.studioModels.find(
      (m) => m.code === STUDIO_MODEL_MALE_CODE,
    )!;
    const congSoPreset = bootstrap.presets.find(
      (p) => p.occasion === OutfitOccasion.CONG_SO,
    )!;
    expect(congSoPreset.slots.outerwearProductId ?? null).toBeNull();
    expect(maleModel.defaultCompanionTopId).toBe(congSoPreset.slots.topProductId);
    expect(maleModel.defaultCompanionBottomId).toBe(congSoPreset.slots.bottomProductId);

    const guestTopCandidates = (
      await controller.getWardrobeCandidates(
        {
          slot: OutfitSlot.TOP,
          page: '1',
          limit: '20',
        },
        {},
      )
    ).data!;
    assertNoForbiddenCostKeys(guestTopCandidates, 'guestTopCandidates');
    const prebakedShirt = guestTopCandidates.items.find(
      (i) => i.productId === congSoPreset.slots.topProductId,
    );
    expect(prebakedShirt?.isInstantPrebaked).toBe(true);

    const tiecToiPreset = bootstrap.presets.find(
      (p) => p.occasion === OutfitOccasion.TIEC_TOI,
    )!;

    const outerwearCandidates = (
      await controller.getWardrobeCandidates(
        {
          slot: OutfitSlot.OUTERWEAR,
          activeStudioModelId: maleModel.id,
          genderSwitchMode: GenderSwitchMode.AUTO,
          topProductId: tiecToiPreset.slots.topProductId!,
          bottomProductId: tiecToiPreset.slots.bottomProductId!,
          page: '1',
          limit: '20',
        },
        {},
      )
    ).data!;

    assertNoForbiddenCostKeys(outerwearCandidates, 'wardrobeCandidates');
    const prebakedBlazer = outerwearCandidates.items.find(
      (i) => i.productId === tiecToiPreset.slots.outerwearProductId,
    );
    const uncachedTrench = outerwearCandidates.items.find(
      (i) => i.productId === preExistingUnassignedProductId,
    );
    expect(prebakedBlazer?.isInstantPrebaked).toBe(true);
    expect(uncachedTrench?.isInstantPrebaked).toBe(false);

    // Bare guest OUTERWEAR query (no topProductId / bottomProductId) resolves defaultCompanionTopId + defaultCompanionBottomId comboHash
    const blazerDefaultCompanionHash = computeModelComboHash({
      studioModelId: maleModel.id,
      topProductId: maleModel.defaultCompanionTopId!,
      bottomProductId: maleModel.defaultCompanionBottomId!,
      outerwearProductId: tiecToiPreset.slots.outerwearProductId!,
    });
    await controller.upsertRenderedCombo(
      {
        studioModelId: maleModel.id,
        topProductId: maleModel.defaultCompanionTopId!,
        bottomProductId: maleModel.defaultCompanionBottomId!,
        outerwearProductId: tiecToiPreset.slots.outerwearProductId!,
        frontImageUrl: `/v1/media/public/atelier-assets/model-combos/${STUDIO_MODEL_MALE_CODE}/${blazerDefaultCompanionHash}.webp`,
        renderSource: ModelComboRenderSource.ADMIN_PREBAKE,
      },
      { 'x-internal-secret': 'test-internal-secret' },
    );

    const bareOuterwearCandidates = (
      await controller.getWardrobeCandidates(
        {
          slot: OutfitSlot.OUTERWEAR,
          page: '1',
          limit: '20',
        },
        {},
      )
    ).data!;
    assertNoForbiddenCostKeys(bareOuterwearCandidates, 'bareOuterwearCandidates');
    expect(
      bareOuterwearCandidates.items.find(
        (i) => i.productId === tiecToiPreset.slots.outerwearProductId,
      )?.isInstantPrebaked,
    ).toBe(true);
    expect(
      bareOuterwearCandidates.items.find(
        (i) => i.productId === preExistingUnassignedProductId,
      )?.isInstantPrebaked,
    ).toBe(false);

    // Seed Men's Perfume + Wallet + Boxer rows to verify YaMe 3-pillar accessory subCategory filters
    const perfumeId = crypto.randomUUID();
    const walletId = crypto.randomUUID();
    const boxerId = crypto.randomUUID();
    for (const [id, slug, name] of [
      [perfumeId, 'nuoc-hoa-nam-edp-no01-test', 'Nước Hoa Nam EDP No.01 Woody'],
      [walletId, 'vi-da-nam-rfid-test', 'Ví Da Bò Nam RFID Bifold'],
      [boxerId, 'quan-lot-nam-boxer-test', 'Combo 3 Quần Lót Nam Boxer Modal'],
    ] as const) {
      await db.query(
        `INSERT INTO products (
           id, category_id, slug, name, description, fabric_composition,
           gender, outfit_slot, gender_affinity, min_price_vnd,
           stock_status_summary, status, is_active
         ) VALUES (
           $1::uuid, $2::uuid, $3, $4, 'Mô tả', 'YaMe Men',
           'MEN', 'ACCESSORY', 'MALE', 197000,
           'IN_STOCK', 'PUBLISHED', TRUE
         )`,
        [id, preExistingCategoryId, slug, name],
      );
    }

    const shoesRes = (
      await controller.getWardrobeCandidates({ subCategory: WardrobeSubCategory.SHOES_SANDALS }, {})
    ).data!;
    expect(shoesRes.items.some((i) => i.slug === 'giay-sneaker-nam-da-minimal')).toBe(true);

    const perfumeRes = (
      await controller.getWardrobeCandidates({ subCategory: WardrobeSubCategory.PERFUME }, {})
    ).data!;
    expect(perfumeRes.items.some((i) => i.productId === perfumeId)).toBe(true);

    const bagsRes = (
      await controller.getWardrobeCandidates({ subCategory: WardrobeSubCategory.BACKPACKS_BAGS }, {})
    ).data!;
    expect(bagsRes.items.some((i) => i.slug === 'balo-laptop-nam-chong-tham-156')).toBe(true);

    const walletsBeltsRes = (
      await controller.getWardrobeCandidates({ subCategory: WardrobeSubCategory.WALLETS_BELTS }, {})
    ).data!;
    expect(walletsBeltsRes.items.some((i) => i.productId === walletId)).toBe(true);
    expect(walletsBeltsRes.items.some((i) => i.slug === 'that-lung-da-khoa-dong')).toBe(true);

    const capsSocksBoxersRes = (
      await controller.getWardrobeCandidates({ subCategory: WardrobeSubCategory.CAPS_SOCKS_BOXERS }, {})
    ).data!;
    expect(capsSocksBoxersRes.items.some((i) => i.productId === boxerId)).toBe(true);
  });

  it('Tier 2 CACHE MISS -> render-context -> upsert-rendered -> Tier 1 CACHE HIT, Admin CRUD, Publish Gate, Media Lock & Asset Repair', async () => {
    const authHeaders = { 'x-internal-secret': 'test-internal-secret' };
    await expect(
      controller.listAdminModels({ 'x-internal-secret': 'wrong-secret' }),
    ).rejects.toThrow(ForbiddenException);

    const bootstrap = (await controller.getBootstrap({}, {})).data!;
    const maleModel = bootstrap.studioModels.find(
      (m) => m.code === STUDIO_MODEL_MALE_CODE,
    )!;
    const congSoPreset = bootstrap.presets.find(
      (p) => p.occasion === OutfitOccasion.CONG_SO,
    )!;
    const maleTopId = congSoPreset.slots.topProductId!;
    const maleBottomId = congSoPreset.slots.bottomProductId!;
    const beltRow = await db.query<{ id: string }>(
      `SELECT id FROM products WHERE slug = 'that-lung-da-khoa-dong' LIMIT 1`,
    );
    const beltId = beltRow.rows[0]!.id;

    // Attach real MinIO cutout + hand mask for Tier-3 overlay & media-lock verification
    const realHandMaskUrl =
      'http://127.0.0.1:9000/atelier-assets/studio-assets/foreground_hand_mask/male-01-hand.png';
    const realBeltCutoutUrl =
      'http://127.0.0.1:9000/atelier-assets/studio-assets/accessory_cutout/belt-male-cutout.png';
    await controller.updateAdminModel(
      maleModel.id,
      { foregroundHandMaskUrl: realHandMaskUrl },
      authHeaders,
    );
    await controller.updateProductStylingMeta(
      beltId,
      {
        accessoryCutoutUrl: realBeltCutoutUrl,
        fabricCloseupUrl:
          'http://127.0.0.1:9000/atelier-assets/studio-assets/fabric_closeup/leather-grain-macro.webp',
        physicalWidthCm: 3.4,
      },
      authHeaders,
    );

    // Reject private bucket URL with 422
    await expect(
      controller.updateProductStylingMeta(
        beltId,
        {
          accessoryCutoutUrl:
            'http://127.0.0.1:9000/atelier-private-tryon/user-secret/photo.png',
        },
        authHeaders,
      ),
    ).rejects.toThrow(UnprocessableEntityException);

    // Tier 2 CACHE MISS on uncached combination
    const expectedMissHash = computeModelComboHash({
      studioModelId: maleModel.id,
      topProductId: maleTopId,
      bottomProductId: maleBottomId,
      outerwearProductId: preExistingUnassignedProductId,
    });
    const missRes = (
      await controller.resolveSlots(
        {
          action: ResolveOutfitAction.SELECT_GARMENT,
          activeStudioModelId: maleModel.id,
          genderSwitchMode: GenderSwitchMode.AUTO,
          currentSlots: {
            topProductId: maleTopId,
            bottomProductId: maleBottomId,
            accessoryProductId: beltId,
          },
          targetSlot: OutfitSlot.OUTERWEAR,
          targetProductId: preExistingUnassignedProductId,
        },
        {},
      )
    ).data!;
    expect(missRes.cacheHit).toBe(false);
    expect(missRes.renderTier).toBe(ModelRenderTier.TIER2_ONDEMAND_AI);
    expect(missRes.comboHash).toBe(expectedMissHash);
    expect(missRes.accessoryOverlay?.anchorZone).toBe(AccessoryAnchorZone.WAIST);

    // Render context + upsert rendered combo
    const ctxRes = (
      await controller.getRenderContext(
        {
          studioModelId: maleModel.id,
          topProductId: maleTopId,
          bottomProductId: maleBottomId,
          outerwearProductId: preExistingUnassignedProductId,
          accessoryProductId: beltId,
        },
        authHeaders,
      )
    ).data!;
    expect(ctxRes.comboHash).toBe(expectedMissHash);
    expect(ctxRes.studioModel.code).toBe(STUDIO_MODEL_MALE_CODE);

    const renderedUrl = `http://127.0.0.1:9000/atelier-assets/model-combos/${STUDIO_MODEL_MALE_CODE}/${expectedMissHash}.webp`;
    const upsertRes = (
      await controller.upsertRenderedCombo(
        {
          studioModelId: maleModel.id,
          topProductId: maleTopId,
          bottomProductId: maleBottomId,
          outerwearProductId: preExistingUnassignedProductId,
          frontImageUrl: renderedUrl,
          renderSource: ModelComboRenderSource.USER_ONDEMAND_CACHE,
        },
        authHeaders,
      )
    ).data!;
    expect(upsertRes.combo.comboHash).toBe(expectedMissHash);

    // Immediate Tier 1 CACHE HIT
    const hitAfterUpsert = (
      await controller.resolveSlots(
        {
          action: ResolveOutfitAction.SELECT_GARMENT,
          activeStudioModelId: maleModel.id,
          genderSwitchMode: GenderSwitchMode.AUTO,
          currentSlots: { topProductId: maleTopId, bottomProductId: maleBottomId },
          targetSlot: OutfitSlot.OUTERWEAR,
          targetProductId: preExistingUnassignedProductId,
        },
        {},
      )
    ).data!;
    expect(hitAfterUpsert.cacheHit).toBe(true);
    expect(hitAfterUpsert.renderTier).toBe(ModelRenderTier.TIER1_PREBAKED_CACHE);

    // Media lock check on active Male studio model & fabric closeup
    const modelLockRes = (
      await controller.checkMediaLock(
        { publicUrl: DEFAULT_STUDIO_LOOK_ASSETS.maleFront },
        authHeaders,
      )
    ).data!;
    expect(modelLockRes.locked).toBe(true);

    const fabricLockRes = (
      await controller.checkMediaLock(
        { objectKey: 'studio-assets/fabric_closeup/leather-grain-macro.webp' },
        authHeaders,
      )
    ).data!;
    expect(fabricLockRes.locked).toBe(true);

    // Asset URL normalizer & legacy repair
    expect(
      normalizeModelStylingAssetUrl('/assets/models/male-back.png', {
        kind: 'model_back',
        gender: ModelGender.MALE,
      }),
    ).toBe('/studio-looks/model-male-back.webp');
    expect(
      normalizeModelStylingAssetUrl('/studio-looks/presets/cong-so-nam-front.jpg', {
        kind: 'preset_thumb',
        gender: ModelGender.MALE,
        occasion: OutfitOccasion.CONG_SO,
      }),
    ).toBe('/studio-looks/preset-cong-so-ceo-thumb.webp');

    await db.query(
      `UPDATE studio_models
       SET base_front_image_url = '/studio-looks/base-model-male-front.jpg'
       WHERE code = $1`,
      [STUDIO_MODEL_MALE_CODE],
    );
    const repairedCount = await repairLegacyModelStylingAssetUrls(db);
    expect(repairedCount).toBeGreaterThanOrEqual(1);
    expect(await repairLegacyModelStylingAssetUrls(db)).toBe(0);
  });

  it('skips boot auto-seed in onModuleInit when studio_models already has rows (preserving Admin edits) unless MODEL_STYLING_FORCE_SEED_ON_BOOT=true', async () => {
    await db.query(
      `UPDATE studio_models SET display_name_vi = 'Người Mẫu Đã Chỉnh Sửa Admin' WHERE code = $1`,
      [STUDIO_MODEL_MALE_CODE],
    );

    delete process.env.MODEL_STYLING_FORCE_SEED_ON_BOOT;
    await service.onModuleInit();

    const preservedRes = await db.query<{ display_name_vi: string }>(
      `SELECT display_name_vi FROM studio_models WHERE code = $1`,
      [STUDIO_MODEL_MALE_CODE],
    );
    expect(preservedRes.rows[0]?.display_name_vi).toBe('Người Mẫu Đã Chỉnh Sửa Admin');

    process.env.MODEL_STYLING_FORCE_SEED_ON_BOOT = 'true';
    try {
      await service.onModuleInit();
    } finally {
      delete process.env.MODEL_STYLING_FORCE_SEED_ON_BOOT;
    }

    const reseededRes = await db.query<{ display_name_vi: string }>(
      `SELECT display_name_vi FROM studio_models WHERE code = $1`,
      [STUDIO_MODEL_MALE_CODE],
    );
    expect(reseededRes.rows[0]?.display_name_vi).not.toBe('Người Mẫu Đã Chỉnh Sửa Admin');
  });

  it('preserves pre-baked / on-demand RGBA combo & preset URLs across seedModelStylingDefaults + repairLegacyModelStylingAssetUrls re-runs and unifies all 4 default presets on ATELIER_MALE_01', async () => {
    const authHeaders = { 'x-internal-secret': 'test-internal-secret' };
    const sampleHash = '0123456789abcdef0123456789abcdef';
    const validComboUrls = [
      `/v1/media/public/atelier-assets/model-combos/${STUDIO_MODEL_MALE_CODE}/${sampleHash}.webp`,
      `/bff/v1/media/public/atelier-assets/model-combos/${STUDIO_MODEL_MALE_CODE}/${sampleHash}.webp`,
      `/storage/atelier-assets/model-combos/${STUDIO_MODEL_MALE_CODE}/${sampleHash}.webp`,
      `/atelier-assets/model-combos/${STUDIO_MODEL_MALE_CODE}/${sampleHash}.webp`,
      `http://127.0.0.1:4003/v1/media/public/atelier-assets/model-combos/${STUDIO_MODEL_MALE_CODE}/${sampleHash}.webp`,
      `http://127.0.0.1:9000/atelier-assets/model-combos/${STUDIO_MODEL_MALE_CODE}/${sampleHash}.webp`,
    ];

    for (const url of validComboUrls) {
      expect(
        normalizeModelStylingAssetUrl(url, {
          kind: 'combo_front',
          gender: ModelGender.MALE,
          occasion: OutfitOccasion.CONG_SO,
        }),
      ).toBe(url);
      expect(
        normalizeModelStylingAssetUrl(url, {
          kind: 'preset_front',
          gender: ModelGender.MALE,
          occasion: OutfitOccasion.CONG_SO,
        }),
      ).toBe(url);
      expect(
        normalizeModelStylingAssetUrl(url, {
          kind: 'preset_thumb',
          gender: ModelGender.MALE,
          occasion: OutfitOccasion.CONG_SO,
        }),
      ).toBe(url);
    }

    expect(
      normalizeModelStylingAssetUrl(
        '/v1/media/public/atelier-private-tryon/secret.webp',
        { kind: 'combo_front', gender: ModelGender.MALE, occasion: OutfitOccasion.CONG_SO },
      ),
    ).toBe(DEFAULT_STUDIO_LOOK_ASSETS.presetCongSo);

    const presetsBefore = (await controller.getBootstrap({}, {})).data!.presets;
    const defaultCodes = [
      'PRESET_CONG_SO_NAM_01',
      'PRESET_DAO_PHO_NAM_01',
      'PRESET_TIEC_TOI_NAM_01',
      'PRESET_RESORT_NAM_01',
    ];
    for (const code of defaultCodes) {
      const found = presetsBefore.find((p) => p.presetCode === code)!;
      expect(found).toBeDefined();
      expect(found.studioModelId).toBe(STUDIO_MODEL_MALE_ID);
    }

    const congSoPreset = presetsBefore.find(
      (p) => p.presetCode === 'PRESET_CONG_SO_NAM_01',
    )!;
    const daoPhoPreset = presetsBefore.find(
      (p) => p.presetCode === 'PRESET_DAO_PHO_NAM_01',
    )!;

    const congSoRgbaUrl = `/v1/media/public/atelier-assets/model-combos/${STUDIO_MODEL_MALE_CODE}/${congSoPreset.comboHash}.webp`;
    await controller.upsertRenderedCombo(
      {
        studioModelId: STUDIO_MODEL_MALE_ID,
        topProductId: congSoPreset.slots.topProductId ?? null,
        bottomProductId: congSoPreset.slots.bottomProductId ?? null,
        outerwearProductId: congSoPreset.slots.outerwearProductId ?? null,
        frontImageUrl: congSoRgbaUrl,
        renderSource: ModelComboRenderSource.ADMIN_PREBAKE,
      },
      authHeaders,
    );

    const daoPhoRgbaUrl = `/storage/atelier-assets/model-combos/${STUDIO_MODEL_MALE_CODE}/${daoPhoPreset.comboHash}.webp`;
    await db.query(
      `UPDATE model_outfit_combos
       SET front_image_url = $1,
           render_source = 'USER_ONDEMAND_CACHE'
       WHERE combo_hash = $2`,
      [daoPhoRgbaUrl, daoPhoPreset.comboHash],
    );
    await db.query(
      `UPDATE lookbook_presets
       SET front_image_url = $1
       WHERE preset_code = 'PRESET_DAO_PHO_NAM_01'`,
      [DEFAULT_STUDIO_LOOK_ASSETS.presetDaoPho],
    );

    // Run seed pass #2 + repairLegacyModelStylingAssetUrls pass #2
    await seedModelStylingDefaults(db);
    await repairLegacyModelStylingAssetUrls(db);

    const combosAfter = await db.query<{
      combo_hash: string;
      front_image_url: string;
      render_source: string;
    }>(
      `SELECT combo_hash, front_image_url, render_source
       FROM model_outfit_combos
       WHERE combo_hash IN ($1, $2)`,
      [congSoPreset.comboHash, daoPhoPreset.comboHash],
    );
    const congSoComboRow = combosAfter.rows.find(
      (r) => r.combo_hash === congSoPreset.comboHash,
    )!;
    const daoPhoComboRow = combosAfter.rows.find(
      (r) => r.combo_hash === daoPhoPreset.comboHash,
    )!;

    expect(congSoComboRow.front_image_url).toBe(congSoRgbaUrl);
    expect(congSoComboRow.render_source).toBe(ModelComboRenderSource.ADMIN_PREBAKE);
    expect(daoPhoComboRow.front_image_url).toBe(daoPhoRgbaUrl);
    expect(daoPhoComboRow.render_source).toBe(
      ModelComboRenderSource.USER_ONDEMAND_CACHE,
    );

    const bootstrapAfter = (await controller.getBootstrap({}, {})).data!;
    const congSoAfter = bootstrapAfter.presets.find(
      (p) => p.presetCode === 'PRESET_CONG_SO_NAM_01',
    )!;
    const daoPhoAfter = bootstrapAfter.presets.find(
      (p) => p.presetCode === 'PRESET_DAO_PHO_NAM_01',
    )!;

    expect(congSoAfter.frontImageUrl).toBe(congSoRgbaUrl);
    expect(congSoAfter.heroImageUrl).toBe(congSoRgbaUrl);
    expect(daoPhoAfter.frontImageUrl).toBe(daoPhoRgbaUrl);
    expect(daoPhoAfter.heroImageUrl).toBe(daoPhoRgbaUrl);
  });

  it('supports simultaneous 7-slot stageOverlays (SOCKS z=8 -> FOOTWEAR z=9 -> ACCESSORY z=11 -> HEADWEAR z=12), hides SOCKS under long trousers vs shows on shorts, and separates COMPANION cleanly', async () => {
    const capId = crypto.randomUUID();
    const socksId = crypto.randomUUID();
    const sneakerId = crypto.randomUUID();
    const toteId = crypto.randomUUID();
    const companionPerfumeId = crypto.randomUUID();
    const shortsId = crypto.randomUUID();

    for (const [id, slug, name, slot, cutoutUrl, widthCm] of [
      [
        capId,
        'non-luoi-trai-nam-phase2a',
        'Nón Lưỡi Trai Nam Thêu Logo',
        OutfitSlot.HEADWEAR,
        '/v1/media/public/atelier-assets/studio-alpha/accessory_cutout/cap-male.png',
        21,
      ],
      [
        socksId,
        'tat-co-cao-nam-phase2a',
        'Tất Cổ Cao Nam Cotton Kháng Khuẩn',
        OutfitSlot.SOCKS,
        '/v1/media/public/atelier-assets/studio-alpha/accessory_cutout/socks-pair.png',
        31,
      ],
      [
        sneakerId,
        'giay-sneaker-da-trang-phase2a',
        'Giày Sneaker Nam Da Trắng Tối Giản',
        OutfitSlot.FOOTWEAR,
        '/v1/media/public/atelier-assets/studio-alpha/accessory_cutout/sneaker-pair.png',
        33.4,
      ],
      [
        toteId,
        'tui-tote-canvas-nam-phase2a',
        'Túi Tote Canvas Nam Dày 16oz',
        OutfitSlot.ACCESSORY,
        '/v1/media/public/atelier-assets/studio-alpha/accessory_cutout/tote-canvas.png',
        35,
      ],
      [
        companionPerfumeId,
        'nuoc-hoa-edp-companion-phase2a',
        'Nước Hoa Nam EDP Cedarwood 50ml',
        OutfitSlot.COMPANION,
        null,
        null,
      ],
      [
        shortsId,
        'quan-short-nam-kaki-phase2a',
        'Quần Short Nam Kaki Co Giãn Ngang Gối',
        OutfitSlot.BOTTOM,
        null,
        null,
      ],
    ] as const) {
      await db.query(
        `INSERT INTO products (
           id, category_id, slug, name, description, fabric_composition,
           gender, outfit_slot, gender_affinity, min_price_vnd,
           stock_status_summary, status, is_active, accessory_cutout_url, physical_width_cm
         ) VALUES (
           $1::uuid, $2::uuid, $3, $4, 'Mô tả', 'YaMe Men',
           'MEN', $5, 'MALE', 247000,
           'IN_STOCK', 'PUBLISHED', TRUE, $6, $7
         )`,
        [id, preExistingCategoryId, slug, name, slot, cutoutUrl, widthCm],
      );
    }

    const bootstrap = (await controller.getBootstrap({}, {})).data!;
    const congSoPreset = bootstrap.presets.find(
      (p) => p.presetCode === 'PRESET_CONG_SO_NAM_01',
    )!;
    const baseComboHash = congSoPreset.comboHash;

    // 1. Long trousers + HEADWEAR + SOCKS + FOOTWEAR + ACCESSORY + COMPANION
    const fullLongRes = (
      await controller.resolveSlots(
        {
          action: ResolveOutfitAction.SELECT_GARMENT,
          activeStudioModelId: STUDIO_MODEL_MALE_ID,
          genderSwitchMode: GenderSwitchMode.AUTO,
          currentSlots: {
            topProductId: congSoPreset.slots.topProductId,
            bottomProductId: congSoPreset.slots.bottomProductId,
            headwearProductId: capId,
            socksProductId: socksId,
            footwearProductId: sneakerId,
            accessoryProductId: toteId,
          },
          targetSlot: OutfitSlot.COMPANION,
          targetProductId: companionPerfumeId,
        },
        {},
      )
    ).data!;

    assertNoForbiddenCostKeys(fullLongRes, 'fullLongRes');
    expect(ResolveOutfitSlotsResponseDtoSchema.safeParse(fullLongRes).success).toBe(true);
    expect(fullLongRes.comboHash).toBe(baseComboHash);
    expect(fullLongRes.slots.headwearProductId).toBe(capId);
    expect(fullLongRes.slots.socksProductId).toBe(socksId);
    expect(fullLongRes.slots.footwearProductId).toBe(sneakerId);
    expect(fullLongRes.slots.accessoryProductId).toBe(toteId);
    expect(fullLongRes.slots.companionProductId).toBe(companionPerfumeId);

    expect(fullLongRes.stageOverlays.map((o) => [o.slot, o.zIndex, o.anchorZone])).toEqual([
      [OutfitSlot.SOCKS, 8, AccessoryAnchorZone.ANKLE_SOCKS],
      [OutfitSlot.FOOTWEAR, 9, AccessoryAnchorZone.FEET],
      [OutfitSlot.ACCESSORY, 11, AccessoryAnchorZone.HAND_GRIP],
      [OutfitSlot.HEADWEAR, 12, AccessoryAnchorZone.HEAD_CAP],
    ]);

    const socksUnderLong = fullLongRes.stageOverlays.find((o) => o.slot === OutfitSlot.SOCKS)!;
    expect(socksUnderLong.hiddenByLongBottom).toBe(true);
    expect(socksUnderLong.statusNoteVi).toBe('Đang mang bên dưới gấu quần dài');
    expect(fullLongRes.hotspots.some((h) => h.slot === OutfitSlot.SOCKS)).toBe(false);
    expect(fullLongRes.hotspots.some((h) => h.slot === OutfitSlot.COMPANION)).toBe(false);
    expect(fullLongRes.hotspots.some((h) => h.slot === OutfitSlot.HEADWEAR)).toBe(true);
    expect(fullLongRes.hotspots.some((h) => h.slot === OutfitSlot.FOOTWEAR)).toBe(true);
    expect(fullLongRes.accessoryOverlay?.slot).toBe(OutfitSlot.ACCESSORY);

    const companionResolved = fullLongRes.resolvedProducts.find(
      (p) => p.productId === companionPerfumeId,
    )!;
    expect(companionResolved.isCompanionOnly).toBe(true);
    expect(companionResolved.isInstantPrebaked).toBe(true);

    // 2. Swap BOTTOM to Quần Short -> SOCKS becomes visible on bare calves!
    const fullShortRes = (
      await controller.resolveSlots(
        {
          action: ResolveOutfitAction.SELECT_GARMENT,
          activeStudioModelId: STUDIO_MODEL_MALE_ID,
          genderSwitchMode: GenderSwitchMode.AUTO,
          currentSlots: fullLongRes.slots,
          targetSlot: OutfitSlot.BOTTOM,
          targetProductId: shortsId,
        },
        {},
      )
    ).data!;

    const socksWithShorts = fullShortRes.stageOverlays.find((o) => o.slot === OutfitSlot.SOCKS)!;
    expect(socksWithShorts.hiddenByLongBottom).toBe(false);
    expect(socksWithShorts.statusNoteVi).toBeNull();
    expect(fullShortRes.hotspots.some((h) => h.slot === OutfitSlot.SOCKS)).toBe(true);

    // 3. Wardrobe candidates mark cutout-backed HEADWEAR/SOCKS/FOOTWEAR/ACCESSORY & COMPANION as isInstantPrebaked: true
    for (const [slot, expectedId, expectCompanion] of [
      [OutfitSlot.HEADWEAR, capId, false],
      [OutfitSlot.SOCKS, socksId, false],
      [OutfitSlot.FOOTWEAR, sneakerId, false],
      [OutfitSlot.COMPANION, companionPerfumeId, true],
    ] as const) {
      const candRes = (
        await controller.getWardrobeCandidates({ slot, page: '1', limit: '20' }, {})
      ).data!;
      const item = candRes.items.find((i) => i.productId === expectedId)!;
      expect(item.isInstantPrebaked).toBe(true);
      expect(item.isCompanionOnly).toBe(expectCompanion);
    }
  });

  it('prioritizes multi-color variant matching tryon_flat_asset_url (Bug #2) and calibrates WAIST belt (49.8%, 39.7%, 22.6%) + hiddenByOuterwear (Bug #3)', async () => {
    const multiColorShirtId = crypto.randomUUID();
    const blueStripeVariantId = '11111111-1111-4111-8111-000000000001';
    const whitePorcelainVariantId = 'ffffffff-ffff-4fff-8fff-000000000002';

    await db.query(
      `INSERT INTO products (
         id, category_id, slug, name, description, fabric_composition,
         gender, outfit_slot, gender_affinity, min_price_vnd,
         stock_status_summary, status, is_active, tryon_flat_asset_url
       ) VALUES (
         $1::uuid, $2::uuid, 'so-mi-da-mau-bug2-test', 'Áo Sơ Mi Nam Đa Màu Bug 2', 'Mô tả', 'Cotton',
         'MEN', 'TOP', 'MALE', 297000,
         'IN_STOCK', 'PUBLISHED', TRUE,
         'http://127.0.0.1:9000/atelier-public/seed/so-mi-da-mau-flat-preview.webp'
       )`,
      [multiColorShirtId, preExistingCategoryId],
    );

    await db.query(
      `INSERT INTO product_variants (id, product_id, color_name, color_family, color_hex, lookbook_main_url, tryon_flat_preview_url)
       VALUES
         ($1::uuid, $3::uuid, 'Xanh Dương Nhạt Sọc', 'Xanh', '#BFD6EA',
          'http://127.0.0.1:9000/atelier-public/seed/so-mi-da-mau-v1-lookbook.webp',
          'http://127.0.0.1:9000/atelier-public/seed/so-mi-da-mau-v1-flat-preview.webp'),
         ($2::uuid, $3::uuid, 'Trắng Sứ', 'Trắng', '#F7F7F5',
          'http://127.0.0.1:9000/atelier-public/seed/so-mi-da-mau-lookbook.webp',
          '/v1/media/public/atelier-public/seed/so-mi-da-mau-flat-preview.webp')`,
      [blueStripeVariantId, whitePorcelainVariantId, multiColorShirtId],
    );

    const blueSkuM = crypto.randomUUID();
    const whiteSkuM = crypto.randomUUID();
    await db.query(
      `INSERT INTO skus (id, variant_id, sku_code, size_code, base_price_vnd, sale_price_vnd, cost_price_vnd, in_stock, is_active)
       VALUES
         ($1::uuid, $3::uuid, 'AT-BUG2-BLUE-M', 'M', 297000, 297000, 0, TRUE, TRUE),
         ($2::uuid, $4::uuid, 'AT-BUG2-WHITE-M', 'M', 297000, 297000, 0, TRUE, TRUE)`,
      [blueSkuM, whiteSkuM, blueStripeVariantId, whitePorcelainVariantId],
    );

    const topCandidates = (
      await controller.getWardrobeCandidates({ slot: OutfitSlot.TOP, limit: '50' }, {})
    ).data!;
    const shirtCand = topCandidates.items.find((i) => i.productId === multiColorShirtId)!;
    expect(shirtCand.colorName).toBe('Trắng Sứ');
    expect(shirtCand.renderedColorName).toBe('Trắng Sứ');
    expect(shirtCand.defaultSkuId).toBe(whiteSkuM);
    expect(shirtCand.skus[0]?.colorName).toBe('Trắng Sứ');
    expect(shirtCand.imageUrl).toContain('so-mi-da-mau-lookbook.webp');

    // Sync STUDIO_MODEL_MALE_01 waist anchor to calibrated 49.8 / 39.7 and test belt with & without outerwear
    await seedModelStylingDefaults(db);
    const beltRow = await db.query<{ id: string }>(
      `SELECT id FROM products WHERE slug = 'that-lung-da-khoa-dong' LIMIT 1`,
    );
    const beltId = beltRow.rows[0]!.id;
    const bootstrap = (await controller.getBootstrap({}, {})).data!;
    const congSo = bootstrap.presets.find((p) => p.presetCode === 'PRESET_CONG_SO_NAM_01')!;
    const tiecToi = bootstrap.presets.find((p) => p.presetCode === 'PRESET_TIEC_TOI_NAM_01')!;

    const beltVisibleRes = (
      await controller.resolveSlots(
        {
          action: ResolveOutfitAction.SELECT_GARMENT,
          activeStudioModelId: STUDIO_MODEL_MALE_ID,
          genderSwitchMode: GenderSwitchMode.AUTO,
          currentSlots: {
            topProductId: multiColorShirtId,
            bottomProductId: congSo.slots.bottomProductId,
          },
          targetSlot: OutfitSlot.ACCESSORY,
          targetProductId: beltId,
        },
        {},
      )
    ).data!;

    const topSlotItem = (beltVisibleRes.slots.items ?? []).find(
      (i) => i.slot === OutfitSlot.TOP,
    )!;
    expect(topSlotItem.colorName).toBe('Trắng Sứ');
    expect(topSlotItem.renderedColorName).toBe('Trắng Sứ');
    expect(topSlotItem.skuId).toBe(whiteSkuM);

    const waistVisible = beltVisibleRes.stageOverlays.find(
      (o) => o.anchorZone === AccessoryAnchorZone.WAIST,
    )!;
    expect(waistVisible.anchorXPct).toBe(49.8);
    expect(waistVisible.anchorYPct).toBe(39.7);
    expect(waistVisible.renderedWidthPct).toBe(22.6);
    expect(waistVisible.hiddenByOuterwear).toBe(false);
    expect(waistVisible.statusNoteVi).toBeNull();

    const beltUnderJacketRes = (
      await controller.resolveSlots(
        {
          action: ResolveOutfitAction.SELECT_GARMENT,
          activeStudioModelId: STUDIO_MODEL_MALE_ID,
          genderSwitchMode: GenderSwitchMode.AUTO,
          currentSlots: beltVisibleRes.slots,
          targetSlot: OutfitSlot.OUTERWEAR,
          targetProductId: tiecToi.slots.outerwearProductId!,
        },
        {},
      )
    ).data!;

    const waistHidden = beltUnderJacketRes.stageOverlays.find(
      (o) => o.anchorZone === AccessoryAnchorZone.WAIST,
    )!;
    expect(waistHidden.hiddenByOuterwear).toBe(true);
    expect(waistHidden.statusNoteVi).toBe('Đang đeo dưới lớp áo khoác');
    expect(beltUnderJacketRes.hotspots.some((h) => h.slot === OutfitSlot.ACCESSORY)).toBe(
      false,
    );

    // Stage B3b: normalizePublicGlbStorageUrl rewrites internal MinIO / media-service .glb URLs to /storage/... and flows through wardrobe & resolveSlots
    expect(
      normalizePublicGlbStorageUrl(
        'http://127.0.0.1:9000/atelier-public/models3d/products/ao-so-mi-oxford.glb',
      ),
    ).toBe('/storage/atelier-public/models3d/products/ao-so-mi-oxford.glb');
    expect(
      normalizePublicGlbStorageUrl(
        'http://minio:9000/atelier-public/models3d/avatar/atelier-male-avatar.glb',
      ),
    ).toBe('/storage/atelier-public/models3d/avatar/atelier-male-avatar.glb');
    expect(
      normalizePublicGlbStorageUrl(
        'http://127.0.0.1:4003/v1/media/public/atelier-public/models3d/products/giay-da.glb',
      ),
    ).toBe('/storage/atelier-public/models3d/products/giay-da.glb');
    expect(
      normalizePublicGlbStorageUrl(
        '/storage/atelier-private-tryon/secret.glb',
      ),
    ).toBeNull();

    await db.query(
      `UPDATE products SET model_3d_url = $2 WHERE id = $1::uuid`,
      [
        multiColorShirtId,
        'http://127.0.0.1:9000/atelier-public/models3d/products/so-mi-da-mau-bug2-test.glb',
      ],
    );
    const glbCandidates = (
      await controller.getWardrobeCandidates(
        { slot: OutfitSlot.TOP, limit: '50' },
        {},
      )
    ).data!;
    const glbShirt = glbCandidates.items.find(
      (i) => i.productId === multiColorShirtId,
    )!;
    expect(glbShirt.model3dUrl).toBe(
      '/storage/atelier-public/models3d/products/so-mi-da-mau-bug2-test.glb',
    );
  });
});
