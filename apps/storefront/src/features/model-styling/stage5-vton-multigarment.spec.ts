import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  AddOutfitBundleRequestDtoSchema,
  OutfitSlot,
  TryOnGarmentCategory,
} from '@atelier/contracts';
import {
  buildBundleRequestFromTryOnModal,
  buildSequentialP1TryOnSteps,
  formatSequentialP1ProgressTrailVi,
  type OutfitTryOnAccessoryItem,
  type OutfitTryOnPayload,
  type OutfitTryOnWearableItem,
} from '@/features/virtual-tryon/outfit-tryon-bridge';

// Expose React on globalThis for tsx JSX runtime when SSR-rendering Next.js components
(globalThis as unknown as { React?: typeof React }).React = React;

// Register CSS Module loader hook so Node/tsx can import .module.css cleanly
registerHooks({
  load(url, context, nextLoad) {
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

const SAMPLE_TOP: OutfitTryOnWearableItem = {
  productId: 'prod-ao-so-mi-lua',
  slug: 'ao-so-mi-lua-kem',
  title: 'Áo sơ mi lụa',
  outfitSlot: 'TOP',
  skuId: 'sku-top-m',
  sizeCode: 'M',
  colorName: 'Kem Ngà',
  garmentImageUrl: '/assets/ao-so-mi-lua.webp',
  priceVnd: 1_850_000,
  availableQty: 5,
};

const SAMPLE_BOTTOM: OutfitTryOnWearableItem = {
  productId: 'prod-quan-tay-suong',
  slug: 'quan-tay-ong-suong',
  title: 'Quần tây ống suông',
  outfitSlot: 'BOTTOM',
  skuId: 'sku-bottom-m',
  sizeCode: 'M',
  colorName: 'Nâu Cacao',
  garmentImageUrl: '/assets/quan-tay.webp',
  priceVnd: 2_150_000,
  availableQty: 3,
};

const SAMPLE_OUTERWEAR: OutfitTryOnWearableItem = {
  productId: 'prod-blazer-tweed',
  slug: 'ao-khoac-blazer-tweed',
  title: 'Blazer Tweed Cổ Điển',
  outfitSlot: 'OUTERWEAR',
  skuId: 'sku-outer-m',
  sizeCode: 'M',
  colorName: 'Vàng Kem',
  garmentImageUrl: '/assets/blazer-tweed.webp',
  priceVnd: 3_490_000,
  availableQty: 2,
};

const SAMPLE_ONE_PIECE: OutfitTryOnWearableItem = {
  productId: 'prod-dam-satin',
  slug: 'dam-du-tiec-satin',
  title: 'Đầm Lụa Satin Dự Tiệc',
  outfitSlot: 'ONE_PIECE',
  skuId: 'sku-dress-s',
  sizeCode: 'S',
  colorName: 'Champagne',
  garmentImageUrl: '/assets/dam-satin.webp',
  priceVnd: 4_200_000,
  availableQty: 4,
};

const SAMPLE_ACCESSORY_INSTOCK: OutfitTryOnAccessoryItem = {
  productId: 'prod-clutch-gold',
  slug: 'vi-clutch-champagne',
  title: 'Ví Cầm Tay Clutch Champagne',
  skuId: 'sku-acc-gold',
  sizeCode: 'OS',
  colorName: 'Vàng Champagne',
  imageUrl: '/assets/clutch-gold.webp',
  priceVnd: 1_290_000,
  availableQty: 4,
  checkedForCart: true,
};

const SAMPLE_ACCESSORY_OOS: OutfitTryOnAccessoryItem = {
  productId: 'prod-tui-da-het-hang',
  slug: 'tui-xach-da-het-hang',
  title: 'Túi Xách Da Mini',
  skuId: 'sku-acc-oos',
  sizeCode: 'OS',
  colorName: 'Đen Tuyền',
  imageUrl: '/assets/tui-da.webp',
  priceVnd: 2_590_000,
  availableQty: 0,
  checkedForCart: true,
};

describe('Chặng 5.2 & 5.3b — Multi-Garment VirtualTryOnModal P1, Flash Sale Live UI & Real Back-in-Stock', () => {
  it('DoD 2a: buildSequentialP1TryOnSteps tách sạch ACCESSORY, giữ đúng thứ tự TOP -> BOTTOM -> OUTERWEAR và ONE_PIECE -> OUTERWEAR kèm nhãn tiến trình tiếng Việt', () => {
    // 1. Out-of-order separates + stray ACCESSORY -> strict TOP -> BOTTOM -> OUTERWEAR (0 ACCESSORY)
    const threeLayerSteps = buildSequentialP1TryOnSteps([
      SAMPLE_OUTERWEAR,
      {
        ...SAMPLE_TOP,
        productId: 'prod-acc-stray',
        title: 'Túi Xách Stray',
        outfitSlot: 'ACCESSORY',
      },
      SAMPLE_BOTTOM,
      SAMPLE_TOP,
    ]);

    assert.equal(threeLayerSteps.length, 3);
    assert.deepEqual(
      threeLayerSteps.map((s) => s.outfitSlot),
      ['TOP', 'BOTTOM', 'OUTERWEAR'],
    );
    assert.equal(
      threeLayerSteps.some((s) => (s.outfitSlot as string) === 'ACCESSORY'),
      false,
    );
    assert.equal(
      threeLayerSteps[0]?.stageLabelVi,
      'Bước 1/3: Đang ướm Áo sơ mi lụa...',
    );
    assert.equal(
      threeLayerSteps[1]?.stageLabelVi,
      'Bước 2/3: Đang ghép Quần tây ống suông...',
    );
    assert.equal(
      threeLayerSteps[2]?.stageLabelVi,
      'Bước 3/3: Đang ghép Blazer Tweed Cổ Điển...',
    );
    for (const step of threeLayerSteps) {
      assert.equal(step.priorityClass, 'P1_PRIVATE_USER_TRYON');
      assert.equal(step.bucketPolicy, 'atelier-private-tryon');
      assert.equal(step.ttlSeconds, 900);
    }

    // 2. Two-piece TOP + BOTTOM -> exact "Bước 1/2: ..." and "Bước 2/2: ..."
    const twoPieceSteps = buildSequentialP1TryOnSteps([
      SAMPLE_BOTTOM,
      SAMPLE_TOP,
    ]);
    assert.equal(twoPieceSteps.length, 2);
    assert.equal(
      twoPieceSteps[0]?.stageLabelVi,
      'Bước 1/2: Đang ướm Áo sơ mi lụa...',
    );
    assert.equal(
      twoPieceSteps[1]?.stageLabelVi,
      'Bước 2/2: Đang ghép Quần tây ống suông...',
    );
    assert.equal(
      formatSequentialP1ProgressTrailVi(twoPieceSteps),
      'Bước 1/2: Đang ướm Áo sơ mi lụa... → Bước 2/2: Đang ghép Quần tây ống suông...',
    );

    // 3. ONE_PIECE + OUTERWEAR -> strict ONE_PIECE -> OUTERWEAR (drops conflicting TOP/BOTTOM)
    const onePieceSteps = buildSequentialP1TryOnSteps([
      SAMPLE_OUTERWEAR,
      SAMPLE_TOP,
      SAMPLE_ONE_PIECE,
      SAMPLE_BOTTOM,
    ]);
    assert.equal(onePieceSteps.length, 2);
    assert.deepEqual(
      onePieceSteps.map((s) => s.outfitSlot),
      ['ONE_PIECE', 'OUTERWEAR'],
    );
    assert.equal(onePieceSteps[0]?.garmentCategory, TryOnGarmentCategory.OVERALL);
    assert.equal(
      onePieceSteps[0]?.stageLabelVi,
      'Bước 1/2: Đang ướm Đầm Lụa Satin Dự Tiệc...',
    );
    assert.equal(
      onePieceSteps[1]?.stageLabelVi,
      'Bước 2/2: Đang ghép Blazer Tweed Cổ Điển...',
    );
  });

  it('DoD 2b: buildBundleRequestFromTryOnModal gom đủ wearableGarments + companionAccessories được tích chọn kèm sizeCode/skuId và tự loại món availableQty === 0', () => {
    const oosWearable: OutfitTryOnWearableItem = {
      ...SAMPLE_OUTERWEAR,
      availableQty: 0,
    };

    const req = buildBundleRequestFromTryOnModal(
      [SAMPLE_BOTTOM, SAMPLE_TOP, oosWearable],
      [SAMPLE_ACCESSORY_INSTOCK, SAMPLE_ACCESSORY_OOS],
      {
        [SAMPLE_ACCESSORY_INSTOCK.productId]: true,
        [SAMPLE_ACCESSORY_OOS.productId]: true,
      },
      {
        studioModelId: 'model-male-std',
        sourcePresetId: 'preset-office-01',
      },
    );

    // Only TOP, BOTTOM, and in-stock ACCESSORY remain; both OOS wearable and OOS accessory are excluded
    assert.equal(req.items.length, 3);
    assert.deepEqual(
      req.items.map((item) => ({
        slot: item.slot,
        skuId: item.skuId,
        sizeCode: item.sizeCode,
        qty: item.qty,
        fromAiTryon: item.fromAiTryon,
      })),
      [
        {
          slot: OutfitSlot.TOP,
          skuId: 'sku-top-m',
          sizeCode: 'M',
          qty: 1,
          fromAiTryon: true,
        },
        {
          slot: OutfitSlot.BOTTOM,
          skuId: 'sku-bottom-m',
          sizeCode: 'M',
          qty: 1,
          fromAiTryon: true,
        },
        {
          slot: OutfitSlot.ACCESSORY,
          skuId: 'sku-acc-gold',
          sizeCode: 'OS',
          qty: 1,
          fromAiTryon: true,
        },
      ],
    );

    // Validate 100% compatibility with @atelier/contracts AddOutfitBundleRequestDtoSchema
    const contractCheck = AddOutfitBundleRequestDtoSchema.safeParse(req);
    assert.equal(
      contractCheck.success,
      true,
      `Bundle payload failed schema validation: ${
        contractCheck.success ? '' : JSON.stringify(contractCheck.error.issues)
      }`,
    );

    // Unchecking the in-stock companion accessory excludes it from the cart payload
    const uncheckedReq = buildBundleRequestFromTryOnModal(
      [SAMPLE_TOP, SAMPLE_BOTTOM],
      [SAMPLE_ACCESSORY_INSTOCK],
      { [SAMPLE_ACCESSORY_INSTOCK.productId]: false },
    );
    assert.equal(uncheckedReq.items.length, 2);
    assert.equal(
      uncheckedReq.items.some((i) => i.slot === OutfitSlot.ACCESSORY),
      false,
    );
  });

  it('DoD 2c: VirtualTryOnModal SSR với outfitTryOnPayload hiển thị đầy đủ thanh đa món, nút Ướm trọn bộ, pill thử lẻ, mục phụ kiện tách biệt và nút Thêm trọn bộ vừa thử vào giỏ', async () => {
    const { VirtualTryOnModal } = await import(
      '@/features/virtual-tryon/VirtualTryOnModal'
    );

    const payload: OutfitTryOnPayload = {
      wearableGarments: [SAMPLE_TOP, SAMPLE_BOTTOM],
      companionAccessories: [SAMPLE_ACCESSORY_INSTOCK, SAMPLE_ACCESSORY_OOS],
      studioModelId: 'model-male-std',
      studioModelGender: 'MALE',
      sourcePresetId: 'preset-office-01',
      comboHash: null,
    };

    const html = renderToStaticMarkup(
      React.createElement(VirtualTryOnModal, {
        open: true,
        embedded: true,
        outfitTryOnPayload: payload,
        products: [],
      }),
    );

    assert.ok(html.includes('data-testid="vton-multi-garment-bar"'));
    assert.ok(html.includes('Bộ trang phục đang ướm thử (2 món)'));
    assert.ok(html.includes('data-testid="vton-mode-full-outfit"'));
    assert.ok(html.includes('Ướm trọn bộ lên ảnh của tôi'));
    assert.ok(
      html.includes(
        `data-testid="vton-single-garment-pill-${SAMPLE_TOP.productId}"`,
      ),
    );
    assert.ok(
      html.includes(
        `data-testid="vton-single-garment-pill-${SAMPLE_BOTTOM.productId}"`,
      ),
    );
    assert.ok(html.includes('data-testid="vton-companion-accessories"'));
    assert.ok(html.includes('Phụ kiện đi kèm trong bộ phối'));
    assert.ok(html.includes('data-testid="vton-add-full-bundle-btn"'));
    assert.ok(html.includes('Thêm trọn bộ vừa thử vào giỏ'));
  });

  it('Static Guardrail: 0 Math.random(), 0 setInterval < 5000ms và nối đúng endpoint thật trên toàn bộ tệp sở hữu', () => {
    const ownedFiles = [
      'features/virtual-tryon/VirtualTryOnModal.tsx',
      'features/virtual-tryon/outfit-tryon-bridge.ts',
      'lib/storefront-actions.ts',
      'components/layout/StorefrontShellOverlays.tsx',
      'features/model-styling/WardrobeSlotPicker.tsx',
      'features/model-styling/RightYourLookPanel.tsx',
    ];

    const violations: string[] = [];
    for (const rel of ownedFiles) {
      const fullPath = path.join(STOREFRONT_SRC_ROOT, rel);
      assert.ok(fs.existsSync(fullPath), `Missing owned file: ${rel}`);
      const source = fs.readFileSync(fullPath, 'utf8');

      if (/\bMath\s*\.\s*random\s*\(/.test(source)) {
        violations.push(`${rel} contains forbidden Math.random()`);
      }
      if (/\bsetInterval\s*\(/.test(source)) {
        violations.push(`${rel} contains forbidden setInterval()`);
      }
    }

    assert.deepEqual(
      violations,
      [],
      `Static hygiene violations found:\n${violations.join('\n')}`,
    );

    const vtonModalSrc = fs.readFileSync(
      path.join(
        STOREFRONT_SRC_ROOT,
        'features/virtual-tryon/VirtualTryOnModal.tsx',
      ),
      'utf8',
    );
    assert.ok(
      vtonModalSrc.includes('/bff/v1/customers/me/cart/outfit-bundle'),
      'VirtualTryOnModal must call real POST /bff/v1/customers/me/cart/outfit-bundle',
    );
    assert.ok(
      vtonModalSrc.includes('P1_PRIVATE_USER_TRYON'),
      'VirtualTryOnModal must preserve P1_PRIVATE_USER_TRYON priority class',
    );
  });
});
