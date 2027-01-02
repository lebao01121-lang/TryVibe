import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ATELIER_RAG_KNOWLEDGE_DOCS } from '@atelier/ai-harness';
import {
  AdminChatbotInboxTab,
  CHAT_SOCKET_EVENTS,
  ChatAgentPresenceStatus,
  ChatAutoDispatchReason,
  ChatHandoverEventType,
  ChatIntegrityChainReason,
  ChatMessageVisibility,
  ChatSessionDispatchMode,
  ChatSessionStatus,
  Role,
  type ChatAgentWorkloadDto,
  type ChatLifecycleSweepResultDto,
  type ChatMessageDTO,
  type ChatSessionDTO,
  type ChatSessionDetailDTO,
  type InternalAutoDispatchSessionResponse,
  type InternalChatRealtimeEvent,
} from '@atelier/contracts';
import { loadConfig } from './config.js';
import { loadChatbotSchemaSql } from './db/schema-loader.js';
import { createMcpCopilotServer, type McpCopilotApp } from './server.js';

type RealtimeEventWithRouting = InternalChatRealtimeEvent & {
  broadcastToSessionRoom?: boolean;
};

describe('Clean Chat Canvas (`ExplicitProductQueryGate`) & Zero-Click CSKH Auto-Dispatch (DoD 1–4 Integration on PGlite)', () => {
  const suiteRootDir = resolve(
    process.cwd(),
    '../../.project-data/tmp/vitest-pgdata',
    `clean-chat-auto-dispatch-${randomUUID().slice(0, 8)}`,
  );
  const ragDataDir = join(suiteRootDir, 'pgdata');
  const snapshotPath = join(suiteRootDir, 'backups', 'rag-documents-snapshot.json');
  const recoveryDir = join(suiteRootDir, 'pgdata-auto-recovery');
  const internalSecret = 'clean-chat-auto-dispatch-secret-32chars!';
  const piiSecret = 'clean-chat-auto-dispatch-kek-32chars!!!';

  const emittedEvents: RealtimeEventWithRouting[] = [];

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
        Connection: 'close',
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

  async function createStorefrontSession(guestId: string): Promise<string> {
    const res = await reqJson<{ session: ChatSessionDTO }>(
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

  async function setStaffPresence(params: {
    agentId: string;
    agentName: string;
    role?: Role;
    status: ChatAgentPresenceStatus;
    wipCap?: number;
    autoDrainQueue?: boolean;
  }): Promise<ChatAgentWorkloadDto> {
    const res = await reqJson<ChatAgentWorkloadDto>(
      'POST',
      '/internal/chatbot/admin/agents/presence',
      {
        body: {
          status: params.status,
          agentName: params.agentName,
          ...(params.wipCap !== undefined ? { wipCap: params.wipCap } : {}),
          ...(params.autoDrainQueue !== undefined
            ? { autoDrainQueue: params.autoDrainQueue }
            : {}),
        },
        headers: {
          'x-actor-id': params.agentId,
          'x-actor-roles': params.role ?? Role.ORDER_STAFF,
        },
      },
    );
    expect(res.status).toBe(200);
    return res.json.data!;
  }

  async function clearStaffOffline(agentIds: readonly string[]): Promise<void> {
    for (const id of agentIds) {
      await setStaffPresence({
        agentId: id,
        agentName: id,
        status: ChatAgentPresenceStatus.OFFLINE,
      });
    }
  }

  beforeAll(async () => {
    mkdirSync(ragDataDir, { recursive: true });
    const cfg = loadConfig({
      NODE_ENV: 'test',
      BFF_URL: 'http://127.0.0.1:1',
      REDIS_URL: 'redis://127.0.0.1:1',
      MEILISEARCH_HOST: 'http://127.0.0.1:1',
      RAG_VECTOR_DATABASE_URL: '',
      RAG_PGLITE_DATA_DIR: ragDataDir,
      RAG_DB_NAME: 'rag_vector_db_clean_chat_dispatch',
      RAG_DOCUMENTS_SNAPSHOT_PATH: snapshotPath,
      RAG_PGDATA_RECOVERY_DIR: recoveryDir,
      INTERNAL_SERVICE_SECRET: internalSecret,
      CHAT_PII_ENCRYPTION_KEY: piiSecret,
    });
    cfg.ollamaOfflineMode = true;
    cfg.piiRetentionIntervalMs = 0;

    app = createMcpCopilotServer(cfg, {
      disableHttpRealtimeCallback: true,
      lifecycleSweepIntervalMs: 0,
      onRealtimeEvent: (ev) => {
        emittedEvents.push(ev as RealtimeEventWithRouting);
      },
    });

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
        updatedBy: 'clean-chat-auto-dispatch-seed',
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
    rmSync(suiteRootDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    emittedEvents.length = 0;
  });

  // ===========================================================================
  // 0. Idempotent Schema & Architectural Boundary Verification
  // ===========================================================================
  it('applies Stage 2 chat_staff_presence & auto-assign columns idempotently and preserves transactionalDbConnections === 0', async () => {
    const healthRes = await fetch(`${baseUrl}/health`);
    const health = (await healthRes.json()) as {
      metadata?: { transactionalDbConnections?: number };
    };
    expect(healthRes.status).toBe(200);
    expect(health.metadata?.transactionalDbConnections).toBe(0);

    const db = await app.ragService.getRagDbClient();
    await expect(db.exec(loadChatbotSchemaSql())).resolves.toBeUndefined();
    await expect(db.exec(loadChatbotSchemaSql())).resolves.toBeUndefined();

    const presenceColsRes = await db.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'chat_staff_presence'`,
    );
    const presenceCols = new Set(presenceColsRes.rows.map((r) => r.column_name));
    for (const col of [
      'staff_user_id',
      'staff_display_name',
      'staff_role',
      'channel_scope',
      'is_accepting_chats',
      'presence_status',
      'active_socket_count',
      'last_seen_at',
      'last_assigned_at',
      'max_concurrent_sessions',
      'updated_at',
    ]) {
      expect(presenceCols.has(col)).toBe(true);
    }

    const sessionColsRes = await db.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'chat_sessions'`,
    );
    const sessionCols = new Set(sessionColsRes.rows.map((r) => r.column_name));
    expect(sessionCols.has('dispatch_mode')).toBe(true);
    expect(sessionCols.has('auto_assigned_at')).toBe(true);
    expect(sessionCols.has('sla_reassign_count')).toBe(true);
  });

  // ===========================================================================
  // DoD 1: Clean Chat Canvas — ZERO Ambient/Default Product Cards on Greetings & Store FAQs
  // ===========================================================================
  it('DoD 1: returns productCards.length === 0, status === ACTIVE, and aiMuted === false on greetings, store hours & policy FAQs even with ambientViewingProduct + savedBodyProfile', async () => {
    const guestId = `g_dod1_${randomUUID().slice(0, 8)}`;
    const sessionId = await createStorefrontSession(guestId);

    const ambientViewingProduct = {
      productId: 'prod_blazer_01',
      slug: 'ao-blazer-linen-dang-suong',
      name: 'Áo Blazer Linen Dáng Suông',
      category: 'blazer',
      priceVnd: 1_890_000,
    };
    const savedBodyProfile = {
      heightCm: 172,
      weightKg: 64,
    };

    for (const msg of [
      'chào bạn',
      'shop mở cửa mấy giờ?',
      'chính sách đổi trả thế nào?',
    ]) {
      const turnRes = await reqJson<{
        session: ChatSessionDTO;
        assistantMessage: ChatMessageDTO;
        chatResponse: {
          recommendedProducts?: unknown[];
          toolCalls?: string[];
        } | null;
        escalated: boolean;
      }>('POST', `/internal/chatbot/storefront/sessions/${sessionId}/messages`, {
        body: {
          message: msg,
          guestSessionId: guestId,
          customerDisplayName: 'Minh Anh',
          ambientViewingProduct,
          savedBodyProfile,
          context: {
            ambientViewingProduct,
            savedBodyProfile,
          },
        },
        headers: { 'x-guest-session-id': guestId },
      });

      expect(turnRes.status).toBe(200);
      const turn = turnRes.json.data!;
      expect(turn.escalated).toBe(false);
      expect(turn.session.status).toBe(ChatSessionStatus.ACTIVE);
      expect(turn.session.aiMuted).toBe(false);
      expect(turn.assistantMessage.productCards).toEqual([]);
      expect(turn.chatResponse?.recommendedProducts ?? []).toEqual([]);
      expect(turn.chatResponse?.toolCalls ?? []).not.toContain(
        'search_catalog_and_size_guide',
      );
      expect(turn.chatResponse?.toolCalls ?? []).not.toContain(
        'search_in_stock_outfits',
      );
    }
  });

  // ===========================================================================
  // DoD 2: On-Demand Product Query + Strict Post-Filter (`1..3` matching cards vs `0` honest no-match)
  // ===========================================================================
  it('DoD 2: returns 1–3 strictly matching Blazer Linen Size M cards when explicitly queried, and returns productCards = [] with honest Vietnamese reply on "Tìm giày trượt băng màu tím dưới 100k"', async () => {
    const guestId = `g_dod2_${randomUUID().slice(0, 8)}`;
    const sessionId = await createStorefrontSession(guestId);

    // 2A. Explicit query for Blazer Linen in Size M -> 1..3 strictly matching cards!
    const matchRes = await reqJson<{
      session: ChatSessionDTO;
      assistantMessage: ChatMessageDTO;
    }>('POST', `/internal/chatbot/storefront/sessions/${sessionId}/messages`, {
      body: {
        message: 'Tìm giúp mình áo blazer linen còn size M',
        guestSessionId: guestId,
      },
      headers: { 'x-guest-session-id': guestId },
    });

    expect(matchRes.status).toBe(200);
    const matchCards = matchRes.json.data!.assistantMessage.productCards as Array<{
      name?: string;
      slug?: string;
      categorySlug?: string;
      inStockSizes?: string[];
      availableSizes?: string[];
    }>;
    expect(matchCards.length).toBeGreaterThanOrEqual(1);
    expect(matchCards.length).toBeLessThanOrEqual(3);
    for (const card of matchCards) {
      const combinedName = `${card.name ?? ''} ${card.slug ?? ''} ${card.categorySlug ?? ''}`.toLowerCase();
      expect(combinedName).toMatch(/blazer|khoac|vest/);
      const sizes = card.inStockSizes?.length
        ? card.inStockSizes
        : (card.availableSizes ?? []);
      expect(sizes).toContain('M');
    }

    // 2B. Explicit query for unstocked item ("Tìm giày trượt băng màu tím dưới 100k") -> 0 cards + honest Vietnamese reply!
    const noMatchRes = await reqJson<{
      session: ChatSessionDTO;
      assistantMessage: ChatMessageDTO;
      escalated: boolean;
    }>('POST', `/internal/chatbot/storefront/sessions/${sessionId}/messages`, {
      body: {
        message: 'Tìm giày trượt băng màu tím dưới 100k',
        guestSessionId: guestId,
      },
      headers: { 'x-guest-session-id': guestId },
    });

    expect(noMatchRes.status).toBe(200);
    const noMatchData = noMatchRes.json.data!;
    expect(noMatchData.escalated).toBe(false);
    expect(noMatchData.session.status).toBe(ChatSessionStatus.ACTIVE);
    expect(noMatchData.assistantMessage.productCards).toEqual([]);
    expect(noMatchData.assistantMessage.contentRedacted).toMatch(
      /chưa có mẫu|chưa có sản phẩm|không có mẫu/i,
    );
    expect(noMatchData.assistantMessage.contentRedacted).not.toMatch(/Blazer Linen/i);
  });

  // ===========================================================================
  // DoD 3: 3-Tier AI Triage Gate (Self-Serve & Vague Queries Stay ACTIVE; Actionable Dossier Auto-Dispatches)
  // ===========================================================================
  it('DoD 3: keeps Tier 1 & Tier 2 vague requests ("Shop ơi mình muốn đổi đồ") ACTIVE for AI clarification even when staff is online, and auto-dispatches Tier 3 actionable order issues', async () => {
    const staffId = 'staff-triage-01';
    try {
      await setStaffPresence({
        agentId: staffId,
        agentName: 'CSKH Thanh Hà',
        role: Role.ORDER_STAFF,
        status: ChatAgentPresenceStatus.ONLINE,
        wipCap: 5,
      });

      const guestId = `g_dod3_${randomUUID().slice(0, 8)}`;
      const sessionId = await createStorefrontSession(guestId);

      // Tier 1: Small advice / FAQ -> stays ACTIVE, 0 dispatches
      const tier1Res = await reqJson<{
        session: ChatSessionDTO;
        escalated: boolean;
      }>('POST', `/internal/chatbot/storefront/sessions/${sessionId}/messages`, {
        body: {
          message: 'Áo lụa tơ tằm nên giặt tay hay giặt máy vậy shop?',
          guestSessionId: guestId,
        },
        headers: { 'x-guest-session-id': guestId },
      });
      expect(tier1Res.status).toBe(200);
      expect(tier1Res.json.data!.escalated).toBe(false);
      expect(tier1Res.json.data!.session.status).toBe(ChatSessionStatus.ACTIVE);
      expect(tier1Res.json.data!.session.assignedAgentId).toBeNull();

      // Tier 2: Vague post-purchase exchange request ("Shop ơi mình muốn đổi đồ") without order/issue -> stays ACTIVE!
      const tier2Res = await reqJson<{
        session: ChatSessionDTO;
        escalated: boolean;
      }>('POST', `/internal/chatbot/storefront/sessions/${sessionId}/messages`, {
        body: {
          message: 'Shop ơi mình muốn đổi đồ',
          guestSessionId: guestId,
        },
        headers: { 'x-guest-session-id': guestId },
      });
      expect(tier2Res.status).toBe(200);
      expect(tier2Res.json.data!.escalated).toBe(false);
      expect(tier2Res.json.data!.session.status).toBe(ChatSessionStatus.ACTIVE);
      expect(tier2Res.json.data!.session.aiMuted).toBe(false);
      expect(tier2Res.json.data!.session.assignedAgentId).toBeNull();
      expect(
        emittedEvents.some(
          (e) =>
            e.sessionId === sessionId &&
            e.event === CHAT_SOCKET_EVENTS.SESSION_AUTO_ASSIGNED,
        ),
      ).toBe(false);

      // Tier 3: Identified order + pre-ship address modification -> auto-dispatches immediately to staffId!
      const tier3Res = await reqJson<{
        session: ChatSessionDTO;
        escalated: boolean;
      }>('POST', `/internal/chatbot/storefront/sessions/${sessionId}/messages`, {
        body: {
          message:
            'Đơn ORD-2026-009876 mình cần đổi địa chỉ giao hàng sang Quận 1 trước khi ship giúp mình',
          guestSessionId: guestId,
        },
        headers: { 'x-guest-session-id': guestId },
      });
      expect(tier3Res.status).toBe(200);
      expect(tier3Res.json.data!.escalated).toBe(true);
      expect(tier3Res.json.data!.session.status).toBe(
        ChatSessionStatus.AGENT_HANDLING,
      );
      expect(tier3Res.json.data!.session.assignedAgentId).toBe(staffId);
      expect(tier3Res.json.data!.session.aiMuted).toBe(true);
      expect(tier3Res.json.data!.session.dispatchMode).toBe(
        ChatSessionDispatchMode.AUTO_ASSIGNED,
      );

      await app.chatSessionService.closeSession(sessionId, {
        actorId: 'test-cleanup',
        actorRole: Role.SUPER_ADMIN,
      });
    } finally {
      await clearStaffOffline([staffId]);
    }
  });

  // ===========================================================================
  // DoD 4: Least-Active Direct Push on RMA Creation + Encrypted INTERNAL_WHISPER +
  //        0-Online Fallback & Queue Auto-Drain + 180s Unread SLA Auto-Reassign
  // ===========================================================================
  it('DoD 4A: assigns RMA size-exchange session directly to Least-Active ORDER_STAFF (B=0 WIP over A=2 WIP) with AGENT_HANDLING, encrypted INTERNAL_WHISPER hidden from Storefront, and VALID SHA-256 chain', async () => {
    const staffA = 'order-staff-a';
    const staffB = 'order-staff-b';
    const openIds: string[] = [];

    try {
      // Bring Staff A online first and assign 2 active AGENT_HANDLING sessions to Staff A (WIP = 2)
      await setStaffPresence({
        agentId: staffA,
        agentName: 'Chuyên viên Minh Châu (A)',
        role: Role.ORDER_STAFF,
        status: ChatAgentPresenceStatus.ONLINE,
        wipCap: 5,
      });

      for (let i = 0; i < 2; i += 1) {
        const g = `g_pre_a_${i}_${randomUUID().slice(0, 6)}`;
        const sid = await createStorefrontSession(g);
        openIds.push(sid);
        const disp = await reqJson<InternalAutoDispatchSessionResponse>(
          'POST',
          `/internal/chatbot/sessions/${sid}/auto-dispatch`,
          {
            body: {
              reason: ChatAutoDispatchReason.CUSTOMER_REQUESTED_HUMAN,
              orderCode: `ORD-PRE-A-${i + 1}`,
            },
          },
        );
        expect(disp.status).toBe(200);
        expect(disp.json.data!.assignedAgentId).toBe(staffA);
      }
      expect(await app.chatSessionService.computeLiveAgentWipCount(staffA)).toBe(2);

      // Bring Staff B online with 0 active sessions (WIP = 0)
      await setStaffPresence({
        agentId: staffB,
        agentName: 'Chuyên viên Bảo Ngọc (B)',
        role: Role.ORDER_STAFF,
        status: ChatAgentPresenceStatus.ONLINE,
        wipCap: 5,
      });
      expect(await app.chatSessionService.computeLiveAgentWipCount(staffB)).toBe(0);

      // Customer session creates Size Exchange RMA #RMA-2026-0912 on Order #TX-2026AD4E8F (Size M -> Size L)
      const gRma = `g_rma_${randomUUID().slice(0, 8)}`;
      const rmaSessionId = await createStorefrontSession(gRma);
      openIds.push(rmaSessionId);
      emittedEvents.length = 0;

      const autoRes = await reqJson<InternalAutoDispatchSessionResponse>(
        'POST',
        `/internal/chatbot/sessions/${rmaSessionId}/auto-dispatch`,
        {
          body: {
            reason: ChatAutoDispatchReason.SIZE_EXCHANGE_RMA_CREATED,
            orderCode: 'TX-2026AD4E8F',
            rmaCode: 'RMA-2026-0912',
            productName: 'Áo Blazer Linen Dáng Suông',
            fromSize: 'M',
            targetSize: 'L',
            summaryVi:
              'Đơn #TX-2026AD4E8F · Áo Blazer Linen Dáng Suông · Đổi Size M → Size L · Mã phiếu RMA-2026-0912',
            customerFacingNoticeVi:
              'Đã khởi tạo thành công phiếu đổi size #RMA-2026-0912 cho đơn #TX-2026AD4E8F (Size M → Size L). Quý khách vui lòng giữ nguyên tem mác và chưa qua giặt ủi; phiên chat đã được kết nối trực tiếp với chuyên viên CSKH TryVibe Fashion Store để duyệt và đặt lịch thu hồi - giao đổi ạ.',
          },
          headers: { 'x-guest-session-id': gRma },
        },
      );

      expect(autoRes.status).toBe(200);
      const dispData = autoRes.json.data!;
      expect(dispData.autoAssigned).toBe(true);
      expect(dispData.queuedForHuman).toBe(false);
      expect(dispData.assignedAgentId).toBe(staffB);
      expect(dispData.assignedAgentName).toBe('Chuyên viên Bảo Ngọc (B)');
      expect(dispData.dispatchMode).toBe(ChatSessionDispatchMode.AUTO_ASSIGNED);
      expect(dispData.whisperMessageId).toBeTruthy();
      expect(dispData.session.status).toBe(ChatSessionStatus.AGENT_HANDLING);
      expect(dispData.session.aiMuted).toBe(true);
      expect(dispData.session.unreadStaffCount).toBe(1);
      expect(dispData.session.awaitingStaffReply).toBe(true);
      expect(dispData.session.attributedOrderCode).toBe('TX-2026AD4E8F');

      // Verify Admin "Của tôi" (MINE) tab for Staff B pins this newly auto-assigned session at the top
      const mineRes = await reqJson<{ items: ChatSessionDTO[] }>(
        'GET',
        `/internal/chatbot/admin/sessions?tab=${AdminChatbotInboxTab.MINE}&currentAgentId=${encodeURIComponent(staffB)}`,
        {
          headers: {
            'x-actor-id': staffB,
            'x-actor-roles': Role.ORDER_STAFF,
          },
        },
      );
      expect(mineRes.status).toBe(200);
      expect(mineRes.json.data!.items[0]?.id).toBe(rmaSessionId);

      // Verify Admin transcript contains rich INTERNAL_WHISPER dossier card
      const adminDetailRes = await reqJson<ChatSessionDetailDTO>(
        'GET',
        `/internal/chatbot/admin/sessions/${rmaSessionId}`,
        {
          headers: {
            'x-actor-id': staffB,
            'x-actor-roles': Role.ORDER_STAFF,
          },
        },
      );
      expect(adminDetailRes.status).toBe(200);
      const adminWhispers = adminDetailRes.json.data!.messages.filter(
        (m) => m.visibility === ChatMessageVisibility.INTERNAL_WHISPER,
      );
      expect(adminWhispers.length).toBe(1);
      expect(adminWhispers[0]!.contentRedacted).toContain('⚡ Tự động phân công');
      expect(adminWhispers[0]!.contentRedacted).toContain('TX-2026AD4E8F');
      expect(adminWhispers[0]!.contentRedacted).toContain('RMA-2026-0912');
      expect(adminWhispers[0]!.contentRedacted).toContain('M → L');

      // Verify Storefront :3000 API NEVER leaks INTERNAL_WHISPER!
      const sfDetailRes = await reqJson<ChatSessionDetailDTO>(
        'GET',
        `/internal/chatbot/storefront/sessions/${rmaSessionId}?guestSessionId=${encodeURIComponent(gRma)}`,
        { headers: { 'x-guest-session-id': gRma } },
      );
      expect(sfDetailRes.status).toBe(200);
      expect(
        sfDetailRes.json.data!.messages.some(
          (m) => m.visibility === ChatMessageVisibility.INTERNAL_WHISPER,
        ),
      ).toBe(false);
      expect(
        JSON.stringify(sfDetailRes.json.data!.messages),
      ).not.toContain('⚡ Tự động phân công');

      // Verify zero plaintext on disk & SHA-256 tamper-evident hash chain is 100% VALID
      const db = await app.ragService.getRagDbClient();
      const rawWhisperRow = await db.query<{
        content_redacted: string;
        content_enc: string | null;
        whisper_metadata_enc: string | null;
      }>('SELECT content_redacted, content_enc, whisper_metadata_enc FROM chat_messages WHERE id = $1', [
        dispData.whisperMessageId,
      ]);
      expect(rawWhisperRow.rows[0]?.content_redacted).toBe('');
      expect(rawWhisperRow.rows[0]?.content_enc).toBeTruthy();
      expect(rawWhisperRow.rows[0]?.whisper_metadata_enc).toBeTruthy();

      const integrity = await app.chatSessionService.verifySessionIntegrity(
        rmaSessionId,
      );
      expect(integrity.valid).toBe(true);
      expect(integrity.reason).toBe(ChatIntegrityChainReason.VALID);
      expect(integrity.verifiedMessages).toBeGreaterThanOrEqual(2);

      // Verify CHAT_SOCKET_EVENTS.SESSION_AUTO_ASSIGNED was emitted strictly admin-only
      const autoEv = emittedEvents.find(
        (e) =>
          e.sessionId === rmaSessionId &&
          e.event === CHAT_SOCKET_EVENTS.SESSION_AUTO_ASSIGNED,
      );
      expect(autoEv).toBeDefined();
      expect(autoEv!.notifyAdminQueue).toBe(true);
      expect(autoEv!.broadcastToSessionRoom).toBe(false);
      expect((autoEv!.payload as { assignedAgentId?: string }).assignedAgentId).toBe(
        staffB,
      );
    } finally {
      for (const sid of openIds) {
        await app.chatSessionService
          .closeSession(sid, {
            actorId: 'test-cleanup',
            actorRole: Role.SUPER_ADMIN,
          })
          .catch(() => undefined);
      }
      await clearStaffOffline([staffA, staffB]);
    }
  });

  it('DoD 4B & 4C: queues in ESCALATED_TO_HUMAN when 0 staff online, auto-drains immediately when Staff B goes ONLINE (or frees slot), and auto-reassigns to Staff A after 180s unread SLA timeout', async () => {
    const staffA = 'sla-staff-a';
    const staffB = 'sla-staff-b';
    const openIds: string[] = [];

    try {
      // Ensure 0 staff online initially
      await clearStaffOffline([staffA, staffB]);

      const gWait = `g_zero_online_${randomUUID().slice(0, 8)}`;
      const waitSessionId = await createStorefrontSession(gWait);
      openIds.push(waitSessionId);

      // 1. Dispatch while 0 staff online -> queues cleanly in ESCALATED_TO_HUMAN
      const queuedRes = await reqJson<InternalAutoDispatchSessionResponse>(
        'POST',
        `/internal/chatbot/sessions/${waitSessionId}/auto-dispatch`,
        {
          body: {
            reason: ChatAutoDispatchReason.SIZE_EXCHANGE_RMA_CREATED,
            orderCode: 'TX-2026QUEUE01',
            rmaCode: 'RMA-2026-8801',
            fromSize: 'S',
            targetSize: 'M',
          },
          headers: { 'x-guest-session-id': gWait },
        },
      );
      expect(queuedRes.status).toBe(200);
      expect(queuedRes.json.data!.autoAssigned).toBe(false);
      expect(queuedRes.json.data!.queuedForHuman).toBe(true);
      expect(queuedRes.json.data!.session.status).toBe(
        ChatSessionStatus.ESCALATED_TO_HUMAN,
      );
      expect(queuedRes.json.data!.session.assignedAgentId).toBeNull();
      expect(queuedRes.json.data!.session.aiMuted).toBe(false);
      expect(queuedRes.json.data!.session.customerCanResumeAi).toBe(true);

      // 2. Staff B connects via Socket.io presence (`/socket-presence` delta: +1) -> immediately auto-drains waitSessionId!
      emittedEvents.length = 0;
      const socketConnectRes = await reqJson<ChatAgentWorkloadDto>(
        'POST',
        '/internal/chatbot/admin/agents/socket-presence',
        {
          body: {
            staffUserId: staffB,
            staffDisplayName: 'Chuyên viên Bảo Ngọc (B)',
            staffRole: Role.ORDER_STAFF,
            delta: 1,
          },
        },
      );
      expect(socketConnectRes.status).toBe(200);
      expect(socketConnectRes.json.data!.status).toBe(
        ChatAgentPresenceStatus.ONLINE,
      );
      expect(socketConnectRes.json.data!.activeWipCount).toBe(1);

      const drainedDetail = await app.chatSessionService.getSessionDetail(
        waitSessionId,
        { includeInternalWhispers: true },
      );
      expect(drainedDetail.session.status).toBe(ChatSessionStatus.AGENT_HANDLING);
      expect(drainedDetail.session.assignedAgentId).toBe(staffB);
      expect(drainedDetail.session.aiMuted).toBe(true);
      expect(drainedDetail.session.dispatchMode).toBe(
        ChatSessionDispatchMode.AUTO_ASSIGNED,
      );
      expect(
        emittedEvents.some(
          (e) =>
            e.sessionId === waitSessionId &&
            e.event === CHAT_SOCKET_EVENTS.SESSION_AUTO_ASSIGNED,
        ),
      ).toBe(true);

      // 3. 180-Second Unread SLA Auto-Reassign:
      //    Staff B has NOT opened/read (`last_staff_read_at IS NULL`) and NOT replied (`first_agent_reply_at IS NULL`).
      //    Bring Staff A online, then run lifecycle sweep at `autoAssignedAt + 181s` -> reassigns from Staff B to Staff A!
      await setStaffPresence({
        agentId: staffA,
        agentName: 'Chuyên viên Minh Châu (A)',
        role: Role.ORDER_STAFF,
        status: ChatAgentPresenceStatus.ONLINE,
        wipCap: 5,
      });

      const autoAssignedMs = Date.parse(drainedDetail.session.autoAssignedAt!);
      expect(Number.isFinite(autoAssignedMs)).toBe(true);

      // Before 180s (at +120s): MUST NOT reassign yet!
      const earlySweep = await reqJson<ChatLifecycleSweepResultDto>(
        'POST',
        '/internal/chatbot/admin/lifecycle/sweep',
        { body: { nowMs: autoAssignedMs + 120_000 } },
      );
      expect(earlySweep.status).toBe(200);
      expect(earlySweep.json.data!.slaAutoReassigned).toBe(0);

      // After 180s (at +181s): atomically reassigns from Staff B to Staff A!
      emittedEvents.length = 0;
      const dueSweep = await reqJson<ChatLifecycleSweepResultDto>(
        'POST',
        '/internal/chatbot/admin/lifecycle/sweep',
        { body: { nowMs: autoAssignedMs + 181_000 } },
      );
      expect(dueSweep.status).toBe(200);
      expect(dueSweep.json.data!.slaAutoReassigned).toBe(1);

      const reassignedDetail = await app.chatSessionService.getSessionDetail(
        waitSessionId,
        { includeInternalWhispers: true },
      );
      expect(reassignedDetail.session.status).toBe(
        ChatSessionStatus.AGENT_HANDLING,
      );
      expect(reassignedDetail.session.assignedAgentId).toBe(staffA);
      expect(reassignedDetail.session.assignedAgentName).toBe(
        'Chuyên viên Minh Châu (A)',
      );
      expect(reassignedDetail.session.dispatchMode).toBe(
        ChatSessionDispatchMode.SLA_REASSIGNED,
      );
      expect(reassignedDetail.session.slaReassignCount).toBe(1);
      expect(
        reassignedDetail.handoverEvents.some(
          (ev) =>
            ev.eventType === ChatHandoverEventType.AUTO_REASSIGNED_SLA_TIMEOUT,
        ),
      ).toBe(true);

      const reassignEv = emittedEvents.find(
        (e) =>
          e.sessionId === waitSessionId &&
          e.event === CHAT_SOCKET_EVENTS.SESSION_AUTO_ASSIGNED,
      );
      expect(reassignEv).toBeDefined();
      expect(reassignEv!.broadcastToSessionRoom).toBe(false);
      expect(
        (reassignEv!.payload as { previousAssignedAgentId?: string })
          .previousAssignedAgentId,
      ).toBe(staffB);
      expect(
        (reassignEv!.payload as { assignedAgentId?: string }).assignedAgentId,
      ).toBe(staffA);

      // Integrity chain remains 100% VALID after queue drain + SLA reassignment whispers!
      const integrityAfterSla =
        await app.chatSessionService.verifySessionIntegrity(waitSessionId);
      expect(integrityAfterSla.valid).toBe(true);
      expect(integrityAfterSla.reason).toBe(ChatIntegrityChainReason.VALID);
    } finally {
      for (const sid of openIds) {
        await app.chatSessionService
          .closeSession(sid, {
            actorId: 'test-cleanup',
            actorRole: Role.SUPER_ADMIN,
          })
          .catch(() => undefined);
      }
      await clearStaffOffline([staffA, staffB]);
    }
  });
});
