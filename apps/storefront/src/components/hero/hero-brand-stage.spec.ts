import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  BrandType,
  CopyrightReadinessStatus,
  DEFAULT_ATELIER_BRAND_ID,
  DEFAULT_ATELIER_BRAND_SLUG,
  DEFAULT_SILK_LINEN_LINE_ID,
  DEFAULT_SILK_LINEN_LINE_SLUG,
  HeroStageTrackEventSchema,
  HeroStageTrackEventType,
  PENDING_INTENT_STORAGE_KEY,
  PromotedBrandLineDtoSchema,
  TryOnGarmentCategory,
  TryOnMode,
  type PromotedBrandLineDto,
  type PromotedBrandLineItem,
} from '@atelier/contracts';
import { setStoredSession } from '../../lib/api-client';
import {
  AUTH_GATE_OPEN_EVENT,
  readPendingServiceIntent,
  type AuthGateOpenRequestDetail,
} from '../../lib/auth-gate';
import {
  onOpenVirtualTryOn,
  openProductLineTryOn,
  type OpenTryOnOptions,
} from '../../lib/storefront-actions';
import {
  HERO_STAGE_TRACK_ENDPOINT,
  buildHeroLineTryOnParams,
  buildHeroUtmUrl,
  extractHeroLineTryOnIds,
  findActiveVideoCueItem,
  resolvePromotedBrandLineCounts,
  sortPromotedLineItems,
  trackHeroStageEvent,
} from './hero-cue-utils';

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

function makeSamplePromotedBrandLine(): PromotedBrandLineDto {
  const raw = {
    brandId: DEFAULT_ATELIER_BRAND_ID,
    brandSlug: DEFAULT_ATELIER_BRAND_SLUG,
    brandName: 'TryVibe Atelier',
    brandLogoUrl: 'https://cdn.atelier.local/brands/tryvibe-atelier.svg',
    brandType: BrandType.IN_HOUSE_ATELIER,
    originCountry: 'Việt Nam',
    productLineId: DEFAULT_SILK_LINEN_LINE_ID,
    productLineCode: 'TVA-SILK-LINEN',
    productLineSlug: DEFAULT_SILK_LINEN_LINE_SLUG,
    productLineNameVi: 'Lụa Tơ Tằm & Linen Hữu Cơ',
    taglineVi: 'Chạm nhẹ làn da, thanh thoát từng chuyển động',
    signatureMaterial: '100% Lụa Tơ Tằm Bảo Lộc 19 Momme & Linen Hữu Cơ Bỉ',
    enable3dRack: true,
    canonicalUrl: `/thuong-hieu/${DEFAULT_ATELIER_BRAND_SLUG}/${DEFAULT_SILK_LINEN_LINE_SLUG}`,
    copyrightStatus: CopyrightReadinessStatus.IN_HOUSE_EXEMPT,
    copyrightVerified: true,
    copyrightBadgeLabelVi: 'Chính hãng TryVibe Atelier',
    publishedCount: 6,
    inStockCount: 5,
    tryonEnabledCount: 4,
    lineProductIds: [
      'prod-silk-shirt',
      'prod-linen-blazer',
      'prod-linen-culottes',
      'prod-silk-dress',
      'prod-silk-scarf-no-vton',
    ],
    items: [
      {
        productId: 'prod-linen-culottes',
        slug: 'quan-culottes-linen-huu-co',
        name: 'Quần Culottes Linen Hữu Cơ',
        minPriceVnd: 1_950_000,
        salePriceVnd: 1_950_000,
        flashPriceVnd: 1_590_000,
        isFlashSale: true,
        primaryImageUrl: 'https://cdn.atelier.local/lookbook/culottes.webp',
        tryonFlatAssetUrl: 'https://cdn.atelier.local/flat/culottes.png',
        colorSwatches: [
          { variantId: 'var-cul-be', colorName: 'Be Cát', colorHex: '#D8C5A8' },
          { variantId: 'var-cul-nau', colorName: 'Nâu Cacao', colorHex: '#6F4E37' },
        ],
        availableQty: 9,
        inStock: true,
        inStockSizes: ['S', 'M', 'L'],
        defaultSkuId: 'sku-cul-m',
        defaultVariantId: 'var-cul-be',
        isTryonEnabled: true,
        tryonGarmentCategory: TryOnGarmentCategory.LOWER,
        sortOrder: 2,
        cueStartSec: 16,
        cueEndSec: 24,
        highlightNoteVi: 'Cảnh dạo phố hoàng hôn',
      },
      {
        productId: 'prod-silk-shirt',
        slug: 'ao-so-mi-lua-to-tam-tam-xuan',
        name: 'Áo Sơ Mi Lụa Tơ Tằm Tâm Xuân',
        minPriceVnd: 2_450_000,
        salePriceVnd: 2_450_000,
        flashPriceVnd: null,
        isFlashSale: false,
        primaryImageUrl: 'https://cdn.atelier.local/lookbook/silk-shirt.webp',
        tryonFlatAssetUrl: 'https://cdn.atelier.local/flat/silk-shirt.png',
        colorSwatches: [
          { variantId: 'var-sh-kem', colorName: 'Kem Ngà', colorHex: '#F3E9D7' },
        ],
        availableQty: 14,
        inStock: true,
        inStockSizes: ['XS', 'S', 'M', 'L'],
        defaultSkuId: 'sku-sh-m',
        defaultVariantId: 'var-sh-kem',
        isTryonEnabled: true,
        tryonGarmentCategory: TryOnGarmentCategory.UPPER,
        sortOrder: 0,
        cueStartSec: 0,
        cueEndSec: 7.5,
        highlightNoteVi: 'Cảnh mở đầu ánh nắng sớm',
      },
      {
        productId: 'prod-linen-blazer',
        slug: 'ao-blazer-linen-dang-suong',
        name: 'Áo Blazer Linen Dáng Suông',
        minPriceVnd: 3_650_000,
        salePriceVnd: 3_290_000,
        flashPriceVnd: null,
        isFlashSale: false,
        primaryImageUrl: 'https://cdn.atelier.local/lookbook/blazer.webp',
        tryonFlatAssetUrl: 'https://cdn.atelier.local/flat/blazer.png',
        colorSwatches: [
          { variantId: 'var-bl-kem', colorName: 'Kem Sữa', colorHex: '#EFE7DA' },
          { variantId: 'var-bl-reu', colorName: 'Xanh Rêu', colorHex: '#4F5D46' },
        ],
        availableQty: 6,
        inStock: true,
        inStockSizes: ['S', 'M'],
        defaultSkuId: 'sku-bl-s',
        defaultVariantId: 'var-bl-kem',
        isTryonEnabled: true,
        tryonGarmentCategory: TryOnGarmentCategory.UPPER,
        sortOrder: 1,
        cueStartSec: 8,
        cueEndSec: 15.5,
        highlightNoteVi: 'Phom vai đứng thủ công',
      },
      {
        productId: 'prod-silk-scarf-no-vton',
        slug: 'khan-choang-lua-to-tam',
        name: 'Khăn Choàng Lụa Tơ Tằm',
        minPriceVnd: 950_000,
        primaryImageUrl: 'https://cdn.atelier.local/lookbook/scarf.webp',
        colorSwatches: [
          { variantId: 'var-sc-vang', colorName: 'Vàng Mật Ong', colorHex: '#C9A24B' },
        ],
        availableQty: 0,
        inStock: false,
        inStockSizes: [],
        isTryonEnabled: false,
        tryonGarmentCategory: null,
        sortOrder: 3,
        cueStartSec: null,
        cueEndSec: null,
        highlightNoteVi: null,
      },
    ],
  };

  return PromotedBrandLineDtoSchema.parse(raw);
}

describe('Hero Brand Stage & Shoppable Filmstrip — DoD 3', () => {
  describe('findActiveVideoCueItem', () => {
    it('switches accurately across designs by [cueStartSec, cueEndSec] and returns null outside ranges', () => {
      const promoted = makeSamplePromotedBrandLine();
      const inputSnapshot = promoted.items.map((item) => item.productId);

      // Start & end boundary of first design (sortOrder=0: 0..7.5)
      assert.equal(
        findActiveVideoCueItem(promoted.items, 0)?.productId,
        'prod-silk-shirt',
      );
      assert.equal(
        findActiveVideoCueItem(promoted.items, 4.25)?.productId,
        'prod-silk-shirt',
      );
      assert.equal(
        findActiveVideoCueItem(promoted.items, 7.5)?.productId,
        'prod-silk-shirt',
      );

      // Gap between 7.5 and 8 -> null
      assert.equal(findActiveVideoCueItem(promoted.items, 7.75), null);

      // Second design (sortOrder=1: 8..15.5)
      assert.equal(
        findActiveVideoCueItem(promoted.items, 8)?.productId,
        'prod-linen-blazer',
      );
      assert.equal(
        findActiveVideoCueItem(promoted.items, 12.1)?.productId,
        'prod-linen-blazer',
      );
      assert.equal(
        findActiveVideoCueItem(promoted.items, 15.5)?.productId,
        'prod-linen-blazer',
      );

      // Gap between 15.5 and 16 -> null
      assert.equal(findActiveVideoCueItem(promoted.items, 15.8), null);

      // Third design (sortOrder=2: 16..24)
      assert.equal(
        findActiveVideoCueItem(promoted.items, 16)?.productId,
        'prod-linen-culottes',
      );
      assert.equal(
        findActiveVideoCueItem(promoted.items, 24)?.productId,
        'prod-linen-culottes',
      );

      // Past last cue, negative, and NaN -> null
      assert.equal(findActiveVideoCueItem(promoted.items, 24.01), null);
      assert.equal(findActiveVideoCueItem(promoted.items, -1), null);
      assert.equal(findActiveVideoCueItem(promoted.items, Number.NaN), null);

      // Input array must never be mutated
      assert.deepEqual(
        promoted.items.map((item) => item.productId),
        inputSnapshot,
      );
    });

    it('breaks overlapping cue ties by sortOrder ascending', () => {
      const items: PromotedBrandLineItem[] = [
        {
          productId: 'prod-late-sort',
          slug: 'mau-sau',
          name: 'Mẫu Sau',
          minPriceVnd: 1_500_000,
          primaryImageUrl: null,
          colorSwatches: [],
          availableQty: 3,
          inStock: true,
          inStockSizes: ['M'],
          isTryonEnabled: true,
          sortOrder: 5,
          cueStartSec: 2,
          cueEndSec: 10,
        },
        {
          productId: 'prod-early-sort',
          slug: 'mau-truoc',
          name: 'Mẫu Trước',
          minPriceVnd: 2_000_000,
          primaryImageUrl: null,
          colorSwatches: [],
          availableQty: 4,
          inStock: true,
          inStockSizes: ['S'],
          isTryonEnabled: true,
          sortOrder: 1,
          cueStartSec: 4,
          cueEndSec: 9,
        },
      ];

      assert.equal(findActiveVideoCueItem(items, 3)?.productId, 'prod-late-sort');
      assert.equal(findActiveVideoCueItem(items, 6)?.productId, 'prod-early-sort');
      assert.equal(findActiveVideoCueItem(items, 9.5)?.productId, 'prod-late-sort');
    });
  });

  describe('buildHeroUtmUrl', () => {
    it('appends canonical home_hero UTM params while preserving existing query string and hash', () => {
      const canonical = buildHeroUtmUrl(
        `/thuong-hieu/${DEFAULT_ATELIER_BRAND_SLUG}/${DEFAULT_SILK_LINEN_LINE_SLUG}`,
        {
          slotId: 'hero-slot-001',
          lineSlug: DEFAULT_SILK_LINEN_LINE_SLUG,
        },
      );
      const parsedCanonical = new URL(canonical, 'http://tryvibe.local');
      assert.equal(
        parsedCanonical.pathname,
        `/thuong-hieu/${DEFAULT_ATELIER_BRAND_SLUG}/${DEFAULT_SILK_LINEN_LINE_SLUG}`,
      );
      assert.equal(parsedCanonical.searchParams.get('utm_source'), 'home_hero');
      assert.equal(parsedCanonical.searchParams.get('utm_medium'), 'stage_video');
      assert.equal(parsedCanonical.searchParams.get('hero_slot'), 'hero-slot-001');
      assert.equal(
        parsedCanonical.searchParams.get('line'),
        DEFAULT_SILK_LINEN_LINE_SLUG,
      );
      assert.equal(canonical.startsWith('/thuong-hieu/'), true);

      const withExistingQuery = buildHeroUtmUrl(
        '/san-pham/ao-so-mi-lua-to-tam-tam-xuan?mau=kem-nga&size=M#gallery',
        {
          slotId: 'hero-slot-002',
          lineSlug: DEFAULT_SILK_LINEN_LINE_SLUG,
        },
      );
      const parsedExisting = new URL(withExistingQuery, 'http://tryvibe.local');
      assert.equal(parsedExisting.searchParams.get('mau'), 'kem-nga');
      assert.equal(parsedExisting.searchParams.get('size'), 'M');
      assert.equal(parsedExisting.searchParams.get('utm_source'), 'home_hero');
      assert.equal(parsedExisting.searchParams.get('utm_medium'), 'stage_video');
      assert.equal(parsedExisting.searchParams.get('hero_slot'), 'hero-slot-002');
      assert.equal(
        parsedExisting.searchParams.get('line'),
        DEFAULT_SILK_LINEN_LINE_SLUG,
      );
      assert.equal(parsedExisting.hash, '#gallery');
    });

    it('preserves absolute URLs and safely omits null/empty slotId or lineSlug', () => {
      const url = buildHeroUtmUrl('https://tryvibe.vn/bo-suu-tap?page=2', {
        slotId: null,
        lineSlug: '   ',
      });
      const parsed = new URL(url);
      assert.equal(parsed.origin, 'https://tryvibe.vn');
      assert.equal(parsed.searchParams.get('page'), '2');
      assert.equal(parsed.searchParams.get('utm_source'), 'home_hero');
      assert.equal(parsed.searchParams.get('utm_medium'), 'stage_video');
      assert.equal(parsed.searchParams.has('hero_slot'), false);
      assert.equal(parsed.searchParams.has('line'), false);
    });
  });

  describe('trackHeroStageEvent', () => {
    it('posts keepalive JSON beacon to /bff/v1/storefront/home-stage/track and swallows network failures', async () => {
      const captured: Array<{ url: string; init?: RequestInit }> = [];
      const okFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        captured.push({ url: String(input), init });
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }) as typeof fetch;

      const sent = await trackHeroStageEvent(
        {
          slotId: 'hero-slot-001',
          eventType: HeroStageTrackEventType.FILMSTRIP_OPEN,
          productLineId: DEFAULT_SILK_LINEN_LINE_ID,
          lineSlug: DEFAULT_SILK_LINEN_LINE_SLUG,
        },
        okFetch,
      );

      assert.equal(sent, true);
      assert.equal(captured.length, 1);
      assert.equal(captured[0]?.url, HERO_STAGE_TRACK_ENDPOINT);
      assert.equal(captured[0]?.init?.method, 'POST');
      assert.equal(captured[0]?.init?.keepalive, true);
      assert.equal(captured[0]?.init?.credentials, 'include');

      const parsedBody = HeroStageTrackEventSchema.parse(
        JSON.parse(String(captured[0]?.init?.body)),
      );
      assert.equal(parsedBody.slotId, 'hero-slot-001');
      assert.equal(parsedBody.eventType, HeroStageTrackEventType.FILMSTRIP_OPEN);
      assert.equal(parsedBody.productLineId, DEFAULT_SILK_LINEN_LINE_ID);

      // Network error must be caught silently without throwing
      const failingFetch = (async () => {
        throw new Error('offline');
      }) as unknown as typeof fetch;
      const failedResult = await trackHeroStageEvent(
        {
          slotId: 'hero-slot-001',
          eventType: HeroStageTrackEventType.IMPRESSION,
        },
        failingFetch,
      );
      assert.equal(failedResult, false);
    });
  });

  describe('promotedBrandLine filmstrip structure & openProductLineTryOn integration', () => {
    const originalWindow = (globalThis as { window?: unknown }).window;
    let mockEventTarget: EventTarget;
    let mockLocalStorage: MemoryStorage;
    let mockSessionStorage: MemoryStorage;

    beforeEach(() => {
      mockEventTarget = new EventTarget();
      mockLocalStorage = new MemoryStorage();
      mockSessionStorage = new MemoryStorage();

      const mockWindow = {
        localStorage: mockLocalStorage,
        sessionStorage: mockSessionStorage,
        location: {
          pathname: '/',
          search: '',
          protocol: 'http:',
          assign: () => {},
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

    it('orders filmstrip items by sortOrder, extracts VTON lineProductIds, and hands off to openProductLineTryOn with Auth Gate for guests', () => {
      const promoted = makeSamplePromotedBrandLine();

      const ordered = sortPromotedLineItems(promoted.items);
      assert.deepEqual(
        ordered.map((item) => item.productId),
        [
          'prod-silk-shirt',
          'prod-linen-blazer',
          'prod-linen-culottes',
          'prod-silk-scarf-no-vton',
        ],
      );

      const counts = resolvePromotedBrandLineCounts(promoted);
      assert.equal(counts.totalPublishedDesigns, 6);
      assert.equal(counts.inStockDesigns, 5);
      assert.equal(counts.tryonDesigns, 4);

      // Flash sale item preserved cleanly for filmstrip card rendering
      const flashItem = ordered.find(
        (item) => item.productId === 'prod-linen-culottes',
      );
      assert.equal(flashItem?.isFlashSale, true);
      assert.equal(flashItem?.flashPriceVnd, 1_590_000);
      assert.equal(flashItem?.colorSwatches.length, 2);

      // lineProductIds keeps VTON featured items first in sortOrder + extra line products, excluding known non-VTON items
      const tryonIds = extractHeroLineTryOnIds(promoted);
      assert.deepEqual(tryonIds, [
        'prod-silk-shirt',
        'prod-linen-blazer',
        'prod-linen-culottes',
        'prod-silk-dress',
      ]);

      const defaultTryOnParams = buildHeroLineTryOnParams(promoted);
      assert.equal(
        defaultTryOnParams.lineContext.productLineId,
        DEFAULT_SILK_LINEN_LINE_ID,
      );
      assert.equal(
        defaultTryOnParams.lineContext.productLineSlug,
        DEFAULT_SILK_LINEN_LINE_SLUG,
      );
      assert.equal(
        defaultTryOnParams.lineContext.brandSlug,
        DEFAULT_ATELIER_BRAND_SLUG,
      );
      assert.equal(
        defaultTryOnParams.lineContext.productLineName,
        'Lụa Tơ Tằm & Linen Hữu Cơ',
      );
      assert.deepEqual(defaultTryOnParams.lineContext.lineProductIds, tryonIds);
      assert.equal(
        defaultTryOnParams.initialGarment?.productId,
        'prod-silk-shirt',
      );
      assert.equal(defaultTryOnParams.mode, 'MODAL');

      // 1. Guest clicks "Ướm thử dòng này bằng AI" -> routes through Auth Gate and saves pending intent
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

      openProductLineTryOn(defaultTryOnParams);

      assert.equal(tryOnEvents.length, 0);
      assert.equal(gateEvents.length, 1);
      assert.equal(gateEvents[0]?.reason, 'SERVICE_ACTION');
      assert.ok(mockSessionStorage.getItem(PENDING_INTENT_STORAGE_KEY));

      const storedIntent = readPendingServiceIntent(Date.now());
      assert.ok(storedIntent);
      assert.equal(storedIntent.type, 'OPEN_TRYON');
      if (storedIntent.type === 'OPEN_TRYON') {
        assert.equal(storedIntent.productLineId, DEFAULT_SILK_LINEN_LINE_ID);
        assert.deepEqual(storedIntent.lineProductIds, tryonIds);
        assert.equal(storedIntent.productId, 'prod-silk-shirt');
      }

      // 2. Authenticated member selects specific item from Live Cue Card / Filmstrip -> launches modal with lower slot + lineContext
      setStoredSession({
        accessToken: 'jwt-member-hero-test',
        csrfToken: 'csrf-hero-test',
        user: null,
      });

      const specificTryOnParams = buildHeroLineTryOnParams(promoted, flashItem);
      openProductLineTryOn(specificTryOnParams);

      assert.equal(tryOnEvents.length, 1);
      assert.equal(tryOnEvents[0]?.mode, TryOnMode.SINGLE);
      assert.equal(tryOnEvents[0]?.lower?.productId, 'prod-linen-culottes');
      assert.deepEqual(
        tryOnEvents[0]?.lineContext?.lineProductIds,
        tryonIds,
      );

      offTryOn();
      mockEventTarget.removeEventListener(AUTH_GATE_OPEN_EVENT, onGate);
    });
  });
});
