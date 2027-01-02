import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ATELIER_RAG_KNOWLEDGE_DOCS } from '@atelier/ai-harness';
import {
  CHAT_SOCKET_EVENTS,
  ChatAgentChannelScope,
  ChatAgentPresenceStatus,
  ChatAttachmentType,
  ChatChannel,
  ChatHandoverEventType,
  ChatPriorityTier,
  ChatSessionStatus,
  ClaimNextPrioritySessionReason,
  DEFAULT_AGENT_WIP_CAP,
  ReceiptOcrMode,
  Role,
  type ChatAgentRosterSummaryDto,
  type ChatAgentWorkloadDto,
  type ChatLifecycleSweepResultDto,
  type ChatSessionDTO,
  type ChatSessionDetailDTO,
  type ChatbotAnalyticsSummaryDTO,
  type ClaimNextPrioritySessionResponse,
  type InternalChatRealtimeEvent,
} from '@atelier/contracts';
import { createLogger } from '@atelier/observability';
import {
  CHAT_LIFECYCLE_DELAYED_QUEUES,
  ChatLifecycleScheduler,
} from './chat-lifecycle-scheduler.js';
import { loadConfig } from './config.js';
import { loadChatbotSchemaSql } from './db/schema-loader.js';
import { createMcpCopilotServer, type McpCopilotApp } from './server.js';

type RealtimeEventWithRouting = InternalChatRealtimeEvent & {
  broadcastToSessionRoom?: boolean;
};

describe('SafeCSKH P2.7 — Agent Workload Balancing (WIP Cap / Round-Robin / Claim-Next) & Multi-Replica Lifecycle Scheduler (PGlite)', () => {
  const testDataDir = resolve(
    process.cwd(),
    '../../.project-data/tmp',
    `p27-workload-spec-${randomUUID().slice(0, 8)}`,
  );
  const internalSecret = 'p27-workload-internal-secret';
  const piiSecret = 'p27-workload-kek-secret';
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
      error?: {
        code?: string;
        message?: string;
        details?: Record<string, unknown>;
      };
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
      error?: {
        code?: string;
        message?: string;
        details?: Record<string, unknown>;
      };
    };
    return { status: res.status, json };
  }

  async function createStorefrontGuestSession(guestId: string): Promise<string> {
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

  async function escalateStorefrontSession(
    sessionId: string,
    guestId: string,
    options: {
      reason?: string;
      orderCode?: string;
      orderStatus?: string;
      paymentStatus?: string;
      orderTotalVnd?: number;
    } = {},
  ): Promise<ChatSessionDTO> {
    const res = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      `/internal/chatbot/storefront/sessions/${sessionId}/handover`,
      {
        body: {
          guestSessionId: guestId,
          reason: options.reason ?? 'Khách hàng yêu cầu gặp chuyên viên CSKH',
          orderCode: options.orderCode,
          orderStatus: options.orderStatus,
          paymentStatus: options.paymentStatus,
          orderTotalVnd: options.orderTotalVnd,
        },
        headers: { 'x-guest-session-id': guestId },
      },
    );
    expect(res.status).toBe(200);
    return res.json.data!.session;
  }

  async function setAgentPresence(params: {
    agentId: string;
    agentName: string;
    role: Role;
    status: ChatAgentPresenceStatus;
    wipCap?: number;
    autoDrainQueue?: boolean;
    endpoint?: '/internal/chatbot/admin/agents/presence' | '/v1/chatbot/agents/presence';
  }): Promise<ChatAgentWorkloadDto> {
    const res = await reqJson<ChatAgentWorkloadDto>(
      'POST',
      params.endpoint ?? '/internal/chatbot/admin/agents/presence',
      {
        body: {
          status: params.status,
          ...(params.wipCap !== undefined ? { wipCap: params.wipCap } : {}),
          ...(params.autoDrainQueue !== undefined
            ? { autoDrainQueue: params.autoDrainQueue }
            : {}),
          agentName: params.agentName,
        },
        headers: {
          'x-actor-id': params.agentId,
          'x-actor-roles': params.role,
        },
      },
    );
    expect(res.status).toBe(200);
    return res.json.data!;
  }

  async function clearAllAgentsOffline(agentIds: readonly string[]): Promise<void> {
    for (const id of agentIds) {
      await app.redisCache.removeAgentPresence(id);
    }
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
        redisUrl: 'redis://127.0.0.1:1', // offline Redis -> tests deterministic fallback
        ragVectorDatabaseUrl: '',
        ragDataDirRoot: testDataDir,
        ragDbName: 'rag_vector_db_p27_workload',
        ollamaOfflineMode: true,
        internalServiceSecret: internalSecret,
        piiEncryptionSecret: piiSecret,
        piiRetentionIntervalMs: 0,
      },
      {
        disableHttpRealtimeCallback: true,
        lifecycleSweepIntervalMs: 0,
        onRealtimeEvent: (ev) => {
          emittedEvents.push(ev as RealtimeEventWithRouting);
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
        updatedBy: 'p27-spec-seed',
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
  // 0. Idempotent P2.7 Schema Migration, transactionalDbConnections === 0 & Redis Key Isolation
  // ===========================================================================
  it('applies P2.7 schema idempotently, preserves transactionalDbConnections === 0, and isolates workload/job keys from flushByPrefix()', async () => {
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
    for (const col of [
      'evidence_reminder_sent_at',
      'sla_warning_sent_at',
      'last_ai_confidence',
      'auto_assigned_by_round_robin',
      'assigned_agent_name',
      'closed_at',
    ]) {
      expect(cols.has(col)).toBe(true);
    }

    const idxRes = await db.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE tablename = 'chat_sessions'`,
    );
    const idxNames = new Set(idxRes.rows.map((r) => r.indexname));
    expect(idxNames.has('idx_chat_sessions_lifecycle_timeouts')).toBe(true);

    // Redis key isolation: flushByPrefix() clears copilot:cache:* ONLY and preserves presence/WIP/jobs/locks!
    await app.redisCache.setJson('isolation_probe', { ok: true }, 120);
    await app.redisCache.upsertAgentPresence({
      agentId: 'agent-isolation-probe',
      agentName: 'Probe Agent',
      status: ChatAgentPresenceStatus.ONLINE,
      wipCap: DEFAULT_AGENT_WIP_CAP,
      channelScope: ChatAgentChannelScope.STOREFRONT_ONLY,
      lastHeartbeatAt: new Date().toISOString(),
    });
    await app.redisCache.setAgentWipCount('agent-isolation-probe', 3);
    await app.redisCache.scheduleDelayedJob(
      CHAT_LIFECYCLE_DELAYED_QUEUES.EVIDENCE_REMIND,
      'evidence-remind:probe-1',
      1000,
    );
    const locked = await app.redisCache.acquireDistributedLock(
      'probe-lock',
      'owner-1',
      60,
    );
    expect(locked).toBe(true);

    await app.redisCache.flushByPrefix();

    expect((await app.redisCache.getJson('isolation_probe')).value).toBeNull();
    expect(
      (await app.redisCache.getAgentPresence('agent-isolation-probe'))?.agentId,
    ).toBe('agent-isolation-probe');
    expect(await app.redisCache.getAgentWipCount('agent-isolation-probe')).toBe(3);
    expect(
      await app.redisCache.pollDueDelayedJobs(
        CHAT_LIFECYCLE_DELAYED_QUEUES.EVIDENCE_REMIND,
        2000,
      ),
    ).toContain('evidence-remind:probe-1');
    // Lock still held -> second owner cannot acquire, wrong owner cannot release
    expect(
      await app.redisCache.acquireDistributedLock('probe-lock', 'owner-2', 60),
    ).toBe(false);
    await app.redisCache.releaseDistributedLock('probe-lock', 'owner-2');
    expect(
      await app.redisCache.acquireDistributedLock('probe-lock', 'owner-2', 60),
    ).toBe(false);
    await app.redisCache.releaseDistributedLock('probe-lock', 'owner-1');
    expect(
      await app.redisCache.acquireDistributedLock('probe-lock', 'owner-2', 60),
    ).toBe(true);

    // Cleanup probes
    await app.redisCache.releaseDistributedLock('probe-lock', 'owner-2');
    await app.redisCache.cancelDelayedJob(
      CHAT_LIFECYCLE_DELAYED_QUEUES.EVIDENCE_REMIND,
      'evidence-remind:probe-1',
    );
    await app.redisCache.removeAgentPresence('agent-isolation-probe');
  });

  // ===========================================================================
  // 1. Agent Presence + WIP Cap Enforcement (wipCap = 2, NEVER overflows cap!)
  // ===========================================================================
  it('enforces WIP Cap (wipCap = 2): agent A gets 2 sessions, 3rd escalates to agent B, 5th stays unassigned when both hit cap', async () => {
    const agentA = 'wip-agent-a';
    const agentB = 'wip-agent-b';

    try {
      // Only agent A online initially (wipCap = 2)
      const presenceA = await setAgentPresence({
        agentId: agentA,
        agentName: 'CSKH Mai Anh',
        role: Role.ORDER_STAFF,
        status: ChatAgentPresenceStatus.ONLINE,
        wipCap: 2,
      });
      expect(presenceA.wipCap).toBe(2);
      expect(presenceA.activeWipCount).toBe(0);
      expect(presenceA.availableSlots).toBe(2);
      expect(presenceA.channelScope).toBe(ChatAgentChannelScope.STOREFRONT_ONLY);

      // Escalate session 1 & session 2 -> Zero-Click Direct Push assigns both to agent A (WIP 2/2, AGENT_HANDLING)
      const g1 = `g_wip1_${randomUUID().slice(0, 6)}`;
      const s1 = await createStorefrontGuestSession(g1);
      const esc1 = await escalateStorefrontSession(s1, g1, { reason: 'Cần hỗ trợ đơn #1' });
      expect(esc1.status).toBe(ChatSessionStatus.AGENT_HANDLING);
      expect(esc1.aiMuted).toBe(true);
      expect(esc1.assignedAgentId).toBe(agentA);
      expect(esc1.assignedAgentName).toBe('CSKH Mai Anh');
      expect(esc1.autoAssignedByRoundRobin).toBe(true);
      expect(esc1.firstAgentReplyAt).toBeNull();

      const g2 = `g_wip2_${randomUUID().slice(0, 6)}`;
      const s2 = await createStorefrontGuestSession(g2);
      const esc2 = await escalateStorefrontSession(s2, g2, { reason: 'Cần hỗ trợ đơn #2' });
      expect(esc2.assignedAgentId).toBe(agentA);
      expect(esc2.autoAssignedByRoundRobin).toBe(true);
      expect(await app.redisCache.getAgentWipCount(agentA)).toBe(2);

      // Verify AUTO_ASSIGNED_DIRECT_PUSH handover event persisted
      const detail1 = await reqJson<ChatSessionDetailDTO>(
        'GET',
        `/internal/chatbot/admin/sessions/${s1}`,
        { headers: { 'x-actor-roles': Role.SUPER_ADMIN } },
      );
      expect(
        detail1.json.data!.handoverEvents.some(
          (ev) => ev.eventType === ChatHandoverEventType.AUTO_ASSIGNED_DIRECT_PUSH,
        ),
      ).toBe(true);

      // Bring agent B online via `/v1/chatbot/agents/presence` alias (wipCap = 2)
      const presenceB = await setAgentPresence({
        agentId: agentB,
        agentName: 'CSKH Bảo Long',
        role: Role.ORDER_STAFF,
        status: ChatAgentPresenceStatus.ONLINE,
        wipCap: 2,
        endpoint: '/v1/chatbot/agents/presence',
      });
      expect(presenceB.wipCap).toBe(2);
      expect(presenceB.availableSlots).toBe(2);

      // Escalate session 3 & session 4 -> agent A is full (2/2), so BOTH go to agent B!
      const g3 = `g_wip3_${randomUUID().slice(0, 6)}`;
      const s3 = await createStorefrontGuestSession(g3);
      const esc3 = await escalateStorefrontSession(s3, g3, { reason: 'Cần hỗ trợ đơn #3' });
      expect(esc3.assignedAgentId).toBe(agentB);
      expect(esc3.assignedAgentName).toBe('CSKH Bảo Long');
      expect(esc3.autoAssignedByRoundRobin).toBe(true);

      const g4 = `g_wip4_${randomUUID().slice(0, 6)}`;
      const s4 = await createStorefrontGuestSession(g4);
      const esc4 = await escalateStorefrontSession(s4, g4, { reason: 'Cần hỗ trợ đơn #4' });
      expect(esc4.assignedAgentId).toBe(agentB);
      expect(esc4.autoAssignedByRoundRobin).toBe(true);

      // Escalate session 5 -> BOTH agents at cap (2/2) -> MUST stay UNASSIGNED (never overflows cap!)
      const g5 = `g_wip5_${randomUUID().slice(0, 6)}`;
      const s5 = await createStorefrontGuestSession(g5);
      const esc5 = await escalateStorefrontSession(s5, g5, { reason: 'Cần hỗ trợ đơn #5' });
      expect(esc5.status).toBe(ChatSessionStatus.ESCALATED_TO_HUMAN);
      expect(esc5.assignedAgentId).toBeNull();
      expect(esc5.autoAssignedByRoundRobin).toBe(false);

      // Roster summary via BOTH `/internal/chatbot/admin/agents/workload` & `/v1/chatbot/agents/workload`
      for (const path of [
        '/internal/chatbot/admin/agents/workload',
        '/v1/chatbot/agents/workload',
      ]) {
        const rosterRes = await reqJson<ChatAgentRosterSummaryDto>('GET', path, {
          headers: { 'x-actor-roles': Role.SUPER_ADMIN },
        });
        expect(rosterRes.status).toBe(200);
        const roster = rosterRes.json.data!;
        expect(roster.defaultWipCap).toBe(DEFAULT_AGENT_WIP_CAP);
        expect(roster.totalOnlineAgents).toBe(2);
        expect(roster.totalActiveWip).toBe(4);
        expect(roster.totalWipCapacity).toBe(4);
        expect(roster.totalAvailableSlots).toBe(0);
      }

      // Cleanup sessions so subsequent tests have a clean queue
      for (const sid of [s1, s2, s3, s4, s5]) {
        await app.chatSessionService.closeSession(sid, {
          actorId: 'test-cleanup',
          actorRole: Role.SUPER_ADMIN,
        });
      }
    } finally {
      await clearAllAgentsOffline([agentA, agentB]);
    }
  });

  // ===========================================================================
  // 2. Least-Loaded Round-Robin Fairness & Channel Boundary (`ORDER_STAFF` vs `ADMIN_OPS`)
  // ===========================================================================
  it('balances load fairly via Least-Loaded Round-Robin and enforces STOREFRONT_ONLY channel boundary for ORDER_STAFF', async () => {
    const orderStaffId = 'rr-order-staff-01';
    const superAdminId = 'rr-super-admin-01';
    const awayAgentId = 'rr-away-agent-01';

    try {
      await setAgentPresence({
        agentId: orderStaffId,
        agentName: 'NV Đơn Hàng Lan',
        role: Role.ORDER_STAFF,
        status: ChatAgentPresenceStatus.ONLINE,
        wipCap: 3,
      });
      await setAgentPresence({
        agentId: superAdminId,
        agentName: 'Super Admin Minh',
        role: Role.SUPER_ADMIN,
        status: ChatAgentPresenceStatus.ONLINE,
        wipCap: 3,
      });
      await setAgentPresence({
        agentId: awayAgentId,
        agentName: 'CSKH Tạm Nghỉ',
        role: Role.ORDER_STAFF,
        status: ChatAgentPresenceStatus.AWAY,
        wipCap: 5,
      });

      // Verify channel boundary on GET /agents/workload
      const adminOpsRoster = await reqJson<ChatAgentRosterSummaryDto>(
        'GET',
        '/internal/chatbot/admin/agents/workload?channel=ADMIN_OPS',
        { headers: { 'x-actor-roles': Role.SUPER_ADMIN } },
      );
      expect(adminOpsRoster.status).toBe(200);
      expect(adminOpsRoster.json.data!.agents.map((a) => a.agentId)).toEqual([
        superAdminId,
      ]);

      // ORDER_STAFF requesting ADMIN_OPS workload -> 403 FORBIDDEN
      const staffForbidden = await reqJson(
        'GET',
        '/internal/chatbot/admin/agents/workload?channel=ADMIN_OPS',
        { headers: { 'x-actor-roles': Role.ORDER_STAFF } },
      );
      expect(staffForbidden.status).toBe(403);

      // STOREFRONT roster includes BOTH STOREFRONT_ONLY + ALL_CHANNELS + counts AWAY agent properly
      const sfRoster = await reqJson<ChatAgentRosterSummaryDto>(
        'GET',
        '/internal/chatbot/admin/agents/workload?channel=STOREFRONT',
        { headers: { 'x-actor-roles': Role.ORDER_STAFF } },
      );
      expect(sfRoster.status).toBe(200);
      expect(sfRoster.json.data!.totalOnlineAgents).toBe(2);
      expect(sfRoster.json.data!.totalAwayAgents).toBe(1);

      // Escalate 3 STOREFRONT sessions -> Least-Loaded Round-Robin MUST alternate between the 2 ONLINE agents
      // (NEVER assign AWAY agent!)
      const assignedSequence: Array<string | null> = [];
      const createdIds: string[] = [];
      for (let i = 0; i < 3; i += 1) {
        const g = `g_rr_${i}_${randomUUID().slice(0, 6)}`;
        const sid = await createStorefrontGuestSession(g);
        createdIds.push(sid);
        const esc = await escalateStorefrontSession(sid, g, {
          reason: `Yêu cầu Round-Robin #${i + 1}`,
        });
        assignedSequence.push(esc.assignedAgentId ?? null);
      }

      // First 2 go 1 each (tie-break agentId ASC -> orderStaffId then superAdminId)
      expect(assignedSequence[0]).toBe(orderStaffId);
      expect(assignedSequence[1]).toBe(superAdminId);
      // 3rd goes back to orderStaffId (both have WIP 1, orderStaffId has older lastAssignedAt!)
      expect(assignedSequence[2]).toBe(orderStaffId);
      expect(assignedSequence).not.toContain(awayAgentId);

      // Channel boundary proof for ADMIN_MCP / ADMIN_OPS:
      // Even when ORDER_STAFF has lower load (e.g. if we close ORDER_STAFF's sessions so WIP=0 while SUPER_ADMIN has WIP=1),
      // selectLeastLoadedAgent(ChatChannel.ADMIN_MCP) MUST NEVER pick ORDER_STAFF!
      await app.chatSessionService.closeSession(createdIds[0], {
        actorId: 'test-cleanup',
        actorRole: Role.SUPER_ADMIN,
      });
      await app.chatSessionService.closeSession(createdIds[2], {
        actorId: 'test-cleanup',
        actorRole: Role.SUPER_ADMIN,
      });

      const selectedForAdminOps =
        await app.chatSessionService.selectLeastLoadedAgent(ChatChannel.ADMIN_MCP);
      expect(selectedForAdminOps?.agentId).toBe(superAdminId);
      expect(selectedForAdminOps?.channelScope).toBe(ChatAgentChannelScope.ALL_CHANNELS);

      // Even if SUPER_ADMIN goes OFFLINE, ORDER_STAFF (STOREFRONT_ONLY) MUST NEVER be selected for ADMIN_MCP!
      await setAgentPresence({
        agentId: superAdminId,
        agentName: 'Super Admin Minh',
        role: Role.SUPER_ADMIN,
        status: ChatAgentPresenceStatus.OFFLINE,
      });
      const noneForAdminOps =
        await app.chatSessionService.selectLeastLoadedAgent(ChatChannel.ADMIN_MCP);
      expect(noneForAdminOps).toBeNull();

      await app.chatSessionService.closeSession(createdIds[1], {
        actorId: 'test-cleanup',
        actorRole: Role.SUPER_ADMIN,
      });
    } finally {
      await clearAllAgentsOffline([orderStaffId, superAdminId, awayAgentId]);
    }
  });

  // ===========================================================================
  // 3. Atomic `claimNextPrioritySession`: Priority+SLA FIFO, Concurrent No-Collision,
  //    `409 WIP_CAP_REACHED`, `QUEUE_EMPTY`, & Redis WIP Refresh on Close/Release
  // ===========================================================================
  it('claims highest-priority + oldest-SLA session atomically without collision, enforces 409 WIP_CAP_REACHED, returns QUEUE_EMPTY, and syncs WIP on close/release', async () => {
    const claimer1 = 'atomic-claimer-1';
    const claimer2 = 'atomic-claimer-2';
    const db = await app.ragService.getRagDbClient();

    try {
      // Ensure NO online agents while creating sessions so all 3 wait unassigned in queue
      const gLow = `g_cl_low_${randomUUID().slice(0, 6)}`;
      const sLow = await createStorefrontGuestSession(gLow);
      await escalateStorefrontSession(sLow, gLow, { reason: 'Tư vấn phối màu nhẹ nhàng' });

      const gUrgNew = `g_cl_unew_${randomUUID().slice(0, 6)}`;
      const sUrgNew = await createStorefrontGuestSession(gUrgNew);
      await escalateStorefrontSession(sUrgNew, gUrgNew, {
        reason: 'Đã trừ tiền nhưng đơn bị hủy mới',
        orderCode: 'ORD-CL-NEW',
        orderStatus: 'CANCELLED',
        paymentStatus: 'PAID',
        orderTotalVnd: 1_500_000,
      });

      const gUrgOld = `g_cl_uold_${randomUUID().slice(0, 6)}`;
      const sUrgOld = await createStorefrontGuestSession(gUrgOld);
      await escalateStorefrontSession(sUrgOld, gUrgOld, {
        reason: 'Đã trừ tiền nhưng đơn bị hủy cũ hơn',
        orderCode: 'ORD-CL-OLD',
        orderStatus: 'CANCELLED',
        paymentStatus: 'PAID',
        orderTotalVnd: 1_800_000,
      });

      // Backdate sUrgOld's sla_due_at & escalated_at by 3 minutes so it strictly precedes sUrgNew
      await db.query(
        `UPDATE chat_sessions
         SET sla_due_at = NOW() + INTERVAL '2 minutes',
             escalated_at = NOW() - INTERVAL '3 minutes'
         WHERE id = $1`,
        [sUrgOld],
      );
      await db.query(
        `UPDATE chat_sessions
         SET sla_due_at = NOW() + INTERVAL '5 minutes',
             escalated_at = NOW() - INTERVAL '1 minute'
         WHERE id = $1`,
        [sUrgNew],
      );

      // Register claimer-1 (wipCap = 1) and claimer-2 (wipCap = 2) with autoDrainQueue: false
      // so we test manual /claim-next concurrency deterministically
      await setAgentPresence({
        agentId: claimer1,
        agentName: 'CSKH Hương',
        role: Role.ORDER_STAFF,
        status: ChatAgentPresenceStatus.ONLINE,
        wipCap: 1,
        autoDrainQueue: false,
      });
      await setAgentPresence({
        agentId: claimer2,
        agentName: 'CSKH Tuấn',
        role: Role.ORDER_STAFF,
        status: ChatAgentPresenceStatus.ONLINE,
        wipCap: 2,
        autoDrainQueue: false,
      });

      const eventsBefore = emittedEvents.length;

      // Concurrent claims by 2 agents -> MUST NOT collide on the same session!
      const [c1, c2] = await Promise.all([
        reqJson<ClaimNextPrioritySessionResponse>(
          'POST',
          '/internal/chatbot/admin/sessions/claim-next',
          {
            body: { channel: ChatChannel.STOREFRONT, agentName: 'CSKH Hương' },
            headers: {
              'x-actor-id': claimer1,
              'x-actor-roles': Role.ORDER_STAFF,
            },
          },
        ),
        reqJson<ClaimNextPrioritySessionResponse>(
          'POST',
          '/v1/chatbot/sessions/claim-next',
          {
            body: { channel: ChatChannel.STOREFRONT, agentName: 'CSKH Tuấn' },
            headers: {
              'x-actor-id': claimer2,
              'x-actor-roles': Role.ORDER_STAFF,
            },
          },
        ),
      ]);

      expect(c1.status).toBe(200);
      expect(c2.status).toBe(200);
      expect(c1.json.data!.claimed).toBe(true);
      expect(c2.json.data!.claimed).toBe(true);
      expect(c1.json.data!.reason).toBe(ClaimNextPrioritySessionReason.CLAIMED);
      expect(c2.json.data!.reason).toBe(ClaimNextPrioritySessionReason.CLAIMED);

      const claimedId1 = c1.json.data!.session!.id;
      const claimedId2 = c2.json.data!.session!.id;
      expect(claimedId1).not.toBe(claimedId2);
      expect(new Set([claimedId1, claimedId2])).toEqual(new Set([sUrgOld, sUrgNew]));
      // Both claimed sessions are AGENT_HANDLING + 1-way locked (DB + Redis)
      expect(c1.json.data!.session!.status).toBe(ChatSessionStatus.AGENT_HANDLING);
      expect(c1.json.data!.session!.handoverLockedOneWay).toBe(true);
      expect(await app.redisCache.isHandoverOneWayLocked(claimedId1)).toBe(true);
      expect(await app.redisCache.isHandoverOneWayLocked(claimedId2)).toBe(true);

      // Verify HANDOVER_TAKEN realtime event emitted for both claimed sessions
      const takenEvents = emittedEvents
        .slice(eventsBefore)
        .filter((e) => e.event === CHAT_SOCKET_EVENTS.HANDOVER_TAKEN);
      expect(takenEvents.length).toBeGreaterThanOrEqual(2);

      // claimer-1 is now at WIP 1/1 -> MUST receive 409 WIP_CAP_REACHED!
      const capHit = await reqJson(
        'POST',
        '/internal/chatbot/admin/sessions/claim-next',
        {
          body: { channel: ChatChannel.STOREFRONT, bypassWipCap: true }, // non-SUPER_ADMIN bypass MUST be ignored!
          headers: {
            'x-actor-id': claimer1,
            'x-actor-roles': Role.ORDER_STAFF,
          },
        },
      );
      expect(capHit.status).toBe(409);
      expect(capHit.json.error?.code).toBe('WIP_CAP_REACHED');
      expect(capHit.json.error?.details?.reason).toBe(
        ClaimNextPrioritySessionReason.WIP_CAP_REACHED,
      );
      expect(
        (capHit.json.error?.details?.agentWorkload as ChatAgentWorkloadDto | undefined)
          ?.activeWipCount,
      ).toBe(1);

      // Close claimer-1's session (with autoDrainQueue: false so we test manual /claim-next on sLow)
      const closeRes = await reqJson(
        'POST',
        `/internal/chatbot/admin/sessions/${claimedId1}/close`,
        {
          body: { reason: 'Đã giải quyết hoàn tất', autoDrainQueue: false },
          headers: { 'x-actor-id': claimer1, 'x-actor-roles': Role.ORDER_STAFF },
        },
      );
      expect(closeRes.status).toBe(200);
      expect(await app.redisCache.getAgentWipCount(claimer1)).toBe(0);

      const claimLow = await reqJson<ClaimNextPrioritySessionResponse>(
        'POST',
        '/internal/chatbot/admin/sessions/claim-next',
        {
          body: { channel: ChatChannel.STOREFRONT },
          headers: { 'x-actor-id': claimer1, 'x-actor-roles': Role.ORDER_STAFF },
        },
      );
      expect(claimLow.status).toBe(200);
      expect(claimLow.json.data!.claimed).toBe(true);
      expect(claimLow.json.data!.session!.id).toBe(sLow);
      expect(await app.redisCache.getAgentWipCount(claimer1)).toBe(1);

      // Queue is now empty -> claimer-2 (WIP 1/2) gets QUEUE_EMPTY cleanly!
      const emptyRes = await reqJson<ClaimNextPrioritySessionResponse>(
        'POST',
        '/internal/chatbot/admin/sessions/claim-next',
        {
          body: { channel: ChatChannel.STOREFRONT },
          headers: { 'x-actor-id': claimer2, 'x-actor-roles': Role.ORDER_STAFF },
        },
      );
      expect(emptyRes.status).toBe(200);
      expect(emptyRes.json.data!.claimed).toBe(false);
      expect(emptyRes.json.data!.session).toBeNull();
      expect(emptyRes.json.data!.reason).toBe(
        ClaimNextPrioritySessionReason.QUEUE_EMPTY,
      );

      // Verify releaseToAi refreshes WIP on a non-locked session too
      const gRel = `g_rel_${randomUUID().slice(0, 6)}`;
      const sRel = await createStorefrontGuestSession(gRel);
      await app.chatSessionService.takeoverSession(sRel, {
        agentId: claimer2,
        agentName: 'CSKH Tuấn',
        actorRole: Role.ORDER_STAFF,
      });
      expect(await app.redisCache.getAgentWipCount(claimer2)).toBe(2);
      await app.chatSessionService.releaseToAi(sRel, {
        actorId: claimer2,
        actorRole: Role.ORDER_STAFF,
      });
      expect(await app.redisCache.getAgentWipCount(claimer2)).toBe(1);

      // Close remaining open sessions
      for (const sid of [claimedId2, sLow, sRel]) {
        await app.chatSessionService.closeSession(sid, {
          actorId: 'test-cleanup',
          actorRole: Role.SUPER_ADMIN,
        });
      }
      expect(await app.redisCache.getAgentWipCount(claimer1)).toBe(0);
      expect(await app.redisCache.getAgentWipCount(claimer2)).toBe(0);
    } finally {
      await clearAllAgentsOffline([claimer1, claimer2]);
    }
  });

  // ===========================================================================
  // 4. Multi-Replica Idempotency Proof (`replica-A` + `replica-B` concurrent sweep)
  // ===========================================================================
  it('guarantees strict multi-replica idempotency (EXACTLY 1 reminder, 1 24h expire, 1 30m idle close, 1 admin-only SLA warning) when replica-A & replica-B sweep concurrently', async () => {
    const db = await app.ragService.getRagDbClient();
    const T = Date.now() + 60_000; // Deterministic sweep anchor timestamp

    // Session 1: WAITING_EVIDENCE at T - 16m (due for 15m reminder ONLY)
    const gRem = `g_rem15_${randomUUID().slice(0, 6)}`;
    const sRem = await createStorefrontGuestSession(gRem);
    await db.query(
      `UPDATE chat_sessions
       SET status = 'WAITING_EVIDENCE',
           evidence_requested_at = $2::timestamptz,
           evidence_reminder_sent_at = NULL
       WHERE id = $1`,
      [sRem, new Date(T - 16 * 60_000).toISOString()],
    );
    await app.chatLifecycleScheduler.scheduleWaitingEvidenceJobs(
      sRem,
      T - 16 * 60_000,
    );

    // Session 2: WAITING_EVIDENCE at T - 25h (due for 24h auto-close ONLY)
    const gExp = `g_exp24_${randomUUID().slice(0, 6)}`;
    const sExp = await createStorefrontGuestSession(gExp);
    await db.query(
      `UPDATE chat_sessions
       SET status = 'WAITING_EVIDENCE',
           ai_muted = TRUE,
           evidence_requested_at = $2::timestamptz,
           evidence_reminder_sent_at = $3::timestamptz
       WHERE id = $1`,
      [
        sExp,
        new Date(T - 25 * 60 * 60_000).toISOString(),
        new Date(T - 24 * 60 * 60_000).toISOString(),
      ],
    );
    await app.chatLifecycleScheduler.scheduleWaitingEvidenceJobs(
      sExp,
      T - 25 * 60 * 60_000,
    );

    // Session 3: ACTIVE high-confidence (>= 0.72), non-locked, idle 31m (due for 30m auto-close)
    const gIdle = `g_idle30_${randomUUID().slice(0, 6)}`;
    const sIdle = await createStorefrontGuestSession(gIdle);
    await db.query(
      `UPDATE chat_sessions
       SET status = 'ACTIVE',
           handover_locked_one_way = FALSE,
           last_ai_confidence = 0.880,
           last_message_at = $2::timestamptz
       WHERE id = $1`,
      [sIdle, new Date(T - 31 * 60_000).toISOString()],
    );
    await app.chatLifecycleScheduler.scheduleActiveIdleJob(sIdle, T - 31 * 60_000);

    // Session 4: ESCALATED_TO_HUMAN, first_agent_reply_at IS NULL, sla_due_at = T + 90s (due for 2m SLA warning!)
    const gSla = `g_sla2m_${randomUUID().slice(0, 6)}`;
    const sSla = await createStorefrontGuestSession(gSla);
    await escalateStorefrontSession(sSla, gSla, {
      reason: 'Đơn lỗi cần phản hồi gấp',
      orderCode: 'ORD-SLA-WARN',
      orderStatus: 'CANCELLED',
      paymentStatus: 'PAID',
      orderTotalVnd: 2_500_000,
    });
    await db.query(
      `UPDATE chat_sessions
       SET sla_due_at = $2::timestamptz,
           sla_warning_sent_at = NULL,
           first_agent_reply_at = NULL
       WHERE id = $1`,
      [sSla, new Date(T + 90_000).toISOString()],
    );

    // Two independent replicas sharing the SAME DB & RedisSemanticCache!
    const schedLogger = createLogger('mcp-copilot-p27-test');
    const schedA = new ChatLifecycleScheduler(
      app.ragService,
      app.redisCache,
      app.chatSessionService,
      schedLogger,
      { replicaId: 'replica-A', sweepIntervalMs: 0 },
    );
    const schedB = new ChatLifecycleScheduler(
      app.ragService,
      app.redisCache,
      app.chatSessionService,
      schedLogger,
      { replicaId: 'replica-B', sweepIntervalMs: 0 },
    );

    const eventsBefore = emittedEvents.length;
    const [resA, resB] = await Promise.all([
      schedA.runSweepNow(T),
      schedB.runSweepNow(T),
    ]);

    expect(resA.evidenceRemindersSent + resB.evidenceRemindersSent).toBe(1);
    expect(resA.evidenceExpiredAutoClosed + resB.evidenceExpiredAutoClosed).toBe(1);
    expect(resA.activeIdleAutoClosed + resB.activeIdleAutoClosed).toBe(1);
    expect(resA.slaWarningsSent + resB.slaWarningsSent).toBe(1);

    const sweepEvents = emittedEvents.slice(eventsBefore);

    // Verify Session 1 (15m reminder): EXACTLY 1 reminder message + 1 handover event + 1 chat:message broadcast
    const remDetail = await app.chatSessionService.getSessionDetail(sRem);
    expect(remDetail.session.status).toBe(ChatSessionStatus.WAITING_EVIDENCE);
    expect(remDetail.session.evidenceReminderSentAt).toBeTruthy();
    expect(
      remDetail.handoverEvents.filter(
        (e) => e.eventType === ChatHandoverEventType.EVIDENCE_REMINDER_SENT,
      ),
    ).toHaveLength(1);
    expect(
      remDetail.messages.filter((m) => m.senderType === 'SYSTEM'),
    ).toHaveLength(1);
    expect(
      sweepEvents.filter(
        (e) => e.sessionId === sRem && e.event === CHAT_SOCKET_EVENTS.MESSAGE,
      ),
    ).toHaveLength(1);

    // Verify Session 2 (24h expire): AUTO_RESOLVED, aiMuted === false, closed_at set, EXACTLY 1 AUTO_CLOSED_INACTIVE + SESSION_CLOSED
    const expDetail = await app.chatSessionService.getSessionDetail(sExp);
    expect(expDetail.session.status).toBe(ChatSessionStatus.AUTO_RESOLVED);
    expect(expDetail.session.aiMuted).toBe(false);
    expect(
      expDetail.handoverEvents.filter(
        (e) => e.eventType === ChatHandoverEventType.AUTO_CLOSED_INACTIVE,
      ),
    ).toHaveLength(1);
    const expClosedRow = await db.query<{ closed_at: string | Date | null }>(
      'SELECT closed_at FROM chat_sessions WHERE id = $1',
      [sExp],
    );
    expect(expClosedRow.rows[0]?.closed_at).toBeTruthy();
    expect(
      sweepEvents.filter(
        (e) => e.sessionId === sExp && e.event === CHAT_SOCKET_EVENTS.SESSION_CLOSED,
      ),
    ).toHaveLength(1);

    // Verify Session 3 (30m ACTIVE idle): AUTO_RESOLVED, closed_at set, EXACTLY 1 AUTO_CLOSED_INACTIVE + SESSION_CLOSED
    const idleDetail = await app.chatSessionService.getSessionDetail(sIdle);
    expect(idleDetail.session.status).toBe(ChatSessionStatus.AUTO_RESOLVED);
    expect(
      idleDetail.handoverEvents.filter(
        (e) => e.eventType === ChatHandoverEventType.AUTO_CLOSED_INACTIVE,
      ),
    ).toHaveLength(1);
    expect(
      sweepEvents.filter(
        (e) => e.sessionId === sIdle && e.event === CHAT_SOCKET_EVENTS.SESSION_CLOSED,
      ),
    ).toHaveLength(1);

    // Verify Session 4 (2m SLA warning): EXACTLY 1 SLA_WARNING_TRIGGERED + 1 chat:sla:warning with broadcastToAdminQueue=true & broadcastToSessionRoom=false!
    const slaDetail = await app.chatSessionService.getSessionDetail(sSla);
    expect(slaDetail.session.slaWarningSentAt).toBeTruthy();
    expect(slaDetail.session.slaWarningActive).toBe(true);
    expect(slaDetail.session.priorityTier).toBe(ChatPriorityTier.URGENT);
    expect(
      slaDetail.handoverEvents.filter(
        (e) => e.eventType === ChatHandoverEventType.SLA_WARNING_TRIGGERED,
      ),
    ).toHaveLength(1);
    const slaAlerts = sweepEvents.filter(
      (e) => e.sessionId === sSla && e.event === CHAT_SOCKET_EVENTS.SLA_WARNING,
    );
    expect(slaAlerts).toHaveLength(1);
    expect(slaAlerts[0].broadcastToAdminQueue).toBe(true);
    expect(slaAlerts[0].broadcastToSessionRoom).toBe(false);

    // Re-running via BOTH HTTP endpoints at T -> strictly 0 duplicates!
    for (const sweepPath of [
      '/internal/chatbot/admin/lifecycle/sweep',
      '/v1/chatbot/lifecycle/sweep',
    ]) {
      const replay = await reqJson<ChatLifecycleSweepResultDto>('POST', sweepPath, {
        body: { nowMs: T },
        headers: { 'x-actor-roles': Role.SUPER_ADMIN },
      });
      expect(replay.status).toBe(200);
      expect(replay.json.data!.evidenceRemindersSent).toBe(0);
      expect(replay.json.data!.evidenceExpiredAutoClosed).toBe(0);
      expect(replay.json.data!.activeIdleAutoClosed).toBe(0);
      expect(replay.json.data!.slaWarningsSent).toBe(0);
    }

    // Verify analytics summary exposes all new P2.7 metrics
    const analyticsRes = await reqJson<ChatbotAnalyticsSummaryDTO>(
      'GET',
      '/internal/chatbot/admin/analytics/summary?days=30',
      { headers: { 'x-actor-roles': Role.SUPER_ADMIN } },
    );
    expect(analyticsRes.status).toBe(200);
    const analytics = analyticsRes.json.data!;
    expect(analytics.slaWarningSessions).toBeGreaterThanOrEqual(1);
    expect(analytics.autoClosedInactiveSessions).toBeGreaterThanOrEqual(2);
    expect(typeof analytics.totalOnlineAgents).toBe('number');
    expect(typeof analytics.totalAgentWipActive).toBe('number');
    expect(typeof analytics.totalAgentWipCapacity).toBe('number');

    // Close open test sessions
    await app.chatSessionService.closeSession(sRem, {
      actorId: 'test-cleanup',
      actorRole: Role.SUPER_ADMIN,
    });
    await app.chatSessionService.closeSession(sSla, {
      actorId: 'test-cleanup',
      actorRole: Role.SUPER_ADMIN,
    });
  });

  // ===========================================================================
  // 5. Cancellation Proof: Valid Receipt or New Customer Message Cancels Scheduled Auto-Close
  // ===========================================================================
  it('cancels WAITING_EVIDENCE and ACTIVE idle timers when customer uploads a valid attachment or sends a new message', async () => {
    const db = await app.ragService.getRagDbClient();

    // --- Case 5A: WAITING_EVIDENCE cancelled by valid attachment upload (stays ACTIVE under Smart Handover) ---
    const gEv = `g_cancel_ev_${randomUUID().slice(0, 6)}`;
    const sEv = await createStorefrontGuestSession(gEv);

    // 1. Customer reports garment damage without photo -> enters WAITING_EVIDENCE & schedules evidence-remind + evidence-expire
    const waitMsgRes = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      `/internal/chatbot/storefront/sessions/${sEv}/messages`,
      {
        body: {
          message: 'Áo mới nhận bị rách đường may tay áo, để tôi chụp ảnh gửi ngay',
          guestSessionId: gEv,
        },
        headers: { 'x-guest-session-id': gEv },
      },
    );
    expect(waitMsgRes.status).toBe(200);
    expect(waitMsgRes.json.data!.session.status).toBe(ChatSessionStatus.WAITING_EVIDENCE);

    const future26h = Date.now() + 26 * 60 * 60_000;
    expect(
      await app.redisCache.pollDueDelayedJobs(
        CHAT_LIFECYCLE_DELAYED_QUEUES.EVIDENCE_REMIND,
        future26h,
      ),
    ).toContain(`evidence-remind:${sEv}`);
    expect(
      await app.redisCache.pollDueDelayedJobs(
        CHAT_LIFECYCLE_DELAYED_QUEUES.EVIDENCE_EXPIRE,
        future26h,
      ),
    ).toContain(`evidence-expire:${sEv}`);

    // 2. Customer uploads a valid clean garment photo -> cancels WAITING_EVIDENCE timers & returns cleanly to ACTIVE (no auto-escalation on upload)!
    const validRes = await reqJson<{ session: ChatSessionDTO; autoEscalated: boolean }>(
      'POST',
      `/internal/chatbot/sessions/${sEv}/attachments`,
      {
        body: {
          attachmentType: ChatAttachmentType.DAMAGE_PROOF,
          orderCode: 'ORD-CANCEL-100',
          minioBucket: 'atelier-private-tryon',
          minioObjectKey: `chat-receipts/${sEv}/clear-damage.png`,
          mimeType: 'image/png',
          byteSize: 24_576,
          phashHex: '13579bdf2468ace0',
          exifSuspicious: false,
          ocrMode: ReceiptOcrMode.SKIPPED,
          guestSessionId: gEv,
        },
        headers: { 'x-guest-session-id': gEv },
      },
    );
    expect(validRes.status).toBe(201);
    expect(validRes.json.data!.autoEscalated).toBe(false);
    expect(validRes.json.data!.session.status).toBe(ChatSessionStatus.ACTIVE);

    expect(
      await app.redisCache.pollDueDelayedJobs(
        CHAT_LIFECYCLE_DELAYED_QUEUES.EVIDENCE_REMIND,
        future26h,
      ),
    ).not.toContain(`evidence-remind:${sEv}`);
    expect(
      await app.redisCache.pollDueDelayedJobs(
        CHAT_LIFECYCLE_DELAYED_QUEUES.EVIDENCE_EXPIRE,
        future26h,
      ),
    ).not.toContain(`evidence-expire:${sEv}`);

    // Sweep at +16m (before 30m idle threshold) MUST NOT remind or auto-close sEv as WAITING_EVIDENCE!
    const sweepEv = await app.chatLifecycleScheduler.runSweepNow(Date.now() + 16 * 60_000);
    expect(sweepEv.evidenceRemindersSent).toBe(0);
    expect(sweepEv.evidenceExpiredAutoClosed).toBe(0);
    const sEvAfter = await app.chatSessionService.getSessionDetail(sEv);
    expect(sEvAfter.session.status).toBe(ChatSessionStatus.ACTIVE);

    // --- Case 5B: ACTIVE 30m idle timer cancelled by a new customer message ---
    const gMsg = `g_cancel_msg_${randomUUID().slice(0, 6)}`;
    const sMsg = await createStorefrontGuestSession(gMsg);

    // Turn 1: High-confidence FAQ question -> stamps last_ai_confidence >= 0.72 & schedules active-idle (+30m)
    const turn1 = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      `/internal/chatbot/storefront/sessions/${sMsg}/messages`,
      {
        body: {
          message: 'Chính sách đổi trả hoàn tiền trong bao nhiêu ngày tại TryVibe Atelier?',
          guestSessionId: gMsg,
        },
        headers: { 'x-guest-session-id': gMsg },
      },
    );
    expect(turn1.status).toBe(200);
    expect(turn1.json.data!.session.status).toBe(ChatSessionStatus.ACTIVE);

    const confRow = await db.query<{ last_ai_confidence: string | number | null }>(
      'SELECT last_ai_confidence FROM chat_sessions WHERE id = $1',
      [sMsg],
    );
    expect(Number(confRow.rows[0]?.last_ai_confidence ?? 0)).toBeGreaterThanOrEqual(0.72);

    const t0Plus31m = Date.now() + 31 * 60_000;
    expect(
      await app.redisCache.pollDueDelayedJobs(
        CHAT_LIFECYCLE_DELAYED_QUEUES.ACTIVE_IDLE,
        t0Plus31m,
      ),
    ).toContain(`active-idle:${sMsg}`);

    // Backdate turn 1 to 29 minutes ago and reschedule the initial active-idle job at t0 + 30m (= now + 1m)
    const t0Ms = Date.now() - 29 * 60_000;
    await db.query(
      `UPDATE chat_sessions SET last_message_at = $2::timestamptz WHERE id = $1`,
      [sMsg, new Date(t0Ms).toISOString()],
    );
    await app.chatLifecycleScheduler.scheduleActiveIdleJob(sMsg, t0Ms);
    const oldTimerDeadlineMs = t0Ms + 31 * 60_000; // = now + 2m (past old 30m deadline!)

    // Customer sends a new follow-up message (unresolved RAG MISS -> confidence < 0.72)
    // -> cancels the prior active-idle job, refreshes last_message_at = NOW(), and does NOT reschedule!
    const turn2 = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      `/internal/chatbot/storefront/sessions/${sMsg}/messages`,
      {
        body: {
          message: 'Quy định hoàn thuế phi trường cho du khách sao Hỏa là bao nhiêu phần trăm?',
          guestSessionId: gMsg,
        },
        headers: { 'x-guest-session-id': gMsg },
      },
    );
    expect(turn2.status).toBe(200);
    expect(turn2.json.data!.session.status).toBe(ChatSessionStatus.ACTIVE);

    // Delayed active-idle job was cancelled and NOT rescheduled (confidence < 0.72)!
    expect(
      await app.redisCache.pollDueDelayedJobs(
        CHAT_LIFECYCLE_DELAYED_QUEUES.ACTIVE_IDLE,
        t0Plus31m,
      ),
    ).not.toContain(`active-idle:${sMsg}`);

    // Sweep at old deadline (+2m from now, +31m from t0) -> MUST NOT prematurely auto-close sMsg!
    const sweepActive = await app.chatLifecycleScheduler.runSweepNow(oldTimerDeadlineMs);
    expect(sweepActive.activeIdleAutoClosed).toBe(0);
    const sMsgAfter = await app.chatSessionService.getSessionDetail(sMsg);
    expect(sMsgAfter.session.status).toBe(ChatSessionStatus.ACTIVE);

    // Follow-up high-confidence non-RMA turn pushes active-idle timer forward to now + 30m (so old deadline still does not close it!)
    const turn3 = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      `/internal/chatbot/storefront/sessions/${sMsg}/messages`,
      {
        body: {
          message: 'Hướng dẫn bảo quản và giặt là vải linen tại TryVibe Atelier?',
          guestSessionId: gMsg,
        },
        headers: { 'x-guest-session-id': gMsg },
      },
    );
    expect(turn3.status).toBe(200);
    const sweepTooEarly = await app.chatLifecycleScheduler.runSweepNow(oldTimerDeadlineMs);
    expect(sweepTooEarly.activeIdleAutoClosed).toBe(0);
    expect(
      (await app.chatSessionService.getSessionDetail(sMsg)).session.status,
    ).toBe(ChatSessionStatus.ACTIVE);
  });
});
