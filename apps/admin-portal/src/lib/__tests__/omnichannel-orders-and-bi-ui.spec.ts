import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { OrderChannel } from '@atelier/contracts';
import {
  CSKH_CREATE_ORDER_FROM_CHAT_EVENT,
  ORDERS_PLATFORM_FILTER_OPTIONS,
  ORDER_CHANNEL_LABELS,
  matchesOrderPlatformFilter,
  resolveChatSourceToOrderChannel,
  resolveOrderChannelBadge,
  sanitizePrefillChatCustomerInfo,
} from '@/components/tabs/orders/order-utils';

const ADMIN_SRC_ROOT = path.resolve(import.meta.dirname, '../..');

function readAdminSrc(relPath: string): string {
  return fs.readFileSync(path.join(ADMIN_SRC_ROOT, relPath), 'utf8');
}

describe('Wave 3B Stage 1.2 Admin UI — 7-Platform Orders Filter & Sync, CSKH Chat-to-Order, and Cross-Filtered Platform × Product BI', () => {
  it('1. maps all 7 commercial OrderChannel values to crisp Vietnamese labels, distinct subtle badge styles, and alias-safe platform filters', () => {
    assert.equal(ORDER_CHANNEL_LABELS[OrderChannel.STOREFRONT], 'Website');
    assert.equal(
      ORDER_CHANNEL_LABELS[OrderChannel.SHOWROOM_POS],
      'Tại quầy POS',
    );
    assert.equal(ORDER_CHANNEL_LABELS[OrderChannel.TIKTOK_SHOP], 'TikTok Shop');
    assert.equal(ORDER_CHANNEL_LABELS[OrderChannel.SHOPEE_SHOP], 'Shopee');
    assert.equal(
      ORDER_CHANNEL_LABELS[OrderChannel.FACEBOOK_MESSENGER],
      'Facebook Messenger',
    );
    assert.equal(ORDER_CHANNEL_LABELS[OrderChannel.ZALO_OA], 'Zalo OA');
    assert.equal(
      ORDER_CHANNEL_LABELS[OrderChannel.TELESALE],
      'Điện thoại / Telesale',
    );

    const badgeClasses = new Set<string>();
    for (const channel of [
      OrderChannel.STOREFRONT,
      OrderChannel.SHOWROOM_POS,
      OrderChannel.TIKTOK_SHOP,
      OrderChannel.SHOPEE_SHOP,
      OrderChannel.FACEBOOK_MESSENGER,
      OrderChannel.ZALO_OA,
      OrderChannel.TELESALE,
    ]) {
      const badge = resolveOrderChannelBadge(channel);
      assert.equal(badge.label, ORDER_CHANNEL_LABELS[channel]);
      badgeClasses.add(badge.cls);
    }
    assert.equal(
      badgeClasses.size,
      7,
      'Each of the 7 platforms must have a distinct subtle pill style',
    );
    assert.equal(resolveOrderChannelBadge('POS').label, 'Tại quầy POS');
    assert.equal(resolveOrderChannelBadge('O2O').label, 'Giữ đồ cửa hàng');

    const filterKeys = ORDERS_PLATFORM_FILTER_OPTIONS.map((o) => o.key);
    for (const expectedKey of [
      'ALL',
      OrderChannel.STOREFRONT,
      OrderChannel.SHOWROOM_POS,
      OrderChannel.TIKTOK_SHOP,
      OrderChannel.SHOPEE_SHOP,
      OrderChannel.FACEBOOK_MESSENGER,
      OrderChannel.ZALO_OA,
    ] as const) {
      assert.ok(
        filterKeys.includes(expectedKey),
        `Missing platform filter option ${expectedKey}`,
      );
    }

    assert.equal(matchesOrderPlatformFilter('SHOPEE', 'ALL'), true);
    assert.equal(
      matchesOrderPlatformFilter('SHOPEE', OrderChannel.SHOPEE_SHOP),
      true,
    );
    assert.equal(
      matchesOrderPlatformFilter('FB_MESSENGER', OrderChannel.FACEBOOK_MESSENGER),
      true,
    );
    assert.equal(
      matchesOrderPlatformFilter('ZALO', OrderChannel.ZALO_OA),
      true,
    );
    assert.equal(
      matchesOrderPlatformFilter('POS', OrderChannel.SHOWROOM_POS),
      true,
    );
    assert.equal(
      matchesOrderPlatformFilter('TIKTOK_SHOP', OrderChannel.SHOPEE_SHOP),
      false,
    );
  });

  it('2. resolves exact CSKH chat source channels and strips masked/placeholder customer PII before pre-filling PosOrderCreateModal', () => {
    assert.equal(
      resolveChatSourceToOrderChannel('FACEBOOK_MESSENGER', 'STOREFRONT'),
      OrderChannel.FACEBOOK_MESSENGER,
    );
    assert.equal(
      resolveChatSourceToOrderChannel('FACEBOOK_COMMENT', null),
      OrderChannel.FACEBOOK_MESSENGER,
    );
    assert.equal(
      resolveChatSourceToOrderChannel('ZALO_OA', 'STOREFRONT'),
      OrderChannel.ZALO_OA,
    );
    assert.equal(
      resolveChatSourceToOrderChannel('WEB_STOREFRONT', 'STOREFRONT'),
      OrderChannel.STOREFRONT,
    );
    assert.equal(
      resolveChatSourceToOrderChannel(null, null),
      OrderChannel.TELESALE,
    );

    const maskedOnly = sanitizePrefillChatCustomerInfo({
      candidateNames: ['Khách Website · FCB0C1', '[REDACTED_NAME]'],
      candidatePhones: ['090****567', '[REDACTED_PHONE]'],
    });
    assert.deepEqual(maskedOnly, { customerName: '', customerPhone: '' });

    const realCustomer = sanitizePrefillChatCustomerInfo({
      candidateNames: ['Khách Facebook · 99A1', 'Nguyễn Thảo Vy'],
      candidatePhones: ['090****111', '0912345678'],
    });
    assert.deepEqual(realCustomer, {
      customerName: 'Nguyễn Thảo Vy',
      customerPhone: '0912345678',
    });
  });

  it('3. wires /admin/orders 7-platform quick filter bar, non-wrapping platform badge + externalOrderSn, and marketplace sync action', () => {
    const ordersSrc = readAdminSrc('components/tabs/OrdersRmaTab.tsx');
    assert.ok(ordersSrc.includes('data-testid="orders-platform-filter-bar"'));
    assert.ok(ordersSrc.includes('orders-platform-pill-${opt.key.toLowerCase()}'));
    assert.ok(ordersSrc.includes('order-platform-badge-${order.orderCode}'));
    assert.ok(ordersSrc.includes('order-external-sn-${order.orderCode}'));
    assert.ok(ordersSrc.includes('order.externalOrderSn'));
    assert.ok(ordersSrc.includes('data-testid="orders-sync-marketplace-btn"'));
    assert.ok(ordersSrc.includes('/api/v1/admin/omnichannel/orders/sync'));
    assert.ok(ordersSrc.includes('Đồng bộ đơn sàn'));
    assert.ok(
      /resetDeps:\s*\[[\s\S]*?platformFilter/.test(ordersSrc),
      'Changing platformFilter must reset OrdersRmaTab pagination to page 1',
    );
  });

  it('4. wires CSKH "+ Lên đơn từ hội thoại" drawer creation, exact channel tagging, automatic bind-order, and 1-click jump to /admin/orders', () => {
    const posSrc = readAdminSrc('components/tabs/orders/PosOrderCreateModal.tsx');
    const dossierSrc = readAdminSrc(
      'components/tabs/chatbot/ChatbotDossierRightSidebar.tsx',
    );
    const sessionsSrc = readAdminSrc('components/tabs/ChatbotSessionsTab.tsx');

    assert.ok(posSrc.includes('initialChannel?: OrderChannel'));
    assert.ok(posSrc.includes('initialCustomerName?: string'));
    assert.ok(posSrc.includes('initialCustomerPhone?: string'));
    assert.ok(
      posSrc.includes('onOrderCreatedWithCode?: (orderCode: string) => void'),
    );
    for (const requiredCh of [
      'OrderChannel.SHOWROOM_POS',
      'OrderChannel.FACEBOOK_MESSENGER',
      'OrderChannel.ZALO_OA',
      'OrderChannel.TELESALE',
    ]) {
      assert.ok(
        posSrc.includes(requiredCh),
        `PosOrderCreateModal must support ${requiredCh}`,
      );
    }
    assert.doesNotMatch(
      posSrc,
      /\p{Extended_Pictographic}/u,
      'PosOrderCreateModal must contain zero decorative emojis',
    );

    assert.ok(
      dossierSrc.includes('data-testid="cskh-create-order-from-chat-btn"'),
    );
    assert.ok(dossierSrc.includes('+ Lên đơn từ hội thoại'));
    assert.ok(dossierSrc.includes('CSKH_CREATE_ORDER_FROM_CHAT_EVENT'));
    assert.equal(
      CSKH_CREATE_ORDER_FROM_CHAT_EVENT,
      'atelier:cskh-create-order-from-chat',
    );

    assert.ok(sessionsSrc.includes('<PosOrderCreateModal'));
    assert.ok(sessionsSrc.includes('onOrderCreatedWithCode='));
    assert.ok(sessionsSrc.includes('/bind-order'));
    assert.ok(sessionsSrc.includes('data-testid="cskh-jump-created-order-btn"'));
  });

  it('5. wires /admin/analytics-bi simultaneous [Platform × Product/Category × Timeframe] cross-filters and Layer-5 guarded paginated Platform × Product table', () => {
    const biSrc = readAdminSrc('components/tabs/AnalyticsBiTab.tsx');

    for (const platformKey of [
      'ALL',
      'STOREFRONT',
      'SHOWROOM_POS',
      'O2O',
      'TIKTOK_SHOP',
      'SHOPEE_SHOP',
      'FACEBOOK_MESSENGER',
      'ZALO_OA',
    ]) {
      assert.ok(
        biSrc.includes(`'${platformKey}'`) || biSrc.includes(`${platformKey}:`),
        `AnalyticsBiTab must support platform ${platformKey}`,
      );
    }

    assert.ok(biSrc.includes('data-testid="bi-omnichannel-cross-filter-bar"'));
    assert.ok(biSrc.includes('data-testid="bi-filter-platform-select"'));
    assert.ok(biSrc.includes('data-testid="bi-filter-category-select"'));
    assert.ok(biSrc.includes('data-testid="bi-filter-product-select"'));
    assert.ok(biSrc.includes('data-testid="bi-filter-product-search-input"'));
    for (const qp of ['orderChannel', 'categorySlug', 'productId', "'q'"]) {
      assert.ok(
        biSrc.includes(qp),
        `AnalyticsBiTab must pass ${qp} to revenue-timeline`,
      );
    }

    assert.ok(
      biSrc.includes('data-testid="bi-platform-product-table-section"'),
    );
    assert.ok(biSrc.includes('Doanh thu theo Sản phẩm × Nền tảng'));
    assert.ok(biSrc.includes('Sản phẩm &amp; Mã SKU'));
    assert.ok(biSrc.includes('Nền tảng bán'));
    assert.ok(biSrc.includes('Số lượng bán thực'));
    assert.ok(biSrc.includes('Doanh thu giá bán gộp'));
    assert.ok(biSrc.includes('Chiết khấu / Phí sàn khấu trừ'));
    assert.ok(biSrc.includes('Thực thu ròng về shop'));
    assert.ok(biSrc.includes('Lợi nhuận gộp'));
    assert.ok(biSrc.includes('canReadCostPrice'));
    assert.ok(biSrc.includes('!isTimelineCostRedacted'));
    assert.ok(biSrc.includes('overflow-x-auto w-full'));
    assert.ok(biSrc.includes('platformProductPag'));
    assert.ok(biSrc.includes('SkuVisualCell'));
    assert.doesNotMatch(
      biSrc,
      /\p{Extended_Pictographic}/u,
      'AnalyticsBiTab must contain zero decorative emojis',
    );
  });
});
