import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ChatAttachmentType,
  ChatChannel,
  ChatComplaintCategory,
  ChatImageProofCategory,
  ChatRagStatus,
  ChatSenderType,
  ChatSessionStatus,
  ConversationalIntentCategory,
  OrderReturnEligibilityReason,
  ReceiptForensicsVerdict,
  ReceiptOcrMode,
  ReceiptVerificationOutcome,
  VerifiedOrderProofMatchedBy,
  type ChatSessionDto,
  type ProductSpuDto,
} from '@atelier/contracts';
import {
  STOREFRONT_CHAT_ATTACHMENT_UPLOADING_COPY_VI,
  STOREFRONT_CHAT_DEFAULT_PLACEHOLDER_VI,
  filterDeduplicatedSizeExchangeCardsForMessage,
  hasActiveRmaInSessionOrMessages,
  shouldRenderMessageCitations,
  shouldShowConfirmResolvedButton,
  shouldShowSettledResolvedBadge,
  shouldShowVerifiedOrderProofCard,
} from './StorefrontChatDrawer';
import {
  buildStorefrontChatMessagePayload,
  createWelcomeMessage,
  doesMessageReferenceAmbientProduct,
  extractSendMessageResult,
  extractUploadAttachmentResult,
  isSizeFitOrTryOnQuery,
  normalizeChatMessage,
  normalizeCitations,
  normalizeReceiptAttachment,
  resolveAmbientViewingProductFromPathname,
  resolveStorefrontAttachmentImageUrl,
  sanitizeServerAttachmentImageUrl,
  shouldSendAmbientViewingProduct,
  upsertChatMessage,
  type UiChatMessage,
} from './storefront-chat-api';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));

function makeSession(overrides: Partial<ChatSessionDto> = {}): ChatSessionDto {
  return {
    id: 'sess-social-1',
    sessionCode: 'CS-SOCIAL-01',
    channel: ChatChannel.STOREFRONT,
    status: ChatSessionStatus.ACTIVE,
    aiMuted: false,
    ragHitCount: 0,
    ragMissCount: 0,
    csatUpCount: 0,
    csatDownCount: 0,
    createdAt: '2026-12-20T15:00:00.000Z',
    updatedAt: '2026-12-20T15:00:00.000Z',
    ...overrides,
  };
}

function makeMessage(overrides: Partial<UiChatMessage> = {}): UiChatMessage {
  return {
    id: 'msg-ai-1',
    sessionId: 'sess-social-1',
    senderType: ChatSenderType.AI_ASSISTANT,
    content: 'Chào bạn! TryVibe AI có thể hỗ trợ gì cho bạn hôm nay?',
    createdAt: '2026-12-20T15:00:05.000Z',
    ragStatus: ChatRagStatus.SKIPPED,
    ...overrides,
  };
}

describe('Storefront Chat Social Greeting UX, Just-in-Time Context & Anti-Leakage', () => {
  it('1. Input placeholder copy is concise ("Nhắn cho TryVibe AI...") and never clips "TryVibe Fashion Stor"', () => {
    assert.equal(
      STOREFRONT_CHAT_DEFAULT_PLACEHOLDER_VI,
      'Nhắn cho TryVibe AI...',
    );
    assert.ok(STOREFRONT_CHAT_DEFAULT_PLACEHOLDER_VI.length <= 26);
    assert.ok(STOREFRONT_CHAT_DEFAULT_PLACEHOLDER_VI.includes('TryVibe AI'));

    const drawerSrc = fs.readFileSync(
      path.join(THIS_DIR, 'StorefrontChatDrawer.tsx'),
      'utf8',
    );
    assert.ok(
      drawerSrc.includes('STOREFRONT_CHAT_DEFAULT_PLACEHOLDER_VI'),
      'StorefrontChatDrawer.tsx must bind input placeholder to STOREFRONT_CHAT_DEFAULT_PLACEHOLDER_VI',
    );
    assert.equal(
      drawerSrc.includes('Nhắn tin cho ${BRAND_IDENTITY.aiAssistantName}'),
      false,
      'Overly long placeholder template must be removed so it never truncates to "Nhắn tin cho TryVibe Fashion Stor"',
    );
    assert.equal(drawerSrc.includes('TryVibe Fashion Stor'), false);
  });

  it('2. shouldShowConfirmResolvedButton hides "✓ Đã giải quyết" on greetings, small talk, clarifying questions & casual open ACTIVE turns', () => {
    const activeSession = makeSession({ status: ChatSessionStatus.ACTIVE });

    // (a) Greeting: "chào bạn" -> AI social greeting reply
    const userGreeting = makeMessage({
      id: 'msg-u-greet',
      senderType: ChatSenderType.USER,
      content: 'chào bạn',
    });
    const aiGreeting = makeMessage({
      id: 'msg-ai-greet',
      senderType: ChatSenderType.AI_ASSISTANT,
      content:
        'Chào bạn! Rất vui được đồng hành cùng bạn tại TryVibe Fashion Store. Bạn cần tìm trang phục hay tư vấn gì hôm nay ạ?',
      ragStatus: ChatRagStatus.SKIPPED,
      conversationalIntent: ConversationalIntentCategory.SMALL_TALK_GREETING,
    });
    assert.equal(
      shouldShowConfirmResolvedButton(aiGreeting, activeSession, [
        userGreeting,
        aiGreeting,
      ]),
      false,
    );

    // (b) Greeting even WITHOUT conversationalIntent metadata (legacy/fallback backend response)
    const aiGreetingPlain = makeMessage({
      id: 'msg-ai-greet-plain',
      senderType: ChatSenderType.AI_ASSISTANT,
      content: 'Chào bạn! Mình sẵn sàng hỗ trợ bạn chọn trang phục hôm nay.',
      ragStatus: ChatRagStatus.SKIPPED,
    });
    assert.equal(
      shouldShowConfirmResolvedButton(aiGreetingPlain, activeSession, [
        userGreeting,
        aiGreetingPlain,
      ]),
      false,
    );

    // (c) Small-talk thanks / farewell
    const userThanks = makeMessage({
      id: 'msg-u-thanks',
      senderType: ChatSenderType.USER,
      content: 'cảm ơn shop nhé',
    });
    const aiThanks = makeMessage({
      id: 'msg-ai-thanks',
      content: 'Không có gì ạ! Chúc bạn một ngày thật vui cùng TryVibe Fashion Store.',
      ragStatus: ChatRagStatus.SKIPPED,
      conversationalIntent: ConversationalIntentCategory.SMALL_TALK_THANKS_ACK,
    });
    assert.equal(
      shouldShowConfirmResolvedButton(aiThanks, activeSession, [
        userThanks,
        aiThanks,
      ]),
      false,
    );

    // (d) Casual open ACTIVE shopping / styling turn (ragStatus === SKIPPED, no order/RMA/handover issue)
    const userBrowse = makeMessage({
      id: 'msg-u-browse',
      senderType: ChatSenderType.USER,
      content: 'Shop có mẫu áo blazer màu be nào mới không?',
    });
    const aiBrowse = makeMessage({
      id: 'msg-ai-browse',
      content:
        'TryVibe Fashion Store hiện có mẫu Blazer Dáng Suông Kem Sữa chất liệu tuytsi mát nhẹ, còn đủ size S–L ạ.',
      ragStatus: ChatRagStatus.SKIPPED,
      conversationalIntent: ConversationalIntentCategory.PRODUCT_OR_SIZE_INQUIRY,
    });
    assert.equal(
      shouldShowConfirmResolvedButton(aiBrowse, activeSession, [
        userBrowse,
        aiBrowse,
      ]),
      false,
    );

    // (e) Clarifying question asking for height/weight or order code
    const userOrderVague = makeMessage({
      id: 'msg-u-vague',
      senderType: ChatSenderType.USER,
      content: 'Đơn của mình bị giao nhầm size rồi',
    });
    const aiClarify = makeMessage({
      id: 'msg-ai-clarify',
      content:
        'Quý khách vui lòng cung cấp mã đơn hàng (VD: ORD-...) hoặc xác thực OTP để mình kiểm tra ngay nhé?',
      ragStatus: ChatRagStatus.HIT,
      requiresOrderVerification: true,
      conversationalIntent: ConversationalIntentCategory.ORDER_OR_RMA_SUPPORT,
    });
    assert.equal(
      shouldShowConfirmResolvedButton(aiClarify, activeSession, [
        userOrderVague,
        aiClarify,
      ]),
      false,
    );

    // (f) WAITING_EVIDENCE asking customer to retake blurry receipt without verified order
    const waitingRetakeSession = makeSession({
      status: ChatSessionStatus.WAITING_EVIDENCE,
    });
    const userBlurryImg = makeMessage({
      id: 'msg-u-blur',
      senderType: ChatSenderType.USER,
      content: 'Gửi ảnh biên lai',
      attachments: [
        {
          id: 'att-blur-1',
          sessionId: 'sess-social-1',
          messageId: 'msg-u-blur',
          attachmentType: ChatAttachmentType.AUTO,
          orderCode: null,
          mimeType: 'image/webp',
          byteSize: 12000,
          imageUrl: '/api/att/blur.webp',
          phashHex: '0000000000000000',
          duplicateOfAttachmentId: null,
          phashHammingDistance: null,
          piiRedacted: true,
          redactedBoxCount: 1,
          redactedRegions: ['PHONE'],
          ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
          ocrExtracted: {
            detectedAmountVnd: null,
            detectedOrderCode: null,
            detectedTxRef: null,
            detectedBankName: null,
            maskedAccountHints: [],
          },
          expectedAmountVnd: null,
          amountDiscrepancyVnd: null,
          forensicsVerdict: ReceiptForensicsVerdict.IMAGE_QUALITY_POOR,
          exifSuspicious: false,
          exifFlags: [],
          createdAt: '2026-12-20T15:01:00.000Z',
        },
      ],
    });
    const aiRetakePrompt = makeMessage({
      id: 'msg-ai-retake',
      content:
        'Ảnh biên lai hơi mờ nên hệ thống chưa đọc rõ số tiền. Quý khách vui lòng chụp lại ảnh rõ nét hơn giúp mình nhé?',
      ragStatus: ChatRagStatus.SKIPPED,
    });
    assert.equal(
      shouldShowConfirmResolvedButton(aiRetakePrompt, waitingRetakeSession, [
        userBlurryImg,
        aiRetakePrompt,
      ]),
      false,
    );

    // (g) Already RESOLVED / AUTO_RESOLVED / AGENT_HANDLING never renders clickable CTA
    for (const status of [
      ChatSessionStatus.RESOLVED,
      ChatSessionStatus.AUTO_RESOLVED,
      ChatSessionStatus.AGENT_HANDLING,
      ChatSessionStatus.FLAGGED_ABUSE,
      ChatSessionStatus.ARCHIVED,
    ]) {
      const s = makeSession({
        status,
        attributedOrderCode: 'ORD-2026-8821',
      });
      const resolvedAi = makeMessage({
        id: `msg-ai-${status}`,
        content: 'Đơn hàng #ORD-2026-8821 đã được xác nhận đổi size sang L.',
        ragStatus: ChatRagStatus.HIT,
        conversationalIntent: ConversationalIntentCategory.ORDER_OR_RMA_SUPPORT,
      });
      assert.equal(
        shouldShowConfirmResolvedButton(resolvedAi, s, [resolvedAi]),
        false,
        `Status ${status} must not render confirm-resolved CTA button`,
      );
    }
  });

  it('3. shouldShowConfirmResolvedButton returns true ONLY on genuine support/order/evidence/RMA resolution turns & settled badge ONLY on RESOLVED/AUTO_RESOLVED', () => {
    // (a) ACTIVE session with verified order resolution answer (including polite closing question)
    const verifiedOrderSession = makeSession({
      status: ChatSessionStatus.ACTIVE,
      attributedOrderCode: 'ORD-2026-8821',
      complaintCategory: ChatComplaintCategory.SIZE_EXCHANGE,
      verifiedOrderContext: {
        matched: true,
        matchedBy: VerifiedOrderProofMatchedBy.ORDER_CODE,
        matchedReference: 'ORD-2026-8821',
        orderCode: 'ORD-2026-8821',
        receiptNumber: null,
        einvoiceNumber: null,
        orderStatus: 'DELIVERED',
        paymentStatus: 'PAID',
        grandTotalVnd: 1_250_000,
        extractedAmountVnd: 1_250_000,
        amountMatched: true,
        amountDiffVnd: 0,
        paidAt: '2026-12-18T10:00:00.000Z',
        deliveredAt: '2026-12-19T10:00:00.000Z',
        loyaltyTier: 'GOLD',
        returnPolicy: {
          windowDays: 14,
          daysSinceDelivery: 1,
          remainingReturnDays: 13,
          hasFlashSaleOrRestrictedItem: false,
          eligible: true,
          reasonCode: OrderReturnEligibilityReason.ELIGIBLE,
          eligibleItemCount: 1,
          totalRemainingReturnableQty: 1,
          summaryVi: 'Đủ điều kiện đổi size trong 14 ngày.',
        },
        items: [],
        appliedRuleIds: ['RULE_SIZE_EXCHANGE_POLICY'],
        checkedAt: '2026-12-20T15:02:00.000Z',
      },
    });
    const userOrderAsk = makeMessage({
      id: 'msg-u-ord',
      senderType: ChatSenderType.USER,
      content: 'Kiểm tra giúp mình đơn ORD-2026-8821 có đổi size sang L được không?',
    });
    const aiOrderResolved = makeMessage({
      id: 'msg-ai-ord-ok',
      content:
        'Đơn hàng #ORD-2026-8821 đủ điều kiện đổi sang size L (hiện còn hàng tại kho) trong hạn 14 ngày. Bạn còn cần hỗ trợ thêm gì không ạ?',
      ragStatus: ChatRagStatus.HIT,
      conversationalIntent: ConversationalIntentCategory.ORDER_OR_RMA_SUPPORT,
      citations: [
        {
          id: 'RULE_SIZE_EXCHANGE_POLICY',
          title: 'Chính sách đổi size TryVibe Fashion Store',
        },
      ],
    });
    assert.equal(
      shouldShowConfirmResolvedButton(aiOrderResolved, verifiedOrderSession, [
        userOrderAsk,
        aiOrderResolved,
      ]),
      true,
    );

    // Non-latest AI turn in the same session must return false
    const aiOlderTurn = makeMessage({
      id: 'msg-ai-older',
      content: 'Mình đã tiếp nhận mã đơn #ORD-2026-8821 của bạn.',
      ragStatus: ChatRagStatus.HIT,
      conversationalIntent: ConversationalIntentCategory.ORDER_OR_RMA_SUPPORT,
    });
    assert.equal(
      shouldShowConfirmResolvedButton(aiOlderTurn, verifiedOrderSession, [
        userOrderAsk,
        aiOlderTurn,
        aiOrderResolved,
      ]),
      false,
    );

    // (b) WAITING_EVIDENCE with verified receipt/order context returns true,
    //     while ESCALATED_TO_HUMAN & AGENT_HANDLING NEVER show premature "✓ Đã giải quyết"
    const waitingVerifiedSession = makeSession({
      status: ChatSessionStatus.WAITING_EVIDENCE,
      receiptVerificationOutcome: ReceiptVerificationOutcome.VERIFIED_MATCH,
    });
    const aiWaitingVerifiedUpdate = makeMessage({
      id: 'msg-ai-wait-verified',
      content:
        'Biên lai thanh toán cho đơn #ORD-2026-8821 đã khớp đối soát 1.250.000₫ và đơn hàng đã được cập nhật xác nhận.',
      ragStatus: ChatRagStatus.HIT,
      conversationalIntent: ConversationalIntentCategory.ORDER_OR_RMA_SUPPORT,
    });
    assert.equal(
      shouldShowConfirmResolvedButton(
        aiWaitingVerifiedUpdate,
        waitingVerifiedSession,
        [aiWaitingVerifiedUpdate],
      ),
      true,
    );

    const escalatedVerifiedSession = makeSession({
      status: ChatSessionStatus.ESCALATED_TO_HUMAN,
      receiptVerificationOutcome: ReceiptVerificationOutcome.VERIFIED_MATCH,
    });
    assert.equal(
      shouldShowConfirmResolvedButton(
        aiWaitingVerifiedUpdate,
        escalatedVerifiedSession,
        [aiWaitingVerifiedUpdate],
      ),
      false,
      'ESCALATED_TO_HUMAN awaiting CSKH specialist must NEVER render confirm-resolved button',
    );

    const agentHandlingSession = makeSession({
      status: ChatSessionStatus.AGENT_HANDLING,
      receiptVerificationOutcome: ReceiptVerificationOutcome.VERIFIED_MATCH,
    });
    assert.equal(
      shouldShowConfirmResolvedButton(
        aiWaitingVerifiedUpdate,
        agentHandlingSession,
        [aiWaitingVerifiedUpdate],
      ),
      false,
      'AGENT_HANDLING must NEVER render confirm-resolved button',
    );

    // (b2) Order #TX-2026AD4E8F regression guard: NEVER show "✓ Đã giải quyết" once RMA ticket exists
    const sessionWithRmaContext = makeSession({
      ...verifiedOrderSession,
      attributedOrderCode: 'TX-2026AD4E8F',
      sizeExchangeContext: {
        orderCode: 'TX-2026AD4E8F',
        productName: 'Áo Blazer Linen Kem',
        colorName: 'Kem',
        currentSize: 'M',
        targetSize: 'L',
        targetAvailableQty: 4,
        resolutionStatus: 'ALREADY_HAS_ACTIVE_RMA',
        rmaCode: 'RMA-2026-0042',
        rmaStatus: 'REQUESTED',
        remainingReturnDays: 6,
        daysSinceDelivery: 1,
        exchangeWindowDays: 7,
        fitDirection: 'LARGER',
        updatedAt: '2026-12-21T01:00:00.000Z',
      },
    });
    assert.equal(
      hasActiveRmaInSessionOrMessages(sessionWithRmaContext, [aiOrderResolved]),
      true,
    );
    assert.equal(
      shouldShowConfirmResolvedButton(aiOrderResolved, sessionWithRmaContext, [
        userOrderAsk,
        aiOrderResolved,
      ]),
      false,
      'Session with sizeExchangeContext.rmaCode must NEVER show premature "✓ Đã giải quyết"',
    );

    const msgWithSubmittedCard = makeMessage({
      ...aiOrderResolved,
      id: 'msg-ai-rma-card',
      sizeExchangeCards: [
        {
          type: 'SIZE_EXCHANGE_CARD',
          resolutionStatus: 'READY_TO_EXCHANGE',
          orderCode: 'TX-2026AD4E8F',
          currentSize: 'M',
          targetSize: 'L',
          availableQty: 3,
          sameColorInStock: true,
          isFreeSize: false,
          boundaryReached: false,
          boundaryDirection: null,
          remainingReturnDays: 6,
          daysSinceDelivery: 1,
          exchangeWindowDays: 7,
          remainingExchangeableQty: 1,
          priceDifferenceVnd: 0,
          fitDirection: 'LARGER',
          selectableItems: [],
          alternativeSizesInStock: [],
          alternativeColorsInStock: [],
          policySummaryVi: 'Đủ điều kiện đổi size.',
          submittedRmaCode: 'RMA-2026-0088',
          submittedRmaStatus: 'REQUESTED',
        },
      ],
    });
    assert.equal(
      shouldShowConfirmResolvedButton(
        msgWithSubmittedCard,
        verifiedOrderSession,
        [userOrderAsk, msgWithSubmittedCard],
      ),
      false,
      'Thread containing card.submittedRmaCode must NEVER show premature "✓ Đã giải quyết"',
    );

    // Verified order proof card visibility gate: hidden once RMA exists or escalated/human handling
    assert.equal(
      shouldShowVerifiedOrderProofCard({
        verifiedOrderContext: verifiedOrderSession.verifiedOrderContext,
        session: verifiedOrderSession,
        messages: [aiOrderResolved],
      }),
      true,
    );
    assert.equal(
      shouldShowVerifiedOrderProofCard({
        verifiedOrderContext: verifiedOrderSession.verifiedOrderContext,
        session: sessionWithRmaContext,
        messages: [aiOrderResolved],
      }),
      false,
    );
    assert.equal(
      shouldShowVerifiedOrderProofCard({
        verifiedOrderContext: verifiedOrderSession.verifiedOrderContext,
        session: verifiedOrderSession,
        messages: [msgWithSubmittedCard],
      }),
      false,
    );
    assert.equal(
      shouldShowVerifiedOrderProofCard({
        verifiedOrderContext: verifiedOrderSession.verifiedOrderContext,
        session: verifiedOrderSession,
        messages: [aiOrderResolved],
        isHumanHandling: true,
      }),
      false,
    );
    assert.equal(
      shouldShowVerifiedOrderProofCard({
        verifiedOrderContext: verifiedOrderSession.verifiedOrderContext,
        session: verifiedOrderSession,
        messages: [aiOrderResolved],
        isEscalated: true,
      }),
      false,
    );

    // (c) Settled resolved badge ONLY for RESOLVED / AUTO_RESOLVED (NEVER ACTIVE / AGENT_HANDLING / ESCALATED_TO_HUMAN)
    assert.equal(
      shouldShowSettledResolvedBadge(
        makeSession({ status: ChatSessionStatus.RESOLVED }),
      ),
      true,
    );
    assert.equal(
      shouldShowSettledResolvedBadge(
        makeSession({ status: ChatSessionStatus.AUTO_RESOLVED }),
      ),
      true,
    );
    assert.equal(
      shouldShowSettledResolvedBadge(
        makeSession({ status: ChatSessionStatus.ACTIVE }),
      ),
      false,
    );
    assert.equal(
      shouldShowSettledResolvedBadge(
        makeSession({ status: ChatSessionStatus.WAITING_EVIDENCE }),
      ),
      false,
    );
    assert.equal(
      shouldShowSettledResolvedBadge(
        makeSession({ status: ChatSessionStatus.ESCALATED_TO_HUMAN }),
      ),
      false,
    );
    assert.equal(
      shouldShowSettledResolvedBadge(
        makeSession({ status: ChatSessionStatus.AGENT_HANDLING }),
      ),
      false,
    );
  });

  it('4. Storefront NEVER renders "Nguồn tham khảo" or internal RAG RULE_* / Thẻ Quy Tắc citations and sanitizes incoming message DTOs to []', () => {
    const internalRuleCitations = [
      {
        id: 'RULE_RETURN_POLICY_14D',
        title: 'Thẻ Quy Tắc Đổi Trả 14 Ngày (delivered_at)',
        source: 'SOP_CSKH_RULE_04',
        excerpt: 'Check delivered_at <= 14 days in order_returns.',
      },
      {
        id: 'c1',
        title: 'Chính sách đổi trả 14 ngày',
      },
    ];

    assert.equal(
      shouldRenderMessageCitations(
        makeMessage({
          ragStatus: ChatRagStatus.SKIPPED,
          citations: internalRuleCitations,
        }),
      ),
      false,
    );
    assert.equal(
      shouldRenderMessageCitations(
        makeMessage({
          ragStatus: ChatRagStatus.HIT,
          citations: [],
        }),
      ),
      false,
    );
    assert.equal(
      shouldRenderMessageCitations(
        makeMessage({
          senderType: ChatSenderType.AI_ASSISTANT,
          ragStatus: ChatRagStatus.HIT,
          citations: internalRuleCitations,
        }),
      ),
      false,
      'Storefront customer chat must NEVER render RAG citations even on ragStatus === HIT',
    );
    assert.equal(
      shouldRenderMessageCitations(
        makeMessage({
          senderType: ChatSenderType.HUMAN_AGENT,
          ragStatus: ChatRagStatus.HIT,
          citations: internalRuleCitations,
        }),
      ),
      false,
    );
    assert.equal(shouldRenderMessageCitations(null), false);
    assert.equal(shouldRenderMessageCitations(undefined), false);

    // Defensive client-side sanitization in storefront-chat-api.ts
    assert.deepEqual(normalizeCitations(internalRuleCitations), []);

    const normalizedFromDto = normalizeChatMessage(
      {
        id: 'msg-cit-strip-1',
        senderType: ChatSenderType.AI_ASSISTANT,
        contentRedacted: 'Đơn hàng đủ điều kiện đổi trả trong 14 ngày kể từ khi nhận.',
        ragStatus: ChatRagStatus.HIT,
        ragCitations: internalRuleCitations,
        rag_citations_jsonb: internalRuleCitations,
        citations: internalRuleCitations,
        createdAt: '2026-12-20T15:10:00.000Z',
      },
      new Map(),
      new Map(),
    );
    assert.ok(normalizedFromDto);
    assert.deepEqual(normalizedFromDto.citations, []);

    const sendResultWrapped = extractSendMessageResult(
      {
        assistantMessage: {
          id: 'msg-cit-strip-2',
          senderType: ChatSenderType.AI_ASSISTANT,
          content: 'Sản phẩm còn size L tại cửa hàng.',
          ragStatus: ChatRagStatus.HIT,
          ragCitations: internalRuleCitations,
        },
        citations: internalRuleCitations,
        ragCitations: internalRuleCitations,
      },
      new Map(),
      new Map(),
    );
    assert.deepEqual(sendResultWrapped.assistantMessage?.citations, []);

    const sendResultFlat = extractSendMessageResult(
      {
        reply: 'Quý khách có thể đổi size trong vòng 7 ngày.',
        ragStatus: ChatRagStatus.HIT,
        citations: internalRuleCitations,
        ragCitations: internalRuleCitations,
      },
      new Map(),
      new Map(),
    );
    assert.deepEqual(sendResultFlat.assistantMessage?.citations, []);

    const upserted = upsertChatMessage([], {
      ...makeMessage({
        id: 'msg-cit-strip-3',
        ragStatus: ChatRagStatus.HIT,
        citations: internalRuleCitations,
      }),
    });
    assert.deepEqual(upserted[0]?.citations, []);

    // StorefrontChatDrawer.tsx must NEVER contain citation accordion or "Nguồn tham khảo"
    const drawerSrc = fs.readFileSync(
      path.join(THIS_DIR, 'StorefrontChatDrawer.tsx'),
      'utf8',
    );
    assert.equal(
      drawerSrc.includes('Nguồn tham khảo'),
      false,
      'StorefrontChatDrawer.tsx must NEVER render "Nguồn tham khảo"',
    );
    assert.equal(
      drawerSrc.includes('storefront-chat-citations'),
      false,
      'StorefrontChatDrawer.tsx must remove storefront-chat-citations accordion',
    );
    assert.equal(
      drawerSrc.includes('expandedCitationsMap'),
      false,
      'StorefrontChatDrawer.tsx must remove dead expandedCitationsMap state',
    );
    assert.equal(
      drawerSrc.includes('Thẻ Quy Tắc'),
      false,
      'StorefrontChatDrawer.tsx must NEVER reference internal "Thẻ Quy Tắc"',
    );
    assert.equal(
      drawerSrc.includes('delivered_at'),
      false,
      'StorefrontChatDrawer.tsx must NEVER expose raw schema field "delivered_at"',
    );
  });

  it('5. Just-in-Time payload helper sends savedBodyProfile separately without forcing bodyProfile on "chào bạn", and separates ambientViewingProduct', () => {
    const savedProfile = {
      heightCm: 180,
      weightKg: 60,
      fitPreference: 'TRUE_TO_SIZE',
    };
    const fakeProduct = {
      id: 'spu-101',
      slug: 'ao-so-mi-nam-oxford-trang',
      name: 'Áo Sơ Mi Nam Oxford Trắng',
      categoryName: 'Áo sơ mi',
      categorySlug: 'ao-so-mi',
      tryonGarmentCategory: 'UPPER',
    } as unknown as ProductSpuDto;
    const catalogMap = new Map<string, ProductSpuDto>([
      [fakeProduct.slug, fakeProduct],
    ]);

    const ambientFromPdp = resolveAmbientViewingProductFromPathname(
      '/san-pham/ao-so-mi-nam-oxford-trang',
      catalogMap,
    );
    assert.deepEqual(ambientFromPdp, {
      productId: 'spu-101',
      slug: 'ao-so-mi-nam-oxford-trang',
      name: 'Áo Sơ Mi Nam Oxford Trắng',
      category: 'Áo sơ mi',
    });
    assert.equal(
      resolveAmbientViewingProductFromPathname('/bo-suu-tap', catalogMap),
      null,
    );

    // Greeting "chào bạn", FAQ, and ordinary messages do NOT attach ambientViewingProduct automatically
    assert.equal(isSizeFitOrTryOnQuery('chào bạn'), false);
    assert.equal(isSizeFitOrTryOnQuery('Shop có áo sơ mi trắng không?'), false);
    assert.equal(doesMessageReferenceAmbientProduct('chào bạn'), false);
    assert.equal(
      doesMessageReferenceAmbientProduct('shop mở cửa mấy giờ?'),
      false,
    );
    assert.equal(
      doesMessageReferenceAmbientProduct('chính sách đổi trả thế nào?'),
      false,
    );
    assert.equal(
      doesMessageReferenceAmbientProduct('Đơn này #TX-2026AD4E8F của mình'),
      false,
    );
    for (const deicticPrompt of [
      'Mẫu này còn size M không shop?',
      'Tư vấn giúp mình mẫu đang xem nhé',
      'Mình muốn thử đồ áo này',
      'Quần này chất liệu gì ạ?',
      'Sản phẩm đang xem giá bao nhiêu?',
    ]) {
      assert.equal(
        doesMessageReferenceAmbientProduct(deicticPrompt),
        true,
        `Expected deictic ambient reference for: "${deicticPrompt}"`,
      );
    }
    assert.equal(shouldSendAmbientViewingProduct('chào bạn', false), false);
    assert.equal(shouldSendAmbientViewingProduct('chào bạn', true), true);

    const greetingPayload = buildStorefrontChatMessagePayload({
      message: 'chào bạn',
      savedBodyProfile: savedProfile,
      ambientViewingProduct: ambientFromPdp,
    });
    assert.equal(greetingPayload.message, 'chào bạn');
    assert.deepEqual(greetingPayload.savedBodyProfile, savedProfile);
    assert.equal(greetingPayload.bodyProfile, undefined);
    assert.equal(
      greetingPayload.ambientViewingProduct,
      undefined,
      'Greeting must NOT send ambientViewingProduct from pathname',
    );

    // Generic size/fit query without deictic reference -> populates savedBodyProfile & bodyProfile, omits ambientViewingProduct
    assert.equal(
      isSizeFitOrTryOnQuery('Mình cao 1m80 nặng 60kg mặc size nào vừa?'),
      true,
    );
    assert.equal(
      isSizeFitOrTryOnQuery('Tư vấn size theo chiều cao cân nặng'),
      true,
    );
    assert.equal(isSizeFitOrTryOnQuery('Mình muốn thử đồ áo này'), true);
    const sizePayload = buildStorefrontChatMessagePayload({
      message: 'Mình cao 1m80 nặng 60kg mặc size nào vừa?',
      savedBodyProfile: savedProfile,
      ambientViewingProduct: ambientFromPdp,
    });
    assert.deepEqual(sizePayload.savedBodyProfile, savedProfile);
    assert.deepEqual(sizePayload.bodyProfile, savedProfile);
    assert.equal(sizePayload.ambientViewingProduct, undefined);

    // Explicit deictic reference ("áo này") OR explicit PDP product action button -> attaches ambientViewingProduct
    const deicticPayload = buildStorefrontChatMessagePayload({
      message: 'Mình muốn thử đồ áo này',
      savedBodyProfile: savedProfile,
      ambientViewingProduct: ambientFromPdp,
    });
    assert.deepEqual(deicticPayload.ambientViewingProduct, ambientFromPdp);

    const pdpActionPayload = buildStorefrontChatMessagePayload({
      message: 'Tư vấn phối đồ theo dịp mặc',
      savedBodyProfile: savedProfile,
      ambientViewingProduct: ambientFromPdp,
      explicitProductAction: true,
    });
    assert.deepEqual(pdpActionPayload.ambientViewingProduct, ambientFromPdp);

    // Empty productCards: [] normalizes to recommendedProducts === undefined (zero empty card containers)
    const emptyCardsNormalized = normalizeChatMessage(
      {
        id: 'msg-empty-cards',
        senderType: ChatSenderType.AI_ASSISTANT,
        contentRedacted: 'Shop mở cửa từ 9:00 đến 21:30 hằng ngày ạ.',
        productCards: [],
        recommendedProducts: [],
        ragStatus: ChatRagStatus.HIT,
        createdAt: '2026-12-20T15:04:00.000Z',
      },
      catalogMap,
      new Map(),
    );
    assert.ok(emptyCardsNormalized);
    assert.equal(emptyCardsNormalized.recommendedProducts, undefined);

    // normalizeChatMessage preserves conversationalIntent without leaking routing tiers to Storefront UI
    const normalized = normalizeChatMessage(
      {
        id: 'msg-norm-1',
        senderType: ChatSenderType.AI_ASSISTANT,
        contentRedacted: 'Chào bạn! TryVibe AI có thể hỗ trợ gì hôm nay ạ?',
        ragStatus: ChatRagStatus.SKIPPED,
        conversationalIntent: ConversationalIntentCategory.SMALL_TALK_GREETING,
        createdAt: '2026-12-20T15:05:00.000Z',
      },
      catalogMap,
      new Map(),
    );
    assert.ok(normalized);
    assert.equal(
      normalized.conversationalIntent,
      ConversationalIntentCategory.SMALL_TALK_GREETING,
    );
    assert.equal(normalized.ragStatus, ChatRagStatus.SKIPPED);
  });

  it('6. Zero model/tech/tier leakage and verify:ui safety in StorefrontChatDrawer.tsx', () => {
    const drawerSrc = fs.readFileSync(
      path.join(THIS_DIR, 'StorefrontChatDrawer.tsx'),
      'utf8',
    );

    const forbiddenPatterns: ReadonlyArray<readonly [string, RegExp]> = [
      ['qwen', /\bqwen\b/i],
      ['llama', /\bllama\b/i],
      ['deepseek', /\bdeepseek\b/i],
      ['gemini', /\bgemini\b/i],
      ['gpt', /\bgpt(?:-[0-9a-z.]+)?\b/i],
      ['Ollama', /\bollama\b/i],
      ['Local AI', /\blocal\s+ai\b/i],
      ['TIER_0_SOCIAL', /TIER_0_SOCIAL/],
      ['TIER_1_FAST', /TIER_1_FAST/],
      ['TIER_2_REASONING', /TIER_2_REASONING/],
    ];
    for (const [label, pattern] of forbiddenPatterns) {
      assert.equal(
        pattern.test(drawerSrc),
        false,
        `StorefrontChatDrawer.tsx must NEVER expose "${label}" on Storefront :3000`,
      );
    }

    // verify:ui invariants: ZERO Math.random() & ZERO setInterval < 5000ms
    assert.doesNotMatch(drawerSrc, /Math\.random\s*\(/);
    const intervalMatches = Array.from(
      drawerSrc.matchAll(/setInterval\s*\([\s\S]*?,\s*([0-9_]+)\s*\)/g),
    );
    for (const match of intervalMatches) {
      const ms = Number((match[1] ?? '').replace(/_/g, ''));
      assert.ok(
        Number.isFinite(ms) && ms >= 5000,
        `setInterval in StorefrontChatDrawer.tsx (${ms}ms) must be >= 5000ms`,
      );
    }
  });

  it('7. Chat attachment rendering ALWAYS uses server-redacted imageUrl (never unredacted local blob:/data: URLs in rendered messages) and shows scanning state while uploading', () => {
    const serverRedactedUrl =
      '/bff/v1/storefront/chat/sessions/sess-att-1/attachments/att-redacted-1/image';

    // sanitizeServerAttachmentImageUrl allows ONLY relative /bff/v1/storefront/ paths and rejects external http(s)://, blob:, data:, protocol-relative //, and backslash bypasses
    assert.equal(
      sanitizeServerAttachmentImageUrl(serverRedactedUrl),
      serverRedactedUrl,
    );
    assert.equal(
      sanitizeServerAttachmentImageUrl('https://cdn.tryvibe.vn/redacted/1.webp'),
      '',
    );
    assert.equal(
      sanitizeServerAttachmentImageUrl(
        'https://cdn.tryvibe.vn/redacted/1.webp',
        serverRedactedUrl,
      ),
      serverRedactedUrl,
    );
    assert.equal(
      sanitizeServerAttachmentImageUrl(
        'blob:http://localhost:3000/unredacted-local-id',
      ),
      '',
    );
    assert.equal(
      sanitizeServerAttachmentImageUrl(
        'blob:http://localhost:3000/unredacted-local-id',
        serverRedactedUrl,
      ),
      serverRedactedUrl,
    );
    assert.equal(
      sanitizeServerAttachmentImageUrl(
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==',
        serverRedactedUrl,
      ),
      serverRedactedUrl,
    );
    assert.equal(
      sanitizeServerAttachmentImageUrl('//evil.example/image.png'),
      '',
    );
    assert.equal(sanitizeServerAttachmentImageUrl(''), '');

    // normalizeReceiptAttachment replaces accidental blob:/data: with server redacted BFF endpoint, while preserving shredded ''
    const attFromBlobLeak = normalizeReceiptAttachment({
      id: 'att-redacted-1',
      sessionId: 'sess-att-1',
      attachmentType: ChatAttachmentType.AUTO,
      imageCategory: ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF,
      imageUrl: 'blob:http://localhost:3000/raw-unredacted-preview',
      piiRedacted: true,
      redactedBoxCount: 2,
      forensicsVerdict: ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH,
    });
    assert.ok(attFromBlobLeak);
    assert.equal(attFromBlobLeak.imageUrl, serverRedactedUrl);
    assert.equal(attFromBlobLeak.imageUrl.startsWith('blob:'), false);
    assert.equal(attFromBlobLeak.piiRedacted, true);

    const shreddedAtt = normalizeReceiptAttachment({
      id: 'att-shredded-1',
      sessionId: 'sess-att-1',
      imageUrl: '',
      minioObjectKey: '__SHREDDED__',
      piiRedacted: true,
    });
    assert.ok(shreddedAtt);
    assert.equal(shreddedAtt.imageUrl, '');

    // extractUploadAttachmentResult & upsertChatMessage keep ONLY server-redacted imageUrl & piiRedacted flag
    const uploadParsed = extractUploadAttachmentResult(
      {
        message: {
          id: 'msg-att-1',
          sessionId: 'sess-att-1',
          senderType: ChatSenderType.USER,
          content: 'Gửi ảnh biên lai đơn ORD-2026-8821',
          createdAt: '2026-12-20T16:00:00.000Z',
        },
        attachment: {
          id: 'att-redacted-1',
          sessionId: 'sess-att-1',
          messageId: 'msg-att-1',
          attachmentType: ChatAttachmentType.AUTO,
          imageCategory: ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF,
          imageUrl: serverRedactedUrl,
          piiRedacted: true,
          redactedBoxCount: 3,
          forensicsVerdict: ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH,
        },
      },
      new Map(),
      new Map(),
      'sess-att-1',
    );
    assert.ok(uploadParsed.message);
    assert.equal(
      uploadParsed.message.attachments?.[0]?.imageUrl,
      serverRedactedUrl,
    );
    assert.equal(uploadParsed.message.attachments?.[0]?.piiRedacted, true);

    // Upsert sanitizes any local blob:/data: URL and preserves piiRedacted across delayed socket updates
    const mergedAfterSocket = upsertChatMessage([uploadParsed.message], {
      ...uploadParsed.message,
      attachments: [
        {
          ...uploadParsed.message.attachments![0],
          imageUrl: serverRedactedUrl,
          piiRedacted: undefined,
        },
      ],
    });
    assert.equal(
      mergedAfterSocket[0]?.attachments?.[0]?.imageUrl,
      serverRedactedUrl,
    );
    assert.equal(mergedAfterSocket[0]?.attachments?.[0]?.piiRedacted, true);

    const insertedWithBlob = upsertChatMessage([], {
      ...uploadParsed.message,
      id: 'msg-att-blob-guard',
      attachments: [
        {
          ...uploadParsed.message.attachments![0],
          id: 'att-blob-guard',
          imageUrl: 'blob:http://localhost:3000/unredacted-local',
        },
      ],
    });
    assert.equal(insertedWithBlob[0]?.attachments?.[0]?.imageUrl, '');

    // Static audit of StorefrontChatDrawer.tsx:
    // - Displays clean scanning state while uploading (never inserts local blob URL into messages)
    // - Revokes pre-upload attachPreviewUrl as soon as uploadingAttachment becomes true
    // - Passes sanitized server imageUrl & piiRedacted into PrivateChatAttachmentImage
    assert.equal(
      STOREFRONT_CHAT_ATTACHMENT_UPLOADING_COPY_VI,
      'Đang kiểm định & tự động che thông tin nhạy cảm...',
    );
    const drawerSrc = fs.readFileSync(
      path.join(THIS_DIR, 'StorefrontChatDrawer.tsx'),
      'utf8',
    );
    assert.ok(
      drawerSrc.includes('data-testid="storefront-chat-attachment-uploading"'),
      'StorefrontChatDrawer.tsx must render scanning state bubble in transcript while uploading',
    );
    assert.ok(
      drawerSrc.includes('data-testid="storefront-chat-attach-tray-scanning"'),
      'StorefrontChatDrawer.tsx must replace pre-upload preview with scanning state while uploading',
    );
    assert.match(
      drawerSrc,
      /if\s*\(\s*!attachFile\s*\|\|\s*uploadingAttachment\s*\)\s*\{\s*setAttachPreviewUrl\(null\)/,
      'attachPreviewUrl must be immediately cleared & revoked once uploadingAttachment starts',
    );
    assert.match(
      drawerSrc,
      /const safeRedactedUrl = sanitizeServerAttachmentImageUrl\(\s*att\.redactedUrl,?\s*\);[\s\S]{0,160}const safeServerImageUrl = resolveStorefrontAttachmentImageUrl\(att\);[\s\S]{0,220}<PrivateChatAttachmentImage[\s\S]{0,200}imageUrl=\{safeServerImageUrl\}[\s\S]{0,180}piiRedacted=\{isPiiRedacted\}/,
      'renderMessageAttachments must pass sanitized redactedUrl/imageUrl and piiRedacted to PrivateChatAttachmentImage',
    );
    // attachPreviewUrl must NEVER be referenced inside handleUploadAttachment or renderMessageAttachments
    const uploadFnStart = drawerSrc.indexOf('const handleUploadAttachment =');
    const uploadFnEnd = drawerSrc.indexOf('const openComplaintFunnel =', uploadFnStart);
    assert.ok(uploadFnStart > 0 && uploadFnEnd > uploadFnStart);
    const uploadFnBody = drawerSrc.slice(uploadFnStart, uploadFnEnd);
    assert.equal(
      uploadFnBody.includes('attachPreviewUrl'),
      false,
      'handleUploadAttachment must never embed local attachPreviewUrl into messages',
    );
    assert.equal(
      uploadFnBody.includes('createObjectURL'),
      false,
      'handleUploadAttachment must never create local blob URLs for transcript messages',
    );
  });

  it('8. Dual-Tier redactedUrl attachment normalization prioritizes redactedUrl ?? imageUrl and rejects blob:/data:/javascript: URLs', () => {
    const redactedTierUrl =
      '/bff/v1/storefront/chat/sessions/sess-dt-1/attachments/att-dt-1/image?tier=redacted';
    const baseImageUrl =
      '/bff/v1/storefront/chat/sessions/sess-dt-1/attachments/att-dt-1/image';

    // (a) Prioritizes camelCase redactedUrl over imageUrl
    const dualTierAtt = normalizeReceiptAttachment({
      id: 'att-dt-1',
      sessionId: 'sess-dt-1',
      redactedUrl: redactedTierUrl,
      imageUrl: baseImageUrl,
      piiRedacted: true,
      redactedBoxCount: 3,
      forensicsVerdict: ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH,
    });
    assert.ok(dualTierAtt);
    assert.equal(dualTierAtt.redactedUrl, redactedTierUrl);
    assert.equal(dualTierAtt.imageUrl, redactedTierUrl);
    assert.equal(
      resolveStorefrontAttachmentImageUrl(dualTierAtt),
      redactedTierUrl,
    );

    // (b) Supports snake_case redacted_url when imageUrl is omitted
    const snakeRedactedAtt = normalizeReceiptAttachment({
      id: 'att-dt-2',
      session_id: 'sess-dt-1',
      redacted_url:
        '/bff/v1/storefront/chat/sessions/sess-dt-1/attachments/att-dt-2/redacted',
      pii_redacted: true,
    });
    assert.ok(snakeRedactedAtt);
    assert.equal(
      snakeRedactedAtt.redactedUrl,
      '/bff/v1/storefront/chat/sessions/sess-dt-1/attachments/att-dt-2/redacted',
    );
    assert.equal(
      snakeRedactedAtt.imageUrl,
      '/bff/v1/storefront/chat/sessions/sess-dt-1/attachments/att-dt-2/redacted',
    );

    // (c) Rejects blob:/data:/javascript: in redactedUrl and falls back cleanly to safe imageUrl or BFF endpoint
    for (const unsafeUrl of [
      'blob:http://localhost:3000/unredacted-cccd',
      'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
      'javascript:alert(1)',
      '//attacker.example/steal.png',
    ]) {
      assert.equal(sanitizeServerAttachmentImageUrl(unsafeUrl), '');

      const withSafeFallbackImage = normalizeReceiptAttachment({
        id: 'att-dt-1',
        sessionId: 'sess-dt-1',
        redactedUrl: unsafeUrl,
        imageUrl: baseImageUrl,
      });
      assert.ok(withSafeFallbackImage);
      assert.equal(withSafeFallbackImage.redactedUrl, null);
      assert.equal(withSafeFallbackImage.imageUrl, baseImageUrl);

      const withBothUnsafe = normalizeReceiptAttachment({
        id: 'att-dt-1',
        sessionId: 'sess-dt-1',
        redactedUrl: unsafeUrl,
        imageUrl: 'blob:http://localhost:3000/another-leak',
      });
      assert.ok(withBothUnsafe);
      assert.equal(withBothUnsafe.redactedUrl, null);
      assert.equal(withBothUnsafe.imageUrl, baseImageUrl);
    }

    // (d) PrivateChatAttachmentImage sanitizes redactedUrl ?? imageUrl before fetching
    const privateImgSrc = fs.readFileSync(
      path.join(THIS_DIR, 'PrivateChatAttachmentImage.tsx'),
      'utf8',
    );
    assert.ok(privateImgSrc.includes('redactedUrl?: string | null'));
    assert.ok(
      privateImgSrc.includes('sanitizeServerAttachmentImageUrl(redactedUrl)'),
    );
  });

  it('9. Confirms Clean Chat Canvas, single unified RMA progress card deduplication across turns, and settled-only resolved state', () => {
    // Clean default welcome message has 0 ambient/default product cards
    const welcome = createWelcomeMessage();
    assert.equal(welcome.recommendedProducts, undefined);
    assert.equal(welcome.actionCards, undefined);

    // Multi-turn RMA card deduplication: only the latest AI message renders storefront-chat-unified-rma-progress-card for a given RMA code
    const olderRmaCardMsg = makeMessage({
      id: 'msg-rma-turn-1',
      sizeExchangeCards: [
        {
          type: 'SIZE_EXCHANGE_CARD',
          resolutionStatus: 'READY_TO_EXCHANGE',
          orderCode: 'ORD-2026-9901',
          currentSize: 'M',
          targetSize: 'L',
          availableQty: 4,
          sameColorInStock: true,
          isFreeSize: false,
          boundaryReached: false,
          boundaryDirection: null,
          remainingReturnDays: 5,
          daysSinceDelivery: 2,
          exchangeWindowDays: 7,
          remainingExchangeableQty: 1,
          priceDifferenceVnd: 0,
          fitDirection: 'LARGER',
          selectableItems: [],
          alternativeSizesInStock: [],
          alternativeColorsInStock: [],
          policySummaryVi: 'Đã tạo yêu cầu đổi size.',
          submittedRmaCode: 'RMA-2026-0099',
          submittedRmaStatus: 'REQUESTED',
        },
      ],
    });
    const newerRmaCardMsg = makeMessage({
      id: 'msg-rma-turn-2',
      sizeExchangeCards: [
        {
          type: 'SIZE_EXCHANGE_CARD',
          resolutionStatus: 'ALREADY_HAS_ACTIVE_RMA',
          orderCode: 'ORD-2026-9901',
          currentSize: 'M',
          targetSize: 'L',
          availableQty: 4,
          sameColorInStock: true,
          isFreeSize: false,
          boundaryReached: false,
          boundaryDirection: null,
          remainingReturnDays: 5,
          daysSinceDelivery: 2,
          exchangeWindowDays: 7,
          remainingExchangeableQty: 0,
          priceDifferenceVnd: 0,
          fitDirection: 'LARGER',
          existingRmaCode: 'RMA-2026-0099',
          existingRmaStatus: 'REQUESTED',
          selectableItems: [],
          alternativeSizesInStock: [],
          alternativeColorsInStock: [],
          policySummaryVi: 'Phiếu đổi size đang xử lý.',
        },
      ],
    });
    const thread = [olderRmaCardMsg, newerRmaCardMsg];
    assert.equal(
      filterDeduplicatedSizeExchangeCardsForMessage(
        olderRmaCardMsg.id,
        olderRmaCardMsg.sizeExchangeCards!,
        thread,
      ).length,
      0,
    );
    assert.equal(
      filterDeduplicatedSizeExchangeCardsForMessage(
        newerRmaCardMsg.id,
        newerRmaCardMsg.sizeExchangeCards!,
        thread,
      ).length,
      1,
    );
  });
});
