import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  FitType,
  Gender,
  ProductStatus,
  SizeCode,
  StockStatusSummary,
  StretchLevel,
  TryOnGarmentCategory,
  type ProductSpuDto,
} from '@atelier/contracts';
import { clearStoredSession, setStoredSession } from '../api-client';
import { recordRecentlyViewedProduct } from '../attribution';
import { toSlimHomeProduct } from '../bootstrap';
import {
  buildDynamicSizeChartTableColumns,
  buildSelectedSizeSpecsPresentation,
  resolveProductSizeChartRows,
} from '../product-size-specs';
import {
  normalizeMediaUrl,
  rewriteLocalMinioUrl,
  rewriteMinioUrlsDeep,
  sanitizeSafeMediaUrl,
} from '../media-url';
import {
  loadActiveStudioOutfitSnapshot,
  loadCachedCartSnapshot,
} from '../storefront-actions';
import {
  classifyHardwarePerformanceTier,
  detectConstrainedNetworkFromSnapshot,
} from './AdaptivePerformanceProvider';

const STOREFRONT_ROOT = path.resolve(__dirname, '..', '..', '..');

function readStorefrontFile(relPath: string): string {
  return fs.readFileSync(path.join(STOREFRONT_ROOT, relPath), 'utf8');
}

function makeVerboseProduct(): ProductSpuDto & Record<string, unknown> {
  return {
    id: 'prod-silk-midi-001',
    categoryId: 'cat-dam-lua',
    categorySlug: 'dam-lua',
    categoryName: 'Đầm Lụa',
    slug: 'dam-lua-to-tam-hoa-moc-lan',
    name: 'Đầm Lụa Tơ Tằm Hoa Mộc Lan',
    subtitle: 'Phiên bản giới hạn Thu Đông TryVibe',
    brandName: 'TryVibe Atelier',
    brandId: 'brand-tryvibe',
    brandSlug: 'tryvibe-atelier',
    productLineId: 'line-silk',
    productLineSlug: 'lua-to-tam',
    productLineName: 'Lụa Tơ Tằm',
    description:
      'Thiết kế áo sơ mi nam Cotton Oxford chải kỹ cao cấp với đường cắt chuẩn mực đứng phom lịch lãm. '.repeat(
        24,
      ),
    fabricComposition:
      '100% Cotton Oxford chải kỹ 175gsm dệt tự nhiên thoáng khí mềm mịn giữ phom suốt ngày dài cho nam giới',
    fitType: FitType.REGULAR,
    stretchLevel: StretchLevel.NONE,
    fabricWeight: '19 Momme (82 GSM)',
    gender: Gender.WOMEN,
    isTryonEnabled: true,
    tryonGarmentCategory: TryOnGarmentCategory.OVERALL,
    tryonFlatAssetUrl:
      'http://127.0.0.1:9000/atelier-assets/flat/dam-lua-moc-lan.png',
    fitCalibrationNote:
      'Form chuẩn dáng Việt, khuyến nghị chọn đúng size theo vòng eo.',
    minPriceVnd: 3_450_000,
    stockStatusSummary: StockStatusSummary.IN_STOCK,
    status: ProductStatus.PUBLISHED,
    sizeChartId: 'size-chart-dress-01',
    sizeChart: {
      id: 'size-chart-dress-01',
      code: 'SC-DRESS-VN',
      name: 'Bảng thông số đầm lụa nữ',
      gender: Gender.WOMEN,
      garmentCategory: 'DRESS',
      fitNote: 'Sai số +/- 1cm',
      rows: [
        {
          sizeCode: SizeCode.XS,
          heightMinCm: 150,
          heightMaxCm: 158,
          weightMinKg: 42,
          weightMaxKg: 47,
          bustCm: 80,
          waistCm: 62,
          hipCm: 86,
          shoulderCm: 35,
          lengthCm: 108,
        },
        {
          sizeCode: SizeCode.S,
          heightMinCm: 155,
          heightMaxCm: 163,
          weightMinKg: 47,
          weightMaxKg: 52,
          bustCm: 84,
          waistCm: 66,
          hipCm: 90,
          shoulderCm: 36,
          lengthCm: 110,
        },
        {
          sizeCode: SizeCode.M,
          heightMinCm: 160,
          heightMaxCm: 168,
          weightMinKg: 52,
          weightMaxKg: 58,
          bustCm: 88,
          waistCm: 70,
          hipCm: 94,
          shoulderCm: 37,
          lengthCm: 112,
        },
        {
          sizeCode: SizeCode.L,
          heightMinCm: 164,
          heightMaxCm: 172,
          weightMinKg: 58,
          weightMaxKg: 64,
          bustCm: 92,
          waistCm: 74,
          hipCm: 98,
          shoulderCm: 38,
          lengthCm: 114,
        },
        {
          sizeCode: SizeCode.XL,
          heightMinCm: 166,
          heightMaxCm: 176,
          weightMinKg: 64,
          weightMaxKg: 72,
          bustCm: 96,
          waistCm: 78,
          hipCm: 102,
          shoulderCm: 39,
          lengthCm: 116,
        },
      ],
    },
    occasionSlugs: ['du-tiec-toi', 'le-cuoi-thanh-lich', 'trien-lam-nghe-thuat'],
    seasonSlugs: ['thu-dong-2026', 'xuan-he-2026'],
    seoTitle: 'Đầm Lụa Tơ Tằm Hoa Mộc Lan | TryVibe Fashion Store',
    seoDescription:
      'Mua đầm lụa tơ tằm Bảo Lộc chuẩn phom dáng Việt sẵn kho XS-XL, thử đồ AI miễn phí.',
    ogImageUrl: 'http://127.0.0.1:9000/atelier-assets/og/dam-lua.webp',
    colorFamily: 'kem-nga',
    colorHex: '#F4EBDA',
    flashSale: {
      flashSaleId: 'fs-001',
      name: 'Ưu đãi cuối tuần',
      skuId: 'sku-m',
      originalPriceVnd: 3_450_000,
      flashPriceVnd: 2_890_000,
      flashQuota: 20,
      flashSold: 6,
      startsAt: '2026-12-01T00:00:00Z',
      endsAt: '2026-12-31T23:59:59Z',
    },
    variants: [
      {
        id: 'var-kem-nga',
        productId: 'prod-silk-midi-001',
        colorName: 'Kem Ngà',
        colorFamily: 'kem-nga',
        colorHex: '#F4EBDA',
        lookbookMainUrl:
          'http://127.0.0.1:9000/atelier-assets/lookbook/dam-lua-main.webp',
        lookbookGalleryUrls: [
          'http://127.0.0.1:9000/atelier-assets/lookbook/dam-lua-1.webp',
          'http://127.0.0.1:9000/atelier-assets/lookbook/dam-lua-2.webp',
          'http://127.0.0.1:9000/atelier-assets/lookbook/dam-lua-3.webp',
          'http://127.0.0.1:9000/atelier-assets/lookbook/dam-lua-4.webp',
        ],
        rackFrontAssetId: 'asset-rack-front-1',
        rackBackAssetId: 'asset-rack-back-1',
        studioLayerAssetId: 'asset-studio-layer-1',
        tryonFlatPreviewUrl:
          'http://localhost:9000/atelier-assets/flat/dam-lua-kem.png',
        rackFrontUrl:
          'http://127.0.0.1:9000/atelier-assets/rack/dam-lua-front.webp',
        rackBackUrl:
          'http://127.0.0.1:9000/atelier-assets/rack/dam-lua-back.webp',
        studioLayerUrl:
          'http://127.0.0.1:9000/atelier-assets/studio/dam-lua-layer.png',
        layerSpecJsonb: {
          anchorX: 0.5,
          anchorY: 0.32,
          scale: 1.04,
          zIndex: 14,
          meshPoints: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
          drapeShader: { roughness: 0.25, sheen: 0.9 },
        },
        skus: [
          {
            id: 'sku-m',
            variantId: 'var-kem-nga',
            skuCode: 'TV-DL-KEM-M',
            sizeCode: SizeCode.M,
            basePriceVnd: 3_450_000,
            salePriceVnd: 2_890_000,
            weightGrams: 360,
            inStock: true,
            isReturnable: true,
            flashSale: {
              flashSaleId: 'fs-001',
              originalPriceVnd: 3_450_000,
              flashPriceVnd: 2_890_000,
              flashQuota: 20,
              flashSold: 6,
              startsAt: '2026-12-01T00:00:00Z',
              endsAt: '2026-12-31T23:59:59Z',
            },
          },
          {
            id: 'sku-s',
            variantId: 'var-kem-nga',
            skuCode: 'TV-DL-KEM-S',
            sizeCode: SizeCode.S,
            basePriceVnd: 3_450_000,
            salePriceVnd: 3_190_000,
            weightGrams: 340,
            inStock: true,
            isReturnable: true,
            colorFamily: 'kem-nga',
            colorHex: '#F4EBDA',
          },
        ],
      },
    ],
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-12-15T12:30:00.000Z',
    // Simulate extra unprojected backend fields that must be stripped
    galleryImages: [
      'http://127.0.0.1:9000/atelier-assets/extra-1.webp',
      'http://127.0.0.1:9000/atelier-assets/extra-2.webp',
    ],
    auditLog: { updatedBy: 'system', revision: 42 },
  };
}

describe('Storefront Tunnel Proxy, Home RSC Slimming & Adaptive Low-End v2', () => {
  describe('normalizeMediaUrl & local MinIO tunnel rewrite', () => {
    it('rewrites local and Docker MinIO URLs to same-origin /storage/... paths while preserving query strings', () => {
      assert.equal(
        normalizeMediaUrl(
          'http://127.0.0.1:9000/atelier-assets/lookbook/hero.webp',
        ),
        '/storage/atelier-assets/lookbook/hero.webp',
      );
      assert.equal(
        normalizeMediaUrl(
          'http://localhost:9000/atelier-assets/video/stage.mp4?v=2#t=1',
        ),
        '/storage/atelier-assets/video/stage.mp4?v=2#t=1',
      );
      assert.equal(
        normalizeMediaUrl(
          'http://atelier-minio:9000/atelier-assets/cutout/dress.png',
        ),
        '/storage/atelier-assets/cutout/dress.png',
      );
      assert.equal(
        rewriteLocalMinioUrl('http://127.0.0.1:9000/'),
        '/storage',
      );
    });

    it('preserves public HTTPS, /bff, /api, /storage URLs and rejects unsafe schemes', () => {
      assert.equal(
        normalizeMediaUrl('https://tryvibe.vn/media/hero.webp'),
        'https://tryvibe.vn/media/hero.webp',
      );
      assert.equal(
        normalizeMediaUrl('/bff/v1/media/asset-1'),
        '/bff/v1/media/asset-1',
      );
      assert.equal(
        normalizeMediaUrl('/storage/atelier-assets/look.webp'),
        '/storage/atelier-assets/look.webp',
      );
      assert.equal(
        normalizeMediaUrl('http://127.0.0.1:4000/bff/v1/media/1'),
        'http://127.0.0.1:4000/bff/v1/media/1',
      );
      assert.equal(normalizeMediaUrl('javascript:alert(1)'), null);
      assert.equal(normalizeMediaUrl('data:text/html,<svg/>'), null);
      assert.equal(normalizeMediaUrl('   '), null);
      assert.equal(normalizeMediaUrl(null), null);
    });

    it('recursively rewrites nested local MinIO URLs without mutating inputs', () => {
      const original = {
        poster: 'http://127.0.0.1:9000/atelier-assets/hero.webp',
        nested: [{ url: 'http://localhost:9000/atelier-assets/look.webp' }],
        untouched: 'https://tryvibe.vn/ok.webp',
      };
      const rewritten = rewriteMinioUrlsDeep(original);
      assert.equal(rewritten.poster, '/storage/atelier-assets/hero.webp');
      assert.equal(
        rewritten.nested[0]?.url,
        '/storage/atelier-assets/look.webp',
      );
      assert.equal(rewritten.untouched, 'https://tryvibe.vn/ok.webp');
      assert.equal(
        original.poster,
        'http://127.0.0.1:9000/atelier-assets/hero.webp',
      );

      const cleanObj = { a: '/storage/already-ok.webp', b: 42 };
      assert.equal(rewriteMinioUrlsDeep(cleanObj), cleanObj);
    });
  });

  describe('toSlimHomeProduct & toSlimHomeOccasion RSC diet', () => {
    it('drastically trims unused verbose fields while preserving all Home display, Quick-Add sizeChart & natural SKU order fields', () => {
      const verbose = {
        ...makeVerboseProduct(),
        fitCode: 'F3',
        fabricCompositionVi: '100% Cotton Oxford thoáng khí',
        packQty: 1,
        volumeMl: null,
        physicalWidthCm: null,
        warrantyDays: 365,
      };
      const rawBytes = Buffer.byteLength(JSON.stringify(verbose), 'utf8');

      const slim = toSlimHomeProduct(verbose);
      const slimJson = JSON.stringify(slim);
      const slimBytes = Buffer.byteLength(slimJson, 'utf8');

      assert.ok(
        slimBytes < rawBytes * 0.58,
        `Expected >42% payload reduction while preserving sizeChart, got raw=${rawBytes}B slim=${slimBytes}B`,
      );

      // Stripped bloat fields
      assert.equal(slim.description, '');
      assert.equal(slim.seoTitle, undefined);
      assert.equal(slim.seoDescription, undefined);
      assert.equal(slim.ogImageUrl, undefined);
      assert.equal(slim.fitCalibrationNote, null);
      assert.equal(slim.variants[0]?.layerSpecJsonb, null);
      assert.equal(slim.variants[0]?.lookbookGalleryUrls, undefined);
      assert.equal('galleryImages' in slim, false);
      assert.equal('auditLog' in slim, false);

      // Required display, commerce & Quick-Add size specification fields preserved
      assert.equal(slim.id, verbose.id);
      assert.equal(slim.slug, verbose.slug);
      assert.equal(slim.name, verbose.name);
      assert.equal(slim.categorySlug, verbose.categorySlug);
      assert.equal(slim.categoryName, verbose.categoryName);
      assert.equal(slim.fitType, verbose.fitType);
      assert.equal(slim.fitCode, 'F3');
      assert.equal(slim.fabricCompositionVi, '100% Cotton Oxford thoáng khí');
      assert.equal(slim.fabricWeight, '19 Momme (82 GSM)');
      assert.equal(slim.sizeChartId, 'size-chart-dress-01');
      assert.equal(slim.sizeChart?.rows.length, 5);
      assert.equal(slim.packQty, 1);
      assert.equal(slim.warrantyDays, 365);
      assert.equal(slim.minPriceVnd, verbose.minPriceVnd);
      assert.equal(slim.isTryonEnabled, true);
      assert.equal(slim.tryonGarmentCategory, TryOnGarmentCategory.OVERALL);
      assert.equal(slim.flashSale?.flashPriceVnd, 2_890_000);
      assert.ok(slim.fabricComposition.length > 0 && slim.fabricComposition.length <= 96);

      // Media URLs rewritten to same-origin /storage/...
      assert.equal(
        slim.tryonFlatAssetUrl,
        '/storage/atelier-assets/flat/dam-lua-moc-lan.png',
      );
      assert.equal(
        slim.variants[0]?.lookbookMainUrl,
        '/storage/atelier-assets/lookbook/dam-lua-main.webp',
      );
      assert.equal(
        slim.variants[0]?.tryonFlatPreviewUrl,
        '/storage/atelier-assets/flat/dam-lua-kem.png',
      );
      assert.equal(slimJson.includes('127.0.0.1:9000'), false);
      assert.equal(slimJson.includes('localhost:9000'), false);

      // Natural SKU ordering (input M, S -> output S, M) + pricing & stock preserved
      assert.deepEqual(
        slim.variants[0]?.skus.map((s) => s.sizeCode),
        [SizeCode.S, SizeCode.M],
      );
      assert.equal(slim.variants[0]?.skus[1]?.inStock, true);
      assert.equal(slim.variants[0]?.skus[1]?.flashSale?.flashPriceVnd, 2_890_000);
    });

    it('formats Vietnamese size specs & dynamic table columns accurately across TOP, BOTTOM, FOOTWEAR & ACCESSORY', () => {
      const baseProduct = makeVerboseProduct();

      // 1. TOP (Áo thun F4 Loose): bustCm -> Vòng ngực (+4cm F4 calibration), Dài áo, Rộng vai, Gợi ý vóc dáng
      const topProduct: ProductSpuDto = {
        ...baseProduct,
        categorySlug: 'ao-thun-nam',
        categoryName: 'Áo Thun Nam',
        name: 'Áo Thun Cotton Compact Phom Rộng F4',
        fitCode: 'F4',
        fitType: FitType.RELAXED,
        stretchLevel: StretchLevel.LIGHT,
        fabricWeight: '220',
        fabricCompositionVi: '100% Cotton Compact 2 chiều',
        tryonGarmentCategory: TryOnGarmentCategory.UPPER,
        sizeChart: {
          id: 'sc-top',
          code: 'CHART_MENS_TOPS',
          name: 'Bảng size Áo Nam',
          gender: Gender.MEN,
          garmentCategory: 'TOP',
          rows: [
            {
              sizeCode: SizeCode.L,
              heightMinCm: 170,
              heightMaxCm: 176,
              weightMinKg: 65,
              weightMaxKg: 72,
              bustCm: 98,
              shoulderCm: 45,
              lengthCm: 70,
            },
            {
              sizeCode: SizeCode.S,
              heightMinCm: 160,
              heightMaxCm: 167,
              weightMinKg: 52,
              weightMaxKg: 60,
              bustCm: 90,
              shoulderCm: 43,
              lengthCm: 67,
            },
          ],
        },
      };
      const topRows = resolveProductSizeChartRows(topProduct);
      assert.deepEqual(
        topRows.map((r) => r.sizeCode),
        [SizeCode.S, SizeCode.L],
      );
      const topSpec = buildSelectedSizeSpecsPresentation(topProduct, {
        selectedSizeCode: 'S',
      });
      assert.equal(topSpec.kind, 'TOP');
      assert.equal(topSpec.titleVi, 'Thông số Size S');
      assert.ok(topSpec.primaryMetricsVi.some((m) => m.startsWith('Dài áo:')));
      assert.ok(topSpec.primaryMetricsVi.some((m) => m.startsWith('Rộng vai:')));
      assert.ok(topSpec.primaryMetricsVi.some((m) => m.startsWith('Vòng ngực:')));
      assert.ok(topSpec.bodyFitHintVi?.includes('Cao 160–167 cm'));
      assert.ok(topSpec.attributeItemsVi.some((a) => a.includes('220 gsm')));
      const topCols = buildDynamicSizeChartTableColumns('TOP', topRows);
      assert.deepEqual(
        topCols.map((c) => c.headerVi),
        [
          'Dài áo (cm)',
          'Rộng vai (cm)',
          'Vòng ngực (cm)',
          'Chiều cao (cm)',
          'Cân nặng (kg)',
        ],
      );

      // 2. BOTTOM (Quần short): calibrated short length (46..53 cm), Vòng eo, Vòng mông
      const shortProduct: ProductSpuDto = {
        ...baseProduct,
        categorySlug: 'quan-short-nam',
        categoryName: 'Quần Short Nam',
        name: 'Quần Short Kaki Nam F3',
        fitCode: 'F3',
        tryonGarmentCategory: TryOnGarmentCategory.LOWER,
        sizeChart: {
          id: 'sc-bot',
          code: 'CHART_MENS_BOTTOMS',
          name: 'Bảng size Quần Nam',
          gender: Gender.MEN,
          garmentCategory: 'BOTTOM',
          rows: [
            {
              sizeCode: SizeCode.W30,
              heightMinCm: 165,
              heightMaxCm: 172,
              weightMinKg: 58,
              weightMaxKg: 64,
              waistCm: 77,
              hipCm: 94,
              lengthCm: 99,
            },
          ],
        },
      };
      const shortSpec = buildSelectedSizeSpecsPresentation(shortProduct, {
        selectedSizeCode: '30',
      });
      assert.equal(shortSpec.kind, 'BOTTOM');
      assert.ok(shortSpec.primaryMetricsVi.some((m) => m.startsWith('Dài quần:')));
      assert.ok(shortSpec.primaryMetricsVi.some((m) => m.includes('Vòng eo: 77 cm')));
      assert.ok(shortSpec.primaryMetricsVi.some((m) => m.includes('Vòng mông: 94 cm')));

      // 3. FOOTWEAR (Giày / Dép): Chiều dài bàn chân phù hợp, hides chest/waist/hip columns
      const shoeProduct: ProductSpuDto = {
        ...baseProduct,
        categorySlug: 'giay-sneaker-nam',
        categoryName: 'Giày Nam',
        name: 'Giày Sneaker Da Bò Minimal',
        physicalWidthCm: 28,
        sizeChart: {
          id: 'sc-shoe',
          code: 'CHART_MENS_SHOES',
          name: 'Bảng size Giày Nam',
          gender: Gender.MEN,
          garmentCategory: 'SHOES',
          rows: [
            {
              sizeCode: SizeCode.EU41,
              heightMinCm: 165,
              heightMaxCm: 175,
              weightMinKg: 58,
              weightMaxKg: 72,
              lengthCm: 25.8,
            },
          ],
        },
      };
      const shoeSpec = buildSelectedSizeSpecsPresentation(shoeProduct, {
        selectedSizeCode: '41',
      });
      assert.equal(shoeSpec.kind, 'FOOTWEAR');
      assert.ok(
        shoeSpec.primaryMetricsVi.includes('Chiều dài bàn chân phù hợp: 25.8 cm'),
      );
      const shoeCols = buildDynamicSizeChartTableColumns(
        'FOOTWEAR',
        resolveProductSizeChartRows(shoeProduct),
      );
      assert.deepEqual(
        shoeCols.map((c) => c.headerVi),
        ['Chiều dài bàn chân (cm)'],
      );

      // 4. ACCESSORY (Nước hoa 50ml & Combo tất 3 đôi)
      const perfumeProduct: ProductSpuDto = {
        ...baseProduct,
        categorySlug: 'nuoc-hoa-edp',
        categoryName: 'Nước Hoa Nam',
        name: 'Nước Hoa Nam EDP No.09',
        volumeMl: 50,
        warrantyDays: 0,
        sizeChart: null,
      };
      const perfumeSpec = buildSelectedSizeSpecsPresentation(perfumeProduct, {
        selectedSizeCode: '50ML',
      });
      assert.equal(perfumeSpec.kind, 'ACCESSORY');
      assert.ok(perfumeSpec.primaryMetricsVi.includes('Dung tích: 50 ml'));
    });
  });

  describe('AdaptivePerformanceProvider v2 classification & network detection', () => {
    it('detects constrained networks from saveData, 2g/slow-2g/3g effectiveType, and downlink < 2.5 Mbps', () => {
      assert.equal(detectConstrainedNetworkFromSnapshot({ saveData: true }), true);
      assert.equal(
        detectConstrainedNetworkFromSnapshot({ effectiveType: 'slow-2g' }),
        true,
      );
      assert.equal(
        detectConstrainedNetworkFromSnapshot({ effectiveType: '2g' }),
        true,
      );
      assert.equal(
        detectConstrainedNetworkFromSnapshot({ effectiveType: '3g' }),
        true,
      );
      assert.equal(
        detectConstrainedNetworkFromSnapshot({
          effectiveType: '4g',
          downlink: 1.8,
        }),
        true,
      );
      assert.equal(
        detectConstrainedNetworkFromSnapshot({
          saveData: false,
          effectiveType: '4g',
          downlink: 10,
        }),
        false,
      );
      assert.equal(detectConstrainedNetworkFromSnapshot(null), false);
    });

    it('classifies 4GB/4-core laptops, reduced-motion, and low-end mobile into LOW and skips synchronous WebGL probe', () => {
      let probeCalls = 0;
      const trackProbe = (result: boolean) => () => {
        probeCalls += 1;
        return result;
      };

      // Weak 4GB / 4-core laptop -> LOW without WebGL probe
      assert.equal(
        classifyHardwarePerformanceTier({
          deviceMemory: 4,
          hardwareConcurrency: 4,
          isCoarsePointer: false,
          probeWebglLowPower: trackProbe(false),
        }),
        'LOW',
      );
      assert.equal(probeCalls, 0);

      // Prefers-reduced-motion -> LOW without WebGL probe
      assert.equal(
        classifyHardwarePerformanceTier({
          prefersReducedMotion: true,
          deviceMemory: 16,
          hardwareConcurrency: 12,
          probeWebglLowPower: trackProbe(false),
        }),
        'LOW',
      );
      assert.equal(probeCalls, 0);

      // Low-end mobile -> LOW without WebGL probe
      assert.equal(
        classifyHardwarePerformanceTier({
          deviceMemory: 4,
          hardwareConcurrency: 8,
          isCoarsePointer: true,
          isMobileUa: true,
          probeWebglLowPower: trackProbe(false),
        }),
        'LOW',
      );
      assert.equal(probeCalls, 0);

      // Fast mobile with coarse pointer -> HIGH and still skips WebGL probe to prevent boot stall
      assert.equal(
        classifyHardwarePerformanceTier({
          deviceMemory: 8,
          hardwareConcurrency: 8,
          isCoarsePointer: true,
          isConstrainedNetwork: false,
          probeWebglLowPower: trackProbe(true),
        }),
        'HIGH',
      );
      assert.equal(probeCalls, 0);

      // Strong desktop on constrained network -> MEDIUM
      assert.equal(
        classifyHardwarePerformanceTier({
          deviceMemory: 8,
          hardwareConcurrency: 8,
          isCoarsePointer: false,
          isConstrainedNetwork: true,
          probeWebglLowPower: trackProbe(false),
        }),
        'MEDIUM',
      );
      assert.equal(probeCalls, 1);

      // Strong desktop with software WebGL rasterizer -> LOW
      assert.equal(
        classifyHardwarePerformanceTier({
          deviceMemory: 16,
          hardwareConcurrency: 12,
          isCoarsePointer: false,
          probeWebglLowPower: trackProbe(true),
        }),
        'LOW',
      );
      assert.equal(probeCalls, 2);

      // Strong desktop with real GPU & fast network -> HIGH
      assert.equal(
        classifyHardwarePerformanceTier({
          deviceMemory: 16,
          hardwareConcurrency: 12,
          isCoarsePointer: false,
          isConstrainedNetwork: false,
          probeWebglLowPower: trackProbe(false),
        }),
        'HIGH',
      );
      assert.equal(probeCalls, 3);
    });
  });

  describe('Source guards for Zero-Jank motion, Intro, Hero, CSS & Next.js Tunnel config', () => {
    it('configures compression, Dev Tunnels origin, /storage MinIO rewrite, and immutable static headers in next.config.ts', () => {
      const nextConfigSrc = readStorefrontFile('next.config.ts');
      assert.match(nextConfigSrc, /\bcompress:\s*true\b/);
      assert.match(nextConfigSrc, /\bpoweredByHeader:\s*false\b/);
      assert.ok(nextConfigSrc.includes("'*.devtunnels.ms'"));
      assert.ok(nextConfigSrc.includes("'/storage/:path*'"));
      assert.ok(nextConfigSrc.includes("'/studio-looks/:path*'"));
      assert.ok(nextConfigSrc.includes("'/fonts/:path*'"));
      assert.ok(nextConfigSrc.includes("'/icons/:path*'"));
      assert.ok(nextConfigSrc.includes("'/models/:path*'"));
      assert.ok(
        nextConfigSrc.includes('public, max-age=31536000, immutable'),
      );
    });

    it('loads all 3 self-hosted local editorial fonts without next/font/google and keeps pre-paint low-end/network script in layout.tsx', () => {
      const layoutSrc = readStorefrontFile('src/app/layout.tsx');
      const fontsCssSrc = fs.readFileSync(
        path.resolve(STOREFRONT_ROOT, '../../packages/ui-tokens/src/fonts.css'),
        'utf8',
      );
      assert.ok(!layoutSrc.includes('next/font/google'));
      assert.ok(layoutSrc.includes("import '@atelier/ui-tokens/fonts.css'"));
      assert.ok(fontsCssSrc.includes('font-family: "Cormorant Garamond"'));
      assert.ok(fontsCssSrc.includes('font-family: "Be Vietnam Pro"'));
      assert.ok(fontsCssSrc.includes('font-family: "Dancing Script"'));
      assert.ok(fontsCssSrc.includes('--font-cormorant:'));
      assert.ok(fontsCssSrc.includes('--font-be-vietnam-pro:'));
      assert.ok(fontsCssSrc.includes('--font-dancing-script:'));
      assert.ok(!fontsCssSrc.includes('fonts.gstatic.com'));
      assert.ok(!fontsCssSrc.includes('fonts.googleapis.com'));
      assert.ok(layoutSrc.includes('suppressHydrationWarning'));
      assert.ok(layoutSrc.includes('dataset.perfTier'));
      assert.ok(layoutSrc.includes('dataset.networkSave'));
    });

    it('guards SmoothScrollProvider against LOW / reducedMotion / coarse pointer and keeps removed theatrical canvases pruned', () => {
      const smoothSrc = readStorefrontFile(
        'src/components/motion/SmoothScrollProvider.tsx',
      );
      assert.ok(smoothSrc.includes('useAdaptivePerformance'));
      assert.ok(smoothSrc.includes("tier !== 'LOW'"));
      assert.ok(smoothSrc.includes('(pointer: coarse)'));
      assert.ok(smoothSrc.includes('ignoreMobileResize: true'));

      for (const prunedRel of [
        'src/components/motion/FabricParticleCanvas.tsx',
        'src/components/motion/CustomCursor.tsx',
        'src/components/motion/GlintsCanvas.tsx',
        'src/components/motion/LookbookAutoTour.tsx',
        'src/features/intro/IntroCurtain.tsx',
      ]) {
        assert.equal(
          fs.existsSync(path.resolve(STOREFRONT_ROOT, prunedRel)),
          false,
          `${prunedRel} should stay pruned in Minimalist Retail Phase 1`,
        );
      }
    });

    it('guards CenterPeekHeroCarousel poster-only mode, peek zero-video decode & preload="metadata" while keeping verify:ui Hero invariants', () => {
      const heroSrc = readStorefrontFile(
        'src/features/home/CenterPeekHeroCarousel.tsx',
      );
      assert.ok(heroSrc.includes("effectiveMediaMode === 'POSTER'"));
      assert.ok(heroSrc.includes('preload="metadata"'));
      assert.ok(heroSrc.includes('fetchPriority="high"'));
      assert.ok(heroSrc.includes('video/webm'));
      assert.ok(heroSrc.includes('video/mp4'));
      assert.ok(heroSrc.includes("document.visibilityState === 'hidden'"));
      assert.equal(heroSrc.includes('setInterval('), false);
    });

    it('includes LOW & network-save GPU CSS fast path and .sf-cv-auto in globals.css', () => {
      const cssSrc = readStorefrontFile('src/app/globals.css');
      assert.ok(cssSrc.includes('html[data-perf-tier="LOW"]'));
      assert.ok(cssSrc.includes('html[data-network-save="true"]'));
      assert.ok(cssSrc.includes('backdrop-filter: none !important'));
      assert.ok(cssSrc.includes('.telemetry-anim'));
      assert.ok(cssSrc.includes('.sf-cv-auto'));
      assert.ok(cssSrc.includes('content-visibility: auto'));
    });

    it('normalizes :9000, :4003/v1/media/public, bare bucket paths, preserves non-plain instances, and self-heals legacy localStorage caches', () => {
      // 1. Direct MinIO, media-service :4003, and bare bucket path rewrites
      assert.equal(
        rewriteLocalMinioUrl(
          'http://127.0.0.1:9000/atelier-public/products/ao-polo-1.webp',
        ),
        '/storage/atelier-public/products/ao-polo-1.webp',
      );
      assert.equal(
        rewriteLocalMinioUrl(
          'http://127.0.0.1:4003/v1/media/public/atelier-public/products/ao-polo-2.webp',
        ),
        '/storage/atelier-public/products/ao-polo-2.webp',
      );
      assert.equal(
        rewriteLocalMinioUrl(
          'http://media-service:4003/v1/media/public/atelier-assets/studio-alpha/cap.webp',
        ),
        '/storage/atelier-assets/studio-alpha/cap.webp',
      );
      assert.equal(
        normalizeMediaUrl('/atelier-public/products/quan-short-1.webp'),
        '/storage/atelier-public/products/quan-short-1.webp',
      );
      assert.equal(
        sanitizeSafeMediaUrl(
          'http://127.0.0.1:9000/atelier-public/rma/evidence-01.webp',
        ),
        '/storage/atelier-public/rma/evidence-01.webp',
      );

      // Unsafe inputs remain rejected
      assert.equal(normalizeMediaUrl('javascript:alert(1)'), null);
      assert.equal(normalizeMediaUrl('//evil.example/img.webp'), null);
      assert.equal(normalizeMediaUrl('/storage/atelier-public/a\\b.webp'), null);

      // 2. rewriteMinioUrlsDeep preserves non-plain class instances (Date, Uint8Array)
      const createdAt = new Date('2026-12-29T00:00:00.000Z');
      const binaryBytes = new Uint8Array([1, 2, 3]);
      const deepRewritten = rewriteMinioUrlsDeep({
        createdAt,
        binaryBytes,
        items: [
          {
            imageUrl:
              'http://atelier-minio:9000/atelier-public/products/ao-so-mi.webp',
          },
        ],
      });
      assert.equal(deepRewritten.createdAt, createdAt);
      assert.equal(deepRewritten.createdAt instanceof Date, true);
      assert.equal(deepRewritten.binaryBytes, binaryBytes);
      assert.equal(deepRewritten.binaryBytes instanceof Uint8Array, true);
      assert.equal(
        deepRewritten.items[0]?.imageUrl,
        '/storage/atelier-public/products/ao-so-mi.webp',
      );

      // 3. Legacy localStorage caches self-heal :9000 URLs to /storage/...
      const globalHost = globalThis as { window?: unknown };
      const prevWindow = globalHost.window;
      const store = new Map<string, string>();
      const mockStorage = {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, val: string) => {
          store.set(key, val);
        },
        removeItem: (key: string) => {
          store.delete(key);
        },
      } as unknown as Storage;

      store.set(
        'atelier_cached_cart_v1',
        JSON.stringify({
          id: 'cart-legacy-1',
          itemCount: 1,
          subtotalVnd: 297000,
          items: [
            {
              id: 'item-1',
              skuId: 'sku-1',
              productId: 'prod-1',
              productName: 'Áo Polo Cool Touch',
              productSlug: 'ao-polo-cool-touch',
              sizeCode: 'L',
              colorName: 'Đen',
              qty: 1,
              unitPriceVnd: 297000,
              lineTotalVnd: 297000,
              imageUrl:
                'http://127.0.0.1:9000/atelier-public/products/ao-polo-cool-touch-1.webp',
              inStock: true,
              availableQty: 12,
            },
          ],
        }),
      );
      store.set(
        'atelier_active_studio_outfit_v1',
        JSON.stringify({
          updatedAt: '2026-12-29T00:00:00.000Z',
          slots: {
            TOP: {
              productId: 'prod-1',
              slug: 'ao-polo-cool-touch',
              productName: 'Áo Polo Cool Touch',
              imageUrl:
                'http://localhost:9000/atelier-garments/flat/ao-polo-flat.webp',
            },
          },
        }),
      );
      store.set(
        'tv_recently_viewed_v1',
        JSON.stringify([
          {
            id: 'prod-old',
            slug: 'quan-jeans-denim',
            name: 'Quần Jeans Denim',
            categoryName: 'Quần Jeans',
            minPriceVnd: 397000,
            imageUrl:
              'http://127.0.0.1:9000/atelier-public/products/quan-jeans-denim-1.webp',
            viewedAt: '2026-12-28T00:00:00.000Z',
          },
        ]),
      );

      try {
        globalHost.window = { localStorage: mockStorage };
        setStoredSession({
          accessToken: 'test-session-jwt',
          csrfToken: 'test-csrf',
          user: null,
        });

        const healedCart = loadCachedCartSnapshot();
        assert.equal(
          healedCart?.items[0]?.imageUrl,
          '/storage/atelier-public/products/ao-polo-cool-touch-1.webp',
        );
        assert.equal(
          store.get('atelier_cached_cart_v1')?.includes(':9000'),
          false,
          'loadCachedCartSnapshot must self-heal legacy :9000 URL in localStorage',
        );

        const healedOutfit = loadActiveStudioOutfitSnapshot();
        assert.equal(
          healedOutfit?.slots.TOP?.imageUrl,
          '/storage/atelier-garments/flat/ao-polo-flat.webp',
        );
        assert.equal(
          store.get('atelier_active_studio_outfit_v1')?.includes(':9000'),
          false,
          'loadActiveStudioOutfitSnapshot must self-heal legacy :9000 URL in localStorage',
        );

        recordRecentlyViewedProduct({
          id: 'prod-new',
          slug: 'ao-thun-pima',
          name: 'Áo Thun Pima',
          categoryName: 'Áo Thun',
          minPriceVnd: 197000,
          imageUrl:
            'http://127.0.0.1:9000/atelier-public/products/ao-thun-pima-1.webp',
        });
        const savedRecent = JSON.parse(
          store.get('tv_recently_viewed_v1') ?? '[]',
        ) as Array<{ slug: string; imageUrl: string }>;
        assert.equal(
          savedRecent[0]?.imageUrl,
          '/storage/atelier-public/products/ao-thun-pima-1.webp',
        );
        assert.equal(
          savedRecent[1]?.imageUrl,
          '/storage/atelier-public/products/quan-jeans-denim-1.webp',
        );
      } finally {
        clearStoredSession();
        if (prevWindow === undefined) {
          delete globalHost.window;
        } else {
          globalHost.window = prevWindow;
        }
      }
    });
  });
});
