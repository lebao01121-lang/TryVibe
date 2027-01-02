import { describe, expect, it } from 'vitest';
import {
  ALL_IN_STORE_RESERVATION_STATUSES,
  ALL_NLU_SYNONYM_STATUSES,
  ALL_O2O_INTERACTION_CHANNELS,
  ALL_OMNICHANNEL_PLATFORMS,
  ALL_ORDER_CARD_FORMAT_TYPES,
  ALL_RAG_APPROVAL_STATUSES,
  ALL_RAG_CHANNEL_SCOPES,
  CatalogChannelListingSchema,
  ChannelListingLookupResponseSchema,
  ChannelShortlinkSchema,
  ChannelShortlinkStatsSchema,
  ChannelShortlinkTargetChannel,
  CreateInStoreReservationRequestSchema,
  DEFAULT_IN_STORE_RESERVATION_POLICY,
  DEFAULT_SHADOW_LEARNING_QUORUM_POLICY,
  IN_STORE_RESERVATION_PAYMENT_METHOD,
  InStoreReservationAntiHoardViolationCode,
  InStoreReservationAntiHoardViolationCodeSchema,
  InStoreReservationPolicySchema,
  InStoreReservationResponseSchema,
  InStoreReservationStatus,
  InStoreReservationStatusSchema,
  NluSynonymMappingSchema,
  NluSynonymStatus,
  NluSynonymStatusSchema,
  O2OChannelPolicyMetaSchema,
  O2OInteractionChannel,
  O2OInteractionChannelSchema,
  O2O_CHANNEL_POLICY_META,
  O2O_RESERVATION_ORDER_PREFIX,
  OmnichannelOrderCardPayloadSchema,
  OmnichannelPlatform,
  OrderCardDispatchResultSchema,
  OrderCardDispatchStatus,
  OrderCardFormatType,
  OrderCardFormatTypeSchema,
  OrderChannel,
  PaymentMethod,
  RagApprovalStatus,
  RagApprovalStatusSchema,
  RagChannelScope,
  RagChannelScopeSchema,
  ReviewDraftRagActionSchema,
  ReviewDraftRagActionType,
  RollbackNluSynonymRequestSchema,
  ShadowLearningDraftRagSchema,
  ShadowLearningQuorumPolicySchema,
  ShowroomAvailabilityQuerySchema,
  ShowroomAvailabilityResultSchema,
  ShowroomGeoSchema,
  ShowroomStockBranchSchema,
  UpsertChannelListingRequestSchema,
  UpsertShowroomGeoRequestSchema,
  V10OrderChannelSchema,
  V10OrderPaymentMethodSchema,
  V10_OUTBOX_EVENT_NAMES,
  computeHaversineDistanceKm,
  getO2OChannelPolicyMeta,
  isAllowedShortlinkTargetUrl,
  isShadowLearningQuorumSatisfied,
  mapO2OChannelToOmnichannelPlatform,
  normalizeO2OInteractionChannel,
  normalizeRagChannelScope,
} from './index';

describe('@atelier/contracts — TryVibe v10.0 O2O Omnichannel Contracts (Phase 1)', () => {
  describe('Backward compatibility & 7-channel O2OInteractionChannel + Policy Meta', () => {
    it('preserves legacy 5-platform OmnichannelPlatform, PaymentMethod & OrderChannel without breaking exhaustive maps', () => {
      expect(ALL_OMNICHANNEL_PLATFORMS).toEqual([
        'WEB_STOREFRONT',
        'TIKTOK_SHOP',
        'SHOPEE_SHOP',
        'ZALO_OA',
        'FACEBOOK_MESSENGER',
      ]);
      expect(Object.values(PaymentMethod)).toEqual([
        'VIETQR',
        'VNPAY',
        'MOMO',
        'COD',
        'CASH',
        'POS_CARD',
      ]);
      expect(Object.values(OrderChannel)).not.toContain('FACEBOOK_COMMENT');
      expect(Object.values(OrderChannel)).not.toContain('TIKTOK_BUSINESS_DM');

      // v10 union schemas accept both legacy and new v10 values
      expect(V10OrderPaymentMethodSchema.parse(PaymentMethod.VIETQR)).toBe('VIETQR');
      expect(
        V10OrderPaymentMethodSchema.parse(IN_STORE_RESERVATION_PAYMENT_METHOD),
      ).toBe('RESERVE_IN_STORE');
      expect(V10OrderChannelSchema.parse(OrderChannel.ZALO_OA)).toBe('ZALO_OA');
      expect(V10OrderChannelSchema.parse('FACEBOOK_COMMENT')).toBe(
        'FACEBOOK_COMMENT',
      );
      expect(V10OrderChannelSchema.parse('TIKTOK_BUSINESS_DM')).toBe(
        'TIKTOK_BUSINESS_DM',
      );
      expect(O2O_RESERVATION_ORDER_PREFIX).toBe('ORD-RSV');
      expect(V10_OUTBOX_EVENT_NAMES.ORDER_RESERVED_IN_STORE).toBe(
        'order.reserved_in_store',
      );
    });

    it('defines all 7 O2O interaction channels, normalizes aliases, and bridges cleanly to legacy OmnichannelPlatform', () => {
      expect(ALL_O2O_INTERACTION_CHANNELS).toEqual([
        'WEB_STOREFRONT',
        'ZALO_OA',
        'FACEBOOK_MESSENGER',
        'FACEBOOK_COMMENT',
        'TIKTOK_SHOP',
        'TIKTOK_BUSINESS_DM',
        'SHOPEE_SHOP',
      ]);

      for (const ch of ALL_O2O_INTERACTION_CHANNELS) {
        expect(O2OInteractionChannelSchema.parse(ch)).toBe(ch);
      }

      // Canonical & alias normalization
      expect(normalizeO2OInteractionChannel('web')).toBe(
        O2OInteractionChannel.WEB_STOREFRONT,
      );
      expect(normalizeO2OInteractionChannel('zalo oa')).toBe(
        O2OInteractionChannel.ZALO_OA,
      );
      expect(normalizeO2OInteractionChannel('zbs')).toBe(
        O2OInteractionChannel.ZALO_OA,
      );
      expect(normalizeO2OInteractionChannel('messenger')).toBe(
        O2OInteractionChannel.FACEBOOK_MESSENGER,
      );
      expect(normalizeO2OInteractionChannel('fb-comment')).toBe(
        O2OInteractionChannel.FACEBOOK_COMMENT,
      );
      expect(normalizeO2OInteractionChannel('livestream comment')).toBe(
        O2OInteractionChannel.FACEBOOK_COMMENT,
      );
      expect(normalizeO2OInteractionChannel('tts')).toBe(
        O2OInteractionChannel.TIKTOK_SHOP,
      );
      expect(normalizeO2OInteractionChannel('tiktok-dm')).toBe(
        O2OInteractionChannel.TIKTOK_BUSINESS_DM,
      );
      expect(normalizeO2OInteractionChannel('ttdm')).toBe(
        O2OInteractionChannel.TIKTOK_BUSINESS_DM,
      );
      expect(normalizeO2OInteractionChannel('shopee')).toBe(
        O2OInteractionChannel.SHOPEE_SHOP,
      );

      // Safe fallbacks
      expect(normalizeO2OInteractionChannel(null)).toBe(
        O2OInteractionChannel.WEB_STOREFRONT,
      );
      expect(normalizeO2OInteractionChannel('  ')).toBe(
        O2OInteractionChannel.WEB_STOREFRONT,
      );
      expect(
        normalizeO2OInteractionChannel(
          'UNKNOWN_CHANNEL',
          O2OInteractionChannel.ZALO_OA,
        ),
      ).toBe(O2OInteractionChannel.ZALO_OA);

      // Bridge to legacy 5-platform OmnichannelPlatform
      expect(
        mapO2OChannelToOmnichannelPlatform(
          O2OInteractionChannel.FACEBOOK_COMMENT,
        ),
      ).toBe(OmnichannelPlatform.FACEBOOK_MESSENGER);
      expect(
        mapO2OChannelToOmnichannelPlatform(
          O2OInteractionChannel.TIKTOK_BUSINESS_DM,
        ),
      ).toBe(OmnichannelPlatform.TIKTOK_SHOP);
      expect(
        mapO2OChannelToOmnichannelPlatform(O2OInteractionChannel.ZALO_OA),
      ).toBe(OmnichannelPlatform.ZALO_OA);
    });

    it('enforces exact 2026 channel policy rules across all 7 channels in O2O_CHANNEL_POLICY_META', () => {
      for (const ch of ALL_O2O_INTERACTION_CHANNELS) {
        const meta = O2O_CHANNEL_POLICY_META[ch];
        expect(O2OChannelPolicyMetaSchema.parse(meta)).toEqual(meta);
        expect(getO2OChannelPolicyMeta(ch)).toEqual(meta);
        // Defensive copy check
        expect(getO2OChannelPolicyMeta(ch)).not.toBe(meta);
      }

      // TikTok Shop & Shopee: zero external URLs, zero Google Maps links, zero phone leak
      expect(
        O2O_CHANNEL_POLICY_META.TIKTOK_SHOP.forbidExternalUrls,
      ).toBe(true);
      expect(
        O2O_CHANNEL_POLICY_META.TIKTOK_SHOP.forbidGoogleMapsUrls,
      ).toBe(true);
      expect(
        O2O_CHANNEL_POLICY_META.TIKTOK_SHOP.defaultOrderCardFormat,
      ).toBe(OrderCardFormatType.TIKTOK_SHOP_ORDER_CARD);

      expect(
        O2O_CHANNEL_POLICY_META.SHOPEE_SHOP.forbidExternalUrls,
      ).toBe(true);
      expect(
        O2O_CHANNEL_POLICY_META.SHOPEE_SHOP.forbidGoogleMapsUrls,
      ).toBe(true);

      // Facebook Comment: 7-day Private Reply (168h), no public comment URLs
      expect(
        O2O_CHANNEL_POLICY_META.FACEBOOK_COMMENT.defaultReplyWindowHours,
      ).toBe(168);
      expect(
        O2O_CHANNEL_POLICY_META.FACEBOOK_COMMENT.forbidPublicCommentUrls,
      ).toBe(true);
      expect(
        O2O_CHANNEL_POLICY_META.FACEBOOK_COMMENT.supportsPrivateReply,
      ).toBe(true);

      // TikTok Business DM: 48h window + dual ZBS dispatch
      expect(
        O2O_CHANNEL_POLICY_META.TIKTOK_BUSINESS_DM.defaultReplyWindowHours,
      ).toBe(48);
      expect(
        O2O_CHANNEL_POLICY_META.TIKTOK_BUSINESS_DM.requiresDualZbsDispatch,
      ).toBe(true);
      expect(
        O2O_CHANNEL_POLICY_META.TIKTOK_BUSINESS_DM.defaultOrderCardFormat,
      ).toBe(OrderCardFormatType.TIKTOK_DM_PNG_PLUS_ZBS);
    });
  });

  describe('UPG-01 — Catalog Channel Listings & Shortlink Deep-Links', () => {
    it('validates CatalogChannelListingSchema, UpsertChannelListingRequestSchema, Shortlink & Lookup responses', () => {
      // Zero Layer-5 WAC / COGS fields
      for (const forbidden of [
        'wacVnd',
        'costPriceVnd',
        'unitCostSnapshotVnd',
        'cogsTotalVnd',
      ]) {
        expect(forbidden in CatalogChannelListingSchema.shape).toBe(false);
        expect(forbidden in UpsertChannelListingRequestSchema.shape).toBe(false);
      }

      const upsertReq = UpsertChannelListingRequestSchema.parse({
        productId: 'prod-ao-lua-001',
        variantId: 'var-kem-001',
        skuId: 'sku-kem-m-001',
        storefrontUrl: '/san-pham/ao-polo-nam-cool-touch',
        shopeeUrl: 'https://shopee.vn/ao-polo-nam-cool-touch-i.12345.67890',
        lazadaUrl: 'https://www.lazada.vn/products/ao-polo-nam-cool-touch-i9988.html',
        tiktokShopProductId: '1729384756102938',
      });
      expect(upsertReq.isActive).toBe(true);

      // Reject dangerous javascript: URLs
      expect(() =>
        UpsertChannelListingRequestSchema.parse({
          productId: 'prod-1',
          shopeeUrl: 'javascript:alert(1)',
        }),
      ).toThrow();
      expect(() =>
        UpsertChannelListingRequestSchema.parse({
          productId: 'prod-1',
          storefrontUrl: '//evil.example.com/phish',
        }),
      ).toThrow();

      const listing = CatalogChannelListingSchema.parse({
        id: 'lst-001',
        productId: 'prod-ao-lua-001',
        variantId: 'var-kem-001',
        skuId: 'sku-kem-m-001',
        skuCode: 'TV-SLK-KEM-M',
        storefrontUrl: 'https://tryvibe.vn/san-pham/ao-polo-nam-cool-touch',
        shopeeUrl: 'https://shopee.vn/ao-polo-nam-cool-touch-i.12345.67890',
        lazadaUrl: null,
        tiktokShopProductId: '1729384756102938',
        availableQty: 5,
        inStock: true,
        createdAt: '2026-12-24T06:00:00.000Z',
        updatedAt: '2026-12-24T06:00:00.000Z',
      });
      expect(listing.isActive).toBe(true);

      const shortlink = ChannelShortlinkSchema.parse({
        code: 'tvSlk01M',
        productId: 'prod-ao-lua-001',
        skuId: 'sku-kem-m-001',
        targetChannel: ChannelShortlinkTargetChannel.SHOPEE,
        targetUrl: 'https://shopee.vn/ao-polo-nam-cool-touch-i.12345.67890',
        shortUrl: '/go/tvSlk01M',
        sourceChannel: O2OInteractionChannel.ZALO_OA,
        sourceSessionId: 'sess-zalo-001',
        clickCount: 14,
        lastClickedAt: '2026-12-24T06:05:00.000Z',
        createdAt: '2026-12-24T06:00:00.000Z',
      });
      expect(shortlink.clickCount).toBe(14);

      const stats = ChannelShortlinkStatsSchema.parse({
        totalShortlinks: 1,
        totalClicks: 14,
        clicksBySourceChannel: { ZALO_OA: 14 },
        clicksByTargetChannel: { SHOPEE: 14 },
        topShortlinks: [shortlink],
        generatedAt: '2026-12-24T06:06:00.000Z',
      });
      expect(stats.totalClicks).toBe(14);

      const lookup = ChannelListingLookupResponseSchema.parse({
        sourceChannel: O2OInteractionChannel.ZALO_OA,
        items: [
          {
            productId: 'prod-ao-lua-001',
            skuId: 'sku-kem-m-001',
            availableQty: 5,
            inStock: true,
            linksHiddenDueToOutOfStock: false,
            storefrontUrl: 'https://tryvibe.vn/san-pham/ao-polo-nam-cool-touch',
            shopeeUrl: 'https://shopee.vn/ao-polo-nam-cool-touch-i.12345.67890',
            shortlinks: [shortlink],
          },
          {
            productId: 'prod-ao-lua-001',
            skuId: 'sku-kem-xl-001',
            availableQty: 0,
            inStock: false,
            linksHiddenDueToOutOfStock: true,
            storefrontUrl: null,
            shopeeUrl: null,
            shortlinks: [],
          },
        ],
        totalRequestedSkus: 2,
        inStockCount: 1,
        hiddenOutOfStockCount: 1,
        checkedAt: '2026-12-24T06:06:00.000Z',
      });
      expect(lookup.hiddenOutOfStockCount).toBe(1);
    });

    it('enforces Open-Redirect allowlist in isAllowedShortlinkTargetUrl', () => {
      expect(
        isAllowedShortlinkTargetUrl('http://localhost:3000/san-pham/ao-lua'),
      ).toBe(true);
      expect(
        isAllowedShortlinkTargetUrl('https://shopee.vn/product/123'),
      ).toBe(true);
      expect(
        isAllowedShortlinkTargetUrl('https://www.lazada.vn/products/abc'),
      ).toBe(true);
      expect(
        isAllowedShortlinkTargetUrl('https://shop.tiktok.com/view/product/123'),
      ).toBe(true);
      expect(
        isAllowedShortlinkTargetUrl('https://tryvibe.vn/san-pham/vay-midi'),
      ).toBe(true);

      // Blocked evil / spoofed / non-HTTP URLs
      expect(isAllowedShortlinkTargetUrl('https://evil-shopee.vn/phish')).toBe(
        false,
      );
      expect(
        isAllowedShortlinkTargetUrl('https://shopee.vn.evil.com/phish'),
      ).toBe(false);
      expect(
        isAllowedShortlinkTargetUrl('https://user:pass@shopee.vn/phish'),
      ).toBe(false);
      expect(isAllowedShortlinkTargetUrl('javascript:alert(1)')).toBe(false);
      expect(isAllowedShortlinkTargetUrl('ftp://tryvibe.vn/file')).toBe(false);
    });
  });

  describe('UPG-01 — Showroom Geo Metadata, Availability & Haversine Math', () => {
    it('computes accurate Haversine distance between HCMC districts', () => {
      // Zero distance for identical points
      expect(
        computeHaversineDistanceKm(10.7769, 106.7009, 10.7769, 106.7009),
      ).toBe(0);

      // District 1 (Ben Thanh ~10.7725, 106.6980) -> Thu Duc (Vincom ~10.8505, 106.7652): ~11.3 km
      const distKm = computeHaversineDistanceKm(
        10.7725,
        106.698,
        10.8505,
        106.7652,
      );
      expect(distKm).toBeGreaterThan(10);
      expect(distKm).toBeLessThan(13);
    });

    it('validates ShowroomGeoSchema, UpsertShowroomGeoRequestSchema, Query & Geo-Fallback Result', () => {
      const geo = ShowroomGeoSchema.parse({
        warehouseId: 'wh-hcm-q1',
        warehouseCode: 'SR-HCM-Q1',
        warehouseName: 'Showroom TryVibe Quận 1 — Đồng Khởi',
        isPublicShowroom: true,
        provinceCity: 'TP. Hồ Chí Minh',
        districtName: 'Quận 1',
        streetAddress: '128 Đồng Khởi, Phường Bến Nghé, Quận 1, TP.HCM',
        googleMapsUrl: 'https://maps.google.com/?q=10.7769,106.7009',
        latitude: 10.7769,
        longitude: 106.7009,
      });
      expect(geo.openingHoursVi).toContain('09:00');

      // Upsert rejects half lat/lng coordinate pair
      expect(() =>
        UpsertShowroomGeoRequestSchema.parse({
          provinceCity: 'TP. Hồ Chí Minh',
          districtName: 'Thủ Đức',
          latitude: 10.85,
        }),
      ).toThrow();

      // Query requires at least one product/variant/sku identifier
      expect(() =>
        ShowroomAvailabilityQuerySchema.parse({
          districtQuery: 'Thủ Đức',
        }),
      ).toThrow();

      const validQuery = ShowroomAvailabilityQuerySchema.parse({
        productId: 'prod-ao-lua-001',
        districtQuery: 'Thủ Đức',
        provinceQuery: 'TP. Hồ Chí Minh',
        channel: O2OInteractionChannel.ZALO_OA,
      });
      expect(validQuery.maxFallbacks).toBe(3);

      const fallbackBranch = ShowroomStockBranchSchema.parse({
        warehouseId: 'wh-hcm-bt',
        warehouseCode: 'SR-HCM-BT',
        warehouseName: 'Showroom TryVibe Bình Thạnh',
        provinceCity: 'TP. Hồ Chí Minh',
        districtName: 'Bình Thạnh',
        streetAddress: '208 Nguyễn Hữu Cảnh, Bình Thạnh, TP.HCM',
        googleMapsUrl: 'https://maps.google.com/?q=10.7942,106.7218',
        latitude: 10.7942,
        longitude: 106.7218,
        distanceKm: 6.45,
        availableQty: 4,
        isRequestedArea: false,
        eligibleForZeroVndHold: true,
        availableSkus: [
          {
            skuId: 'sku-kem-m-001',
            skuCode: 'TV-SLK-KEM-M',
            colorName: 'Kem',
            sizeCode: 'M',
            availableQty: 4,
            eligibleForZeroVndHold: true,
          },
        ],
      });

      const result = ShowroomAvailabilityResultSchema.parse({
        productId: 'prod-ao-lua-001',
        productName: 'Áo Polo Nam Cool-Touch Đen',
        requestedProvince: 'TP. Hồ Chí Minh',
        requestedDistrict: 'Thủ Đức',
        requestedAreaHasStock: false,
        requestedAreaMatch: null,
        nearestFallbacks: [fallbackBranch],
        totalAvailableAcrossShowrooms: 4,
        channel: O2OInteractionChannel.ZALO_OA,
        checkedAt: '2026-12-24T06:06:00.000Z',
      });
      expect(result.requestedAreaHasStock).toBe(false);
      expect(result.nearestFallbacks).toHaveLength(1);
      expect(result.disclaimerVi).toContain('0₫');
    });
  });

  describe('UPG-02 — 0-VND In-Store Reservation (RESERVE_IN_STORE) & Anti-Hoarding Policy', () => {
    it('enforces exact DEFAULT_IN_STORE_RESERVATION_POLICY anti-hoarding thresholds', () => {
      expect(
        InStoreReservationPolicySchema.parse(DEFAULT_IN_STORE_RESERVATION_POLICY),
      ).toEqual({
        maxActiveHoldsPerPhone: 2,
        maxSkusPerHold: 3,
        defaultHoldHours: 24,
        maxHoldHours: 48,
        minBranchAvailableQty: 2,
        blockFlashSale: true,
        noShowStrikeThreshold: 2,
        noShowStrikeWindowDays: 30,
        noShowBlockDays: 7,
      });

      // Invalid policy: defaultHoldHours > maxHoldHours must fail
      expect(() =>
        InStoreReservationPolicySchema.parse({
          ...DEFAULT_IN_STORE_RESERVATION_POLICY,
          defaultHoldHours: 48,
          maxHoldHours: 24,
        }),
      ).toThrow();

      expect(ALL_IN_STORE_RESERVATION_STATUSES).toEqual([
        'HOLDING',
        'CHECKED_IN',
        'EXPIRED_RELEASED',
        'CANCELLED_BY_CUSTOMER',
      ]);
      for (const st of ALL_IN_STORE_RESERVATION_STATUSES) {
        expect(InStoreReservationStatusSchema.parse(st)).toBe(st);
      }

      expect(
        InStoreReservationAntiHoardViolationCodeSchema.parse(
          InStoreReservationAntiHoardViolationCode.NO_SHOW_TEMP_BLOCKED,
        ),
      ).toBe('NO_SHOW_TEMP_BLOCKED');
    });

    it('validates CreateInStoreReservationRequestSchema & InStoreReservationResponseSchema with zero client pricing', () => {
      // Zero client price fields allowed on request schema
      for (const forbidden of ['unitPriceVnd', 'totalAmountVnd', 'depositVnd']) {
        expect(forbidden in CreateInStoreReservationRequestSchema.shape).toBe(
          false,
        );
      }

      const req = CreateInStoreReservationRequestSchema.parse({
        pickupWarehouseId: 'wh-hcm-bt',
        reservationChannel: O2OInteractionChannel.FACEBOOK_MESSENGER,
        customerName: 'Nguyễn Minh Thư',
        customerPhone: '0909 123 456',
        items: [
          { skuId: 'sku-kem-m-001', qty: 1 },
          { skuId: 'sku-kem-l-001', qty: 1 },
        ],
      });
      expect(req.holdHours).toBe(24);
      expect(req.items).toHaveLength(2);

      // Exceeding maxSkusPerHold (3) must fail
      expect(() =>
        CreateInStoreReservationRequestSchema.parse({
          pickupWarehouseId: 'wh-hcm-bt',
          customerName: 'Khách găm hàng',
          customerPhone: '0909123456',
          items: [
            { skuId: 's1', qty: 1 },
            { skuId: 's2', qty: 1 },
            { skuId: 's3', qty: 1 },
            { skuId: 's4', qty: 1 },
          ],
        }),
      ).toThrow();

      // Exceeding maxHoldHours (48) or invalid phone must fail
      expect(() =>
        CreateInStoreReservationRequestSchema.parse({
          pickupWarehouseId: 'wh-hcm-bt',
          customerName: 'Khách test',
          customerPhone: 'not-a-phone',
          items: [{ skuId: 's1', qty: 1 }],
        }),
      ).toThrow();

      expect(() =>
        CreateInStoreReservationRequestSchema.parse({
          pickupWarehouseId: 'wh-hcm-bt',
          customerName: 'Khách test',
          customerPhone: '0909123456',
          holdHours: 72,
          items: [{ skuId: 's1', qty: 1 }],
        }),
      ).toThrow();

      const res = InStoreReservationResponseSchema.parse({
        orderId: 'ord-rsv-uuid-001',
        orderCode: 'ORD-RSV-20261224-0001',
        reservationId: 'res-uuid-001',
        estimatedTotalVnd: 1_290_000,
        reservationStatus: InStoreReservationStatus.HOLDING,
        reservationChannel: O2OInteractionChannel.FACEBOOK_MESSENGER,
        pickupWarehouseId: 'wh-hcm-bt',
        pickupWarehouseCode: 'SR-HCM-BT',
        pickupWarehouseName: 'Showroom TryVibe Bình Thạnh',
        pickupAddressVi: '208 Nguyễn Hữu Cảnh, Bình Thạnh, TP.HCM',
        googleMapsUrl: 'https://maps.google.com/?q=10.7942,106.7218',
        maskedCustomerPhone: '090***456',
        customerName: 'Nguyễn Minh Thư',
        items: [
          {
            skuId: 'sku-kem-m-001',
            skuCode: 'TV-SLK-KEM-M',
            productId: 'prod-ao-lua-001',
            productName: 'Áo Polo Nam Cool-Touch Đen',
            colorName: 'Kem',
            sizeCode: 'M',
            qty: 1,
            unitPriceVnd: 1_290_000,
          },
        ],
        holdHours: 24,
        reservationExpiresAt: '2026-12-25T06:06:00.000Z',
        lookupUrl: '/tra-cuu-don-hang?code=ORD-RSV-20261224-0001',
        createdAt: '2026-12-24T06:06:00.000Z',
      });
      expect(res.paymentMethod).toBe('RESERVE_IN_STORE');
      expect(res.depositRequiredVnd).toBe(0);
    });
  });

  describe('UPG-03 — 6-Frontline Omnichannel Order Confirmation Card Dispatcher', () => {
    it('validates all 6 OrderCardFormatType values, payload, and dispatch result including TikTok DM dual ZBS', () => {
      expect(ALL_ORDER_CARD_FORMAT_TYPES).toEqual([
        'ZALO_ZBS_TEMPLATE',
        'META_UTILITY_ORDER_MANAGEMENT',
        'FB_COMMENT_PRIVATE_REPLY',
        'TIKTOK_SHOP_ORDER_CARD',
        'TIKTOK_DM_PNG_PLUS_ZBS',
        'WEB_RICH_CARD',
      ]);
      for (const fmt of ALL_ORDER_CARD_FORMAT_TYPES) {
        expect(OrderCardFormatTypeSchema.parse(fmt)).toBe(fmt);
      }

      const payload = OmnichannelOrderCardPayloadSchema.parse({
        orderId: 'ord-rsv-uuid-002',
        orderCode: 'ORD-RSV-20261224-0002',
        orderType: 'RESERVE_IN_STORE',
        channel: O2OInteractionChannel.TIKTOK_BUSINESS_DM,
        formatType: OrderCardFormatType.TIKTOK_DM_PNG_PLUS_ZBS,
        sessionId: 'sess-ttdm-001',
        externalThreadId: 'ttdm-conv-8899',
        customerName: 'Trần Khánh Linh',
        maskedCustomerPhone: '098***112',
        zaloZbsPhoneHash: 'a'.repeat(64),
        zbsFallbackRequested: true,
        statusLabelVi: 'Đang giữ hàng tại Showroom (0₫)',
        paymentMethodLabelVi: 'Giữ hàng tại cửa hàng (Cọc 0 VNĐ)',
        depositRequiredVnd: 0,
        totalAmountVnd: 1_550_000,
        pickupWarehouseCode: 'SR-HCM-Q1',
        pickupWarehouseName: 'Showroom TryVibe Quận 1',
        pickupAddressVi: '128 Đồng Khởi, Quận 1, TP.HCM',
        reservationExpiresAt: '2026-12-25T06:06:00.000Z',
        lookupUrl: 'https://tryvibe.vn/tra-cuu-don-hang?code=ORD-RSV-20261224-0002',
        cardPngUrl: 'http://127.0.0.1:9000/atelier-public/cards/ORD-RSV-0002.png',
        items: [
          {
            skuCode: 'TV-DRS-SILK-M',
            productName: 'Quần Jeans Nam Regular Xanh Đậm',
            colorName: 'Kem',
            sizeCode: 'M',
            qty: 1,
            unitPriceVnd: 1_550_000,
          },
        ],
        isSandboxDryRun: true,
        createdAt: '2026-12-24T06:06:00.000Z',
      });
      expect(payload.zbsFallbackRequested).toBe(true);

      const dispatchResult = OrderCardDispatchResultSchema.parse({
        dispatchId: 'disp-001',
        orderId: payload.orderId,
        orderCode: payload.orderCode,
        channel: payload.channel,
        formatType: payload.formatType,
        status: OrderCardDispatchStatus.SANDBOX_DRYRUN,
        isSandboxDryRun: true,
        secondaryZbsDispatched: true,
        secondaryZbsMessageId: 'zbs-dryrun-001',
        cardPngUrl: payload.cardPngUrl,
        payloadPreview: payload,
        dispatchedAt: '2026-12-24T06:06:02.000Z',
      });
      expect(dispatchResult.secondaryZbsDispatched).toBe(true);
    });
  });

  describe('UPG-04 — Shadow Learning Quorum Policy, NLU Synonyms & RAG channel_scope', () => {
    it('validates RagChannelScope (ALL_CHANNELS + 7 channels), statuses & quorum threshold math', () => {
      expect(ALL_RAG_CHANNEL_SCOPES).toHaveLength(8);
      expect(ALL_RAG_CHANNEL_SCOPES[0]).toBe('ALL_CHANNELS');
      for (const scope of ALL_RAG_CHANNEL_SCOPES) {
        expect(RagChannelScopeSchema.parse(scope)).toBe(scope);
      }

      expect(normalizeRagChannelScope('all')).toBe(RagChannelScope.ALL_CHANNELS);
      expect(normalizeRagChannelScope('global')).toBe(
        RagChannelScope.ALL_CHANNELS,
      );
      expect(normalizeRagChannelScope('fb-comment')).toBe(
        RagChannelScope.FACEBOOK_COMMENT,
      );
      expect(normalizeRagChannelScope('tiktok-dm')).toBe(
        RagChannelScope.TIKTOK_BUSINESS_DM,
      );
      expect(normalizeRagChannelScope(undefined)).toBe(
        RagChannelScope.ALL_CHANNELS,
      );

      expect(ALL_RAG_APPROVAL_STATUSES).toEqual([
        'ACTIVE',
        'DRAFT_PENDING_REVIEW',
        'REJECTED',
      ]);
      for (const s of ALL_RAG_APPROVAL_STATUSES) {
        expect(RagApprovalStatusSchema.parse(s)).toBe(s);
      }

      expect(ALL_NLU_SYNONYM_STATUSES).toEqual([
        'CANDIDATE',
        'ACTIVE',
        'ROLLED_BACK',
      ]);
      for (const s of ALL_NLU_SYNONYM_STATUSES) {
        expect(NluSynonymStatusSchema.parse(s)).toBe(s);
      }

      expect(
        ShadowLearningQuorumPolicySchema.parse(
          DEFAULT_SHADOW_LEARNING_QUORUM_POLICY,
        ),
      ).toEqual({
        minDistinctCustomers: 3,
        minDistinctStaff: 2,
        ttlDays: 90,
        dedupCosineThreshold: 0.9,
      });

      // Multi-source quorum protection (>= 3 distinct customers AND >= 2 distinct staff)
      expect(isShadowLearningQuorumSatisfied(2, 2)).toBe(false);
      expect(isShadowLearningQuorumSatisfied(3, 1)).toBe(false);
      expect(isShadowLearningQuorumSatisfied(3, 2)).toBe(true);
      expect(isShadowLearningQuorumSatisfied(5, 3)).toBe(true);
    });

    it('validates NluSynonymMappingSchema, ShadowLearningDraftRagSchema & ReviewDraftRagActionSchema', () => {
      const synonym = NluSynonymMappingSchema.parse({
        id: 'syn-001',
        slangPhrase: 'quần bò ống rộng màu chàm',
        canonicalQuery: 'Quần Jeans Nam F5 Baggy Xanh Indigo',
        targetSkuIds: ['sku-kem-s', 'sku-kem-m'],
        distinctCustomerHashes: ['1'.repeat(64), '2'.repeat(64), '3'.repeat(64)],
        distinctStaffIds: ['staff-01', 'staff-02'],
        distinctCustomerCount: 3,
        distinctStaffCount: 2,
        channelSources: [
          O2OInteractionChannel.FACEBOOK_COMMENT,
          O2OInteractionChannel.TIKTOK_BUSINESS_DM,
        ],
        status: NluSynonymStatus.ACTIVE,
        quorumMet: true,
        boostWeight: 0.25,
        expiresAt: '2027-03-24T06:00:00.000Z',
        activatedAt: '2026-12-24T06:00:00.000Z',
        createdAt: '2026-12-20T06:00:00.000Z',
        updatedAt: '2026-12-24T06:00:00.000Z',
      });
      expect(synonym.status).toBe('ACTIVE');

      const rollback = RollbackNluSynonymRequestSchema.parse({
        reason: 'Từ lóng gây nhiễu kết quả tìm quần jeans nam',
      });
      expect(rollback.reason).toContain('nhiễu');

      const draftRag = ShadowLearningDraftRagSchema.parse({
        id: 'rag-draft-001',
        title: 'Chính sách giữ mẫu 0₫ tại Showroom Thủ Đức & Bình Thạnh',
        questionSummaryVi: 'Khách hỏi đặt giữ áo khoác nam tại Showroom có phải cọc không?',
        answerContentRedactedVi:
          'Dạ TryVibe hỗ trợ giữ mẫu 0 VNĐ trong 24 giờ tại Showroom còn sẵn từ 2 sản phẩm trở lên (tối đa 3 SKU/đơn, không áp dụng Flash Sale).',
        channelScope: RagChannelScope.ALL_CHANNELS,
        approvalStatus: RagApprovalStatus.DRAFT_PENDING_REVIEW,
        sourceChannel: O2OInteractionChannel.ZALO_OA,
        sourceSessionId: 'sess-zalo-991',
        piiMaskingVerified: true,
        duplicateCandidateDocId: 'rag-doc-existing-01',
        duplicateCosineSimilarity: 0.92,
        suggestedMergeAction: 'MERGE_EXISTING',
        createdAt: '2026-12-24T06:00:00.000Z',
        updatedAt: '2026-12-24T06:00:00.000Z',
      });
      expect(draftRag.piiMaskingVerified).toBe(true);
      expect(draftRag.suggestedMergeAction).toBe('MERGE_EXISTING');

      // Review action: APPROVE succeeds without mergeTargetDocId
      const approve = ReviewDraftRagActionSchema.parse({
        action: ReviewDraftRagActionType.APPROVE,
        channelScope: RagChannelScope.ZALO_OA,
        reviewNote: 'Nội dung chính xác, duyệt kích hoạt',
      });
      expect(approve.action).toBe('APPROVE');

      // Review action: MERGE_INTO_EXISTING requires mergeTargetDocId
      expect(() =>
        ReviewDraftRagActionSchema.parse({
          action: ReviewDraftRagActionType.MERGE_INTO_EXISTING,
        }),
      ).toThrow();

      const merge = ReviewDraftRagActionSchema.parse({
        action: ReviewDraftRagActionType.MERGE_INTO_EXISTING,
        mergeTargetDocId: 'rag-doc-existing-01',
        channelScope: RagChannelScope.ALL_CHANNELS,
      });
      expect(merge.mergeTargetDocId).toBe('rag-doc-existing-01');
    });
  });
});
