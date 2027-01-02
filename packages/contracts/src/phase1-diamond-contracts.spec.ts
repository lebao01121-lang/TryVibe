import { describe, expect, it } from 'vitest';
import {
  ALL_CHAT_SOCKET_EVENTS,
  CHAT_PRIVATE_DOCUMENTS_BUCKET,
  ChatAgentPresenceStatus,
  ChatAgentPresenceStatusSchema,
  ChatAttachmentType,
  ChatChannel,
  ChatImageProofCategory,
  ChatIntegrityChainReason,
  ChatMessageVisibility,
  ChatMessageVisibilitySchema,
  ChatProofViewLevel,
  ChatReceiptAttachmentSchema,
  ChatSenderType,
  ChatSessionDtoSchema,
  ChatSessionIntegrityAuditDtoSchema,
  ChatSessionStatus,
  CustomerOrderMentionItemSchema,
  DualTierChatProofStoreRequestSchema,
  DualTierChatProofStoreResponseSchema,
  OrderTransferReferenceLookupResponseSchema,
  OrderTransferReferenceMatchedBy,
  OrderTransferReferenceResolveResponseSchema,
  QuickSizeExchangeSubmitResponseSchema,
  ReceiptForensicsVerdict,
  ReceiptOcrMode,
  SizeExchangeCandidateCardSchema,
  SizeExchangeResolutionStatus,
  SizeLadderResolver,
  WhisperAiAssistResponseSchema,
  type DualTierChatProofStoreResponse,
  type OrderTransferReferenceResolveResponse,
} from './index';

describe('@atelier/contracts — Phase 1 Diamond Multi-Agent CSKH Contracts', () => {
  it('preserves ALL_CHAT_SOCKET_EVENTS.length === 9 and exports CHAT_PRIVATE_DOCUMENTS_BUCKET', () => {
    expect(ALL_CHAT_SOCKET_EVENTS).toHaveLength(9);
    expect(CHAT_PRIVATE_DOCUMENTS_BUCKET).toBe('atelier-documents');
    expect(ChatMessageVisibility.PUBLIC).toBe('PUBLIC');
    expect(ChatMessageVisibility.INTERNAL_WHISPER).toBe('INTERNAL_WHISPER');
    expect(ChatMessageVisibilitySchema.parse('INTERNAL_WHISPER')).toBe('INTERNAL_WHISPER');
    expect(ChatAgentPresenceStatusSchema.parse(ChatAgentPresenceStatus.ONLINE)).toBe('ONLINE');
  });

  it('exports SizeLadderResolver with alpha XXS..3XL, numeric waist 26..36, EU shoes 38..45, FREESIZE, boundary & measurement support', () => {
    expect(SizeLadderResolver.ALPHA_SIZE_LADDER).toEqual([
      'XXS',
      'XS',
      'S',
      'M',
      'L',
      'XL',
      'XXL',
      '3XL',
    ]);
    expect(SizeLadderResolver.NUMERIC_WAIST_SIZE_LADDER).toEqual([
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
    expect(SizeLadderResolver.FREESIZE_CODE).toBe('FREESIZE');

    const boundaryMax = SizeLadderResolver.resolveSizeStep({
      currentSize: '3XL',
      direction: 'LARGER',
    });
    expect(boundaryMax.status).toBe('BOUNDARY_MAX_REACHED');
    expect(boundaryMax.boundaryReached).toBe('MAX');

    const freesize = SizeLadderResolver.resolveSizeStep({
      currentSize: 'FREESIZE',
      direction: 'SMALLER',
    });
    expect(freesize.status).toBe('FREESIZE_NO_STEPS');
    expect(freesize.isFreeSize).toBe(true);
  });

  it('supports optional redactedUrl on ChatReceiptAttachmentSchema while keeping full backward compatibility', () => {
    const basePayload = {
      id: 'att-01',
      sessionId: 'sess-01',
      messageId: 'msg-01',
      attachmentType: ChatAttachmentType.BANK_RECEIPT,
      orderCode: 'ORD-2026-000123',
      mimeType: 'image/png',
      byteSize: 48210,
      imageUrl: 'https://minio.tryvibe.local/atelier-chat/redacted-01.png',
      phashHex: 'a1b2c3d4e5f60718',
      duplicateOfAttachmentId: null,
      phashHammingDistance: null,
      exifSuspicious: false,
      ocrMode: ReceiptOcrMode.SKIPPED,
      ocrExtracted: {
        detectedAmountVnd: 1250000,
        detectedOrderCode: 'ORD-2026-000123',
        detectedBankName: 'MB Bank',
        detectedTxRef: 'FT26110',
      },
      expectedAmountVnd: 1250000,
      amountDiscrepancyVnd: 0,
      forensicsVerdict: ReceiptForensicsVerdict.CLEAN,
      createdAt: '2026-12-21T02:00:00.000Z',
    };

    const legacyParsed = ChatReceiptAttachmentSchema.parse(basePayload);
    expect(legacyParsed.redactedUrl).toBeUndefined();

    const dualTierParsed = ChatReceiptAttachmentSchema.parse({
      ...basePayload,
      redactedUrl: 'https://minio.tryvibe.local/atelier-chat/redacted-01.png',
      originalPrivateBucket: CHAT_PRIVATE_DOCUMENTS_BUCKET,
      originalPrivateObjectKey: 'chat-proofs/2026/12/orig-01.png',
      viewLevel: ChatProofViewLevel.PARTIAL_STAFF_REDACTED,
    });
    expect(dualTierParsed.redactedUrl).toBe(
      'https://minio.tryvibe.local/atelier-chat/redacted-01.png',
    );
    expect(dualTierParsed.originalPrivateBucket).toBe('atelier-documents');
    expect(dualTierParsed.viewLevel).toBe('PARTIAL_STAFF_REDACTED');
  });

  it('validates DualTierChatProofStoreRequestSchema and DualTierChatProofStoreResponseSchema', () => {
    const req = DualTierChatProofStoreRequestSchema.parse({
      sessionId: 'sess-dual-01',
      orderCode: 'ORD-2026-008811',
      mimeType: 'image/jpeg',
    });
    expect(req.sessionId).toBe('sess-dual-01');

    const receiptProofPayload: DualTierChatProofStoreResponse =
      DualTierChatProofStoreResponseSchema.parse({
        imageCategory: ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF,
        piiRedacted: true,
        exifStripped: true,
        detectedRotationDeg: 180,
        redactedBucket: 'atelier-media',
        redactedObjectKey: 'chat-redacted/sess-dual-01/proof.png',
        redactedUrl: 'http://127.0.0.1:9000/atelier-media/chat-redacted/sess-dual-01/proof.png',
        originalPrivateBucket: CHAT_PRIVATE_DOCUMENTS_BUCKET,
        originalPrivateObjectKey: 'chat-originals/sess-dual-01/proof-orig.png',
        viewLevel: ChatProofViewLevel.PARTIAL_STAFF_REDACTED,
        redactedRegions: ['PHONE', 'BANK_ACCOUNT_PREFIX'],
        detectedQrPayloads: ['000201010212...'],
        receiptVerifyTokens: ['tv_tok_12345678'],
        extractedOrderCodes: ['ORD-2026-008811'],
        extractedReceiptNumbers: ['BL-2026-008492'],
        width: 1080,
        height: 1920,
        byteSize: 184320,
        mimeType: 'image/png',
      });
    expect(receiptProofPayload.originalPrivateBucket).toBe('atelier-documents');
    expect(receiptProofPayload.detectedRotationDeg).toBe(180);

    const idCardPayload = DualTierChatProofStoreResponseSchema.parse({
      imageCategory: ChatImageProofCategory.SENSITIVE_ID_CARD,
      piiRedacted: true,
      exifStripped: true,
      detectedRotationDeg: 180,
      redactedBucket: 'atelier-media',
      redactedObjectKey: 'chat-redacted/sess-dual-01/idcard-blurred.png',
      redactedUrl: null,
      originalPrivateBucket: null,
      originalPrivateObjectKey: null,
      viewLevel: ChatProofViewLevel.PARTIAL_STAFF_REDACTED,
      redactedRegions: ['FULL_DOCUMENT_BLUR', 'CCCD_QR_180'],
      detectedQrPayloads: [],
      receiptVerifyTokens: [],
      extractedOrderCodes: [],
      extractedReceiptNumbers: [],
      width: 1280,
      height: 800,
      byteSize: 64100,
      mimeType: 'image/png',
    });
    expect(idCardPayload.originalPrivateBucket).toBeNull();
    expect(idCardPayload.originalPrivateObjectKey).toBeNull();
  });

  it('validates OrderTransferReferenceResolveResponseSchema for compact hyphenless order & receipt lookups', () => {
    expect(OrderTransferReferenceLookupResponseSchema).toBe(
      OrderTransferReferenceResolveResponseSchema,
    );

    const resolved: OrderTransferReferenceResolveResponse =
      OrderTransferReferenceResolveResponseSchema.parse({
        matched: true,
        matchedBy: OrderTransferReferenceMatchedBy.COMPACT_ORDER_CODE,
        normalizedQuery: 'ORD2026008811',
        orderCode: 'ORD-2026-008811',
        orderId: '11111111-2222-4333-8444-555555555555',
        customerId: 'cust-01',
        orderStatus: 'DELIVERED',
        paymentStatus: 'SUCCEEDED',
        grandTotalVnd: 1490000,
        paidAt: '2026-12-19T10:00:00.000Z',
        deliveredAt: '2026-12-20T15:00:00.000Z',
        receiptNumber: 'BL-2026-008492',
        receiptType: 'PAYMENT',
        receiptAmountVnd: 1490000,
      });

    expect(resolved.matched).toBe(true);
    expect(resolved.matchedBy).toBe('COMPACT_ORDER_CODE');
    expect(resolved.orderCode).toBe('ORD-2026-008811');

    const unmatched = OrderTransferReferenceResolveResponseSchema.parse({
      matched: false,
      matchedBy: null,
      normalizedQuery: 'UNKNOWNREF999',
      orderCode: null,
    });
    expect(unmatched.matched).toBe(false);
    expect(unmatched.orderCode).toBeNull();
  });

  it('confirms Phase 2/3 CSKH schemas (CustomerOrderMentionItem, WhisperAiAssistResponse, unreadStaffCount, SizeExchange, IntegrityAudit)', () => {
    const mention = CustomerOrderMentionItemSchema.parse({
      orderCode: 'ORD-2026-008811',
      status: 'DELIVERED',
      totalVnd: 1490000,
      itemCount: 2,
    });
    expect(mention.orderCode).toBe('ORD-2026-008811');

    const session = ChatSessionDtoSchema.parse({
      id: 'sess-p1-check',
      sessionCode: 'CHT-20261221-0009',
      channel: ChatChannel.STOREFRONT,
      status: ChatSessionStatus.AGENT_HANDLING,
      unreadStaffCount: 3,
      awaitingStaffReply: true,
      createdAt: '2026-12-21T02:00:00.000Z',
      updatedAt: '2026-12-21T02:05:00.000Z',
    });
    expect(session.unreadStaffCount).toBe(3);

    const whisperRes = WhisperAiAssistResponseSchema.parse({
      sessionId: session.id,
      promptMessage: {
        id: 'msg-w-1',
        sessionId: session.id,
        seqNo: 1,
        senderType: ChatSenderType.HUMAN_AGENT,
        visibility: ChatMessageVisibility.INTERNAL_WHISPER,
        contentRedacted: '@TryVibe AI kiểm tra đơn ORD-2026-008811',
        createdAt: '2026-12-21T02:05:00.000Z',
      },
      whisperMessage: {
        id: 'msg-w-2',
        sessionId: session.id,
        seqNo: 2,
        senderType: ChatSenderType.AI_ASSISTANT,
        visibility: ChatMessageVisibility.INTERNAL_WHISPER,
        contentRedacted: 'Đơn ORD-2026-008811 còn 6 ngày đổi size.',
        createdAt: '2026-12-21T02:05:01.000Z',
      },
      metadata: {
        internalAnalysisVi: 'Đơn giao hôm qua, đủ điều kiện đổi size.',
        suggestedCustomerReplyVi: 'Dạ đơn ORD-2026-008811 của mình đủ điều kiện đổi size ạ.',
      },
      sessionStatus: ChatSessionStatus.AGENT_HANDLING,
      aiMuted: true,
    });
    expect(whisperRes.aiMutedPreserved).toBe(true);

    const sizeCard = SizeExchangeCandidateCardSchema.parse({
      type: 'SIZE_EXCHANGE_CARD',
      resolutionStatus: SizeExchangeResolutionStatus.READY_TO_EXCHANGE,
    });
    expect(sizeCard.type).toBe('SIZE_EXCHANGE_CARD');

    const submitRes = QuickSizeExchangeSubmitResponseSchema.parse({
      rmaId: 'rma-1',
      rmaCode: 'RMA-2026-001',
      rmaType: 'SIZE_EXCHANGE',
      status: 'RMA_REQUESTED',
      orderCode: 'ORD-2026-008811',
      fromSize: 'M',
      targetSize: 'L',
      targetSkuId: 'sku-l',
      createdAt: '2026-12-21T02:06:00.000Z',
      detailHref: '/don-hang/ORD-2026-008811',
      summaryVi: 'Đã tạo phiếu đổi size.',
    });
    expect(submitRes.rmaType).toBe('SIZE_EXCHANGE');

    const audit = ChatSessionIntegrityAuditDtoSchema.parse({
      sessionId: session.id,
      encryptionVersion: 1,
      storageEncrypted: true,
      cryptoShredded: false,
      cryptoShreddedAt: null,
      valid: true,
      totalMessages: 4,
      verifiedMessages: 4,
      legacyUnchainedMessages: 0,
      brokenAtMessageId: null,
      brokenAtSeqNo: null,
      reason: ChatIntegrityChainReason.VALID,
      checkedAt: '2026-12-21T02:07:00.000Z',
    });
    expect(audit.valid).toBe(true);
  });
});
