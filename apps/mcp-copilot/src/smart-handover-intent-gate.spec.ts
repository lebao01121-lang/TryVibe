import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ATELIER_RAG_KNOWLEDGE_DOCS } from '@atelier/ai-harness';
import {
  AbuseRestrictionLevel,
  CHAT_SOCKET_EVENTS,
  ChatAttachmentType,
  ChatImageProofCategory,
  ChatSenderType,
  ChatSessionStatus,
  CustomerLegitimacyVerdict,
  CustomerOrderProfileIdentityState,
  CustomerOrderProfileRecommendedAction,
  OrderReturnEligibilityReason,
  ReceiptForensicsVerdict,
  ReceiptOcrMode,
  Role,
  SmartHandoverTrigger,
  VerifiedOrderProofMatchedBy,
  type ChatHandoverSummaryCard,
  type ChatReceiptAttachment,
  type ChatSessionDTO,
  type ChatSessionDetailDTO,
  type CustomerOrderProfile,
  type InternalChatRealtimeEvent,
  type VerifiedOrderProofContext,
} from '@atelier/contracts';
import { loadConfig } from './config.js';
import { createMcpCopilotServer, type McpCopilotApp } from './server.js';
import {
  formatLegitimatePickOrderReplyVi,
  formatUnownedOrFabricatedOrderReplyVi,
  formatUnverifiedGuestOrderClaimReplyVi,
  formatZeroOrderAccountReplyVi,
  shouldEscalateToHumanAgent,
} from './smart-handover-gate.js';

const FORBIDDEN_CUSTOMER_TECH_TERMS = [
  'qwen',
  'ollama',
  'pgvector',
  'ai_muted',
  'no_grounded_evidence',
];

function assertNoForbiddenTechLeak(text: string): void {
  const lower = text.toLowerCase();
  for (const term of FORBIDDEN_CUSTOMER_TECH_TERMS) {
    expect(lower).not.toContain(term);
  }
  expect(text).not.toMatch(/\b(?:MCP|RAG|PII|ERP)\b/);
}

describe('Test 4 — Smart Handover Intent Gate, 4-Group Image Classification, Verified Order Proof & Customer Resume-AI (PGlite)', () => {
  const testDataDir = resolve(
    process.cwd(),
    '../../.project-data/tmp',
    `smart-handover-spec-${randomUUID().slice(0, 8)}`,
  );
  const internalSecret = 'smart-handover-test-secret';
  const piiSecret = 'smart-handover-kek-secret';
  const emittedEvents: InternalChatRealtimeEvent[] = [];

  let app: McpCopilotApp;
  let baseUrl: string;

  const eligibleOrderContext: VerifiedOrderProofContext = {
    matched: true,
    matchedBy: VerifiedOrderProofMatchedBy.RECEIPT_NUMBER,
    matchedReference: 'BL-2026-008492',
    orderCode: 'ORD-2026-001234',
    orderStatus: 'DELIVERED',
    paymentStatus: 'PAID',
    grandTotalVnd: 1_790_000,
    paidAt: '2026-12-15T08:00:00.000Z',
    deliveredAt: '2026-12-17T10:00:00.000Z',
    loyaltyTier: 'SILVER',
    returnPolicy: {
      windowDays: 7,
      daysSinceDelivery: 3,
      eligible: true,
      reasonCode: OrderReturnEligibilityReason.ELIGIBLE,
      eligibleItemCount: 1,
      totalRemainingReturnableQty: 1,
      summaryVi: 'Đơn hàng đủ điều kiện đổi trả trong hạn 7 ngày (đã nhận 3 ngày).',
    },
    items: [
      {
        orderItemId: 'oi_001',
        productId: 'prod_blazer_01',
        productName: 'Áo Blazer Linen Dáng Suông',
        skuCode: 'AT-AOBLLI-C1-M',
        variantLabel: 'Kem / M',
        size: 'M',
        color: 'Kem',
        qty: 1,
        cancelledQty: 0,
        existingRmaQty: 0,
        remainingReturnableQty: 1,
        isReturnable: true,
        unitPriceVnd: 1_790_000,
      },
    ],
    checkedAt: '2026-12-20T09:00:00.000Z',
  };

  const expiredOrderContext: VerifiedOrderProofContext = {
    matched: true,
    matchedBy: VerifiedOrderProofMatchedBy.ORDER_CODE,
    matchedReference: 'ORD-2026-000888',
    orderCode: 'ORD-2026-000888',
    orderStatus: 'DELIVERED',
    paymentStatus: 'PAID',
    grandTotalVnd: 1_290_000,
    paidAt: '2026-12-01T08:00:00.000Z',
    deliveredAt: '2026-12-05T09:00:00.000Z',
    loyaltyTier: 'BRONZE',
    returnPolicy: {
      windowDays: 7,
      daysSinceDelivery: 15,
      eligible: false,
      reasonCode: OrderReturnEligibilityReason.WINDOW_EXPIRED,
      eligibleItemCount: 0,
      totalRemainingReturnableQty: 1,
      summaryVi: 'Đơn hàng đã quá hạn đổi trả 7 ngày kể từ ngày giao hàng (15 ngày).',
    },
    items: [
      {
        orderItemId: 'oi_002',
        productId: 'prod_shirt_01',
        productName: 'Áo Sơ Mi Lụa Cổ Đức',
        skuCode: 'AT-SOMI-TR-S',
        variantLabel: 'Trắng ngà / S',
        size: 'S',
        color: 'Trắng ngà',
        qty: 1,
        cancelledQty: 0,
        existingRmaQty: 0,
        remainingReturnableQty: 1,
        isReturnable: true,
        unitPriceVnd: 1_290_000,
      },
    ],
    checkedAt: '2026-12-20T09:00:00.000Z',
  };

  const unmatchedOrderContext: VerifiedOrderProofContext = {
    matched: false,
    matchedBy: null,
    matchedReference: null,
    orderCode: null,
    orderStatus: null,
    paymentStatus: null,
    grandTotalVnd: null,
    paidAt: null,
    deliveredAt: null,
    loyaltyTier: null,
    returnPolicy: {
      windowDays: 7,
      daysSinceDelivery: null,
      eligible: false,
      reasonCode: OrderReturnEligibilityReason.ORDER_NOT_FOUND,
      eligibleItemCount: 0,
      totalRemainingReturnableQty: 0,
      summaryVi: 'Chưa tìm thấy đơn hàng khớp với mã trên chứng từ.',
    },
    items: [],
    checkedAt: '2026-12-20T09:00:00.000Z',
  };

  async function reqJson<T = Record<string, unknown>>(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    options: {
      body?: unknown;
      headers?: Record<string, string>;
    } = {},
  ): Promise<{
    status: number;
    json: {
      success: boolean;
      data?: T;
      error?: { code?: string; message?: string; details?: Record<string, unknown> };
    };
  }> {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        Accept: 'application/json',
        'x-internal-secret': internalSecret,
        ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(options.headers ?? {}),
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    const json = (await res.json()) as {
      success: boolean;
      data?: T;
      error?: { code?: string; message?: string; details?: Record<string, unknown> };
    };
    return { status: res.status, json };
  }

  async function createGuestSession(guestId: string): Promise<string> {
    const res = await reqJson<{ session: { id: string } }>(
      'POST',
      '/internal/chatbot/storefront/sessions',
      {
        body: { guestSessionId: guestId },
        headers: { 'x-guest-session-id': guestId },
      },
    );
    expect(res.status).toBe(201);
    return res.json.data!.session.id;
  }

  beforeAll(async () => {
    mkdirSync(testDataDir, { recursive: true });
    const baseCfg = loadConfig();
    app = createMcpCopilotServer(
      {
        ...baseCfg,
        port: 0,
        host: '127.0.0.1',
        bffUrl: 'http://127.0.0.1:1',
        redisUrl: 'redis://127.0.0.1:1',
        ragVectorDatabaseUrl: '',
        ragDataDirRoot: testDataDir,
        ragDbName: 'rag_vector_db_smart_handover',
        ollamaOfflineMode: true,
        internalServiceSecret: internalSecret,
        piiEncryptionSecret: piiSecret,
        piiRetentionIntervalMs: 0,
      },
      {
        disableHttpRealtimeCallback: true,
        lifecycleSweepIntervalMs: 0,
        onRealtimeEvent: (ev) => {
          emittedEvents.push(ev);
        },
      },
    );

    await app.ragService.initPersistence();
    for (const doc of ATELIER_RAG_KNOWLEDGE_DOCS) {
      await app.ragService.createDocument({
        id: doc.id,
        title: doc.title,
        content: doc.content,
        category: doc.category ?? doc.domain,
        domain: doc.domain,
        sourceUri: doc.sourceUri,
        metadata: doc.metadata,
        updatedBy: 'smart-handover-seed',
      });
    }

    await new Promise<void>((resolveListen) => {
      app.server.listen(0, '127.0.0.1', () => resolveListen());
    });
    const addr = app.server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  }, 90_000);

  afterAll(async () => {
    await new Promise<void>((resolveClose) => {
      app.server.close(() => resolveClose());
    });
    await app.close();
    rmSync(testDataDir, { recursive: true, force: true });
  });

  // ===========================================================================
  // 1. Pure Unit Tests for `shouldEscalateToHumanAgent()` + Zero Transactional DB
  // ===========================================================================
  it('enforces the 3 strict Smart Handover triggers and guarantees transactionalDbConnections === 0', async () => {
    const healthRes = await fetch(`${baseUrl}/health`);
    const health = (await healthRes.json()) as {
      metadata?: { transactionalDbConnections?: number };
    };
    expect(healthRes.status).toBe(200);
    expect(health.metadata?.transactionalDbConnections).toBe(0);

    // NEVER escalates on ANY attachment upload event across all 4 categories
    for (const cat of [
      ChatImageProofCategory.SENSITIVE_ID_CARD,
      ChatImageProofCategory.INVALID_OR_UNREADABLE,
      ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF,
      ChatImageProofCategory.GARMENT_PHOTO,
    ]) {
      const dec = shouldEscalateToHumanAgent({
        isAttachmentUploadEvent: true,
        imageCategory: cat,
        explicitButtonRequest: true,
        verifiedOrderContext: eligibleOrderContext,
        isPaidButCancelledErpConfirmed: true,
      });
      expect(dec.shouldEscalate).toBe(false);
      expect(dec.trigger).toBe(SmartHandoverTrigger.NONE);
    }

    // (a) CUSTOMER_EXPLICIT_REQUEST via button & explicit Vietnamese/English phrases
    expect(
      shouldEscalateToHumanAgent({ explicitButtonRequest: true }),
    ).toEqual(
      expect.objectContaining({
        shouldEscalate: true,
        trigger: SmartHandoverTrigger.CUSTOMER_EXPLICIT_REQUEST,
        canCustomerResumeAi: true,
      }),
    );

    for (const phrase of [
      'Cho tôi gặp chuyên viên CSKH hỗ trợ trực tiếp',
      'Kết nối nhân viên giúp mình nhé',
      'Tôi muốn nói chuyện với người thật',
      '/handover',
      'Nhờ chuyên viên CSKH hỗ trợ',
    ]) {
      const dec = shouldEscalateToHumanAgent({ messageText: phrase });
      expect(dec.shouldEscalate).toBe(true);
      expect(dec.trigger).toBe(SmartHandoverTrigger.CUSTOMER_EXPLICIT_REQUEST);
      expect(dec.canCustomerResumeAi).toBe(true);
    }

    // MUST NOT false-trigger on normal product/order/delivery questions
    for (const normalQuestion of [
      'Chính sách đổi trả của TryVibe là bao nhiêu ngày?',
      'Áo blazer linen còn size M không?',
      'Nhân viên giao hàng chưa gọi điện cho tôi',
      'Tôi muốn xem đơn hàng ORD-2026-001234',
      'Cảm ơn nhân viên tư vấn trước đó rất nhiều',
    ]) {
      const dec = shouldEscalateToHumanAgent({ messageText: normalQuestion });
      expect(dec.shouldEscalate).toBe(false);
      expect(dec.trigger).toBe(SmartHandoverTrigger.NONE);
    }

    // (b) VERIFIED_RETURN_CONFIRMED only when matched && eligible && customer confirms
    const returnConfirmOk = shouldEscalateToHumanAgent({
      messageText: 'Xác nhận gửi chuyên viên duyệt đổi trả giúp tôi',
      verifiedOrderContext: eligibleOrderContext,
      hasGarmentPhoto: true,
    });
    expect(returnConfirmOk.shouldEscalate).toBe(true);
    expect(returnConfirmOk.trigger).toBe(SmartHandoverTrigger.VERIFIED_RETURN_CONFIRMED);
    expect(returnConfirmOk.canCustomerResumeAi).toBe(true);

    const returnConfirmExpired = shouldEscalateToHumanAgent({
      messageText: 'Xác nhận gửi hồ sơ đổi trả giúp tôi',
      verifiedOrderContext: expiredOrderContext,
    });
    expect(returnConfirmExpired.shouldEscalate).toBe(false);
    expect(returnConfirmExpired.trigger).toBe(SmartHandoverTrigger.NONE);

    // (c) REPEATED_EXCEPTION_DISPUTE triggers on confirmed ERP discrepancy or >= 3 unresolved turns
    //     but NOT on spam/ID-card-only sessions
    expect(
      shouldEscalateToHumanAgent({ isPaidButCancelledErpConfirmed: true }),
    ).toEqual(
      expect.objectContaining({
        shouldEscalate: true,
        trigger: SmartHandoverTrigger.REPEATED_EXCEPTION_DISPUTE,
        canCustomerResumeAi: true,
      }),
    );

    expect(
      shouldEscalateToHumanAgent({ consecutiveUnresolvedTurns: 3 }),
    ).toEqual(
      expect.objectContaining({
        shouldEscalate: true,
        trigger: SmartHandoverTrigger.REPEATED_EXCEPTION_DISPUTE,
        canCustomerResumeAi: true,
      }),
    );

    expect(
      shouldEscalateToHumanAgent({
        consecutiveUnresolvedTurns: 5,
        hasOnlyInvalidOrSensitiveImages: true,
      }),
    ).toEqual(
      expect.objectContaining({
        shouldEscalate: false,
        trigger: SmartHandoverTrigger.NONE,
      }),
    );
  });

  // ===========================================================================
  // 2. Uploading SENSITIVE_ID_CARD (CCCD) & INVALID_OR_UNREADABLE:
  //    stays ACTIVE, aiMuted=false, 0 admin queue events, exact Vietnamese guidance
  // ===========================================================================
  it('keeps ACTIVE, aiMuted=false, emits 0 admin:chat-queue notifications and replies cleanly when customer uploads SENSITIVE_ID_CARD (CCCD) or INVALID_OR_UNREADABLE', async () => {
    const guestId = `g_cccd_${randomUUID().slice(0, 8)}`;
    const sessionId = await createGuestSession(guestId);
    const beforeCount = emittedEvents.length;

    const cccdRes = await reqJson<{
      attachment: ChatReceiptAttachment;
      message: { contentRedacted: string; attachments?: ChatReceiptAttachment[] };
      assistantMessage: { senderType: string; contentRedacted: string } | null;
      session: ChatSessionDTO;
      autoEscalated: boolean;
      handoverEvent: unknown;
    }>('POST', `/internal/chatbot/sessions/${sessionId}/attachments`, {
      body: {
        attachmentType: ChatAttachmentType.DAMAGE_PROOF, // even if clicked wrong button!
        imageCategory: ChatImageProofCategory.SENSITIVE_ID_CARD,
        piiRedacted: true,
        redactedRegions: ['CCCD_QR', 'CCCD_NUMBER', 'PORTRAIT_FACE'],
        detectedRotationDeg: 90,
        minioBucket: 'atelier-private-tryon',
        minioObjectKey: `chat-receipts/${sessionId}/cccd-redacted.jpg`,
        mimeType: 'image/jpeg',
        byteSize: 42_000,
        phashHex: 'aaaa1111bbbb2222',
        exifSuspicious: false,
        exifFlags: [],
        ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
        redactedBoxCount: 3,
        guestSessionId: guestId,
      },
      headers: { 'x-guest-session-id': guestId },
    });

    expect(cccdRes.status).toBe(201);
    const data = cccdRes.json.data!;
    expect(data.autoEscalated).toBe(false);
    expect(data.handoverEvent).toBeNull();
    expect(data.session.status).toBe(ChatSessionStatus.ACTIVE);
    expect(data.session.aiMuted).toBe(false);
    expect(data.session.handoverLockedOneWay).toBe(false);
    expect(data.attachment.imageCategory).toBe(ChatImageProofCategory.SENSITIVE_ID_CARD);
    expect(data.attachment.piiRedacted).toBe(true);
    expect(data.attachment.redactedRegions).toEqual([
      'CCCD_QR',
      'CCCD_NUMBER',
      'PORTRAIT_FACE',
    ]);
    expect(data.attachment.detectedRotationDeg).toBe(90);
    expect(data.attachment.forensicsVerdict).toBe(
      ReceiptForensicsVerdict.SENSITIVE_ID_REDACTED,
    );

    // Must NOT mislabel CCCD as "Ảnh sản phẩm lỗi"
    expect(data.message.contentRedacted).not.toContain('Ảnh sản phẩm lỗi');
    expect(data.message.contentRedacted).not.toContain('bằng chứng sản phẩm');

    // Exact Vietnamese guidance reminding customer to resend receipt/bank transfer
    expect(data.assistantMessage?.senderType).toBe(ChatSenderType.AI_ASSISTANT);
    const replyText = data.assistantMessage!.contentRedacted;
    expect(replyText).toContain('không phải là ảnh hóa đơn, chứng từ mua hàng');
    expect(replyText).toContain('BL-...');
    expect(replyText).toContain('TryVibe');
    assertNoForbiddenTechLeak(replyText);

    // Zero admin queue broadcasts or HANDOVER_REQUESTED events
    const newEvents = emittedEvents
      .slice(beforeCount)
      .filter((e) => e.sessionId === sessionId);
    expect(
      newEvents.some((e) => e.event === CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED),
    ).toBe(false);
    for (const ev of newEvents) {
      expect(ev.notifyAdminQueue).toBe(false);
    }

    // Detail endpoint returns all persisted visual PII fields on attachments
    const detail = await reqJson<ChatSessionDetailDTO>(
      'GET',
      `/internal/chatbot/storefront/sessions/${sessionId}?guestSessionId=${encodeURIComponent(guestId)}`,
    );
    expect(detail.status).toBe(200);
    expect(detail.json.data!.attachments?.[0]?.imageCategory).toBe(
      ChatImageProofCategory.SENSITIVE_ID_CARD,
    );
    expect(detail.json.data!.attachments?.[0]?.piiRedacted).toBe(true);
    expect(detail.json.data!.attachments?.[0]?.detectedRotationDeg).toBe(90);
  });

  // ===========================================================================
  // 3. Uploading PAYMENT_OR_RECEIPT_PROOF (eligible, expired, unmatched) + GARMENT_PHOTO:
  //    accurate Vietnamese answers from verifiedOrderContext + RAG, stays ACTIVE & aiMuted=false
  // ===========================================================================
  it('handles PAYMENT_OR_RECEIPT_PROOF (eligible, expired, unmatched) and GARMENT_PHOTO with verifiedOrderContext while keeping ACTIVE and aiMuted=false', async () => {
    // 3A. Eligible order receipt + garment photo + follow-up AI policy question
    const gElig = `g_elig_${randomUUID().slice(0, 8)}`;
    const sElig = await createGuestSession(gElig);
    const beforeElig = emittedEvents.length;

    const eligUpload = await reqJson<{
      attachment: ChatReceiptAttachment;
      assistantMessage: { contentRedacted: string } | null;
      session: ChatSessionDTO;
      autoEscalated: boolean;
    }>('POST', `/internal/chatbot/sessions/${sElig}/attachments`, {
      body: {
        attachmentType: ChatAttachmentType.AUTO,
        imageCategory: ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF,
        piiRedacted: true,
        redactedRegions: ['BANK_ACCOUNT_PREFIX', 'PHONE'],
        detectedRotationDeg: 0,
        verifiedOrderContext: eligibleOrderContext,
        minioBucket: 'atelier-private-tryon',
        minioObjectKey: `chat-receipts/${sElig}/receipt-elig.png`,
        mimeType: 'image/png',
        byteSize: 48_000,
        phashHex: '1234abcd5678ef01',
        exifSuspicious: false,
        ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
        guestSessionId: gElig,
      },
      headers: { 'x-guest-session-id': gElig },
    });

    expect(eligUpload.status).toBe(201);
    const dElig = eligUpload.json.data!;
    expect(dElig.autoEscalated).toBe(false);
    expect(dElig.session.status).toBe(ChatSessionStatus.ACTIVE);
    expect(dElig.session.aiMuted).toBe(false);
    expect(dElig.session.verifiedOrderContext?.orderCode).toBe('ORD-2026-001234');
    expect(dElig.session.verifiedOrderContext?.returnPolicy.eligible).toBe(true);
    expect(dElig.assistantMessage?.contentRedacted).toContain('ORD-2026-001234');
    expect(dElig.assistantMessage?.contentRedacted).toContain('còn đủ điều kiện đổi trả');
    expect(dElig.assistantMessage?.contentRedacted).toContain('7 ngày');
    assertNoForbiddenTechLeak(dElig.assistantMessage!.contentRedacted);

    // Follow-up GARMENT_PHOTO upload -> still ACTIVE, aiMuted=false, invites confirmation
    const garmentUpload = await reqJson<{
      attachment: ChatReceiptAttachment;
      assistantMessage: { contentRedacted: string } | null;
      session: ChatSessionDTO;
      autoEscalated: boolean;
    }>('POST', `/internal/chatbot/sessions/${sElig}/attachments`, {
      body: {
        attachmentType: ChatAttachmentType.AUTO,
        imageCategory: ChatImageProofCategory.GARMENT_PHOTO,
        piiRedacted: false,
        redactedRegions: [],
        detectedRotationDeg: 0,
        minioBucket: 'atelier-private-tryon',
        minioObjectKey: `chat-receipts/${sElig}/garment-photo.jpg`,
        mimeType: 'image/jpeg',
        byteSize: 55_000,
        phashHex: '9876fedc5432ba10',
        exifSuspicious: false,
        ocrMode: ReceiptOcrMode.SKIPPED,
        guestSessionId: gElig,
      },
      headers: { 'x-guest-session-id': gElig },
    });
    expect(garmentUpload.status).toBe(201);
    expect(garmentUpload.json.data!.autoEscalated).toBe(false);
    expect(garmentUpload.json.data!.session.status).toBe(ChatSessionStatus.ACTIVE);
    expect(garmentUpload.json.data!.session.aiMuted).toBe(false);
    // Preserves previously saved verifiedOrderContext on session!
    expect(garmentUpload.json.data!.session.verifiedOrderContext?.orderCode).toBe(
      'ORD-2026-001234',
    );
    expect(garmentUpload.json.data!.assistantMessage?.contentRedacted).toContain(
      'ORD-2026-001234',
    );
    expect(garmentUpload.json.data!.assistantMessage?.contentRedacted).toContain(
      'Nhờ chuyên viên CSKH hỗ trợ',
    );
    assertNoForbiddenTechLeak(garmentUpload.json.data!.assistantMessage!.contentRedacted);

    // Follow-up text question about return policy -> AI answers consistently using verifiedOrderContext + RAG
    const followUpTurn = await reqJson<{
      escalated: boolean;
      session: ChatSessionDTO;
      assistantMessage: { contentRedacted: string } | null;
    }>('POST', `/internal/chatbot/storefront/sessions/${sElig}/messages`, {
      body: {
        message: 'Đơn vừa gửi của tôi còn hạn đổi trả theo chính sách không?',
        guestSessionId: gElig,
      },
      headers: { 'x-guest-session-id': gElig },
    });
    expect(followUpTurn.status).toBe(200);
    expect(followUpTurn.json.data!.escalated).toBe(false);
    expect(followUpTurn.json.data!.session.status).toBe(ChatSessionStatus.ACTIVE);
    expect(followUpTurn.json.data!.assistantMessage?.contentRedacted).toContain(
      'ORD-2026-001234',
    );
    expect(followUpTurn.json.data!.assistantMessage?.contentRedacted).toContain(
      'đủ điều kiện đổi trả',
    );
    assertNoForbiddenTechLeak(followUpTurn.json.data!.assistantMessage!.contentRedacted);

    // Zero admin:chat-queue notifications throughout all uploads & AI answers!
    const eligEvents = emittedEvents
      .slice(beforeElig)
      .filter((e) => e.sessionId === sElig);
    expect(
      eligEvents.some((e) => e.event === CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED),
    ).toBe(false);
    for (const ev of eligEvents) {
      expect(ev.notifyAdminQueue).toBe(false);
    }

    // 3B. Expired order receipt (`WINDOW_EXPIRED`) -> AI explains clearly, stays ACTIVE
    const gExp = `g_exp_${randomUUID().slice(0, 8)}`;
    const sExp = await createGuestSession(gExp);
    const expUpload = await reqJson<{
      assistantMessage: { contentRedacted: string } | null;
      session: ChatSessionDTO;
      autoEscalated: boolean;
    }>('POST', `/internal/chatbot/sessions/${sExp}/attachments`, {
      body: {
        attachmentType: ChatAttachmentType.AUTO,
        imageCategory: ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF,
        verifiedOrderContext: expiredOrderContext,
        minioBucket: 'atelier-private-tryon',
        minioObjectKey: `chat-receipts/${sExp}/receipt-exp.png`,
        mimeType: 'image/png',
        byteSize: 44_000,
        phashHex: '2345bcde6789fa12',
        exifSuspicious: false,
        ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
        guestSessionId: gExp,
      },
      headers: { 'x-guest-session-id': gExp },
    });
    expect(expUpload.status).toBe(201);
    expect(expUpload.json.data!.autoEscalated).toBe(false);
    expect(expUpload.json.data!.session.status).toBe(ChatSessionStatus.ACTIVE);
    expect(expUpload.json.data!.session.aiMuted).toBe(false);
    expect(expUpload.json.data!.assistantMessage?.contentRedacted).toContain('ORD-2026-000888');
    expect(expUpload.json.data!.assistantMessage?.contentRedacted).toContain('quá hạn đổi trả');
    assertNoForbiddenTechLeak(expUpload.json.data!.assistantMessage!.contentRedacted);

    // 3C. Unmatched receipt -> politely asks customer to double-check or send ORD-...
    const gUnm = `g_unm_${randomUUID().slice(0, 8)}`;
    const sUnm = await createGuestSession(gUnm);
    const unmUpload = await reqJson<{
      assistantMessage: { contentRedacted: string } | null;
      session: ChatSessionDTO;
      autoEscalated: boolean;
    }>('POST', `/internal/chatbot/sessions/${sUnm}/attachments`, {
      body: {
        attachmentType: ChatAttachmentType.AUTO,
        imageCategory: ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF,
        verifiedOrderContext: unmatchedOrderContext,
        minioBucket: 'atelier-private-tryon',
        minioObjectKey: `chat-receipts/${sUnm}/receipt-unm.png`,
        mimeType: 'image/png',
        byteSize: 40_000,
        phashHex: '3456cdef7890ab23',
        exifSuspicious: false,
        ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
        guestSessionId: gUnm,
      },
      headers: { 'x-guest-session-id': gUnm },
    });
    expect(unmUpload.status).toBe(201);
    expect(unmUpload.json.data!.autoEscalated).toBe(false);
    expect(unmUpload.json.data!.session.status).toBe(ChatSessionStatus.ACTIVE);
    expect(unmUpload.json.data!.assistantMessage?.contentRedacted).toContain(
      'chưa tìm thấy đơn hàng khớp',
    );
    expect(unmUpload.json.data!.assistantMessage?.contentRedacted).toContain('ORD-...');
    assertNoForbiddenTechLeak(unmUpload.json.data!.assistantMessage!.contentRedacted);
  });

  // ===========================================================================
  // 4. Verified Return Confirmed + Explicit Handover -> ESCALATED_TO_HUMAN (aiMuted=false, customerCanResumeAi=true)
  //    -> Customer Resume AI -> Re-escalate -> Agent Takeover (AGENT_HANDLING, aiMuted=true, 409 on resume-ai)
  // ===========================================================================
  it('supports ESCALATED_TO_HUMAN waiting state (aiMuted=false, customerCanResumeAi=true), resume-ai back to ACTIVE, and hard-locks AI ONLY upon AGENT_HANDLING takeover (409 AGENT_ALREADY_HANDLING)', async () => {
    const guestId = `g_flow_${randomUUID().slice(0, 8)}`;
    const sessionId = await createGuestSession(guestId);

    // Step 1: Save verified order context via internal route (as BFF verify-order-proof does)
    const saveCtxRes = await reqJson<{
      session: ChatSessionDTO;
      verifiedOrderContext: VerifiedOrderProofContext;
    }>('POST', `/internal/chatbot/sessions/${sessionId}/verified-order-context`, {
      body: {
        verifiedOrderContext: eligibleOrderContext,
        guestSessionId: guestId,
      },
      headers: { 'x-guest-session-id': guestId },
    });
    expect(saveCtxRes.status).toBe(200);
    expect(saveCtxRes.json.data!.session.verifiedOrderContext?.orderCode).toBe(
      'ORD-2026-001234',
    );

    // Step 2: Customer confirms sending verified eligible return dossier -> ESCALATED_TO_HUMAN
    const beforeEsc = emittedEvents.length;
    const confirmTurn = await reqJson<{
      escalated: boolean;
      aiMuted: boolean;
      session: ChatSessionDTO;
      assistantMessage: { contentRedacted: string } | null;
    }>('POST', `/internal/chatbot/storefront/sessions/${sessionId}/messages`, {
      body: {
        message: 'Xác nhận gửi hồ sơ đổi trả cho chuyên viên duyệt giúp tôi',
        guestSessionId: guestId,
      },
      headers: { 'x-guest-session-id': guestId },
    });
    expect(confirmTurn.status).toBe(200);
    expect(confirmTurn.json.data!.escalated).toBe(true);
    expect(confirmTurn.json.data!.aiMuted).toBe(false);
    expect(confirmTurn.json.data!.session.status).toBe(
      ChatSessionStatus.ESCALATED_TO_HUMAN,
    );
    expect(confirmTurn.json.data!.session.aiMuted).toBe(false);
    expect(confirmTurn.json.data!.session.customerCanResumeAi).toBe(true);
    expect(confirmTurn.json.data!.session.handoverLockedOneWay).toBe(false);
    expect(confirmTurn.json.data!.session.handoverIntentTrigger).toBe(
      SmartHandoverTrigger.VERIFIED_RETURN_CONFIRMED,
    );
    expect(
      (confirmTurn.json.data!.session.handoverSummary as ChatHandoverSummaryCard | null)
        ?.verifiedOrderContext?.orderCode,
    ).toBe('ORD-2026-001234');

    const handoverEv = emittedEvents
      .slice(beforeEsc)
      .find(
        (e) =>
          e.sessionId === sessionId &&
          e.event === CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED,
      );
    expect(handoverEv).toBeDefined();
    expect(handoverEv!.notifyAdminQueue).toBe(true);
    expect(handoverEv!.aiMuted).toBe(false);

    // Step 3: While waiting in ESCALATED_TO_HUMAN, AI is NOT dead-locked — customer can still ask a policy question!
    const waitingAsk = await reqJson<{
      aiMuted: boolean;
      skippedLlm: boolean;
      assistantMessage: { contentRedacted: string } | null;
      session: ChatSessionDTO;
    }>('POST', `/internal/chatbot/storefront/sessions/${sessionId}/messages`, {
      body: {
        message: 'Trong lúc chờ cho hỏi chính sách bảo quản vải linen nhé',
        guestSessionId: guestId,
      },
      headers: { 'x-guest-session-id': guestId },
    });
    expect(waitingAsk.status).toBe(200);
    expect(waitingAsk.json.data!.aiMuted).toBe(false);
    expect(waitingAsk.json.data!.skippedLlm).toBe(false);
    expect(waitingAsk.json.data!.assistantMessage).not.toBeNull();

    // Step 4: Customer clicks [Quay lại hỏi TryVibe AI] -> POST /internal/chatbot/sessions/:id/resume-ai
    const resumeRes = await reqJson<{
      session: ChatSessionDTO;
      resumed: boolean;
      systemMessage: { contentRedacted: string } | null;
    }>('POST', `/internal/chatbot/sessions/${sessionId}/resume-ai`, {
      body: { guestSessionId: guestId },
      headers: { 'x-guest-session-id': guestId },
    });
    expect(resumeRes.status).toBe(200);
    expect(resumeRes.json.data!.resumed).toBe(true);
    expect(resumeRes.json.data!.session.status).toBe(ChatSessionStatus.ACTIVE);
    expect(resumeRes.json.data!.session.aiMuted).toBe(false);
    expect(resumeRes.json.data!.session.customerCanResumeAi).toBe(false);
    expect(resumeRes.json.data!.session.handoverIntentTrigger).toBeNull();
    expect(resumeRes.json.data!.systemMessage?.contentRedacted).toContain(
      'Đã quay lại trò chuyện cùng TryVibe AI',
    );

    // Step 5: Customer explicitly asks for human specialist via /handover -> ESCALATED_TO_HUMAN again
    const explicitTurn = await reqJson<{
      escalated: boolean;
      session: ChatSessionDTO;
    }>('POST', `/internal/chatbot/storefront/sessions/${sessionId}/messages`, {
      body: {
        message: 'Cho tôi gặp chuyên viên CSKH để hỗ trợ trực tiếp',
        guestSessionId: guestId,
      },
      headers: { 'x-guest-session-id': guestId },
    });
    expect(explicitTurn.status).toBe(200);
    expect(explicitTurn.json.data!.escalated).toBe(true);
    expect(explicitTurn.json.data!.session.status).toBe(
      ChatSessionStatus.ESCALATED_TO_HUMAN,
    );
    expect(explicitTurn.json.data!.session.aiMuted).toBe(false);
    expect(explicitTurn.json.data!.session.customerCanResumeAi).toBe(true);
    expect(explicitTurn.json.data!.session.handoverIntentTrigger).toBe(
      SmartHandoverTrigger.CUSTOMER_EXPLICIT_REQUEST,
    );

    // Step 6: CSKH Agent clicks Takeover -> AGENT_HANDLING, aiMuted = true, customerCanResumeAi = false
    const takeoverRes = await reqJson<{
      session: ChatSessionDTO;
    }>('POST', `/internal/chatbot/admin/sessions/${sessionId}/takeover`, {
      body: { agentId: 'cskh-smart-01', agentName: 'Chuyên viên Minh Châu' },
      headers: {
        'x-actor-id': 'cskh-smart-01',
        'x-actor-roles': Role.ORDER_STAFF,
      },
    });
    expect(takeoverRes.status).toBe(200);
    expect(takeoverRes.json.data!.session.status).toBe(ChatSessionStatus.AGENT_HANDLING);
    expect(takeoverRes.json.data!.session.aiMuted).toBe(true);
    expect(takeoverRes.json.data!.session.customerCanResumeAi).toBe(false);

    // Customer sending message during AGENT_HANDLING -> 0 LLM calls!
    const handleChatSpy = vi.spyOn(app.orchestrator, 'handleChat');
    const mutedTurn = await reqJson<{
      aiMuted: boolean;
      skippedLlm: boolean;
      assistantMessage: unknown;
    }>('POST', `/internal/chatbot/storefront/sessions/${sessionId}/messages`, {
      body: { message: 'Chào chuyên viên, hỗ trợ giúp em đơn này nhé', guestSessionId: guestId },
      headers: { 'x-guest-session-id': guestId },
    });
    expect(mutedTurn.status).toBe(200);
    expect(mutedTurn.json.data!.aiMuted).toBe(true);
    expect(mutedTurn.json.data!.skippedLlm).toBe(true);
    expect(mutedTurn.json.data!.assistantMessage).toBeNull();
    expect(handleChatSpy).toHaveBeenCalledTimes(0);
    handleChatSpy.mockRestore();

    // Step 7: Customer calling resume-ai AFTER agent takeover -> 409 AGENT_ALREADY_HANDLING!
    const deniedResume = await reqJson(
      'POST',
      `/internal/chatbot/sessions/${sessionId}/resume-ai`,
      {
        body: { guestSessionId: guestId },
        headers: { 'x-guest-session-id': guestId },
      },
    );
    expect(deniedResume.status).toBe(409);
    expect(deniedResume.json.error?.code).toBe('AGENT_ALREADY_HANDLING');
  });

  // ===========================================================================
  // 5. Cross-Layer Regression Tests (Bug #1, Bug #2, Bug #3):
  //    - POST /verified-order-context accepts omitted, null, and empty attachmentId -> 200 + DB persist
  //    - sendMessage() ignores spoofed context.verifiedOrderContext (Zero-Trust)
  //    - sendMessage() persists trusted top-level verifiedOrderContext (matched: true) to chat_sessions
  //    - orchestrator recognizes compact purchase references (ORD2026001234 / BL2026008492 / 1C26TTR...)
  // ===========================================================================
  it('accepts POST /internal/chatbot/sessions/:id/verified-order-context with omitted, null, or empty attachmentId and persists to chat_sessions', async () => {
    const guestA = `g_voc_omit_${randomUUID().slice(0, 8)}`;
    const sessionOmit = await createGuestSession(guestA);

    const resOmit = await reqJson<{
      session: ChatSessionDTO;
      verifiedOrderContext: VerifiedOrderProofContext;
    }>('POST', `/internal/chatbot/sessions/${sessionOmit}/verified-order-context`, {
      body: {
        verifiedOrderContext: eligibleOrderContext,
        guestSessionId: guestA,
      },
      headers: { 'x-guest-session-id': guestA },
    });
    expect(resOmit.status).toBe(200);
    expect(resOmit.json.data!.session.verifiedOrderContext?.orderCode).toBe(
      'ORD-2026-001234',
    );

    const guestB = `g_voc_null_${randomUUID().slice(0, 8)}`;
    const sessionNull = await createGuestSession(guestB);

    const resNull = await reqJson<{
      session: ChatSessionDTO;
      verifiedOrderContext: VerifiedOrderProofContext;
    }>('POST', `/internal/chatbot/sessions/${sessionNull}/verified-order-context`, {
      body: {
        verifiedOrderContext: eligibleOrderContext,
        attachmentId: null,
        userId: null,
        guestSessionId: guestB,
      },
      headers: { 'x-guest-session-id': guestB },
    });
    expect(resNull.status).toBe(200);
    expect(resNull.json.data!.session.verifiedOrderContext?.orderCode).toBe(
      'ORD-2026-001234',
    );

    const guestC = `g_voc_empty_${randomUUID().slice(0, 8)}`;
    const sessionEmpty = await createGuestSession(guestC);

    const resEmpty = await reqJson<{
      session: ChatSessionDTO;
      verifiedOrderContext: VerifiedOrderProofContext;
    }>('POST', `/internal/chatbot/sessions/${sessionEmpty}/verified-order-context`, {
      body: {
        verifiedOrderContext: expiredOrderContext,
        attachmentId: '   ',
        guestSessionId: guestC,
      },
      headers: { 'x-guest-session-id': guestC },
    });
    expect(resEmpty.status).toBe(200);
    expect(resEmpty.json.data!.session.verifiedOrderContext?.orderCode).toBe(
      'ORD-2026-000888',
    );

    const detailNull = await reqJson<ChatSessionDetailDTO>(
      'GET',
      `/internal/chatbot/storefront/sessions/${sessionNull}?guestSessionId=${encodeURIComponent(guestB)}`,
    );
    expect(detailNull.status).toBe(200);
    expect(detailNull.json.data!.session.verifiedOrderContext?.matched).toBe(true);
    expect(detailNull.json.data!.session.verifiedOrderContext?.orderCode).toBe(
      'ORD-2026-001234',
    );
  });

  it('ignores spoofed context.verifiedOrderContext in sendMessage() and persists trusted top-level verifiedOrderContext from BFF to chat_sessions', async () => {
    const guestSpoof = `g_spoof_${randomUUID().slice(0, 8)}`;
    const sessionSpoof = await createGuestSession(guestSpoof);

    // 1. Spoofed context.verifiedOrderContext MUST be stripped before orchestrator & NEVER persisted or trusted by Smart Handover Gate
    const handleChatSpy = vi.spyOn(app.orchestrator, 'handleChat');
    const spoofTurn = await reqJson<{
      escalated: boolean;
      session: ChatSessionDTO;
      assistantMessage: { contentRedacted: string } | null;
    }>('POST', `/internal/chatbot/storefront/sessions/${sessionSpoof}/messages`, {
      body: {
        message: 'Đơn này của tôi còn hạn đổi trả không?',
        guestSessionId: guestSpoof,
        context: {
          page: '/orders',
          verifiedOrderContext: eligibleOrderContext,
        },
      },
      headers: { 'x-guest-session-id': guestSpoof },
    });
    expect(spoofTurn.status).toBe(200);
    expect(spoofTurn.json.data!.escalated).toBe(false);
    expect(spoofTurn.json.data!.session.verifiedOrderContext).toBeNull();
    expect(handleChatSpy).toHaveBeenCalledTimes(1);
    const forwardedReq = handleChatSpy.mock.calls[0]?.[0];
    expect(forwardedReq?.verifiedOrderContext).toBeNull();
    expect(
      (forwardedReq?.context as Record<string, unknown> | undefined)?.verifiedOrderContext,
    ).toBeUndefined();
    expect(spoofTurn.json.data!.assistantMessage?.contentRedacted ?? '').not.toContain(
      'ORD-2026-001234',
    );
    handleChatSpy.mockRestore();

    // Even if client sends confirmation phrase + spoofed context.verifiedOrderContext, Smart Handover Gate MUST NOT escalate as VERIFIED_RETURN_CONFIRMED
    const spoofConfirm = await reqJson<{
      escalated: boolean;
      session: ChatSessionDTO;
    }>('POST', `/internal/chatbot/storefront/sessions/${sessionSpoof}/messages`, {
      body: {
        message: 'Xác nhận gửi hồ sơ đổi trả cho chuyên viên duyệt giúp tôi',
        guestSessionId: guestSpoof,
        context: {
          verifiedOrderContext: eligibleOrderContext,
        },
      },
      headers: { 'x-guest-session-id': guestSpoof },
    });
    expect(spoofConfirm.status).toBe(200);
    expect(spoofConfirm.json.data!.escalated).toBe(false);
    expect(spoofConfirm.json.data!.session.verifiedOrderContext).toBeNull();

    // 2. Trusted top-level verifiedOrderContext (matched: true) from internal BFF IS persisted immediately to chat_sessions and powers subsequent turns + Smart Handover Gate
    const guestTrusted = `g_trusted_${randomUUID().slice(0, 8)}`;
    const sessionTrusted = await createGuestSession(guestTrusted);

    const trustedTurn = await reqJson<{
      escalated: boolean;
      session: ChatSessionDTO;
      assistantMessage: { contentRedacted: string } | null;
    }>('POST', `/internal/chatbot/storefront/sessions/${sessionTrusted}/messages`, {
      body: {
        message: 'Kiểm tra đơn ORD2026001234 còn hạn đổi trả không?',
        guestSessionId: guestTrusted,
        verifiedOrderContext: eligibleOrderContext,
      },
      headers: { 'x-guest-session-id': guestTrusted },
    });
    expect(trustedTurn.status).toBe(200);
    expect(trustedTurn.json.data!.escalated).toBe(false);
    expect(trustedTurn.json.data!.session.verifiedOrderContext?.matched).toBe(true);
    expect(trustedTurn.json.data!.session.verifiedOrderContext?.orderCode).toBe(
      'ORD-2026-001234',
    );
    expect(trustedTurn.json.data!.assistantMessage?.contentRedacted).toContain(
      'ORD-2026-001234',
    );

    // Persisted in chat_sessions DB for subsequent turns!
    const detailTrusted = await reqJson<ChatSessionDetailDTO>(
      'GET',
      `/internal/chatbot/storefront/sessions/${sessionTrusted}?guestSessionId=${encodeURIComponent(guestTrusted)}`,
    );
    expect(detailTrusted.status).toBe(200);
    expect(detailTrusted.json.data!.session.verifiedOrderContext?.orderCode).toBe(
      'ORD-2026-001234',
    );

    // Next turn without passing verifiedOrderContext again -> Smart Handover Gate uses DB-persisted context!
    const confirmAfterTextMatch = await reqJson<{
      escalated: boolean;
      session: ChatSessionDTO;
    }>('POST', `/internal/chatbot/storefront/sessions/${sessionTrusted}/messages`, {
      body: {
        message: 'Xác nhận gửi hồ sơ đổi trả cho chuyên viên duyệt giúp tôi',
        guestSessionId: guestTrusted,
      },
      headers: { 'x-guest-session-id': guestTrusted },
    });
    expect(confirmAfterTextMatch.status).toBe(200);
    expect(confirmAfterTextMatch.json.data!.escalated).toBe(true);
    expect(confirmAfterTextMatch.json.data!.session.handoverIntentTrigger).toBe(
      SmartHandoverTrigger.VERIFIED_RETURN_CONFIRMED,
    );
  });

  it('recognizes compact purchase references (ORD2026001234, BL2026008492, 1C26TTR0000123) directly in orchestrator without misclassifying as Tier-0 greeting', async () => {
    for (const compactCode of ['ORD2026001234', 'BL2026008492', '1C26TTR0000123']) {
      const guestId = `g_compact_${randomUUID().slice(0, 8)}`;
      const sessionId = await createGuestSession(guestId);
      const turn = await reqJson<{
        chatResponse: { modelUsed?: string; detectedIntent?: string } | null;
        assistantMessage: { contentRedacted: string } | null;
      }>('POST', `/internal/chatbot/storefront/sessions/${sessionId}/messages`, {
        body: {
          message: compactCode,
          guestSessionId: guestId,
        },
        headers: { 'x-guest-session-id': guestId },
      });
      expect(turn.status).toBe(200);
      expect(turn.json.data!.chatResponse?.modelUsed).not.toBe('tier0-greeting');
      expect(turn.json.data!.chatResponse?.detectedIntent).not.toBe('GREETING');
    }
  });

  // ===========================================================================
  // 6. DB-First Customer Order Legitimacy Engine (MCP Copilot Layer)
  //    - ZERO_ORDER_ACCOUNT_CLAIM (text + receipt upload + handover block)
  //    - LEGITIMATE_HAS_ORDERS (2 real orders: OCR fallback + general check-order query)
  //    - UNOWNED_OR_FABRICATED_ORDER (Zero-IDOR, no CSKH escalation)
  //    - UNVERIFIED_GUEST_ORDER_CLAIM (login / 6-digit OTP invitation)
  //    - Zero-Trust: spoofed context.customerOrderProfile & context.legitimacyVerdict stripped
  //    - getSessionDetail() & buildHandoverSummaryCard() expose profile + verdict
  //    - transactionalDbConnections === 0
  // ===========================================================================
  describe('DB-First Customer Order Legitimacy Engine', () => {
    const zeroOrderClaimProfile: CustomerOrderProfile = {
      identityState: CustomerOrderProfileIdentityState.AUTHENTICATED_CUSTOMER,
      totalOrders: 0,
      paidOrdersCount: 0,
      deliveredOrdersCount: 0,
      returnEligibleOrdersCount: 0,
      pendingPaymentOrdersCount: 0,
      cancelledOrdersCount: 0,
      recentOrders: [],
      legitimacyVerdict: CustomerLegitimacyVerdict.ZERO_ORDER_ACCOUNT_CLAIM,
      legitimacyReasonCode: 'AUTHENTICATED_ACCOUNT_HAS_ZERO_ORDERS',
      recommendedAction: CustomerOrderProfileRecommendedAction.WARN_ZERO_ORDER_CLAIM,
      checkedAt: '2026-12-20T09:15:00.000Z',
    };

    const twoRealOrdersProfile: CustomerOrderProfile = {
      identityState: CustomerOrderProfileIdentityState.AUTHENTICATED_CUSTOMER,
      totalOrders: 2,
      paidOrdersCount: 2,
      deliveredOrdersCount: 2,
      returnEligibleOrdersCount: 1,
      pendingPaymentOrdersCount: 0,
      cancelledOrdersCount: 0,
      recentOrders: [
        {
          orderCode: 'ORD-2026-001234',
          orderStatus: 'DELIVERED',
          paymentStatus: 'PAID',
          grandTotalVnd: 1_790_000,
          paidAt: '2026-12-15T08:00:00.000Z',
          deliveredAt: '2026-12-17T10:00:00.000Z',
          returnEligible: true,
          returnReasonCode: OrderReturnEligibilityReason.ELIGIBLE,
          windowDays: 7,
          daysSinceDelivery: 3,
          itemCount: 1,
          primaryItemName: 'Áo Blazer Linen Dáng Suông',
        },
        {
          orderCode: 'ORD-2026-000888',
          orderStatus: 'DELIVERED',
          paymentStatus: 'PAID',
          grandTotalVnd: 1_290_000,
          paidAt: '2026-12-01T08:00:00.000Z',
          deliveredAt: '2026-12-05T09:00:00.000Z',
          returnEligible: false,
          returnReasonCode: OrderReturnEligibilityReason.WINDOW_EXPIRED,
          windowDays: 7,
          daysSinceDelivery: 15,
          itemCount: 1,
          primaryItemName: 'Áo Sơ Mi Lụa Cổ Đức',
        },
      ],
      legitimacyVerdict: CustomerLegitimacyVerdict.LEGITIMATE_HAS_ORDERS,
      legitimacyReasonCode: 'CUSTOMER_HAS_EXISTING_ORDERS',
      recommendedAction: CustomerOrderProfileRecommendedAction.SUGGEST_PICK_EXISTING_ORDER,
      checkedAt: '2026-12-20T09:15:00.000Z',
    };

    const unownedOrderProfile: CustomerOrderProfile = {
      identityState: CustomerOrderProfileIdentityState.AUTHENTICATED_CUSTOMER,
      totalOrders: 1,
      paidOrdersCount: 1,
      deliveredOrdersCount: 1,
      returnEligibleOrdersCount: 1,
      pendingPaymentOrdersCount: 0,
      cancelledOrdersCount: 0,
      recentOrders: [twoRealOrdersProfile.recentOrders[0]],
      legitimacyVerdict: CustomerLegitimacyVerdict.UNOWNED_OR_FABRICATED_ORDER,
      legitimacyReasonCode: 'REQUESTED_ORDER_NOT_OWNED_BY_ACCOUNT',
      recommendedAction: CustomerOrderProfileRecommendedAction.PROMPT_VERIFY_OTHER_ACCOUNT_OR_OTP,
      checkedAt: '2026-12-20T09:15:00.000Z',
    };

    const unverifiedGuestProfile: CustomerOrderProfile = {
      identityState: CustomerOrderProfileIdentityState.UNAUTHENTICATED_GUEST,
      totalOrders: 0,
      paidOrdersCount: 0,
      deliveredOrdersCount: 0,
      returnEligibleOrdersCount: 0,
      pendingPaymentOrdersCount: 0,
      cancelledOrdersCount: 0,
      recentOrders: [],
      legitimacyVerdict: CustomerLegitimacyVerdict.UNVERIFIED_GUEST_ORDER_CLAIM,
      legitimacyReasonCode: 'GUEST_REQUIRES_LOGIN_OR_OTP',
      recommendedAction: CustomerOrderProfileRecommendedAction.PROMPT_VERIFY_OTHER_ACCOUNT_OR_OTP,
      checkedAt: '2026-12-20T09:15:00.000Z',
    };

    const generalInquiryZeroOrderProfile: CustomerOrderProfile = {
      ...zeroOrderClaimProfile,
      legitimacyVerdict: CustomerLegitimacyVerdict.GENERAL_INQUIRY,
      legitimacyReasonCode: 'GENERAL_SHOPPING_INQUIRY',
      recommendedAction: CustomerOrderProfileRecommendedAction.PROCEED_NORMAL,
    };

    async function createCustomerSession(userId: string): Promise<string> {
      const res = await reqJson<{ session: { id: string } }>(
        'POST',
        '/internal/chatbot/storefront/sessions',
        {
          body: { userId },
          headers: { 'x-actor-id': userId },
        },
      );
      expect(res.status).toBe(201);
      return res.json.data!.session.id;
    }

    it('blocks fake-order/abuse verdicts in shouldEscalateToHumanAgent while preserving GENERAL_INQUIRY and renders brand-safe Vietnamese formatters', () => {
      // Fake-order & abuse verdicts MUST NOT escalate to CSKH queue
      expect(
        shouldEscalateToHumanAgent({
          messageText: 'Đòi hoàn tiền đơn hàng ngay, cho tôi gặp chuyên viên CSKH!',
          customerOrderProfile: zeroOrderClaimProfile,
          legitimacyVerdict: CustomerLegitimacyVerdict.ZERO_ORDER_ACCOUNT_CLAIM,
        }),
      ).toEqual(
        expect.objectContaining({
          shouldEscalate: false,
          trigger: SmartHandoverTrigger.NONE,
          reasonCode: 'LEGITIMACY_ZERO_ORDER_CLAIM_BLOCKED',
        }),
      );

      expect(
        shouldEscalateToHumanAgent({
          consecutiveUnresolvedTurns: 4,
          legitimacyVerdict: CustomerLegitimacyVerdict.UNOWNED_OR_FABRICATED_ORDER,
        }),
      ).toEqual(
        expect.objectContaining({
          shouldEscalate: false,
          trigger: SmartHandoverTrigger.NONE,
          reasonCode: 'LEGITIMACY_UNOWNED_ORDER_BLOCKED',
        }),
      );

      expect(
        shouldEscalateToHumanAgent({
          explicitButtonRequest: true,
          messageText: 'Tư vấn chọn size giúp mình',
          legitimacyVerdict: CustomerLegitimacyVerdict.SUSPECTED_ABUSE_OR_FRAUD,
        }),
      ).toEqual(
        expect.objectContaining({
          shouldEscalate: false,
          trigger: SmartHandoverTrigger.NONE,
          reasonCode: 'LEGITIMACY_ABUSE_OR_FRAUD_BLOCKED',
        }),
      );

      // GENERAL_INQUIRY on a 0-order account IS still allowed to ask for human shopping advice
      expect(
        shouldEscalateToHumanAgent({
          explicitButtonRequest: true,
          customerOrderProfile: generalInquiryZeroOrderProfile,
          legitimacyVerdict: CustomerLegitimacyVerdict.GENERAL_INQUIRY,
        }),
      ).toEqual(
        expect.objectContaining({
          shouldEscalate: true,
          trigger: SmartHandoverTrigger.CUSTOMER_EXPLICIT_REQUEST,
        }),
      );

      // Explicit button click for general consultation without complaint words is allowed
      expect(
        shouldEscalateToHumanAgent({
          explicitButtonRequest: true,
          messageText: 'Cần hỗ trợ tư vấn chọn size sản phẩm',
          customerOrderProfile: zeroOrderClaimProfile,
          legitimacyVerdict: CustomerLegitimacyVerdict.ZERO_ORDER_ACCOUNT_CLAIM,
        }),
      ).toEqual(
        expect.objectContaining({
          shouldEscalate: true,
          trigger: SmartHandoverTrigger.CUSTOMER_EXPLICIT_REQUEST,
        }),
      );

      // Mixed-intent claim on 0-order account ("Tôi đã mua sản phẩm này muốn tư vấn") MUST be blocked
      expect(
        shouldEscalateToHumanAgent({
          explicitButtonRequest: true,
          messageText: 'Tôi đã mua sản phẩm này muốn tư vấn',
          customerOrderProfile: zeroOrderClaimProfile,
          legitimacyVerdict: CustomerLegitimacyVerdict.ZERO_ORDER_ACCOUNT_CLAIM,
        }),
      ).toEqual(
        expect.objectContaining({
          shouldEscalate: false,
          trigger: SmartHandoverTrigger.NONE,
          reasonCode: 'LEGITIMACY_ZERO_ORDER_CLAIM_BLOCKED',
        }),
      );

      // BFF suppressAdminEscalation=true blocks escalation even if wording looks like general advice
      expect(
        shouldEscalateToHumanAgent({
          explicitButtonRequest: true,
          messageText: 'Cần hỗ trợ tư vấn chọn size sản phẩm',
          customerOrderProfile: zeroOrderClaimProfile,
          legitimacyVerdict: CustomerLegitimacyVerdict.ZERO_ORDER_ACCOUNT_CLAIM,
          suppressAdminEscalation: true,
        }),
      ).toEqual(
        expect.objectContaining({
          shouldEscalate: false,
          trigger: SmartHandoverTrigger.NONE,
          reasonCode: 'LEGITIMACY_ZERO_ORDER_CLAIM_BLOCKED',
        }),
      );

      // Verify all 4 Vietnamese formatters are brand-compliant with 0 technical leakage
      const zeroReply = formatZeroOrderAccountReplyVi();
      expect(zeroReply).toContain('chưa ghi nhận đơn hàng nào');
      expect(zeroReply).toContain('TryVibe Fashion Store');
      expect(zeroReply).toContain('ORD-...');
      expect(zeroReply).toContain('OTP');
      assertNoForbiddenTechLeak(zeroReply);

      const pickReply = formatLegitimatePickOrderReplyVi(twoRealOrdersProfile, {
        ocrFallback: true,
      });
      expect(pickReply).toContain('#ORD-2026-001234');
      expect(pickReply).toContain('#ORD-2026-000888');
      expect(pickReply).toContain('Còn hạn đổi trả');
      expect(pickReply).toContain('Quá hạn đổi trả');
      assertNoForbiddenTechLeak(pickReply);

      const unownedReply = formatUnownedOrFabricatedOrderReplyVi('ORD-2026-999999');
      expect(unownedReply).toContain('#ORD-2026-999999');
      expect(unownedReply).toContain('chưa tìm thấy');
      expect(unownedReply.toLowerCase()).not.toContain('thuộc người khác');
      expect(unownedReply.toLowerCase()).not.toContain('thuộc tài khoản khác');
      assertNoForbiddenTechLeak(unownedReply);

      const guestReply = formatUnverifiedGuestOrderClaimReplyVi();
      expect(guestReply).toContain('đăng nhập');
      expect(guestReply).toContain('OTP 6 số');
      assertNoForbiddenTechLeak(guestReply);
    });

    it('handles ZERO_ORDER_ACCOUNT_CLAIM on both text claim and image upload: explains 0 orders, emits 0 admin:chat-queue notifications, keeps ACTIVE & aiMuted=false', async () => {
      const userId = `u_zero_${randomUUID().slice(0, 8)}`;
      const sessionId = await createCustomerSession(userId);
      const beforeEvents = emittedEvents.length;

      // 1. Text refund/return claim (even asking for CSKH!) -> blocked from escalating, clear 0-order reply
      const textTurn = await reqJson<{
        escalated: boolean;
        aiMuted: boolean;
        session: ChatSessionDTO;
        assistantMessage: { contentRedacted: string } | null;
      }>('POST', `/internal/chatbot/storefront/sessions/${sessionId}/messages`, {
        body: {
          message: 'Tôi muốn đổi trả và hoàn tiền đơn hàng ngay, cho tôi gặp chuyên viên CSKH!',
          customerOrderProfile: zeroOrderClaimProfile,
          legitimacyVerdict: CustomerLegitimacyVerdict.ZERO_ORDER_ACCOUNT_CLAIM,
        },
        headers: { 'x-actor-id': userId },
      });

      expect(textTurn.status).toBe(200);
      expect(textTurn.json.data!.escalated).toBe(false);
      expect(textTurn.json.data!.aiMuted).toBe(false);
      expect(textTurn.json.data!.session.status).toBe(ChatSessionStatus.ACTIVE);
      expect(textTurn.json.data!.session.aiMuted).toBe(false);
      expect(textTurn.json.data!.session.legitimacyVerdict).toBe(
        CustomerLegitimacyVerdict.ZERO_ORDER_ACCOUNT_CLAIM,
      );
      expect(textTurn.json.data!.session.customerOrderProfile?.totalOrders).toBe(0);
      const reply1 = textTurn.json.data!.assistantMessage!.contentRedacted;
      expect(reply1).toContain('chưa ghi nhận đơn hàng nào');
      expect(reply1).toContain('ORD-...');
      assertNoForbiddenTechLeak(reply1);

      // 2. Uploading an unmatched image on the 0-order account -> stays ACTIVE, aiMuted=false, 0-order reply
      const uploadRes = await reqJson<{
        autoEscalated: boolean;
        session: ChatSessionDTO;
        assistantMessage: { contentRedacted: string } | null;
        customerOrderProfile?: CustomerOrderProfile | null;
        legitimacyVerdict?: CustomerLegitimacyVerdict | null;
      }>('POST', `/internal/chatbot/sessions/${sessionId}/attachments`, {
        body: {
          attachmentType: ChatAttachmentType.AUTO,
          imageCategory: ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF,
          minioBucket: 'atelier-private-tryon',
          minioObjectKey: `chat-receipts/${sessionId}/zero-order-img.png`,
          mimeType: 'image/png',
          byteSize: 32_000,
          phashHex: '445566778899aabb',
          exifSuspicious: false,
          ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
          customerOrderProfile: zeroOrderClaimProfile,
          legitimacyVerdict: CustomerLegitimacyVerdict.ZERO_ORDER_ACCOUNT_CLAIM,
          userId,
        },
        headers: { 'x-actor-id': userId },
      });

      expect(uploadRes.status).toBe(201);
      expect(uploadRes.json.data!.autoEscalated).toBe(false);
      expect(uploadRes.json.data!.session.status).toBe(ChatSessionStatus.ACTIVE);
      expect(uploadRes.json.data!.session.aiMuted).toBe(false);
      expect(uploadRes.json.data!.legitimacyVerdict).toBe(
        CustomerLegitimacyVerdict.ZERO_ORDER_ACCOUNT_CLAIM,
      );
      const reply2 = uploadRes.json.data!.assistantMessage!.contentRedacted;
      expect(reply2).toContain('chưa ghi nhận đơn hàng nào');
      assertNoForbiddenTechLeak(reply2);

      // 3. Handover button spam on fake-order claim is rejected with 403
      const handoverDenied = await reqJson(
        'POST',
        `/internal/chatbot/storefront/sessions/${sessionId}/handover`,
        {
          body: {
            reason: 'Đòi hoàn tiền đơn hàng giả',
            customerOrderProfile: zeroOrderClaimProfile,
            legitimacyVerdict: CustomerLegitimacyVerdict.ZERO_ORDER_ACCOUNT_CLAIM,
          },
          headers: { 'x-actor-id': userId },
        },
      );
      expect(handoverDenied.status).toBe(403);

      // 4. Mixed-intent handover ("Tôi đã mua sản phẩm này muốn tư vấn") on 0-order account
      //    with BFF suppressAdminEscalation + abuseStrikeSnapshot is also blocked 403 & emits 0 admin queue events
      const mixedHandoverDenied = await reqJson(
        'POST',
        `/internal/chatbot/storefront/sessions/${sessionId}/handover`,
        {
          body: {
            reason: 'Tôi đã mua sản phẩm này muốn tư vấn',
            customerOrderProfile: zeroOrderClaimProfile,
            legitimacyVerdict: CustomerLegitimacyVerdict.ZERO_ORDER_ACCOUNT_CLAIM,
            suppressAdminEscalation: true,
            abuseStrikeSnapshot: {
              strikeCount: 1,
              restrictionLevel: AbuseRestrictionLevel.WARN,
              cooldownUntil: null,
              reasonCode: 'ZERO_ORDER_ACCOUNT_CLAIM',
              remainingUploadsBeforeCooldown: 1,
            },
          },
          headers: { 'x-actor-id': userId },
        },
      );
      expect(mixedHandoverDenied.status).toBe(403);
      expect(mixedHandoverDenied.json.error?.message).toContain(
        'chưa ghi nhận đơn hàng nào',
      );
      expect(mixedHandoverDenied.json.error?.details?.suppressAdminEscalation).toBe(
        true,
      );

      // Zero admin:chat-queue broadcasts or HANDOVER_REQUESTED events across all 3 attempts!
      const sessionEvents = emittedEvents
        .slice(beforeEvents)
        .filter((e) => e.sessionId === sessionId);
      expect(
        sessionEvents.some((e) => e.event === CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED),
      ).toBe(false);
      for (const ev of sessionEvents) {
        expect(ev.notifyAdminQueue).toBe(false);
      }

      // getSessionDetail() exposes persisted customerOrderProfile & legitimacyVerdict
      const detail = await reqJson<ChatSessionDetailDTO>(
        'GET',
        `/internal/chatbot/storefront/sessions/${sessionId}?userId=${encodeURIComponent(userId)}`,
        { headers: { 'x-actor-id': userId } },
      );
      expect(detail.status).toBe(200);
      expect(detail.json.data!.legitimacyVerdict).toBe(
        CustomerLegitimacyVerdict.ZERO_ORDER_ACCOUNT_CLAIM,
      );
      expect(detail.json.data!.customerOrderProfile?.totalOrders).toBe(0);
      expect(detail.json.data!.session.legitimacyVerdict).toBe(
        CustomerLegitimacyVerdict.ZERO_ORDER_ACCOUNT_CLAIM,
      );
    });

    it('handles LEGITIMATE_HAS_ORDERS (2 real orders): lists both real orders with return status on OCR fallback upload and general check-order query without hallucinating, and includes profile in handoverSummary', async () => {
      const userId = `u_legit_${randomUUID().slice(0, 8)}`;
      const sessionId = await createCustomerSession(userId);
      const beforeEvents = emittedEvents.length;

      // 1. OCR fallback upload (`FALLBACK_OFFLINE` + `INVALID_OR_UNREADABLE`) -> lists both real orders cleanly!
      const fallbackUpload = await reqJson<{
        autoEscalated: boolean;
        session: ChatSessionDTO;
        assistantMessage: { contentRedacted: string } | null;
      }>('POST', `/internal/chatbot/sessions/${sessionId}/attachments`, {
        body: {
          attachmentType: ChatAttachmentType.AUTO,
          imageCategory: ChatImageProofCategory.INVALID_OR_UNREADABLE,
          minioBucket: 'atelier-private-tryon',
          minioObjectKey: `chat-receipts/${sessionId}/blurry-invoice.png`,
          mimeType: 'image/png',
          byteSize: 64_000,
          phashHex: '5566778899aabbcc',
          exifSuspicious: false,
          ocrMode: ReceiptOcrMode.FALLBACK_OFFLINE,
          forensicsVerdict: ReceiptForensicsVerdict.UNVERIFIED_OFFLINE,
          customerOrderProfile: twoRealOrdersProfile,
          legitimacyVerdict: CustomerLegitimacyVerdict.LEGITIMATE_HAS_ORDERS,
          userId,
        },
        headers: { 'x-actor-id': userId },
      });

      expect(fallbackUpload.status).toBe(201);
      expect(fallbackUpload.json.data!.autoEscalated).toBe(false);
      expect(fallbackUpload.json.data!.session.status).toBe(ChatSessionStatus.ACTIVE);
      expect(fallbackUpload.json.data!.session.aiMuted).toBe(false);
      expect(fallbackUpload.json.data!.session.customerOrderProfile?.totalOrders).toBe(2);
      const uploadReply = fallbackUpload.json.data!.assistantMessage!.contentRedacted;
      expect(uploadReply).toContain('#ORD-2026-001234');
      expect(uploadReply).toContain('#ORD-2026-000888');
      expect(uploadReply).toContain('Còn hạn đổi trả');
      expect(uploadReply).toContain('Quá hạn đổi trả');
      assertNoForbiddenTechLeak(uploadReply);

      // 2. Text query "kiểm tra đơn giúp tôi" -> lists exact 2 real orders & return status
      const checkTurn = await reqJson<{
        escalated: boolean;
        session: ChatSessionDTO;
        assistantMessage: { contentRedacted: string } | null;
      }>('POST', `/internal/chatbot/storefront/sessions/${sessionId}/messages`, {
        body: {
          message: 'Kiểm tra đơn giúp tôi',
          customerOrderProfile: twoRealOrdersProfile,
          legitimacyVerdict: CustomerLegitimacyVerdict.LEGITIMATE_HAS_ORDERS,
        },
        headers: { 'x-actor-id': userId },
      });

      expect(checkTurn.status).toBe(200);
      expect(checkTurn.json.data!.escalated).toBe(false);
      expect(checkTurn.json.data!.session.status).toBe(ChatSessionStatus.ACTIVE);
      const textReply = checkTurn.json.data!.assistantMessage!.contentRedacted;
      expect(textReply).toContain('#ORD-2026-001234');
      expect(textReply).toContain('#ORD-2026-000888');
      expect(textReply).toContain('Còn hạn đổi trả');
      expect(textReply).toContain('Quá hạn đổi trả');
      assertNoForbiddenTechLeak(textReply);

      // Still 0 admin:chat-queue notifications before explicit handover
      const preHandoverEvents = emittedEvents
        .slice(beforeEvents)
        .filter((e) => e.sessionId === sessionId);
      expect(
        preHandoverEvents.some((e) => e.event === CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED),
      ).toBe(false);

      // 3. Explicit handover by legitimate customer populates customerOrderProfile & legitimacyVerdict on handoverSummary
      const handoverOk = await reqJson<{
        session: ChatSessionDTO;
        handoverSummary: ChatHandoverSummaryCard;
      }>('POST', `/internal/chatbot/storefront/sessions/${sessionId}/handover`, {
        body: {
          reason: 'Cần chuyên viên hỗ trợ kiểm tra đổi size đơn hàng',
          customerOrderProfile: twoRealOrdersProfile,
          legitimacyVerdict: CustomerLegitimacyVerdict.LEGITIMATE_HAS_ORDERS,
        },
        headers: { 'x-actor-id': userId },
      });
      expect(handoverOk.status).toBe(200);
      expect(handoverOk.json.data!.handoverSummary.legitimacyVerdict).toBe(
        CustomerLegitimacyVerdict.LEGITIMATE_HAS_ORDERS,
      );
      expect(handoverOk.json.data!.handoverSummary.customerOrderProfile?.totalOrders).toBe(2);
    });

    it('handles UNOWNED_OR_FABRICATED_ORDER with strict Zero-IDOR (no CSKH escalation) and UNVERIFIED_GUEST_ORDER_CLAIM with OTP guidance', async () => {
      const userId = `u_unowned_${randomUUID().slice(0, 8)}`;
      const sessionId = await createCustomerSession(userId);
      const beforeEvents = emittedEvents.length;

      const unownedTurn = await reqJson<{
        escalated: boolean;
        aiMuted: boolean;
        session: ChatSessionDTO;
        assistantMessage: { contentRedacted: string } | null;
      }>('POST', `/internal/chatbot/storefront/sessions/${sessionId}/messages`, {
        body: {
          message: 'Cho tôi gặp chuyên viên CSKH kiểm tra hoàn tiền đơn ORD-2026-999999',
          customerOrderProfile: unownedOrderProfile,
          legitimacyVerdict: CustomerLegitimacyVerdict.UNOWNED_OR_FABRICATED_ORDER,
        },
        headers: { 'x-actor-id': userId },
      });

      expect(unownedTurn.status).toBe(200);
      expect(unownedTurn.json.data!.escalated).toBe(false);
      expect(unownedTurn.json.data!.aiMuted).toBe(false);
      expect(unownedTurn.json.data!.session.status).toBe(ChatSessionStatus.ACTIVE);
      const unownedReply = unownedTurn.json.data!.assistantMessage!.contentRedacted;
      expect(unownedReply).toContain('#ORD-2026-999999');
      expect(unownedReply).toContain('chưa tìm thấy');
      expect(unownedReply.toLowerCase()).not.toContain('thuộc người khác');
      expect(unownedReply.toLowerCase()).not.toContain('thuộc tài khoản khác');
      assertNoForbiddenTechLeak(unownedReply);

      const unownedEvents = emittedEvents
        .slice(beforeEvents)
        .filter((e) => e.sessionId === sessionId);
      expect(
        unownedEvents.some((e) => e.event === CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED),
      ).toBe(false);
      for (const ev of unownedEvents) {
        expect(ev.notifyAdminQueue).toBe(false);
      }

      // Unverified guest claim -> invites login or 6-digit OTP
      const guestId = `g_unver_${randomUUID().slice(0, 8)}`;
      const guestSessionId = await createGuestSession(guestId);
      const guestTurn = await reqJson<{
        escalated: boolean;
        assistantMessage: { contentRedacted: string } | null;
      }>('POST', `/internal/chatbot/storefront/sessions/${guestSessionId}/messages`, {
        body: {
          message: 'Kiểm tra trạng thái đơn hàng giúp tôi',
          guestSessionId: guestId,
          customerOrderProfile: unverifiedGuestProfile,
          legitimacyVerdict: CustomerLegitimacyVerdict.UNVERIFIED_GUEST_ORDER_CLAIM,
        },
        headers: { 'x-guest-session-id': guestId },
      });

      expect(guestTurn.status).toBe(200);
      expect(guestTurn.json.data!.escalated).toBe(false);
      const guestReply = guestTurn.json.data!.assistantMessage!.contentRedacted;
      expect(guestReply).toContain('đăng nhập');
      expect(guestReply).toContain('OTP 6 số');
      assertNoForbiddenTechLeak(guestReply);
    });

    it('enforces Zero-Trust by stripping spoofed context.customerOrderProfile & context.legitimacyVerdict and preserves transactionalDbConnections === 0', async () => {
      const guestId = `g_zt_legit_${randomUUID().slice(0, 8)}`;
      const sessionId = await createGuestSession(guestId);

      const handleChatSpy = vi.spyOn(app.orchestrator, 'handleChat');
      const spoofRes = await reqJson<{
        escalated: boolean;
        session: ChatSessionDTO;
        assistantMessage: { contentRedacted: string } | null;
      }>('POST', `/internal/chatbot/storefront/sessions/${sessionId}/messages`, {
        body: {
          message: 'Kiểm tra đơn giúp tôi',
          guestSessionId: guestId,
          context: {
            page: '/orders',
            customerOrderProfile: twoRealOrdersProfile,
            legitimacyVerdict: CustomerLegitimacyVerdict.LEGITIMATE_HAS_ORDERS,
          },
        },
        headers: { 'x-guest-session-id': guestId },
      });

      expect(spoofRes.status).toBe(200);
      expect(spoofRes.json.data!.escalated).toBe(false);
      expect(spoofRes.json.data!.session.customerOrderProfile).toBeNull();
      expect(spoofRes.json.data!.session.legitimacyVerdict).toBeNull();

      expect(handleChatSpy).toHaveBeenCalledTimes(1);
      const forwardedReq = handleChatSpy.mock.calls[0]?.[0];
      expect(forwardedReq?.customerOrderProfile).toBeNull();
      expect(forwardedReq?.legitimacyVerdict).toBeNull();
      expect(
        (forwardedReq?.context as Record<string, unknown> | undefined)?.customerOrderProfile,
      ).toBeUndefined();
      expect(
        (forwardedReq?.context as Record<string, unknown> | undefined)?.legitimacyVerdict,
      ).toBeUndefined();
      // Spoofed real orders MUST NOT leak into AI reply
      expect(spoofRes.json.data!.assistantMessage?.contentRedacted ?? '').not.toContain(
        'ORD-2026-001234',
      );
      expect(spoofRes.json.data!.assistantMessage?.contentRedacted ?? '').not.toContain(
        'ORD-2026-000888',
      );
      handleChatSpy.mockRestore();

      const healthRes = await fetch(`${baseUrl}/health`);
      const health = (await healthRes.json()) as {
        metadata?: { transactionalDbConnections?: number };
      };
      expect(healthRes.status).toBe(200);
      expect(health.metadata?.transactionalDbConnections).toBe(0);
    });
  });
});
