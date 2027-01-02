import { describe, expect, it } from 'vitest';
import {
  ALL_POLICY_RAG_RULE_CARD_IDS,
  ATELIER_RAG_KNOWLEDGE_DOCS,
  ATOMIC_RAG_RULE_CARD_IDS,
  SIZE_EXCHANGE_RAG_RULE_CARD_ID,
  enforceFactConsistencyGuard,
  enforceGroundingGuard,
  enforceHandoverHarnessPolicy,
  enforceSizeExchangeFactGuard,
  sanitizeBrandAndTechOutput,
} from './index';

describe('Layer 3 + Layer 6 — 4 Atomic RULE_* RAG Cards & 3 Deterministic Chatbot Post-Guards', () => {
  it('registers all 4 Atomic RULE_* cards with domain = "policy" (never operations_sop) and zero internal tech jargon', () => {
    expect(ATOMIC_RAG_RULE_CARD_IDS).toEqual([
      'RULE_PROOF_VALIDATION',
      'RULE_RETURN_EXCHANGE_POLICY',
      'RULE_ORDER_MISMATCH_TROUBLESHOOTING',
      'RULE_HUMAN_HANDOVER_SOP',
    ]);

    for (const ruleId of ATOMIC_RAG_RULE_CARD_IDS) {
      const doc = ATELIER_RAG_KNOWLEDGE_DOCS.find((d) => d.id === ruleId);
      expect(doc).toBeDefined();
      expect(doc?.domain).toBe('policy');
      expect(doc?.domain).not.toBe('operations_sop');
      expect(doc?.category).not.toBe('operations_sop');
      expect(doc?.content.length).toBeGreaterThan(120);
      expect(doc?.content).not.toMatch(/\b(?:MCP|RAG|PII|ERP|ai_muted|NO_GROUNDED_EVIDENCE)\b/i);
    }
  });

  it('enforceGroundingGuard abstains honestly when RRF < 0.025, blocks fabricated 50% / ORD-... / 162cm·52kg, and preserves grounded answers', () => {
    // 1. Out-of-RAG query where LLM tried to hallucinate 50% birthday tailoring promo
    const ungrounded = enforceGroundingGuard({
      reply:
        'Dạ shop có nhận may đo vest cưới và giảm 50% nhân dịp sinh nhật cho đơn ORD-2026-9999 chỉ còn 1.500.000₫ ạ!',
      userQuery: 'shop có nhận may đo vest cưới giảm 50% sinh nhật ko?',
      evidenceText: 'KHÔNG CÓ TÀI LIỆU KHỚP TRONG KHO TRI THỨC',
      topRrfScore: 0.012,
      hasVerifiedToolEvidence: false,
      hasGroundedRagHit: false,
    });
    expect(ungrounded.status).toBe('ABSTAIN_NO_HALLUCINATION');
    expect(ungrounded.flag).toBe('NO_GROUNDED_EVIDENCE');
    expect(ungrounded.reply).not.toContain('50%');
    expect(ungrounded.reply).not.toContain('ORD-');
    expect(ungrounded.reply).not.toContain('1.500.000');
    expect(ungrounded.blockedFabrications).toEqual(
      expect.arrayContaining(['ORD-2026-9999', '50%', '1.500.000₫']),
    );

    // 2. Missing measurements -> blocks fake 162cm · 52kg default
    const missingMeasure = enforceGroundingGuard({
      reply: 'Tư vấn kích cỡ cho dáng 162cm · 52kg: bạn nên mặc Size M ạ.',
      userQuery: 'áo blazer mặc size gì vừa shop?',
      evidenceText:
        'Bảng size Áo & Blazer chuẩn phom Việt: S (155–163cm, 46–52kg), M (160–168cm, 52–58kg).',
      topRrfScore: 0.031,
      hasVerifiedToolEvidence: false,
      hasGroundedRagHit: true,
      missingSlots: ['heightCm', 'weightKg'],
      knownHeightCm: null,
      knownWeightKg: null,
    });
    expect(missingMeasure.flag).toBe('FAKE_MEASUREMENT_BLOCKED');
    expect(missingMeasure.reply).not.toContain('162cm');
    expect(missingMeasure.reply).toContain('chiều cao');
    expect(missingMeasure.reply).toContain('cân nặng');

    // 3. Grounded silk care answer passes cleanly
    const groundedSilk = enforceGroundingGuard({
      reply:
        'Dạ với Áo Sơ Mi Lụa, Quý khách nên giặt tay nhẹ nhàng bằng nước mát dưới 30°C với dung dịch pH trung tính, không giặt máy lồng quay mạnh ạ.',
      userQuery: 'mẫu đó giặt máy đc ko shop?',
      evidenceText:
        '[rag_doc_07_care_silk_organza] Áo sơ mi lụa bắt buộc giặt tay nhẹ nhàng bằng nước mát dưới 30°C, tuyệt đối không giặt máy lồng quay mạnh.',
      topRrfScore: 0.032,
      hasVerifiedToolEvidence: false,
      hasGroundedRagHit: true,
    });
    expect(groundedSilk.status).toBe('GROUNDED');
    expect(groundedSilk.flag).toBe('OK');
    expect(groundedSilk.reply).toContain('30°C');
  });

  it('enforceFactConsistencyGuard blocks false defect-photo / return-eligibility / exact-amount claims and strips WAC', () => {
    // 1. SENSITIVE_ID_CARD falsely praised as valid defect photo
    const cccdGuard = enforceFactConsistencyGuard({
      reply: 'Dạ ảnh sản phẩm lỗi đạt chuẩn kiểm định, đơn hàng đủ điều kiện đổi trả ngay ạ!',
      imageCategory: 'SENSITIVE_ID_CARD',
    });
    expect(cccdGuard.consistent).toBe(false);
    expect(cccdGuard.violations).toContain('IMAGE_CATEGORY_MISMATCH');
    expect(cccdGuard.appliedRuleIds).toContain('RULE_PROOF_VALIDATION');
    expect(cccdGuard.reply).not.toContain('đạt chuẩn kiểm định');
    expect(cccdGuard.reply).toContain('BL-...');

    // 2. Expired order (remainingReturnDays = -5) falsely claimed eligible + WAC leak
    const expiredGuard = enforceFactConsistencyGuard({
      reply:
        'Đơn hàng ORD-2026-0088 còn đủ điều kiện đổi trả miễn phí (WAC costPriceVnd = 450000).',
      verifiedOrderContext: {
        matched: true,
        orderCode: 'ORD-2026-0088',
        orderStatus: 'DELIVERED',
        returnPolicy: {
          eligible: false,
          windowDays: 7,
          daysSinceDelivery: 12,
          remainingReturnDays: -5,
        },
      },
    });
    expect(expiredGuard.consistent).toBe(false);
    expect(expiredGuard.violations).toEqual(
      expect.arrayContaining([
        'RESTRICTED_COST_OR_WAC_LEAK',
        'INELIGIBLE_RETURN_CLAIMED_ELIGIBLE',
      ]),
    );
    expect(expiredGuard.appliedRuleIds).toContain('RULE_RETURN_EXCHANGE_POLICY');
    expect(expiredGuard.reply).toContain('quá hạn đổi trả 5 ngày');
    expect(expiredGuard.reply).not.toMatch(/wac|costpricevnd/i);

    // 3. Amount mismatch falsely claimed exact
    const mismatchGuard = enforceFactConsistencyGuard({
      reply: 'Số tiền đã khớp hoàn toàn, không phát hiện chênh lệch.',
      verifiedOrderContext: {
        matched: true,
        orderCode: 'ORD-2026-0099',
        grandTotalVnd: 1_890_000,
        extractedAmountVnd: 1_590_000,
        amountMatched: false,
        amountDiffVnd: -300_000,
      },
    });
    expect(mismatchGuard.consistent).toBe(false);
    expect(mismatchGuard.violations).toContain('AMOUNT_MISMATCH_CLAIMED_EXACT');
    expect(mismatchGuard.appliedRuleIds).toContain('RULE_ORDER_MISMATCH_TROUBLESHOOTING');
    expect(mismatchGuard.reply).toContain('chưa khớp');

    // 4. INVALID_OR_UNREADABLE OCR-fallback order picker (**2 đơn hàng**) is preserved cleanly
    const pickerReply =
      'Hệ thống đọc ảnh của TryVibe Fashion Store hiện đang tạm bận nên chưa trích xuất được chi tiết trên ảnh, tuy nhiên TryVibe AI đã tìm thấy **2 đơn hàng** gần đây trong tài khoản của Quý khách:\n• **#ORD-2026-001234** — Đã giao hàng · **Còn hạn đổi trả (2/14 ngày)**\n• **#ORD-2026-000888** — Đã giao hàng · **Quá hạn đổi trả (18/14 ngày)**';
    const pickerGuard = enforceFactConsistencyGuard({
      reply: pickerReply,
      imageCategory: 'INVALID_OR_UNREADABLE',
    });
    expect(pickerGuard.consistent).toBe(true);
    expect(pickerGuard.reply).toContain('#ORD-2026-001234');
    expect(pickerGuard.reply).toContain('Còn hạn đổi trả');
  });

  it('enforceHandoverHarnessPolicy enforces the 3 Smart Handover triggers and keeps aiMuted = false until AGENT_HANDLING', () => {
    expect(
      enforceHandoverHarnessPolicy({
        isAttachmentUploadEvent: true,
        imageCategory: 'SENSITIVE_ID_CARD',
      }),
    ).toMatchObject({
      allowEscalation: false,
      nextStatus: 'ACTIVE',
      aiMuted: false,
      appliedRuleId: 'RULE_PROOF_VALIDATION',
    });

    expect(
      enforceHandoverHarnessPolicy({
        isNormalPolicyOrShoppingQuery: true,
        policyDisputeTurns: 0,
      }),
    ).toMatchObject({
      allowEscalation: false,
      nextStatus: 'ACTIVE',
      aiMuted: false,
    });

    expect(
      enforceHandoverHarnessPolicy({
        explicitCustomerRequest: true,
      }),
    ).toMatchObject({
      allowEscalation: true,
      nextStatus: 'ESCALATED_TO_HUMAN',
      aiMuted: false,
      canCustomerResumeAi: true,
      trigger: 'CUSTOMER_EXPLICIT_REQUEST',
    });

    expect(
      enforceHandoverHarnessPolicy({
        verifiedEligibleRmaConfirmed: true,
      }),
    ).toMatchObject({
      allowEscalation: true,
      nextStatus: 'ESCALATED_TO_HUMAN',
      aiMuted: false,
      canCustomerResumeAi: true,
      trigger: 'VERIFIED_RETURN_CONFIRMED',
    });

    expect(
      enforceHandoverHarnessPolicy({
        policyDisputeTurns: 2,
      }),
    ).toMatchObject({
      allowEscalation: true,
      nextStatus: 'ESCALATED_TO_HUMAN',
      aiMuted: false,
      canCustomerResumeAi: true,
      trigger: 'REPEATED_POLICY_DISPUTE',
    });

    expect(
      enforceHandoverHarnessPolicy({
        agentTakenOver: true,
      }),
    ).toMatchObject({
      allowEscalation: false,
      nextStatus: 'AGENT_HANDLING',
      aiMuted: true,
      canCustomerResumeAi: false,
    });
  });

  it('registers RULE_SIZE_EXCHANGE_POLICY and RULE_SIZE_OUTLIER_TALL_SLIM_CURVY with domain="policy" while keeping ATOMIC_RAG_RULE_CARD_IDS backward-compatible at 4 IDs', () => {
    expect(ATOMIC_RAG_RULE_CARD_IDS).toHaveLength(4);
    expect(SIZE_EXCHANGE_RAG_RULE_CARD_ID).toBe('RULE_SIZE_EXCHANGE_POLICY');
    expect(ALL_POLICY_RAG_RULE_CARD_IDS).toEqual([
      'RULE_PROOF_VALIDATION',
      'RULE_RETURN_EXCHANGE_POLICY',
      'RULE_ORDER_MISMATCH_TROUBLESHOOTING',
      'RULE_HUMAN_HANDOVER_SOP',
      'RULE_SIZE_EXCHANGE_POLICY',
      'RULE_SIZE_OUTLIER_TALL_SLIM_CURVY',
    ]);

    const szexDoc = ATELIER_RAG_KNOWLEDGE_DOCS.find(
      (d) => d.id === SIZE_EXCHANGE_RAG_RULE_CARD_ID,
    );
    expect(szexDoc).toBeDefined();
    expect(szexDoc?.domain).toBe('policy');
    expect(szexDoc?.domain).not.toBe('operations_sop');
    expect(szexDoc?.content).toContain('TryVibe Fashion Store');
    expect(szexDoc?.content).toContain('14 ngày');
    expect(szexDoc?.content).toContain('tem mác');
    expect(szexDoc?.content).toContain('Final Sale');
    expect(szexDoc?.content).toContain('giao nhầm size');
    expect(szexDoc?.content).not.toMatch(
      /\b(?:qwen|ollama|local\s+ai|mcp|rag|hnsw|rma_request|no_grounded_evidence|postgresql|wac|cogs|pii|erp|ai_muted)\b/i,
    );
  });

  it('enforceSizeExchangeFactGuard blocks false in-stock/ready claims, expired/undelivered/duplicate eligibility, and defect-photo demands', () => {
    // 1. Out of stock same color -> blocks claiming "kho còn hàng / đổi ngay"
    const oosBlocked = enforceSizeExchangeFactGuard({
      reply: 'Dạ kho còn hàng Size L màu Trắng Ngà, Quý khách đổi ngay được ạ!',
      intent: 'SIZE_FIT_EXCHANGE',
      evaluation: {
        resolutionStatus: 'TARGET_SIZE_OUT_OF_STOCK',
        orderCode: 'ORD-20261220-0010',
        productName: 'Áo Sơ Mi Lụa Tơ Tằm TryVibe',
        colorName: 'Trắng Ngà',
        currentSize: 'M',
        targetSize: 'L',
        targetAvailableQty: 0,
        sameColorInStock: false,
        alternativeColorsCount: 1,
      },
    });
    expect(oosBlocked.consistent).toBe(false);
    expect(oosBlocked.violations).toContain('SIZE_EXCHANGE_FALSE_IN_STOCK_CLAIM');
    expect(oosBlocked.appliedRuleIds).toContain('RULE_SIZE_EXCHANGE_POLICY');
    expect(oosBlocked.reply).toContain('tạm hết hàng');

    // 1b. Truthful out-of-stock reply mentioning alternative color in stock is preserved cleanly
    const oosTruthful = enforceSizeExchangeFactGuard({
      reply:
        'Rất tiếc, Size L màu Trắng Ngà hiện tạm hết hàng nên chưa thể đổi ngay cùng màu. Tuy nhiên, màu khác là Xanh Navy hiện còn hàng Size L để Quý khách chọn đổi ạ.',
      intent: 'SIZE_FIT_EXCHANGE',
      evaluation: {
        resolutionStatus: 'TARGET_SIZE_OUT_OF_STOCK',
        orderCode: 'ORD-20261220-0010',
        targetAvailableQty: 0,
        sameColorInStock: false,
        alternativeColorsCount: 1,
      },
    });
    expect(oosTruthful.consistent).toBe(true);
    expect(oosTruthful.violations).toHaveLength(0);

    // 2. Freesize / boundary reached -> blocks claiming "còn hàng / đổi ngay"
    const freeSizeBlocked = enforceSizeExchangeFactGuard({
      reply: 'Dạ kho còn sẵn size lớn hơn để đổi ngay cho Quý khách ạ!',
      intent: 'SIZE_FIT_EXCHANGE',
      evaluation: {
        resolutionStatus: 'FREESIZE_OR_BOUNDARY',
        orderCode: 'ORD-20261220-0011',
        productName: 'Khăn Choàng Lụa TryVibe',
        currentSize: 'FREESIZE',
        isFreeSize: true,
        targetAvailableQty: 0,
      },
    });
    expect(freeSizeBlocked.consistent).toBe(false);
    expect(freeSizeBlocked.violations).toContain('SIZE_EXCHANGE_FREESIZE_OR_BOUNDARY_CLAIM');
    expect(freeSizeBlocked.reply).toContain('Freesize');

    const maxBoundaryBlocked = enforceSizeExchangeFactGuard({
      reply: 'Dạ sản phẩm hiện sẵn sàng đổi size ngay lên cỡ lớn hơn ạ.',
      intent: 'SIZE_FIT_EXCHANGE',
      evaluation: {
        resolutionStatus: 'FREESIZE_OR_BOUNDARY',
        orderCode: 'ORD-20261220-0012',
        currentSize: 'XL',
        boundaryReached: 'MAX',
        targetAvailableQty: 0,
      },
    });
    expect(maxBoundaryBlocked.consistent).toBe(false);
    expect(maxBoundaryBlocked.violations).toContain('SIZE_EXCHANGE_FREESIZE_OR_BOUNDARY_CLAIM');
    expect(maxBoundaryBlocked.reply).toContain('kích cỡ lớn nhất');

    // 3. Ineligible statuses -> blocks claiming "đủ điều kiện đổi size"
    const expiredBlocked = enforceSizeExchangeFactGuard({
      reply: 'Đơn hàng #ORD-20261201-0020 vẫn còn đủ điều kiện đổi size miễn phí ạ!',
      intent: 'SIZE_FIT_EXCHANGE',
      evaluation: {
        resolutionStatus: 'OUT_OF_EXCHANGE_WINDOW',
        orderCode: 'ORD-20261201-0020',
        daysSinceDelivery: 12,
        exchangeWindowDays: 7,
        remainingReturnDays: -5,
      },
    });
    expect(expiredBlocked.consistent).toBe(false);
    expect(expiredBlocked.violations).toContain('SIZE_EXCHANGE_EXPIRED_WINDOW_CLAIMED_ELIGIBLE');
    expect(expiredBlocked.reply).toContain('quá hạn đổi size 5 ngày');

    const undeliveredBlocked = enforceSizeExchangeFactGuard({
      reply: 'Đơn hàng #ORD-20261220-0021 đủ điều kiện đổi size ngay nhé!',
      intent: 'SIZE_FIT_EXCHANGE',
      evaluation: {
        resolutionStatus: 'ORDER_NOT_DELIVERED',
        orderCode: 'ORD-20261220-0021',
      },
    });
    expect(undeliveredBlocked.consistent).toBe(false);
    expect(undeliveredBlocked.violations).toContain('SIZE_EXCHANGE_UNDELIVERED_CLAIMED_ELIGIBLE');
    expect(undeliveredBlocked.reply).toContain('chưa ở trạng thái giao hàng thành công');

    const dupRmaBlocked = enforceSizeExchangeFactGuard({
      reply: 'Đơn #ORD-20261219-0022 đủ điều kiện đổi size ngay, em tạo mới cho mình nhé.',
      intent: 'SIZE_FIT_EXCHANGE',
      evaluation: {
        resolutionStatus: 'ALREADY_HAS_ACTIVE_RMA',
        orderCode: 'ORD-20261219-0022',
        existingRmaCode: 'RMA-20261219-0099',
        existingRmaStatus: 'RMA_REQUESTED',
      },
    });
    expect(dupRmaBlocked.consistent).toBe(false);
    expect(dupRmaBlocked.violations).toContain('SIZE_EXCHANGE_DUPLICATE_RMA_CLAIMED_ELIGIBLE');
    expect(dupRmaBlocked.reply).toContain('RMA-20261219-0099');

    // 4. Blocks demanding defect/torn photos during SIZE_FIT_EXCHANGE
    const defectPhotoDemanded = enforceSizeExchangeFactGuard({
      reply: 'Quý khách vui lòng chụp ảnh vết rách hoặc ảnh sản phẩm lỗi để em duyệt đổi size nhé.',
      intent: 'SIZE_FIT_EXCHANGE',
      evaluation: {
        resolutionStatus: 'READY_TO_EXCHANGE',
        orderCode: 'ORD-20261219-0030',
        productName: 'Áo Blazer Linen',
        currentSize: 'M',
        targetSize: 'L',
        targetAvailableQty: 5,
      },
    });
    expect(defectPhotoDemanded.consistent).toBe(false);
    expect(defectPhotoDemanded.violations).toContain('SIZE_EXCHANGE_DEFECT_PHOTO_DEMANDED');
    expect(defectPhotoDemanded.reply).toContain('không cần chụp ảnh vết rách');

    // 4b. Negated reassurance ("không cần chụp ảnh sản phẩm lỗi") is allowed
    const defectPhotoNegatedOk = enforceSizeExchangeFactGuard({
      reply:
        'Yêu cầu đổi từ Size M sang Size L không cần chụp ảnh vết rách hay ảnh sản phẩm lỗi — Quý khách chỉ cần giữ nguyên tem mác và chưa giặt là ạ.',
      intent: 'SIZE_FIT_EXCHANGE',
      evaluation: {
        resolutionStatus: 'READY_TO_EXCHANGE',
        orderCode: 'ORD-20261219-0030',
        currentSize: 'M',
        targetSize: 'L',
        targetAvailableQty: 5,
      },
    });
    expect(defectPhotoNegatedOk.consistent).toBe(true);

    // 5. Integrated through enforceFactConsistencyGuard & RMA_REQUEST scrubbing
    const integrated = enforceFactConsistencyGuard({
      reply: 'Kho còn hàng Size L để đổi ngay và gửi thêm ảnh sản phẩm lỗi nhé.',
      intent: 'SIZE_FIT_EXCHANGE',
      sizeExchangeEvaluation: {
        resolutionStatus: 'TARGET_SIZE_OUT_OF_STOCK',
        orderCode: 'ORD-20261220-0050',
        targetAvailableQty: 0,
      },
    });
    expect(integrated.consistent).toBe(false);
    expect(integrated.violations).toEqual(
      expect.arrayContaining([
        'SIZE_EXCHANGE_DEFECT_PHOTO_DEMANDED',
        'SIZE_EXCHANGE_FALSE_IN_STOCK_CLAIM',
      ]),
    );
    expect(integrated.appliedRuleIds).toContain('RULE_SIZE_EXCHANGE_POLICY');

    expect(sanitizeBrandAndTechOutput('Trạng thái RMA_REQUEST đang xử lý', 'STOREFRONT')).not.toContain(
      'RMA_REQUEST',
    );
  });

  it('enforceHandoverHarnessPolicy keeps ACTIVE (aiMuted=false) for automated size-exchange flow and escalates only on explicit CSKH or exception', () => {
    expect(
      enforceHandoverHarnessPolicy({
        isAutomatedSizeExchangeFlow: true,
        verifiedEligibleRmaConfirmed: false,
      }),
    ).toMatchObject({
      allowEscalation: false,
      nextStatus: 'ACTIVE',
      aiMuted: false,
      appliedRuleId: 'RULE_SIZE_EXCHANGE_POLICY',
      reasonCode: 'SIZE_EXCHANGE_SELF_SERVICE_ACTIVE',
    });

    expect(
      enforceHandoverHarnessPolicy({
        isAutomatedSizeExchangeFlow: true,
        explicitCustomerRequest: true,
      }),
    ).toMatchObject({
      allowEscalation: true,
      nextStatus: 'ESCALATED_TO_HUMAN',
      aiMuted: false,
      canCustomerResumeAi: true,
      trigger: 'CUSTOMER_EXPLICIT_REQUEST',
      appliedRuleId: 'RULE_SIZE_EXCHANGE_POLICY',
    });

    expect(
      enforceHandoverHarnessPolicy({
        isAutomatedSizeExchangeFlow: true,
        sizeExchangeNeedsHumanException: true,
      }),
    ).toMatchObject({
      allowEscalation: true,
      nextStatus: 'ESCALATED_TO_HUMAN',
      aiMuted: false,
      canCustomerResumeAi: true,
      appliedRuleId: 'RULE_SIZE_EXCHANGE_POLICY',
      reasonCode: 'SIZE_EXCHANGE_HUMAN_EXCEPTION_REQUIRED',
    });
  });
});
