import { randomUUID } from 'node:crypto';
import {
  AbuseRestrictionLevel,
  CHAT_SOCKET_EVENTS,
  ChatChannel,
  ChatHandoverEventType,
  ChatPriorityTier,
  ChatSessionStatus,
  ReceiptVerificationOutcome,
  toIsoNullable as toNullableIso,
  type ChatLifecycleSweepResultDto,
} from '@atelier/contracts';
import type { Logger } from '@atelier/observability';
import type { ChatSessionService } from './chat-session-service.js';
import type { CopilotRagService } from './rag-service.js';
import {
  CHAT_JOBS_LOCK_PREFIX,
  type RedisSemanticCache,
} from './redis-cache.js';

export const CHAT_LIFECYCLE_DELAYED_QUEUES = {
  EVIDENCE_REMIND: 'evidence-remind',
  EVIDENCE_EXPIRE: 'evidence-expire',
  ACTIVE_IDLE: 'active-idle',
} as const;

export const DEFAULT_EVIDENCE_REMINDER_DELAY_MS = 15 * 60_000;
export const DEFAULT_EVIDENCE_EXPIRE_DELAY_MS = 24 * 60 * 60_000;
export const DEFAULT_ACTIVE_IDLE_CLOSE_DELAY_MS = 30 * 60_000;
export const DEFAULT_SLA_WARNING_LEAD_MS = 2 * 60_000;
export const DEFAULT_AUTO_ASSIGN_UNREAD_SLA_MS = 180_000;
export const DEFAULT_LIFECYCLE_SWEEP_INTERVAL_MS = 30_000;
export const DEFAULT_ACTIVE_IDLE_MIN_CONFIDENCE = 0.72;
export const DEFAULT_DISTRIBUTED_LOCK_TTL_SECONDS = 60;
export const MAX_CONSECUTIVE_YIELDED_TICKS = 3;
export const ANTI_STARVATION_BATCH_LIMIT = 10;
export const DEFAULT_SWEEP_BATCH_LIMIT = 200;

export interface ChatLifecycleSchedulerOptions {
  evidenceReminderDelayMs?: number;
  evidenceExpireDelayMs?: number;
  activeIdleCloseDelayMs?: number;
  slaWarningLeadMs?: number;
  autoAssignUnreadSlaMs?: number;
  sweepIntervalMs?: number;
  activeIdleMinConfidence?: number;
  lockTtlSeconds?: number;
  replicaId?: string;
}

interface LifecycleSessionRow {
  id: string;
  session_code: string;
  channel: string;
  status: string;
  ai_muted: boolean;
  assigned_agent_id: string | null;
  assigned_agent_name: string | null;
  priority_tier: string | null;
  priority_score: number | string | null;
  sla_due_at: string | Date | null;
  sla_warning_sent_at: string | Date | null;
  evidence_requested_at: string | Date | null;
  evidence_reminder_sent_at: string | Date | null;
}

function formatEvidenceRemindJobId(sessionId: string): string {
  return `evidence-remind:${sessionId}`;
}

function formatEvidenceExpireJobId(sessionId: string): string {
  return `evidence-expire:${sessionId}`;
}

function formatActiveIdleJobId(sessionId: string): string {
  return `active-idle:${sessionId}`;
}

function extractSessionIdFromJobId(jobId: string, prefix: string): string {
  return jobId.startsWith(prefix) ? jobId.slice(prefix.length).trim() : jobId.trim();
}

const LIFECYCLE_ELIGIBLE_SQL_GUARD = `
  AND channel <> 'ADMIN_MCP'
  AND status NOT IN ('FLAGGED_ABUSE', 'AUTO_RESOLVED')
  AND COALESCE(abuse_restriction_level, 'NONE') <> 'SESSION_LOCKED'
  AND (
    receipt_verification_outcome IS NULL
    OR receipt_verification_outcome NOT IN ('FRAUD_OR_ABUSE_BLOCKED', 'ALREADY_PAID_AUTO_RESOLVED')
  )
`;

function isSessionExcludedFromLifecycleSweeps(row: {
  channel?: string | null;
  status?: string | null;
  abuse_restriction_level?: string | null;
  receipt_verification_outcome?: string | null;
} | undefined): boolean {
  if (!row) return true;
  if (row.channel === ChatChannel.ADMIN_MCP) {
    return true;
  }
  if (
    row.status === ChatSessionStatus.FLAGGED_ABUSE ||
    row.status === ChatSessionStatus.AUTO_RESOLVED
  ) {
    return true;
  }
  if (row.abuse_restriction_level === AbuseRestrictionLevel.SESSION_LOCKED) {
    return true;
  }
  if (
    row.receipt_verification_outcome === ReceiptVerificationOutcome.FRAUD_OR_ABUSE_BLOCKED ||
    row.receipt_verification_outcome === ReceiptVerificationOutcome.ALREADY_PAID_AUTO_RESOLVED
  ) {
    return true;
  }
  return false;
}

export class ChatLifecycleScheduler {
  public readonly replicaId: string;
  private readonly evidenceReminderDelayMs: number;
  private readonly evidenceExpireDelayMs: number;
  private readonly activeIdleCloseDelayMs: number;
  private readonly slaWarningLeadMs: number;
  private readonly autoAssignUnreadSlaMs: number;
  private readonly sweepIntervalMs: number;
  private readonly activeIdleMinConfidence: number;
  private readonly lockTtlSeconds: number;
  private sweepTimer: NodeJS.Timeout | null = null;
  private sweepInFlight = false;
  private consecutiveYieldedTicks = 0;

  constructor(
    private readonly ragService: CopilotRagService,
    private readonly redisCache: RedisSemanticCache,
    private readonly chatSessionService: ChatSessionService,
    private readonly logger: Logger,
    options: ChatLifecycleSchedulerOptions = {},
  ) {
    this.replicaId = options.replicaId?.trim() || `replica-${randomUUID().slice(0, 8)}`;
    this.evidenceReminderDelayMs =
      options.evidenceReminderDelayMs !== undefined && options.evidenceReminderDelayMs >= 0
        ? options.evidenceReminderDelayMs
        : DEFAULT_EVIDENCE_REMINDER_DELAY_MS;
    this.evidenceExpireDelayMs =
      options.evidenceExpireDelayMs !== undefined && options.evidenceExpireDelayMs >= 0
        ? options.evidenceExpireDelayMs
        : DEFAULT_EVIDENCE_EXPIRE_DELAY_MS;
    this.activeIdleCloseDelayMs =
      options.activeIdleCloseDelayMs !== undefined && options.activeIdleCloseDelayMs >= 0
        ? options.activeIdleCloseDelayMs
        : DEFAULT_ACTIVE_IDLE_CLOSE_DELAY_MS;
    this.slaWarningLeadMs =
      options.slaWarningLeadMs !== undefined && options.slaWarningLeadMs >= 0
        ? options.slaWarningLeadMs
        : DEFAULT_SLA_WARNING_LEAD_MS;
    this.autoAssignUnreadSlaMs =
      options.autoAssignUnreadSlaMs !== undefined && options.autoAssignUnreadSlaMs >= 0
        ? options.autoAssignUnreadSlaMs
        : DEFAULT_AUTO_ASSIGN_UNREAD_SLA_MS;
    this.sweepIntervalMs =
      options.sweepIntervalMs !== undefined && options.sweepIntervalMs >= 0
        ? options.sweepIntervalMs
        : DEFAULT_LIFECYCLE_SWEEP_INTERVAL_MS;
    this.activeIdleMinConfidence =
      options.activeIdleMinConfidence !== undefined
        ? Math.max(0, Math.min(1, options.activeIdleMinConfidence))
        : DEFAULT_ACTIVE_IDLE_MIN_CONFIDENCE;
    this.lockTtlSeconds =
      options.lockTtlSeconds !== undefined && options.lockTtlSeconds >= 1
        ? Math.floor(options.lockTtlSeconds)
        : DEFAULT_DISTRIBUTED_LOCK_TTL_SECONDS;
  }

  public getDelays(): {
    evidenceReminderDelayMs: number;
    evidenceExpireDelayMs: number;
    activeIdleCloseDelayMs: number;
    slaWarningLeadMs: number;
    autoAssignUnreadSlaMs: number;
    sweepIntervalMs: number;
  } {
    return {
      evidenceReminderDelayMs: this.evidenceReminderDelayMs,
      evidenceExpireDelayMs: this.evidenceExpireDelayMs,
      activeIdleCloseDelayMs: this.activeIdleCloseDelayMs,
      slaWarningLeadMs: this.slaWarningLeadMs,
      autoAssignUnreadSlaMs: this.autoAssignUnreadSlaMs,
      sweepIntervalMs: this.sweepIntervalMs,
    };
  }

  public isRunning(): boolean {
    return this.sweepTimer !== null;
  }

  public start(): void {
    if (this.sweepTimer || this.sweepIntervalMs <= 0) {
      return;
    }
    this.sweepTimer = setInterval(() => {
      if (this.sweepInFlight) {
        return;
      }
      this.sweepInFlight = true;
      void this.runPeriodicTick()
        .catch((err) => {
          this.logger.warn(
            {
              replicaId: this.replicaId,
              err: err instanceof Error ? err.message : String(err),
            },
            'ChatLifecycleScheduler periodic sweep failed',
          );
        })
        .finally(() => {
          this.sweepInFlight = false;
        });
    }, this.sweepIntervalMs);
    this.sweepTimer.unref();
  }

  public getConsecutiveYieldedTicks(): number {
    return this.consecutiveYieldedTicks;
  }

  /**
   * Periodic tick with Cooperative Anti-Starvation:
   * - Yields up to 3 consecutive ticks while `inFlightUserChatOps > 0` (45s TTL) so live user chat gets priority.
   * - On the 4th consecutive busy tick (`consecutiveYieldedTicks >= 3`), runs an anti-starvation mini-batch (`LIMIT 10`).
   */
  public async runPeriodicTick(nowMs = Date.now()): Promise<{
    yielded: boolean;
    consecutiveYieldedTicks: number;
    batchLimit: number;
    sweep: ChatLifecycleSweepResultDto | null;
  }> {
    const activeChatOps =
      this.chatSessionService.getActiveInFlightUserChatOpsCount(nowMs);
    if (activeChatOps > 0) {
      if (this.consecutiveYieldedTicks < MAX_CONSECUTIVE_YIELDED_TICKS) {
        this.consecutiveYieldedTicks += 1;
        return {
          yielded: true,
          consecutiveYieldedTicks: this.consecutiveYieldedTicks,
          batchLimit: 0,
          sweep: null,
        };
      }
      // Anti-starvation after 3 yielded ticks: run small LIMIT 10 batch
      this.consecutiveYieldedTicks = 0;
      const sweep = await this.runSweepNow(nowMs, {
        batchLimit: ANTI_STARVATION_BATCH_LIMIT,
      });
      return {
        yielded: false,
        consecutiveYieldedTicks: 0,
        batchLimit: ANTI_STARVATION_BATCH_LIMIT,
        sweep,
      };
    }

    this.consecutiveYieldedTicks = 0;
    const sweep = await this.runSweepNow(nowMs, {
      batchLimit: DEFAULT_SWEEP_BATCH_LIMIT,
    });

    // Gentle legacy plaintext backfill runs ONLY when completely idle (`inFlightUserChatOps === 0`)
    if (
      typeof this.chatSessionService.backfillLegacyPlaintextChats === 'function' &&
      this.chatSessionService.getActiveInFlightUserChatOpsCount(Date.now()) === 0
    ) {
      await this.chatSessionService.backfillLegacyPlaintextChats(10).catch((err) => {
        this.logger.warn(
          {
            replicaId: this.replicaId,
            err: err instanceof Error ? err.message : String(err),
          },
          'Gentle legacy chat encryption backfill tick failed (non-fatal)',
        );
      });
    }

    return {
      yielded: false,
      consecutiveYieldedTicks: 0,
      batchLimit: DEFAULT_SWEEP_BATCH_LIMIT,
      sweep,
    };
  }

  public stop(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  public async scheduleWaitingEvidenceJobs(
    sessionId: string,
    baseMs = Date.now(),
  ): Promise<void> {
    const cleanId = sessionId.trim();
    if (!cleanId) return;
    await Promise.all([
      this.redisCache.scheduleDelayedJob(
        CHAT_LIFECYCLE_DELAYED_QUEUES.EVIDENCE_REMIND,
        formatEvidenceRemindJobId(cleanId),
        baseMs + this.evidenceReminderDelayMs,
      ),
      this.redisCache.scheduleDelayedJob(
        CHAT_LIFECYCLE_DELAYED_QUEUES.EVIDENCE_EXPIRE,
        formatEvidenceExpireJobId(cleanId),
        baseMs + this.evidenceExpireDelayMs,
      ),
      this.redisCache.cancelDelayedJob(
        CHAT_LIFECYCLE_DELAYED_QUEUES.ACTIVE_IDLE,
        formatActiveIdleJobId(cleanId),
      ),
    ]);
  }

  public async cancelWaitingEvidenceJobs(sessionId: string): Promise<void> {
    const cleanId = sessionId.trim();
    if (!cleanId) return;
    await Promise.all([
      this.redisCache.cancelDelayedJob(
        CHAT_LIFECYCLE_DELAYED_QUEUES.EVIDENCE_REMIND,
        formatEvidenceRemindJobId(cleanId),
      ),
      this.redisCache.cancelDelayedJob(
        CHAT_LIFECYCLE_DELAYED_QUEUES.EVIDENCE_EXPIRE,
        formatEvidenceExpireJobId(cleanId),
      ),
    ]);
  }

  public async scheduleActiveIdleJob(
    sessionId: string,
    baseMs = Date.now(),
  ): Promise<void> {
    const cleanId = sessionId.trim();
    if (!cleanId) return;
    await this.redisCache.scheduleDelayedJob(
      CHAT_LIFECYCLE_DELAYED_QUEUES.ACTIVE_IDLE,
      formatActiveIdleJobId(cleanId),
      baseMs + this.activeIdleCloseDelayMs,
    );
  }

  public async cancelActiveIdleJob(sessionId: string): Promise<void> {
    const cleanId = sessionId.trim();
    if (!cleanId) return;
    await this.redisCache.cancelDelayedJob(
      CHAT_LIFECYCLE_DELAYED_QUEUES.ACTIVE_IDLE,
      formatActiveIdleJobId(cleanId),
    );
  }

  public async cancelAllJobsForSession(sessionId: string): Promise<void> {
    await Promise.all([
      this.cancelWaitingEvidenceJobs(sessionId),
      this.cancelActiveIdleJob(sessionId),
    ]);
  }

  /**
   * Executes one deterministic, multi-replica idempotent lifecycle sweep:
   * 1. 24h `WAITING_EVIDENCE` Auto-Close (`AUTO_RESOLVED` + `AUTO_CLOSED_INACTIVE`)
   * 2. 15m `WAITING_EVIDENCE` Polite Vietnamese Reminder (`EVIDENCE_REMINDER_SENT`)
   * 3. 30m High-Confidence (`>= 0.72`) `ACTIVE` Idle Auto-Close (`AUTO_RESOLVED` + `AUTO_CLOSED_INACTIVE`)
   * 4. 2m Pre-Breach `SLA_WARNING` Admin-Only Realtime Alert (`SLA_WARNING_TRIGGERED` + `chat:sla:warning`)
   */
  public async runSweepNow(
    nowMs = Date.now(),
    options?: { batchLimit?: number },
  ): Promise<ChatLifecycleSweepResultDto> {
    const batchLimit = Math.max(
      1,
      Math.min(500, Math.floor(options?.batchLimit ?? DEFAULT_SWEEP_BATCH_LIMIT)),
    );
    const db = await this.ragService.getRagDbClient();
    const nowIso = new Date(nowMs).toISOString();
    const evidenceReminderCutoffIso = new Date(
      nowMs - this.evidenceReminderDelayMs,
    ).toISOString();
    const evidenceExpireCutoffIso = new Date(
      nowMs - this.evidenceExpireDelayMs,
    ).toISOString();
    const activeIdleCutoffIso = new Date(
      nowMs - this.activeIdleCloseDelayMs,
    ).toISOString();
    const slaWarningHorizonIso = new Date(
      nowMs + this.slaWarningLeadMs,
    ).toISOString();

    let evidenceRemindersSent = 0;
    let evidenceExpiredAutoClosed = 0;
    let activeIdleAutoClosed = 0;
    let slaWarningsSent = 0;

    // -------------------------------------------------------------------------
    // Sweep A: 24h `WAITING_EVIDENCE` Auto-Close (evaluated before 15m reminder
    // so already-expired sessions close cleanly without a redundant reminder)
    // -------------------------------------------------------------------------
    const [dueExpireJobs, dbExpireCandidates] = await Promise.all([
      this.redisCache.pollDueDelayedJobs(
        CHAT_LIFECYCLE_DELAYED_QUEUES.EVIDENCE_EXPIRE,
        nowMs,
        batchLimit,
      ),
      db.query<{ id: string }>(
        `SELECT id
         FROM chat_sessions
         WHERE status = 'WAITING_EVIDENCE'
           AND evidence_requested_at IS NOT NULL
           AND evidence_requested_at <= $1::timestamptz
           ${LIFECYCLE_ELIGIBLE_SQL_GUARD}
         ORDER BY evidence_requested_at ASC
         LIMIT $2`,
        [evidenceExpireCutoffIso, batchLimit],
      ),
    ]);

    const expireIds = new Set<string>();
    for (const jobId of dueExpireJobs) {
      const sid = extractSessionIdFromJobId(jobId, 'evidence-expire:');
      if (sid) expireIds.add(sid);
    }
    for (const r of dbExpireCandidates.rows) {
      if (r.id) expireIds.add(String(r.id));
    }

    for (const sessionId of expireIds) {
      const lockKey = `${CHAT_JOBS_LOCK_PREFIX}evidence-expire:${sessionId}`;
      const ownerToken = `${this.replicaId}:${randomUUID()}`;
      const acquired = await this.redisCache.acquireDistributedLock(
        lockKey,
        ownerToken,
        this.lockTtlSeconds,
      );
      if (!acquired) {
        continue;
      }

      try {
        const closedOutcome = await this.chatSessionService.withSessionWriteLock(
          sessionId,
          () =>
            db.transaction(async (tx) => {
              const updRes = await tx.query<LifecycleSessionRow>(
                `UPDATE chat_sessions
             SET status = 'AUTO_RESOLVED',
                 closed_at = $2::timestamptz,
                 ai_muted = FALSE,
                 updated_at = $2::timestamptz
             WHERE id = $1
               AND status = 'WAITING_EVIDENCE'
               AND evidence_requested_at IS NOT NULL
               AND evidence_requested_at <= $3::timestamptz
               ${LIFECYCLE_ELIGIBLE_SQL_GUARD}
             RETURNING id, session_code, channel, status, ai_muted,
                       assigned_agent_id, assigned_agent_name, priority_tier,
                       priority_score, sla_due_at, sla_warning_sent_at,
                       evidence_requested_at, evidence_reminder_sent_at`,
                [sessionId, nowIso, evidenceExpireCutoffIso],
              );
              if (updRes.rows.length === 0) {
                return null;
              }

              const row = updRes.rows[0];
              const reason =
                'Tự động đóng phiên (AUTO_RESOLVED) do quá 24 giờ chờ khách hàng bổ sung minh chứng không phản hồi.';

              await tx.query(
                `INSERT INTO chat_handover_events (
               id, session_id, event_type, from_status, to_status,
               actor_id, actor_role, reason, created_at
             )
             VALUES ($1, $2, $3, 'WAITING_EVIDENCE', 'AUTO_RESOLVED', 'system-lifecycle-scheduler', 'SYSTEM', $4, $5::timestamptz)`,
                [
                  `hev_${randomUUID()}`,
                  sessionId,
                  ChatHandoverEventType.AUTO_CLOSED_INACTIVE,
                  reason,
                  nowIso,
                ],
              );

              const sysMsg = await this.chatSessionService.appendSystemMessageTx(tx, {
                sessionId,
                senderId: 'system-lifecycle-scheduler',
                rawContent:
                  'Phiên hỗ trợ đã tự động đóng (AUTO_RESOLVED) do quá 24 giờ chưa nhận được ảnh minh chứng bổ sung. Quý khách có thể mở phiên mới bất cứ lúc nào cần TryVibe Fashion Store hỗ trợ ạ!',
              });

              return { row, reason, sysMsg };
            }),
        );

        if (!closedOutcome) {
          const checkRes = await db.query<{
            channel: string;
            status: string;
            abuse_restriction_level: string | null;
            receipt_verification_outcome: string | null;
          }>(
            'SELECT channel, status, abuse_restriction_level, receipt_verification_outcome FROM chat_sessions WHERE id = $1',
            [sessionId],
          );
          const cur = checkRes.rows[0];
          if (isSessionExcludedFromLifecycleSweeps(cur)) {
            await this.cancelAllJobsForSession(sessionId);
          } else if (!cur || cur.status !== ChatSessionStatus.WAITING_EVIDENCE) {
            await this.cancelWaitingEvidenceJobs(sessionId);
          }
          continue;
        }

        await this.cancelAllJobsForSession(sessionId);
        if (closedOutcome.row.assigned_agent_id) {
          await this.chatSessionService.syncAgentWipInRedis(
            closedOutcome.row.assigned_agent_id,
          );
        }

        const channel = String(closedOutcome.row.channel) as ChatChannel;
        await this.chatSessionService.emitLifecycleRealtimeEvent({
          event: CHAT_SOCKET_EVENTS.SESSION_CLOSED,
          sessionId,
          channel,
          status: ChatSessionStatus.AUTO_RESOLVED,
          aiMuted: false,
          notifyAdminQueue: true,
          broadcastToAdminQueue: true,
          broadcastToSessionRoom: true,
          payload: {
            sessionId,
            sessionCode: String(closedOutcome.row.session_code),
            status: ChatSessionStatus.AUTO_RESOLVED,
            closedBy: 'system-lifecycle-scheduler',
            reason: closedOutcome.reason,
            systemMessage: closedOutcome.sysMsg,
            timestamp: nowIso,
          },
        });

        evidenceExpiredAutoClosed += 1;
      } finally {
        await this.redisCache.releaseDistributedLock(lockKey, ownerToken);
      }
    }

    // -------------------------------------------------------------------------
    // Sweep B: 15m `WAITING_EVIDENCE` Polite Vietnamese Reminder
    // -------------------------------------------------------------------------
    const [dueRemindJobs, dbRemindCandidates] = await Promise.all([
      this.redisCache.pollDueDelayedJobs(
        CHAT_LIFECYCLE_DELAYED_QUEUES.EVIDENCE_REMIND,
        nowMs,
        batchLimit,
      ),
      db.query<{ id: string }>(
        `SELECT id
         FROM chat_sessions
         WHERE status = 'WAITING_EVIDENCE'
           AND evidence_reminder_sent_at IS NULL
           AND evidence_requested_at IS NOT NULL
           AND evidence_requested_at <= $1::timestamptz
           AND evidence_requested_at > $2::timestamptz
           ${LIFECYCLE_ELIGIBLE_SQL_GUARD}
         ORDER BY evidence_requested_at ASC
         LIMIT $3`,
        [evidenceReminderCutoffIso, evidenceExpireCutoffIso, batchLimit],
      ),
    ]);

    const remindIds = new Set<string>();
    for (const jobId of dueRemindJobs) {
      const sid = extractSessionIdFromJobId(jobId, 'evidence-remind:');
      if (sid) remindIds.add(sid);
    }
    for (const r of dbRemindCandidates.rows) {
      if (r.id) remindIds.add(String(r.id));
    }

    for (const sessionId of remindIds) {
      const lockKey = `${CHAT_JOBS_LOCK_PREFIX}evidence-remind:${sessionId}`;
      const ownerToken = `${this.replicaId}:${randomUUID()}`;
      const acquired = await this.redisCache.acquireDistributedLock(
        lockKey,
        ownerToken,
        this.lockTtlSeconds,
      );
      if (!acquired) {
        continue;
      }

      try {
        const remindOutcome = await this.chatSessionService.withSessionWriteLock(
          sessionId,
          () =>
            db.transaction(async (tx) => {
              const updRes = await tx.query<LifecycleSessionRow>(
                `UPDATE chat_sessions
             SET evidence_reminder_sent_at = $2::timestamptz,
                 updated_at = $2::timestamptz
             WHERE id = $1
               AND status = 'WAITING_EVIDENCE'
               AND evidence_reminder_sent_at IS NULL
               AND evidence_requested_at IS NOT NULL
               AND evidence_requested_at <= $3::timestamptz
               AND evidence_requested_at > $4::timestamptz
               ${LIFECYCLE_ELIGIBLE_SQL_GUARD}
             RETURNING id, session_code, channel, status, ai_muted,
                       assigned_agent_id, assigned_agent_name, priority_tier,
                       priority_score, sla_due_at, sla_warning_sent_at,
                       evidence_requested_at, evidence_reminder_sent_at`,
                [sessionId, nowIso, evidenceReminderCutoffIso, evidenceExpireCutoffIso],
              );
              if (updRes.rows.length === 0) {
                return null;
              }

              const row = updRes.rows[0];
              const reason =
                'Tự động gửi tin nhắn nhắc nhẹ sau 15 phút chờ khách hàng bổ sung ảnh minh chứng.';

              await tx.query(
                `INSERT INTO chat_handover_events (
               id, session_id, event_type, from_status, to_status,
               actor_id, actor_role, reason, created_at
             )
             VALUES ($1, $2, $3, 'WAITING_EVIDENCE', 'WAITING_EVIDENCE', 'system-lifecycle-scheduler', 'SYSTEM', $4, $5::timestamptz)`,
                [
                  `hev_${randomUUID()}`,
                  sessionId,
                  ChatHandoverEventType.EVIDENCE_REMINDER_SENT,
                  reason,
                  nowIso,
                ],
              );

              const sysMsg = await this.chatSessionService.appendSystemMessageTx(tx, {
                sessionId,
                senderId: 'system-lifecycle-scheduler',
                rawContent:
                  'Nhắc nhẹ từ TryVibe Fashion Store: Phiên hỗ trợ hiện vẫn đang chờ quý khách bổ sung ảnh minh chứng rõ nét (biên lai chuyển khoản hoặc ảnh sản phẩm). Quý khách vui lòng gửi ảnh ngay tại đây để hệ thống ưu tiên xử lý sớm nhất ạ!',
              });

              return { row, sysMsg };
            }),
        );

        if (!remindOutcome) {
          const checkRes = await db.query<{
            channel: string;
            status: string;
            evidence_reminder_sent_at: string | Date | null;
            abuse_restriction_level: string | null;
            receipt_verification_outcome: string | null;
          }>(
            'SELECT channel, status, evidence_reminder_sent_at, abuse_restriction_level, receipt_verification_outcome FROM chat_sessions WHERE id = $1',
            [sessionId],
          );
          const cur = checkRes.rows[0];
          if (isSessionExcludedFromLifecycleSweeps(cur)) {
            await this.cancelAllJobsForSession(sessionId);
          } else if (
            !cur ||
            cur.status !== ChatSessionStatus.WAITING_EVIDENCE ||
            cur.evidence_reminder_sent_at !== null
          ) {
            await this.redisCache.cancelDelayedJob(
              CHAT_LIFECYCLE_DELAYED_QUEUES.EVIDENCE_REMIND,
              formatEvidenceRemindJobId(sessionId),
            );
          }
          continue;
        }

        await this.redisCache.cancelDelayedJob(
          CHAT_LIFECYCLE_DELAYED_QUEUES.EVIDENCE_REMIND,
          formatEvidenceRemindJobId(sessionId),
        );

        const channel = String(remindOutcome.row.channel) as ChatChannel;
        await this.chatSessionService.emitLifecycleRealtimeEvent({
          event: CHAT_SOCKET_EVENTS.MESSAGE,
          sessionId,
          channel,
          status: ChatSessionStatus.WAITING_EVIDENCE,
          aiMuted: Boolean(remindOutcome.row.ai_muted),
          notifyAdminQueue: false,
          broadcastToAdminQueue: false,
          broadcastToSessionRoom: true,
          payload: {
            sessionId,
            channel,
            status: ChatSessionStatus.WAITING_EVIDENCE,
            aiMuted: Boolean(remindOutcome.row.ai_muted),
            message: remindOutcome.sysMsg,
            timestamp: remindOutcome.sysMsg.createdAt,
          },
        });

        evidenceRemindersSent += 1;
      } finally {
        await this.redisCache.releaseDistributedLock(lockKey, ownerToken);
      }
    }

    // -------------------------------------------------------------------------
    // Sweep C: 30m High-Confidence (`>= 0.72`) `ACTIVE` Idle Auto-Close
    // -------------------------------------------------------------------------
    const [dueIdleJobs, dbIdleCandidates] = await Promise.all([
      this.redisCache.pollDueDelayedJobs(
        CHAT_LIFECYCLE_DELAYED_QUEUES.ACTIVE_IDLE,
        nowMs,
        batchLimit,
      ),
      db.query<{ id: string }>(
        `SELECT id
         FROM chat_sessions
         WHERE status = 'ACTIVE'
           AND handover_locked_one_way = FALSE
           AND COALESCE(customer_can_resume_ai, FALSE) = FALSE
           AND last_ai_confidence IS NOT NULL
           AND last_ai_confidence >= $1
           AND last_message_at <= $2::timestamptz
           ${LIFECYCLE_ELIGIBLE_SQL_GUARD}
         ORDER BY last_message_at ASC
         LIMIT $3`,
        [this.activeIdleMinConfidence, activeIdleCutoffIso, batchLimit],
      ),
    ]);

    const idleIds = new Set<string>();
    for (const jobId of dueIdleJobs) {
      const sid = extractSessionIdFromJobId(jobId, 'active-idle:');
      if (sid) idleIds.add(sid);
    }
    for (const r of dbIdleCandidates.rows) {
      if (r.id) idleIds.add(String(r.id));
    }

    for (const sessionId of idleIds) {
      const lockKey = `${CHAT_JOBS_LOCK_PREFIX}active-idle:${sessionId}`;
      const ownerToken = `${this.replicaId}:${randomUUID()}`;
      const acquired = await this.redisCache.acquireDistributedLock(
        lockKey,
        ownerToken,
        this.lockTtlSeconds,
      );
      if (!acquired) {
        continue;
      }

      try {
        const idleOutcome = await this.chatSessionService.withSessionWriteLock(
          sessionId,
          () =>
            db.transaction(async (tx) => {
              const updRes = await tx.query<LifecycleSessionRow>(
                `UPDATE chat_sessions
             SET status = 'AUTO_RESOLVED',
                 closed_at = $2::timestamptz,
                 updated_at = $2::timestamptz
             WHERE id = $1
               AND status = 'ACTIVE'
               AND handover_locked_one_way = FALSE
               AND COALESCE(customer_can_resume_ai, FALSE) = FALSE
               AND last_ai_confidence IS NOT NULL
               AND last_ai_confidence >= $3
               AND last_message_at <= $4::timestamptz
               ${LIFECYCLE_ELIGIBLE_SQL_GUARD}
             RETURNING id, session_code, channel, status, ai_muted,
                       assigned_agent_id, assigned_agent_name, priority_tier,
                       priority_score, sla_due_at, sla_warning_sent_at,
                       evidence_requested_at, evidence_reminder_sent_at`,
                [sessionId, nowIso, this.activeIdleMinConfidence, activeIdleCutoffIso],
              );
              if (updRes.rows.length === 0) {
                return null;
              }

              const row = updRes.rows[0];
              const reason =
                'Tự động đóng phiên ACTIVE (AUTO_RESOLVED) sau 30 phút không có tương tác mới (độ tin cậy AI >= 0.72).';

              await tx.query(
                `INSERT INTO chat_handover_events (
               id, session_id, event_type, from_status, to_status,
               actor_id, actor_role, reason, created_at
             )
             VALUES ($1, $2, $3, 'ACTIVE', 'AUTO_RESOLVED', 'system-lifecycle-scheduler', 'SYSTEM', $4, $5::timestamptz)`,
                [
                  `hev_${randomUUID()}`,
                  sessionId,
                  ChatHandoverEventType.AUTO_CLOSED_INACTIVE,
                  reason,
                  nowIso,
                ],
              );

              const sysMsg = await this.chatSessionService.appendSystemMessageTx(tx, {
                sessionId,
                senderId: 'system-lifecycle-scheduler',
                rawContent:
                  'Cảm ơn quý khách đã trò chuyện cùng TryVibe Fashion Store. Phiên tư vấn tự động khép lại (AUTO_RESOLVED) sau 30 phút không có tin nhắn mới — quý khách luôn có thể nhắn lại bất cứ lúc nào ạ!',
              });

              return { row, reason, sysMsg };
            }),
        );

        if (!idleOutcome) {
          const checkRes = await db.query<{
            channel: string;
            status: string;
            abuse_restriction_level: string | null;
            receipt_verification_outcome: string | null;
          }>(
            'SELECT channel, status, abuse_restriction_level, receipt_verification_outcome FROM chat_sessions WHERE id = $1',
            [sessionId],
          );
          const cur = checkRes.rows[0];
          if (isSessionExcludedFromLifecycleSweeps(cur)) {
            await this.cancelAllJobsForSession(sessionId);
          } else if (!cur || cur.status !== ChatSessionStatus.ACTIVE) {
            await this.cancelActiveIdleJob(sessionId);
          }
          continue;
        }

        await this.cancelActiveIdleJob(sessionId);

        const channel = String(idleOutcome.row.channel) as ChatChannel;
        await this.chatSessionService.emitLifecycleRealtimeEvent({
          event: CHAT_SOCKET_EVENTS.SESSION_CLOSED,
          sessionId,
          channel,
          status: ChatSessionStatus.AUTO_RESOLVED,
          aiMuted: Boolean(idleOutcome.row.ai_muted),
          notifyAdminQueue: true,
          broadcastToAdminQueue: true,
          broadcastToSessionRoom: true,
          payload: {
            sessionId,
            sessionCode: String(idleOutcome.row.session_code),
            status: ChatSessionStatus.AUTO_RESOLVED,
            closedBy: 'system-lifecycle-scheduler',
            reason: idleOutcome.reason,
            systemMessage: idleOutcome.sysMsg,
            timestamp: nowIso,
          },
        });

        activeIdleAutoClosed += 1;
      } finally {
        await this.redisCache.releaseDistributedLock(lockKey, ownerToken);
      }
    }

    // -------------------------------------------------------------------------
    // Sweep D: 2m Pre-Breach `SLA_WARNING` (Admin Queue ONLY — NEVER customer room!)
    // -------------------------------------------------------------------------
    const dbSlaCandidates = await db.query<{ id: string }>(
      `SELECT id
       FROM chat_sessions
       WHERE status IN ('ESCALATED_TO_HUMAN', 'AGENT_HANDLING')
         AND first_agent_reply_at IS NULL
         AND sla_due_at IS NOT NULL
         AND sla_due_at <= $1::timestamptz
         AND sla_warning_sent_at IS NULL
         ${LIFECYCLE_ELIGIBLE_SQL_GUARD}
       ORDER BY sla_due_at ASC
       LIMIT $2`,
      [slaWarningHorizonIso, batchLimit],
    );

    for (const candidate of dbSlaCandidates.rows) {
      const sessionId = String(candidate.id);
      const lockKey = `${CHAT_JOBS_LOCK_PREFIX}sla-warn:${sessionId}`;
      const ownerToken = `${this.replicaId}:${randomUUID()}`;
      const acquired = await this.redisCache.acquireDistributedLock(
        lockKey,
        ownerToken,
        this.lockTtlSeconds,
      );
      if (!acquired) {
        continue;
      }

      try {
        const slaOutcome = await db.transaction(async (tx) => {
          const updRes = await tx.query<LifecycleSessionRow>(
            `UPDATE chat_sessions
             SET sla_warning_sent_at = $2::timestamptz,
                 updated_at = $2::timestamptz
             WHERE id = $1
               AND status IN ('ESCALATED_TO_HUMAN', 'AGENT_HANDLING')
               AND first_agent_reply_at IS NULL
               AND sla_due_at IS NOT NULL
               AND sla_due_at <= $3::timestamptz
               AND sla_warning_sent_at IS NULL
               ${LIFECYCLE_ELIGIBLE_SQL_GUARD}
             RETURNING id, session_code, channel, status, ai_muted,
                       assigned_agent_id, assigned_agent_name, priority_tier,
                       priority_score, sla_due_at, sla_warning_sent_at,
                       evidence_requested_at, evidence_reminder_sent_at`,
            [sessionId, nowIso, slaWarningHorizonIso],
          );
          if (updRes.rows.length === 0) {
            return null;
          }

          const row = updRes.rows[0];
          const status = String(row.status) as ChatSessionStatus;
          const reason =
            'Cảnh báo sắp vi phạm SLA phản hồi đầu tiên (còn <= 2 phút trước hạn SLA).';

          await tx.query(
            `INSERT INTO chat_handover_events (
               id, session_id, event_type, from_status, to_status,
               actor_id, actor_role, reason, created_at
             )
             VALUES ($1, $2, $3, $4, $4, 'system-lifecycle-scheduler', 'SYSTEM', $5, $6::timestamptz)`,
            [
              `hev_${randomUUID()}`,
              sessionId,
              ChatHandoverEventType.SLA_WARNING_TRIGGERED,
              status,
              reason,
              nowIso,
            ],
          );

          return { row, reason };
        });

        if (!slaOutcome) {
          continue;
        }

        const row = slaOutcome.row;
        const channel = String(row.channel) as ChatChannel;
        const status = String(row.status) as ChatSessionStatus;
        const slaDueIso = toNullableIso(row.sla_due_at);
        const slaDueMs = slaDueIso ? new Date(slaDueIso).getTime() : Number.NaN;
        const remainingSeconds = Number.isFinite(slaDueMs)
          ? Math.max(0, Math.round((slaDueMs - nowMs) / 1000))
          : null;
        const rawTier = row.priority_tier ? String(row.priority_tier).toUpperCase() : null;
        const priorityTier =
          rawTier &&
          (rawTier === 'CRITICAL' ||
            Object.values(ChatPriorityTier).includes(rawTier as ChatPriorityTier))
            ? (rawTier as ChatPriorityTier)
            : null;
        const priorityScore =
          row.priority_score !== null && row.priority_score !== undefined
            ? Number(row.priority_score)
            : null;

        await this.chatSessionService.emitLifecycleRealtimeEvent({
          event: CHAT_SOCKET_EVENTS.SLA_WARNING,
          sessionId,
          channel,
          status,
          aiMuted: Boolean(row.ai_muted),
          notifyAdminQueue: true,
          broadcastToAdminQueue: true,
          broadcastToSessionRoom: false,
          payload: {
            sessionId,
            sessionCode: String(row.session_code),
            channel,
            status,
            priorityTier,
            priorityScore:
              priorityScore !== null && Number.isFinite(priorityScore)
                ? priorityScore
                : null,
            slaDueAt: slaDueIso,
            slaWarningSentAt: nowIso,
            remainingSeconds,
            assignedAgentId: row.assigned_agent_id ? String(row.assigned_agent_id) : null,
            assignedAgentName: row.assigned_agent_name
              ? String(row.assigned_agent_name)
              : null,
            reason: slaOutcome.reason,
            timestamp: nowIso,
          },
        });

        slaWarningsSent += 1;
      } finally {
        await this.redisCache.releaseDistributedLock(lockKey, ownerToken);
      }
    }

    // -------------------------------------------------------------------------
    // Sweep E: 180s Unread Auto-Assigned SLA Reassignment
    // -------------------------------------------------------------------------
    const slaAutoReassigned = await this.sweepAutoAssignedUnreadSlaReassign(
      nowMs,
      { batchLimit },
    );

    return {
      evidenceRemindersSent,
      evidenceExpiredAutoClosed,
      activeIdleAutoClosed,
      slaWarningsSent,
      slaAutoReassigned,
      scannedAt: nowIso,
    };
  }

  /**
   * Finds auto-assigned `AGENT_HANDLING` sessions unread past `autoAssignUnreadSlaMs` (default 180s)
   * with `first_agent_reply_at IS NULL` and atomically reassigns them to another eligible online staff member.
   */
  public async sweepAutoAssignedUnreadSlaReassign(
    nowMs = Date.now(),
    options?: { batchLimit?: number },
  ): Promise<number> {
    const batchLimit = Math.max(
      1,
      Math.min(500, Math.floor(options?.batchLimit ?? DEFAULT_SWEEP_BATCH_LIMIT)),
    );
    const db = await this.ragService.getRagDbClient();
    const nowIso = new Date(nowMs).toISOString();
    const slaCutoffIso = new Date(nowMs - this.autoAssignUnreadSlaMs).toISOString();
    const thresholdSeconds = Math.max(
      1,
      Math.round(this.autoAssignUnreadSlaMs / 1000),
    );

    const candidatesRes = await db.query<{ id: string }>(
      `SELECT id
       FROM chat_sessions
       WHERE status = 'AGENT_HANDLING'
         AND dispatch_mode IN ('AUTO_ASSIGNED', 'SLA_REASSIGNED')
         AND auto_assigned_at IS NOT NULL
         AND auto_assigned_at <= $1::timestamptz
         AND (last_staff_read_at IS NULL OR last_staff_read_at < auto_assigned_at)
         AND first_agent_reply_at IS NULL
         ${LIFECYCLE_ELIGIBLE_SQL_GUARD}
       ORDER BY auto_assigned_at ASC
       LIMIT $2`,
      [slaCutoffIso, batchLimit],
    );

    let reassignedCount = 0;
    for (const candidate of candidatesRes.rows) {
      const sessionId = String(candidate.id ?? '').trim();
      if (!sessionId) continue;

      const lockKey = `${CHAT_JOBS_LOCK_PREFIX}sla-reassign:${sessionId}`;
      const ownerToken = `${this.replicaId}:${randomUUID()}`;
      const acquired = await this.redisCache.acquireDistributedLock(
        lockKey,
        ownerToken,
        this.lockTtlSeconds,
      );
      if (!acquired) {
        continue;
      }

      try {
        const reassigned =
          await this.chatSessionService.reassignUnreadAutoAssignedSessionOnSlaTimeout(
            sessionId,
            {
              slaCutoffIso,
              nowIso,
              thresholdSeconds,
            },
          );
        if (reassigned) {
          reassignedCount += 1;
        }
      } finally {
        await this.redisCache.releaseDistributedLock(lockKey, ownerToken);
      }
    }

    return reassignedCount;
  }
}
