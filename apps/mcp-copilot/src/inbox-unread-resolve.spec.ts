import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AdminChatbotInboxTab,
  CHAT_SOCKET_EVENTS,
  ChatAttachmentType,
  ChatChannel,
  ChatProofViewLevel,
  ChatResolvedByRole,
  ChatSessionStatus,
  ReceiptOcrMode,
  Role,
  type AdminChatbotTabCounts,
  type ChatSessionDTO,
  type ChatSessionDetailDTO,
  type InternalChatRealtimeEvent,
} from '@atelier/contracts';
import { loadConfig } from './config.js';
import { loadChatbotSchemaSql } from './db/schema-loader.js';
import { createMcpCopilotServer, type McpCopilotApp } from './server.js';

type CapturedRealtimeEvent = InternalChatRealtimeEvent & {
  broadcastToSessionRoom?: boolean;
};

describe('Stage 2 (DoD 1, DoD 2, DoD 3) — CSKH Completed Tab, Instant Resolve & Unread Message Badges', () => {
  const testDataDir = resolve(
    process.cwd(),
    '../../.project-data/tmp',
    `inbox-unread-resolve-spec-${randomUUID().slice(0, 8)}`,
  );
  const internalSecret = 'inbox-unread-resolve-test-secret';
  const piiSecret = 'inbox-unread-resolve-kek-secret';
  const emittedEvents: CapturedRealtimeEvent[] = [];

  let app: McpCopilotApp;
  let baseUrl: string;

  async function reqJson<T>(
    method: 'GET' | 'POST',
    path: string,
    opts?: { body?: unknown; headers?: Record<string, string> },
  ): Promise<{
    status: number;
    json: { success: boolean; data?: T; error?: { code: string; message: string } };
  }> {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'x-internal-secret': internalSecret,
        ...(opts?.headers ?? {}),
      },
      ...(opts?.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    const json = (await res.json()) as {
      success: boolean;
      data?: T;
      error?: { code: string; message: string };
    };
    return { status: res.status, json };
  }

  async function createStorefrontGuestSession(guestId: string, title?: string): Promise<string> {
    const res = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      '/internal/chatbot/storefront/sessions',
      {
        body: { guestSessionId: guestId, ...(title ? { title } : {}) },
        headers: { 'x-guest-session-id': guestId },
      },
    );
    expect(res.status).toBe(201);
    return res.json.data!.session.id;
  }

  const staffHeaders = (agentId = 'usr-staff-01') => ({
    'x-actor-id': agentId,
    'x-actor-roles': Role.ORDER_STAFF,
    'x-user-name': 'Tran Thu Ha',
  });

  const adminHeaders = (adminId = 'usr-super-admin-01') => ({
    'x-actor-id': adminId,
    'x-actor-roles': Role.SUPER_ADMIN,
    'x-user-name': 'Admin TryVibe',
  });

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
        ragDbName: 'rag_vector_db_inbox_unread',
        ollamaOfflineMode: true,
        internalServiceSecret: internalSecret,
        piiEncryptionSecret: piiSecret,
        piiRetentionIntervalMs: 0,
      },
      {
        disableHttpRealtimeCallback: true,
        lifecycleSweepIntervalMs: 0,
        onRealtimeEvent: (ev) => {
          emittedEvents.push(ev as CapturedRealtimeEvent);
        },
      },
    );

    await app.ragService.initPersistence();
    await app.ragService.ensureCorpusSeeded();

    // Idempotent DDL check #1: run full schema.sql a SECOND time on PGlite (matches pnpm verify:db)
    const db = await app.ragService.getRagDbClient();
    await db.exec(loadChatbotSchemaSql());

    await new Promise<void>((resolveListen) => {
      app.server.listen(0, '127.0.0.1', () => resolveListen());
    });
    const addr = app.server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  }, 90_000);

  afterAll(async () => {
    await app?.close();
    try {
      rmSync(testDataDir, { recursive: true, force: true });
    } catch {
      // Non-fatal Windows file lock cleanup
    }
  });

  beforeEach(() => {
    emittedEvents.length = 0;
  });

  it('runs schema.sql idempotently twice on PGlite, heals columns & backfills stale pending flags on legacy RESOLVED sessions', async () => {
    const db = await app.ragService.getRagDbClient();
    const guestId = `guest_backfill_${randomUUID().slice(0, 8)}`;
    const sessionId = await createStorefrontGuestSession(guestId, 'Legacy resolved backfill');

    // Simulate legacy pre-upgrade RESOLVED session with dirty unread/awaiting/pending reconciliation flag
    await db.query(
      `UPDATE chat_sessions
       SET status = 'RESOLVED',
           closed_at = NOW() - INTERVAL '10 minutes',
           resolved_at = NULL,
           resolved_by_role = NULL,
           unread_staff_count = 4,
           awaiting_staff_reply = TRUE,
           receipt_verification_outcome = 'MANUAL_RECONCILIATION_REQUIRED',
           handover_summary_jsonb = '{"issueCategory":"PAYMENT_DISPUTE","riskLevel":"HIGH"}'::jsonb
       WHERE id = $1`,
      [sessionId],
    );

    // Run full schema.sql TWICE to verify 100% idempotency + backfill
    await db.exec(loadChatbotSchemaSql());
    await db.exec(loadChatbotSchemaSql());

    const rowRes = await db.query<{
      unread_staff_count: number;
      awaiting_staff_reply: boolean;
      resolved_at: string | null;
      resolved_by_role: string | null;
      receipt_verification_outcome: string | null;
      handover_summary_jsonb: Record<string, unknown> | null;
    }>(
      `SELECT unread_staff_count, awaiting_staff_reply, resolved_at, resolved_by_role,
              receipt_verification_outcome, handover_summary_jsonb
       FROM chat_sessions WHERE id = $1`,
      [sessionId],
    );
    const row = rowRes.rows[0];
    expect(Number(row.unread_staff_count)).toBe(0);
    expect(Boolean(row.awaiting_staff_reply)).toBe(false);
    expect(row.resolved_at).toBeTruthy();
    expect(row.resolved_by_role).toBe(ChatResolvedByRole.ORDER_STAFF);
    expect(row.receipt_verification_outcome).toBeNull();
    expect(
      (row.handover_summary_jsonb?.resolvedArchivedFlags as Record<string, unknown>)
        ?.receiptVerificationOutcome,
    ).toBe('MANUAL_RECONCILIATION_REQUIRED');

    // Verify self-heal routine passes cleanly
    const healResult = await app.ragService.verifyAndHealChatbotTables();
    expect(healResult.healthy).toBe(true);
  });

  it('DoD 1: resolve clears pending flags & unread=0, moves session to COMPLETED, removes from NEEDS_ACTION/MINE, and keeps ALL 2-tier sort', async () => {
    const db = await app.ragService.getRagDbClient();
    const staffId = `staff_dod1_${randomUUID().slice(0, 6)}`;
    const adminId = `admin_dod1_${randomUUID().slice(0, 6)}`;

    // Create 3 Storefront sessions:
    // sResolveByStaff: AGENT_HANDLING + pending MANUAL_RECONCILIATION_REQUIRED + unread=3
    // sResolveByAdmin: ESCALATED_TO_HUMAN + pending AMOUNT_DISCREPANCY_REVIEW + unread=2
    // sStillOpen: ESCALATED_TO_HUMAN + unread=1 (stays open to verify 2-tier ALL sort)
    // sWaitingImg: WAITING_EVIDENCE
    const sResolveByStaff = await createStorefrontGuestSession(
      `g_dod1_a_${randomUUID().slice(0, 6)}`,
      'Đối soát tay staff resolve',
    );
    const sResolveByAdmin = await createStorefrontGuestSession(
      `g_dod1_b_${randomUUID().slice(0, 6)}`,
      'Chênh lệch tiền admin resolve',
    );
    const sStillOpen = await createStorefrontGuestSession(
      `g_dod1_c_${randomUUID().slice(0, 6)}`,
      'Phiên mở cần xử lý',
    );
    const sWaitingImg = await createStorefrontGuestSession(
      `g_dod1_d_${randomUUID().slice(0, 6)}`,
      'Phiên đang chờ ảnh',
    );

    await db.query(
      `UPDATE chat_sessions
       SET status = 'AGENT_HANDLING',
           assigned_agent_id = $2,
           assigned_agent_name = 'Trần Thu Hà',
           unread_staff_count = 3,
           awaiting_staff_reply = TRUE,
           last_customer_message_at = NOW(),
           receipt_verification_outcome = 'MANUAL_RECONCILIATION_REQUIRED',
           handover_summary_jsonb = '{"issueCategory":"PAYMENT_DISPUTE","riskLevel":"HIGH","receiptVerificationSummary":{"outcome":"MANUAL_VERIFY_NEEDED"}}'::jsonb
       WHERE id = $1`,
      [sResolveByStaff, staffId],
    );
    await db.query(
      `UPDATE chat_sessions
       SET status = 'ESCALATED_TO_HUMAN',
           unread_staff_count = 2,
           awaiting_staff_reply = TRUE,
           last_customer_message_at = NOW() - INTERVAL '1 minute',
           receipt_verification_outcome = 'AMOUNT_DISCREPANCY_REVIEW'
       WHERE id = $1`,
      [sResolveByAdmin],
    );
    await db.query(
      `UPDATE chat_sessions
       SET status = 'ESCALATED_TO_HUMAN',
           unread_staff_count = 1,
           awaiting_staff_reply = TRUE,
           last_customer_message_at = NOW() - INTERVAL '2 minutes'
       WHERE id = $1`,
      [sStillOpen],
    );
    await db.query(
      `UPDATE chat_sessions SET status = 'WAITING_EVIDENCE' WHERE id = $1`,
      [sWaitingImg],
    );

    // Before resolve: sResolveByStaff appears in NEEDS_ACTION & MINE with hasPendingManualReconciliation=true
    const beforeNeeds = await reqJson<{
      sessions: ChatSessionDTO[];
      tabCounts: AdminChatbotTabCounts;
    }>(
      'GET',
      `/internal/chatbot/admin/sessions?tab=${AdminChatbotInboxTab.NEEDS_ACTION}&actorId=${staffId}`,
      { headers: staffHeaders(staffId) },
    );
    expect(beforeNeeds.status).toBe(200);
    const beforeStaffCard = beforeNeeds.json.data!.sessions.find(
      (s) => s.id === sResolveByStaff,
    );
    expect(beforeStaffCard).toBeDefined();
    expect(beforeStaffCard!.unreadStaffCount).toBe(3);
    expect(beforeStaffCard!.awaitingStaffReply).toBe(true);
    expect(beforeStaffCard!.hasPendingManualReconciliation).toBe(true);
    expect(beforeNeeds.json.data!.tabCounts.mineCount).toBeGreaterThanOrEqual(1);
    expect(beforeNeeds.json.data!.tabCounts.waitingImageCount).toBeGreaterThanOrEqual(1);
    expect(beforeNeeds.json.data!.tabCounts.totalUnreadMessages).toBeGreaterThanOrEqual(6);

    const beforeMine = await reqJson<{ sessions: ChatSessionDTO[] }>(
      'GET',
      `/internal/chatbot/admin/sessions?tab=${AdminChatbotInboxTab.MINE}&actorId=${staffId}`,
      { headers: staffHeaders(staffId) },
    );
    expect(beforeMine.json.data!.sessions.some((s) => s.id === sResolveByStaff)).toBe(true);

    // Resolve #1 as ORDER_STAFF via /resolve
    emittedEvents.length = 0;
    const staffResolveRes = await reqJson<{
      session: ChatSessionDTO;
      tabCounts: AdminChatbotTabCounts;
      resolvedAt: string | null;
      resolvedByUserId: string | null;
      resolvedByRole: ChatResolvedByRole;
    }>('POST', `/internal/chatbot/admin/sessions/${sResolveByStaff}/resolve`, {
      body: { reason: 'CSKH đã đối soát xong giao dịch và báo khách.' },
      headers: staffHeaders(staffId),
    });
    expect(staffResolveRes.status).toBe(200);
    const resolvedStaffSession = staffResolveRes.json.data!.session;
    expect(resolvedStaffSession.status).toBe(ChatSessionStatus.RESOLVED);
    expect(resolvedStaffSession.unreadStaffCount).toBe(0);
    expect(resolvedStaffSession.awaitingStaffReply).toBe(false);
    expect(resolvedStaffSession.hasPendingManualReconciliation).toBe(false);
    expect(resolvedStaffSession.receiptVerificationOutcome).toBeNull();
    expect(resolvedStaffSession.resolvedByUserId).toBe(staffId);
    expect(resolvedStaffSession.resolvedByRole).toBe(ChatResolvedByRole.ORDER_STAFF);
    expect(resolvedStaffSession.resolvedAt).toBeTruthy();

    // Verify audit archive persisted in handover_summary_jsonb while column cleared
    const dbCheck = await db.query<{
      receipt_verification_outcome: string | null;
      handover_summary_jsonb: Record<string, unknown> | null;
    }>(
      `SELECT receipt_verification_outcome, handover_summary_jsonb FROM chat_sessions WHERE id = $1`,
      [sResolveByStaff],
    );
    expect(dbCheck.rows[0].receipt_verification_outcome).toBeNull();
    expect(
      (
        dbCheck.rows[0].handover_summary_jsonb?.resolvedArchivedFlags as Record<
          string,
          unknown
        >
      )?.receiptVerificationOutcome,
    ).toBe('MANUAL_RECONCILIATION_REQUIRED');

    // Verify realtime emitted BOTH SESSION_CLOSED and admin-only SESSION_RESOLVED (broadcastToSessionRoom=false)
    const closedEvt = emittedEvents.find(
      (e) =>
        e.sessionId === sResolveByStaff &&
        e.event === CHAT_SOCKET_EVENTS.SESSION_CLOSED,
    );
    const resolvedEvt = emittedEvents.find(
      (e) =>
        e.sessionId === sResolveByStaff &&
        e.event === CHAT_SOCKET_EVENTS.SESSION_RESOLVED,
    );
    expect(closedEvt).toBeDefined();
    expect(resolvedEvt).toBeDefined();
    expect(resolvedEvt!.notifyAdminQueue).toBe(true);
    expect(resolvedEvt!.broadcastToSessionRoom).toBe(false);
    expect(resolvedEvt!.payload.resolvedByRole).toBe(ChatResolvedByRole.ORDER_STAFF);
    expect(resolvedEvt!.payload.unreadStaffCount).toBe(0);
    expect(resolvedEvt!.payload.tabCounts).toBeDefined();

    // Resolve #2 as SUPER_ADMIN via /close alias
    const adminResolveRes = await reqJson<{
      session: ChatSessionDTO;
      resolvedByRole: ChatResolvedByRole;
    }>('POST', `/internal/chatbot/admin/sessions/${sResolveByAdmin}/close`, {
      body: { reason: 'Admin đã duyệt hoàn tiền chênh lệch.' },
      headers: adminHeaders(adminId),
    });
    expect(adminResolveRes.status).toBe(200);
    expect(adminResolveRes.json.data!.session.status).toBe(ChatSessionStatus.RESOLVED);
    expect(adminResolveRes.json.data!.session.resolvedByRole).toBe(
      ChatResolvedByRole.SUPER_ADMIN,
    );
    expect(adminResolveRes.json.data!.session.resolvedByUserId).toBe(adminId);
    expect(adminResolveRes.json.data!.session.unreadStaffCount).toBe(0);
    expect(adminResolveRes.json.data!.session.hasPendingManualReconciliation).toBe(false);

    // Verify NEEDS_ACTION & MINE no longer contain either resolved session
    const afterNeeds = await reqJson<{
      sessions: ChatSessionDTO[];
      tabCounts: AdminChatbotTabCounts;
    }>(
      'GET',
      `/internal/chatbot/admin/sessions?tab=${AdminChatbotInboxTab.NEEDS_ACTION}&actorId=${staffId}`,
      { headers: staffHeaders(staffId) },
    );
    expect(
      afterNeeds.json.data!.sessions.some((s) => s.id === sResolveByStaff),
    ).toBe(false);
    expect(
      afterNeeds.json.data!.sessions.some((s) => s.id === sResolveByAdmin),
    ).toBe(false);
    expect(afterNeeds.json.data!.sessions.some((s) => s.id === sStillOpen)).toBe(true);

    const afterMine = await reqJson<{ sessions: ChatSessionDTO[] }>(
      'GET',
      `/internal/chatbot/admin/sessions?tab=${AdminChatbotInboxTab.MINE}&actorId=${staffId}`,
      { headers: staffHeaders(staffId) },
    );
    expect(afterMine.json.data!.sessions.some((s) => s.id === sResolveByStaff)).toBe(
      false,
    );

    // Verify WAITING_IMAGE returns sWaitingImg and excludes resolved sessions
    const waitingRes = await reqJson<{ sessions: ChatSessionDTO[] }>(
      'GET',
      `/internal/chatbot/admin/sessions?tab=${AdminChatbotInboxTab.WAITING_IMAGE}&actorId=${staffId}`,
      { headers: staffHeaders(staffId) },
    );
    expect(waitingRes.json.data!.sessions.some((s) => s.id === sWaitingImg)).toBe(true);
    expect(
      waitingRes.json.data!.sessions.some((s) => s.id === sResolveByStaff),
    ).toBe(false);

    // Verify COMPLETED returns both resolved sessions cleanly
    const completedRes = await reqJson<{
      sessions: ChatSessionDTO[];
      tabCounts: AdminChatbotTabCounts;
    }>(
      'GET',
      `/internal/chatbot/admin/sessions?tab=${AdminChatbotInboxTab.COMPLETED}&actorId=${staffId}`,
      { headers: staffHeaders(staffId) },
    );
    expect(
      completedRes.json.data!.sessions.some((s) => s.id === sResolveByStaff),
    ).toBe(true);
    expect(
      completedRes.json.data!.sessions.some((s) => s.id === sResolveByAdmin),
    ).toBe(true);
    expect(completedRes.json.data!.sessions.some((s) => s.id === sStillOpen)).toBe(
      false,
    );

    // Verify ALL 2-tier sort: ALL open sessions (e.g. sStillOpen) MUST appear before RESOLVED sessions
    const allRes = await reqJson<{ sessions: ChatSessionDTO[] }>(
      'GET',
      `/internal/chatbot/admin/sessions?tab=${AdminChatbotInboxTab.ALL}&actorId=${staffId}&pageSize=50`,
      { headers: staffHeaders(staffId) },
    );
    const allList = allRes.json.data!.sessions;
    const openIdx = allList.findIndex((s) => s.id === sStillOpen);
    const resolvedIdx1 = allList.findIndex((s) => s.id === sResolveByStaff);
    const resolvedIdx2 = allList.findIndex((s) => s.id === sResolveByAdmin);
    expect(openIdx).toBeGreaterThanOrEqual(0);
    expect(resolvedIdx1).toBeGreaterThan(openIdx);
    expect(resolvedIdx2).toBeGreaterThan(openIdx);
  });

  it('DoD 2: 3 customer msgs -> unread=3 & top of NEEDS_ACTION; +SYSTEM & +INTERNAL_WHISPER -> still 3; mark-read -> 0 & awaiting=true; staff reply -> awaiting=false', async () => {
    const staffId = `staff_dod2_${randomUUID().slice(0, 6)}`;
    const guestId = `guest_dod2_${randomUUID().slice(0, 6)}`;
    const sessionId = await createStorefrontGuestSession(guestId, 'Test unread counter');

    // Handover -> takeover -> mark-read so we start cleanly at AGENT_HANDLING with unread=0
    const handRes = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      `/internal/chatbot/storefront/sessions/${sessionId}/handover`,
      {
        body: { reason: 'Cần hỗ trợ kiểm tra đơn hàng', guestSessionId: guestId },
        headers: { 'x-guest-session-id': guestId },
      },
    );
    expect(handRes.status).toBe(200);
    expect(handRes.json.data!.session.unreadStaffCount).toBe(1);
    expect(handRes.json.data!.session.awaitingStaffReply).toBe(true);

    const takeRes = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      `/internal/chatbot/admin/sessions/${sessionId}/takeover`,
      { body: { agentId: staffId }, headers: staffHeaders(staffId) },
    );
    expect(takeRes.status).toBe(200);

    const initReply = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      `/internal/chatbot/admin/sessions/${sessionId}/reply`,
      {
        body: { content: 'Chào anh/chị, em tiếp nhận hỗ trợ ngay ạ.' },
        headers: staffHeaders(staffId),
      },
    );
    expect(initReply.status).toBe(200);
    expect(initReply.json.data!.session.unreadStaffCount).toBe(0);
    expect(initReply.json.data!.session.awaitingStaffReply).toBe(false);

    // Send 3 consecutive customer messages -> unreadStaffCount MUST be strictly 3
    emittedEvents.length = 0;
    for (let i = 1; i <= 3; i += 1) {
      const mRes = await reqJson<{ session: ChatSessionDTO }>(
        'POST',
        `/internal/chatbot/storefront/sessions/${sessionId}/messages`,
        {
          body: {
            message: `Tin nhắn khách hàng số ${i} cần phản hồi gấp`,
            guestSessionId: guestId,
          },
          headers: { 'x-guest-session-id': guestId },
        },
      );
      expect(mRes.status).toBe(200);
      expect(mRes.json.data!.session.unreadStaffCount).toBe(i);
      expect(mRes.json.data!.session.awaitingStaffReply).toBe(true);
      expect(mRes.json.data!.session.lastCustomerMessageAt).toBeTruthy();
    }

    const detailAfter3 = await reqJson<ChatSessionDetailDTO>(
      'GET',
      `/internal/chatbot/admin/sessions/${sessionId}`,
      { headers: staffHeaders(staffId) },
    );
    const lastCustAtAfter3 = detailAfter3.json.data!.session.lastCustomerMessageAt;
    expect(detailAfter3.json.data!.session.unreadStaffCount).toBe(3);

    // Verify realtime SESSION_UNREAD_UPDATED emitted to admin queue (NEVER customer room)
    const unreadEvts = emittedEvents.filter(
      (e) =>
        e.sessionId === sessionId &&
        e.event === CHAT_SOCKET_EVENTS.SESSION_UNREAD_UPDATED,
    );
    expect(unreadEvts.length).toBe(3);
    expect(unreadEvts[2].payload.unreadStaffCount).toBe(3);
    expect(unreadEvts[2].payload.awaitingStaffReply).toBe(true);
    expect(unreadEvts[2].broadcastToSessionRoom).toBe(false);
    expect(unreadEvts[2].payload.tabCounts).toBeDefined();

    // Verify session jumped to top (#0) of NEEDS_ACTION
    const needsTop = await reqJson<{ sessions: ChatSessionDTO[] }>(
      'GET',
      `/internal/chatbot/admin/sessions?tab=${AdminChatbotInboxTab.NEEDS_ACTION}&actorId=${staffId}`,
      { headers: staffHeaders(staffId) },
    );
    expect(needsTop.json.data!.sessions[0]?.id).toBe(sessionId);

    // Append 1 SYSTEM message + 1 INTERNAL_WHISPER pair -> unread MUST remain strictly 3 & lastCustomerMessageAt unchanged!
    const db = await app.ragService.getRagDbClient();
    await db.transaction(async (tx) => {
      await app.chatSessionService.appendSystemMessageTx(tx, {
        sessionId,
        rawContent: 'Hệ thống ghi nhận cập nhật SLA nội bộ.',
      });
    });
    await app.chatSessionService.appendInternalWhisperPair({
      sessionId,
      actorId: staffId,
      actorName: 'Trần Thu Hà',
      promptText: '@TryVibe AI tóm tắt đơn của khách này giúp em',
      whisperMetadata: {
        internalAnalysisVi: 'Phân tích nội bộ cho nhân viên CSKH.',
        orderSnapshotCard: null,
        policyCheckResult: null,
        stockAvailabilityItems: [],
        suggestedCustomerReplyVi: 'Dạ em đã kiểm tra và phản hồi ngay ạ.',
        citations: [],
        aiMutedPreserved: true,
        mentionedOrderCodes: [],
        visibilityLevel: ChatProofViewLevel.PARTIAL_STAFF_REDACTED,
        modelUsed: 'tryvibe-whisper-deterministic',
        usedDeterministicFallback: true,
      },
    });

    const detailAfterSystemAndWhisper = await reqJson<ChatSessionDetailDTO>(
      'GET',
      `/internal/chatbot/admin/sessions/${sessionId}`,
      { headers: staffHeaders(staffId) },
    );
    expect(detailAfterSystemAndWhisper.json.data!.session.unreadStaffCount).toBe(3);
    expect(detailAfterSystemAndWhisper.json.data!.session.awaitingStaffReply).toBe(true);
    expect(detailAfterSystemAndWhisper.json.data!.session.lastCustomerMessageAt).toBe(
      lastCustAtAfter3,
    );

    // Mark-read -> unread=0, lastStaffReadAt set, awaitingStaffReply PRESERVED as true!
    emittedEvents.length = 0;
    const markReadRes = await reqJson<{
      session: ChatSessionDTO;
      tabCounts: AdminChatbotTabCounts;
    }>('POST', `/internal/chatbot/admin/sessions/${sessionId}/mark-read`, {
      body: { actorId: staffId },
      headers: staffHeaders(staffId),
    });
    expect(markReadRes.status).toBe(200);
    expect(markReadRes.json.data!.session.unreadStaffCount).toBe(0);
    expect(markReadRes.json.data!.session.awaitingStaffReply).toBe(true);
    expect(markReadRes.json.data!.session.lastStaffReadAt).toBeTruthy();
    expect(markReadRes.json.data!.tabCounts).toBeDefined();

    const markReadEvt = emittedEvents.find(
      (e) =>
        e.sessionId === sessionId &&
        e.event === CHAT_SOCKET_EVENTS.SESSION_UNREAD_UPDATED,
    );
    expect(markReadEvt).toBeDefined();
    expect(markReadEvt!.payload.unreadStaffCount).toBe(0);
    expect(markReadEvt!.payload.awaitingStaffReply).toBe(true);
    expect(markReadEvt!.broadcastToSessionRoom).toBe(false);

    // Staff sends public reply -> unread=0 AND awaitingStaffReply=false!
    const replyRes = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      `/internal/chatbot/admin/sessions/${sessionId}/reply`,
      {
        body: { content: 'Dạ em đã kiểm tra kỹ và xử lý xong cho chị ạ.' },
        headers: staffHeaders(staffId),
      },
    );
    expect(replyRes.status).toBe(200);
    expect(replyRes.json.data!.session.unreadStaffCount).toBe(0);
    expect(replyRes.json.data!.session.awaitingStaffReply).toBe(false);

    // Customer uploads an attachment while AGENT_HANDLING -> unread increments to 1 & awaiting=true!
    const attRes = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      `/internal/chat/sessions/${sessionId}/attachments`,
      {
        body: {
          attachmentType: ChatAttachmentType.BANK_RECEIPT,
          orderCode: 'ORD-2026-9911',
          minioBucket: 'atelier-private-tryon',
          minioObjectKey: `chat-receipts/${sessionId}/proof.png`,
          mimeType: 'image/png',
          byteSize: 12_345,
          phashHex: '0123456789abcdef',
          exifSuspicious: false,
          exifFlags: [],
          ocrMode: ReceiptOcrMode.SKIPPED,
          guestSessionId: guestId,
        },
        headers: { 'x-guest-session-id': guestId },
      },
    );
    expect(attRes.status).toBe(201);
    expect(attRes.json.data!.session.unreadStaffCount).toBe(1);
    expect(attRes.json.data!.session.awaitingStaffReply).toBe(true);
  });

  it('DoD 3: customer messaging RESOLVED or AUTO_RESOLVED re-opens to ESCALATED_TO_HUMAN with unread>=1 while FLAGGED_ABUSE stays strictly locked', async () => {
    const staffId = `staff_dod3_${randomUUID().slice(0, 6)}`;

    // Case A: RESOLVED session reopened by customer message
    const guestA = `guest_dod3_a_${randomUUID().slice(0, 6)}`;
    const sResolved = await createStorefrontGuestSession(guestA, 'Reopen from RESOLVED');

    await reqJson('POST', `/internal/chatbot/admin/sessions/${sResolved}/resolve`, {
      body: { reason: 'Đã hoàn tất hỗ trợ lần 1.' },
      headers: staffHeaders(staffId),
    });

    const completedBefore = await reqJson<{ sessions: ChatSessionDTO[] }>(
      'GET',
      `/internal/chatbot/admin/sessions?tab=${AdminChatbotInboxTab.COMPLETED}`,
      { headers: staffHeaders(staffId) },
    );
    expect(completedBefore.json.data!.sessions.some((s) => s.id === sResolved)).toBe(
      true,
    );

    emittedEvents.length = 0;
    const reopenRes = await reqJson<{
      session: ChatSessionDTO;
      escalated: boolean;
      aiMuted: boolean;
    }>('POST', `/internal/chatbot/storefront/sessions/${sResolved}/messages`, {
      body: {
        message: 'Shop ơi em vẫn chưa nhận được mã hoàn tiền, hỗ trợ giúp em nhé!',
        guestSessionId: guestA,
      },
      headers: { 'x-guest-session-id': guestA },
    });
    expect(reopenRes.status).toBe(200);
    expect(reopenRes.json.data!.escalated).toBe(true);
    expect(reopenRes.json.data!.session.status).toBe(
      ChatSessionStatus.ESCALATED_TO_HUMAN,
    );
    expect(reopenRes.json.data!.session.aiMuted).toBe(false);
    expect(reopenRes.json.data!.session.unreadStaffCount).toBe(1);
    expect(reopenRes.json.data!.session.awaitingStaffReply).toBe(true);
    expect(reopenRes.json.data!.session.resolvedAt).toBeNull();
    expect(reopenRes.json.data!.session.resolvedByUserId).toBeNull();
    expect(reopenRes.json.data!.session.resolvedByRole).toBeNull();

    // Must notify admin:chat-queue and move back into NEEDS_ACTION (out of COMPLETED)
    expect(
      emittedEvents.some(
        (e) =>
          e.sessionId === sResolved &&
          e.event === CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED &&
          e.notifyAdminQueue === true,
      ),
    ).toBe(true);
    expect(
      emittedEvents.some(
        (e) =>
          e.sessionId === sResolved &&
          e.event === CHAT_SOCKET_EVENTS.SESSION_UNREAD_UPDATED &&
          e.notifyAdminQueue === true,
      ),
    ).toBe(true);

    const needsAfterReopen = await reqJson<{ sessions: ChatSessionDTO[] }>(
      'GET',
      `/internal/chatbot/admin/sessions?tab=${AdminChatbotInboxTab.NEEDS_ACTION}`,
      { headers: staffHeaders(staffId) },
    );
    expect(needsAfterReopen.json.data!.sessions.some((s) => s.id === sResolved)).toBe(
      true,
    );
    const completedAfterReopen = await reqJson<{ sessions: ChatSessionDTO[] }>(
      'GET',
      `/internal/chatbot/admin/sessions?tab=${AdminChatbotInboxTab.COMPLETED}`,
      { headers: staffHeaders(staffId) },
    );
    expect(
      completedAfterReopen.json.data!.sessions.some((s) => s.id === sResolved),
    ).toBe(false);

    // Verify handover audit trail recorded RESOLVED -> ESCALATED_TO_HUMAN
    const reopenedDetail = await reqJson<ChatSessionDetailDTO>(
      'GET',
      `/internal/chatbot/admin/sessions/${sResolved}`,
      { headers: staffHeaders(staffId) },
    );
    expect(
      reopenedDetail.json.data!.handoverEvents.some(
        (ev) =>
          ev.fromStatus === ChatSessionStatus.RESOLVED &&
          ev.toStatus === ChatSessionStatus.ESCALATED_TO_HUMAN,
      ),
    ).toBe(true);

    // Case B: AUTO_RESOLVED session reopened when customer asks for human support / new complaint
    const guestB = `guest_dod3_b_${randomUUID().slice(0, 6)}`;
    const sAutoResolved = await createStorefrontGuestSession(
      guestB,
      'Reopen from AUTO_RESOLVED',
    );
    await app.chatSessionService.confirmResolvedByCustomer(
      sAutoResolved,
      { note: 'OK xong rồi' },
      { guestSessionId: guestB, requireOwner: true },
    );

    const autoReopenRes = await reqJson<{
      session: ChatSessionDTO;
      escalated: boolean;
    }>('POST', `/internal/chatbot/storefront/sessions/${sAutoResolved}/messages`, {
      body: {
        message: 'Em cần gặp nhân viên CSKH khiếu nại sản phẩm bị rách đường may ạ.',
        guestSessionId: guestB,
      },
      headers: { 'x-guest-session-id': guestB },
    });
    expect(autoReopenRes.status).toBe(200);
    expect(autoReopenRes.json.data!.escalated).toBe(true);
    expect(autoReopenRes.json.data!.session.status).toBe(
      ChatSessionStatus.ESCALATED_TO_HUMAN,
    );
    expect(autoReopenRes.json.data!.session.unreadStaffCount).toBeGreaterThanOrEqual(1);
    expect(autoReopenRes.json.data!.session.awaitingStaffReply).toBe(true);

    // Case C: FLAGGED_ABUSE stays STRICTLY LOCKED!
    const guestC = `guest_dod3_c_${randomUUID().slice(0, 6)}`;
    const sAbuse = await createStorefrontGuestSession(guestC, 'Locked abuse session');
    await reqJson('POST', `/internal/chatbot/admin/sessions/${sAbuse}/flag-abuse`, {
      body: { reason: 'Phát hiện spam/lạm dụng hệ thống', forceClose: true },
      headers: adminHeaders(),
    });

    emittedEvents.length = 0;
    const abuseMsgRes = await reqJson<{
      session: ChatSessionDTO;
      aiMuted: boolean;
      skippedLlm: boolean;
      escalated: boolean;
    }>('POST', `/internal/chatbot/storefront/sessions/${sAbuse}/messages`, {
      body: {
        message: 'Cho tôi gặp nhân viên ngay!',
        guestSessionId: guestC,
      },
      headers: { 'x-guest-session-id': guestC },
    });
    expect(abuseMsgRes.status).toBe(200);
    expect(abuseMsgRes.json.data!.session.status).toBe(ChatSessionStatus.FLAGGED_ABUSE);
    expect(abuseMsgRes.json.data!.aiMuted).toBe(true);
    expect(abuseMsgRes.json.data!.skippedLlm).toBe(true);
    expect(abuseMsgRes.json.data!.escalated).toBe(false);
    expect(abuseMsgRes.json.data!.session.unreadStaffCount).toBe(0);
    expect(abuseMsgRes.json.data!.session.awaitingStaffReply).toBe(false);
    expect(
      emittedEvents.some(
        (e) => e.sessionId === sAbuse && e.notifyAdminQueue === true,
      ),
    ).toBe(false);

    // Manual handover on FLAGGED_ABUSE MUST also be rejected with 403
    const abuseHandoverRes = await reqJson(
      'POST',
      `/internal/chatbot/storefront/sessions/${sAbuse}/handover`,
      {
        body: { reason: 'Cố gắng mở lại bằng handover', guestSessionId: guestC },
        headers: { 'x-guest-session-id': guestC },
      },
    );
    expect(abuseHandoverRes.status).toBe(403);
    const abuseAfterHandover = await reqJson<ChatSessionDetailDTO>(
      'GET',
      `/internal/chatbot/admin/sessions/${sAbuse}`,
      { headers: adminHeaders() },
    );
    expect(abuseAfterHandover.json.data!.session.status).toBe(
      ChatSessionStatus.FLAGGED_ABUSE,
    );

    // Case D: ARCHIVED stays STRICTLY LOCKED on BOTH sendMessage AND requestHandover!
    const db = await app.ragService.getRagDbClient();
    const guestD = `guest_dod3_d_${randomUUID().slice(0, 6)}`;
    const sArchived = await createStorefrontGuestSession(guestD, 'Archived locked session');
    await db.query(
      `UPDATE chat_sessions
       SET status = 'ARCHIVED',
           ai_muted = TRUE,
           unread_staff_count = 0,
           awaiting_staff_reply = FALSE
       WHERE id = $1`,
      [sArchived],
    );

    emittedEvents.length = 0;
    const archivedHandoverRes = await reqJson(
      'POST',
      `/internal/chatbot/storefront/sessions/${sArchived}/handover`,
      {
        body: { reason: 'Cố mở lại phiên đã lưu trữ', guestSessionId: guestD },
        headers: { 'x-guest-session-id': guestD },
      },
    );
    expect(archivedHandoverRes.status).toBe(403);
    expect(archivedHandoverRes.json.error?.code).toBe('FORBIDDEN');

    const archivedMsgRes = await reqJson<{
      session: ChatSessionDTO;
      aiMuted: boolean;
      skippedLlm: boolean;
      escalated: boolean;
    }>('POST', `/internal/chatbot/storefront/sessions/${sArchived}/messages`, {
      body: {
        message: 'Xin hỗ trợ trên phiên đã lưu trữ',
        guestSessionId: guestD,
      },
      headers: { 'x-guest-session-id': guestD },
    });
    expect(archivedMsgRes.status).toBe(200);
    expect(archivedMsgRes.json.data!.session.status).toBe(ChatSessionStatus.ARCHIVED);
    expect(archivedMsgRes.json.data!.aiMuted).toBe(true);
    expect(archivedMsgRes.json.data!.skippedLlm).toBe(true);
    expect(archivedMsgRes.json.data!.escalated).toBe(false);
    expect(archivedMsgRes.json.data!.session.unreadStaffCount).toBe(0);
    expect(archivedMsgRes.json.data!.session.awaitingStaffReply).toBe(false);
    expect(
      emittedEvents.some(
        (e) => e.sessionId === sArchived && e.notifyAdminQueue === true,
      ),
    ).toBe(false);
  });

  it('enforces channel RBAC on tabCounts, mark-read & resolve (ORDER_STAFF cannot count or mutate ADMIN_MCP sessions)', async () => {
    const db = await app.ragService.getRagDbClient();
    const adminMcpSession = await app.chatSessionService.createSession({
      channel: ChatChannel.ADMIN_MCP,
      userId: 'usr-super-admin-01',
      actorRole: Role.SUPER_ADMIN,
      title: 'Internal Admin MCP Session',
    });
    await db.query(
      `UPDATE chat_sessions
       SET status = 'ESCALATED_TO_HUMAN',
           unread_staff_count = 7,
           awaiting_staff_reply = TRUE
       WHERE id = $1`,
      [adminMcpSession.id],
    );

    const staffCounts = await app.chatSessionService.computeTabCounts({
      allowedChannels: [ChatChannel.STOREFRONT],
      currentAgentId: 'usr-staff-rbac',
    });
    const superAdminCounts = await app.chatSessionService.computeTabCounts({
      currentAgentId: 'usr-super-admin-01',
    });
    expect(superAdminCounts.totalUnreadMessages).toBeGreaterThanOrEqual(
      staffCounts.totalUnreadMessages + 7,
    );

    // ORDER_STAFF receives 403 trying to mark-read or resolve ADMIN_MCP session
    const deniedMarkRead = await reqJson(
      'POST',
      `/internal/chatbot/admin/sessions/${adminMcpSession.id}/mark-read`,
      { body: {}, headers: staffHeaders('usr-staff-rbac') },
    );
    expect(deniedMarkRead.status).toBe(403);

    const deniedResolve = await reqJson(
      'POST',
      `/internal/chatbot/admin/sessions/${adminMcpSession.id}/resolve`,
      { body: { reason: 'Trying cross-channel resolve' }, headers: staffHeaders('usr-staff-rbac') },
    );
    expect(deniedResolve.status).toBe(403);

    // Clean up ADMIN_MCP session via SUPER_ADMIN
    const okResolve = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      `/internal/chatbot/admin/sessions/${adminMcpSession.id}/resolve`,
      { body: { reason: 'Admin closed internal session' }, headers: adminHeaders() },
    );
    expect(okResolve.status).toBe(200);
    expect(okResolve.json.data!.session.resolvedByRole).toBe(
      ChatResolvedByRole.SUPER_ADMIN,
    );
  });
});
