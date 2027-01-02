import { describe, expect, it } from 'vitest';
import {
  ALL_ROLES,
  BiAgingBucketsSchema,
  BiAgingColumnKey,
  BiAgingColumnKeySchema,
  BiExportFormat,
  BiExportFormatSchema,
  BiExportQuerySchema,
  BiExportScope,
  BiExportScopeSchema,
  BiGmroiBand,
  BiGmroiBandSchema,
  BiInventoryHealthQuerySchema,
  BiInventoryHealthResponseDtoSchema,
  BiPnlDailyPointDtoSchema,
  BiPnlWaterfallLayerCode,
  BiPnlWaterfallLayerDtoSchema,
  BiPnlWaterfallQuerySchema,
  BiPnlWaterfallResponseDtoSchema,
  BiSkuInventoryHealthItemDtoSchema,
  BiStrAgingHeatmapCellSchema,
  BiStrBandKey,
  BiStrBandKeySchema,
  BiSupplierProfitabilityItemDtoSchema,
  BiSupplierProfitabilityResponseDtoSchema,
  ClearanceOddSizeCandidateSchema,
  ClearanceOddSizeProposalDtoSchema,
  ErrorCode,
  ErrorCodeSchema,
  LAYER5_RESTRICTED_FIELD_KEYS,
  NhapAiV2ItemRecommendationSchema,
  NhapAiV2PricingSource,
  NhapAiV2PricingSourceSchema,
  NhapAiV2ProposalDtoSchema,
  OrderChannel,
  PERSONALIZED_SIGNAL_LABELS_VI,
  PartnerForecastCalendarItemSchema,
  PartnerForecastCalendarResponseSchema,
  PersonalizedRecommendationItemSchema,
  PersonalizedRecommendationsQuerySchema,
  PersonalizedRecommendationsResponseSchema,
  PersonalizedSignalTag,
  PersonalizedSignalTagSchema,
  ROLE_DISPLAY_LABELS_VI,
  Role,
  STAGE9B_RESTRICTED_FIELD_KEYS,
  classifyGmroiBand,
  isLayer5RestrictedFieldKey,
} from './index';

describe('@atelier/contracts — Stage 9B BI Reporting, NHAP_AI v2, Partner Forecast & Layer-5 Keys', () => {
  it('merges all Stage 9B restricted keys into LAYER5_RESTRICTED_FIELD_KEYS with zero duplicates while keeping gmroiBand unrestricted and preserving 6 VN role labels', () => {
    expect(ALL_ROLES).toHaveLength(6);
    expect(ROLE_DISPLAY_LABELS_VI[Role.SUPER_ADMIN]).toBe('Quản trị cao nhất');
    expect(ROLE_DISPLAY_LABELS_VI[Role.CATALOG_AI_OPERATOR]).toBe('Vận hành Sản phẩm & AI');
    expect(ROLE_DISPLAY_LABELS_VI[Role.WAREHOUSE_MANAGER]).toBe('Quản lý Kho vận');
    expect(ROLE_DISPLAY_LABELS_VI[Role.ORDER_STAFF]).toBe('Nhân viên Đơn hàng');
    expect(ROLE_DISPLAY_LABELS_VI[Role.SUPPLIER]).toBe('Đối tác Cung ứng');
    expect(ROLE_DISPLAY_LABELS_VI[Role.CUSTOMER]).toBe('Khách hàng');

    const requiredStage9bKeys = [
      'gmroi',
      'supplier_gmroi',
      'supplierGmroi',
      'avg_inventory_value_vnd',
      'avgInventoryValueVnd',
      'annualized_cogs_vnd',
      'annualizedCogsVnd',
      'aging_value_0_30_vnd',
      'agingValue0To30Vnd',
      'aging_value_31_60_vnd',
      'agingValue31To60Vnd',
      'aging_value_61_90_vnd',
      'agingValue61To90Vnd',
      'aging_value_90_plus_vnd',
      'agingValue90PlusVnd',
      'applied_unit_cost_vnd',
      'appliedUnitCostVnd',
      'packaging_cost_total_vnd',
      'packagingCostTotalVnd',
      'total_po_value_vnd',
      'totalPoValueVnd',
      'total_grn_value_vnd',
      'totalGrnValueVnd',
      'total_rtv_value_vnd',
      'totalRtvValueVnd',
    ] as const;

    for (const key of requiredStage9bKeys) {
      expect(STAGE9B_RESTRICTED_FIELD_KEYS).toContain(key);
      expect(LAYER5_RESTRICTED_FIELD_KEYS).toContain(key);
      expect(isLayer5RestrictedFieldKey(key)).toBe(true);
    }

    // Zero duplicate entries across canonical Layer-5 list
    expect(new Set(LAYER5_RESTRICTED_FIELD_KEYS).size).toBe(LAYER5_RESTRICTED_FIELD_KEYS.length);

    // Safe qualitative / non-monetary operational KPIs MUST remain UNRESTRICTED
    expect(isLayer5RestrictedFieldKey('gmroiBand')).toBe(false);
    expect(isLayer5RestrictedFieldKey('gmroi_band')).toBe(false);
    expect(isLayer5RestrictedFieldKey('capitalPriority')).toBe(false);
    expect(isLayer5RestrictedFieldKey('minMarginGuardPct')).toBe(false);
    expect(isLayer5RestrictedFieldKey('agingQty')).toBe(false);
    expect(isLayer5RestrictedFieldKey('ropUnits')).toBe(false);
    expect(isLayer5RestrictedFieldKey('strPct')).toBe(false);
    expect(isLayer5RestrictedFieldKey('doiDays')).toBe(false);

    // classifyGmroiBand helper
    expect(classifyGmroiBand(3.4)).toBe(BiGmroiBand.EXCELLENT);
    expect(classifyGmroiBand(2.5)).toBe(BiGmroiBand.HEALTHY);
    expect(classifyGmroiBand(1.4)).toBe(BiGmroiBand.WATCH);
    expect(classifyGmroiBand(0.6)).toBe(BiGmroiBand.LOW);

    // Stage 9B missing supplier cost error code registered
    expect(ErrorCode.MISSING_SUPPLIER_COST_CONFIG).toBe('MISSING_SUPPLIER_COST_CONFIG');
    expect(ErrorCodeSchema.parse('MISSING_SUPPLIER_COST_CONFIG')).toBe(
      'MISSING_SUPPLIER_COST_CONFIG',
    );
  });

  it('validates canonical 4-layer P&L Waterfall query, layers, daily points & zero-truncation reconciliation response', () => {
    const query = BiPnlWaterfallQuerySchema.parse({
      dateFrom: '2026-11-01',
      dateTo: '2026-12-01',
      skuId: 'sku-001',
      categoryId: 'cat-blazers',
      seasonalCollectionId: 'season-aw26',
      supplierId: 'sup-001',
      orderChannel: OrderChannel.SHOWROOM_POS,
    });
    expect(query.orderChannel).toBe('SHOWROOM_POS');

    const layer1 = BiPnlWaterfallLayerDtoSchema.parse({
      layer: 1,
      code: BiPnlWaterfallLayerCode.LAYER_1_GMV,
      labelVi: 'Tầng 1 — Tổng giá trị hàng hóa (GMV)',
      amountVnd: 1_250_000_000,
      pctOfGmv: 100,
      deductions: [],
    });
    const layer4 = BiPnlWaterfallLayerDtoSchema.parse({
      layer: 4,
      code: BiPnlWaterfallLayerCode.LAYER_4_CONTRIBUTION_MARGIN,
      labelVi: 'Tầng 4 — Lợi nhuận đóng góp (Contribution Margin)',
      amountVnd: 510_000_000,
      pctOfGmv: 40.8,
      pctOfNetRevenue: 46.36,
      deductions: [
        { key: 'shippingSubsidyVnd', labelVi: 'Trợ giá vận chuyển', amountVnd: 18_000_000 },
        { key: 'gatewayFeeVnd', labelVi: 'Phí cổng thanh toán', amountVnd: 14_000_000 },
        { key: 'packagingCostTotalVnd', labelVi: 'Chi phí bao bì', amountVnd: 9_000_000 },
        { key: 'affiliateMarketingCostVnd', labelVi: 'Hoa hồng Affiliate/KOL', amountVnd: 22_000_000 },
        { key: 'rmaShrinkageLossVnd', labelVi: 'Hao hụt RMA không tái nhập', amountVnd: 7_000_000 },
      ],
    });

    const dailyPoint = BiPnlDailyPointDtoSchema.parse({
      date: '2026-12-01',
      validOrderCount: 342,
      excludedNonRevenueOrders: 18,
      unitsSold: 410,
      gmvVnd: 45_000_000,
      voucherDiscountVnd: 2_500_000,
      comboDiscountVnd: 1_000_000,
      loyaltyDiscountVnd: 500_000,
      rmaRefundVnd: 1_000_000,
      netRevenueVnd: 40_000_000,
      realizedCogsVnd: 16_000_000,
      rmaRestockCogsReversalVnd: 400_000,
      grossProfitVnd: 24_400_000,
      grossMarginPct: 61.0,
      shippingSubsidyVnd: 600_000,
      gatewayFeeVnd: 500_000,
      packagingCostTotalVnd: 300_000,
      affiliateMarketingCostVnd: 800_000,
      rmaShrinkageLossVnd: 200_000,
      contributionMarginVnd: 22_000_000,
      contributionMarginPct: 55.0,
    });
    expect(dailyPoint.validOrderCount).toBe(342);

    const response = BiPnlWaterfallResponseDtoSchema.parse({
      dateFrom: '2026-11-01',
      dateTo: '2026-12-01',
      costDataRedacted: false,
      source: 'MATERIALIZED_VIEW',
      truncated: false,
      totalValidOrders: 10_050,
      excludedNonRevenueOrders: 420,
      totalUnitsSold: 13_200,
      gmvVnd: 1_250_000_000,
      voucherDiscountVnd: 80_000_000,
      comboDiscountVnd: 30_000_000,
      loyaltyDiscountVnd: 15_000_000,
      rmaRefundVnd: 25_000_000,
      netRevenueVnd: 1_100_000_000,
      realizedCogsVnd: 530_000_000,
      rmaRestockCogsReversalVnd: 10_000_000,
      grossProfitVnd: 580_000_000,
      grossMarginPct: 52.73,
      shippingSubsidyVnd: 18_000_000,
      gatewayFeeVnd: 14_000_000,
      packagingCostTotalVnd: 9_000_000,
      affiliateMarketingCostVnd: 22_000_000,
      rmaShrinkageLossVnd: 7_000_000,
      contributionMarginVnd: 510_000_000,
      contributionMarginPct: 46.36,
      layers: [layer1, layer4],
      dailySeries: [dailyPoint],
      ledgerReconciliation: {
        reconciled: true,
        inventoryLedgerVarianceVnd: 0,
        paymentTransactionsVarianceVnd: 0,
        einvoicesVarianceVnd: 0,
        totalVarianceVnd: 0,
        checkedAt: '2026-12-01T18:00:00.000Z',
      },
      generatedAt: '2026-12-01T18:00:00.000Z',
    });
    expect(response.truncated).toBe(false);
    expect(response.totalValidOrders).toBe(10_050);
    expect(response.ledgerReconciliation.totalVarianceVnd).toBe(0);

    // Must reject truncated=true
    expect(() =>
      BiPnlWaterfallResponseDtoSchema.parse({
        ...response,
        truncated: true,
      }),
    ).toThrow();
  });

  it('validates 6 Fashion Inventory KPIs, 4x3 STR x Aging heatmap, Supplier Profitability & BI Export schemas', () => {
    const invQuery = BiInventoryHealthQuerySchema.parse({
      warehouseCode: 'WH_HN_CENTRAL',
      periodDays: '30',
      belowRopOnly: 'true',
      deadStockOnly: 'false',
    });
    expect(invQuery.belowRopOnly).toBe(true);
    expect(invQuery.deadStockOnly).toBe(false);

    const agingQty = BiAgingBucketsSchema.parse({
      days0To30: 25,
      days31To60: 10,
      days61To90: 4,
      days90Plus: 2,
      total: 41,
    });
    const agingValue = BiAgingBucketsSchema.parse({
      days0To30: 12_500_000,
      days31To60: 5_000_000,
      days61To90: 2_000_000,
      days90Plus: 1_000_000,
      total: 20_500_000,
    });

    const item = BiSkuInventoryHealthItemDtoSchema.parse({
      skuId: 'sku-001',
      skuCode: 'AT-AOBLLI-C1-M',
      productId: 'prod-001',
      productName: 'Áo Blazer Linen Dáng Suông',
      warehouseCode: 'WH_HN_CENTRAL',
      strPct: 74.5,
      inventoryTurnover: 6.8,
      doiDays: 12.5,
      agingQty,
      agingValue,
      agingValue0To30Vnd: 12_500_000,
      agingValue31To60Vnd: 5_000_000,
      agingValue61To90Vnd: 2_000_000,
      agingValue90PlusVnd: 1_000_000,
      gmroi: 3.15,
      gmroiBand: BiGmroiBandSchema.parse(BiGmroiBand.EXCELLENT),
      capitalPriority: true,
      ropUnits: 32,
      sigmaDailyDemand: 0.9,
      avgDailySales: 2.6,
      leadTimeDays: 10,
      zScore: 1.65,
      availableQty: 18,
      inTransitQty: 5,
      openPoQty: 20,
      belowRop: true,
      deadStockClearanceCandidate: false,
      weightedAvgCostVnd: 500_000,
      avgInventoryValueVnd: 20_500_000,
      annualizedCogsVnd: 139_400_000,
    });
    expect(item.capitalPriority).toBe(true);
    expect(item.belowRop).toBe(true);

    // All 4 aging columns x 3 STR bands = 12 heatmap cells
    const heatmap = [];
    for (const col of Object.values(BiAgingColumnKey)) {
      for (const band of Object.values(BiStrBandKey)) {
        heatmap.push(
          BiStrAgingHeatmapCellSchema.parse({
            agingColumn: BiAgingColumnKeySchema.parse(col),
            strBand: BiStrBandKeySchema.parse(band),
            skuCount: col === '0_30' && band === 'HIGH_GT_70' ? 1 : 0,
            totalUnits: col === '0_30' && band === 'HIGH_GT_70' ? 41 : 0,
            skuIds: col === '0_30' && band === 'HIGH_GT_70' ? ['sku-001'] : [],
            clearanceRecommended: (col === '61_90' || col === '90_PLUS') && band === 'LOW_LT_30',
            restockUrgent: col === '0_30' && band === 'HIGH_GT_70',
          }),
        );
      }
    }
    expect(heatmap).toHaveLength(12);

    const invRes = BiInventoryHealthResponseDtoSchema.parse({
      periodDays: 30,
      costDataRedacted: false,
      summary: {
        totalSkus: 1,
        totalAvailableQty: 18,
        totalInTransitQty: 5,
        totalOpenPoQty: 20,
        avgStrPct: 74.5,
        avgTurnover: 6.8,
        avgDoiDays: 12.5,
        belowRopCount: 1,
        deadStockCandidateCount: 0,
        capitalPriorityCount: 1,
        gmroiBand: BiGmroiBand.EXCELLENT,
        totalInventoryValueVnd: 20_500_000,
        gmroi: 3.15,
      },
      agingTotalsQty: agingQty,
      agingValue,
      heatmap,
      items: [item],
      generatedAt: '2026-12-01T18:00:00.000Z',
    });
    expect(invRes.heatmap).toHaveLength(12);

    const supItem = BiSupplierProfitabilityItemDtoSchema.parse({
      supplierId: 'sup-001',
      supplierCode: 'NCC-LUA-01',
      supplierName: 'Xưởng Dệt Denim Nam Việt',
      slaTier: 'A',
      totalPos: 12,
      totalGrnCount: 11,
      totalRtvCount: 1,
      onTimeInFullPct: 96.5,
      qcDefectRatePct: 1.2,
      avgLeadTimeDays: 9.4,
      unitsSold: 420,
      netRevenueVnd: 920_000_000,
      gmroiBand: BiGmroiBand.EXCELLENT,
      capitalPriority: true,
      totalPoValueVnd: 320_000_000,
      totalGrnValueVnd: 310_000_000,
      totalLandedCostVnd: 12_000_000,
      totalRtvValueVnd: 4_500_000,
      debitOffsetVnd: 4_500_000,
      apBalanceDueVnd: 48_000_000,
      avgInventoryValueVnd: 150_000_000,
      realizedCogsVnd: 380_000_000,
      grossProfitVnd: 540_000_000,
      grossMarginPct: 58.7,
      supplierGmroi: 3.6,
    });
    const supRes = BiSupplierProfitabilityResponseDtoSchema.parse({
      costDataRedacted: false,
      totalSuppliers: 1,
      items: [supItem],
      generatedAt: '2026-12-01T18:00:00.000Z',
    });
    expect(supRes.items[0]?.supplierGmroi).toBe(3.6);

    for (const fmt of Object.values(BiExportFormat)) {
      expect(BiExportFormatSchema.parse(fmt)).toBe(fmt);
    }
    for (const scope of Object.values(BiExportScope)) {
      expect(BiExportScopeSchema.parse(scope)).toBe(scope);
    }
    expect(BiExportQuerySchema.parse({ scope: 'pnl', format: 'xlsx' }).format).toBe('xlsx');
    expect(() => BiExportQuerySchema.parse({ scope: 'invalid', format: 'csv' })).toThrow();
  });

  it('validates NHAP_AI v2 & CLEARANCE_ODD_SIZE proposal contracts and rejects non-NHAP_AI status', () => {
    for (const src of Object.values(NhapAiV2PricingSource)) {
      expect(NhapAiV2PricingSourceSchema.parse(src)).toBe(src);
    }

    const recItem = NhapAiV2ItemRecommendationSchema.parse({
      skuId: 'sku-001',
      skuCode: 'AT-AOBLLI-C1-M',
      productName: 'Áo Blazer Linen',
      warehouseCode: 'WH_HN_CENTRAL',
      supplierId: 'sup-001',
      supplierName: 'Xưởng Dệt Nam Việt',
      supplierSlaTier: 'A',
      supplierOtifPct: 97.2,
      leadTimeDays: 10,
      moq: 50,
      appliedMoqTier: { minQty: 50, maxQty: 199 },
      pricingSource: NhapAiV2PricingSource.SUPPLIER_MOQ_TIER,
      appliedUnitCostVnd: 480_000,
      weightedAvgCostVnd: 510_000,
      lastGrnUnitCostVnd: 500_000,
      lineCostVnd: 24_000_000,
      apBalanceDueVnd: 15_000_000,
      gmroi: 3.1,
      gmroiBand: BiGmroiBand.EXCELLENT,
      capitalPriority: true,
      availableQty: 5,
      inTransitQty: 0,
      openPoQty: 0,
      avgDailySales: 2.5,
      sigmaDailyDemand: 0.8,
      ropUnits: 29,
      doiDays: 2.0,
      strPct: 81.2,
      tryonCount7d: 118,
      tryonToCartRatePct: 22.0,
      tryonToOrderRatePct: 9.5,
      tryonVelocityMultiplier: 1.32,
      unmetDemandCount: 11,
      recommendedOrderQty: 50,
      apBudgetChecked: true,
      rationaleVi: 'Tồn 5 <= ROP 29, DOI 2 ngày < Lead Time 10 ngày, GMROI 3.1, bậc giá MOQ 50+.',
    });

    const poProposal = NhapAiV2ProposalDtoSchema.parse({
      proposalId: 'prop-nhap-01',
      modelVersion: 'NHAP_AI_V2',
      status: 'NHAP_AI',
      requiresHumanApproval: true,
      createdByActorType: 'AI_COPILOT',
      supplierId: 'sup-001',
      warehouseCode: 'WH_HN_CENTRAL',
      expectedDeliveryDate: '2026-12-20',
      totalRecommendedQty: 50,
      estimatedCostVnd: 24_000_000,
      apBudgetChecked: true,
      items: [recItem],
      summaryRationaleVi: 'Đề xuất bổ sung tồn kho NHAP_AI v2 dựa trên ERP thực tế.',
      createdAt: '2026-12-01T18:00:00.000Z',
    });
    expect(poProposal.status).toBe('NHAP_AI');

    expect(() =>
      NhapAiV2ProposalDtoSchema.parse({ ...poProposal, status: 'APPROVED' }),
    ).toThrow();

    const clearanceCandidate = ClearanceOddSizeCandidateSchema.parse({
      skuId: 'sku-odd-01',
      skuCode: 'YM-JEAN-BLK-36',
      productName: 'Quần Jeans Nam Slim-Fit Đen',
      sizeCode: '36',
      isOddSize: true,
      availableQty: 12,
      agingDaysMax: 95,
      aging61PlusQty: 12,
      aging90PlusQty: 7,
      strPct: 16.5,
      doiDays: 108,
      gmroiBand: BiGmroiBand.LOW,
      retailPriceVnd: 2_500_000,
      suggestedMarkdownPct: 30,
      suggestedClearancePriceVnd: 1_750_000,
      minMarginGuardPct: 15,
      marginGuardRespected: true,
      weightedAvgCostVnd: 890_000,
      agingValue90PlusVnd: 6_230_000,
      grossMarginPct: 49.14,
      rationaleVi: 'Lẻ size 36 tồn > 90 ngày, STR 16.5% < 30%, giảm 30% vẫn giữ biên > 15%.',
    });
    const clearanceProposal = ClearanceOddSizeProposalDtoSchema.parse({
      proposalId: 'prop-clr-01',
      campaignType: 'CLEARANCE_ODD_SIZE',
      status: 'NHAP_AI',
      requiresHumanApproval: true,
      createdByActorType: 'AI_COPILOT',
      title: 'Chiến dịch xả kho lẻ size Thu Đông',
      minMarginGuardPct: 15,
      totalCandidateSkus: 1,
      totalClearanceUnits: 12,
      candidates: [clearanceCandidate],
      summaryRationaleVi: 'Đề xuất xả kho CLEARANCE_ODD_SIZE bảo vệ biên gộp tối thiểu 15%.',
      createdAt: '2026-12-01T18:00:00.000Z',
    });
    expect(clearanceProposal.campaignType).toBe('CLEARANCE_ODD_SIZE');
  });

  it('enforces .strict() Partner Forecast Calendar allowlist — accepts valid forecast & rejects costPriceVnd/marginPct/retailPriceVnd', () => {
    const validItem = PartnerForecastCalendarItemSchema.parse({
      skuId: 'sku-001',
      skuCode: 'AT-AOBLLI-C1-M',
      supplierSkuCode: 'BL-LINEN-M',
      productName: 'Áo Blazer Linen Dáng Suông',
      sizeCode: 'M',
      colorName: 'Kem Ngà',
      categorySlug: 'ao-khoac-blazer',
      moq: 30,
      leadTimeDays: 10,
      projectedDemand30dUnits: 45,
      projectedDemand60dUnits: 95,
      projectedDemand90dUnits: 140,
      recommendedPrepUnits: 60,
      demandConfidence: 'HIGH',
      fabricMaterialHint: 'Chuẩn bị 120m vải Linen hữu cơ màu Kem Ngà',
      upcomingCampaignSlugs: ['tet-atelier-2027'],
      nextExpectedOrderWindow: '2026-12-10 -> 2026-12-20',
    });
    expect(validItem.projectedDemand90dUnits).toBe(140);

    const validCalendar = PartnerForecastCalendarResponseSchema.parse({
      supplierId: '11111111-1111-4111-8111-111111111101',
      supplierCode: 'NCC-LUA-01',
      supplierName: 'Xưởng Dệt Denim Nam Việt',
      horizonDays: [30, 60, 90],
      totalProjected30dUnits: 45,
      totalProjected60dUnits: 95,
      totalProjected90dUnits: 140,
      items: [validItem],
      seasonalCampaigns: [
        {
          campaignId: 'camp-tet-27',
          slug: 'tet-atelier-2027',
          name: 'BST Tết Nguyên Đán 2027',
          type: 'SEASONAL_DROP',
          status: 'SCHEDULED',
          startsAt: '2027-01-05T00:00:00.000Z',
          endsAt: '2027-02-05T00:00:00.000Z',
          targetCategorySlugs: ['ao-khoac-blazer'],
          demandNote: 'Tăng cường vải Cotton Compact & Denim co giãn nhẹ',
        },
      ],
      materialPrepSummaryVi: 'Ưu tiên chuẩn bị vải Linen Kem Ngà cho đợt đặt hàng đầu tháng 12.',
      generatedAt: '2026-12-01T18:00:00.000Z',
    });
    expect(validCalendar.items).toHaveLength(1);

    // Strictly reject ANY sensitive retail price, cost, WAC, GMROI, margin, or budget field on item or root
    const forbiddenLeakCases: Array<Record<string, unknown>> = [
      { costPriceVnd: 480_000 },
      { marginPct: 62.5 },
      { retailPriceVnd: 2_890_000 },
      { weightedAvgCostVnd: 510_000 },
      { gmroi: 3.2 },
      { grossMarginPct: 61.0 },
    ];

    for (const leak of forbiddenLeakCases) {
      expect(
        PartnerForecastCalendarItemSchema.safeParse({ ...validItem, ...leak }).success,
        `PartnerForecastCalendarItemSchema must reject leaked field ${Object.keys(leak).join(',')}`,
      ).toBe(false);
      expect(
        PartnerForecastCalendarResponseSchema.safeParse({ ...validCalendar, ...leak }).success,
        `PartnerForecastCalendarResponseSchema must reject leaked root field ${Object.keys(leak).join(',')}`,
      ).toBe(false);
    }
  });

  it('validates Storefront Multi-Signal Personalized Recommendations schemas and Vietnamese signal labels', () => {
    for (const tag of Object.values(PersonalizedSignalTag)) {
      expect(PersonalizedSignalTagSchema.parse(tag)).toBe(tag);
      expect(PERSONALIZED_SIGNAL_LABELS_VI[tag].length).toBeGreaterThan(3);
    }

    const q = PersonalizedRecommendationsQuerySchema.parse({
      surface: 'pdp',
      excludeProductId: 'prod-current',
      preferredSize: 'M',
      limit: '4',
    });
    expect(q.surface).toBe('pdp');
    expect(q.limit).toBe(4);

    const recoItem = PersonalizedRecommendationItemSchema.parse({
      productId: 'prod-002',
      slug: 'quan-tay-nam-the-ceo-den',
      name: 'Quần Tây Nam The CEO Đen',
      categorySlug: 'quan-tay',
      primaryImageUrl: 'https://cdn.atelier.local/quan-tay-the-ceo.webp',
      priceVnd: 1_890_000,
      originalPriceVnd: 2_190_000,
      flashSalePriceVnd: 1_890_000,
      flashSaleDiscountPct: 14,
      isFlashSale: true,
      isTryonEnabled: true,
      inStockSizes: ['S', 'M', 'L'],
      matchedSizeCode: 'M',
      matchedSizeAvailableQty: 9,
      defaultSkuId: 'sku-cv-m',
      score: 94.5,
      signalTags: [PersonalizedSignalTag.TRYON_SIGNAL, PersonalizedSignalTag.BODY_FIT_MATCH],
      primarySignalTag: PersonalizedSignalTag.BODY_FIT_MATCH,
      reasonVi: 'Phù hợp số đo size M của bạn và tương đồng sản phẩm bạn vừa thử AI.',
      isWishlisted: false,
    });

    const recoRes = PersonalizedRecommendationsResponseSchema.parse({
      surface: 'pdp',
      personalized: true,
      fallbackUsed: false,
      preferredSize: 'M',
      rfmSegment: 'CHAMPION',
      signalsUsed: [PersonalizedSignalTag.TRYON_SIGNAL, PersonalizedSignalTag.BODY_FIT_MATCH],
      items: [recoItem],
      generatedAt: '2026-12-01T18:00:00.000Z',
    });
    expect(recoRes.items).toHaveLength(1);
    expect(recoRes.items[0]?.matchedSizeCode).toBe('M');
  });
});
