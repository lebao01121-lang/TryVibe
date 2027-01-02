import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ChannelShortlinkTargetChannel,
  InStoreReservationStatus,
  O2OInteractionChannel,
} from '@atelier/contracts';
import { STANDARD_TABLE_PAGE_SIZE_OPTIONS } from '@/hooks/usePagination';
import {
  buildUpsertChannelListingPayload,
  normalizeChannelListingRow,
  normalizeShortlinkStatsResponse,
} from '@/components/tabs/catalog/ChannelListingsModalPanel';
import {
  buildUpsertShowroomGeoPayload,
  normalizeInStoreReservationRow,
  normalizeShowroomGeoRow,
} from '@/components/tabs/inventory/ShowroomGeoManagerPanel';

const SPEC_DIR = dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = resolve(SPEC_DIR, '..');

function readAdminSrc(relPath: string): string {
  return readFileSync(resolve(SRC_ROOT, relPath), 'utf8');
}

const SURVIVING_V10_PANEL_FILES = [
  'components/tabs/catalog/ChannelListingsModalPanel.tsx',
  'components/tabs/inventory/ShowroomGeoManagerPanel.tsx',
] as const;

describe('Phase 5D / Phase A — Admin Portal O2O v10 Channel Listings & Showroom Geo Panels', () => {
  it('verifies surviving O2O v10 panels enforce mandatory pagination/table rules and pruned O2O sandbox panels are removed', () => {
    assert.deepEqual([...STANDARD_TABLE_PAGE_SIZE_OPTIONS], [10, 20, 50, 100]);

    for (const relPath of SURVIVING_V10_PANEL_FILES) {
      const absPath = resolve(SRC_ROOT, relPath);
      assert.equal(existsSync(absPath), true, `Missing panel file: ${relPath}`);
      const src = readAdminSrc(relPath);

      assert.ok(src.includes('usePagination'), `${relPath} must use usePagination hook`);
      assert.ok(src.includes('<PaginationBar'), `${relPath} must render PaginationBar`);
      assert.ok(
        src.includes('STANDARD_TABLE_PAGE_SIZE_OPTIONS'),
        `${relPath} must pass STANDARD_TABLE_PAGE_SIZE_OPTIONS ([10, 20, 50, 100])`,
      );
      assert.ok(src.includes('defaultPageSize: 10'), `${relPath} must default page size to 10`);
      assert.ok(src.includes('resetDeps:'), `${relPath} must pass resetDeps to usePagination`);
      assert.match(src, /set[A-Za-z]+Page\(1\)/, `${relPath} must reset server page = 1`);
      assert.match(src, /Math\.min\(/, `${relPath} must clamp page <= totalPages safely`);

      const tableCount = (src.match(/<table\b/g) ?? []).length;
      const wrapperCount = (src.match(/overflow-x-auto w-full/g) ?? []).length;
      assert.ok(tableCount >= 1, `${relPath} must render at least one <table>`);
      assert.ok(
        wrapperCount >= tableCount,
        `${relPath} must wrap 100% of <table> elements in overflow-x-auto w-full`,
      );

      assert.ok(src.includes('whitespace-nowrap tabular-nums'));
      assert.match(src, /max-w-\[\d+px\] truncate/);
      assert.ok(src.includes('title={'));
      assert.ok(src.includes('whitespace-nowrap shrink-0 flex items-center'));

      for (const forbidden of [
        'qwen3.5:4b',
        'qwen2.5',
        'TryVibe Atelier',
        'TRYVIBE ATELIER',
        '.env',
        'NO_GROUNDED_EVIDENCE',
        'ai_muted = true',
        'limit=200',
        'limit=250',
        'limit=1000',
        'wacVnd',
        'cogsVnd',
        'costPrice',
      ]) {
        assert.equal(src.includes(forbidden), false, `${relPath} must NOT contain "${forbidden}"`);
      }
      assert.doesNotMatch(src, /Math\.random\s*\(/);
    }

    const catalogTab = readAdminSrc('components/tabs/CatalogMatrixTab.tsx');
    assert.ok(catalogTab.includes('ChannelListingsModalPanel'));
    assert.ok(catalogTab.includes('data-testid="catalog-subtab-channel-listings"'));

    const inventoryTab = readAdminSrc('components/tabs/InventoryLedgerTab.tsx');
    assert.ok(inventoryTab.includes('ShowroomGeoManagerPanel'));
    assert.ok(inventoryTab.includes('data-testid="inventory-subtab-showrooms-o2o"'));

    const ragTab = readAdminSrc('components/tabs/RagKnowledgeBaseTab.tsx');
    assert.equal(ragTab.includes('ShadowLearningReviewPanel'), false);

    const chatbotTab = readAdminSrc('components/tabs/ChatbotSessionsTab.tsx');
    assert.equal(chatbotTab.includes('OmnichannelO2OOrderCardPreviewPanel'), false);

    const listingsSrc = readAdminSrc(SURVIVING_V10_PANEL_FILES[0]);
    assert.ok(listingsSrc.includes('/bff/v1/admin/o2o/channel-listings'));
    assert.ok(listingsSrc.includes('/bff/v1/admin/o2o/channel-listings/shortlinks/stats'));

    const showroomsSrc = readAdminSrc(SURVIVING_V10_PANEL_FILES[1]);
    assert.ok(showroomsSrc.includes('/bff/v1/admin/o2o/showrooms'));
    assert.ok(showroomsSrc.includes('data-testid="jump-to-oms-o2o-reservations-btn"'));

    const ordersTabSrc = readAdminSrc('components/tabs/OrdersRmaTab.tsx');
    assert.ok(ordersTabSrc.includes('/bff/v1/admin/o2o/reservations'));
    assert.ok(ordersTabSrc.includes('/complete-pos'));
    assert.ok(ordersTabSrc.includes('/release'));
  });

  it('validates ChannelListingsModalPanel anti-Open-Redirect upsert payloads and shortlink analytics normalizers', () => {
    const missingProd = buildUpsertChannelListingPayload({
      productId: '  ',
      variantId: '',
      skuId: '',
      storefrontUrl: '/san-pham/ao-blazer',
      shopeeUrl: '',
      lazadaUrl: '',
      tiktokShopProductId: '',
      isActive: true,
    });
    assert.equal(missingProd.ok, false);

    const evilShopee = buildUpsertChannelListingPayload({
      productId: 'prod-001',
      variantId: '',
      skuId: '',
      storefrontUrl: '/san-pham/ao-blazer',
      shopeeUrl: 'https://evil-phishing.example.com/shopee',
      lazadaUrl: '',
      tiktokShopProductId: '',
      isActive: true,
    });
    assert.equal(evilShopee.ok, false);

    const validListing = buildUpsertChannelListingPayload({
      productId: 'prod-001',
      variantId: 'var-001',
      skuId: 'sku-001',
      storefrontUrl: '/san-pham/ao-blazer-linen-dang-suong',
      shopeeUrl: 'https://shopee.vn/product/12345/67890',
      lazadaUrl: 'https://www.lazada.vn/products/ao-blazer-i999.html',
      tiktokShopProductId: '1729485192048192',
      isActive: true,
    });
    assert.equal(validListing.ok, true);
    if (validListing.ok) {
      assert.equal(validListing.payload.tiktokShopProductId, '1729485192048192');
      assert.equal(validListing.payload.shopeeUrl, 'https://shopee.vn/product/12345/67890');
    }

    const row = normalizeChannelListingRow({
      id: 'lst-1',
      product_id: 'prod-001',
      sku_code: 'BLZ-LINEN-SUONG-M',
      product_name: 'Áo Blazer Linen Dáng Suông',
      storefront_url: '/san-pham/ao-blazer-linen-dang-suong',
      shopee_url: 'https://shopee.vn/product/123/456',
      tiktok_shop_product_id: '1729485192048192',
      is_active: true,
      available_qty: 9,
      created_at: '2026-12-24T00:00:00.000Z',
      updated_at: '2026-12-24T01:00:00.000Z',
    });
    assert.ok(row);
    assert.equal(row.skuCode, 'BLZ-LINEN-SUONG-M');
    assert.equal(row.availableQty, 9);

    const stats = normalizeShortlinkStatsResponse({
      totalShortlinks: 2,
      totalClicks: 47,
      clicksBySourceChannel: { ZALO_OA: 30, WEB_STOREFRONT: 17 },
      clicksByTargetChannel: { SHOPEE: 25, STOREFRONT: 22 },
      items: [
        {
          code: 'tvBLZ99',
          product_id: 'prod-001',
          target_channel: ChannelShortlinkTargetChannel.SHOPEE,
          target_url: 'https://shopee.vn/product/123/456',
          source_channel: O2OInteractionChannel.ZALO_OA,
          click_count: 25,
          created_at: '2026-12-24T00:00:00.000Z',
        },
      ],
      total: 2,
      page: 1,
      limit: 10,
      totalPages: 1,
    });
    assert.equal(stats.summary.totalShortlinks, 2);
    assert.equal(stats.summary.totalClicks, 47);
    assert.equal(stats.items.length, 1);
    assert.equal(stats.items[0]?.shortUrl, '/go/tvBLZ99');
  });

  it('validates ShowroomGeoManagerPanel geo coordinates validation and 0-VND reservation normalization', () => {
    const partialCoords = buildUpsertShowroomGeoPayload({
      warehouseId: 'wh-1',
      warehouseCode: 'HCM_Q1_SR',
      warehouseName: 'Showroom Quận 1',
      isPublicShowroom: true,
      provinceCity: 'TP. Hồ Chí Minh',
      districtName: 'Quận 1',
      streetAddress: '68 Đồng Khởi',
      googleMapsUrl: 'https://maps.google.com/?q=10.7769,106.7009',
      latitude: '10.7769',
      longitude: '',
      openingHoursVi: '09:00 – 21:30 hằng ngày',
      hotline: '',
    });
    assert.equal(partialCoords.ok, false);

    const validGeo = buildUpsertShowroomGeoPayload({
      warehouseId: 'wh-1',
      warehouseCode: 'HCM_Q1_SR',
      warehouseName: 'Showroom Quận 1',
      isPublicShowroom: true,
      provinceCity: 'TP. Hồ Chí Minh',
      districtName: 'Quận 1',
      streetAddress: '68 Đồng Khởi, Quận 1',
      googleMapsUrl: 'https://maps.google.com/?q=10.7769,106.7009',
      latitude: '10.7769',
      longitude: '106.7009',
      openingHoursVi: '09:00 – 21:30 hằng ngày',
      hotline: '028 3822 8899',
    });
    assert.equal(validGeo.ok, true);
    if (validGeo.ok) {
      assert.equal(validGeo.payload.latitude, 10.7769);
      assert.equal(validGeo.payload.longitude, 106.7009);
    }

    const showroom = normalizeShowroomGeoRow({
      warehouse_id: 'wh-1',
      warehouse_code: 'HCM_Q1_SR',
      warehouse_name: 'Showroom Quận 1',
      is_public_showroom: true,
      province_city: 'TP. Hồ Chí Minh',
      district_name: 'Quận 1',
      latitude: 10.7769,
      longitude: 106.7009,
    });
    assert.ok(showroom);
    assert.equal(showroom.isPublicShowroom, true);

    const rsv = normalizeInStoreReservationRow({
      order_id: 'ord-rsv-1',
      order_code: 'ORD-RSV-261224-001',
      reservation_status: InStoreReservationStatus.HOLDING,
      reservation_channel: O2OInteractionChannel.ZALO_OA,
      pickup_warehouse_code: 'HCM_Q1_SR',
      pickup_warehouse_name: 'Showroom Quận 1',
      customer_name: 'Trần Minh Anh',
      masked_customer_phone: '090***8899',
      estimated_total_vnd: 1_290_000,
      reservation_expires_at: '2026-12-25T14:00:00.000Z',
      items: [
        {
          sku_id: 'sku-1',
          sku_code: 'BLZ-LINEN-KEM-M',
          product_id: 'prod-1',
          product_name: 'Áo Blazer Linen Kem',
          color_name: 'Kem',
          size_code: 'M',
          qty: 1,
          unit_price_vnd: 1_290_000,
        },
      ],
    });
    assert.ok(rsv);
    assert.equal(rsv.depositRequiredVnd, 0);
    assert.equal(rsv.reservationStatus, InStoreReservationStatus.HOLDING);
  });
});
