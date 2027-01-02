import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  FitType,
  Gender,
  OutfitSlot,
  ProductStatus,
  StockStatusSummary,
  StretchLevel,
  TryOnGarmentCategory,
  type ProductSpuDto,
} from '@atelier/contracts';
import { inferSlotFromGarmentText } from '../lib/outfitCollage';
import {
  buildActiveGarmentSpec,
  inferGarmentSlot,
  isAccessoryProduct,
  resolveGarmentCategoryForSpec,
  resolveMotionReelClothType,
} from './virtual-tryon-modal-helpers';

type ProductWithSlot = ProductSpuDto & { outfitSlot?: OutfitSlot | null };

function makeCatalogProduct(overrides: {
  slug: string;
  name: string;
  categorySlug: string;
  categoryName?: string;
  tryonGarmentCategory?: TryOnGarmentCategory;
  outfitSlot?: OutfitSlot | null;
}): ProductWithSlot {
  const now = new Date().toISOString();
  return {
    id: `prod-${overrides.slug}`,
    categoryId: `cat-${overrides.categorySlug}`,
    categorySlug: overrides.categorySlug,
    categoryName: overrides.categoryName ?? overrides.categorySlug,
    slug: overrides.slug,
    name: overrides.name,
    brandName: 'TryVibe Fashion Store',
    description: overrides.name,
    fabricComposition: 'Cotton',
    fitType: FitType.F4_LOOSE,
    stretchLevel: StretchLevel.LIGHT,
    fabricWeight: '220gsm',
    gender: Gender.MEN,
    isTryonEnabled: overrides.tryonGarmentCategory !== TryOnGarmentCategory.NONE,
    tryonGarmentCategory: overrides.tryonGarmentCategory as TryOnGarmentCategory,
    outfitSlot: overrides.outfitSlot,
    tryonFlatAssetUrl: `/products/${overrides.slug}-1.webp`,
    fitCalibrationNote: null,
    minPriceVnd: 339_000,
    stockStatusSummary: StockStatusSummary.IN_STOCK,
    status: ProductStatus.PUBLISHED,
    sizeChartId: null,
    sizeChart: null,
    occasionSlugs: [],
    seasonSlugs: [],
    variants: [],
    createdAt: now,
    updatedAt: now,
  };
}

describe('Virtual Try-On garment slot & accessory classification', () => {
  it('classifies khaki shirts and denim/khaki jackets as upper/outerwear, never lower', () => {
    const khakiShirt = makeCatalogProduct({
      slug: 'ao-so-mi-tay-ngan-easycare-seventy-seven',
      name: 'Áo Sơ Mi Tay Ngắn DurableTex™ Vải Kaki Rã Thân Cách Điệu Túi Nắp Phom Rộng F4 - The Weekend 103 Xám Đậm',
      categorySlug: 'ao-so-mi-tay-ngan',
      categoryName: 'Áo Sơ Mi Tay Ngắn & Cổ Cuban',
      tryonGarmentCategory: TryOnGarmentCategory.UPPER,
      outfitSlot: OutfitSlot.TOP,
    });
    assert.equal(isAccessoryProduct(khakiShirt), false);
    assert.equal(inferGarmentSlot(khakiShirt), 'upper');

    // Even if a stale caller passes slot='lower', authoritative UPPER wins
    const badSlotSpec = buildActiveGarmentSpec('lower', khakiShirt, 0, 'M');
    assert.equal(resolveGarmentCategoryForSpec(badSlotSpec), TryOnGarmentCategory.UPPER);
    assert.equal(resolveMotionReelClothType(badSlotSpec, [badSlotSpec]), 'upper');

    const denimJacket = makeCatalogProduct({
      slug: 'ao-khoac-jean-trucker-denim-no-style',
      name: 'Áo Khoác Raw Jean DurableTex™ Đứng Phom Bền Bỉ Phom Vừa F3 - Non Branded 061 Xanh Jean Đậm',
      categorySlug: 'ao-khoac-jean-kaki',
      categoryName: 'Áo Khoác Bomber, Jean & Kaki',
      tryonGarmentCategory: TryOnGarmentCategory.UPPER,
      outfitSlot: OutfitSlot.OUTERWEAR,
    });
    assert.equal(isAccessoryProduct(denimJacket), false);
    assert.equal(inferGarmentSlot(denimJacket), 'outerwear');
    const jacketSpec = buildActiveGarmentSpec('outerwear', denimJacket, 0, 'L');
    assert.equal(resolveGarmentCategoryForSpec(jacketSpec), TryOnGarmentCategory.UPPER);
    assert.equal(resolveMotionReelClothType(jacketSpec, [jacketSpec]), 'outerwear');

    const khakiJacket = makeCatalogProduct({
      slug: 'ao-khoac-kaki-workwear-durabletex-seventy-seven',
      name: 'Áo Khoác Vải Dệt Phối Màu Thân Áo Đứng Phom Bền Đẹp Phong Cách Năng Động',
      categorySlug: 'ao-khoac-jean-kaki',
      tryonGarmentCategory: TryOnGarmentCategory.UPPER,
    });
    assert.equal(isAccessoryProduct(khakiJacket), false);
    assert.equal(inferGarmentSlot(khakiJacket), 'outerwear');
  });

  it('never filters out Non Branded, cạp ẩn, or Bông Ai Cập wearables as accessories', () => {
    const nonBrandedTrouser = makeCatalogProduct({
      slug: 'quan-tay-ong-suong-relaxed-the-ceo',
      name: 'Quần Tây Công Sở Casual Easycare™ Vải Twill - Non Branded 030 Xám Đậm',
      categorySlug: 'quan-tay-ong-suong',
      tryonGarmentCategory: TryOnGarmentCategory.LOWER,
      outfitSlot: OutfitSlot.BOTTOM,
    });
    assert.equal(isAccessoryProduct(nonBrandedTrouser), false);
    assert.equal(inferGarmentSlot(nonBrandedTrouser), 'lower');

    const capAnTrouser = makeCatalogProduct({
      slug: 'quan-tay-smart-fit-cap-an-the-ceo',
      name: 'Quần Tây Công Sở Casual Easycare™ Cạp Ẩn - Non Branded 030 Đen',
      categorySlug: 'quan-tay-cong-so',
      tryonGarmentCategory: TryOnGarmentCategory.LOWER,
    });
    assert.equal(isAccessoryProduct(capAnTrouser), false);
    assert.equal(inferGarmentSlot(capAnTrouser), 'lower');

    const aiCapPolo = makeCatalogProduct({
      slug: 'ao-polo-det-kim-bong-ai-cap',
      name: 'Áo Polo CloudTouch™ Vải Thun Nhung Mềm Mướt Phom Rộng F4',
      categorySlug: 'ao-polo-henley',
      tryonGarmentCategory: TryOnGarmentCategory.UPPER,
    });
    assert.equal(isAccessoryProduct(aiCapPolo), false);
    assert.equal(inferGarmentSlot(aiCapPolo), 'upper');

    // Text-only fallback (metadata omitted) still passes all three
    const noMetaTrouser = makeCatalogProduct({
      slug: 'quan-tay-ong-dung-anti-wrinkle-non-branded',
      name: 'Quần Tây Casual - Non Branded 030',
      categorySlug: 'quan-tay-cong-so',
    });
    assert.equal(isAccessoryProduct(noMetaTrouser), false);
    assert.equal(inferGarmentSlot(noMetaTrouser), 'lower');
  });

  it('still blocks genuine NONE / non-tryon-slot accessories', () => {
    const cap = makeCatalogProduct({
      slug: 'non-dad-hat-theu-minimal-the-beginner',
      name: 'Nón Nam Baseball Cap Vải Jean Wash',
      categorySlug: 'non-nam',
      tryonGarmentCategory: TryOnGarmentCategory.NONE,
      outfitSlot: OutfitSlot.HEADWEAR,
    });
    assert.equal(isAccessoryProduct(cap), true);

    const footwearBySlot = makeCatalogProduct({
      slug: 'giay-loafer-nam-da-bo-penny',
      name: 'Giày Tây Nam Loafer Real Leather',
      categorySlug: 'giay-nam',
      tryonGarmentCategory: TryOnGarmentCategory.UPPER,
      outfitSlot: OutfitSlot.FOOTWEAR,
    });
    assert.equal(isAccessoryProduct(footwearBySlot), true);

    const perfumeFallback = makeCatalogProduct({
      slug: 'nuoc-hoa-nam-edp-no01-woody-vetiver',
      name: 'Nước Hoa Nam Tỏa Hương EDP',
      categorySlug: 'nuoc-hoa-edp',
    });
    assert.equal(isAccessoryProduct(perfumeFallback), true);
  });

  it('delegates inferSlotFromGarmentText to contracts without kaki/jean false lowers', () => {
    assert.deepEqual(
      inferSlotFromGarmentText('Áo Sơ Mi Tay Ngắn DurableTex™ Vải Kaki Túi Nắp'),
      { slot: 'upper', garmentCategory: TryOnGarmentCategory.UPPER },
    );
    assert.deepEqual(
      inferSlotFromGarmentText('Áo Khoác Raw Jean DurableTex™ - Non Branded 061'),
      { slot: 'outerwear', garmentCategory: TryOnGarmentCategory.UPPER },
    );
    assert.deepEqual(
      inferSlotFromGarmentText('ao-khoac-blazer-smart-suit-the-ceo Áo Khoác Dù 2 Mặt'),
      { slot: 'outerwear', garmentCategory: TryOnGarmentCategory.UPPER },
    );
    assert.deepEqual(
      inferSlotFromGarmentText('Quần Tây Công Sở - Non Branded 030'),
      { slot: 'lower', garmentCategory: TryOnGarmentCategory.LOWER },
    );
    assert.deepEqual(
      inferSlotFromGarmentText('Set Phối Công Sở Nam'),
      { slot: 'onePiece', garmentCategory: TryOnGarmentCategory.OVERALL },
    );
  });
});
