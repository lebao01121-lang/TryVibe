import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import {
  BRAND_IDENTITY,
  BrandProductLineStatus,
  BuyerVatInfoSchema,
  BuyerVatType,
  COLOR_FAMILY_CATALOG,
  DEFAULT_ATELIER_BRAND_ID,
  DEFAULT_ATELIER_BRAND_SLUG,
  DEFAULT_SILK_LINEN_LINE_ID,
  DEFAULT_SILK_LINEN_LINE_SLUG,
  FitType,
  Gender,
  GenderAffinity,
  ModelGender,
  OrderStatus,
  OutfitSlot,
  PENDING_INTENT_STORAGE_KEY,
  PENDING_INTENT_TTL_MS,
  PaymentMethod,
  ProductStatus,
  SizeCode,
  StockStatusSummary,
  StretchLevel,
  TryOnGarmentCategory,
  isPrimaryStoreBrandSlug,
  normalizeColorFamily,
  normalizeVietnamTaxCode,
  resolveCanonicalBrandSlug,
  validateVietnamTaxCode,
  type BrandProductLineDto,
  type RackGarmentItemDto,
  type StorefrontBrandLineProductDto,
} from '@atelier/contracts';
import { buildLineRackItems } from '../components/brand/brand-line-utils';
import {
  SCAN_ZONE_BOUNDS_PCT,
  buildOutfitTryOnPayload,
  buildSlotCardsFromResolvedProducts,
} from '../features/model-styling/unified-model-styling-state';
import {
  computeTryVibeReceiptTotals,
  orderHasIssuedSoftReceipt,
} from '../features/orders/TryVibeReceiptDocumentView';
import { buildSequentialP1TryOnSteps } from '../features/virtual-tryon/outfit-tryon-bridge';
import {
  advanceActiveDwellState,
  clearConsumedModelStylingIntentLedger,
  clearModelStylingDraftSnapshot,
  clearPendingServiceIntent,
  consumeModelStylingDraftSnapshot,
  consumePendingModelStylingIntentOnce,
  createInitialGuestDwellState,
  isAuthGateWhitelistedPath,
  isProtectedServicePath,
  readPendingServiceIntent,
  saveModelStylingDraftSnapshot,
  savePendingServiceIntent,
  type ModelStylingSnapshot,
} from '../lib/auth-gate';
import { resolveColorFamilyFallback } from '../lib/catalog-data';
import { middleware } from '../middleware';

const REPO_ROOT = path.resolve(process.cwd(), '..', '..');

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

function collectNonTestTsFiles(dirPath: string): string[] {
  const collected: string[] = [];
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (
        entry.name === 'node_modules' ||
        entry.name === '.next' ||
        entry.name === 'dist' ||
        entry.name === '__tests__'
      ) {
        continue;
      }
      collected.push(...collectNonTestTsFiles(full));
    } else if (
      (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) &&
      !entry.name.endsWith('.spec.ts') &&
      !entry.name.endsWith('.spec.tsx') &&
      !entry.name.endsWith('.test.ts') &&
      !entry.name.endsWith('.test.tsx')
    ) {
      collected.push(full);
    }
  }
  return collected;
}

class MemoryStorage implements Storage {
  private readonly store = new Map<string, string>();

  get length(): number {
    return this.store.size;
  }

  clear(): void {
    this.store.clear();
  }

  getItem(key: string): string | null {
    return this.store.has(key) ? this.store.get(key)! : null;
  }

  key(index: number): string | null {
    return Array.from(this.store.keys())[index] ?? null;
  }

  removeItem(key: string): void {
    this.store.delete(key);
  }

  setItem(key: string, value: string): void {
    this.store.set(key, String(value));
  }
}

function createWave2ModelSnapshot(createdAt: number): ModelStylingSnapshot {
  return {
    activePresetId: 'preset-silk-linen-01',
    activeStudioModelId: 'ATELIER_MALE_01',
    activeModelGender: 'MALE',
    genderSwitchMode: 'AUTO',
    viewSide: 'FRONT',
    slots: {
      [OutfitSlot.TOP]: {
        productId: 'prod-ao-so-mi-lua',
        skuId: 'sku-ao-so-mi-m',
        sizeCode: 'M',
        colorName: 'Kem Ngà',
        checkedForCart: true,
      },
      [OutfitSlot.BOTTOM]: {
        productId: 'prod-quan-culottes-linen',
        skuId: 'sku-quan-culottes-m',
        sizeCode: 'M',
        colorName: 'Nâu Cacao',
        checkedForCart: true,
      },
      [OutfitSlot.OUTERWEAR]: {
        productId: 'prod-blazer-linen',
        skuId: 'sku-blazer-m',
        sizeCode: 'M',
        colorName: 'Kem Sữa',
        checkedForCart: true,
      },
      [OutfitSlot.ACCESSORY]: {
        productId: 'prod-clutch-champagne',
        skuId: 'sku-clutch-os',
        sizeCode: 'OS',
        colorName: 'Vàng Champagne',
        checkedForCart: false,
      },
    },
    returnPath: '/phoi-do?preset=preset-silk-linen-01',
    createdAt,
  };
}

describe('Wave 2 Storefront Commerce & Stage Acceptance Suite', () => {
  describe('(1) /bien-lai/[token] & /tra-cuu-don-hang 90s Auth-Gate & Middleware Whitelist Exemption', () => {
    it('exempts /bien-lai/[token] and /tra-cuu-don-hang from protected service paths and 90s guest dwell gate', () => {
      const publicVerifyPaths = [
        '/bien-lai',
        '/bien-lai/tok_hmac_sha256_9f8e7d6c5b4a',
        '/bien-lai/tok_hmac_sha256_9f8e7d6c5b4a/?print=1',
        '/tra-cuu-don-hang',
        '/tra-cuu-don-hang?orderCode=TX-20261221-001&contact=0901234567',
        '/tra-cuu-don-hang/',
      ];

      for (const route of publicVerifyPaths) {
        assert.equal(
          isAuthGateWhitelistedPath(route),
          true,
          `${route} must be whitelisted from the 90s auth gate`,
        );
        assert.equal(
          isProtectedServicePath(route),
          false,
          `${route} must NOT be treated as a protected service path`,
        );
      }

      // Contrast against protected member service routes
      assert.equal(isProtectedServicePath('/thu-do-ai'), true);
      assert.equal(isProtectedServicePath('/phoi-do'), true);
      assert.equal(isProtectedServicePath('/thanh-toan'), true);

      // Verify 90s guest dwell advancement never triggers gateTriggered on whitelisted routes
      const nowMs = 1_766_000_000_000;
      const baseState = {
        ...createInitialGuestDwellState(nowMs),
        elapsedSec: 89,
      };
      const onReceiptRoute = advanceActiveDwellState({
        state: baseState,
        nowMs: nowMs + 5_000,
        lastInteractionMs: nowMs + 4_500,
        isVisible: true,
        isAuthenticated: false,
        isWhitelisted: isAuthGateWhitelistedPath('/bien-lai/tok_verify_qr_01'),
        baseLimitSec: 90,
        mode: 'HARD_LOCK',
        stepSec: 5,
      });
      assert.equal(onReceiptRoute.changed, false);
      assert.equal(onReceiptRoute.nextState.gateTriggered, false);
      assert.equal(onReceiptRoute.nextState.elapsedSec, 89);

      const onOrderLookupRoute = advanceActiveDwellState({
        state: baseState,
        nowMs: nowMs + 5_000,
        lastInteractionMs: nowMs + 4_500,
        isVisible: true,
        isAuthenticated: false,
        isWhitelisted: isAuthGateWhitelistedPath('/tra-cuu-don-hang'),
        baseLimitSec: 90,
        mode: 'HARD_LOCK',
        stepSec: 5,
      });
      assert.equal(onOrderLookupRoute.changed, false);
      assert.equal(onOrderLookupRoute.nextState.gateTriggered, false);
    });

    it('passes unauthenticated /bien-lai/[token] and /tra-cuu-don-hang requests straight through Next.js middleware without login redirect', () => {
      const receiptReq = new NextRequest(
        'http://localhost:3000/bien-lai/tok_hmac_sha256_public_qr?utm_source=qr_receipt',
      );
      const receiptRes = middleware(receiptReq);
      assert.equal(receiptRes.status, 200);
      assert.equal(receiptRes.headers.get('location'), null);

      const lookupReq = new NextRequest(
        'http://localhost:3000/tra-cuu-don-hang?orderCode=TX-20261221-009&contact=0901234567',
      );
      const lookupRes = middleware(lookupReq);
      assert.equal(lookupRes.status, 200);
      assert.equal(lookupRes.headers.get('location'), null);

      // Contrast: unauthenticated visit to /thu-do-ai redirects 307 -> /dang-nhap
      const protectedReq = new NextRequest('http://localhost:3000/thu-do-ai');
      const protectedRes = middleware(protectedReq);
      assert.equal(protectedRes.status, 307);
      assert.ok(
        protectedRes.headers
          .get('location')
          ?.includes('/dang-nhap?callbackUrl=%2Fthu-do-ai&reason=auth_required'),
      );
    });
  });

  describe('(2) Dual-Zone Center-Peek Multi-Campaign Showcase, Brand Line 3D Rack & Editorial Commerce', () => {
    it('verifies DualZoneSlidingShowcase & CenterPeekHeroCarousel LCP fetchPriority="high", video/webm & video/mp4 sources, SafeAtelierImage, and <video onError> poster fallback', () => {
      const showcaseSrc = readRepoFile(
        'apps/storefront/src/features/home/DualZoneSlidingShowcase.tsx',
      );
      const heroSrc = readRepoFile(
        'apps/storefront/src/features/home/CenterPeekHeroCarousel.tsx',
      );

      assert.ok(showcaseSrc.includes('data-testid="dual-zone-sliding-showcase"'));
      assert.ok(showcaseSrc.includes('data-testid="showcase-category-pills"'));
      assert.ok(showcaseSrc.includes('data-testid="campaign-highlights-strip"'));
      assert.ok(heroSrc.includes('data-testid="center-peek-campaign-carousel"'));
      assert.ok(heroSrc.includes('SafeAtelierImage'));
      assert.ok(heroSrc.includes(".normalize('NFC')"));
      assert.ok(heroSrc.includes('fetchPriority="high"'));
      assert.ok(heroSrc.includes('type="video/webm"'));
      assert.ok(heroSrc.includes('type="video/mp4"'));
      assert.ok(
        heroSrc.includes('onError={() => setFailedVideoSlideId(centerSlide.slotId)}'),
        '<video onError> must synchronously revert to base poster with 0 black frame',
      );
    });

    it('verifies /thuong-hieu/[brandSlug]/[lineSlug] strictly scopes ClothingRack3D to in-line items and /cam-hung/[slug] renders paginated shoppable editorial', () => {
      const brandLinePageSrc = readRepoFile(
        'apps/storefront/src/app/thuong-hieu/[brandSlug]/[lineSlug]/page.tsx',
      );
      const brandLineClientSrc = readRepoFile(
        'apps/storefront/src/app/thuong-hieu/_components/YaMeBrandLineClient.tsx',
      );
      assert.ok(
        brandLinePageSrc.includes('BRAND_IDENTITY.legacyBrandSlugs') &&
          brandLinePageSrc.includes('BRAND_IDENTITY.defaultBrandSlug'),
        'Brand line page must redirect legacy brand slugs to canonical TryVibe Fashion Store slug',
      );
      assert.ok(brandLineClientSrc.includes('ClothingRack3D'));
      assert.ok(brandLineClientSrc.includes('data-testid="brand-line-rack3d-panel"'));
      assert.ok(brandLineClientSrc.includes('testId="brand-line-pagination"'));

      const line: BrandProductLineDto = {
        id: DEFAULT_SILK_LINEN_LINE_ID,
        brandId: DEFAULT_ATELIER_BRAND_ID,
        brandSlug: DEFAULT_ATELIER_BRAND_SLUG,
        licenseId: null,
        code: 'TV-SILK-LINEN',
        slug: DEFAULT_SILK_LINEN_LINE_SLUG,
        nameVi: 'Lụa Tơ Tằm & Linen Hữu Cơ',
        lookbookMoodPreset: 'ATELIER_GOLD',
        enable3dRack: true,
        status: BrandProductLineStatus.ACTIVE,
        sortOrder: 1,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      };

      const makeBrandProduct = (
        id: string,
        slug: string,
        productLineId: string,
        productLineSlug: string,
      ): StorefrontBrandLineProductDto => ({
        id,
        slug,
        name: slug,
        categoryId: 'cat-1',
        categorySlug: 'ao-so-mi',
        categoryName: 'Áo Sơ Mi',
        brandName: BRAND_IDENTITY.fullName,
        brandId: DEFAULT_ATELIER_BRAND_ID,
        brandSlug: DEFAULT_ATELIER_BRAND_SLUG,
        productLineId,
        productLineSlug,
        productLineName: 'Lụa Tơ Tằm & Linen Hữu Cơ',
        description: 'Thiết kế thử nghiệm',
        fabricComposition: '100% Lụa Tơ Tằm',
        fitType: FitType.REGULAR,
        stretchLevel: StretchLevel.NONE,
        fabricWeight: '19 momme',
        gender: Gender.WOMEN,
        isTryonEnabled: true,
        tryonGarmentCategory: TryOnGarmentCategory.UPPER,
        tryonFlatAssetUrl: 'https://cdn.example.com/flat.webp',
        fitCalibrationNote: null,
        minPriceVnd: 1_850_000,
        stockStatusSummary: StockStatusSummary.IN_STOCK,
        status: ProductStatus.PUBLISHED,
        sizeChartId: null,
        occasionSlugs: [],
        seasonSlugs: [],
        variants: [
          {
            id: `${id}-v1`,
            productId: id,
            colorName: 'Kem Ngà',
            colorHex: '#EFE7DA',
            lookbookMainUrl: 'https://cdn.example.com/lookbook.webp',
            rackFrontAssetId: null,
            rackBackAssetId: null,
            studioLayerAssetId: null,
            tryonFlatPreviewUrl: 'https://cdn.example.com/flat.webp',
            rackFrontUrl: 'https://cdn.example.com/rack.webp',
            rackBackUrl: null,
            layerSpecJsonb: null,
            skus: [
              {
                id: `${id}-sku-m`,
                variantId: `${id}-v1`,
                skuCode: `${slug}-M`,
                sizeCode: SizeCode.M,
                basePriceVnd: 1_850_000,
                salePriceVnd: 1_850_000,
                weightGrams: 300,
                inStock: true,
                isReturnable: true,
              },
            ],
          },
        ],
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      });

      const makeRackEntry = (productId: string, slug: string): RackGarmentItemDto => ({
        productId,
        slug,
        name: slug,
        fabricComposition: '100% Silk',
        fabricWeight: '19 momme',
        minPriceVnd: 1_850_000,
        isTryonEnabled: true,
        tryonGarmentCategory: TryOnGarmentCategory.UPPER,
        variants: [],
      });

      const scopedRack = buildLineRackItems({
        line,
        products: [
          makeBrandProduct(
            'prod-in-line',
            'ao-lua-in-line',
            DEFAULT_SILK_LINEN_LINE_ID,
            DEFAULT_SILK_LINEN_LINE_SLUG,
          ),
          makeBrandProduct(
            'prod-out-of-line',
            'dam-out-of-line',
            '82000000-0000-4000-8000-000000000099',
            'other-line',
          ),
        ],
        rackItems: [
          makeRackEntry('prod-out-of-line', 'dam-out-of-line'),
          makeRackEntry('prod-in-line', 'ao-lua-in-line'),
        ],
      });
      assert.deepEqual(
        scopedRack.map((r) => r.productId),
        ['prod-in-line'],
      );

      // /cam-hung/[slug] shoppable editorial stage & pagination
      const editorialPageSrc = readRepoFile(
        'apps/storefront/src/app/cam-hung/[slug]/page.tsx',
      );
      const editorialClientSrc = readRepoFile(
        'apps/storefront/src/components/EditorialDetailClient.tsx',
      );
      assert.ok(editorialPageSrc.includes('TryVibe Fashion Store'));
      assert.ok(editorialClientSrc.includes('InteractiveHotspotStage'));
      assert.ok(editorialClientSrc.includes('SafeEditorialVideo'));
      assert.ok(
        editorialClientSrc.includes('testId="editorial-products-pagination"'),
      );
    });
  });

  describe('(3) COLOR_FAMILY_CATALOG "kem" -> "Kem Ngà" Matching & /bo-suu-tap Pagination', () => {
    it('maps "Kem Ngà" (and cream/ivory variants) deterministically to COLOR_FAMILY_CATALOG "kem" ("Kem") and enforces PaginationBar on /bo-suu-tap', () => {
      const kemCatalogEntry = COLOR_FAMILY_CATALOG.find(
        (entry) => entry.slug === 'kem',
      );
      assert.ok(kemCatalogEntry, 'COLOR_FAMILY_CATALOG must define slug "kem"');
      assert.equal(kemCatalogEntry.label, 'Kem');

      const kemNgaNormalized = normalizeColorFamily('Kem Ngà');
      assert.equal(kemNgaNormalized.slug, 'kem');
      assert.equal(kemNgaNormalized.label, 'Kem');

      assert.equal(normalizeColorFamily('Kem Sữa').slug, 'kem');
      assert.equal(normalizeColorFamily('Ivory Champagne').slug, 'kem');
      assert.equal(normalizeColorFamily('kem').slug, 'kem');

      const resolvedFallback = resolveColorFamilyFallback('Kem Ngà');
      assert.equal(resolvedFallback.slug, 'kem');
      assert.equal(resolvedFallback.label, 'Kem');
      assert.equal(resolvedFallback.hex, kemCatalogEntry.hex);

      const catalogClientSrc = readRepoFile(
        'apps/storefront/src/app/bo-suu-tap/[[...slug]]/YaMeCollectionClient.tsx',
      );
      assert.ok(
        catalogClientSrc.includes('data-testid="plp-color-family-swatches"') &&
          catalogClientSrc.includes('matchesColorFamily'),
      );
      assert.ok(
        catalogClientSrc.includes('testId="plp-pagination"') &&
          catalogClientSrc.includes('pageSizeOptions={[12, 24, 48]}'),
      );
      assert.ok(
        catalogClientSrc.includes('isPrimaryStoreBrandSlug'),
        'CollectionCatalogClient must bridge canonical and legacy primary store brand slugs',
      );
    });
  });

  describe('(4) 3-Column Full-Bleed Model Styling Studio, PendingIntent Restoration & Multi-Garment P1_PRIVATE_USER_TRYON', () => {
    const originalWindow = (globalThis as { window?: unknown }).window;
    let mockSessionStorage: MemoryStorage;
    let mockLocalStorage: MemoryStorage;
    let mockEventTarget: EventTarget;

    beforeEach(() => {
      mockSessionStorage = new MemoryStorage();
      mockLocalStorage = new MemoryStorage();
      mockEventTarget = new EventTarget();

      (globalThis as { window?: unknown }).window = {
        sessionStorage: mockSessionStorage,
        localStorage: mockLocalStorage,
        location: {
          pathname: '/phoi-do',
          search: '?preset=preset-silk-linen-01',
          protocol: 'http:',
        },
        addEventListener: mockEventTarget.addEventListener.bind(mockEventTarget),
        removeEventListener:
          mockEventTarget.removeEventListener.bind(mockEventTarget),
        dispatchEvent: mockEventTarget.dispatchEvent.bind(mockEventTarget),
      };

      clearPendingServiceIntent();
      clearModelStylingDraftSnapshot();
      clearConsumedModelStylingIntentLedger();
    });

    afterEach(() => {
      clearPendingServiceIntent();
      clearModelStylingDraftSnapshot();
      clearConsumedModelStylingIntentLedger();
      if (originalWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = originalWindow;
      }
    });

    it('serializes, reads, and single-use consumes all 4 MODEL_STYLING_* intents via tv_pending_intent_v1 + DWELL_TIMEOUT draft', () => {
      assert.equal(PENDING_INTENT_STORAGE_KEY, 'tv_pending_intent_v1');
      assert.equal(PENDING_INTENT_TTL_MS, 15 * 60 * 1000);

      const createdAt = 1_766_100_000_000;
      const snapshot = createWave2ModelSnapshot(createdAt);
      const comboHash = 'a'.repeat(64);

      const saved = savePendingServiceIntent({
        type: 'MODEL_STYLING_RENDER_COMBO',
        snapshot,
        comboHash,
        qualityMode: 'hd',
        forceRerender: false,
        productTitle: 'Bộ Lụa Tơ Tằm & Linen Kem Ngà',
        modelLabel: 'Mẫu Nữ TryVibe · 168 CM',
        returnPath: snapshot.returnPath,
        createdAt,
      });

      assert.ok(saved.intentToken.length > 0);
      const rawJson = mockSessionStorage.getItem('tv_pending_intent_v1');
      assert.ok(rawJson, 'tv_pending_intent_v1 must be written to sessionStorage');

      const readBack = readPendingServiceIntent(createdAt + 30_000);
      assert.ok(readBack);
      assert.equal(readBack.type, 'MODEL_STYLING_RENDER_COMBO');
      if (readBack.type === 'MODEL_STYLING_RENDER_COMBO') {
        assert.equal(readBack.intentToken, saved.intentToken);
        assert.equal(readBack.qualityMode, 'hd');
        assert.equal(readBack.comboHash, comboHash);
        assert.equal(
          readBack.snapshot.slots[OutfitSlot.TOP]?.colorName,
          'Kem Ngà',
        );
        assert.equal(readBack.snapshot.slots[OutfitSlot.TOP]?.sizeCode, 'M');
      }

      // First consumption succeeds and clears tv_pending_intent_v1
      const consumed = consumePendingModelStylingIntentOnce(
        saved.intentToken,
        createdAt + 45_000,
      );
      assert.ok(consumed);
      assert.equal(consumed.type, 'MODEL_STYLING_RENDER_COMBO');
      assert.equal(mockSessionStorage.getItem('tv_pending_intent_v1'), null);

      // Re-saving same token is blocked by StrictMode consumed-token ledger
      mockSessionStorage.setItem('tv_pending_intent_v1', rawJson);
      const duplicateConsume = consumePendingModelStylingIntentOnce(
        saved.intentToken,
        createdAt + 46_000,
      );
      assert.equal(duplicateConsume, null);

      // Verify ADD_BUNDLE_CART & SAVE_OUTFIT round-trips + 90s DWELL_TIMEOUT draft restoration
      const bundleSaved = savePendingServiceIntent({
        type: 'MODEL_STYLING_ADD_BUNDLE_CART',
        snapshot,
        checkedCount: 3,
        openCartDrawer: true,
        returnPath: snapshot.returnPath,
        createdAt,
      });
      assert.equal(
        consumePendingModelStylingIntentOnce(
          bundleSaved.intentToken,
          createdAt + 5_000,
        )?.type,
        'MODEL_STYLING_ADD_BUNDLE_CART',
      );

      const saveOutfitIntent = savePendingServiceIntent({
        type: 'MODEL_STYLING_SAVE_OUTFIT',
        snapshot,
        titleVi: 'Set Lụa Kem Ngà',
        returnPath: snapshot.returnPath,
        createdAt,
      });
      assert.equal(
        consumePendingModelStylingIntentOnce(
          saveOutfitIntent.intentToken,
          createdAt + 6_000,
        )?.type,
        'MODEL_STYLING_SAVE_OUTFIT',
      );

      saveModelStylingDraftSnapshot(snapshot);
      const restoredDraft = consumeModelStylingDraftSnapshot(createdAt + 10_000);
      assert.equal(restoredDraft?.activeStudioModelId, 'ATELIER_MALE_01');
      assert.equal(restoredDraft?.slots[OutfitSlot.TOP]?.sizeCode, 'M');
    });

    it('serializes MODEL_STYLING_PERSONAL_TRYON with 15m TTL and transfers multi-garment outfit into VirtualTryOnModal on P1_PRIVATE_USER_TRYON', () => {
      const createdAt = 1_766_200_000_000;
      const snapshot = createWave2ModelSnapshot(createdAt);

      const saved = savePendingServiceIntent({
        type: 'MODEL_STYLING_PERSONAL_TRYON',
        snapshot,
        itemCount: 4,
        productTitle: 'Ướm thử trọn bộ 4 món trên vóc dáng của bạn',
        modelLabel: 'Mẫu Nữ TryVibe',
        returnPath: snapshot.returnPath,
        createdAt,
      });

      assert.ok(saved.intentToken.length > 0);
      const readBack = readPendingServiceIntent(createdAt + 60_000);
      assert.ok(readBack);
      assert.equal(readBack.type, 'MODEL_STYLING_PERSONAL_TRYON');

      // Expired read (> 15m TTL) returns null and purges sessionStorage
      const expired = readPendingServiceIntent(
        createdAt + PENDING_INTENT_TTL_MS + 1,
      );
      assert.equal(expired, null);
      assert.equal(mockSessionStorage.getItem('tv_pending_intent_v1'), null);

      // Multi-garment transfer into VirtualTryOnModal (P1_PRIVATE_USER_TRYON, 0 ACCESSORY in GPU steps)
      const slotsMap = buildSlotCardsFromResolvedProducts([
        {
          productId: 'prod-clutch-champagne',
          slug: 'vi-clutch-champagne',
          title: 'Ví Clutch Champagne',
          outfitSlot: OutfitSlot.ACCESSORY,
          categorySlug: 'phu-kien',
          categoryName: 'Phụ kiện',
          genderAffinity: GenderAffinity.UNISEX,
          minPriceVnd: 1_290_000,
          imageUrl: '/assets/clutch.webp',
          backImageUrl: null,
          fabricCloseupUrl: null,
          fabricCompositionVi: null,
          accessoryCutoutUrl: '/assets/clutch-cutout.png',
          physicalWidthCm: 24,
          occasionSlugs: [],
          seasonSlugs: [],
          inStock: true,
          totalAvailableQty: 4,
          skus: [],
        },
        {
          productId: 'prod-blazer-linen',
          slug: 'ao-blazer-linen',
          title: 'Áo Blazer Linen',
          outfitSlot: OutfitSlot.OUTERWEAR,
          categorySlug: 'ao-khoac',
          categoryName: 'Áo khoác',
          genderAffinity: GenderAffinity.FEMALE,
          minPriceVnd: 3_290_000,
          imageUrl: '/assets/blazer.webp',
          backImageUrl: null,
          fabricCloseupUrl: null,
          fabricCompositionVi: '100% Linen Hữu Cơ',
          accessoryCutoutUrl: null,
          physicalWidthCm: null,
          occasionSlugs: [],
          seasonSlugs: [],
          inStock: true,
          totalAvailableQty: 3,
          skus: [],
        },
        {
          productId: 'prod-quan-culottes',
          slug: 'quan-culottes-linen',
          title: 'Quần Culottes Linen',
          outfitSlot: OutfitSlot.BOTTOM,
          categorySlug: 'quan',
          categoryName: 'Quần',
          genderAffinity: GenderAffinity.FEMALE,
          minPriceVnd: 1_950_000,
          imageUrl: '/assets/culottes.webp',
          backImageUrl: null,
          fabricCloseupUrl: null,
          fabricCompositionVi: '100% Linen Hữu Cơ',
          accessoryCutoutUrl: null,
          physicalWidthCm: null,
          occasionSlugs: [],
          seasonSlugs: [],
          inStock: true,
          totalAvailableQty: 5,
          skus: [],
        },
        {
          productId: 'prod-ao-so-mi-lua',
          slug: 'ao-so-mi-lua',
          title: 'Áo Sơ Mi Lụa',
          outfitSlot: OutfitSlot.TOP,
          categorySlug: 'ao-so-mi',
          categoryName: 'Áo sơ mi',
          genderAffinity: GenderAffinity.FEMALE,
          minPriceVnd: 2_450_000,
          imageUrl: '/assets/silk-shirt.webp',
          backImageUrl: null,
          fabricCloseupUrl: null,
          fabricCompositionVi: '100% Lụa Tơ Tằm',
          accessoryCutoutUrl: null,
          physicalWidthCm: null,
          occasionSlugs: [],
          seasonSlugs: [],
          inStock: true,
          totalAvailableQty: 7,
          skus: [],
        },
      ]);

      const tryOnPayload = buildOutfitTryOnPayload(slotsMap, {
        studioModelId: 'ATELIER_MALE_01',
        studioModelGender: ModelGender.MALE,
        sourcePresetId: 'preset-silk-linen-01',
      });
      assert.deepEqual(
        tryOnPayload.wearableGarments.map((g) => g.outfitSlot),
        ['TOP', 'BOTTOM', 'OUTERWEAR'],
      );
      assert.equal(tryOnPayload.companionAccessories.length, 1);

      const p1Steps = buildSequentialP1TryOnSteps(
        tryOnPayload.wearableGarments,
      );
      assert.equal(p1Steps.length, 3);
      for (const step of p1Steps) {
        assert.equal(step.priorityClass, 'P1_PRIVATE_USER_TRYON');
        assert.equal(step.bucketPolicy, 'atelier-private-tryon');
        assert.equal(step.ttlSeconds, 900);
      }

      const vtonModalSrc = readRepoFile(
        'apps/storefront/src/features/virtual-tryon/VirtualTryOnModal.tsx',
      );
      assert.ok(vtonModalSrc.includes('buildSequentialP1TryOnSteps'));
      assert.ok(vtonModalSrc.includes("priorityClass: 'P1_PRIVATE_USER_TRYON'"));
      assert.ok(vtonModalSrc.includes('data-priority-class="P1_PRIVATE_USER_TRYON"'));
    });

    it('asks for fast mode in both the modal cache lookup and every personal synthesis call', () => {
      const modalSrc = readRepoFile(
        'apps/storefront/src/features/virtual-tryon/VirtualTryOnModal.tsx',
      );
      const pipSrc = readRepoFile(
        'apps/storefront/src/features/virtual-tryon/FloatingTryOnPiP.tsx',
      );
      // Lookup and request must agree, otherwise a finished render is never found again.
      assert.match(modalSrc, /computeTryOnCacheKey\([^)]*'fast',\s*\)/);
      for (const src of [modalSrc, pipSrc]) {
        assert.match(src, /qualityMode: 'fast',/);
      }
    });

    it('preserves 100% of the 3-Column Full-Bleed Studio Hall + 3-Phase Laser Scan & Mask Wipe with zero legacy 2D artifacts', () => {
      const workspaceSrc = readRepoFile(
        'apps/storefront/src/features/model-styling/UnifiedModelStylingWorkspace.tsx',
      );
      const leftSrc = readRepoFile(
        'apps/storefront/src/features/model-styling/LeftWardrobeExplorer.tsx',
      );
      const canvasSrc = readRepoFile(
        'apps/storefront/src/features/model-styling/ModelScanStageCanvas.tsx',
      );
      const dockSrc = readRepoFile(
        'apps/storefront/src/features/model-styling/StudioCameraAndLightingDock.tsx',
      );
      const rightSrc = readRepoFile(
        'apps/storefront/src/features/model-styling/RightYourLookPanel.tsx',
      );

      // 3-Column Full-Bleed Architectural Studio Hall
      assert.ok(workspaceSrc.includes('data-testid="full-bleed-studio-hall"'));
      assert.ok(workspaceSrc.includes('<LeftWardrobeExplorer'));
      assert.ok(workspaceSrc.includes('<ModelScanStageCanvas'));
      assert.ok(workspaceSrc.includes('<StudioCameraAndLightingDock'));
      assert.ok(workspaceSrc.includes('<RightYourLookPanel'));
      assert.ok(workspaceSrc.includes('<FabricMacroInspectorModal'));

      // 3-Phase Laser Scan & Mask Wipe
      assert.ok(leftSrc.includes('data-testid="card-laser-sweep-active"'));
      assert.ok(canvasSrc.includes("scanTransition.phase === 'AWAITING_AI_LASER_LOOP'"));
      assert.ok(canvasSrc.includes('data-testid="model-scan-zone-laser"'));
      assert.ok(canvasSrc.includes("scanTransition.phase === 'WIPING_REVEAL'"));
      assert.ok(canvasSrc.includes('data-testid="model-scan-wipe-layer"'));
      assert.ok(canvasSrc.includes('data-testid="model-wipe-scan-bar"'));
      assert.ok(canvasSrc.includes("scanTransition.transitionMode === 'MODEL_GENDER_CROSS_GLIDE'"));
      assert.ok(SCAN_ZONE_BOUNDS_PCT.UPPER_BODY.bottomPct > SCAN_ZONE_BOUNDS_PCT.UPPER_BODY.topPct);

      // [✦ Tự động | Mẫu Nam], Hotspot (◉), [◎ Soi vải], [↻ Trước / Sau], [🔔 Báo khi về hàng]
      assert.ok(
        leftSrc.includes("labelVi: '✦ Tự động'") &&
          leftSrc.includes("labelVi: 'Mẫu Nam'"),
      );
      assert.ok(canvasSrc.includes('data-testid={`stage-hotspot-${pin.slot}`}'));
      assert.ok(dockSrc.includes('data-testid="stage-fabric-inspector-btn"'));
      assert.ok(dockSrc.includes('<span>Soi vải</span>'));
      assert.ok(dockSrc.includes('data-testid="stage-flip-side-btn"'));
      assert.ok(dockSrc.includes('<span>Trước / Sau</span>'));
      assert.ok(rightSrc.includes('data-testid={`back-in-stock-slot-btn-${card.slot}`}'));
      assert.ok(rightSrc.includes('🔔 Báo khi về hàng'));
      assert.ok(rightSrc.includes("sourceChannel: 'MODEL_STYLING'"));

      // Zero legacy 2-tab toggle & zero broken 5-layer 2D PNG stacking files
      const outfitStudioDir = path.join(
        REPO_ROOT,
        'apps',
        'storefront',
        'src',
        'features',
        'outfit-studio',
      );
      for (const removed2dFile of [
        'GarmentLayerStage.tsx',
        'AutoFittedGarmentCanvas.tsx',
        'VellAtelierStage.tsx',
        'GhostMannequinSvg.tsx',
        'compositor.ts',
      ]) {
        assert.equal(
          fs.existsSync(path.join(outfitStudioDir, removed2dFile)),
          false,
          `Legacy 2D 5-layer file must not exist: ${removed2dFile}`,
        );
      }
    });
  });

  describe('(5) Checkout Safeguards, Legal Receipts & Unified "TryVibe Fashion Store" Brand Identity', () => {
    it('enforces Checkout B6 (zero double Combo subtraction), sizeCode forwarding, Loyalty <= 20% cap, VAT e-invoice & 0₫ Receipt reconciliation', () => {
      const checkoutSrc = readRepoFile(
        'apps/storefront/src/features/checkout/CheckoutPageClient.tsx',
      );
      assert.ok(
        checkoutSrc.includes(
          'Math.max(0, voucherEval.discountVnd - voucherEval.comboDiscountVnd)',
        ),
        'CheckoutPageClient must extract pure voucher discount so comboDiscountVnd is NEVER subtracted twice (B6)',
      );
      assert.ok(
        checkoutSrc.includes('sizeCode: item.sizeCode'),
        'CheckoutPageClient must always forward sizeCode in promotion evaluation',
      );
      assert.ok(
        checkoutSrc.includes('const loyaltyMaxRedeemPct = loyaltyWallet?.maxRedeemPct ?? 20;') &&
          checkoutSrc.includes('(orderEligibleForLoyaltyVnd * loyaltyMaxRedeemPct) / 100'),
        'CheckoutPageClient must cap Loyalty redemption strictly at <= 20% of net merchandise',
      );
      assert.ok(
        checkoutSrc.includes('BuyerVatInfoSchema.safeParse') &&
          checkoutSrc.includes('vatInvoiceRequested') &&
          checkoutSrc.includes('buyerVatInfo: validatedBuyerVatInfo'),
        'CheckoutPageClient must validate and submit VAT e-invoice requests',
      );

      // Runtime check on Vietnam tax code & BuyerVatInfoSchema
      const mstCheck = validateVietnamTaxCode(
        normalizeVietnamTaxCode('0101234567-001'),
      );
      assert.equal(mstCheck.valid, true);
      const parsedCorpVat = BuyerVatInfoSchema.safeParse({
        buyerType: BuyerVatType.CORPORATE,
        taxCode: '0101234567',
        companyName: 'CÔNG TY TNHH THỜI TRANG TRYVIBE',
        fullName: 'Nguyễn Minh Anh',
        taxAddress: '28 Tràng Tiền, Hoàn Kiếm, Hà Nội',
        invoiceEmail: 'accounting@tryvibe.vn',
      });
      assert.equal(parsedCorpVat.success, true);

      // OrderDetailClient + OrderTaxDocumentsSection + TryVibeReceiptDocumentView
      const orderDetailSrc = readRepoFile(
        'apps/storefront/src/features/orders/OrderDetailClient.tsx',
      );
      const taxDocsSrc = readRepoFile(
        'apps/storefront/src/features/orders/OrderTaxDocumentsSection.tsx',
      );
      assert.ok(orderDetailSrc.includes('<OrderTaxDocumentsSection'));
      assert.ok(taxDocsSrc.includes('data-testid="preview-soft-receipt-btn"'));
      assert.ok(taxDocsSrc.includes('data-testid="download-receipt-pdf-btn"'));
      assert.ok(taxDocsSrc.includes('data-testid="download-einvoice-pdf-btn"'));
      assert.ok(taxDocsSrc.includes('data-testid="download-einvoice-xml-btn"'));

      const receiptTotals = computeTryVibeReceiptTotals({
        amountVnd: 3_456_000,
        subtotalVnd: 4_000_000,
        comboDiscountVnd: 400_000,
        voucherDiscountVnd: 144_000,
        shippingFeeVnd: 0,
        vatRatePct: 8,
      });
      assert.equal(receiptTotals.grandTotalVnd, 3_456_000);
      assert.equal(receiptTotals.discrepancyVnd, 0);
      assert.equal(
        receiptTotals.netBeforeVatVnd + receiptTotals.vatAmountVnd,
        receiptTotals.grandTotalVnd,
      );

      // Uncollected COD in SHIPPED has 0 soft receipts; DELIVERED COD & CONFIRMED VIETQR have receipts
      assert.equal(
        orderHasIssuedSoftReceipt({
          status: OrderStatus.SHIPPED,
          paymentMethod: PaymentMethod.COD,
          paidAt: null,
        }),
        false,
      );
      assert.equal(
        orderHasIssuedSoftReceipt({
          status: OrderStatus.DELIVERED,
          paymentMethod: PaymentMethod.COD,
          paidAt: null,
        }),
        true,
      );
      assert.equal(
        orderHasIssuedSoftReceipt({
          status: OrderStatus.CONFIRMED,
          paymentMethod: PaymentMethod.VIETQR,
          paidAt: '2026-12-21T06:00:00.000Z',
        }),
        true,
      );
    });

    it('standardizes BRAND_IDENTITY to TryVibe Fashion Store across 100% of non-test Storefront (:3000) files with 0 Math.random() calls', () => {
      assert.equal(BRAND_IDENTITY.fullName, 'TryVibe Fashion Store');
      assert.equal(BRAND_IDENTITY.fullNameUpper, 'TRYVIBE FASHION STORE');
      assert.equal(DEFAULT_ATELIER_BRAND_SLUG, 'tryvibe-fashion-store');
      assert.equal(
        resolveCanonicalBrandSlug('tryvibe-atelier'),
        'tryvibe-fashion-store',
      );
      assert.equal(isPrimaryStoreBrandSlug('tryvibe-fashion-store'), true);
      assert.equal(isPrimaryStoreBrandSlug('tryvibe-atelier'), true);

      const layoutSrc = readRepoFile('apps/storefront/src/app/layout.tsx');
      const headerSrc = readRepoFile(
        'apps/storefront/src/components/layout/SiteHeader.tsx',
      );
      const footerSrc = readRepoFile(
        'apps/storefront/src/components/layout/SiteFooter.tsx',
      );
      const authGateModalSrc = readRepoFile(
        'apps/storefront/src/components/auth/AtelierAuthGateModal.tsx',
      );
      assert.ok(layoutSrc.includes('TryVibe Fashion Store'));
      assert.ok(
        headerSrc.includes("brandName = 'TryVibe'") &&
          headerSrc.includes("brandSub = 'Fashion Store'"),
      );
      assert.ok(
        footerSrc.includes('FASHION STORE') &&
          footerSrc.includes('TryVibe Fashion Store'),
      );
      assert.ok(authGateModalSrc.includes('TryVibe Fashion Store'));

      const nonTestFiles = collectNonTestTsFiles(
        path.join(REPO_ROOT, 'apps', 'storefront', 'src'),
      );
      assert.ok(nonTestFiles.length > 150);

      const legacyBrandLeaks: string[] = [];
      const legacy2dLeaks: string[] = [];
      const mathRandomHits: string[] = [];

      for (const filePath of nonTestFiles) {
        const src = fs.readFileSync(filePath, 'utf8');
        const rel = path.relative(REPO_ROOT, filePath).replace(/\\/g, '/');

        for (const legacyBrand of [
          'TryVibe Atelier',
          'Atelier Luxury',
          'Fashion Atelier',
        ]) {
          if (src.includes(legacyBrand)) {
            legacyBrandLeaks.push(`${rel} ("${legacyBrand}")`);
          }
        }

        for (const legacy2dLabel of [
          'Lookbook mẫu sẵn',
          'Phối trên Người mẫu',
          '1/5 tầng',
        ]) {
          if (src.includes(legacy2dLabel)) {
            legacy2dLeaks.push(`${rel} ("${legacy2dLabel}")`);
          }
        }

        if (/\bMath\.random\s*\(/.test(src)) {
          mathRandomHits.push(rel);
        }
      }

      assert.deepEqual(
        legacyBrandLeaks,
        [],
        `Storefront non-test files must contain 0 legacy brand strings: ${legacyBrandLeaks.join(', ')}`,
      );
      assert.deepEqual(
        legacy2dLeaks,
        [],
        `Storefront non-test files must contain 0 legacy 2D tab/layer labels: ${legacy2dLeaks.join(', ')}`,
      );
      assert.deepEqual(
        mathRandomHits,
        [],
        `Storefront non-test files must contain 0 Math.random() calls: ${mathRandomHits.join(', ')}`,
      );
    });
  });
});
