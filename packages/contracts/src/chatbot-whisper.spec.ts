import { describe, expect, it } from 'vitest';
import {
  ADMIN_ONLY_CHAT_SOCKET_EVENTS,
  ALL_CHAT_SOCKET_EVENTS,
  CHAT_SOCKET_EVENTS,
  ChatInternalWhisperEventPayloadSchema,
  ChatMessageDTOSchema,
  ChatMessageDtoSchema,
  ChatMessageVisibility,
  ChatMessageVisibilitySchema,
  ChatProofViewLevel,
  ChatSenderType,
  ChatSessionStatus,
  ChatSocketEventNameSchema,
  ChatSocketEventPayloadSchemas,
  CustomerOrderMentionItemSchema,
  DEFAULT_WHISPER_QUICK_PROMPTS,
  InternalCopilotWhisperRequestSchema,
  MentionableOrdersResponseSchema,
  WhisperAiAssistRequestSchema,
  WhisperAiAssistResponseSchema,
  WhisperAssistMetadataSchema,
  WhisperIntentMode,
  WhisperIntentModeSchema,
  WhisperOrderSnapshotCardSchema,
  WhisperPolicyCheckResultSchema,
  WhisperPolicyCheckStatus,
  WhisperPolicyCheckStatusSchema,
  WhisperQuickPromptSchema,
  WhisperReturnEligibilityHint,
  WhisperReturnEligibilityHintSchema,
  WhisperStockAvailabilityItemSchema,
  getAdminUserRealtimeRoom,
  type ChatMessageDTO,
} from './index';

describe('@atelier/contracts — In-Thread Agent Whisper AI Assist & @-Order Mentions', () => {
  it('defines ChatMessageVisibility, WhisperReturnEligibilityHint & WhisperPolicyCheckStatus enums', () => {
    expect(ChatMessageVisibilitySchema.parse('PUBLIC')).toBe(ChatMessageVisibility.PUBLIC);
    expect(ChatMessageVisibilitySchema.parse('INTERNAL_WHISPER')).toBe(
      ChatMessageVisibility.INTERNAL_WHISPER,
    );
    expect(() => ChatMessageVisibilitySchema.parse('SECRET')).toThrow();

    for (const hint of Object.values(WhisperReturnEligibilityHint)) {
      expect(WhisperReturnEligibilityHintSchema.parse(hint)).toBe(hint);
    }
    for (const status of Object.values(WhisperPolicyCheckStatus)) {
      expect(WhisperPolicyCheckStatusSchema.parse(status)).toBe(status);
    }
    for (const mode of Object.values(WhisperIntentMode)) {
      expect(WhisperIntentModeSchema.parse(mode)).toBe(mode);
    }
    expect(() => WhisperIntentModeSchema.parse('INVALID_MODE')).toThrow();
  });

  it('preserves 100% backward compatibility on ChatMessageDtoSchema & supports whisperMetadata', () => {
    // Legacy message payload without visibility or whisperMetadata must still parse & default visibility=PUBLIC
    const legacyParsed = ChatMessageDtoSchema.parse({
      id: 'msg-legacy-1',
      sessionId: 'sess-1',
      seqNo: 1,
      senderType: ChatSenderType.USER,
      contentRedacted: 'Shop ơi cho em hỏi đổi size đơn này với ạ',
      createdAt: '2026-12-20T10:00:00.000Z',
    });
    expect(legacyParsed.visibility).toBe(ChatMessageVisibility.PUBLIC);
    expect(legacyParsed.whisperMetadata).toBeUndefined();
    expect(ChatMessageDTOSchema).toBe(ChatMessageDtoSchema);

    // TypeScript backward compatibility: literal without visibility compiles
    const legacyTyped: ChatMessageDTO = {
      id: 'msg-legacy-2',
      sessionId: 'sess-1',
      seqNo: 2,
      senderType: ChatSenderType.AI_ASSISTANT,
      contentRedacted: 'TryVibe AI xin hỗ trợ ngay ạ.',
      piiMaskedTypes: [],
      ragCitations: [],
      ragStatus: 'SKIPPED',
      productCards: [],
      actionCards: [],
      createdAt: '2026-12-20T10:01:00.000Z',
    };
    expect(legacyTyped.id).toBe('msg-legacy-2');

    // Internal whisper message with full structured metadata
    const metadata = WhisperAssistMetadataSchema.parse({
      internalAnalysisVi:
        'Đơn ORD-2026-0102 giao ngày 17/12/2026 (3 ngày trước), còn hạn đổi size 7 ngày. Size L còn 4 sản phẩm.',
      orderSnapshotCard: {
        orderCode: 'ORD-2026-0102',
        orderStatus: 'DELIVERED',
        paymentStatus: 'PAID',
        totalVnd: 1_290_000,
        deliveredAt: '2026-12-17T08:00:00.000Z',
        daysSinceDelivery: 3,
        receiptNumber: 'BL-2026-0102',
        customerName: 'Nguyễn Minh Anh',
        customerPhone: '090****345',
        shippingAddress: 'Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
        itemsSummary: ['Áo Polo Nam Cool-Touch Đen (Size M · SL 1)'],
      },
      policyCheckResult: {
        status: WhisperPolicyCheckStatus.ELIGIBLE,
        daysSinceDelivery: 3,
        returnWindowDays: 7,
        summaryVi: 'Đủ điều kiện đổi size trong hạn 7 ngày kể từ ngày giao.',
        reasonsVi: ['Giao hàng cách đây 3 ngày (trong hạn 7 ngày)', 'Không thuộc nhóm Flash Sale cuối mùa'],
        matchedRuleCodes: ['RULE_RETURN_EXCHANGE_POLICY'],
      },
      stockAvailabilityItems: [
        {
          skuCode: 'TV-SATIN-CREAM-L',
          productName: 'Đầm Lụa Satin Kem',
          colorName: 'Kem',
          sizeCode: 'L',
          availableQty: 4,
          inStock: true,
          isRequestedTarget: true,
        },
      ],
      suggestedCustomerReplyVi:
        'Dạ TryVibe Fashion Store đã kiểm tra đơn ORD-2026-0102 của anh còn hạn đổi size trong 14 ngày và mẫu Áo Polo Nam Cool-Touch Đen size L hiện đang còn sẵn ạ.',
      citations: [
        {
          sourceId: 'RULE_RETURN_EXCHANGE_POLICY',
          docId: 'RULE_RETURN_EXCHANGE_POLICY',
          title: 'Chính sách đổi trả & đổi size TryVibe',
          snippet: 'Hỗ trợ đổi size trong 7 ngày tiêu chuẩn / 14 ngày hạng VIP.',
          score: 0.92,
        },
      ],
      aiMutedPreserved: true,
      mentionedOrderCodes: ['ORD-2026-0102'],
      visibilityLevel: ChatProofViewLevel.PARTIAL_STAFF_REDACTED,
    });

    const whisperMsg = ChatMessageDtoSchema.parse({
      id: 'msg-whisper-2',
      sessionId: 'sess-1',
      seqNo: 4,
      senderType: ChatSenderType.AI_ASSISTANT,
      visibility: ChatMessageVisibility.INTERNAL_WHISPER,
      whisperMetadata: metadata,
      contentRedacted: metadata.internalAnalysisVi,
      createdAt: '2026-12-20T10:02:00.000Z',
    });
    expect(whisperMsg.visibility).toBe('INTERNAL_WHISPER');
    expect(whisperMsg.whisperMetadata?.policyCheckResult?.status).toBe('ELIGIBLE');
    expect(whisperMsg.whisperMetadata?.stockAvailabilityItems[0]?.availableQty).toBe(4);
  });

  it('validates MentionableOrdersResponseSchema, CustomerOrderMentionItemSchema & default quick prompts', () => {
    expect(DEFAULT_WHISPER_QUICK_PROMPTS.length).toBe(3);
    for (const qp of DEFAULT_WHISPER_QUICK_PROMPTS) {
      expect(WhisperQuickPromptSchema.parse(qp).labelVi.length).toBeGreaterThan(5);
    }

    const item = CustomerOrderMentionItemSchema.parse({
      orderCode: 'ORD-2026-0102',
      status: 'DELIVERED',
      createdAt: '2026-12-14T09:00:00.000Z',
      deliveredAt: '2026-12-17T08:00:00.000Z',
      daysSinceDelivery: 3,
      totalVnd: 1_290_000,
      itemCount: 1,
      primaryItemName: 'Áo Polo Nam Cool-Touch Đen',
      receiptNumber: 'BL-2026-0102',
      returnEligibleHint: WhisperReturnEligibilityHint.IN_WINDOW,
      isSessionActiveOrder: true,
      paymentStatus: 'PAID',
      customerName: 'Nguyễn Minh Anh',
    });
    expect(item.isSessionActiveOrder).toBe(true);

    const response = MentionableOrdersResponseSchema.parse({
      sessionId: 'sess-1',
      orders: [item],
      activeOrderCode: 'ORD-2026-0102',
      quickPrompts: [...DEFAULT_WHISPER_QUICK_PROMPTS],
    });
    expect(response.orders).toHaveLength(1);
    expect(response.activeOrderCode).toBe('ORD-2026-0102');
    expect(response.quickPrompts).toHaveLength(3);
  });

  it('validates WhisperAiAssistRequestSchema, InternalCopilotWhisperRequestSchema & WhisperAiAssistResponseSchema', () => {
    const req = WhisperAiAssistRequestSchema.parse({
      promptText: '@TryVibe AI kiểm tra đơn #ORD-2026-0102 đổi sang size L',
      mentionedOrderCodes: ['ORD-2026-0102'],
    });
    expect(req.mentionedOrderCodes).toEqual(['ORD-2026-0102']);
    expect(() => WhisperAiAssistRequestSchema.parse({ promptText: '   ' })).toThrow();
    expect(() =>
      WhisperAiAssistRequestSchema.parse({
        promptText: 'test',
        mentionedOrderCodes: Array.from({ length: 11 }, (_, i) => `ORD-${i}`),
      }),
    ).toThrow();

    const internalReq = InternalCopilotWhisperRequestSchema.parse({
      promptText: '@TryVibe AI kiểm tra đơn #ORD-2026-0102',
      mentionedOrderCodes: ['ORD-2026-0102'],
      actorId: 'usr-order-staff-1',
      actorRole: 'ORDER_STAFF',
      actorName: 'Trần Thu Hà',
    });
    expect(internalReq.actorRole).toBe('ORDER_STAFF');

    const snapshot = WhisperOrderSnapshotCardSchema.parse({
      orderCode: 'ORD-2026-0102',
      orderStatus: 'DELIVERED',
      paymentStatus: 'PAID',
      totalVnd: 1_290_000,
    });
    const policy = WhisperPolicyCheckResultSchema.parse({
      status: 'ELIGIBLE',
      daysSinceDelivery: 3,
      returnWindowDays: 7,
      summaryVi: 'Còn hạn đổi trả',
      reasonsVi: ['Trong hạn 7 ngày'],
      matchedRuleCodes: ['RULE_RETURN_EXCHANGE_POLICY'],
    });
    const stockItem = WhisperStockAvailabilityItemSchema.parse({
      skuCode: 'YM-POLO-BLK-L',
      productName: 'Áo Polo Nam Cool-Touch Đen',
      colorName: 'Kem',
      sizeCode: 'L',
      availableQty: 4,
      inStock: true,
    });

    const resp = WhisperAiAssistResponseSchema.parse({
      sessionId: 'sess-1',
      promptMessage: {
        id: 'msg-p-1',
        sessionId: 'sess-1',
        seqNo: 3,
        senderType: ChatSenderType.HUMAN_AGENT,
        visibility: ChatMessageVisibility.INTERNAL_WHISPER,
        contentRedacted: '@TryVibe AI kiểm tra đơn #ORD-2026-0102',
        createdAt: '2026-12-20T10:02:00.000Z',
      },
      whisperMessage: {
        id: 'msg-w-1',
        sessionId: 'sess-1',
        seqNo: 4,
        senderType: ChatSenderType.AI_ASSISTANT,
        visibility: ChatMessageVisibility.INTERNAL_WHISPER,
        contentRedacted: 'Đơn đủ điều kiện đổi size L.',
        createdAt: '2026-12-20T10:02:01.000Z',
      },
      metadata: {
        internalAnalysisVi: 'Đơn đủ điều kiện đổi size L.',
        orderSnapshotCard: snapshot,
        policyCheckResult: policy,
        stockAvailabilityItems: [stockItem],
        suggestedCustomerReplyVi: 'Dạ TryVibe Fashion Store hỗ trợ chị đổi sang size L ạ.',
        citations: [],
        aiMutedPreserved: true,
        mentionedOrderCodes: ['ORD-2026-0102'],
        visibilityLevel: ChatProofViewLevel.PARTIAL_STAFF_REDACTED,
      },
      aiMutedPreserved: true,
      sessionStatus: ChatSessionStatus.AGENT_HANDLING,
      aiMuted: true,
    });
    expect(resp.aiMutedPreserved).toBe(true);
    expect(resp.aiMuted).toBe(true);
    expect(resp.sessionStatus).toBe(ChatSessionStatus.AGENT_HANDLING);
  });

  it('registers CHAT_SOCKET_EVENTS.INTERNAL_WHISPER as admin-only without altering the 9 public ALL_CHAT_SOCKET_EVENTS', () => {
    expect(CHAT_SOCKET_EVENTS.INTERNAL_WHISPER).toBe('chat:internal_whisper');
    expect(ALL_CHAT_SOCKET_EVENTS).toHaveLength(9);
    expect(ALL_CHAT_SOCKET_EVENTS).not.toContain(CHAT_SOCKET_EVENTS.INTERNAL_WHISPER);
    expect(ALL_CHAT_SOCKET_EVENTS).not.toContain(CHAT_SOCKET_EVENTS.SESSION_UNREAD_UPDATED);
    expect(ALL_CHAT_SOCKET_EVENTS).not.toContain(CHAT_SOCKET_EVENTS.SESSION_RESOLVED);
    expect(ALL_CHAT_SOCKET_EVENTS).not.toContain(CHAT_SOCKET_EVENTS.SESSION_AUTO_ASSIGNED);
    expect(ADMIN_ONLY_CHAT_SOCKET_EVENTS).toEqual([
      CHAT_SOCKET_EVENTS.INTERNAL_WHISPER,
      CHAT_SOCKET_EVENTS.SESSION_UNREAD_UPDATED,
      CHAT_SOCKET_EVENTS.SESSION_RESOLVED,
      CHAT_SOCKET_EVENTS.SESSION_AUTO_ASSIGNED,
    ]);
    expect(ChatSocketEventNameSchema.parse('chat:internal_whisper')).toBe('chat:internal_whisper');
    expect(ChatSocketEventPayloadSchemas[CHAT_SOCKET_EVENTS.INTERNAL_WHISPER]).toBe(
      ChatInternalWhisperEventPayloadSchema,
    );
    expect(getAdminUserRealtimeRoom('usr-staff-01')).toBe('admin:user:usr-staff-01');

    const payload = ChatInternalWhisperEventPayloadSchema.parse({
      sessionId: 'sess-1',
      status: ChatSessionStatus.AGENT_HANDLING,
      aiMuted: true,
      actorId: 'usr-staff-01',
      timestamp: '2026-12-20T10:02:01.000Z',
    });
    expect(payload.visibility).toBe(ChatMessageVisibility.INTERNAL_WHISPER);
  });

  it('supports free-form WhisperIntentMode, customerOrders & customerOrderTotalCount on WhisperAssistMetadataSchema', () => {
    // 0-order ORDER_LOOKUP case (without typing #ORD- code)
    const zeroOrdersMeta = WhisperAssistMetadataSchema.parse({
      internalAnalysisVi:
        'Khách hàng trong phiên này hiện chưa có đơn hàng nào được ghi nhận trên hệ thống.',
      intentMode: WhisperIntentMode.ORDER_LOOKUP,
      customerOrders: [],
      customerOrderTotalCount: 0,
      policyCheckResult: {
        status: WhisperPolicyCheckStatus.NEEDS_MANUAL_REVIEW,
        daysSinceDelivery: null,
        returnWindowDays: 7,
        summaryVi: 'Khách chưa có đơn hàng nào trên hệ thống.',
        reasonsVi: ['Không ghi nhận đơn hàng nào gắn với phiên hiện tại.'],
        matchedRuleCodes: ['RULE_HUMAN_HANDOVER_SOP'],
      },
      suggestedCustomerReplyVi:
        'Dạ TryVibe Fashion Store chưa tìm thấy đơn hàng gắn với phiên trò chuyện này ạ. Quý khách vui lòng gửi giúp em mã đơn hàng (#ORD-...) hoặc số điện thoại đặt hàng để bên em kiểm tra ngay nhé ạ.',
    });
    expect(zeroOrdersMeta.intentMode).toBe(WhisperIntentMode.ORDER_LOOKUP);
    expect(zeroOrdersMeta.customerOrders).toEqual([]);
    expect(zeroOrdersMeta.customerOrderTotalCount).toBe(0);
    expect(zeroOrdersMeta.orderSnapshotCard).toBeNull();

    // Multi-order ORDER_LOOKUP case (2 real orders, no #ORD- typed)
    const twoOrdersMeta = WhisperAssistMetadataSchema.parse({
      internalAnalysisVi: 'Khách có 2 đơn hàng trên hệ thống: ORD-2026-0201 và ORD-2026-0188.',
      intentMode: WhisperIntentMode.ORDER_LOOKUP,
      customerOrders: [
        {
          orderCode: 'ORD-2026-0201',
          status: 'DELIVERED',
          totalVnd: 1_890_000,
          itemCount: 2,
          primaryItemName: 'Quần Jeans Nam Slim-Fit Xanh Đậm',
          receiptNumber: 'BL-2026-0201',
          returnEligibleHint: WhisperReturnEligibilityHint.IN_WINDOW,
          isSessionActiveOrder: true,
        },
        {
          orderCode: 'ORD-2026-0188',
          status: 'SHIPPING',
          totalVnd: 950_000,
          itemCount: 1,
          primaryItemName: 'Áo Sơ Mi Nam Oxford Trắng',
          receiptNumber: null,
          returnEligibleHint: WhisperReturnEligibilityHint.NOT_DELIVERED,
          isSessionActiveOrder: false,
        },
      ],
      customerOrderTotalCount: 2,
      suggestedCustomerReplyVi:
        'Dạ TryVibe Fashion Store ghi nhận quý khách hiện có 2 đơn hàng gần đây là ORD-2026-0201 và ORD-2026-0188 ạ.',
    });
    expect(twoOrdersMeta.customerOrders).toHaveLength(2);
    expect(twoOrdersMeta.customerOrderTotalCount).toBe(2);

    // Reject > 10 customerOrders items
    expect(() =>
      WhisperAssistMetadataSchema.parse({
        internalAnalysisVi: 'Too many orders',
        intentMode: WhisperIntentMode.ORDER_LOOKUP,
        customerOrders: Array.from({ length: 11 }, (_, idx) => ({
          orderCode: `ORD-2026-00${idx}`,
          status: 'DELIVERED',
        })),
        suggestedCustomerReplyVi: 'Dạ TryVibe Fashion Store đã kiểm tra thông tin ạ.',
      }),
    ).toThrow();
  });
});
