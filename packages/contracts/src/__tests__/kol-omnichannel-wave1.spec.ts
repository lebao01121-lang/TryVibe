import { describe, expect, it } from 'vitest';
import {
  AffiliateAttributionSource,
  AffiliateAttributionSourceSchema,
  CatalogChannelListingSchema,
  CreateKolProductKpiContractInputSchema,
  CreateKolViewRewardRuleInputSchema,
  IssueKolPortalTokenResponseDtoSchema,
  KolPayoutSettlementSchema,
  MirrorExternalOrderRequestSchema,
  OmnichannelDisplayConfigSchema,
  OmnichannelOAuthCallbackResultSchema,
  OmnichannelOAuthStartResponseSchema,
  PlatformProductRevenueRowDtoSchema,
  PublicKolPortalSnapshotDtoSchema,
  ReviewKolVideoSubmissionInputSchema,
  SubmitKolPortalVideoInputSchema,
  SyncMarketplaceOrdersRequestSchema,
  UpdateFacebookMessengerConnectorInputSchema,
  UpdateShopeeShopConnectorInputSchema,
  UpdateTiktokShopConnectorInputSchema,
  UpdateZaloOaConnectorInputSchema,
} from '../index';

describe('@atelier/contracts — Wave 1 Omnichannel Vault, BI & KOL Stage 2/3 Schemas', () => {
  it('validates 4-platform vault fields, OAuth start/callback, marketplace sync & SKU mappings', () => {
    const now = new Date().toISOString();
    expect(
      UpdateFacebookMessengerConnectorInputSchema.parse({
        enabled: true,
        appId: 'fb-app-1',
        appSecret: 'fb-sec',
        pageId: '109283',
        accessToken: 'EAAG...',
        webhookSecret: 'wh-sec',
        verifyToken: 'vt-1',
        connectedAccountName: 'TryVibe Official Page',
        oauthConnectedAt: now,
      }).connectedAccountName,
    ).toBe('TryVibe Official Page');

    expect(
      UpdateZaloOaConnectorInputSchema.parse({
        oaId: 'zalo-oa-1',
        appId: 'zalo-app-1',
        webhookSecret: 'z-wh',
        tokenExpiresAt: now,
      }).oaId,
    ).toBe('zalo-oa-1');

    expect(
      UpdateShopeeShopConnectorInputSchema.parse({
        partnerId: '2001',
        shopId: '8899',
        webhookSecret: 'sp-wh',
      }).shopId,
    ).toBe('8899');

    expect(
      UpdateTiktokShopConnectorInputSchema.parse({
        appKey: 'tt-key',
        shopId: 'tt-shop-1',
        refreshToken: 'tt-ref',
      }).shopId,
    ).toBe('tt-shop-1');

    const display = OmnichannelDisplayConfigSchema.parse({
      shopeeShopSummary: {
        enabled: true,
        connected: true,
        accountId: '8899',
        connectedAccountName: 'TryVibe Shopee Mall',
        configuredSecrets: { accessToken: true },
        maskedHints: { accessToken: '••••9988' },
      },
    });
    expect(display.shopeeShopSummary?.connected).toBe(true);

    expect(
      OmnichannelOAuthStartResponseSchema.parse({
        platform: 'SHOPEE_SHOP',
        routeSlug: 'shopee',
        authorizationUrl: 'https://partner.shopeemobile.com/api/v2/shop/auth_partner',
        state: '0123456789abcdef0123456789abcdef',
        redirectUri: 'https://localhost:3001/api/v1/admin/omnichannel/oauth/shopee/callback',
        expiresAt: now,
      }).routeSlug,
    ).toBe('shopee');

    expect(
      OmnichannelOAuthCallbackResultSchema.parse({
        ok: true,
        platform: 'TIKTOK_SHOP',
        routeSlug: 'tiktok-shop',
        connectedAccountId: 'tt-1',
        connectedAccountName: 'TryVibe TikTok Official',
        oauthConnectedAt: now,
        messageVi: 'Kết nối TikTok Shop thành công.',
      }).ok,
    ).toBe(true);

    const syncReq = SyncMarketplaceOrdersRequestSchema.parse({});
    expect(syncReq.sinceHours).toBe(72);

    const mirrorReq = MirrorExternalOrderRequestSchema.parse({
      orderChannel: 'TIKTOK_SHOP',
      externalOrderSn: 'TT-20261228-001',
      subtotalVnd: 590000,
      platformFeeVnd: 41300,
      grandTotalVnd: 590000,
      externalCreatorHandle: '@linh.stylist',
      affiliateCode: 'KOL_LINH',
      items: [
        {
          skuId: 'sku-1',
          skuCode: 'TV-SM-M',
          tiktokShopProductId: '1729384',
          tiktokShopSkuId: '8827364',
          productName: 'Áo Sơ Mi Lụa TryVibe',
          colorName: 'Kem',
          sizeCode: 'M',
          qty: 1,
          unitPriceVnd: 590000,
        },
      ],
    });
    expect(mirrorReq.platformFeeVnd).toBe(41300);
    expect(mirrorReq.externalCreatorHandle).toBe('@linh.stylist');

    const listing = CatalogChannelListingSchema.parse({
      id: 'lst-1',
      productId: 'prod-1',
      shopeeItemId: '2918273',
      shopeeModelId: '99182',
      tiktokShopProductId: '1729384',
      tiktokShopSkuId: '8827364',
      createdAt: now,
      updatedAt: now,
    });
    expect(listing.shopeeModelId).toBe('99182');
    expect(listing.tiktokShopSkuId).toBe('8827364');
  });

  it('validates Stage 1.2 BI PlatformProductRevenueRowDto with Layer-5 nullable COGS/profit', () => {
    const redactedRow = PlatformProductRevenueRowDtoSchema.parse({
      productId: 'prod-1',
      productName: 'Áo Sơ Mi Lụa TryVibe',
      categorySlug: 'ao-so-mi',
      categoryName: 'Áo Sơ Mi',
      skuId: 'sku-1',
      skuCode: 'TV-SM-M',
      orderChannel: 'SHOPEE_SHOP',
      soldQty: 12,
      grossMerchandiseVnd: 7080000,
      discountAndPlatformFeeVnd: 780000,
      platformFeeVnd: 530000,
      discountVnd: 250000,
      netShopPayoutVnd: 6300000,
      cogsVnd: null,
      grossProfitVnd: null,
      costRedacted: true,
    });
    expect(redactedRow.netShopPayoutVnd).toBe(6300000);
    expect(redactedRow.cogsVnd).toBeNull();
  });

  it('validates Stage 2 & Stage 3 KOL KPI, View Rewards, Settlement & Zero-PII Public Portal DTOs', () => {
    const now = new Date().toISOString();
    expect(AffiliateAttributionSourceSchema.parse(AffiliateAttributionSource.MARKETPLACE_CREATOR)).toBe(
      'MARKETPLACE_CREATOR',
    );

    const kpiInput = CreateKolProductKpiContractInputSchema.parse({
      affiliateId: 'aff-1',
      titleVi: 'Thưởng doanh số Áo Khoác Tweed Đông 2026',
      scopeType: 'PRODUCT',
      targetProductIds: ['prod-1'],
      milestones: [
        { tierOrder: 1, targetSoldQty: 20, bonusVnd: 1500000, labelVi: 'Mốc 20 áo hoàn tất' },
      ],
      returnEscrowDays: 14,
    });
    expect(kpiInput.milestones[0]?.targetSoldQty).toBe(20);

    const viewRule = CreateKolViewRewardRuleInputSchema.parse({
      titleVi: 'Chiến dịch Hashtag #tryvibe Tết 2027',
      viewTiers: [{ minViews: 50000, rewardVnd: 1000000, labelVi: 'Đạt 50.000 lượt xem thực' }],
    });
    expect(viewRule.requiredHashtags).toEqual(['#tryvibe']);

    expect(() =>
      SubmitKolPortalVideoInputSchema.parse({
        platform: 'TIKTOK',
        videoUrl: 'http://insecure.example.com/v/123',
      }),
    ).toThrow();

    const submitOk = SubmitKolPortalVideoInputSchema.parse({
      platform: 'TIKTOK',
      videoUrl: 'https://www.tiktok.com/@kol/video/745000111222',
      captionText: 'Phối đồ Tết cùng #tryvibe',
    });
    expect(submitOk.platform).toBe('TIKTOK');

    expect(
      ReviewKolVideoSubmissionInputSchema.parse({
        payoutStatus: 'APPROVED_FOR_PAYOUT',
        reviewNoteVi: 'Đã đối soát lượt xem và tỷ lệ tương tác hợp lệ.',
      }).payoutStatus,
    ).toBe('APPROVED_FOR_PAYOUT');

    const issued = IssueKolPortalTokenResponseDtoSchema.parse({
      tokenId: 'tok-1',
      affiliateId: 'aff-1',
      affiliateCode: 'KOL_LINH',
      rawToken: 'a1b2c3d4e5f60718293a4b5c6d7e8f901122334455667788',
      tokenPrefix: 'a1b2c3d4e5',
      portalPath: '/kol-portal/a1b2c3d4e5f60718293a4b5c6d7e8f901122334455667788',
      expiresAt: now,
      createdAt: now,
    });
    expect(issued.tokenPrefix).toBe('a1b2c3d4e5');

    const snapshot = PublicKolPortalSnapshotDtoSchema.parse({
      profile: {
        affiliateId: 'aff-1',
        code: 'KOL_LINH',
        displayName: 'Linh Stylist',
        channelType: 'TIKTOK',
        commissionRateBps: 1000,
        // Extra PII/Layer-5 fields MUST be stripped by Zod object parsing!
        bankAccountNo: '001122334455',
        taxCodeOrCccd: '001099001122',
        seedingCogsVnd: 280000,
      },
      summary: {
        qualifiedSoldUnits: 18,
      },
      tokenExpiresAt: now,
      generatedAt: now,
    });
    expect('bankAccountNo' in snapshot.profile).toBe(false);
    expect('taxCodeOrCccd' in snapshot.profile).toBe(false);
    expect('seedingCogsVnd' in snapshot.profile).toBe(false);

    const settlement = KolPayoutSettlementSchema.parse({
      id: 'st-1',
      settlementCode: 'QT-KOL-20261228-0001',
      affiliateId: 'aff-1',
      commissionApprovedVnd: 1200000,
      kpiBonusVnd: 1500000,
      viewBonusVnd: 1000000,
      kpiContractIds: ['kpi-1'],
      videoSubmissionIds: ['vid-1'],
      grossPayoutVnd: 3700000,
      pitTaxWithheldVnd: 370000,
      netPayoutVnd: 3330000,
      status: 'APPROVED',
      createdAt: now,
      updatedAt: now,
    });
    expect(settlement.viewBonusVnd).toBe(1000000);
    expect(settlement.kpiContractIds).toEqual(['kpi-1']);
  });
});
