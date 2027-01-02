import { describe, expect, it } from 'vitest';
import {
  ALL_CHAT_SOCKET_EVENTS,
  ChatAmbientViewingProductSchema,
  ChatMessageDtoSchema,
  ChatModelRoutingTier,
  ChatModelRoutingTierSchema,
  ConversationalIntentCategory,
  ConversationalIntentCategorySchema,
  SendChatSessionMessageSchema,
} from '@atelier/contracts';
import {
  ALL_POLICY_RAG_RULE_CARD_IDS,
  ATELIER_RAG_KNOWLEDGE_DOCS,
  ATOMIC_RAG_RULE_CARD_IDS,
  SIZE_OUTLIER_RAG_RULE_CARD_ID,
  SPECIALIZED_STYLING_RAG_GUIDE_CARD_IDS,
  classifyConversationalIntent,
  enforceSizeSanityAndOutlierGuard,
  enforceSmallTalkOutputGuard,
  evaluateBodyMetricOutlier,
  extractBodyMetricsFromText,
  filterRelevantRagCitations,
  sanitizeBrandAndTechOutput,
  shouldInjectAmbientProduct,
  shouldInjectSavedBodyProfile,
} from '../index';

describe('Chặng 1, 2 & 4 — Contracts, Conversational Intent Gate, Outlier Size RAG & Output Guards', () => {
  it('preserves ALL_CHAT_SOCKET_EVENTS length 9 and validates backward-compatible routing/intent/ambient contracts', () => {
    expect(ALL_CHAT_SOCKET_EVENTS).toHaveLength(9);

    for (const tier of Object.values(ChatModelRoutingTier)) {
      expect(ChatModelRoutingTierSchema.parse(tier)).toBe(tier);
    }
    for (const intent of Object.values(ConversationalIntentCategory)) {
      expect(ConversationalIntentCategorySchema.parse(intent)).toBe(intent);
    }

    // Legacy SendChatSessionMessage payload stays 100% valid
    const legacySend = SendChatSessionMessageSchema.parse({
      message: 'chào bạn',
    });
    expect(legacySend.message).toBe('chào bạn');
    expect(legacySend.savedBodyProfile).toBeUndefined();
    expect(legacySend.ambientViewingProduct).toBeUndefined();

    // Extended SendChatSessionMessage separates ambient profile & PDP product cleanly
    const ambientSend = SendChatSessionMessageSchema.parse({
      message: 'chào bạn',
      savedBodyProfile: { heightCm: 190, weightKg: 52, fitPreference: 'REGULAR' },
      ambientViewingProduct: {
        productId: 'prod-blazer-linen-01',
        slug: 'ao-blazer-linen-dang-suong',
        name: 'Áo Blazer Linen Dáng Suông',
        category: 'outerwear',
      },
    });
    expect(ambientSend.savedBodyProfile).toEqual({
      heightCm: 190,
      weightKg: 52,
      fitPreference: 'REGULAR',
    });
    expect(
      ChatAmbientViewingProductSchema.parse(ambientSend.ambientViewingProduct).name,
    ).toBe('Áo Blazer Linen Dáng Suông');

    // Customer ChatMessageDto omits internal routing fields without auto-defaulting them
    const customerMsg = ChatMessageDtoSchema.parse({
      id: 'msg-1',
      sessionId: 'sess-1',
      seqNo: 1,
      senderType: 'AI_ASSISTANT',
      contentRedacted: 'Chào bạn!',
      createdAt: '2026-12-20T15:00:00.000Z',
    });
    expect(customerMsg.routingTier).toBeUndefined();
    expect(customerMsg.complexityReasons).toBeUndefined();
    expect(customerMsg.conversationalIntent).toBeUndefined();

    // Admin AI Inspector ChatMessageDto accepts routing telemetry cleanly
    const adminMsg = ChatMessageDtoSchema.parse({
      id: 'msg-2',
      sessionId: 'sess-1',
      seqNo: 2,
      senderType: 'AI_ASSISTANT',
      contentRedacted: 'Với 190cm / 52kg...',
      routingTier: ChatModelRoutingTier.TIER_2_REASONING,
      complexityReasons: ['OUTLIER_BODY_METRICS_TALL_SLIM'],
      conversationalIntent: ConversationalIntentCategory.PRODUCT_OR_SIZE_INQUIRY,
      createdAt: '2026-12-20T15:01:00.000Z',
    });
    expect(adminMsg.routingTier).toBe('TIER_2_REASONING');
    expect(adminMsg.complexityReasons).toEqual(['OUTLIER_BODY_METRICS_TALL_SLIM']);
    expect(adminMsg.conversationalIntent).toBe('PRODUCT_OR_SIZE_INQUIRY');
  });

  it('classifies pure greetings, thanks/ack, and farewells accurately while NEVER misclassifying mixed business messages', () => {
    for (const msg of [
      'chào bạn',
      'xin chào',
      'hi shop',
      'hello',
      'alo shop ơi',
      'có ai trực không',
      'chào shop',
      'Xin chào shop!',
      'Shop ơi có ai trực không ạ?',
    ]) {
      const res = classifyConversationalIntent(msg);
      expect(res.intent, `Expected SMALL_TALK_GREETING for "${msg}"`).toBe(
        ConversationalIntentCategory.SMALL_TALK_GREETING,
      );
      expect(res.isSmallTalk).toBe(true);
      expect(res.hasMixedBusinessIntent).toBe(false);
      expect(res.recommendedRoutingTierHint).toBe(ChatModelRoutingTier.TIER_0_SOCIAL);
    }

    for (const msg of [
      'cảm ơn bạn',
      'ok shop nhé',
      'dạ vâng',
      'thanks',
      'Cám ơn shop nhiều ạ',
      'Vậy nhé, cảm ơn shop',
    ]) {
      const res = classifyConversationalIntent(msg);
      expect(res.intent, `Expected SMALL_TALK_THANKS_ACK for "${msg}"`).toBe(
        ConversationalIntentCategory.SMALL_TALK_THANKS_ACK,
      );
      expect(res.isSmallTalk).toBe(true);
      expect(res.recommendedRoutingTierHint).toBe(ChatModelRoutingTier.TIER_0_SOCIAL);
    }

    for (const msg of [
      'tạm biệt',
      'bye shop',
      'Goodbye',
      'Hẹn gặp lại shop nhé',
      'Cảm ơn shop, tạm biệt nhé',
    ]) {
      const res = classifyConversationalIntent(msg);
      expect(res.intent, `Expected SMALL_TALK_FAREWELL for "${msg}"`).toBe(
        ConversationalIntentCategory.SMALL_TALK_FAREWELL,
      );
      expect(res.isSmallTalk).toBe(true);
      expect(res.recommendedRoutingTierHint).toBe(ChatModelRoutingTier.TIER_0_SOCIAL);
    }

    // ANTI-FALSE-POSITIVE RULE: greeting + real business question -> NEVER SMALL_TALK
    const mixedBlazer = classifyConversationalIntent(
      'Chào bạn, mẫu blazer linen còn size L không?',
    );
    expect(mixedBlazer.intent).toBe(ConversationalIntentCategory.PRODUCT_OR_SIZE_INQUIRY);
    expect(mixedBlazer.isSmallTalk).toBe(false);
    expect(mixedBlazer.hasMixedBusinessIntent).toBe(true);

    const mixedSize = classifyConversationalIntent('Hi shop, tư vấn size giúp mình');
    expect(mixedSize.intent).toBe(ConversationalIntentCategory.PRODUCT_OR_SIZE_INQUIRY);
    expect(mixedSize.isSmallTalk).toBe(false);
    expect(mixedSize.hasMixedBusinessIntent).toBe(true);

    const mixedOrder = classifyConversationalIntent('Alo kiểm tra đơn ORD-20261220-0001');
    expect(mixedOrder.intent).toBe(ConversationalIntentCategory.ORDER_OR_RMA_SUPPORT);
    expect(mixedOrder.isSmallTalk).toBe(false);
    expect(mixedOrder.hasMixedBusinessIntent).toBe(true);

    const mixedPolicy = classifyConversationalIntent(
      'Xin chào, cho mình hỏi chính sách đổi trả bao nhiêu ngày?',
    );
    expect(mixedPolicy.intent).toBe(ConversationalIntentCategory.POLICY_OR_STORE_FAQ);
    expect(mixedPolicy.isSmallTalk).toBe(false);
    expect(mixedPolicy.hasMixedBusinessIntent).toBe(true);

    const mixedStyling = classifyConversationalIntent(
      'Chào shop, gợi ý phối đồ công sở dưới 2 triệu giúp mình',
    );
    expect(mixedStyling.intent).toBe(ConversationalIntentCategory.GENERAL_STYLING_INQUIRY);
    expect(mixedStyling.isSmallTalk).toBe(false);
    expect(mixedStyling.hasMixedBusinessIntent).toBe(true);

    const ackWithMeasurements = classifyConversationalIntent(
      'Dạ vâng, mình cao 1m90 nặng 52kg',
    );
    expect(ackWithMeasurements.intent).toBe(
      ConversationalIntentCategory.PRODUCT_OR_SIZE_INQUIRY,
    );
    expect(ackWithMeasurements.isSmallTalk).toBe(false);
  });

  it('gates Just-in-Time savedBodyProfile and ambientViewingProduct injection strictly', () => {
    // savedBodyProfile: FALSE on greetings, policy, price/care; TRUE only on size/fit/measurements/try-on
    expect(
      shouldInjectSavedBodyProfile('chào bạn', ConversationalIntentCategory.SMALL_TALK_GREETING),
    ).toBe(false);
    expect(
      shouldInjectSavedBodyProfile(
        'Chính sách đổi trả mấy ngày?',
        ConversationalIntentCategory.POLICY_OR_STORE_FAQ,
      ),
    ).toBe(false);
    expect(
      shouldInjectSavedBodyProfile(
        'Áo blazer linen giá bao nhiêu?',
        ConversationalIntentCategory.PRODUCT_OR_SIZE_INQUIRY,
      ),
    ).toBe(false);
    expect(
      shouldInjectSavedBodyProfile(
        'Áo sơ mi lụa có giặt máy được không?',
        ConversationalIntentCategory.PRODUCT_OR_SIZE_INQUIRY,
      ),
    ).toBe(false);

    expect(
      shouldInjectSavedBodyProfile(
        'Áo blazer linen mặc size nào hợp?',
        ConversationalIntentCategory.PRODUCT_OR_SIZE_INQUIRY,
      ),
    ).toBe(true);
    expect(
      shouldInjectSavedBodyProfile(
        'Mẫu này mặc có bị chật vai hay ngắn tay không?',
        ConversationalIntentCategory.PRODUCT_OR_SIZE_INQUIRY,
      ),
    ).toBe(true);
    expect(
      shouldInjectSavedBodyProfile(
        'Mình muốn thử đồ ảo mẫu này',
        ConversationalIntentCategory.PRODUCT_OR_SIZE_INQUIRY,
      ),
    ).toBe(true);

    // ambientViewingProduct: TRUE only on explicit PDP action or Vietnamese deictic reference
    expect(
      shouldInjectAmbientProduct('chào bạn', ConversationalIntentCategory.SMALL_TALK_GREETING),
    ).toBe(false);
    expect(
      shouldInjectAmbientProduct(
        'Gợi ý giúp mình đầm đi tiệc tối',
        ConversationalIntentCategory.GENERAL_STYLING_INQUIRY,
      ),
    ).toBe(false);
    expect(
      shouldInjectAmbientProduct(
        'Chính sách giao hàng thế nào?',
        ConversationalIntentCategory.POLICY_OR_STORE_FAQ,
      ),
    ).toBe(false);

    expect(
      shouldInjectAmbientProduct(
        'Mẫu này còn size L không?',
        ConversationalIntentCategory.PRODUCT_OR_SIZE_INQUIRY,
      ),
    ).toBe(true);
    expect(
      shouldInjectAmbientProduct(
        'Áo này chất liệu gì shop?',
        ConversationalIntentCategory.PRODUCT_OR_SIZE_INQUIRY,
      ),
    ).toBe(true);
    expect(
      shouldInjectAmbientProduct(
        'Váy này mặc đi tiệc hợp không?',
        ConversationalIntentCategory.PRODUCT_OR_SIZE_INQUIRY,
      ),
    ).toBe(true);
    expect(
      shouldInjectAmbientProduct(
        'Cái đang xem có màu đen không?',
        ConversationalIntentCategory.PRODUCT_OR_SIZE_INQUIRY,
      ),
    ).toBe(true);
    expect(
      shouldInjectAmbientProduct(
        'Tư vấn giúp mình nhé',
        ConversationalIntentCategory.PRODUCT_OR_SIZE_INQUIRY,
        true,
      ),
    ).toBe(true);
  });

  it('detects tall-slim (190cm/52kg) and short-curvy (155cm/72kg) body metric outliers cleanly', () => {
    expect(extractBodyMetricsFromText('Mình cao 1m90 nặng 52kg mặc blazer nào?')).toEqual({
      heightCm: 190,
      weightKg: 52,
    });
    expect(extractBodyMetricsFromText('185cm, 58 cân')).toEqual({
      heightCm: 185,
      weightKg: 58,
    });

    const tallSlim = evaluateBodyMetricOutlier({ heightCm: 190, weightKg: 52 });
    expect(tallSlim.isOutlier).toBe(true);
    expect(tallSlim.kind).toBe('TALL_SLIM');
    expect(tallSlim.bmi).toBeLessThan(17);
    expect(tallSlim.tierDelta).toBeGreaterThanOrEqual(2);
    expect(tallSlim.minSafeAlphaSize).toBe('XL');
    expect(tallSlim.guidanceSummaryVi).toContain('không nên chọn Size S hoặc Size M');
    expect(tallSlim.guidanceSummaryVi).toContain('Phòng Thử Đồ AI');

    const shortCurvy = evaluateBodyMetricOutlier({ heightCm: 155, weightKg: 72 });
    expect(shortCurvy.isOutlier).toBe(true);
    expect(shortCurvy.kind).toBe('SHORT_CURVY');
    expect(shortCurvy.bmi).toBeGreaterThan(28);
    expect(shortCurvy.tierDelta).toBeGreaterThanOrEqual(2);
    expect(shortCurvy.minSafeAlphaSize).toBe('XL');

    const balanced = evaluateBodyMetricOutlier({ heightCm: 165, weightKg: 55 });
    expect(balanced.isOutlier).toBe(false);
    expect(balanced.kind).toBe('NONE');
    expect(balanced.minSafeAlphaSize).toBe('M');
  });

  it('registers all 3 new RAG cards with exact RULE_*/GUIDE_* invariants and zero tech jargon', () => {
    // CRITICAL INVARIANT #2: ATOMIC_RAG_RULE_CARD_IDS stays strictly 4; ALL_POLICY_RAG_RULE_CARD_IDS has 6 matching LIKE 'RULE_%' 1:1
    expect(ATOMIC_RAG_RULE_CARD_IDS).toEqual([
      'RULE_PROOF_VALIDATION',
      'RULE_RETURN_EXCHANGE_POLICY',
      'RULE_ORDER_MISMATCH_TROUBLESHOOTING',
      'RULE_HUMAN_HANDOVER_SOP',
    ]);
    expect(ALL_POLICY_RAG_RULE_CARD_IDS).toHaveLength(6);
    expect(ALL_POLICY_RAG_RULE_CARD_IDS).toContain(SIZE_OUTLIER_RAG_RULE_CARD_ID);

    const ruleIdsInCorpus = ATELIER_RAG_KNOWLEDGE_DOCS.filter((d) =>
      d.id.startsWith('RULE_'),
    ).map((d) => d.id);
    expect(ruleIdsInCorpus).toEqual([...ALL_POLICY_RAG_RULE_CARD_IDS]);

    expect(SPECIALIZED_STYLING_RAG_GUIDE_CARD_IDS).toEqual([
      'GUIDE_FABRIC_FIT_CHARACTERISTICS',
      'GUIDE_OCCASION_STYLING_RULES',
    ]);

    const outlierDoc = ATELIER_RAG_KNOWLEDGE_DOCS.find(
      (d) => d.id === 'RULE_SIZE_OUTLIER_TALL_SLIM_CURVY',
    );
    const fabricDoc = ATELIER_RAG_KNOWLEDGE_DOCS.find(
      (d) => d.id === 'GUIDE_FABRIC_FIT_CHARACTERISTICS',
    );
    const occasionDoc = ATELIER_RAG_KNOWLEDGE_DOCS.find(
      (d) => d.id === 'GUIDE_OCCASION_STYLING_RULES',
    );

    expect(outlierDoc?.domain).toBe('policy');
    expect(fabricDoc?.domain).toBe('catalog');
    expect(occasionDoc?.domain).toBe('catalog');

    const forbiddenTechRegex =
      /\b(?:qwen|llama|deepseek|gemini|gpt-?[45]?|openai|claude|anthropic|ollama|local\s+ai|mcp|rag|hnsw|pgvector|postgresql|ai_muted|no_grounded_evidence|wac|cogs|pii|erp|tryvibe\s+atelier)\b/i;

    for (const doc of [outlierDoc, fabricDoc, occasionDoc]) {
      expect(doc).toBeDefined();
      expect(doc!.content).toContain('TryVibe Fashion Store');
      expect(doc!.title).not.toMatch(forbiddenTechRegex);
      expect(doc!.content).not.toMatch(forbiddenTechRegex);
    }

    expect(outlierDoc!.content).toContain('180cm–190cm');
    expect(outlierDoc!.content).toContain('RELAXED');
    expect(outlierDoc!.content).toContain('Phòng Thử Đồ AI');
    expect(fabricDoc!.content).toContain('RELAXED');
    expect(fabricDoc!.content).toContain('Linen');
    expect(occasionDoc!.content).toContain('Công sở thanh lịch');
    expect(occasionDoc!.content).toContain('Tiệc tối');
    expect(occasionDoc!.content).toContain('Dạo phố cuối tuần');
  });

  it('enforceSmallTalkOutputGuard strips citations/productCards, blocks leaked 190cm/52kg/Blazer and prevents premature RESOLVED', () => {
    const guarded = enforceSmallTalkOutputGuard({
      reply:
        'Chào Lê Bảo! Với dáng 190cm / 52kg bạn đang xem Áo Blazer Linen Dáng Suông, mình gợi ý Size M nhé!',
      intent: ConversationalIntentCategory.SMALL_TALK_GREETING,
      customerDisplayName: 'Lê Bảo',
      ragCitations: [{ sourceId: 'rag_doc_03_size_chart_tops_blazers', title: 'Bảng size', score: 0.03 }],
      productCards: [{ id: 'prod-1', name: 'Áo Blazer Linen Dáng Suông' }],
      savedBodyProfile: { heightCm: 190, weightKg: 52 },
      ambientViewingProduct: { name: 'Áo Blazer Linen Dáng Suông' },
      proposedSessionStatus: 'RESOLVED',
    });

    expect(guarded.enforced).toBe(true);
    expect(guarded.ragCitations).toEqual([]);
    expect(guarded.productCards).toEqual([]);
    expect(guarded.ragStatus).toBe('SKIPPED');
    expect(guarded.nextSessionStatus).toBe('ACTIVE');
    expect(guarded.reply).toContain('Lê Bảo');
    expect(guarded.reply).toContain('TryVibe AI');
    expect(guarded.reply).not.toMatch(/190\s*cm|52\s*kg|blazer|size\s+m/i);
    expect(guarded.violations).toEqual(
      expect.arrayContaining([
        'SMALL_TALK_CITATIONS_STRIPPED',
        'SMALL_TALK_PRODUCT_CARDS_STRIPPED',
        'SMALL_TALK_PREMATURE_RESOLVED_BLOCKED',
        'SMALL_TALK_BODY_PROFILE_LEAK',
        'SMALL_TALK_UNREQUESTED_PRODUCT_LEAK',
      ]),
    );
  });

  it('enforceSizeSanityAndOutlierGuard auto-corrects blind Size S/M recommendations for 190cm/52kg using RULE_SIZE_OUTLIER_TALL_SLIM_CURVY', () => {
    // 1. Blind Size M without sleeve/length warning & L/XL alternative -> auto-corrected
    const blindSizeM = enforceSizeSanityAndOutlierGuard({
      reply: 'Dạ với cân nặng 52kg, bạn chọn Size M mẫu Áo Blazer Linen Dáng Suông là vừa đẹp ạ!',
      userQuery: 'Mình cao 1m90 nặng 52kg mặc Áo Blazer Linen Dáng Suông size nào hợp?',
      heightCm: 190,
      weightKg: 52,
      garmentNameOrCategory: 'Áo Blazer Linen Dáng Suông',
    });
    expect(blindSizeM.corrected).toBe(true);
    expect(blindSizeM.isOutlier).toBe(true);
    expect(blindSizeM.violations).toContain('TALL_OUTLIER_BLIND_SIZE_M_WITHOUT_WARNING');
    expect(blindSizeM.appliedRuleIds).toContain('RULE_SIZE_OUTLIER_TALL_SLIM_CURVY');
    expect(blindSizeM.reply).toContain('Size XL');
    expect(blindSizeM.reply).toContain('Size L');
    expect(blindSizeM.reply).toContain('ngắn tay');
    expect(blindSizeM.reply).toContain('Phòng Thử Đồ AI');

    // 2. Blind Size S for 190cm/52kg -> auto-corrected
    const blindSizeS = enforceSizeSanityAndOutlierGuard({
      reply: 'Bạn nặng 52kg nên mặc Size S cho gọn người nhé.',
      heightCm: 190,
      weightKg: 52,
      garmentNameOrCategory: 'Áo Sơ Mi Dài Tay',
    });
    expect(blindSizeS.corrected).toBe(true);
    expect(blindSizeS.violations).toContain('TALL_OUTLIER_UNDER_SIZED_XS_S');
    expect(blindSizeS.appliedRuleIds).toContain('RULE_SIZE_OUTLIER_TALL_SLIM_CURVY');

    // 3. Thoughtful reply recommending Size XL / L relaxed & warning against Size S/M -> preserved
    const properOutlierReply = enforceSizeSanityAndOutlierGuard({
      reply:
        'Với số đo 190cm / 52kg, bạn không nên chọn Size S hay Size M vì sẽ ngắn tay áo và kích vai. Nên ưu tiên Size XL (hoặc Size L phom RELAXED dáng suông) để đủ chiều dài tay áo và thân áo ạ.',
      heightCm: 190,
      weightKg: 52,
      garmentNameOrCategory: 'Áo Blazer Linen Dáng Suông',
    });
    expect(properOutlierReply.corrected).toBe(false);
    expect(properOutlierReply.violations).toHaveLength(0);
    expect(properOutlierReply.appliedRuleIds).toContain('RULE_SIZE_OUTLIER_TALL_SLIM_CURVY');

    // 4. Short-curvy outlier (155cm / 72kg) blindly advised Size S -> auto-corrected
    const shortCurvyWrong = enforceSizeSanityAndOutlierGuard({
      reply: 'Bạn cao 155cm nên chọn Size S cho vừa chiều dài nhé.',
      heightCm: 155,
      weightKg: 72,
    });
    expect(shortCurvyWrong.corrected).toBe(true);
    expect(shortCurvyWrong.violations).toContain('SHORT_CURVY_UNDER_SIZED_XS_S');
    expect(shortCurvyWrong.reply).toContain('Size XL');

    // 5. Normal proportions (165cm / 55kg) recommending Size M -> untouched
    const normalSizing = enforceSizeSanityAndOutlierGuard({
      reply: 'Với 165cm / 55kg, Size M là lựa chọn cân đối nhất ạ.',
      heightCm: 165,
      weightKg: 55,
    });
    expect(normalSizing.corrected).toBe(false);
    expect(normalSizing.isOutlier).toBe(false);
  });

  it('filterRelevantRagCitations drops all citations on SMALL_TALK and strips low-relevance or domain-mismatched citations', () => {
    const sampleCitations = [
      {
        sourceId: 'RULE_SIZE_OUTLIER_TALL_SLIM_CURVY',
        title: 'Thẻ Quy Tắc Tư Vấn Size Ngoại Lệ: Dáng Cao Thanh Mảnh & Dáng Thấp Đầy Đặn',
        snippet: 'Dáng cao thanh mảnh 180cm–190cm 50–62kg ưu tiên Size L hoặc XL dáng suông RELAXED.',
        score: 0.032,
        category: 'sizing',
      },
      {
        sourceId: 'RULE_PROOF_VALIDATION',
        title: 'Thẻ Quy Tắc Chuẩn Hóa Chứng Từ Mua Hàng',
        snippet: 'Biên lai BL-..., hóa đơn điện tử 1C26TTR..., làm mờ CCCD.',
        score: 0.021,
        category: 'policy_rma',
      },
      {
        sourceId: 'rag_doc_02_tryon_privacy_15min',
        title: 'Cam kết quyền riêng tư Phòng Thử Đồ AI 15 phút',
        snippet: 'Tự động xóa cứng ảnh sau 15 phút.',
        score: 0.019,
        category: 'privacy_tryon',
      },
      {
        sourceId: 'rag_doc_10_dual_media_sop',
        title: 'SOP kiểm định ảnh kép 2:3 Alpha',
        snippet: 'Media pipeline kiểm định ảnh nội bộ.',
        score: 0.028,
        category: 'operations_sop',
      },
      {
        sourceId: 'GUIDE_FABRIC_FIT_CHARACTERISTICS',
        title: 'Cẩm Nang Phom Dáng & Đặc Tính Chất Liệu',
        snippet: 'Blazer Linen dáng suông RELAXED không co giãn.',
        score: 0.011, // below default minScore 0.016
        category: 'fabric_care',
      },
    ];

    // Small-talk always returns []
    expect(
      filterRelevantRagCitations(
        sampleCitations,
        'chào bạn',
        ConversationalIntentCategory.SMALL_TALK_GREETING,
      ),
    ).toEqual([]);

    // Sizing query keeps ONLY relevant high-signal citation (drops proof, privacy, internal SOP, and low-score hit)
    const filtered = filterRelevantRagCitations(
      sampleCitations,
      'Mình cao 1m90 nặng 52kg mặc blazer linen size nào?',
      ConversationalIntentCategory.PRODUCT_OR_SIZE_INQUIRY,
    );
    expect(filtered.map((c) => c.sourceId)).toEqual(['RULE_SIZE_OUTLIER_TALL_SLIM_CURVY']);
  });

  it('sanitizeBrandAndTechOutput scrubs ALL Tier 1 / Tier 2 model names and routing tiers while preserving order codes & prices', () => {
    const leaked =
      'Hệ thống TIER_2_REASONING (AdaptiveModelRouter) chạy trên qwen2.5:14b-instruct-q4_K_M, llama3.1:8b, deepseek-r1:14b, gemini-2.5-pro, gpt-4o, gpt-5 của OpenAI, claude-3.5-sonnet của Anthropic qua Ollama (TIER_1_FAST / TIER_0_SOCIAL). ' +
      'Đơn #ORD-20261220-7777 (SKU TV-BLZ-XL) tổng 2.150.000₫ tại TryVibe Fashion Store.';

    const clean = sanitizeBrandAndTechOutput(leaked, 'STOREFRONT');

    expect(clean).toContain('TryVibe Fashion Store AI');
    expect(clean).toContain('TryVibe Fashion Store');
    expect(clean).toContain('#ORD-20261220-7777');
    expect(clean).toContain('TV-BLZ-XL');
    expect(clean).toContain('2.150.000₫');

    for (const forbidden of [
      'qwen',
      '14b-instruct',
      'llama',
      'deepseek',
      'gemini',
      'gpt-4',
      'gpt-5',
      'openai',
      'claude',
      'anthropic',
      'ollama',
      'TIER_0_SOCIAL',
      'TIER_1_FAST',
      'TIER_2_REASONING',
      'AdaptiveModelRouter',
    ]) {
      expect(clean.toLowerCase()).not.toContain(forbidden.toLowerCase());
    }
  });
});
