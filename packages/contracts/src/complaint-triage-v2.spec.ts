import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  ALL_CHAT_SESSION_STATUSES,
  ALL_CHAT_SOCKET_EVENTS,
  AbuseRestrictionLevel,
  AbuseRestrictionLevelSchema,
  AbuseStrikeSnapshotSchema,
  AdminChatbotSessionsQuerySchema,
  AdminChatbotSessionsSortBy,
  AdminChatbotSessionsSortBySchema,
  CHAT_SOCKET_EVENTS,
  ChatAgentChannelScope,
  ChatAgentChannelScopeSchema,
  ChatAgentPresenceStatus,
  ChatAgentPresenceStatusSchema,
  ChatAgentPresenceUpdateRequestSchema,
  ChatAgentRosterSummaryDtoSchema,
  ChatAgentWorkloadDtoSchema,
  ChatBroadcastEventNameSchema,
  ChatChannel,
  ChatCompensationActionType,
  ChatCompensationActionTypeSchema,
  ChatCompensationResultSchema,
  ChatComplaintCategory,
  ChatComplaintCategorySchema,
  ChatErpVerificationStatus,
  ChatErpVerificationStatusSchema,
  ChatHandoverEventType,
  ChatHandoverEventTypeSchema,
  ChatHandoverRequestedEventPayloadSchema,
  ChatHandoverSummaryCardSchema,
  ChatLifecycleSweepResultDtoSchema,
  ChatPriorityTier,
  ChatPriorityTierSchema,
  ChatReceiptAttachmentDtoSchema,
  ChatReceiptAttachmentSchema,
  ChatRecommendedResolutionSchema,
  ChatRiskLevel,
  ChatRiskLevelSchema,
  ChatSenderType,
  ChatSessionClosedEventPayloadSchema,
  ChatSessionDtoSchema,
  ChatSessionStatus,
  ChatSessionStatusSchema,
  ChatSessionSummarySchema,
  ChatSilentErpContextSchema,
  ChatSlaWarningEventPayloadSchema,
  ChatSocketEventNameSchema,
  ChatSocketEventPayloadSchemas,
  ChatbotAnalyticsSummaryDtoSchema,
  ClaimNextPrioritySessionReason,
  ClaimNextPrioritySessionReasonSchema,
  ClaimNextPrioritySessionRequestSchema,
  ClaimNextPrioritySessionResponseSchema,
  CustomerConfirmResolvedSchema,
  DEFAULT_AGENT_WIP_CAP,
  DEFAULT_MAX_RECEIPT_CLARIFICATION_TURNS,
  ErpReceiptCrossCheckMatchStatus,
  ErpReceiptCrossCheckMatchStatusSchema,
  ErpReceiptCrossCheckSchema,
  ExecuteCompensationResolutionRequestSchema,
  ExecuteCompensationResolutionResponseSchema,
  FollowUpReceiptReconciliationSchema,
  InternalChatRealtimeEventSchema,
  MAX_AGENT_WIP_CAP,
  ReceiptDocumentClass,
  ReceiptDocumentClassSchema,
  ReceiptForensicsVerdict,
  ReceiptForensicsVerdictSchema,
  ReceiptMissingRequiredField,
  ReceiptMissingRequiredFieldSchema,
  ReceiptOcrMode,
  ReceiptSemanticExtractionSchema,
  ReceiptVerificationOutcome,
  ReceiptVerificationOutcomeSchema,
  ReceiptVerificationSummarySchema,
  RequestChatHandoverSchema,
  SendChatSessionMessageSchema,
  type AbuseStrikeSnapshot,
  type ChatAgentPresenceUpdateRequest,
  type ChatAgentRosterSummaryDto,
  type ChatAgentWorkloadDto,
  type ChatBroadcastEventName,
  type ChatCompensationResult,
  type ChatHandoverSummaryCard,
  type ChatLifecycleSweepResultDto,
  type ChatReceiptAttachmentDto,
  type ChatRecommendedResolution,
  type ChatSessionDTO,
  type ClaimNextPrioritySessionRequest,
  type ClaimNextPrioritySessionResponse,
  type ErpReceiptCrossCheck,
  type ExtractedReceiptFields,
  type FollowUpReceiptReconciliation,
  type FollowUpReceiptReconciliationDTO,
  type FollowUpReceiptReconciliationDto,
  type ReceiptSemanticExtraction,
  type ReceiptVerificationSummary,
  type ReceiptVerificationSummaryDTO,
  type ReceiptVerificationSummaryDto,
} from './index';

describe('@atelier/contracts — SafeCSKH v2 AI Complaint Triage & Compensation Contracts', () => {
  it('extends ChatSessionStatus, ChatHandoverEventType, and ReceiptForensicsVerdict while preserving all legacy values', () => {
    expect(Object.values(ChatSessionStatus)).toEqual([
      'ACTIVE',
      'WAITING_EVIDENCE',
      'ESCALATED_TO_HUMAN',
      'AGENT_HANDLING',
      'AUTO_RESOLVED',
      'RESOLVED',
      'FLAGGED_ABUSE',
      'ARCHIVED',
    ]);
    expect(ALL_CHAT_SESSION_STATUSES).toHaveLength(8);
    for (const status of ALL_CHAT_SESSION_STATUSES) {
      expect(ChatSessionStatusSchema.parse(status)).toBe(status);
    }

    const expectedHandoverEvents = [
      'USER_REQUESTED',
      'AUTO_LOW_CONFIDENCE',
      'AUTO_FRUSTRATION_RMA',
      'AUTO_MAX_TURNS_UNRESOLVED',
      'AUTO_HIGH_VALUE_ORDER',
      'AUTO_ERP_DISCREPANCY_CONFIRMED',
      'AUTO_RESOLVED_BY_AI',
      'EVIDENCE_REQUESTED',
      'COMPENSATION_EXECUTED',
      'AGENT_CLAIMED',
      'AGENT_TRANSFERRED',
      'RELEASED_TO_AI',
      'SESSION_RESOLVED',
      'FORCE_CLOSED',
      'AUTO_ASSIGNED_ROUND_ROBIN',
      'EVIDENCE_REMINDER_SENT',
      'AUTO_CLOSED_INACTIVE',
      'SLA_WARNING_TRIGGERED',
      'ABUSE_SESSION_LOCKED',
      'AUTO_ASSIGNED_DIRECT_PUSH',
      'AUTO_REASSIGNED_SLA_TIMEOUT',
    ];
    expect(Object.values(ChatHandoverEventType)).toEqual(expectedHandoverEvents);
    for (const eventType of expectedHandoverEvents) {
      expect(ChatHandoverEventTypeSchema.parse(eventType)).toBe(eventType);
    }

    expect(Object.values(ReceiptForensicsVerdict)).toEqual([
      'CLEAN',
      'DUPLICATE_RECEIPT',
      'EXIF_SUSPICIOUS',
      'AMOUNT_MISMATCH',
      'UNVERIFIED_OFFLINE',
      'IMAGE_QUALITY_POOR',
      'NON_RECEIPT_IMAGE',
      'AMBIGUOUS_RECEIPT',
      'VERIFIED_RECEIPT_MATCH',
      'FORGED_OR_REUSED_RECEIPT',
      'SENSITIVE_ID_REDACTED',
    ]);
    for (const verdict of Object.values(ReceiptForensicsVerdict)) {
      expect(ReceiptForensicsVerdictSchema.parse(verdict)).toBe(verdict);
      expect(z.nativeEnum(ReceiptForensicsVerdict).parse(verdict)).toBe(verdict);
    }
    expect(() => ReceiptForensicsVerdictSchema.parse('INVALID_VERDICT')).toThrow();
  });

  it('validates all new SafeCSKH v2 enums and supports z.nativeEnum compatibility', () => {
    expect(Object.values(ChatPriorityTier)).toEqual(['URGENT', 'HIGH', 'MEDIUM', 'LOW']);
    for (const tier of Object.values(ChatPriorityTier)) {
      expect(ChatPriorityTierSchema.parse(tier)).toBe(tier);
    }

    expect(Object.values(ChatErpVerificationStatus)).toEqual([
      'MATCHED_OK',
      'PAID_BUT_CANCELLED',
      'AMOUNT_MISMATCH',
      'UNVERIFIED',
    ]);
    for (const st of Object.values(ChatErpVerificationStatus)) {
      expect(ChatErpVerificationStatusSchema.parse(st)).toBe(st);
    }

    expect(Object.values(ChatComplaintCategory)).toEqual([
      'PAID_BUT_CANCELLED',
      'PAYMENT_DISPUTE',
      'DAMAGE_RMA',
      'SHIPPING_DELAY',
      'SIZE_EXCHANGE',
      'GENERAL',
    ]);
    for (const cat of Object.values(ChatComplaintCategory)) {
      expect(ChatComplaintCategorySchema.parse(cat)).toBe(cat);
    }

    expect(Object.values(ChatCompensationActionType)).toEqual([
      'RESTORE_ORDER_AND_VOUCHER',
      'REFUND_LATE_PAYMENT_AND_VOUCHER',
      'VOUCHER_ONLY',
      'MANUAL_REVIEW',
    ]);
    for (const action of Object.values(ChatCompensationActionType)) {
      expect(ChatCompensationActionTypeSchema.parse(action)).toBe(action);
      expect(z.nativeEnum(ChatCompensationActionType).parse(action)).toBe(action);
    }

    expect(Object.values(ChatRiskLevel)).toEqual(['LOW', 'MEDIUM', 'HIGH']);
    for (const r of Object.values(ChatRiskLevel)) {
      expect(ChatRiskLevelSchema.parse(r)).toBe(r);
    }

    expect(Object.values(AdminChatbotSessionsSortBy)).toEqual([
      'priority_sla_fifo',
      'newest',
      'oldest',
    ]);
    for (const s of Object.values(AdminChatbotSessionsSortBy)) {
      expect(AdminChatbotSessionsSortBySchema.parse(s)).toBe(s);
    }
  });

  it('validates recommended resolution, compensation result, execution request/response, and customer confirm schemas', () => {
    const recommended: ChatRecommendedResolution = ChatRecommendedResolutionSchema.parse({
      actionType: ChatCompensationActionType.RESTORE_ORDER_AND_VOUCHER,
      label: 'Khôi phục đơn + Tặng voucher 50.000đ',
      reason: 'ERP xác nhận giao dịch SePay thành công nhưng đơn đã bị hủy tự động',
      orderCode: 'ORD-2026-0912',
      voucherAmountVnd: 50_000,
      minOrderVnd: 300_000,
      requiresStepUpMfa: false,
    });
    expect(recommended.actionType).toBe('RESTORE_ORDER_AND_VOUCHER');
    expect(() =>
      ChatRecommendedResolutionSchema.parse({
        actionType: 'UNKNOWN_ACTION',
        label: 'Invalid',
        reason: 'Invalid',
      }),
    ).toThrow();
    expect(() =>
      ChatRecommendedResolutionSchema.parse({
        actionType: ChatCompensationActionType.VOUCHER_ONLY,
        label: 'Negative voucher',
        reason: 'Invalid',
        voucherAmountVnd: -1000,
      }),
    ).toThrow();

    const defaultComp = ChatCompensationResultSchema.parse({
      actionType: ChatCompensationActionType.MANUAL_REVIEW,
      executedBy: 'usr-agent-01',
      executedAt: '2026-12-18T08:00:00.000Z',
    });
    expect(defaultComp.voucherAmountVnd).toBe(0);
    expect(defaultComp.minOrderVnd).toBe(0);

    const compResult: ChatCompensationResult = ChatCompensationResultSchema.parse({
      actionType: ChatCompensationActionType.RESTORE_ORDER_AND_VOUCHER,
      orderCode: 'ORD-2026-0912',
      orderActionSummary: 'Đã khôi phục đơn sang PAID_CONFIRMED',
      voucherCode: 'APOLOGY-50K-ABCD',
      voucherAmountVnd: 50_000,
      minOrderVnd: 300_000,
      voucherExpiresAt: '2027-01-18T08:00:00.000Z',
      executedBy: 'usr-agent-01',
      executedAt: '2026-12-18T08:00:00.000Z',
      idempotencyKey: 'comp:sess-v2-01:restore',
    });
    expect(compResult.voucherCode).toBe('APOLOGY-50K-ABCD');

    const reqDefaults = ExecuteCompensationResolutionRequestSchema.parse({
      actionType: ChatCompensationActionType.VOUCHER_ONLY,
    });
    expect(reqDefaults.voucherAmountVnd).toBe(50_000);
    expect(reqDefaults.minOrderVnd).toBe(300_000);

    const reqCustom = ExecuteCompensationResolutionRequestSchema.parse({
      actionType: ChatCompensationActionType.REFUND_LATE_PAYMENT_AND_VOUCHER,
      orderCode: '  ORD-2026-0912  ',
      voucherAmountVnd: 100_000,
      minOrderVnd: 500_000,
      note: 'Hoàn tiền trễ SePay và gửi mã xin lỗi khách VIP',
    });
    expect(reqCustom.orderCode).toBe('ORD-2026-0912');

    expect(() =>
      ExecuteCompensationResolutionRequestSchema.parse({
        actionType: ChatCompensationActionType.VOUCHER_ONLY,
        voucherAmountVnd: 600_000,
      }),
    ).toThrow();
    expect(() =>
      ExecuteCompensationResolutionRequestSchema.parse({
        actionType: ChatCompensationActionType.VOUCHER_ONLY,
        orderCode: 'AB',
      }),
    ).toThrow();
    expect(() =>
      ExecuteCompensationResolutionRequestSchema.parse({
        actionType: ChatCompensationActionType.VOUCHER_ONLY,
        minOrderVnd: 5_000_001,
      }),
    ).toThrow();

    const session = ChatSessionDtoSchema.parse({
      id: 'sess-v2-01',
      sessionCode: 'CHT-20261218-0001',
      channel: ChatChannel.STOREFRONT,
      status: ChatSessionStatus.RESOLVED,
      priorityTier: ChatPriorityTier.URGENT,
      priorityScore: 95,
      slaDueAt: '2026-12-18T08:15:00.000Z',
      escalatedAt: '2026-12-18T07:55:00.000Z',
      firstAgentReplyAt: '2026-12-18T07:58:00.000Z',
      slaBreached: false,
      consecutiveUnresolvedTurns: 2,
      orderTotalVnd: 2_850_000,
      complaintCategory: ChatComplaintCategory.PAID_BUT_CANCELLED,
      compensationResult: compResult,
      evidenceRequestedAt: '2026-12-18T07:52:00.000Z',
      createdAt: '2026-12-18T07:50:00.000Z',
      updatedAt: '2026-12-18T08:00:00.000Z',
    });

    const response = ExecuteCompensationResolutionResponseSchema.parse({
      session,
      compensationResult: compResult,
      systemMessage: {
        id: 'msg-sys-comp-1',
        sessionId: session.id,
        seqNo: 8,
        senderType: ChatSenderType.SYSTEM,
        contentRedacted: 'Hệ thống đã hoàn tất khôi phục đơn và tặng mã APOLOGY-50K-ABCD.',
        createdAt: '2026-12-18T08:00:00.000Z',
      },
    });
    expect(response.session.compensationResult?.voucherCode).toBe('APOLOGY-50K-ABCD');
    expect(response.systemMessage.senderType).toBe('SYSTEM');

    expect(CustomerConfirmResolvedSchema.parse({})).toEqual({});
    expect(
      CustomerConfirmResolvedSchema.parse({
        satisfied: true,
        note: 'Cảm ơn shop hỗ trợ rất nhanh!',
        guestSessionId: 'guest-xyz-01',
      }),
    ).toEqual({
      satisfied: true,
      note: 'Cảm ơn shop hỗ trợ rất nhanh!',
      guestSessionId: 'guest-xyz-01',
    });
    expect(() =>
      CustomerConfirmResolvedSchema.parse({
        note: 'x'.repeat(501),
      }),
    ).toThrow();
  });

  it('keeps ChatHandoverSummaryCardSchema, ChatSessionDtoSchema, and Analytics 100% backward-compatible while supporting v2 fields', () => {
    const legacyCard: ChatHandoverSummaryCard = ChatHandoverSummaryCardSchema.parse({
      orderCode: 'ORD-2026-0042',
      orderStatus: 'CANCELLED',
      paymentStatus: 'PAID',
      issueCategory: 'PAYMENT_DISPUTE',
      riskLevel: 'HIGH',
      draftAgentReply: 'Em kiểm tra đơn cho chị ngay ạ.',
      generatedAt: '2026-12-18T08:00:00.000Z',
    });
    expect(legacyCard.erpVerificationStatus).toBeUndefined();
    expect(legacyCard.piiProtected).toBeUndefined();
    expect(legacyCard.recommendedResolution).toBeUndefined();
    expect(legacyCard.orderTotalVnd).toBeUndefined();

    const v2Card = ChatHandoverSummaryCardSchema.parse({
      ...legacyCard,
      erpVerificationStatus: ChatErpVerificationStatus.PAID_BUT_CANCELLED,
      piiProtected: true,
      orderTotalVnd: 2_850_000,
      recommendedResolution: {
        actionType: ChatCompensationActionType.RESTORE_ORDER_AND_VOUCHER,
        label: 'Khôi phục đơn + Voucher 50k',
        reason: 'ERP khớp giao dịch đã thanh toán nhưng đơn ở trạng thái CANCELLED',
        orderCode: 'ORD-2026-0042',
        voucherAmountVnd: 50_000,
        minOrderVnd: 300_000,
      },
    });
    expect(v2Card.erpVerificationStatus).toBe('PAID_BUT_CANCELLED');
    expect(v2Card.piiProtected).toBe(true);
    expect(v2Card.orderTotalVnd).toBe(2_850_000);
    expect(v2Card.recommendedResolution?.actionType).toBe('RESTORE_ORDER_AND_VOUCHER');

    const legacySession: ChatSessionDTO = ChatSessionDtoSchema.parse({
      id: 'sess-legacy-1',
      sessionCode: 'CHT-20261217-0001',
      channel: ChatChannel.STOREFRONT,
      status: ChatSessionStatus.ACTIVE,
      createdAt: '2026-12-17T08:00:00.000Z',
      updatedAt: '2026-12-17T08:00:00.000Z',
    });
    expect(legacySession.priorityTier).toBeUndefined();
    expect(legacySession.slaBreached).toBeUndefined();

    const v2Session = ChatSessionSummarySchema.parse({
      ...legacySession,
      status: ChatSessionStatus.WAITING_EVIDENCE,
      priorityTier: ChatPriorityTier.HIGH,
      priorityScore: 78.5,
      slaDueAt: '2026-12-18T08:30:00.000Z',
      escalatedAt: null,
      firstAgentReplyAt: null,
      slaBreached: false,
      consecutiveUnresolvedTurns: 1,
      orderTotalVnd: 1_950_000,
      complaintCategory: ChatComplaintCategory.DAMAGE_RMA,
      compensationResult: null,
      evidenceRequestedAt: '2026-12-18T08:05:00.000Z',
      handoverSummary: v2Card,
    });
    expect(v2Session.status).toBe('WAITING_EVIDENCE');
    expect(v2Session.priorityTier).toBe('HIGH');
    expect(v2Session.priorityScore).toBe(78.5);
    expect(v2Session.complaintCategory).toBe('DAMAGE_RMA');

    const analytics = ChatbotAnalyticsSummaryDtoSchema.parse({
      periodDays: 7,
      totalSessions: 50,
      activeSessions: 5,
      escalatedSessions: 3,
      agentHandlingSessions: 2,
      resolvedSessions: 30,
      waitingEvidenceSessions: 4,
      autoResolvedSessions: 6,
      slaBreachedSessions: 1,
      deflectionRatePct: 80,
      escalationRatePct: 10,
      chatToOrderCvrPct: 15,
      csatScorePct: 92,
      p50LatencyMs: 250,
      p95LatencyMs: 900,
      generatedAt: '2026-12-18T08:10:00.000Z',
    });
    expect(analytics.waitingEvidenceSessions).toBe(4);
    expect(analytics.autoResolvedSessions).toBe(6);
    expect(analytics.slaBreachedSessions).toBe(1);
  });

  it('validates extended AdminChatbotSessionsQuerySchema, RequestChatHandoverSchema, SendChatSessionMessageSchema, attachments & realtime events', () => {
    const adminQuery = AdminChatbotSessionsQuerySchema.parse({
      status: ChatSessionStatus.WAITING_EVIDENCE,
      riskLevel: 'HIGH',
      priorityTier: 'URGENT',
      issueCategory: 'PAID_BUT_CANCELLED',
      slaBreached: 'true',
      unassignedOnly: '1',
      sortBy: 'priority_sla_fifo',
      page: '1',
      pageSize: '20',
    });
    expect(adminQuery.riskLevel).toBe('HIGH');
    expect(adminQuery.priorityTier).toBe('URGENT');
    expect(adminQuery.issueCategory).toBe('PAID_BUT_CANCELLED');
    expect(adminQuery.slaBreached).toBe(true);
    expect(adminQuery.unassignedOnly).toBe(true);
    expect(adminQuery.sortBy).toBe('priority_sla_fifo');

    const adminQueryFalse = AdminChatbotSessionsQuerySchema.parse({
      slaBreached: 'false',
      unassignedOnly: false,
      issueCategory: 'GENERAL_CSKH',
      sortBy: 'newest',
    });
    expect(adminQueryFalse.slaBreached).toBe(false);
    expect(adminQueryFalse.unassignedOnly).toBe(false);
    expect(adminQueryFalse.issueCategory).toBe('GENERAL_CSKH');

    expect(() =>
      AdminChatbotSessionsQuerySchema.parse({
        sortBy: 'random_sort',
      }),
    ).toThrow();
    expect(() =>
      AdminChatbotSessionsQuerySchema.parse({
        slaBreached: 'maybe',
      }),
    ).toThrow();

    const erpCtx = ChatSilentErpContextSchema.parse({
      orderCode: 'ORD-2026-0912',
      orderStatus: 'CANCELLED',
      paymentStatus: 'PAID',
      orderTotalVnd: 2_850_000,
      paidAmountVnd: 2_850_000,
      discrepancyVnd: 0,
      isLatePaymentNeedsRefund: false,
      sepaySyncedNow: true,
      erpVerificationStatus: ChatErpVerificationStatus.PAID_BUT_CANCELLED,
      verifiedBy: 'AUTHENTICATED_USER',
      extraCarrierNote: 'passthrough-preserved',
    });
    expect((erpCtx as Record<string, unknown>).extraCarrierNote).toBe('passthrough-preserved');

    const handoverReq = RequestChatHandoverSchema.parse({
      reason: 'Đã chuyển khoản nhưng đơn báo hủy',
      complaintCategory: ChatComplaintCategory.PAID_BUT_CANCELLED,
      orderCode: 'ORD-2026-0912',
      orderStatus: 'CANCELLED',
      paymentStatus: 'PAID',
      orderTotalVnd: 2_850_000,
      erpVerificationStatus: ChatErpVerificationStatus.PAID_BUT_CANCELLED,
      erpContext: erpCtx,
    });
    expect(handoverReq.complaintCategory).toBe('PAID_BUT_CANCELLED');
    expect(handoverReq.orderTotalVnd).toBe(2_850_000);

    // Backward compatibility: minimal handover request still works
    expect(RequestChatHandoverSchema.parse({}).reason).toBeUndefined();

    const sendMsgReq = SendChatSessionMessageSchema.parse({
      message: 'Đơn ORD-2026-0912 của mình đã thanh toán nhưng bị hủy rồi!',
      complaintCategory: ChatComplaintCategory.PAID_BUT_CANCELLED,
      orderCode: 'ORD-2026-0912',
      orderStatus: 'CANCELLED',
      paymentStatus: 'PAID',
      orderTotalVnd: 2_850_000,
      erpVerificationStatus: ChatErpVerificationStatus.PAID_BUT_CANCELLED,
      erpContext: erpCtx,
    });
    expect(sendMsgReq.orderCode).toBe('ORD-2026-0912');
    expect(sendMsgReq.erpVerificationStatus).toBe('PAID_BUT_CANCELLED');

    const poorQualityAtt = ChatReceiptAttachmentSchema.parse({
      id: 'att-blur-01',
      sessionId: 'sess-v2-01',
      messageId: 'msg-blur-01',
      attachmentType: 'BANK_RECEIPT',
      orderCode: 'ORD-2026-0912',
      mimeType: 'image/png',
      byteSize: 42_000,
      imageUrl: 'http://127.0.0.1:9000/atelier-public/raw/payment-advice/att-blur-01/slip.png',
      phashHex: '0000000000000000',
      duplicateOfAttachmentId: null,
      phashHammingDistance: null,
      exifSuspicious: false,
      exifFlags: ['Ảnh mờ (Laplacian < 18.0), vui lòng chụp lại rõ nét hơn'],
      ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
      ocrExtracted: {
        detectedAmountVnd: null,
        detectedOrderCode: null,
        detectedBankName: null,
        detectedTxRef: null,
      },
      expectedAmountVnd: 2_850_000,
      amountDiscrepancyVnd: null,
      forensicsVerdict: ReceiptForensicsVerdict.IMAGE_QUALITY_POOR,
      qualityIssue: 'BLURRY',
      qualityScore: 9.4,
      createdAt: '2026-12-18T08:02:00.000Z',
    });
    expect(poorQualityAtt.forensicsVerdict).toBe('IMAGE_QUALITY_POOR');
    expect(poorQualityAtt.qualityIssue).toBe('BLURRY');

    const closedAuto = ChatSessionClosedEventPayloadSchema.parse({
      sessionId: 'sess-v2-02',
      status: ChatSessionStatus.AUTO_RESOLVED,
      closedBy: 'AI_TRIAGE',
      reason: 'Khách xác nhận đã được giải đáp',
      timestamp: '2026-12-18T08:05:00.000Z',
    });
    expect(closedAuto.status).toBe('AUTO_RESOLVED');

    const handoverEvent = ChatHandoverRequestedEventPayloadSchema.parse({
      sessionId: 'sess-v2-01',
      eventType: ChatHandoverEventType.AUTO_ERP_DISCREPANCY_CONFIRMED,
      priorityTier: ChatPriorityTier.URGENT,
      priorityScore: 96,
      slaDueAt: '2026-12-18T08:15:00.000Z',
      complaintCategory: ChatComplaintCategory.PAID_BUT_CANCELLED,
      timestamp: '2026-12-18T08:00:00.000Z',
    });
    expect(handoverEvent.eventType).toBe('AUTO_ERP_DISCREPANCY_CONFIRMED');
    expect(handoverEvent.priorityTier).toBe('URGENT');
  });

  it('supports P2.7 realtime SLA warning events and 4 new ChatHandoverEventType values', () => {
    expect(CHAT_SOCKET_EVENTS.SLA_WARNING).toBe('chat:sla:warning');
    expect(ALL_CHAT_SOCKET_EVENTS).toContain(CHAT_SOCKET_EVENTS.SLA_WARNING);
    expect(ALL_CHAT_SOCKET_EVENTS).toHaveLength(9);
    expect(ChatSocketEventNameSchema.parse(CHAT_SOCKET_EVENTS.SLA_WARNING)).toBe('chat:sla:warning');

    const broadcastEvent: ChatBroadcastEventName = ChatBroadcastEventNameSchema.parse(
      CHAT_SOCKET_EVENTS.SLA_WARNING,
    );
    expect(broadcastEvent).toBe('chat:sla:warning');
    expect(ChatSocketEventPayloadSchemas[CHAT_SOCKET_EVENTS.SLA_WARNING]).toBe(
      ChatSlaWarningEventPayloadSchema,
    );

    const slaPayload = ChatSlaWarningEventPayloadSchema.parse({
      sessionId: 'sess-p27-01',
      sessionCode: 'CHT-20261218-0099',
      channel: ChatChannel.STOREFRONT,
      status: ChatSessionStatus.ESCALATED_TO_HUMAN,
      priorityTier: ChatPriorityTier.URGENT,
      priorityScore: 98,
      slaDueAt: '2026-12-18T09:15:00.000Z',
      slaWarningSentAt: '2026-12-18T09:12:00.000Z',
      remainingSeconds: 180,
      assignedAgentId: 'usr-cskh-01',
      assignedAgentName: 'Nguyễn Minh Anh',
      reason: 'SLA sắp quá hạn (< 20% thời gian còn lại)',
      timestamp: '2026-12-18T09:12:00.000Z',
    });
    expect(slaPayload.remainingSeconds).toBe(180);

    const internalSlaEvent = InternalChatRealtimeEventSchema.parse({
      event: CHAT_SOCKET_EVENTS.SLA_WARNING,
      sessionId: 'sess-p27-01',
      channel: ChatChannel.STOREFRONT,
      status: ChatSessionStatus.ESCALATED_TO_HUMAN,
      notifyAdminQueue: true,
      payload: {
        slaDueAt: '2026-12-18T09:15:00.000Z',
        remainingSeconds: 180,
      },
      timestamp: '2026-12-18T09:12:00.000Z',
    });
    expect(internalSlaEvent.event).toBe('chat:sla:warning');
    expect(internalSlaEvent.notifyAdminQueue).toBe(true);

    const p27HandoverEvents = [
      ChatHandoverEventType.AUTO_ASSIGNED_ROUND_ROBIN,
      ChatHandoverEventType.EVIDENCE_REMINDER_SENT,
      ChatHandoverEventType.AUTO_CLOSED_INACTIVE,
      ChatHandoverEventType.SLA_WARNING_TRIGGERED,
    ];
    for (const evt of p27HandoverEvents) {
      expect(ChatHandoverEventTypeSchema.parse(evt)).toBe(evt);
    }
  });

  it('validates P2.7 agent presence, WIP cap bounds (1..20), roster summary, and claim-next contracts', () => {
    expect(DEFAULT_AGENT_WIP_CAP).toBe(5);
    expect(MAX_AGENT_WIP_CAP).toBe(20);

    expect(Object.values(ChatAgentPresenceStatus)).toEqual(['ONLINE', 'AWAY', 'OFFLINE']);
    for (const status of Object.values(ChatAgentPresenceStatus)) {
      expect(ChatAgentPresenceStatusSchema.parse(status)).toBe(status);
      expect(z.nativeEnum(ChatAgentPresenceStatus).parse(status)).toBe(status);
    }
    expect(() => ChatAgentPresenceStatusSchema.parse('BUSY')).toThrow();

    expect(Object.values(ChatAgentChannelScope)).toEqual(['STOREFRONT_ONLY', 'ALL_CHANNELS']);
    for (const scope of Object.values(ChatAgentChannelScope)) {
      expect(ChatAgentChannelScopeSchema.parse(scope)).toBe(scope);
    }

    expect(Object.values(ClaimNextPrioritySessionReason)).toEqual([
      'CLAIMED',
      'QUEUE_EMPTY',
      'WIP_CAP_REACHED',
    ]);
    for (const reason of Object.values(ClaimNextPrioritySessionReason)) {
      expect(ClaimNextPrioritySessionReasonSchema.parse(reason)).toBe(reason);
    }

    // Defaults on ChatAgentWorkloadDtoSchema
    const defaultWorkload: ChatAgentWorkloadDto = ChatAgentWorkloadDtoSchema.parse({
      agentId: 'usr-agent-01',
      agentName: 'Trần Thu Hà',
      status: ChatAgentPresenceStatus.ONLINE,
    });
    expect(defaultWorkload.activeWipCount).toBe(0);
    expect(defaultWorkload.wipCap).toBe(DEFAULT_AGENT_WIP_CAP);
    expect(defaultWorkload.availableSlots).toBe(0);
    expect(defaultWorkload.channelScope).toBe('STOREFRONT_ONLY');

    // Full payload with upper bound wipCap = 20 and lower bound wipCap = 1
    const fullWorkload = ChatAgentWorkloadDtoSchema.parse({
      agentId: 'usr-agent-02',
      agentName: 'Lê Hoàng Nam',
      agentEmail: 'nam.le@tryvibe.vn',
      role: 'ORDER_STAFF',
      status: ChatAgentPresenceStatus.ONLINE,
      activeWipCount: 3,
      wipCap: MAX_AGENT_WIP_CAP,
      availableSlots: 17,
      channelScope: 'ALL_CHANNELS',
      lastAssignedAt: '2026-12-18T08:40:00.000Z',
      lastHeartbeatAt: '2026-12-18T08:41:00.000Z',
    });
    expect(fullWorkload.wipCap).toBe(20);
    expect(fullWorkload.channelScope).toBe('ALL_CHANNELS');

    expect(
      ChatAgentWorkloadDtoSchema.parse({
        agentId: 'usr-agent-min',
        agentName: 'Agent Min',
        status: ChatAgentPresenceStatus.AWAY,
        wipCap: 1,
      }).wipCap,
    ).toBe(1);

    // Reject out-of-bounds wipCap / negative counts / invalid channelScope
    expect(() =>
      ChatAgentWorkloadDtoSchema.parse({
        agentId: 'usr-agent-01',
        agentName: 'Agent',
        status: ChatAgentPresenceStatus.ONLINE,
        wipCap: 0,
      }),
    ).toThrow();
    expect(() =>
      ChatAgentWorkloadDtoSchema.parse({
        agentId: 'usr-agent-01',
        agentName: 'Agent',
        status: ChatAgentPresenceStatus.ONLINE,
        wipCap: 21,
      }),
    ).toThrow();
    expect(() =>
      ChatAgentWorkloadDtoSchema.parse({
        agentId: 'usr-agent-01',
        agentName: 'Agent',
        status: ChatAgentPresenceStatus.ONLINE,
        wipCap: 4.5,
      }),
    ).toThrow();
    expect(() =>
      ChatAgentWorkloadDtoSchema.parse({
        agentId: 'usr-agent-01',
        agentName: 'Agent',
        status: ChatAgentPresenceStatus.ONLINE,
        activeWipCount: -1,
      }),
    ).toThrow();
    expect(() =>
      ChatAgentWorkloadDtoSchema.parse({
        agentId: 'usr-agent-01',
        agentName: 'Agent',
        status: ChatAgentPresenceStatus.ONLINE,
        channelScope: 'PARTNER_ONLY',
      }),
    ).toThrow();

    // Presence update request validation & bounds
    const presenceMin: ChatAgentPresenceUpdateRequest = ChatAgentPresenceUpdateRequestSchema.parse({
      status: ChatAgentPresenceStatus.ONLINE,
    });
    expect(presenceMin).toEqual({ status: 'ONLINE' });

    const presenceFull = ChatAgentPresenceUpdateRequestSchema.parse({
      status: ChatAgentPresenceStatus.AWAY,
      wipCap: 8,
      agentName: '  Nguyễn Minh Anh  ',
    });
    expect(presenceFull).toEqual({
      status: 'AWAY',
      wipCap: 8,
      agentName: 'Nguyễn Minh Anh',
    });

    expect(() =>
      ChatAgentPresenceUpdateRequestSchema.parse({
        status: ChatAgentPresenceStatus.ONLINE,
        wipCap: 0,
      }),
    ).toThrow();
    expect(() =>
      ChatAgentPresenceUpdateRequestSchema.parse({
        status: ChatAgentPresenceStatus.ONLINE,
        wipCap: 21,
      }),
    ).toThrow();
    expect(() =>
      ChatAgentPresenceUpdateRequestSchema.parse({
        status: ChatAgentPresenceStatus.ONLINE,
        agentName: 'a'.repeat(121),
      }),
    ).toThrow();
    expect(() =>
      ChatAgentPresenceUpdateRequestSchema.parse({
        status: ChatAgentPresenceStatus.ONLINE,
        agentName: '   ',
      }),
    ).toThrow();

    // Roster summary defaults & populated payload
    const rosterDefault: ChatAgentRosterSummaryDto = ChatAgentRosterSummaryDtoSchema.parse({});
    expect(rosterDefault).toEqual({
      defaultWipCap: 5,
      totalOnlineAgents: 0,
      totalAwayAgents: 0,
      totalActiveWip: 0,
      totalWipCapacity: 0,
      totalAvailableSlots: 0,
      agents: [],
    });

    const rosterPopulated = ChatAgentRosterSummaryDtoSchema.parse({
      defaultWipCap: 5,
      totalOnlineAgents: 2,
      totalAwayAgents: 1,
      totalActiveWip: 3,
      totalWipCapacity: 25,
      totalAvailableSlots: 22,
      agents: [defaultWorkload, fullWorkload],
    });
    expect(rosterPopulated.agents).toHaveLength(2);
    expect(rosterPopulated.totalAvailableSlots).toBe(22);

    // Claim-next request & response
    const claimReqEmpty: ClaimNextPrioritySessionRequest =
      ClaimNextPrioritySessionRequestSchema.parse({});
    expect(claimReqEmpty).toEqual({});

    const claimReqFiltered = ClaimNextPrioritySessionRequestSchema.parse({
      channel: ChatChannel.STOREFRONT,
      priorityTier: ChatPriorityTier.URGENT,
      bypassWipCap: true,
    });
    expect(claimReqFiltered.bypassWipCap).toBe(true);

    const claimedSession = ChatSessionDtoSchema.parse({
      id: 'sess-claim-01',
      sessionCode: 'CHT-20261218-0101',
      channel: ChatChannel.STOREFRONT,
      status: ChatSessionStatus.AGENT_HANDLING,
      assignedAgentId: fullWorkload.agentId,
      assignedAgentName: fullWorkload.agentName,
      autoAssignedByRoundRobin: false,
      createdAt: '2026-12-18T08:30:00.000Z',
      updatedAt: '2026-12-18T08:41:00.000Z',
    });

    const claimSuccess: ClaimNextPrioritySessionResponse =
      ClaimNextPrioritySessionResponseSchema.parse({
        claimed: true,
        session: claimedSession,
        agentWorkload: fullWorkload,
        reason: 'CLAIMED',
        message: 'Đã nhận phiên ưu tiên cao nhất trong hàng đợi.',
      });
    expect(claimSuccess.claimed).toBe(true);
    expect(claimSuccess.session?.id).toBe('sess-claim-01');
    expect(claimSuccess.reason).toBe('CLAIMED');

    const claimCapReached = ClaimNextPrioritySessionResponseSchema.parse({
      claimed: false,
      session: null,
      agentWorkload: {
        ...defaultWorkload,
        activeWipCount: 5,
        wipCap: 5,
        availableSlots: 0,
      },
      reason: 'WIP_CAP_REACHED',
      message: 'Bạn đã đạt giới hạn WIP (5/5 phiên đang xử lý).',
    });
    expect(claimCapReached.claimed).toBe(false);
    expect(claimCapReached.session).toBeNull();
    expect(claimCapReached.reason).toBe('WIP_CAP_REACHED');

    const claimQueueEmpty = ClaimNextPrioritySessionResponseSchema.parse({
      claimed: false,
      session: null,
      agentWorkload: defaultWorkload,
      reason: 'QUEUE_EMPTY',
      message: null,
    });
    expect(claimQueueEmpty.reason).toBe('QUEUE_EMPTY');
  });

  it('validates P2.7 lifecycle sweep result and preserves 100% backward compatibility on session & analytics schemas', () => {
    const sweepDefault: ChatLifecycleSweepResultDto = ChatLifecycleSweepResultDtoSchema.parse({
      scannedAt: '2026-12-18T09:00:00.000Z',
    });
    expect(sweepDefault).toEqual({
      evidenceRemindersSent: 0,
      evidenceExpiredAutoClosed: 0,
      activeIdleAutoClosed: 0,
      slaWarningsSent: 0,
      scannedAt: '2026-12-18T09:00:00.000Z',
    });

    const sweepFull = ChatLifecycleSweepResultDtoSchema.parse({
      evidenceRemindersSent: 4,
      evidenceExpiredAutoClosed: 2,
      activeIdleAutoClosed: 3,
      slaWarningsSent: 5,
      scannedAt: '2026-12-18T09:05:00.000Z',
    });
    expect(sweepFull.slaWarningsSent).toBe(5);
    expect(() =>
      ChatLifecycleSweepResultDtoSchema.parse({
        evidenceRemindersSent: -1,
        scannedAt: '2026-12-18T09:05:00.000Z',
      }),
    ).toThrow();

    // Minimal legacy ChatSessionDto still parses with all P2.7 fields undefined
    const minimalLegacySession = ChatSessionDtoSchema.parse({
      id: 'sess-legacy-p27',
      sessionCode: 'CHT-20261217-0009',
      channel: ChatChannel.STOREFRONT,
      status: ChatSessionStatus.ACTIVE,
      createdAt: '2026-12-17T08:00:00.000Z',
      updatedAt: '2026-12-17T08:00:00.000Z',
    });
    expect(minimalLegacySession.evidenceReminderSentAt).toBeUndefined();
    expect(minimalLegacySession.slaWarningSentAt).toBeUndefined();
    expect(minimalLegacySession.slaWarningActive).toBeUndefined();
    expect(minimalLegacySession.autoAssignedByRoundRobin).toBeUndefined();

    // Populated P2.7 session fields
    const p27Session = ChatSessionDtoSchema.parse({
      ...minimalLegacySession,
      status: ChatSessionStatus.AGENT_HANDLING,
      evidenceReminderSentAt: '2026-12-18T08:30:00.000Z',
      slaWarningSentAt: '2026-12-18T08:50:00.000Z',
      slaWarningActive: true,
      autoAssignedByRoundRobin: true,
    });
    expect(p27Session.evidenceReminderSentAt).toBe('2026-12-18T08:30:00.000Z');
    expect(p27Session.slaWarningSentAt).toBe('2026-12-18T08:50:00.000Z');
    expect(p27Session.slaWarningActive).toBe(true);
    expect(p27Session.autoAssignedByRoundRobin).toBe(true);

    // Minimal legacy ChatbotAnalyticsSummaryDto still parses with all P2.7 fields undefined
    const minimalLegacyAnalytics = ChatbotAnalyticsSummaryDtoSchema.parse({
      totalSessions: 10,
      activeSessions: 2,
      escalatedSessions: 1,
      agentHandlingSessions: 1,
      resolvedSessions: 6,
      deflectionRatePct: 80,
      escalationRatePct: 20,
      chatToOrderCvrPct: 12,
      csatScorePct: 90,
      p50LatencyMs: 220,
      p95LatencyMs: 780,
      generatedAt: '2026-12-18T09:00:00.000Z',
    });
    expect(minimalLegacyAnalytics.slaWarningSessions).toBeUndefined();
    expect(minimalLegacyAnalytics.autoClosedInactiveSessions).toBeUndefined();
    expect(minimalLegacyAnalytics.totalOnlineAgents).toBeUndefined();
    expect(minimalLegacyAnalytics.totalAgentWipActive).toBeUndefined();
    expect(minimalLegacyAnalytics.totalAgentWipCapacity).toBeUndefined();

    // Populated P2.7 analytics summary fields
    const p27Analytics = ChatbotAnalyticsSummaryDtoSchema.parse({
      ...minimalLegacyAnalytics,
      slaWarningSessions: 2,
      autoClosedInactiveSessions: 5,
      totalOnlineAgents: 4,
      totalAgentWipActive: 11,
      totalAgentWipCapacity: 20,
    });
    expect(p27Analytics.slaWarningSessions).toBe(2);
    expect(p27Analytics.autoClosedInactiveSessions).toBe(5);
    expect(p27Analytics.totalOnlineAgents).toBe(4);
    expect(p27Analytics.totalAgentWipActive).toBe(11);
    expect(p27Analytics.totalAgentWipCapacity).toBe(20);
  });

  it('validates all 11 ReceiptForensicsVerdict values and ReceiptSemanticExtractionSchema constraints', () => {
    const allVerdicts = Object.values(ReceiptForensicsVerdict);
    expect(allVerdicts).toHaveLength(11);
    expect(allVerdicts).toEqual([
      'CLEAN',
      'DUPLICATE_RECEIPT',
      'EXIF_SUSPICIOUS',
      'AMOUNT_MISMATCH',
      'UNVERIFIED_OFFLINE',
      'IMAGE_QUALITY_POOR',
      'NON_RECEIPT_IMAGE',
      'AMBIGUOUS_RECEIPT',
      'VERIFIED_RECEIPT_MATCH',
      'FORGED_OR_REUSED_RECEIPT',
      'SENSITIVE_ID_REDACTED',
    ]);
    for (const verdict of allVerdicts) {
      expect(ReceiptForensicsVerdictSchema.parse(verdict)).toBe(verdict);
    }

    expect(Object.values(ReceiptDocumentClass)).toEqual([
      'BANK_TRANSFER_RECEIPT',
      'EWALLET_RECEIPT',
      'NON_RECEIPT_IMAGE',
      'AMBIGUOUS_DOCUMENT',
      'DAMAGE_PHOTO',
    ]);
    for (const docClass of Object.values(ReceiptDocumentClass)) {
      expect(ReceiptDocumentClassSchema.parse(docClass)).toBe(docClass);
    }
    expect(() => ReceiptDocumentClassSchema.parse('SELFIE')).toThrow();

    expect(Object.values(ReceiptMissingRequiredField)).toEqual([
      'FINANCIAL_LAYOUT',
      'AMOUNT',
      'TRANSACTION_STATUS',
      'ORDER_OR_TX_REF',
    ]);
    for (const missingField of Object.values(ReceiptMissingRequiredField)) {
      expect(ReceiptMissingRequiredFieldSchema.parse(missingField)).toBe(missingField);
    }
    expect(() => ReceiptMissingRequiredFieldSchema.parse('RECEIVER_BANK')).toThrow();

    // 1. Valid BANK_TRANSFER_RECEIPT payload (full fields)
    const bankExtraction: ReceiptSemanticExtraction = ReceiptSemanticExtractionSchema.parse({
      isFinancialReceipt: true,
      documentClass: ReceiptDocumentClass.BANK_TRANSFER_RECEIPT,
      receiptConfidence: 0.96,
      semanticSignals: ['BANK_HEADER_TECHCOMBANK', 'TRANSFER_SUCCESS_BADGE', 'VND_AMOUNT_MATCH'],
      extractedAmountVnd: 1_450_000,
      amountRawText: '1,450,000 VND',
      currency: 'VND',
      extractedOrderCode: 'ORD-2026-0991',
      transactionRef: 'FT26121899887766',
      bankOrWalletName: 'Techcombank',
      receiverNameHint: 'CONG TY TNHH TRYVIBE ATELIER',
      receiverAccountLast4: '8899',
      transactionTimestampText: '18/12/2026 14:32:10',
      missingRequiredFields: [],
    });
    const aliasedExtraction: ExtractedReceiptFields = bankExtraction;
    expect(aliasedExtraction.documentClass).toBe('BANK_TRANSFER_RECEIPT');
    expect(aliasedExtraction.receiverAccountLast4).toBe('8899');
    expect(aliasedExtraction.extractedAmountVnd).toBe(1_450_000);

    // 2. Valid EWALLET_RECEIPT payload using schema defaults
    const ewalletExtraction = ReceiptSemanticExtractionSchema.parse({
      isFinancialReceipt: true,
      documentClass: ReceiptDocumentClass.EWALLET_RECEIPT,
      receiptConfidence: 0.88,
      extractedAmountVnd: 590_000,
      bankOrWalletName: 'MoMo',
      transactionRef: 'MOMO2026121800123',
      receiverAccountLast4: '0000',
    });
    expect(ewalletExtraction.currency).toBe('VND');
    expect(ewalletExtraction.semanticSignals).toEqual([]);
    expect(ewalletExtraction.missingRequiredFields).toEqual([]);
    expect(ewalletExtraction.extractedOrderCode).toBeNull();
    expect(ewalletExtraction.receiverNameHint).toBeNull();
    expect(ewalletExtraction.transactionTimestampText).toBeNull();
    expect(ewalletExtraction.amountRawText).toBeNull();

    // 3. Valid NON_RECEIPT_IMAGE payload
    const nonReceiptExtraction = ReceiptSemanticExtractionSchema.parse({
      isFinancialReceipt: false,
      documentClass: ReceiptDocumentClass.NON_RECEIPT_IMAGE,
      receiptConfidence: 0,
      semanticSignals: ['NO_FINANCIAL_KEYWORDS', 'CASUAL_PHOTO'],
      currency: 'UNKNOWN',
      missingRequiredFields: [
        ReceiptMissingRequiredField.FINANCIAL_LAYOUT,
        ReceiptMissingRequiredField.AMOUNT,
        ReceiptMissingRequiredField.TRANSACTION_STATUS,
        ReceiptMissingRequiredField.ORDER_OR_TX_REF,
      ],
    });
    expect(nonReceiptExtraction.isFinancialReceipt).toBe(false);
    expect(nonReceiptExtraction.receiverAccountLast4).toBeNull();
    expect(nonReceiptExtraction.missingRequiredFields).toHaveLength(4);

    // 4. Valid AMBIGUOUS_DOCUMENT payload
    const ambiguousExtraction = ReceiptSemanticExtractionSchema.parse({
      isFinancialReceipt: false,
      documentClass: ReceiptDocumentClass.AMBIGUOUS_DOCUMENT,
      receiptConfidence: 0.5,
      extractedAmountVnd: 1_200_000,
      missingRequiredFields: [
        ReceiptMissingRequiredField.TRANSACTION_STATUS,
        ReceiptMissingRequiredField.ORDER_OR_TX_REF,
      ],
    });
    expect(ambiguousExtraction.documentClass).toBe('AMBIGUOUS_DOCUMENT');
    expect(ambiguousExtraction.missingRequiredFields).toEqual([
      'TRANSACTION_STATUS',
      'ORDER_OR_TX_REF',
    ]);

    // 5. Valid DAMAGE_PHOTO payload
    const damagePhotoExtraction = ReceiptSemanticExtractionSchema.parse({
      isFinancialReceipt: false,
      documentClass: ReceiptDocumentClass.DAMAGE_PHOTO,
      receiptConfidence: 1,
      semanticSignals: ['GARMENT_DEFECT_VISIBLE'],
      currency: 'UNKNOWN',
      missingRequiredFields: [ReceiptMissingRequiredField.FINANCIAL_LAYOUT],
    });
    expect(damagePhotoExtraction.documentClass).toBe('DAMAGE_PHOTO');
    expect(damagePhotoExtraction.receiptConfidence).toBe(1);

    // Enforce receiverAccountLast4 strictly 4 digits (rejects full STK & invalid formats)
    const invalidAccountNumbers = ['190388889999', '889', '88990', '88ab', '', '****8899'];
    for (const invalidStk of invalidAccountNumbers) {
      expect(() =>
        ReceiptSemanticExtractionSchema.parse({
          isFinancialReceipt: true,
          documentClass: ReceiptDocumentClass.BANK_TRANSFER_RECEIPT,
          receiptConfidence: 0.9,
          receiverAccountLast4: invalidStk,
        }),
      ).toThrow();
    }

    // Enforce receiptConfidence within [0, 1]
    for (const invalidConfidence of [-0.01, 1.01, Number.NaN]) {
      expect(() =>
        ReceiptSemanticExtractionSchema.parse({
          isFinancialReceipt: true,
          documentClass: ReceiptDocumentClass.BANK_TRANSFER_RECEIPT,
          receiptConfidence: invalidConfidence,
        }),
      ).toThrow();
    }

    // Enforce additional numeric, currency, and max-length constraints
    expect(() =>
      ReceiptSemanticExtractionSchema.parse({
        isFinancialReceipt: true,
        documentClass: ReceiptDocumentClass.BANK_TRANSFER_RECEIPT,
        receiptConfidence: 0.9,
        extractedAmountVnd: -100,
      }),
    ).toThrow();
    expect(() =>
      ReceiptSemanticExtractionSchema.parse({
        isFinancialReceipt: true,
        documentClass: ReceiptDocumentClass.BANK_TRANSFER_RECEIPT,
        receiptConfidence: 0.9,
        extractedAmountVnd: 100.5,
      }),
    ).toThrow();
    expect(() =>
      ReceiptSemanticExtractionSchema.parse({
        isFinancialReceipt: true,
        documentClass: ReceiptDocumentClass.BANK_TRANSFER_RECEIPT,
        receiptConfidence: 0.9,
        currency: 'USD',
      }),
    ).toThrow();
    expect(() =>
      ReceiptSemanticExtractionSchema.parse({
        isFinancialReceipt: true,
        documentClass: ReceiptDocumentClass.BANK_TRANSFER_RECEIPT,
        receiptConfidence: 0.9,
        receiverNameHint: 'A'.repeat(121),
      }),
    ).toThrow();
    expect(() =>
      ReceiptSemanticExtractionSchema.parse({
        isFinancialReceipt: true,
        documentClass: ReceiptDocumentClass.BANK_TRANSFER_RECEIPT,
        receiptConfidence: 0.9,
        extractedOrderCode: 'O'.repeat(65),
      }),
    ).toThrow();
  });

  it('validates ErpReceiptCrossCheckSchema, AbuseStrikeSnapshotSchema, and 100% backward compatibility on attachments & sessions', () => {
    expect(Object.values(ErpReceiptCrossCheckMatchStatus)).toEqual([
      'MATCHED',
      'AMOUNT_MISMATCH',
      'ORDER_NOT_FOUND',
      'RECEIVER_MISMATCH',
      'UNVERIFIED',
      'EXACT_MATCH',
      'AMOUNT_DISCREPANCY',
      'ALREADY_PAID_IN_ERP',
      'ORDER_NOT_FOUND_OR_MISSING',
      'UNVERIFIED_ORDER_OWNERSHIP',
      'WRONG_RECEIVER',
      'DUPLICATE_TX_REF',
      'STALE_RECEIPT',
      'ERP_UNAVAILABLE',
      'NOT_APPLICABLE',
    ]);
    for (const st of Object.values(ErpReceiptCrossCheckMatchStatus)) {
      expect(ErpReceiptCrossCheckMatchStatusSchema.parse(st)).toBe(st);
    }
    expect(() => ErpReceiptCrossCheckMatchStatusSchema.parse('PARTIAL')).toThrow();

    const crossCheckDefaults: ErpReceiptCrossCheck = ErpReceiptCrossCheckSchema.parse({
      matchStatus: ErpReceiptCrossCheckMatchStatus.UNVERIFIED,
      checkedAt: '2026-12-18T17:30:00.000Z',
    });
    expect(crossCheckDefaults).toEqual({
      matchedOrderCode: null,
      expectedOrderTotalVnd: null,
      extractedAmountVnd: null,
      amountDeltaVnd: null,
      orderStatus: null,
      receiverVerified: null,
      matchStatus: 'UNVERIFIED',
      reasonCode: null,
      checkedAt: '2026-12-18T17:30:00.000Z',
    });

    const crossCheckMatched = ErpReceiptCrossCheckSchema.parse({
      matchedOrderCode: 'ORD-2026-0991',
      expectedOrderTotalVnd: 1_450_000,
      amountDeltaVnd: 0,
      matchStatus: ErpReceiptCrossCheckMatchStatus.MATCHED,
      checkedAt: '2026-12-18T17:31:00.000Z',
    });
    expect(crossCheckMatched.matchStatus).toBe('MATCHED');
    expect(crossCheckMatched.amountDeltaVnd).toBe(0);

    const crossCheckMismatch = ErpReceiptCrossCheckSchema.parse({
      matchedOrderCode: 'ORD-2026-0991',
      expectedOrderTotalVnd: 1_450_000,
      amountDeltaVnd: -50_000,
      matchStatus: ErpReceiptCrossCheckMatchStatus.AMOUNT_MISMATCH,
      checkedAt: '2026-12-18T17:31:30.000Z',
    });
    expect(crossCheckMismatch.amountDeltaVnd).toBe(-50_000);

    expect(() =>
      ErpReceiptCrossCheckSchema.parse({
        matchStatus: ErpReceiptCrossCheckMatchStatus.MATCHED,
        checkedAt: '',
      }),
    ).toThrow();
    expect(() =>
      ErpReceiptCrossCheckSchema.parse({
        expectedOrderTotalVnd: -1,
        matchStatus: ErpReceiptCrossCheckMatchStatus.AMOUNT_MISMATCH,
        checkedAt: '2026-12-18T17:31:30.000Z',
      }),
    ).toThrow();
    expect(() =>
      ErpReceiptCrossCheckSchema.parse({
        amountDeltaVnd: 12.5,
        matchStatus: ErpReceiptCrossCheckMatchStatus.AMOUNT_MISMATCH,
        checkedAt: '2026-12-18T17:31:30.000Z',
      }),
    ).toThrow();

    expect(Object.values(AbuseRestrictionLevel)).toEqual([
      'NONE',
      'WARN',
      'UPLOAD_COOLDOWN',
      'SESSION_LOCKED',
    ]);
    for (const lvl of Object.values(AbuseRestrictionLevel)) {
      expect(AbuseRestrictionLevelSchema.parse(lvl)).toBe(lvl);
    }
    expect(() => AbuseRestrictionLevelSchema.parse('BANNED')).toThrow();

    const abuseDefault: AbuseStrikeSnapshot = AbuseStrikeSnapshotSchema.parse({});
    expect(abuseDefault).toEqual({
      strikeCount: 0,
      restrictionLevel: 'NONE',
      cooldownUntil: null,
      reasonCode: null,
      remainingUploadsBeforeCooldown: null,
    });

    const abuseCooldown = AbuseStrikeSnapshotSchema.parse({
      strikeCount: 2,
      restrictionLevel: AbuseRestrictionLevel.UPLOAD_COOLDOWN,
      cooldownUntil: '2026-12-18T18:00:00.000Z',
    });
    expect(abuseCooldown.strikeCount).toBe(2);
    expect(abuseCooldown.restrictionLevel).toBe('UPLOAD_COOLDOWN');
    expect(abuseCooldown.cooldownUntil).toBe('2026-12-18T18:00:00.000Z');

    expect(() =>
      AbuseStrikeSnapshotSchema.parse({
        strikeCount: -1,
      }),
    ).toThrow();
    expect(() =>
      AbuseStrikeSnapshotSchema.parse({
        strikeCount: 1.5,
      }),
    ).toThrow();

    // Backward compatibility: legacy attachment payload WITHOUT new optional fields parses cleanly
    const legacyAttachmentPayload = {
      id: 'att-legacy-01',
      sessionId: 'sess-legacy-01',
      messageId: 'msg-legacy-01',
      attachmentType: 'BANK_RECEIPT' as const,
      orderCode: 'ORD-2026-0991',
      mimeType: 'image/jpeg',
      byteSize: 128_000,
      imageUrl: 'http://127.0.0.1:9000/atelier-public/raw/payment-advice/att-legacy-01/slip.jpg',
      phashHex: 'a1b2c3d4e5f60718',
      duplicateOfAttachmentId: null,
      phashHammingDistance: null,
      exifSuspicious: false,
      ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
      ocrExtracted: {
        detectedAmountVnd: 1_450_000,
        detectedOrderCode: 'ORD-2026-0991',
        detectedBankName: 'Techcombank',
        detectedTxRef: 'FT26121899887766',
      },
      expectedAmountVnd: 1_450_000,
      amountDiscrepancyVnd: 0,
      forensicsVerdict: ReceiptForensicsVerdict.CLEAN,
      createdAt: '2026-12-18T17:30:00.000Z',
    };
    const legacyAttachment: ChatReceiptAttachmentDto =
      ChatReceiptAttachmentDtoSchema.parse(legacyAttachmentPayload);
    expect(legacyAttachment.receiptExtraction).toBeUndefined();
    expect(legacyAttachment.erpReceiptCrossCheck).toBeUndefined();
    expect(ChatReceiptAttachmentSchema).toBe(ChatReceiptAttachmentDtoSchema);

    // Attachment with explicit nulls and populated Phase 1-3 fields
    const nullFieldsAttachment = ChatReceiptAttachmentDtoSchema.parse({
      ...legacyAttachmentPayload,
      forensicsVerdict: ReceiptForensicsVerdict.NON_RECEIPT_IMAGE,
      receiptExtraction: null,
      erpReceiptCrossCheck: null,
    });
    expect(nullFieldsAttachment.receiptExtraction).toBeNull();
    expect(nullFieldsAttachment.erpReceiptCrossCheck).toBeNull();

    const enrichedAttachment = ChatReceiptAttachmentDtoSchema.parse({
      ...legacyAttachmentPayload,
      forensicsVerdict: ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH,
      receiptExtraction: {
        isFinancialReceipt: true,
        documentClass: ReceiptDocumentClass.BANK_TRANSFER_RECEIPT,
        receiptConfidence: 0.97,
        extractedAmountVnd: 1_450_000,
        extractedOrderCode: 'ORD-2026-0991',
        receiverAccountLast4: '8899',
      },
      erpReceiptCrossCheck: crossCheckMatched,
    });
    expect(enrichedAttachment.forensicsVerdict).toBe('VERIFIED_RECEIPT_MATCH');
    expect(enrichedAttachment.receiptExtraction?.receiverAccountLast4).toBe('8899');
    expect(enrichedAttachment.erpReceiptCrossCheck?.matchStatus).toBe('MATCHED');

    // Backward compatibility: legacy session payload WITHOUT new optional fields parses cleanly
    const legacySessionPayload = {
      id: 'sess-legacy-phase1',
      sessionCode: 'CHT-20261218-0201',
      channel: ChatChannel.STOREFRONT,
      status: ChatSessionStatus.ACTIVE,
      createdAt: '2026-12-18T17:00:00.000Z',
      updatedAt: '2026-12-18T17:00:00.000Z',
    };
    const parsedLegacySession = ChatSessionDtoSchema.parse(legacySessionPayload);
    expect(parsedLegacySession.abuseStrikeSnapshot).toBeUndefined();
    expect(parsedLegacySession.erpReceiptCrossCheck).toBeUndefined();

    const parsedNullSession = ChatSessionSummarySchema.parse({
      ...legacySessionPayload,
      abuseStrikeSnapshot: null,
      erpReceiptCrossCheck: null,
    });
    expect(parsedNullSession.abuseStrikeSnapshot).toBeNull();
    expect(parsedNullSession.erpReceiptCrossCheck).toBeNull();

    const enrichedSession = ChatSessionSummarySchema.parse({
      ...legacySessionPayload,
      status: ChatSessionStatus.FLAGGED_ABUSE,
      abuseStrikeSnapshot: abuseCooldown,
      erpReceiptCrossCheck: crossCheckMismatch,
    });
    expect(enrichedSession.abuseStrikeSnapshot?.restrictionLevel).toBe('UPLOAD_COOLDOWN');
    expect(enrichedSession.erpReceiptCrossCheck?.amountDeltaVnd).toBe(-50_000);
  });

  it('validates Stage-2 ErpReceiptCrossCheckMatchStatus (10 detailed + 5 legacy), extended ErpReceiptCrossCheckSchema, and extended AbuseStrikeSnapshotSchema', () => {
    const stage1LegacyStatuses = [
      'MATCHED',
      'AMOUNT_MISMATCH',
      'ORDER_NOT_FOUND',
      'RECEIVER_MISMATCH',
      'UNVERIFIED',
    ] as const;
    const stage2DetailedStatuses = [
      'EXACT_MATCH',
      'AMOUNT_DISCREPANCY',
      'ALREADY_PAID_IN_ERP',
      'ORDER_NOT_FOUND_OR_MISSING',
      'UNVERIFIED_ORDER_OWNERSHIP',
      'WRONG_RECEIVER',
      'DUPLICATE_TX_REF',
      'STALE_RECEIPT',
      'ERP_UNAVAILABLE',
      'NOT_APPLICABLE',
    ] as const;

    expect(Object.values(ErpReceiptCrossCheckMatchStatus)).toHaveLength(15);
    for (const status of [...stage1LegacyStatuses, ...stage2DetailedStatuses]) {
      expect(ErpReceiptCrossCheckMatchStatus[status]).toBe(status);
      expect(ErpReceiptCrossCheckMatchStatusSchema.parse(status)).toBe(status);
      expect(z.nativeEnum(ErpReceiptCrossCheckMatchStatus).parse(status)).toBe(status);
    }

    // 1. Full Stage-2 ErpReceiptCrossCheck payload (EXACT_MATCH)
    const stage2ExactMatch: ErpReceiptCrossCheck = ErpReceiptCrossCheckSchema.parse({
      matchedOrderCode: 'ORD-2026-2048',
      expectedOrderTotalVnd: 1_890_000,
      extractedAmountVnd: 1_890_000,
      amountDeltaVnd: 0,
      orderStatus: 'CANCELLED',
      receiverVerified: true,
      matchStatus: ErpReceiptCrossCheckMatchStatus.EXACT_MATCH,
      reasonCode: 'ERP_TOTAL_AND_RECEIVER_MATCHED',
      checkedAt: '2026-12-18T18:00:00.000Z',
    });
    expect(stage2ExactMatch).toEqual({
      matchedOrderCode: 'ORD-2026-2048',
      expectedOrderTotalVnd: 1_890_000,
      extractedAmountVnd: 1_890_000,
      amountDeltaVnd: 0,
      orderStatus: 'CANCELLED',
      receiverVerified: true,
      matchStatus: 'EXACT_MATCH',
      reasonCode: 'ERP_TOTAL_AND_RECEIVER_MATCHED',
      checkedAt: '2026-12-18T18:00:00.000Z',
    });

    // 2. Full Stage-2 ErpReceiptCrossCheck payload (UNVERIFIED_ORDER_OWNERSHIP — expectedOrderTotalVnd MUST remain null)
    const stage2UnverifiedOwner = ErpReceiptCrossCheckSchema.parse({
      matchedOrderCode: 'ORD-2026-2048',
      expectedOrderTotalVnd: null,
      extractedAmountVnd: 1_890_000,
      amountDeltaVnd: null,
      orderStatus: null,
      receiverVerified: true,
      matchStatus: ErpReceiptCrossCheckMatchStatus.UNVERIFIED_ORDER_OWNERSHIP,
      reasonCode: 'GUEST_OTP_REQUIRED_BEFORE_TOTAL_DISCLOSURE',
      checkedAt: '2026-12-18T18:01:00.000Z',
    });
    expect(stage2UnverifiedOwner.expectedOrderTotalVnd).toBeNull();
    expect(stage2UnverifiedOwner.extractedAmountVnd).toBe(1_890_000);
    expect(stage2UnverifiedOwner.receiverVerified).toBe(true);
    expect(stage2UnverifiedOwner.reasonCode).toBe('GUEST_OTP_REQUIRED_BEFORE_TOTAL_DISCLOSURE');

    // 3. Full Stage-2 ErpReceiptCrossCheck payload (WRONG_RECEIVER / AMOUNT_DISCREPANCY / DUPLICATE_TX_REF / STALE_RECEIPT)
    const stage2WrongReceiver = ErpReceiptCrossCheckSchema.parse({
      matchedOrderCode: 'ORD-2026-2048',
      expectedOrderTotalVnd: 1_890_000,
      extractedAmountVnd: 1_790_000,
      amountDeltaVnd: -100_000,
      orderStatus: 'PENDING_PAYMENT',
      receiverVerified: false,
      matchStatus: ErpReceiptCrossCheckMatchStatus.WRONG_RECEIVER,
      reasonCode: 'RECEIVER_ACCOUNT_MISMATCH',
      checkedAt: '2026-12-18T18:02:00.000Z',
    });
    expect(stage2WrongReceiver.receiverVerified).toBe(false);
    expect(stage2WrongReceiver.orderStatus).toBe('PENDING_PAYMENT');
    expect(stage2WrongReceiver.amountDeltaVnd).toBe(-100_000);

    // 4. Minimal Stage-1 legacy ErpReceiptCrossCheck payload (backward compatibility)
    const legacyStage1CrossCheck = ErpReceiptCrossCheckSchema.parse({
      matchedOrderCode: 'ORD-2026-0991',
      expectedOrderTotalVnd: 1_450_000,
      amountDeltaVnd: 0,
      matchStatus: ErpReceiptCrossCheckMatchStatus.MATCHED,
      checkedAt: '2026-12-18T17:31:00.000Z',
    });
    expect(legacyStage1CrossCheck).toEqual({
      matchedOrderCode: 'ORD-2026-0991',
      expectedOrderTotalVnd: 1_450_000,
      extractedAmountVnd: null,
      amountDeltaVnd: 0,
      orderStatus: null,
      receiverVerified: null,
      matchStatus: 'MATCHED',
      reasonCode: null,
      checkedAt: '2026-12-18T17:31:00.000Z',
    });

    // Validation constraints on extended ErpReceiptCrossCheckSchema fields
    expect(() =>
      ErpReceiptCrossCheckSchema.parse({
        extractedAmountVnd: -500,
        matchStatus: ErpReceiptCrossCheckMatchStatus.AMOUNT_DISCREPANCY,
        checkedAt: '2026-12-18T18:02:00.000Z',
      }),
    ).toThrow();
    expect(() =>
      ErpReceiptCrossCheckSchema.parse({
        extractedAmountVnd: 1234.5,
        matchStatus: ErpReceiptCrossCheckMatchStatus.AMOUNT_DISCREPANCY,
        checkedAt: '2026-12-18T18:02:00.000Z',
      }),
    ).toThrow();
    expect(() =>
      ErpReceiptCrossCheckSchema.parse({
        orderStatus: 'S'.repeat(65),
        matchStatus: ErpReceiptCrossCheckMatchStatus.ALREADY_PAID_IN_ERP,
        checkedAt: '2026-12-18T18:02:00.000Z',
      }),
    ).toThrow();
    expect(() =>
      ErpReceiptCrossCheckSchema.parse({
        reasonCode: 'R'.repeat(97),
        matchStatus: ErpReceiptCrossCheckMatchStatus.ERP_UNAVAILABLE,
        checkedAt: '2026-12-18T18:02:00.000Z',
      }),
    ).toThrow();

    // 5. Full Stage-2 AbuseStrikeSnapshot payload
    const stage2AbuseWarn: AbuseStrikeSnapshot = AbuseStrikeSnapshotSchema.parse({
      strikeCount: 1,
      restrictionLevel: AbuseRestrictionLevel.WARN,
      cooldownUntil: null,
      reasonCode: 'NON_RECEIPT_IMAGE_UPLOAD',
      remainingUploadsBeforeCooldown: 1,
    });
    expect(stage2AbuseWarn).toEqual({
      strikeCount: 1,
      restrictionLevel: 'WARN',
      cooldownUntil: null,
      reasonCode: 'NON_RECEIPT_IMAGE_UPLOAD',
      remainingUploadsBeforeCooldown: 1,
    });

    const stage2AbuseCooldown = AbuseStrikeSnapshotSchema.parse({
      strikeCount: 2,
      restrictionLevel: AbuseRestrictionLevel.UPLOAD_COOLDOWN,
      cooldownUntil: '2026-12-18T18:15:00.000Z',
      reasonCode: 'REPEATED_FORGED_OR_NON_RECEIPT_UPLOAD',
      remainingUploadsBeforeCooldown: 0,
    });
    expect(stage2AbuseCooldown.reasonCode).toBe('REPEATED_FORGED_OR_NON_RECEIPT_UPLOAD');
    expect(stage2AbuseCooldown.remainingUploadsBeforeCooldown).toBe(0);

    // 6. Minimal Stage-1 legacy AbuseStrikeSnapshot payload (backward compatibility)
    const legacyStage1Abuse = AbuseStrikeSnapshotSchema.parse({
      strikeCount: 3,
      restrictionLevel: AbuseRestrictionLevel.SESSION_LOCKED,
      cooldownUntil: '2026-12-18T19:00:00.000Z',
    });
    expect(legacyStage1Abuse).toEqual({
      strikeCount: 3,
      restrictionLevel: 'SESSION_LOCKED',
      cooldownUntil: '2026-12-18T19:00:00.000Z',
      reasonCode: null,
      remainingUploadsBeforeCooldown: null,
    });

    // Validation constraints on extended AbuseStrikeSnapshotSchema fields
    expect(() =>
      AbuseStrikeSnapshotSchema.parse({
        strikeCount: 1,
        reasonCode: 'X'.repeat(97),
      }),
    ).toThrow();
    expect(() =>
      AbuseStrikeSnapshotSchema.parse({
        strikeCount: 1,
        remainingUploadsBeforeCooldown: -1,
      }),
    ).toThrow();
    expect(() =>
      AbuseStrikeSnapshotSchema.parse({
        strikeCount: 1,
        remainingUploadsBeforeCooldown: 1.5,
      }),
    ).toThrow();

    // 7. Nested Stage-2 payloads inside ChatSessionDtoSchema & ChatReceiptAttachmentDtoSchema
    const stage2Session = ChatSessionDtoSchema.parse({
      id: 'sess-stage2-01',
      sessionCode: 'CHT-20261218-0301',
      channel: ChatChannel.STOREFRONT,
      status: ChatSessionStatus.ESCALATED_TO_HUMAN,
      abuseStrikeSnapshot: stage2AbuseWarn,
      erpReceiptCrossCheck: stage2ExactMatch,
      createdAt: '2026-12-18T18:00:00.000Z',
      updatedAt: '2026-12-18T18:02:00.000Z',
    });
    expect(stage2Session.abuseStrikeSnapshot?.remainingUploadsBeforeCooldown).toBe(1);
    expect(stage2Session.erpReceiptCrossCheck?.matchStatus).toBe('EXACT_MATCH');
    expect(stage2Session.erpReceiptCrossCheck?.receiverVerified).toBe(true);
  });

  it('validates Stage-3 ReceiptVerificationOutcome, ABUSE_SESSION_LOCKED, ReceiptVerificationSummarySchema, FollowUpReceiptReconciliationSchema, and 100% backward compatibility', () => {
    expect(DEFAULT_MAX_RECEIPT_CLARIFICATION_TURNS).toBe(3);

    // 1. ABUSE_SESSION_LOCKED handover event
    expect(ChatHandoverEventType.ABUSE_SESSION_LOCKED).toBe('ABUSE_SESSION_LOCKED');
    expect(ChatHandoverEventTypeSchema.parse('ABUSE_SESSION_LOCKED')).toBe('ABUSE_SESSION_LOCKED');
    expect(z.nativeEnum(ChatHandoverEventType).parse('ABUSE_SESSION_LOCKED')).toBe(
      'ABUSE_SESSION_LOCKED',
    );

    // 2. ReceiptVerificationOutcome enum & schema
    const expectedOutcomes = [
      'VERIFIED_MATCH',
      'ALREADY_PAID_AUTO_RESOLVED',
      'AMOUNT_DISCREPANCY_REVIEW',
      'MANUAL_VERIFY_NEEDED',
      'FRAUD_OR_ABUSE_BLOCKED',
    ] as const;
    expect(Object.values(ReceiptVerificationOutcome)).toEqual(expectedOutcomes);
    for (const outcome of expectedOutcomes) {
      expect(ReceiptVerificationOutcome[outcome]).toBe(outcome);
      expect(ReceiptVerificationOutcomeSchema.parse(outcome)).toBe(outcome);
      expect(z.nativeEnum(ReceiptVerificationOutcome).parse(outcome)).toBe(outcome);
    }
    expect(() => ReceiptVerificationOutcomeSchema.parse('UNKNOWN_OUTCOME')).toThrow();

    // 3. ReceiptVerificationSummarySchema defaults & full payload + DTO type aliases
    const summaryDefaults: ReceiptVerificationSummary = ReceiptVerificationSummarySchema.parse({});
    expect(summaryDefaults).toEqual({
      outcome: null,
      latestVerdict: null,
      matchStatus: null,
      extractedAmountVnd: null,
      expectedOrderTotalVnd: null,
      amountDeltaVnd: null,
      matchedOrderCode: null,
      bankOrWalletName: null,
      receiverAccountLast4: null,
      transactionRef: null,
      clarificationTurnsUsed: 0,
      maxClarificationTurns: DEFAULT_MAX_RECEIPT_CLARIFICATION_TURNS,
      abuseRestrictionLevel: AbuseRestrictionLevel.NONE,
      cooldownUntil: null,
      summaryTextVi: null,
      customerExplanation: null,
    });

    const summaryFull: ReceiptVerificationSummaryDto = ReceiptVerificationSummarySchema.parse({
      outcome: ReceiptVerificationOutcome.VERIFIED_MATCH,
      latestVerdict: ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH,
      matchStatus: ErpReceiptCrossCheckMatchStatus.EXACT_MATCH,
      extractedAmountVnd: 1_890_000,
      expectedOrderTotalVnd: 1_890_000,
      amountDeltaVnd: 0,
      matchedOrderCode: 'ORD-2026-2048',
      bankOrWalletName: 'Techcombank',
      receiverAccountLast4: '8899',
      transactionRef: 'FT26121899887766',
      clarificationTurnsUsed: 1,
      maxClarificationTurns: 3,
      abuseRestrictionLevel: AbuseRestrictionLevel.NONE,
      cooldownUntil: null,
      summaryTextVi: 'Biên lai khớp 100% số tiền và tài khoản nhận của TryVibe.',
      customerExplanation: 'Hệ thống đã xác nhận biên lai chuyển khoản cho đơn #ORD-2026-2048.',
    });
    const summaryAlias: ReceiptVerificationSummaryDTO = summaryFull;
    expect(summaryAlias.outcome).toBe('VERIFIED_MATCH');
    expect(summaryAlias.receiverAccountLast4).toBe('8899');
    expect(summaryAlias.clarificationTurnsUsed).toBe(1);
    expect(summaryAlias.maxClarificationTurns).toBe(3);

    // Reject non-4-digit receiverAccountLast4 (Zero-Trust PII protection against full STK)
    const invalidLast4Values = ['190388889999', '889', '88990', '88ab', '', '****8899', ' 889'];
    for (const invalidLast4 of invalidLast4Values) {
      expect(() =>
        ReceiptVerificationSummarySchema.parse({
          receiverAccountLast4: invalidLast4,
        }),
      ).toThrow();
    }

    // Reject invalid numeric / string bounds on ReceiptVerificationSummarySchema
    expect(() =>
      ReceiptVerificationSummarySchema.parse({ extractedAmountVnd: -1 }),
    ).toThrow();
    expect(() =>
      ReceiptVerificationSummarySchema.parse({ expectedOrderTotalVnd: -500 }),
    ).toThrow();
    expect(() =>
      ReceiptVerificationSummarySchema.parse({ amountDeltaVnd: 12.5 }),
    ).toThrow();
    expect(() =>
      ReceiptVerificationSummarySchema.parse({ clarificationTurnsUsed: -1 }),
    ).toThrow();
    expect(() =>
      ReceiptVerificationSummarySchema.parse({ maxClarificationTurns: 0 }),
    ).toThrow();
    expect(() =>
      ReceiptVerificationSummarySchema.parse({ matchedOrderCode: 'O'.repeat(65) }),
    ).toThrow();
    expect(() =>
      ReceiptVerificationSummarySchema.parse({ bankOrWalletName: 'B'.repeat(65) }),
    ).toThrow();
    expect(() =>
      ReceiptVerificationSummarySchema.parse({ transactionRef: 'T'.repeat(65) }),
    ).toThrow();
    expect(() =>
      ReceiptVerificationSummarySchema.parse({ summaryTextVi: 'S'.repeat(501) }),
    ).toThrow();
    expect(() =>
      ReceiptVerificationSummarySchema.parse({ customerExplanation: 'C'.repeat(501) }),
    ).toThrow();

    // 4. Backward compatibility: legacy payloads WITHOUT Stage-3 fields still PASS 100%
    const legacyCardWithoutStage3 = ChatHandoverSummaryCardSchema.parse({
      orderCode: 'ORD-2026-2048',
      orderStatus: 'CANCELLED',
      paymentStatus: 'PAID',
      issueCategory: 'PAYMENT_DISPUTE',
      riskLevel: ChatRiskLevel.HIGH,
      draftAgentReply: 'Em đang hỗ trợ kiểm tra giao dịch của chị ạ.',
      generatedAt: '2026-12-18T18:10:00.000Z',
    });
    expect(legacyCardWithoutStage3.receiptVerificationSummary).toBeUndefined();

    const legacySessionWithoutStage3 = ChatSessionDtoSchema.parse({
      id: 'sess-legacy-pre-stage3',
      sessionCode: 'CHT-20261218-0400',
      channel: ChatChannel.STOREFRONT,
      status: ChatSessionStatus.WAITING_EVIDENCE,
      createdAt: '2026-12-18T18:00:00.000Z',
      updatedAt: '2026-12-18T18:05:00.000Z',
    });
    expect(legacySessionWithoutStage3.evidenceClarificationTurns).toBeUndefined();
    expect(legacySessionWithoutStage3.receiptVerificationOutcome).toBeUndefined();
    expect(legacySessionWithoutStage3.abuseRestrictionLevel).toBeUndefined();
    expect(legacySessionWithoutStage3.abuseCooldownUntil).toBeUndefined();
    expect(legacySessionWithoutStage3.receiptVerificationSummary).toBeUndefined();

    // 5. Stage-3 enriched ChatHandoverSummaryCardSchema & ChatSessionDtoSchema (including explicit nulls)
    const stage3Card = ChatHandoverSummaryCardSchema.parse({
      ...legacyCardWithoutStage3,
      receiptVerificationSummary: summaryFull,
    });
    expect(stage3Card.receiptVerificationSummary?.outcome).toBe('VERIFIED_MATCH');
    expect(stage3Card.receiptVerificationSummary?.matchedOrderCode).toBe('ORD-2026-2048');

    const stage3CardNullSummary = ChatHandoverSummaryCardSchema.parse({
      ...legacyCardWithoutStage3,
      receiptVerificationSummary: null,
    });
    expect(stage3CardNullSummary.receiptVerificationSummary).toBeNull();

    const stage3Session = ChatSessionDtoSchema.parse({
      ...legacySessionWithoutStage3,
      status: ChatSessionStatus.FLAGGED_ABUSE,
      evidenceClarificationTurns: 3,
      receiptVerificationOutcome: ReceiptVerificationOutcome.FRAUD_OR_ABUSE_BLOCKED,
      abuseRestrictionLevel: AbuseRestrictionLevel.SESSION_LOCKED,
      abuseCooldownUntil: '2026-12-18T20:00:00.000Z',
      receiptVerificationSummary: {
        outcome: ReceiptVerificationOutcome.FRAUD_OR_ABUSE_BLOCKED,
        latestVerdict: ReceiptForensicsVerdict.FORGED_OR_REUSED_RECEIPT,
        matchStatus: ErpReceiptCrossCheckMatchStatus.DUPLICATE_TX_REF,
        clarificationTurnsUsed: 3,
        maxClarificationTurns: 3,
        abuseRestrictionLevel: AbuseRestrictionLevel.SESSION_LOCKED,
        cooldownUntil: '2026-12-18T20:00:00.000Z',
        summaryTextVi: 'Phát hiện tái sử dụng biên lai 3 lần liên tiếp; đã khóa phiên.',
      },
      handoverSummary: stage3Card,
    });
    expect(stage3Session.evidenceClarificationTurns).toBe(3);
    expect(stage3Session.receiptVerificationOutcome).toBe('FRAUD_OR_ABUSE_BLOCKED');
    expect(stage3Session.abuseRestrictionLevel).toBe('SESSION_LOCKED');
    expect(stage3Session.abuseCooldownUntil).toBe('2026-12-18T20:00:00.000Z');
    expect(stage3Session.receiptVerificationSummary?.outcome).toBe('FRAUD_OR_ABUSE_BLOCKED');
    expect(stage3Session.handoverSummary?.receiptVerificationSummary?.outcome).toBe(
      'VERIFIED_MATCH',
    );

    const stage3SessionExplicitNulls = ChatSessionDtoSchema.parse({
      ...legacySessionWithoutStage3,
      receiptVerificationOutcome: null,
      abuseCooldownUntil: null,
      receiptVerificationSummary: null,
    });
    expect(stage3SessionExplicitNulls.receiptVerificationOutcome).toBeNull();
    expect(stage3SessionExplicitNulls.abuseCooldownUntil).toBeNull();
    expect(stage3SessionExplicitNulls.receiptVerificationSummary).toBeNull();

    expect(() =>
      ChatSessionDtoSchema.parse({
        ...legacySessionWithoutStage3,
        evidenceClarificationTurns: -1,
      }),
    ).toThrow();

    // 6. Internal BFF -> MCP FollowUpReceiptReconciliationSchema
    const followUpFull: FollowUpReceiptReconciliation = FollowUpReceiptReconciliationSchema.parse({
      attachmentId: 'att-stage3-001',
      finalVerdict: ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH,
      erpReceiptCrossCheck: {
        matchedOrderCode: 'ORD-2026-2048',
        expectedOrderTotalVnd: 1_890_000,
        extractedAmountVnd: 1_890_000,
        amountDeltaVnd: 0,
        orderStatus: 'PAID_CONFIRMED',
        receiverVerified: true,
        matchStatus: ErpReceiptCrossCheckMatchStatus.ALREADY_PAID_IN_ERP,
        reasonCode: 'ORDER_ALREADY_PAID_AUTO_RESOLVED',
        checkedAt: '2026-12-18T18:20:00.000Z',
      },
      abuseStrikeSnapshot: {
        strikeCount: 0,
        restrictionLevel: AbuseRestrictionLevel.NONE,
        cooldownUntil: null,
      },
      suppressAdminEscalation: true,
      closeSessionAsAbuse: false,
      extractedOrderCode: 'ORD-2026-2048',
    });
    const followUpDto: FollowUpReceiptReconciliationDto = followUpFull;
    const followUpDTO: FollowUpReceiptReconciliationDTO = followUpDto;
    expect(followUpDTO.attachmentId).toBe('att-stage3-001');
    expect(followUpDTO.finalVerdict).toBe('VERIFIED_RECEIPT_MATCH');
    expect(followUpDTO.erpReceiptCrossCheck.matchStatus).toBe('ALREADY_PAID_IN_ERP');
    expect(followUpDTO.suppressAdminEscalation).toBe(true);
    expect(followUpDTO.closeSessionAsAbuse).toBe(false);
    expect(followUpDTO.extractedOrderCode).toBe('ORD-2026-2048');

    const followUpMinimal = FollowUpReceiptReconciliationSchema.parse({
      attachmentId: 'att-stage3-002',
      finalVerdict: ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT,
      erpReceiptCrossCheck: {
        matchStatus: ErpReceiptCrossCheckMatchStatus.ORDER_NOT_FOUND_OR_MISSING,
        checkedAt: '2026-12-18T18:21:00.000Z',
      },
      abuseStrikeSnapshot: null,
      extractedOrderCode: null,
    });
    expect(followUpMinimal.abuseStrikeSnapshot).toBeNull();
    expect(followUpMinimal.extractedOrderCode).toBeNull();
    expect(followUpMinimal.suppressAdminEscalation).toBeUndefined();
    expect(followUpMinimal.closeSessionAsAbuse).toBeUndefined();

    expect(() =>
      FollowUpReceiptReconciliationSchema.parse({
        attachmentId: '',
        finalVerdict: ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH,
        erpReceiptCrossCheck: {
          matchStatus: ErpReceiptCrossCheckMatchStatus.EXACT_MATCH,
          checkedAt: '2026-12-18T18:20:00.000Z',
        },
      }),
    ).toThrow();
    expect(() =>
      FollowUpReceiptReconciliationSchema.parse({
        attachmentId: 'att-stage3-003',
        finalVerdict: 'INVALID_VERDICT',
        erpReceiptCrossCheck: {
          matchStatus: ErpReceiptCrossCheckMatchStatus.EXACT_MATCH,
          checkedAt: '2026-12-18T18:20:00.000Z',
        },
      }),
    ).toThrow();
    expect(() =>
      FollowUpReceiptReconciliationSchema.parse({
        attachmentId: 'att-stage3-003',
        finalVerdict: ReceiptForensicsVerdict.CLEAN,
        erpReceiptCrossCheck: {
          matchStatus: ErpReceiptCrossCheckMatchStatus.EXACT_MATCH,
          checkedAt: '2026-12-18T18:20:00.000Z',
        },
        extractedOrderCode: 'X'.repeat(65),
      }),
    ).toThrow();

    // 7. Zero-Trust guard: SendChatSessionMessageSchema MUST NOT expose or accept internal follow-up reconciliation fields
    const sendShapeKeys = Object.keys(SendChatSessionMessageSchema.shape);
    expect(sendShapeKeys).not.toContain('followUpReceiptReconciliation');
    expect(sendShapeKeys).not.toContain('suppressAdminEscalation');
    expect(sendShapeKeys).not.toContain('closeSessionAsAbuse');
    expect(sendShapeKeys).not.toContain('finalVerdict');
    const parsedSpoofedClientPayload = SendChatSessionMessageSchema.parse({
      message: 'Mã đơn của mình là #ORD-2026-2048 nhé',
      followUpReceiptReconciliation: followUpFull,
      suppressAdminEscalation: true,
      closeSessionAsAbuse: false,
    });
    expect(
      (parsedSpoofedClientPayload as Record<string, unknown>).followUpReceiptReconciliation,
    ).toBeUndefined();
    expect(
      (parsedSpoofedClientPayload as Record<string, unknown>).suppressAdminEscalation,
    ).toBeUndefined();
  });
});
