import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  BrandProductLineStatus,
  DEFAULT_ATELIER_BRAND_ID,
  DEFAULT_ATELIER_BRAND_SLUG,
  DEFAULT_SILK_LINEN_LINE_ID,
  DEFAULT_SILK_LINEN_LINE_SLUG,
  FitType,
  Gender,
  PENDING_INTENT_STORAGE_KEY,
  ProductStatus,
  SizeCode,
  StockStatusSummary,
  StretchLevel,
  TryOnGarmentCategory,
  TryOnMode,
  type BrandProductLineDto,
  type RackGarmentItemDto,
  type StorefrontBrandLineProductDto,
  type TryOnLineContext,
} from '@atelier/contracts';
import { setStoredSession } from '../../lib/api-client';
import {
  AUTH_GATE_OPEN_EVENT,
  describePendingIntentForGate,
  isProtectedServicePath,
  readPendingServiceIntent,
  type AuthGateOpenRequestDetail,
} from '../../lib/auth-gate';
import {
  onOpenVirtualTryOn,
  openProductLineTryOn,
  type OpenTryOnOptions,
} from '../../lib/storefront-actions';
import {
  buildLineRackItems,
  sortBrandLineProductsInStockFirst,
} from './brand-line-utils';

class MemoryStorage implements Storage {
  private map = new Map<string, string>();

  get length(): number {
    return this.map.size;
  }

  clear(): void {
    this.map.clear();
  }

  getItem(key: string): string | null {
    return this.map.has(key) ? this.map.get(key)! : null;
  }

  key(index: number): string | null {
    return Array.from(this.map.keys())[index] ?? null;
  }

  removeItem(key: string): void {
    this.map.delete(key);
  }

  setItem(key: string, value: string): void {
    this.map.set(key, String(value));
  }
}

function makeProduct(
  overrides: Partial<StorefrontBrandLineProductDto> & {
    id: string;
    slug: string;
    name: string;
  },
): StorefrontBrandLineProductDto {
  const inStockSku = overrides.inStock !== false;
  return {
    categoryId: 'cat-1',
    categorySlug: 'ao-so-mi',
    categoryName: 'Áo Sơ Mi',
    brandName: 'TryVibe Atelier',
    brandId: DEFAULT_ATELIER_BRAND_ID,
    brandSlug: DEFAULT_ATELIER_BRAND_SLUG,
    productLineId: DEFAULT_SILK_LINEN_LINE_ID,
    productLineSlug: DEFAULT_SILK_LINEN_LINE_SLUG,
    productLineName: 'Lụa Tơ Tằm & Linen Hữu Cơ',
    description: 'Thiết kế thử nghiệm',
    fabricComposition: '100% Lụa Tơ Tằm Bảo Lộc',
    fitType: FitType.REGULAR,
    stretchLevel: StretchLevel.NONE,
    fabricWeight: '19 momme',
    gender: Gender.WOMEN,
    isTryonEnabled: true,
    tryonGarmentCategory: TryOnGarmentCategory.UPPER,
    tryonFlatAssetUrl: 'https://cdn.example.com/flat.webp',
    fitCalibrationNote: null,
    minPriceVnd: 1850000,
    stockStatusSummary: inStockSku
      ? StockStatusSummary.IN_STOCK
      : StockStatusSummary.OUT_OF_STOCK,
    status: ProductStatus.PUBLISHED,
    sizeChartId: null,
    occasionSlugs: [],
    seasonSlugs: [],
    variants: [
      {
        id: `${overrides.id}-v1`,
        productId: overrides.id,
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
            id: `${overrides.id}-sku-m`,
            variantId: `${overrides.id}-v1`,
            skuCode: `${overrides.slug}-M`,
            sizeCode: SizeCode.M,
            basePriceVnd: 1850000,
            salePriceVnd: 1850000,
            weightGrams: 300,
            inStock: inStockSku,
            isReturnable: true,
          },
        ],
      },
    ],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeRackItem(productId: string, slug: string): RackGarmentItemDto {
  return {
    productId,
    slug,
    name: `Design ${slug}`,
    fabricComposition: '100% Silk',
    fabricWeight: '19 momme',
    minPriceVnd: 2000000,
    isTryonEnabled: true,
    tryonGarmentCategory: TryOnGarmentCategory.UPPER,
    variants: [
      {
        id: `${productId}-v1`,
        colorName: 'Kem Ngà',
        colorHex: '#EFE7DA',
        frontCutoutUrl: 'https://cdn.example.com/rack.webp',
        backCutoutUrl: null,
        lookbookMainUrl: 'https://cdn.example.com/lookbook.webp',
        tryonFlatPreviewUrl: 'https://cdn.example.com/flat.webp',
        rackFrontAssetId: null,
        hangerAnchorX: 0.5,
        hangerAnchorY: 0.14,
        inStockSizes: [SizeCode.M],
        skus: [],
      },
    ],
  };
}

describe('Brand Product Line Vitrine — DoD 4 (In-stock priority & 3D Rack scoping)', () => {
  it('sortBrandLineProductsInStockFirst pushes in-stock designs ahead of out-of-stock designs without mutating input', () => {
    const oosByQty = makeProduct({
      id: 'p-oos-1',
      slug: 'dam-het-hang-1',
      name: 'Đầm Hết Hàng 1',
      availableQty: 0,
      inStock: false,
      stockStatusSummary: StockStatusSummary.OUT_OF_STOCK,
    });
    const inStockA = makeProduct({
      id: 'p-in-1',
      slug: 'ao-lua-con-hang-1',
      name: 'Áo Lụa Còn Hàng 1',
      availableQty: 12,
      inStock: true,
    });
    const oosByFlag = makeProduct({
      id: 'p-oos-2',
      slug: 'quan-het-hang-2',
      name: 'Quần Hết Hàng 2',
      inStock: false,
      stockStatusSummary: StockStatusSummary.OUT_OF_STOCK,
    });
    const inStockB = makeProduct({
      id: 'p-in-2',
      slug: 'blazer-linen-con-hang-2',
      name: 'Blazer Linen Còn Hàng 2',
      availableQty: 5,
      inStock: true,
    });

    const input = [oosByQty, inStockA, oosByFlag, inStockB];
    const sorted = sortBrandLineProductsInStockFirst(input);

    // Input array must remain untouched
    assert.deepEqual(
      input.map((p) => p.id),
      ['p-oos-1', 'p-in-1', 'p-oos-2', 'p-in-2'],
    );
    // In-stock designs first (preserving relative order), out-of-stock last
    assert.deepEqual(
      sorted.map((p) => p.id),
      ['p-in-1', 'p-in-2', 'p-oos-1', 'p-oos-2'],
    );
  });

  it('buildLineRackItems retains strictly designs belonging to this product line and drops out-of-line rack items', () => {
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

    const inLineA = makeProduct({
      id: 'prod-line-a',
      slug: 'ao-lua-line-a',
      name: 'Áo Lụa Line A',
      productLineId: DEFAULT_SILK_LINEN_LINE_ID,
      productLineSlug: DEFAULT_SILK_LINEN_LINE_SLUG,
      availableQty: 8,
    });
    const inLineB = makeProduct({
      id: 'prod-line-b',
      slug: 'blazer-linen-line-b',
      name: 'Blazer Linen Line B',
      productLineId: DEFAULT_SILK_LINEN_LINE_ID,
      productLineSlug: DEFAULT_SILK_LINEN_LINE_SLUG,
      availableQty: 4,
    });
    const foreignProduct = makeProduct({
      id: 'prod-other-line',
      slug: 'dam-da-tiec-ngoai-dong',
      name: 'Đầm Dạ Tiệc Ngoài Dòng',
      productLineId: '82000000-0000-4000-8000-000000000099',
      productLineSlug: 'da-tiec-lua-satin-tweed',
      availableQty: 10,
    });

    const rackItems = buildLineRackItems({
      line,
      products: [inLineA, inLineB, foreignProduct],
      rackItems: [
        makeRackItem('prod-other-line', 'dam-da-tiec-ngoai-dong'),
        makeRackItem('prod-stranger-999', 'san-pham-la'),
        makeRackItem('prod-line-a', 'ao-lua-line-a'),
      ],
    });

    assert.deepEqual(
      rackItems.map((item) => item.productId),
      ['prod-line-a', 'prod-line-b'],
    );
    assert.equal(
      rackItems.some((item) => item.productId === 'prod-other-line'),
      false,
    );
    assert.equal(
      rackItems.some((item) => item.productId === 'prod-stranger-999'),
      false,
    );
  });
});

describe('Brand Product Line Auth Gate & Full-Line Try-On — DoD 5', () => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  let mockEventTarget: EventTarget;
  let mockLocalStorage: MemoryStorage;
  let mockSessionStorage: MemoryStorage;
  let assignedUrls: string[];

  beforeEach(() => {
    mockEventTarget = new EventTarget();
    mockLocalStorage = new MemoryStorage();
    mockSessionStorage = new MemoryStorage();
    assignedUrls = [];

    const mockWindow = {
      localStorage: mockLocalStorage,
      sessionStorage: mockSessionStorage,
      location: {
        pathname: `/thuong-hieu/${DEFAULT_ATELIER_BRAND_SLUG}/${DEFAULT_SILK_LINEN_LINE_SLUG}`,
        search: '',
        protocol: 'http:',
        assign: (url: string) => {
          assignedUrls.push(url);
        },
      },
      addEventListener: mockEventTarget.addEventListener.bind(mockEventTarget),
      removeEventListener:
        mockEventTarget.removeEventListener.bind(mockEventTarget),
      dispatchEvent: mockEventTarget.dispatchEvent.bind(mockEventTarget),
    };

    (globalThis as { window?: unknown }).window = mockWindow;
    setStoredSession(null);
  });

  afterEach(() => {
    setStoredSession(null);
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  });

  it('allows unauthenticated visitors to browse /thuong-hieu/* freely (not a protected service route)', () => {
    assert.equal(
      isProtectedServicePath(
        '/thuong-hieu/tryvibe-atelier/lua-to-tam-linen-huu-co',
      ),
      false,
    );
    assert.equal(isProtectedServicePath('/thuong-hieu/tryvibe-atelier'), false);
    assert.equal(isProtectedServicePath('/thu-do-ai'), true);
  });

  it('describePendingIntentForGate emits the exact Vietnamese full-line Try-On message', () => {
    const described = describePendingIntentForGate({
      type: 'OPEN_TRYON',
      productLineId: DEFAULT_SILK_LINEN_LINE_ID,
      productLineSlug: DEFAULT_SILK_LINEN_LINE_SLUG,
      brandSlug: DEFAULT_ATELIER_BRAND_SLUG,
      productLineName: 'Lụa Tơ Tằm & Linen Hữu Cơ',
      lineProductIds: ['p-1', 'p-2'],
      mode: 'MODAL',
      returnPath: `/thuong-hieu/${DEFAULT_ATELIER_BRAND_SLUG}/${DEFAULT_SILK_LINEN_LINE_SLUG}`,
      createdAt: Date.now(),
    });

    assert.equal(
      described.description,
      'Đăng nhập thành viên TryVibe để mở Phòng Thử Đồ AI với trọn bộ thiết kế Lụa Tơ Tằm & Linen Hữu Cơ',
    );
    assert.equal(
      described.headline,
      'Đăng nhập để ướm thử Lụa Tơ Tằm & Linen Hữu Cơ',
    );
    assert.equal(described.actionBadge, 'Phòng Thử Đồ AI · Trọn dòng');
  });

  it('openProductLineTryOn persists tv_pending_intent_v1 and opens AuthGate for guests, then opens VirtualTryOnModal with lineContext after sign-in', () => {
    const lineContext: TryOnLineContext = {
      productLineId: DEFAULT_SILK_LINEN_LINE_ID,
      productLineSlug: DEFAULT_SILK_LINEN_LINE_SLUG,
      brandSlug: DEFAULT_ATELIER_BRAND_SLUG,
      productLineName: 'Lụa Tơ Tằm & Linen Hữu Cơ',
      lineProductIds: ['prod-1', 'prod-2', 'prod-3'],
    };

    const gateEvents: AuthGateOpenRequestDetail[] = [];
    const onGate = (event: Event) => {
      gateEvents.push(
        (event as CustomEvent<AuthGateOpenRequestDetail>).detail,
      );
    };
    mockEventTarget.addEventListener(AUTH_GATE_OPEN_EVENT, onGate);

    const tryOnEvents: OpenTryOnOptions[] = [];
    const offTryOn = onOpenVirtualTryOn((opts) => {
      tryOnEvents.push(opts);
    });

    // 1. Guest clicks "Mặc thử trọn dòng bằng AI" -> MUST save tv_pending_intent_v1 & trigger Auth Gate
    openProductLineTryOn({
      lineContext,
      initialGarment: {
        productId: 'prod-1',
        variantId: 'var-1',
        skuId: 'sku-1',
        slug: 'ao-so-mi-lua-to-tam-tam-xuan',
        productName: 'Áo Sơ Mi Lụa Tơ Tằm TryVibe',
        imageUrl: 'https://cdn.example.com/flat.webp',
      },
      mode: 'MODAL',
    });

    assert.equal(tryOnEvents.length, 0);
    assert.equal(gateEvents.length, 1);
    assert.equal(gateEvents[0]?.reason, 'SERVICE_ACTION');

    const rawStored = mockSessionStorage.getItem(PENDING_INTENT_STORAGE_KEY);
    assert.ok(rawStored, 'tv_pending_intent_v1 must be saved in sessionStorage');

    const parsedIntent = readPendingServiceIntent(Date.now());
    assert.ok(parsedIntent);
    assert.equal(parsedIntent.type, 'OPEN_TRYON');
    if (parsedIntent.type === 'OPEN_TRYON') {
      assert.equal(parsedIntent.productLineId, DEFAULT_SILK_LINEN_LINE_ID);
      assert.equal(parsedIntent.productLineName, 'Lụa Tơ Tằm & Linen Hữu Cơ');
      assert.deepEqual(parsedIntent.lineProductIds, [
        'prod-1',
        'prod-2',
        'prod-3',
      ]);
      assert.equal(parsedIntent.productId, 'prod-1');
    }

    // 2. Authenticated member clicks "Mặc thử trọn dòng bằng AI" -> opens VirtualTryOnModal with lineContext
    setStoredSession({
      accessToken: 'jwt-member-token-123456',
      csrfToken: 'csrf-token',
      user: null,
    });

    openProductLineTryOn({
      lineContext,
      initialGarment: {
        productId: 'prod-1',
        variantId: 'var-1',
        skuId: 'sku-1',
        slug: 'ao-so-mi-lua-to-tam-tam-xuan',
        productName: 'Áo Sơ Mi Lụa Tơ Tằm TryVibe',
        imageUrl: 'https://cdn.example.com/flat.webp',
      },
      mode: 'MODAL',
    });

    assert.equal(tryOnEvents.length, 1);
    assert.equal(tryOnEvents[0]?.mode, TryOnMode.SINGLE);
    assert.deepEqual(tryOnEvents[0]?.lineContext, lineContext);
    assert.equal(tryOnEvents[0]?.upper?.productId, 'prod-1');

    // 3. Authenticated member opening PAGE mode navigates to /thu-do-ai?dong=<slug>
    openProductLineTryOn({
      lineContext,
      mode: 'PAGE',
    });
    assert.deepEqual(assignedUrls, [
      `/thu-do-ai?dong=${encodeURIComponent(DEFAULT_SILK_LINEN_LINE_SLUG)}`,
    ]);

    offTryOn();
    mockEventTarget.removeEventListener(AUTH_GATE_OPEN_EVENT, onGate);
  });
});
