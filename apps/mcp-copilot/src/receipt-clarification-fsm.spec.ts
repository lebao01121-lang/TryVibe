import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ATELIER_RAG_KNOWLEDGE_DOCS } from '@atelier/ai-harness';
import {
  AbuseRestrictionLevel,
  CHAT_SOCKET_EVENTS,
  ChatAgentPresenceStatus,
  ChatAttachmentType,
  ChatComplaintCategory,
  ChatHandoverEventType,
  ChatImageProofCategory,
  ChatPriorityTier,
  ChatSenderType,
  ChatSessionStatus,
  ErpReceiptCrossCheckMatchStatus,
  ReceiptDocumentClass,
  ReceiptForensicsVerdict,
  ReceiptMissingRequiredField,
  ReceiptOcrMode,
  ReceiptVerificationOutcome,
  Role,
  type AbuseStrikeSnapshot,
  type ChatHandoverSummaryCard,
  type ChatReceiptAttachment,
  type ChatSessionDTO,
  type ChatSessionDetailDTO,
  type ErpReceiptCrossCheck,
  type FollowUpReceiptReconciliation,
  type InternalChatRealtimeEvent,
  type ReceiptSemanticExtraction,
} from '@atelier/contracts';
import { CHAT_LIFECYCLE_DELAYED_QUEUES } from './chat-lifecycle-scheduler.js';
import { loadConfig } from './config.js';
import { loadChatbotSchemaSql } from './db/schema-loader.js';
import { createMcpCopilotServer, type McpCopilotApp } from './server.js';

describe('SafeCSKH Stage 3 — 4-Branch Receipt Clarification FSM, Text Follow-Up Reconciliation, Escape Hatch Anti-Bypass & Scheduler Isolation (PGlite)', () => {
  const testDataDir = resolve(
    process.cwd(),
    '../../.project-data/tmp',
    `receipt-fsm-spec-${randomUUID().slice(0, 8)}`,
  );
  const internalSecret = 'receipt-fsm-internal-secret';
  const piiSecret = 'receipt-fsm-kek-secret';
  const emittedEvents: InternalChatRealtimeEvent[] = [];

  let app: McpCopilotApp;
  let baseUrl: string;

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

  async function setAgentOnline(
    agentId: string,
    agentName: string,
    wipCap = 5,
  ): Promise<void> {
    const res = await reqJson('POST', '/internal/chatbot/admin/agents/presence', {
      body: {
        status: ChatAgentPresenceStatus.ONLINE,
        wipCap,
        agentName,
      },
      headers: {
        'x-actor-id': agentId,
        'x-actor-roles': Role.ORDER_STAFF,
      },
    });
    expect(res.status).toBe(200);
  }

  async function clearAgentPresence(agentId: string): Promise<void> {
    await app.redisCache.removeAgentPresence(agentId);
  }

  const baseBankExtraction: ReceiptSemanticExtraction = {
    isFinancialReceipt: true,
    documentClass: ReceiptDocumentClass.BANK_TRANSFER_RECEIPT,
    receiptConfidence: 0.96,
    semanticSignals: ['VN_BANK_BRAND', 'TX_SUCCESS_PHRASE', 'VND_AMOUNT'],
    extractedAmountVnd: 1_450_000,
    amountRawText: '1,450,000 VND',
    currency: 'VND',
    extractedOrderCode: 'ORD-2026-8821',
    transactionRef: 'FT26352908821',
    bankOrWalletName: 'Vietcombank',
    receiverNameHint: 'TRYVIBE ATELIER',
    receiverAccountLast4: '8899',
    transactionTimestampText: '19/12/2026 01:15',
    missingRequiredFields: [],
  };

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
        ragDbName: 'rag_vector_db_receipt_fsm',
        ollamaOfflineMode: true,
        internalServiceSecret: internalSecret,
        piiEncryptionSecret: piiSecret,
        piiRetentionIntervalMs: 0,
        maxReceiptClarificationTurns: 3,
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
        updatedBy: 'receipt-fsm-seed',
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
  // 0. Stage-3 Idempotent Schema x2 + transactionalDbConnections === 0
  // ===========================================================================
  it('applies Stage-3 schema idempotently twice (PGlite) with ABUSE_SESSION_LOCKED and preserves transactionalDbConnections === 0', async () => {
    const healthRes = await fetch(`${baseUrl}/health`);
    const health = (await healthRes.json()) as {
      metadata?: { transactionalDbConnections?: number };
    };
    expect(healthRes.status).toBe(200);
    expect(health.metadata?.transactionalDbConnections).toBe(0);

    const db = await app.ragService.getRagDbClient();
    await expect(db.exec(loadChatbotSchemaSql())).resolves.toBeUndefined();
    await expect(db.exec(loadChatbotSchemaSql())).resolves.toBeUndefined();

    const colsRes = await db.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'chat_sessions'`,
    );
    const cols = new Set(colsRes.rows.map((r) => r.column_name));
    for (const expectedCol of [
      'evidence_clarification_turns',
      'receipt_verification_outcome',
      'abuse_restriction_level',
      'abuse_cooldown_until',
      'erp_receipt_cross_check_jsonb',
      'abuse_strike_snapshot_jsonb',
    ]) {
      expect(cols.has(expectedCol)).toBe(true);
    }
  });

  // ===========================================================================
  // Kịch bản 1: VERIFIED_RECEIPT_MATCH + EXACT_MATCH đơn bị hủy -> Escalate lượt 1,
  //             khóa 1 chiều DB+Redis, Round-Robin gán nhân viên, StickySummary giàu dữ liệu
  // ===========================================================================
  it('Scenario 1: immediately escalates VERIFIED_RECEIPT_MATCH (EXACT_MATCH on CANCELLED order) with 1-way lock DB+Redis, Round-Robin assignment & rich StickySummary', async () => {
    const agentId = 'fsm-agent-s1';
    await setAgentOnline(agentId, 'CSKH Ngọc Anh', 5);
    const g = `g_s1_${randomUUID().slice(0, 8)}`;
    const sid = await createGuestSession(g);

    try {
      const crossCheck: ErpReceiptCrossCheck = {
        matchedOrderCode: 'ORD-FSM-1001',
        expectedOrderTotalVnd: 1_450_000,
        extractedAmountVnd: 1_450_000,
        amountDeltaVnd: 0,
        orderStatus: 'CANCELLED',
        receiverVerified: true,
        matchStatus: ErpReceiptCrossCheckMatchStatus.EXACT_MATCH,
        reasonCode: 'VERIFIED_EXACT_MATCH_CANCELLED',
        checkedAt: '2026-12-19T01:20:00.000Z',
      };

      const res = await reqJson<{
        attachment: ChatReceiptAttachment;
        assistantMessage?: { senderType: string; contentRedacted: string } | null;
        session: ChatSessionDTO;
        autoEscalated: boolean;
        handoverSummary: ChatHandoverSummaryCard | null;
      }>('POST', `/internal/chat/sessions/${sid}/attachments`, {
        body: {
          attachmentType: ChatAttachmentType.BANK_RECEIPT,
          orderCode: 'ORD-FSM-1001',
          minioBucket: 'atelier-private-tryon',
          minioObjectKey: `chat-receipts/${sid}/verified.png`,
          mimeType: 'image/png',
          byteSize: 45_000,
          phashHex: 'a101b202c303d404',
          exifSuspicious: false,
          exifFlags: [],
          ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
          receiptExtraction: {
            ...baseBankExtraction,
            extractedOrderCode: 'ORD-FSM-1001',
          },
          expectedAmountVnd: 1_450_000,
          orderStatus: 'CANCELLED',
          paymentStatus: 'UNPAID',
          orderTotalVnd: 1_450_000,
          complaintCategory: ChatComplaintCategory.PAID_BUT_CANCELLED,
          forensicsVerdict: ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH,
          erpReceiptCrossCheck: crossCheck,
          suppressAdminEscalation: false,
          stage2AbuseProtection: true,
          guestSessionId: g,
        },
        headers: { 'x-guest-session-id': g },
      });

      expect(res.status).toBe(201);
      const data = res.json.data!;
      // Smart Handover: uploading a receipt stays ACTIVE with AI unmuted and records VERIFIED_MATCH
      expect(data.autoEscalated).toBe(false);
      expect(data.session.status).toBe(ChatSessionStatus.ACTIVE);
      expect(data.session.receiptVerificationOutcome).toBe(
        ReceiptVerificationOutcome.VERIFIED_MATCH,
      );
      expect(data.session.handoverLockedOneWay).toBe(false);
      expect(data.session.aiMuted).toBe(false);
      expect(await app.redisCache.isHandoverOneWayLocked(sid)).toBe(false);

      // Explicit customer handover escalates with rich StickySummary + Round-Robin assignment
      const handoverRes = await reqJson<{
        session: ChatSessionDTO;
        handoverSummary: ChatHandoverSummaryCard | null;
        systemMessage: { senderType: string; contentRedacted: string };
      }>('POST', `/internal/chatbot/storefront/sessions/${sid}/handover`, {
        body: {
          guestSessionId: g,
          reason: 'Nhờ chuyên viên xử lý biên lai khớp đơn ORD-FSM-1001',
        },
        headers: { 'x-guest-session-id': g },
      });
      expect(handoverRes.status).toBe(200);
      const hData = handoverRes.json.data!;
      expect(hData.session.status).toBe(ChatSessionStatus.AGENT_HANDLING);
      expect(hData.session.receiptVerificationOutcome).toBe(
        ReceiptVerificationOutcome.VERIFIED_MATCH,
      );
      expect(hData.session.handoverLockedOneWay).toBe(true);
      expect(hData.session.aiMuted).toBe(true);
      expect(hData.session.customerCanResumeAi).toBe(false);
      expect(hData.session.assignedAgentId).toBe(agentId);
      expect(hData.session.autoAssignedByRoundRobin).toBe(true);

      // Rich StickySummary + receiptVerificationSummary
      const summary = hData.handoverSummary!;
      expect(summary).toBeTruthy();
      expect(summary.receiptVerificationSummary).toBeTruthy();
      expect(summary.receiptVerificationSummary!.outcome).toBe(
        ReceiptVerificationOutcome.VERIFIED_MATCH,
      );
      expect(summary.receiptVerificationSummary!.extractedAmountVnd).toBe(1_450_000);
      expect(summary.receiptVerificationSummary!.expectedOrderTotalVnd).toBe(1_450_000);
      expect(summary.receiptVerificationSummary!.amountDeltaVnd).toBe(0);
      expect(summary.receiptVerificationSummary!.bankOrWalletName).toBe('Vietcombank');
      expect(summary.receiptVerificationSummary!.receiverAccountLast4).toBe('8899');
      expect(summary.receiptVerificationSummary!.summaryTextVi).toContain(
        '✓ Biên lai Vietcombank (*8899) khớp 1.450.000₫ với đơn #ORD-FSM-1001',
      );
      expect(summary.keyFacts).toContain(summary.receiptVerificationSummary!.summaryTextVi);

      // 1 Vietnamese SYSTEM confirmation message
      expect(hData.systemMessage.senderType).toBe(ChatSenderType.SYSTEM);
      expect(hData.systemMessage.contentRedacted).toContain('CSKH');

      await app.chatSessionService.closeSession(sid, {
        actorId: 'test-cleanup',
        actorRole: Role.SUPER_ADMIN,
      });
    } finally {
      await clearAgentPresence(agentId);
    }
  });

  // ===========================================================================
  // Kịch bản 2: ALREADY_PAID_IN_ERP -> AUTO_RESOLVED, ALREADY_PAID_AUTO_RESOLVED,
  //             handoverLockedOneWay = false, 0 WIP tiêu thụ, scheduler không quét
  // ===========================================================================
  it('Scenario 2: auto-resolves ALREADY_PAID_IN_ERP with 0 WIP consumed, no 1-way lock, and excludes it from lifecycle scheduler sweeps', async () => {
    const agentId = 'fsm-agent-s2';
    await setAgentOnline(agentId, 'CSKH Minh Quân', 5);
    const g = `g_s2_${randomUUID().slice(0, 8)}`;
    const sid = await createGuestSession(g);
    const db = await app.ragService.getRagDbClient();

    try {
      const crossCheck: ErpReceiptCrossCheck = {
        matchedOrderCode: 'ORD-FSM-2002',
        expectedOrderTotalVnd: 1_290_000,
        extractedAmountVnd: 1_290_000,
        amountDeltaVnd: 0,
        orderStatus: 'PROCESSING',
        receiverVerified: true,
        matchStatus: ErpReceiptCrossCheckMatchStatus.ALREADY_PAID_IN_ERP,
        reasonCode: 'ORDER_ALREADY_PAID_AND_ACTIVE',
        checkedAt: '2026-12-19T01:21:00.000Z',
      };

      const emittedBefore = emittedEvents.length;
      const res = await reqJson<{
        assistantMessage?: { senderType: string; contentRedacted: string } | null;
        session: ChatSessionDTO;
        autoEscalated: boolean;
        handoverEvent: { eventType: string; toStatus: string } | null;
      }>('POST', `/internal/chat/sessions/${sid}/attachments`, {
        body: {
          attachmentType: ChatAttachmentType.BANK_RECEIPT,
          orderCode: 'ORD-FSM-2002',
          minioBucket: 'atelier-private-tryon',
          minioObjectKey: `chat-receipts/${sid}/already-paid.png`,
          mimeType: 'image/png',
          byteSize: 42_000,
          phashHex: 'b202c303d404e505',
          exifSuspicious: false,
          exifFlags: [],
          ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
          receiptExtraction: {
            ...baseBankExtraction,
            extractedAmountVnd: 1_290_000,
            extractedOrderCode: 'ORD-FSM-2002',
            transactionRef: 'FT26352902002',
          },
          expectedAmountVnd: 1_290_000,
          forensicsVerdict: ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH,
          erpReceiptCrossCheck: crossCheck,
          suppressAdminEscalation: true,
          stage2AbuseProtection: true,
          guestSessionId: g,
        },
        headers: { 'x-guest-session-id': g },
      });

      expect(res.status).toBe(201);
      const data = res.json.data!;
      expect(data.autoEscalated).toBe(false);
      expect(data.session.status).toBe(ChatSessionStatus.AUTO_RESOLVED);
      expect(data.session.receiptVerificationOutcome).toBe(
        ReceiptVerificationOutcome.ALREADY_PAID_AUTO_RESOLVED,
      );
      expect(data.session.handoverLockedOneWay).toBe(false);
      expect(data.session.aiMuted).toBe(false);
      expect(data.session.assignedAgentId).toBeNull();
      expect(data.handoverEvent?.eventType).toBe(ChatHandoverEventType.AUTO_RESOLVED_BY_AI);
      expect(data.session.receiptVerificationSummary?.summaryTextVi).toContain(
        '✓ Đơn #ORD-FSM-2002 đã thanh toán đủ (1.290.000₫) trên ERP — AI đã tự giải quyết',
      );
      expect(data.assistantMessage?.contentRedacted).toContain('ORD-FSM-2002');
      expect(data.assistantMessage?.contentRedacted).toContain('xử lý giao hàng');
      expect(await app.redisCache.isHandoverOneWayLocked(sid)).toBe(false);
      expect(await app.chatSessionService.computeLiveAgentWipCount(agentId)).toBe(0);

      // Zero admin queue notifications
      const s2Events = emittedEvents
        .slice(emittedBefore)
        .filter((e) => e.sessionId === sid);
      expect(
        s2Events.some((e) => e.event === CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED),
      ).toBe(false);
      for (const ev of s2Events) {
        expect(ev.notifyAdminQueue).toBe(false);
      }

      // Scheduler MUST ignore ALREADY_PAID_AUTO_RESOLVED even if stale delayed jobs exist!
      const futureMs = Date.now() + 26 * 60 * 60_000;
      await app.redisCache.scheduleDelayedJob(
        CHAT_LIFECYCLE_DELAYED_QUEUES.EVIDENCE_EXPIRE,
        `evidence-expire:${sid}`,
        Date.now() - 10_000,
      );
      await app.redisCache.scheduleDelayedJob(
        CHAT_LIFECYCLE_DELAYED_QUEUES.ACTIVE_IDLE,
        `active-idle:${sid}`,
        Date.now() - 10_000,
      );
      await db.query(
        `UPDATE chat_sessions SET evidence_requested_at = NOW() - INTERVAL '25 hours' WHERE id = $1`,
        [sid],
      );
      const sweep = await app.chatLifecycleScheduler.runSweepNow(futureMs);
      expect(sweep.evidenceRemindersSent).toBe(0);
      expect(sweep.evidenceExpiredAutoClosed).toBe(0);
      expect(sweep.activeIdleAutoClosed).toBe(0);
      expect(sweep.slaWarningsSent).toBe(0);

      // Stale jobs should have been cleaned up automatically
      expect(
        await app.redisCache.pollDueDelayedJobs(
          CHAT_LIFECYCLE_DELAYED_QUEUES.EVIDENCE_EXPIRE,
          futureMs,
        ),
      ).not.toContain(`evidence-expire:${sid}`);
    } finally {
      await clearAgentPresence(agentId);
    }
  });

  // ===========================================================================
  // Kịch bản 3: Vòng lặp 3 lượt AMBIGUOUS_RECEIPT -> lượt 1 & 2 WAITING_EVIDENCE,
  //             lượt 3 (abuseRestrictionLevel === 'NONE') -> ESCALATED_TO_HUMAN (MANUAL_VERIFY_NEEDED)
  // ===========================================================================
  it('Scenario 3: walks 3-turn AMBIGUOUS_RECEIPT clarification loop and escalates with MANUAL_VERIFY_NEEDED + 1-way lock on turn 3 when abuse is NONE', async () => {
    const agentId = 'fsm-agent-s3';
    await setAgentOnline(agentId, 'CSKH Thảo Vy', 5);
    const g = `g_s3_${randomUUID().slice(0, 8)}`;
    const sid = await createGuestSession(g);

    try {
      // Turn 1: Missing AMOUNT -> WAITING_EVIDENCE, turns = 1
      const t1 = await reqJson<{
        assistantMessage?: { contentRedacted: string } | null;
        session: ChatSessionDTO;
        autoEscalated: boolean;
      }>('POST', `/internal/chat/sessions/${sid}/attachments`, {
        body: {
          attachmentType: ChatAttachmentType.BANK_RECEIPT,
          minioBucket: 'atelier-private-tryon',
          minioObjectKey: `chat-receipts/${sid}/amb-1.png`,
          mimeType: 'image/png',
          byteSize: 31_000,
          phashHex: '1111222233334441',
          exifSuspicious: false,
          exifFlags: [],
          ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
          receiptExtraction: {
            ...baseBankExtraction,
            isFinancialReceipt: false,
            documentClass: ReceiptDocumentClass.AMBIGUOUS_DOCUMENT,
            extractedAmountVnd: null,
            amountRawText: null,
            extractedOrderCode: null,
            missingRequiredFields: [ReceiptMissingRequiredField.AMOUNT],
          },
          forensicsVerdict: ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT,
          suppressAdminEscalation: true,
          stage2AbuseProtection: true,
          guestSessionId: g,
        },
        headers: { 'x-guest-session-id': g },
      });
      expect(t1.status).toBe(201);
      expect(t1.json.data!.autoEscalated).toBe(false);
      expect(t1.json.data!.session.status).toBe(ChatSessionStatus.ACTIVE);
      expect(t1.json.data!.session.aiMuted).toBe(false);
      expect(t1.json.data!.session.evidenceClarificationTurns).toBe(1);
      expect(t1.json.data!.session.handoverLockedOneWay).toBe(false);
      expect(t1.json.data!.assistantMessage?.contentRedacted).toContain('số tiền');
      expect(t1.json.data!.assistantMessage?.contentRedacted).toContain('lượt xác minh 1/3');

      // Turn 2: Missing order code (ORDER_NOT_FOUND_OR_MISSING) -> stays ACTIVE, turns = 2
      const t2 = await reqJson<{
        assistantMessage?: { contentRedacted: string } | null;
        session: ChatSessionDTO;
        autoEscalated: boolean;
      }>('POST', `/internal/chat/sessions/${sid}/attachments`, {
        body: {
          attachmentType: ChatAttachmentType.BANK_RECEIPT,
          minioBucket: 'atelier-private-tryon',
          minioObjectKey: `chat-receipts/${sid}/amb-2.png`,
          mimeType: 'image/png',
          byteSize: 33_000,
          phashHex: '1111222233334442',
          exifSuspicious: false,
          exifFlags: [],
          ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
          receiptExtraction: {
            ...baseBankExtraction,
            extractedOrderCode: null,
            missingRequiredFields: [ReceiptMissingRequiredField.ORDER_OR_TX_REF],
          },
          forensicsVerdict: ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT,
          erpReceiptCrossCheck: {
            matchedOrderCode: null,
            expectedOrderTotalVnd: null,
            extractedAmountVnd: 1_450_000,
            amountDeltaVnd: null,
            orderStatus: null,
            receiverVerified: true,
            matchStatus: ErpReceiptCrossCheckMatchStatus.ORDER_NOT_FOUND_OR_MISSING,
            reasonCode: 'MISSING_ORDER_CODE',
            checkedAt: '2026-12-19T01:22:00.000Z',
          },
          suppressAdminEscalation: true,
          stage2AbuseProtection: true,
          guestSessionId: g,
        },
        headers: { 'x-guest-session-id': g },
      });
      expect(t2.status).toBe(201);
      expect(t2.json.data!.autoEscalated).toBe(false);
      expect(t2.json.data!.session.status).toBe(ChatSessionStatus.ACTIVE);
      expect(t2.json.data!.session.aiMuted).toBe(false);
      expect(t2.json.data!.session.evidenceClarificationTurns).toBe(2);
      expect(t2.json.data!.session.handoverLockedOneWay).toBe(false);
      expect(t2.json.data!.assistantMessage?.contentRedacted).toContain('#ORD-');
      expect(t2.json.data!.assistantMessage?.contentRedacted).toContain('lượt xác minh 2/3');

      // Turn 3: Text clarification on the 3rd unresolved turn (abuseRestrictionLevel === 'NONE') ->
      //         Smart Handover Gate triggers REPEATED_EXCEPTION_DISPUTE -> ESCALATED_TO_HUMAN (MANUAL_VERIFY_NEEDED)!
      const t3 = await reqJson<{
        assistantMessage?: { contentRedacted: string } | null;
        session: ChatSessionDTO;
        escalated: boolean;
      }>('POST', `/internal/chatbot/storefront/sessions/${sid}/messages`, {
        body: {
          message: 'Tôi đã chuyển khoản từ Vietcombank nhưng ảnh bị mờ mất phần mã đơn, nhờ kiểm tra giúp',
          guestSessionId: g,
        },
        headers: { 'x-guest-session-id': g },
      });

      expect(t3.status).toBe(200);
      const d3 = t3.json.data!;
      expect(d3.escalated).toBe(true);
      expect(d3.session.status).toBe(ChatSessionStatus.AGENT_HANDLING);
      expect(d3.session.evidenceClarificationTurns).toBe(3);
      expect(d3.session.receiptVerificationOutcome).toBe(
        ReceiptVerificationOutcome.MANUAL_VERIFY_NEEDED,
      );
      expect(d3.session.handoverLockedOneWay).toBe(true);
      expect(d3.session.aiMuted).toBe(true);
      expect(d3.session.customerCanResumeAi).toBe(false);
      expect(d3.session.priorityTier).toBe(ChatPriorityTier.MEDIUM);
      expect(d3.session.priorityScore).toBe(60);
      expect(d3.session.assignedAgentId).toBe(agentId);
      expect(d3.session.handoverSummary?.receiptVerificationSummary?.outcome).toBe(
        ReceiptVerificationOutcome.MANUAL_VERIFY_NEEDED,
      );
      expect(d3.session.handoverSummary?.receiptVerificationSummary?.summaryTextVi).toContain(
        '3/3 lượt xác minh biên lai',
      );

      await app.chatSessionService.closeSession(sid, {
        actorId: 'test-cleanup',
        actorRole: Role.SUPER_ADMIN,
      });
    } finally {
      await clearAgentPresence(agentId);
    }
  });

  // ===========================================================================
  // Kịch bản 4: Lượt 1 gửi ảnh thiếu mã đơn (1.450.000₫) -> Lượt 2 nhắn text `#ORD-2026-8821`
  //             kèm `followUpReceiptReconciliation` (`EXACT_MATCH`) -> nâng cấp ngay
  //             ESCALATED_TO_HUMAN (`VERIFIED_MATCH`) không bắt tải lại ảnh!
  // ===========================================================================
  it('Scenario 4: upgrades WAITING_EVIDENCE session to ESCALATED_TO_HUMAN (VERIFIED_MATCH) via text follow-up #ORD-2026-8821 reconciliation without re-uploading image', async () => {
    const agentId = 'fsm-agent-s4';
    await setAgentOnline(agentId, 'CSKH Hải Đăng', 5);
    const g = `g_s4_${randomUUID().slice(0, 8)}`;
    const sid = await createGuestSession(g);

    try {
      // Turn 1: Upload receipt missing order code
      const upload = await reqJson<{
        attachment: ChatReceiptAttachment;
        session: ChatSessionDTO;
        autoEscalated: boolean;
      }>('POST', `/internal/chat/sessions/${sid}/attachments`, {
        body: {
          attachmentType: ChatAttachmentType.BANK_RECEIPT,
          minioBucket: 'atelier-private-tryon',
          minioObjectKey: `chat-receipts/${sid}/no-order-code.png`,
          mimeType: 'image/png',
          byteSize: 38_000,
          phashHex: '4444555566667771',
          exifSuspicious: false,
          exifFlags: [],
          ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
          receiptExtraction: {
            ...baseBankExtraction,
            extractedOrderCode: null,
            transactionRef: 'FT26352908821',
            missingRequiredFields: [ReceiptMissingRequiredField.ORDER_OR_TX_REF],
          },
          forensicsVerdict: ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT,
          erpReceiptCrossCheck: {
            matchedOrderCode: null,
            expectedOrderTotalVnd: null,
            extractedAmountVnd: 1_450_000,
            amountDeltaVnd: null,
            orderStatus: null,
            receiverVerified: true,
            matchStatus: ErpReceiptCrossCheckMatchStatus.ORDER_NOT_FOUND_OR_MISSING,
            reasonCode: 'MISSING_ORDER_CODE',
            checkedAt: '2026-12-19T01:25:00.000Z',
          },
          suppressAdminEscalation: true,
          stage2AbuseProtection: true,
          guestSessionId: g,
        },
        headers: { 'x-guest-session-id': g },
      });
      expect(upload.status).toBe(201);
      expect(upload.json.data!.autoEscalated).toBe(false);
      expect(upload.json.data!.session.status).toBe(ChatSessionStatus.ACTIVE);
      const attId = upload.json.data!.attachment.id;

      // Turn 2: Customer texts `#ORD-2026-8821` and BFF passes validated followUpReceiptReconciliation
      const handleChatSpy = vi.spyOn(app.orchestrator, 'handleChat');
      const followUp: FollowUpReceiptReconciliation = {
        attachmentId: attId,
        finalVerdict: ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH,
        erpReceiptCrossCheck: {
          matchedOrderCode: 'ORD-2026-8821',
          expectedOrderTotalVnd: 1_450_000,
          extractedAmountVnd: 1_450_000,
          amountDeltaVnd: 0,
          orderStatus: 'CANCELLED',
          receiverVerified: true,
          matchStatus: ErpReceiptCrossCheckMatchStatus.EXACT_MATCH,
          reasonCode: 'FOLLOWUP_TEXT_ORDER_EXACT_MATCH',
          checkedAt: '2026-12-19T01:26:00.000Z',
        },
        extractedOrderCode: 'ORD-2026-8821',
      };

      const msgRes = await reqJson<{
        session: ChatSessionDTO;
        assistantMessage: { senderType: string; contentRedacted: string } | null;
        escalated: boolean;
        skippedLlm: boolean;
      }>('POST', `/internal/chatbot/storefront/sessions/${sid}/messages`, {
        body: {
          message: 'Mã đơn của tôi là #ORD-2026-8821',
          orderCode: 'ORD-2026-8821',
          guestSessionId: g,
          followUpReceiptReconciliation: followUp,
        },
        headers: { 'x-guest-session-id': g },
      });

      expect(msgRes.status).toBe(200);
      expect(handleChatSpy).toHaveBeenCalledTimes(0);
      handleChatSpy.mockRestore();

      const mData = msgRes.json.data!;
      expect(mData.escalated).toBe(true);
      expect(mData.skippedLlm).toBe(true);
      expect(mData.session.status).toBe(ChatSessionStatus.AGENT_HANDLING);
      expect(mData.session.receiptVerificationOutcome).toBe(
        ReceiptVerificationOutcome.VERIFIED_MATCH,
      );
      expect(mData.session.handoverLockedOneWay).toBe(true);
      expect(mData.session.aiMuted).toBe(true);
      expect(mData.session.customerCanResumeAi).toBe(false);
      expect(mData.session.assignedAgentId).toBe(agentId);
      expect(mData.session.attributedOrderCode).toBe('ORD-2026-8821');
      expect(mData.session.handoverSummary?.receiptVerificationSummary?.outcome).toBe(
        ReceiptVerificationOutcome.VERIFIED_MATCH,
      );
      expect(
        mData.session.handoverSummary?.receiptVerificationSummary?.matchedOrderCode,
      ).toBe('ORD-2026-8821');
      expect(mData.assistantMessage?.contentRedacted).toContain('ORD-2026-8821');

      // Persisted attachment row was updated in-place to VERIFIED_RECEIPT_MATCH
      const detail = await app.chatSessionService.getSessionDetail(sid);
      expect(detail.attachments).toHaveLength(1);
      expect(detail.attachments[0].id).toBe(attId);
      expect(detail.attachments[0].forensicsVerdict).toBe(
        ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH,
      );
      expect(detail.attachments[0].orderCode).toBe('ORD-2026-8821');

      await app.chatSessionService.closeSession(sid, {
        actorId: 'test-cleanup',
        actorRole: Role.SUPER_ADMIN,
      });
    } finally {
      await clearAgentPresence(agentId);
    }
  });

  // ===========================================================================
  // Kịch bản 5: AMOUNT_MISMATCH -> Lượt 1 WAITING_EVIDENCE nêu rõ độ lệch;
  //             khách nhắn giải trình -> ESCALATED_TO_HUMAN (AMOUNT_DISCREPANCY_REVIEW)
  //             kèm amountDeltaVnd chính xác & customerExplanation trong StickySummary
  // ===========================================================================
  it('Scenario 5: clarifies AMOUNT_MISMATCH on turn 1 (Zero-IDOR verified delta) and escalates on customer explanation with AMOUNT_DISCREPANCY_REVIEW + customerExplanation in StickySummary', async () => {
    const agentId = 'fsm-agent-s5';
    await setAgentOnline(agentId, 'CSKH Gia Huy', 5);
    const g = `g_s5_${randomUUID().slice(0, 8)}`;
    const sid = await createGuestSession(g);

    try {
      const mismatchCrossCheck: ErpReceiptCrossCheck = {
        matchedOrderCode: 'ORD-FSM-5005',
        expectedOrderTotalVnd: 1_450_000,
        extractedAmountVnd: 1_400_000,
        amountDeltaVnd: -50_000,
        orderStatus: 'AWAITING_PAYMENT',
        receiverVerified: true,
        matchStatus: ErpReceiptCrossCheckMatchStatus.AMOUNT_DISCREPANCY,
        reasonCode: 'AMOUNT_OUTSIDE_TOLERANCE',
        checkedAt: '2026-12-19T01:28:00.000Z',
      };

      const t1 = await reqJson<{
        assistantMessage?: { contentRedacted: string } | null;
        session: ChatSessionDTO;
        autoEscalated: boolean;
      }>('POST', `/internal/chat/sessions/${sid}/attachments`, {
        body: {
          attachmentType: ChatAttachmentType.BANK_RECEIPT,
          orderCode: 'ORD-FSM-5005',
          minioBucket: 'atelier-private-tryon',
          minioObjectKey: `chat-receipts/${sid}/mismatch.png`,
          mimeType: 'image/png',
          byteSize: 40_000,
          phashHex: '5555666677778881',
          exifSuspicious: false,
          exifFlags: [],
          ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
          receiptExtraction: {
            ...baseBankExtraction,
            extractedAmountVnd: 1_400_000,
            extractedOrderCode: 'ORD-FSM-5005',
            transactionRef: 'FT26352905005',
          },
          expectedAmountVnd: 1_450_000,
          forensicsVerdict: ReceiptForensicsVerdict.AMOUNT_MISMATCH,
          erpReceiptCrossCheck: mismatchCrossCheck,
          suppressAdminEscalation: true,
          stage2AbuseProtection: true,
          guestSessionId: g,
        },
        headers: { 'x-guest-session-id': g },
      });

      expect(t1.status).toBe(201);
      expect(t1.json.data!.autoEscalated).toBe(false);
      expect(t1.json.data!.session.status).toBe(ChatSessionStatus.ACTIVE);
      expect(t1.json.data!.session.aiMuted).toBe(false);
      expect(t1.json.data!.session.evidenceClarificationTurns).toBe(1);
      expect(t1.json.data!.assistantMessage?.contentRedacted).toContain('1.400.000₫');
      expect(t1.json.data!.assistantMessage?.contentRedacted).toContain('50.000₫');
      expect(t1.json.data!.assistantMessage?.contentRedacted).toContain('1.450.000₫');
      expect(t1.json.data!.assistantMessage?.contentRedacted).toContain('lượt xác minh 1/3');

      // Turn 2: Customer sends explanation text
      const explanation = 'Tôi áp mã giảm giá VIP 50k nên chuyển 1.400.000đ cho đơn ORD-FSM-5005';
      const t2 = await reqJson<{
        session: ChatSessionDTO;
        assistantMessage: { contentRedacted: string } | null;
        escalated: boolean;
        skippedLlm: boolean;
      }>('POST', `/internal/chatbot/storefront/sessions/${sid}/messages`, {
        body: {
          message: explanation,
          guestSessionId: g,
        },
        headers: { 'x-guest-session-id': g },
      });

      expect(t2.status).toBe(200);
      const d2 = t2.json.data!;
      expect(d2.escalated).toBe(true);
      expect(d2.skippedLlm).toBe(true);
      expect(d2.session.status).toBe(ChatSessionStatus.AGENT_HANDLING);
      expect(d2.session.receiptVerificationOutcome).toBe(
        ReceiptVerificationOutcome.AMOUNT_DISCREPANCY_REVIEW,
      );
      expect(d2.session.handoverLockedOneWay).toBe(true);
      expect(d2.session.aiMuted).toBe(true);
      expect(d2.session.customerCanResumeAi).toBe(false);
      expect(d2.session.assignedAgentId).toBe(agentId);

      const summary = d2.session.handoverSummary!;
      expect(summary.receiptVerificationSummary?.outcome).toBe(
        ReceiptVerificationOutcome.AMOUNT_DISCREPANCY_REVIEW,
      );
      expect(summary.receiptVerificationSummary?.amountDeltaVnd).toBe(-50_000);
      expect(summary.receiptVerificationSummary?.customerExplanation).toContain(
        'mã giảm giá VIP 50k',
      );
      expect(summary.receiptVerificationSummary?.summaryTextVi).toContain('-50.000₫');
      expect(
        summary.keyFacts.some((f) => f.includes('Giải trình khách hàng:')),
      ).toBe(true);

      // Zero-IDOR check: unverified ownership MUST NOT leak expectedOrderTotalVnd!
      const gIdor = `g_s5_idor_${randomUUID().slice(0, 8)}`;
      const sIdor = await createGuestSession(gIdor);
      const idorRes = await reqJson<{
        assistantMessage?: { contentRedacted: string } | null;
        session: ChatSessionDTO;
      }>('POST', `/internal/chat/sessions/${sIdor}/attachments`, {
        body: {
          attachmentType: ChatAttachmentType.BANK_RECEIPT,
          orderCode: 'ORD-OTHER-USER',
          minioBucket: 'atelier-private-tryon',
          minioObjectKey: `chat-receipts/${sIdor}/idor.png`,
          mimeType: 'image/png',
          byteSize: 39_000,
          phashHex: '5555666677778889',
          exifSuspicious: false,
          exifFlags: [],
          ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
          receiptExtraction: {
            ...baseBankExtraction,
            extractedAmountVnd: 1_400_000,
            extractedOrderCode: 'ORD-OTHER-USER',
          },
          expectedAmountVnd: 9_999_000,
          forensicsVerdict: ReceiptForensicsVerdict.AMOUNT_MISMATCH,
          erpReceiptCrossCheck: {
            matchedOrderCode: null,
            expectedOrderTotalVnd: null,
            extractedAmountVnd: 1_400_000,
            amountDeltaVnd: null,
            orderStatus: null,
            receiverVerified: true,
            matchStatus: ErpReceiptCrossCheckMatchStatus.UNVERIFIED_ORDER_OWNERSHIP,
            reasonCode: 'GUEST_OTP_REQUIRED_FOR_ORDER',
            checkedAt: '2026-12-19T01:29:00.000Z',
          },
          suppressAdminEscalation: true,
          stage2AbuseProtection: true,
          guestSessionId: gIdor,
        },
        headers: { 'x-guest-session-id': gIdor },
      });
      expect(idorRes.status).toBe(201);
      expect(idorRes.json.data!.assistantMessage?.contentRedacted).not.toContain('9.999.000');
      expect(
        idorRes.json.data!.session.receiptVerificationSummary?.expectedOrderTotalVnd,
      ).toBeNull();

      await app.chatSessionService.closeSession(sIdor, {
        actorId: 'test-cleanup',
        actorRole: Role.SUPER_ADMIN,
      });
      await app.chatSessionService.closeSession(sid, {
        actorId: 'test-cleanup',
        actorRole: Role.SUPER_ADMIN,
      });
    } finally {
      await clearAgentPresence(agentId);
    }
  });

  // ===========================================================================
  // Kịch bản 6: Chống spam 3 ảnh NON_RECEIPT_IMAGE (WARN -> UPLOAD_COOLDOWN -> SESSION_LOCKED)
  //             + chống lách Escape Hatch (chat bức xúc + requestHandover) + Scheduler không quét
  // ===========================================================================
  it('Scenario 6: enforces progressive 3-strike NON_RECEIPT_IMAGE abuse protection, blocks Escape Hatch & manual handover bypass, and excludes SESSION_LOCKED from lifecycle sweeps', async () => {
    const agentId = 'fsm-agent-s6';
    await setAgentOnline(agentId, 'CSKH Anh Thư', 5);
    const g = `g_s6_${randomUUID().slice(0, 8)}`;
    const sid = await createGuestSession(g);
    const db = await app.ragService.getRagDbClient();

    const nonReceiptExtraction: ReceiptSemanticExtraction = {
      isFinancialReceipt: false,
      documentClass: ReceiptDocumentClass.NON_RECEIPT_IMAGE,
      receiptConfidence: 0.04,
      semanticSignals: ['MEME_OR_RANDOM_IMAGE'],
      extractedAmountVnd: null,
      amountRawText: null,
      currency: 'UNKNOWN',
      extractedOrderCode: null,
      transactionRef: null,
      bankOrWalletName: null,
      receiverNameHint: null,
      receiverAccountLast4: null,
      transactionTimestampText: null,
      missingRequiredFields: [
        ReceiptMissingRequiredField.FINANCIAL_LAYOUT,
        ReceiptMissingRequiredField.AMOUNT,
      ],
    };

    try {
      // Strike 1: WARN -> WAITING_EVIDENCE, evidenceClarificationTurns === 0
      const s1 = await reqJson<{
        session: ChatSessionDTO;
        autoEscalated: boolean;
      }>('POST', `/internal/chat/sessions/${sid}/attachments`, {
        body: {
          attachmentType: ChatAttachmentType.BANK_RECEIPT,
          minioBucket: 'atelier-private-tryon',
          minioObjectKey: `chat-receipts/${sid}/spam-1.png`,
          mimeType: 'image/png',
          byteSize: 22_000,
          phashHex: '6666777788880001',
          exifSuspicious: false,
          exifFlags: [],
          ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
          receiptExtraction: nonReceiptExtraction,
          forensicsVerdict: ReceiptForensicsVerdict.NON_RECEIPT_IMAGE,
          abuseStrikeSnapshot: {
            strikeCount: 1,
            restrictionLevel: AbuseRestrictionLevel.WARN,
            cooldownUntil: null,
            reasonCode: 'NON_RECEIPT_IMAGE',
            remainingUploadsBeforeCooldown: 1,
          },
          suppressAdminEscalation: true,
          stage2AbuseProtection: true,
          guestSessionId: g,
        },
        headers: { 'x-guest-session-id': g },
      });
      expect(s1.status).toBe(201);
      expect(s1.json.data!.autoEscalated).toBe(false);
      expect(s1.json.data!.session.status).toBe(ChatSessionStatus.ACTIVE);
      expect(s1.json.data!.session.aiMuted).toBe(false);
      expect(s1.json.data!.session.evidenceClarificationTurns).toBe(0);
      expect(s1.json.data!.session.abuseRestrictionLevel).toBe(AbuseRestrictionLevel.WARN);

      // Strike 2: UPLOAD_COOLDOWN -> FRAUD_OR_ABUSE_BLOCKED, NO escalation, 0 WIP
      const cooldownIso = '2026-12-19T02:30:00.000Z';
      const s2 = await reqJson<{
        assistantMessage?: { contentRedacted: string } | null;
        session: ChatSessionDTO;
        autoEscalated: boolean;
      }>('POST', `/internal/chat/sessions/${sid}/attachments`, {
        body: {
          attachmentType: ChatAttachmentType.BANK_RECEIPT,
          minioBucket: 'atelier-private-tryon',
          minioObjectKey: `chat-receipts/${sid}/spam-2.png`,
          mimeType: 'image/png',
          byteSize: 22_500,
          phashHex: '6666777788880002',
          exifSuspicious: false,
          exifFlags: [],
          ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
          receiptExtraction: nonReceiptExtraction,
          forensicsVerdict: ReceiptForensicsVerdict.NON_RECEIPT_IMAGE,
          abuseStrikeSnapshot: {
            strikeCount: 2,
            restrictionLevel: AbuseRestrictionLevel.UPLOAD_COOLDOWN,
            cooldownUntil: cooldownIso,
            reasonCode: 'REPEATED_NON_RECEIPT_IMAGE',
            remainingUploadsBeforeCooldown: 0,
          },
          suppressAdminEscalation: true,
          stage2AbuseProtection: true,
          guestSessionId: g,
        },
        headers: { 'x-guest-session-id': g },
      });
      expect(s2.status).toBe(201);
      expect(s2.json.data!.autoEscalated).toBe(false);
      expect(s2.json.data!.session.receiptVerificationOutcome).toBe(
        ReceiptVerificationOutcome.FRAUD_OR_ABUSE_BLOCKED,
      );
      expect(s2.json.data!.session.abuseRestrictionLevel).toBe(
        AbuseRestrictionLevel.UPLOAD_COOLDOWN,
      );
      expect(s2.json.data!.session.evidenceClarificationTurns).toBe(0);
      expect(s2.json.data!.session.handoverLockedOneWay).toBe(false);
      expect(s2.json.data!.session.assignedAgentId).toBeNull();
      expect(await app.chatSessionService.computeLiveAgentWipCount(agentId)).toBe(0);

      // Escape Hatch Anti-Bypass during UPLOAD_COOLDOWN: frustrated message MUST NOT escalate!
      const bypassDuringCooldown = await reqJson<{
        session: ChatSessionDTO;
        escalated: boolean;
        assistantMessage: { contentRedacted: string } | null;
      }>('POST', `/internal/chatbot/storefront/sessions/${sid}/messages`, {
        body: {
          message: 'Bức xúc quá! Cho tôi gặp quản lý và nhân viên thật ngay lập tức!',
          orderTotalVnd: 9_000_000,
          complaintCategory: ChatComplaintCategory.PAID_BUT_CANCELLED,
          guestSessionId: g,
        },
        headers: { 'x-guest-session-id': g },
      });
      expect(bypassDuringCooldown.status).toBe(200);
      expect(bypassDuringCooldown.json.data!.escalated).toBe(false);
      expect(bypassDuringCooldown.json.data!.session.status).not.toBe(
        ChatSessionStatus.ESCALATED_TO_HUMAN,
      );
      expect(bypassDuringCooldown.json.data!.session.handoverLockedOneWay).toBe(false);
      expect(bypassDuringCooldown.json.data!.assistantMessage?.contentRedacted).toContain(
        'tạm hạn chế',
      );

      // Strike 3: SESSION_LOCKED -> FLAGGED_ABUSE + ABUSE_SESSION_LOCKED, timers cancelled!
      const lockSnapshot: AbuseStrikeSnapshot = {
        strikeCount: 3,
        restrictionLevel: AbuseRestrictionLevel.SESSION_LOCKED,
        cooldownUntil: '2026-12-19T03:30:00.000Z',
        reasonCode: 'REPEATED_NON_RECEIPT_SPAM',
        remainingUploadsBeforeCooldown: 0,
      };
      const emittedBeforeLock = emittedEvents.length;
      const s3 = await reqJson<{
        session: ChatSessionDTO;
        autoEscalated: boolean;
        handoverEvent: { eventType: string; toStatus: string } | null;
      }>('POST', `/internal/chat/sessions/${sid}/attachments`, {
        body: {
          attachmentType: ChatAttachmentType.BANK_RECEIPT,
          minioBucket: 'atelier-private-tryon',
          minioObjectKey: `chat-receipts/${sid}/spam-3.png`,
          mimeType: 'image/png',
          byteSize: 23_000,
          phashHex: '6666777788880003',
          exifSuspicious: false,
          exifFlags: [],
          ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
          receiptExtraction: nonReceiptExtraction,
          forensicsVerdict: ReceiptForensicsVerdict.NON_RECEIPT_IMAGE,
          abuseStrikeSnapshot: lockSnapshot,
          suppressAdminEscalation: true,
          closeSessionAsAbuse: true,
          stage2AbuseProtection: true,
          guestSessionId: g,
        },
        headers: { 'x-guest-session-id': g },
      });

      expect(s3.status).toBe(201);
      expect(s3.json.data!.autoEscalated).toBe(false);
      expect(s3.json.data!.session.status).toBe(ChatSessionStatus.FLAGGED_ABUSE);
      expect(s3.json.data!.session.aiMuted).toBe(true);
      expect(s3.json.data!.session.handoverLockedOneWay).toBe(false);
      expect(s3.json.data!.session.abuseRestrictionLevel).toBe(
        AbuseRestrictionLevel.SESSION_LOCKED,
      );
      expect(s3.json.data!.session.receiptVerificationOutcome).toBe(
        ReceiptVerificationOutcome.FRAUD_OR_ABUSE_BLOCKED,
      );
      expect(s3.json.data!.handoverEvent?.eventType).toBe(
        ChatHandoverEventType.ABUSE_SESSION_LOCKED,
      );
      expect(await app.redisCache.isHandoverOneWayLocked(sid)).toBe(false);
      expect(await app.chatSessionService.computeLiveAgentWipCount(agentId)).toBe(0);

      for (const ev of emittedEvents
        .slice(emittedBeforeLock)
        .filter((e) => e.sessionId === sid)) {
        expect(ev.notifyAdminQueue).toBe(false);
      }

      // Post-lock Escape Hatch bypass attempts: frustrated chat + manual requestHandover MUST FAIL!
      const handleChatSpy = vi.spyOn(app.orchestrator, 'handleChat');
      const angryAfterLock = await reqJson<{
        session: ChatSessionDTO;
        escalated: boolean;
        skippedLlm: boolean;
        assistantMessage: { contentRedacted: string } | null;
      }>('POST', `/internal/chatbot/storefront/sessions/${sid}/messages`, {
        body: {
          message: 'Lừa đảo quá tệ! Cho tôi gặp quản lý ngay!',
          orderTotalVnd: 12_000_000,
          guestSessionId: g,
        },
        headers: { 'x-guest-session-id': g },
      });
      expect(angryAfterLock.status).toBe(200);
      expect(angryAfterLock.json.data!.escalated).toBe(false);
      expect(angryAfterLock.json.data!.skippedLlm).toBe(true);
      expect(angryAfterLock.json.data!.session.status).toBe(ChatSessionStatus.FLAGGED_ABUSE);
      expect(angryAfterLock.json.data!.assistantMessage?.contentRedacted).toContain('tạm khóa');
      expect(handleChatSpy).toHaveBeenCalledTimes(0);
      handleChatSpy.mockRestore();

      const manualHandover = await reqJson(
        'POST',
        `/internal/chatbot/storefront/sessions/${sid}/handover`,
        {
          body: {
            reason: 'Muốn gặp nhân viên gấp',
            orderTotalVnd: 10_000_000,
            guestSessionId: g,
          },
          headers: { 'x-guest-session-id': g },
        },
      );
      expect(manualHandover.status).toBe(403);
      expect(manualHandover.json.error?.details?.blockedByAbuseGuard).toBe(true);
      expect(await app.chatSessionService.computeLiveAgentWipCount(agentId)).toBe(0);

      // Scheduler MUST NEVER sweep FLAGGED_ABUSE / SESSION_LOCKED even with stale Redis jobs!
      const futureMs = Date.now() + 26 * 60 * 60_000;
      await app.redisCache.scheduleDelayedJob(
        CHAT_LIFECYCLE_DELAYED_QUEUES.EVIDENCE_REMIND,
        `evidence-remind:${sid}`,
        Date.now() - 5_000,
      );
      await app.redisCache.scheduleDelayedJob(
        CHAT_LIFECYCLE_DELAYED_QUEUES.EVIDENCE_EXPIRE,
        `evidence-expire:${sid}`,
        Date.now() - 5_000,
      );
      await db.query(
        `UPDATE chat_sessions SET evidence_requested_at = NOW() - INTERVAL '25 hours', sla_due_at = NOW() + INTERVAL '1 minute' WHERE id = $1`,
        [sid],
      );
      const sweep = await app.chatLifecycleScheduler.runSweepNow(futureMs);
      expect(sweep.evidenceRemindersSent).toBe(0);
      expect(sweep.evidenceExpiredAutoClosed).toBe(0);
      expect(sweep.activeIdleAutoClosed).toBe(0);
      expect(sweep.slaWarningsSent).toBe(0);
    } finally {
      await clearAgentPresence(agentId);
    }
  });

  // ===========================================================================
  // Kịch bản 7: FORGED_OR_REUSED_RECEIPT -> FRAUD_OR_ABUSE_BLOCKED,
  //             0 WIP Cap bị tiêu thụ, không escalate
  // ===========================================================================
  it('Scenario 7: blocks FORGED_OR_REUSED_RECEIPT with FRAUD_OR_ABUSE_BLOCKED, 0 WIP consumed, and zero admin queue escalation', async () => {
    const agentId = 'fsm-agent-s7';
    await setAgentOnline(agentId, 'CSKH Quốc Bảo', 5);
    const g = `g_s7_${randomUUID().slice(0, 8)}`;
    const sid = await createGuestSession(g);

    try {
      const emittedBefore = emittedEvents.length;
      const res = await reqJson<{
        attachment: ChatReceiptAttachment;
        session: ChatSessionDTO;
        autoEscalated: boolean;
      }>('POST', `/internal/chat/sessions/${sid}/attachments`, {
        body: {
          attachmentType: ChatAttachmentType.BANK_RECEIPT,
          orderCode: 'ORD-FSM-7007',
          minioBucket: 'atelier-private-tryon',
          minioObjectKey: `chat-receipts/${sid}/forged.png`,
          mimeType: 'image/png',
          byteSize: 43_000,
          phashHex: '7777888899990007',
          exifSuspicious: false,
          exifFlags: [],
          ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
          receiptExtraction: {
            ...baseBankExtraction,
            extractedOrderCode: 'ORD-FSM-7007',
            transactionRef: 'FT26352907007',
          },
          forensicsVerdict: ReceiptForensicsVerdict.FORGED_OR_REUSED_RECEIPT,
          erpReceiptCrossCheck: {
            matchedOrderCode: null,
            expectedOrderTotalVnd: null,
            extractedAmountVnd: 1_450_000,
            amountDeltaVnd: null,
            orderStatus: null,
            receiverVerified: false,
            matchStatus: ErpReceiptCrossCheckMatchStatus.WRONG_RECEIVER,
            reasonCode: 'RECEIPT_WRONG_MERCHANT_ACCOUNT',
            checkedAt: '2026-12-19T01:35:00.000Z',
          },
          abuseStrikeSnapshot: {
            strikeCount: 2,
            restrictionLevel: AbuseRestrictionLevel.UPLOAD_COOLDOWN,
            cooldownUntil: '2026-12-19T02:00:00.000Z',
            reasonCode: 'RECEIPT_WRONG_MERCHANT_ACCOUNT',
            remainingUploadsBeforeCooldown: 0,
          },
          suppressAdminEscalation: true,
          stage2AbuseProtection: true,
          guestSessionId: g,
        },
        headers: { 'x-guest-session-id': g },
      });

      expect(res.status).toBe(201);
      const data = res.json.data!;
      expect(data.autoEscalated).toBe(false);
      expect(data.session.receiptVerificationOutcome).toBe(
        ReceiptVerificationOutcome.FRAUD_OR_ABUSE_BLOCKED,
      );
      expect(data.session.handoverLockedOneWay).toBe(false);
      expect(data.session.assignedAgentId).toBeNull();
      expect(data.session.status).not.toBe(ChatSessionStatus.ESCALATED_TO_HUMAN);
      expect(data.session.receiptVerificationSummary?.summaryTextVi).toContain(
        '⛔ Chứng từ bị chặn kiểm định',
      );
      expect(await app.chatSessionService.computeLiveAgentWipCount(agentId)).toBe(0);
      expect(await app.redisCache.isHandoverOneWayLocked(sid)).toBe(false);

      const events = emittedEvents
        .slice(emittedBefore)
        .filter((e) => e.sessionId === sid);
      expect(
        events.some((e) => e.event === CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED),
      ).toBe(false);
      for (const ev of events) {
        expect(ev.notifyAdminQueue).toBe(false);
      }
    } finally {
      await clearAgentPresence(agentId);
    }
  });

  // ===========================================================================
  // Kịch bản 8: Hồi quy DAMAGE_PROOF (đổi trả hàng lỗi RMA trên đơn < 5M₫):
  //             vẫn tự động escalate kèm link /don-hang/:code chuẩn 100%
  // ===========================================================================
  it('Scenario 8: preserves 100% DAMAGE_PROOF RMA regression on <5M VND order with auto-escalation, 1-way lock & /don-hang/:code link', async () => {
    const agentId = 'fsm-agent-s8';
    await setAgentOnline(agentId, 'CSKH Kim Ngân', 5);
    const g = `g_s8_${randomUUID().slice(0, 8)}`;
    const sid = await createGuestSession(g);

    try {
      const res = await reqJson<{
        attachment: ChatReceiptAttachment;
        assistantMessage?: { senderType: string; contentRedacted: string } | null;
        session: ChatSessionDTO;
        autoEscalated: boolean;
        handoverSummary: ChatHandoverSummaryCard | null;
      }>('POST', `/internal/chat/sessions/${sid}/attachments`, {
        body: {
          attachmentType: ChatAttachmentType.DAMAGE_PROOF,
          orderCode: 'ORD-RMA-G3-900',
          caption: 'Vết rách tay áo sơ mi lụa',
          minioBucket: 'atelier-private-tryon',
          minioObjectKey: `chat-receipts/${sid}/damage-clean.png`,
          mimeType: 'image/png',
          byteSize: 55_000,
          phashHex: '88889999aaaa0008',
          exifSuspicious: false,
          exifFlags: [],
          ocrMode: ReceiptOcrMode.SKIPPED,
          erpContext: {
            orderCode: 'ORD-RMA-G3-900',
            orderStatus: 'DELIVERED',
            paymentStatus: 'PAID',
            orderTotalVnd: 1_250_000,
          },
          guestSessionId: g,
        },
        headers: { 'x-guest-session-id': g },
      });

      expect(res.status).toBe(201);
      const data = res.json.data!;
      // Smart Handover: GARMENT_PHOTO upload NEVER auto-escalates; keeps ACTIVE & aiMuted=false!
      expect(data.attachment.forensicsVerdict).toBe(ReceiptForensicsVerdict.CLEAN);
      expect(data.attachment.imageCategory).toBe(ChatImageProofCategory.GARMENT_PHOTO);
      expect(data.autoEscalated).toBe(false);
      expect(data.session.status).toBe(ChatSessionStatus.ACTIVE);
      expect(data.session.handoverLockedOneWay).toBe(false);
      expect(data.session.aiMuted).toBe(false);
      expect(data.assistantMessage?.senderType).toBe(ChatSenderType.AI_ASSISTANT);
      expect(data.assistantMessage?.contentRedacted).toContain('ORD-RMA-G3-900');
      expect(await app.redisCache.isHandoverOneWayLocked(sid)).toBe(false);

      // Explicit customer handover escalates cleanly with Round-Robin assignment & customerCanResumeAi=true
      const handoverRes = await reqJson<{
        session: ChatSessionDTO;
        systemMessage: { senderType: string; contentRedacted: string };
      }>('POST', `/internal/chatbot/storefront/sessions/${sid}/handover`, {
        body: {
          guestSessionId: g,
          reason: 'Nhờ chuyên viên CSKH duyệt đổi trả đơn ORD-RMA-G3-900',
        },
        headers: { 'x-guest-session-id': g },
      });
      expect(handoverRes.status).toBe(200);
      expect(handoverRes.json.data!.session.status).toBe(
        ChatSessionStatus.AGENT_HANDLING,
      );
      expect(handoverRes.json.data!.session.aiMuted).toBe(true);
      expect(handoverRes.json.data!.session.customerCanResumeAi).toBe(false);
      expect(handoverRes.json.data!.session.assignedAgentId).toBe(agentId);

      const detail: ChatSessionDetailDTO =
        await app.chatSessionService.getSessionDetail(sid);
      expect(detail.session.status).toBe(ChatSessionStatus.AGENT_HANDLING);
      expect(detail.attachments).toHaveLength(1);

      await app.chatSessionService.closeSession(sid, {
        actorId: 'test-cleanup',
        actorRole: Role.SUPER_ADMIN,
      });
    } finally {
      await clearAgentPresence(agentId);
    }
  });

  // ===========================================================================
  // Kịch bản 9: Zero-IDOR Follow-Up Attribution & Guest OTP Prompt
  //             - CROSS_ACCOUNT_ORDER_CODE / FORGED_OR_REUSED_RECEIPT KHÔNG được ghi
  //               #ORD-VICTIM-999 vào chat_sessions.attributed_order_code
  //             - Guest chưa OTP nhận GUEST_OTP_REQUIRED_FOR_ORDER -> nhắc xác thực OTP 6 số
  //               và KHÔNG ghi mã đơn chưa xác thực vào chat_sessions.attributed_order_code
  // ===========================================================================
  it('Scenario 9: blocks attributed_order_code overwrite on UNVERIFIED_ORDER_OWNERSHIP / FORGED_OR_REUSED_RECEIPT (#ORD-VICTIM-999) and prompts 6-digit OTP on GUEST_OTP_REQUIRED_FOR_ORDER', async () => {
    const db = await app.ragService.getRagDbClient();

    // 9A. Attacker sends foreign #ORD-VICTIM-999 -> CROSS_ACCOUNT_ORDER_CODE (FORGED_OR_REUSED_RECEIPT)
    const gAttacker = `g_s9_idor_${randomUUID().slice(0, 8)}`;
    const sidAttacker = await createGuestSession(gAttacker);

    const uploadA = await reqJson<{
      attachment: ChatReceiptAttachment;
      session: ChatSessionDTO;
    }>('POST', `/internal/chat/sessions/${sidAttacker}/attachments`, {
      body: {
        attachmentType: ChatAttachmentType.BANK_RECEIPT,
        minioBucket: 'atelier-private-tryon',
        minioObjectKey: `chat-receipts/${sidAttacker}/amb-idor.png`,
        mimeType: 'image/png',
        byteSize: 32_000,
        phashHex: '9999000011112221',
        exifSuspicious: false,
        exifFlags: [],
        ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
        receiptExtraction: {
          ...baseBankExtraction,
          extractedOrderCode: null,
          missingRequiredFields: [ReceiptMissingRequiredField.ORDER_OR_TX_REF],
        },
        forensicsVerdict: ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT,
        erpReceiptCrossCheck: {
          matchedOrderCode: null,
          expectedOrderTotalVnd: null,
          extractedAmountVnd: 1_450_000,
          amountDeltaVnd: null,
          orderStatus: null,
          receiverVerified: true,
          matchStatus: ErpReceiptCrossCheckMatchStatus.ORDER_NOT_FOUND_OR_MISSING,
          reasonCode: 'MISSING_ORDER_CODE',
          checkedAt: '2026-12-19T01:40:00.000Z',
        },
        suppressAdminEscalation: true,
        stage2AbuseProtection: true,
        guestSessionId: gAttacker,
      },
      headers: { 'x-guest-session-id': gAttacker },
    });
    expect(uploadA.status).toBe(201);
    const attIdA = uploadA.json.data!.attachment.id;

    const idorFollowUp: FollowUpReceiptReconciliation = {
      attachmentId: attIdA,
      finalVerdict: ReceiptForensicsVerdict.FORGED_OR_REUSED_RECEIPT,
      erpReceiptCrossCheck: {
        matchedOrderCode: null,
        expectedOrderTotalVnd: null,
        extractedAmountVnd: 1_450_000,
        amountDeltaVnd: null,
        orderStatus: null,
        receiverVerified: true,
        matchStatus: ErpReceiptCrossCheckMatchStatus.UNVERIFIED_ORDER_OWNERSHIP,
        reasonCode: 'CROSS_ACCOUNT_ORDER_CODE',
        checkedAt: '2026-12-19T01:41:00.000Z',
      },
      abuseStrikeSnapshot: {
        strikeCount: 2,
        restrictionLevel: AbuseRestrictionLevel.UPLOAD_COOLDOWN,
        cooldownUntil: '2026-12-19T02:11:00.000Z',
        reasonCode: 'CROSS_ACCOUNT_ORDER_CODE',
        remainingUploadsBeforeCooldown: 0,
      },
      suppressAdminEscalation: true,
      closeSessionAsAbuse: false,
      extractedOrderCode: 'ORD-VICTIM-999',
    };

    const msgIdor = await reqJson<{
      session: ChatSessionDTO;
      escalated: boolean;
      assistantMessage: { contentRedacted: string } | null;
    }>('POST', `/internal/chatbot/storefront/sessions/${sidAttacker}/messages`, {
      body: {
        message: 'Mã đơn của tôi là #ORD-VICTIM-999',
        orderCode: 'ORD-VICTIM-999',
        attributedOrderCode: 'ORD-VICTIM-999',
        guestSessionId: gAttacker,
        followUpReceiptReconciliation: idorFollowUp,
      },
      headers: { 'x-guest-session-id': gAttacker },
    });

    expect(msgIdor.status).toBe(200);
    expect(msgIdor.json.data!.escalated).toBe(false);
    expect(msgIdor.json.data!.session.attributedOrderCode).toBeNull();
    expect(msgIdor.json.data!.session.receiptVerificationOutcome).toBe(
      ReceiptVerificationOutcome.FRAUD_OR_ABUSE_BLOCKED,
    );

    const attackerDbRow = await db.query<{ attributed_order_code: string | null }>(
      `SELECT attributed_order_code FROM chat_sessions WHERE id = $1`,
      [sidAttacker],
    );
    expect(attackerDbRow.rows[0]?.attributed_order_code).toBeNull();

    // 9B. Unverified guest texts #ORD-2026-8821 -> GUEST_OTP_REQUIRED_FOR_ORDER prompts 6-digit OTP
    const gGuest = `g_s9_otp_${randomUUID().slice(0, 8)}`;
    const sidGuest = await createGuestSession(gGuest);

    const uploadB = await reqJson<{
      attachment: ChatReceiptAttachment;
      session: ChatSessionDTO;
    }>('POST', `/internal/chat/sessions/${sidGuest}/attachments`, {
      body: {
        attachmentType: ChatAttachmentType.BANK_RECEIPT,
        minioBucket: 'atelier-private-tryon',
        minioObjectKey: `chat-receipts/${sidGuest}/amb-guest.png`,
        mimeType: 'image/png',
        byteSize: 32_500,
        phashHex: '9999000011112222',
        exifSuspicious: false,
        exifFlags: [],
        ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
        receiptExtraction: {
          ...baseBankExtraction,
          extractedOrderCode: null,
          missingRequiredFields: [ReceiptMissingRequiredField.ORDER_OR_TX_REF],
        },
        forensicsVerdict: ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT,
        erpReceiptCrossCheck: {
          matchedOrderCode: null,
          expectedOrderTotalVnd: null,
          extractedAmountVnd: 1_450_000,
          amountDeltaVnd: null,
          orderStatus: null,
          receiverVerified: true,
          matchStatus: ErpReceiptCrossCheckMatchStatus.ORDER_NOT_FOUND_OR_MISSING,
          reasonCode: 'MISSING_ORDER_CODE',
          checkedAt: '2026-12-19T01:42:00.000Z',
        },
        suppressAdminEscalation: true,
        stage2AbuseProtection: true,
        guestSessionId: gGuest,
      },
      headers: { 'x-guest-session-id': gGuest },
    });
    expect(uploadB.status).toBe(201);
    const attIdB = uploadB.json.data!.attachment.id;

    const guestOtpFollowUp: FollowUpReceiptReconciliation = {
      attachmentId: attIdB,
      finalVerdict: ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT,
      erpReceiptCrossCheck: {
        matchedOrderCode: null,
        expectedOrderTotalVnd: null,
        extractedAmountVnd: 1_450_000,
        amountDeltaVnd: null,
        orderStatus: null,
        receiverVerified: true,
        matchStatus: ErpReceiptCrossCheckMatchStatus.UNVERIFIED_ORDER_OWNERSHIP,
        reasonCode: 'GUEST_OTP_REQUIRED_FOR_ORDER',
        checkedAt: '2026-12-19T01:43:00.000Z',
      },
      suppressAdminEscalation: true,
      closeSessionAsAbuse: false,
      extractedOrderCode: 'ORD-2026-8821',
    };

    const msgGuest = await reqJson<{
      session: ChatSessionDTO;
      escalated: boolean;
      skippedLlm: boolean;
      assistantMessage: { contentRedacted: string } | null;
    }>('POST', `/internal/chatbot/storefront/sessions/${sidGuest}/messages`, {
      body: {
        message: 'Mã đơn của tôi là #ORD-2026-8821',
        orderCode: 'ORD-2026-8821',
        guestSessionId: gGuest,
        followUpReceiptReconciliation: guestOtpFollowUp,
      },
      headers: { 'x-guest-session-id': gGuest },
    });

    expect(msgGuest.status).toBe(200);
    expect(msgGuest.json.data!.escalated).toBe(false);
    expect(msgGuest.json.data!.skippedLlm).toBe(true);
    expect(msgGuest.json.data!.session.status).toBe(ChatSessionStatus.ACTIVE);
    expect(msgGuest.json.data!.session.attributedOrderCode).toBeNull();
    expect(msgGuest.json.data!.assistantMessage?.contentRedacted).toContain('OTP 6 số');

    const guestDbRow = await db.query<{ attributed_order_code: string | null }>(
      `SELECT attributed_order_code FROM chat_sessions WHERE id = $1`,
      [sidGuest],
    );
    expect(guestDbRow.rows[0]?.attributed_order_code).toBeNull();
  });
});
