import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  GenderAffinity,
  GenderSwitchMode,
  LookbookPresetStatus,
  ModelGender,
  OutfitOccasion,
  OutfitSlot,
  TryOnGarmentCategory,
  TryOnMode,
  type StudioModelDto,
} from '@atelier/contracts';
import type {
  StorefrontLookbookPresetDto,
  StorefrontWardrobeCandidateDto,
} from './storefront-model-styling-api';
import {
  INITIAL_SCAN_TRANSITION_STATE,
  LIGHTING_MOOD_OPTIONS,
  MAX_STYLING_HISTORY_STEPS,
  SCAN_ZONE_BOUNDS_PCT,
  TIER2_AUTH_GATE_REASON_VI,
  buildFabricInspectorItems,
  buildOpenTryOnOptionsFromSlots,
  buildSlotCardsFromResolvedProducts,
  buildVirtualTryOnGarmentList,
  computeCheckedBundleSummary,
  computeStyleAndFitMetrics,
  createInitialStylingHistory,
  diffChangedSlots,
  evaluateAuthGatePolicy,
  getOrderedSlotCards,
  pushStylingHistorySnapshot,
  resolveInitialBootstrapSelection,
  resolveScanTransitionMode,
  resolveTargetScanZone,
  stepStylingHistoryRedo,
  stepStylingHistoryUndo,
  toggleSlotCardCheckedForCart,
  updateSlotCardSkuSelection,
  type StylingHistorySnapshot,
} from './unified-model-styling-state';
import {
  clearPredictiveImagePreloadCache,
  preloadImageUrl,
} from './usePredictiveImagePreloader';

const SAMPLE_HASH_A = 'a'.repeat(64);
const SAMPLE_HASH_B = 'b'.repeat(64);

const FEMALE_MODEL: StudioModelDto = {
  id: 'legacy-studio-01',
  code: 'TV_FEMALE_STD',
  displayNameVi: 'Minh Anh — Người mẫu Nữ chuẩn Studio',
  gender: ModelGender.FEMALE,
  heightCm: 168,
  weightKg: 50,
  statsLabelVi: '1m68 · 50kg · 84-62-90',
  baseFrontImageUrl: '/assets/models/female-front.webp',
  baseBackImageUrl: '/assets/models/female-back.webp',
  segformerMaskUrl: null,
  poseKeypoints: null,
  foregroundHandMaskUrl: '/assets/models/female-hand-mask.png',
  accessoryAnchors: null,
  defaultCompanionTopId: 'prod-top-female-base',
  defaultCompanionBottomId: 'prod-bottom-female-base',
  isDefault: true,
  isActive: true,
  sortOrder: 1,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const MALE_MODEL: StudioModelDto = {
  id: 'model-male-01',
  code: 'TV_MALE_STD',
  displayNameVi: 'Quang Huy — Người mẫu Nam chuẩn Studio',
  gender: ModelGender.MALE,
  heightCm: 180,
  weightKg: 72,
  statsLabelVi: '1m80 · 72kg · 96-78-96',
  baseFrontImageUrl: '/assets/models/male-front.webp',
  baseBackImageUrl: '/assets/models/male-back.webp',
  segformerMaskUrl: null,
  poseKeypoints: null,
  foregroundHandMaskUrl: '/assets/models/male-hand-mask.png',
  accessoryAnchors: null,
  defaultCompanionTopId: 'prod-top-male-base',
  defaultCompanionBottomId: 'prod-bottom-male-base',
  isDefault: true,
  isActive: true,
  sortOrder: 2,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const FEMALE_PRESET: StorefrontLookbookPresetDto = {
  id: 'preset-female-01',
  slug: 'bo-phoi-cong-so-nu',
  code: 'LB_F_01',
  titleVi: 'Công Sở Thanh Lịch · Silk & Linen',
  occasion: OutfitOccasion.CONG_SO,
  studioModelId: FEMALE_MODEL.id,
  modelGender: ModelGender.FEMALE,
  comboHash: SAMPLE_HASH_A,
  heroImageUrl: '/assets/lookbook/female-cong-so-front.webp',
  backImageUrl: '/assets/lookbook/female-cong-so-back.webp',
  slots: {
    topProductId: 'prod-top-silk',
    bottomProductId: 'prod-bottom-trouser',
    accessoryProductId: 'prod-acc-clutch',
  },
  hotspots: [],
  suggestedSwaps: [],
  status: LookbookPresetStatus.PUBLISHED,
  isFeatured: true,
  sortOrder: 1,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const MALE_PRESET: StorefrontLookbookPresetDto = {
  id: 'preset-male-01',
  slug: 'bo-phoi-cong-so-nam',
  code: 'LB_M_01',
  titleVi: 'Quý Ông Tối Giản · Poplin & Wool',
  occasion: OutfitOccasion.CONG_SO,
  studioModelId: MALE_MODEL.id,
  modelGender: ModelGender.MALE,
  comboHash: SAMPLE_HASH_B,
  heroImageUrl: '/assets/lookbook/male-cong-so-front.webp',
  backImageUrl: '/assets/lookbook/male-cong-so-back.webp',
  slots: {
    topProductId: 'prod-top-male-shirt',
    bottomProductId: 'prod-bottom-male-trouser',
  },
  hotspots: [],
  suggestedSwaps: [],
  status: LookbookPresetStatus.PUBLISHED,
  isFeatured: false,
  sortOrder: 2,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

function createCandidate(
  overrides: Partial<StorefrontWardrobeCandidateDto> & {
    productId: string;
    outfitSlot: OutfitSlot;
    title: string;
  },
): StorefrontWardrobeCandidateDto {
  return {
    slug: overrides.slug ?? `${overrides.productId}-slug`,
    categorySlug: overrides.categorySlug ?? 'thoi-trang',
    categoryName: overrides.categoryName ?? 'Thời trang',
    genderAffinity: overrides.genderAffinity ?? GenderAffinity.FEMALE,
    minPriceVnd: overrides.minPriceVnd ?? 1_500_000,
    imageUrl: overrides.imageUrl ?? `/assets/${overrides.productId}.webp`,
    backImageUrl: overrides.backImageUrl ?? null,
    fabricCloseupUrl:
      overrides.fabricCloseupUrl ?? `/assets/${overrides.productId}-fabric.webp`,
    fabricCompositionVi:
      overrides.fabricCompositionVi ?? '100% Lụa tơ tằm tự nhiên',
    accessoryCutoutUrl: overrides.accessoryCutoutUrl ?? null,
    physicalWidthCm: overrides.physicalWidthCm ?? null,
    occasionSlugs: overrides.occasionSlugs ?? [],
    seasonSlugs: overrides.seasonSlugs ?? [],
    inStock: overrides.inStock ?? true,
    totalAvailableQty: overrides.totalAvailableQty ?? 5,
    skus: overrides.skus ?? [],
    ...overrides,
  };
}

describe('Unified Model Styling Pure State Machine', () => {
  describe('resolveInitialBootstrapSelection', () => {
    it('selects the preset containing anchorProductId without needing an extra anchor resolve', () => {
      const selection = resolveInitialBootstrapSelection({
        studioModels: [FEMALE_MODEL, MALE_MODEL],
        presets: [FEMALE_PRESET, MALE_PRESET],
        anchorProductId: 'prod-top-male-shirt',
        anchorProductMeta: {
          genderAffinity: GenderAffinity.MALE,
          outfitSlot: OutfitSlot.TOP,
        },
      });

      assert.equal(selection.selectedPreset?.id, MALE_PRESET.id);
      assert.equal(selection.selectedStudioModel?.id, MALE_MODEL.id);
      assert.equal(selection.needsAnchorResolve, false);
      assert.equal(selection.anchorSlot, OutfitSlot.TOP);
    });

    it('falls back to the first same-gender preset and flags needsAnchorResolve=true when anchorProductId is not in any preset', () => {
      const maleAnchorSelection = resolveInitialBootstrapSelection({
        studioModels: [FEMALE_MODEL, MALE_MODEL],
        presets: [FEMALE_PRESET, MALE_PRESET],
        anchorProductId: 'prod-blazer-male-custom',
        anchorProductMeta: {
          title: 'Áo Blazer Len Nam Cao Cấp',
          genderAffinity: GenderAffinity.MALE,
          outfitSlot: OutfitSlot.OUTERWEAR,
        },
      });

      assert.equal(maleAnchorSelection.selectedPreset?.id, MALE_PRESET.id);
      assert.equal(maleAnchorSelection.selectedStudioModel?.id, MALE_MODEL.id);
      assert.equal(maleAnchorSelection.needsAnchorResolve, true);
      assert.equal(maleAnchorSelection.anchorSlot, OutfitSlot.OUTERWEAR);

      // When genderAffinity is missing or UNISEX, safely defaults to MALE on 100% Men platform
      const unisexFallback = resolveInitialBootstrapSelection({
        studioModels: [FEMALE_MODEL, MALE_MODEL],
        presets: [MALE_PRESET, FEMALE_PRESET],
        anchorProductId: 'prod-scarf-unisex',
        anchorProductMeta: {
          title: 'Khăn Lụa Cashmere Unisex',
          genderAffinity: GenderAffinity.UNISEX,
        },
      });

      assert.equal(unisexFallback.selectedPreset?.id, MALE_PRESET.id);
      assert.equal(unisexFallback.selectedStudioModel?.id, MALE_MODEL.id);
      assert.equal(unisexFallback.needsAnchorResolve, true);
      assert.equal(unisexFallback.anchorSlot, OutfitSlot.ACCESSORY);
    });
  });

  describe('buildSlotCardsFromResolvedProducts & computeCheckedBundleSummary', () => {
    it('auto-selects first in-stock SKU, forces checkedForCart=false for out-of-stock accessory, and totals only the 2 in-stock checked items', () => {
      const topProduct = createCandidate({
        productId: 'prod-top-silk',
        outfitSlot: OutfitSlot.TOP,
        title: 'Áo Sơ Mi Lụa Satin Kem',
        minPriceVnd: 1_890_000,
        skus: [
          {
            skuId: 'sku-top-s-oos',
            variantId: 'var-top-kem',
            skuCode: 'TOP-KEM-S',
            sizeCode: 'S',
            colorName: 'Kem Ngà',
            colorHex: '#F4EBDA',
            basePriceVnd: 1_890_000,
            salePriceVnd: 1_890_000,
            availableQty: 0,
            inStock: false,
          },
          {
            skuId: 'sku-top-m-ok',
            variantId: 'var-top-kem',
            skuCode: 'TOP-KEM-M',
            sizeCode: 'M',
            colorName: 'Kem Ngà',
            colorHex: '#F4EBDA',
            basePriceVnd: 1_890_000,
            salePriceVnd: 1_590_000,
            availableQty: 6,
            inStock: true,
          },
        ],
      });

      const bottomProduct = createCandidate({
        productId: 'prod-bottom-trouser',
        outfitSlot: OutfitSlot.BOTTOM,
        title: 'Quần Tây Ống Suông Cacao',
        minPriceVnd: 2_100_000,
        skus: [
          {
            skuId: 'sku-bottom-m-ok',
            variantId: 'var-bottom-cacao',
            skuCode: 'BTM-CACAO-M',
            sizeCode: 'M',
            colorName: 'Nâu Cacao',
            colorHex: '#3A2A22',
            basePriceVnd: 2_100_000,
            salePriceVnd: 2_100_000,
            availableQty: 4,
            inStock: true,
          },
        ],
      });

      const oosAccessory = createCandidate({
        productId: 'prod-acc-clutch',
        outfitSlot: OutfitSlot.ACCESSORY,
        title: 'Ví Cầm Tay Clutch Champagne',
        genderAffinity: GenderAffinity.UNISEX,
        minPriceVnd: 1_450_000,
        accessoryCutoutUrl: '/assets/clutch-cutout.png',
        physicalWidthCm: 24,
        inStock: false,
        totalAvailableQty: 0,
        skus: [
          {
            skuId: 'sku-acc-oos',
            variantId: 'var-acc-gold',
            skuCode: 'ACC-GOLD-OS',
            sizeCode: 'OS',
            colorName: 'Vàng Champagne',
            colorHex: '#EBCF8F',
            basePriceVnd: 1_450_000,
            salePriceVnd: 1_450_000,
            availableQty: 0,
            inStock: false,
          },
        ],
      });

      const slotsMap = buildSlotCardsFromResolvedProducts([
        topProduct,
        bottomProduct,
        oosAccessory,
      ]);

      // Auto-picked first in-stock SKU (M) instead of OOS (S)
      assert.equal(slotsMap[OutfitSlot.TOP]?.selectedSkuId, 'sku-top-m-ok');
      assert.equal(slotsMap[OutfitSlot.TOP]?.selectedSizeCode, 'M');
      assert.equal(slotsMap[OutfitSlot.TOP]?.salePriceVnd, 1_590_000);
      assert.equal(slotsMap[OutfitSlot.TOP]?.effectivePriceVnd, 1_590_000);
      assert.equal(slotsMap[OutfitSlot.TOP]?.checkedForCart, true);

      assert.equal(slotsMap[OutfitSlot.BOTTOM]?.selectedSkuId, 'sku-bottom-m-ok');
      assert.equal(slotsMap[OutfitSlot.BOTTOM]?.checkedForCart, true);

      // Out-of-stock accessory MUST be unchecked automatically
      assert.equal(slotsMap[OutfitSlot.ACCESSORY]?.availableQty, 0);
      assert.equal(slotsMap[OutfitSlot.ACCESSORY]?.inStock, false);
      assert.equal(slotsMap[OutfitSlot.ACCESSORY]?.checkedForCart, false);

      // Bundle summary counts ONLY the 2 in-stock checked items (1,590,000 + 2,100,000 = 3,690,000)
      const summary = computeCheckedBundleSummary(slotsMap);
      assert.equal(summary.checkedCount, 2);
      assert.equal(summary.inStockCount, 2);
      assert.equal(summary.totalVnd, 3_690_000);
      assert.deepEqual(summary.outOfStockSlots, [OutfitSlot.ACCESSORY]);
      assert.equal(summary.bundleItems.length, 2);
      assert.deepEqual(
        summary.bundleItems.map((i) => i.skuId),
        ['sku-top-m-ok', 'sku-bottom-m-ok'],
      );

      // Trying to force-check an OOS accessory remains blocked
      const afterForcedCheck = toggleSlotCardCheckedForCart(
        slotsMap,
        OutfitSlot.ACCESSORY,
        true,
      );
      assert.equal(afterForcedCheck[OutfitSlot.ACCESSORY]?.checkedForCart, false);

      // Switching TOP SKU to OOS SKU forces checkedForCart=false; preserving user SKU when re-hydrating same product
      const switchedToOosTop = updateSlotCardSkuSelection(
        slotsMap,
        OutfitSlot.TOP,
        'sku-top-s-oos',
      );
      assert.equal(switchedToOosTop[OutfitSlot.TOP]?.checkedForCart, false);

      const rehydrated = buildSlotCardsFromResolvedProducts(
        [topProduct, bottomProduct],
        switchedToOosTop,
      );
      assert.equal(rehydrated[OutfitSlot.TOP]?.selectedSkuId, 'sku-top-s-oos');
      assert.equal(rehydrated[OutfitSlot.TOP]?.checkedForCart, false);
    });
  });

  describe('evaluateAuthGatePolicy', () => {
    it('allows guests freely on Tier-1 discovery & Tier-3 accessory actions', () => {
      for (const action of [
        'BROWSE_PRESET',
        'TOGGLE_HOTSPOT',
        'FLIP_SIDE',
        'OPEN_FABRIC_LOUPE',
        'APPLY_TIER1_OR_TIER3_SWAP',
      ] as const) {
        const decision = evaluateAuthGatePolicy({
          action,
          isAuthenticated: false,
        });
        assert.equal(decision.requiresAuth, false, `Expected ${action} to allow guest`);
      }

      // Tier-1 cache hit also allows guest without auth
      assert.equal(
        evaluateAuthGatePolicy({
          action: 'TRIGGER_TIER2_RENDER',
          isAuthenticated: false,
          cacheHit: true,
        }).requiresAuth,
        false,
      );
    });

    it('blocks guests and requires auth on Tier-2 cache miss, SAVE_OUTFIT, ADD_BUNDLE_TO_CART, and OPEN_PERSONAL_VTON', () => {
      const tier2MissGuest = evaluateAuthGatePolicy({
        action: 'TRIGGER_TIER2_RENDER',
        isAuthenticated: false,
        cacheHit: false,
      });
      assert.equal(tier2MissGuest.requiresAuth, true);
      assert.equal(tier2MissGuest.reasonVi, TIER2_AUTH_GATE_REASON_VI);

      for (const action of [
        'SAVE_OUTFIT',
        'ADD_BUNDLE_TO_CART',
        'OPEN_PERSONAL_VTON',
      ] as const) {
        const guestDecision = evaluateAuthGatePolicy({
          action,
          isAuthenticated: false,
        });
        assert.equal(guestDecision.requiresAuth, true);
        assert.ok(guestDecision.reasonVi && guestDecision.reasonVi.length > 10);

        const memberDecision = evaluateAuthGatePolicy({
          action,
          isAuthenticated: true,
        });
        assert.equal(memberDecision.requiresAuth, false);
      }

      assert.equal(
        evaluateAuthGatePolicy({
          action: 'TRIGGER_TIER2_RENDER',
          isAuthenticated: true,
          cacheHit: false,
        }).requiresAuth,
        false,
      );
    });
  });

  describe('buildVirtualTryOnGarmentList & buildFabricInspectorItems', () => {
    it('includes customer-swapped garments in VirtualTryOn payload and multi-garment fabric inspector list', () => {
      const customTop = createCandidate({
        productId: 'prod-top-custom-linen',
        slug: 'ao-so-mi-linen-custom',
        outfitSlot: OutfitSlot.TOP,
        title: 'Áo Sơ Mi Linen Tự Chọn',
        fabricCloseupUrl: '/assets/linen-macro.webp',
        fabricCompositionVi: '100% Linen hữu cơ Bỉ 220gsm',
        skus: [
          {
            skuId: 'sku-linen-m',
            variantId: 'var-linen-ivory',
            skuCode: 'LIN-IVR-M',
            sizeCode: 'M',
            colorName: 'Trắng Ngà',
            colorHex: '#FBF7EF',
            basePriceVnd: 1_750_000,
            salePriceVnd: 1_750_000,
            availableQty: 8,
            inStock: true,
          },
        ],
      });

      const customOuterwear = createCandidate({
        productId: 'prod-outer-blazer-wool',
        slug: 'blazer-len-merino',
        outfitSlot: OutfitSlot.OUTERWEAR,
        title: 'Áo Blazer Len Merino',
        fabricCloseupUrl: '/assets/merino-macro.webp',
        fabricCompositionVi: '92% Len Merino Ý · 8% Cashmere',
        skus: [
          {
            skuId: 'sku-blazer-m',
            variantId: 'var-blazer-espresso',
            skuCode: 'BLZ-ESP-M',
            sizeCode: 'M',
            colorName: 'Espresso',
            colorHex: '#2B2019',
            basePriceVnd: 4_200_000,
            salePriceVnd: 3_890_000,
            availableQty: 3,
            inStock: true,
          },
        ],
      });

      const slotsMap = buildSlotCardsFromResolvedProducts([
        customTop,
        customOuterwear,
      ]);

      const vtonList = buildVirtualTryOnGarmentList(slotsMap);
      assert.equal(vtonList.length, 2);
      assert.deepEqual(
        vtonList.map((g) => g.productId),
        ['prod-top-custom-linen', 'prod-outer-blazer-wool'],
      );
      assert.equal(vtonList[0]?.garmentCategory, TryOnGarmentCategory.UPPER);
      assert.equal(vtonList[0]?.skuId, 'sku-linen-m');
      assert.equal(vtonList[1]?.variantId, 'var-blazer-espresso');

      const openOpts = buildOpenTryOnOptionsFromSlots(slotsMap);
      assert.equal(openOpts.mode, TryOnMode.MIX_MATCH_OUTFIT);
      assert.equal(openOpts.upper?.productId, 'prod-top-custom-linen');
      assert.equal(openOpts.outerwear?.productId, 'prod-outer-blazer-wool');

      const fabricItems = buildFabricInspectorItems(slotsMap);
      assert.equal(fabricItems.length, 2);
      assert.deepEqual(
        fabricItems.map((item) => ({
          slot: item.slot,
          title: item.title,
          fabricCloseupUrl: item.fabricCloseupUrl,
          fabricCompositionVi: item.fabricCompositionVi,
        })),
        [
          {
            slot: OutfitSlot.TOP,
            title: 'Áo Sơ Mi Linen Tự Chọn',
            fabricCloseupUrl: '/assets/linen-macro.webp',
            fabricCompositionVi: '100% Linen hữu cơ Bỉ 220gsm',
          },
          {
            slot: OutfitSlot.OUTERWEAR,
            title: 'Áo Blazer Len Merino',
            fabricCloseupUrl: '/assets/merino-macro.webp',
            fabricCompositionVi: '92% Len Merino Ý · 8% Cashmere',
          },
        ],
      );
    });
  });

  describe('computeStyleAndFitMetrics (3-Column Right Panel Deterministic Metrics)', () => {
    it('returns 0% across all 3 metrics when no garments are worn', () => {
      const empty = computeStyleAndFitMetrics({
        slotCards: [],
        activeStudioModel: FEMALE_MODEL,
        activePreset: FEMALE_PRESET,
        selectedOccasion: 'ALL',
      });

      assert.equal(empty.fitReadiness.pct, 0);
      assert.equal(empty.styleHarmony.pct, 0);
      assert.equal(empty.proportionBalance.pct, 0);
      assert.ok(empty.fitReadiness.labelVi.includes('(168cm, 50kg)'));
    });

    it('accurately differentiates all-in-stock vs partially out-of-stock outfits in fitReadiness', () => {
      const inStockTop = createCandidate({
        productId: 'prod-top-silk',
        outfitSlot: OutfitSlot.TOP,
        title: 'Áo Sơ Mi Lụa Kem',
        brandName: 'TryVibe Atelier',
        brandSlug: 'tryvibe-atelier',
        fabricCompositionVi: '100% Lụa tơ tằm tự nhiên',
        skus: [
          {
            skuId: 'sku-top-m',
            variantId: 'var-top',
            skuCode: 'TOP-M',
            sizeCode: 'M',
            colorName: 'Kem',
            colorHex: '#F4EBDA',
            basePriceVnd: 1_890_000,
            salePriceVnd: 1_890_000,
            availableQty: 5,
            inStock: true,
          },
        ],
      });
      const inStockBottom = createCandidate({
        productId: 'prod-bottom-trouser',
        outfitSlot: OutfitSlot.BOTTOM,
        title: 'Quần Tây Ống Suông',
        brandName: 'TryVibe Atelier',
        brandSlug: 'tryvibe-atelier',
        fabricCompositionVi: '100% Lụa tơ tằm tự nhiên',
        skus: [
          {
            skuId: 'sku-btm-m',
            variantId: 'var-btm',
            skuCode: 'BTM-M',
            sizeCode: 'M',
            colorName: 'Nâu',
            colorHex: '#3A2A22',
            basePriceVnd: 2_100_000,
            salePriceVnd: 2_100_000,
            availableQty: 4,
            inStock: true,
          },
        ],
      });
      const inStockAcc = createCandidate({
        productId: 'prod-acc-clutch',
        outfitSlot: OutfitSlot.ACCESSORY,
        title: 'Ví Cầm Tay Clutch',
        brandName: 'TryVibe Atelier',
        brandSlug: 'tryvibe-atelier',
        genderAffinity: GenderAffinity.UNISEX,
        inStock: true,
        totalAvailableQty: 3,
        skus: [
          {
            skuId: 'sku-acc-os',
            variantId: 'var-acc',
            skuCode: 'ACC-OS',
            sizeCode: 'OS',
            colorName: 'Champagne',
            colorHex: '#EBCF8F',
            basePriceVnd: 1_450_000,
            salePriceVnd: 1_450_000,
            availableQty: 3,
            inStock: true,
          },
        ],
      });
      const oosAcc = createCandidate({
        ...inStockAcc,
        inStock: false,
        totalAvailableQty: 0,
        skus: [
          {
            ...inStockAcc.skus[0]!,
            availableQty: 0,
            inStock: false,
          },
        ],
      });

      const allInStockCards = getOrderedSlotCards(
        buildSlotCardsFromResolvedProducts([inStockTop, inStockBottom, inStockAcc]),
      );
      const partialOosCards = getOrderedSlotCards(
        buildSlotCardsFromResolvedProducts([inStockTop, inStockBottom, oosAcc]),
      );

      const allReadyMetrics = computeStyleAndFitMetrics({
        slotCards: allInStockCards,
        activeStudioModel: FEMALE_MODEL,
        activePreset: FEMALE_PRESET,
        selectedOccasion: OutfitOccasion.CONG_SO,
      });
      const partialOosMetrics = computeStyleAndFitMetrics({
        slotCards: partialOosCards,
        activeStudioModel: FEMALE_MODEL,
        activePreset: FEMALE_PRESET,
        selectedOccasion: OutfitOccasion.CONG_SO,
      });

      assert.equal(allReadyMetrics.fitReadiness.pct, 100);
      assert.ok(allReadyMetrics.fitReadiness.detailVi.includes('Sẵn hàng 3/3 món'));
      assert.equal(allReadyMetrics.styleHarmony.pct, 100);
      assert.ok(allReadyMetrics.styleHarmony.detailVi.includes('Chuẩn bộ phối Stylist'));

      // 2 of 3 in stock -> 67%
      assert.equal(partialOosMetrics.fitReadiness.pct, 67);
      assert.ok(partialOosMetrics.fitReadiness.detailVi.includes('2/3 món còn hàng'));
      assert.ok(partialOosMetrics.fitReadiness.detailVi.includes('1 món tạm hết'));
      assert.ok(partialOosMetrics.fitReadiness.pct < allReadyMetrics.fitReadiness.pct);

      // Strictly deterministic across repeated invocations
      const repeatMetrics = computeStyleAndFitMetrics({
        slotCards: partialOosCards,
        activeStudioModel: FEMALE_MODEL,
        activePreset: FEMALE_PRESET,
        selectedOccasion: OutfitOccasion.CONG_SO,
      });
      assert.deepEqual(repeatMetrics, partialOosMetrics);
    });

    it('scores proportionBalance & styleHarmony higher for complete layered looks vs single-piece or mismatched looks', () => {
      const top = createCandidate({
        productId: 'prod-top-silk',
        outfitSlot: OutfitSlot.TOP,
        title: 'Áo Sơ Mi Lụa',
        brandName: 'TryVibe Atelier',
        brandSlug: 'tryvibe-atelier',
        fabricCompositionVi: '100% Lụa tơ tằm',
      });
      const bottom = createCandidate({
        productId: 'prod-bottom-trouser',
        outfitSlot: OutfitSlot.BOTTOM,
        title: 'Quần Tây Ống Suông',
        brandName: 'TryVibe Atelier',
        brandSlug: 'tryvibe-atelier',
        fabricCompositionVi: '100% Lụa satin',
      });
      const outerwear = createCandidate({
        productId: 'prod-outer-blazer',
        outfitSlot: OutfitSlot.OUTERWEAR,
        title: 'Áo Khoác Blazer',
        brandName: 'Maison Lune',
        brandSlug: 'maison-lune',
        fabricCompositionVi: '100% Len Cashmere',
      });
      const accessory = createCandidate({
        productId: 'prod-acc-clutch',
        outfitSlot: OutfitSlot.ACCESSORY,
        title: 'Ví Clutch Champagne',
        brandName: 'Atelier Lumière',
        brandSlug: 'atelier-lumiere',
        genderAffinity: GenderAffinity.UNISEX,
        fabricCompositionVi: '100% Da thật',
      });
      const dress = createCandidate({
        productId: 'prod-dress-evening',
        outfitSlot: OutfitSlot.ONE_PIECE,
        title: 'Đầm Dạ Hội Lụa',
        brandName: 'TryVibe Atelier',
        brandSlug: 'tryvibe-atelier',
        fabricCompositionVi: '100% Lụa satin',
      });
      const maleCrossItem = createCandidate({
        productId: 'prod-male-jacket-mismatch',
        outfitSlot: OutfitSlot.OUTERWEAR,
        title: 'Áo Khoác Nam Da Lộn',
        genderAffinity: GenderAffinity.MALE,
        brandName: 'Maison Homme',
        brandSlug: 'maison-homme',
        fabricCompositionVi: '100% Da lộn',
      });

      // Full layered separates: TOP + BOTTOM + OUTERWEAR + ACCESSORY -> 100% proportionBalance
      const fullLayered = computeStyleAndFitMetrics({
        slotCards: getOrderedSlotCards(
          buildSlotCardsFromResolvedProducts([top, bottom, outerwear, accessory]),
        ),
        activeStudioModel: FEMALE_MODEL,
        activePreset: FEMALE_PRESET,
        selectedOccasion: 'ALL',
      });

      // Full core + outerwear + accessory via ONE_PIECE -> 100% proportionBalance
      const dressLayered = computeStyleAndFitMetrics({
        slotCards: getOrderedSlotCards(
          buildSlotCardsFromResolvedProducts([dress, outerwear, accessory]),
        ),
        activeStudioModel: FEMALE_MODEL,
        activePreset: FEMALE_PRESET,
        selectedOccasion: 'ALL',
      });

      // Core only (TOP + BOTTOM) -> 82%
      const coreOnly = computeStyleAndFitMetrics({
        slotCards: getOrderedSlotCards(
          buildSlotCardsFromResolvedProducts([top, bottom]),
        ),
        activeStudioModel: FEMALE_MODEL,
        activePreset: FEMALE_PRESET,
        selectedOccasion: 'ALL',
      });

      // Single item (TOP only) -> 48%
      const singleTop = computeStyleAndFitMetrics({
        slotCards: getOrderedSlotCards(buildSlotCardsFromResolvedProducts([top])),
        activeStudioModel: FEMALE_MODEL,
        activePreset: FEMALE_PRESET,
        selectedOccasion: 'ALL',
      });

      // Accessory only -> 38%
      const accessoryOnly = computeStyleAndFitMetrics({
        slotCards: getOrderedSlotCards(
          buildSlotCardsFromResolvedProducts([accessory]),
        ),
        activeStudioModel: FEMALE_MODEL,
        activePreset: FEMALE_PRESET,
        selectedOccasion: 'ALL',
      });

      assert.equal(fullLayered.proportionBalance.pct, 100);
      assert.equal(dressLayered.proportionBalance.pct, 100);
      assert.equal(coreOnly.proportionBalance.pct, 82);
      assert.equal(singleTop.proportionBalance.pct, 48);
      assert.equal(accessoryOnly.proportionBalance.pct, 38);
      assert.ok(fullLayered.proportionBalance.pct > coreOnly.proportionBalance.pct);
      assert.ok(coreOnly.proportionBalance.pct > singleTop.proportionBalance.pct);
      assert.ok(singleTop.proportionBalance.pct > accessoryOnly.proportionBalance.pct);

      // Mismatched gender + off-preset + multi-brand/fabric reduces styleHarmony below Stylist 100%
      const mismatchedHarmony = computeStyleAndFitMetrics({
        slotCards: getOrderedSlotCards(
          buildSlotCardsFromResolvedProducts([dress, maleCrossItem, accessory]),
        ),
        activeStudioModel: FEMALE_MODEL,
        activePreset: FEMALE_PRESET,
        selectedOccasion: OutfitOccasion.TIEC_TOI,
      });
      assert.ok(
        mismatchedHarmony.styleHarmony.pct < 100 &&
          mismatchedHarmony.styleHarmony.pct > 0,
        `Expected partial harmony score for customized multi-brand look, got ${mismatchedHarmony.styleHarmony.pct}`,
      );
    });
  });

  describe('verify:ui static source guardrails on useUnifiedModelStyling.ts', () => {
    it('contains zero Math.random() calls and zero setInterval calls', () => {
      const hookPath = path.resolve(
        process.cwd(),
        'src',
        'hooks',
        'useUnifiedModelStyling.ts',
      );
      const source = fs.readFileSync(hookPath, 'utf8');

      assert.equal(
        /\bMath\s*\.\s*random\s*\(/.test(source),
        false,
        'useUnifiedModelStyling.ts must NEVER call Math.random()',
      );
      assert.equal(
        /\bsetInterval\b/.test(source),
        false,
        'useUnifiedModelStyling.ts must NEVER use setInterval (use recursive setTimeout with clearTimeout + AbortController)',
      );
      assert.equal(
        /\bclearTimeout\b/.test(source) && /\bAbortController\b/.test(source),
        true,
        'useUnifiedModelStyling.ts must clean up recursive setTimeout and AbortController',
      );

      const preloaderPath = path.resolve(
        process.cwd(),
        'src',
        'features',
        'model-styling',
        'usePredictiveImagePreloader.ts',
      );
      const preloaderSource = fs.readFileSync(preloaderPath, 'utf8');
      assert.equal(
        /\bMath\s*\.\s*random\s*\(/.test(preloaderSource),
        false,
        'usePredictiveImagePreloader.ts must NEVER call Math.random()',
      );
      assert.equal(
        /\bsetInterval\b/.test(preloaderSource),
        false,
        'usePredictiveImagePreloader.ts must NEVER use setInterval',
      );
    });
  });

  describe('Stage 6 — 3-Phase Scan Transition, 15-Step Undo/Redo History & Predictive Preloader', () => {
    function createHistorySnapshot(
      stepIndex: number,
      overrides: Partial<StylingHistorySnapshot> = {},
    ): StylingHistorySnapshot {
      const topCandidate = createCandidate({
        productId: `prod-step-top-${stepIndex}`,
        outfitSlot: OutfitSlot.TOP,
        title: `Áo Bước ${stepIndex}`,
      });
      return {
        studioModelId: FEMALE_MODEL.id,
        modelGender: ModelGender.FEMALE,
        genderSwitchMode: GenderSwitchMode.AUTO,
        activePresetId: FEMALE_PRESET.id,
        isCustomizedFromPreset: stepIndex > 0,
        comboHash: `${String(stepIndex).padStart(2, '0')}${'c'.repeat(62)}`,
        comboRecord: null,
        slotsMap: buildSlotCardsFromResolvedProducts([topCandidate]),
        hotspots: [],
        accessoryOverlay: null,
        tier2ResultImageUrl: null,
        frontImageUrl: `/studio-looks/step-${stepIndex}.webp`,
        backImageUrl: `/studio-looks/step-${stepIndex}-back.webp`,
        ...overrides,
      };
    }

    it('maps slots and actions deterministically via resolveTargetScanZone & SCAN_ZONE_BOUNDS_PCT (DoD 2)', () => {
      assert.deepEqual(SCAN_ZONE_BOUNDS_PCT.UPPER_BODY, {
        topPct: 14,
        bottomPct: 56,
      });
      assert.deepEqual(SCAN_ZONE_BOUNDS_PCT.LOWER_BODY, {
        topPct: 42,
        bottomPct: 92,
      });
      assert.deepEqual(SCAN_ZONE_BOUNDS_PCT.FULL_BODY, {
        topPct: 14,
        bottomPct: 90,
      });
      assert.deepEqual(SCAN_ZONE_BOUNDS_PCT.ACCESSORY_SPOT, {
        topPct: 46,
        bottomPct: 82,
      });

      // Single upper-body slots -> UPPER_BODY
      assert.equal(
        resolveTargetScanZone({
          action: 'SELECT_GARMENT',
          targetSlot: OutfitSlot.TOP,
        }),
        'UPPER_BODY',
      );
      assert.equal(
        resolveTargetScanZone({
          action: 'SELECT_GARMENT',
          changedSlots: [OutfitSlot.OUTERWEAR],
        }),
        'UPPER_BODY',
      );

      // Single bottom slot -> LOWER_BODY
      assert.equal(
        resolveTargetScanZone({
          action: 'SELECT_GARMENT',
          targetSlot: OutfitSlot.BOTTOM,
        }),
        'LOWER_BODY',
      );

      // ONE_PIECE, PRESET, SWITCH_MODEL, or >= 2 changed slots -> FULL_BODY
      assert.equal(
        resolveTargetScanZone({
          action: 'SELECT_GARMENT',
          targetSlot: OutfitSlot.ONE_PIECE,
        }),
        'FULL_BODY',
      );
      assert.equal(
        resolveTargetScanZone({
          action: 'PRESET',
          targetSlot: OutfitSlot.TOP,
        }),
        'FULL_BODY',
      );
      assert.equal(
        resolveTargetScanZone({
          action: 'SWITCH_MODEL',
          changedSlots: [OutfitSlot.TOP],
        }),
        'FULL_BODY',
      );
      assert.equal(
        resolveTargetScanZone({
          action: 'SELECT_GARMENT',
          changedSlots: [OutfitSlot.TOP, OutfitSlot.BOTTOM],
        }),
        'FULL_BODY',
      );

      // Single accessory slot -> ACCESSORY_SPOT
      assert.equal(
        resolveTargetScanZone({
          action: 'SELECT_GARMENT',
          targetSlot: OutfitSlot.ACCESSORY,
        }),
        'ACCESSORY_SPOT',
      );

      // Empty slot diff -> FULL_BODY
      assert.equal(resolveTargetScanZone({}), 'FULL_BODY');

      // diffChangedSlots accurately detects single & multi-slot transitions
      const prevSlots = buildSlotCardsFromResolvedProducts([
        createCandidate({
          productId: 'p-top-1',
          outfitSlot: OutfitSlot.TOP,
          title: 'Áo 1',
        }),
        createCandidate({
          productId: 'p-btm-1',
          outfitSlot: OutfitSlot.BOTTOM,
          title: 'Quần 1',
        }),
      ]);
      const nextSlots = buildSlotCardsFromResolvedProducts([
        createCandidate({
          productId: 'p-top-2',
          outfitSlot: OutfitSlot.TOP,
          title: 'Áo 2',
        }),
        createCandidate({
          productId: 'p-btm-1',
          outfitSlot: OutfitSlot.BOTTOM,
          title: 'Quần 1',
        }),
      ]);
      assert.deepEqual(diffChangedSlots(prevSlots, nextSlots), [OutfitSlot.TOP]);
    });

    it('keeps preloadImageUrl SSR-safe in Node and resolves Promise<null> without throwing (DoD 2)', async () => {
      clearPredictiveImagePreloadCache();

      const validUrlRes = await preloadImageUrl(
        '/studio-looks/preset-cong-so-ceo.webp',
      );
      assert.equal(validUrlRes, null);

      const emptyRes = await preloadImageUrl('   ');
      assert.equal(emptyRes, null);

      const nullRes = await preloadImageUrl(null);
      assert.equal(nullRes, null);

      const undefinedRes = await preloadImageUrl(undefined);
      assert.equal(undefinedRes, null);

      clearPredictiveImagePreloadCache();
    });

    it('enforces 15-step Undo/Redo history cap, skips consecutive duplicates, truncates redo branch on new edit, and restores 3+ steps accurately (DoD 3)', () => {
      assert.equal(MAX_STYLING_HISTORY_STEPS, 15);

      const emptyHistory = createInitialStylingHistory();
      assert.equal(emptyHistory.entries.length, 0);
      assert.equal(emptyHistory.index, -1);
      assert.equal(stepStylingHistoryUndo(emptyHistory).snapshot, null);
      assert.equal(stepStylingHistoryRedo(emptyHistory).snapshot, null);

      const snap0 = createHistorySnapshot(0);
      const snap1 = createHistorySnapshot(1);
      const snap2 = createHistorySnapshot(2);
      const snap3 = createHistorySnapshot(3);

      let history = createInitialStylingHistory(snap0);
      assert.equal(history.entries.length, 1);
      assert.equal(history.index, 0);

      // Push 3 distinct outfit steps
      history = pushStylingHistorySnapshot(history, snap1);
      history = pushStylingHistorySnapshot(history, snap2);
      history = pushStylingHistorySnapshot(history, snap3);
      assert.equal(history.entries.length, 4);
      assert.equal(history.index, 3);

      // Pushing an identical consecutive snapshot is a no-op
      const afterDuplicate = pushStylingHistorySnapshot(history, {
        ...snap3,
      });
      assert.equal(afterDuplicate, history);
      assert.equal(afterDuplicate.entries.length, 4);

      // Undo step-by-step through all 3 changes back to step 0
      const undo1 = stepStylingHistoryUndo(history);
      assert.equal(undo1.snapshot?.comboHash, snap2.comboHash);
      assert.equal(undo1.snapshot?.frontImageUrl, snap2.frontImageUrl);
      assert.equal(undo1.nextState.index, 2);

      const undo2 = stepStylingHistoryUndo(undo1.nextState);
      assert.equal(undo2.snapshot?.comboHash, snap1.comboHash);
      assert.equal(undo2.snapshot?.frontImageUrl, snap1.frontImageUrl);
      assert.equal(undo2.nextState.index, 1);

      const undo3 = stepStylingHistoryUndo(undo2.nextState);
      assert.equal(undo3.snapshot?.comboHash, snap0.comboHash);
      assert.equal(undo3.snapshot?.frontImageUrl, snap0.frontImageUrl);
      assert.equal(undo3.nextState.index, 0);

      // Further undo at index 0 returns null without mutating index
      const undoAtStart = stepStylingHistoryUndo(undo3.nextState);
      assert.equal(undoAtStart.snapshot, null);
      assert.equal(undoAtStart.nextState.index, 0);

      // Redo step-by-step forward back to step 3
      const redo1 = stepStylingHistoryRedo(undo3.nextState);
      assert.equal(redo1.snapshot?.comboHash, snap1.comboHash);
      assert.equal(redo1.nextState.index, 1);

      const redo2 = stepStylingHistoryRedo(redo1.nextState);
      assert.equal(redo2.snapshot?.comboHash, snap2.comboHash);
      assert.equal(redo2.nextState.index, 2);

      const redo3 = stepStylingHistoryRedo(redo2.nextState);
      assert.equal(redo3.snapshot?.comboHash, snap3.comboHash);
      assert.equal(redo3.nextState.index, 3);

      // Further redo at tip returns null
      assert.equal(stepStylingHistoryRedo(redo3.nextState).snapshot, null);

      // Editing after undo truncates the stale redo branch
      const snapBranch = createHistorySnapshot(99);
      const branched = pushStylingHistorySnapshot(undo2.nextState, snapBranch);
      assert.equal(branched.entries.length, 3);
      assert.equal(branched.index, 2);
      assert.equal(branched.entries[2]?.comboHash, snapBranch.comboHash);
      assert.equal(stepStylingHistoryRedo(branched).snapshot, null);

      // Pushing 20 distinct steps caps strictly at MAX_STYLING_HISTORY_STEPS = 15 (keeping latest 15)
      let capped = createInitialStylingHistory(createHistorySnapshot(1));
      for (let step = 2; step <= 20; step += 1) {
        capped = pushStylingHistorySnapshot(capped, createHistorySnapshot(step));
      }
      assert.equal(capped.entries.length, MAX_STYLING_HISTORY_STEPS);
      assert.equal(capped.index, MAX_STYLING_HISTORY_STEPS - 1);
      assert.equal(
        capped.entries[0]?.frontImageUrl,
        '/studio-looks/step-6.webp',
      );
      assert.equal(
        capped.entries[14]?.frontImageUrl,
        '/studio-looks/step-20.webp',
      );
    });

    it('exposes 4 CSS lighting moods and idle initial scan state (DoD 3)', () => {
      assert.deepEqual(
        LIGHTING_MOOD_OPTIONS.map((m) => m.id),
        ['DAYLIGHT', 'COOL_STUDIO', 'WARM_ATELIER', 'EVENING_GLOW'],
      );
      for (const mood of LIGHTING_MOOD_OPTIONS) {
        assert.ok(mood.labelVi.trim().length > 0);
        assert.ok(mood.swatchHex.startsWith('#'));
        assert.ok(mood.accentHex.startsWith('#'));
      }

      assert.equal(INITIAL_SCAN_TRANSITION_STATE.phase, 'IDLE');
      assert.equal(
        INITIAL_SCAN_TRANSITION_STATE.transitionMode,
        'VERTICAL_MASK_WIPE',
      );
      assert.equal(INITIAL_SCAN_TRANSITION_STATE.targetScanZone, 'FULL_BODY');
      assert.equal(INITIAL_SCAN_TRANSITION_STATE.transitionSeq, 0);
    });

    it('selects VERTICAL_MASK_WIPE for same model/gender and MODEL_GENDER_CROSS_GLIDE on gender or studioModelId switch (DoD 4)', () => {
      assert.equal(
        resolveScanTransitionMode(
          { studioModelId: FEMALE_MODEL.id, modelGender: ModelGender.FEMALE },
          { studioModelId: FEMALE_MODEL.id, modelGender: ModelGender.FEMALE },
        ),
        'VERTICAL_MASK_WIPE',
      );

      assert.equal(
        resolveScanTransitionMode(null, {
          studioModelId: FEMALE_MODEL.id,
          modelGender: ModelGender.FEMALE,
        }),
        'VERTICAL_MASK_WIPE',
      );

      assert.equal(
        resolveScanTransitionMode(
          { studioModelId: FEMALE_MODEL.id, modelGender: ModelGender.FEMALE },
          { studioModelId: MALE_MODEL.id, modelGender: ModelGender.MALE },
        ),
        'MODEL_GENDER_CROSS_GLIDE',
      );

      assert.equal(
        resolveScanTransitionMode(
          { studioModelId: MALE_MODEL.id, modelGender: ModelGender.MALE },
          { studioModelId: FEMALE_MODEL.id, modelGender: ModelGender.FEMALE },
        ),
        'MODEL_GENDER_CROSS_GLIDE',
      );

      // Same gender but switching to a different studio model ID also triggers cross-glide
      assert.equal(
        resolveScanTransitionMode(
          { studioModelId: FEMALE_MODEL.id, modelGender: ModelGender.FEMALE },
          { studioModelId: 'legacy-studio-02', modelGender: ModelGender.FEMALE },
        ),
        'MODEL_GENDER_CROSS_GLIDE',
      );

      // Phase 2: isInstantCacheSwap=true on same studioModelId & gender selects SMOOTH_GARMENT_DISSOLVE
      assert.equal(
        resolveScanTransitionMode(
          { studioModelId: MALE_MODEL.id, modelGender: ModelGender.MALE },
          { studioModelId: MALE_MODEL.id, modelGender: ModelGender.MALE },
          { isInstantCacheSwap: true },
        ),
        'SMOOTH_GARMENT_DISSOLVE',
      );

      // Even with isInstantCacheSwap=true, switching studioModelId/gender preserves MODEL_GENDER_CROSS_GLIDE
      assert.equal(
        resolveScanTransitionMode(
          { studioModelId: MALE_MODEL.id, modelGender: ModelGender.MALE },
          { studioModelId: FEMALE_MODEL.id, modelGender: ModelGender.FEMALE },
          { isInstantCacheSwap: true },
        ),
        'MODEL_GENDER_CROSS_GLIDE',
      );
    });
  });
});
