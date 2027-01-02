import { describe, expect, it } from 'vitest';
import {
  AuditChainVerifyResultSchema,
  AuditLogDtoSchema,
  AuditLogSchema,
  ChatAttachmentType,
  ChatAttachmentTypeSchema,
  ChatHandoverSuggestedPolicySchema,
  ChatHandoverSummaryCardSchema,
  ChatMessageDtoSchema,
  ChatMessageSchema,
  ChatPiiType,
  ChatPiiTypeSchema,
  ChatPolicySuggestionsResponseSchema,
  ChatReceiptAttachmentSchema,
  ChatSessionDekStatus,
  ChatSessionDekStatusSchema,
  ChatSessionDetailDtoSchema,
  ChatSessionDetailSchema,
  ChatSessionDtoSchema,
  ChatSessionSummarySchema,
  CryptoShredSessionRequestSchema,
  CryptoShredSessionResponseSchema,
  GuestOrderOtpSendRequestSchema,
  GuestOrderOtpSendResponseSchema,
  GuestOrderOtpVerifyRequestSchema,
  GuestOrderVerifyResponseSchema,
  HTTP_HEADERS,
  OrderPaymentReconciliationSchema,
  OrderReturnPolicyEvaluationSchema,
  PII_MASK_TYPES,
  PiiMaskType,
  PiiMaskTypeSchema,
  ReceiptForensicsVerdict,
  ReceiptForensicsVerdictSchema,
  ReceiptOcrExtractedSchema,
  ReceiptOcrMode,
  ReceiptOcrModeSchema,
  VerifiedOrderProofContextSchema,
} from './index';

describe('@atelier/contracts — SafeCSKH Copilot Phase 1 Contracts', () => {
  it('supports BANK_BALANCE in PII mask types and adds guest order HTTP headers', () => {
    expect(ChatPiiType.BANK_BALANCE).toBe('BANK_BALANCE');
    expect(PiiMaskType.BANK_BALANCE).toBe('BANK_BALANCE');
    expect(ChatPiiTypeSchema.parse('BANK_BALANCE')).toBe('BANK_BALANCE');
    expect(PiiMaskTypeSchema.parse('BANK_BALANCE')).toBe('BANK_BALANCE');
    expect(PII_MASK_TYPES).toContain('BANK_BALANCE');
    expect(PII_MASK_TYPES).toHaveLength(7);

    expect(HTTP_HEADERS.GUEST_ORDER_TOKEN).toBe('x-guest-order-token');
    expect(HTTP_HEADERS.VERIFIED_ORDER_CODE).toBe('x-verified-order-code');
    expect(HTTP_HEADERS.GUEST_SESSION_ID).toBe('X-Guest-Session-Id');
  });

  it('validates receipt forensics, handover summary card, and session/message extensions', () => {
    for (const v of Object.values(ChatAttachmentType)) {
      expect(ChatAttachmentTypeSchema.parse(v)).toBe(v);
    }
    for (const v of Object.values(ReceiptForensicsVerdict)) {
      expect(ReceiptForensicsVerdictSchema.parse(v)).toBe(v);
    }
    for (const v of Object.values(ReceiptOcrMode)) {
      expect(ReceiptOcrModeSchema.parse(v)).toBe(v);
    }
    for (const v of Object.values(ChatSessionDekStatus)) {
      expect(ChatSessionDekStatusSchema.parse(v)).toBe(v);
    }

    const ocr = ReceiptOcrExtractedSchema.parse({
      detectedAmountVnd: 1_250_000,
      detectedOrderCode: 'ORD-2026-0042',
      detectedBankName: 'MB Bank',
      detectedTxRef: 'FT261217000999',
    });
    expect(ocr.maskedAccountHints).toEqual([]);

    const attachment = ChatReceiptAttachmentSchema.parse({
      id: 'att-001',
      sessionId: 'sess-001',
      messageId: 'msg-001',
      attachmentType: 'BANK_RECEIPT',
      orderCode: 'ORD-2026-0042',
      mimeType: 'image/jpeg',
      byteSize: 184_320,
      imageUrl: 'http://127.0.0.1:9000/atelier-public/raw/payment-advice/att-001/slip.jpg',
      phashHex: 'a1b2c3d4e5f60718',
      duplicateOfAttachmentId: null,
      duplicateOfOrderCode: null,
      phashHammingDistance: null,
      exifSuspicious: false,
      ocrMode: 'RAPIDOCR_ONNX_CPU',
      ocrExtracted: ocr,
      expectedAmountVnd: 1_250_000,
      amountDiscrepancyVnd: 0,
      forensicsVerdict: 'CLEAN',
      createdAt: '2026-12-17T09:00:00.000Z',
    });
    expect(attachment.exifFlags).toEqual([]);
    expect(attachment.redactedBoxCount).toBe(0);

    const suggestedPolicy = ChatHandoverSuggestedPolicySchema.parse({
      docId: 'rag_doc_late_payment',
      title: 'Chính sách xử lý thanh toán trễ & hoàn tiền SePay',
      excerpt: 'Đơn quá hạn vẫn chuyển khoản sẽ được chuyển sang LATE_PAYMENT_NEEDS_REFUND.',
      score: 0.91,
    });

    const summaryCard = ChatHandoverSummaryCardSchema.parse({
      orderCode: 'ORD-2026-0042',
      orderStatus: 'LATE_PAYMENT_NEEDS_REFUND',
      paymentStatus: 'LATE_SUCCEEDED',
      issueCategory: 'PAYMENT_DISPUTE',
      riskLevel: 'HIGH',
      keyFacts: ['Khách chuyển khoản đúng 1.250.000đ sau khi đơn hết hạn'],
      forensicsAlerts: [],
      suggestedPolicies: [suggestedPolicy],
      draftAgentReply: 'Em đã tiếp nhận biên lai và kiểm tra giao dịch cho đơn ORD-2026-0042.',
      generatedAt: '2026-12-17T09:01:00.000Z',
    });
    expect(summaryCard.riskLevel).toBe('HIGH');

    const session = ChatSessionSummarySchema.parse({
      id: 'sess-001',
      sessionCode: 'CHT-20261217-0001',
      channel: 'STOREFRONT',
      status: 'AGENT_HANDLING',
      handoverLockedOneWay: true,
      handoverLockReason: 'Tranh chấp thanh toán biên lai SePay',
      handoverSummary: summaryCard,
      dekStatus: 'ACTIVE',
      dekShreddedAt: null,
      createdAt: '2026-12-17T08:55:00.000Z',
      updatedAt: '2026-12-17T09:01:00.000Z',
    });
    expect(ChatSessionDtoSchema.parse(session).handoverLockedOneWay).toBe(true);

    const msg = ChatMessageSchema.parse({
      id: 'msg-001',
      sessionId: 'sess-001',
      seqNo: 1,
      senderType: 'USER',
      contentRedacted: 'Em gửi biên lai chuyển khoản đơn ORD-2026-0042',
      attachments: [attachment],
      createdAt: '2026-12-17T09:00:00.000Z',
    });
    expect(ChatMessageDtoSchema.parse(msg).attachments).toHaveLength(1);

    const detail = ChatSessionDetailSchema.parse({
      session,
      messages: [msg],
      attachments: [attachment],
    });
    expect(ChatSessionDetailDtoSchema.parse(detail).attachments).toHaveLength(1);
  });

  it('validates Guest OTP, Reconciliation, Crypto-Shredding, Policy Suggestions, and Audit Hash Chain', () => {
    expect(
      GuestOrderOtpSendRequestSchema.parse({
        sessionId: 'sess-guest-1',
        orderCode: 'ORD-2026-0042',
        contact: '0901234567',
      }).orderCode,
    ).toBe('ORD-2026-0042');

    expect(
      GuestOrderOtpSendResponseSchema.parse({
        sent: true,
        orderCode: 'ORD-2026-0042',
        maskedEmail: 'n***@example.com',
        expiresInSeconds: 300,
      }).expiresInSeconds,
    ).toBe(300);

    expect(
      GuestOrderOtpVerifyRequestSchema.parse({
        sessionId: 'sess-guest-1',
        orderCode: 'ORD-2026-0042',
        otp: '123456',
      }).otp,
    ).toBe('123456');
    expect(() =>
      GuestOrderOtpVerifyRequestSchema.parse({
        sessionId: 'sess-guest-1',
        orderCode: 'ORD-2026-0042',
        otp: '12ab56',
      }),
    ).toThrow();

    expect(
      GuestOrderVerifyResponseSchema.parse({
        verified: true,
        guestOrderToken: 'payload.sig',
        orderCode: 'ORD-2026-0042',
        maskedEmail: 'n***@example.com',
        expiresAt: '2026-12-17T09:30:00.000Z',
      }).verified,
    ).toBe(true);

    const recon = OrderPaymentReconciliationSchema.parse({
      orderCode: 'ORD-2026-0042',
      orderStatus: 'LATE_PAYMENT_NEEDS_REFUND',
      paymentMethod: 'VIETQR',
      paymentStatus: 'LATE_SUCCEEDED',
      expectedAmountVnd: 1_250_000,
      paidAmountVnd: 1_250_000,
      discrepancyVnd: 0,
      isLatePaymentNeedsRefund: true,
      sepaySyncedNow: true,
      rmaSummary: { count: 0, latestStatus: null },
      recommendedAction: 'ESCALATE_REFUND_REVIEW',
    });
    expect(recon.isLatePaymentNeedsRefund).toBe(true);

    const shredReq = CryptoShredSessionRequestSchema.parse({
      reason: 'Khách yêu cầu xóa dữ liệu cá nhân theo Nghị định 13',
    });
    expect(shredReq.purgeReceiptImages).toBe(false);

    const shredRes = CryptoShredSessionResponseSchema.parse({
      sessionId: 'sess-001',
      shredded: true,
      dekStatus: 'SHREDDED',
      shreddedAt: '2026-12-17T09:10:00.000Z',
      purgedAttachmentCount: 1,
      auditLogId: 'audit-001',
    });
    expect(shredRes.dekStatus).toBe('SHREDDED');

    const policyRes = ChatPolicySuggestionsResponseSchema.parse({
      sessionId: 'sess-001',
      queryUsed: 'chính sách hoàn tiền thanh toán trễ',
      suggestedPolicies: [
        {
          docId: 'rag_doc_01',
          title: 'Hoàn tiền thanh toán trễ',
          excerpt: 'Hoàn tiền trong 1-3 ngày làm việc.',
          score: 0.88,
        },
      ],
      draftAgentReply: 'TryVibe sẽ hỗ trợ hoàn tiền trong 1-3 ngày làm việc.',
      generatedAt: '2026-12-17T09:05:00.000Z',
    });
    expect(policyRes.suggestedPolicies).toHaveLength(1);

    const auditLog = AuditLogSchema.parse({
      id: 'aud-001',
      actorId: 'usr-admin-1',
      actorType: 'USER',
      action: 'CHATBOT_PII_CRYPTO_SHREDDED',
      resourceType: 'chat_session',
      resourceId: 'sess-001',
      correlationId: 'corr-001',
      metadata: {},
      chainSeq: 42,
      prevHash: '0'.repeat(64),
      entryHash: 'a'.repeat(64),
      hashVersion: 1,
      createdAt: '2026-12-17T09:10:00.000Z',
    });
    expect(AuditLogDtoSchema.parse(auditLog).chainSeq).toBe(42);

    const chainVerify = AuditChainVerifyResultSchema.parse({
      valid: true,
      checkedCount: 42,
      legacyUnchainedCount: 10,
      headSeq: 42,
      headHash: 'a'.repeat(64),
      firstBrokenSeq: null,
      firstBrokenId: null,
      brokenReason: null,
      verifiedAt: '2026-12-17T09:12:00.000Z',
    });
    expect(chainVerify.valid).toBe(true);
  });

  it('validates deterministic BFF proof metrics & appliedRuleIds with 100% backwards-compatible defaults', () => {
    const legacyPolicy = OrderReturnPolicyEvaluationSchema.parse({
      windowDays: 7,
      daysSinceDelivery: 3,
      eligible: true,
      reasonCode: 'ELIGIBLE',
      eligibleItemCount: 1,
      totalRemainingReturnableQty: 1,
      summaryVi: 'Còn 4 ngày đổi trả.',
    });
    expect(legacyPolicy.remainingReturnDays).toBeNull();
    expect(legacyPolicy.hasFlashSaleOrRestrictedItem).toBe(false);

    const legacyContext = VerifiedOrderProofContextSchema.parse({
      matched: true,
      matchedBy: 'ORDER_CODE',
      matchedReference: 'ORD-2026-0042',
      orderCode: 'ORD-2026-0042',
      orderStatus: 'DELIVERED',
      paymentStatus: 'SUCCEEDED',
      grandTotalVnd: 1_250_000,
      paidAt: '2026-12-15T08:00:00.000Z',
      deliveredAt: '2026-12-17T08:00:00.000Z',
      loyaltyTier: 'SILVER',
      returnPolicy: legacyPolicy,
      items: [],
      checkedAt: '2026-12-20T08:00:00.000Z',
    });
    expect(legacyContext.receiptNumber).toBeNull();
    expect(legacyContext.einvoiceNumber).toBeNull();
    expect(legacyContext.extractedAmountVnd).toBeNull();
    expect(legacyContext.amountMatched).toBeNull();
    expect(legacyContext.amountDiffVnd).toBeNull();
    expect(legacyContext.appliedRuleIds).toEqual([]);

    const enrichedContext = VerifiedOrderProofContextSchema.parse({
      ...legacyContext,
      receiptNumber: 'BL-2026-0088',
      einvoiceNumber: '1C26TTR00001234',
      extractedAmountVnd: 1_200_000,
      amountMatched: false,
      amountDiffVnd: -50_000,
      appliedRuleIds: [
        'RULE_PROOF_VALIDATION',
        'RULE_RETURN_EXCHANGE_POLICY',
        'RULE_ORDER_MISMATCH_TROUBLESHOOTING',
      ],
      returnPolicy: {
        ...legacyPolicy,
        remainingReturnDays: -2,
        hasFlashSaleOrRestrictedItem: true,
      },
    });
    expect(enrichedContext.returnPolicy.remainingReturnDays).toBe(-2);
    expect(enrichedContext.returnPolicy.hasFlashSaleOrRestrictedItem).toBe(true);
    expect(enrichedContext.receiptNumber).toBe('BL-2026-0088');
    expect(enrichedContext.einvoiceNumber).toBe('1C26TTR00001234');
    expect(enrichedContext.extractedAmountVnd).toBe(1_200_000);
    expect(enrichedContext.amountMatched).toBe(false);
    expect(enrichedContext.amountDiffVnd).toBe(-50_000);
    expect(enrichedContext.appliedRuleIds).toContain('RULE_ORDER_MISMATCH_TROUBLESHOOTING');
  });
});
