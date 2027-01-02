import { describe, expect, it } from 'vitest';
import {
  ALL_CHAT_SOCKET_EVENTS,
  ALL_SIZE_EXCHANGE_RESOLUTION_STATUSES,
  ALPHA_SIZE_LADDER,
  ChatChannel,
  ChatSessionDtoSchema,
  ChatSessionStatus,
  CopilotActionCardType,
  CopilotActionCardTypeSchema,
  EvaluateSizeExchangeRequestSchema,
  EvaluateSizeExchangeResponseSchema,
  Gender,
  McpToolName,
  McpToolSchemas,
  NUMERIC_WAIST_SIZE_LADDER,
  QuickSizeExchangeSubmitResponseSchema,
  QuickSizeExchangeSubmitSchema,
  SizeCode,
  SizeExchangeCandidateCardSchema,
  SizeExchangeFitDirection,
  SizeExchangeResolutionStatus,
  SizeExchangeSessionContextSchema,
  SizeLadderResolver,
  isFreeSizeCode,
  normalizeSizeCode,
  recommendSizeByMeasurements,
  resolveSizeStep,
  sortSizesByLadder,
  type SizeChartDto,
} from './index';

const SAMPLE_SIZE_CHART: SizeChartDto = {
  id: 'sc-tops-men-01',
  code: 'TOPS_MEN_VN',
  name: 'Bảng size Áo Thun & Sơ Mi Nam TryVibe',
  gender: Gender.MEN,
  garmentCategory: 'UPPER_BODY',
  fitNote: 'Phom F3 Regular chuẩn Nam Việt Nam',
  rows: [
    {
      sizeCode: SizeCode.XS,
      heightMinCm: 150,
      heightMaxCm: 158,
      weightMinKg: 40,
      weightMaxKg: 46,
      bustCm: 80,
      waistCm: 62,
      hipCm: 86,
    },
    {
      sizeCode: SizeCode.S,
      heightMinCm: 155,
      heightMaxCm: 163,
      weightMinKg: 46,
      weightMaxKg: 52,
      bustCm: 84,
      waistCm: 66,
      hipCm: 90,
    },
    {
      sizeCode: SizeCode.M,
      heightMinCm: 160,
      heightMaxCm: 168,
      weightMinKg: 52,
      weightMaxKg: 58,
      bustCm: 88,
      waistCm: 70,
      hipCm: 94,
    },
    {
      sizeCode: SizeCode.L,
      heightMinCm: 163,
      heightMaxCm: 172,
      weightMinKg: 58,
      weightMaxKg: 65,
      bustCm: 93,
      waistCm: 75,
      hipCm: 99,
    },
    {
      sizeCode: SizeCode.XL,
      heightMinCm: 166,
      heightMaxCm: 176,
      weightMinKg: 65,
      weightMaxKg: 74,
      bustCm: 98,
      waistCm: 80,
      hipCm: 104,
    },
  ],
};

describe('@atelier/contracts — SizeLadderResolver & Size Exchange Schemas', () => {
  it('normalizes alpha, numeric, and Freesize aliases deterministically', () => {
    expect(normalizeSizeCode('Size M')).toBe('M');
    expect(normalizeSizeCode('cỡ s')).toBe('S');
    expect(normalizeSizeCode('2XL')).toBe('XXL');
    expect(normalizeSizeCode('xx-l')).toBe('XXL');
    expect(normalizeSizeCode('3XL')).toBe('3XL');
    expect(normalizeSizeCode('XXXL')).toBe('3XL');
    expect(normalizeSizeCode('2XS')).toBe('XXS');
    expect(normalizeSizeCode('FS')).toBe('FREESIZE');
    expect(normalizeSizeCode('One Size')).toBe('FREESIZE');
    expect(normalizeSizeCode('Free Size')).toBe('FREESIZE');
    expect(normalizeSizeCode('free-size')).toBe('FREESIZE');
    expect(normalizeSizeCode('Size 29')).toBe('29');
    expect(normalizeSizeCode('W30')).toBe('30');
    expect(normalizeSizeCode('   ')).toBe('');
    expect(normalizeSizeCode(null)).toBe('');

    expect(isFreeSizeCode('FS')).toBe(true);
    expect(isFreeSizeCode('One Size')).toBe(true);
    expect(isFreeSizeCode('M')).toBe(false);

    expect(sortSizesByLadder(['XL', 'S', '2XL', 'M', 'XS', 'L'])).toEqual([
      'XS',
      'S',
      'M',
      'L',
      'XL',
      'XXL',
    ]);
    expect(sortSizesByLadder(['32', '28', '34', '30'])).toEqual(['28', '30', '32', '34']);
    expect(SizeLadderResolver.ALPHA_SIZE_LADDER).toEqual(ALPHA_SIZE_LADDER);
    expect(SizeLadderResolver.NUMERIC_WAIST_SIZE_LADDER).toEqual(NUMERIC_WAIST_SIZE_LADDER);
  });

  it('resolves international alpha ladder, numeric waist ladder, and custom product availableSizes', () => {
    // 1. Alpha +1 and +2 steps
    const up1 = resolveSizeStep({ currentSize: 'Size M', direction: 'LARGER', stepCount: 1 });
    expect(up1.status).toBe('RESOLVED');
    expect(up1.normalizedCurrentSize).toBe('M');
    expect(up1.targetSize).toBe('L');
    expect(up1.stepDelta).toBe(1);
    expect(up1.isFreeSize).toBe(false);
    expect(up1.alternativeCandidateSizes).toEqual(['XL', 'XXL', '3XL']);

    const up2 = resolveSizeStep({ currentSize: 'S', direction: 'LARGER', stepCount: 2 });
    expect(up2.status).toBe('RESOLVED');
    expect(up2.targetSize).toBe('L');
    expect(up2.stepDelta).toBe(2);

    const down1 = resolveSizeStep({ currentSize: '2XL', direction: 'SMALLER', stepCount: 1 });
    expect(down1.status).toBe('RESOLVED');
    expect(down1.normalizedCurrentSize).toBe('XXL');
    expect(down1.targetSize).toBe('XL');
    expect(down1.stepDelta).toBe(-1);

    // 2. Numeric waist ladder
    const pantsUp = resolveSizeStep({ currentSize: 'Size 29', direction: 'LARGER' });
    expect(pantsUp.status).toBe('RESOLVED');
    expect(pantsUp.targetSize).toBe('30');
    expect(pantsUp.sortedLadder).toEqual([
      '26',
      '27',
      '28',
      '29',
      '30',
      '31',
      '32',
      '33',
      '34',
      '35',
      '36',
    ]);

    const pantsDown = resolveSizeStep({ currentSize: '27', direction: 'SMALLER' });
    expect(pantsDown.status).toBe('RESOLVED');
    expect(pantsDown.targetSize).toBe('26');

    // 3. Custom product availableSizes (even-numbered waist sizes)
    const customEvenWaist = resolveSizeStep({
      currentSize: '28',
      direction: 'LARGER',
      availableSizes: ['34', '28', '32', '30'],
    });
    expect(customEvenWaist.status).toBe('RESOLVED');
    expect(customEvenWaist.sortedLadder).toEqual(['28', '30', '32', '34']);
    expect(customEvenWaist.targetSize).toBe('30');

    // 4. Custom product availableSizes where stepCount = 2 clamps cleanly to top available size
    const clampedUp = resolveSizeStep({
      currentSize: 'L',
      direction: 'LARGER',
      stepCount: 2,
      availableSizes: ['S', 'M', 'L', 'XL'],
    });
    expect(clampedUp.status).toBe('RESOLVED');
    expect(clampedUp.targetSize).toBe('XL');
    expect(clampedUp.stepDelta).toBe(1);
    expect(clampedUp.explanationVi).toContain('XL');
  });

  it('handles FREESIZE, min/max boundaries, explicitTargetSize, and unrecognized sizes cleanly', () => {
    const freeSize = resolveSizeStep({ currentSize: 'One Size', direction: 'LARGER' });
    expect(freeSize.status).toBe('FREESIZE_NO_STEPS');
    expect(freeSize.isFreeSize).toBe(true);
    expect(freeSize.targetSize).toBeNull();
    expect(freeSize.normalizedCurrentSize).toBe('FREESIZE');

    const freeSizeCatalog = resolveSizeStep({
      currentSize: 'M',
      direction: 'LARGER',
      availableSizes: ['FS'],
    });
    expect(freeSizeCatalog.status).toBe('FREESIZE_NO_STEPS');
    expect(freeSizeCatalog.isFreeSize).toBe(true);

    const maxReachedDefault = resolveSizeStep({ currentSize: '3XL', direction: 'LARGER' });
    expect(maxReachedDefault.status).toBe('BOUNDARY_MAX_REACHED');
    expect(maxReachedDefault.boundaryReached).toBe('MAX');
    expect(maxReachedDefault.targetSize).toBeNull();

    const minReachedDefault = resolveSizeStep({ currentSize: '26', direction: 'SMALLER' });
    expect(minReachedDefault.status).toBe('BOUNDARY_MIN_REACHED');
    expect(minReachedDefault.boundaryReached).toBe('MIN');
    expect(minReachedDefault.targetSize).toBeNull();

    const maxReachedProduct = resolveSizeStep({
      currentSize: 'L',
      direction: 'LARGER',
      availableSizes: ['S', 'M', 'L'],
    });
    expect(maxReachedProduct.status).toBe('BOUNDARY_MAX_REACHED');
    expect(maxReachedProduct.boundaryReached).toBe('MAX');
    expect(maxReachedProduct.targetSize).toBeNull();

    const minReachedProduct = resolveSizeStep({
      currentSize: 'S',
      direction: 'SMALLER',
      availableSizes: ['S', 'M', 'L'],
    });
    expect(minReachedProduct.status).toBe('BOUNDARY_MIN_REACHED');
    expect(minReachedProduct.boundaryReached).toBe('MIN');

    const explicitValid = resolveSizeStep({
      currentSize: 'S',
      direction: 'EXACT',
      explicitTargetSize: 'Size L',
      availableSizes: ['XS', 'S', 'M', 'L', 'XL'],
    });
    expect(explicitValid.status).toBe('RESOLVED');
    expect(explicitValid.targetSize).toBe('L');
    expect(explicitValid.stepDelta).toBe(2);

    const explicitAboveProductMax = resolveSizeStep({
      currentSize: 'M',
      direction: 'EXACT',
      explicitTargetSize: '2XL',
      availableSizes: ['S', 'M', 'L', 'XL'],
    });
    expect(explicitAboveProductMax.status).toBe('BOUNDARY_MAX_REACHED');
    expect(explicitAboveProductMax.boundaryReached).toBe('MAX');

    const unknown = resolveSizeStep({ currentSize: 'UNKNOWN_XYZ', direction: 'LARGER' });
    expect(unknown.status).toBe('UNRECOGNIZED_SIZE');
    expect(unknown.targetSize).toBeNull();
  });

  it('recommends size by real SizeChart rows while strictly respecting fitComplaint direction', () => {
    // 1. Direct measurement match (164cm, 55kg, bust 88, waist 70 -> M)
    const directM = recommendSizeByMeasurements(SAMPLE_SIZE_CHART, {
      heightCm: 164,
      weightKg: 55,
      bustCm: 88,
      waistCm: 70,
    });
    expect(directM.status).toBe('RESOLVED');
    expect(directM.matchedByChart).toBe(true);
    expect(directM.recommendedSize).toBe('M');
    expect(directM.targetSize).toBe('M');

    // 2. Customer has M and complains it's too tight (LARGER) even though stats sit near M -> MUST step up to L
    const tightAtM = recommendSizeByMeasurements(
      SAMPLE_SIZE_CHART,
      { heightCm: 164, weightKg: 55, bustCm: 89, waistCm: 71 },
      'M',
      'LARGER',
    );
    expect(tightAtM.status).toBe('RESOLVED');
    expect(tightAtM.recommendedSize).toBe('L');
    expect(tightAtM.fitComplaintApplied).toBe(true);

    // 3. Customer bought S, measurements clearly match L (62kg, bust 93, waist 75) + LARGER -> jumps to L
    const jumpToL = recommendSizeByMeasurements(
      SAMPLE_SIZE_CHART,
      { heightCm: 168, weightKg: 62, bustCm: 93, waistCm: 75 },
      'S',
      'LARGER',
    );
    expect(jumpToL.status).toBe('RESOLVED');
    expect(jumpToL.recommendedSize).toBe('L');

    // 4. Customer has M and complains it's too loose (SMALLER) -> steps down to S
    const looseAtM = recommendSizeByMeasurements(
      SAMPLE_SIZE_CHART,
      { heightCm: 162, weightKg: 53 },
      'M',
      'SMALLER',
    );
    expect(looseAtM.status).toBe('RESOLVED');
    expect(looseAtM.recommendedSize).toBe('S');
    expect(looseAtM.fitComplaintApplied).toBe(true);

    // 5. Customer already at max XL and complains tight -> BOUNDARY_MAX_REACHED
    const maxChartEdge = recommendSizeByMeasurements(
      SAMPLE_SIZE_CHART,
      { heightCm: 170, weightKg: 70 },
      'XL',
      'LARGER',
    );
    expect(maxChartEdge.status).toBe('BOUNDARY_MAX_REACHED');
    expect(maxChartEdge.boundaryReached).toBe('MAX');
    expect(maxChartEdge.recommendedSize).toBeNull();

    // 6. Fallback cleanly to ladder stepping when sizeChart is null
    const fallbackNoChart = recommendSizeByMeasurements(null, { weightKg: 60 }, 'M', 'LARGER');
    expect(fallbackNoChart.status).toBe('RESOLVED');
    expect(fallbackNoChart.matchedByChart).toBe(false);
    expect(fallbackNoChart.recommendedSize).toBe('L');
  });

  it('validates all Size Exchange Zod schemas, MCP tool registration, and backward-compatible ChatSessionDtoSchema', () => {
    expect(ALL_CHAT_SOCKET_EVENTS).toHaveLength(9);
    expect(ALL_SIZE_EXCHANGE_RESOLUTION_STATUSES).toHaveLength(8);
    expect(CopilotActionCardType.SIZE_EXCHANGE_CARD).toBe('SIZE_EXCHANGE_CARD');
    expect(CopilotActionCardTypeSchema.parse('SIZE_EXCHANGE_CARD')).toBe('SIZE_EXCHANGE_CARD');
    expect(McpToolName.EVALUATE_CUSTOMER_SIZE_EXCHANGE).toBe('evaluate_customer_size_exchange');
    expect(McpToolSchemas[McpToolName.EVALUATE_CUSTOMER_SIZE_EXCHANGE].audience).toBe('CUSTOMER');
    expect(McpToolSchemas[McpToolName.EVALUATE_CUSTOMER_SIZE_EXCHANGE].mode).toBe('READ_ONLY');

    const evalReq = EvaluateSizeExchangeRequestSchema.parse({
      orderCode: 'ORD-20261220-0001',
      productKeyword: 'áo sơ mi',
      fitDirection: SizeExchangeFitDirection.LARGER,
      stepCount: 1,
      measurements: { heightCm: 165, weightKg: 58 },
      sessionId: 'sess-szex-01',
    });
    expect(evalReq.fitDirection).toBe('LARGER');
    expect(evalReq.stepCount).toBe(1);

    const card = SizeExchangeCandidateCardSchema.parse({
      type: 'SIZE_EXCHANGE_CARD',
      resolutionStatus: SizeExchangeResolutionStatus.READY_TO_EXCHANGE,
      orderId: 'ord-id-01',
      orderCode: 'ORD-20261220-0001',
      orderItemId: 'oi-01',
      productId: 'prod-01',
      productName: 'Áo Sơ Mi Nam Oxford Non-Branded',
      productSlug: 'ao-so-mi-nam-oxford-non-branded',
      productImageUrl: 'https://cdn.tryvibe.local/shirt.webp',
      colorName: 'Trắng Ngà',
      currentSkuId: 'sku-m',
      currentSkuCode: 'TV-SHIRT-IVR-M',
      currentSize: 'M',
      targetSize: 'L',
      targetSkuId: 'sku-l',
      targetSkuCode: 'TV-SHIRT-IVR-L',
      availableQty: 8,
      sameColorInStock: true,
      isFreeSize: false,
      boundaryReached: false,
      remainingReturnDays: 5,
      daysSinceDelivery: 2,
      exchangeWindowDays: 7,
      remainingExchangeableQty: 1,
      priceDifferenceVnd: 0,
      fitDirection: SizeExchangeFitDirection.LARGER,
      selectableItems: [],
      alternativeSizesInStock: [
        { skuId: 'sku-xl', skuCode: 'TV-SHIRT-IVR-XL', sizeCode: 'XL', availableQty: 3, priceDifferenceVnd: 0 },
      ],
      alternativeColorsInStock: [],
      policySummaryVi: 'Đơn hàng còn 5 ngày trong thời hạn đổi size 7 ngày (còn nguyên tem mác, chưa giặt).',
    });
    expect(card.type).toBe('SIZE_EXCHANGE_CARD');
    expect(card.availableQty).toBe(8);

    const evalRes = EvaluateSizeExchangeResponseSchema.parse({
      resolutionStatus: SizeExchangeResolutionStatus.READY_TO_EXCHANGE,
      card,
      reasonCode: 'TARGET_SIZE_AVAILABLE_SAME_COLOR',
      summaryVi: 'Size L màu Trắng Ngà hiện còn 8 sản phẩm, đủ điều kiện đổi size ngay.',
    });
    expect(evalRes.card.targetSize).toBe('L');

    const submitReq = QuickSizeExchangeSubmitSchema.parse({
      orderCode: 'ORD-20261220-0001',
      orderItemId: 'oi-01',
      targetSkuId: 'sku-l',
      targetSize: 'L',
      fitDirection: SizeExchangeFitDirection.LARGER,
      reasonNote: 'Áo mặc hơi chật vai, muốn đổi lên size L',
      sessionId: 'sess-szex-01',
    });
    expect(submitReq.qty).toBe(1);

    const submitRes = QuickSizeExchangeSubmitResponseSchema.parse({
      rmaId: 'rma-01',
      rmaCode: 'RMA-20261220-0001',
      rmaType: 'SIZE_EXCHANGE',
      status: 'RMA_REQUESTED',
      orderCode: 'ORD-20261220-0001',
      fromSize: 'M',
      targetSize: 'L',
      targetSkuId: 'sku-l',
      createdAt: '2026-12-20T14:00:00.000Z',
      detailHref: '/don-hang/ORD-20261220-0001',
      summaryVi: 'Đã tạo yêu cầu đổi size RMA-20261220-0001 từ Size M sang Size L.',
    });
    expect(submitRes.rmaType).toBe('SIZE_EXCHANGE');
    expect(submitRes.autoDispatched).toBeUndefined();

    const autoDispatchedSubmitRes = QuickSizeExchangeSubmitResponseSchema.parse({
      ...submitRes,
      autoDispatched: true,
      assignedAgentId: 'usr-order-staff-2',
      assignedAgentName: 'Lê Hoàng Nam',
      sessionStatus: ChatSessionStatus.AGENT_HANDLING,
    });
    expect(autoDispatchedSubmitRes.autoDispatched).toBe(true);
    expect(autoDispatchedSubmitRes.assignedAgentName).toBe('Lê Hoàng Nam');
    expect(autoDispatchedSubmitRes.sessionStatus).toBe(ChatSessionStatus.AGENT_HANDLING);

    const sessionCtx = SizeExchangeSessionContextSchema.parse({
      orderCode: 'ORD-20261220-0001',
      productName: 'Áo Sơ Mi Nam Oxford Non-Branded',
      colorName: 'Trắng Ngà',
      currentSize: 'M',
      targetSize: 'L',
      targetAvailableQty: 8,
      resolutionStatus: SizeExchangeResolutionStatus.READY_TO_EXCHANGE,
      rmaCode: 'RMA-20261220-0001',
      updatedAt: '2026-12-20T14:01:00.000Z',
    });
    expect(sessionCtx.rmaCode).toBe('RMA-20261220-0001');

    const chatSession = ChatSessionDtoSchema.parse({
      id: 'sess-szex-01',
      sessionCode: 'CHT-20261220-0001',
      channel: ChatChannel.STOREFRONT,
      status: ChatSessionStatus.ACTIVE,
      sizeExchangeContext: sessionCtx,
      createdAt: '2026-12-20T14:00:00.000Z',
      updatedAt: '2026-12-20T14:01:00.000Z',
    });
    expect(chatSession.sizeExchangeContext?.targetSize).toBe('L');

    // Backward-compatible when sizeExchangeContext is omitted
    const legacySession = ChatSessionDtoSchema.parse({
      id: 'sess-legacy-01',
      sessionCode: 'CHT-20261220-0002',
      channel: ChatChannel.STOREFRONT,
      status: ChatSessionStatus.ACTIVE,
      createdAt: '2026-12-20T14:00:00.000Z',
      updatedAt: '2026-12-20T14:00:00.000Z',
    });
    expect(legacySession.sizeExchangeContext).toBeUndefined();
  });
});
