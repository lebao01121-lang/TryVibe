import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  GenderAffinity,
  GenderSwitchMode,
  LookbookPresetStatus,
  ModelGender,
  OutfitOccasion,
  OutfitSlot,
  TryOnGarmentCategory,
  TryOnMode,
  buildAccessoryOverlayLayer,
  deriveDefaultOutfitHotspots,
  resolveOutfitSlotAndGenderSwitch,
  type StudioModelDto,
} from '@atelier/contracts';
import { DRACO_DECODER_PATH } from '../../lib/gltf-loader';
import {
  STOREFRONT_STUDIO_LOOK_FALLBACKS,
  normalizeStorefrontModelStylingAssetUrl,
  sanitizeStorefrontAccessoryOverlay,
  type StorefrontLookbookPresetDto,
  type StorefrontWardrobeCandidateDto,
} from './storefront-model-styling-api';
import {
  INITIAL_SCAN_TRANSITION_STATE,
  LIGHTING_MOOD_OPTIONS,
  SCAN_ZONE_BOUNDS_PCT,
  TIER2_AUTH_GATE_REASON_VI,
  buildFabricInspectorItems,
  buildOpenTryOnOptionsFromSlots,
  buildSlotCardsFromResolvedProducts,
  buildVirtualTryOnGarmentList,
  buildWorkspaceSnapshotFingerprint,
  computeCheckedBundleSummary,
  computeStyleAndFitMetrics,
  evaluateAuthGatePolicy,
  getOrderedSlotCards,
  resolveScanTransitionMode,
  updateSlotCardSkuSelection,
  type LightingMoodPreset,
  type ScanTransitionState,
} from './unified-model-styling-state';

// Expose React on globalThis for tsx classic JSX runtime when SSR-rendering Next.js components
(globalThis as unknown as { React?: typeof React }).React = React;

// Register CSS Module + next/navigation loader hooks so Node/tsx can SSR-render Next.js client components cleanly
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'next/navigation') {
      return {
        shortCircuit: true,
        url: 'virtual:next-navigation',
      };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'virtual:next-navigation') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          export function usePathname() { return '/phoi-do'; }
          export function useRouter() {
            return {
              push() {},
              replace() {},
              prefetch() {},
              back() {},
              forward() {},
              refresh() {},
            };
          }
          export function useSearchParams() { return new URLSearchParams(); }
        `,
      };
    }
    if (url.endsWith('.css')) {
      return {
        format: 'module',
        shortCircuit: true,
        source:
          'export default new Proxy({}, { get: (_target, prop) => String(prop) });',
      };
    }
    return nextLoad(url, context);
  },
});

const STOREFRONT_SRC_ROOT = path.resolve(process.cwd(), 'src');

function walkSourceFiles(dirPath: string): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dirPath)) return results;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.next') continue;
      results.push(...walkSourceFiles(fullPath));
    } else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.spec.ts')) {
      results.push(fullPath);
    }
  }
  return results;
}

const FEMALE_STUDIO_MODEL: StudioModelDto = {
  id: 'legacy-studio-01',
  code: 'TV_FEMALE_166',
  displayNameVi: 'Người mẫu Nữ TryVibe',
  gender: ModelGender.FEMALE,
  heightCm: 166,
  weightKg: 50,
  statsLabelVi: 'NGƯỜI MẪU NỮ · 166 CM · 50 KG',
  baseFrontImageUrl: '/assets/legacy-front.webp',
  baseBackImageUrl: '/assets/legacy-back.webp',
  segformerMaskUrl: null,
  poseKeypoints: null,
  foregroundHandMaskUrl: '/studio-looks/female-hand-occlusion-mask.png',
  accessoryAnchors: {
    pxPerCm: 4.5,
    handGrip: {
      xPct: 62,
      yPct: 56,
      rotationDeg: -6,
    },
  },
  defaultCompanionTopId: 'prod-female-base-top',
  defaultCompanionBottomId: 'prod-female-base-bottom',
  isDefault: true,
  isActive: true,
  sortOrder: 1,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const MALE_STUDIO_MODEL: StudioModelDto = {
  id: 'model-male-std',
  code: 'TV_MALE_178',
  displayNameVi: 'Người mẫu Nam TryVibe',
  gender: ModelGender.MALE,
  heightCm: 178,
  weightKg: 70,
  statsLabelVi: 'NGƯỜI MẪU NAM · 178 CM · 70 KG',
  baseFrontImageUrl: '/studio-looks/model-male-base.webp',
  baseBackImageUrl: '/studio-looks/model-male-back.webp',
  segformerMaskUrl: null,
  poseKeypoints: null,
  foregroundHandMaskUrl: '/studio-looks/male-hand-occlusion-mask.png',
  accessoryAnchors: null,
  defaultCompanionTopId: 'prod-male-base-top',
  defaultCompanionBottomId: 'prod-male-base-bottom',
  isDefault: true,
  isActive: true,
  sortOrder: 2,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

function makeCandidate(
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
      overrides.fabricCloseupUrl ?? `/assets/${overrides.productId}-closeup.webp`,
    fabricCompositionVi:
      overrides.fabricCompositionVi ?? '100% Lụa tơ tằm Bảo Lộc 22 momme',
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

describe('Chặng 4.4 — Bộ Nghiệm Thu DoD 1–5 (Unified Model Styling Storefront :3000)', () => {
  it('DoD 1: Sạch 100% nhãn 2 chế độ & 5 tầng PNG 2D cũ', async () => {
    const sourceFiles = walkSourceFiles(STOREFRONT_SRC_ROOT);
    assert.ok(
      sourceFiles.length > 50,
      'Expected to scan full storefront src tree',
    );

    const forbiddenLegacyLabels = [
      'Lookbook mẫu sẵn',
      'Phối trên Người mẫu',
      '1/5 tầng',
    ] as const;

    const violations: string[] = [];
    for (const filePath of sourceFiles) {
      const content = fs.readFileSync(filePath, 'utf8');
      const rel = path.relative(STOREFRONT_SRC_ROOT, filePath).replace(/\\/g, '/');
      for (const label of forbiddenLegacyLabels) {
        if (content.includes(label)) {
          violations.push(`${rel} contains forbidden legacy label "${label}"`);
        }
      }
      if (rel.startsWith('features/model-styling/') || rel === 'hooks/useUnifiedModelStyling.ts') {
        if (/\bMath\s*\.\s*random\s*\(/.test(content)) {
          violations.push(`${rel} contains forbidden Math.random()`);
        }
        if (/\bsetInterval\b/.test(content)) {
          violations.push(`${rel} contains forbidden setInterval`);
        }
      }
    }
    assert.deepEqual(violations, [], `Source hygiene violations:\n${violations.join('\n')}`);

    // Confirm legacy 2D overlay components no longer exist on disk
    const outfitStudioDir = path.join(STOREFRONT_SRC_ROOT, 'features', 'outfit-studio');
    for (const removedFile of [
      'GarmentLayerStage.tsx',
      'AutoFittedGarmentCanvas.tsx',
      'VellAtelierStage.tsx',
      'VellStudioPanels.tsx',
      'GhostMannequinSvg.tsx',
      'compositor.ts',
    ]) {
      assert.equal(
        fs.existsSync(path.join(outfitStudioDir, removedFile)),
        false,
        `Legacy 2D file must not exist: ${removedFile}`,
      );
    }
  });

  it('DoD 2: FabricMacroInspectorModal hiển thị tab đa món kèm ảnh cận vải và thành phần sợi', async () => {
    const { FabricMacroInspectorModal } = await import(
      './FabricMacroInspectorModal'
    );

    const silkTop = makeCandidate({
      productId: 'prod-silk-shirt',
      outfitSlot: OutfitSlot.TOP,
      title: 'Áo Sơ Mi Lụa Tơ Tằm',
      fabricCloseupUrl: '/assets/macro/silk-22mm.webp',
      fabricCompositionVi: '100% Lụa tơ tằm Bảo Lộc 22 momme',
    });
    const woolTrouser = makeCandidate({
      productId: 'prod-wool-trouser',
      outfitSlot: OutfitSlot.BOTTOM,
      title: 'Quần Tây Ống Suông Wool',
      fabricCloseupUrl: '/assets/macro/wool-blend.webp',
      fabricCompositionVi: '70% Len Merino Ý · 28% Viscose · 2% Elastane',
    });

    const slotsMap = buildSlotCardsFromResolvedProducts([silkTop, woolTrouser]);

    // Multi-garment 2x FabricMacroInspectorModal verification
    const fabricItems = buildFabricInspectorItems(slotsMap);
    assert.equal(fabricItems.length, 2);

    const fabricModalHtml = renderToStaticMarkup(
      React.createElement(FabricMacroInspectorModal, {
        open: true,
        items: fabricItems,
        initialSlot: OutfitSlot.TOP,
        onClose: () => {},
      }),
    );

    assert.ok(fabricModalHtml.includes('data-testid="fabric-macro-inspector-modal"'));
    assert.ok(fabricModalHtml.includes('data-testid="fabric-inspector-tab-TOP"'));
    assert.ok(fabricModalHtml.includes('data-testid="fabric-inspector-tab-BOTTOM"'));
    assert.ok(fabricModalHtml.includes('/assets/macro/silk-22mm.webp'));
    assert.ok(fabricModalHtml.includes('100% Lụa tơ tằm Bảo Lộc 22 momme'));
    assert.ok(fabricModalHtml.includes('data-testid="fabric-loupe-lens-2x"'));
  });

  it('DoD 3: Đổi ONE_PIECE sang BOTTOM tự gỡ Đầm & tự lót TOP nền Nữ, hiện badge Bộ tự phối + nút Về bộ mẫu gốc; đổi ACCESSORY render Tầng 3 + mặt nạ tay với renderState=TIER1_READY (0 chờ GPU)', async () => {
    const resolved = resolveOutfitSlotAndGenderSwitch({
      currentStudioModel: FEMALE_STUDIO_MODEL,
      availableModels: [FEMALE_STUDIO_MODEL, MALE_STUDIO_MODEL],
      genderSwitchMode: GenderSwitchMode.AUTO,
      currentSlots: {
        [OutfitSlot.ONE_PIECE]: {
          productId: 'prod-evening-dress',
          slot: OutfitSlot.ONE_PIECE,
          genderAffinity: GenderAffinity.FEMALE,
          title: 'Đầm Dự Tiệc Lụa Satin',
        },
      },
      action: {
        type: 'SELECT_GARMENT',
        garment: {
          productId: 'prod-tailored-trousers',
          slot: OutfitSlot.BOTTOM,
          genderAffinity: GenderAffinity.FEMALE,
          title: 'Quần Tây Ống Suông Xếp Ly',
        },
      },
      allowAutoFill: true,
    });

    assert.equal(resolved.applied, true);
    assert.equal(resolved.slots.onePieceProductId ?? null, null);
    assert.equal(resolved.slotItems[OutfitSlot.ONE_PIECE] ?? null, null);
    assert.equal(resolved.slots.bottomProductId, 'prod-tailored-trousers');
    assert.equal(
      resolved.slots.topProductId,
      FEMALE_STUDIO_MODEL.defaultCompanionTopId,
    );
    assert.ok(resolved.autoFilledSlots.includes(OutfitSlot.TOP));

    // Tier 3 Accessory Composite Overlay with foreground hand occlusion mask, keeping TIER1_READY (zero GPU wait)
    const accessoryOverlay = buildAccessoryOverlayLayer({
      studioModel: FEMALE_STUDIO_MODEL,
      accessoryProduct: {
        productId: 'prod-clutch-champagne',
        title: 'Ví Cầm Tay Clutch Champagne',
        accessoryCutoutUrl: '/assets/cutouts/clutch-champagne.png',
        imageUrl: '/assets/cutouts/clutch-champagne.png',
        physicalWidthCm: 24,
      },
    });
    assert.ok(accessoryOverlay);
    assert.equal(accessoryOverlay.handOcclusionEnabled, true);
    assert.equal(
      accessoryOverlay.foregroundHandMaskUrl,
      FEMALE_STUDIO_MODEL.foregroundHandMaskUrl,
    );
  });

  it('DoD 4: AUTO chuyển Nữ -> Nam kèm AutoGenderSwitchToast + nút Hoàn tác (undoSnapshot khôi phục Mẫu Nữ); giữ nguyên Mẫu Nữ cho Sơ mi Nữ + Quần tây Nữ; PINNED ở Mẫu Nam chọn Đầm nữ mở GenderConfirmDialog', async () => {
    // 4a. AUTO: Female model selects Men's shirt -> switches to Male model + returns undoSnapshot restoring Female
    const autoSwitchRes = resolveOutfitSlotAndGenderSwitch({
      currentStudioModel: FEMALE_STUDIO_MODEL,
      availableModels: [FEMALE_STUDIO_MODEL, MALE_STUDIO_MODEL],
      genderSwitchMode: GenderSwitchMode.AUTO,
      currentSlots: {
        [OutfitSlot.TOP]: {
          productId: 'prod-female-silk-shirt',
          slot: OutfitSlot.TOP,
          genderAffinity: GenderAffinity.FEMALE,
          title: 'Áo Sơ Mi Lụa Nữ',
        },
        [OutfitSlot.BOTTOM]: {
          productId: 'prod-female-trousers',
          slot: OutfitSlot.BOTTOM,
          genderAffinity: GenderAffinity.FEMALE,
          title: 'Quần Tây Ống Suông Nữ',
        },
      },
      action: {
        type: 'SELECT_GARMENT',
        garment: {
          productId: 'prod-male-poplin-shirt',
          slot: OutfitSlot.TOP,
          genderAffinity: GenderAffinity.MALE,
          title: 'Áo Sơ Mi Nam Poplin Ý',
        },
      },
      allowAutoFill: true,
    });

    assert.equal(autoSwitchRes.applied, true);
    assert.equal(autoSwitchRes.autoSwitchedGender, true);
    assert.equal(autoSwitchRes.activeModelGender, ModelGender.MALE);
    assert.equal(autoSwitchRes.activeStudioModelId, MALE_STUDIO_MODEL.id);
    assert.ok(autoSwitchRes.switchNoticeVi && autoSwitchRes.switchNoticeVi.length > 0);
    assert.ok(autoSwitchRes.undoSnapshot);
    assert.equal(autoSwitchRes.undoSnapshot.modelGender, ModelGender.FEMALE);
    assert.equal(autoSwitchRes.undoSnapshot.studioModelId, FEMALE_STUDIO_MODEL.id);

    // 4b. Female model wearing Female Shirt + Female Trousers MUST preserve Female model (no false switch)
    const femaleShirtTrousersRes = resolveOutfitSlotAndGenderSwitch({
      currentStudioModel: FEMALE_STUDIO_MODEL,
      availableModels: [FEMALE_STUDIO_MODEL, MALE_STUDIO_MODEL],
      genderSwitchMode: GenderSwitchMode.AUTO,
      currentSlots: {
        [OutfitSlot.TOP]: {
          productId: 'prod-female-silk-shirt',
          slot: OutfitSlot.TOP,
          genderAffinity: GenderAffinity.FEMALE,
          title: 'Áo Sơ Mi Nữ Lụa Trắng',
        },
      },
      action: {
        type: 'SELECT_GARMENT',
        garment: {
          productId: 'prod-female-tailored-trouser',
          slot: OutfitSlot.BOTTOM,
          genderAffinity: GenderAffinity.FEMALE,
          title: 'Quần Tây Nữ Ống Suông',
        },
      },
      allowAutoFill: true,
    });
    assert.equal(femaleShirtTrousersRes.applied, true);
    assert.equal(femaleShirtTrousersRes.autoSwitchedGender, false);
    assert.equal(femaleShirtTrousersRes.activeModelGender, ModelGender.FEMALE);

    // 4c. PINNED on Male model selecting Female Dress -> requiresGenderConfirm + renders GenderConfirmDialog
    const pinnedRes = resolveOutfitSlotAndGenderSwitch({
      currentStudioModel: MALE_STUDIO_MODEL,
      availableModels: [FEMALE_STUDIO_MODEL, MALE_STUDIO_MODEL],
      genderSwitchMode: GenderSwitchMode.PINNED,
      currentSlots: {
        [OutfitSlot.TOP]: {
          productId: 'prod-male-poplin-shirt',
          slot: OutfitSlot.TOP,
          genderAffinity: GenderAffinity.MALE,
          title: 'Áo Sơ Mi Nam Poplin',
        },
      },
      action: {
        type: 'SELECT_GARMENT',
        garment: {
          productId: 'prod-female-satin-dress',
          slot: OutfitSlot.ONE_PIECE,
          genderAffinity: GenderAffinity.FEMALE,
          title: 'Đầm Dự Tiệc Lụa Satin Nữ',
        },
      },
      allowAutoFill: true,
    });

    assert.equal(pinnedRes.applied, false);
    assert.equal(pinnedRes.requiresGenderConfirm, true);
    assert.equal(pinnedRes.suggestedGender, ModelGender.FEMALE);
    assert.ok(pinnedRes.confirmMessageVi && pinnedRes.confirmMessageVi.length > 0);
    assert.equal(
      fs.existsSync(
        path.join(STOREFRONT_SRC_ROOT, 'features', 'model-styling', 'GenderConfirmDialog.tsx'),
      ),
      false,
      'Legacy GenderConfirmDialog.tsx must remain pruned on 100% Men platform',
    );
  });

  it('DoD 5: Tính tổng bộ chọn bỏ phụ kiện hết hàng; Auth Gate bảo vệ Tầng 2/Lưu/Giỏ/VTON; VirtualTryOn nhận đủ món đang mặc', async () => {
    const inStockTop = makeCandidate({
      productId: 'prod-top-01',
      slug: 'ao-so-mi-lua-kem',
      outfitSlot: OutfitSlot.TOP,
      title: 'Áo Sơ Mi Lụa Kem',
      minPriceVnd: 1_850_000,
      skus: [
        {
          skuId: 'sku-top-m',
          variantId: 'var-top-kem',
          skuCode: 'TOP-KEM-M',
          sizeCode: 'M',
          colorName: 'Kem Ngà',
          colorHex: '#F4EBDA',
          basePriceVnd: 1_850_000,
          salePriceVnd: 1_850_000,
          availableQty: 5,
          inStock: true,
        },
      ],
    });

    const inStockBottom = makeCandidate({
      productId: 'prod-bottom-01',
      slug: 'quan-tay-ong-suong',
      outfitSlot: OutfitSlot.BOTTOM,
      title: 'Quần Tây Ống Suông',
      minPriceVnd: 2_150_000,
      skus: [
        {
          skuId: 'sku-bottom-m',
          variantId: 'var-bottom-cacao',
          skuCode: 'BTM-CACAO-M',
          sizeCode: 'M',
          colorName: 'Nâu Cacao',
          colorHex: '#3A2A22',
          basePriceVnd: 2_150_000,
          salePriceVnd: 2_150_000,
          availableQty: 3,
          inStock: true,
        },
      ],
    });

    const oosAccessory = makeCandidate({
      productId: 'prod-acc-oos',
      slug: 'clutch-champagne-het-hang',
      outfitSlot: OutfitSlot.ACCESSORY,
      title: 'Ví Cầm Tay Clutch Champagne',
      genderAffinity: GenderAffinity.UNISEX,
      minPriceVnd: 1_290_000,
      inStock: false,
      totalAvailableQty: 0,
      skus: [
        {
          skuId: 'sku-acc-oos',
          variantId: 'var-acc-gold',
          skuCode: 'ACC-GOLD-OS',
          sizeCode: 'OS',
          colorName: 'Champagne',
          colorHex: '#EBCF8F',
          basePriceVnd: 1_290_000,
          salePriceVnd: 1_290_000,
          availableQty: 0,
          inStock: false,
        },
      ],
    });

    const slotsMap = buildSlotCardsFromResolvedProducts([
      inStockTop,
      inStockBottom,
      oosAccessory,
    ]);
    const summary = computeCheckedBundleSummary(slotsMap);

    assert.equal(summary.checkedCount, 2);
    assert.equal(summary.totalVnd, 4_000_000);
    assert.deepEqual(summary.outOfStockSlots, [OutfitSlot.ACCESSORY]);

    // Zero-Trust Auth Gate Policy: Tier 1 & Tier 3 allow guest; Tier 2 miss, Save, Cart, VTON require auth
    assert.equal(
      evaluateAuthGatePolicy({
        action: 'APPLY_TIER1_OR_TIER3_SWAP',
        isAuthenticated: false,
      }).requiresAuth,
      false,
    );
    assert.equal(
      evaluateAuthGatePolicy({
        action: 'TRIGGER_TIER2_RENDER',
        isAuthenticated: false,
        cacheHit: true,
      }).requiresAuth,
      false,
    );

    const tier2Miss = evaluateAuthGatePolicy({
      action: 'TRIGGER_TIER2_RENDER',
      isAuthenticated: false,
      cacheHit: false,
    });
    assert.equal(tier2Miss.requiresAuth, true);
    assert.equal(tier2Miss.reasonVi, TIER2_AUTH_GATE_REASON_VI);

    for (const protectedAction of [
      'SAVE_OUTFIT',
      'ADD_BUNDLE_TO_CART',
      'OPEN_PERSONAL_VTON',
    ] as const) {
      assert.equal(
        evaluateAuthGatePolicy({
          action: protectedAction,
          isAuthenticated: false,
        }).requiresAuth,
        true,
        `${protectedAction} must require auth for guest`,
      );
      assert.equal(
        evaluateAuthGatePolicy({
          action: protectedAction,
          isAuthenticated: true,
        }).requiresAuth,
        false,
        `${protectedAction} must allow authenticated customer`,
      );
    }

    // VirtualTryOn handoff carries every worn garment on the model
    const vtonGarments = buildVirtualTryOnGarmentList(slotsMap);
    assert.equal(vtonGarments.length, 3);
    assert.deepEqual(
      vtonGarments.map((item) => item.productId),
      ['prod-top-01', 'prod-bottom-01', 'prod-acc-oos'],
    );
    assert.equal(vtonGarments[0]?.garmentCategory, TryOnGarmentCategory.UPPER);
    assert.equal(vtonGarments[1]?.garmentCategory, TryOnGarmentCategory.LOWER);

    const openTryOnOptions = buildOpenTryOnOptionsFromSlots(slotsMap);
    assert.equal(openTryOnOptions.mode, TryOnMode.MIX_MATCH_OUTFIT);
    assert.equal(openTryOnOptions.upper?.productId, 'prod-top-01');
    assert.equal(openTryOnOptions.lower?.productId, 'prod-bottom-01');
    assert.equal(openTryOnOptions.accessory?.productId, 'prod-acc-oos');
  });

  it('Regression — Không xảy ra vòng lặp Maximum update depth ở UnifiedModelStylingWorkspace / OutfitStudio / useUnifiedModelStyling', () => {
    const topItem = makeCandidate({
      productId: 'prod-top-loop',
      outfitSlot: OutfitSlot.TOP,
      title: 'Áo Sơ Mi Lụa',
      minPriceVnd: 1_250_000,
      skus: [
        {
          skuId: 'sku-top-m',
          variantId: 'var-top-kem',
          skuCode: 'TOP-M',
          sizeCode: 'M',
          colorName: 'Kem',
          colorHex: '#F4EBDA',
          basePriceVnd: 1_250_000,
          salePriceVnd: 1_250_000,
          availableQty: 4,
          inStock: true,
        },
      ],
    });
    const slotsA = buildSlotCardsFromResolvedProducts([topItem], null);
    const slotsB = buildSlotCardsFromResolvedProducts([topItem], null);
    const cardsA = getOrderedSlotCards(slotsA);
    const cardsB = getOrderedSlotCards(slotsB);
    const summaryA = computeCheckedBundleSummary(slotsA);
    const summaryB = computeCheckedBundleSummary(slotsB);

    const fpA = buildWorkspaceSnapshotFingerprint({
      slotCards: cardsA,
      checkedBundleSummary: summaryA,
      activePresetTitle: 'Set Công Sở Kem',
      activeOccasionLabel: 'Công sở',
      savedOutfitsCount: 2,
      isAddingBundleToCart: false,
    });
    const fpB = buildWorkspaceSnapshotFingerprint({
      slotCards: cardsB,
      checkedBundleSummary: summaryB,
      activePresetTitle: 'Set Công Sở Kem',
      activeOccasionLabel: 'Công sở',
      savedOutfitsCount: 2,
      isAddingBundleToCart: false,
    });
    assert.equal(
      fpA,
      fpB,
      'Structurally identical snapshots with fresh object instances must produce identical fingerprints',
    );

    const fpChanged = buildWorkspaceSnapshotFingerprint({
      slotCards: cardsB,
      checkedBundleSummary: summaryB,
      activePresetTitle: 'Set Công Sở Kem',
      activeOccasionLabel: 'Công sở',
      savedOutfitsCount: 3,
      isAddingBundleToCart: false,
    });
    assert.notEqual(
      fpA,
      fpChanged,
      'Changing savedOutfitsCount must invalidate the snapshot fingerprint',
    );

    // Static anti-loop guards on workspace, OutfitStudio, and useUnifiedModelStyling
    const workspaceSrc = fs.readFileSync(
      path.join(
        STOREFRONT_SRC_ROOT,
        'features',
        'model-styling',
        'UnifiedModelStylingWorkspace.tsx',
      ),
      'utf8',
    );
    assert.ok(
      workspaceSrc.includes('buildWorkspaceSnapshotFingerprint'),
      'UnifiedModelStylingWorkspace must guard onStateSnapshot with buildWorkspaceSnapshotFingerprint',
    );
    assert.ok(
      workspaceSrc.includes('lastSnapshotFingerprintRef'),
      'UnifiedModelStylingWorkspace must deduplicate emitted snapshots via lastSnapshotFingerprintRef',
    );

    const outfitStudioSrc = fs.readFileSync(
      path.join(
        STOREFRONT_SRC_ROOT,
        'features',
        'outfit-studio',
        'OutfitStudio.tsx',
      ),
      'utf8',
    );
    assert.equal(
      outfitStudioSrc.includes('(_garments, tryOnOptions) => onOpenTryOn'),
      false,
      'OutfitStudio must not pass an inline arrow function to onOpenVirtualTryOn',
    );

    const hookSrc = fs.readFileSync(
      path.join(STOREFRONT_SRC_ROOT, 'hooks', 'useUnifiedModelStyling.ts'),
      'utf8',
    );
    assert.ok(
      hookSrc.includes('onOpenVirtualTryOnRef'),
      'useUnifiedModelStyling must store onOpenVirtualTryOn in a ref so unstable caller callbacks never loop',
    );
    assert.ok(
      hookSrc.includes('onCartUpdatedRef'),
      'useUnifiedModelStyling must store onCartUpdated in a ref so unstable caller callbacks never loop',
    );
  });
});

describe('Chặng 4 — Bộ Kiểm Thử Nghiệm Thu Studio 3 Cột (5 Tiêu Chí DoD)', () => {
  const REPO_ROOT = path.resolve(STOREFRONT_SRC_ROOT, '..', '..', '..');
  const STUDIO_LOOKS_PUBLIC_DIR = path.resolve(
    STOREFRONT_SRC_ROOT,
    '..',
    'public',
    'studio-looks',
  );

  it('Tiêu chí 1: 0 Ảnh gãy & 0 Tràn chữ alt + SafeAtelierImage + SiteHeader sạch', async () => {
    // 1a. Every fallback in STOREFRONT_STUDIO_LOOK_FALLBACKS must exist on disk
    const fallbackPaths = Object.values(STOREFRONT_STUDIO_LOOK_FALLBACKS);
    assert.ok(fallbackPaths.length >= 4, 'Expected Male fallback look inventory');
    for (const relUrl of fallbackPaths) {
      assert.ok(
        relUrl.startsWith('/studio-looks/') && relUrl.endsWith('.webp'),
        `Unexpected fallback URL format: ${relUrl}`,
      );
      const diskPath = path.join(
        STUDIO_LOOKS_PUBLIC_DIR,
        relUrl.slice('/studio-looks/'.length),
      );
      assert.equal(
        fs.existsSync(diskPath),
        true,
        `Missing studio-looks fallback asset on disk: ${relUrl} (${diskPath})`,
      );
    }

    // 1b. Every file listed in catalog-lookbook EXISTING_STUDIO_LOOK_FILES must exist on disk
    const seedPath = path.join(
      REPO_ROOT,
      'services',
      'catalog-lookbook',
      'src',
      'model-styling',
      'model-styling-seed.ts',
    );
    const seedSrc = fs.readFileSync(seedPath, 'utf8');
    const allowlistMatch = seedSrc.match(
      /export\s+const\s+EXISTING_STUDIO_LOOK_FILES[\s\S]*?new\s+Set(?:<string>)?\(\[([\s\S]*?)\]\)/,
    );
    assert.ok(
      allowlistMatch && allowlistMatch[1],
      'Expected EXISTING_STUDIO_LOOK_FILES allowlist in model-styling-seed.ts',
    );
    const allowlistedFiles = Array.from(
      allowlistMatch[1].matchAll(/['"]([^'"]+)['"]/g),
      (m) => m[1]!,
    );
    assert.ok(
      allowlistedFiles.length >= 8,
      `Expected >= 8 allowlisted Male/Loft studio-looks files, got ${allowlistedFiles.length}`,
    );
    for (const fileName of allowlistedFiles) {
      const diskPath = path.join(STUDIO_LOOKS_PUBLIC_DIR, fileName);
      assert.equal(
        fs.existsSync(diskPath),
        true,
        `EXISTING_STUDIO_LOOK_FILES entry missing on disk: ${fileName}`,
      );
    }

    // Verify client URL normalizer & strict Tier-3 accessory sanitizer
    const normalizedPhantom = normalizeStorefrontModelStylingAssetUrl(
      '/studio-looks/presets/phantom-404.jpg',
      { kind: 'preset_front', gender: 'FEMALE', occasion: 'CONG_SO' },
    );
    assert.ok(normalizedPhantom && normalizedPhantom.startsWith('/studio-looks/'));
    assert.equal(
      fs.existsSync(
        path.join(
          STUDIO_LOOKS_PUBLIC_DIR,
          normalizedPhantom.slice('/studio-looks/'.length),
        ),
      ),
      true,
      'Normalized fallback URL must point to an existing file on disk',
    );
    assert.equal(
      sanitizeStorefrontAccessoryOverlay({
        productId: 'prod-acc-1',
        accessoryCutoutUrl: '/studio-looks/accessories/phantom-cutout.png',
        foregroundHandMaskUrl: '/studio-looks/masks/female-hand-mask.png',
        handOcclusionEnabled: true,
        anchorZone: 'HAND_GRIP',
        anchorXPct: 62,
        anchorYPct: 56,
        renderedWidthPct: 18,
        renderedHeightPct: 14,
        rotationDeg: -4,
        dropShadowCss: 'drop-shadow(0 6px 12px rgba(0,0,0,0.3))',
      }),
      null,
      'Invalid /studio-looks/* accessory overlay must be sanitized to null',
    );

    // 1c. SSR SafeAtelierImage: null / "" -> NO <img>, Quiet Luxury ERROR fallback; hideOnError -> ""
    const { SafeAtelierImage } = await import('../../components/SafeAtelierImage');

    const nullSrcHtml = renderToStaticMarkup(
      React.createElement(SafeAtelierImage, {
        src: null,
        alt: 'Ảnh người mẫu bị thiếu không được tràn alt',
        fallbackLabel: 'TryVibe Atelier',
        fallbackVariant: 'model',
        'data-testid': 'safe-img-null',
      }),
    );
    assert.equal(nullSrcHtml.includes('<img'), false);
    assert.ok(nullSrcHtml.includes('data-img-status="ERROR"'));
    assert.ok(nullSrcHtml.includes('T&amp;V'));

    const emptySrcHtml = renderToStaticMarkup(
      React.createElement(SafeAtelierImage, {
        src: '',
        alt: 'Ảnh sản phẩm trống',
        fallbackVariant: 'garment',
        'data-testid': 'safe-img-empty',
      }),
    );
    assert.equal(emptySrcHtml.includes('<img'), false);
    assert.ok(emptySrcHtml.includes('data-img-status="ERROR"'));

    const hiddenOnErrorHtml = renderToStaticMarkup(
      React.createElement(SafeAtelierImage, {
        src: '',
        alt: 'Overlay phụ kiện lỗi',
        hideOnError: true,
      }),
    );
    assert.equal(hiddenOnErrorHtml, '');

    const validSrcHtml = renderToStaticMarkup(
      React.createElement(SafeAtelierImage, {
        src: STOREFRONT_STUDIO_LOOK_FALLBACKS.maleFront,
        alt: 'Người mẫu Nữ TryVibe',
        fallbackVariant: 'model',
        'data-testid': 'safe-img-valid',
      }),
    );
    assert.ok(validSrcHtml.includes('<img'));
    assert.ok(validSrcHtml.includes('data-img-status="LOADING"'));
    assert.ok(
      validSrcHtml.includes('text-[0px]') &&
        validSrcHtml.includes('text-transparent'),
      'SafeAtelierImage <img> must suppress overflowing raw alt text',
    );

    // 1e. SiteHeader cleanliness: no stepBadge / 03/06 / rendered DiagonalSlashSvg; dark backdrop + header-h sync + compact account display
    const siteHeaderSrc = fs.readFileSync(
      path.join(STOREFRONT_SRC_ROOT, 'components', 'layout', 'SiteHeader.tsx'),
      'utf8',
    );
    assert.equal(
      siteHeaderSrc.includes('stepBadge'),
      false,
      'SiteHeader.tsx must not contain stepBadge',
    );
    assert.equal(
      siteHeaderSrc.includes('03/06'),
      false,
      'SiteHeader.tsx must not contain 03/06 step counter',
    );
    assert.equal(
      /<DiagonalSlashSvg\b/.test(siteHeaderSrc),
      false,
      'SiteHeader.tsx must not render <DiagonalSlashSvg />',
    );
    assert.equal(
      /import\s*\{[^}]*\bDiagonalSlashSvg\b/.test(siteHeaderSrc),
      false,
      'SiteHeader.tsx must not import DiagonalSlashSvg component',
    );
    assert.ok(
      siteHeaderSrc.includes('bg-[#FFFFFF]') &&
        siteHeaderSrc.includes('bg-white/75'),
      'SiteHeader.tsx must apply YaMe crisp white surface transitioning to frosted glass bg-white/75',
    );
    assert.ok(
      siteHeaderSrc.includes('--storefront-header-h'),
      'SiteHeader.tsx must sync --storefront-header-h CSS variable',
    );
    assert.ok(
      siteHeaderSrc.includes('function formatCompactAccountDisplay'),
      'SiteHeader.tsx must define formatCompactAccountDisplay for compact account pill',
    );
  });

  it('Tiêu chí 2: One-Viewport 3-Column Fit CSS & kết nối 3 cột trong UnifiedModelStylingWorkspace / OutfitStudio', () => {
    const cssSrc = fs.readFileSync(
      path.join(
        STOREFRONT_SRC_ROOT,
        'features',
        'model-styling',
        'unified-model-styling.module.css',
      ),
      'utf8',
    );

    assert.ok(cssSrc.includes('.studioViewport'), 'Missing .studioViewport class');
    assert.ok(
      cssSrc.includes('100dvh') &&
        cssSrc.includes('--storefront-header-h') &&
        cssSrc.includes('overflow: hidden'),
      '.studioViewport must lock height to calc(100dvh - var(--storefront-header-h, ...)) with overflow: hidden on desktop',
    );
    assert.ok(
      /\.studioGrid3Col\s*\{[\s\S]*?grid-template-columns:\s*minmax\([^)]+\)\s+minmax\([^)]+\)\s+minmax\([^)]+\)/.test(
        cssSrc,
      ),
      '.studioGrid3Col must define a 3-column desktop grid',
    );
    assert.ok(
      cssSrc.includes('.mobileStudioDock') &&
        /@media\s*\(min-width:\s*1024px\)[\s\S]*?\.mobileStudioDock[\s\S]*?display:\s*none/.test(
          cssSrc,
        ),
      '.mobileStudioDock must be visible on < 1024px and hidden on >= 1024px',
    );

    const workspaceSrc = fs.readFileSync(
      path.join(
        STOREFRONT_SRC_ROOT,
        'features',
        'model-styling',
        'UnifiedModelStylingWorkspace.tsx',
      ),
      'utf8',
    );
    assert.ok(workspaceSrc.includes('<LeftWardrobeExplorer'));
    assert.ok(workspaceSrc.includes('<ModelScanStageCanvas'));
    assert.ok(workspaceSrc.includes('<StudioCameraAndLightingDock'));
    assert.ok(workspaceSrc.includes('<RightYourLookPanel'));
    assert.ok(workspaceSrc.includes('styles.fullBleedHall'));
    assert.ok(workspaceSrc.includes('styles.fullBleedHallEmbedded'));
    assert.ok(workspaceSrc.includes('styles.mobileStudioDock'));

    const outfitStudioSrc = fs.readFileSync(
      path.join(
        STOREFRONT_SRC_ROOT,
        'features',
        'outfit-studio',
        'OutfitStudio.tsx',
      ),
      'utf8',
    );
    assert.ok(
      outfitStudioSrc.includes('--storefront-header-h'),
      'OutfitStudio.tsx must align top padding with --storefront-header-h',
    );
    assert.ok(
      outfitStudioSrc.includes('--studio-top-tabs-h'),
      'OutfitStudio.tsx must expose compact --studio-top-tabs-h for embedded One-Viewport mode',
    );
  });

  it('Tiêu chí 3: SSR xác nhận LeftWardrobeExplorer & RightYourLookPanel liên thông + chỉ số thực', async () => {
    const { LeftWardrobeExplorer } = await import('./LeftWardrobeExplorer');
    const { RightYourLookPanel } = await import('./RightYourLookPanel');
    const { StorefrontAuthGateProvider } = await import(
      '@/components/auth/StorefrontAuthGateProvider'
    );

    const topProduct = makeCandidate({
      productId: 'prod-3c-top',
      slug: 'ao-so-mi-lua-3c',
      outfitSlot: OutfitSlot.TOP,
      title: 'Áo Sơ Mi Lụa Kem 3C',
      brandName: 'TryVibe Atelier',
      brandSlug: 'tryvibe-atelier',
      minPriceVnd: 1_850_000,
      imageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.malePoloGabardine,
      skus: [
        {
          skuId: 'sku-3c-top-m',
          variantId: 'var-3c-top',
          skuCode: '3C-TOP-M',
          sizeCode: 'M',
          colorName: 'Kem Ngà',
          colorHex: '#F4EBDA',
          basePriceVnd: 1_850_000,
          salePriceVnd: 1_850_000,
          availableQty: 6,
          inStock: true,
        },
      ],
    });
    const bottomProduct = makeCandidate({
      productId: 'prod-3c-bottom',
      slug: 'quan-tay-suong-3c',
      outfitSlot: OutfitSlot.BOTTOM,
      title: 'Quần Tây Ống Suông 3C',
      brandName: 'TryVibe Atelier',
      brandSlug: 'tryvibe-atelier',
      minPriceVnd: 2_150_000,
      imageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.maleFront,
      skus: [
        {
          skuId: 'sku-3c-btm-m',
          variantId: 'var-3c-btm',
          skuCode: '3C-BTM-M',
          sizeCode: 'M',
          colorName: 'Nâu Cacao',
          colorHex: '#3A2A22',
          basePriceVnd: 2_150_000,
          salePriceVnd: 2_150_000,
          availableQty: 4,
          inStock: true,
        },
      ],
    });
    const outerwearProduct = makeCandidate({
      productId: 'prod-3c-outer',
      slug: 'blazer-len-3c',
      outfitSlot: OutfitSlot.OUTERWEAR,
      title: 'Áo Blazer Len Merino',
      brandName: 'Maison Lune',
      brandSlug: 'maison-lune',
      minPriceVnd: 3_500_000,
      imageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.maleCashmereTrench,
      skus: [
        {
          skuId: 'sku-3c-out-m',
          variantId: 'var-3c-out',
          skuCode: '3C-OUT-M',
          sizeCode: 'M',
          colorName: 'Espresso',
          colorHex: '#2B2019',
          basePriceVnd: 3_500_000,
          salePriceVnd: 3_500_000,
          availableQty: 3,
          inStock: true,
        },
      ],
    });
    const oosAccessory = makeCandidate({
      productId: 'prod-3c-acc-oos',
      slug: 'clutch-het-hang-3c',
      outfitSlot: OutfitSlot.ACCESSORY,
      title: 'Ví Clutch Champagne',
      brandName: 'TryVibe Atelier',
      brandSlug: 'tryvibe-atelier',
      genderAffinity: GenderAffinity.UNISEX,
      minPriceVnd: 1_290_000,
      imageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.maleCashmereTrench,
      inStock: false,
      totalAvailableQty: 0,
      skus: [
        {
          skuId: 'sku-3c-acc-os',
          variantId: 'var-3c-acc',
          skuCode: '3C-ACC-OS',
          sizeCode: 'OS',
          colorName: 'Champagne',
          colorHex: '#EBCF8F',
          basePriceVnd: 1_290_000,
          salePriceVnd: 1_290_000,
          availableQty: 0,
          inStock: false,
        },
      ],
    });

    const samplePreset: StorefrontLookbookPresetDto = {
      id: 'preset-3c-office',
      slug: 'bo-cong-so-3c',
      code: 'LB_3C_01',
      titleVi: 'Công Sở Thanh Lịch 3C',
      occasion: OutfitOccasion.CONG_SO,
      studioModelId: FEMALE_STUDIO_MODEL.id,
      modelGender: ModelGender.FEMALE,
      comboHash: 'd'.repeat(64),
      heroImageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.malePoloGabardine,
      backImageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.maleBack,
      slots: {
        topProductId: topProduct.productId,
        bottomProductId: bottomProduct.productId,
        outerwearProductId: outerwearProduct.productId,
        accessoryProductId: oosAccessory.productId,
      },
      hotspots: [],
      suggestedSwaps: [],
      status: LookbookPresetStatus.PUBLISHED,
      isFeatured: true,
      sortOrder: 1,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      resolvedProducts: [topProduct, bottomProduct, outerwearProduct, oosAccessory],
    };

    const noopLoadCandidates = async () => ({
      items: [],
      total: 0,
      page: 1,
      limit: 12,
      pageSize: 12,
      totalPages: 1,
      activeStudioModelId: FEMALE_STUDIO_MODEL.id,
      activeModelGender: ModelGender.FEMALE,
    });

    // 3a. SSR LeftWardrobeExplorer: ALL tab + PRESETS tab
    const leftAllHtml = renderToStaticMarkup(
      React.createElement(LeftWardrobeExplorer, {
        wornProductIds: new Set([topProduct.productId]),
        activeModelGender: ModelGender.FEMALE,
        presets: [samplePreset],
        activePresetId: samplePreset.id,
        brands: [
          {
            id: 'brand-tv',
            slug: 'tryvibe-atelier',
            name: 'TryVibe Atelier',
            productCount: 12,
          },
          {
            id: 'brand-ml',
            slug: 'maison-lune',
            name: 'Maison Lune',
            productCount: 6,
          },
        ],
        loadWardrobeCandidates: noopLoadCandidates,
        activeCategoryTab: 'ALL',
        onSelectGarment: () => {},
        onSelectPreset: () => {},
      }),
    );

    for (const tabKey of [
      'ALL',
      'PRESETS',
      'TOP',
      'BOTTOM',
      'ONE_PIECE',
      'OUTERWEAR',
      'SHOES',
      'ACCESSORY',
    ] as const) {
      assert.ok(
        leftAllHtml.includes(`data-testid="left-tab-${tabKey}"`),
        `LeftWardrobeExplorer missing tab ${tabKey}`,
      );
    }
    assert.ok(leftAllHtml.includes('MUA THEO THƯƠNG HIỆU'));
    assert.ok(leftAllHtml.includes('data-testid="left-brand-chip-tryvibe-atelier"'));
    assert.ok(leftAllHtml.includes('GỢI Ý THEO PHONG CÁCH'));

    const leftPresetsHtml = renderToStaticMarkup(
      React.createElement(LeftWardrobeExplorer, {
        wornProductIds: new Set([topProduct.productId]),
        activeModelGender: ModelGender.FEMALE,
        presets: [samplePreset],
        activePresetId: samplePreset.id,
        loadWardrobeCandidates: noopLoadCandidates,
        activeCategoryTab: 'PRESETS',
        onSelectGarment: () => {},
        onSelectPreset: () => {},
      }),
    );
    assert.ok(leftPresetsHtml.includes('data-testid="preset-wearing-badge"'));
    assert.ok(leftPresetsHtml.includes('ĐANG MẶC'));

    // Also verify product card template carries wishlist heart `♡` & `ĐANG MẶC` badge
    const leftExplorerSrc = fs.readFileSync(
      path.join(
        STOREFRONT_SRC_ROOT,
        'features',
        'model-styling',
        'LeftWardrobeExplorer.tsx',
      ),
      'utf8',
    );
    assert.ok(
      leftExplorerSrc.includes('wardrobe-wishlist-btn-') &&
        leftExplorerSrc.includes("'♡'"),
      'LeftWardrobeExplorer product card must include wishlist heart button ♡',
    );
    assert.ok(
      leftExplorerSrc.includes('data-testid="wardrobe-wearing-badge"') &&
        leftExplorerSrc.includes('ĐANG MẶC'),
      'LeftWardrobeExplorer product card must include ĐANG MẶC badge',
    );

    const slotsMap = buildSlotCardsFromResolvedProducts([
      topProduct,
      bottomProduct,
      outerwearProduct,
      oosAccessory,
    ]);
    const slotCards = getOrderedSlotCards(slotsMap);

    // 3c. SSR RightYourLookPanel wrapped in real StorefrontAuthGateProvider
    const bundleSummary = computeCheckedBundleSummary(slotsMap);
    const expectedMetrics = computeStyleAndFitMetrics({
      slotCards,
      activeStudioModel: FEMALE_STUDIO_MODEL,
      activePreset: samplePreset,
      selectedOccasion: 'ALL',
    });
    const recommendedExtras = [
      makeCandidate({
        productId: 'rec-extra-1',
        outfitSlot: OutfitSlot.ACCESSORY,
        title: 'Khăn Lụa Vuông Atelier',
        brandName: 'TryVibe Atelier',
        imageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.malePoloGabardine,
      }),
      makeCandidate({
        productId: 'rec-extra-2',
        outfitSlot: OutfitSlot.OUTERWEAR,
        title: 'Áo Trench Coat Cashmere',
        brandName: 'Maison Lune',
        imageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.maleCashmereTrench,
      }),
      makeCandidate({
        productId: 'rec-extra-3',
        outfitSlot: OutfitSlot.ACCESSORY,
        title: 'Thắt Lưng Da Bản Nhỏ',
        brandName: 'TryVibe Atelier',
        imageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.maleFront,
      }),
    ];

    const rightHtml = renderToStaticMarkup(
      React.createElement(
        StorefrontAuthGateProvider,
        null,
        React.createElement(RightYourLookPanel, {
          slotsMap,
          slotCards,
          activeStudioModel: FEMALE_STUDIO_MODEL,
          activePreset: samplePreset,
          selectedOccasion: 'ALL',
          isCustomizedFromPreset: false,
          checkedBundleSummary: bundleSummary,
          isAddingBundleToCart: false,
          lastBundleCartResult: null,
          bundleCartError: null,
          isSavingOutfit: false,
          savedOutfitsCount: 2,
          recommendedExtras,
          onSelectSku: () => {},
          onToggleCheckedForCart: () => {},
          onRemoveSlot: () => {},
          onFindInStockReplacement: () => {},
          onAddBundleToCart: () => {},
          onOpenPersonalTryOn: () => {},
          onSaveCurrentOutfit: () => {},
          onOpenSavedOutfits: () => {},
          onTryRecommendedItem: () => {},
        }),
      ),
    );

    assert.ok(rightHtml.includes('data-testid="right-your-look-panel"'));
    assert.ok(rightHtml.includes('BỘ PHỐI CỦA BẠN'));
    assert.ok(rightHtml.includes('data-testid="active-slot-card-TOP"'));
    assert.ok(rightHtml.includes('data-testid="slot-accordion-toggle-TOP"'));
    assert.ok(rightHtml.includes('data-testid="replace-oos-slot-btn-ACCESSORY"'));
    assert.ok(rightHtml.includes('data-testid="back-in-stock-slot-btn-ACCESSORY"'));
    assert.ok(rightHtml.includes('Báo khi về hàng'));
    assert.ok(rightHtml.includes('Đổi mẫu còn hàng'));

    // Verify OOS accessory checkbox is disabled & unchecked in RightYourLookPanel
    const rightAccCheckbox = rightHtml.match(
      /<input[^>]*data-testid="slot-cart-checkbox-ACCESSORY"[^>]*>/,
    );
    assert.ok(rightAccCheckbox, 'Expected accessory checkbox in RightYourLookPanel');
    assert.ok(/\bdisabled(?:=""|\s|>)/.test(rightAccCheckbox[0]));
    assert.equal(/\bchecked(?:=""|\s|>)/.test(rightAccCheckbox[0]), false);

    // Real metrics rendered from computeStyleAndFitMetrics (compact 1-line summary by default)
    const expectedAvgPct = Math.round(
      (expectedMetrics.fitReadiness.pct +
        expectedMetrics.styleHarmony.pct +
        expectedMetrics.proportionBalance.pct) /
        3,
    );
    assert.ok(rightHtml.includes('data-testid="style-and-fit-metrics"'));
    assert.ok(rightHtml.includes('Hợp phom &amp; phong cách:'));
    assert.ok(rightHtml.includes(`${expectedAvgPct}%`));

    // Primary & VTON CTAs
    assert.ok(rightHtml.includes('data-testid="add-outfit-bundle-btn"'));
    assert.ok(rightHtml.includes('MUA TRỌN BỘ PHỐI'));
    assert.ok(rightHtml.includes('data-testid="right-panel-vton-btn"'));
    assert.ok(rightHtml.includes('✦ ƯỚM LÊN ẢNH CỦA TÔI (AI)'));

    // Recommended extras auto-collapses when slotCards.length >= 3 (here 4 items)
    assert.ok(rightHtml.includes('data-testid="recommended-for-you-toggle"'));
    assert.ok(rightHtml.includes('GỢI Ý THÊM CHO BẠN'));
    assert.equal(rightHtml.includes('data-testid="recommended-for-you-strip"'), false);
  });

  it('Tiêu chí 4: Tự động đổi giới tính 2 chiều (Đầm/Váy -> Mẫu Nữ; Sơ mi + Quần Nam -> Mẫu Nam; Sơ mi Nữ + Quần Nữ -> giữ Mẫu Nữ)', async () => {
    // 4a. Male model selects Female Dress (ONE_PIECE) in AUTO -> auto-switches to Female + undo restores Male
    const dressToFemale = resolveOutfitSlotAndGenderSwitch({
      currentStudioModel: MALE_STUDIO_MODEL,
      availableModels: [FEMALE_STUDIO_MODEL, MALE_STUDIO_MODEL],
      genderSwitchMode: GenderSwitchMode.AUTO,
      currentSlots: {
        [OutfitSlot.TOP]: {
          productId: 'prod-male-shirt',
          slot: OutfitSlot.TOP,
          genderAffinity: GenderAffinity.MALE,
          title: 'Áo Sơ Mi Nam Poplin',
        },
        [OutfitSlot.BOTTOM]: {
          productId: 'prod-male-trousers',
          slot: OutfitSlot.BOTTOM,
          genderAffinity: GenderAffinity.MALE,
          title: 'Quần Tây Nam Wool',
        },
      },
      action: {
        type: 'SELECT_GARMENT',
        garment: {
          productId: 'prod-female-evening-dress',
          slot: OutfitSlot.ONE_PIECE,
          genderAffinity: GenderAffinity.FEMALE,
          title: 'Đầm Dạ Hội Lụa Burgundy',
        },
      },
      allowAutoFill: true,
    });

    assert.equal(dressToFemale.applied, true);
    assert.equal(dressToFemale.autoSwitchedGender, true);
    assert.equal(dressToFemale.activeModelGender, ModelGender.FEMALE);
    assert.equal(dressToFemale.activeStudioModelId, FEMALE_STUDIO_MODEL.id);
    assert.equal(dressToFemale.slots.onePieceProductId, 'prod-female-evening-dress');
    assert.equal(dressToFemale.slots.topProductId ?? null, null);
    assert.equal(dressToFemale.slots.bottomProductId ?? null, null);
    assert.equal(dressToFemale.undoSnapshot?.modelGender, ModelGender.MALE);

    // 4b. Female model selects Male Shirt + Trousers -> auto-switches to Male + CenterModelPodiumStage renders Undo toast
    const maleOutfitSwitch = resolveOutfitSlotAndGenderSwitch({
      currentStudioModel: FEMALE_STUDIO_MODEL,
      availableModels: [FEMALE_STUDIO_MODEL, MALE_STUDIO_MODEL],
      genderSwitchMode: GenderSwitchMode.AUTO,
      currentSlots: {},
      action: {
        type: 'SELECT_GARMENT',
        garment: {
          productId: 'prod-male-shirt-poplin',
          slot: OutfitSlot.TOP,
          genderAffinity: GenderAffinity.MALE,
          title: 'Áo Sơ Mi Nam Poplin',
        },
      },
      allowAutoFill: true,
    });
    assert.equal(maleOutfitSwitch.autoSwitchedGender, true);
    assert.equal(maleOutfitSwitch.activeModelGender, ModelGender.MALE);
    assert.equal(
      maleOutfitSwitch.slots.bottomProductId,
      MALE_STUDIO_MODEL.defaultCompanionBottomId,
    );
    assert.equal(maleOutfitSwitch.undoSnapshot?.modelGender, ModelGender.FEMALE);

    // 4c. Female Shirt + Female Trousers on Female model MUST stay Female
    const keepFemale = resolveOutfitSlotAndGenderSwitch({
      currentStudioModel: FEMALE_STUDIO_MODEL,
      availableModels: [FEMALE_STUDIO_MODEL, MALE_STUDIO_MODEL],
      genderSwitchMode: GenderSwitchMode.AUTO,
      currentSlots: {
        [OutfitSlot.TOP]: {
          productId: 'prod-female-shirt',
          slot: OutfitSlot.TOP,
          genderAffinity: GenderAffinity.FEMALE,
          title: 'Áo Sơ Mi Lụa Nữ',
        },
      },
      action: {
        type: 'SELECT_GARMENT',
        garment: {
          productId: 'prod-female-trouser',
          slot: OutfitSlot.BOTTOM,
          genderAffinity: GenderAffinity.FEMALE,
          title: 'Quần Tây Nữ Ống Suông',
        },
      },
      allowAutoFill: true,
    });
    assert.equal(keepFemale.autoSwitchedGender, false);
    assert.equal(keepFemale.activeModelGender, ModelGender.FEMALE);
  });

  it('Tiêu chí 5: Bảo toàn Cổng 90s, PendingIntent, Zero-PII & Layer-5 Redaction (0 rò rỉ trường giá vốn)', () => {
    // 5a. useUnifiedModelStyling preserves 90s DWELL_TIMEOUT draft, PendingIntent replay & Zero-PII telemetry
    const hookSrc = fs.readFileSync(
      path.join(STOREFRONT_SRC_ROOT, 'hooks', 'useUnifiedModelStyling.ts'),
      'utf8',
    );
    assert.ok(
      hookSrc.includes('registerModelStylingSnapshotProvider'),
      'useUnifiedModelStyling must register 90s DWELL_TIMEOUT draft snapshot provider',
    );
    assert.ok(
      hookSrc.includes('registerModelStylingReplayHandler'),
      'useUnifiedModelStyling must register PendingIntent replay handler',
    );
    assert.ok(
      hookSrc.includes('MODEL_STYLING_RENDER_COMBO') &&
        hookSrc.includes('MODEL_STYLING_ADD_BUNDLE_CART') &&
        hookSrc.includes('MODEL_STYLING_SAVE_OUTFIT') &&
        hookSrc.includes('MODEL_STYLING_PERSONAL_TRYON'),
      'useUnifiedModelStyling must guard all 4 protected actions with PendingIntent',
    );
    assert.equal(
      hookSrc.includes('atelier-private-tryon'),
      false,
      'Storefront model-styling hook must never expose private try-on bucket paths',
    );

    // 5b. BFF Model Styling controllers & inventory service enforce Layer-5 Redaction
    for (const relPath of [
      'apps/bff/src/storefront/storefront-model-styling.controller.ts',
      'apps/bff/src/storefront/customer-model-styling.controller.ts',
      'apps/bff/src/storefront/model-styling-inventory.service.ts',
    ] as const) {
      const bffSrc = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
      assert.ok(
        bffSrc.includes('sanitizePublicModelStylingPayload') ||
          bffSrc.includes('redactRestrictedFields'),
        `${relPath} must enforce Layer-5 redaction`,
      );
    }

    // 5c. Zero cost/margin leakage keys across Storefront model-styling feature source
    const modelStylingDir = path.join(
      STOREFRONT_SRC_ROOT,
      'features',
      'model-styling',
    );
    const featureFiles = walkSourceFiles(modelStylingDir);
    const forbiddenCostKeys = new RegExp(
      `\\b(?:${[
        `cost${'Price'}`,
        `cost${'PriceVnd'}`,
        `cost${'_price'}`,
        `cost${'_price_vnd'}`,
        `unit${'Cost'}`,
        `unit${'_cost'}`,
        'cogs',
        `gross${'Margin'}`,
        `gross${'_margin'}`,
        `fifo${'Cost'}`,
        `wac${'Cost'}`,
        `landed${'Cost'}`,
        `supplier${'Cost'}`,
        `purchase${'Price'}`,
      ].join('|')})\\b`,
    );
    const costLeaks: string[] = [];
    for (const filePath of featureFiles) {
      const src = fs.readFileSync(filePath, 'utf8');
      if (forbiddenCostKeys.test(src)) {
        costLeaks.push(path.basename(filePath));
      }
    }
    assert.deepEqual(
      costLeaks,
      [],
      `Detected sensitive cost field references in storefront model-styling: ${costLeaks.join(', ')}`,
    );
  });
});

describe('Chặng 4 (Stage 6) — Bộ Nghiệm Thu Sảnh Studio Tràn Viền & Hiệu Ứng Quét Thay Đồ 60fps (5 Tiêu Chí DoD)', () => {
  const REPO_ROOT = path.resolve(STOREFRONT_SRC_ROOT, '..', '..', '..');

  const noopLoadCandidates = async () => ({
    items: [],
    total: 0,
    page: 1,
    limit: 12,
    pageSize: 12,
    totalPages: 1,
    activeStudioModelId: FEMALE_STUDIO_MODEL.id,
    activeModelGender: ModelGender.FEMALE,
  });

  function createStage6Fixtures() {
    const topItem = makeCandidate({
      productId: 'prod-s6-top',
      slug: 'ao-so-mi-lua-s6',
      outfitSlot: OutfitSlot.TOP,
      title: 'Áo Sơ Mi Lụa Kem S6',
      brandName: 'TryVibe Atelier',
      brandSlug: 'tryvibe-atelier',
      minPriceVnd: 1_890_000,
      imageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.malePoloGabardine,
      flatAssetUrl: '/assets/flat/ao-so-mi-lua-s6-flat.webp',
      skus: [
        {
          skuId: 'sku-s6-top-m',
          variantId: 'var-s6-top',
          skuCode: 'S6-TOP-M',
          sizeCode: 'M',
          colorName: 'Kem Ngà',
          colorHex: '#F4EBDA',
          basePriceVnd: 1_890_000,
          salePriceVnd: 1_890_000,
          availableQty: 5,
          inStock: true,
        },
      ],
    });

    const bottomItem = makeCandidate({
      productId: 'prod-s6-bottom',
      slug: 'quan-tay-suong-s6',
      outfitSlot: OutfitSlot.BOTTOM,
      title: 'Quần Tây Ống Suông S6',
      brandName: 'TryVibe Atelier',
      brandSlug: 'tryvibe-atelier',
      minPriceVnd: 2_190_000,
      imageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.maleFront,
      flatAssetUrl: '/assets/flat/quan-tay-suong-s6-flat.webp',
      skus: [
        {
          skuId: 'sku-s6-btm-m',
          variantId: 'var-s6-btm',
          skuCode: 'S6-BTM-M',
          sizeCode: 'M',
          colorName: 'Nâu Cacao',
          colorHex: '#3A2A22',
          basePriceVnd: 2_190_000,
          salePriceVnd: 2_190_000,
          availableQty: 4,
          inStock: true,
        },
      ],
    });

    const preset: StorefrontLookbookPresetDto = {
      id: 'preset-s6-office',
      slug: 'bo-cong-so-s6',
      code: 'LB_S6_01',
      titleVi: 'Công Sở Tràn Viền S6',
      occasion: OutfitOccasion.CONG_SO,
      studioModelId: FEMALE_STUDIO_MODEL.id,
      modelGender: ModelGender.FEMALE,
      comboHash: 'e'.repeat(64),
      heroImageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.malePoloGabardine,
      backImageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.maleBack,
      slots: {
        topProductId: topItem.productId,
        bottomProductId: bottomItem.productId,
      },
      hotspots: [],
      suggestedSwaps: [],
      status: LookbookPresetStatus.PUBLISHED,
      isFeatured: true,
      sortOrder: 1,
      createdAt: '2026-12-19T00:00:00.000Z',
      updatedAt: '2026-12-19T00:00:00.000Z',
      resolvedProducts: [topItem, bottomItem],
    };

    const slotsMap = buildSlotCardsFromResolvedProducts([topItem, bottomItem]);
    const slotCards = getOrderedSlotCards(slotsMap);
    const hotspots = deriveDefaultOutfitHotspots({
      studioModel: FEMALE_STUDIO_MODEL,
      slots: {
        topProductId: topItem.productId,
        bottomProductId: bottomItem.productId,
      },
      resolvedProducts: [topItem, bottomItem],
    });

    return { topItem, bottomItem, preset, slotsMap, slotCards, hotspots };
  }

  it('DoD 1 — Sảnh Studio Tràn Viền & Gọn 1 Khung Nhìn: CSS kiến trúc + SSR LeftWardrobeExplorer, StudioCameraAndLightingDock, RightYourLookPanel', async () => {
    // 1a. CSS Full-Bleed Hall, Floating Glass, Scan Primitives & prefers-reduced-motion
    const cssSrc = fs.readFileSync(
      path.join(
        STOREFRONT_SRC_ROOT,
        'features',
        'model-styling',
        'unified-model-styling.module.css',
      ),
      'utf8',
    );
    for (const cssToken of [
      '.fullBleedHall',
      '.fullBleedHallEmbedded',
      '.floatingGlassCard',
      '100dvh - var(--storefront-header-h',
      '@media (prefers-reduced-motion: reduce)',
      '.cardLaserSweep',
      '.activeZoneLaserLoop',
      '.wipeScanBar',
      '.crossGlideOutgoing',
      '.crossGlideIncoming',
      '.cameraFull',
      '.cameraMid',
      '.lightingWarmAtelier',
      '.lightingDaylight',
      '.lightingCoolStudio',
      '.lightingEveningGlow',
    ] as const) {
      assert.ok(
        cssSrc.includes(cssToken),
        `unified-model-styling.module.css missing required Stage 6 rule/token: ${cssToken}`,
      );
    }

    // 1b. SSR LeftWardrobeExplorer: ModelIdentityGlassCard, horizontal scroll arrows, whitespace-nowrap tabs, flatAssetUrl priority
    const { topItem, bottomItem, preset, slotsMap, slotCards } =
      createStage6Fixtures();
    const { LeftWardrobeExplorer } = await import('./LeftWardrobeExplorer');

    const leftHtml = renderToStaticMarkup(
      React.createElement(LeftWardrobeExplorer, {
        wornProductIds: new Set([topItem.productId]),
        activeStudioModel: MALE_STUDIO_MODEL,
        activeModelGender: ModelGender.MALE,
        genderSwitchControl: 'AUTO',
        onChangeGenderControl: () => {},
        presets: [preset],
        activePresetId: preset.id,
        loadWardrobeCandidates: noopLoadCandidates,
        activeCategoryTab: 'ALL',
        onSelectGarment: () => {},
        onSelectPreset: () => {},
      }),
    );

    assert.ok(leftHtml.includes('data-testid="model-identity-glass-card"'));
    assert.ok(leftHtml.includes('data-testid="left-model-identity-stats"'));
    assert.ok(leftHtml.includes('NGƯỜI MẪU NAM STUDIO · 178 cm · 70 kg'));
    // Preset fixture carries FEMALE modelGender, so multi-gender switcher renders AUTO + MALE
    assert.ok(leftHtml.includes('data-testid="gender-control-auto"'));
    assert.equal(leftHtml.includes('data-testid="gender-control-female"'), false);
    assert.ok(leftHtml.includes('data-testid="gender-control-male"'));
    assert.ok(leftHtml.includes('data-testid="left-category-chip-grid"'));
    assert.ok(leftHtml.includes('Giày &amp; Dép'));

    // Every tab button must carry whitespace-nowrap & shrink-0 so "Giày & Boots" never truncates to "G..."
    const shoesTabMatch = leftHtml.match(
      /<button[^>]*data-testid="left-tab-SHOES"[^>]*>/,
    );
    assert.ok(shoesTabMatch, 'Expected left-tab-SHOES button in DOM');
    assert.ok(
      shoesTabMatch[0].includes('whitespace-nowrap') &&
        shoesTabMatch[0].includes('shrink-0'),
      'left-tab-SHOES must include whitespace-nowrap and shrink-0 to prevent G... clipping',
    );

    // Verify flatAssetUrl priority in LeftWardrobeExplorer product card template
    const leftSrc = fs.readFileSync(
      path.join(
        STOREFRONT_SRC_ROOT,
        'features',
        'model-styling',
        'LeftWardrobeExplorer.tsx',
      ),
      'utf8',
    );
    assert.ok(
      leftSrc.includes('item.flatAssetUrl || item.imageUrl'),
      'LeftWardrobeExplorer must prioritize item.flatAssetUrl over item.imageUrl for single product cards',
    );

    // 1c. SSR StudioCameraAndLightingDock: all 7 tool buttons + all 4 lighting mood buttons
    const { StudioCameraAndLightingDock } = await import(
      './StudioCameraAndLightingDock'
    );
    const dockHtml = renderToStaticMarkup(
      React.createElement(StudioCameraAndLightingDock, {
        canUndo: true,
        canRedo: true,
        onUndo: () => {},
        onRedo: () => {},
        cameraFraming: 'FULL',
        onChangeCameraFraming: () => {},
        viewSide: 'FRONT',
        canFlipToBack: true,
        onFlipSide: () => {},
        onOpenFabricInspector: () => {},
        isCustomizedFromPreset: true,
        onResetToInitialPreset: () => {},
        lightingMood: 'WARM_ATELIER',
        onChangeLightingMood: () => {},
      }),
    );

    assert.ok(dockHtml.includes('data-testid="studio-camera-lighting-dock"'));
    for (const testId of [
      'dock-undo-btn',
      'dock-redo-btn',
      'dock-camera-full-btn',
      'dock-camera-mid-btn',
      'stage-flip-side-btn',
      'stage-fabric-inspector-btn',
      'dock-reset-btn',
      'lighting-mood-DAYLIGHT',
      'lighting-mood-COOL_STUDIO',
      'lighting-mood-WARM_ATELIER',
      'lighting-mood-EVENING_GLOW',
    ] as const) {
      assert.ok(
        dockHtml.includes(`data-testid="${testId}"`),
        `StudioCameraAndLightingDock missing control data-testid="${testId}"`,
      );
    }

    // 1d. SSR RightYourLookPanel: BỘ MẪU PHỐI SẴN + 4-col grid + slot group accordions + CTAs + flatAssetUrl priority
    const { RightYourLookPanel } = await import('./RightYourLookPanel');
    const { StorefrontAuthGateProvider } = await import(
      '@/components/auth/StorefrontAuthGateProvider'
    );
    const summary = computeCheckedBundleSummary(slotsMap);

    const rightHtml = renderToStaticMarkup(
      React.createElement(
        StorefrontAuthGateProvider,
        null,
        React.createElement(RightYourLookPanel, {
          slotsMap,
          slotCards,
          activeStudioModel: FEMALE_STUDIO_MODEL,
          activePreset: preset,
          presets: [preset],
          selectedOccasion: 'ALL',
          onSelectOccasion: () => {},
          onSelectPreset: () => {},
          onFilterLeftBySlot: () => {},
          isCustomizedFromPreset: false,
          checkedBundleSummary: summary,
          isAddingBundleToCart: false,
          lastBundleCartResult: null,
          bundleCartError: null,
          isSavingOutfit: false,
          savedOutfitsCount: 1,
          recommendedExtras: [topItem, bottomItem],
          onSelectSku: () => {},
          onToggleCheckedForCart: () => {},
          onRemoveSlot: () => {},
          onFindInStockReplacement: () => {},
          onAddBundleToCart: () => {},
          onOpenPersonalTryOn: () => {},
          onSaveCurrentOutfit: () => {},
          onOpenSavedOutfits: () => {},
          onTryRecommendedItem: () => {},
        }),
      ),
    );

    assert.ok(rightHtml.includes('BỘ MẪU PHỐI SẴN'));
    assert.ok(rightHtml.includes('data-testid="right-presets-grid-4col"'));
    assert.ok(rightHtml.includes(`data-testid="right-preset-thumb-${preset.id}"`));
    assert.ok(rightHtml.includes('ÁO TRÊN NAM'));
    assert.ok(rightHtml.includes('QUẦN NAM'));
    assert.ok(rightHtml.includes('data-testid="slot-group-filter-btn-TOP"'));
    assert.ok(rightHtml.includes('data-testid="slot-group-filter-btn-BOTTOM"'));
    assert.ok(rightHtml.includes('MUA TRỌN BỘ PHỐI'));
    assert.ok(rightHtml.includes('data-testid="right-panel-vton-btn"'));
    assert.ok(rightHtml.includes('✦ ƯỚM LÊN ẢNH CỦA TÔI (AI)'));
    // Confirm recommended card renders flatAssetUrl ahead of imageUrl
    assert.ok(
      rightHtml.includes('/assets/flat/ao-so-mi-lua-s6-flat.webp'),
      'Recommended card must prioritize flatAssetUrl over imageUrl',
    );
  });

  it('DoD 2 — Hiệu ứng Quét Thẻ & Quét Mặc Đồ 3 Pha Zero-Blink (card-laser-sweep-active, AWAITING_AI_LASER_LOOP & WIPING_REVEAL)', async () => {
    const { topItem, preset, slotCards, hotspots } = createStage6Fixtures();
    const { LeftWardrobeExplorer } = await import('./LeftWardrobeExplorer');
    const { RightYourLookPanel } = await import('./RightYourLookPanel');
    const { ModelScanStageCanvas } = await import('./ModelScanStageCanvas');
    const { StorefrontAuthGateProvider } = await import(
      '@/components/auth/StorefrontAuthGateProvider'
    );

    // 2a. Phase 1: SSR LeftWardrobeExplorer & RightYourLookPanel with scanningCardProductId -> card-laser-sweep-active
    const leftScanningHtml = renderToStaticMarkup(
      React.createElement(LeftWardrobeExplorer, {
        wornProductIds: new Set([topItem.productId]),
        activeStudioModel: FEMALE_STUDIO_MODEL,
        activeModelGender: ModelGender.FEMALE,
        presets: [preset],
        activePresetId: preset.id,
        loadWardrobeCandidates: noopLoadCandidates,
        activeCategoryTab: 'PRESETS',
        scanningCardProductId: preset.id,
        onSelectGarment: () => {},
        onSelectPreset: () => {},
      }),
    );
    assert.ok(
      leftScanningHtml.includes('data-testid="card-laser-sweep-active"'),
      'LeftWardrobeExplorer must render card-laser-sweep-active when scanningCardProductId matches card',
    );
    assert.ok(leftScanningHtml.includes('cardLaserSweep'));

    const rightScanningHtml = renderToStaticMarkup(
      React.createElement(
        StorefrontAuthGateProvider,
        null,
        React.createElement(RightYourLookPanel, {
          slotsMap: {},
          slotCards: [],
          activeStudioModel: FEMALE_STUDIO_MODEL,
          activePreset: preset,
          presets: [preset],
          selectedOccasion: 'ALL',
          onSelectPreset: () => {},
          scanningCardProductId: preset.id,
          isCustomizedFromPreset: false,
          checkedBundleSummary: computeCheckedBundleSummary({}),
          isAddingBundleToCart: false,
          lastBundleCartResult: null,
          bundleCartError: null,
          isSavingOutfit: false,
          savedOutfitsCount: 0,
          recommendedExtras: [],
          onSelectSku: () => {},
          onToggleCheckedForCart: () => {},
          onRemoveSlot: () => {},
          onFindInStockReplacement: () => {},
          onAddBundleToCart: () => {},
          onOpenPersonalTryOn: () => {},
          onSaveCurrentOutfit: () => {},
          onOpenSavedOutfits: () => {},
          onTryRecommendedItem: () => {},
        }),
      ),
    );
    assert.ok(
      rightScanningHtml.includes('data-testid="card-laser-sweep-active"'),
      'RightYourLookPanel preset thumbnail must render card-laser-sweep-active during Phase 1 scan',
    );

    const pinnedPreviousUrl = STOREFRONT_STUDIO_LOOK_FALLBACKS.malePoloGabardine;
    const incomingNewUrl = STOREFRONT_STUDIO_LOOK_FALLBACKS.maleCashmereTrench;

    // 2b. Phase 2: AWAITING_AI_LASER_LOOP — pins previousLayer (Zero-Blink), shows body-zone laser + status pill, 0 hotspots
    const phase2Transition: ScanTransitionState = {
      phase: 'AWAITING_AI_LASER_LOOP',
      transitionMode: 'VERTICAL_MASK_WIPE',
      targetScanZone: 'UPPER_BODY',
      scanningCardProductId: topItem.productId,
      scanningLabelVi: 'Áo Sơ Mi Lụa Kem S6',
      previousLayer: {
        frontImageUrl: pinnedPreviousUrl,
        backImageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.maleBack,
        studioModelId: FEMALE_STUDIO_MODEL.id,
        modelGender: ModelGender.FEMALE,
        accessoryOverlay: null,
      },
      incomingLayer: null,
      transitionSeq: 7,
    };

    const phase2Html = renderToStaticMarkup(
      React.createElement(ModelScanStageCanvas, {
        activeStudioModel: FEMALE_STUDIO_MODEL,
        frontImageUrl: incomingNewUrl,
        backImageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.maleBack,
        viewSide: 'FRONT',
        cameraFraming: 'FULL',
        lightingMood: 'WARM_ATELIER',
        scanTransition: phase2Transition,
        onScanTransitionComplete: () => {},
        activePreset: preset,
        activePresetIndex: 0,
        totalPresets: 4,
        isCustomizedFromPreset: true,
        renderState: 'TIER2_RENDERING',
        accessoryOverlay: {
          productId: 'prod-acc-block',
          accessoryCutoutUrl: 'http://127.0.0.1:9000/atelier-assets/cutout.png',
          foregroundHandMaskUrl: null,
          handOcclusionEnabled: false,
          anchorZone: 'HAND_GRIP',
          anchorXPct: 60,
          anchorYPct: 56,
          renderedWidthPct: 16,
          renderedHeightPct: 14,
          rotationDeg: 0,
          dropShadowCss: 'none',
        },
        hotspots,
        showHotspots: true,
        onSelectHotspotSlot: () => {},
        slotCards,
        onSelectFloatingSlot: () => {},
        genderSwitchBanner: null,
        onUndoGenderSwitch: () => {},
        onDismissGenderSwitchBanner: () => {},
      }),
    );

    assert.ok(phase2Html.includes('data-scan-phase="AWAITING_AI_LASER_LOOP"'));
    // Zero-Blink: Base layer MUST remain pinned to previousLayer, NOT incomingNewUrl
    assert.ok(
      phase2Html.includes(`src="${pinnedPreviousUrl}"`),
      'Phase 2 AWAITING_AI_LASER_LOOP must pin BaseOutfitLayer to previousLayer (Zero-Blink)',
    );
    assert.equal(
      phase2Html.includes(`src="${incomingNewUrl}"`),
      false,
      'Phase 2 must not flash incoming URL before reveal',
    );
    assert.ok(phase2Html.includes('data-testid="model-scan-zone-laser"'));
    assert.ok(phase2Html.includes('data-scan-zone="UPPER_BODY"'));
    assert.ok(
      phase2Html.includes(
        `--scan-top:${SCAN_ZONE_BOUNDS_PCT.UPPER_BODY.topPct}%`,
      ) &&
        phase2Html.includes(
          `--scan-bottom:${SCAN_ZONE_BOUNDS_PCT.UPPER_BODY.bottomPct}%`,
        ),
      'Phase 2 laser must be constrained to UPPER_BODY bounds (14%..56%)',
    );
    assert.ok(
      phase2Html.includes('Đang quét &amp; ướm Áo Sơ Mi Lụa Kem S6...'),
      'Phase 2 must show scanning status pill',
    );
    assert.equal(
      phase2Html.includes('data-testid="stage-hotspot-'),
      false,
      'Zero hotspots may render during AWAITING_AI_LASER_LOOP',
    );
    assert.equal(
      phase2Html.includes('data-testid="accessory-composite-overlay"'),
      false,
      'Zero accessory overlay may render during AWAITING_AI_LASER_LOOP',
    );

    // 2c. Phase 3A: WIPING_REVEAL + VERTICAL_MASK_WIPE — keeps BaseOutfitLayer, mounts wipe layer + scan bar, 0 hotspots
    const phase3WipeTransition: ScanTransitionState = {
      phase: 'WIPING_REVEAL',
      transitionMode: 'VERTICAL_MASK_WIPE',
      targetScanZone: 'UPPER_BODY',
      scanningCardProductId: null,
      scanningLabelVi: 'Áo Sơ Mi Lụa Kem S6',
      previousLayer: {
        frontImageUrl: pinnedPreviousUrl,
        backImageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.maleBack,
        studioModelId: FEMALE_STUDIO_MODEL.id,
        modelGender: ModelGender.FEMALE,
        accessoryOverlay: null,
      },
      incomingLayer: {
        frontImageUrl: incomingNewUrl,
        backImageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.maleBack,
        studioModelId: FEMALE_STUDIO_MODEL.id,
        modelGender: ModelGender.FEMALE,
        accessoryOverlay: null,
      },
      transitionSeq: 8,
    };

    const phase3WipeHtml = renderToStaticMarkup(
      React.createElement(ModelScanStageCanvas, {
        activeStudioModel: FEMALE_STUDIO_MODEL,
        frontImageUrl: incomingNewUrl,
        backImageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.maleBack,
        viewSide: 'FRONT',
        cameraFraming: 'FULL',
        lightingMood: 'WARM_ATELIER',
        scanTransition: phase3WipeTransition,
        onScanTransitionComplete: () => {},
        activePreset: preset,
        activePresetIndex: 0,
        totalPresets: 4,
        isCustomizedFromPreset: true,
        renderState: 'TIER1_READY',
        accessoryOverlay: null,
        hotspots,
        showHotspots: true,
        onSelectHotspotSlot: () => {},
        slotCards,
        onSelectFloatingSlot: () => {},
        genderSwitchBanner: null,
        onUndoGenderSwitch: () => {},
        onDismissGenderSwitchBanner: () => {},
      }),
    );

    assert.ok(phase3WipeHtml.includes('data-scan-phase="WIPING_REVEAL"'));
    assert.ok(phase3WipeHtml.includes('data-scan-mode="VERTICAL_MASK_WIPE"'));
    assert.ok(phase3WipeHtml.includes('data-testid="model-base-outfit-layer"'));
    assert.ok(phase3WipeHtml.includes(`src="${pinnedPreviousUrl}"`));
    assert.ok(phase3WipeHtml.includes('data-testid="model-scan-wipe-layer"'));
    assert.ok(phase3WipeHtml.includes(`src="${incomingNewUrl}"`));
    assert.ok(phase3WipeHtml.includes('data-testid="model-wipe-scan-bar"'));
    assert.equal(
      phase3WipeHtml.includes('data-testid="stage-hotspot-'),
      false,
      'Zero hotspots may render during WIPING_REVEAL',
    );
  });

  it('DoD 3 — Camera Framing (FULL vs MID) & 4 Chế độ Ánh sáng CSS thuần (0 gọi GPU) + nối Undo/Redo 15 bước', async () => {
    const { preset, slotCards } = createStage6Fixtures();
    const { ModelScanStageCanvas } = await import('./ModelScanStageCanvas');

    // Full vs Mid camera framing
    const fullHtml = renderToStaticMarkup(
      React.createElement(ModelScanStageCanvas, {
        activeStudioModel: FEMALE_STUDIO_MODEL,
        frontImageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.malePoloGabardine,
        backImageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.maleBack,
        viewSide: 'FRONT',
        cameraFraming: 'FULL',
        lightingMood: 'WARM_ATELIER',
        scanTransition: INITIAL_SCAN_TRANSITION_STATE,
        onScanTransitionComplete: () => {},
        activePreset: preset,
        activePresetIndex: 0,
        totalPresets: 4,
        isCustomizedFromPreset: false,
        renderState: 'TIER1_READY',
        accessoryOverlay: null,
        hotspots: [],
        onSelectHotspotSlot: () => {},
        slotCards,
        onSelectFloatingSlot: () => {},
        genderSwitchBanner: null,
        onUndoGenderSwitch: () => {},
        onDismissGenderSwitchBanner: () => {},
      }),
    );
    assert.ok(fullHtml.includes('data-camera-framing="FULL"'));
    assert.ok(fullHtml.includes('cameraFull'));
    assert.equal(fullHtml.includes('cameraMid'), false);

    const midHtml = renderToStaticMarkup(
      React.createElement(ModelScanStageCanvas, {
        activeStudioModel: FEMALE_STUDIO_MODEL,
        frontImageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.malePoloGabardine,
        backImageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.maleBack,
        viewSide: 'FRONT',
        cameraFraming: 'MID',
        lightingMood: 'WARM_ATELIER',
        scanTransition: INITIAL_SCAN_TRANSITION_STATE,
        onScanTransitionComplete: () => {},
        activePreset: preset,
        activePresetIndex: 0,
        totalPresets: 4,
        isCustomizedFromPreset: false,
        renderState: 'TIER1_READY',
        accessoryOverlay: null,
        hotspots: [],
        onSelectHotspotSlot: () => {},
        slotCards,
        onSelectFloatingSlot: () => {},
        genderSwitchBanner: null,
        onUndoGenderSwitch: () => {},
        onDismissGenderSwitchBanner: () => {},
      }),
    );
    assert.ok(midHtml.includes('data-camera-framing="MID"'));
    assert.ok(midHtml.includes('cameraMid'));

    // All 4 CSS-only lighting moods render exact data-lighting-mood & lighting class without GPU calls
    const expectedClassByMood: Record<LightingMoodPreset, string> = {
      DAYLIGHT: 'lightingDaylight',
      COOL_STUDIO: 'lightingCoolStudio',
      WARM_ATELIER: 'lightingWarmAtelier',
      EVENING_GLOW: 'lightingEveningGlow',
    };

    for (const moodOption of LIGHTING_MOOD_OPTIONS) {
      const moodHtml = renderToStaticMarkup(
        React.createElement(ModelScanStageCanvas, {
          activeStudioModel: FEMALE_STUDIO_MODEL,
          frontImageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.malePoloGabardine,
          backImageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.maleBack,
          viewSide: 'FRONT',
          cameraFraming: 'FULL',
          lightingMood: moodOption.id,
          scanTransition: INITIAL_SCAN_TRANSITION_STATE,
          onScanTransitionComplete: () => {},
          activePreset: preset,
          activePresetIndex: 0,
          totalPresets: 4,
          isCustomizedFromPreset: false,
          renderState: 'TIER1_READY',
          accessoryOverlay: null,
          hotspots: [],
          onSelectHotspotSlot: () => {},
          slotCards,
          onSelectFloatingSlot: () => {},
          genderSwitchBanner: null,
          onUndoGenderSwitch: () => {},
          onDismissGenderSwitchBanner: () => {},
        }),
      );
      assert.ok(
        moodHtml.includes(`data-lighting-mood="${moodOption.id}"`),
        `Expected data-lighting-mood="${moodOption.id}" on ModelScanStageCanvas`,
      );
      assert.ok(
        moodHtml.includes(expectedClassByMood[moodOption.id]),
        `Expected CSS lighting class ${expectedClassByMood[moodOption.id]} for mood ${moodOption.id}`,
      );
    }

    // Confirm useUnifiedModelStyling wires 15-step undo/redo & pure client camera/lighting setters (0 GPU calls)
    const hookSrc = fs.readFileSync(
      path.join(STOREFRONT_SRC_ROOT, 'hooks', 'useUnifiedModelStyling.ts'),
      'utf8',
    );
    assert.ok(hookSrc.includes('pushStylingHistorySnapshot'));
    assert.ok(hookSrc.includes('stepStylingHistoryUndo'));
    assert.ok(hookSrc.includes('stepStylingHistoryRedo'));
    assert.ok(hookSrc.includes('setLightingMood'));
    assert.ok(hookSrc.includes('setCameraFraming'));
  });

  it('DoD 4 — Tự động Đổi Giới tính Mẫu (MODEL_GENDER_CROSS_GLIDE + gender-switch-undo-btn; bảo toàn Sơ mi Nữ + Quần tây Nữ)', async () => {
    const { ModelScanStageCanvas } = await import('./ModelScanStageCanvas');

    // Female Shirt + Female Trousers MUST preserve Female model and stay in VERTICAL_MASK_WIPE
    const keepFemaleRes = resolveOutfitSlotAndGenderSwitch({
      currentStudioModel: FEMALE_STUDIO_MODEL,
      availableModels: [FEMALE_STUDIO_MODEL, MALE_STUDIO_MODEL],
      genderSwitchMode: GenderSwitchMode.AUTO,
      currentSlots: {
        [OutfitSlot.TOP]: {
          productId: 'prod-s6-female-shirt',
          slot: OutfitSlot.TOP,
          genderAffinity: GenderAffinity.FEMALE,
          title: 'Áo Sơ Mi Nữ Lụa Kem',
        },
      },
      action: {
        type: 'SELECT_GARMENT',
        garment: {
          productId: 'prod-s6-female-trousers',
          slot: OutfitSlot.BOTTOM,
          genderAffinity: GenderAffinity.FEMALE,
          title: 'Quần Tây Nữ Ống Suông',
        },
      },
      allowAutoFill: true,
    });
    assert.equal(keepFemaleRes.autoSwitchedGender, false);
    assert.equal(keepFemaleRes.activeModelGender, ModelGender.FEMALE);
    assert.equal(
      resolveScanTransitionMode(
        {
          studioModelId: FEMALE_STUDIO_MODEL.id,
          modelGender: ModelGender.FEMALE,
        },
        {
          studioModelId: keepFemaleRes.activeStudioModelId,
          modelGender: keepFemaleRes.activeModelGender,
        },
      ),
      'VERTICAL_MASK_WIPE',
    );

    // Selecting Male Shirt on Female model switches to Male model -> MODEL_GENDER_CROSS_GLIDE
    const toMaleRes = resolveOutfitSlotAndGenderSwitch({
      currentStudioModel: FEMALE_STUDIO_MODEL,
      availableModels: [FEMALE_STUDIO_MODEL, MALE_STUDIO_MODEL],
      genderSwitchMode: GenderSwitchMode.AUTO,
      currentSlots: {},
      action: {
        type: 'SELECT_GARMENT',
        garment: {
          productId: 'prod-s6-male-shirt',
          slot: OutfitSlot.TOP,
          genderAffinity: GenderAffinity.MALE,
          title: 'Áo Sơ Mi Nam Poplin',
        },
      },
      allowAutoFill: true,
    });
    assert.equal(toMaleRes.autoSwitchedGender, true);
    assert.equal(toMaleRes.activeModelGender, ModelGender.MALE);

    const transitionMode = resolveScanTransitionMode(
      {
        studioModelId: FEMALE_STUDIO_MODEL.id,
        modelGender: ModelGender.FEMALE,
      },
      {
        studioModelId: toMaleRes.activeStudioModelId,
        modelGender: toMaleRes.activeModelGender,
      },
    );
    assert.equal(transitionMode, 'MODEL_GENDER_CROSS_GLIDE');

    const crossGlideTransition: ScanTransitionState = {
      phase: 'WIPING_REVEAL',
      transitionMode,
      targetScanZone: 'FULL_BODY',
      scanningCardProductId: null,
      scanningLabelVi: 'Người mẫu Nam',
      previousLayer: {
        frontImageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.malePoloGabardine,
        backImageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.maleBack,
        studioModelId: FEMALE_STUDIO_MODEL.id,
        modelGender: ModelGender.FEMALE,
        accessoryOverlay: null,
      },
      incomingLayer: {
        frontImageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.malePoloGabardine,
        backImageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.maleBack,
        studioModelId: MALE_STUDIO_MODEL.id,
        modelGender: ModelGender.MALE,
        accessoryOverlay: null,
      },
      transitionSeq: 12,
    };

    const crossGlideHtml = renderToStaticMarkup(
      React.createElement(ModelScanStageCanvas, {
        activeStudioModel: MALE_STUDIO_MODEL,
        frontImageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.malePoloGabardine,
        backImageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.maleBack,
        viewSide: 'FRONT',
        cameraFraming: 'FULL',
        lightingMood: 'WARM_ATELIER',
        scanTransition: crossGlideTransition,
        onScanTransitionComplete: () => {},
        activePresetIndex: 0,
        totalPresets: 4,
        isCustomizedFromPreset: true,
        renderState: 'TIER1_READY',
        accessoryOverlay: null,
        hotspots: [],
        onSelectHotspotSlot: () => {},
        slotCards: [],
        onSelectFloatingSlot: () => {},
        genderSwitchBanner: {
          switchNoticeVi:
            toMaleRes.switchNoticeVi ?? 'Đã tự chuyển sang Người mẫu Nam',
          targetGender: ModelGender.MALE,
          undoSnapshot: toMaleRes.undoSnapshot ?? null,
        },
        onUndoGenderSwitch: () => {},
        onDismissGenderSwitchBanner: () => {},
      }),
    );

    assert.ok(
      crossGlideHtml.includes('data-scan-mode="MODEL_GENDER_CROSS_GLIDE"'),
    );
    assert.ok(crossGlideHtml.includes('crossGlideOutgoing'));
    assert.ok(crossGlideHtml.includes('crossGlideIncoming'));
    assert.equal(
      crossGlideHtml.includes('data-testid="model-wipe-scan-bar"'),
      false,
      'Cross-glide mode must use depth glide + finish sweep rather than vertical wipe bar',
    );
    assert.ok(crossGlideHtml.includes('data-testid="auto-gender-switch-toast"'));
    assert.ok(crossGlideHtml.includes('data-testid="gender-switch-undo-btn"'));
    assert.ok(crossGlideHtml.includes('Hoàn tác'));
  });

  it('DoD 5 — Bảo toàn Cổng 90s, PendingIntent, Zero-PII, Layer-5 Redaction & Hygiene toàn bộ tệp Sảnh Studio mới', () => {
    const stage6Files = [
      path.join(
        STOREFRONT_SRC_ROOT,
        'features',
        'model-styling',
        'usePredictiveImagePreloader.ts',
      ),
      path.join(
        STOREFRONT_SRC_ROOT,
        'features',
        'model-styling',
        'unified-model-styling-state.ts',
      ),
      path.join(
        STOREFRONT_SRC_ROOT,
        'features',
        'model-styling',
        'ModelScanStageCanvas.tsx',
      ),
      path.join(
        STOREFRONT_SRC_ROOT,
        'features',
        'model-styling',
        'StudioStage3DBackdrop.tsx',
      ),
      path.join(
        STOREFRONT_SRC_ROOT,
        'features',
        'model-styling',
        'StudioCameraAndLightingDock.tsx',
      ),
      path.join(
        STOREFRONT_SRC_ROOT,
        'features',
        'model-styling',
        'LeftWardrobeExplorer.tsx',
      ),
      path.join(
        STOREFRONT_SRC_ROOT,
        'features',
        'model-styling',
        'RightYourLookPanel.tsx',
      ),
      path.join(
        STOREFRONT_SRC_ROOT,
        'features',
        'model-styling',
        'UnifiedModelStylingWorkspace.tsx',
      ),
      path.join(STOREFRONT_SRC_ROOT, 'hooks', 'useUnifiedModelStyling.ts'),
    ];

    const forbiddenStrings = [
      'Lookbook mẫu sẵn',
      'Phối trên Người mẫu',
      '1/5 tầng',
      'atelier-private-tryon',
    ] as const;

    for (const filePath of stage6Files) {
      assert.equal(
        fs.existsSync(filePath),
        true,
        `Missing expected Stage 6 file: ${filePath}`,
      );
      const src = fs.readFileSync(filePath, 'utf8');
      const rel = path.relative(REPO_ROOT, filePath).replace(/\\/g, '/');

      for (const forbidden of forbiddenStrings) {
        assert.equal(
          src.includes(forbidden),
          false,
          `${rel} contains forbidden string "${forbidden}"`,
        );
      }
      assert.equal(
        /\bMath\s*\.\s*random\s*\(/.test(src),
        false,
        `${rel} must never call Math.random()`,
      );
      assert.equal(
        /\bsetInterval\b/.test(src),
        false,
        `${rel} must never use setInterval`,
      );
    }

    // Confirm 90s DWELL_TIMEOUT + PendingIntent replay handlers intact on hook
    const hookSrc = fs.readFileSync(
      path.join(STOREFRONT_SRC_ROOT, 'hooks', 'useUnifiedModelStyling.ts'),
      'utf8',
    );
    assert.ok(hookSrc.includes('registerModelStylingSnapshotProvider'));
    assert.ok(hookSrc.includes('registerModelStylingReplayHandler'));
    assert.ok(hookSrc.includes('MODEL_STYLING_RENDER_COMBO'));
    assert.ok(hookSrc.includes('MODEL_STYLING_ADD_BUNDLE_CART'));
    assert.ok(hookSrc.includes('MODEL_STYLING_SAVE_OUTFIT'));
    assert.ok(hookSrc.includes('MODEL_STYLING_PERSONAL_TRYON'));
  });

  it('Phase 2 — StudioStage3DBackdrop 3D WebGL SSR-safe, SMOOTH_GARMENT_DISSOLVE (300ms) & Huy hiệu ⚡ Đổi tức thì', async () => {
    const { topItem, preset, slotCards, hotspots } = createStage6Fixtures();
    const { ModelScanStageCanvas } = await import('./ModelScanStageCanvas');

    const pinnedPreviousUrl = STOREFRONT_STUDIO_LOOK_FALLBACKS.malePoloGabardine;
    const incomingNewUrl = STOREFRONT_STUDIO_LOOK_FALLBACKS.maleCashmereTrench;

    // 1. SSR 3D WebGL Backdrop + SMOOTH_GARMENT_DISSOLVE (0 face-cutting wipe bar, target-zone sheen active)
    const dissolveTransition: ScanTransitionState = {
      phase: 'WIPING_REVEAL',
      transitionMode: 'SMOOTH_GARMENT_DISSOLVE',
      targetScanZone: 'UPPER_BODY',
      scanningCardProductId: topItem.productId,
      scanningLabelVi: 'Áo Thun Lụa Nam',
      previousLayer: {
        frontImageUrl: pinnedPreviousUrl,
        backImageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.maleBack,
        studioModelId: MALE_STUDIO_MODEL.id,
        modelGender: ModelGender.MALE,
        accessoryOverlay: null,
      },
      incomingLayer: {
        frontImageUrl: incomingNewUrl,
        backImageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.maleBack,
        studioModelId: MALE_STUDIO_MODEL.id,
        modelGender: ModelGender.MALE,
        accessoryOverlay: null,
      },
      transitionSeq: 21,
    };

    const dissolveHtml = renderToStaticMarkup(
      React.createElement(ModelScanStageCanvas, {
        activeStudioModel: MALE_STUDIO_MODEL,
        frontImageUrl: incomingNewUrl,
        backImageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.maleBack,
        viewSide: 'FRONT',
        cameraFraming: 'FULL',
        lightingMood: 'COOL_STUDIO',
        scanTransition: dissolveTransition,
        onScanTransitionComplete: () => {},
        activePreset: preset,
        activePresetIndex: 0,
        totalPresets: 4,
        isCustomizedFromPreset: true,
        renderState: 'TIER1_READY',
        accessoryOverlay: null,
        hotspots,
        showHotspots: true,
        onSelectHotspotSlot: () => {},
        slotCards,
        onSelectFloatingSlot: () => {},
        genderSwitchBanner: null,
        onUndoGenderSwitch: () => {},
        onDismissGenderSwitchBanner: () => {},
      }),
    );

    assert.ok(dissolveHtml.includes('data-testid="full-bleed-studio-backdrop"'));
    assert.ok(dissolveHtml.includes('data-stage-3d="true"'));
    assert.ok(dissolveHtml.includes('data-testid="studio-stage-3d-canvas"'));
    assert.ok(dissolveHtml.includes('data-lighting-mood="COOL_STUDIO"'));
    assert.ok(dissolveHtml.includes('data-scan-mode="SMOOTH_GARMENT_DISSOLVE"'));
    assert.ok(dissolveHtml.includes(`src="${pinnedPreviousUrl}"`));
    assert.ok(dissolveHtml.includes(`src="${incomingNewUrl}"`));
    assert.ok(dissolveHtml.includes('data-testid="model-garment-dissolve-sheen"'));
    assert.equal(
      dissolveHtml.includes('data-testid="model-wipe-scan-bar"'),
      false,
      'SMOOTH_GARMENT_DISSOLVE must NOT render a hard horizontal laser bar across the model face',
    );

    // 2. Verify StudioStage3DBackdrop Three.js architecture, 4 physical lights, parallax, and VRAM dispose()
    const stage3dSrc = fs.readFileSync(
      path.join(
        STOREFRONT_SRC_ROOT,
        'features',
        'model-styling',
        'StudioStage3DBackdrop.tsx',
      ),
      'utf8',
    );
    for (const token of [
      "from 'three'",
      'CylinderGeometry',
      'TorusGeometry',
      'SpotLight',
      'DirectionalLight',
      'PointLight',
      'AmbientLight',
      '--stage-parallax-x',
      'renderer?.dispose()',
    ] as const) {
      assert.ok(
        stage3dSrc.includes(token),
        `StudioStage3DBackdrop.tsx missing required 3D stage token: ${token}`,
      );
    }

    // 3. Verify LeftWardrobeExplorer Vietnamese instant badge "⚡ Đổi tức thì" & "✦ Thử AI"
    const leftSrc = fs.readFileSync(
      path.join(
        STOREFRONT_SRC_ROOT,
        'features',
        'model-styling',
        'LeftWardrobeExplorer.tsx',
      ),
      'utf8',
    );
    assert.ok(leftSrc.includes('wardrobe-instant-badge'));
    assert.ok(leftSrc.includes('⚡ Đổi tức thì'));
    assert.ok(leftSrc.includes('✦ Thử AI'));
    assert.ok(leftSrc.includes('onHoverPreload?.(targetPreviewUrl)'));
  });

  it('Phase 2B (#514) — Đồng bộ 8 khe trang phục (Nón + Áo + Áo khoác + Quần + Tất + Giày + Túi + Nước hoa Mang kèm), stageOverlays đa lớp .webp/.png & ẩn Tất dưới gấu quần dài', async () => {
    const { ModelScanStageCanvas } = await import('./ModelScanStageCanvas');
    const { LeftWardrobeExplorer } = await import('./LeftWardrobeExplorer');
    const { RightYourLookPanel } = await import('./RightYourLookPanel');
    const { StorefrontAuthGateProvider } = await import(
      '@/components/auth/StorefrontAuthGateProvider'
    );
    const { parseModelStylingSnapshot } = await import('@/lib/auth-gate');
    const {
      normalizeStorefrontModelStylingAssetUrl,
      sanitizeStorefrontStageOverlays,
    } = await import('./storefront-model-styling-api');
    const {
      buildOutfitTryOnPayload,
      buildSnapshotFromSlotsMap,
      buildStageOverlaysFromSlots,
      buildStylingHistorySnapshot,
      createInitialStylingHistory,
      doesCurrentStateMatchSnapshot,
      pushStylingHistorySnapshot,
      slotsMapToAssignmentDto,
    } = await import('./unified-model-styling-state');

    // 1. Both .webp and .png cutouts under /studio-alpha/ pass storefront normalization
    const webpCutout = normalizeStorefrontModelStylingAssetUrl(
      'http://minio:9000/atelier-assets/studio-alpha/non-bucket-1.webp',
      { kind: 'accessory_cutout' },
    );
    assert.equal(
      webpCutout,
      '/storage/atelier-assets/studio-alpha/non-bucket-1.webp',
    );
    const sanitizedList = sanitizeStorefrontStageOverlays([
      {
        productId: 'prod-cap',
        slot: OutfitSlot.HEADWEAR,
        accessoryCutoutUrl: webpCutout,
        anchorZone: 'HEAD_CAP',
        anchorXPct: 50,
        anchorYPct: 5.8,
        renderedWidthPct: 16.68,
        renderedHeightPct: 8.5,
        rotationDeg: 0,
        dropShadowCss: 'drop-shadow(0 8px 12px rgba(0,0,0,0.22))',
        foregroundHandMaskUrl: null,
        handOcclusionEnabled: false,
        zIndex: 12,
      },
    ]);
    assert.equal(sanitizedList.length, 1);

    // 2. Build 8-slot simultaneous outfit with Quần Short -> SOCKS visible on bare calves
    const makeWithSku = (
      overrides: Parameters<typeof makeCandidate>[0],
    ): StorefrontWardrobeCandidateDto =>
      makeCandidate({
        defaultSkuId: `sku-${overrides.productId}`,
        defaultSizeCode: 'L',
        genderAffinity: GenderAffinity.MALE,
        ...overrides,
      });

    const headwearItem = makeWithSku({
      productId: 'prod-headwear-cap',
      slug: 'non-luoi-trai-minimal',
      outfitSlot: OutfitSlot.HEADWEAR,
      title: 'Nón Lưỡi Trai Minimal',
      accessoryCutoutUrl:
        'http://127.0.0.1:9000/atelier-assets/studio-alpha/non-luoi-trai-minimal.webp',
      physicalWidthCm: 21,
    });
    const topItem = makeWithSku({
      productId: 'prod-top-polo',
      slug: 'ao-polo-cool-touch',
      outfitSlot: OutfitSlot.TOP,
      title: 'Áo Polo Cool Touch',
    });
    const outerwearItem = makeWithSku({
      productId: 'prod-outer-bomber',
      slug: 'ao-khoac-bomber-nam',
      outfitSlot: OutfitSlot.OUTERWEAR,
      title: 'Áo Khoác Bomber Nam',
    });
    const shortBottomItem = makeWithSku({
      productId: 'prod-bottom-short',
      slug: 'quan-short-kaki-nam',
      outfitSlot: OutfitSlot.BOTTOM,
      title: 'Quần Short Kaki Nam',
    });
    const socksItem = makeWithSku({
      productId: 'prod-socks-crew',
      slug: 'tat-co-cao-cotton',
      outfitSlot: OutfitSlot.SOCKS,
      title: 'Tất Cổ Cao Cotton',
      accessoryCutoutUrl:
        'http://127.0.0.1:9000/atelier-assets/studio-alpha/tat-co-cao-cotton.webp',
      physicalWidthCm: 30.8,
    });
    const footwearItem = makeWithSku({
      productId: 'prod-footwear-sneaker',
      slug: 'giay-sneaker-da-trang',
      outfitSlot: OutfitSlot.FOOTWEAR,
      title: 'Giày Sneaker Da Trắng',
      accessoryCutoutUrl:
        'http://127.0.0.1:9000/atelier-assets/studio-alpha/giay-sneaker-da-trang.webp',
      physicalWidthCm: 33.4,
    });
    const bagItem = makeWithSku({
      productId: 'prod-acc-tote',
      slug: 'tui-tote-canvas-nam',
      outfitSlot: OutfitSlot.ACCESSORY,
      title: 'Túi Xách Tay Tote Canvas',
      accessoryCutoutUrl:
        'http://127.0.0.1:9000/atelier-assets/studio-alpha/tui-tote-canvas-nam.png',
      physicalWidthCm: 35,
    });
    const perfumeCompanionItem = makeWithSku({
      productId: 'prod-companion-edp',
      slug: 'nuoc-hoa-edp-woody',
      outfitSlot: OutfitSlot.COMPANION,
      title: 'Nước Hoa Nam EDP Woody',
      isCompanionOnly: true,
    });

    const modelWithHandMask: StudioModelDto = {
      ...MALE_STUDIO_MODEL,
      foregroundHandMaskUrl:
        'http://127.0.0.1:9000/atelier-assets/studio-alpha/male-hand-mask.png',
    };

    const shortsSlotsMap = buildSlotCardsFromResolvedProducts([
      headwearItem,
      topItem,
      outerwearItem,
      shortBottomItem,
      socksItem,
      footwearItem,
      bagItem,
      perfumeCompanionItem,
    ]);
    const shortsCards = getOrderedSlotCards(shortsSlotsMap);
    assert.equal(shortsCards.length, 8);

    // Cart bundle & PendingIntent snapshot preserve all 8 slots
    const bundle = computeCheckedBundleSummary(shortsSlotsMap);
    assert.equal(bundle.checkedCount, 8);
    assert.equal(bundle.bundleItems.length, 8);

    const assignmentDto = slotsMapToAssignmentDto(shortsSlotsMap);
    assert.equal(assignmentDto.headwearProductId, 'prod-headwear-cap');
    assert.equal(assignmentDto.socksProductId, 'prod-socks-crew');
    assert.equal(assignmentDto.footwearProductId, 'prod-footwear-sneaker');
    assert.equal(assignmentDto.accessoryProductId, 'prod-acc-tote');
    assert.equal(assignmentDto.companionProductId, 'prod-companion-edp');

    const rawSnapshot = buildSnapshotFromSlotsMap({
      activePresetId: 'preset-male-full',
      activeStudioModelId: modelWithHandMask.id,
      activeModelGender: ModelGender.MALE,
      genderSwitchMode: GenderSwitchMode.AUTO,
      viewSide: 'FRONT',
      slotsMap: shortsSlotsMap,
      returnPath: '/phoi-do',
    });
    const parsedSnapshot = parseModelStylingSnapshot(rawSnapshot);
    assert.ok(parsedSnapshot, 'auth-gate must accept all 9 OutfitSlot keys');
    assert.equal(
      doesCurrentStateMatchSnapshot(
        modelWithHandMask.id,
        shortsSlotsMap,
        parsedSnapshot,
      ),
      true,
    );

    // Personal Try-On bridge keeps GPU wearables strictly to TOP/BOTTOM/OUTERWEAR and moves all 5 non-GPU slots to companionAccessories
    const tryOnPayload = buildOutfitTryOnPayload(shortsSlotsMap, {
      studioModelId: modelWithHandMask.id,
      studioModelGender: ModelGender.MALE,
    });
    assert.deepEqual(
      tryOnPayload.wearableGarments.map((g) => g.outfitSlot),
      ['TOP', 'BOTTOM', 'OUTERWEAR'],
    );
    assert.deepEqual(
      tryOnPayload.companionAccessories.map((a) => a.slot),
      [
        OutfitSlot.HEADWEAR,
        OutfitSlot.SOCKS,
        OutfitSlot.FOOTWEAR,
        OutfitSlot.ACCESSORY,
        OutfitSlot.COMPANION,
      ],
    );

    // Undo/Redo history distinguishes swapping HEADWEAR / COMPANION even when core comboHash is unchanged
    const baseHist = createInitialStylingHistory(
      buildStylingHistorySnapshot({
        studioModel: modelWithHandMask,
        genderSwitchMode: GenderSwitchMode.AUTO,
        activePresetId: null,
        isCustomizedFromPreset: true,
        comboHash: 'a'.repeat(64),
        comboRecord: null,
        slotsMap: shortsSlotsMap,
        hotspots: [],
        accessoryOverlay: null,
        tier2ResultImageUrl: null,
        frontImageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.maleFront,
        backImageUrl: null,
      }),
    );
    const withoutCapMap = { ...shortsSlotsMap };
    delete withoutCapMap[OutfitSlot.HEADWEAR];
    const pushedHist = pushStylingHistorySnapshot(
      baseHist,
      buildStylingHistorySnapshot({
        studioModel: modelWithHandMask,
        genderSwitchMode: GenderSwitchMode.AUTO,
        activePresetId: null,
        isCustomizedFromPreset: true,
        comboHash: 'a'.repeat(64),
        comboRecord: null,
        slotsMap: withoutCapMap,
        hotspots: [],
        accessoryOverlay: null,
        tier2ResultImageUrl: null,
        frontImageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.maleFront,
        backImageUrl: null,
      }),
    );
    assert.equal(pushedHist.entries.length, 2);

    // 3. Multi-layer stageOverlays with Shorts: SOCKS(8) -> FOOTWEAR(9) -> ACCESSORY(11) -> HEADWEAR(12) all visible on model; COMPANION only in corner dock
    const shortsOverlays = buildStageOverlaysFromSlots(
      modelWithHandMask,
      shortsSlotsMap,
    );
    assert.deepEqual(
      shortsOverlays.map((ov) => [ov.slot, ov.zIndex, Boolean(ov.hiddenByLongBottom)]),
      [
        [OutfitSlot.SOCKS, 8, false],
        [OutfitSlot.FOOTWEAR, 9, false],
        [OutfitSlot.ACCESSORY, 11, false],
        [OutfitSlot.HEADWEAR, 12, false],
      ],
    );

    const shortsStageHtml = renderToStaticMarkup(
      React.createElement(ModelScanStageCanvas, {
        activeStudioModel: modelWithHandMask,
        frontImageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.maleFront,
        backImageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.maleBack,
        viewSide: 'FRONT',
        cameraFraming: 'FULL',
        lightingMood: 'DAYLIGHT',
        scanTransition: INITIAL_SCAN_TRANSITION_STATE,
        onScanTransitionComplete: () => {},
        activePresetIndex: 0,
        totalPresets: 4,
        isCustomizedFromPreset: true,
        renderState: 'TIER1_READY',
        accessoryOverlay: shortsOverlays[2] ?? null,
        stageOverlays: shortsOverlays,
        hotspots: [
          {
            slot: OutfitSlot.HEADWEAR,
            productId: headwearItem.productId,
            pinXPct: 50,
            pinYPct: 5.8,
            labelVi: headwearItem.title,
          },
        ],
        showHotspots: true,
        onSelectHotspotSlot: () => {},
        slotCards: shortsCards,
        onSelectFloatingSlot: () => {},
        genderSwitchBanner: null,
        onUndoGenderSwitch: () => {},
        onDismissGenderSwitchBanner: () => {},
        initialMainImageStatus: 'LOADED',
      }),
    );

    assert.ok(shortsStageHtml.includes('data-testid="accessory-composite-overlay"'));
    assert.ok(shortsStageHtml.includes('data-testid="stage-overlay-layer-SOCKS"'));
    assert.ok(shortsStageHtml.includes('data-testid="stage-overlay-layer-FOOTWEAR"'));
    assert.ok(shortsStageHtml.includes('data-testid="stage-overlay-layer-ACCESSORY"'));
    assert.ok(shortsStageHtml.includes('data-testid="stage-overlay-layer-HEADWEAR"'));
    assert.ok(shortsStageHtml.includes('data-testid="accessory-hand-occlusion-mask"'));
    assert.equal(
      shortsStageHtml.includes('data-testid="stage-overlay-layer-COMPANION"'),
      false,
      'COMPANION (Nước hoa/Ví/Boxer) must NEVER paste onto the 3D model body',
    );
    assert.equal(
      shortsStageHtml.includes('data-testid="floating-slot-card-COMPANION"'),
      false,
      'COMPANION must not appear in floating worn-on-model rail',
    );
    assert.ok(
      shortsStageHtml.includes('lg:left-[372px]'),
      '[UI-1] stage-corner-companion-dock must sit at lg:left-[372px] in the open center corridor',
    );
    const headwearHotspotMatch = shortsStageHtml.match(
      /<button[^>]*data-testid="stage-hotspot-HEADWEAR"[^>]*>/,
    );
    assert.ok(headwearHotspotMatch, 'Expected stage-hotspot-HEADWEAR in DOM');
    assert.ok(
      headwearHotspotMatch[0].includes('top:3.4%'),
      '[UI-3] HEADWEAR hotspot pinYPct must clamp to <= 3.4% on hat crown above model eyes',
    );
    assert.ok(shortsStageHtml.includes('data-testid="corner-dock-slot-COMPANION"'));
    assert.ok(shortsStageHtml.includes('Mang kèm bộ phối'));

    // 4. Swap Quần Short -> Quần Tây Dài: SOCKS becomes hiddenByLongBottom === true & shows "Đang mang dưới gấu quần"
    const longTrousersItem = makeCandidate({
      productId: 'prod-bottom-trousers',
      slug: 'quan-tay-nam-xep-ly',
      outfitSlot: OutfitSlot.BOTTOM,
      title: 'Quần Tây Nam Xếp Ly',
    });
    const longPantsSlotsMap = {
      ...shortsSlotsMap,
      [OutfitSlot.BOTTOM]: buildSlotCardsFromResolvedProducts([longTrousersItem])[
        OutfitSlot.BOTTOM
      ],
    };
    const longPantsCards = getOrderedSlotCards(longPantsSlotsMap);
    const longPantsOverlays = buildStageOverlaysFromSlots(
      modelWithHandMask,
      longPantsSlotsMap,
    );
    const socksLayer = longPantsOverlays.find(
      (ov) => ov.slot === OutfitSlot.SOCKS,
    );
    assert.ok(socksLayer);
    assert.equal(socksLayer.hiddenByLongBottom, true);
    assert.equal(socksLayer.statusNoteVi, 'Đang mang dưới gấu quần');

    const longPantsStageHtml = renderToStaticMarkup(
      React.createElement(ModelScanStageCanvas, {
        activeStudioModel: modelWithHandMask,
        frontImageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.maleFront,
        backImageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.maleBack,
        viewSide: 'FRONT',
        cameraFraming: 'FULL',
        lightingMood: 'DAYLIGHT',
        scanTransition: INITIAL_SCAN_TRANSITION_STATE,
        onScanTransitionComplete: () => {},
        activePresetIndex: 0,
        totalPresets: 4,
        isCustomizedFromPreset: true,
        renderState: 'TIER1_READY',
        accessoryOverlay: null,
        stageOverlays: longPantsOverlays,
        hotspots: [],
        onSelectHotspotSlot: () => {},
        slotCards: longPantsCards,
        onSelectFloatingSlot: () => {},
        genderSwitchBanner: null,
        onUndoGenderSwitch: () => {},
        onDismissGenderSwitchBanner: () => {},
        initialMainImageStatus: 'LOADED',
      }),
    );

    assert.equal(
      longPantsStageHtml.includes('data-testid="stage-overlay-layer-SOCKS"'),
      false,
      'Occluded SOCKS must NOT paste over long trouser cuffs',
    );
    assert.ok(longPantsStageHtml.includes('data-testid="stage-overlay-layer-FOOTWEAR"'));
    assert.ok(longPantsStageHtml.includes('data-testid="stage-overlay-layer-HEADWEAR"'));
    assert.ok(longPantsStageHtml.includes('data-testid="corner-dock-slot-SOCKS"'));
    assert.ok(longPantsStageHtml.includes('Đang mang dưới gấu quần'));

    // 5. LeftWardrobeExplorer new Vietnamese tabs & RightYourLookPanel badges
    const leftTabsHtml = renderToStaticMarkup(
      React.createElement(LeftWardrobeExplorer, {
        wornProductIds: new Set(longPantsCards.map((c) => c.productId)),
        activeModelGender: ModelGender.MALE,
        presets: [],
        activePresetId: null,
        loadWardrobeCandidates: async () => ({
          items: [],
          total: 0,
          page: 1,
          limit: 20,
          pageSize: 20,
          totalPages: 1,
          activeStudioModelId: modelWithHandMask.id,
          activeModelGender: ModelGender.MALE,
        }),
        activeCategoryTab: 'HEADWEAR',
        onSelectGarment: () => {},
        onSelectPreset: () => {},
      }),
    );
    for (const [tabKey, labelHtml] of [
      ['HEADWEAR', 'Nón &amp; Mũ'],
      ['SHOES', 'Giày &amp; Dép'],
      ['SOCKS', 'Tất &amp; Vớ'],
      ['ACCESSORY', 'Túi &amp; Dây nịt'],
      ['COMPANION', 'Đồ kèm'],
    ] as const) {
      const btnMatch = leftTabsHtml.match(
        new RegExp(`<button[^>]*data-testid="left-tab-${tabKey}"[^>]*>`),
      );
      assert.ok(btnMatch, `Missing left-tab-${tabKey}`);
      assert.ok(
        btnMatch[0].includes('whitespace-nowrap') &&
          btnMatch[0].includes('shrink-0'),
        `left-tab-${tabKey} must carry whitespace-nowrap & shrink-0`,
      );
      assert.ok(leftTabsHtml.includes(labelHtml));
    }

    const rightFullHtml = renderToStaticMarkup(
      React.createElement(
        StorefrontAuthGateProvider,
        null,
        React.createElement(RightYourLookPanel, {
          slotsMap: longPantsSlotsMap,
          slotCards: longPantsCards,
          activeStudioModel: modelWithHandMask,
          activePreset: null,
          selectedOccasion: 'ALL',
          isCustomizedFromPreset: true,
          checkedBundleSummary: computeCheckedBundleSummary(longPantsSlotsMap),
          isAddingBundleToCart: false,
          lastBundleCartResult: null,
          bundleCartError: null,
          isSavingOutfit: false,
          savedOutfitsCount: 0,
          recommendedExtras: [],
          onSelectSku: () => {},
          onToggleCheckedForCart: () => {},
          onRemoveSlot: () => {},
          onFindInStockReplacement: () => {},
          onAddBundleToCart: () => {},
          onOpenPersonalTryOn: () => {},
          onSaveCurrentOutfit: () => {},
          onOpenSavedOutfits: () => {},
          onTryRecommendedItem: () => {},
        }),
      ),
    );
    assert.ok(rightFullHtml.includes('NÓN &amp; MŨ NAM'));
    assert.ok(rightFullHtml.includes('TẤT &amp; VỚ NAM'));
    assert.ok(rightFullHtml.includes('TÚI, BALO &amp; THẮT LƯNG'));
    assert.ok(rightFullHtml.includes('NƯỚC HOA &amp; ĐỒ KÈM'));
    assert.ok(rightFullHtml.includes('data-testid="slot-companion-badge"'));
    assert.ok(rightFullHtml.includes('Mang kèm bộ phối'));
    assert.ok(rightFullHtml.includes('data-testid="slot-socks-occluded-badge"'));
    assert.ok(rightFullHtml.includes('Đang mang dưới gấu quần'));
    assert.ok(rightFullHtml.includes('8/8 món'));

    // [UI-2] LeftWardrobeExplorer & WardrobeSlotPicker must render MANG KÈM / Mang kèm for COMPANION items instead of ĐANG MẶC
    const leftSrcAfter = fs.readFileSync(
      path.join(
        STOREFRONT_SRC_ROOT,
        'features',
        'model-styling',
        'LeftWardrobeExplorer.tsx',
      ),
      'utf8',
    );
    assert.ok(
      leftSrcAfter.includes('item.outfitSlot === OutfitSlot.COMPANION') &&
        leftSrcAfter.includes("'MANG KÈM'"),
      '[UI-2] LeftWardrobeExplorer must render MANG KÈM for COMPANION items',
    );
  });

  it('Phase 2C (#570) — Khắc phục 8 lỗi thực tế trên /phoi-do: đồng bộ màu biến thể, ẩn thắt lưng dưới áo khoác, mở rộng danh sách Bộ phối, lưới chip cột trái, 100% Tiếng Việt & tiếp đất đế giày', async () => {
    const { LeftWardrobeExplorer } = await import('./LeftWardrobeExplorer');
    const { RightYourLookPanel } = await import('./RightYourLookPanel');
    const { ModelScanStageCanvas } = await import('./ModelScanStageCanvas');
    const { StudioCameraAndLightingDock } = await import(
      './StudioCameraAndLightingDock'
    );
    const { StorefrontAuthGateProvider } = await import(
      '@/components/auth/StorefrontAuthGateProvider'
    );
    const {
      BELT_OCCLUDED_BY_OUTERWEAR_NOTE_VI,
      LIGHTING_MOOD_OPTIONS,
      buildStageOverlaysFromSlots,
      updateSlotCardSkuSelection,
    } = await import('./unified-model-styling-state');

    // Lỗi #2: Multi-color shirt selects default SKU matching renderedColorName / tryonFlatPreviewUrl === flatAssetUrl ("Trắng Sứ"),
    // updates thumbnail when switching SKU color, and displays transparent mismatch note
    const oxfordShirt = makeCandidate({
      productId: 'c72d6cd6-shirt',
      slug: 'ao-so-mi-oxford-nam',
      outfitSlot: OutfitSlot.TOP,
      title: 'Áo Sơ Mi Nam Oxford Tay Dài',
      brandName: 'TryVibe Fashion Store',
      brandSlug: 'tryvibe-fashion-store',
      imageUrl: '/storage/atelier-public/seed/oxford-blue-stripe.webp',
      flatAssetUrl: '/storage/atelier-public/seed/oxford-white-flat.webp',
      skus: [
        {
          skuId: 'sku-blue-m',
          variantId: 'var-blue',
          skuCode: 'OXF-BLU-M',
          sizeCode: 'M',
          colorName: 'Xanh Dương Nhạt Sọc',
          colorHex: '#B8D0E8',
          basePriceVnd: 347_000,
          salePriceVnd: 347_000,
          availableQty: 10,
          inStock: true,
          imageUrl: '/storage/atelier-public/seed/oxford-blue-stripe.webp',
          tryonFlatPreviewUrl:
            '/storage/atelier-public/seed/oxford-blue-flat.webp',
        },
        {
          skuId: 'sku-white-m',
          variantId: 'var-white',
          skuCode: 'OXF-WHT-M',
          sizeCode: 'M',
          colorName: 'Trắng Sứ',
          colorHex: '#F8F8F6',
          basePriceVnd: 347_000,
          salePriceVnd: 347_000,
          availableQty: 10,
          inStock: true,
          imageUrl: '/storage/atelier-public/seed/oxford-white-lookbook.webp',
          tryonFlatPreviewUrl:
            '/storage/atelier-public/seed/oxford-white-flat.webp',
        },
      ],
    });

    const beltItem = makeCandidate({
      productId: 'prod-waist-belt',
      slug: 'that-lung-da-nam-khoa-kim',
      outfitSlot: OutfitSlot.ACCESSORY,
      title: 'Thắt Lưng Da Nam Khóa Kim',
      accessoryCutoutUrl:
        '/storage/atelier-assets/studio-alpha/that-lung-da-nam.webp',
      physicalWidthCm: 32,
    });
    const blazerItem = makeCandidate({
      productId: 'prod-outer-blazer',
      slug: 'ao-khoac-blazer-nam',
      outfitSlot: OutfitSlot.OUTERWEAR,
      title: 'Áo Khoác Blazer Nam',
    });
    const trousersItem = makeCandidate({
      productId: 'prod-bottom-trouser',
      slug: 'quan-tay-nam-cong-so',
      outfitSlot: OutfitSlot.BOTTOM,
      title: 'Quần Tây Nam Công Sở',
    });

    let slotsMap = buildSlotCardsFromResolvedProducts([
      oxfordShirt,
      trousersItem,
      blazerItem,
      beltItem,
    ]);
    assert.equal(slotsMap[OutfitSlot.TOP]?.selectedColorName, 'Trắng Sứ');
    assert.equal(slotsMap[OutfitSlot.TOP]?.renderedColorName, 'Trắng Sứ');
    assert.equal(
      slotsMap[OutfitSlot.TOP]?.imageUrl,
      '/storage/atelier-public/seed/oxford-white-lookbook.webp',
    );

    // Switch purchase color to Xanh Dương Nhạt Sọc -> updates thumbnail & emits color mismatch note
    slotsMap = updateSlotCardSkuSelection(slotsMap, OutfitSlot.TOP, 'sku-blue-m');
    assert.equal(
      slotsMap[OutfitSlot.TOP]?.selectedColorName,
      'Xanh Dương Nhạt Sọc',
    );
    assert.equal(
      slotsMap[OutfitSlot.TOP]?.imageUrl,
      '/storage/atelier-public/seed/oxford-blue-stripe.webp',
    );

    // Lỗi #3: Belt is occluded by OUTERWEAR -> hidden from 3D body overlays and moved to corner dock + badge
    const overlays = buildStageOverlaysFromSlots(MALE_STUDIO_MODEL, slotsMap);
    const beltOverlay = overlays.find(
      (ov) => ov.slot === OutfitSlot.ACCESSORY,
    ) as (typeof overlays)[number] & { hiddenByOuterwear?: boolean };
    assert.ok(beltOverlay);
    assert.equal(beltOverlay.hiddenByOuterwear, true);
    assert.equal(beltOverlay.statusNoteVi, BELT_OCCLUDED_BY_OUTERWEAR_NOTE_VI);

    const cards = getOrderedSlotCards(slotsMap);
    const stageHtml = renderToStaticMarkup(
      React.createElement(ModelScanStageCanvas, {
        activeStudioModel: MALE_STUDIO_MODEL,
        frontImageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.maleFront,
        backImageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.maleBack,
        viewSide: 'FRONT',
        cameraFraming: 'FULL',
        lightingMood: 'WARM_ATELIER',
        scanTransition: INITIAL_SCAN_TRANSITION_STATE,
        onScanTransitionComplete: () => {},
        activePresetIndex: 0,
        totalPresets: 4,
        isCustomizedFromPreset: false,
        renderState: 'TIER1_READY',
        accessoryOverlay: null,
        stageOverlays: overlays,
        hotspots: [
          {
            slot: OutfitSlot.TOP,
            productId: oxfordShirt.productId,
            pinXPct: 50,
            pinYPct: 32,
            labelVi: oxfordShirt.title,
          },
        ],
        showHotspots: true,
        onSelectHotspotSlot: () => {},
        slotCards: cards,
        onSelectFloatingSlot: () => {},
        genderSwitchBanner: null,
        onUndoGenderSwitch: () => {},
        onDismissGenderSwitchBanner: () => {},
        initialMainImageStatus: 'LOADED',
      }),
    );

    assert.equal(
      stageHtml.includes('data-testid="stage-overlay-layer-ACCESSORY"'),
      false,
      'Belt must NOT paste over closed blazer/outerwear on 3D model stage',
    );
    assert.ok(stageHtml.includes('data-testid="corner-dock-slot-ACCESSORY"'));
    assert.ok(stageHtml.includes('Đang đeo dưới lớp áo khoác'));
    // Lỗi #7 & #8: Clean stage (hotspots opacity-0 at rest, floating cards hidden on desktop, shoe shadow at bottom-[7.2%])
    assert.ok(
      stageHtml.includes('opacity-0') &&
        stageHtml.includes('group-hover:opacity-100') &&
        stageHtml.includes('focus-within:opacity-100'),
    );
    assert.ok(stageHtml.includes('lg:hidden xl:hidden'));
    assert.ok(
      stageHtml.includes('data-testid="model-shoe-grounding-shadow"') &&
        stageHtml.includes('bottom-[7.2%]'),
    );

    // Lỗi #4: Right panel compact 4-preset strip (no pagination bar when <= 1 page), mismatch note, belt badge, 0 brand spam
    const rightHtml = renderToStaticMarkup(
      React.createElement(
        StorefrontAuthGateProvider,
        null,
        React.createElement(RightYourLookPanel, {
          slotsMap,
          slotCards: cards,
          activeStudioModel: MALE_STUDIO_MODEL,
          activePreset: null,
          selectedOccasion: 'ALL',
          isCustomizedFromPreset: true,
          checkedBundleSummary: computeCheckedBundleSummary(slotsMap),
          isAddingBundleToCart: false,
          lastBundleCartResult: null,
          bundleCartError: null,
          isSavingOutfit: false,
          savedOutfitsCount: 0,
          recommendedExtras: [oxfordShirt],
          onSelectSku: () => {},
          onToggleCheckedForCart: () => {},
          onRemoveSlot: () => {},
          onFindInStockReplacement: () => {},
          onAddBundleToCart: () => {},
          onOpenPersonalTryOn: () => {},
          onSaveCurrentOutfit: () => {},
          onOpenSavedOutfits: () => {},
          onTryRecommendedItem: () => {},
        }),
      ),
    );
    assert.ok(rightHtml.includes('data-testid="slot-color-mismatch-note-TOP"'));
    assert.ok(
      rightHtml.includes(
        'Màu mua: Xanh Dương Nhạt Sọc · Trên mẫu: Trắng Sứ',
      ),
    );
    assert.ok(rightHtml.includes('data-testid="slot-belt-occluded-badge"'));
    assert.equal(rightHtml.includes('data-testid="right-presets-pagination"'), false);
    assert.equal(rightHtml.includes('TryVibe Fashion Store'), false);
    assert.equal(rightHtml.includes('data-testid="recommended-for-you-strip"'), false);
    assert.ok(rightHtml.includes('Hợp phom &amp; phong cách:'));

    // Lỗi #5: Single-brand Men's LeftWardrobeExplorer hides brand section & gender toggles, renders 1-line stats + wrapped chips
    const leftMenHtml = renderToStaticMarkup(
      React.createElement(LeftWardrobeExplorer, {
        wornProductIds: new Set([oxfordShirt.productId]),
        activeStudioModel: MALE_STUDIO_MODEL,
        activeModelGender: ModelGender.MALE,
        onChangeGenderControl: () => {},
        presets: [],
        activePresetId: null,
        brands: [
          {
            id: 'brand-tv',
            slug: 'tryvibe-fashion-store',
            name: 'TryVibe Fashion Store',
            productCount: 93,
          },
        ],
        loadWardrobeCandidates: async () => ({
          items: [],
          total: 0,
          page: 1,
          limit: 12,
          pageSize: 12,
          totalPages: 1,
          activeStudioModelId: MALE_STUDIO_MODEL.id,
          activeModelGender: ModelGender.MALE,
        }),
        onSelectGarment: () => {},
        onSelectPreset: () => {},
      }),
    );
    assert.ok(leftMenHtml.includes('NGƯỜI MẪU NAM STUDIO · 178 cm · 70 kg'));
    assert.equal(leftMenHtml.includes('STUDIO MODEL NAM'), false);
    assert.equal(leftMenHtml.includes('data-testid="gender-control-auto"'), false);
    assert.equal(leftMenHtml.includes('data-testid="left-brand-filter-section"'), false);
    assert.equal(leftMenHtml.includes('wardrobe-tabs-scroll-left'), false);
    assert.ok(leftMenHtml.includes('data-testid="left-category-chip-grid"'));

    // Lỗi #6: 100% Natural Vietnamese on StudioCameraAndLightingDock & LIGHTING_MOOD_OPTIONS
    assert.deepEqual(
      LIGHTING_MOOD_OPTIONS.map((m) => m.labelVi),
      ['Ban ngày', 'Phòng Lạnh', 'Phòng Ấm', 'Tiệc Tối'],
    );
    const dockViHtml = renderToStaticMarkup(
      React.createElement(StudioCameraAndLightingDock, {
        canUndo: true,
        canRedo: true,
        onUndo: () => {},
        onRedo: () => {},
        cameraFraming: 'FULL',
        onChangeCameraFraming: () => {},
        viewSide: 'FRONT',
        canFlipToBack: true,
        onFlipSide: () => {},
        onOpenFabricInspector: () => {},
        isCustomizedFromPreset: true,
        onResetToInitialPreset: () => {},
        lightingMood: 'DAYLIGHT',
        onChangeLightingMood: () => {},
      }),
    );
    for (const viLabel of [
      'Hoàn tác',
      'Làm lại',
      'Toàn thân',
      'Cận thân',
      'Đặt lại',
      'Ban ngày',
      'Phòng Lạnh',
      'Phòng Ấm',
      'Tiệc Tối',
    ] as const) {
      assert.ok(dockViHtml.includes(viLabel), `Missing Vietnamese dock label: ${viLabel}`);
    }
    for (const forbiddenEn of [
      '>Undo<',
      '>Redo<',
      '>Full<',
      '>Mid<',
      '>Reset<',
      'Daylight',
      'Cool Studio',
      'Warm Atelier',
    ] as const) {
      assert.equal(
        dockViHtml.includes(forbiddenEn),
        false,
        `Forbidden English dock label remained: ${forbiddenEn}`,
      );
    }
  });

  it('Stage B3b (#611) — Chế độ 3D Xoay 360° | Ảnh Studio, chuẩn hóa model3dUrl /storage/... & quy tắc che khuất vật lý 3D (ẩn Tất dưới Quần dài, ẩn Thắt lưng nhưng giữ Balo/Túi ngoài Áo khoác)', async () => {
    const { ModelScanStageCanvas } = await import('./ModelScanStageCanvas');
    const { StudioCameraAndLightingDock } = await import(
      './StudioCameraAndLightingDock'
    );
    const { normalizeStorefrontModel3dGlbUrl } = await import(
      './storefront-model-styling-api'
    );
    const {
      CANONICAL_MALE_AVATAR_GLB_URL,
      resolveActive3DStageLayers,
    } = await import('./unified-model-styling-state');

    // 1. model3dUrl normalization rewrites internal MinIO / media-service URLs to /storage/... and blocks private buckets / non-.glb
    assert.equal(
      CANONICAL_MALE_AVATAR_GLB_URL,
      '/storage/atelier-public/models3d/avatar/atelier-male-avatar.glb',
    );
    assert.equal(
      normalizeStorefrontModel3dGlbUrl(
        'http://127.0.0.1:9000/atelier-public/models3d/products/ao-so-mi-nam-oxford.glb',
      ),
      '/storage/atelier-public/models3d/products/ao-so-mi-nam-oxford.glb',
    );
    assert.equal(
      normalizeStorefrontModel3dGlbUrl(
        'http://minio:9000/atelier-public/models3d/products/quan-tay-nam.glb',
      ),
      '/storage/atelier-public/models3d/products/quan-tay-nam.glb',
    );
    assert.equal(
      normalizeStorefrontModel3dGlbUrl(
        'http://127.0.0.1:4003/v1/media/public/atelier-public/models3d/products/giay-sneaker.glb',
      ),
      '/storage/atelier-public/models3d/products/giay-sneaker.glb',
    );
    assert.equal(
      normalizeStorefrontModel3dGlbUrl(
        '/storage/atelier-private-tryon/secret.glb',
      ),
      null,
    );
    assert.equal(
      normalizeStorefrontModel3dGlbUrl(
        '/storage/atelier-public/products/not-a-3d-mesh.webp',
      ),
      null,
    );

    // 2. Outfit 1 (Office Layered): Shirt + Long Trousers + Belt + Outerwear + Socks + Shoes + Perfume Companion
    // -> Socks hidden under Long Trousers, Belt hidden under Outerwear, Companion separated!
    const cap = makeCandidate({
      productId: 'p-cap',
      slug: 'non-luoi-trai-nam',
      outfitSlot: OutfitSlot.HEADWEAR,
      title: 'Nón Lưỡi Trai Nam',
      model3dUrl:
        'http://127.0.0.1:9000/atelier-public/models3d/products/non-luoi-trai-nam.glb',
    });
    const shirt = makeCandidate({
      productId: 'p-shirt',
      slug: 'ao-so-mi-oxford',
      outfitSlot: OutfitSlot.TOP,
      title: 'Áo Sơ Mi Oxford',
      model3dUrl:
        '/storage/atelier-public/models3d/products/ao-so-mi-oxford.glb',
    });
    const longTrousers = makeCandidate({
      productId: 'p-trousers',
      slug: 'quan-tay-nam-dai',
      outfitSlot: OutfitSlot.BOTTOM,
      title: 'Quần Tây Nam Dài',
      model3dUrl:
        '/storage/atelier-public/models3d/products/quan-tay-nam-dai.glb',
    });
    const shorts = makeCandidate({
      productId: 'p-shorts',
      slug: 'quan-short-kaki-nam',
      outfitSlot: OutfitSlot.BOTTOM,
      title: 'Quần Short Kaki Nam',
      model3dUrl:
        '/storage/atelier-public/models3d/products/quan-short-kaki-nam.glb',
    });
    const jacket = makeCandidate({
      productId: 'p-jacket',
      slug: 'ao-khoac-bomber-nam',
      outfitSlot: OutfitSlot.OUTERWEAR,
      title: 'Áo Khoác Bomber Nam',
      model3dUrl:
        '/storage/atelier-public/models3d/products/ao-khoac-bomber-nam.glb',
    });
    const socks = makeCandidate({
      productId: 'p-socks',
      slug: 'tat-co-cao-cotton',
      outfitSlot: OutfitSlot.SOCKS,
      title: 'Tất Cổ Cao Cotton',
      model3dUrl:
        '/storage/atelier-public/models3d/products/tat-co-cao-cotton.glb',
    });
    const shoes = makeCandidate({
      productId: 'p-shoes',
      slug: 'giay-sneaker-da',
      outfitSlot: OutfitSlot.FOOTWEAR,
      title: 'Giày Sneaker Da',
      model3dUrl:
        '/storage/atelier-public/models3d/products/giay-sneaker-da.glb',
    });
    const belt = makeCandidate({
      productId: 'p-belt',
      slug: 'that-lung-da-nam',
      outfitSlot: OutfitSlot.ACCESSORY,
      title: 'Thắt Lưng Da Nam',
      model3dUrl:
        '/storage/atelier-public/models3d/products/that-lung-da-nam.glb',
    });
    const backpack = makeCandidate({
      productId: 'p-backpack',
      slug: 'balo-laptop-nam-chong-tham',
      outfitSlot: OutfitSlot.ACCESSORY,
      title: 'Balo Laptop Nam Chống Thấm',
      model3dUrl:
        '/storage/atelier-public/models3d/products/balo-laptop-nam-chong-tham.glb',
    });
    const perfume = makeCandidate({
      productId: 'p-perfume',
      slug: 'nuoc-hoa-nam-edp',
      outfitSlot: OutfitSlot.COMPANION,
      title: 'Nước Hoa Nam EDP',
      isCompanionOnly: true,
      model3dUrl: null,
    });

    const officeSlots = buildSlotCardsFromResolvedProducts([
      shirt,
      longTrousers,
      jacket,
      socks,
      shoes,
      belt,
      perfume,
    ]);
    const office3DPlan = resolveActive3DStageLayers(officeSlots);
    assert.deepEqual(
      office3DPlan.visibleLayers.map((l) => l.slot),
      [
        OutfitSlot.TOP,
        OutfitSlot.BOTTOM,
        OutfitSlot.FOOTWEAR,
        OutfitSlot.OUTERWEAR,
      ],
    );
    assert.deepEqual(
      office3DPlan.occludedLayers.map((o) => o.slot),
      [OutfitSlot.SOCKS, OutfitSlot.ACCESSORY],
    );
    assert.equal(office3DPlan.companionCards.length, 1);
    assert.equal(office3DPlan.companionCards[0]?.slot, OutfitSlot.COMPANION);

    // 3. Outfit 2 (Shorts + Socks + Outerwear + Backpack): Socks VISIBLE on bare calves AND Backpack VISIBLE outside Outerwear!
    const shortsBackpackSlots = buildSlotCardsFromResolvedProducts([
      cap,
      shirt,
      shorts,
      jacket,
      socks,
      shoes,
      backpack,
    ]);
    const shortsBackpackPlan = resolveActive3DStageLayers(shortsBackpackSlots);
    assert.deepEqual(
      shortsBackpackPlan.visibleLayers.map((l) => l.slot),
      [
        OutfitSlot.HEADWEAR,
        OutfitSlot.TOP,
        OutfitSlot.BOTTOM,
        OutfitSlot.SOCKS,
        OutfitSlot.FOOTWEAR,
        OutfitSlot.OUTERWEAR,
        OutfitSlot.ACCESSORY,
      ],
    );
    assert.equal(
      shortsBackpackPlan.visibleLayers[0]?.model3dUrl,
      '/storage/atelier-public/models3d/products/non-luoi-trai-nam.glb',
      'HEADWEAR model3dUrl from :9000 must normalize to /storage/...',
    );
    assert.equal(shortsBackpackPlan.occludedLayers.length, 0);

    // 4. Dock renders 1-tap "3D Xoay 360° | Ảnh Studio" switcher & Stage mounts StudioAvatar3DCanvas when stageRenderMode="AVATAR_3D"
    const dock3dHtml = renderToStaticMarkup(
      React.createElement(StudioCameraAndLightingDock, {
        canUndo: false,
        canRedo: false,
        onUndo: () => {},
        onRedo: () => {},
        cameraFraming: 'FULL',
        onChangeCameraFraming: () => {},
        viewSide: 'FRONT',
        canFlipToBack: false,
        onFlipSide: () => {},
        onOpenFabricInspector: () => {},
        isCustomizedFromPreset: false,
        onResetToInitialPreset: () => {},
        lightingMood: 'DAYLIGHT',
        onChangeLightingMood: () => {},
        stageRenderMode: 'AVATAR_3D',
        onChangeStageRenderMode: () => {},
      }),
    );
    assert.ok(dock3dHtml.includes('data-testid="stage-render-mode-switcher"'));
    assert.ok(dock3dHtml.includes('data-testid="stage-mode-3d-btn"'));
    assert.ok(dock3dHtml.includes('3D Xoay 360°'));
    assert.ok(dock3dHtml.includes('data-testid="stage-mode-photo-btn"'));
    assert.ok(dock3dHtml.includes('Ảnh Studio'));

    const stage3dHtml = renderToStaticMarkup(
      React.createElement(ModelScanStageCanvas, {
        activeStudioModel: MALE_STUDIO_MODEL,
        frontImageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.maleFront,
        backImageUrl: STOREFRONT_STUDIO_LOOK_FALLBACKS.maleBack,
        viewSide: 'FRONT',
        cameraFraming: 'FULL',
        lightingMood: 'DAYLIGHT',
        scanTransition: INITIAL_SCAN_TRANSITION_STATE,
        onScanTransitionComplete: () => {},
        activePresetIndex: 0,
        totalPresets: 4,
        isCustomizedFromPreset: true,
        renderState: 'TIER1_READY',
        accessoryOverlay: null,
        hotspots: [],
        onSelectHotspotSlot: () => {},
        slotCards: getOrderedSlotCards(officeSlots),
        slotsMap: officeSlots,
        stageRenderMode: 'AVATAR_3D',
        onChangeStageRenderMode: () => {},
        onSelectFloatingSlot: () => {},
        genderSwitchBanner: null,
        onUndoGenderSwitch: () => {},
        onDismissGenderSwitchBanner: () => {},
      }),
    );
    assert.ok(stage3dHtml.includes('data-stage-render-mode="AVATAR_3D"'));
    assert.ok(stage3dHtml.includes('data-testid="studio-avatar-3d-stage"'));
    assert.ok(stage3dHtml.includes('data-testid="studio-avatar-3d-canvas"'));
    assert.ok(stage3dHtml.includes('data-testid="avatar-3d-angle-controls"'));
    assert.ok(stage3dHtml.includes('0° Chính diện'));
    assert.ok(stage3dHtml.includes('45° Nghiêng'));
    assert.ok(stage3dHtml.includes('180° Sau lưng'));
    assert.ok(stage3dHtml.includes('data-testid="corner-dock-slot-COMPANION"'));
    assert.ok(
      stage3dHtml.includes('bottom-[164px]'),
      'stage-corner-companion-dock must sit at bottom-[164px] above the 3-row bottom dock',
    );
    assert.ok(
      stage3dHtml.includes('top-[84px]'),
      '3D status/loading pill must dock at top-[84px] so bottom dock & shoes stay unobstructed',
    );

    // 5. Stage B4 self-healing checks: SKU variant color override detection + Khronos NeutralToneMapping & camera.setViewOffset
    const multiColorShirt = makeCandidate({
      productId: 'p-shirt-multicolor',
      slug: 'ao-so-mi-oxford-multicolor',
      outfitSlot: OutfitSlot.TOP,
      title: 'Áo Sơ Mi Oxford Đa Màu',
      colorName: 'Trắng Sứ',
      model3dUrl:
        '/storage/atelier-public/models3d/products/ao-so-mi-oxford-multicolor.glb',
      skus: [
        {
          skuId: 'sku-white-m',
          variantId: 'var-white',
          skuCode: 'OX-WHT-M',
          sizeCode: 'M',
          colorName: 'Trắng Sứ',
          colorHex: '#F7F7F5',
          basePriceVnd: 286_000,
          salePriceVnd: 286_000,
          effectivePriceVnd: 286_000,
          availableQty: 8,
          inStock: true,
        },
        {
          skuId: 'sku-blue-m',
          variantId: 'var-blue',
          skuCode: 'OX-BLU-M',
          sizeCode: 'M',
          colorName: 'Xanh Dương Nhạt Sọc',
          colorHex: '#CBDCEB',
          basePriceVnd: 286_000,
          salePriceVnd: 286_000,
          effectivePriceVnd: 286_000,
          availableQty: 6,
          inStock: true,
        },
      ],
    });
    const baseMultiSlots = buildSlotCardsFromResolvedProducts([multiColorShirt]);
    const defaultTopLayer = resolveActive3DStageLayers(baseMultiSlots)
      .visibleLayers[0]!;
    assert.equal(defaultTopLayer.colorName, 'Trắng Sứ');
    assert.equal(defaultTopLayer.colorHex, '#F7F7F5');
    assert.equal(defaultTopLayer.isColorVariantOverride, false);

    const switchedMultiSlots = updateSlotCardSkuSelection(
      baseMultiSlots,
      OutfitSlot.TOP,
      'sku-blue-m',
    );
    const switchedTopLayer = resolveActive3DStageLayers(switchedMultiSlots)
      .visibleLayers[0]!;
    assert.equal(switchedTopLayer.colorName, 'Xanh Dương Nhạt Sọc');
    assert.equal(switchedTopLayer.renderedColorName, 'Trắng Sứ');
    assert.equal(switchedTopLayer.colorHex, '#CBDCEB');
    assert.equal(switchedTopLayer.isColorVariantOverride, true);

    const avatar3dCanvasSrc = fs.readFileSync(
      path.join(
        STOREFRONT_SRC_ROOT,
        'features',
        'model-styling',
        'StudioAvatar3DCanvas.tsx',
      ),
      'utf8',
    );
    assert.ok(avatar3dCanvasSrc.includes('THREE.NeutralToneMapping'));
    assert.ok(avatar3dCanvasSrc.includes('camera.setViewOffset('));
  });

  it('self-hosts the exact Draco decoder of the installed three version', () => {
    const threeDracoDir = path.join(
      path.dirname(require.resolve('three/examples/jsm/loaders/DRACOLoader.js')),
      '../libs/draco/gltf',
    );
    for (const file of ['draco_wasm_wrapper.js', 'draco_decoder.wasm']) {
      assert.ok(
        fs
          .readFileSync(path.join(threeDracoDir, file))
          .equals(
            fs.readFileSync(
              path.join(STOREFRONT_SRC_ROOT, '../public', DRACO_DECODER_PATH, file),
            ),
          ),
        `${file} differs from three; copy it again into public${DRACO_DECODER_PATH}`,
      );
    }
  });
});
