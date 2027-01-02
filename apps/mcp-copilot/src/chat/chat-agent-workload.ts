import { randomUUID } from 'node:crypto';
import {
  CHAT_SOCKET_EVENTS,
  ChatAgentChannelScope,
  ChatAgentPresenceStatus,
  ChatAutoDispatchReason,
  ChatChannel,
  ChatHandoverEventType,
  ChatMessageVisibility,
  ChatPriorityTier,
  ChatSenderType,
  ChatSessionDispatchMode,
  ChatSessionStatus,
  ClaimNextPrioritySessionReason,
  DEFAULT_AGENT_WIP_CAP,
  ErrorCode,
  MAX_AGENT_WIP_CAP,
  OmnichannelPlatform,
  Role,
  normalizeOmnichannelPlatform,
  toIso,
  toIsoNullable as toNullableIso,
  type AdminChatbotTabCounts,
  type ChatAgentRosterSummaryDto,
  type ChatAgentWorkloadDto,
  type ChatMessageDTO,
  type ChatSessionDTO,
  type ClaimNextPrioritySessionResponse,
  type InternalStaffSocketPresenceRequest,
} from '@atelier/contracts';
import type { RagVectorDbClient } from '../rag-service.js';
import type { RedisSemanticCache } from '../redis-cache.js';
import {
  CLOSED_STATUS_SQL_LIST,
  ChatSessionError,
  MAX_SYNCED_PRESENCE_IDS,
  NEEDS_ACTION_PREDICATE_SQL,
  STAFF_HEARTBEAT_ACTIVE_WINDOW_MS,
  buildAutoDispatchWhisperDossier,
  deriveAgentChannelScope,
  isAgentPermittedForChannel,
  mapHandoverRow,
  normalizeChatChannelInput,
  resolvePrimaryStaffRoleLabel,
  type AppendMessageTxParams,
  type EmitRealtimeEventParams,
  type HandoverEventDbRow,
  type SessionDbRow,
  type StaffPresenceDbRow,
} from './chat-row-mappers.js';

export class AgentWorkloadTracker {
  private lastRoundRobinAssignMs = 0;
  public readonly syncedPresenceIds = new Set<string>();

  public trackSyncedPresenceId(agentId: string): void {
    if (this.syncedPresenceIds.has(agentId)) {
      this.syncedPresenceIds.delete(agentId);
    } else {
      while (this.syncedPresenceIds.size >= MAX_SYNCED_PRESENCE_IDS) {
        const oldest = this.syncedPresenceIds.values().next().value;
        if (oldest === undefined) break;
        this.syncedPresenceIds.delete(oldest);
      }
    }
    this.syncedPresenceIds.add(agentId);
  }

  public nextMonotonicAssignedIso(): string {
    const nextMs = Math.max(Date.now(), this.lastRoundRobinAssignMs + 1);
    this.lastRoundRobinAssignMs = nextMs;
    return new Date(nextMs).toISOString();
  }
}

export interface AgentWorkloadServiceDeps {
  tracker: AgentWorkloadTracker;
  redisCache: RedisSemanticCache;
  getDb(): Promise<RagVectorDbClient>;
  getSessionRowById(sessionId: string): Promise<SessionDbRow | null>;
  toSessionDto(row: SessionDbRow): ChatSessionDTO;
  appendMessageTx(
    tx: Pick<RagVectorDbClient, 'query'>,
    params: AppendMessageTxParams,
  ): Promise<ChatMessageDTO>;
  cancelAllLifecycleTimers(sessionId: string): Promise<void>;
  emitRealtimeEvent(params: EmitRealtimeEventParams): Promise<boolean>;
}

export async function executeComputeTabCounts(
  db: Pick<RagVectorDbClient, 'query'>,
  scope: {
    channel?: ChatChannel;
    sourcePlatform?: OmnichannelPlatform | string;
    allowedChannels?: readonly ChatChannel[];
    currentAgentId?: string | null;
  } = {},
): Promise<AdminChatbotTabCounts> {
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (scope.channel) {
    params.push(scope.channel);
    conditions.push(`s.channel = $${params.length}`);
  }
  if (scope.sourcePlatform) {
    params.push(
      normalizeOmnichannelPlatform(
        scope.sourcePlatform,
        OmnichannelPlatform.WEB_STOREFRONT,
      ),
    );
    conditions.push(
      `COALESCE(s.source_platform, 'WEB_STOREFRONT') = $${params.length}`,
    );
  }
  if (scope.allowedChannels && scope.allowedChannels.length > 0) {
    const placeholders = scope.allowedChannels.map((ch) => {
      params.push(ch);
      return `$${params.length}`;
    });
    conditions.push(`s.channel IN (${placeholders.join(', ')})`);
  }

  const cleanAgentId = scope.currentAgentId?.trim() || null;
  let mineExpr = '0';
  if (cleanAgentId) {
    params.push(cleanAgentId);
    const agentIdx = params.length;
    mineExpr = `CASE WHEN s.assigned_agent_id = $${agentIdx} AND s.status NOT IN ${CLOSED_STATUS_SQL_LIST} THEN 1 ELSE 0 END`;
  }

  const whereSql =
    conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const res = await db.query<{
    needs_action_count: number | string;
    mine_count: number | string;
    waiting_image_count: number | string;
    completed_count: number | string;
    total_unread_messages: number | string;
  }>(
    `SELECT
       COALESCE(SUM(CASE WHEN ${NEEDS_ACTION_PREDICATE_SQL} THEN 1 ELSE 0 END), 0)::int AS needs_action_count,
       COALESCE(SUM(${mineExpr}), 0)::int AS mine_count,
       COALESCE(SUM(CASE WHEN s.status = 'WAITING_EVIDENCE' THEN 1 ELSE 0 END), 0)::int AS waiting_image_count,
       COALESCE(SUM(CASE WHEN s.status IN ('RESOLVED', 'AUTO_RESOLVED') THEN 1 ELSE 0 END), 0)::int AS completed_count,
       COALESCE(SUM(CASE WHEN s.status NOT IN ${CLOSED_STATUS_SQL_LIST} THEN GREATEST(COALESCE(s.unread_staff_count, 0), 0) ELSE 0 END), 0)::int AS total_unread_messages
     FROM chat_sessions s
     ${whereSql}`,
    params,
  );

  const row = res.rows[0];
  return {
    needsActionCount: Math.max(0, Number(row?.needs_action_count ?? 0)),
    mineCount: Math.max(0, Number(row?.mine_count ?? 0)),
    waitingImageCount: Math.max(0, Number(row?.waiting_image_count ?? 0)),
    completedCount: Math.max(0, Number(row?.completed_count ?? 0)),
    totalUnreadMessages: Math.max(0, Number(row?.total_unread_messages ?? 0)),
  };
}

export async function computeLiveAgentWipCountQuery(
  runner: Pick<RagVectorDbClient, 'query'>,
  agentId: string,
): Promise<number> {
  const cleanId = agentId.trim();
  if (!cleanId) return 0;
  const res = await runner.query<{ wip_count: number | string }>(
    `SELECT COUNT(*)::int AS wip_count
     FROM chat_sessions
     WHERE assigned_agent_id = $1
       AND status IN ('AGENT_HANDLING', 'ESCALATED_TO_HUMAN')`,
    [cleanId],
  );
  return Math.max(0, Math.round(Number(res.rows[0]?.wip_count ?? 0)));
}

export async function computeLiveAgentWipMapQuery(
  runner: Pick<RagVectorDbClient, 'query'>,
): Promise<Map<string, number>> {
  const res = await runner.query<{
    assigned_agent_id: string;
    wip_count: number | string;
  }>(
    `SELECT assigned_agent_id, COUNT(*)::int AS wip_count
     FROM chat_sessions
     WHERE assigned_agent_id IS NOT NULL
       AND status IN ('AGENT_HANDLING', 'ESCALATED_TO_HUMAN')
     GROUP BY assigned_agent_id`,
  );
  const map = new Map<string, number>();
  for (const row of res.rows) {
    if (row.assigned_agent_id) {
      map.set(
        String(row.assigned_agent_id),
        Math.max(0, Math.round(Number(row.wip_count ?? 0))),
      );
    }
  }
  return map;
}

export async function syncAgentWipInRedis(
  deps: Pick<AgentWorkloadServiceDeps, 'getDb' | 'redisCache'>,
  agentId: string | null | undefined,
): Promise<number> {
  const cleanId = agentId?.trim();
  if (!cleanId) return 0;
  const db = await deps.getDb();
  const count = await computeLiveAgentWipCountQuery(db, cleanId);
  await deps.redisCache.setAgentWipCount(cleanId, count);
  return count;
}

export async function executeListEligibleOnlineStaff(
  deps: Pick<AgentWorkloadServiceDeps, 'getDb' | 'redisCache' | 'tracker'>,
  channel: ChatChannel,
  dbOrTx?: Pick<RagVectorDbClient, 'query'>,
  options?: {
    excludeAgentId?: string | null;
    allowAtCapAgentId?: string | null;
  },
): Promise<ChatAgentWorkloadDto[]> {
  const runner = dbOrTx ?? (await deps.getDb());
  const nowMs = Date.now();
  const activeCutoffIso = new Date(
    nowMs - STAFF_HEARTBEAT_ACTIVE_WINDOW_MS,
  ).toISOString();

  const [redisOnlineList, sqlRes] = await Promise.all([
    deps.redisCache.listOnlineAgentPresences(nowMs),
    runner
      .query<StaffPresenceDbRow>(
        `SELECT *
         FROM chat_staff_presence
         WHERE is_accepting_chats = TRUE
           AND presence_status = 'ONLINE'
           AND (active_socket_count > 0 OR last_seen_at >= $1::timestamptz)`,
        [activeCutoffIso],
      )
      .catch(() => ({ rows: [] as StaffPresenceDbRow[] })),
  ]);

  const redisById = new Map(redisOnlineList.map((entry) => [entry.agentId, entry]));
  const mergedCandidates = new Map<
    string,
    {
      agentId: string;
      agentName: string;
      agentEmail: string | null;
      role: string | null;
      wipCap: number;
      channelScope: ChatAgentChannelScope;
      lastAssignedAt: string | null;
      lastHeartbeatAt: string;
    }
  >();

  for (const row of sqlRes.rows) {
    const staffId = String(row.staff_user_id ?? '').trim();
    if (!staffId) continue;

    const redisEntry = redisById.get(staffId);
    if (deps.tracker.syncedPresenceIds.has(staffId) && !redisEntry) {
      deps.tracker.syncedPresenceIds.delete(staffId);
      await runner
        .query(
          `UPDATE chat_staff_presence
           SET presence_status = 'OFFLINE',
               is_accepting_chats = FALSE,
               active_socket_count = 0,
               updated_at = NOW()
           WHERE staff_user_id = $1`,
          [staffId],
        )
        .catch(() => undefined);
      continue;
    }

    const scope = (
      row.channel_scope === ChatAgentChannelScope.ALL_CHANNELS
        ? ChatAgentChannelScope.ALL_CHANNELS
        : redisEntry?.channelScope === ChatAgentChannelScope.ALL_CHANNELS
          ? ChatAgentChannelScope.ALL_CHANNELS
          : deriveAgentChannelScope(row.staff_role)
    ) as ChatAgentChannelScope;

    const sqlLastAssigned = toNullableIso(row.last_assigned_at);
    const redisLastAssigned = redisEntry?.lastAssignedAt ?? null;
    let effectiveLastAssigned = sqlLastAssigned ?? redisLastAssigned;
    if (sqlLastAssigned && redisLastAssigned) {
      effectiveLastAssigned =
        Date.parse(redisLastAssigned) >= Date.parse(sqlLastAssigned)
          ? redisLastAssigned
          : sqlLastAssigned;
    }

    mergedCandidates.set(staffId, {
      agentId: staffId,
      agentName:
        redisEntry?.agentName ||
        String(row.staff_display_name ?? '').trim() ||
        staffId,
      agentEmail: redisEntry?.agentEmail ?? null,
      role: redisEntry?.role ?? (row.staff_role ? String(row.staff_role) : null),
      wipCap: Math.max(
        1,
        Math.min(
          MAX_AGENT_WIP_CAP,
          Math.floor(
            redisEntry?.wipCap ??
              Number(row.max_concurrent_sessions ?? DEFAULT_AGENT_WIP_CAP),
          ),
        ),
      ),
      channelScope: scope,
      lastAssignedAt: effectiveLastAssigned,
      lastHeartbeatAt: redisEntry?.lastHeartbeatAt ?? toIso(row.last_seen_at),
    });
  }

  for (const entry of redisOnlineList) {
    if (mergedCandidates.has(entry.agentId)) continue;
    mergedCandidates.set(entry.agentId, {
      agentId: entry.agentId,
      agentName: entry.agentName,
      agentEmail: entry.agentEmail ?? null,
      role: entry.role ?? null,
      wipCap: entry.wipCap,
      channelScope: entry.channelScope as ChatAgentChannelScope,
      lastAssignedAt: entry.lastAssignedAt ?? null,
      lastHeartbeatAt: entry.lastHeartbeatAt,
    });
  }

  if (mergedCandidates.size === 0) {
    return [];
  }

  const excludeId = options?.excludeAgentId?.trim() || null;
  const allowAtCapId = options?.allowAtCapAgentId?.trim() || null;
  const wipMap = await computeLiveAgentWipMapQuery(runner);
  const eligible: ChatAgentWorkloadDto[] = [];

  for (const cand of mergedCandidates.values()) {
    if (excludeId && cand.agentId === excludeId) {
      continue;
    }
    if (!isAgentPermittedForChannel(cand.channelScope, channel)) {
      continue;
    }
    const activeWipCount = wipMap.get(cand.agentId) ?? 0;
    if (activeWipCount >= cand.wipCap && cand.agentId !== allowAtCapId) {
      continue;
    }
    eligible.push({
      agentId: cand.agentId,
      agentName: cand.agentName,
      agentEmail: cand.agentEmail,
      role: cand.role,
      status: ChatAgentPresenceStatus.ONLINE,
      activeWipCount,
      wipCap: cand.wipCap,
      availableSlots: Math.max(0, cand.wipCap - activeWipCount),
      channelScope: cand.channelScope,
      lastAssignedAt: cand.lastAssignedAt,
      lastHeartbeatAt: cand.lastHeartbeatAt,
    });
  }

  eligible.sort((a, b) => {
    if (a.activeWipCount !== b.activeWipCount) {
      return a.activeWipCount - b.activeWipCount;
    }
    const aLast = a.lastAssignedAt ? Date.parse(a.lastAssignedAt) : Number.NEGATIVE_INFINITY;
    const bLast = b.lastAssignedAt ? Date.parse(b.lastAssignedAt) : Number.NEGATIVE_INFINITY;
    if (aLast !== bLast) {
      return aLast - bLast;
    }
    if (channel === ChatChannel.STOREFRONT) {
      const aIsOrderStaff =
        (a.role ?? '').toUpperCase().includes(Role.ORDER_STAFF) &&
        !(a.role ?? '').toUpperCase().includes(Role.SUPER_ADMIN);
      const bIsOrderStaff =
        (b.role ?? '').toUpperCase().includes(Role.ORDER_STAFF) &&
        !(b.role ?? '').toUpperCase().includes(Role.SUPER_ADMIN);
      if (aIsOrderStaff !== bIsOrderStaff) {
        return aIsOrderStaff ? -1 : 1;
      }
    }
    return a.agentId.localeCompare(b.agentId);
  });

  return eligible;
}

export async function executeGetAgentWorkloadRoster(
  deps: Pick<AgentWorkloadServiceDeps, 'getDb' | 'redisCache' | 'tracker'>,
  channelFilter?: ChatChannel | 'ADMIN_OPS',
): Promise<ChatAgentRosterSummaryDto> {
  const normalizedChannel = normalizeChatChannelInput(channelFilter ?? null);
  const db = await deps.getDb();
  const activeCutoffIso = new Date(
    Date.now() - STAFF_HEARTBEAT_ACTIVE_WINDOW_MS,
  ).toISOString();
  const [presences, sqlRes, wipMap] = await Promise.all([
    deps.redisCache.listAllAgentPresences(),
    db
      .query<StaffPresenceDbRow>(
        `SELECT *
         FROM chat_staff_presence
         WHERE presence_status IN ('ONLINE', 'AWAY')
           AND (active_socket_count > 0 OR last_seen_at >= $1::timestamptz)`,
        [activeCutoffIso],
      )
      .catch(() => ({ rows: [] as StaffPresenceDbRow[] })),
    computeLiveAgentWipMapQuery(db),
  ]);

  const mergedMap = new Map(presences.map((p) => [p.agentId, p]));
  for (const row of sqlRes.rows) {
    const staffId = String(row.staff_user_id ?? '').trim();
    if (!staffId || mergedMap.has(staffId)) continue;
    if (deps.tracker.syncedPresenceIds.has(staffId)) continue;
    mergedMap.set(staffId, {
      agentId: staffId,
      agentName: String(row.staff_display_name ?? '').trim() || staffId,
      agentEmail: null,
      role: row.staff_role ? String(row.staff_role) : null,
      status:
        row.presence_status === 'AWAY' || !row.is_accepting_chats
          ? 'AWAY'
          : 'ONLINE',
      wipCap: Math.max(
        1,
        Math.min(
          MAX_AGENT_WIP_CAP,
          Math.floor(Number(row.max_concurrent_sessions ?? DEFAULT_AGENT_WIP_CAP)),
        ),
      ),
      channelScope:
        row.channel_scope === ChatAgentChannelScope.ALL_CHANNELS
          ? ChatAgentChannelScope.ALL_CHANNELS
          : deriveAgentChannelScope(row.staff_role),
      lastAssignedAt: toNullableIso(row.last_assigned_at),
      lastHeartbeatAt: toIso(row.last_seen_at),
    });
  }

  const allPresences = Array.from(mergedMap.values());
  const filtered = normalizedChannel
    ? allPresences.filter((p) =>
        isAgentPermittedForChannel(
          p.channelScope as ChatAgentChannelScope,
          normalizedChannel,
        ),
      )
    : allPresences;

  const agents: ChatAgentWorkloadDto[] = [];
  for (const p of filtered) {
    const activeWipCount = wipMap.get(p.agentId) ?? 0;
    await deps.redisCache.setAgentWipCount(p.agentId, activeWipCount);
    const isOnline = p.status === ChatAgentPresenceStatus.ONLINE;
    const availableSlots = isOnline ? Math.max(0, p.wipCap - activeWipCount) : 0;
    agents.push({
      agentId: p.agentId,
      agentName: p.agentName,
      agentEmail: p.agentEmail ?? null,
      role: p.role ?? null,
      status: p.status as ChatAgentPresenceStatus,
      activeWipCount,
      wipCap: p.wipCap,
      availableSlots,
      channelScope: p.channelScope as ChatAgentChannelScope,
      lastAssignedAt: p.lastAssignedAt ?? null,
      lastHeartbeatAt: p.lastHeartbeatAt,
    });
  }

  agents.sort((a, b) => {
    if (a.status !== b.status) {
      return a.status === ChatAgentPresenceStatus.ONLINE ? -1 : 1;
    }
    if (a.activeWipCount !== b.activeWipCount) {
      return a.activeWipCount - b.activeWipCount;
    }
    const aLast = a.lastAssignedAt ? Date.parse(a.lastAssignedAt) : Number.NEGATIVE_INFINITY;
    const bLast = b.lastAssignedAt ? Date.parse(b.lastAssignedAt) : Number.NEGATIVE_INFINITY;
    if (aLast !== bLast) {
      return aLast - bLast;
    }
    return a.agentId.localeCompare(b.agentId);
  });

  let totalOnlineAgents = 0;
  let totalAwayAgents = 0;
  let totalActiveWip = 0;
  let totalWipCapacity = 0;
  let totalAvailableSlots = 0;

  for (const ag of agents) {
    totalActiveWip += ag.activeWipCount;
    if (ag.status === ChatAgentPresenceStatus.ONLINE) {
      totalOnlineAgents += 1;
      totalWipCapacity += ag.wipCap;
      totalAvailableSlots += ag.availableSlots;
    } else if (ag.status === ChatAgentPresenceStatus.AWAY) {
      totalAwayAgents += 1;
    }
  }

  return {
    defaultWipCap: DEFAULT_AGENT_WIP_CAP,
    totalOnlineAgents,
    totalAwayAgents,
    totalActiveWip,
    totalWipCapacity,
    totalAvailableSlots,
    agents,
  };
}

export async function executeDrainWaitingQueueToStaff(
  deps: AgentWorkloadServiceDeps,
  agentId: string,
  maxPull = 1,
): Promise<ChatSessionDTO[]> {
  const cleanId = agentId.trim();
  if (!cleanId || maxPull <= 0) {
    return [];
  }

  const db = await deps.getDb();
  const drainedSessions: ChatSessionDTO[] = [];
  const safeMaxPull = Math.max(1, Math.min(5, Math.floor(maxPull)));

  for (let pullIdx = 0; pullIdx < safeMaxPull; pullIdx += 1) {
    const [redisPresence, sqlPresenceRes] = await Promise.all([
      deps.redisCache.getAgentPresence(cleanId),
      db
        .query<StaffPresenceDbRow>(
          'SELECT * FROM chat_staff_presence WHERE staff_user_id = $1',
          [cleanId],
        )
        .catch(() => ({ rows: [] as StaffPresenceDbRow[] })),
    ]);
    const sqlRow = sqlPresenceRes.rows[0] ?? null;
    const isOnline =
      redisPresence?.status === ChatAgentPresenceStatus.ONLINE ||
      (sqlRow?.presence_status === ChatAgentPresenceStatus.ONLINE &&
        sqlRow.is_accepting_chats === true &&
        !deps.tracker.syncedPresenceIds.has(cleanId));
    if (!isOnline) {
      break;
    }

    const wipCap = Math.max(
      1,
      Math.min(
        MAX_AGENT_WIP_CAP,
        Math.floor(
          redisPresence?.wipCap ??
            Number(sqlRow?.max_concurrent_sessions ?? DEFAULT_AGENT_WIP_CAP),
        ),
      ),
    );
    const agentName =
      redisPresence?.agentName ||
      String(sqlRow?.staff_display_name ?? '').trim() ||
      cleanId;
    const agentRole =
      redisPresence?.role ||
      (sqlRow?.staff_role ? String(sqlRow.staff_role) : Role.ORDER_STAFF);
    const scope = (
      redisPresence?.channelScope ??
      (sqlRow?.channel_scope as ChatAgentChannelScope | undefined) ??
      deriveAgentChannelScope(agentRole)
    ) as ChatAgentChannelScope;
    const allowedChannels =
      scope === ChatAgentChannelScope.STOREFRONT_ONLY
        ? [ChatChannel.STOREFRONT]
        : [ChatChannel.STOREFRONT, ChatChannel.ADMIN_MCP];

    const assignedIso = deps.tracker.nextMonotonicAssignedIso();
    const txOutcome = await db.transaction(async (tx) => {
      const currentWip = await computeLiveAgentWipCountQuery(tx, cleanId);
      if (currentWip >= wipCap) {
        return null;
      }

      const queryParams: unknown[] = [
        cleanId,
        agentName,
        ChatSessionDispatchMode.AUTO_ASSIGNED,
        assignedIso,
      ];
      const chPlaceholders = allowedChannels.map((ch) => {
        queryParams.push(ch);
        return `$${queryParams.length}`;
      });

      const claimRes = await tx.query<SessionDbRow>(
        `WITH candidate AS (
           SELECT id
           FROM chat_sessions
           WHERE status = 'ESCALATED_TO_HUMAN'
             AND (assigned_agent_id IS NULL OR assigned_agent_id = $1)
             AND channel IN (${chPlaceholders.join(', ')})
           ORDER BY priority_score DESC,
                    sla_due_at ASC NULLS LAST,
                    escalated_at ASC NULLS LAST,
                    created_at ASC
           LIMIT 1
           FOR UPDATE SKIP LOCKED
         )
         UPDATE chat_sessions s
         SET status = 'AGENT_HANDLING',
             assigned_agent_id = $1,
             assigned_agent_name = $2,
             ai_muted = TRUE,
             customer_can_resume_ai = FALSE,
             handover_locked_one_way = TRUE,
             handover_lock_reason = COALESCE(
               s.handover_lock_reason,
               'Tự động phân công từ hàng đợi chờ CSKH khi chuyên viên sẵn sàng — khóa AI 1 chiều.'
             ),
             auto_assigned_by_round_robin = TRUE,
             dispatch_mode = $3,
             auto_assigned_at = $4::timestamptz,
             unread_staff_count = GREATEST(COALESCE(s.unread_staff_count, 0), 1),
             awaiting_staff_reply = TRUE,
             updated_at = NOW()
         FROM candidate
         WHERE s.id = candidate.id
           AND s.status = 'ESCALATED_TO_HUMAN'
           AND (s.assigned_agent_id IS NULL OR s.assigned_agent_id = $1)
         RETURNING s.*`,
        queryParams,
      );

      if (claimRes.rows.length === 0) {
        return null;
      }

      const row = claimRes.rows[0];
      const claimedId = String(row.id);

      await tx.query(
        `UPDATE chat_staff_presence
         SET last_assigned_at = $2::timestamptz,
             updated_at = $2::timestamptz
         WHERE staff_user_id = $1`,
        [cleanId, assignedIso],
      );

      const evRes = await tx.query<HandoverEventDbRow>(
        `INSERT INTO chat_handover_events (
           id, session_id, event_type, from_status, to_status,
           actor_id, actor_role, reason, created_at
         )
         VALUES ($1, $2, $3, 'ESCALATED_TO_HUMAN', 'AGENT_HANDLING', $4, $5, $6, $7::timestamptz)
         RETURNING *`,
        [
          `hev_${randomUUID()}`,
          claimedId,
          ChatHandoverEventType.AUTO_ASSIGNED_DIRECT_PUSH,
          cleanId,
          agentRole,
          `Tự động phân công phiên đang chờ trong hàng đợi cho chuyên viên trực tuyến ${agentName}.`,
          assignedIso,
        ],
      );

      const mappedTemp = deps.toSessionDto(row);
      const dossier = buildAutoDispatchWhisperDossier({
        reason: ChatAutoDispatchReason.QUEUE_DRAIN_ON_AVAILABLE,
        assignedAgentName: agentName,
        orderCode:
          mappedTemp.attributedOrderCode ??
          mappedTemp.sizeExchangeContext?.orderCode ??
          null,
        returnEligibilityTextVi:
          mappedTemp.verifiedOrderContext?.returnPolicy?.summaryVi ?? null,
        rmaCode: mappedTemp.sizeExchangeContext?.rmaCode ?? null,
        productName: mappedTemp.sizeExchangeContext?.productName ?? null,
        fromSize: mappedTemp.sizeExchangeContext?.currentSize ?? null,
        targetSize: mappedTemp.sizeExchangeContext?.targetSize ?? null,
        fallbackReasonText: mappedTemp.escalationReason ?? null,
        generatedAtIso: assignedIso,
      });

      const whisperMsg = await deps.appendMessageTx(tx, {
        sessionId: claimedId,
        senderType: ChatSenderType.AI_ASSISTANT,
        senderId: 'tryvibe-auto-dispatch-ai',
        visibility: ChatMessageVisibility.INTERNAL_WHISPER,
        whisperMetadata: dossier.whisperMetadata,
        rawContent: dossier.internalContentVi,
        intentDetected: 'INTERNAL_AUTO_DISPATCH_DOSSIER',
        modelName: 'tryvibe-auto-dispatch-dossier',
        encryptRawContent: false,
        updateLastMessageAt: false,
      });

      const sysMsg = await deps.appendMessageTx(tx, {
        sessionId: claimedId,
        senderType: ChatSenderType.SYSTEM,
        senderId: cleanId,
        rawContent: `Chuyên viên tư vấn **${agentName}** của TryVibe Fashion Store đã trực tuyến và kết nối trực tiếp để hỗ trợ Quý khách.`,
        encryptRawContent: false,
      });

      return {
        row,
        claimedId,
        handoverEvent: mapHandoverRow(evRes.rows[0]),
        whisperMessage: {
          ...whisperMsg,
          senderName: 'TryVibe AI',
        },
        systemMessage: sysMsg,
      };
    });

    if (!txOutcome) {
      break;
    }

    await Promise.all([
      deps.redisCache.setHandoverOneWayLock(
        txOutcome.claimedId,
        txOutcome.row.handover_lock_reason ??
          'Tự động phân công từ hàng đợi chờ CSKH khi chuyên viên sẵn sàng — khóa AI 1 chiều.',
      ),
      deps.cancelAllLifecycleTimers(txOutcome.claimedId),
      deps.redisCache.markAgentAssignedNow(cleanId, assignedIso),
    ]);
    await syncAgentWipInRedis(deps, cleanId);

    const updatedSession = deps.toSessionDto(
      (await deps.getSessionRowById(txOutcome.claimedId)) ?? txOutcome.row,
    );
    const tabCounts = await executeComputeTabCounts(db, {
      allowedChannels:
        updatedSession.channel === ChatChannel.STOREFRONT
          ? [ChatChannel.STOREFRONT]
          : undefined,
      currentAgentId: cleanId,
    });

    await deps.emitRealtimeEvent({
      event: CHAT_SOCKET_EVENTS.SESSION_AUTO_ASSIGNED,
      sessionId: updatedSession.id,
      channel: updatedSession.channel,
      status: ChatSessionStatus.AGENT_HANDLING,
      aiMuted: true,
      notifyAdminQueue: true,
      broadcastToAdminQueue: true,
      broadcastToSessionRoom: false,
      payload: {
        sessionId: updatedSession.id,
        sessionCode: updatedSession.sessionCode,
        channel: updatedSession.channel,
        status: ChatSessionStatus.AGENT_HANDLING,
        aiMuted: true,
        assignedAgentId: cleanId,
        assignedAgentName: agentName,
        previousAssignedAgentId: null,
        dispatchMode: ChatSessionDispatchMode.AUTO_ASSIGNED,
        reason: ChatAutoDispatchReason.QUEUE_DRAIN_ON_AVAILABLE,
        orderCode:
          updatedSession.attributedOrderCode ??
          updatedSession.sizeExchangeContext?.orderCode ??
          null,
        rmaCode: updatedSession.sizeExchangeContext?.rmaCode ?? null,
        productName: updatedSession.sizeExchangeContext?.productName ?? null,
        fromSize: updatedSession.sizeExchangeContext?.currentSize ?? null,
        targetSize: updatedSession.sizeExchangeContext?.targetSize ?? null,
        summaryVi: updatedSession.escalationReason ?? null,
        unreadStaffCount: updatedSession.unreadStaffCount ?? 1,
        awaitingStaffReply: true,
        slaReassignCount: updatedSession.slaReassignCount ?? 0,
        autoAssignedAt: assignedIso,
        session: updatedSession,
        whisperMessage: txOutcome.whisperMessage,
        tabCounts,
        timestamp: assignedIso,
      },
    });

    await deps.emitRealtimeEvent({
      event: CHAT_SOCKET_EVENTS.HANDOVER_TAKEN,
      sessionId: updatedSession.id,
      channel: updatedSession.channel,
      status: ChatSessionStatus.AGENT_HANDLING,
      aiMuted: true,
      notifyAdminQueue: true,
      payload: {
        sessionId: updatedSession.id,
        sessionCode: updatedSession.sessionCode,
        status: ChatSessionStatus.AGENT_HANDLING,
        aiMuted: true,
        customerCanResumeAi: false,
        assignedAgentId: cleanId,
        assignedAgentName: agentName,
        assignedAgentRole: agentRole,
        handoverEvent: txOutcome.handoverEvent,
        systemMessage: txOutcome.systemMessage,
        timestamp: assignedIso,
      },
    });

    drainedSessions.push(updatedSession);
  }

  return drainedSessions;
}

export async function executeUpdateAgentPresence(
  deps: AgentWorkloadServiceDeps,
  actor: {
    agentId: string;
    agentName?: string | null;
    agentEmail?: string | null;
    role?: string | null;
    roles?: readonly string[];
    channelScope?: ChatAgentChannelScope;
  },
  input: {
    status: ChatAgentPresenceStatus;
    wipCap?: number;
    agentName?: string;
    autoDrainQueue?: boolean;
  },
): Promise<ChatAgentWorkloadDto> {
  const cleanId = actor.agentId.trim();
  if (!cleanId) {
    throw new ChatSessionError(
      400,
      ErrorCode.VALIDATION_ERROR,
      'agentId là bắt buộc để cập nhật trạng thái trực tuyến.',
    );
  }

  const db = await deps.getDb();
  const [existingRedis, existingSqlRes] = await Promise.all([
    deps.redisCache.getAgentPresence(cleanId),
    db.query<StaffPresenceDbRow>(
      'SELECT * FROM chat_staff_presence WHERE staff_user_id = $1',
      [cleanId],
    ),
  ]);
  const existingSql = existingSqlRes.rows[0] ?? null;

  const derivedScope = deriveAgentChannelScope(actor.roles ?? actor.role);
  const effectiveScope: ChatAgentChannelScope =
    derivedScope === ChatAgentChannelScope.STOREFRONT_ONLY &&
    actor.roles &&
    actor.roles.length > 0
      ? ChatAgentChannelScope.STOREFRONT_ONLY
      : actor.channelScope ??
        (existingRedis?.channelScope as ChatAgentChannelScope | undefined) ??
        (existingSql?.channel_scope as ChatAgentChannelScope | undefined) ??
        derivedScope;

  const rawCap =
    input.wipCap ??
    existingRedis?.wipCap ??
    (existingSql ? Number(existingSql.max_concurrent_sessions) : undefined) ??
    DEFAULT_AGENT_WIP_CAP;
  const wipCap = Math.max(1, Math.min(MAX_AGENT_WIP_CAP, Math.floor(rawCap)));
  const agentName =
    input.agentName?.trim() ||
    actor.agentName?.trim() ||
    existingRedis?.agentName ||
    existingSql?.staff_display_name?.trim() ||
    cleanId;
  const agentEmail = actor.agentEmail ?? existingRedis?.agentEmail ?? null;
  const role =
    actor.role?.trim() ||
    (actor.roles && actor.roles.length > 0 ? actor.roles.join(',') : null) ||
    existingRedis?.role ||
    existingSql?.staff_role ||
    null;
  const primaryRole = resolvePrimaryStaffRoleLabel(role, actor.roles);
  const nowIso = new Date().toISOString();

  if (input.status === ChatAgentPresenceStatus.OFFLINE) {
    deps.tracker.syncedPresenceIds.delete(cleanId);
    await Promise.all([
      deps.redisCache.removeAgentPresence(cleanId),
      db.query(
        `INSERT INTO chat_staff_presence (
           staff_user_id, staff_display_name, staff_role, channel_scope,
           is_accepting_chats, presence_status, active_socket_count,
           last_seen_at, max_concurrent_sessions, updated_at
         )
         VALUES ($1, $2, $3, $4, FALSE, 'OFFLINE', 0, $5::timestamptz, $6, $5::timestamptz)
         ON CONFLICT (staff_user_id) DO UPDATE
         SET staff_display_name = EXCLUDED.staff_display_name,
             staff_role = EXCLUDED.staff_role,
             channel_scope = EXCLUDED.channel_scope,
             is_accepting_chats = FALSE,
             presence_status = 'OFFLINE',
             active_socket_count = 0,
             max_concurrent_sessions = EXCLUDED.max_concurrent_sessions,
             updated_at = EXCLUDED.updated_at`,
        [cleanId, agentName, primaryRole, effectiveScope, nowIso, wipCap],
      ),
    ]);
    const activeWipCount = await syncAgentWipInRedis(deps, cleanId);
    return {
      agentId: cleanId,
      agentName,
      agentEmail,
      role,
      status: ChatAgentPresenceStatus.OFFLINE,
      activeWipCount,
      wipCap,
      availableSlots: 0,
      channelScope: effectiveScope,
      lastAssignedAt:
        existingRedis?.lastAssignedAt ??
        toNullableIso(existingSql?.last_assigned_at) ??
        null,
      lastHeartbeatAt: nowIso,
    };
  }

  const isOnlineAccepting = input.status === ChatAgentPresenceStatus.ONLINE;
  deps.tracker.trackSyncedPresenceId(cleanId);

  const [saved] = await Promise.all([
    deps.redisCache.upsertAgentPresence({
      agentId: cleanId,
      agentName,
      agentEmail,
      role,
      status: input.status,
      wipCap,
      channelScope: effectiveScope,
      lastAssignedAt:
        existingRedis?.lastAssignedAt ??
        toNullableIso(existingSql?.last_assigned_at) ??
        undefined,
      lastHeartbeatAt: nowIso,
    }),
    db.query(
      `INSERT INTO chat_staff_presence (
         staff_user_id, staff_display_name, staff_role, channel_scope,
         is_accepting_chats, presence_status, active_socket_count,
         last_seen_at, max_concurrent_sessions, updated_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz, $9, $8::timestamptz)
       ON CONFLICT (staff_user_id) DO UPDATE
       SET staff_display_name = EXCLUDED.staff_display_name,
           staff_role = EXCLUDED.staff_role,
           channel_scope = EXCLUDED.channel_scope,
           is_accepting_chats = EXCLUDED.is_accepting_chats,
           presence_status = EXCLUDED.presence_status,
           last_seen_at = EXCLUDED.last_seen_at,
           max_concurrent_sessions = EXCLUDED.max_concurrent_sessions,
           updated_at = EXCLUDED.updated_at`,
      [
        cleanId,
        agentName,
        primaryRole,
        effectiveScope,
        isOnlineAccepting,
        input.status,
        Math.max(0, Number(existingSql?.active_socket_count ?? 0)),
        nowIso,
        wipCap,
      ],
    ),
  ]);

  if (isOnlineAccepting && input.autoDrainQueue !== false) {
    await executeDrainWaitingQueueToStaff(deps, cleanId, 1);
  }

  const [activeWipCount, refreshedRedis] = await Promise.all([
    syncAgentWipInRedis(deps, cleanId),
    deps.redisCache.getAgentPresence(cleanId),
  ]);
  const availableSlots =
    saved.status === ChatAgentPresenceStatus.ONLINE
      ? Math.max(0, saved.wipCap - activeWipCount)
      : 0;

  return {
    agentId: saved.agentId,
    agentName: saved.agentName,
    agentEmail: saved.agentEmail ?? null,
    role: saved.role ?? null,
    status: saved.status as ChatAgentPresenceStatus,
    activeWipCount,
    wipCap: saved.wipCap,
    availableSlots,
    channelScope: saved.channelScope as ChatAgentChannelScope,
    lastAssignedAt:
      refreshedRedis?.lastAssignedAt ?? saved.lastAssignedAt ?? null,
    lastHeartbeatAt: saved.lastHeartbeatAt,
  };
}

export async function executeUpdateStaffSocketPresence(
  deps: AgentWorkloadServiceDeps,
  input: InternalStaffSocketPresenceRequest,
): Promise<ChatAgentWorkloadDto> {
  const cleanId = input.staffUserId.trim();
  if (!cleanId) {
    throw new ChatSessionError(
      400,
      ErrorCode.VALIDATION_ERROR,
      'staffUserId là bắt buộc để đồng bộ kết nối Socket CSKH.',
    );
  }

  const db = await deps.getDb();
  const [existingRedis, existingSqlRes] = await Promise.all([
    deps.redisCache.getAgentPresence(cleanId),
    db.query<StaffPresenceDbRow>(
      'SELECT * FROM chat_staff_presence WHERE staff_user_id = $1',
      [cleanId],
    ),
  ]);
  const existingSql = existingSqlRes.rows[0] ?? null;

  const prevSockets = Math.max(
    0,
    Math.round(Number(existingSql?.active_socket_count ?? 0)),
  );
  const nextSockets =
    input.activeSocketCount !== undefined
      ? Math.max(0, Math.floor(input.activeSocketCount))
      : input.delta !== undefined
        ? Math.max(0, prevSockets + Math.trunc(input.delta))
        : prevSockets;

  const roleLabel = resolvePrimaryStaffRoleLabel(
    input.staffRole ?? existingSql?.staff_role ?? existingRedis?.role,
  );
  const channelScope = deriveAgentChannelScope(roleLabel);
  const displayName =
    input.staffDisplayName?.trim() ||
    existingSql?.staff_display_name?.trim() ||
    existingRedis?.agentName ||
    cleanId;
  const wipCap = Math.max(
    1,
    Math.min(
      MAX_AGENT_WIP_CAP,
      Math.floor(
        input.maxConcurrentSessions ??
          (existingSql ? Number(existingSql.max_concurrent_sessions) : undefined) ??
          existingRedis?.wipCap ??
          DEFAULT_AGENT_WIP_CAP,
      ),
    ),
  );
  const nowIso = new Date().toISOString();

  const wasExplicitlyAway =
    existingSql?.presence_status === ChatAgentPresenceStatus.AWAY ||
    existingRedis?.status === ChatAgentPresenceStatus.AWAY;
  let nextIsAccepting: boolean;
  let nextStatus: ChatAgentPresenceStatus;

  if (input.isAcceptingChats !== undefined) {
    nextIsAccepting = input.isAcceptingChats;
    nextStatus = input.isAcceptingChats
      ? ChatAgentPresenceStatus.ONLINE
      : ChatAgentPresenceStatus.AWAY;
  } else if (nextSockets > 0) {
    if (wasExplicitlyAway) {
      nextIsAccepting = false;
      nextStatus = ChatAgentPresenceStatus.AWAY;
    } else {
      nextIsAccepting = true;
      nextStatus = ChatAgentPresenceStatus.ONLINE;
    }
  } else if ((input.delta ?? 0) < 0) {
    nextIsAccepting = wasExplicitlyAway
      ? false
      : Boolean(existingSql?.is_accepting_chats ?? true);
    nextStatus = wasExplicitlyAway
      ? ChatAgentPresenceStatus.AWAY
      : ChatAgentPresenceStatus.OFFLINE;
  } else {
    nextIsAccepting = Boolean(existingSql?.is_accepting_chats ?? true);
    nextStatus =
      (existingSql?.presence_status as ChatAgentPresenceStatus | undefined) ??
      ChatAgentPresenceStatus.ONLINE;
  }

  const nextLastSeenIso =
    (input.delta ?? 0) < 0 && nextSockets === 0 && existingSql?.last_seen_at
      ? toIso(existingSql.last_seen_at)
      : nowIso;

  await db.query(
    `INSERT INTO chat_staff_presence (
       staff_user_id, staff_display_name, staff_role, channel_scope,
       is_accepting_chats, presence_status, active_socket_count,
       last_seen_at, max_concurrent_sessions, updated_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz, $9, $10::timestamptz)
     ON CONFLICT (staff_user_id) DO UPDATE
     SET staff_display_name = EXCLUDED.staff_display_name,
         staff_role = EXCLUDED.staff_role,
         channel_scope = EXCLUDED.channel_scope,
         is_accepting_chats = EXCLUDED.is_accepting_chats,
         presence_status = EXCLUDED.presence_status,
         active_socket_count = EXCLUDED.active_socket_count,
         last_seen_at = EXCLUDED.last_seen_at,
         max_concurrent_sessions = EXCLUDED.max_concurrent_sessions,
         updated_at = EXCLUDED.updated_at`,
    [
      cleanId,
      displayName,
      roleLabel,
      channelScope,
      nextIsAccepting,
      nextStatus,
      nextSockets,
      nextLastSeenIso,
      wipCap,
      nowIso,
    ],
  );

  if (nextStatus === ChatAgentPresenceStatus.OFFLINE) {
    deps.tracker.syncedPresenceIds.delete(cleanId);
    await deps.redisCache.removeAgentPresence(cleanId);
  } else {
    deps.tracker.trackSyncedPresenceId(cleanId);
    await deps.redisCache.upsertAgentPresence({
      agentId: cleanId,
      agentName: displayName,
      agentEmail: existingRedis?.agentEmail ?? null,
      role: roleLabel,
      status: nextStatus,
      wipCap,
      channelScope,
      lastAssignedAt:
        existingRedis?.lastAssignedAt ??
        toNullableIso(existingSql?.last_assigned_at) ??
        undefined,
      lastHeartbeatAt: nowIso,
    });
  }

  if (
    nextStatus === ChatAgentPresenceStatus.ONLINE &&
    nextIsAccepting &&
    nextSockets > 0
  ) {
    await executeDrainWaitingQueueToStaff(deps, cleanId, 1);
  }

  const [activeWipCount, refreshedRedis] = await Promise.all([
    syncAgentWipInRedis(deps, cleanId),
    deps.redisCache.getAgentPresence(cleanId),
  ]);
  const availableSlots =
    nextStatus === ChatAgentPresenceStatus.ONLINE && nextIsAccepting
      ? Math.max(0, wipCap - activeWipCount)
      : 0;

  return {
    agentId: cleanId,
    agentName: displayName,
    agentEmail: existingRedis?.agentEmail ?? null,
    role: roleLabel,
    status: nextStatus,
    activeWipCount,
    wipCap,
    availableSlots,
    channelScope,
    lastAssignedAt:
      refreshedRedis?.lastAssignedAt ??
      toNullableIso(existingSql?.last_assigned_at) ??
      null,
    lastHeartbeatAt: nowIso,
  };
}

export async function executeReassignUnreadAutoAssignedSessionOnSlaTimeout(
  deps: AgentWorkloadServiceDeps,
  sessionId: string,
  params: {
    slaCutoffIso: string;
    nowIso: string;
    thresholdSeconds: number;
  },
): Promise<ChatSessionDTO | null> {
  const db = await deps.getDb();
  const txOutcome = await db.transaction(async (tx) => {
    const lockedRes = await tx.query<SessionDbRow>(
      `SELECT *
       FROM chat_sessions
       WHERE id = $1
         AND status = 'AGENT_HANDLING'
         AND dispatch_mode IN ('AUTO_ASSIGNED', 'SLA_REASSIGNED')
         AND auto_assigned_at IS NOT NULL
         AND auto_assigned_at <= $2::timestamptz
         AND (last_staff_read_at IS NULL OR last_staff_read_at < auto_assigned_at)
         AND first_agent_reply_at IS NULL
       FOR UPDATE`,
      [sessionId, params.slaCutoffIso],
    );
    if (lockedRes.rows.length === 0) {
      return null;
    }

    const row = lockedRes.rows[0];
    const oldAgentId = row.assigned_agent_id ? String(row.assigned_agent_id) : null;
    const oldAgentName = row.assigned_agent_name
      ? String(row.assigned_agent_name)
      : oldAgentId;
    const sessionChannel = String(row.channel) as ChatChannel;

    const eligible = await executeListEligibleOnlineStaff(deps, sessionChannel, tx, {
      excludeAgentId: oldAgentId,
    });
    const nextAgent = eligible[0] ?? null;
    if (!nextAgent) {
      return null;
    }

    const updRes = await tx.query<SessionDbRow>(
      `UPDATE chat_sessions
       SET assigned_agent_id = $2,
           assigned_agent_name = $3,
           dispatch_mode = $4,
           auto_assigned_at = $5::timestamptz,
           sla_reassign_count = COALESCE(sla_reassign_count, 0) + 1,
           unread_staff_count = GREATEST(COALESCE(unread_staff_count, 0), 1),
           awaiting_staff_reply = TRUE,
           updated_at = $5::timestamptz
       WHERE id = $1
       RETURNING *`,
      [
        sessionId,
        nextAgent.agentId,
        nextAgent.agentName,
        ChatSessionDispatchMode.SLA_REASSIGNED,
        params.nowIso,
      ],
    );
    const updatedRow = updRes.rows[0] ?? row;

    await tx.query(
      `UPDATE chat_staff_presence
       SET last_assigned_at = $2::timestamptz,
           updated_at = $2::timestamptz
       WHERE staff_user_id = $1`,
      [nextAgent.agentId, params.nowIso],
    );

    const reasonVi = `Quá hạn SLA ${params.thresholdSeconds} giây chuyên viên ${oldAgentName ?? 'trước'} chưa mở đọc — tự động điều chuyển sang chuyên viên trực tuyến ${nextAgent.agentName}.`;
    await tx.query(
      `INSERT INTO chat_handover_events (
         id, session_id, event_type, from_status, to_status,
         actor_id, actor_role, reason, created_at
       )
       VALUES ($1, $2, $3, 'AGENT_HANDLING', 'AGENT_HANDLING', 'system-lifecycle-scheduler', 'SYSTEM', $4, $5::timestamptz)`,
      [
        `hev_${randomUUID()}`,
        sessionId,
        ChatHandoverEventType.AUTO_REASSIGNED_SLA_TIMEOUT,
        reasonVi,
        params.nowIso,
      ],
    );

    const mappedTemp = deps.toSessionDto(updatedRow);
    const dossier = buildAutoDispatchWhisperDossier({
      reason: ChatAutoDispatchReason.SLA_UNREAD_REASSIGN,
      assignedAgentName: nextAgent.agentName,
      previousAgentName: oldAgentName,
      orderCode:
        mappedTemp.attributedOrderCode ??
        mappedTemp.sizeExchangeContext?.orderCode ??
        null,
      returnEligibilityTextVi:
        mappedTemp.verifiedOrderContext?.returnPolicy?.summaryVi ?? null,
      rmaCode: mappedTemp.sizeExchangeContext?.rmaCode ?? null,
      productName: mappedTemp.sizeExchangeContext?.productName ?? null,
      fromSize: mappedTemp.sizeExchangeContext?.currentSize ?? null,
      targetSize: mappedTemp.sizeExchangeContext?.targetSize ?? null,
      fallbackReasonText: reasonVi,
      generatedAtIso: params.nowIso,
    });

    const whisperMsg = await deps.appendMessageTx(tx, {
      sessionId,
      senderType: ChatSenderType.AI_ASSISTANT,
      senderId: 'tryvibe-auto-dispatch-ai',
      visibility: ChatMessageVisibility.INTERNAL_WHISPER,
      whisperMetadata: dossier.whisperMetadata,
      rawContent: dossier.internalContentVi,
      intentDetected: 'INTERNAL_AUTO_DISPATCH_SLA_REASSIGN',
      modelName: 'tryvibe-auto-dispatch-dossier',
      encryptRawContent: false,
      updateLastMessageAt: false,
    });

    return {
      updatedRow,
      oldAgentId,
      nextAgent,
      reasonVi,
      whisperMessage: {
        ...whisperMsg,
        senderName: 'TryVibe AI',
      },
    };
  });

  if (!txOutcome) {
    return null;
  }

  await deps.redisCache.markAgentAssignedNow(
    txOutcome.nextAgent.agentId,
    params.nowIso,
  );
  await Promise.all([
    syncAgentWipInRedis(deps, txOutcome.oldAgentId),
    syncAgentWipInRedis(deps, txOutcome.nextAgent.agentId),
  ]);

  const updatedSession = deps.toSessionDto(
    (await deps.getSessionRowById(sessionId)) ?? txOutcome.updatedRow,
  );
  const tabCounts = await executeComputeTabCounts(db, {
    allowedChannels:
      updatedSession.channel === ChatChannel.STOREFRONT
        ? [ChatChannel.STOREFRONT]
        : undefined,
    currentAgentId: txOutcome.nextAgent.agentId,
  });

  await deps.emitRealtimeEvent({
    event: CHAT_SOCKET_EVENTS.SESSION_AUTO_ASSIGNED,
    sessionId: updatedSession.id,
    channel: updatedSession.channel,
    status: ChatSessionStatus.AGENT_HANDLING,
    aiMuted: true,
    notifyAdminQueue: true,
    broadcastToAdminQueue: true,
    broadcastToSessionRoom: false,
    payload: {
      sessionId: updatedSession.id,
      sessionCode: updatedSession.sessionCode,
      channel: updatedSession.channel,
      status: ChatSessionStatus.AGENT_HANDLING,
      aiMuted: true,
      assignedAgentId: txOutcome.nextAgent.agentId,
      assignedAgentName: txOutcome.nextAgent.agentName,
      previousAssignedAgentId: txOutcome.oldAgentId,
      dispatchMode: ChatSessionDispatchMode.SLA_REASSIGNED,
      reason: ChatAutoDispatchReason.SLA_UNREAD_REASSIGN,
      orderCode:
        updatedSession.attributedOrderCode ??
        updatedSession.sizeExchangeContext?.orderCode ??
        null,
      rmaCode: updatedSession.sizeExchangeContext?.rmaCode ?? null,
      productName: updatedSession.sizeExchangeContext?.productName ?? null,
      fromSize: updatedSession.sizeExchangeContext?.currentSize ?? null,
      targetSize: updatedSession.sizeExchangeContext?.targetSize ?? null,
      summaryVi: txOutcome.reasonVi,
      unreadStaffCount: updatedSession.unreadStaffCount ?? 1,
      awaitingStaffReply: true,
      slaReassignCount: updatedSession.slaReassignCount ?? 1,
      autoAssignedAt: params.nowIso,
      session: updatedSession,
      whisperMessage: txOutcome.whisperMessage,
      tabCounts,
      timestamp: params.nowIso,
    },
  });

  return updatedSession;
}

export async function executeClaimNextPrioritySession(
  deps: AgentWorkloadServiceDeps,
  actor: {
    agentId: string;
    agentName?: string | null;
    agentEmail?: string | null;
    actorRole?: string | null;
    roles?: readonly string[];
    allowedChannels?: readonly ChatChannel[];
  },
  options: {
    channel?: ChatChannel | 'ADMIN_OPS';
    priorityTier?: ChatPriorityTier;
    bypassWipCap?: boolean;
    correlationId?: string;
  } = {},
): Promise<ClaimNextPrioritySessionResponse> {
  const agentId = actor.agentId.trim();
  if (!agentId) {
    throw new ChatSessionError(
      400,
      ErrorCode.VALIDATION_ERROR,
      'agentId là bắt buộc để tiếp nhận phiên ưu tiên.',
    );
  }

  const presence = await deps.redisCache.getAgentPresence(agentId);
  const effectiveWipCap = presence?.wipCap ?? DEFAULT_AGENT_WIP_CAP;
  const derivedScope = deriveAgentChannelScope(actor.roles ?? actor.actorRole);
  const effectiveChannelScope: ChatAgentChannelScope =
    derivedScope === ChatAgentChannelScope.STOREFRONT_ONLY &&
    actor.roles &&
    actor.roles.length > 0
      ? ChatAgentChannelScope.STOREFRONT_ONLY
      : presence?.channelScope
        ? (presence.channelScope as ChatAgentChannelScope)
        : derivedScope;
  const effectiveAgentName =
    actor.agentName?.trim() || presence?.agentName || agentId;
  const effectiveAgentEmail = actor.agentEmail ?? presence?.agentEmail ?? null;
  const effectiveRole =
    actor.actorRole?.trim() ||
    (actor.roles && actor.roles.length > 0 ? actor.roles.join(',') : null) ||
    presence?.role ||
    Role.ORDER_STAFF;

  const requestedChannel = normalizeChatChannelInput(options.channel ?? null);
  if (requestedChannel) {
    if (
      (actor.allowedChannels &&
        actor.allowedChannels.length > 0 &&
        !actor.allowedChannels.includes(requestedChannel)) ||
      !isAgentPermittedForChannel(effectiveChannelScope, requestedChannel)
    ) {
      throw new ChatSessionError(
        403,
        ErrorCode.FORBIDDEN,
        `Vai trò hiện tại không có quyền tiếp nhận phiên thuộc kênh ${requestedChannel}.`,
      );
    }
  }

  const buildWorkload = (
    wipCount: number,
    lastAssignedAtOverride?: string | null,
  ): ChatAgentWorkloadDto => ({
    agentId,
    agentName: effectiveAgentName,
    agentEmail: effectiveAgentEmail,
    role: effectiveRole,
    status:
      (presence?.status as ChatAgentPresenceStatus) ??
      ChatAgentPresenceStatus.ONLINE,
    activeWipCount: wipCount,
    wipCap: effectiveWipCap,
    availableSlots: Math.max(0, effectiveWipCap - wipCount),
    channelScope: effectiveChannelScope,
    lastAssignedAt: lastAssignedAtOverride ?? presence?.lastAssignedAt ?? null,
    lastHeartbeatAt: presence?.lastHeartbeatAt ?? new Date().toISOString(),
  });

  const initialWipCount = await syncAgentWipInRedis(deps, agentId);
  if (initialWipCount >= effectiveWipCap && !options.bypassWipCap) {
    const workload = buildWorkload(initialWipCount);
    throw new ChatSessionError(
      409,
      'WIP_CAP_REACHED',
      `Chuyên viên ${effectiveAgentName} đã đạt giới hạn phiên đang xử lý (${initialWipCount}/${effectiveWipCap}). Vui lòng đóng hoặc bàn giao bớt phiên trước khi nhận thêm.`,
      {
        claimed: false,
        session: null,
        agentWorkload: workload,
        reason: ClaimNextPrioritySessionReason.WIP_CAP_REACHED,
      },
    );
  }

  const db = await deps.getDb();
  const effectiveAllowedChannels: ChatChannel[] | undefined = requestedChannel
    ? [requestedChannel]
    : actor.allowedChannels && actor.allowedChannels.length > 0
      ? [...actor.allowedChannels]
      : effectiveChannelScope === ChatAgentChannelScope.STOREFRONT_ONLY
        ? [ChatChannel.STOREFRONT]
        : undefined;

  const txOutcome = await db.transaction(async (tx) => {
    if (!options.bypassWipCap) {
      const txWip = await computeLiveAgentWipCountQuery(tx, agentId);
      if (txWip >= effectiveWipCap) {
        return { kind: 'WIP_CAP_REACHED' as const, txWip };
      }
    }

    const whereConds: string[] = [
      `status = 'ESCALATED_TO_HUMAN'`,
      `(assigned_agent_id IS NULL OR assigned_agent_id = $1)`,
    ];
    const queryParams: unknown[] = [agentId, effectiveAgentName];

    if (effectiveAllowedChannels && effectiveAllowedChannels.length > 0) {
      const placeholders = effectiveAllowedChannels.map((ch) => {
        queryParams.push(ch);
        return `$${queryParams.length}`;
      });
      whereConds.push(`channel IN (${placeholders.join(', ')})`);
    }

    if (options.priorityTier) {
      const tierUpper = String(options.priorityTier).trim().toUpperCase();
      if (tierUpper === ChatPriorityTier.URGENT) {
        whereConds.push(`priority_tier IN ('URGENT', 'CRITICAL')`);
      } else {
        queryParams.push(tierUpper);
        whereConds.push(`priority_tier = $${queryParams.length}`);
      }
    }

    const claimRes = await tx.query<SessionDbRow>(
      `WITH candidate AS (
         SELECT id
         FROM chat_sessions
         WHERE ${whereConds.join(' AND ')}
         ORDER BY priority_score DESC,
                  sla_due_at ASC NULLS LAST,
                  escalated_at ASC NULLS LAST,
                  created_at ASC
         LIMIT 1
         FOR UPDATE SKIP LOCKED
       )
       UPDATE chat_sessions s
       SET status = 'AGENT_HANDLING',
           assigned_agent_id = $1,
           assigned_agent_name = $2,
           ai_muted = TRUE,
           customer_can_resume_ai = FALSE,
           handover_locked_one_way = TRUE,
           handover_lock_reason = COALESCE(
             s.handover_lock_reason,
             'Chuyên viên tiếp nhận phiên ưu tiên qua hàng đợi — khóa cứng AI 1 chiều.'
           ),
           dispatch_mode = 'MANUAL_CLAIM',
           updated_at = NOW()
       FROM candidate
       WHERE s.id = candidate.id
         AND s.status = 'ESCALATED_TO_HUMAN'
         AND (s.assigned_agent_id IS NULL OR s.assigned_agent_id = $1)
       RETURNING s.*`,
      queryParams,
    );

    if (claimRes.rows.length === 0) {
      return { kind: 'QUEUE_EMPTY' as const };
    }

    const claimedRow = claimRes.rows[0];
    const claimedId = String(claimedRow.id);

    const evRes = await tx.query<HandoverEventDbRow>(
      `INSERT INTO chat_handover_events (
         id, session_id, event_type, from_status, to_status,
         actor_id, actor_role, reason, created_at
       )
       VALUES ($1, $2, $3, 'ESCALATED_TO_HUMAN', 'AGENT_HANDLING', $4, $5, $6, NOW())
       RETURNING *`,
      [
        `hev_${randomUUID()}`,
        claimedId,
        ChatHandoverEventType.AGENT_CLAIMED,
        agentId,
        effectiveRole,
        `Chuyên viên ${effectiveAgentName} nhận phiên ưu tiên tiếp theo từ hàng đợi (Hard AI Mute + 1-Way Lock).`,
      ],
    );

    const sysMsg = await deps.appendMessageTx(tx, {
      sessionId: claimedId,
      senderType: ChatSenderType.SYSTEM,
      senderId: agentId,
      rawContent:
        'Nhân viên tư vấn TryVibe Fashion Store đã tiếp nhận phiên trò chuyện ưu tiên và đang hỗ trợ trực tiếp.',
      encryptRawContent: false,
    });

    return {
      kind: 'CLAIMED' as const,
      claimedRow,
      handoverEvent: mapHandoverRow(evRes.rows[0]),
      systemMessage: sysMsg,
    };
  });

  if (txOutcome.kind === 'WIP_CAP_REACHED') {
    const workload = buildWorkload(txOutcome.txWip);
    await deps.redisCache.setAgentWipCount(agentId, txOutcome.txWip);
    throw new ChatSessionError(
      409,
      'WIP_CAP_REACHED',
      `Chuyên viên ${effectiveAgentName} đã đạt giới hạn phiên đang xử lý (${txOutcome.txWip}/${effectiveWipCap}).`,
      {
        claimed: false,
        session: null,
        agentWorkload: workload,
        reason: ClaimNextPrioritySessionReason.WIP_CAP_REACHED,
      },
    );
  }

  if (txOutcome.kind === 'QUEUE_EMPTY') {
    const currentWip = await syncAgentWipInRedis(deps, agentId);
    return {
      claimed: false,
      session: null,
      agentWorkload: buildWorkload(currentWip),
      reason: ClaimNextPrioritySessionReason.QUEUE_EMPTY,
      message: 'Hiện không còn phiên chờ nào phù hợp trong hàng đợi.',
    };
  }

  const claimedId = String(txOutcome.claimedRow.id);
  const assignedIso = deps.tracker.nextMonotonicAssignedIso();
  await Promise.all([
    deps.redisCache.setHandoverOneWayLock(
      claimedId,
      txOutcome.claimedRow.handover_lock_reason ??
        'Chuyên viên tiếp nhận phiên ưu tiên qua hàng đợi — khóa cứng AI 1 chiều.',
    ),
    deps.cancelAllLifecycleTimers(claimedId),
    deps.redisCache.markAgentAssignedNow(agentId, assignedIso),
  ]);

  const updatedWip = await syncAgentWipInRedis(deps, agentId);
  const updatedSession = deps.toSessionDto(
    (await deps.getSessionRowById(claimedId)) ?? txOutcome.claimedRow,
  );

  await deps.emitRealtimeEvent({
    event: CHAT_SOCKET_EVENTS.HANDOVER_TAKEN,
    sessionId: updatedSession.id,
    channel: updatedSession.channel,
    status: ChatSessionStatus.AGENT_HANDLING,
    aiMuted: true,
    notifyAdminQueue: true,
    correlationId: options.correlationId,
    payload: {
      sessionId: updatedSession.id,
      sessionCode: updatedSession.sessionCode,
      status: ChatSessionStatus.AGENT_HANDLING,
      aiMuted: true,
      assignedAgentId: agentId,
      assignedAgentName: effectiveAgentName,
      assignedAgentRole: effectiveRole,
      handoverEvent: txOutcome.handoverEvent,
      systemMessage: txOutcome.systemMessage,
      timestamp: txOutcome.handoverEvent.createdAt,
    },
  });

  return {
    claimed: true,
    session: updatedSession,
    agentWorkload: buildWorkload(updatedWip, assignedIso),
    reason: ClaimNextPrioritySessionReason.CLAIMED,
    message: null,
  };
}
