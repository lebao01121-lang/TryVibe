import { describe, expect, it } from 'vitest';
import {
  ALL_PERMISSIONS,
  ALL_ROLES,
  AddWishlistItemSchema,
  AdminAdjustLoyaltyPointsSchema,
  AdminCreateOrderSchema,
  AffiliateChannelType,
  AffiliateChannelTypeSchema,
  AffiliateCommissionDtoSchema,
  AffiliateCommissionRecordedPayloadSchema,
  AffiliateCommissionStatus,
  AffiliateCommissionStatusSchema,
  AffiliateStatus,
  AffiliateStatusSchema,
  AttributionAnalyticsDtoSchema,
  AutomationChannelPriority,
  AutomationChannelPrioritySchema,
  AutomationEnrollmentDtoSchema,
  AutomationEnrollmentStatus,
  AutomationEnrollmentStatusSchema,
  AutomationFlowCode,
  AutomationFlowCodeSchema,
  AutomationFlowDtoSchema,
  BackInStockSubscribeSchema,
  COLOR_FAMILY_CATALOG,
  CampaignStatus,
  CampaignStatusSchema,
  CampaignType,
  CampaignTypeSchema,
  CatalogPriceDroppedPayloadSchema,
  CatalogProductListResponseDtoSchema,
  CategoryDtoSchema,
  CheckoutSubmitDtoSchema,
  CreateAffiliatePayoutSchema,
  CreateAffiliateSchema,
  CreateCampaignSchema,
  CreateFlashSaleSchema,
  CreateMarketingBroadcastSchema,
  CreatePromoBannerSchema,
  CreatePromotionDtoSchema,
  CreateReviewRequestSchema,
  CustomerChannelPreferencesSchema,
  CustomerRfmSnapshotDtoSchema,
  CustomerWishlistItemDtoSchema,
  DomainEventSchemas,
  EVENT_NAMES,
  EvaluatePromotionDtoSchema,
  EvaluatePromotionResultDtoSchema,
  EventNameSchema,
  FlashSaleActivatedPayloadSchema,
  FlashSaleEventDtoSchema,
  FlashSaleItemDtoSchema,
  FlashSaleStatus,
  FlashSaleStatusSchema,
  GenerateVoucherCodesSchema,
  InventoryStockReplenishedPayloadSchema,
  KolAffiliateDtoSchema,
  LAYER5_RESTRICTED_FIELD_KEYS,
  LookbookCollectionType,
  LookbookCollectionTypeSchema,
  LookbookHotspotDtoSchema,
  LoyaltyPointLedgerDtoSchema,
  LoyaltyPointsChangedPayloadSchema,
  LoyaltyTier,
  LoyaltyTierSchema,
  LoyaltyTxType,
  LoyaltyTxTypeSchema,
  LoyaltyWalletDtoSchema,
  MarginGuardResultSchema,
  MarketingBroadcastDtoSchema,
  MarketingCampaignDtoSchema,
  NewsletterSubscribeSchema,
  OrderDtoSchema,
  PartnerSeasonalDemandSignalDtoSchema,
  PaymentMethod,
  Permission,
  PermissionSchema,
  PixelEventSchema,
  PnlWaterfallResponseSchema,
  PriceDropSubscribeSchema,
  ProductSpuDtoSchema,
  PromoBannerDtoSchema,
  PromoBannerPlacement,
  PromoBannerPlacementSchema,
  PromotionDtoSchema,
  PromotionRuleJsonbSchema,
  PromotionStackingGroup,
  PromotionStackingGroupSchema,
  ROLE_DISPLAY_LABELS_VI,
  RfmSegment,
  RfmSegmentSchema,
  RmaRefundApprovedPayloadSchema,
  Role,
  STAGE8_DOMAIN_EVENT_SCHEMAS,
  STAGE8_EVENT_ROUTING_KEYS,
  ShippingMethod,
  TrackAttributionSchema,
  UpdateAffiliateSchema,
  UpdateAutomationFlowSchema,
  UpdateCampaignSchema,
  UpsertLookbookHotspotsSchema,
  VerifiedReviewDtoSchema,
  VoucherCodePoolDtoSchema,
  ApprovePromotionHitlDtoSchema,
  ApprovePromotionHitlResultSchema,
  AssetInActiveCampaignErrorSchema,
  AssetUsageCheckResponseSchema,
  CampaignExtendInputSchema,
  CampaignExtendResultSchema,
  CampaignKillSwitchInputSchema,
  CampaignKillSwitchResultSchema,
  CampaignSyncStatusInputSchema,
  CampaignTrueNetRoasSchema,
  CampaignWorkspaceDtoSchema,
  CreateKolPayoutSettlementInputSchema,
  CreateKolSeedingShipmentInputSchema,
  CreateSocialPostInputSchema,
  DirectMediaUploadInputSchema,
  DirectMediaUploadResultSchema,
  EditorialArticleSchema,
  EditorialArticleStatus,
  EditorialArticleStatusSchema,
  EditorialBlockSchema,
  EditorialBlockType,
  GenerateAiCopyInputSchema,
  GenerateAiCopyResultSchema,
  GrantKolVipPerkInputSchema,
  GrantKolVipPerkResultSchema,
  HERO_VIDEO_ALLOWED_MIME_TYPES,
  HERO_VIDEO_MAX_SIZE_BYTES,
  HeroDisplayMode,
  HeroDisplayModeSchema,
  HeroHotspotSchema,
  HeroMoodOverlaySchema,
  HeroPreviewTokenRequestSchema,
  HeroPreviewTokenResponseSchema,
  HeroSlotKind,
  HeroSlotKindSchema,
  HeroSlotStatus,
  HeroSlotStatusSchema,
  HeroStageSlotSchema,
  HomeStageResponseSchema,
  KOL_PIT_RATE,
  KOL_PIT_THRESHOLD_VND,
  KolAffiliateSchema,
  KolDeliverableStatus,
  KolDeliverableStatusSchema,
  KolPayoutSettlementSchema,
  KolSeedingShipmentSchema,
  KolSettlementStatus,
  KolSettlementStatusSchema,
  KolTierLevel,
  KolTierLevelSchema,
  LookbookHotspotSchema,
  MarkKolSettlementPaidInputSchema,
  MarketingAuditAction,
  MediaAssetType,
  OnAssetDeletedCallbackInputSchema,
  OnAssetDeletedCallbackResultSchema,
  OnVideoMissingPolicy,
  OnVideoMissingPolicySchema,
  OrderChannel,
  PromoPosterGenerateInputSchema,
  PromoPosterGenerateResultSchema,
  PromoStatus,
  PromoStatusSchema,
  PublishSocialPostInputSchema,
  RedactedCampaignTrueNetRoasSchema,
  ResolveAffiliateByVoucherResultSchema,
  STAGE8_MARKETING_RESTRICTED_FIELD_KEYS,
  SocialPlatform,
  SocialPlatformSchema,
  SocialPostSchema,
  SocialPostStatus,
  SocialPostStatusSchema,
  SocialPublishMode,
  SocialPublishModeSchema,
  TestSocialWebhookInputSchema,
  TestSocialWebhookResultSchema,
  UpsertEditorialArticleInputSchema,
  UpsertHeroStageSlotInputSchema,
  calculateKolPitWithholdingVnd,
  canApprovePromotionHitl,
  canForceDeleteActiveAsset,
  canReadCostPrice,
  createEventEnvelope,
  createEventEnvelopeSchema,
  hasPermission,
  isLayer5RestrictedFieldKey,
  normalizeColorFamily,
} from './index';

describe('@atelier/contracts — Stage 8.1 RBAC, Marketing Growth, Color Family & Event Contracts', () => {
  it('grants marketing.campaign.manage to SUPER_ADMIN and CATALOG_AI_OPERATOR while preserving 6 Vietnamese RBAC roles and Layer-5 cost redaction', () => {
    expect(ALL_ROLES).toHaveLength(6);
    expect(ROLE_DISPLAY_LABELS_VI[Role.SUPER_ADMIN]).toBe('Quản trị cao nhất');
    expect(ROLE_DISPLAY_LABELS_VI[Role.CATALOG_AI_OPERATOR]).toBe('Vận hành Sản phẩm & AI');
    expect(ROLE_DISPLAY_LABELS_VI[Role.WAREHOUSE_MANAGER]).toBe('Quản lý Kho vận');
    expect(ROLE_DISPLAY_LABELS_VI[Role.ORDER_STAFF]).toBe('Nhân viên Đơn hàng');
    expect(ROLE_DISPLAY_LABELS_VI[Role.SUPPLIER]).toBe('Đối tác Cung ứng');
    expect(ROLE_DISPLAY_LABELS_VI[Role.CUSTOMER]).toBe('Khách hàng');

    expect(Permission.MARKETING_CAMPAIGN_MANAGE).toBe('marketing.campaign.manage');
    expect(ALL_PERMISSIONS).toContain(Permission.MARKETING_CAMPAIGN_MANAGE);
    expect(PermissionSchema.parse('marketing.campaign.manage')).toBe('marketing.campaign.manage');

    expect(hasPermission(Role.SUPER_ADMIN, Permission.MARKETING_CAMPAIGN_MANAGE)).toBe(true);
    expect(hasPermission(Role.CATALOG_AI_OPERATOR, Permission.MARKETING_CAMPAIGN_MANAGE)).toBe(
      true,
    );
    expect(hasPermission(Role.WAREHOUSE_MANAGER, Permission.MARKETING_CAMPAIGN_MANAGE)).toBe(false);
    expect(hasPermission(Role.ORDER_STAFF, Permission.MARKETING_CAMPAIGN_MANAGE)).toBe(false);
    expect(hasPermission(Role.SUPPLIER, Permission.MARKETING_CAMPAIGN_MANAGE)).toBe(false);
    expect(hasPermission(Role.CUSTOMER, Permission.MARKETING_CAMPAIGN_MANAGE)).toBe(false);

    // Layer-5 cost/WAC/margin strict isolation
    expect(canReadCostPrice(Role.SUPER_ADMIN)).toBe(true);
    expect(canReadCostPrice(Role.WAREHOUSE_MANAGER)).toBe(true);
    expect(canReadCostPrice(Role.CATALOG_AI_OPERATOR)).toBe(false);
    expect(canReadCostPrice(Role.ORDER_STAFF)).toBe(false);
    expect(canReadCostPrice(Role.SUPPLIER)).toBe(false);
    expect(canReadCostPrice(Role.CUSTOMER)).toBe(false);

    expect(new Set(LAYER5_RESTRICTED_FIELD_KEYS).size).toBe(LAYER5_RESTRICTED_FIELD_KEYS.length);
    expect(isLayer5RestrictedFieldKey('weightedAvgCostVnd')).toBe(true);
    expect(isLayer5RestrictedFieldKey('costPriceVnd')).toBe(true);
    expect(isLayer5RestrictedFieldKey('grossMarginPct')).toBe(true);
    expect(isLayer5RestrictedFieldKey('minMarginGuardPct')).toBe(false);
  });

  it('normalizes Vietnamese and English fashion color variants accurately into canonical COLOR_FAMILY_CATALOG entries', () => {
    expect(COLOR_FAMILY_CATALOG.length).toBeGreaterThanOrEqual(12);

    expect(normalizeColorFamily('Kem Ngà')).toEqual({
      slug: 'kem',
      label: 'Kem',
      hex: '#F3E9D7',
    });
    expect(normalizeColorFamily('Kem Sữa')).toEqual({
      slug: 'kem',
      label: 'Kem',
      hex: '#F3E9D7',
    });
    expect(normalizeColorFamily('Ivory Champagne')).toEqual({
      slug: 'kem',
      label: 'Kem',
      hex: '#F3E9D7',
    });
    expect(normalizeColorFamily('Đen Tuyền').slug).toBe('den');
    expect(normalizeColorFamily('Obsidian Black').slug).toBe('den');
    expect(normalizeColorFamily('Trắng Sứ').slug).toBe('trang');
    expect(normalizeColorFamily('Nâu Espresso').slug).toBe('nau');
    expect(normalizeColorFamily('Camel Caramel').slug).toBe('nau');
    expect(normalizeColorFamily('Be Cát').slug).toBe('be');
    expect(normalizeColorFamily('Kaki Nhạt').slug).toBe('be');
    expect(normalizeColorFamily('Xanh Rêu').slug).toBe('reu');
    expect(normalizeColorFamily('Olive Sage').slug).toBe('reu');
    expect(normalizeColorFamily('Xanh Navy').slug).toBe('xanh');
    expect(normalizeColorFamily('Đỏ Rượu Vang').slug).toBe('do');
    expect(normalizeColorFamily('Đỏ Đất').slug).toBe('do');
    expect(normalizeColorFamily('Hồng Phấn').slug).toBe('hong');
    expect(normalizeColorFamily('Hồng Phấn Đất').slug).toBe('hong');
    expect(normalizeColorFamily('Nâu Đỏ').slug).toBe('nau');
    expect(normalizeColorFamily('Terracotta').slug).toBe('nau');
    expect(normalizeColorFamily('Vàng Kim').slug).toBe('vang');
    expect(normalizeColorFamily('Xám Ghi').slug).toBe('xam');
    expect(normalizeColorFamily('Tím Oải Hương').slug).toBe('tim');
    expect(normalizeColorFamily('').slug).toBe('khac');
    expect(normalizeColorFamily(null).slug).toBe('khac');
    expect(normalizeColorFamily('Họa tiết kẻ caro').slug).toBe('khac');
  });

  it('validates Campaigns, Flash Sales, Promo Banners, Voucher Rule Engine v2 & Layer-5 Safe Margin Guard schemas', () => {
    for (const ct of Object.values(CampaignType)) {
      expect(CampaignTypeSchema.parse(ct)).toBe(ct);
    }
    for (const cs of Object.values(CampaignStatus)) {
      expect(CampaignStatusSchema.parse(cs)).toBe(cs);
    }
    for (const fs of Object.values(FlashSaleStatus)) {
      expect(FlashSaleStatusSchema.parse(fs)).toBe(fs);
    }
    for (const bp of Object.values(PromoBannerPlacement)) {
      expect(PromoBannerPlacementSchema.parse(bp)).toBe(bp);
    }
    for (const sg of Object.values(PromotionStackingGroup)) {
      expect(PromotionStackingGroupSchema.parse(sg)).toBe(sg);
    }

    const createCampaign = CreateCampaignSchema.parse({
      slug: 'thu-dong-2026-drop',
      name: 'Bộ Sưu Tập Thu Đông 2026',
      type: CampaignType.SEASONAL_DROP,
      status: CampaignStatus.SCHEDULED,
      targetCategorySlugs: ['blazer', 'ao-khoac'],
      budgetVnd: 50_000_000,
      startsAt: '2026-12-01T00:00:00.000Z',
      endsAt: '2026-12-31T23:59:59.000Z',
    });
    expect(UpdateCampaignSchema.parse({ status: CampaignStatus.ACTIVE }).status).toBe('ACTIVE');

    const campaignDto = MarketingCampaignDtoSchema.parse({
      id: 'cmp-1',
      code: 'CMP-FW26',
      slug: createCampaign.slug,
      name: createCampaign.name,
      type: createCampaign.type,
      status: CampaignStatus.ACTIVE,
      targetCategorySlugs: createCampaign.targetCategorySlugs,
      targetProductIds: [],
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    });
    expect(campaignDto.slug).toBe('thu-dong-2026-drop');

    // Partner demand signal strictly rejects budget/margin fields
    expect(
      PartnerSeasonalDemandSignalDtoSchema.parse({
        campaignId: 'cmp-1',
        slug: 'thu-dong-2026-drop',
        name: 'Bộ Sưu Tập Thu Đông 2026',
        type: CampaignType.SEASONAL_DROP,
        status: CampaignStatus.SCHEDULED,
        targetCategorySlugs: ['blazer'],
      }).campaignId,
    ).toBe('cmp-1');
    expect(() =>
      PartnerSeasonalDemandSignalDtoSchema.parse({
        campaignId: 'cmp-1',
        slug: 'thu-dong-2026-drop',
        name: 'Bộ Sưu Tập Thu Đông 2026',
        type: CampaignType.SEASONAL_DROP,
        status: CampaignStatus.SCHEDULED,
        budgetVnd: 50_000_000,
      }),
    ).toThrow();

    const createFlashSale = CreateFlashSaleSchema.parse({
      campaignId: 'cmp-1',
      name: 'Flash Sale Đêm Đông 20H',
      startsAt: '2026-12-12T13:00:00.000Z',
      endsAt: '2026-12-12T15:00:00.000Z',
      items: [
        {
          productId: 'prod-1',
          skuId: 'sku-1',
          originalPriceVnd: 2_890_000,
          flashPriceVnd: 1_990_000,
          flashQuota: 15,
          perUserLimit: 1,
        },
      ],
    });
    const flashItem = FlashSaleItemDtoSchema.parse({
      id: 'fsi-1',
      flashSaleId: 'fs-1',
      productId: 'prod-1',
      skuId: 'sku-1',
      originalPriceVnd: 2_890_000,
      flashPriceVnd: 1_990_000,
      flashQuota: 15,
      flashSold: 12,
      perUserLimit: 1,
      sortOrder: 0,
    });
    const flashEvent = FlashSaleEventDtoSchema.parse({
      id: 'fs-1',
      name: createFlashSale.name,
      status: FlashSaleStatus.ACTIVE,
      startsAt: createFlashSale.startsAt,
      endsAt: createFlashSale.endsAt,
      items: [flashItem],
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    });
    expect(flashEvent.items[0]?.flashSold).toBe(12);

    const createBanner = CreatePromoBannerSchema.parse({
      placement: PromoBannerPlacement.TOPBAR_ANNOUNCEMENT,
      title: 'Ưu đãi Thành viên',
      message: 'Freeship toàn quốc cho đơn từ 1.500.000₫',
      ctaLabel: 'Khám phá ngay',
      ctaUrl: '/khuyen-mai',
    });
    expect(
      PromoBannerDtoSchema.parse({
        id: 'bn-1',
        ...createBanner,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      }).placement,
    ).toBe('TOPBAR_ANNOUNCEMENT');

    // Voucher Rule Engine v2
    const rule = PromotionRuleJsonbSchema.parse({
      bxgy: { buyQty: 2, getQty: 1, targetScope: 'CATEGORY', targetCategorySlugs: ['so-mi'] },
      spendTiers: [
        { minSubtotalVnd: 2_000_000, discountVnd: 200_000 },
        { minSubtotalVnd: 4_000_000, discountVnd: 500_000 },
      ],
      dynamicCombo: { minDistinctSlots: 3, discountPct: 12 },
      firstOrderOnly: false,
      minLoyaltyTier: LoyaltyTier.SILVER,
      autoApply: true,
    });
    expect(rule.spendTiers).toHaveLength(2);

    const genCodes = GenerateVoucherCodesSchema.parse({ count: 50, prefix: 'VIP26' });
    expect(genCodes.length).toBe(10);
    expect(
      VoucherCodePoolDtoSchema.parse({
        id: 'vcp-1',
        promotionId: 'promo-1',
        code: 'VIP26-A8K9Q2',
        status: 'AVAILABLE',
        createdAt: '2026-12-01T00:00:00.000Z',
      }).status,
    ).toBe('AVAILABLE');

    // Layer-5 Safe Margin Guard Result (strictly rejects cost/WAC numbers!)
    const blocked = MarginGuardResultSchema.parse({
      marginGuardPassed: false,
      code: 'MARGIN_GUARD_BLOCKED',
      message: 'Mức giảm vượt ngưỡng biên lợi nhuận tối thiểu cho phép.',
    });
    expect(blocked.marginGuardPassed).toBe(false);
    expect(() =>
      MarginGuardResultSchema.parse({
        marginGuardPassed: false,
        code: 'MARGIN_GUARD_BLOCKED',
        weightedAvgCostVnd: 520_000,
      }),
    ).toThrow();
  });

  it('validates Affiliate/KOL, UTM Attribution, Remarketing 6-Flows, Loyalty/RFM/Wishlist, Hotspots & Pixel schemas', () => {
    for (const ch of Object.values(AffiliateChannelType)) {
      expect(AffiliateChannelTypeSchema.parse(ch)).toBe(ch);
    }
    for (const st of Object.values(AffiliateStatus)) {
      expect(AffiliateStatusSchema.parse(st)).toBe(st);
    }
    for (const cs of Object.values(AffiliateCommissionStatus)) {
      expect(AffiliateCommissionStatusSchema.parse(cs)).toBe(cs);
    }

    const createAff = CreateAffiliateSchema.parse({
      code: 'KOL01',
      displayName: 'Châu Bùi Atelier',
      channelType: AffiliateChannelType.TIKTOK,
      commissionRateBps: 800,
    });
    expect(UpdateAffiliateSchema.parse({ status: AffiliateStatus.PAUSED }).status).toBe('PAUSED');
    expect(
      KolAffiliateDtoSchema.parse({
        id: 'aff-1',
        ...createAff,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      }).code,
    ).toBe('KOL01');

    expect(
      TrackAttributionSchema.parse({
        utmSource: 'tiktok',
        utmMedium: 'kol',
        utmCampaign: 'fw26_blazer',
        affiliateCode: 'KOL01',
        landingPath: '/san-pham/blazer-linen',
        visitorHash: 'vh_abc123',
      }).affiliateCode,
    ).toBe('KOL01');

    expect(
      AffiliateCommissionDtoSchema.parse({
        id: 'comm-1',
        affiliateId: 'aff-1',
        orderId: 'ord-1',
        orderCode: 'ORD-2026-0001',
        netOrderBasisVnd: 2_500_000,
        commissionRateBps: 800,
        commissionAmountVnd: 200_000,
        status: AffiliateCommissionStatus.PENDING,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      }).commissionAmountVnd,
    ).toBe(200_000);

    expect(
      CreateAffiliatePayoutSchema.parse({
        commissionIds: ['comm-1'],
        payoutBatchRef: 'PAYOUT-2026-12-01',
      }).commissionIds,
    ).toHaveLength(1);

    expect(
      AttributionAnalyticsDtoSchema.parse({
        totalClicks: 1200,
        totalAttributedOrders: 48,
        totalAttributedRevenueVnd: 145_000_000,
        totalCommissionVnd: 11_600_000,
        blendedRoas: 12.5,
        bySource: [{ key: 'tiktok', clicks: 800, orders: 32, netRevenueVnd: 96_000_000 }],
        generatedAt: '2026-12-01T12:00:00.000Z',
      }).blendedRoas,
    ).toBe(12.5);

    // 6-Flow Remarketing & Preferences
    expect(Object.values(AutomationFlowCode)).toHaveLength(6);
    for (const fc of Object.values(AutomationFlowCode)) {
      expect(AutomationFlowCodeSchema.parse(fc)).toBe(fc);
    }
    for (const cp of Object.values(AutomationChannelPriority)) {
      expect(AutomationChannelPrioritySchema.parse(cp)).toBe(cp);
    }
    for (const es of Object.values(AutomationEnrollmentStatus)) {
      expect(AutomationEnrollmentStatusSchema.parse(es)).toBe(es);
    }

    expect(
      AutomationFlowDtoSchema.parse({
        flowCode: AutomationFlowCode.TRYON_SCARCITY_2H,
        name: 'Nhắc hiếm hàng sau Thử đồ AI 2H',
        isEnabled: true,
        delayMinutes: 120,
        channelPriority: AutomationChannelPriority.EMAIL_THEN_ZNS,
        updatedAt: '2026-12-01T00:00:00.000Z',
      }).delayMinutes,
    ).toBe(120);
    expect(UpdateAutomationFlowSchema.parse({ delayMinutes: 90 }).delayMinutes).toBe(90);

    expect(
      AutomationEnrollmentDtoSchema.parse({
        id: 'enr-1',
        flowCode: AutomationFlowCode.ABANDONED_CART,
        dedupeKey: 'cart:u1:2026-12-01',
        status: AutomationEnrollmentStatus.SUPPRESSED,
        suppressionReason: 'WEEKLY_CAP_REACHED',
        scheduledFor: '2026-12-01T10:00:00.000Z',
        createdAt: '2026-12-01T09:00:00.000Z',
        updatedAt: '2026-12-01T10:00:00.000Z',
      }).suppressionReason,
    ).toBe('WEEKLY_CAP_REACHED');

    expect(
      BackInStockSubscribeSchema.parse({ skuId: 'sku-1', email: 'khach@atelier.local' }).skuId,
    ).toBe('sku-1');
    expect(
      PriceDropSubscribeSchema.parse({ productId: 'prod-1', targetPriceVnd: 1_800_000 }).productId,
    ).toBe('prod-1');

    const createBroadcast = CreateMarketingBroadcastSchema.parse({
      title: 'Private Sale VIP Diamond',
      subject: 'Lời mời riêng từ TryVibe Atelier',
      body: 'Dành riêng cho thành viên hạng Vàng và Kim Cương.',
      channel: 'EMAIL',
      targetRfmSegments: [RfmSegment.CHAMPIONS, RfmSegment.NEW_VIP],
    });
    expect(
      MarketingBroadcastDtoSchema.parse({
        id: 'bc-1',
        ...createBroadcast,
        status: 'DRAFT',
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      }).targetRfmSegments,
    ).toContain('CHAMPIONS');

    const prefs = CustomerChannelPreferencesSchema.parse({});
    expect(prefs.maxMktPerWeek).toBe(2);
    expect(prefs.quietHoursStart).toBe(22);
    expect(prefs.quietHoursEnd).toBe(8);
    expect(NewsletterSubscribeSchema.parse({ email: 'vip@atelier.local' }).source).toBe(
      'STOREFRONT_FOOTER',
    );

    // Loyalty, RFM & Wishlist
    for (const lt of Object.values(LoyaltyTier)) {
      expect(LoyaltyTierSchema.parse(lt)).toBe(lt);
    }
    for (const tx of Object.values(LoyaltyTxType)) {
      expect(LoyaltyTxTypeSchema.parse(tx)).toBe(tx);
    }
    for (const seg of Object.values(RfmSegment)) {
      expect(RfmSegmentSchema.parse(seg)).toBe(seg);
    }

    const ledgerEntry = LoyaltyPointLedgerDtoSchema.parse({
      id: 'lpl-1',
      userId: 'u-1',
      txType: LoyaltyTxType.EARN_ORDER,
      pointsDelta: 120,
      balanceAfter: 120,
      idempotencyKey: 'earn:order:ORD-2026-0001',
      createdAt: '2026-12-01T00:00:00.000Z',
    });
    expect(
      LoyaltyWalletDtoSchema.parse({
        userId: 'u-1',
        availablePoints: 120,
        lifetimePointsEarned: 120,
        lifetimeSpendVnd: 6_000_000,
        currentTier: LoyaltyTier.SILVER,
        referralCode: 'TV-8899AA',
        ledger: [ledgerEntry],
        updatedAt: '2026-12-01T00:00:00.000Z',
      }).currentTier,
    ).toBe('SILVER');

    expect(
      AdminAdjustLoyaltyPointsSchema.parse({ pointsDelta: 50, reason: 'Bù điểm lỗi vận chuyển' })
        .pointsDelta,
    ).toBe(50);
    expect(() =>
      AdminAdjustLoyaltyPointsSchema.parse({ pointsDelta: 0, reason: 'Invalid zero delta' }),
    ).toThrow();

    expect(
      CustomerRfmSnapshotDtoSchema.parse({
        userId: 'u-1',
        recencyDays: 5,
        frequencyCount: 8,
        monetaryVnd: 22_000_000,
        rScore: 5,
        fScore: 5,
        mScore: 5,
        segment: RfmSegment.CHAMPIONS,
        computedAt: '2026-12-01T00:00:00.000Z',
      }).segment,
    ).toBe('CHAMPIONS');

    expect(
      AddWishlistItemSchema.parse({ productId: 'prod-1', priceAtSaveVnd: 2_890_000 }).productId,
    ).toBe('prod-1');
    expect(
      CustomerWishlistItemDtoSchema.parse({
        id: 'wl-1',
        userId: 'u-1',
        productId: 'prod-1',
        priceAtSaveVnd: 2_890_000,
        createdAt: '2026-12-01T00:00:00.000Z',
      }).priceAtSaveVnd,
    ).toBe(2_890_000);

    // Lookbook Hotspots & Pixel CAPI
    for (const lct of Object.values(LookbookCollectionType)) {
      expect(LookbookCollectionTypeSchema.parse(lct)).toBe(lct);
    }
    expect(
      LookbookHotspotDtoSchema.parse({
        id: 'hs-1',
        collectionType: LookbookCollectionType.SEASONAL,
        collectionId: 'season-thu-dong',
        productId: 'prod-1',
        pinXPct: 42.5,
        pinYPct: 61.2,
        label: 'Áo Blazer Linen',
      }).pinXPct,
    ).toBe(42.5);

    expect(
      UpsertLookbookHotspotsSchema.parse({
        collectionType: LookbookCollectionType.OCCASION,
        hotspots: [{ productId: 'prod-1', pinXPct: 35, pinYPct: 50, label: 'Blazer' }],
      }).hotspots,
    ).toHaveLength(1);
    expect(() =>
      UpsertLookbookHotspotsSchema.parse({
        hotspots: [{ productId: 'prod-1', pinXPct: 120, pinYPct: 50 }],
      }),
    ).toThrow();

    expect(
      PixelEventSchema.parse({
        eventId: 'px-evt-001',
        eventName: 'Purchase',
        pageUrl: 'https://tryvibe.vn/thanh-toan/thanh-cong',
        valueVnd: 2_500_000,
        productIds: ['prod-1'],
        orderCode: 'ORD-2026-0001',
        utmSource: 'tiktok',
        utmCampaign: 'fw26_drop',
      }).currency,
    ).toBe('VND');
  });

  it('registers Stage 8 domain events and validates non-breaking extensions to order, promo, catalog, reviews & analytics schemas', () => {
    expect(STAGE8_EVENT_ROUTING_KEYS).toEqual([
      'inventory.stock.replenished',
      'catalog.price.dropped',
      'flash_sale.activated',
      'loyalty.points.changed',
      'affiliate.commission.recorded',
    ]);

    for (const key of STAGE8_EVENT_ROUTING_KEYS) {
      expect(EventNameSchema.parse(key)).toBe(key);
      expect(STAGE8_DOMAIN_EVENT_SCHEMAS[key]).toBeDefined();
      expect(DomainEventSchemas[key]).toBeDefined();
    }

    // Both legacy GRN and Stage 8 single-SKU inventory.stock.replenished payloads validate
    expect(
      InventoryStockReplenishedPayloadSchema.parse({
        skuId: 'sku-1',
        productId: 'prod-1',
        skuCode: 'AT-BLZ-M',
        sizeCode: 'M',
        availableQty: 12,
        warehouseCode: 'HN_ATELIER',
        source: 'GRN_APPROVED',
      }).availableQty,
    ).toBe(12);

    const priceDropPayload = CatalogPriceDroppedPayloadSchema.parse({
      productId: 'prod-1',
      skuId: 'sku-1',
      previousPriceVnd: 2_890_000,
      newPriceVnd: 2_290_000,
      droppedAt: '2026-12-01T10:00:00.000Z',
    });
    const env = createEventEnvelope({
      eventName: EVENT_NAMES.CATALOG_PRICE_DROPPED,
      producer: 'catalog-lookbook',
      correlationId: 'corr-s8-1',
      payload: priceDropPayload,
    });
    expect(createEventEnvelopeSchema(CatalogPriceDroppedPayloadSchema).parse(env).eventName).toBe(
      'catalog.price.dropped',
    );

    expect(
      FlashSaleActivatedPayloadSchema.parse({
        flashSaleId: 'fs-1',
        name: 'Flash Sale 20H',
        startsAt: '2026-12-12T13:00:00.000Z',
        endsAt: '2026-12-12T15:00:00.000Z',
        items: [
          {
            productId: 'prod-1',
            skuId: 'sku-1',
            originalPriceVnd: 2_890_000,
            flashPriceVnd: 1_990_000,
            flashQuota: 15,
          },
        ],
        activatedAt: '2026-12-12T13:00:00.000Z',
      }).items,
    ).toHaveLength(1);

    expect(
      LoyaltyPointsChangedPayloadSchema.parse({
        userId: 'u-1',
        txType: 'EARN_ORDER',
        pointsDelta: 50,
        balanceAfter: 150,
        currentTier: 'SILVER',
        occurredAt: '2026-12-01T11:00:00.000Z',
      }).balanceAfter,
    ).toBe(150);

    expect(
      AffiliateCommissionRecordedPayloadSchema.parse({
        commissionId: 'comm-1',
        affiliateId: 'aff-1',
        affiliateCode: 'KOL01',
        orderId: 'ord-1',
        orderCode: 'ORD-2026-0001',
        netOrderBasisVnd: 2_500_000,
        commissionRateBps: 800,
        commissionAmountVnd: 200_000,
        status: 'PENDING',
        recordedAt: '2026-12-01T11:05:00.000Z',
      }).affiliateCode,
    ).toBe('KOL01');

    expect(
      RmaRefundApprovedPayloadSchema.parse({
        rmaId: 'rma-1',
        orderId: 'ord-1',
        refundAmountVnd: 500_000,
        affiliateCode: 'KOL01',
        loyaltyPointsUsed: 100,
        loyaltyDiscountVnd: 100_000,
        approvedAt: '2026-12-05T10:00:00.000Z',
      }).affiliateCode,
    ).toBe('KOL01');

    // Extended Checkout, AdminCreateOrder & Order DTO
    const checkout = CheckoutSubmitDtoSchema.parse({
      shippingAddress: {
        recipientName: 'Nguyễn Minh Anh',
        phone: '0901234567',
        provinceName: 'Hà Nội',
        districtName: 'Ba Đình',
        wardName: 'Quán Thánh',
        streetLine: '18 Phan Đình Phùng',
      },
      shippingMethod: ShippingMethod.GHN,
      paymentMethod: PaymentMethod.VIETQR,
      voucherCode: 'SALE15',
      shippingPromoCode: 'FREESHIP30',
      loyaltyPointsUsed: 200,
      utmSource: 'tiktok',
      utmCampaign: 'fw26',
      affiliateCode: 'KOL01',
      referralCode: 'TV-123456',
      landingPath: '/bo-suu-tap',
    });
    expect(checkout.loyaltyPointsUsed).toBe(200);
    expect(checkout.shippingPromoCode).toBe('FREESHIP30');

    expect(
      AdminCreateOrderSchema.parse({
        paymentMethod: PaymentMethod.CASH,
        items: [{ skuId: 'sku-1', qty: 1 }],
        shippingPromoCode: 'FREESHIP30',
        loyaltyPointsUsed: 50,
        affiliateCode: 'KOL01',
      }).affiliateCode,
    ).toBe('KOL01');

    expect(
      OrderDtoSchema.parse({
        id: 'ord-1',
        orderCode: 'ORD-2026-0001',
        userId: 'u-1',
        guestSessionId: null,
        customerEmail: 'khach@atelier.local',
        status: 'CONFIRMED',
        paymentMethod: PaymentMethod.VIETQR,
        shippingMethod: ShippingMethod.GHN,
        shippingAddress: checkout.shippingAddress,
        deliveryDate: null,
        deliverySlot: null,
        packagingOptionId: null,
        packagingPriceVnd: 0,
        giftNote: null,
        voucherCode: 'SALE15',
        shippingPromoCode: 'FREESHIP30',
        subtotalVnd: 2_000_000,
        comboDiscountVnd: 0,
        voucherDiscountVnd: 200_000,
        loyaltyPointsUsed: 200,
        loyaltyDiscountVnd: 200_000,
        shippingDiscountVnd: 30_000,
        shippingFeeVnd: 30_000,
        totalAmountVnd: 1_600_000,
        utmSource: 'tiktok',
        affiliateCode: 'KOL01',
        reservationId: null,
        reservationExpiresAt: null,
        paidAt: null,
        deliveredAt: null,
        cancelledAt: null,
        cancelReason: null,
        items: [],
        shipment: null,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      }).loyaltyDiscountVnd,
    ).toBe(200_000);

    // Extended Promotion schemas
    expect(
      CreatePromotionDtoSchema.parse({
        code: 'STACKVIP',
        name: 'VIP Stacking Rule',
        stackingGroup: PromotionStackingGroup.PRODUCT,
        firstOrderOnly: true,
        minLoyaltyTier: LoyaltyTier.GOLD,
        autoApply: false,
        budgetCapVnd: 20_000_000,
        minMarginGuardPct: 25,
        isPrivate: true,
        targetCategorySlugs: ['blazer'],
        ruleJsonb: {
          spendTiers: [{ minSubtotalVnd: 3_000_000, discountVnd: 300_000 }],
        },
      }).minMarginGuardPct,
    ).toBe(25);

    expect(
      PromotionDtoSchema.parse({
        id: 'promo-1',
        code: 'STACKVIP',
        name: 'VIP Stacking Rule',
        description: null,
        type: 'FIXED',
        status: 'ACTIVE',
        discountPercent: null,
        discountAmountVnd: 300_000,
        maxDiscountVnd: null,
        minOrderVnd: 3_000_000,
        maxUses: 500,
        usedCount: 10,
        perUserLimit: 1,
        targetProductIds: [],
        targetSkuCodes: [],
        startsAt: null,
        endsAt: null,
        stackingGroup: PromotionStackingGroup.PRODUCT,
        budgetCapVnd: 20_000_000,
        budgetSpentVnd: 3_000_000,
        minMarginGuardPct: 25,
        isPrivate: true,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      }).budgetSpentVnd,
    ).toBe(3_000_000);

    expect(
      EvaluatePromotionDtoSchema.parse({
        voucherCode: 'SALE15',
        shippingPromoCode: 'FREESHIP30',
        loyaltyTier: LoyaltyTier.GOLD,
        loyaltyPointsUsed: 100,
        items: [{ skuId: 'sku-1', sizeCode: 'M', categorySlug: 'blazer', unitPriceVnd: 2_000_000, qty: 1 }],
      }).shippingPromoCode,
    ).toBe('FREESHIP30');

    expect(
      EvaluatePromotionResultDtoSchema.parse({
        valid: true,
        voucherCode: 'SALE15',
        shippingPromoCode: 'FREESHIP30',
        promotionId: 'promo-1',
        promoType: 'PERCENT',
        discountVnd: 300_000,
        shippingDiscountVnd: 30_000,
        loyaltyDiscountVnd: 100_000,
        totalDiscountVnd: 430_000,
        allocatedItems: [],
        reason: null,
        marginGuard: { marginGuardPassed: true },
      }).marginGuard?.marginGuardPassed,
    ).toBe(true);

    // Extended Catalog, Review & P&L schemas
    expect(
      CategoryDtoSchema.parse({
        id: 'cat-1',
        parentId: null,
        slug: 'blazer',
        name: 'Áo Blazer',
        seoTitle: 'Áo Blazer Cao Cấp | TryVibe',
        seoDescription: 'BST Áo Blazer Linen & Silk may đo tinh xảo.',
        ogImageUrl: 'https://cdn.atelier.local/og/blazer.jpg',
        sortOrder: 1,
        isActive: true,
      }).seoTitle,
    ).toContain('TryVibe');

    const product = ProductSpuDtoSchema.parse({
      id: 'prod-1',
      categoryId: 'cat-1',
      categorySlug: 'blazer',
      categoryName: 'Áo Blazer',
      slug: 'blazer-linen-kem-nga',
      name: 'Áo Blazer Linen Kem Ngà',
      brandName: 'TryVibe Atelier',
      description: 'Thiết kế tối giản',
      fabricComposition: '70% Linen, 30% Silk',
      fitType: 'F3_REGULAR',
      stretchLevel: 'NONE',
      fabricWeight: '240gsm',
      gender: 'MEN',
      isTryonEnabled: true,
      tryonGarmentCategory: 'UPPER',
      tryonFlatAssetUrl: null,
      fitCalibrationNote: null,
      minPriceVnd: 2_890_000,
      stockStatusSummary: 'IN_STOCK',
      status: 'PUBLISHED',
      sizeChartId: null,
      occasionSlugs: ['cong-so'],
      seasonSlugs: ['thu-dong'],
      seoTitle: 'Áo Blazer Linen Kem Ngà',
      seoDescription: 'Blazer cao cấp',
      ogImageUrl: 'https://cdn.atelier.local/og/p1.jpg',
      colorFamily: 'kem',
      colorHex: '#F3E9D7',
      flashSale: {
        flashSaleId: 'fs-1',
        originalPriceVnd: 2_890_000,
        flashPriceVnd: 1_990_000,
        flashQuota: 15,
        flashSold: 3,
        startsAt: '2026-12-12T13:00:00.000Z',
        endsAt: '2026-12-12T15:00:00.000Z',
      },
      variants: [],
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    });
    expect(
      CatalogProductListResponseDtoSchema.parse({
        items: [product],
        total: 1,
        page: 1,
        pageSize: 12,
        totalPages: 1,
        facetDistribution: {
          colorFamilies: [{ value: 'kem', label: 'Kem', hex: '#F3E9D7', count: 1 }],
          priceRange: { minVnd: 1_990_000, maxVnd: 2_890_000 },
        },
      }).facetDistribution?.colorFamilies?.[0]?.value,
    ).toBe('kem');

    expect(
      CreateReviewRequestSchema.parse({
        productId: 'prod-1',
        skuId: 'sku-1',
        rating: 5,
        fitFeedback: 'TRUE_TO_SIZE',
        reviewerHeightCm: 165,
        reviewerWeightKg: 52,
        sizePurchased: 'M',
        comment: 'Vải linen rất mát và đứng phom!',
        photoUrls: ['https://cdn.atelier.local/reviews/r1.jpg'],
      }).photoUrls,
    ).toHaveLength(1);

    expect(
      VerifiedReviewDtoSchema.parse({
        id: 'rev-1',
        orderId: 'ord-1',
        orderItemId: 'oi-1',
        productId: 'prod-1',
        skuId: 'sku-1',
        userId: 'u-1',
        reviewerName: 'Minh Anh',
        rating: 5,
        fitFeedback: 'TRUE_TO_SIZE',
        reviewerHeightCm: 165,
        reviewerWeightKg: 52,
        sizePurchased: 'M',
        comment: 'Rất đẹp!',
        sentimentScore: 0.95,
        moderationStatus: 'APPROVED',
        createdAt: '2026-12-01T00:00:00.000Z',
      }).photoUrls,
    ).toEqual([]);

    expect(
      PnlWaterfallResponseSchema.parse({
        gmvVnd: 100_000_000,
        voucherComboDiscountVnd: 10_000_000,
        rmaRefundVnd: 5_000_000,
        netRevenueVnd: 85_000_000,
        affiliateCommissionVnd: 4_250_000,
        validOrderCount: 40,
        topSkus: [],
        dailySeries: [],
      }).affiliateCommissionVnd,
    ).toBe(4_250_000);
  });

  it('enforces SUPER_ADMIN-only privileges for Force Delete & HITL Approval and protects Stage 8 Layer-5 ROAS/Seeding cost keys', () => {
    expect(Permission.MEDIA_ASSET_FORCE_DELETE).toBe('media.asset.force_delete');
    expect(Permission.MARKETING_HITL_APPROVE).toBe('marketing.hitl.approve');

    expect(canForceDeleteActiveAsset(Role.SUPER_ADMIN)).toBe(true);
    expect(canForceDeleteActiveAsset(Role.CATALOG_AI_OPERATOR)).toBe(false);
    expect(canForceDeleteActiveAsset(Role.ORDER_STAFF)).toBe(false);
    expect(canForceDeleteActiveAsset(Role.WAREHOUSE_MANAGER)).toBe(false);

    expect(canApprovePromotionHitl(Role.SUPER_ADMIN)).toBe(true);
    expect(canApprovePromotionHitl(Role.CATALOG_AI_OPERATOR)).toBe(false);
    expect(canApprovePromotionHitl(Role.ORDER_STAFF)).toBe(false);
    expect(canApprovePromotionHitl(Role.WAREHOUSE_MANAGER)).toBe(false);

    for (const key of STAGE8_MARKETING_RESTRICTED_FIELD_KEYS) {
      expect(LAYER5_RESTRICTED_FIELD_KEYS).toContain(key);
      expect(isLayer5RestrictedFieldKey(key)).toBe(true);
    }
    expect(new Set(LAYER5_RESTRICTED_FIELD_KEYS).size).toBe(LAYER5_RESTRICTED_FIELD_KEYS.length);

    // HITL Margin Guard accepts MARGIN_GUARD_HITL_REQUIRED and strictly rejects WAC/COGS leak
    const hitlGuard = MarginGuardResultSchema.parse({
      marginGuardPassed: false,
      code: 'MARGIN_GUARD_HITL_REQUIRED',
      message: 'Biên lãi ước tính thấp hơn ngưỡng tối thiểu — cần SUPER_ADMIN phê duyệt HITL.',
    });
    expect(hitlGuard.code).toBe('MARGIN_GUARD_HITL_REQUIRED');
    expect(() =>
      MarginGuardResultSchema.parse({
        marginGuardPassed: false,
        code: 'MARGIN_GUARD_HITL_REQUIRED',
        cogsWacVnd: 450_000,
      }),
    ).toThrow();

    expect(PromoStatusSchema.parse(PromoStatus.PENDING_HITL_APPROVAL)).toBe(
      'PENDING_HITL_APPROVAL',
    );
    expect(ApprovePromotionHitlDtoSchema.parse({ note: 'Đã duyệt biên lãi', totpCode: '123456' })).toBeDefined();
    expect(
      ResolveAffiliateByVoucherResultSchema.parse({
        matched: true,
        voucherCode: 'KOLCHAUBUI10',
        promotionId: 'promo-kol-1',
        linkedAffiliateId: 'aff-1',
        affiliateCode: 'KOL01',
        affiliateUserId: 'user-kol-1',
        campaignId: 'cmp-1',
      }).affiliateCode,
    ).toBe('KOL01');
  });

  it('validates Dynamic Hero Stage, Media Video/Reference Lock 409, Promo Poster & Master Campaign actions', () => {
    for (const k of Object.values(HeroSlotKind)) expect(HeroSlotKindSchema.parse(k)).toBe(k);
    for (const m of Object.values(HeroDisplayMode)) expect(HeroDisplayModeSchema.parse(m)).toBe(m);
    for (const p of Object.values(OnVideoMissingPolicy)) {
      expect(OnVideoMissingPolicySchema.parse(p)).toBe(p);
    }
    for (const s of Object.values(HeroSlotStatus)) expect(HeroSlotStatusSchema.parse(s)).toBe(s);

    const mood = HeroMoodOverlaySchema.parse({
      scrimGradient: 'linear-gradient(180deg, rgba(28,20,16,0.2) 0%, rgba(28,20,16,0.75) 100%)',
      accentColorHex: '#B08A4A',
      ambientTheme: 'HALLOWEEN_NOIR',
      vignetteOpacity: 0.45,
    });
    const hotspot = HeroHotspotSchema.parse({
      productId: 'prod-1',
      pinXPct: 52.5,
      pinYPct: 44.0,
      labelVi: 'Áo Blazer Đen Tuyền',
    });

    const upsertSlot = UpsertHeroStageSlotInputSchema.parse({
      slotKind: HeroSlotKind.CAMPAIGN_TAKEOVER,
      campaignId: 'cmp-halloween',
      displayMode: HeroDisplayMode.EXCLUSIVE_TAKEOVER,
      priority: 100,
      headlineVi: 'Đêm Hội Thu Đông — Giảm tới 30%',
      videoDesktopAssetId: 'asset-vid-1',
      videoDesktopUrl: 'https://cdn.atelier.local/hero/fw26.mp4',
      posterImageUrl: 'https://cdn.atelier.local/hero/fw26-poster.webp',
      moodOverlay: mood,
      hotspots: [hotspot],
      showCountdown: true,
      onVideoMissingPolicy: OnVideoMissingPolicy.FALLBACK_TO_POSTER,
      startsAt: '2026-10-25T00:00:00.000Z',
      endsAt: '2026-10-31T23:59:59.000Z',
      status: HeroSlotStatus.ACTIVE,
    });
    const slotDto = HeroStageSlotSchema.parse({
      id: 'hero-1',
      ...upsertSlot,
      createdAt: '2026-10-20T00:00:00.000Z',
      updatedAt: '2026-10-20T00:00:00.000Z',
    });
    const fallbackDto = HeroStageSlotSchema.parse({
      id: 'hero-default',
      slotKind: HeroSlotKind.DEFAULT_FALLBACK,
      headlineVi: 'TryVibe Atelier — Thanh Lịch Vượt Thời Gian',
      posterImageUrl: 'https://cdn.atelier.local/hero/atelier-default.jpg',
      status: HeroSlotStatus.ACTIVE,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    const homeStage = HomeStageResponseSchema.parse({
      resolvedAt: '2026-10-28T10:00:00.000Z',
      nearestTransitionAt: '2026-10-31T23:59:59.000Z',
      isPreview: false,
      activeSlot: slotDto,
      fallbackSlot: fallbackDto,
      carouselSlots: [slotDto],
      effectiveMediaMode: 'VIDEO',
      recommendedTtlSeconds: 60,
    });
    expect(homeStage.activeSlot.id).toBe('hero-1');
    expect(homeStage.nearestTransitionAt).toBe('2026-10-31T23:59:59.000Z');

    expect(
      HeroPreviewTokenRequestSchema.parse({
        campaignId: 'cmp-halloween',
        at: '2026-10-26T12:00:00.000Z',
      }).ttlSeconds,
    ).toBe(900);
    expect(
      HeroPreviewTokenResponseSchema.parse({
        token: 'hmac.tok.123',
        previewUrl: '/?preview_campaign_id=cmp-halloween&at=2026-10-26T12:00:00.000Z&token=hmac.tok.123',
        at: '2026-10-26T12:00:00.000Z',
        expiresAt: '2026-10-26T12:15:00.000Z',
      }).token,
    ).toBe('hmac.tok.123');

    // Media video upload <= 25MB, Reference Lock 409 & Promo Poster
    expect(HERO_VIDEO_ALLOWED_MIME_TYPES).toEqual(['video/mp4', 'video/webm']);
    expect(HERO_VIDEO_MAX_SIZE_BYTES).toBe(25 * 1024 * 1024);
    expect(
      DirectMediaUploadInputSchema.parse({
        assetType: MediaAssetType.HERO_VIDEO,
        fileName: 'campaign-hero.mp4',
        mimeType: 'video/mp4',
        sizeBytes: 12 * 1024 * 1024,
      }).mimeType,
    ).toBe('video/mp4');
    expect(() =>
      DirectMediaUploadInputSchema.parse({
        assetType: MediaAssetType.HERO_VIDEO,
        fileName: 'too-big.mp4',
        mimeType: 'video/mp4',
        sizeBytes: 26 * 1024 * 1024,
      }),
    ).toThrow();
    expect(
      DirectMediaUploadResultSchema.parse({
        assetId: 'asset-vid-1',
        assetType: MediaAssetType.HERO_VIDEO,
        bucketName: 'atelier-assets',
        objectKey: 'hero/campaign-hero.mp4',
        url: 'http://localhost:9000/atelier-assets/hero/campaign-hero.mp4',
        mimeType: 'video/mp4',
        sizeBytes: 12_000_000,
        createdAt: '2026-10-20T00:00:00.000Z',
      }).assetId,
    ).toBe('asset-vid-1');

    const lockErr = AssetInActiveCampaignErrorSchema.parse({
      statusCode: 409,
      code: 'ASSET_IN_ACTIVE_CAMPAIGN',
      message: 'Không thể xóa video đang gắn chiến dịch Halloween 2026',
      assetId: 'asset-vid-1',
      campaignId: 'cmp-halloween',
      campaignName: 'Halloween 2026',
      endsAt: '2026-10-31T23:59:59.000Z',
      slotIds: ['hero-1'],
      requiresSuperAdminForce: true,
    });
    expect(lockErr.code).toBe('ASSET_IN_ACTIVE_CAMPAIGN');
    expect(
      AssetUsageCheckResponseSchema.parse({
        assetId: 'asset-vid-1',
        inUse: true,
        activeCount: 1,
        campaignId: 'cmp-halloween',
        campaignName: 'Halloween 2026',
        endsAt: '2026-10-31T23:59:59.000Z',
        slotIds: ['hero-1'],
        usages: [],
      }).inUse,
    ).toBe(true);
    expect(
      OnAssetDeletedCallbackResultSchema.parse({
        assetId: OnAssetDeletedCallbackInputSchema.parse({ assetId: 'asset-vid-1', forced: true }).assetId,
        affectedSlotIds: ['hero-1'],
        pausedSlotIds: [],
        fallbackPosterSlotIds: ['hero-1'],
        invalidateHomeStageCache: true,
      }).invalidateHomeStageCache,
    ).toBe(true);

    const posterInput = PromoPosterGenerateInputSchema.parse({
      productName: 'Áo Blazer Linen Kem Ngà',
      imageUrl: 'http://localhost:9000/atelier-assets/p1.jpg',
      originalPriceVnd: 2_890_000,
      salePriceVnd: 1_990_000,
      campaignTitle: 'Thu Đông 2026',
      badgeText: 'FLASH SALE -31%',
      targetUrl: 'http://localhost:3000/san-pham/blazer-linen?utm_source=facebook',
      voucherCode: 'FW26VIP',
    });
    expect(
      PromoPosterGenerateResultSchema.parse({
        assetId: 'poster-1',
        url: 'http://localhost:9000/atelier-assets/posters/poster-1.png',
        qrTargetUrl: posterInput.targetUrl,
      }).assetId,
    ).toBe('poster-1');

    expect(CampaignKillSwitchInputSchema.parse({ reason: 'Hết tồn kho' }).targetStatus).toBe('PAUSED');
    expect(
      CampaignKillSwitchResultSchema.parse({
        campaignId: 'cmp-halloween',
        status: CampaignStatus.PAUSED,
        invalidateHomeStageCache: true,
        executedAt: '2026-10-28T10:00:00.000Z',
      }).invalidateHomeStageCache,
    ).toBe(true);
    expect(
      CampaignExtendResultSchema.parse({
        campaignId: 'cmp-halloween',
        previousEndsAt: '2026-10-31T23:59:59.000Z',
        newEndsAt: CampaignExtendInputSchema.parse({ newEndsAt: '2026-11-05T23:59:59.000Z' }).newEndsAt,
        invalidateHomeStageCache: true,
      }).newEndsAt,
    ).toBe('2026-11-05T23:59:59.000Z');
    expect(CampaignSyncStatusInputSchema.parse({ status: CampaignStatus.ACTIVE }).cascadeChildren).toBe(true);
  });

  it('validates Shoppable Editorial CMS, Social Post Kit, 4-Tier KOL Compensation & Layer-5 Redacted True Net ROAS', () => {
    for (const s of Object.values(EditorialArticleStatus)) {
      expect(EditorialArticleStatusSchema.parse(s)).toBe(s);
    }
    const block = EditorialBlockSchema.parse({
      type: EditorialBlockType.LOOKBOOK_SHOPPABLE,
      headingVi: 'Gợi ý phối đồ Thu Đông',
      imageUrl: 'http://localhost:9000/atelier-assets/editorial-1.jpg',
      productIds: ['prod-1'],
      hotspots: [
        LookbookHotspotSchema.parse({
          productId: 'prod-1',
          pinXPct: 45,
          pinYPct: 60,
          labelVi: 'Áo Blazer Linen',
        }),
      ],
    });
    const upsertArticle = UpsertEditorialArticleInputSchema.parse({
      slug: 'cam-hung-thu-dong-2026',
      campaignId: 'cmp-1',
      title: 'Cảm Hứng Thu Đông 2026',
      blocks: [block],
      embeddedProductIds: ['prod-1'],
      autoExpireWithCampaign: true,
      status: EditorialArticleStatus.PUBLISHED,
    });
    expect(
      EditorialArticleSchema.parse({
        id: 'art-1',
        ...upsertArticle,
        createdAt: '2026-10-20T00:00:00.000Z',
        updatedAt: '2026-10-20T00:00:00.000Z',
      }).autoExpireWithCampaign,
    ).toBe(true);

    // Social Post Kit
    for (const p of Object.values(SocialPlatform)) expect(SocialPlatformSchema.parse(p)).toBe(p);
    for (const m of Object.values(SocialPublishMode)) {
      expect(SocialPublishModeSchema.parse(m)).toBe(m);
    }
    for (const st of Object.values(SocialPostStatus)) {
      expect(SocialPostStatusSchema.parse(st)).toBe(st);
    }
    const createPost = CreateSocialPostInputSchema.parse({
      campaignId: 'cmp-1',
      platform: SocialPlatform.FACEBOOK_PAGE,
      publishMode: SocialPublishMode.WEBHOOK_DISPATCH,
      captionVi: 'BST Thu Đông 2026 đã chính thức lên kệ tại TryVibe Atelier.',
      hashtags: ['#TryVibe', '#ThuDong2026'],
      voucherCode: 'FW26VIP',
      webhookTargetUrl: 'https://hook.example.com/tryvibe',
    });
    expect(
      SocialPostSchema.parse({
        id: 'sp-1',
        ...createPost,
        createdAt: '2026-10-20T00:00:00.000Z',
        updatedAt: '2026-10-20T00:00:00.000Z',
      }).platform,
    ).toBe('FACEBOOK_PAGE');
    expect(PublishSocialPostInputSchema.parse({ publishMode: SocialPublishMode.DOWNLOAD_KIT }).publishMode).toBe(
      'DOWNLOAD_KIT',
    );
    expect(
      TestSocialWebhookResultSchema.parse({
        ok: true,
        statusCode: 200,
        latencyMs: 85,
        signatureHeader: 'sha256=abc123',
      }).ok,
    ).toBe(true);
    expect(
      TestSocialWebhookInputSchema.parse({ webhookTargetUrl: 'https://hook.example.com/ping' }).webhookTargetUrl,
    ).toContain('https://');

    const copyReq = GenerateAiCopyInputSchema.parse({
      campaignName: 'Thu Đông 2026',
      productName: 'Blazer Linen Kem Ngà',
      originalPriceVnd: 2_890_000,
      salePriceVnd: 1_990_000,
      voucherCode: 'FW26VIP',
    });
    expect(copyReq.tone).toBe('LUXURY_EDITORIAL');
    const copyRes = GenerateAiCopyResultSchema.parse({
      generator: 'TEMPLATE_FALLBACK',
      generatedAt: '2026-10-20T00:00:00.000Z',
      variants: {
        facebook: {
          platform: 'facebook',
          headlineVi: 'Thu Đông 2026 — Blazer Linen',
          captionVi: 'Chi tiết ưu đãi...',
          hashtags: ['#TryVibe'],
          utmUrl: 'http://localhost:3000/khuyen-mai/thu-dong?utm_source=facebook_page',
        },
        tiktok: {
          platform: 'tiktok',
          headlineVi: 'Hook 15s Blazer Linen',
          captionVi: 'Outfit thanh lịch chỉ 1.990K...',
          hashtags: ['#TryVibeTikTok'],
          utmUrl: 'http://localhost:3000/khuyen-mai/thu-dong?utm_source=tiktok',
          hookSeconds: '0-3s: Zoom chất liệu Linen',
        },
        zalo: {
          platform: 'zalo',
          headlineVi: 'Ưu đãi VIP Thu Đông',
          captionVi: 'Nhập mã FW26VIP nhận ưu đãi ngay.',
          hashtags: [],
          utmUrl: 'http://localhost:3000/khuyen-mai/thu-dong?utm_source=zalo_oa',
        },
      },
    });
    expect(copyRes.variants.tiktok.platform).toBe('tiktok');

    // 4-Tier KOL Compensation + Seeding 0đ + PIT 10% Settlement
    for (const t of Object.values(KolTierLevel)) expect(KolTierLevelSchema.parse(t)).toBe(t);
    for (const d of Object.values(KolDeliverableStatus)) {
      expect(KolDeliverableStatusSchema.parse(d)).toBe(d);
    }
    for (const s of Object.values(KolSettlementStatus)) {
      expect(KolSettlementStatusSchema.parse(s)).toBe(s);
    }

    const kol = KolAffiliateSchema.parse({
      id: 'aff-kol-1',
      code: 'CHAUBUI',
      displayName: 'Châu Bùi',
      channelType: AffiliateChannelType.TIKTOK,
      tierLevel: KolTierLevel.AMBASSADOR,
      fixedCastingFeeVnd: 15_000_000,
      commissionRateBps: 1000,
      commissionTiersJsonb: [
        { minRevenueVnd: 0, maxRevenueVnd: 50_000_000, rateBps: 1000, kpiBonusVnd: 0 },
        { minRevenueVnd: 50_000_000, rateBps: 1200, kpiBonusVnd: 5_000_000 },
      ],
      status: AffiliateStatus.ACTIVE,
      bankBin: '970436',
      bankName: 'Vietcombank',
      bankAccountNo: '0011001234567',
      bankAccountHolder: 'BUI THAI BAO CHAU',
      taxCodeOrCccd: '001197012345',
      pitWithholdingEnabled: true,
      createdAt: '2026-10-01T00:00:00.000Z',
      updatedAt: '2026-10-01T00:00:00.000Z',
    });
    expect(kol.tierLevel).toBe('AMBASSADOR');

    expect(OrderChannel.KOL_SEEDING).toBe('KOL_SEEDING');
    expect(
      CreateKolSeedingShipmentInputSchema.parse({
        affiliateId: kol.id,
        campaignId: 'cmp-1',
        recipientName: 'Châu Bùi',
        phone: '0909123456',
        provinceName: 'TP.HCM',
        districtName: 'Quận 1',
        wardName: 'Bến Nghé',
        streetLine: '12 Lê Lợi',
        items: [{ skuId: 'sku-1', qty: 1 }],
        grantDiamondPerk: true,
      }).grantDiamondPerk,
    ).toBe(true);
    const seeding = KolSeedingShipmentSchema.parse({
      id: 'seed-1',
      affiliateId: kol.id,
      campaignId: 'cmp-1',
      orderId: 'ord-seed-1',
      orderCode: 'SEED-2026-0001',
      orderChannel: 'KOL_SEEDING',
      seedingCogsVnd: null,
      costRedacted: true,
      deliverableStatus: KolDeliverableStatus.SENT_SAMPLE,
      createdAt: '2026-10-10T00:00:00.000Z',
      updatedAt: '2026-10-10T00:00:00.000Z',
    });
    expect(seeding.orderChannel).toBe('KOL_SEEDING');

    // Statutory 10% PIT withholding rule (>= 2,000,000 VND)
    expect(KOL_PIT_THRESHOLD_VND).toBe(2_000_000);
    expect(KOL_PIT_RATE).toBe(0.1);
    expect(calculateKolPitWithholdingVnd(1_999_000, true)).toEqual({
      grossPayoutVnd: 1_999_000,
      pitTaxWithheldVnd: 0,
      netPayoutVnd: 1_999_000,
    });
    expect(calculateKolPitWithholdingVnd(20_000_000, true)).toEqual({
      grossPayoutVnd: 20_000_000,
      pitTaxWithheldVnd: 2_000_000,
      netPayoutVnd: 18_000_000,
    });

    const settlement = KolPayoutSettlementSchema.parse({
      id: 'set-1',
      settlementCode: 'QT-KOL-202610-001',
      affiliateId: kol.id,
      campaignId: 'cmp-1',
      commissionApprovedVnd: 5_000_000,
      castingFeeVnd: 15_000_000,
      kpiBonusVnd: 0,
      grossPayoutVnd: 20_000_000,
      pitTaxWithheldVnd: 2_000_000,
      netPayoutVnd: 18_000_000,
      status: KolSettlementStatus.PAID,
      vietQrPayload: '000201010212...',
      vietQrImageUrl: 'https://img.vietqr.io/image/970436-0011001234567-compact2.png?amount=18000000',
      bankRefCode: 'FT2630012345',
      paymentAdviceUrl: 'http://localhost:9000/atelier-assets/unc/ft2630012345.png',
      createdAt: '2026-10-31T00:00:00.000Z',
      updatedAt: '2026-10-31T00:00:00.000Z',
    });
    expect(settlement.netPayoutVnd).toBe(18_000_000);
    expect(CreateKolPayoutSettlementInputSchema.parse({ affiliateId: kol.id }).affiliateId).toBe(kol.id);
    expect(
      MarkKolSettlementPaidInputSchema.parse({
        bankRefCode: 'FT2630012345',
        paymentAdviceUrl: 'http://localhost:9000/atelier-assets/unc/ft2630012345.png',
      }).bankRefCode,
    ).toBe('FT2630012345');

    // True Net Campaign ROAS: SUPER_ADMIN vs Redacted CATALOG_AI_OPERATOR
    const superAdminRoas = CampaignTrueNetRoasSchema.parse({
      campaignId: 'cmp-1',
      ordersCount: 100,
      grossRevenueVnd: 300_000_000,
      rmaRefundVnd: 10_000_000,
      netRevenueVnd: 290_000_000,
      flashSaleAndVoucherDiscountVnd: 30_000_000,
      kolCommissionVnd: 15_000_000,
      kolCastingAndKpiVnd: 20_000_000,
      totalMarketingSpendVnd: 65_000_000,
      grossRoas: 4.46,
      costRedacted: false,
      cogsWacVnd: 110_000_000,
      seedingCogsVnd: 5_000_000,
      trueNetProfitVnd: 110_000_000,
      trueNetRoas: 1.69,
      byKol: [
        {
          affiliateId: kol.id,
          affiliateCode: kol.code,
          displayName: kol.displayName,
          ordersCount: 40,
          netRevenueVnd: 120_000_000,
          costRedacted: false,
          cogsWacVnd: 45_000_000,
          seedingCogsVnd: 2_000_000,
          trueNetProfitVnd: 48_000_000,
          trueNetRoas: 2.1,
        },
      ],
      generatedAt: '2026-10-31T12:00:00.000Z',
    });
    expect(superAdminRoas.trueNetProfitVnd).toBe(110_000_000);

    const redactedRoas = RedactedCampaignTrueNetRoasSchema.parse({
      campaignId: 'cmp-1',
      ordersCount: 100,
      grossRevenueVnd: 300_000_000,
      netRevenueVnd: 290_000_000,
      costRedacted: true,
      cogsWacVnd: null,
      seedingCogsVnd: null,
      trueNetProfitVnd: null,
      trueNetRoas: null,
      byKol: [
        {
          affiliateId: kol.id,
          affiliateCode: kol.code,
          displayName: kol.displayName,
          ordersCount: 40,
          netRevenueVnd: 120_000_000,
          costRedacted: true,
          cogsWacVnd: null,
          seedingCogsVnd: null,
          trueNetProfitVnd: null,
          trueNetRoas: null,
        },
      ],
      generatedAt: '2026-10-31T12:00:00.000Z',
    });
    expect(redactedRoas.costRedacted).toBe(true);
    // Redacted schema MUST reject numeric WAC/COGS/Profit leak!
    expect(() =>
      RedactedCampaignTrueNetRoasSchema.parse({
        ...redactedRoas,
        cogsWacVnd: 110_000_000,
      }),
    ).toThrow();

    // Auth audit actions & KOL VIP perk & Campaign Workspace
    expect(MarketingAuditAction.FORCE_DELETE_ACTIVE_ASSET).toBe('FORCE_DELETE_ACTIVE_ASSET');
    expect(
      GrantKolVipPerkResultSchema.parse({
        userId: 'user-kol-1',
        affiliateId: GrantKolVipPerkInputSchema.parse({
          affiliateId: kol.id,
          affiliateCode: kol.code,
        }).affiliateId,
        previousLoyaltyTier: LoyaltyTier.SILVER,
        currentLoyaltyTier: LoyaltyTier.DIAMOND,
        tryOnDailyLimit: 50,
        grantedAt: '2026-10-10T00:00:00.000Z',
      }).currentLoyaltyTier,
    ).toBe('DIAMOND');

    expect(
      CampaignWorkspaceDtoSchema.parse({
        campaign: {
          id: 'cmp-1',
          code: 'CMP-FW26',
          slug: 'thu-dong-2026',
          name: 'Thu Đông 2026',
          type: CampaignType.SEASONAL_DROP,
          status: CampaignStatus.ACTIVE,
          targetCategorySlugs: [],
          targetProductIds: [],
          createdAt: '2026-10-01T00:00:00.000Z',
          updatedAt: '2026-10-01T00:00:00.000Z',
        },
        roas: redactedRoas,
      }).roas?.costRedacted,
    ).toBe(true);

    expect(
      ApprovePromotionHitlResultSchema.parse({
        promotion: {
          id: 'promo-hitl-1',
          campaignId: 'cmp-1',
          code: 'DEEP40',
          name: 'Deep Sale 40%',
          description: null,
          type: 'PERCENT',
          status: 'ACTIVE',
          discountPercent: 40,
          discountAmountVnd: null,
          maxDiscountVnd: null,
          minOrderVnd: 0,
          maxUses: 100,
          usedCount: 0,
          perUserLimit: 1,
          targetProductIds: [],
          targetSkuCodes: [],
          startsAt: null,
          endsAt: null,
          approvalAuditLogId: 'audit-1',
          createdAt: '2026-10-01T00:00:00.000Z',
          updatedAt: '2026-10-01T00:00:00.000Z',
        },
        approvalAuditLogId: 'audit-1',
        approvedBy: 'admin@atelier.local',
        approvedAt: '2026-10-01T01:00:00.000Z',
      }).approvalAuditLogId,
    ).toBe('audit-1');
  });
});
