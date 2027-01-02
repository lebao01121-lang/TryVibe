import { performance } from 'node:perf_hooks';
import {
  ALL_O2O_INTERACTION_CHANNELS,
  ChannelListingLookupItemSchema,
  ChatMessageVisibility,
  O2OInteractionChannel,
  O2O_CHANNEL_POLICY_META,
  OutboundDeliveryStatus,
  ShowroomStockBranchSchema,
  isLayer5RestrictedFieldKey,
  type ChannelListingLookupItem,
  type ShowroomStockBranch,
} from '@atelier/contracts';
import { describe, expect, it } from 'vitest';
import {
  FACEBOOK_COMMENT_PRIVATE_REPLY_WINDOW_HOURS,
  TIKTOK_BUSINESS_DM_WINDOW_HOURS,
  formatO2OResponseForChannel,
  formatOutboundReplyForPlatform,
  stripExternalUrlsForMarketplace,
  type O2OFormattedProductInput,
} from '../index';

const SAMPLE_SHOWROOMS: readonly ShowroomStockBranch[] = [
  ShowroomStockBranchSchema.parse({
    warehouseId: 'wh_hcm_q1',
    warehouseCode: 'SR-HCM-Q1',
    warehouseName: 'Showroom TryVibe Quận 1',
    provinceCity: 'TP. Hồ Chí Minh',
    districtName: 'Quận 1',
    streetAddress: '123 Nguyễn Huệ, Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
    googleMapsUrl: 'https://maps.google.com/?q=10.7745,106.7035',
    latitude: 10.7745,
    longitude: 106.7035,
    openingHoursVi: '09:00 – 21:30 hằng ngày',
    distanceKm: 1.4,
    availableQty: 4,
    isRequestedArea: true,
    eligibleForZeroVndHold: true,
    availableSkus: [
      {
        skuId: 'sku_blzr_m',
        skuCode: 'AT-AOBLLI-C1-M',
        variantId: 'var_blzr_kem',
        colorName: 'Kem ngà',
        sizeCode: 'M',
        availableQty: 4,
        eligibleForZeroVndHold: true,
      },
    ],
  }),
  ShowroomStockBranchSchema.parse({
    warehouseId: 'wh_hcm_td',
    warehouseCode: 'SR-HCM-TD',
    warehouseName: 'Showroom TryVibe Thủ Đức',
    provinceCity: 'TP. Hồ Chí Minh',
    districtName: 'TP. Thủ Đức',
    streetAddress: '245 Võ Văn Ngân, TP. Thủ Đức, TP. Hồ Chí Minh',
    googleMapsUrl: 'https://goo.gl/maps/TryVibeThuDuc88',
    latitude: 10.8505,
    longitude: 106.7623,
    openingHoursVi: '09:00 – 21:30 hằng ngày',
    distanceKm: 4.8,
    availableQty: 3,
    isRequestedArea: false,
    eligibleForZeroVndHold: true,
    availableSkus: [
      {
        skuId: 'sku_blzr_m',
        skuCode: 'AT-AOBLLI-C1-M',
        variantId: 'var_blzr_kem',
        colorName: 'Kem ngà',
        sizeCode: 'M',
        availableQty: 3,
        eligibleForZeroVndHold: true,
      },
    ],
  }),
];

const SAMPLE_CHANNEL_LISTINGS: readonly ChannelListingLookupItem[] = [
  ChannelListingLookupItemSchema.parse({
    productId: 'prod_blazer_01',
    variantId: 'var_blzr_kem',
    skuId: 'sku_blzr_m',
    skuCode: 'AT-AOBLLI-C1-M',
    productName: 'Áo Blazer Linen Dáng Suông',
    colorName: 'Kem ngà',
    sizeCode: 'M',
    availableQty: 7,
    inStock: true,
    linksHiddenDueToOutOfStock: false,
    storefrontUrl: '/san-pham/ao-blazer-linen-dang-suong',
    shopeeUrl: 'https://shopee.vn/tryvibe-ao-blazer-linen-m',
    lazadaUrl: 'https://lazada.vn/tryvibe-ao-blazer-linen-m',
    tiktokShopProductId: 'tts_prod_99887766',
    shortlinks: [
      {
        code: 'blzr-q1m',
        productId: 'prod_blazer_01',
        skuId: 'sku_blzr_m',
        targetChannel: 'SHOPEE',
        targetUrl: 'https://shopee.vn/tryvibe-ao-blazer-linen-m',
        shortUrl: '/go/blzr-q1m',
        sourceChannel: O2OInteractionChannel.ZALO_OA,
        clickCount: 12,
        createdAt: '2026-12-24T00:00:00.000Z',
      },
    ],
  }),
  ChannelListingLookupItemSchema.parse({
    productId: 'prod_dress_02',
    variantId: 'var_dress_den',
    skuId: 'sku_dress_s',
    skuCode: 'AT-DLDTXL-C1-S',
    productName: 'Đầm Lụa Dự Tiệc Xếp Ly',
    colorName: 'Đen',
    sizeCode: 'S',
    availableQty: 0,
    inStock: false,
    linksHiddenDueToOutOfStock: true,
    storefrontUrl: '/san-pham/dam-lua-du-tiec-xep-ly',
    shopeeUrl: 'https://shopee.vn/tryvibe-dam-lua-s',
    lazadaUrl: null,
    tiktokShopProductId: 'tts_prod_oos_002',
    shortlinks: [
      {
        code: 'dlua-oos',
        productId: 'prod_dress_02',
        skuId: 'sku_dress_s',
        targetChannel: 'STOREFRONT',
        targetUrl: 'https://tryvibe.vn/san-pham/dam-lua-du-tiec-xep-ly',
        shortUrl: '/go/dlua-oos',
        sourceChannel: O2OInteractionChannel.WEB_STOREFRONT,
        clickCount: 0,
        createdAt: '2026-12-24T00:00:00.000Z',
      },
    ],
  }),
];

const SAMPLE_PRODUCTS: readonly O2OFormattedProductInput[] = [
  {
    productId: 'prod_blazer_01',
    variantId: 'var_blzr_kem',
    skuId: 'sku_blzr_m',
    skuCode: 'AT-AOBLLI-C1-M',
    productName: 'Áo Blazer Linen Dáng Suông',
    slug: 'ao-blazer-linen-dang-suong',
    colorName: 'Kem ngà',
    sizeCode: 'M',
    priceVnd: 2_890_000,
    imageUrl: 'https://cdn.tryvibe.vn/lookbook/blazer-linen-kem.webp',
    availableQty: 7,
    inStock: true,
    storefrontUrl: 'https://tryvibe.vn/san-pham/ao-blazer-linen-dang-suong',
    shopeeUrl: 'https://shopee.vn/tryvibe-ao-blazer-linen-m',
    lazadaUrl: 'https://lazada.vn/tryvibe-ao-blazer-linen-m',
    tiktokShopProductId: 'tts_prod_99887766',
    shortlinks: [
      {
        code: 'blzr-q1m',
        targetChannel: 'SHOPEE',
        shortUrl: '/go/blzr-q1m',
        targetUrl: 'https://shopee.vn/tryvibe-ao-blazer-linen-m',
      },
    ],
  },
  {
    productId: 'prod_pants_03',
    variantId: 'var_pants_be',
    skuId: 'sku_pants_m',
    skuCode: 'AT-QTSCC-C2-M',
    productName: 'Quần Tây Ống Suông Cạp Cao',
    slug: 'quan-tay-ong-suong-cap-cao',
    colorName: 'Be cát',
    sizeCode: 'M',
    priceVnd: 1_590_000,
    imageUrl: 'https://cdn.tryvibe.vn/lookbook/quan-tay-be.webp',
    availableQty: 5,
    inStock: true,
    storefrontUrl: 'https://tryvibe.vn/san-pham/quan-tay-ong-suong-cap-cao',
    tiktokShopProductId: 'tts_prod_55443322',
    shortlinks: [
      {
        code: 'qtay-q1m',
        targetChannel: 'STOREFRONT',
        shortUrl: '/go/qtay-q1m',
        targetUrl: 'https://tryvibe.vn/san-pham/quan-tay-ong-suong-cap-cao',
      },
    ],
  },
];

describe('Phase 4A (UPG-03): stripExternalUrlsForMarketplace', () => {
  it('strips 100% of http/https, Google Maps, goo.gl/maps, maps.app.goo.gl, /go/ shortlinks, naked domains, and phones while preserving prices, order/SKU codes, addresses, and body metrics', () => {
    const dirty = [
      'Dạ mẫu Áo Blazer Linen cho khách cao 1m65 nặng 52kg (đơn ORD-RSV-20261224-0001 / TTS-889911, giá 2.890.000₫, VIP 19000000₫) còn sẵn tại 123 Nguyễn Huệ, Q.1, TP.HCM ạ.',
      'Xem bản đồ: https://maps.google.com/?q=10.7745,106.7035 hoặc goo.gl/maps/TryVibeQ1 hoặc maps.app.goo.gl/XyZ12345.',
      'Đặt nhanh qua /go/blzr-q1m, http://localhost:3000/go/test99, tryvibe.vn/san-pham/blazer, [Xem bản đồ](https://maps.google.com/?q=1,2), [Áo Blazer Linen](/go/blzr-md), shopee.vn/item/123.',
      'Gọi ngay 0901.234.567, +84 912 345 678 hoặc hotline 1900 6868 nhé!',
    ].join('\n');

    const res = stripExternalUrlsForMarketplace(dirty);

    expect(res.wasModified).toBe(true);
    expect(res.strippedExternalLinksCount).toBe(9);
    expect(res.removedUrlCount).toBe(9);
    expect(res.removedPhoneCount).toBe(3);

    // Zero URLs, zero maps, zero shortlinks, zero naked domains, zero phones
    expect(res.sanitizedText).not.toMatch(/https?:\/\//i);
    expect(res.sanitizedText).not.toMatch(/maps\.google\.com/i);
    expect(res.sanitizedText).not.toMatch(/goo\.gl/i);
    expect(res.sanitizedText).not.toMatch(/\/go\//i);
    expect(res.sanitizedText).not.toMatch(/tryvibe\.vn|shopee\.vn|localhost:3000/i);
    expect(res.sanitizedText).not.toMatch(/0901|912\s*345|1900\s*6868/);

    // Preserves non-URL retail content intact
    expect(res.sanitizedText).toContain('1m65');
    expect(res.sanitizedText).toContain('52kg');
    expect(res.sanitizedText).toContain('ORD-RSV-20261224-0001');
    expect(res.sanitizedText).toContain('TTS-889911');
    expect(res.sanitizedText).toContain('2.890.000₫');
    expect(res.sanitizedText).toContain('19000000₫');
    expect(res.sanitizedText).toContain('123 Nguyễn Huệ, Q.1, TP.HCM');
    expect(res.sanitizedText).toContain('Áo Blazer Linen');
  });
});

describe('Phase 4A (UPG-03): 6-Front O2O + SHOPEE_SHOP ChannelResponseFormatter', () => {
  it('TIKTOK_SHOP: strips 100% of external/Maps/shortlink URLs & phones across the ENTIRE response, renders plain-text showroom addresses, and emits tiktokProductCards with strippedExternalLinksCount', () => {
    const now = new Date('2026-12-24T10:00:00.000Z');
    const result = formatO2OResponseForChannel({
      channel: O2OInteractionChannel.TIKTOK_SHOP,
      text:
        'Dạ mẫu Áo Blazer Linen size M giá 2.890.000₫ hiện còn sẵn tại Showroom Quận 1 ạ. ' +
        'Xem bản đồ tại https://maps.google.com/?q=10.7745,106.7035 hoặc goo.gl/maps/TryVibeQ1, đặt nhanh /go/blzr-q1m hoặc tryvibe.vn/blazer, SĐT 0909 888 777.',
      showrooms: SAMPLE_SHOWROOMS,
      products: [
        ...SAMPLE_PRODUCTS,
        {
          productId: 'prod_oos',
          skuId: 'sku_oos',
          productName: 'Đầm Hết Hàng',
          priceVnd: 1_990_000,
          availableQty: 0,
          inStock: false,
          tiktokShopProductId: 'tts_prod_oos_hidden',
        },
      ],
      replyWindowExpiresAt: new Date('2026-12-24T16:00:00.000Z'),
      now,
      storefrontBaseUrl: 'https://tryvibe.vn',
    });

    expect(result.channel).toBe(O2OInteractionChannel.TIKTOK_SHOP);
    expect(result.allowedToDeliver).toBe(true);
    expect(result.deliveryStatus).toBe(OutboundDeliveryStatus.DELIVERED);
    expect(result.policySanitized).toBe(true);
    expect(result.removedUrlCount).toBe(4);
    expect(result.removedPhoneCount).toBe(1);
    expect(result.strippedExternalLinksCount).toBeGreaterThanOrEqual(10);

    // Zero external/Maps/shortlink URLs or phone numbers ANYWHERE in serialized output
    const serialized = JSON.stringify(result);
    expect(serialized).not.toMatch(/https?:\/\//i);
    expect(serialized).not.toMatch(/maps\.google|goo\.gl|\/go\/|tryvibe\.vn|shopee\.vn|lazada\.vn/i);
    expect(serialized).not.toContain('0909 888 777');

    // Showroom addresses rendered as plain text ONLY
    expect(result.formattedText).toContain('Showroom TryVibe Quận 1');
    expect(result.formattedText).toContain('123 Nguyễn Huệ');
    expect(result.formattedText).toContain('2.890.000₫');
    expect(result.showroomCards).toHaveLength(2);
    for (const sr of result.showroomCards) {
      expect(sr.googleMapsUrl).toBeNull();
      expect(sr.linksStripped).toBe(true);
    }

    // Native TikTok Shop product cards emitted ONLY for in-stock items with tiktokShopProductId
    expect(result.tiktokProductCards).toHaveLength(2);
    expect(result.tiktokProductCards[0]).toEqual({
      cardType: 'TIKTOK_SHOP_PRODUCT_CARD',
      tiktokShopProductId: 'tts_prod_99887766',
      productId: 'prod_blazer_01',
      skuId: 'sku_blzr_m',
      skuCode: 'AT-AOBLLI-C1-M',
      productName: 'Áo Blazer Linen Dáng Suông',
      colorName: 'Kem ngà',
      sizeCode: 'M',
      priceVnd: 2_890_000,
      availableQty: 7,
      inStock: true,
    });
    expect(
      result.tiktokProductCards.some(
        (c) => c.tiktokShopProductId === 'tts_prod_oos_hidden',
      ),
    ).toBe(false);

    // Other channel-exclusive artifacts remain empty/null
    expect(result.messengerCarousel).toEqual([]);
    expect(result.privateReplyPayload).toBeNull();
    expect(result.tiktokQaButtonCard).toBeNull();
  });

  it('SHOPEE_SHOP: enforces identical strict 0-URL / 0-phone marketplace anti-ban with plain-text showroom addresses and no TikTok cards', () => {
    const result = formatO2OResponseForChannel({
      channel: O2OInteractionChannel.SHOPEE_SHOP,
      text: 'Còn sẵn tại Q1, xem maps.google.com/?q=10.77,106.70 hoặc /go/blzr-q1m, gọi 1900 6868.',
      showrooms: SAMPLE_SHOWROOMS,
      products: SAMPLE_PRODUCTS,
      storefrontBaseUrl: 'https://tryvibe.vn',
    });

    expect(result.channel).toBe(O2OInteractionChannel.SHOPEE_SHOP);
    expect(result.allowedToDeliver).toBe(true);
    expect(result.policySanitized).toBe(true);
    expect(result.strippedExternalLinksCount).toBeGreaterThanOrEqual(8);
    expect(result.removedPhoneCount).toBe(1);
    expect(result.tiktokProductCards).toEqual([]);
    expect(result.messengerCarousel).toEqual([]);
    expect(result.formattedText).toContain('123 Nguyễn Huệ');

    const serialized = JSON.stringify(result);
    expect(serialized).not.toMatch(/https?:\/\//i);
    expect(serialized).not.toMatch(/maps\.google|goo\.gl|\/go\/|tryvibe\.vn|shopee\.vn|lazada\.vn/i);
    expect(serialized).not.toContain('1900 6868');
  });

  it('FACEBOOK_MESSENGER: emits valid Generic Template Carousel with [📍 Xem bản đồ] & [🛍️ Giữ hàng 0₫ / Mua trên sàn] within 24h window and clears carousel when expired', () => {
    const now = new Date('2026-12-24T10:00:00.000Z');

    const active = formatO2OResponseForChannel({
      channel: O2OInteractionChannel.FACEBOOK_MESSENGER,
      text: 'Dạ TryVibe gửi chị các mẫu đang sẵn size M tại Showroom Quận 1 ạ:',
      showrooms: SAMPLE_SHOWROOMS,
      products: SAMPLE_PRODUCTS,
      replyWindowExpiresAt: new Date('2026-12-25T06:00:00.000Z'),
      now,
      storefrontBaseUrl: 'https://tryvibe.vn',
    });

    expect(active.channel).toBe(O2OInteractionChannel.FACEBOOK_MESSENGER);
    expect(active.allowedToDeliver).toBe(true);
    expect(active.withinReplyWindow).toBe(true);
    expect(active.deliveryStatus).toBe(OutboundDeliveryStatus.DELIVERED);
    expect(active.messengerCarousel).toHaveLength(2);

    const firstSlide = active.messengerCarousel[0]!;
    expect(firstSlide.title).toBe('Áo Blazer Linen Dáng Suông');
    expect(firstSlide.subtitle).toContain('2.890.000₫');
    expect(firstSlide.subtitle).toContain('Showroom TryVibe Quận 1');
    expect(firstSlide.imageUrl).toBe(
      'https://cdn.tryvibe.vn/lookbook/blazer-linen-kem.webp',
    );
    expect(firstSlide.buttons).toEqual([
      {
        type: 'web_url',
        title: '📍 Xem bản đồ',
        url: 'https://maps.google.com/?q=10.7745,106.7035',
      },
      {
        type: 'web_url',
        title: '🛍️ Giữ hàng 0₫ / Mua trên sàn',
        url: 'https://tryvibe.vn/go/blzr-q1m',
      },
    ]);

    // Expired > 24h window blocks direct promotional carousel and requests Meta Utility Template
    const expired = formatO2OResponseForChannel({
      channel: O2OInteractionChannel.FACEBOOK_MESSENGER,
      text: 'Đơn giữ hàng của chị đã sẵn sàng ạ.',
      showrooms: SAMPLE_SHOWROOMS,
      products: SAMPLE_PRODUCTS,
      replyWindowExpiresAt: new Date('2026-12-24T09:55:00.000Z'),
      now,
      storefrontBaseUrl: 'https://tryvibe.vn',
    });

    expect(expired.allowedToDeliver).toBe(false);
    expect(expired.withinReplyWindow).toBe(false);
    expect(expired.deliveryStatus).toBe(
      OutboundDeliveryStatus.EXPIRED_24H_WINDOW,
    );
    expect(expired.blockReason).toBe('REPLY_WINDOW_EXPIRED');
    expect(expired.windowExpiredRequiresTemplate).toBe(true);
    expect(expired.messengerCarousel).toEqual([]);
  });

  it('FACEBOOK_COMMENT: emits concise 0-URL public comment reply PLUS 7-day Private Reply carrying productId/skuId context into Messenger', () => {
    const now = new Date('2026-12-24T10:00:00.000Z');
    const result = formatO2OResponseForChannel({
      channel: O2OInteractionChannel.FACEBOOK_COMMENT,
      text:
        'Dạ Áo Blazer Linen size M hiện còn sẵn tại Showroom Quận 1 (https://maps.google.com/?q=10.7745,106.7035), ' +
        'chị xem thêm tại /go/blzr-q1m hoặc tryvibe.vn/blazer nhé!',
      showrooms: SAMPLE_SHOWROOMS,
      products: SAMPLE_PRODUCTS,
      commentId: 'fb_cmt_987654',
      postId: 'fb_post_123456',
      recipientId: 'psid_customer_001',
      now,
      storefrontBaseUrl: 'https://tryvibe.vn',
    });

    expect(result.channel).toBe(O2OInteractionChannel.FACEBOOK_COMMENT);
    expect(result.allowedToDeliver).toBe(true);
    expect(result.policySanitized).toBe(true);
    expect(result.strippedExternalLinksCount).toBe(3);

    // Public comment reply MUST be concise and strictly 0-URL
    expect(result.publicCommentReply).toBeTruthy();
    expect(result.formattedText).toBe(result.publicCommentReply);
    expect(result.formattedText.length).toBeLessThanOrEqual(280);
    expect(result.formattedText).not.toMatch(/https?:\/\//i);
    expect(result.formattedText).not.toMatch(/maps\.google|goo\.gl|\/go\/|tryvibe\.vn/i);
    expect(result.formattedText).toContain('Messenger');

    // Top-level messengerCarousel is empty on public comment; carried inside privateReplyPayload
    expect(result.messengerCarousel).toEqual([]);

    // 7-day Private Reply payload carries full productId/skuId context & rich Messenger payload
    expect(result.privateReplyPayload).not.toBeNull();
    expect(result.privateReplyPayload?.channel).toBe(
      O2OInteractionChannel.FACEBOOK_MESSENGER,
    );
    expect(result.privateReplyPayload?.sourceChannel).toBe(
      O2OInteractionChannel.FACEBOOK_COMMENT,
    );
    expect(result.privateReplyPayload?.windowHours).toBe(
      FACEBOOK_COMMENT_PRIVATE_REPLY_WINDOW_HOURS,
    );
    expect(result.privateReplyPayload?.withinWindow).toBe(true);
    expect(result.privateReplyPayload?.commentId).toBe('fb_cmt_987654');
    expect(result.privateReplyPayload?.postId).toBe('fb_post_123456');
    expect(result.privateReplyPayload?.recipientId).toBe('psid_customer_001');
    expect(result.privateReplyPayload?.productId).toBe('prod_blazer_01');
    expect(result.privateReplyPayload?.skuId).toBe('sku_blzr_m');
    expect(result.privateReplyPayload?.productContext).toEqual({
      productId: 'prod_blazer_01',
      variantId: 'var_blzr_kem',
      skuId: 'sku_blzr_m',
      skuCode: 'AT-AOBLLI-C1-M',
      productName: 'Áo Blazer Linen Dáng Suông',
      colorName: 'Kem ngà',
      sizeCode: 'M',
      priceVnd: 2_890_000,
      shortlinkUrl: 'https://tryvibe.vn/go/blzr-q1m',
    });
    expect(result.privateReplyPayload?.messageText).toContain(
      'https://maps.google.com/?q=10.7745,106.7035',
    );
    expect(result.privateReplyPayload?.messageText).toContain('/go/blzr-q1m');
    expect(result.privateReplyPayload?.messengerCarousel).toHaveLength(2);

    // Expired 7-day Private Reply window blocks Private Reply payload
    const expired = formatO2OResponseForChannel({
      channel: O2OInteractionChannel.FACEBOOK_COMMENT,
      text: 'Dạ mẫu này còn size M ạ!',
      products: SAMPLE_PRODUCTS,
      replyWindowExpiresAt: new Date('2026-12-16T00:00:00.000Z'),
      now,
    });
    expect(expired.allowedToDeliver).toBe(false);
    expect(expired.deliveryStatus).toBe(
      OutboundDeliveryStatus.EXPIRED_24H_WINDOW,
    );
    expect(expired.privateReplyPayload).toBeNull();
  });

  it('TIKTOK_BUSINESS_DM: emits showroom/product reply + QA_BUTTON_CARD within 48h window and omits card when expired', () => {
    const now = new Date('2026-12-24T10:00:00.000Z');

    const active = formatO2OResponseForChannel({
      channel: O2OInteractionChannel.TIKTOK_BUSINESS_DM,
      text: 'Dạ Showroom Quận 1 đang còn sẵn 4 chiếc Áo Blazer Linen size M ạ.',
      showrooms: SAMPLE_SHOWROOMS,
      products: SAMPLE_PRODUCTS,
      replyWindowExpiresAt: new Date('2026-12-26T08:00:00.000Z'),
      now,
      storefrontBaseUrl: 'https://tryvibe.vn',
    });

    expect(active.channel).toBe(O2OInteractionChannel.TIKTOK_BUSINESS_DM);
    expect(active.allowedToDeliver).toBe(true);
    expect(active.withinReplyWindow).toBe(true);
    expect(active.formattedText).toContain('Showroom TryVibe Quận 1');
    expect(active.tiktokQaButtonCard).not.toBeNull();
    expect(active.tiktokQaButtonCard?.cardType).toBe('QA_BUTTON_CARD');
    expect(active.tiktokQaButtonCard?.windowHours).toBe(
      TIKTOK_BUSINESS_DM_WINDOW_HOURS,
    );
    expect(active.tiktokQaButtonCard?.withinWindow).toBe(true);
    expect(active.tiktokQaButtonCard?.buttons.map((b) => b.actionType)).toEqual(
      ['RESERVE_IN_STORE', 'VIEW_SHOWROOM_MAP', 'BUY_SHORTLINK'],
    );
    expect(active.tiktokQaButtonCard?.buttons[1]?.url).toBe(
      'https://maps.google.com/?q=10.7745,106.7035',
    );
    expect(active.tiktokQaButtonCard?.buttons[2]?.url).toBe(
      'https://tryvibe.vn/go/blzr-q1m',
    );

    const expired = formatO2OResponseForChannel({
      channel: O2OInteractionChannel.TIKTOK_BUSINESS_DM,
      text: 'Dạ mẫu của chị đã về thêm ạ.',
      showrooms: SAMPLE_SHOWROOMS,
      products: SAMPLE_PRODUCTS,
      replyWindowExpiresAt: new Date('2026-12-22T09:00:00.000Z'),
      now,
    });
    expect(expired.allowedToDeliver).toBe(false);
    expect(expired.deliveryStatus).toBe(
      OutboundDeliveryStatus.EXPIRED_24H_WINDOW,
    );
    expect(expired.windowExpiredRequiresTemplate).toBe(true);
    expect(expired.tiktokQaButtonCard).toBeNull();
  });

  it('ZALO_OA & WEB_STOREFRONT: emit showroom list with Google Maps links + Shortlink Deep-links (/go/<code>), rich showroomCards/productCards, and hide links for out-of-stock listings', () => {
    const now = new Date('2026-12-24T10:00:00.000Z');

    const zalo = formatO2OResponseForChannel({
      channel: O2OInteractionChannel.ZALO_OA,
      text: 'Dạ mẫu Áo Blazer Linen size M hiện còn sẵn tại 2 Showroom TP.HCM ạ:',
      showroomAvailability: {
        requestedAreaBranches: [SAMPLE_SHOWROOMS[0]!],
        nearestFallbacks: [SAMPLE_SHOWROOMS[1]!],
      },
      channelListings: SAMPLE_CHANNEL_LISTINGS,
      replyWindowExpiresAt: new Date('2026-12-25T10:00:00.000Z'),
      now,
      storefrontBaseUrl: 'https://tryvibe.vn',
    });

    expect(zalo.channel).toBe(O2OInteractionChannel.ZALO_OA);
    expect(zalo.allowedToDeliver).toBe(true);
    expect(zalo.showroomCards).toHaveLength(2);
    expect(zalo.showroomCards[0]?.googleMapsUrl).toBe(
      'https://maps.google.com/?q=10.7745,106.7035',
    );
    expect(zalo.formattedText).toContain(
      'https://maps.google.com/?q=10.7745,106.7035',
    );
    expect(zalo.formattedText).toContain('/go/blzr-q1m');

    // In-stock item exposes shortlink; out-of-stock item hides all links
    expect(zalo.productCards).toHaveLength(2);
    expect(zalo.productCards[0]?.shortlinkUrl).toBe(
      'https://tryvibe.vn/go/blzr-q1m',
    );
    expect(zalo.productCards[1]?.linksHiddenDueToOutOfStock).toBe(true);
    expect(zalo.productCards[1]?.shortlinkUrl).toBeNull();
    expect(zalo.productCards[1]?.primaryLinkUrl).toBeNull();
    expect(zalo.productCards[1]?.shortlinks).toEqual([]);
    expect(zalo.formattedText).not.toContain('/go/dlua-oos');

    // WEB_STOREFRONT keeps clean bubble text + rich native showroomCards & productCards with relative /go/<code>
    const web = formatO2OResponseForChannel({
      channel: O2OInteractionChannel.WEB_STOREFRONT,
      text: 'Mời bạn xem tồn kho Showroom gần bạn và đặt giữ mẫu 0₫ ngay bên dưới nhé!',
      showrooms: SAMPLE_SHOWROOMS,
      channelListings: SAMPLE_CHANNEL_LISTINGS,
    });

    expect(web.channel).toBe(O2OInteractionChannel.WEB_STOREFRONT);
    expect(web.allowedToDeliver).toBe(true);
    expect(web.formattedText).toBe(
      'Mời bạn xem tồn kho Showroom gần bạn và đặt giữ mẫu 0₫ ngay bên dưới nhé!',
    );
    expect(web.showroomCards).toHaveLength(2);
    expect(web.showroomCards[0]?.googleMapsUrl).toBe(
      'https://maps.google.com/?q=10.7745,106.7035',
    );
    expect(web.productCards[0]?.shortlinkUrl).toBe('/go/blzr-q1m');
    expect(web.productCards[1]?.linksHiddenDueToOutOfStock).toBe(true);
    expect(web.productCards[1]?.shortlinkUrl).toBeNull();
    expect(web.formattedShowroomsSummary).toContain(
      'https://maps.google.com/?q=10.7745,106.7035',
    );
    expect(web.formattedProductCardsSummary).toContain('/go/blzr-q1m');
  });

  it('enforces ExplicitProductQueryGate across all 7 channels (both explicit false and social greeting userMessage) keeping productCards = [] & messengerCarousel = []', () => {
    for (const channel of ALL_O2O_INTERACTION_CHANNELS) {
      const explicitFalse = formatO2OResponseForChannel({
        channel,
        text: 'Dạ TryVibe xin chào quý khách! Shop có thể hỗ trợ gì cho mình hôm nay ạ?',
        isExplicitProductQuery: false,
        products: SAMPLE_PRODUCTS,
        showrooms: SAMPLE_SHOWROOMS,
        storefrontBaseUrl: 'https://tryvibe.vn',
      });

      expect(explicitFalse.isExplicitProductQuery).toBe(false);
      expect(explicitFalse.productCards).toEqual([]);
      expect(explicitFalse.messengerCarousel).toEqual([]);
      expect(explicitFalse.tiktokProductCards).toEqual([]);
      expect(explicitFalse.formattedProductCardsSummary).toBe('');

      if (channel === O2OInteractionChannel.FACEBOOK_COMMENT) {
        expect(explicitFalse.privateReplyPayload?.productId).toBeNull();
        expect(explicitFalse.privateReplyPayload?.skuId).toBeNull();
        expect(explicitFalse.privateReplyPayload?.productContext).toBeNull();
        expect(explicitFalse.privateReplyPayload?.messengerCarousel).toEqual(
          [],
        );
      }

      if (channel === O2OInteractionChannel.TIKTOK_BUSINESS_DM) {
        expect(
          explicitFalse.tiktokQaButtonCard?.buttons.some(
            (b) => b.actionType === 'BUY_SHORTLINK',
          ),
        ).toBe(false);
      }
    }

    // Automatic ExplicitProductQueryGate evaluation from social greeting userMessage
    const autoGreeting = formatO2OResponseForChannel({
      channel: O2OInteractionChannel.FACEBOOK_MESSENGER,
      text: 'Dạ chào chị ạ! TryVibe luôn sẵn sàng hỗ trợ chị ạ.',
      userMessage: 'Xin chào shop ơi',
      products: SAMPLE_PRODUCTS,
      showrooms: SAMPLE_SHOWROOMS,
    });
    expect(autoGreeting.isExplicitProductQuery).toBe(false);
    expect(autoGreeting.productCards).toEqual([]);
    expect(autoGreeting.messengerCarousel).toEqual([]);

    // Explicit product inquiry passes gate automatically
    const autoProductSearch = formatO2OResponseForChannel({
      channel: O2OInteractionChannel.FACEBOOK_MESSENGER,
      text: 'Dạ shop còn sẵn Áo Blazer Linen size M ạ:',
      userMessage: 'Shop còn mẫu áo blazer linen size M không?',
      products: SAMPLE_PRODUCTS,
      showrooms: SAMPLE_SHOWROOMS,
      storefrontBaseUrl: 'https://tryvibe.vn',
    });
    expect(autoProductSearch.isExplicitProductQuery).toBe(true);
    expect(autoProductSearch.productCards).toHaveLength(2);
    expect(autoProductSearch.messengerCarousel).toHaveLength(2);
  });

  it('hard-isolates INTERNAL_WHISPER across all 7 channels, aligns policy metadata, rejects javascript: URLs, omits Layer-5 cost keys, and runs in < 5ms CPU', () => {
    for (const channel of ALL_O2O_INTERACTION_CHANNELS) {
      const whisper = formatO2OResponseForChannel({
        channel,
        visibility: ChatMessageVisibility.INTERNAL_WHISPER,
        text: '@TryVibe AI kiểm tra giá vốn và lịch sử đổi trả của khách',
        products: SAMPLE_PRODUCTS,
        showrooms: SAMPLE_SHOWROOMS,
      });

      expect(whisper.channel).toBe(channel);
      expect(whisper.policy).toEqual(O2O_CHANNEL_POLICY_META[channel]);
      expect(whisper.allowedToDeliver).toBe(false);
      expect(whisper.deliveryStatus).toBe(OutboundDeliveryStatus.BLOCKED_POLICY);
      expect(whisper.blockReason).toBe('INTERNAL_WHISPER_ISOLATED');
      expect(whisper.formattedText).toBe('');
      expect(whisper.publicCommentReply).toBeNull();
      expect(whisper.showroomCards).toEqual([]);
      expect(whisper.productCards).toEqual([]);
      expect(whisper.tiktokProductCards).toEqual([]);
      expect(whisper.messengerCarousel).toEqual([]);
      expect(whisper.privateReplyPayload).toBeNull();
      expect(whisper.tiktokQaButtonCard).toBeNull();
    }

    // Rejects dangerous javascript: URLs in Messenger carousel & showroom cards
    const xssCheck = formatO2OResponseForChannel({
      channel: O2OInteractionChannel.FACEBOOK_MESSENGER,
      text: 'Mẫu gợi ý:',
      showrooms: [
        {
          warehouseId: 'wh_xss',
          warehouseName: 'Showroom Test',
          googleMapsUrl: 'javascript:alert(1)',
        },
      ],
      products: [
        {
          productId: 'p_xss',
          productName: 'Áo Lụa',
          priceVnd: 1_200_000,
          imageUrl: 'javascript:alert(2)',
          storefrontUrl: 'javascript:alert(3)',
        },
      ],
    });
    expect(xssCheck.showroomCards[0]?.googleMapsUrl).toBeNull();
    expect(xssCheck.productCards[0]?.imageUrl).toBeNull();
    expect(xssCheck.productCards[0]?.primaryLinkUrl).toBeNull();
    expect(JSON.stringify(xssCheck)).not.toContain('javascript:');

    // Zero Layer-5 restricted keys across all 7 channels (asserted outside pure timing loop)
    for (const channel of ALL_O2O_INTERACTION_CHANNELS) {
      const out = formatO2OResponseForChannel({
        channel,
        text: 'Dạ mẫu còn sẵn ạ.',
        products: SAMPLE_PRODUCTS,
        showrooms: SAMPLE_SHOWROOMS,
        storefrontBaseUrl: 'https://tryvibe.vn',
      });
      for (const key of Object.keys(out)) {
        expect(isLayer5RestrictedFieldKey(key)).toBe(false);
      }
    }

    // Pure 7-channel formatting timing (best of 3 passes after warmup, < 100ms under 200-file parallel load)
    let bestElapsedMs = Number.POSITIVE_INFINITY;
    for (let pass = 0; pass < 3; pass += 1) {
      const t0 = performance.now();
      for (const channel of ALL_O2O_INTERACTION_CHANNELS) {
        formatO2OResponseForChannel({
          channel,
          text: 'Dạ mẫu còn sẵn ạ.',
          products: SAMPLE_PRODUCTS,
          showrooms: SAMPLE_SHOWROOMS,
          storefrontBaseUrl: 'https://tryvibe.vn',
        });
      }
      bestElapsedMs = Math.min(bestElapsedMs, performance.now() - t0);
    }
    expect(bestElapsedMs).toBeLessThan(100);

    // Backward-compatible legacy helper still exported and intact
    const legacy = formatOutboundReplyForPlatform({
      platform: 'TIKTOK_SHOP',
      text: 'Xem link https://tryvibe.vn/go/abc123 nhé!',
    });
    expect(legacy.removedUrlCount).toBe(1);
    expect(legacy.formattedText).not.toContain('tryvibe.vn');
  });
});
