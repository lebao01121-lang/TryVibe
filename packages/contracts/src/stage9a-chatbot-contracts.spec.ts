import { describe, expect, it } from 'vitest';
import {
  ALL_CHAT_SOCKET_EVENTS,
  ALL_PERMISSIONS,
  ALL_ROLES,
  AdminAnnotateMessageSchema,
  AdminChatReplySchema,
  AdminChatbotSessionsQuerySchema,
  AdminFlagAbuseSchema,
  AdminUnmaskPiiSchema,
  CHAT_ADMIN_QUEUE_ROOM,
  CHAT_SOCKET_EVENTS,
  ChatChannel,
  ChatChannelSchema,
  ChatFeedbackAnnotationDtoSchema,
  ChatFeedbackRating,
  ChatFeedbackRatingSchema,
  ChatFeedbackSource,
  ChatFeedbackSourceSchema,
  ChatHandoverEventDtoSchema,
  ChatHandoverEventType,
  ChatHandoverEventTypeSchema,
  ChatHandoverReleasedEventPayloadSchema,
  ChatHandoverRequestedEventPayloadSchema,
  ChatHandoverTakenEventPayloadSchema,
  ChatHitlStatus,
  ChatHitlStatusSchema,
  ChatMessageDtoSchema,
  ChatMessageEventPayloadSchema,
  ChatPiiType,
  ChatPiiTypeSchema,
  ChatQualityLabel,
  ChatQualityLabelSchema,
  ChatRagCitationDtoSchema,
  ChatRagStatus,
  ChatRagStatusSchema,
  ChatSenderType,
  ChatSenderTypeSchema,
  ChatSessionClosedEventPayloadSchema,
  ChatSessionDetailDtoSchema,
  ChatSessionDtoSchema,
  ChatSessionStatus,
  ChatSessionStatusSchema,
  ChatSocketEventNameSchema,
  ChatSocketEventPayloadSchemas,
  ChatSubscribePayloadSchema,
  ChatToolTraceDtoSchema,
  ChatToolTraceStatus,
  ChatToolTraceStatusSchema,
  ChatTypingEventPayloadSchema,
  ChatbotAnalyticsSummaryDtoSchema,
  ClaimGuestChatSessionsSchema,
  CreateChatSessionSchema,
  GarmentHitlApproveSchema,
  InternalChatRealtimeEventSchema,
  LAYER5_RESTRICTED_FIELD_KEYS,
  Permission,
  PermissionSchema,
  PromoteMessageToRagSchema,
  ROLE_DISPLAY_LABELS_VI,
  RecordChatHitlDecisionSchema,
  RequestChatHandoverSchema,
  Role,
  SendChatSessionMessageSchema,
  SubmitChatSessionFeedbackSchema,
  canReadCostPrice,
  getChatSessionRoom,
  hasPermission,
  isLayer5RestrictedFieldKey,
} from './index';

describe('@atelier/contracts — Stage 9A RBAC Matrix & Chatbot Session Contracts', () => {
  it('grants exact Stage 9A chatbot permissions across all 6 roles while preserving 6 VN role labels and Layer-5 keys', () => {
    expect(ALL_ROLES).toHaveLength(6);
    expect(ROLE_DISPLAY_LABELS_VI[Role.SUPER_ADMIN]).toBe('Quản trị cao nhất');
    expect(ROLE_DISPLAY_LABELS_VI[Role.CATALOG_AI_OPERATOR]).toBe('Vận hành Sản phẩm & AI');
    expect(ROLE_DISPLAY_LABELS_VI[Role.WAREHOUSE_MANAGER]).toBe('Quản lý Kho vận');
    expect(ROLE_DISPLAY_LABELS_VI[Role.ORDER_STAFF]).toBe('Nhân viên Đơn hàng');
    expect(ROLE_DISPLAY_LABELS_VI[Role.SUPPLIER]).toBe('Đối tác Cung ứng');
    expect(ROLE_DISPLAY_LABELS_VI[Role.CUSTOMER]).toBe('Khách hàng');

    const newPermissions = [
      Permission.CHATBOT_SESSION_READ,
      Permission.CHATBOT_SESSION_HANDOVER,
      Permission.CHATBOT_SESSION_ANNOTATE,
      Permission.CHATBOT_SESSION_MODERATE,
    ] as const;

    expect(newPermissions).toEqual([
      'chatbot.session.read',
      'chatbot.session.handover',
      'chatbot.session.annotate',
      'chatbot.session.moderate',
    ]);

    for (const perm of newPermissions) {
      expect(ALL_PERMISSIONS).toContain(perm);
      expect(PermissionSchema.parse(perm)).toBe(perm);
    }

    // chatbot.session.read -> SUPER_ADMIN, CATALOG_AI_OPERATOR, WAREHOUSE_MANAGER, ORDER_STAFF
    expect(hasPermission(Role.SUPER_ADMIN, Permission.CHATBOT_SESSION_READ)).toBe(true);
    expect(hasPermission(Role.CATALOG_AI_OPERATOR, Permission.CHATBOT_SESSION_READ)).toBe(true);
    expect(hasPermission(Role.WAREHOUSE_MANAGER, Permission.CHATBOT_SESSION_READ)).toBe(true);
    expect(hasPermission(Role.ORDER_STAFF, Permission.CHATBOT_SESSION_READ)).toBe(true);
    expect(hasPermission(Role.SUPPLIER, Permission.CHATBOT_SESSION_READ)).toBe(false);
    expect(hasPermission(Role.CUSTOMER, Permission.CHATBOT_SESSION_READ)).toBe(false);

    // chatbot.session.handover -> SUPER_ADMIN, CATALOG_AI_OPERATOR, ORDER_STAFF
    expect(hasPermission(Role.SUPER_ADMIN, Permission.CHATBOT_SESSION_HANDOVER)).toBe(true);
    expect(hasPermission(Role.CATALOG_AI_OPERATOR, Permission.CHATBOT_SESSION_HANDOVER)).toBe(true);
    expect(hasPermission(Role.ORDER_STAFF, Permission.CHATBOT_SESSION_HANDOVER)).toBe(true);
    expect(hasPermission(Role.WAREHOUSE_MANAGER, Permission.CHATBOT_SESSION_HANDOVER)).toBe(false);
    expect(hasPermission(Role.SUPPLIER, Permission.CHATBOT_SESSION_HANDOVER)).toBe(false);
    expect(hasPermission(Role.CUSTOMER, Permission.CHATBOT_SESSION_HANDOVER)).toBe(false);

    // chatbot.session.annotate -> SUPER_ADMIN, CATALOG_AI_OPERATOR
    expect(hasPermission(Role.SUPER_ADMIN, Permission.CHATBOT_SESSION_ANNOTATE)).toBe(true);
    expect(hasPermission(Role.CATALOG_AI_OPERATOR, Permission.CHATBOT_SESSION_ANNOTATE)).toBe(true);
    expect(hasPermission(Role.WAREHOUSE_MANAGER, Permission.CHATBOT_SESSION_ANNOTATE)).toBe(false);
    expect(hasPermission(Role.ORDER_STAFF, Permission.CHATBOT_SESSION_ANNOTATE)).toBe(false);
    expect(hasPermission(Role.SUPPLIER, Permission.CHATBOT_SESSION_ANNOTATE)).toBe(false);
    expect(hasPermission(Role.CUSTOMER, Permission.CHATBOT_SESSION_ANNOTATE)).toBe(false);

    // chatbot.session.moderate -> SUPER_ADMIN only
    expect(hasPermission(Role.SUPER_ADMIN, Permission.CHATBOT_SESSION_MODERATE)).toBe(true);
    expect(hasPermission(Role.CATALOG_AI_OPERATOR, Permission.CHATBOT_SESSION_MODERATE)).toBe(false);
    expect(hasPermission(Role.WAREHOUSE_MANAGER, Permission.CHATBOT_SESSION_MODERATE)).toBe(false);
    expect(hasPermission(Role.ORDER_STAFF, Permission.CHATBOT_SESSION_MODERATE)).toBe(false);
    expect(hasPermission(Role.SUPPLIER, Permission.CHATBOT_SESSION_MODERATE)).toBe(false);
    expect(hasPermission(Role.CUSTOMER, Permission.CHATBOT_SESSION_MODERATE)).toBe(false);

    // Layer-5 cost isolation unchanged
    expect(canReadCostPrice(Role.SUPER_ADMIN)).toBe(true);
    expect(canReadCostPrice(Role.WAREHOUSE_MANAGER)).toBe(true);
    expect(canReadCostPrice(Role.CATALOG_AI_OPERATOR)).toBe(false);
    expect(canReadCostPrice(Role.ORDER_STAFF)).toBe(false);
    expect(canReadCostPrice(Role.SUPPLIER)).toBe(false);
    expect(canReadCostPrice(Role.CUSTOMER)).toBe(false);
    expect(LAYER5_RESTRICTED_FIELD_KEYS.length).toBeGreaterThan(50);
    expect(isLayer5RestrictedFieldKey('weightedAvgCostVnd')).toBe(true);
  });

  it('validates all Stage 9A enums, DTO schemas, and composite detail/analytics payloads', () => {
    for (const v of Object.values(ChatChannel)) expect(ChatChannelSchema.parse(v)).toBe(v);
    for (const v of Object.values(ChatSessionStatus))
      expect(ChatSessionStatusSchema.parse(v)).toBe(v);
    for (const v of Object.values(ChatSenderType)) expect(ChatSenderTypeSchema.parse(v)).toBe(v);
    for (const v of Object.values(ChatRagStatus)) expect(ChatRagStatusSchema.parse(v)).toBe(v);
    for (const v of Object.values(ChatToolTraceStatus))
      expect(ChatToolTraceStatusSchema.parse(v)).toBe(v);
    for (const v of Object.values(ChatHitlStatus)) expect(ChatHitlStatusSchema.parse(v)).toBe(v);
    for (const v of Object.values(ChatHandoverEventType))
      expect(ChatHandoverEventTypeSchema.parse(v)).toBe(v);
    for (const v of Object.values(ChatFeedbackSource))
      expect(ChatFeedbackSourceSchema.parse(v)).toBe(v);
    for (const v of Object.values(ChatFeedbackRating))
      expect(ChatFeedbackRatingSchema.parse(v)).toBe(v);
    for (const v of Object.values(ChatQualityLabel))
      expect(ChatQualityLabelSchema.parse(v)).toBe(v);
    for (const v of Object.values(ChatPiiType)) expect(ChatPiiTypeSchema.parse(v)).toBe(v);

    const citation = ChatRagCitationDtoSchema.parse({
      sourceId: 'rag_doc_01_sizing',
      title: 'Chính sách đổi size TryVibe',
      snippet: 'Hỗ trợ đổi size miễn phí trong 7–14 ngày.',
      score: 0.032,
      rrfScore: 0.032,
      cosineSimilarity: 0.87,
    });
    expect(citation.sourceId).toBe('rag_doc_01_sizing');

    const session = ChatSessionDtoSchema.parse({
      id: 'sess-001',
      sessionCode: 'CHT-20261201-0001',
      channel: ChatChannel.STOREFRONT,
      status: ChatSessionStatus.ESCALATED_TO_HUMAN,
      userId: 'usr-cust-01',
      guestSessionId: null,
      actorRole: Role.CUSTOMER,
      title: 'Tư vấn áo sơ mi Oxford đi làm',
      primaryIntent: 'SIZING_AND_STYLING',
      modelName: 'atelier-copilot:v1',
      aiMuted: false,
      escalationReason: 'Khách yêu cầu gặp tư vấn viên',
      minConfidence: 0.58,
      ragHitCount: 3,
      ragMissCount: 1,
      csatUpCount: 2,
      csatDownCount: 0,
      attributedTryonJobId: 'tryon-job-01',
      attributedOrderCode: 'ORD-2026-0001',
      lastMessageAt: '2026-12-01T18:00:00.000Z',
      createdAt: '2026-12-01T17:50:00.000Z',
      updatedAt: '2026-12-01T18:00:00.000Z',
    });
    expect(session.status).toBe('ESCALATED_TO_HUMAN');

    const message = ChatMessageDtoSchema.parse({
      id: 'msg-001',
      sessionId: session.id,
      seqNo: 1,
      senderType: ChatSenderType.AI_ASSISTANT,
      contentRedacted: 'Chào chị, em đã che thông tin [REDACTED_CCCD] để bảo mật.',
      piiMaskedTypes: [ChatPiiType.CCCD],
      intentDetected: 'SIZING_AND_STYLING',
      confidenceScore: 0.89,
      ragCitations: [citation],
      ragStatus: ChatRagStatus.HIT,
      productCards: [{ productId: 'prod-1', name: 'Áo Sơ Mi Nam Oxford' }],
      actionCards: [],
      modelName: 'atelier-copilot:v1',
      latencyMs: 412,
      promptTokens: 320,
      completionTokens: 115,
      securityFlags: {
        promptInjectionDetected: false,
        blocked: false,
        matchedRules: [],
      },
      traceId: 'trace-001',
      createdAt: '2026-12-01T17:55:00.000Z',
    });
    expect(message.ragStatus).toBe('HIT');

    const trace = ChatToolTraceDtoSchema.parse({
      id: 'trc-001',
      sessionId: session.id,
      messageId: message.id,
      traceId: 'trace-001',
      toolName: 'validate_and_process_garment_image',
      argsRedacted: { productId: 'prod-1' },
      resultSummary: { isValid: true, qualityScore: 95 },
      status: ChatToolTraceStatus.SUCCESS,
      latencyMs: 145,
      hitlRequired: true,
      hitlStatus: ChatHitlStatus.PENDING,
      hitlTargetRef: 'garment-job-01',
      createdAt: '2026-12-01T17:55:00.000Z',
    });
    expect(trace.hitlStatus).toBe('PENDING');

    const handover = ChatHandoverEventDtoSchema.parse({
      id: 'ho-001',
      sessionId: session.id,
      eventType: ChatHandoverEventType.USER_REQUESTED,
      fromStatus: ChatSessionStatus.ACTIVE,
      toStatus: ChatSessionStatus.ESCALATED_TO_HUMAN,
      actorId: 'usr-cust-01',
      actorRole: Role.CUSTOMER,
      reason: 'Muốn gặp tư vấn viên về đổi size gấp',
      createdAt: '2026-12-01T18:00:00.000Z',
    });
    expect(handover.eventType).toBe('USER_REQUESTED');

    const annotation = ChatFeedbackAnnotationDtoSchema.parse({
      id: 'ann-001',
      sessionId: session.id,
      messageId: message.id,
      source: ChatFeedbackSource.QA_ANNOTATION,
      rating: ChatFeedbackRating.DOWN,
      qualityLabel: ChatQualityLabel.THIEU_TRI_THUC_RAG,
      reviewerId: 'usr-cat-op-01',
      note: 'Thiếu thông tin chính sách bảo hành 365 ngày đường chỉ & khóa kéo',
      suggestedAnswer: 'TryVibe bảo hành miễn phí 365 ngày đường chỉ, nút áo và khóa kéo cho trang phục nam.',
      promotedRagDocId: 'rag_doc_promoted_01',
      createdAt: '2026-12-01T18:05:00.000Z',
    });
    expect(annotation.qualityLabel).toBe('THIEU_TRI_THUC_RAG');

    const detail = ChatSessionDetailDtoSchema.parse({
      session,
      messages: [message],
      toolTraces: [trace],
      handoverEvents: [handover],
      feedbackAnnotations: [annotation],
    });
    expect(detail.messages).toHaveLength(1);
    expect(detail.toolTraces).toHaveLength(1);

    const summary = ChatbotAnalyticsSummaryDtoSchema.parse({
      periodDays: 30,
      totalSessions: 120,
      activeSessions: 18,
      escalatedSessions: 4,
      agentHandlingSessions: 3,
      resolvedSessions: 94,
      flaggedAbuseSessions: 1,
      deflectionRatePct: 84.5,
      escalationRatePct: 15.5,
      chatToOrderCvrPct: 18.2,
      attributedOrdersCount: 22,
      attributedTryonJobsCount: 41,
      csatScorePct: 91.4,
      csatUpCount: 64,
      csatDownCount: 6,
      ragHitCount: 310,
      ragMissCount: 28,
      ragHitRatePct: 91.7,
      p50LatencyMs: 340,
      p95LatencyMs: 1280,
      securityBlockedCount: 5,
      byChannel: [
        {
          channel: ChatChannel.STOREFRONT,
          sessions: 95,
          escalated: 4,
          csatScorePct: 92.1,
        },
      ],
      topRagMissQueries: [
        {
          query: 'Chính sách may đo riêng theo số đo cá nhân',
          count: 7,
          sampleMessageId: 'msg-miss-1',
          sampleSessionId: 'sess-miss-1',
        },
      ],
      generatedAt: '2026-12-01T18:10:00.000Z',
    });
    expect(summary.deflectionRatePct).toBe(84.5);
  });

  it('validates all Stage 9A request & query schemas and rejects invalid payloads', () => {
    expect(
      CreateChatSessionSchema.parse({
        channel: ChatChannel.STOREFRONT,
        title: 'Phiên tư vấn mới',
        guestSessionId: 'guest-abc-123',
      }).channel,
    ).toBe('STOREFRONT');

    expect(
      SendChatSessionMessageSchema.parse({
        message: 'Mình cao 1m62 nặng 52kg mặc size nào?',
        bodyProfile: { heightCm: 162, weightKg: 52 },
      }).message,
    ).toContain('1m62');
    expect(() => SendChatSessionMessageSchema.parse({ message: '   ' })).toThrow();

    expect(ClaimGuestChatSessionsSchema.parse({ guestSessionId: 'guest-abc-123' }).guestSessionId).toBe(
      'guest-abc-123',
    );

    expect(
      SubmitChatSessionFeedbackSchema.parse({
        messageId: 'msg-001',
        rating: 'DOWN',
        reason: 'Thiếu thông tin sản phẩm/chính sách',
      }).rating,
    ).toBe('DOWN');
    expect(
      SubmitChatSessionFeedbackSchema.parse({
        traceId: 'trace-001',
        rating: 'UP',
      }).traceId,
    ).toBe('trace-001');
    expect(() => SubmitChatSessionFeedbackSchema.parse({ rating: 'UP' })).toThrow();

    expect(RequestChatHandoverSchema.parse({ reason: 'Cần hỗ trợ đổi size' }).reason).toBe(
      'Cần hỗ trợ đổi size',
    );

    expect(AdminChatReplySchema.parse({ content: 'Em chào chị, em hỗ trợ ngay ạ.' }).content).toBe(
      'Em chào chị, em hỗ trợ ngay ạ.',
    );
    expect(AdminChatReplySchema.parse({ message: 'Em hỗ trợ ngay ạ.' }).message).toBe(
      'Em hỗ trợ ngay ạ.',
    );
    expect(() => AdminChatReplySchema.parse({})).toThrow();

    expect(
      AdminFlagAbuseSchema.parse({ reason: 'Spam prompt injection nhiều lần' }).forceClose,
    ).toBe(true);
    expect(() => AdminFlagAbuseSchema.parse({ reason: 'no' })).toThrow();

    expect(
      AdminUnmaskPiiSchema.parse({ reason: 'Xác minh khiếu nại hoàn tiền đơn ORD-2026-0001' })
        .reason,
    ).toContain('ORD-2026-0001');
    expect(() => AdminUnmaskPiiSchema.parse({ reason: '123' })).toThrow();

    expect(
      AdminAnnotateMessageSchema.parse({
        qualityLabel: ChatQualityLabel.THIEU_TRI_THUC_RAG,
        suggestedAnswer: 'Bổ sung quy trình bảo hành 365 ngày khóa kéo áo khoác nam.',
      }).qualityLabel,
    ).toBe('THIEU_TRI_THUC_RAG');

    expect(
      PromoteMessageToRagSchema.parse({
        title: 'Chính sách bảo hành 365 ngày & đổi size 14 ngày TryVibe',
        content: 'TryVibe hỗ trợ đổi size trong 14 ngày toàn hệ thống và bảo hành 365 ngày đường may.',
        tags: ['chinh-sua', 'hau-mai'],
      }).category,
    ).toBe('FAQ_POLICY');

    const query = AdminChatbotSessionsQuerySchema.parse({
      channel: 'STOREFRONT',
      status: 'ESCALATED_TO_HUMAN',
      hasSecurityFlags: 'true',
      page: '2',
      pageSize: '25',
    });
    expect(query.hasSecurityFlags).toBe(true);
    expect(query.page).toBe(2);
    expect(query.pageSize).toBe(25);

    expect(
      GarmentHitlApproveSchema.parse({
        sessionId: 'sess-admin-1',
        traceId: 'trace-garment-1',
        jobId: 'garment-job-01',
      }).decision,
    ).toBe('APPROVED');

    expect(
      RecordChatHitlDecisionSchema.parse({
        sessionId: 'sess-admin-1',
        traceId: 'trace-garment-1',
        decision: 'APPROVED',
        hitlAuditLogId: 'audit-001',
      }).decision,
    ).toBe('APPROVED');
  });

  it('defines all 9 CHAT_SOCKET_EVENTS, room helpers, payload schemas & InternalChatRealtimeEventSchema', () => {
    expect(ALL_CHAT_SOCKET_EVENTS).toEqual([
      'chat:subscribe',
      'chat:message',
      'chat:typing',
      'chat:handover:requested',
      'chat:handover:taken',
      'chat:handover:released',
      'chat:session:closed',
      'chat:sla:warning',
      'chat:stream',
    ]);
    expect(ALL_CHAT_SOCKET_EVENTS).toHaveLength(9);
    expect(CHAT_ADMIN_QUEUE_ROOM).toBe('admin:chat-queue');
    expect(getChatSessionRoom('sess-001')).toBe('chat:sess-001');

    for (const evt of ALL_CHAT_SOCKET_EVENTS) {
      expect(ChatSocketEventNameSchema.parse(evt)).toBe(evt);
      expect(ChatSocketEventPayloadSchemas[evt]).toBeDefined();
    }

    expect(
      ChatSubscribePayloadSchema.parse({
        sessionId: 'sess-001',
        guestSessionId: 'guest-1',
      }).sessionId,
    ).toBe('sess-001');
    expect(ChatSubscribePayloadSchema.parse({ adminQueue: true }).adminQueue).toBe(true);
    expect(() => ChatSubscribePayloadSchema.parse({})).toThrow();

    expect(
      ChatMessageEventPayloadSchema.parse({
        sessionId: 'sess-001',
        channel: ChatChannel.STOREFRONT,
        status: ChatSessionStatus.AGENT_HANDLING,
        aiMuted: true,
        message: {
          id: 'msg-2',
          sessionId: 'sess-001',
          seqNo: 2,
          senderType: ChatSenderType.HUMAN_AGENT,
          senderId: 'usr-order-staff-1',
          contentRedacted: 'Em kiểm tra đơn giúp chị ngay nhé.',
          createdAt: '2026-12-01T18:01:00.000Z',
        },
        timestamp: '2026-12-01T18:01:00.000Z',
      }).aiMuted,
    ).toBe(true);

    expect(
      ChatTypingEventPayloadSchema.parse({
        sessionId: 'sess-001',
        senderType: ChatSenderType.HUMAN_AGENT,
        isTyping: true,
      }).isTyping,
    ).toBe(true);

    expect(
      ChatHandoverRequestedEventPayloadSchema.parse({
        sessionId: 'sess-001',
        eventType: ChatHandoverEventType.AUTO_LOW_CONFIDENCE,
        triggerConfidence: 0.48,
        timestamp: '2026-12-01T18:00:00.000Z',
      }).status,
    ).toBe('ESCALATED_TO_HUMAN');

    expect(
      ChatHandoverTakenEventPayloadSchema.parse({
        sessionId: 'sess-001',
        assignedAgentId: 'usr-order-staff-1',
        timestamp: '2026-12-01T18:00:10.000Z',
      }).aiMuted,
    ).toBe(true);

    expect(
      ChatHandoverReleasedEventPayloadSchema.parse({
        sessionId: 'sess-001',
        releasedBy: 'usr-order-staff-1',
        timestamp: '2026-12-01T18:10:00.000Z',
      }).aiMuted,
    ).toBe(false);

    expect(
      ChatSessionClosedEventPayloadSchema.parse({
        sessionId: 'sess-001',
        status: ChatSessionStatus.RESOLVED,
        closedBy: 'usr-order-staff-1',
        timestamp: '2026-12-01T18:12:00.000Z',
      }).status,
    ).toBe('RESOLVED');

    const internalEvent = InternalChatRealtimeEventSchema.parse({
      event: CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED,
      sessionId: 'sess-001',
      channel: ChatChannel.STOREFRONT,
      status: ChatSessionStatus.ESCALATED_TO_HUMAN,
      aiMuted: false,
      notifyAdminQueue: true,
      payload: { reason: 'Low confidence 0.42' },
      timestamp: '2026-12-01T18:00:00.000Z',
    });
    expect(internalEvent.event).toBe('chat:handover:requested');
    expect(internalEvent.notifyAdminQueue).toBe(true);
  });
});
