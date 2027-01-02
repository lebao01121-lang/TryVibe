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
  ChatCompensationActionType,
  ChatComplaintCategory,
  ChatErpVerificationStatus,
  ChatHandoverEventType,
  ChatPriorityTier,
  ChatRiskLevel,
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
  type ChatCompensationResult,
  type ChatHandoverSummaryCard,
  type ChatReceiptAttachment,
  type ChatSessionDTO,
  type ChatbotAnalyticsSummaryDTO,
  type ErpReceiptCrossCheck,
  type InternalChatRealtimeEvent,
  type ReceiptSemanticExtraction,
} from '@atelier/contracts';
import { computeEscalationPriority } from './chat-session-service.js';
import { loadConfig } from './config.js';
import { loadChatbotSchemaSql } from './db/schema-loader.js';
import { createMcpCopilotServer, type McpCopilotApp } from './server.js';

describe('SafeCSKH Complaint Triage v2 — Anti-Overload 3-Branch Funnel, Escape Hatch, Redis Lock, Priority+SLA FIFO & Compensation (PGlite)', () => {
  const testDataDir = resolve(
    process.cwd(),
    '../../.project-data/tmp',
    `triage-v2-spec-${randomUUID().slice(0, 8)}`,
  );
  const internalSecret = 'triage-v2-internal-secret';
  const piiSecret = 'triage-v2-kek-secret';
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

  beforeAll(async () => {
    mkdirSync(testDataDir, { recursive: true });
    const baseCfg = loadConfig();
    app = createMcpCopilotServer(
      {
        ...baseCfg,
        port: 0,
        host: '127.0.0.1',
        bffUrl: 'http://127.0.0.1:1',
        redisUrl: 'redis://127.0.0.1:1', // offline Redis -> tests fail-safe fallback
        ragVectorDatabaseUrl: '',
        ragDataDirRoot: testDataDir,
        ragDbName: 'rag_vector_db_triage_v2',
        ollamaOfflineMode: true,
        internalServiceSecret: internalSecret,
        piiEncryptionSecret: piiSecret,
        piiRetentionIntervalMs: 0,
      },
      {
        disableHttpRealtimeCallback: true,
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
        updatedBy: 'triage-v2-seed',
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
  // 1. Idempotent Schema Migration + transactionalDbConnections === 0 + Priority Helper
  // ===========================================================================
  it('applies Triage v2 schema idempotently, preserves transactionalDbConnections === 0, and computes deterministic priority tiers', async () => {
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
      'priority_tier',
      'priority_score',
      'sla_due_at',
      'escalated_at',
      'first_agent_reply_at',
      'consecutive_unresolved_turns',
      'order_total_vnd',
      'complaint_category',
      'compensation_result_jsonb',
      'evidence_requested_at',
      'erp_receipt_cross_check_jsonb',
      'abuse_strike_snapshot_jsonb',
    ]) {
      expect(cols.has(expectedCol)).toBe(true);
    }

    const attColsRes = await db.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'chat_receipt_attachments'`,
    );
    const attCols = new Set(attColsRes.rows.map((r) => r.column_name));
    expect(attCols.has('quality_issue')).toBe(true);
    expect(attCols.has('quality_score')).toBe(true);
    expect(attCols.has('receipt_extraction_jsonb')).toBe(true);
    expect(attCols.has('erp_receipt_cross_check_jsonb')).toBe(true);

    // Deterministic priority helper checks
    const pPaidCancelled = computeEscalationPriority({
      eventType: ChatHandoverEventType.AUTO_ERP_DISCREPANCY_CONFIRMED,
      erpVerificationStatus: ChatErpVerificationStatus.PAID_BUT_CANCELLED,
    });
    expect(pPaidCancelled.priorityTier).toBe(ChatPriorityTier.URGENT);
    expect(pPaidCancelled.priorityScore).toBe(100);
    expect(pPaidCancelled.slaMinutes).toBe(5);

    const pHighVal = computeEscalationPriority({
      eventType: ChatHandoverEventType.AUTO_HIGH_VALUE_ORDER,
      orderTotalVnd: 5_000_000,
    });
    expect(pHighVal.priorityTier).toBe(ChatPriorityTier.URGENT);
    expect(pHighVal.priorityScore).toBe(95);
    expect(pHighVal.slaMinutes).toBe(5);

    const pMaxTurns = computeEscalationPriority({
      eventType: ChatHandoverEventType.AUTO_MAX_TURNS_UNRESOLVED,
    });
    expect(pMaxTurns.priorityTier).toBe(ChatPriorityTier.HIGH);
    expect(pMaxTurns.priorityScore).toBe(82);
    expect(pMaxTurns.slaMinutes).toBe(10);

    const pGeneral = computeEscalationPriority({
      eventType: ChatHandoverEventType.USER_REQUESTED,
    });
    expect(pGeneral.priorityTier).toBe(ChatPriorityTier.LOW);
    expect(pGeneral.priorityScore).toBe(25);
    expect(pGeneral.slaMinutes).toBe(30);
  });

  // ===========================================================================
  // 2. Anti-Flood Turn-1 No-Flood, Clean Reset, 3-Turn Escape Hatch & Redis Fast-Path Lock
  // ===========================================================================
  it('prevents Turn-1 RAG MISS flood, resets counter on clean resolution, triggers 3-turn Escape Hatch + Redis 1-way lock, and short-circuits locked sessions with 0 LLM calls', async () => {
    const guestId = `guest_antiflood_${randomUUID().slice(0, 8)}`;
    const sessionId = await createGuestSession(guestId);

    // Turn 1: Unmatched RAG MISS question -> MUST NOT flood human agents!
    const t1 = await reqJson<{
      escalated: boolean;
      session: ChatSessionDTO;
      handoverEvent: unknown;
    }>('POST', `/internal/chatbot/storefront/sessions/${sessionId}/messages`, {
      body: {
        message: 'Quy định hoàn thuế phi trường cho du khách sao Hỏa là bao nhiêu phần trăm?',
        guestSessionId: guestId,
      },
      headers: { 'x-guest-session-id': guestId },
    });
    expect(t1.status).toBe(200);
    expect(t1.json.data!.escalated).toBe(false);
    expect(t1.json.data!.session.status).toBe(ChatSessionStatus.ACTIVE);
    expect(t1.json.data!.session.consecutiveUnresolvedTurns).toBe(1);
    expect(t1.json.data!.handoverEvent).toBeNull();

    // Clean RAG HIT turn -> resets consecutiveUnresolvedTurns back to 0!
    const tClean = await reqJson<{
      escalated: boolean;
      session: ChatSessionDTO;
    }>('POST', `/internal/chatbot/storefront/sessions/${sessionId}/messages`, {
      body: {
        message: 'Chính sách đổi size trong bao nhiêu ngày và ảnh thử đồ bao lâu thì xóa?',
        guestSessionId: guestId,
      },
      headers: { 'x-guest-session-id': guestId },
    });
    expect(tClean.status).toBe(200);
    expect(tClean.json.data!.escalated).toBe(false);
    expect(tClean.json.data!.session.consecutiveUnresolvedTurns).toBe(0);

    // Now send 3 consecutive unresolved RAG MISS turns -> Turn 1 & 2 stay ACTIVE, Turn 3 opens Escape Hatch!
    const miss1 = await reqJson<{ escalated: boolean; session: ChatSessionDTO }>(
      'POST',
      `/internal/chatbot/storefront/sessions/${sessionId}/messages`,
      {
        body: {
          message: 'Quy định bảo dưỡng khóa kéo titan tại chi nhánh Reykjavik Iceland?',
          guestSessionId: guestId,
        },
        headers: { 'x-guest-session-id': guestId },
      },
    );
    expect(miss1.json.data!.escalated).toBe(false);
    expect(miss1.json.data!.session.consecutiveUnresolvedTurns).toBe(1);

    const miss2 = await reqJson<{ escalated: boolean; session: ChatSessionDTO }>(
      'POST',
      `/internal/chatbot/storefront/sessions/${sessionId}/messages`,
      {
        body: {
          message: 'Dịch vụ mạ bạch kim khuy măng sét tại chi nhánh Reykjavik Iceland?',
          guestSessionId: guestId,
        },
        headers: { 'x-guest-session-id': guestId },
      },
    );
    expect(miss2.json.data!.escalated).toBe(false);
    expect(miss2.json.data!.session.consecutiveUnresolvedTurns).toBe(2);

    const miss3 = await reqJson<{
      escalated: boolean;
      session: ChatSessionDTO;
      handoverEvent: { eventType: string } | null;
    }>('POST', `/internal/chatbot/storefront/sessions/${sessionId}/messages`, {
      body: {
        message: 'Biểu phí khắc laser bạch kim vali tại chi nhánh Zurich Thụy Sĩ?',
        guestSessionId: guestId,
      },
      headers: { 'x-guest-session-id': guestId },
    });
    expect(miss3.status).toBe(200);
    expect(miss3.json.data!.escalated).toBe(true);
    expect(miss3.json.data!.session.status).toBe(ChatSessionStatus.ESCALATED_TO_HUMAN);
    // Smart Handover: waiting state keeps AI unmuted and lets customer resume AI until specialist takes over
    expect(miss3.json.data!.session.handoverLockedOneWay).toBe(false);
    expect(miss3.json.data!.session.aiMuted).toBe(false);
    expect(miss3.json.data!.session.customerCanResumeAi).toBe(true);
    expect(miss3.json.data!.session.priorityTier).toBe(ChatPriorityTier.HIGH);
    expect(miss3.json.data!.session.priorityScore).toBe(82);
    expect(miss3.json.data!.session.slaDueAt).toBeTruthy();
    expect(miss3.json.data!.handoverEvent?.eventType).toBe(
      ChatHandoverEventType.AUTO_MAX_TURNS_UNRESOLVED,
    );

    // Specialist takes over -> officially activates AGENT_HANDLING + Hard AI Mute (0 LLM calls!)
    const takeoverRes = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      `/internal/chatbot/admin/sessions/${sessionId}/takeover`,
      {
        body: { agentId: 'cskh-triage-01', reason: 'Tiếp quản ca Escape Hatch 3 lượt' },
        headers: { 'x-actor-id': 'cskh-triage-01', 'x-actor-roles': Role.ORDER_STAFF },
      },
    );
    expect(takeoverRes.status).toBe(200);
    expect(takeoverRes.json.data!.session.status).toBe(ChatSessionStatus.AGENT_HANDLING);
    expect(takeoverRes.json.data!.session.aiMuted).toBe(true);
    expect(takeoverRes.json.data!.session.customerCanResumeAi).toBe(false);

    // Post-takeover message MUST short-circuit with 0 LLM calls!
    const handleChatSpy = vi.spyOn(app.orchestrator, 'handleChat');
    const turn4 = await reqJson<{
      aiMuted: boolean;
      skippedLlm: boolean;
      assistantMessage: unknown;
    }>('POST', `/internal/chatbot/storefront/sessions/${sessionId}/messages`, {
      body: { message: 'Alo chuyên viên hỗ trợ giúp tôi', guestSessionId: guestId },
      headers: { 'x-guest-session-id': guestId },
    });
    expect(turn4.status).toBe(200);
    expect(turn4.json.data!.aiMuted).toBe(true);
    expect(turn4.json.data!.skippedLlm).toBe(true);
    expect(turn4.json.data!.assistantMessage).toBeNull();
    expect(handleChatSpy).toHaveBeenCalledTimes(0);

    // Simulate multi-replica Redis lock fast-path on a separate ACTIVE session (DB still ACTIVE, Redis locked!)
    const guestReplica = `guest_redis_lock_${randomUUID().slice(0, 8)}`;
    const replicaSessionId = await createGuestSession(guestReplica);
    const redisCacheRef = (
      app.chatSessionService as unknown as {
        redisCache: {
          setHandoverOneWayLock: (id: string, reason: string) => Promise<boolean>;
          isHandoverOneWayLocked: (id: string) => Promise<boolean>;
        };
      }
    ).redisCache;
    await redisCacheRef.setHandoverOneWayLock(replicaSessionId, 'Multi-replica fast lock test');
    expect(await redisCacheRef.isHandoverOneWayLocked(replicaSessionId)).toBe(true);

    const replicaTurn = await reqJson<{
      aiMuted: boolean;
      skippedLlm: boolean;
      assistantMessage: unknown;
    }>('POST', `/internal/chatbot/storefront/sessions/${replicaSessionId}/messages`, {
      body: { message: 'Tin nhắn gửi sang replica B khi đã khóa', guestSessionId: guestReplica },
      headers: { 'x-guest-session-id': guestReplica },
    });
    expect(replicaTurn.status).toBe(200);
    expect(replicaTurn.json.data!.aiMuted).toBe(true);
    expect(replicaTurn.json.data!.skippedLlm).toBe(true);
    expect(replicaTurn.json.data!.assistantMessage).toBeNull();
    expect(handleChatSpy).toHaveBeenCalledTimes(0);
    handleChatSpy.mockRestore();

    // Evidence mention without attachment -> transitions to Branch B (`WAITING_EVIDENCE`), NO flood!
    const guestEv = `guest_wait_ev_${randomUUID().slice(0, 8)}`;
    const evSessionId = await createGuestSession(guestEv);
    const evTurn = await reqJson<{
      escalated: boolean;
      session: ChatSessionDTO;
    }>('POST', `/internal/chatbot/storefront/sessions/${evSessionId}/messages`, {
      body: {
        message: 'Áo mới nhận bị rách đường may tay áo, để tôi chụp ảnh gửi ngay',
        complaintCategory: ChatComplaintCategory.DAMAGE_RMA,
        guestSessionId: guestEv,
      },
      headers: { 'x-guest-session-id': guestEv },
    });
    expect(evTurn.status).toBe(200);
    expect(evTurn.json.data!.escalated).toBe(false);
    expect(evTurn.json.data!.session.status).toBe(ChatSessionStatus.WAITING_EVIDENCE);
    expect(evTurn.json.data!.session.evidenceRequestedAt).toBeTruthy();
  });

  // ===========================================================================
  // 3. High-Value Order Escape Hatch (>= 5,000,000 VND)
  // ===========================================================================
  it('triggers AUTO_HIGH_VALUE_ORDER Escape Hatch (URGENT 95, SLA 5m, 1-way lock) for complaints on orders >= 5M VND', async () => {
    const guestId = `guest_vip_${randomUUID().slice(0, 8)}`;
    const sessionId = await createGuestSession(guestId);

    const turn = await reqJson<{
      escalated: boolean;
      session: ChatSessionDTO;
      handoverEvent: { eventType: string } | null;
    }>('POST', `/internal/chatbot/storefront/sessions/${sessionId}/messages`, {
      body: {
        message: 'Đơn hàng áo khoác cashmere ORD-VIP-5500 của tôi bị giao nhầm size',
        guestSessionId: guestId,
        complaintCategory: ChatComplaintCategory.DAMAGE_RMA,
        erpContext: {
          orderCode: 'ORD-VIP-5500',
          orderStatus: 'DELIVERED',
          paymentStatus: 'PAID',
          orderTotalVnd: 6_500_000,
        },
      },
      headers: { 'x-guest-session-id': guestId },
    });

    expect(turn.status).toBe(200);
    expect(turn.json.data!.escalated).toBe(true);
    expect(turn.json.data!.handoverEvent?.eventType).toBe(
      ChatHandoverEventType.AUTO_HIGH_VALUE_ORDER,
    );
    expect(turn.json.data!.session.status).toBe(ChatSessionStatus.ESCALATED_TO_HUMAN);
    expect(turn.json.data!.session.priorityTier).toBe(ChatPriorityTier.URGENT);
    expect(turn.json.data!.session.priorityScore).toBe(95);
    expect(turn.json.data!.session.handoverLockedOneWay).toBe(false);
    expect(turn.json.data!.session.aiMuted).toBe(false);
    expect(turn.json.data!.session.customerCanResumeAi).toBe(true);
    expect(turn.json.data!.session.orderTotalVnd).toBe(6_500_000);
    expect(turn.json.data!.session.handoverSummary?.riskLevel).toBe(ChatRiskLevel.HIGH);
    expect(turn.json.data!.session.handoverSummary?.orderTotalVnd).toBe(6_500_000);
  });

  // ===========================================================================
  // 4. Silent ERP Discrepancy Confirmation (`PAID_BUT_CANCELLED` -> State-Machine-Aligned Recommendation)
  // ===========================================================================
  it('immediately confirms PAID_BUT_CANCELLED ERP discrepancies with URGENT 100, 5m SLA, 1-way lock & state-machine-aligned recommendations', async () => {
    const guestId = `guest_erp_${randomUUID().slice(0, 8)}`;
    const sessionId = await createGuestSession(guestId);

    // 4A. PAID + CANCELLED -> recommends REFUND_LATE_PAYMENT_AND_VOUCHER (inventory hold already released)
    const handleChatSpy = vi.spyOn(app.orchestrator, 'handleChat');
    const turn = await reqJson<{
      escalated: boolean;
      skippedLlm: boolean;
      aiMuted: boolean;
      assistantMessage: { contentRedacted: string } | null;
      handoverEvent: { eventType: string } | null;
      session: ChatSessionDTO;
    }>('POST', `/internal/chatbot/storefront/sessions/${sessionId}/messages`, {
      body: {
        message: 'Báo lỗi: Đã trừ tiền 500.000 VNĐ cho đơn ORD-8821 nhưng hệ thống báo hủy đơn!',
        guestSessionId: guestId,
        complaintCategory: ChatComplaintCategory.PAID_BUT_CANCELLED,
        erpContext: {
          orderCode: 'ORD-8821',
          orderStatus: 'CANCELLED',
          paymentStatus: 'PAID',
          orderTotalVnd: 500_000,
          erpVerificationStatus: ChatErpVerificationStatus.PAID_BUT_CANCELLED,
        },
      },
      headers: { 'x-guest-session-id': guestId },
    });

    expect(turn.status).toBe(200);
    expect(handleChatSpy).toHaveBeenCalledTimes(0);

    expect(turn.json.data!.escalated).toBe(true);
    expect(turn.json.data!.aiMuted).toBe(false);
    expect(turn.json.data!.skippedLlm).toBe(true);
    expect(turn.json.data!.assistantMessage?.contentRedacted).toContain(
      'XÁC NHẬN SỰ CỐ TỰ ĐỘNG',
    );
    expect(turn.json.data!.handoverEvent?.eventType).toBe(
      ChatHandoverEventType.AUTO_ERP_DISCREPANCY_CONFIRMED,
    );

    const sess = turn.json.data!.session;
    expect(sess.status).toBe(ChatSessionStatus.ESCALATED_TO_HUMAN);
    expect(sess.priorityTier).toBe(ChatPriorityTier.URGENT);
    expect(sess.priorityScore).toBe(100);
    expect(sess.handoverLockedOneWay).toBe(false);
    expect(sess.customerCanResumeAi).toBe(true);
    expect(sess.slaDueAt).toBeTruthy();

    const slaDeltaMs =
      new Date(sess.slaDueAt!).getTime() - new Date(sess.escalatedAt!).getTime();
    expect(slaDeltaMs).toBeGreaterThanOrEqual(4 * 60_000);
    expect(slaDeltaMs).toBeLessThanOrEqual(6 * 60_000);

    const summary = sess.handoverSummary as ChatHandoverSummaryCard;
    expect(summary.orderCode).toBe('ORD-8821');
    expect(summary.orderStatus).toBe('CANCELLED');
    expect(summary.paymentStatus).toBe('PAID');
    expect(summary.erpVerificationStatus).toBe(
      ChatErpVerificationStatus.PAID_BUT_CANCELLED,
    );
    expect(summary.piiProtected).toBe(true);
    expect(summary.recommendedResolution).toEqual(
      expect.objectContaining({
        actionType: ChatCompensationActionType.REFUND_LATE_PAYMENT_AND_VOUCHER,
        label: 'Hoàn tiền thanh toán muộn + Tặng Voucher 50.000₫ xin lỗi',
        orderCode: 'ORD-8821',
        voucherAmountVnd: 50_000,
        minOrderVnd: 300_000,
      }),
    );

    // 4B. PAID + AWAITING_PAYMENT -> recommends RESTORE_ORDER_AND_VOUCHER (valid CONFIRMED transition!)
    const guestPending = `guest_erp_pending_${randomUUID().slice(0, 8)}`;
    const pendingSessionId = await createGuestSession(guestPending);
    const pendingTurn = await reqJson<{
      escalated: boolean;
      session: ChatSessionDTO;
    }>('POST', `/internal/chatbot/storefront/sessions/${pendingSessionId}/messages`, {
      body: {
        message: 'Tôi đã thanh toán đơn ORD-8822 nhưng đơn vẫn báo chờ thanh toán',
        guestSessionId: guestPending,
        erpContext: {
          orderCode: 'ORD-8822',
          orderStatus: 'AWAITING_PAYMENT',
          paymentStatus: 'PAID',
          orderTotalVnd: 650_000,
          erpVerificationStatus: ChatErpVerificationStatus.PAID_BUT_CANCELLED,
        },
      },
      headers: { 'x-guest-session-id': guestPending },
    });
    expect(pendingTurn.status).toBe(200);
    expect(pendingTurn.json.data!.escalated).toBe(true);
    expect(
      pendingTurn.json.data!.session.handoverSummary?.recommendedResolution,
    ).toEqual(
      expect.objectContaining({
        actionType: ChatCompensationActionType.RESTORE_ORDER_AND_VOUCHER,
        label: 'Xác nhận đơn hàng sang CONFIRMED + Tặng Voucher 50.000₫ xin lỗi',
        orderCode: 'ORD-8822',
        voucherAmountVnd: 50_000,
        minOrderVnd: 300_000,
      }),
    );
    expect(handleChatSpy).toHaveBeenCalledTimes(0);
    handleChatSpy.mockRestore();

    // Realtime HANDOVER_REQUESTED event includes priorityTier, priorityScore, slaDueAt
    const ev = emittedEvents.find(
      (e) =>
        e.sessionId === sessionId &&
        e.event === CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED,
    );
    expect(ev).toBeDefined();
    expect((ev!.payload as Record<string, unknown>).priorityTier).toBe(
      ChatPriorityTier.URGENT,
    );
    expect((ev!.payload as Record<string, unknown>).priorityScore).toBe(100);
  });

  // ===========================================================================
  // 5. Smart Attachments: IMAGE_QUALITY_POOR -> WAITING_EVIDENCE, DAMAGE_PROOF pHash Duplicate & Clean Verified BANK_RECEIPT Deflection
  // ===========================================================================
  it('handles IMAGE_QUALITY_POOR without escalating, detects DAMAGE_PROOF duplicate pHash, and deflects clean ERP-verified BANK_RECEIPT', async () => {
    // 5A. IMAGE_QUALITY_POOR -> WAITING_EVIDENCE + polite Vietnamese retake message, NO escalation
    const gPoor = `guest_poor_${randomUUID().slice(0, 8)}`;
    const sPoor = await createGuestSession(gPoor);

    const poorRes = await reqJson<{
      attachment: ChatReceiptAttachment;
      assistantMessage?: { contentRedacted: string; senderType: string };
      session: ChatSessionDTO;
      autoEscalated: boolean;
      handoverEvent: { eventType: string } | null;
    }>('POST', `/internal/chat/sessions/${sPoor}/attachments`, {
      body: {
        attachmentType: ChatAttachmentType.BANK_RECEIPT,
        orderCode: 'ORD-BLUR-01',
        minioBucket: 'atelier-private-tryon',
        minioObjectKey: `chat-receipts/${sPoor}/blurry.png`,
        mimeType: 'image/png',
        byteSize: 12_000,
        phashHex: '0000000000000000',
        exifSuspicious: false,
        exifFlags: ['BLURRY_IMAGE'],
        ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
        ocrExtracted: { detectedAmountVnd: null, detectedOrderCode: null },
        redactedBoxCount: 0,
        forensicsVerdict: ReceiptForensicsVerdict.IMAGE_QUALITY_POOR,
        qualityIssue: 'BLURRY',
        qualityScore: 7.4,
        guestSessionId: gPoor,
      },
      headers: { 'x-guest-session-id': gPoor },
    });
    expect(poorRes.status).toBe(201);
    expect(poorRes.json.data!.autoEscalated).toBe(false);
    expect(poorRes.json.data!.attachment.forensicsVerdict).toBe(
      ReceiptForensicsVerdict.IMAGE_QUALITY_POOR,
    );
    expect(poorRes.json.data!.attachment.qualityIssue).toBe('BLURRY');
    expect(poorRes.json.data!.attachment.qualityScore).toBe(7.4);
    expect(poorRes.json.data!.session.status).toBe(ChatSessionStatus.ACTIVE);
    expect(poorRes.json.data!.session.aiMuted).toBe(false);
    expect(poorRes.json.data!.handoverEvent).toBeNull();
    expect(poorRes.json.data!.assistantMessage?.contentRedacted).toContain('hóa đơn');

    // Verify access-check exposes attachmentCount === 1
    const accessRes = await reqJson<{ attachmentCount: number; authorized: boolean }>(
      'GET',
      `/internal/chatbot/sessions/${sPoor}/access-check?guestSessionId=${encodeURIComponent(gPoor)}`,
    );
    expect(accessRes.status).toBe(200);
    expect(accessRes.json.data!.authorized).toBe(true);
    expect(accessRes.json.data!.attachmentCount).toBe(1);

    // 5B. GARMENT_PHOTO upload stays ACTIVE (no auto-escalation on upload) + duplicate pHash detection (Hamming <= 6) across sessions/orders
    const gDmg1 = `guest_dmg1_${randomUUID().slice(0, 8)}`;
    const sDmg1 = await createGuestSession(gDmg1);
    const dmg1 = await reqJson<{
      attachment: ChatReceiptAttachment;
      assistantMessage?: { id: string; contentRedacted: string; senderType: string } | null;
      session: ChatSessionDTO;
      autoEscalated: boolean;
    }>('POST', `/internal/chat/sessions/${sDmg1}/attachments`, {
      body: {
        attachmentType: ChatAttachmentType.DAMAGE_PROOF,
        orderCode: 'ORD-DMG-100',
        minioBucket: 'atelier-private-tryon',
        minioObjectKey: `chat-receipts/${sDmg1}/dmg1.png`,
        mimeType: 'image/png',
        byteSize: 45_000,
        phashHex: 'cafe12345678abcd',
        exifSuspicious: false,
        exifFlags: [],
        ocrMode: ReceiptOcrMode.SKIPPED,
        guestSessionId: gDmg1,
      },
      headers: { 'x-guest-session-id': gDmg1 },
    });
    expect(dmg1.status).toBe(201);
    expect(dmg1.json.data!.attachment.forensicsVerdict).toBe(ReceiptForensicsVerdict.CLEAN);
    expect(dmg1.json.data!.autoEscalated).toBe(false);
    expect(dmg1.json.data!.session.status).toBe(ChatSessionStatus.ACTIVE);
    expect(dmg1.json.data!.session.aiMuted).toBe(false);
    expect(dmg1.json.data!.session.handoverLockedOneWay).toBe(false);
    expect(dmg1.json.data!.assistantMessage?.contentRedacted).toContain('ORD-DMG-100');

    const gDmg2 = `guest_dmg2_${randomUUID().slice(0, 8)}`;
    const sDmg2 = await createGuestSession(gDmg2);
    const dmg2 = await reqJson<{
      attachment: ChatReceiptAttachment;
      autoEscalated: boolean;
      session: ChatSessionDTO;
    }>('POST', `/internal/chat/sessions/${sDmg2}/attachments`, {
      body: {
        attachmentType: ChatAttachmentType.DAMAGE_PROOF,
        orderCode: 'ORD-DMG-200',
        minioBucket: 'atelier-private-tryon',
        minioObjectKey: `chat-receipts/${sDmg2}/dmg2.png`,
        mimeType: 'image/png',
        byteSize: 44_200,
        phashHex: 'cafe12345678abcc', // 1-bit diff (Hamming = 1 <= 6)
        exifSuspicious: false,
        exifFlags: [],
        ocrMode: ReceiptOcrMode.SKIPPED,
        guestSessionId: gDmg2,
      },
      headers: { 'x-guest-session-id': gDmg2 },
    });
    expect(dmg2.status).toBe(201);
    expect(dmg2.json.data!.attachment.forensicsVerdict).toBe(
      ReceiptForensicsVerdict.DUPLICATE_RECEIPT,
    );
    expect(dmg2.json.data!.attachment.phashHammingDistance).toBe(1);
    expect(dmg2.json.data!.attachment.duplicateOfOrderCode).toBe('ORD-DMG-100');
    expect(dmg2.json.data!.autoEscalated).toBe(false);
    expect(dmg2.json.data!.session.status).toBe(ChatSessionStatus.ACTIVE);
    expect(dmg2.json.data!.session.aiMuted).toBe(false);
    expect(dmg2.json.data!.session.handoverLockedOneWay).toBe(false);

    // 5C. Clean BANK_RECEIPT + 0 discrepancy + ERP confirms PAID & active -> stays ACTIVE cleanly (NO flood!)
    const gClean = `guest_clean_erp_${randomUUID().slice(0, 8)}`;
    const sClean = await createGuestSession(gClean);
    const cleanDeflect = await reqJson<{
      attachment: ChatReceiptAttachment;
      assistantMessage?: { contentRedacted: string; senderType: string };
      session: ChatSessionDTO;
      autoEscalated: boolean;
    }>('POST', `/internal/chat/sessions/${sClean}/attachments`, {
      body: {
        attachmentType: ChatAttachmentType.BANK_RECEIPT,
        orderCode: 'ORD-CLEAN-PAID-1',
        minioBucket: 'atelier-private-tryon',
        minioObjectKey: `chat-receipts/${sClean}/clean.png`,
        mimeType: 'image/png',
        byteSize: 51_000,
        phashHex: '9988776655443322',
        exifSuspicious: false,
        exifFlags: [],
        ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
        ocrExtracted: {
          detectedAmountVnd: 790_000,
          detectedOrderCode: 'ORD-CLEAN-PAID-1',
        },
        expectedAmountVnd: 790_000,
        erpContext: {
          orderCode: 'ORD-CLEAN-PAID-1',
          orderStatus: 'PROCESSING',
          paymentStatus: 'PAID',
          orderTotalVnd: 790_000,
          discrepancyVnd: 0,
        },
        guestSessionId: gClean,
      },
      headers: { 'x-guest-session-id': gClean },
    });
    expect(cleanDeflect.status).toBe(201);
    expect(cleanDeflect.json.data!.attachment.forensicsVerdict).toBe(
      ReceiptForensicsVerdict.CLEAN,
    );
    expect(cleanDeflect.json.data!.autoEscalated).toBe(false);
    expect(cleanDeflect.json.data!.session.status).toBe(ChatSessionStatus.ACTIVE);
    expect(cleanDeflect.json.data!.session.aiMuted).toBe(false);
    expect(cleanDeflect.json.data!.assistantMessage?.senderType).toBe(
      ChatSenderType.AI_ASSISTANT,
    );
    expect(cleanDeflect.json.data!.assistantMessage?.contentRedacted).toContain(
      'ORD-CLEAN-PAID-1',
    );
  });

  // ===========================================================================
  // 5D. Regression: WAITING_EVIDENCE + Crisp CLEAN DAMAGE_PROOF on <5M VND Order -> Auto-Escalate + 1-Way Lock + Confirmation
  // ===========================================================================
  it('auto-escalates WAITING_EVIDENCE sessions on clean DAMAGE_PROOF upload for <5M VND orders with 1-way lock, Redis lock, handoverSummary & Vietnamese confirmation', async () => {
    const guestId = `guest_rma_clean_${randomUUID().slice(0, 8)}`;
    const sessionId = await createGuestSession(guestId);

    // Step 1: Enter WAITING_EVIDENCE via damage evidence mention (no attachment yet)
    const waitTurn = await reqJson<{
      escalated: boolean;
      session: ChatSessionDTO;
    }>('POST', `/internal/chatbot/storefront/sessions/${sessionId}/messages`, {
      body: {
        message: 'Áo mới nhận bị rách đường may tay áo, để tôi chụp ảnh gửi ngay',
        complaintCategory: ChatComplaintCategory.DAMAGE_RMA,
        erpContext: {
          orderCode: 'ORD-RMA-1200',
          orderStatus: 'DELIVERED',
          paymentStatus: 'PAID',
          orderTotalVnd: 1_200_000,
        },
        guestSessionId: guestId,
      },
      headers: { 'x-guest-session-id': guestId },
    });
    expect(waitTurn.status).toBe(200);
    expect(waitTurn.json.data!.escalated).toBe(false);
    expect(waitTurn.json.data!.session.status).toBe(ChatSessionStatus.WAITING_EVIDENCE);

    const emittedCountBefore = emittedEvents.length;

    // Step 2: Upload crisp CLEAN DAMAGE_PROOF on 1,200,000 VND (<5M) order
    const uploadRes = await reqJson<{
      attachment: ChatReceiptAttachment;
      message: { id: string; contentRedacted: string };
      assistantMessage?: { id: string; contentRedacted: string; senderType: string } | null;
      session: ChatSessionDTO;
      autoEscalated: boolean;
      handoverEvent: { eventType: string; reason: string | null } | null;
      handoverSummary: ChatHandoverSummaryCard | null;
      realtimeBroadcasted: boolean;
    }>('POST', `/internal/chat/sessions/${sessionId}/attachments`, {
      body: {
        attachmentType: ChatAttachmentType.DAMAGE_PROOF,
        orderCode: 'ORD-RMA-1200',
        caption: 'Ảnh vết rách ở cổ tay áo',
        minioBucket: 'atelier-private-tryon',
        minioObjectKey: `chat-receipts/${sessionId}/clean-damage-1200.png`,
        mimeType: 'image/png',
        byteSize: 64_000,
        phashHex: 'a5a55a5af00f0ff0',
        exifSuspicious: false,
        exifFlags: [],
        ocrMode: ReceiptOcrMode.SKIPPED,
        erpContext: {
          orderCode: 'ORD-RMA-1200',
          orderStatus: 'DELIVERED',
          paymentStatus: 'PAID',
          orderTotalVnd: 1_200_000,
        },
        guestSessionId: guestId,
      },
      headers: { 'x-guest-session-id': guestId },
    });

    expect(uploadRes.status).toBe(201);
    const data = uploadRes.json.data!;
    expect(data.attachment.forensicsVerdict).toBe(ReceiptForensicsVerdict.CLEAN);
    // Smart Handover: uploading GARMENT_PHOTO never auto-escalates or mutes AI!
    expect(data.autoEscalated).toBe(false);
    expect(data.session.status).toBe(ChatSessionStatus.ACTIVE);
    expect(data.session.aiMuted).toBe(false);
    expect(data.session.handoverLockedOneWay).toBe(false);
    expect(data.session.complaintCategory).toBe(ChatComplaintCategory.DAMAGE_RMA);

    const redisCacheRef = (
      app.chatSessionService as unknown as {
        redisCache: {
          isHandoverOneWayLocked: (id: string) => Promise<boolean>;
        };
      }
    ).redisCache;
    expect(await redisCacheRef.isHandoverOneWayLocked(sessionId)).toBe(false);
    expect(data.assistantMessage).toBeTruthy();
    expect(data.assistantMessage?.senderType).toBe(ChatSenderType.AI_ASSISTANT);
    expect(data.assistantMessage?.contentRedacted).toContain('ORD-RMA-1200');

    // No HANDOVER_REQUESTED broadcast on image upload alone
    const uploadEvents = emittedEvents
      .slice(emittedCountBefore)
      .filter((e) => e.sessionId === sessionId);
    expect(
      uploadEvents.some((e) => e.event === CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED),
    ).toBe(false);

    // Step 3: Customer explicitly requests CSKH handover -> ESCALATED_TO_HUMAN with handoverSummary & notifyAdminQueue=true!
    const emittedBeforeHandover = emittedEvents.length;
    const handoverRes = await reqJson<{
      session: ChatSessionDTO;
      handoverEvent: { eventType: string; reason: string | null };
      handoverSummary: ChatHandoverSummaryCard | null;
      systemMessage: { id: string; contentRedacted: string; senderType: string };
    }>('POST', `/internal/chatbot/storefront/sessions/${sessionId}/handover`, {
      body: {
        guestSessionId: guestId,
        reason: 'Nhờ chuyên viên CSKH duyệt đổi trả đơn ORD-RMA-1200',
      },
      headers: { 'x-guest-session-id': guestId },
    });
    expect(handoverRes.status).toBe(200);
    const hData = handoverRes.json.data!;
    expect(hData.session.status).toBe(ChatSessionStatus.ESCALATED_TO_HUMAN);
    expect(hData.session.aiMuted).toBe(false);
    expect(hData.session.customerCanResumeAi).toBe(true);
    expect(hData.handoverEvent.eventType).toBe(ChatHandoverEventType.USER_REQUESTED);
    expect(hData.handoverSummary).not.toBeNull();
    expect(hData.handoverSummary?.orderCode).toBe('ORD-RMA-1200');
    expect(hData.handoverSummary?.orderTotalVnd).toBe(1_200_000);
    expect(hData.handoverSummary?.issueCategory).toBe(ChatComplaintCategory.DAMAGE_RMA);

    const handoverEvents = emittedEvents
      .slice(emittedBeforeHandover)
      .filter((e) => e.sessionId === sessionId);
    const handoverRealtime = handoverEvents.find(
      (e) => e.event === CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED,
    );
    expect(handoverRealtime).toBeDefined();
    expect(handoverRealtime!.notifyAdminQueue).toBe(true);
    expect(
      ((handoverRealtime!.payload as Record<string, unknown>).systemMessage as { id?: string })?.id,
    ).toBe(hData.systemMessage.id);

    const detail = await app.chatSessionService.getSessionDetail(sessionId);
    expect(detail.attachments).toHaveLength(1);
    expect(detail.session.status).toBe(ChatSessionStatus.ESCALATED_TO_HUMAN);
  });

  // ===========================================================================
  // 6. Priority + SLA FIFO Queue Sort, Filters & Atomic Claim Lock (409) + first_agent_reply_at
  // ===========================================================================
  it('orders escalated queue strictly by Priority + SLA FIFO, supports queue filters, enforces 409 SESSION_ALREADY_CLAIMED, and records first_agent_reply_at', async () => {
    const db = await app.ragService.getRagDbClient();
    const prefix = `fifo_${randomUUID().slice(0, 6)}`;

    const makeEscalated = async (
      tag: string,
      opts: {
        priorityTier: ChatPriorityTier;
        priorityScore: number;
        slaOffsetMs: number;
        escalatedOffsetMs: number;
        riskLevel: ChatRiskLevel;
        category: ChatComplaintCategory;
      },
    ): Promise<string> => {
      const g = `guest_${prefix}_${tag}`;
      const id = await createGuestSession(g);
      const now = Date.now();
      const slaIso = new Date(now + opts.slaOffsetMs).toISOString();
      const escIso = new Date(now + opts.escalatedOffsetMs).toISOString();
      await db.query(
        `UPDATE chat_sessions
         SET status = 'ESCALATED_TO_HUMAN',
             ai_muted = TRUE,
             priority_tier = $2,
             priority_score = $3,
             sla_due_at = $4::timestamptz,
             escalated_at = $5::timestamptz,
             complaint_category = $6,
             handover_summary_jsonb = $7::jsonb,
             title = $8
         WHERE id = $1`,
        [
          id,
          opts.priorityTier,
          opts.priorityScore,
          slaIso,
          escIso,
          opts.category,
          JSON.stringify({
            orderCode: `ORD-${tag.toUpperCase()}`,
            orderStatus: 'CANCELLED',
            paymentStatus: 'PAID',
            issueCategory: opts.category,
            riskLevel: opts.riskLevel,
            keyFacts: [],
            forensicsAlerts: [],
            suggestedPolicies: [],
            draftAgentReply: 'Draft',
            generatedAt: new Date().toISOString(),
          }),
          `${prefix}-${tag}`,
        ],
      );
      return id;
    };

    const idLow = await makeEscalated('low', {
      priorityTier: ChatPriorityTier.LOW,
      priorityScore: 25,
      slaOffsetMs: 25 * 60_000,
      escalatedOffsetMs: -30 * 60_000,
      riskLevel: ChatRiskLevel.LOW,
      category: ChatComplaintCategory.GENERAL,
    });
    const idHigh = await makeEscalated('high', {
      priorityTier: ChatPriorityTier.HIGH,
      priorityScore: 82,
      slaOffsetMs: 8 * 60_000,
      escalatedOffsetMs: -2 * 60_000,
      riskLevel: ChatRiskLevel.MEDIUM,
      category: ChatComplaintCategory.SHIPPING_DELAY,
    });
    const idUrgentOlderBreached = await makeEscalated('urgent_older', {
      priorityTier: ChatPriorityTier.URGENT,
      priorityScore: 100,
      slaOffsetMs: -5 * 60_000, // SLA breached 5 min ago!
      escalatedOffsetMs: -10 * 60_000,
      riskLevel: ChatRiskLevel.HIGH,
      category: ChatComplaintCategory.PAID_BUT_CANCELLED,
    });
    const idUrgentNewer = await makeEscalated('urgent_newer', {
      priorityTier: ChatPriorityTier.URGENT,
      priorityScore: 100,
      slaOffsetMs: 4 * 60_000, // still within SLA
      escalatedOffsetMs: -1 * 60_000,
      riskLevel: ChatRiskLevel.HIGH,
      category: ChatComplaintCategory.PAID_BUT_CANCELLED,
    });

    const staffHeaders = {
      'x-actor-id': 'cskh-agent-01',
      'x-actor-roles': Role.ORDER_STAFF,
    };

    // Priority + SLA FIFO order (oldest breached URGENT first, NEVER LIFO!)
    const fifoRes = await reqJson<{ sessions: ChatSessionDTO[] }>(
      'GET',
      `/internal/chatbot/admin/sessions?search=${encodeURIComponent(prefix)}&sortBy=priority_sla_fifo`,
      { headers: staffHeaders },
    );
    expect(fifoRes.status).toBe(200);
    expect(fifoRes.json.data!.sessions.map((s) => s.id)).toEqual([
      idUrgentOlderBreached,
      idUrgentNewer,
      idHigh,
      idLow,
    ]);
    expect(fifoRes.json.data!.sessions[0].slaBreached).toBe(true);
    expect(fifoRes.json.data!.sessions[1].slaBreached).toBe(false);

    // Queue filters: slaBreached=true, priorityTier=URGENT, riskLevel=HIGH, issueCategory, unassignedOnly=true
    const breachedFilter = await reqJson<{ sessions: ChatSessionDTO[] }>(
      'GET',
      `/internal/chatbot/admin/sessions?search=${encodeURIComponent(prefix)}&slaBreached=true&priorityTier=URGENT&riskLevel=HIGH&issueCategory=PAID_BUT_CANCELLED&unassignedOnly=true`,
      { headers: staffHeaders },
    );
    expect(breachedFilter.status).toBe(200);
    expect(breachedFilter.json.data!.sessions.map((s) => s.id)).toEqual([
      idUrgentOlderBreached,
    ]);

    // Atomic Claim Lock: Agent 1 succeeds, Agent 2 gets 409 SESSION_ALREADY_CLAIMED!
    const claim1 = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      `/internal/chatbot/admin/sessions/${idUrgentOlderBreached}/takeover`,
      {
        body: { agentId: 'cskh-agent-01', reason: 'Tiếp nhận ca khẩn cấp' },
        headers: staffHeaders,
      },
    );
    expect(claim1.status).toBe(200);
    expect(claim1.json.data!.session.assignedAgentId).toBe('cskh-agent-01');
    expect(claim1.json.data!.session.status).toBe(ChatSessionStatus.AGENT_HANDLING);

    const claim2Conflict = await reqJson(
      'POST',
      `/internal/chatbot/admin/sessions/${idUrgentOlderBreached}/takeover`,
      {
        body: { agentId: 'cskh-agent-02', reason: 'Thử giành phiên đang có người xử lý' },
        headers: { 'x-actor-id': 'cskh-agent-02', 'x-actor-roles': Role.ORDER_STAFF },
      },
    );
    expect(claim2Conflict.status).toBe(409);
    expect(claim2Conflict.json.error?.code).toBe('SESSION_ALREADY_CLAIMED');

    // Same agent re-claiming is idempotent (200)
    const claim1Again = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      `/internal/chatbot/admin/sessions/${idUrgentOlderBreached}/takeover`,
      {
        body: { agentId: 'cskh-agent-01' },
        headers: staffHeaders,
      },
    );
    expect(claim1Again.status).toBe(200);

    // First agent reply stamps first_agent_reply_at; subsequent reply preserves original timestamp
    const reply1 = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      `/internal/chatbot/admin/sessions/${idUrgentOlderBreached}/reply`,
      {
        body: { content: 'Em đã tiếp nhận xử lý đơn hàng ngay cho anh/chị ạ.' },
        headers: staffHeaders,
      },
    );
    expect(reply1.status).toBe(200);
    const firstReplyAt = reply1.json.data!.session.firstAgentReplyAt;
    expect(firstReplyAt).toBeTruthy();

    await new Promise((r) => setTimeout(r, 25));
    const reply2 = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      `/internal/chatbot/admin/sessions/${idUrgentOlderBreached}/reply`,
      {
        body: { content: 'Đang hoàn tất cấp voucher đền bù.' },
        headers: staffHeaders,
      },
    );
    expect(reply2.status).toBe(200);
    expect(reply2.json.data!.session.firstAgentReplyAt).toBe(firstReplyAt);
  });

  // ===========================================================================
  // 7. Customer Confirm-Resolved (AUTO_RESOLVED), Record Compensation & Analytics Summary
  // ===========================================================================
  it('supports POST /v1/chatbot/sessions/:id/confirm-resolved, POST /v1/chatbot/sessions/:id/record-compensation (with idempotency), and enriched Analytics Summary', async () => {
    // 7A. Customer confirms resolved -> AUTO_RESOLVED + AUTO_RESOLVED_BY_AI
    const gAuto = `guest_auto_res_${randomUUID().slice(0, 8)}`;
    const sAuto = await createGuestSession(gAuto);

    const confirmRes = await reqJson<{
      session: ChatSessionDTO;
      handoverEvent: { eventType: string; toStatus: string };
      systemMessage: { senderType: string; contentRedacted: string };
    }>('POST', `/v1/chatbot/sessions/${sAuto}/confirm-resolved`, {
      body: {
        satisfied: true,
        note: 'AI giải đáp rất nhanh và đầy đủ!',
        guestSessionId: gAuto,
      },
      headers: { 'x-guest-session-id': gAuto },
    });
    expect(confirmRes.status).toBe(200);
    expect(confirmRes.json.data!.session.status).toBe(ChatSessionStatus.AUTO_RESOLVED);
    expect(confirmRes.json.data!.session.aiMuted).toBe(true);
    expect(confirmRes.json.data!.handoverEvent.eventType).toBe(
      ChatHandoverEventType.AUTO_RESOLVED_BY_AI,
    );
    expect(confirmRes.json.data!.systemMessage.senderType).toBe(ChatSenderType.SYSTEM);

    // 7B. Record 1-Tap Compensation Resolution -> stores JSONB, logs COMPENSATION_EXECUTED, appends ✓ ĐÃ GIẢI QUYẾT, transitions to RESOLVED
    const gComp = `guest_comp_${randomUUID().slice(0, 8)}`;
    const sComp = await createGuestSession(gComp);
    const compPayload: ChatCompensationResult = {
      actionType: ChatCompensationActionType.RESTORE_ORDER_AND_VOUCHER,
      orderCode: 'ORD-8821',
      orderActionSummary: 'Khôi phục đơn hàng #ORD-8821 về trạng thái CONFIRMED',
      voucherCode: 'CSKH50K9A2B',
      voucherAmountVnd: 50_000,
      minOrderVnd: 300_000,
      voucherExpiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      executedBy: 'cskh-agent-01',
      executedAt: new Date().toISOString(),
      idempotencyKey: 'comp-ord-8821-idem-01',
    };

    const recComp = await reqJson<{
      session: ChatSessionDTO;
      compensationResult: ChatCompensationResult;
      handoverEvent: { eventType: string; toStatus: string } | null;
      systemMessage: { senderType: string; contentRedacted: string };
      idempotentReplay: boolean;
    }>('POST', `/v1/chatbot/sessions/${sComp}/record-compensation`, {
      body: {
        compensationResult: compPayload,
        actorId: 'cskh-agent-01',
        actorRole: Role.ORDER_STAFF,
        note: 'Đã xác nhận đối chiếu SePay và khôi phục đơn.',
      },
      headers: {
        'x-actor-id': 'cskh-agent-01',
        'x-actor-roles': Role.ORDER_STAFF,
      },
    });
    expect(recComp.status).toBe(200);
    expect(recComp.json.data!.idempotentReplay).toBe(false);
    expect(recComp.json.data!.session.status).toBe(ChatSessionStatus.RESOLVED);
    expect(recComp.json.data!.session.compensationResult?.voucherCode).toBe(
      'CSKH50K9A2B',
    );
    expect(recComp.json.data!.handoverEvent?.eventType).toBe(
      ChatHandoverEventType.COMPENSATION_EXECUTED,
    );
    expect(recComp.json.data!.systemMessage.senderType).toBe(ChatSenderType.SYSTEM);
    expect(recComp.json.data!.systemMessage.contentRedacted).toContain('✓ ĐÃ GIẢI QUYẾT');
    expect(recComp.json.data!.systemMessage.contentRedacted).toContain('ORD-8821');
    expect(recComp.json.data!.systemMessage.contentRedacted).toContain('CSKH50K9A2B');

    // GET /v1/chatbot/sessions/:id alias returns persisted compensationResult
    const detailV1 = await reqJson<{ session: ChatSessionDTO }>(
      'GET',
      `/v1/chatbot/sessions/${sComp}`,
      {
        headers: {
          'x-actor-id': 'cskh-agent-01',
          'x-actor-roles': Role.ORDER_STAFF,
        },
      },
    );
    expect(detailV1.status).toBe(200);
    expect(detailV1.json.data!.session.compensationResult?.voucherCode).toBe(
      'CSKH50K9A2B',
    );

    // Same idempotencyKey -> idempotent 200 replay
    const replayOk = await reqJson<{ idempotentReplay: boolean }>(
      'POST',
      `/v1/chatbot/sessions/${sComp}/record-compensation`,
      {
        body: { compensationResult: compPayload, actorId: 'cskh-agent-01' },
        headers: { 'x-actor-id': 'cskh-agent-01', 'x-actor-roles': Role.ORDER_STAFF },
      },
    );
    expect(replayOk.status).toBe(200);
    expect(replayOk.json.data!.idempotentReplay).toBe(true);

    // Different idempotencyKey -> 409 ALREADY_COMPENSATED
    const conflictComp = await reqJson(
      'POST',
      `/v1/chatbot/sessions/${sComp}/record-compensation`,
      {
        body: {
          compensationResult: {
            ...compPayload,
            idempotencyKey: 'comp-different-key-99',
          },
          actorId: 'cskh-agent-01',
        },
        headers: { 'x-actor-id': 'cskh-agent-01', 'x-actor-roles': Role.ORDER_STAFF },
      },
    );
    expect(conflictComp.status).toBe(409);
    expect(conflictComp.json.error?.code).toBe('ALREADY_COMPENSATED');

    // 7C. Analytics Summary includes waitingEvidenceSessions, autoResolvedSessions, slaBreachedSessions
    const analytics = await reqJson<ChatbotAnalyticsSummaryDTO>(
      'GET',
      '/internal/chatbot/admin/analytics/summary?days=30',
      {
        headers: {
          'x-actor-id': 'super-admin-01',
          'x-actor-roles': Role.SUPER_ADMIN,
        },
      },
    );
    expect(analytics.status).toBe(200);
    expect(analytics.json.data!.waitingEvidenceSessions).toBeGreaterThanOrEqual(1);
    expect(analytics.json.data!.autoResolvedSessions).toBeGreaterThanOrEqual(1);
    expect(analytics.json.data!.slaBreachedSessions).toBeGreaterThanOrEqual(1);
  });

  // ===========================================================================
  // 8. Giai đoạn 1: NON_RECEIPT_IMAGE & AMBIGUOUS_RECEIPT Anti-Escalation Guard,
  //    receipt_extraction_jsonb Persistence & pHash Duplicate Exclusion
  // ===========================================================================
  it('stores receiptExtraction, keeps WAITING_EVIDENCE without escalating or locking Redis on NON_RECEIPT_IMAGE & AMBIGUOUS_RECEIPT, prevents duplicate pHash false alarms, and returns Vietnamese guidance', async () => {
    const redisCacheRef = (
      app.chatSessionService as unknown as {
        redisCache: {
          isHandoverOneWayLocked: (id: string) => Promise<boolean>;
        };
      }
    ).redisCache;

    // 8A. NON_RECEIPT_IMAGE (e.g., quiz/webpage screenshot) -> WAITING_EVIDENCE, NO escalation, NO Redis 1-way lock, Vietnamese guidance
    const gNon1 = `guest_non_receipt_1_${randomUUID().slice(0, 8)}`;
    const sNon1 = await createGuestSession(gNon1);
    const nonReceiptExtraction: ReceiptSemanticExtraction = {
      isFinancialReceipt: false,
      documentClass: ReceiptDocumentClass.NON_RECEIPT_IMAGE,
      receiptConfidence: 0.05,
      semanticSignals: ['NON_FINANCIAL_SCREENSHOT'],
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
        ReceiptMissingRequiredField.TRANSACTION_STATUS,
      ],
    };

    const emittedBeforeNon1 = emittedEvents.length;
    const nonRes1 = await reqJson<{
      attachment: ChatReceiptAttachment;
      assistantMessage?: { id: string; contentRedacted: string; senderType: string } | null;
      session: ChatSessionDTO;
      autoEscalated: boolean;
      handoverEvent: { eventType: string; toStatus: string } | null;
      handoverSummary: ChatHandoverSummaryCard | null;
    }>('POST', `/internal/chat/sessions/${sNon1}/attachments`, {
      body: {
        attachmentType: ChatAttachmentType.BANK_RECEIPT,
        orderCode: 'ORD-NON-RCP-1',
        minioBucket: 'atelier-private-tryon',
        minioObjectKey: `chat-receipts/${sNon1}/quiz-screenshot-1.png`,
        mimeType: 'image/png',
        byteSize: 28_400,
        phashHex: 'deadbeef00112233',
        exifSuspicious: false,
        exifFlags: [],
        ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
        ocrExtracted: { detectedAmountVnd: null, detectedOrderCode: null },
        receiptExtraction: nonReceiptExtraction,
        redactedBoxCount: 0,
        forensicsVerdict: ReceiptForensicsVerdict.NON_RECEIPT_IMAGE,
        guestSessionId: gNon1,
      },
      headers: { 'x-guest-session-id': gNon1 },
    });

    expect(nonRes1.status).toBe(201);
    const dNon1 = nonRes1.json.data!;
    expect(dNon1.autoEscalated).toBe(false);
    expect(dNon1.attachment.forensicsVerdict).toBe(
      ReceiptForensicsVerdict.NON_RECEIPT_IMAGE,
    );
    expect(dNon1.attachment.receiptExtraction).toEqual(nonReceiptExtraction);
    expect(dNon1.attachment.duplicateOfAttachmentId).toBeNull();
    expect(dNon1.session.status).toBe(ChatSessionStatus.ACTIVE);
    expect(dNon1.session.aiMuted).toBe(false);
    expect(dNon1.session.handoverLockedOneWay).toBe(false);
    expect(dNon1.handoverEvent).toBeNull();
    expect(dNon1.handoverSummary).toBeNull();
    expect(await redisCacheRef.isHandoverOneWayLocked(sNon1)).toBe(false);

    // Clear Vietnamese guidance explaining non-receipt and asking for invoice/receipt (BL-...) or transfer history
    expect(dNon1.assistantMessage?.senderType).toBe(ChatSenderType.AI_ASSISTANT);
    expect(dNon1.assistantMessage?.contentRedacted).toContain('không phải là ảnh hóa đơn');
    expect(dNon1.assistantMessage?.contentRedacted).toContain('BL-...');

    // Realtime: NEVER emit HANDOVER_REQUESTED, and notifyAdminQueue must be false on all MESSAGE events
    const non1Events = emittedEvents
      .slice(emittedBeforeNon1)
      .filter((e) => e.sessionId === sNon1);
    expect(
      non1Events.some((e) => e.event === CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED),
    ).toBe(false);
    expect(non1Events.length).toBeGreaterThanOrEqual(2);
    for (const ev of non1Events) {
      expect(ev.notifyAdminQueue).toBe(false);
    }

    // Persisted receiptExtraction is returned by getSessionDetail & getSessionAttachment
    const non1Detail = await app.chatSessionService.getSessionDetail(sNon1);
    expect(non1Detail.attachments).toHaveLength(1);
    expect(non1Detail.attachments[0].receiptExtraction).toEqual(nonReceiptExtraction);
    const non1AttMeta = await app.chatSessionService.getSessionAttachment(
      sNon1,
      dNon1.attachment.id,
    );
    expect(non1AttMeta.attachment.receiptExtraction).toEqual(nonReceiptExtraction);

    // 8B. Repeated NON_RECEIPT_IMAGE upload in a DIFFERENT session/order with IDENTICAL pHash
    //     MUST NOT trigger DUPLICATE_RECEIPT URGENT escalation!
    const gNon2 = `guest_non_receipt_2_${randomUUID().slice(0, 8)}`;
    const sNon2 = await createGuestSession(gNon2);
    const nonRes2 = await reqJson<{
      attachment: ChatReceiptAttachment;
      session: ChatSessionDTO;
      autoEscalated: boolean;
    }>('POST', `/internal/chat/sessions/${sNon2}/attachments`, {
      body: {
        attachmentType: ChatAttachmentType.BANK_RECEIPT,
        orderCode: 'ORD-NON-RCP-2',
        minioBucket: 'atelier-private-tryon',
        minioObjectKey: `chat-receipts/${sNon2}/quiz-screenshot-repeat.png`,
        mimeType: 'image/png',
        byteSize: 28_400,
        phashHex: 'deadbeef00112233', // identical pHash to sNon1!
        exifSuspicious: false,
        exifFlags: [],
        ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
        ocrExtracted: { detectedAmountVnd: null, detectedOrderCode: null },
        receiptExtraction: nonReceiptExtraction,
        redactedBoxCount: 0,
        forensicsVerdict: ReceiptForensicsVerdict.NON_RECEIPT_IMAGE,
        guestSessionId: gNon2,
      },
      headers: { 'x-guest-session-id': gNon2 },
    });
    expect(nonRes2.status).toBe(201);
    expect(nonRes2.json.data!.attachment.forensicsVerdict).toBe(
      ReceiptForensicsVerdict.NON_RECEIPT_IMAGE,
    );
    expect(nonRes2.json.data!.attachment.duplicateOfAttachmentId).toBeNull();
    expect(nonRes2.json.data!.autoEscalated).toBe(false);
    expect(nonRes2.json.data!.session.status).toBe(ChatSessionStatus.ACTIVE);
    expect(nonRes2.json.data!.session.handoverLockedOneWay).toBe(false);
    expect(await redisCacheRef.isHandoverOneWayLocked(sNon2)).toBe(false);

    // 8C. AMBIGUOUS_RECEIPT (cropped receipt missing AMOUNT & ORDER_OR_TX_REF) ->
    //     WAITING_EVIDENCE, NO escalation, NO Redis lock, Vietnamese guidance citing missing fields, NO pHash false alarm!
    const gAmb1 = `guest_ambiguous_1_${randomUUID().slice(0, 8)}`;
    const sAmb1 = await createGuestSession(gAmb1);
    const ambiguousExtraction: ReceiptSemanticExtraction = {
      isFinancialReceipt: false,
      documentClass: ReceiptDocumentClass.AMBIGUOUS_DOCUMENT,
      receiptConfidence: 0.36,
      semanticSignals: ['VN_BANK_BRAND', 'TX_SUCCESS_PHRASE'],
      extractedAmountVnd: null,
      amountRawText: null,
      currency: 'UNKNOWN',
      extractedOrderCode: null,
      transactionRef: null,
      bankOrWalletName: 'VietinBank iPay',
      receiverNameHint: null,
      receiverAccountLast4: '4321',
      transactionTimestampText: '18/12/2026 14:40',
      missingRequiredFields: [
        ReceiptMissingRequiredField.AMOUNT,
        ReceiptMissingRequiredField.ORDER_OR_TX_REF,
      ],
    };

    const emittedBeforeAmb = emittedEvents.length;
    const ambRes1 = await reqJson<{
      attachment: ChatReceiptAttachment;
      assistantMessage?: { id: string; contentRedacted: string; senderType: string } | null;
      session: ChatSessionDTO;
      autoEscalated: boolean;
      handoverEvent: { eventType: string; toStatus: string } | null;
      handoverSummary: ChatHandoverSummaryCard | null;
    }>('POST', `/internal/chat/sessions/${sAmb1}/attachments`, {
      body: {
        attachmentType: ChatAttachmentType.BANK_RECEIPT,
        orderCode: 'ORD-AMB-1',
        minioBucket: 'atelier-private-tryon',
        minioObjectKey: `chat-receipts/${sAmb1}/cropped-receipt.png`,
        mimeType: 'image/png',
        byteSize: 31_200,
        phashHex: 'deadbeef00112233', // even matching prior non-receipt pHash must NOT trigger DUPLICATE_RECEIPT
        exifSuspicious: false,
        exifFlags: [],
        ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
        ocrExtracted: { detectedAmountVnd: null, detectedOrderCode: null },
        receiptExtraction: ambiguousExtraction,
        redactedBoxCount: 1,
        forensicsVerdict: ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT,
        guestSessionId: gAmb1,
      },
      headers: { 'x-guest-session-id': gAmb1 },
    });

    expect(ambRes1.status).toBe(201);
    const dAmb1 = ambRes1.json.data!;
    expect(dAmb1.autoEscalated).toBe(false);
    expect(dAmb1.attachment.forensicsVerdict).toBe(
      ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT,
    );
    expect(dAmb1.attachment.receiptExtraction).toEqual(ambiguousExtraction);
    expect(dAmb1.attachment.duplicateOfAttachmentId).toBeNull();
    expect(dAmb1.session.status).toBe(ChatSessionStatus.ACTIVE);
    expect(dAmb1.session.aiMuted).toBe(false);
    expect(dAmb1.session.handoverLockedOneWay).toBe(false);
    expect(dAmb1.handoverEvent).toBeNull();
    expect(dAmb1.handoverSummary).toBeNull();
    expect(await redisCacheRef.isHandoverOneWayLocked(sAmb1)).toBe(false);

    // Vietnamese guidance cites missing fields and asks for clearer full-frame screenshot
    expect(dAmb1.assistantMessage?.senderType).toBe(ChatSenderType.AI_ASSISTANT);
    expect(dAmb1.assistantMessage?.contentRedacted).toContain('số tiền giao dịch');
    expect(dAmb1.assistantMessage?.contentRedacted).toContain('mã tham chiếu');
    expect(dAmb1.assistantMessage?.contentRedacted).toContain('toàn màn hình');

    const ambEvents = emittedEvents
      .slice(emittedBeforeAmb)
      .filter((e) => e.sessionId === sAmb1);
    expect(
      ambEvents.some((e) => e.event === CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED),
    ).toBe(false);
    for (const ev of ambEvents) {
      expect(ev.notifyAdminQueue).toBe(false);
    }

    // 8D. Subsequent valid CLEAN BANK_RECEIPT uploaded with same pHash as prior NON_RECEIPT_IMAGE
    //     MUST NOT falsely match the prior NON_RECEIPT_IMAGE row in SQL pHash lookup!
    const gCleanAfterNon = `guest_clean_after_non_${randomUUID().slice(0, 8)}`;
    const sCleanAfterNon = await createGuestSession(gCleanAfterNon);
    const cleanAfterNon = await reqJson<{
      attachment: ChatReceiptAttachment;
      session: ChatSessionDTO;
      autoEscalated: boolean;
    }>('POST', `/internal/chat/sessions/${sCleanAfterNon}/attachments`, {
      body: {
        attachmentType: ChatAttachmentType.BANK_RECEIPT,
        orderCode: 'ORD-CLEAN-AFTER-NON',
        minioBucket: 'atelier-private-tryon',
        minioObjectKey: `chat-receipts/${sCleanAfterNon}/clean-real.png`,
        mimeType: 'image/png',
        byteSize: 42_000,
        phashHex: 'deadbeef00112233', // matches sNon1/sNon2/sAmb1 which MUST be excluded from SQL pHash check!
        exifSuspicious: false,
        exifFlags: [],
        ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
        ocrExtracted: { detectedAmountVnd: null, detectedOrderCode: null },
        receiptExtraction: {
          isFinancialReceipt: true,
          documentClass: ReceiptDocumentClass.BANK_TRANSFER_RECEIPT,
          receiptConfidence: 0.95,
          semanticSignals: ['VN_BANK_BRAND', 'TX_SUCCESS_PHRASE', 'VND_AMOUNT'],
          extractedAmountVnd: 890_000,
          amountRawText: '890.000 VND',
          currency: 'VND',
          extractedOrderCode: 'ORD-CLEAN-AFTER-NON',
          transactionRef: 'FT26352998877',
          bankOrWalletName: 'Vietcombank',
          receiverNameHint: 'TRYVIBE ATELIER',
          receiverAccountLast4: '8877',
          transactionTimestampText: '18/12/2026 15:20',
          missingRequiredFields: [],
        },
        expectedAmountVnd: 890_000,
        erpContext: {
          orderCode: 'ORD-CLEAN-AFTER-NON',
          orderStatus: 'PROCESSING',
          paymentStatus: 'PAID',
          orderTotalVnd: 890_000,
          discrepancyVnd: 0,
        },
        guestSessionId: gCleanAfterNon,
      },
      headers: { 'x-guest-session-id': gCleanAfterNon },
    });
    expect(cleanAfterNon.status).toBe(201);
    expect(cleanAfterNon.json.data!.attachment.forensicsVerdict).toBe(
      ReceiptForensicsVerdict.CLEAN,
    );
    expect(cleanAfterNon.json.data!.attachment.duplicateOfAttachmentId).toBeNull();
    expect(cleanAfterNon.json.data!.attachment.ocrExtracted.detectedAmountVnd).toBe(890_000);
    expect(cleanAfterNon.json.data!.attachment.ocrExtracted.detectedTxRef).toBe('FT26352998877');
    expect(cleanAfterNon.json.data!.attachment.receiptExtraction?.receiverAccountLast4).toBe(
      '8877',
    );
    expect(cleanAfterNon.json.data!.autoEscalated).toBe(false);
    expect(cleanAfterNon.json.data!.session.status).toBe(ChatSessionStatus.ACTIVE);
  });

  // ===========================================================================
  // 9. Giai đoạn 2: Persistence of erpReceiptCrossCheck & abuseStrikeSnapshot,
  //    Queue-Protection Rules, /abuse-state Sync & VERIFIED_RECEIPT_MATCH Escalation
  // ===========================================================================
  it('persists erpReceiptCrossCheck & abuseStrikeSnapshot on attachments & sessions, enforces Stage-2 queue protection, supports /abuse-state sync, and escalates VERIFIED_RECEIPT_MATCH', async () => {
    const redisCacheRef = (
      app.chatSessionService as unknown as {
        redisCache: {
          isHandoverOneWayLocked: (id: string) => Promise<boolean>;
        };
      }
    ).redisCache;

    const validReceiptExtraction: ReceiptSemanticExtraction = {
      isFinancialReceipt: true,
      documentClass: ReceiptDocumentClass.BANK_TRANSFER_RECEIPT,
      receiptConfidence: 0.96,
      semanticSignals: ['VN_BANK_BRAND', 'TX_SUCCESS_PHRASE', 'VND_AMOUNT'],
      extractedAmountVnd: 1_450_000,
      amountRawText: '1,450,000 VND',
      currency: 'VND',
      extractedOrderCode: 'ORD-G2-8821',
      transactionRef: 'FT26352908821',
      bankOrWalletName: 'Vietcombank',
      receiverNameHint: 'TRYVIBE ATELIER',
      receiverAccountLast4: '8899',
      transactionTimestampText: '19/12/2026 00:55',
      missingRequiredFields: [],
    };

    // -------------------------------------------------------------------------
    // 9A. FORGED_OR_REUSED_RECEIPT (WRONG_RECEIVER / CROSS_ACCOUNT) ->
    //     persists erpReceiptCrossCheck & abuseStrikeSnapshot, NEVER escalates,
    //     NEVER sets Redis 1-way lock, notifyAdminQueue = false!
    // -------------------------------------------------------------------------
    const gForged = `guest_g2_forged_${randomUUID().slice(0, 8)}`;
    const sForged = await createGuestSession(gForged);
    const forgedCrossCheck: ErpReceiptCrossCheck = {
      matchedOrderCode: null,
      expectedOrderTotalVnd: null,
      extractedAmountVnd: 1_450_000,
      amountDeltaVnd: null,
      orderStatus: null,
      receiverVerified: false,
      matchStatus: ErpReceiptCrossCheckMatchStatus.WRONG_RECEIVER,
      reasonCode: 'RECEIPT_WRONG_MERCHANT_ACCOUNT',
      checkedAt: '2026-12-19T00:56:00.000Z',
    };
    const forgedAbuseSnapshot: AbuseStrikeSnapshot = {
      strikeCount: 2,
      restrictionLevel: AbuseRestrictionLevel.UPLOAD_COOLDOWN,
      cooldownUntil: '2026-12-19T01:11:00.000Z',
      reasonCode: 'RECEIPT_WRONG_MERCHANT_ACCOUNT',
      remainingUploadsBeforeCooldown: 0,
    };

    const emittedBeforeForged = emittedEvents.length;
    const forgedRes = await reqJson<{
      attachment: ChatReceiptAttachment;
      assistantMessage?: { contentRedacted: string; senderType: string } | null;
      session: ChatSessionDTO;
      autoEscalated: boolean;
      handoverEvent: { eventType: string; toStatus: string } | null;
      handoverSummary: ChatHandoverSummaryCard | null;
    }>('POST', `/internal/chat/sessions/${sForged}/attachments`, {
      body: {
        attachmentType: ChatAttachmentType.BANK_RECEIPT,
        orderCode: 'ORD-G2-FORGED-1',
        minioBucket: 'atelier-private-tryon',
        minioObjectKey: `chat-receipts/${sForged}/forged.png`,
        mimeType: 'image/png',
        byteSize: 44_000,
        phashHex: 'a1b2c3d4e5f60001',
        exifSuspicious: false,
        exifFlags: [],
        ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
        receiptExtraction: validReceiptExtraction,
        forensicsVerdict: ReceiptForensicsVerdict.FORGED_OR_REUSED_RECEIPT,
        erpReceiptCrossCheck: forgedCrossCheck,
        abuseStrikeSnapshot: forgedAbuseSnapshot,
        suppressAdminEscalation: true,
        stage2AbuseProtection: true,
        guestSessionId: gForged,
      },
      headers: { 'x-guest-session-id': gForged },
    });

    expect(forgedRes.status).toBe(201);
    const dForged = forgedRes.json.data!;
    expect(dForged.autoEscalated).toBe(false);
    expect(dForged.attachment.forensicsVerdict).toBe(
      ReceiptForensicsVerdict.FORGED_OR_REUSED_RECEIPT,
    );
    expect(dForged.attachment.erpReceiptCrossCheck).toEqual(forgedCrossCheck);
    expect(dForged.session.erpReceiptCrossCheck).toEqual(forgedCrossCheck);
    expect(dForged.session.abuseStrikeSnapshot).toEqual(forgedAbuseSnapshot);
    expect(dForged.session.status).toBe(ChatSessionStatus.ACTIVE);
    expect(dForged.session.aiMuted).toBe(false);
    expect(dForged.session.handoverLockedOneWay).toBe(false);
    expect(dForged.handoverSummary).toBeNull();
    expect(await redisCacheRef.isHandoverOneWayLocked(sForged)).toBe(false);
    expect(dForged.assistantMessage?.contentRedacted).toContain('tài khoản thụ hưởng');

    const forgedEvents = emittedEvents
      .slice(emittedBeforeForged)
      .filter((e) => e.sessionId === sForged);
    expect(
      forgedEvents.some((e) => e.event === CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED),
    ).toBe(false);
    expect(forgedEvents.length).toBeGreaterThanOrEqual(2);
    for (const ev of forgedEvents) {
      expect(ev.notifyAdminQueue).toBe(false);
    }

    // Round-trip persistence check via getSessionDetail()
    const forgedDetail = await app.chatSessionService.getSessionDetail(sForged);
    expect(forgedDetail.session.erpReceiptCrossCheck).toEqual(forgedCrossCheck);
    expect(forgedDetail.session.abuseStrikeSnapshot).toEqual(forgedAbuseSnapshot);
    expect(forgedDetail.attachments).toHaveLength(1);
    expect(forgedDetail.attachments[0].erpReceiptCrossCheck).toEqual(forgedCrossCheck);

    // -------------------------------------------------------------------------
    // 9B. ALREADY_PAID_IN_ERP -> stays ACTIVE, aiMuted = false, friendly
    //     Vietnamese confirmation, NEVER escalates, NO Redis lock!
    // -------------------------------------------------------------------------
    const gPaid = `guest_g2_already_paid_${randomUUID().slice(0, 8)}`;
    const sPaid = await createGuestSession(gPaid);
    const alreadyPaidCrossCheck: ErpReceiptCrossCheck = {
      matchedOrderCode: 'ORD-G2-PAID-01',
      expectedOrderTotalVnd: 1_450_000,
      extractedAmountVnd: 1_450_000,
      amountDeltaVnd: 0,
      orderStatus: 'CONFIRMED',
      receiverVerified: true,
      matchStatus: ErpReceiptCrossCheckMatchStatus.ALREADY_PAID_IN_ERP,
      reasonCode: 'ORDER_ALREADY_PAID_AND_ACTIVE',
      checkedAt: '2026-12-19T00:57:00.000Z',
    };

    const emittedBeforePaid = emittedEvents.length;
    const paidRes = await reqJson<{
      attachment: ChatReceiptAttachment;
      assistantMessage?: { contentRedacted: string; senderType: string } | null;
      session: ChatSessionDTO;
      autoEscalated: boolean;
      handoverEvent: unknown;
      handoverSummary: ChatHandoverSummaryCard | null;
    }>('POST', `/internal/chat/sessions/${sPaid}/attachments`, {
      body: {
        attachmentType: ChatAttachmentType.BANK_RECEIPT,
        orderCode: 'ORD-G2-PAID-01',
        minioBucket: 'atelier-private-tryon',
        minioObjectKey: `chat-receipts/${sPaid}/paid.png`,
        mimeType: 'image/png',
        byteSize: 41_000,
        phashHex: 'b2c3d4e5f6010002',
        exifSuspicious: false,
        exifFlags: [],
        ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
        receiptExtraction: {
          ...validReceiptExtraction,
          extractedOrderCode: 'ORD-G2-PAID-01',
        },
        forensicsVerdict: ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH,
        erpReceiptCrossCheck: alreadyPaidCrossCheck,
        abuseStrikeSnapshot: {
          strikeCount: 0,
          restrictionLevel: AbuseRestrictionLevel.NONE,
          cooldownUntil: null,
          reasonCode: null,
          remainingUploadsBeforeCooldown: 2,
        },
        suppressAdminEscalation: true,
        stage2AbuseProtection: true,
        guestSessionId: gPaid,
      },
      headers: { 'x-guest-session-id': gPaid },
    });

    expect(paidRes.status).toBe(201);
    const dPaid = paidRes.json.data!;
    expect(dPaid.autoEscalated).toBe(false);
    expect(dPaid.session.status).toBe(ChatSessionStatus.AUTO_RESOLVED);
    expect(dPaid.session.receiptVerificationOutcome).toBe(
      ReceiptVerificationOutcome.ALREADY_PAID_AUTO_RESOLVED,
    );
    expect(dPaid.session.aiMuted).toBe(false);
    expect(dPaid.session.handoverLockedOneWay).toBe(false);
    expect(
      (dPaid.handoverEvent as { eventType?: string } | null)?.eventType,
    ).toBe(ChatHandoverEventType.AUTO_RESOLVED_BY_AI);
    expect(dPaid.handoverSummary).toBeNull();
    expect(dPaid.session.erpReceiptCrossCheck).toEqual(alreadyPaidCrossCheck);
    expect(dPaid.assistantMessage?.senderType).toBe(ChatSenderType.AI_ASSISTANT);
    expect(dPaid.assistantMessage?.contentRedacted).toContain('đã được thanh toán thành công');
    expect(await redisCacheRef.isHandoverOneWayLocked(sPaid)).toBe(false);

    const paidEvents = emittedEvents
      .slice(emittedBeforePaid)
      .filter((e) => e.sessionId === sPaid);
    expect(
      paidEvents.some((e) => e.event === CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED),
    ).toBe(false);
    for (const ev of paidEvents) {
      expect(ev.notifyAdminQueue).toBe(false);
    }

    // -------------------------------------------------------------------------
    // 9C. AMOUNT_MISMATCH with suppressAdminEscalation: true ->
    //     stays WAITING_EVIDENCE, NEVER escalates, NO Redis lock, Zero-IDOR safe message!
    // -------------------------------------------------------------------------
    const gMismatch = `guest_g2_mismatch_${randomUUID().slice(0, 8)}`;
    const sMismatch = await createGuestSession(gMismatch);
    const mismatchCrossCheck: ErpReceiptCrossCheck = {
      matchedOrderCode: 'ORD-G2-MISMATCH-01',
      expectedOrderTotalVnd: 1_450_000,
      extractedAmountVnd: 1_400_000,
      amountDeltaVnd: -50_000,
      orderStatus: 'AWAITING_PAYMENT',
      receiverVerified: true,
      matchStatus: ErpReceiptCrossCheckMatchStatus.AMOUNT_DISCREPANCY,
      reasonCode: 'AMOUNT_OUTSIDE_TOLERANCE',
      checkedAt: '2026-12-19T00:58:00.000Z',
    };

    const emittedBeforeMismatch = emittedEvents.length;
    const mismatchRes = await reqJson<{
      attachment: ChatReceiptAttachment;
      assistantMessage?: { contentRedacted: string; senderType: string } | null;
      session: ChatSessionDTO;
      autoEscalated: boolean;
      handoverEvent: { eventType: string; toStatus: string } | null;
      handoverSummary: ChatHandoverSummaryCard | null;
    }>('POST', `/internal/chat/sessions/${sMismatch}/attachments`, {
      body: {
        attachmentType: ChatAttachmentType.BANK_RECEIPT,
        orderCode: 'ORD-G2-MISMATCH-01',
        minioBucket: 'atelier-private-tryon',
        minioObjectKey: `chat-receipts/${sMismatch}/mismatch.png`,
        mimeType: 'image/png',
        byteSize: 40_500,
        phashHex: 'c3d4e5f601020003',
        exifSuspicious: false,
        exifFlags: [],
        ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
        receiptExtraction: {
          ...validReceiptExtraction,
          extractedAmountVnd: 1_400_000,
          extractedOrderCode: 'ORD-G2-MISMATCH-01',
        },
        expectedAmountVnd: 1_450_000,
        forensicsVerdict: ReceiptForensicsVerdict.AMOUNT_MISMATCH,
        erpReceiptCrossCheck: mismatchCrossCheck,
        suppressAdminEscalation: true,
        stage2AbuseProtection: true,
        guestSessionId: gMismatch,
      },
      headers: { 'x-guest-session-id': gMismatch },
    });

    expect(mismatchRes.status).toBe(201);
    const dMismatch = mismatchRes.json.data!;
    expect(dMismatch.autoEscalated).toBe(false);
    expect(dMismatch.attachment.forensicsVerdict).toBe(
      ReceiptForensicsVerdict.AMOUNT_MISMATCH,
    );
    expect(dMismatch.attachment.amountDiscrepancyVnd).toBe(-50_000);
    expect(dMismatch.session.status).toBe(ChatSessionStatus.ACTIVE);
    expect(dMismatch.session.aiMuted).toBe(false);
    expect(dMismatch.session.handoverLockedOneWay).toBe(false);
    expect(dMismatch.handoverEvent).toBeNull();
    expect(dMismatch.handoverSummary).toBeNull();
    expect(dMismatch.assistantMessage?.contentRedacted).toContain('chưa khớp');
    expect(dMismatch.assistantMessage?.contentRedacted).toContain('lượt xác minh 1/3');
    expect(await redisCacheRef.isHandoverOneWayLocked(sMismatch)).toBe(false);

    const mismatchEvents = emittedEvents
      .slice(emittedBeforeMismatch)
      .filter((e) => e.sessionId === sMismatch);
    expect(
      mismatchEvents.some((e) => e.event === CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED),
    ).toBe(false);
    for (const ev of mismatchEvents) {
      expect(ev.notifyAdminQueue).toBe(false);
    }

    // -------------------------------------------------------------------------
    // 9D. VERIFIED_RECEIPT_MATCH (EXACT_MATCH on CANCELLED order, !suppressAdminEscalation) ->
    //     escalates to ESCALATED_TO_HUMAN with 1-way DB + Redis lock & notifyAdminQueue = true!
    // -------------------------------------------------------------------------
    const gVerified = `guest_g2_verified_${randomUUID().slice(0, 8)}`;
    const sVerified = await createGuestSession(gVerified);
    const exactMatchCrossCheck: ErpReceiptCrossCheck = {
      matchedOrderCode: 'ORD-G2-8821',
      expectedOrderTotalVnd: 1_450_000,
      extractedAmountVnd: 1_450_000,
      amountDeltaVnd: 0,
      orderStatus: 'CANCELLED',
      receiverVerified: true,
      matchStatus: ErpReceiptCrossCheckMatchStatus.EXACT_MATCH,
      reasonCode: 'VERIFIED_EXACT_MATCH_ACTIONABLE',
      checkedAt: '2026-12-19T00:59:00.000Z',
    };
    const cleanAbuseSnapshot: AbuseStrikeSnapshot = {
      strikeCount: 0,
      restrictionLevel: AbuseRestrictionLevel.NONE,
      cooldownUntil: null,
      reasonCode: null,
      remainingUploadsBeforeCooldown: 2,
    };

    const emittedBeforeVerified = emittedEvents.length;
    const verifiedRes = await reqJson<{
      attachment: ChatReceiptAttachment;
      session: ChatSessionDTO;
      autoEscalated: boolean;
      handoverEvent: { eventType: string; toStatus: string } | null;
      handoverSummary: ChatHandoverSummaryCard | null;
    }>('POST', `/internal/chat/sessions/${sVerified}/attachments`, {
      body: {
        attachmentType: ChatAttachmentType.BANK_RECEIPT,
        orderCode: 'ORD-G2-8821',
        minioBucket: 'atelier-private-tryon',
        minioObjectKey: `chat-receipts/${sVerified}/verified-exact.png`,
        mimeType: 'image/png',
        byteSize: 48_000,
        phashHex: 'f0e1d2c3b4a59687',
        exifSuspicious: false,
        exifFlags: [],
        ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
        receiptExtraction: validReceiptExtraction,
        expectedAmountVnd: 1_450_000,
        orderStatus: 'CANCELLED',
        paymentStatus: 'UNPAID',
        orderTotalVnd: 1_450_000,
        forensicsVerdict: ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH,
        erpReceiptCrossCheck: exactMatchCrossCheck,
        abuseStrikeSnapshot: cleanAbuseSnapshot,
        suppressAdminEscalation: false,
        stage2AbuseProtection: true,
        guestSessionId: gVerified,
      },
      headers: { 'x-guest-session-id': gVerified },
    });

    expect(verifiedRes.status).toBe(201);
    const dVerified = verifiedRes.json.data!;
    // Smart Handover: receipt upload stays ACTIVE with full ERP cross-check persisted; explicit handover triggers queue!
    expect(dVerified.autoEscalated).toBe(false);
    expect(dVerified.attachment.forensicsVerdict).toBe(
      ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH,
    );
    expect(dVerified.attachment.erpReceiptCrossCheck).toEqual(exactMatchCrossCheck);
    expect(dVerified.session.status).toBe(ChatSessionStatus.ACTIVE);
    expect(dVerified.session.aiMuted).toBe(false);
    expect(dVerified.session.handoverLockedOneWay).toBe(false);
    expect(dVerified.session.erpReceiptCrossCheck).toEqual(exactMatchCrossCheck);
    expect(dVerified.session.abuseStrikeSnapshot).toEqual(cleanAbuseSnapshot);
    expect(await redisCacheRef.isHandoverOneWayLocked(sVerified)).toBe(false);

    const verifiedUploadEvents = emittedEvents
      .slice(emittedBeforeVerified)
      .filter((e) => e.sessionId === sVerified);
    expect(
      verifiedUploadEvents.some((e) => e.event === CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED),
    ).toBe(false);

    // Customer requests specialist handover -> escalates with EXACT_MATCH in StickySummary & notifyAdminQueue=true
    const emittedBeforeVerifiedHandover = emittedEvents.length;
    const verifiedHandover = await reqJson<{
      session: ChatSessionDTO;
      handoverSummary: ChatHandoverSummaryCard | null;
    }>('POST', `/internal/chatbot/storefront/sessions/${sVerified}/handover`, {
      body: {
        guestSessionId: gVerified,
        reason: 'Nhờ chuyên viên kiểm tra thanh toán khớp đơn ORD-G2-8821',
      },
      headers: { 'x-guest-session-id': gVerified },
    });
    expect(verifiedHandover.status).toBe(200);
    expect(verifiedHandover.json.data!.session.status).toBe(
      ChatSessionStatus.ESCALATED_TO_HUMAN,
    );
    expect(verifiedHandover.json.data!.session.aiMuted).toBe(false);
    expect(verifiedHandover.json.data!.session.customerCanResumeAi).toBe(true);
    expect(
      verifiedHandover.json.data!.handoverSummary?.keyFacts.some((f) =>
        f.includes('EXACT_MATCH'),
      ),
    ).toBe(true);

    const verifiedEvents = emittedEvents
      .slice(emittedBeforeVerifiedHandover)
      .filter((e) => e.sessionId === sVerified);
    const handoverEv = verifiedEvents.find(
      (e) => e.event === CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED,
    );
    expect(handoverEv).toBeDefined();
    expect(handoverEv!.notifyAdminQueue).toBe(true);

    // -------------------------------------------------------------------------
    // 9E. Stage-2 post-upload pHash DUPLICATE_RECEIPT (stage2AbuseProtection: true) ->
    //     MCP discovers pHash match against sVerified (Hamming = 1 <= 6),
    //     converts verdict to DUPLICATE_RECEIPT, NEVER escalates, NO Redis lock,
    //     and BFF follow-up POST /internal/chat/sessions/:id/abuse-state persists strikes!
    // -------------------------------------------------------------------------
    const gDupStage2 = `guest_g2_phash_dup_${randomUUID().slice(0, 8)}`;
    const sDupStage2 = await createGuestSession(gDupStage2);

    const emittedBeforeDup = emittedEvents.length;
    const dupStage2Res = await reqJson<{
      attachment: ChatReceiptAttachment;
      assistantMessage?: { contentRedacted: string; senderType: string } | null;
      session: ChatSessionDTO;
      autoEscalated: boolean;
      handoverSummary: ChatHandoverSummaryCard | null;
    }>('POST', `/internal/chat/sessions/${sDupStage2}/attachments`, {
      body: {
        attachmentType: ChatAttachmentType.BANK_RECEIPT,
        orderCode: 'ORD-G2-9999',
        minioBucket: 'atelier-private-tryon',
        minioObjectKey: `chat-receipts/${sDupStage2}/reused-phash.png`,
        mimeType: 'image/png',
        byteSize: 47_900,
        phashHex: 'f0e1d2c3b4a59686', // 1-bit Hamming diff from sVerified!
        exifSuspicious: false,
        exifFlags: [],
        ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
        receiptExtraction: {
          ...validReceiptExtraction,
          extractedOrderCode: 'ORD-G2-9999',
        },
        expectedAmountVnd: 1_450_000,
        forensicsVerdict: ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH,
        erpReceiptCrossCheck: {
          ...exactMatchCrossCheck,
          matchedOrderCode: 'ORD-G2-9999',
        },
        suppressAdminEscalation: false,
        stage2AbuseProtection: true,
        guestSessionId: gDupStage2,
      },
      headers: { 'x-guest-session-id': gDupStage2 },
    });

    expect(dupStage2Res.status).toBe(201);
    const dDup = dupStage2Res.json.data!;
    expect(dDup.attachment.forensicsVerdict).toBe(
      ReceiptForensicsVerdict.DUPLICATE_RECEIPT,
    );
    expect(dDup.attachment.phashHammingDistance).toBe(1);
    expect(dDup.attachment.duplicateOfOrderCode).toBe('ORD-G2-8821');
    expect(dDup.autoEscalated).toBe(false);
    expect(dDup.session.status).toBe(ChatSessionStatus.ACTIVE);
    expect(dDup.session.aiMuted).toBe(false);
    expect(dDup.session.handoverLockedOneWay).toBe(false);
    expect(dDup.handoverSummary).toBeNull();
    expect(await redisCacheRef.isHandoverOneWayLocked(sDupStage2)).toBe(false);

    const dupEvents = emittedEvents
      .slice(emittedBeforeDup)
      .filter((e) => e.sessionId === sDupStage2);
    expect(
      dupEvents.some((e) => e.event === CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED),
    ).toBe(false);
    for (const ev of dupEvents) {
      expect(ev.notifyAdminQueue).toBe(false);
    }

    // BFF syncs +2 fraud strike to MCP via POST /v1/chatbot/sessions/:id/abuse-state alias
    const postDupStrike: AbuseStrikeSnapshot = {
      strikeCount: 2,
      restrictionLevel: AbuseRestrictionLevel.UPLOAD_COOLDOWN,
      cooldownUntil: '2026-12-19T01:30:00.000Z',
      reasonCode: 'PHASH_DUPLICATE_RECEIPT',
      remainingUploadsBeforeCooldown: 0,
    };
    const abuseSyncCooldown = await reqJson<{
      session: ChatSessionDTO;
      abuseStrikeSnapshot: AbuseStrikeSnapshot;
      closedAsAbuse: boolean;
    }>('POST', `/v1/chatbot/sessions/${sDupStage2}/abuse-state`, {
      body: {
        abuseStrikeSnapshot: postDupStrike,
        closeSessionAsAbuse: false,
        reason: 'Phát hiện pHash trùng lặp hậu kiểm.',
      },
    });
    expect(abuseSyncCooldown.status).toBe(200);
    expect(abuseSyncCooldown.json.data!.closedAsAbuse).toBe(false);
    expect(abuseSyncCooldown.json.data!.session.abuseStrikeSnapshot).toEqual(
      postDupStrike,
    );
    expect(abuseSyncCooldown.json.data!.session.status).toBe(
      ChatSessionStatus.ACTIVE,
    );

    // Upgrade via POST /internal/chatbot/sessions/:id/abuse-state to SESSION_LOCKED -> FLAGGED_ABUSE
    const escalatedLockStrike: AbuseStrikeSnapshot = {
      strikeCount: 4,
      restrictionLevel: AbuseRestrictionLevel.SESSION_LOCKED,
      cooldownUntil: '2026-12-20T01:00:00.000Z',
      reasonCode: 'REPEATED_FRAUD_PHASH_DUPLICATE',
      remainingUploadsBeforeCooldown: 0,
    };
    const emittedBeforeAbuseSyncLock = emittedEvents.length;
    const abuseSyncLock = await reqJson<{
      session: ChatSessionDTO;
      closedAsAbuse: boolean;
      handoverEvent: { eventType: string; toStatus: string } | null;
      systemMessage: { contentRedacted: string } | null;
    }>('POST', `/internal/chatbot/sessions/${sDupStage2}/abuse-state`, {
      body: {
        abuseStrikeSnapshot: escalatedLockStrike,
        reason: 'Khóa phiên do tái phạm gian lận biên lai.',
      },
    });
    expect(abuseSyncLock.status).toBe(200);
    expect(abuseSyncLock.json.data!.closedAsAbuse).toBe(true);
    expect(abuseSyncLock.json.data!.session.status).toBe(
      ChatSessionStatus.FLAGGED_ABUSE,
    );
    expect(abuseSyncLock.json.data!.session.aiMuted).toBe(true);
    expect(abuseSyncLock.json.data!.session.handoverLockedOneWay).toBe(false);
    expect(abuseSyncLock.json.data!.session.abuseStrikeSnapshot).toEqual(
      escalatedLockStrike,
    );
    expect(await redisCacheRef.isHandoverOneWayLocked(sDupStage2)).toBe(false);
    for (const ev of emittedEvents
      .slice(emittedBeforeAbuseSyncLock)
      .filter((e) => e.sessionId === sDupStage2)) {
      expect(ev.notifyAdminQueue).toBe(false);
    }

    // -------------------------------------------------------------------------
    // 9F. SESSION_LOCKED directly on attachment upload (closeSessionAsAbuse: true) ->
    //     marks session FLAGGED_ABUSE with notifyAdminQueue = false,
    //     handoverLockedOneWay = false, aiMuted = true, NO Redis lock!
    // -------------------------------------------------------------------------
    const gLocked = `guest_g2_locked_${randomUUID().slice(0, 8)}`;
    const sLocked = await createGuestSession(gLocked);
    const sessionLockedSnapshot: AbuseStrikeSnapshot = {
      strikeCount: 3,
      restrictionLevel: AbuseRestrictionLevel.SESSION_LOCKED,
      cooldownUntil: '2026-12-19T02:00:00.000Z',
      reasonCode: 'REPEATED_NON_RECEIPT_SPAM',
      remainingUploadsBeforeCooldown: 0,
    };

    const emittedBeforeLocked = emittedEvents.length;
    const lockedRes = await reqJson<{
      attachment: ChatReceiptAttachment;
      assistantMessage?: { contentRedacted: string; senderType: string } | null;
      session: ChatSessionDTO;
      autoEscalated: boolean;
      handoverEvent: { eventType: string; toStatus: string } | null;
      handoverSummary: ChatHandoverSummaryCard | null;
    }>('POST', `/internal/chat/sessions/${sLocked}/attachments`, {
      body: {
        attachmentType: ChatAttachmentType.BANK_RECEIPT,
        orderCode: 'ORD-G2-LOCKED-1',
        minioBucket: 'atelier-private-tryon',
        minioObjectKey: `chat-receipts/${sLocked}/spam-3.png`,
        mimeType: 'image/png',
        byteSize: 21_000,
        phashHex: '1122334455667788',
        exifSuspicious: false,
        exifFlags: [],
        ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
        forensicsVerdict: ReceiptForensicsVerdict.NON_RECEIPT_IMAGE,
        erpReceiptCrossCheck: {
          matchedOrderCode: null,
          expectedOrderTotalVnd: null,
          extractedAmountVnd: null,
          amountDeltaVnd: null,
          orderStatus: null,
          receiverVerified: null,
          matchStatus: ErpReceiptCrossCheckMatchStatus.NOT_APPLICABLE,
          reasonCode: 'NON_RECEIPT_IMAGE',
          checkedAt: '2026-12-19T01:00:00.000Z',
        },
        abuseStrikeSnapshot: sessionLockedSnapshot,
        suppressAdminEscalation: true,
        closeSessionAsAbuse: true,
        stage2AbuseProtection: true,
        guestSessionId: gLocked,
      },
      headers: { 'x-guest-session-id': gLocked },
    });

    expect(lockedRes.status).toBe(201);
    const dLocked = lockedRes.json.data!;
    expect(dLocked.autoEscalated).toBe(false);
    expect(dLocked.session.status).toBe(ChatSessionStatus.FLAGGED_ABUSE);
    expect(dLocked.session.aiMuted).toBe(true);
    expect(dLocked.session.handoverLockedOneWay).toBe(false);
    expect(dLocked.session.abuseStrikeSnapshot).toEqual(sessionLockedSnapshot);
    expect(dLocked.handoverEvent?.eventType).toBe(
      ChatHandoverEventType.ABUSE_SESSION_LOCKED,
    );
    expect(dLocked.handoverEvent?.toStatus).toBe(ChatSessionStatus.FLAGGED_ABUSE);
    expect(dLocked.handoverSummary).toBeNull();
    expect(dLocked.assistantMessage?.contentRedacted).toContain('tạm thời bị giới hạn');
    expect(await redisCacheRef.isHandoverOneWayLocked(sLocked)).toBe(false);

    const lockedEvents = emittedEvents
      .slice(emittedBeforeLocked)
      .filter((e) => e.sessionId === sLocked);
    expect(
      lockedEvents.some((e) => e.event === CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED),
    ).toBe(false);
    for (const ev of lockedEvents) {
      expect(ev.notifyAdminQueue).toBe(false);
    }

    const lockedDetail = await app.chatSessionService.getSessionDetail(sLocked);
    expect(lockedDetail.session.status).toBe(ChatSessionStatus.FLAGGED_ABUSE);
    expect(lockedDetail.session.abuseStrikeSnapshot).toEqual(sessionLockedSnapshot);
    expect(lockedDetail.session.erpReceiptCrossCheck?.matchStatus).toBe(
      ErpReceiptCrossCheckMatchStatus.NOT_APPLICABLE,
    );
  });
});
