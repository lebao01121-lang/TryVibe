import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import {
  CHAT_CRYPTO_SHREDDED_PLACEHOLDER_VI,
  CHAT_INTEGRITY_GENESIS_HASH,
  ChatCryptoEngine,
  classifyConversationalIntent,
  detectStorefrontPromptInjection,
  evaluateAiTriageDispatchGate,
  evaluateFrustrationTrajectory,
  isSmallTalkIntent,
  maskPiiWithReport,
  type CallerAuthContext,
  type FrustrationTrajectoryEvaluation,
  type RagReindexResult,
  type RagStoredDocument,
  type TelemetryPortalScope,
} from '@atelier/ai-harness';
import {
  AbuseRestrictionLevel,
  AbuseStrikeSnapshotSchema,
  AdminChatbotInboxTab,
  AdminChatbotSessionsSortBy,
  CHAT_SOCKET_EVENTS,
  ChatAgentChannelScope,
  ChatAgentPresenceStatus,
  ChatAttachmentType,
  ChatAutoDispatchReason,
  ChatChannel,
  ChatCompensationActionType,
  ChatComplaintCategory,
  ChatErpVerificationStatus,
  ChatFeedbackRating,
  ChatFeedbackSource,
  ChatHandoverEventType,
  ChatHitlStatus,
  ChatImageProofCategory,
  ChatMessageVisibility,
  ChatModelRoutingTier,
  ChatPriorityTier,
  ChatQualityLabel,
  ChatRagStatus,
  ChatResolvedByRole,
  ChatRiskLevel,
  ChatSenderType,
  ChatSessionDispatchMode,
  ChatSessionStatus,
  ChatToolTraceStatus,
  CustomerLegitimacyVerdict,
  CustomerLegitimacyVerdictSchema,
  CustomerOrderProfileSchema,
  DEFAULT_MAX_RECEIPT_CLARIFICATION_TURNS,
  ErpReceiptCrossCheckMatchStatus,
  ErrorCode,
  FraudClusterRiskLevel,
  FraudClusterRiskLevelSchema,
  FrustrationLevel,
  FrustrationLevelSchema,
  FrustrationTrajectorySchema,
  McpToolName,
  OmnichannelPlatform,
  ReceiptForensicsVerdict,
  ReceiptVerificationOutcome,
  Role,
  SizeExchangeCandidateCardSchema,
  SizeExchangeSessionContextSchema,
  SmartHandoverTrigger,
  VerifiedOrderProofContextSchema,
  foldVietnamese as foldVietnameseText,
  normalizeOmnichannelPlatform,
  toIso,
  toIsoNullable as toNullableIso,
  type AbuseStrikeSnapshot,
  type AdminChatbotSessionsQuery,
  type AdminChatbotTabCounts,
  type ChatAgentRosterSummaryDto,
  type ChatAgentWorkloadDto,
  type ChatAmbientViewingProduct,
  type ChatBroadcastEventName,
  type ChatCompensationResult,
  type ChatFeedbackAnnotationDTO,
  type ChatHandoverEventDTO,
  type ChatHandoverSuggestedPolicy,
  type ChatHandoverSummaryCard,
  type ChatMessageDTO,
  type ChatPolicySuggestionsResponse,
  type ChatRagCitationDTO,
  type ChatReceiptAttachment,
  type ChatRecommendedResolution,
  type ChatSessionDTO,
  type ChatSessionDetailDTO,
  type ChatSessionIntegrityAuditDto,
  type ChatSilentErpContext,
  type ChatToolTraceDTO,
  type ChatbotAnalyticsSummaryDTO,
  type ClaimNextPrioritySessionResponse,
  type CopilotChartPayload,
  type CopilotGroundingStatus,
  type CustomerOrderProfile,
  type ErpReceiptCrossCheck,
  type FollowUpReceiptReconciliation,
  type FrustrationTrajectory,
  type FrustrationTrajectoryPoint,
  type InternalAutoDispatchSessionRequest,
  type InternalAutoDispatchSessionResponse,
  type InternalChatRealtimeEvent,
  type InternalStaffSocketPresenceRequest,
  type SizeExchangeSessionContext,
  type VerifiedOrderProofContext,
  type WhisperAssistMetadata,
} from '@atelier/contracts';
import type { Logger } from '@atelier/observability';
import {
  AgentWorkloadTracker,
  computeLiveAgentWipCountQuery,
  executeClaimNextPrioritySession,
  executeDrainWaitingQueueToStaff,
  executeGetAgentWorkloadRoster,
  executeListEligibleOnlineStaff,
  executeReassignUnreadAutoAssignedSessionOnSlaTimeout,
  executeUpdateAgentPresence,
  executeUpdateStaffSocketPresence,
  syncAgentWipInRedis as executeSyncAgentWipInRedis,
  type AgentWorkloadServiceDeps,
} from './chat/chat-agent-workload.js';
import {
  appendSessionBlindHashesTx,
  buildOmnichannelHighSpecificitySessionHashes,
  buildRawPiiAad,
  decryptMessageContentOnRam,
  decryptPiiContent,
  decryptPiiContentV2,
  decryptWhisperMetadataOnRam,
  encryptPiiContent,
  encryptPiiContentV2,
  encryptSessionPreviewForStorage,
  encryptSessionTitleForStorage,
  executeBackfillLegacyPlaintextChats,
  executePiiRetentionJob,
  executeShredSessionPiiDekUnlocked,
  executeUnmaskSessionPii,
  executeVerifySessionIntegrity,
  recomputeIntegrityChainFromSeqTx,
  resolveSessionCryptoContext,
  unwrapSessionDek,
  wrapSessionDek,
} from './chat/chat-privacy-retention.js';
import {
  AUTO_DISPATCH_REASON_LABELS_VI,
  CHAT_INTEGRITY_DECRYPT_ERROR_VI,
  CLOSED_STATUS_SQL_LIST,
  ChatSessionError,
  DEFAULT_SESSION_TITLE,
  HIGH_VALUE_ORDER_THRESHOLD_VND,
  IN_FLIGHT_USER_CHAT_OP_TTL_MS,
  MAX_MESSAGE_BLIND_INDEX_HASHES,
  MAX_SESSION_BLIND_INDEX_HASHES,
  NEEDS_ACTION_PREDICATE_SQL,
  buildAutoDispatchWhisperDossier,
  buildResolvedCleanupPatch,
  buildSessionSelectFromSql,
  buildSmartTitle,
  computeEscalationPriority,
  computePercentile,
  deriveAgentChannelScope,
  deriveResolvedByRole,
  detectFrustrationOrRepeatedRma,
  detectSensitiveDisputeContext,
  extractMatchedSecurityRulesFromFlags,
  extractPromotedKeywords,
  generateSessionCode,
  isAgentPermittedForChannel,
  isComplaintOrDisputeMessage,
  isStorefrontSecurityFollowUpBanterTurn,
  mapAnnotationRow,
  mapHandoverRow,
  mapMessageRow,
  mapSessionRow,
  mapToolTraceRow,
  mentionsEvidenceWithoutAttachment,
  normalizeChatChannelInput,
  type AnnotationDbRow,
  type BackfillLegacyPlaintextChatsResult,
  type ChatSessionErrorCode,
  type HandoverEventDbRow,
  type MessageDbRow,
  type SessionCryptoContext,
  type SessionDbRow,
  type ToolTraceDbRow,
} from './chat/chat-row-mappers.js';
import {
  buildAbuseCooldownWarningMessageVi,
  buildAbuseEscapeHatchDeniedMessageVi,
  buildAbuseSessionLockedMessageVi,
  buildAlreadyPaidInErpMessageVi,
  buildManualVerifyEscalationMessageVi,
  buildReceiptClarificationMessageVi,
  buildReceiptVerificationSummary,
  buildVerifiedReceiptMatchEscalationMessageVi,
  executeAttachReceiptToSession,
  executeGetMessageAttachmentByIndex,
  executeGetSessionAttachment,
  formatOrderCodeHash,
  hammingDistance64Hex,
  hasPendingManualReconciliationOnRow,
  isPaidButCancelledErp,
  isSessionAbuseBlockedForEscalation,
  mapAttachmentRow,
  normalizeSilentErpContext,
  parseWithSchema,
  queryBankReceiptSignals,
  querySessionAttachmentSignals,
  toNullableNumber,
  type AttachReceiptInput,
  type AttachReceiptResult,
  type AttachmentAccessScope,
  type NormalizedChatMessageAttachment,
  type NormalizedSilentErpContext,
  type ReceiptAttachmentDbRow,
  type ReceiptForensicsServiceDeps,
} from './chat/receipt-and-image-forensics.js';
import {
  CHAT_LIFECYCLE_DELAYED_QUEUES,
  DEFAULT_ACTIVE_IDLE_CLOSE_DELAY_MS,
  DEFAULT_EVIDENCE_EXPIRE_DELAY_MS,
  DEFAULT_EVIDENCE_REMINDER_DELAY_MS,
  DEFAULT_SLA_WARNING_LEAD_MS,
  type ChatLifecycleScheduler,
} from './chat-lifecycle-scheduler.js';
import {
  createChatCryptoEngineFromConfig,
  type McpCopilotConfig,
} from './config.js';
import { isPgliteOrPostgresCorruptionError } from './db-error-sanitizer.js';
import type { FraudRingAndDossierService } from './fraud-ring-and-dossier.service.js';
import type {
  ExtendedCopilotChatResponse,
  RuleBasedMcpOrchestrator,
} from './orchestrator.js';
import type { CopilotRagService, RagVectorDbClient } from './rag-service.js';
import type {
  CopilotCacheFlushResult,
  RedisSemanticCache,
} from './redis-cache.js';
import { toSizeExchangeSessionContext } from './size-exchange-intent.js';
import {
  isOrderCancelledStatus,
  isOrderPendingPaymentStatus,
  isPaymentPaidStatus,
  parseJsonValue,
  parsePgTextArray as parseTextArray,
} from './shared/bff-order-stock-hydrator.js';
import {
  formatUnownedOrFabricatedOrderReplyVi,
  formatZeroOrderAccountReplyVi,
  isCustomerResumeAiIntent,
  isExplicitCustomerHandoverIntent,
  isWaitingForAgentPingIntent,
  shouldEscalateToHumanAgent,
} from './smart-handover-gate.js';

export {
  ChatSessionError,
  IN_FLIGHT_USER_CHAT_OP_TTL_MS,
  computeEscalationPriority,
  decryptPiiContent,
  decryptPiiContentV2,
  deriveAgentChannelScope,
  encryptPiiContent,
  encryptPiiContentV2,
  hammingDistance64Hex,
  isAgentPermittedForChannel,
  normalizeChatChannelInput,
  unwrapSessionDek,
  wrapSessionDek,
  type BackfillLegacyPlaintextChatsResult,
  type ChatSessionErrorCode,
  type NormalizedChatMessageAttachment,
  type NormalizedSilentErpContext,
  type SessionCryptoContext,
};

const AUTO_ESCALATION_CONFIDENCE_THRESHOLD = 0.65;
const CLEAN_RESOLUTION_CONFIDENCE_THRESHOLD = 0.72;
const MAX_CONSECUTIVE_UNRESOLVED_TURNS = 3;
const DEFAULT_COMPENSATION_VOUCHER_VND = 50_000;
const DEFAULT_COMPENSATION_MIN_ORDER_VND = 300_000;
const ORDER_CODE_EXTRACT_RE = /\b((?:ORD|TX|AT)-[A-Z0-9-]{4,})\b/i;

export const SANDBOX_SIMULATION_THREAD_RE = /^(?:sbx-|sandbox-)/i;
const NON_SANDBOX_SESSION_SQL_GUARD =
  `(COALESCE(s.external_thread_id, '') !~* '^(sbx-|sandbox-)' AND COALESCE(s.handover_summary_jsonb->>'isSandboxSimulation', 'false') <> 'true')`;
const NON_SANDBOX_SESSION_SQL_GUARD_UNALIASED =
  `(COALESCE(external_thread_id, '') !~* '^(sbx-|sandbox-)' AND COALESCE(handover_summary_jsonb->>'isSandboxSimulation', 'false') <> 'true')`;

export function isSandboxSimulationThread(
  externalThreadId?: string | null,
  isSandboxFlag?: unknown,
): boolean {
  if (isSandboxFlag === true) return true;
  if (typeof externalThreadId === 'string' && externalThreadId.trim().length > 0) {
    return SANDBOX_SIMULATION_THREAD_RE.test(externalThreadId.trim());
  }
  return false;
}

const HITL_TOOL_NAMES: ReadonlySet<string> = new Set([
  'validate_and_process_garment_image',
  'create_purchase_order_draft',
  'suggest_nhap_ai_from_tryon_demand',
  'create_clearance_campaign_draft',
  McpToolName.ADMIN_PROPOSE_RESTOCK_PO,
  McpToolName.ADMIN_PROPOSE_STOCK_TRANSFER,
  McpToolName.ADMIN_PROPOSE_PROMOTION_OR_CLEARANCE,
  McpToolName.ADMIN_PROPOSE_RMA_OR_REFUND_RESOLUTION,
  McpToolName.ADMIN_PROPOSE_CATALOG_OR_RAG_GOVERNANCE,
]);

export type RealtimeChatEventSink = (
  event: InternalChatRealtimeEvent,
) => Promise<void> | void;

export interface ChatSessionServiceOptions {
  onRealtimeEvent?: RealtimeChatEventSink;
  disableHttpRealtimeCallback?: boolean;
  lifecycleSweepIntervalMs?: number;
}

export class ChatSessionService {
  private retentionTimer: NodeJS.Timeout | null = null;
  private lifecycleScheduler: ChatLifecycleScheduler | null = null;
  private fraudRingService: FraudRingAndDossierService | null = null;
  private readonly workloadTracker = new AgentWorkloadTracker();
  private readonly inFlightUserChatOps = new Map<string, number>();
  private readonly cryptoEngine: ChatCryptoEngine;
  private readonly sessionWriteLockStorage = new AsyncLocalStorage<
    ReadonlySet<string>
  >();
  private readonly sessionWriteLockQueues = new Map<string, Promise<void>>();

  constructor(
    private readonly ragService: CopilotRagService,
    private readonly orchestrator: RuleBasedMcpOrchestrator,
    private readonly redisCache: RedisSemanticCache,
    private readonly config: McpCopilotConfig,
    private readonly logger: Logger,
    private readonly options: ChatSessionServiceOptions = {},
  ) {
    this.cryptoEngine = createChatCryptoEngineFromConfig(config);
  }

  /**
   * Re-entrant per-session FIFO write mutex (`CHK-07` / `BN-02`).
   * Guarantees concurrent turns, attachments, whispers, and lifecycle updates on the
   * same `sessionId` execute strictly sequentially in FIFO order (preventing `seq_no`
   * collisions and `HMAC-SHA256` hash-chain forks) while allowing nested helpers
   * within the same async execution context to re-enter without self-deadlock.
   */
  public async withSessionWriteLock<T>(
    sessionId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const key = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!key) {
      return fn();
    }
    const heldKeys = this.sessionWriteLockStorage.getStore();
    if (heldKeys?.has(key)) {
      return fn();
    }

    const previousTail = this.sessionWriteLockQueues.get(key) ?? Promise.resolve();
    let releaseCurrent!: () => void;
    const currentGate = new Promise<void>((resolveGate) => {
      releaseCurrent = resolveGate;
    });
    const currentTail = previousTail.then(
      () => currentGate,
      () => currentGate,
    );
    this.sessionWriteLockQueues.set(key, currentTail);

    await previousTail.catch(() => undefined);

    const nextHeldKeys = new Set<string>(heldKeys ?? []);
    nextHeldKeys.add(key);

    try {
      return await this.sessionWriteLockStorage.run(nextHeldKeys, fn);
    } finally {
      releaseCurrent();
      if (this.sessionWriteLockQueues.get(key) === currentTail) {
        this.sessionWriteLockQueues.delete(key);
      }
    }
  }

  private async loadPriorCustomerFrustrationContext(
    sessionId: string,
    maxTurns = 6,
  ): Promise<{
    priorUserMessages: string[];
    priorTurnHistory: FrustrationTrajectoryPoint[];
  }> {
    const db = await this.getDb();
    const [sessRes, msgsRes] = await Promise.all([
      db.query<{
        session_key_salt: string | null;
        crypto_shredded_at: string | Date | null;
        dek_shredded_at: string | Date | null;
      }>(
        `SELECT session_key_salt, crypto_shredded_at, dek_shredded_at
         FROM chat_sessions
         WHERE id = $1`,
        [sessionId],
      ),
      db.query<
        Pick<
          MessageDbRow,
          | 'id'
          | 'session_id'
          | 'sender_type'
          | 'visibility'
          | 'content_redacted'
          | 'content_enc'
          | 'encryption_version'
          | 'security_flags_jsonb'
        >
      >(
        `SELECT id, session_id, sender_type, visibility,
                content_redacted, content_enc, encryption_version,
                security_flags_jsonb
         FROM chat_messages
         WHERE session_id = $1
           AND sender_type = 'USER'
           AND COALESCE(visibility, 'PUBLIC') = 'PUBLIC'
         ORDER BY seq_no DESC
         LIMIT $2`,
        [sessionId, Math.max(1, maxTurns)],
      ),
    ]);

    const sessionCrypto = this.resolveSessionCryptoContext(sessRes.rows[0] ?? {});
    const chronologicalRows = [...msgsRes.rows].reverse();
    const priorUserMessages: string[] = [];
    let priorTurnHistory: FrustrationTrajectoryPoint[] = [];

    for (const row of chronologicalRows) {
      const content = this.decryptMessageContentOnRam(row, sessionCrypto).trim();
      if (content) {
        priorUserMessages.push(content);
      }
      const rawFlags = parseJsonValue<Record<string, unknown>>(
        row.security_flags_jsonb,
        {},
      );
      if (rawFlags.frustrationTrajectory) {
        const parsedTraj = FrustrationTrajectorySchema.safeParse(
          rawFlags.frustrationTrajectory,
        );
        if (parsedTraj.success && Array.isArray(parsedTraj.data.turnHistory)) {
          priorTurnHistory = parsedTraj.data.turnHistory;
        }
      }
    }

    return { priorUserMessages, priorTurnHistory };
  }

  public getChatCryptoEngine(): ChatCryptoEngine {
    return this.cryptoEngine;
  }

  private resolveSessionCryptoContext(row: {
    session_key_salt?: string | null;
    crypto_shredded_at?: string | Date | null;
    dek_shredded_at?: string | Date | null;
    dek_status?: string | null;
  }): SessionCryptoContext {
    return resolveSessionCryptoContext(this.cryptoEngine, row);
  }

  private decryptMessageContentOnRam(
    row: Pick<
      MessageDbRow,
      | 'id'
      | 'session_id'
      | 'sender_type'
      | 'visibility'
      | 'content_redacted'
      | 'content_enc'
      | 'encryption_version'
    >,
    sessionCrypto: SessionCryptoContext,
  ): string {
    return decryptMessageContentOnRam(this.cryptoEngine, row, sessionCrypto);
  }

  private toMessageDto(
    row: MessageDbRow,
    sessionCrypto: SessionCryptoContext,
    options?: {
      includeRoutingTelemetry?: boolean;
      includeInternalWhispers?: boolean;
    },
  ): ChatMessageDTO {
    const includeWhispers = options?.includeInternalWhispers !== false;
    return mapMessageRow(row, {
      includeRoutingTelemetry: options?.includeRoutingTelemetry === true,
      contentRedactedOverride: decryptMessageContentOnRam(
        this.cryptoEngine,
        row,
        sessionCrypto,
      ),
      whisperMetadataOverride: decryptWhisperMetadataOnRam(
        this.cryptoEngine,
        row,
        sessionCrypto,
        includeWhispers,
      ),
      hasWhisperMetadataOverride: true,
    });
  }

  private encryptSessionTitleForStorage(
    sessionId: string,
    cleanTitle: string,
    dek: Buffer | null,
  ): { titleOnDisk: string; titleEnc: string | null } {
    return encryptSessionTitleForStorage(
      this.cryptoEngine,
      sessionId,
      cleanTitle,
      dek,
    );
  }

  private encryptSessionPreviewForStorage(
    sessionId: string,
    previewPlaintext: string,
    dek: Buffer | null,
  ): string | null {
    return encryptSessionPreviewForStorage(
      this.cryptoEngine,
      sessionId,
      previewPlaintext,
      dek,
    );
  }

  private async appendSessionBlindHashesTx(
    tx: Pick<RagVectorDbClient, 'query'>,
    sessionId: string,
    extraText: string | null | undefined,
  ): Promise<void> {
    return appendSessionBlindHashesTx(this.cryptoEngine, tx, sessionId, extraText);
  }

  private async recomputeIntegrityChainFromSeqTx(
    tx: Pick<RagVectorDbClient, 'query'>,
    sessionId: string,
    fromSeqNo: number,
  ): Promise<void> {
    return recomputeIntegrityChainFromSeqTx(
      this.cryptoEngine,
      tx,
      sessionId,
      fromSeqNo,
    );
  }

  public beginInFlightUserChatOp(nowMs = Date.now()): () => void {
    this.pruneExpiredInFlightUserChatOps(nowMs);
    const opId = `chatop_${randomUUID()}`;
    this.inFlightUserChatOps.set(opId, nowMs);
    let ended = false;
    return (): void => {
      if (!ended) {
        ended = true;
        this.inFlightUserChatOps.delete(opId);
      }
    };
  }

  private pruneExpiredInFlightUserChatOps(nowMs = Date.now()): void {
    for (const [opId, startedAtMs] of this.inFlightUserChatOps.entries()) {
      if (nowMs - startedAtMs > IN_FLIGHT_USER_CHAT_OP_TTL_MS) {
        this.inFlightUserChatOps.delete(opId);
      }
    }
  }

  public getActiveInFlightUserChatOpsCount(nowMs = Date.now()): number {
    this.pruneExpiredInFlightUserChatOps(nowMs);
    return this.inFlightUserChatOps.size;
  }

  public setLifecycleScheduler(scheduler: ChatLifecycleScheduler | null): void {
    this.lifecycleScheduler = scheduler;
  }

  public setFraudRingService(
    service: FraudRingAndDossierService | null,
  ): void {
    this.fraudRingService = service;
  }

  private buildOmnichannelHighSpecificitySessionHashes(params: {
    texts?: readonly (string | null | undefined)[];
    structuredJsonPayloads?: readonly unknown[];
    sourcePlatform?: OmnichannelPlatform;
    externalThreadId?: string | null;
  }): string[] {
    return buildOmnichannelHighSpecificitySessionHashes(
      this.cryptoEngine.blindIndexSecret,
      params,
    );
  }

  private getMaxReceiptClarificationTurns(): number {
    const configured = this.config.maxReceiptClarificationTurns;
    if (configured !== undefined && Number.isFinite(configured) && configured >= 1) {
      return Math.min(10, Math.floor(configured));
    }
    const rawEnv = Number(
      process.env.MAX_RECEIPT_CLARIFICATION_TURNS ?? DEFAULT_MAX_RECEIPT_CLARIFICATION_TURNS,
    );
    return Number.isFinite(rawEnv) && rawEnv >= 1
      ? Math.min(10, Math.floor(rawEnv))
      : DEFAULT_MAX_RECEIPT_CLARIFICATION_TURNS;
  }

  private toSessionDto(row: SessionDbRow): ChatSessionDTO {
    const sessionCrypto = this.resolveSessionCryptoContext(row);
    const sessionId = String(row.id);

    let resolvedTitle = row.title ? String(row.title) : DEFAULT_SESSION_TITLE;
    if (sessionCrypto.cryptoShredded) {
      resolvedTitle = row.title ? String(row.title) : String(row.session_code);
    } else if (
      typeof row.title_enc === 'string' &&
      row.title_enc.length > 0 &&
      sessionCrypto.dek
    ) {
      const decTitle = this.cryptoEngine.decryptPayload({
        ciphertext: row.title_enc,
        dek: sessionCrypto.dek,
        aadContext: {
          sessionId,
          targetType: 'session_title',
          recordId: sessionId,
          senderRole: 'SYSTEM',
          visibility: ChatMessageVisibility.PUBLIC,
        },
        cryptoShredded: false,
      });
      if (decTitle.ok && decTitle.plaintext) {
        resolvedTitle = decTitle.plaintext;
      }
    }

    const hasPreviewContext =
      row.last_message_preview_enc !== undefined ||
      row.latest_msg_id !== undefined ||
      row.last_message_preview !== undefined ||
      row.message_count !== undefined;
    let resolvedPreview: string | null = null;
    if (hasPreviewContext) {
      const msgCount = Number(row.message_count ?? 0);
      if (sessionCrypto.cryptoShredded) {
        resolvedPreview =
          msgCount > 0 || row.latest_msg_id
            ? CHAT_CRYPTO_SHREDDED_PLACEHOLDER_VI
            : null;
      } else if (
        typeof row.last_message_preview_enc === 'string' &&
        row.last_message_preview_enc.length > 0 &&
        sessionCrypto.dek
      ) {
        const decPrev = this.cryptoEngine.decryptPayload({
          ciphertext: row.last_message_preview_enc,
          dek: sessionCrypto.dek,
          aadContext: {
            sessionId,
            targetType: 'session_preview',
            recordId: sessionId,
            senderRole: 'SYSTEM',
            visibility: ChatMessageVisibility.PUBLIC,
          },
          cryptoShredded: false,
        });
        resolvedPreview = decPrev.ok
          ? decPrev.plaintext
          : CHAT_INTEGRITY_DECRYPT_ERROR_VI;
      } else if (
        typeof row.latest_msg_content_enc === 'string' &&
        row.latest_msg_content_enc.length > 0 &&
        row.latest_msg_id &&
        sessionCrypto.dek
      ) {
        resolvedPreview = this.decryptMessageContentOnRam(
          {
            id: String(row.latest_msg_id),
            session_id: sessionId,
            sender_type: String(row.latest_msg_sender_type ?? ChatSenderType.USER),
            visibility: row.latest_msg_visibility ?? ChatMessageVisibility.PUBLIC,
            content_redacted: row.latest_msg_content_redacted ?? '',
            content_enc: row.latest_msg_content_enc,
            encryption_version: row.latest_msg_encryption_version ?? 1,
          },
          sessionCrypto,
        );
      } else if (
        typeof row.latest_msg_content_redacted === 'string' &&
        row.latest_msg_content_redacted.length > 0
      ) {
        resolvedPreview = row.latest_msg_content_redacted;
      } else if (
        typeof row.last_message_preview === 'string' &&
        row.last_message_preview.length > 0
      ) {
        resolvedPreview = row.last_message_preview;
      } else {
        resolvedPreview = null;
      }
    }

    const dto = mapSessionRow(row, this.getMaxReceiptClarificationTurns(), {
      title: resolvedTitle,
      lastMessagePreview: resolvedPreview,
      hasLastMessagePreviewOverride: hasPreviewContext,
    });
    const handoverRec =
      dto.handoverSummary && typeof dto.handoverSummary === 'object'
        ? (dto.handoverSummary as unknown as Record<string, unknown>)
        : null;
    if (isSandboxSimulationThread(dto.externalThreadId, handoverRec?.isSandboxSimulation)) {
      return {
        ...dto,
        isSandboxSimulation: true,
      } as ChatSessionDTO;
    }
    return dto;
  }

  private getWorkloadDeps(): AgentWorkloadServiceDeps {
    const injectNonSandboxCandidateFilter = (sql: string): string =>
      sql.includes('WITH candidate AS') && sql.includes("status = 'ESCALATED_TO_HUMAN'")
        ? sql.replace(
            "WHERE status = 'ESCALATED_TO_HUMAN'",
            `WHERE ${NON_SANDBOX_SESSION_SQL_GUARD_UNALIASED} AND status = 'ESCALATED_TO_HUMAN'`,
          )
        : sql;
    return {
      tracker: this.workloadTracker,
      redisCache: this.redisCache,
      getDb: async () => {
        const rawDb = await this.getDb();
        return {
          ...rawDb,
          query: (sql, qParams) =>
            rawDb.query(injectNonSandboxCandidateFilter(sql), qParams),
          transaction: (fn) =>
            rawDb.transaction((tx) =>
              fn({
                ...tx,
                query: (sql, qParams) =>
                  tx.query(injectNonSandboxCandidateFilter(sql), qParams),
              }),
            ),
        };
      },
      getSessionRowById: (id) => this.getSessionRowById(id),
      toSessionDto: (row) => this.toSessionDto(row),
      appendMessageTx: (tx, params) => this.appendMessageTx(tx, params),
      cancelAllLifecycleTimers: (id) => this.cancelAllLifecycleTimers(id),
      emitRealtimeEvent: (params) => this.emitRealtimeEvent(params),
    };
  }

  private getReceiptForensicsDeps(): ReceiptForensicsServiceDeps {
    return {
      getDb: () => this.getDb(),
      getSessionRowById: (id) => this.getSessionRowById(id),
      assertSessionOwnership: (row, scope) => this.assertSessionOwnership(row, scope),
      toSessionDto: (row) => this.toSessionDto(row),
      createError: (statusCode, code, message, details) =>
        new ChatSessionError(statusCode, code, message, details),
      loadPriorCustomerFrustrationContext: (id, maxTurns) =>
        this.loadPriorCustomerFrustrationContext(id, maxTurns),
      appendMessageTx: (tx, params) => this.appendMessageTx(tx, params),
      recomputeIntegrityChainFromSeqTx: (tx, id, fromSeqNo) =>
        this.recomputeIntegrityChainFromSeqTx(tx, id, fromSeqNo),
      appendSessionBlindHashesTx: (tx, id, extraText) =>
        this.appendSessionBlindHashesTx(tx, id, extraText),
      buildOmnichannelHighSpecificitySessionHashes: (params) =>
        this.buildOmnichannelHighSpecificitySessionHashes(params),
      cryptoEngine: this.cryptoEngine,
      maxSessionBlindIndexHashes: MAX_SESSION_BLIND_INDEX_HASHES,
      fraudRingService: this.fraudRingService,
      logger: this.logger,
      getMaxReceiptClarificationTurns: () => this.getMaxReceiptClarificationTurns(),
      computeTabCounts: (scope) => this.computeTabCounts(scope),
      emitRealtimeEvent: (params) => this.emitRealtimeEvent(params),
      executeAbuseSessionLock: (params) => this.executeAbuseSessionLock(params),
      executeAlreadyPaidAutoResolve: (params) =>
        this.executeAlreadyPaidAutoResolve(params),
      ragService: this.ragService,
      cancelWaitingEvidenceTimers: (id) => this.cancelWaitingEvidenceTimers(id),
    };
  }

  private async scheduleWaitingEvidenceTimers(
    sessionId: string,
    baseMs = Date.now(),
  ): Promise<void> {
    if (this.lifecycleScheduler) {
      await this.lifecycleScheduler.scheduleWaitingEvidenceJobs(sessionId, baseMs);
      return;
    }
    await Promise.all([
      this.redisCache.scheduleDelayedJob(
        CHAT_LIFECYCLE_DELAYED_QUEUES.EVIDENCE_REMIND,
        `evidence-remind:${sessionId}`,
        baseMs + DEFAULT_EVIDENCE_REMINDER_DELAY_MS,
      ),
      this.redisCache.scheduleDelayedJob(
        CHAT_LIFECYCLE_DELAYED_QUEUES.EVIDENCE_EXPIRE,
        `evidence-expire:${sessionId}`,
        baseMs + DEFAULT_EVIDENCE_EXPIRE_DELAY_MS,
      ),
      this.redisCache.cancelDelayedJob(
        CHAT_LIFECYCLE_DELAYED_QUEUES.ACTIVE_IDLE,
        `active-idle:${sessionId}`,
      ),
    ]);
  }

  private async cancelWaitingEvidenceTimers(sessionId: string): Promise<void> {
    if (this.lifecycleScheduler) {
      await this.lifecycleScheduler.cancelWaitingEvidenceJobs(sessionId);
      return;
    }
    await Promise.all([
      this.redisCache.cancelDelayedJob(
        CHAT_LIFECYCLE_DELAYED_QUEUES.EVIDENCE_REMIND,
        `evidence-remind:${sessionId}`,
      ),
      this.redisCache.cancelDelayedJob(
        CHAT_LIFECYCLE_DELAYED_QUEUES.EVIDENCE_EXPIRE,
        `evidence-expire:${sessionId}`,
      ),
    ]);
  }

  private async scheduleActiveIdleTimer(
    sessionId: string,
    baseMs = Date.now(),
  ): Promise<void> {
    if (this.lifecycleScheduler) {
      await this.lifecycleScheduler.scheduleActiveIdleJob(sessionId, baseMs);
      return;
    }
    await this.redisCache.scheduleDelayedJob(
      CHAT_LIFECYCLE_DELAYED_QUEUES.ACTIVE_IDLE,
      `active-idle:${sessionId}`,
      baseMs + DEFAULT_ACTIVE_IDLE_CLOSE_DELAY_MS,
    );
  }

  private async cancelActiveIdleTimer(sessionId: string): Promise<void> {
    if (this.lifecycleScheduler) {
      await this.lifecycleScheduler.cancelActiveIdleJob(sessionId);
      return;
    }
    await this.redisCache.cancelDelayedJob(
      CHAT_LIFECYCLE_DELAYED_QUEUES.ACTIVE_IDLE,
      `active-idle:${sessionId}`,
    );
  }

  private async cancelAllLifecycleTimers(sessionId: string): Promise<void> {
    await Promise.all([
      this.cancelWaitingEvidenceTimers(sessionId),
      this.cancelActiveIdleTimer(sessionId),
    ]);
  }

  private async getDb(): Promise<RagVectorDbClient> {
    return this.ragService.getRagDbClient();
  }

  public startRetentionScheduler(): void {
    if (this.retentionTimer || this.config.piiRetentionIntervalMs <= 0) {
      return;
    }
    this.retentionTimer = setInterval(() => {
      void this.runPiiRetentionJob().catch((err) => {
        this.logger.warn(
          { err: err instanceof Error ? err.message : String(err) },
          'In-process 90-day PII auto-anonymization tick failed',
        );
      });
    }, this.config.piiRetentionIntervalMs);
    this.retentionTimer.unref();
  }

  public stopRetentionScheduler(): void {
    if (this.retentionTimer) {
      clearInterval(this.retentionTimer);
      this.retentionTimer = null;
    }
  }

  private async emitRealtimeEvent(params: {
    event: ChatBroadcastEventName;
    sessionId: string;
    channel: ChatChannel;
    status: ChatSessionStatus;
    aiMuted: boolean;
    notifyAdminQueue?: boolean;
    broadcastToAdminQueue?: boolean;
    broadcastToSessionRoom?: boolean;
    payload: Record<string, unknown>;
    correlationId?: string;
    timeoutMs?: number;
  }): Promise<boolean> {
    const nowIso = new Date().toISOString();
    const notifyAdmin =
      params.broadcastToAdminQueue ?? params.notifyAdminQueue ?? true;
    const envelope: InternalChatRealtimeEvent & {
      broadcastToSessionRoom?: boolean;
    } = {
      event: params.event,
      sessionId: params.sessionId,
      channel: params.channel,
      status: params.status,
      aiMuted: params.aiMuted,
      notifyAdminQueue: notifyAdmin,
      broadcastToAdminQueue: notifyAdmin,
      ...(params.broadcastToSessionRoom !== undefined
        ? { broadcastToSessionRoom: params.broadcastToSessionRoom }
        : {}),
      payload: params.payload,
      correlationId: params.correlationId,
      timestamp: nowIso,
      emittedAt: nowIso,
    };

    if (this.options.onRealtimeEvent) {
      try {
        await this.options.onRealtimeEvent(envelope);
      } catch (err) {
        this.logger.warn(
          { err: err instanceof Error ? err.message : String(err) },
          'Custom realtime chat event sink failed',
        );
      }
    }

    if (this.options.disableHttpRealtimeCallback || !this.config.bffUrl) {
      return false;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), params.timeoutMs ?? 900);
    try {
      const response = await fetch(`${this.config.bffUrl}/internal/realtime/chat-event`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'x-internal-secret': this.config.internalServiceSecret,
          ...(params.correlationId ? { 'x-correlation-id': params.correlationId } : {}),
        },
        body: JSON.stringify(envelope),
        signal: controller.signal,
      });
      return response.ok;
    } catch {
      // Non-fatal when BFF realtime server is offline during isolated tests
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  public async emitLifecycleRealtimeEvent(params: {
    event: ChatBroadcastEventName;
    sessionId: string;
    channel: ChatChannel;
    status: ChatSessionStatus;
    aiMuted: boolean;
    notifyAdminQueue?: boolean;
    broadcastToAdminQueue?: boolean;
    broadcastToSessionRoom?: boolean;
    payload: Record<string, unknown>;
    correlationId?: string;
  }): Promise<boolean> {
    return this.emitRealtimeEvent(params);
  }

  public async appendSystemMessageTx(
    tx: Pick<RagVectorDbClient, 'query'>,
    params: {
      sessionId: string;
      senderId?: string | null;
      rawContent: string;
      traceId?: string | null;
    },
  ): Promise<ChatMessageDTO> {
    return this.appendMessageTx(tx, {
      sessionId: params.sessionId,
      senderType: ChatSenderType.SYSTEM,
      senderId: params.senderId ?? 'system-lifecycle-scheduler',
      rawContent: params.rawContent,
      traceId: params.traceId ?? null,
      encryptRawContent: false,
      updateLastMessageAt: false,
    });
  }

  private async appendMessageTx(
    tx: Pick<RagVectorDbClient, 'query'>,
    params: {
      sessionId: string;
      senderType: ChatSenderType;
      senderId?: string | null;
      visibility?: ChatMessageVisibility;
      whisperMetadata?: WhisperAssistMetadata | null;
      rawContent: string;
      intentDetected?: string | null;
      confidenceScore?: number | null;
      ragCitations?: readonly ChatRagCitationDTO[];
      ragStatus?: ChatRagStatus;
      productCards?: readonly Record<string, unknown>[];
      actionCards?: readonly Record<string, unknown>[];
      chartPayload?: CopilotChartPayload | Record<string, unknown> | null;
      groundingStatus?: CopilotGroundingStatus | string | null;
      modelName?: string | null;
      latencyMs?: number;
      promptTokens?: number;
      completionTokens?: number;
      securityFlags?: Record<string, unknown> | null;
      traceId?: string | null;
      encryptRawContent?: boolean;
      updateLastMessageAt?: boolean;
      includeRoutingTelemetry?: boolean;
    },
  ): Promise<ChatMessageDTO> {
    // Lock session row inside transaction for strictly atomic seq_no & hash-chain allocation
    const sessRes = await tx.query<{
      id: string;
      session_code: string;
      attributed_order_code: string | null;
      session_key_salt: string | null;
      encryption_version: number | string | null;
      crypto_shredded_at: string | Date | null;
      dek_shredded_at: string | Date | null;
      session_blind_hashes: string[] | string | null;
    }>(
      `SELECT id, session_code, attributed_order_code, session_key_salt,
              encryption_version, crypto_shredded_at, dek_shredded_at,
              session_blind_hashes
       FROM chat_sessions
       WHERE id = $1
       FOR UPDATE`,
      [params.sessionId],
    );
    const sessRow = sessRes.rows[0];
    const isShredded = Boolean(
      sessRow?.crypto_shredded_at || sessRow?.dek_shredded_at,
    );

    let effectiveSalt =
      !isShredded && sessRow?.session_key_salt?.trim()
        ? sessRow.session_key_salt.trim()
        : null;
    if (!isShredded && !effectiveSalt) {
      effectiveSalt = this.cryptoEngine.generateSessionKeySalt();
      await tx.query(
        `UPDATE chat_sessions
         SET session_key_salt = $2,
             encryption_version = GREATEST(COALESCE(encryption_version, 0), 1)
         WHERE id = $1`,
        [params.sessionId, effectiveSalt],
      );
    }

    const sessionCrypto = this.resolveSessionCryptoContext({
      session_key_salt: effectiveSalt,
      crypto_shredded_at: sessRow?.crypto_shredded_at ?? null,
      dek_shredded_at: sessRow?.dek_shredded_at ?? null,
    });

    const seqAndPrevRes = await tx.query<{
      next_seq: number | string;
      prev_hash: string | null;
    }>(
      `SELECT
         COALESCE(MAX(seq_no), 0)::int + 1 AS next_seq,
         (
           SELECT m2.integrity_hash
           FROM chat_messages m2
           WHERE m2.session_id = $1
             AND m2.integrity_hash IS NOT NULL
           ORDER BY m2.seq_no DESC
           LIMIT 1
         ) AS prev_hash
       FROM chat_messages
       WHERE session_id = $1`,
      [params.sessionId],
    );
    const nextSeq = Number(seqAndPrevRes.rows[0]?.next_seq ?? 1);
    const prevIntegrityHash =
      seqAndPrevRes.rows[0]?.prev_hash || CHAT_INTEGRITY_GENESIS_HASH;

    const piiReport = maskPiiWithReport(params.rawContent);
    const messageId = `msg_${randomUUID()}`;
    const visibility = params.visibility ?? ChatMessageVisibility.PUBLIC;
    const createdAtIso = new Date().toISOString();
    const hasRawPiiToPreserve =
      piiReport.piiMaskedTypes.length > 0 || piiReport.maskedText !== params.rawContent;
    const encryptedRef =
      params.encryptRawContent !== false &&
      !isShredded &&
      hasRawPiiToPreserve &&
      sessionCrypto.dek
        ? encryptPiiContentV2(
            params.rawContent,
            sessionCrypto.dek,
            buildRawPiiAad(params.sessionId, messageId),
          )
        : null;

    let contentEnc: string | null = null;
    let contentRedactedOnDisk = '';
    let whisperMetadataEnc: string | null = null;
    let whisperMetaJsonOnDisk: string | null = null;
    let integrityHash: string | null = null;
    let msgBlindHashes: string[] = [];

    if (!isShredded && sessionCrypto.dek) {
      contentEnc = this.cryptoEngine.encryptPayload({
        plaintext: piiReport.maskedText,
        dek: sessionCrypto.dek,
        aadContext: {
          sessionId: params.sessionId,
          targetType: 'chat_message',
          recordId: messageId,
          senderRole: params.senderType,
          visibility,
        },
      });
      contentRedactedOnDisk = '';

      if (params.whisperMetadata) {
        whisperMetadataEnc = this.cryptoEngine.encryptPayload({
          plaintext: JSON.stringify(params.whisperMetadata),
          dek: sessionCrypto.dek,
          aadContext: {
            sessionId: params.sessionId,
            targetType: 'whisper_meta',
            recordId: messageId,
            senderRole: params.senderType,
            visibility,
          },
        });
        whisperMetaJsonOnDisk = '{}';
      }

      integrityHash = this.cryptoEngine.computeMessageIntegrityHash({
        sessionId: params.sessionId,
        messageId,
        prevIntegrityHash,
        senderRole: params.senderType,
        visibility,
        createdAtIso,
        plaintext: piiReport.maskedText,
        attachments: [],
      });

      const blindSources = [params.rawContent, piiReport.maskedText];
      if (params.whisperMetadata?.mentionedOrderCodes?.length) {
        blindSources.push(params.whisperMetadata.mentionedOrderCodes.join(' '));
      }
      msgBlindHashes = this.cryptoEngine.mergeBlindSearchHashes(
        this.cryptoEngine.buildBlindSearchHashes(
          blindSources[0],
          MAX_MESSAGE_BLIND_INDEX_HASHES,
        ),
        this.cryptoEngine.buildBlindSearchHashes(
          blindSources.slice(1).join(' '),
          MAX_MESSAGE_BLIND_INDEX_HASHES,
        ),
        MAX_MESSAGE_BLIND_INDEX_HASHES,
      );
    }

    const enrichedActionCards = (params.actionCards ?? []).map((card) => ({
      ...card,
      sessionId: params.sessionId,
      messageId,
      ...(params.traceId ? { traceId: params.traceId } : {}),
    }));

    const insertRes = await tx.query<MessageDbRow>(
      `INSERT INTO chat_messages (
         id, session_id, seq_no, sender_type, sender_id,
         visibility, whisper_metadata_jsonb, whisper_metadata_enc,
         content_redacted, content_enc, encryption_version,
         prev_integrity_hash, integrity_hash, search_blind_hashes,
         content_encrypted_ref, pii_masked_types_jsonb,
         intent_detected, confidence_score, rag_citations_jsonb, rag_status,
         product_cards_jsonb, action_cards_jsonb, chart_payload_jsonb, grounding_status,
         model_name, latency_ms, prompt_tokens, completion_tokens, security_flags_jsonb, trace_id, created_at
       )
       VALUES (
         $1, $2, $3, $4, $5,
         $6, $7::jsonb, $8,
         $9, $10, $11,
         $12, $13, $14::text[],
         $15, $16::jsonb,
         $17, $18, $19::jsonb, $20,
         $21::jsonb, $22::jsonb, $23::jsonb, $24,
         $25, $26, $27, $28, $29::jsonb, $30, $31::timestamptz
       )
       RETURNING *`,
      [
        messageId,
        params.sessionId,
        nextSeq,
        params.senderType,
        params.senderId ?? null,
        visibility,
        whisperMetaJsonOnDisk,
        whisperMetadataEnc,
        contentRedactedOnDisk,
        contentEnc,
        1,
        !isShredded && integrityHash ? prevIntegrityHash : null,
        integrityHash,
        msgBlindHashes,
        encryptedRef,
        JSON.stringify(piiReport.piiMaskedTypes),
        params.intentDetected ?? null,
        params.confidenceScore ?? null,
        JSON.stringify(params.ragCitations ?? []),
        params.ragStatus ?? ChatRagStatus.SKIPPED,
        JSON.stringify(params.productCards ?? []),
        JSON.stringify(enrichedActionCards),
        params.chartPayload ? JSON.stringify(params.chartPayload) : null,
        params.groundingStatus ? String(params.groundingStatus).trim() : null,
        params.modelName ?? null,
        Math.max(0, Math.round(params.latencyMs ?? 0)),
        Math.max(0, Math.round(params.promptTokens ?? 0)),
        Math.max(0, Math.round(params.completionTokens ?? 0)),
        JSON.stringify(params.securityFlags ?? {}),
        params.traceId ?? null,
        createdAtIso,
      ],
    );

    // Link any newly emitted Admin HITL proposals (`admin_ai_proposals`) directly to this session & message
    const linkedProposalIds = Array.from(
      new Set(
        enrichedActionCards
          .map((card) => {
            const rec = card as Record<string, unknown>;
            if (typeof rec.proposalId === 'string' && rec.proposalId.trim()) {
              return rec.proposalId.trim();
            }
            const payload =
              rec.payload && typeof rec.payload === 'object' && !Array.isArray(rec.payload)
                ? (rec.payload as Record<string, unknown>)
                : null;
            if (payload && typeof payload.proposalId === 'string' && payload.proposalId.trim()) {
              return payload.proposalId.trim();
            }
            return null;
          })
          .filter((id): id is string => Boolean(id)),
      ),
    );
    if (linkedProposalIds.length > 0) {
      await tx.query(
        `UPDATE admin_ai_proposals
         SET session_id = COALESCE(session_id, $2),
             message_id = COALESCE(message_id, $3),
             updated_at = NOW()
         WHERE id = ANY($1::text[])`,
        [linkedProposalIds, params.sessionId, messageId],
      );
    }

    // PUBLIC messages update encrypted session preview & session blind-index hashes.
    // STRICT ISOLATION: INTERNAL_WHISPER hashes NEVER enter `chat_sessions.session_blind_hashes`
    // and NEVER overwrite `chat_sessions.last_message_preview_enc`!
    if (visibility === ChatMessageVisibility.PUBLIC && !isShredded && sessionCrypto.dek) {
      const previewEnc = this.encryptSessionPreviewForStorage(
        params.sessionId,
        piiReport.maskedText,
        sessionCrypto.dek,
      );
      const metaHashes = this.cryptoEngine.buildBlindSearchHashes(
        [sessRow?.session_code ?? '', sessRow?.attributed_order_code ?? '']
          .filter(Boolean)
          .join(' '),
        32,
      );
      const highSpecIdentityHashes =
        this.buildOmnichannelHighSpecificitySessionHashes({
          texts: [params.rawContent],
        });
      if (highSpecIdentityHashes.length > 0) {
        this.fraudRingService?.invalidateGraphCache();
      }
      const existingWithHighSpec = this.cryptoEngine.mergeBlindSearchHashes(
        highSpecIdentityHashes,
        parseTextArray(sessRow?.session_blind_hashes),
        MAX_SESSION_BLIND_INDEX_HASHES,
      );
      const mergedSessionHashes = this.cryptoEngine.mergeBlindSearchHashes(
        this.cryptoEngine.mergeBlindSearchHashes(
          existingWithHighSpec,
          metaHashes,
          MAX_SESSION_BLIND_INDEX_HASHES,
        ),
        msgBlindHashes,
        MAX_SESSION_BLIND_INDEX_HASHES,
      );
      await tx.query(
        `UPDATE chat_sessions
         SET last_message_preview = '',
             last_message_preview_enc = $2,
             session_blind_hashes = $3::text[],
             encryption_version = GREATEST(COALESCE(encryption_version, 0), 1),
             last_message_at = CASE WHEN $4::boolean THEN $5::timestamptz ELSE last_message_at END,
             updated_at = $5::timestamptz
         WHERE id = $1`,
        [
          params.sessionId,
          previewEnc,
          mergedSessionHashes,
          params.updateLastMessageAt !== false,
          createdAtIso,
        ],
      );
    } else if (params.updateLastMessageAt !== false) {
      await tx.query(
        'UPDATE chat_sessions SET last_message_at = $2::timestamptz, updated_at = $2::timestamptz WHERE id = $1',
        [params.sessionId, createdAtIso],
      );
    }

    return this.toMessageDto(insertRes.rows[0], sessionCrypto, {
      includeRoutingTelemetry: params.includeRoutingTelemetry === true,
      includeInternalWhispers: visibility === ChatMessageVisibility.INTERNAL_WHISPER,
    });
  }

  /**
   * Atomically appends an internal agent whisper pair (staff prompt + AI whisper assist card)
   * with `visibility = 'INTERNAL_WHISPER'` and sequential `seq_no`.
   *
   * INVARIANTS (Zero-Leak & SLA Preservation):
   * - Allowed on ANY non-archived session INCLUDING `AGENT_HANDLING` (`ai_muted = true`).
   * - NEVER modifies `chat_sessions.ai_muted`, `status`, `first_agent_reply_at`, or `last_message_at`.
   * - NEVER emits any Socket.io event to the customer room `chat:<sessionId>`.
   */
  public async appendInternalWhisperPair(params: {
    sessionId: string;
    actorId: string;
    actorName?: string | null;
    promptText: string;
    whisperMetadata: WhisperAssistMetadata;
    modelName?: string | null;
    latencyMs?: number;
    traceId?: string | null;
    allowedChannels?: readonly ChatChannel[];
  }): Promise<{
    session: ChatSessionDTO;
    promptMessage: ChatMessageDTO;
    whisperMessage: ChatMessageDTO;
  }> {
    return this.withSessionWriteLock(params.sessionId, () =>
      this.appendInternalWhisperPairUnlocked(params),
    );
  }

  private async appendInternalWhisperPairUnlocked(params: {
    sessionId: string;
    actorId: string;
    actorName?: string | null;
    promptText: string;
    whisperMetadata: WhisperAssistMetadata;
    modelName?: string | null;
    latencyMs?: number;
    traceId?: string | null;
    allowedChannels?: readonly ChatChannel[];
  }): Promise<{
    session: ChatSessionDTO;
    promptMessage: ChatMessageDTO;
    whisperMessage: ChatMessageDTO;
  }> {
    const existing = await this.getSessionRowById(params.sessionId, {
      includeInternalWhispers: true,
    });
    if (!existing) {
      throw new ChatSessionError(
        404,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy phiên trò chuyện "${params.sessionId}".`,
      );
    }
    this.assertSessionOwnership(existing, {
      allowedChannels: params.allowedChannels,
    });
    if (String(existing.status) === ChatSessionStatus.ARCHIVED) {
      throw new ChatSessionError(
        409,
        ErrorCode.CONFLICT,
        'Phiên trò chuyện đã được lưu trữ (ARCHIVED), không thể gọi tham mưu nội bộ.',
      );
    }

    const db = await this.getDb();
    const { promptMessage, whisperMessage } = await db.transaction(async (tx) => {
      const promptMsg = await this.appendMessageTx(tx, {
        sessionId: params.sessionId,
        senderType: ChatSenderType.HUMAN_AGENT,
        senderId: params.actorId,
        visibility: ChatMessageVisibility.INTERNAL_WHISPER,
        whisperMetadata: null,
        rawContent: params.promptText,
        intentDetected: 'INTERNAL_WHISPER_PROMPT',
        traceId: params.traceId ?? null,
        encryptRawContent: false,
        updateLastMessageAt: false,
      });

      const whisperMsg = await this.appendMessageTx(tx, {
        sessionId: params.sessionId,
        senderType: ChatSenderType.AI_ASSISTANT,
        senderId: 'tryvibe-whisper-ai',
        visibility: ChatMessageVisibility.INTERNAL_WHISPER,
        whisperMetadata: params.whisperMetadata,
        rawContent: params.whisperMetadata.internalAnalysisVi,
        intentDetected: 'INTERNAL_WHISPER_ASSIST',
        ragCitations: params.whisperMetadata.citations,
        ragStatus:
          params.whisperMetadata.citations.length > 0
            ? ChatRagStatus.HIT
            : ChatRagStatus.SKIPPED,
        modelName:
          params.modelName ??
          params.whisperMetadata.modelUsed ??
          'tryvibe-whisper-deterministic',
        latencyMs: params.latencyMs ?? 0,
        traceId: params.traceId ?? null,
        encryptRawContent: false,
        updateLastMessageAt: false,
      });

      return {
        promptMessage: {
          ...promptMsg,
          senderName: params.actorName?.trim() || null,
        },
        whisperMessage: {
          ...whisperMsg,
          senderName: 'TryVibe AI',
        },
      };
    });

    const refreshed =
      (await this.getSessionRowById(params.sessionId, {
        includeInternalWhispers: true,
      })) ?? existing;

    return {
      session: this.toSessionDto(refreshed),
      promptMessage,
      whisperMessage,
    };
  }

  private async getSessionRowById(
    sessionId: string,
    options?: { includeInternalWhispers?: boolean },
  ): Promise<SessionDbRow | null> {
    const db = await this.getDb();
    const msgVisFilter =
      options?.includeInternalWhispers === true
        ? ''
        : " AND COALESCE(m.visibility, 'PUBLIC') = 'PUBLIC'";
    const res = await db.query<SessionDbRow>(
      `${buildSessionSelectFromSql(msgVisFilter)} WHERE s.id = $1`,
      [sessionId],
    );
    return res.rows[0] ?? null;
  }

  private assertSessionOwnership(
    session: SessionDbRow,
    scope: {
      channel?: ChatChannel;
      allowedChannels?: readonly ChatChannel[];
      userId?: string | null;
      guestSessionId?: string | null;
      supplierId?: string | null;
      isSuperAdmin?: boolean;
      requireOwner?: boolean;
    },
  ): void {
    const sessionChannel = String(session.channel) as ChatChannel;
    if (scope.channel && sessionChannel !== scope.channel) {
      throw new ChatSessionError(
        403,
        ErrorCode.FORBIDDEN,
        `Phiên ${session.id} thuộc kênh ${sessionChannel}, không thuộc kênh ${scope.channel}.`,
      );
    }
    if (
      scope.allowedChannels &&
      scope.allowedChannels.length > 0 &&
      !scope.allowedChannels.includes(sessionChannel)
    ) {
      throw new ChatSessionError(
        403,
        ErrorCode.FORBIDDEN,
        `Vai trò hiện tại không có quyền truy cập phiên thuộc kênh ${sessionChannel}.`,
      );
    }
    if (sessionChannel === ChatChannel.PARTNER && scope.supplierId) {
      if (!session.supplier_id || session.supplier_id !== scope.supplierId) {
        throw new ChatSessionError(
          403,
          ErrorCode.FORBIDDEN,
          'Không thể truy cập phiên Partner Copilot của nhà cung cấp khác.',
        );
      }
    }
    if (scope.requireOwner && !scope.isSuperAdmin) {
      if (sessionChannel === ChatChannel.STOREFRONT) {
        const matchesUser =
          Boolean(scope.userId) &&
          Boolean(session.user_id) &&
          session.user_id === scope.userId;
        const matchesGuest =
          Boolean(scope.guestSessionId) &&
          Boolean(session.guest_session_id) &&
          session.guest_session_id === scope.guestSessionId &&
          (!session.user_id || session.user_id === scope.userId);
        if (!matchesUser && !matchesGuest) {
          throw new ChatSessionError(
            403,
            ErrorCode.FORBIDDEN,
            'Bạn không có quyền truy cập phiên trò chuyện này.',
          );
        }
      } else if (sessionChannel === ChatChannel.ADMIN_MCP) {
        if (!scope.userId || !session.user_id || session.user_id !== scope.userId) {
          throw new ChatSessionError(
            403,
            ErrorCode.FORBIDDEN,
            'Phiên Admin MCP Copilot này thuộc về quản trị viên khác.',
          );
        }
      } else if (sessionChannel === ChatChannel.PARTNER) {
        if (!scope.supplierId || session.supplier_id !== scope.supplierId) {
          throw new ChatSessionError(
            403,
            ErrorCode.FORBIDDEN,
            'Phiên Partner Copilot không thuộc phạm vi nhà cung cấp hiện tại.',
          );
        }
      }
    }
  }

  public async createSession(input: {
    id?: string;
    channel?: ChatChannel;
    sourcePlatform?: OmnichannelPlatform | string | null;
    externalThreadId?: string | null;
    externalOrderSn?: string | null;
    replyWindowExpiresAt?: string | Date | null;
    frustrationScore?: number | null;
    frustrationLevel?: FrustrationLevel | string | null;
    fraudClusterRisk?: FraudClusterRiskLevel | string | null;
    userId?: string | null;
    guestSessionId?: string | null;
    actorRole?: string;
    supplierId?: string | null;
    title?: string | null;
    attributedTryonJobId?: string | null;
    attributedOrderCode?: string | null;
  }): Promise<ChatSessionDTO> {
    const channel = input.channel ?? ChatChannel.STOREFRONT;
    if (channel === ChatChannel.PARTNER && !input.supplierId?.trim()) {
      throw new ChatSessionError(
        403,
        ErrorCode.FORBIDDEN,
        'Partner Copilot yêu cầu supplier_id xác thực từ JWT.',
      );
    }

    const db = await this.getDb();
    const id = input.id?.trim() || randomUUID();
    const sessionCode = generateSessionCode(channel);
    const sourcePlatform = normalizeOmnichannelPlatform(
      input.sourcePlatform,
      OmnichannelPlatform.WEB_STOREFRONT,
    );
    const externalThreadId = input.externalThreadId?.trim()
      ? input.externalThreadId.trim().slice(0, 128)
      : null;
    const externalOrderSn = input.externalOrderSn?.trim()
      ? input.externalOrderSn.trim().slice(0, 64)
      : null;
    const replyWindowExpiresAt: string | null = (() => {
      if (!input.replyWindowExpiresAt) return null;
      const d =
        input.replyWindowExpiresAt instanceof Date
          ? input.replyWindowExpiresAt
          : new Date(String(input.replyWindowExpiresAt).trim());
      return Number.isNaN(d.getTime()) ? null : d.toISOString();
    })();
    const frustrationScore =
      input.frustrationScore !== undefined &&
      input.frustrationScore !== null &&
      Number.isFinite(Number(input.frustrationScore))
        ? Math.max(0, Math.min(100, Math.round(Number(input.frustrationScore))))
        : 0;
    const frustrationLevel: FrustrationLevel = (() => {
      if (!input.frustrationLevel) return FrustrationLevel.CALM;
      const parsed = FrustrationLevelSchema.safeParse(
        String(input.frustrationLevel).trim().toUpperCase(),
      );
      return parsed.success ? parsed.data : FrustrationLevel.CALM;
    })();
    const fraudClusterRisk: FraudClusterRiskLevel = (() => {
      if (!input.fraudClusterRisk) return FraudClusterRiskLevel.NONE;
      const parsed = FraudClusterRiskLevelSchema.safeParse(
        String(input.fraudClusterRisk).trim().toUpperCase(),
      );
      return parsed.success ? parsed.data : FraudClusterRiskLevel.NONE;
    })();

    const cleanTitle = input.title?.trim()
      ? buildSmartTitle(maskPiiWithReport(input.title.trim()).maskedText)
      : DEFAULT_SESSION_TITLE;
    const sessionKeySalt = this.cryptoEngine.generateSessionKeySalt();
    const sessionDek = this.cryptoEngine.deriveSessionDek(sessionKeySalt);
    const { titleOnDisk, titleEnc } = this.encryptSessionTitleForStorage(
      id,
      cleanTitle,
      sessionDek,
    );
    const initialBlindText = [
      sessionCode,
      input.attributedOrderCode?.trim() ?? '',
      externalOrderSn ?? '',
      titleEnc ? cleanTitle : '',
    ]
      .filter(Boolean)
      .join(' ');
    const initialBlindHashes = this.cryptoEngine.mergeBlindSearchHashes(
      this.buildOmnichannelHighSpecificitySessionHashes({
        sourcePlatform,
        externalThreadId,
      }),
      this.cryptoEngine.buildBlindSearchHashes(
        initialBlindText,
        MAX_SESSION_BLIND_INDEX_HASHES,
      ),
      MAX_SESSION_BLIND_INDEX_HASHES,
    );
    const actorRole =
      input.actorRole?.trim() ||
      (channel === ChatChannel.PARTNER
        ? Role.SUPPLIER
        : input.userId
          ? Role.CUSTOMER
          : 'GUEST_CUSTOMER');

    const res = await db.query<SessionDbRow>(
      `INSERT INTO chat_sessions (
         id, session_code, channel, status, user_id, guest_session_id,
         actor_role, supplier_id, title, title_enc,
         session_key_salt, encryption_version,
         last_message_preview, last_message_preview_enc, session_blind_hashes,
         attributed_tryon_job_id, attributed_order_code,
         source_platform, external_thread_id, external_order_sn,
         reply_window_expires_at, frustration_score, frustration_level, fraud_cluster_risk,
         last_message_at, created_at, updated_at
       )
       VALUES (
         $1, $2, $3, 'ACTIVE', $4, $5,
         $6, $7, $8, $9,
         $10, 1,
         '', NULL, $11::text[],
         $12, $13,
         $14, $15, $16,
         $17::timestamptz, $18, $19, $20,
         NOW(), NOW(), NOW()
       )
       ON CONFLICT (id) DO UPDATE SET updated_at = NOW()
       RETURNING *`,
      [
        id,
        sessionCode,
        channel,
        input.userId?.trim() || null,
        input.guestSessionId?.trim() || null,
        actorRole,
        input.supplierId?.trim() || null,
        titleOnDisk,
        titleEnc,
        sessionKeySalt,
        initialBlindHashes,
        input.attributedTryonJobId?.trim() || null,
        input.attributedOrderCode?.trim() || null,
        sourcePlatform,
        externalThreadId,
        externalOrderSn,
        replyWindowExpiresAt,
        frustrationScore,
        frustrationLevel,
        fraudClusterRisk,
      ],
    );

    this.fraudRingService?.invalidateGraphCache();
    return this.toSessionDto({ ...res.rows[0], message_count: 0 });
  }

  /**
   * Looks up an open omnichannel session by `(source_platform, external_thread_id)`
   * (`status NOT IN ('RESOLVED', 'AUTO_RESOLVED', 'FLAGGED_ABUSE', 'ARCHIVED')`) so
   * multi-turn webhook threads reuse the active session cleanly, creating a new session
   * when no open thread session exists.
   */
  public async findOrCreateActiveOmnichannelThreadSession(input: {
    sourcePlatform: OmnichannelPlatform | string;
    externalThreadId: string;
    externalOrderSn?: string | null;
    replyWindowExpiresAt?: string | Date | null;
    userId?: string | null;
    guestSessionId?: string | null;
    actorRole?: string;
    title?: string | null;
    attributedOrderCode?: string | null;
  }): Promise<ChatSessionDTO & { wasCreated: boolean }> {
    const sourcePlatform = normalizeOmnichannelPlatform(
      input.sourcePlatform,
      OmnichannelPlatform.WEB_STOREFRONT,
    );
    const cleanThreadId = input.externalThreadId?.trim().slice(0, 128) ?? '';
    if (!cleanThreadId) {
      throw new ChatSessionError(
        400,
        ErrorCode.VALIDATION_ERROR,
        'externalThreadId is required for findOrCreateActiveOmnichannelThreadSession.',
      );
    }

    const cleanOrderSn = input.externalOrderSn?.trim()
      ? input.externalOrderSn.trim().slice(0, 64)
      : null;
    const cleanReplyWindowIso: string | null = (() => {
      if (!input.replyWindowExpiresAt) return null;
      const d =
        input.replyWindowExpiresAt instanceof Date
          ? input.replyWindowExpiresAt
          : new Date(String(input.replyWindowExpiresAt).trim());
      return Number.isNaN(d.getTime()) ? null : d.toISOString();
    })();
    const cleanUserId = input.userId?.trim() || null;
    const cleanAttrOrderCode = input.attributedOrderCode?.trim() || null;

    const db = await this.getDb();
    const existingLookup = await db.query<{ id: string }>(
      `SELECT id
       FROM chat_sessions
       WHERE source_platform = $1
         AND external_thread_id = $2
         AND status NOT IN ${CLOSED_STATUS_SQL_LIST}
       ORDER BY last_message_at DESC, created_at DESC
       LIMIT 1`,
      [sourcePlatform, cleanThreadId],
    );

    const existingId = existingLookup.rows[0]?.id ?? null;
    if (existingId) {
      if (cleanOrderSn || cleanReplyWindowIso || cleanUserId || cleanAttrOrderCode) {
        await db.transaction(async (tx) => {
          await tx.query(
            `UPDATE chat_sessions
             SET external_order_sn = COALESCE($2, external_order_sn),
                 reply_window_expires_at = COALESCE($3::timestamptz, reply_window_expires_at),
                 user_id = COALESCE(user_id, $4),
                 attributed_order_code = COALESCE($5, attributed_order_code),
                 updated_at = NOW()
             WHERE id = $1`,
            [
              existingId,
              cleanOrderSn,
              cleanReplyWindowIso,
              cleanUserId,
              cleanAttrOrderCode,
            ],
          );
          if (cleanOrderSn) {
            await this.appendSessionBlindHashesTx(tx, existingId, cleanOrderSn);
          }
          if (cleanAttrOrderCode) {
            await this.appendSessionBlindHashesTx(tx, existingId, cleanAttrOrderCode);
          }
        });
      }
      const existingRow = await this.getSessionRowById(existingId);
      if (existingRow) {
        return {
          ...this.toSessionDto(existingRow),
          wasCreated: false,
        };
      }
    }

    const defaultGuestId =
      cleanUserId
        ? null
        : input.guestSessionId?.trim() ||
          `ext_${sourcePlatform.toLowerCase()}_${createHash('sha256')
            .update(`${sourcePlatform}:${cleanThreadId}`, 'utf8')
            .digest('hex')
            .slice(0, 16)}`;

    const created = await this.createSession({
      channel: ChatChannel.STOREFRONT,
      sourcePlatform,
      externalThreadId: cleanThreadId,
      externalOrderSn: cleanOrderSn,
      replyWindowExpiresAt: cleanReplyWindowIso,
      userId: cleanUserId,
      guestSessionId: defaultGuestId,
      actorRole: input.actorRole,
      title: input.title ?? null,
      attributedOrderCode: cleanAttrOrderCode,
    });

    return {
      ...created,
      wasCreated: true,
    };
  }

  public async getSession(
    sessionId: string,
    scope: {
      channel?: ChatChannel;
      allowedChannels?: readonly ChatChannel[];
      userId?: string | null;
      guestSessionId?: string | null;
      supplierId?: string | null;
      isSuperAdmin?: boolean;
      requireOwner?: boolean;
      includeInternalWhispers?: boolean;
    } = {},
  ): Promise<ChatSessionDTO | null> {
    const row = await this.getSessionRowById(sessionId, {
      includeInternalWhispers: scope.includeInternalWhispers === true,
    });
    if (!row) {
      return null;
    }
    if (
      scope.channel ||
      (scope.allowedChannels && scope.allowedChannels.length > 0) ||
      scope.requireOwner
    ) {
      this.assertSessionOwnership(row, scope);
    }
    return this.toSessionDto(row);
  }

  public async getAdminTabCounts(
    scope: {
      channel?: ChatChannel;
      sourcePlatform?: OmnichannelPlatform | string;
      allowedChannels?: readonly ChatChannel[];
      currentAgentId?: string | null;
      includeSandboxSimulations?: boolean;
    } = {},
  ): Promise<AdminChatbotTabCounts> {
    return this.computeTabCounts(scope);
  }

  public async computeTabCounts(
    scope: {
      channel?: ChatChannel;
      sourcePlatform?: OmnichannelPlatform | string;
      allowedChannels?: readonly ChatChannel[];
      currentAgentId?: string | null;
      includeSandboxSimulations?: boolean;
    } = {},
  ): Promise<AdminChatbotTabCounts> {
    const db = await this.getDb();
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (scope.includeSandboxSimulations !== true) {
      conditions.push(NON_SANDBOX_SESSION_SQL_GUARD);
    }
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

  public async markSessionReadByStaff(
    sessionId: string,
    input: {
      actorId?: string | null;
      allowedChannels?: readonly ChatChannel[];
      correlationId?: string;
    } = {},
  ): Promise<{
    session: ChatSessionDTO;
    tabCounts: AdminChatbotTabCounts;
  }> {
    const existing = await this.getSessionRowById(sessionId);
    if (!existing) {
      throw new ChatSessionError(
        404,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy phiên trò chuyện "${sessionId}".`,
      );
    }
    this.assertSessionOwnership(existing, { allowedChannels: input.allowedChannels });

    const db = await this.getDb();
    await db.query(
      `UPDATE chat_sessions
       SET unread_staff_count = 0,
           last_staff_read_at = NOW()
       WHERE id = $1`,
      [sessionId],
    );

    const updated = this.toSessionDto(
      (await this.getSessionRowById(sessionId)) ?? existing,
    );
    const tabCounts = await this.computeTabCounts({
      allowedChannels: input.allowedChannels,
      currentAgentId: input.actorId ?? null,
    });

    await this.emitRealtimeEvent({
      event: CHAT_SOCKET_EVENTS.SESSION_UNREAD_UPDATED,
      sessionId: updated.id,
      channel: updated.channel,
      status: updated.status,
      aiMuted: updated.aiMuted,
      notifyAdminQueue: true,
      broadcastToSessionRoom: false,
      correlationId: input.correlationId,
      payload: {
        sessionId: updated.id,
        sessionCode: updated.sessionCode,
        channel: updated.channel,
        status: updated.status,
        unreadStaffCount: 0,
        awaitingStaffReply: Boolean(updated.awaitingStaffReply),
        lastCustomerMessageAt: updated.lastCustomerMessageAt ?? null,
        lastStaffReadAt: updated.lastStaffReadAt ?? null,
        lastMessagePreview: updated.lastMessagePreview ?? null,
        actorId: input.actorId ?? null,
        tabCounts,
        timestamp: updated.lastStaffReadAt ?? new Date().toISOString(),
      },
    });

    return {
      session: updated,
      tabCounts,
    };
  }

  public async listEscalatedQueue(
    query: Partial<AdminChatbotSessionsQuery> & {
      currentAgentId?: string;
      allowedChannels?: readonly ChatChannel[];
      includeSandboxSimulations?: boolean;
    } = {},
  ): Promise<{
    sessions: ChatSessionDTO[];
    items: ChatSessionDTO[];
    total: number;
    escalatedCount: number;
    tabCounts: AdminChatbotTabCounts;
  }> {
    return this.listAdminSessions({
      ...query,
      status: query.status ?? ChatSessionStatus.ESCALATED_TO_HUMAN,
    });
  }

  public async listAdminSessions(
    query: Partial<AdminChatbotSessionsQuery> & {
      currentAgentId?: string;
      allowedChannels?: readonly ChatChannel[];
      includeInternalWhispers?: boolean;
      includeSandboxSimulations?: boolean;
    } = {},
  ): Promise<{
    sessions: ChatSessionDTO[];
    items: ChatSessionDTO[];
    total: number;
    escalatedCount: number;
    tabCounts: AdminChatbotTabCounts;
  }> {
    const effectiveLimit = query.limit ?? query.pageSize ?? 20;
    const effectivePage = query.page ?? 1;
    const effectiveOffset =
      query.offset ?? Math.max(0, (effectivePage - 1) * effectiveLimit);
    return this.listSessions({
      tab: query.tab,
      currentAgentId: query.currentAgentId,
      channel: query.channel,
      sourcePlatform: query.sourcePlatform,
      allowedChannels: query.allowedChannels,
      status: query.status,
      intent: query.intent,
      csat: query.csat,
      ragStatus: query.ragStatus,
      model: query.model ?? query.modelName,
      assignedAgentId: query.assignedAgentId,
      search: query.search,
      hasSecurityFlags: query.hasSecurityFlags,
      riskLevel: query.riskLevel,
      priorityTier: query.priorityTier,
      issueCategory: query.issueCategory,
      slaBreached: query.slaBreached,
      unassignedOnly: query.unassignedOnly,
      sortBy: query.sortBy,
      minLatencyMs: query.minLatencyMs,
      maxLatencyMs: query.maxLatencyMs,
      includeArchived: query.status === ChatSessionStatus.ARCHIVED,
      pinEscalatedFirst: true,
      includeInternalWhispers: query.includeInternalWhispers,
      includeSandboxSimulations: query.includeSandboxSimulations,
      limit: effectiveLimit,
      offset: effectiveOffset,
    });
  }

  public async listSessions(filter: {
    tab?: AdminChatbotInboxTab;
    currentAgentId?: string;
    channel?: ChatChannel;
    sourcePlatform?: OmnichannelPlatform | string;
    allowedChannels?: readonly ChatChannel[];
    status?: ChatSessionStatus;
    userId?: string;
    guestSessionId?: string;
    supplierId?: string;
    intent?: string;
    csat?: ChatFeedbackRating;
    ragStatus?: ChatRagStatus;
    model?: string;
    assignedAgentId?: string;
    search?: string;
    hasSecurityFlags?: boolean;
    riskLevel?: ChatRiskLevel;
    priorityTier?: ChatPriorityTier;
    issueCategory?: string;
    slaBreached?: boolean;
    unassignedOnly?: boolean;
    sortBy?: AdminChatbotSessionsSortBy;
    minLatencyMs?: number;
    maxLatencyMs?: number;
    includeArchived?: boolean;
    pinEscalatedFirst?: boolean;
    includeInternalWhispers?: boolean;
    includeSandboxSimulations?: boolean;
    limit?: number;
    offset?: number;
  }): Promise<{
    sessions: ChatSessionDTO[];
    items: ChatSessionDTO[];
    total: number;
    escalatedCount: number;
    tabCounts: AdminChatbotTabCounts;
  }> {
    const db = await this.getDb();
    const conditions: string[] = [];
    const params: unknown[] = [];
    const msgVisFilter =
      filter.includeInternalWhispers === true
        ? ''
        : " AND COALESCE(m.visibility, 'PUBLIC') = 'PUBLIC'";

    const isAdminInboxScope =
      !filter.userId &&
      !filter.guestSessionId &&
      filter.includeSandboxSimulations !== true;
    if (isAdminInboxScope) {
      conditions.push(NON_SANDBOX_SESSION_SQL_GUARD);
    }

    if (filter.channel) {
      params.push(filter.channel);
      conditions.push(`s.channel = $${params.length}`);
    }
    if (filter.sourcePlatform) {
      params.push(
        normalizeOmnichannelPlatform(
          filter.sourcePlatform,
          OmnichannelPlatform.WEB_STOREFRONT,
        ),
      );
      conditions.push(
        `COALESCE(s.source_platform, 'WEB_STOREFRONT') = $${params.length}`,
      );
    }
    if (filter.allowedChannels && filter.allowedChannels.length > 0) {
      const placeholders = filter.allowedChannels.map((ch) => {
        params.push(ch);
        return `$${params.length}`;
      });
      conditions.push(`s.channel IN (${placeholders.join(', ')})`);
    }

    const effectiveTab = filter.tab;
    const effectiveAgentId =
      filter.currentAgentId?.trim() || filter.assignedAgentId?.trim() || null;

    if (effectiveTab === AdminChatbotInboxTab.NEEDS_ACTION) {
      conditions.push(NEEDS_ACTION_PREDICATE_SQL);
    } else if (effectiveTab === AdminChatbotInboxTab.MINE) {
      if (effectiveAgentId) {
        params.push(effectiveAgentId);
        conditions.push(
          `(s.assigned_agent_id = $${params.length} AND s.status NOT IN ${CLOSED_STATUS_SQL_LIST})`,
        );
      } else {
        conditions.push('1 = 0');
      }
    } else if (effectiveTab === AdminChatbotInboxTab.WAITING_IMAGE) {
      conditions.push(`s.status = 'WAITING_EVIDENCE'`);
    } else if (effectiveTab === AdminChatbotInboxTab.COMPLETED) {
      conditions.push(`s.status IN ('RESOLVED', 'AUTO_RESOLVED')`);
    }

    if (filter.status) {
      params.push(filter.status);
      conditions.push(`s.status = $${params.length}`);
    } else if (!filter.includeArchived) {
      conditions.push(`s.status <> 'ARCHIVED'`);
    }

    if (filter.userId && filter.guestSessionId) {
      params.push(filter.userId);
      const uIdx = params.length;
      params.push(filter.guestSessionId);
      const gIdx = params.length;
      conditions.push(
        `(s.user_id = $${uIdx} OR (s.guest_session_id = $${gIdx} AND s.user_id IS NULL))`,
      );
    } else if (filter.userId) {
      params.push(filter.userId);
      conditions.push(`s.user_id = $${params.length}`);
    } else if (filter.guestSessionId) {
      params.push(filter.guestSessionId);
      conditions.push(`s.guest_session_id = $${params.length}`);
    }

    if (filter.supplierId) {
      params.push(filter.supplierId);
      conditions.push(`s.supplier_id = $${params.length}`);
    }
    if (filter.intent) {
      params.push(`%${filter.intent.trim()}%`);
      conditions.push(`s.primary_intent ILIKE $${params.length}`);
    }
    if (filter.model) {
      params.push(`%${filter.model.trim()}%`);
      conditions.push(`s.model_name ILIKE $${params.length}`);
    }
    if (filter.assignedAgentId && effectiveTab !== AdminChatbotInboxTab.MINE) {
      params.push(filter.assignedAgentId.trim());
      conditions.push(`s.assigned_agent_id = $${params.length}`);
    }
    if (filter.unassignedOnly === true) {
      conditions.push('s.assigned_agent_id IS NULL');
    }
    if (filter.priorityTier) {
      const tierUpper = String(filter.priorityTier).trim().toUpperCase();
      if (tierUpper === ChatPriorityTier.URGENT) {
        conditions.push(`s.priority_tier IN ('URGENT', 'CRITICAL')`);
      } else {
        params.push(tierUpper);
        conditions.push(`s.priority_tier = $${params.length}`);
      }
    }
    if (filter.riskLevel) {
      params.push(filter.riskLevel);
      conditions.push(`COALESCE(s.handover_summary_jsonb->>'riskLevel', '') = $${params.length}`);
    }
    if (filter.issueCategory && filter.issueCategory.trim()) {
      params.push(filter.issueCategory.trim().toUpperCase());
      const catIdx = params.length;
      conditions.push(
        `(UPPER(COALESCE(s.complaint_category, '')) = $${catIdx} OR UPPER(COALESCE(s.handover_summary_jsonb->>'issueCategory', '')) = $${catIdx})`,
      );
    }
    if (filter.slaBreached === true) {
      conditions.push(
        `(s.sla_due_at IS NOT NULL AND ((s.first_agent_reply_at IS NOT NULL AND s.first_agent_reply_at > s.sla_due_at) OR (s.first_agent_reply_at IS NULL AND s.status IN ('ESCALATED_TO_HUMAN', 'AGENT_HANDLING') AND s.sla_due_at < NOW())))`,
      );
    } else if (filter.slaBreached === false) {
      conditions.push(
        `(s.sla_due_at IS NULL OR NOT ((s.first_agent_reply_at IS NOT NULL AND s.first_agent_reply_at > s.sla_due_at) OR (s.first_agent_reply_at IS NULL AND s.status IN ('ESCALATED_TO_HUMAN', 'AGENT_HANDLING') AND s.sla_due_at < NOW())))`,
      );
    }
    if (filter.csat === ChatFeedbackRating.UP) {
      conditions.push('s.csat_up_count > 0');
    } else if (filter.csat === ChatFeedbackRating.DOWN) {
      conditions.push('s.csat_down_count > 0');
    }
    if (filter.ragStatus === ChatRagStatus.HIT) {
      conditions.push('s.rag_hit_count > 0');
    } else if (filter.ragStatus === ChatRagStatus.MISS) {
      conditions.push('s.rag_miss_count > 0');
    } else if (filter.ragStatus === ChatRagStatus.SKIPPED) {
      conditions.push('s.rag_hit_count = 0 AND s.rag_miss_count = 0');
    }
    if (filter.hasSecurityFlags === true) {
      conditions.push(`EXISTS (
        SELECT 1 FROM chat_messages m
        WHERE m.session_id = s.id${msgVisFilter}
          AND (
            COALESCE((m.security_flags_jsonb->>'blocked')::boolean, FALSE) = TRUE
            OR COALESCE((m.security_flags_jsonb->>'promptInjectionDetected')::boolean, FALSE) = TRUE
          )
      )`);
    }
    if (filter.search && filter.search.trim()) {
      const searchTrimmed = filter.search.trim();
      const queryHashes =
        this.cryptoEngine.buildSearchQueryBlindHashes(searchTrimmed);
      params.push(`%${searchTrimmed}%`);
      const qIdx = params.length;

      const searchClauses: string[] = [
        `s.session_code ILIKE $${qIdx}`,
        `COALESCE(s.primary_intent, '') ILIKE $${qIdx}`,
        `COALESCE(s.attributed_order_code, '') ILIKE $${qIdx}`,
        `COALESCE(s.external_order_sn, '') ILIKE $${qIdx}`,
        `COALESCE(s.external_thread_id, '') ILIKE $${qIdx}`,
        `(s.title_enc IS NULL AND s.title ILIKE $${qIdx})`,
        `EXISTS (
          SELECT 1 FROM chat_messages m
          WHERE m.session_id = s.id${msgVisFilter}
            AND COALESCE(m.encryption_version, 0) = 0
            AND m.content_redacted ILIKE $${qIdx}
        )`,
      ];

      if (queryHashes.length > 0) {
        params.push(queryHashes);
        const hIdx = params.length;
        searchClauses.unshift(
          `s.session_blind_hashes @> $${hIdx}::text[]`,
          `EXISTS (
            SELECT 1 FROM chat_messages m
            WHERE m.session_id = s.id${msgVisFilter}
              AND m.search_blind_hashes @> $${hIdx}::text[]
          )`,
        );
      }

      conditions.push(`(${searchClauses.join(' OR ')})`);
    }

    const whereSql =
      conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(100, Math.floor(filter.limit ?? 30)));
    const offset = Math.max(0, Math.floor(filter.offset ?? 0));

    const effectiveSortBy: AdminChatbotSessionsSortBy =
      filter.sortBy ??
      (filter.pinEscalatedFirst
        ? AdminChatbotSessionsSortBy.PRIORITY_SLA_FIFO
        : AdminChatbotSessionsSortBy.NEWEST);

    let orderSql: string;
    if (effectiveTab === AdminChatbotInboxTab.NEEDS_ACTION) {
      orderSql = `ORDER BY (COALESCE(s.unread_staff_count, 0) > 0) DESC,
        COALESCE(s.unread_staff_count, 0) DESC,
        COALESCE(s.last_customer_message_at, s.updated_at) DESC,
        s.priority_score DESC`;
    } else if (
      effectiveTab === AdminChatbotInboxTab.MINE ||
      effectiveTab === AdminChatbotInboxTab.WAITING_IMAGE
    ) {
      orderSql = `ORDER BY COALESCE(s.unread_staff_count, 0) DESC,
        COALESCE(s.last_customer_message_at, s.updated_at) DESC`;
    } else if (effectiveTab === AdminChatbotInboxTab.COMPLETED) {
      orderSql = `ORDER BY COALESCE(s.resolved_at, s.closed_at, s.updated_at) DESC`;
    } else if (effectiveTab === AdminChatbotInboxTab.ALL) {
      orderSql = `ORDER BY CASE
          WHEN s.status IN ${CLOSED_STATUS_SQL_LIST} THEN 1
          ELSE 0
        END ASC,
        COALESCE(s.unread_staff_count, 0) DESC,
        COALESCE(s.last_customer_message_at, s.updated_at) DESC`;
    } else {
      orderSql =
        effectiveSortBy === AdminChatbotSessionsSortBy.PRIORITY_SLA_FIFO
          ? `ORDER BY CASE
               WHEN s.status = 'ESCALATED_TO_HUMAN' THEN 0
               WHEN s.status = 'AGENT_HANDLING' THEN 1
               WHEN s.status = 'WAITING_EVIDENCE' THEN 2
               WHEN s.status = 'FLAGGED_ABUSE' THEN 3
               ELSE 4
             END ASC,
             s.priority_score DESC,
             s.sla_due_at ASC NULLS LAST,
             s.escalated_at ASC NULLS LAST,
             s.last_message_at DESC`
          : effectiveSortBy === AdminChatbotSessionsSortBy.OLDEST
            ? 'ORDER BY s.created_at ASC, s.last_message_at ASC'
            : 'ORDER BY s.last_message_at DESC';
    }

    const countRes = await db.query<{ total: number | string; escalated: number | string }>(
      `SELECT COUNT(*)::int AS total,
              COALESCE(SUM(CASE WHEN s.status = 'ESCALATED_TO_HUMAN' THEN 1 ELSE 0 END), 0)::int AS escalated
       FROM chat_sessions s
       ${whereSql}`,
      params,
    );

    const listParams = [...params, limit, offset];
    const rowsRes = await db.query<SessionDbRow>(
      `${buildSessionSelectFromSql(msgVisFilter)}
       ${whereSql}
       ${orderSql}
       LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams,
    );

    let sessions = rowsRes.rows.map((r) => this.toSessionDto(r));
    if (filter.minLatencyMs !== undefined) {
      sessions = sessions.filter((s) => (s.avgLatencyMs ?? 0) >= filter.minLatencyMs!);
    }
    if (filter.maxLatencyMs !== undefined) {
      sessions = sessions.filter((s) => (s.avgLatencyMs ?? 0) <= filter.maxLatencyMs!);
    }

    const tabCounts = await this.computeTabCounts({
      channel: filter.channel,
      sourcePlatform: filter.sourcePlatform,
      allowedChannels: filter.allowedChannels,
      currentAgentId: effectiveAgentId,
      includeSandboxSimulations: filter.includeSandboxSimulations,
    });

    return {
      sessions,
      items: sessions,
      total: Number(countRes.rows[0]?.total ?? sessions.length),
      escalatedCount: Number(countRes.rows[0]?.escalated ?? 0),
      tabCounts,
    };
  }

  public async getSessionDetail(
    sessionId: string,
    scope: {
      channel?: ChatChannel;
      allowedChannels?: readonly ChatChannel[];
      userId?: string | null;
      guestSessionId?: string | null;
      supplierId?: string | null;
      isSuperAdmin?: boolean;
      requireOwner?: boolean;
      includeInternalWhispers?: boolean;
    } = {},
  ): Promise<ChatSessionDetailDTO> {
    const includeInternalWhispers = scope.includeInternalWhispers === true;
    const row = await this.getSessionRowById(sessionId, {
      includeInternalWhispers,
    });
    if (!row) {
      throw new ChatSessionError(
        404,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy phiên trò chuyện "${sessionId}".`,
      );
    }
    this.assertSessionOwnership(row, scope);

    const db = await this.getDb();
    const msgVisClause = includeInternalWhispers
      ? ''
      : " AND COALESCE(m.visibility, 'PUBLIC') = 'PUBLIC'";
    const [msgsRes, tracesRes, handoverRes, annotRes, attachRes] = await Promise.all([
      db.query<MessageDbRow>(
        `SELECT m.*,
                (
                  SELECT a.rating FROM chat_feedback_annotations a
                  WHERE a.message_id = m.id AND a.rating IS NOT NULL
                  ORDER BY a.created_at DESC
                  LIMIT 1
                ) AS feedback_rating
         FROM chat_messages m
         WHERE m.session_id = $1${msgVisClause}
         ORDER BY m.seq_no ASC`,
        [sessionId],
      ),
      db.query<ToolTraceDbRow>(
        `SELECT * FROM chat_tool_traces
         WHERE session_id = $1
         ORDER BY created_at ASC`,
        [sessionId],
      ),
      db.query<HandoverEventDbRow>(
        `SELECT * FROM chat_handover_events
         WHERE session_id = $1
         ORDER BY created_at ASC`,
        [sessionId],
      ),
      db.query<AnnotationDbRow>(
        `SELECT * FROM chat_feedback_annotations
         WHERE session_id = $1
         ORDER BY created_at DESC`,
        [sessionId],
      ),
      db.query<ReceiptAttachmentDbRow>(
        `SELECT a.*, dup.order_code AS duplicate_of_order_code
         FROM chat_receipt_attachments a
         LEFT JOIN chat_receipt_attachments dup ON dup.id = a.duplicate_of_attachment_id
         WHERE a.session_id = $1
         ORDER BY a.created_at ASC`,
        [sessionId],
      ),
    ]);

    const attachments = attachRes.rows.map(mapAttachmentRow);
    const attachmentsByMessage = new Map<string, ChatReceiptAttachment[]>();
    for (const att of attachments) {
      if (!att.messageId) continue;
      const list = attachmentsByMessage.get(att.messageId) ?? [];
      list.push(att);
      attachmentsByMessage.set(att.messageId, list);
    }

    const sessionCrypto = this.resolveSessionCryptoContext(row);
    const messages = msgsRes.rows.map((msgRow) => {
      const dto = this.toMessageDto(msgRow, sessionCrypto, {
        includeRoutingTelemetry: includeInternalWhispers,
        includeInternalWhispers,
      });
      const msgAttachments = attachmentsByMessage.get(dto.id);
      return msgAttachments && msgAttachments.length > 0
        ? { ...dto, attachments: msgAttachments }
        : dto;
    });

    let latestFrustrationTrajectory: FrustrationTrajectory | null = null;
    for (let idx = msgsRes.rows.length - 1; idx >= 0; idx -= 1) {
      const rawMsgRow = msgsRes.rows[idx];
      if (!rawMsgRow || rawMsgRow.sender_type !== ChatSenderType.USER) continue;
      const rawFlags = parseJsonValue<Record<string, unknown>>(
        rawMsgRow.security_flags_jsonb,
        {},
      );
      if (rawFlags.frustrationTrajectory) {
        const parsedTraj = FrustrationTrajectorySchema.safeParse(
          rawFlags.frustrationTrajectory,
        );
        if (parsedTraj.success) {
          latestFrustrationTrajectory = parsedTraj.data;
          break;
        }
      }
    }

    const sessionDto = this.toSessionDto(row);
    return {
      session: sessionDto,
      messages,
      toolTraces: tracesRes.rows.map(mapToolTraceRow),
      handoverEvents: handoverRes.rows.map(mapHandoverRow),
      feedbackAnnotations: annotRes.rows.map(mapAnnotationRow),
      attachments,
      verifiedOrderContext: sessionDto.verifiedOrderContext ?? null,
      customerOrderProfile: sessionDto.customerOrderProfile ?? null,
      legitimacyVerdict: sessionDto.legitimacyVerdict ?? null,
      sizeExchangeContext: sessionDto.sizeExchangeContext ?? null,
      sourcePlatform: sessionDto.sourcePlatform ?? OmnichannelPlatform.WEB_STOREFRONT,
      externalThreadId: sessionDto.externalThreadId ?? null,
      externalOrderSn: sessionDto.externalOrderSn ?? null,
      replyWindowExpiresAt: sessionDto.replyWindowExpiresAt ?? null,
      frustrationScore: sessionDto.frustrationScore ?? 0,
      frustrationLevel: sessionDto.frustrationLevel ?? FrustrationLevel.CALM,
      fraudClusterRisk: sessionDto.fraudClusterRisk ?? FraudClusterRiskLevel.NONE,
      ...(latestFrustrationTrajectory
        ? { frustrationTrajectory: latestFrustrationTrajectory }
        : {}),
    };
  }

  public async checkSessionAccess(
    sessionId: string,
    params: {
      userId?: string | null;
      guestSessionId?: string | null;
      supplierId?: string | null;
      roles?: readonly string[];
    },
  ): Promise<{
    exists: boolean;
    authorized: boolean;
    allowed: boolean;
    sessionId: string;
    channel: ChatChannel | null;
    status: ChatSessionStatus | null;
    aiMuted: boolean;
    ownerUserId: string | null;
    ownerGuestSessionId: string | null;
    supplierId: string | null;
    attachmentCount: number;
  }> {
    const row = await this.getSessionRowById(sessionId);
    if (!row) {
      return {
        exists: false,
        authorized: false,
        allowed: false,
        sessionId,
        channel: null,
        status: null,
        aiMuted: false,
        ownerUserId: null,
        ownerGuestSessionId: null,
        supplierId: null,
        attachmentCount: 0,
      };
    }

    const channel = String(row.channel) as ChatChannel;
    const status = String(row.status) as ChatSessionStatus;
    const roles = (params.roles ?? []).map((r) => String(r).toUpperCase());
    const isSuperAdmin = roles.includes(Role.SUPER_ADMIN);
    const isCatalogAdmin = roles.includes(Role.CATALOG_AI_OPERATOR);
    const isWarehouseAdmin = roles.includes(Role.WAREHOUSE_MANAGER);
    const isOrderStaff = roles.includes(Role.ORDER_STAFF);

    let authorized = false;
    if (isSuperAdmin || isCatalogAdmin || isWarehouseAdmin) {
      authorized = true;
    } else if (isOrderStaff) {
      authorized = channel === ChatChannel.STOREFRONT;
    } else if (channel === ChatChannel.PARTNER) {
      authorized = Boolean(
        params.supplierId && row.supplier_id && row.supplier_id === params.supplierId,
      );
    } else if (channel === ChatChannel.STOREFRONT) {
      const userMatch = Boolean(params.userId && row.user_id && row.user_id === params.userId);
      const guestMatch = Boolean(
        params.guestSessionId &&
          row.guest_session_id &&
          row.guest_session_id === params.guestSessionId &&
          (!row.user_id || row.user_id === params.userId),
      );
      authorized = userMatch || guestMatch;
    }

    return {
      exists: true,
      authorized,
      allowed: authorized,
      sessionId: String(row.id),
      channel,
      status,
      aiMuted: Boolean(row.ai_muted),
      ownerUserId: row.user_id ? String(row.user_id) : null,
      ownerGuestSessionId: row.guest_session_id ? String(row.guest_session_id) : null,
      supplierId: row.supplier_id ? String(row.supplier_id) : null,
      attachmentCount: Math.max(0, Math.round(Number(row.attachment_count ?? 0))),
    };
  }

  public async archiveSession(
    sessionId: string,
    scope: {
      channel?: ChatChannel;
      userId?: string | null;
      guestSessionId?: string | null;
      supplierId?: string | null;
      isSuperAdmin?: boolean;
      requireOwner?: boolean;
    } = {},
  ): Promise<ChatSessionDTO> {
    const row = await this.getSessionRowById(sessionId);
    if (!row) {
      throw new ChatSessionError(
        404,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy phiên trò chuyện "${sessionId}".`,
      );
    }
    this.assertSessionOwnership(row, scope);

    const db = await this.getDb();
    const updatedRes = await db.query<SessionDbRow>(
      `UPDATE chat_sessions
       SET status = 'ARCHIVED',
           ai_muted = TRUE,
           closed_at = COALESCE(closed_at, NOW()),
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [sessionId],
    );
    await this.cancelAllLifecycleTimers(sessionId);
    if (row.assigned_agent_id) {
      await this.syncAgentWipInRedis(row.assigned_agent_id);
    }
    const updated = this.toSessionDto(updatedRes.rows[0]);
    await this.emitRealtimeEvent({
      event: CHAT_SOCKET_EVENTS.SESSION_CLOSED,
      sessionId: updated.id,
      channel: updated.channel,
      status: ChatSessionStatus.ARCHIVED,
      aiMuted: true,
      notifyAdminQueue: false,
      payload: {
        sessionId: updated.id,
        sessionCode: updated.sessionCode,
        status: ChatSessionStatus.ARCHIVED,
        closedBy: scope.userId ?? scope.guestSessionId ?? null,
        reason: 'USER_ARCHIVED',
        timestamp: new Date().toISOString(),
      },
    });
    return updated;
  }

  public async claimGuestSessions(
    guestSessionId: string,
    userId: string,
  ): Promise<{
    claimedCount: number;
    sessionIds: string[];
    sessions: ChatSessionDTO[];
  }> {
    const cleanGuest = guestSessionId.trim();
    const cleanUser = userId.trim();
    if (!cleanGuest || !cleanUser) {
      throw new ChatSessionError(
        400,
        ErrorCode.VALIDATION_ERROR,
        'guestSessionId và userId là bắt buộc để hợp nhất phiên khách vãng lai.',
      );
    }

    const db = await this.getDb();
    const res = await db.query<SessionDbRow>(
      `UPDATE chat_sessions
       SET user_id = $2,
           actor_role = CASE WHEN actor_role = 'GUEST_CUSTOMER' THEN 'CUSTOMER' ELSE actor_role END,
           updated_at = NOW()
       WHERE channel = 'STOREFRONT'
         AND guest_session_id = $1
         AND (user_id IS NULL OR user_id = $2)
       RETURNING *`,
      [cleanGuest, cleanUser],
    );

    const sessions = res.rows.map((r) => this.toSessionDto(r));
    return {
      claimedCount: sessions.length,
      sessionIds: sessions.map((s) => s.id),
      sessions,
    };
  }

  /**
   * Loads the most recent 12 turns (up to 24 USER + AI_ASSISTANT messages) directly from
   * `chat_messages` in chronological order (fixes B13 RAM-only history!).
   */
  public async assertExistingSessionOwnership(
    sessionId: string,
    scope: Parameters<ChatSessionService['assertSessionOwnership']>[1],
  ): Promise<boolean> {
    const existing = await this.getSessionRowById(sessionId);
    if (!existing) {
      return false;
    }
    this.assertSessionOwnership(existing, scope);
    return true;
  }

  public async loadSlidingWindowHistory(
    sessionId: string,
    maxTurns = 12,
  ): Promise<
    Array<{
      role: 'user' | 'assistant';
      content: string;
      detectedIntent?: string | null;
      matchedSecurityRules?: string[];
    }>
  > {
    const db = await this.getDb();
    const maxMessages = Math.max(2, Math.min(48, Math.floor(maxTurns) * 2));
    const [sessRes, res] = await Promise.all([
      db.query<{
        session_key_salt: string | null;
        crypto_shredded_at: string | Date | null;
        dek_shredded_at: string | Date | null;
      }>(
        `SELECT session_key_salt, crypto_shredded_at, dek_shredded_at
         FROM chat_sessions
         WHERE id = $1`,
        [sessionId],
      ),
      db.query<
        Pick<
          MessageDbRow,
          | 'id'
          | 'session_id'
          | 'sender_type'
          | 'visibility'
          | 'content_redacted'
          | 'content_enc'
          | 'encryption_version'
          | 'intent_detected'
          | 'security_flags_jsonb'
        >
      >(
        `SELECT id, session_id, sender_type, visibility, content_redacted, content_enc, encryption_version, intent_detected, security_flags_jsonb
         FROM (
           SELECT id, session_id, seq_no, sender_type, visibility, content_redacted, content_enc, encryption_version, intent_detected, security_flags_jsonb
           FROM chat_messages
           WHERE session_id = $1
             AND COALESCE(visibility, 'PUBLIC') = 'PUBLIC'
             AND sender_type IN ('USER', 'AI_ASSISTANT', 'HUMAN_AGENT')
           ORDER BY seq_no DESC
           LIMIT $2
         ) recent
         ORDER BY seq_no ASC`,
        [sessionId, maxMessages],
      ),
    ]);

    const sessionCrypto = this.resolveSessionCryptoContext(sessRes.rows[0] ?? {});
    if (sessionCrypto.cryptoShredded) {
      return [];
    }

    return res.rows.map((row) => {
      const matchedSecurityRules = extractMatchedSecurityRulesFromFlags(
        row.security_flags_jsonb,
      );
      return {
        role: row.sender_type === ChatSenderType.USER ? 'user' : 'assistant',
        content: this.decryptMessageContentOnRam(row, sessionCrypto),
        detectedIntent: row.intent_detected ?? null,
        ...(matchedSecurityRules ? { matchedSecurityRules } : {}),
      };
    });
  }

  public async sendMessage(
    sessionId: string,
    input: {
      message: string;
      context?: Record<string, unknown>;
      bodyProfile?: Record<string, unknown>;
      savedBodyProfile?: Record<string, unknown> | null;
      ambientViewingProduct?: ChatAmbientViewingProduct | null;
      customerDisplayName?: string | null;
      bypassCache?: boolean;
      attributedTryonJobId?: string;
      attributedOrderCode?: string;
      guestSessionId?: string;
      guestOrderToken?: string;
      verifiedOrderCode?: string;
      complaintCategory?: ChatComplaintCategory;
      orderCode?: string;
      orderStatus?: string;
      paymentStatus?: string;
      orderTotalVnd?: number;
      erpVerificationStatus?: ChatErpVerificationStatus;
      erpContext?: ChatSilentErpContext;
      followUpReceiptReconciliation?: FollowUpReceiptReconciliation | null;
      verifiedOrderContext?: VerifiedOrderProofContext | null;
      customerOrderProfile?: CustomerOrderProfile | null;
      legitimacyVerdict?: CustomerLegitimacyVerdict | null;
      abuseStrikeSnapshot?: AbuseStrikeSnapshot | null;
      suppressAdminEscalation?: boolean;
    },
    caller: CallerAuthContext,
    scope: {
      channel?: ChatChannel;
      userId?: string | null;
      guestSessionId?: string | null;
      supplierId?: string | null;
      isSuperAdmin?: boolean;
      requireOwner?: boolean;
    } = {},
  ): Promise<{
    session: ChatSessionDTO;
    userMessage: ChatMessageDTO;
    assistantMessage: ChatMessageDTO | null;
    toolTraces: ChatToolTraceDTO[];
    chatResponse: ExtendedCopilotChatResponse | null;
    aiMuted: boolean;
    skippedLlm: boolean;
    escalated: boolean;
    handoverEvent: ChatHandoverEventDTO | null;
  }> {
    const endUserOp = this.beginInFlightUserChatOp();
    try {
      return await this.withSessionWriteLock(sessionId, () =>
        this.sendMessageInternal(sessionId, input, caller, scope),
      );
    } catch (err) {
      if (isPgliteOrPostgresCorruptionError(err)) {
        await this.ragService.verifyAndHealChatbotTables({ triggerError: err });
      }
      throw err;
    } finally {
      endUserOp();
    }
  }

  private async sendMessageInternal(
    sessionId: string,
    input: {
      message: string;
      context?: Record<string, unknown>;
      bodyProfile?: Record<string, unknown>;
      savedBodyProfile?: Record<string, unknown> | null;
      ambientViewingProduct?: ChatAmbientViewingProduct | null;
      customerDisplayName?: string | null;
      bypassCache?: boolean;
      attributedTryonJobId?: string;
      attributedOrderCode?: string;
      guestSessionId?: string;
      guestOrderToken?: string;
      verifiedOrderCode?: string;
      complaintCategory?: ChatComplaintCategory;
      orderCode?: string;
      orderStatus?: string;
      paymentStatus?: string;
      orderTotalVnd?: number;
      erpVerificationStatus?: ChatErpVerificationStatus;
      erpContext?: ChatSilentErpContext;
      followUpReceiptReconciliation?: FollowUpReceiptReconciliation | null;
      verifiedOrderContext?: VerifiedOrderProofContext | null;
      customerOrderProfile?: CustomerOrderProfile | null;
      legitimacyVerdict?: CustomerLegitimacyVerdict | null;
      abuseStrikeSnapshot?: AbuseStrikeSnapshot | null;
      suppressAdminEscalation?: boolean;
    },
    caller: CallerAuthContext,
    scope: {
      channel?: ChatChannel;
      userId?: string | null;
      guestSessionId?: string | null;
      supplierId?: string | null;
      isSuperAdmin?: boolean;
      requireOwner?: boolean;
    } = {},
  ): Promise<{
    session: ChatSessionDTO;
    userMessage: ChatMessageDTO;
    assistantMessage: ChatMessageDTO | null;
    toolTraces: ChatToolTraceDTO[];
    chatResponse: ExtendedCopilotChatResponse | null;
    aiMuted: boolean;
    skippedLlm: boolean;
    escalated: boolean;
    handoverEvent: ChatHandoverEventDTO | null;
  }> {
    // 0. REDIS FAST-PATH ONE-WAY LOCK CHECK AT VERY TOP (Multi-replica immediate short-circuit!)
    const isRedisOneWayLocked = await this.redisCache.isHandoverOneWayLocked(sessionId);

    const existingRow = await this.getSessionRowById(sessionId);
    if (!existingRow) {
      throw new ChatSessionError(
        404,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy phiên trò chuyện "${sessionId}".`,
      );
    }
    this.assertSessionOwnership(existingRow, scope);

    const db = await this.getDb();
    const channel = String(existingRow.channel) as ChatChannel;
    const isAdminCopilotChannel = channel === ChatChannel.ADMIN_MCP;
    const status = String(existingRow.status) as ChatSessionStatus;
    const existingDto = this.toSessionDto(existingRow);
    const existingAbuseLevel =
      existingDto.abuseRestrictionLevel ?? AbuseRestrictionLevel.NONE;
    const existingOutcome = existingDto.receiptVerificationOutcome ?? null;
    const existingCooldownUntil = existingDto.abuseCooldownUntil ?? null;
    const isSessionAbuseLocked =
      status === ChatSessionStatus.FLAGGED_ABUSE ||
      existingAbuseLevel === AbuseRestrictionLevel.SESSION_LOCKED;
    const isAbuseBlockedForEscalation = isSessionAbuseBlockedForEscalation({
      status,
      abuseRestrictionLevel: existingAbuseLevel,
      receiptVerificationOutcome: existingOutcome,
    });

    const erp = normalizeSilentErpContext({
      complaintCategory: input.complaintCategory ?? null,
      orderCode: input.orderCode ?? input.attributedOrderCode ?? null,
      orderStatus: input.orderStatus ?? null,
      paymentStatus: input.paymentStatus ?? null,
      orderTotalVnd: input.orderTotalVnd ?? null,
      erpVerificationStatus: input.erpVerificationStatus ?? null,
      erpContext: input.erpContext ?? null,
    });
    const effectiveOrderCodeForRow =
      erp.orderCode ?? input.attributedOrderCode?.trim().toUpperCase() ?? null;
    const followUpReconForAttribution = input.followUpReceiptReconciliation ?? null;
    const isFollowUpOrderAttributionBlocked = Boolean(
      followUpReconForAttribution &&
        (followUpReconForAttribution.erpReceiptCrossCheck.matchStatus ===
          ErpReceiptCrossCheckMatchStatus.UNVERIFIED_ORDER_OWNERSHIP ||
          followUpReconForAttribution.finalVerdict ===
            ReceiptForensicsVerdict.FORGED_OR_REUSED_RECEIPT),
    );
    const rawIncomingVerified = parseWithSchema<VerifiedOrderProofContext>(
      VerifiedOrderProofContextSchema,
      input.verifiedOrderContext,
    );
    const incomingMatchedVerifiedOrderContext: VerifiedOrderProofContext | null =
      rawIncomingVerified?.matched ? rawIncomingVerified : null;
    const trustedVerifiedOrderContextToPersist: VerifiedOrderProofContext | null =
      !isSessionAbuseLocked && !isFollowUpOrderAttributionBlocked
        ? incomingMatchedVerifiedOrderContext
        : null;
    const trustedCustomerOrderProfileToPersist = parseWithSchema<CustomerOrderProfile>(
      CustomerOrderProfileSchema,
      input.customerOrderProfile,
    );
    const trustedLegitimacyVerdictToPersist: CustomerLegitimacyVerdict | null =
      parseWithSchema<CustomerLegitimacyVerdict>(
        CustomerLegitimacyVerdictSchema,
        input.legitimacyVerdict,
      ) ??
      trustedCustomerOrderProfileToPersist?.legitimacyVerdict ??
      null;
    const trustedAbuseStrikeSnapshotToPersist = parseWithSchema<AbuseStrikeSnapshot>(
      AbuseStrikeSnapshotSchema,
      input.abuseStrikeSnapshot,
    );
    const suppressAdminEscalationOnTurn = input.suppressAdminEscalation === true;
    const matchedVerifiedOrderCode =
      trustedVerifiedOrderContextToPersist?.orderCode?.trim().toUpperCase() || null;
    const matchedVerifiedOrderTotal =
      trustedVerifiedOrderContextToPersist &&
      trustedVerifiedOrderContextToPersist.grandTotalVnd !== null &&
      Number.isFinite(trustedVerifiedOrderContextToPersist.grandTotalVnd)
        ? Math.max(0, Math.round(trustedVerifiedOrderContextToPersist.grandTotalVnd))
        : null;
    const safeOrderCodeForSessionRow = isFollowUpOrderAttributionBlocked
      ? null
      : (effectiveOrderCodeForRow ?? matchedVerifiedOrderCode);
    const safeOrderTotalForSessionRow = isFollowUpOrderAttributionBlocked
      ? null
      : (erp.orderTotalVnd ?? matchedVerifiedOrderTotal);
    const effectiveOrderTotalVnd =
      erp.orderTotalVnd ??
      matchedVerifiedOrderTotal ??
      toNullableNumber(existingRow.order_total_vnd);
    const effectiveComplaintCategory =
      erp.complaintCategory ??
      (existingRow.complaint_category
        ? (String(existingRow.complaint_category) as ChatComplaintCategory)
        : null);

    // 1. RE-OPEN EVALUATION (DoD 3) & HARD AI MUTE EVALUATION
    //    - `FLAGGED_ABUSE` and `ARCHIVED` stay strictly locked (SafeCSKH invariant).
    //    - Customer messaging a `RESOLVED` session (or `AUTO_RESOLVED` with new support/complaint)
    //      atomically re-opens it to `ESCALATED_TO_HUMAN` with unread >= 1 & awaiting = TRUE!
    const isLockedTerminal = isAdminCopilotChannel
      ? status === ChatSessionStatus.ARCHIVED
      : status === ChatSessionStatus.FLAGGED_ABUSE ||
        status === ChatSessionStatus.ARCHIVED ||
        isSessionAbuseLocked;

    const isReopenableResolved =
      !isAdminCopilotChannel &&
      !isLockedTerminal &&
      !isAbuseBlockedForEscalation &&
      !suppressAdminEscalationOnTurn &&
      (status === ChatSessionStatus.RESOLVED ||
        (status === ChatSessionStatus.AUTO_RESOLVED &&
          (isComplaintOrDisputeMessage(input.message, effectiveComplaintCategory) ||
            shouldEscalateToHumanAgent({
              isAttachmentUploadEvent: false,
              messageText: input.message,
              isAbuseBlocked: false,
              suppressAdminEscalation: false,
              isSubstantiveComplaint: isComplaintOrDisputeMessage(
                input.message,
                effectiveComplaintCategory,
              ),
            }).shouldEscalate ||
            /\b(ho tro|nhan vien|cskh|gap nguoi|tu van vien|van chua|chua xong|tiep tuc|hoi them|giup em|giup minh|giup toi)\b/i.test(
              foldVietnameseText(input.message),
            ))));

    const shouldBumpUnreadOnUserMsg =
      !isAdminCopilotChannel &&
      !isLockedTerminal &&
      (isReopenableResolved ||
        status === ChatSessionStatus.ESCALATED_TO_HUMAN ||
        status === ChatSessionStatus.AGENT_HANDLING ||
        hasPendingManualReconciliationOnRow(existingRow));

    const previousAssignedAgentIdForHeal =
      isAdminCopilotChannel && existingRow.assigned_agent_id
        ? String(existingRow.assigned_agent_id)
        : null;
    const shouldHealAdminCopilotSession =
      isAdminCopilotChannel &&
      status !== ChatSessionStatus.ARCHIVED &&
      (status !== ChatSessionStatus.ACTIVE ||
        Boolean(existingRow.ai_muted) ||
        Boolean(existingRow.handover_locked_one_way) ||
        Boolean(existingRow.assigned_agent_id) ||
        Boolean(existingRow.awaiting_staff_reply) ||
        Number(existingRow.unread_staff_count ?? 0) > 0 ||
        existingRow.closed_at !== null ||
        isRedisOneWayLocked);

    // Smart Handover separates waiting `ESCALATED_TO_HUMAN` (`ai_muted = FALSE`)
    // from agent takeover `AGENT_HANDLING` (`ai_muted = TRUE`).
    // Never hard-mute a legitimately re-opening `RESOLVED`/`AUTO_RESOLVED` session!
    // For internal `ADMIN_MCP` Executive Copilot, ONLY `ARCHIVED` mutes AI.
    const isHardMuted = isAdminCopilotChannel
      ? status === ChatSessionStatus.ARCHIVED
      : !isReopenableResolved &&
        (status === ChatSessionStatus.AGENT_HANDLING ||
          Boolean(existingRow.ai_muted) ||
          status === ChatSessionStatus.FLAGGED_ABUSE ||
          status === ChatSessionStatus.ARCHIVED ||
          isSessionAbuseLocked ||
          (isRedisOneWayLocked && status !== ChatSessionStatus.ESCALATED_TO_HUMAN) ||
          (Boolean(existingRow.handover_locked_one_way) &&
            status !== ChatSessionStatus.ESCALATED_TO_HUMAN));

    // Load prior 12-turn sliding history ONLY when LLM may execute
    const priorHistory =
      isHardMuted || isReopenableResolved
        ? []
        : await this.loadSlidingWindowHistory(sessionId, 12);
    const isCustomerFacingSession =
      channel === ChatChannel.STOREFRONT ||
      (existingDto.sourcePlatform !== undefined &&
        existingDto.sourcePlatform !== OmnichannelPlatform.WEB_STOREFRONT);
    const priorFrustrationCtx = isCustomerFacingSession
      ? await this.loadPriorCustomerFrustrationContext(sessionId, 6)
      : { priorUserMessages: [] as string[], priorTurnHistory: [] as FrustrationTrajectoryPoint[] };
    const priorUserMessages =
      priorHistory.length > 0
        ? priorHistory.filter((h) => h.role === 'user').map((h) => h.content)
        : priorFrustrationCtx.priorUserMessages;

    // Stage U2 (CHK-11): Turn-by-turn Vietnamese Frustration Trajectory Evaluation (< 3 ms CPU)
    const frustrationEvaluation: FrustrationTrajectoryEvaluation | null =
      isCustomerFacingSession
        ? evaluateFrustrationTrajectory({
            currentMessage: input.message,
            priorUserMessages: priorFrustrationCtx.priorUserMessages,
            priorFrustrationScore: existingDto.frustrationScore ?? 0,
            consecutiveUnresolvedTurns: existingDto.consecutiveUnresolvedTurns ?? 0,
            priorTurnHistory: priorFrustrationCtx.priorTurnHistory,
            voucherContext: {
              orderSubtotalVnd: effectiveOrderTotalVnd,
              isVipOrRepeat:
                (trustedCustomerOrderProfileToPersist?.totalOrders ??
                  existingDto.customerOrderProfile?.totalOrders ??
                  0) >= 2,
            },
          })
        : null;
    const parsedFrustrationTrajectory: FrustrationTrajectory | null =
      frustrationEvaluation
        ? FrustrationTrajectorySchema.parse(frustrationEvaluation)
        : null;

    // 2. Persist USER message atomically (with PII redaction + AES-256-GCM ref)
    const userMessage = await db.transaction(async (tx) => {
      const msg = await this.appendMessageTx(tx, {
        sessionId,
        senderType: ChatSenderType.USER,
        senderId: caller.userId || existingRow.user_id || existingRow.guest_session_id,
        rawContent: input.message,
        securityFlags: parsedFrustrationTrajectory
          ? { frustrationTrajectory: parsedFrustrationTrajectory }
          : null,
        traceId: caller.correlationId,
      });

      // Smart auto-title on first USER turn + attribution & ERP context updates
      const shouldSetTitle =
        !existingRow.title_enc &&
        (!existingRow.title ||
          existingRow.title.trim() === DEFAULT_SESSION_TITLE ||
          existingRow.title.trim().length === 0);
      let nextTitleOnDisk = existingRow.title || DEFAULT_SESSION_TITLE;
      let nextTitleEnc: string | null = existingRow.title_enc ?? null;
      if (shouldSetTitle) {
        const smartTitle = buildSmartTitle(msg.contentRedacted);
        const saltRes = await tx.query<{
          session_key_salt: string | null;
          crypto_shredded_at: string | Date | null;
          dek_shredded_at: string | Date | null;
        }>(
          `SELECT session_key_salt, crypto_shredded_at, dek_shredded_at
           FROM chat_sessions
           WHERE id = $1`,
          [sessionId],
        );
        const titleCrypto = this.resolveSessionCryptoContext(saltRes.rows[0] ?? {});
        const encTitle = this.encryptSessionTitleForStorage(
          sessionId,
          smartTitle,
          titleCrypto.dek,
        );
        nextTitleOnDisk = encTitle.titleOnDisk;
        nextTitleEnc = encTitle.titleEnc;
      }

      const effectiveAbuseLevelForMsgRow: AbuseRestrictionLevel =
        existingAbuseLevel === AbuseRestrictionLevel.SESSION_LOCKED
          ? AbuseRestrictionLevel.SESSION_LOCKED
          : trustedAbuseStrikeSnapshotToPersist?.restrictionLevel ?? existingAbuseLevel;
      const effectiveCooldownForMsgRow =
        trustedAbuseStrikeSnapshotToPersist?.cooldownUntil ??
        existingCooldownUntil ??
        null;

      const reopenClauseSql = shouldHealAdminCopilotSession
        ? `, status = 'ACTIVE',
             ai_muted = FALSE,
             handover_locked_one_way = FALSE,
             handover_lock_reason = NULL,
             assigned_agent_id = NULL,
             assigned_agent_name = NULL,
             awaiting_staff_reply = FALSE,
             unread_staff_count = 0,
             closed_at = NULL`
        : isReopenableResolved
          ? `, status = 'ESCALATED_TO_HUMAN',
             ai_muted = FALSE,
             handover_locked_one_way = FALSE,
             customer_can_resume_ai = TRUE,
             resolved_at = NULL,
             closed_at = NULL,
             resolved_by_user_id = NULL,
             resolved_by_role = NULL,
             unread_staff_count = GREATEST(COALESCE(unread_staff_count, 0), 0) + 1,
             awaiting_staff_reply = TRUE,
             last_customer_message_at = NOW()`
          : shouldBumpUnreadOnUserMsg
            ? `, unread_staff_count = COALESCE(unread_staff_count, 0) + 1,
               awaiting_staff_reply = TRUE,
               last_customer_message_at = NOW()`
            : !isLockedTerminal && !isAdminCopilotChannel
              ? `, last_customer_message_at = NOW()`
              : '';

      const nextFrustrationScore =
        frustrationEvaluation !== null
          ? frustrationEvaluation.currentScore
          : (existingDto.frustrationScore ?? 0);
      const nextFrustrationLevel =
        frustrationEvaluation !== null
          ? frustrationEvaluation.level
          : (existingDto.frustrationLevel ?? FrustrationLevel.CALM);
      const shouldBoostFrustrationPriority =
        !isLockedTerminal &&
        !isAbuseBlockedForEscalation &&
        Boolean(frustrationEvaluation?.shouldBoostQueuePriority);
      const frustrationPriorityBoostSql = shouldBoostFrustrationPriority
        ? `, priority_tier = 'CRITICAL',
             priority_score = GREATEST(COALESCE(priority_score, 10), 92)`
        : '';

      await tx.query(
        `UPDATE chat_sessions
         SET title = $2,
             title_enc = COALESCE($13, title_enc),
             attributed_tryon_job_id = COALESCE($3, attributed_tryon_job_id),
             attributed_order_code = COALESCE($4, attributed_order_code),
             order_total_vnd = COALESCE($5, order_total_vnd),
             complaint_category = COALESCE($6, complaint_category),
             verified_order_context_jsonb = COALESCE($7::jsonb, verified_order_context_jsonb),
             customer_order_profile_jsonb = COALESCE($8::jsonb, customer_order_profile_jsonb),
             legitimacy_verdict = COALESCE($9, legitimacy_verdict),
             abuse_strike_snapshot_jsonb = COALESCE($10::jsonb, abuse_strike_snapshot_jsonb),
             abuse_restriction_level = $11,
             abuse_cooldown_until = $12::timestamptz,
             frustration_score = $14,
             frustration_level = $15${frustrationPriorityBoostSql}${reopenClauseSql},
             updated_at = NOW()
         WHERE id = $1`,
        [
          sessionId,
          nextTitleOnDisk,
          input.attributedTryonJobId?.trim() || null,
          safeOrderCodeForSessionRow,
          safeOrderTotalForSessionRow,
          erp.complaintCategory,
          trustedVerifiedOrderContextToPersist
            ? JSON.stringify(trustedVerifiedOrderContextToPersist)
            : null,
          trustedCustomerOrderProfileToPersist
            ? JSON.stringify(trustedCustomerOrderProfileToPersist)
            : null,
          trustedLegitimacyVerdictToPersist,
          trustedAbuseStrikeSnapshotToPersist
            ? JSON.stringify(trustedAbuseStrikeSnapshotToPersist)
            : null,
          effectiveAbuseLevelForMsgRow,
          effectiveCooldownForMsgRow,
          nextTitleEnc,
          nextFrustrationScore,
          nextFrustrationLevel,
        ],
      );
      if (safeOrderCodeForSessionRow) {
        await this.appendSessionBlindHashesTx(tx, sessionId, safeOrderCodeForSessionRow);
      }
      return msg;
    });

    // Any new customer message cancels pending ACTIVE idle auto-close timer until next high-confidence AI reply
    await this.cancelActiveIdleTimer(sessionId);
    if (shouldHealAdminCopilotSession) {
      await Promise.all([
        this.redisCache.clearHandoverOneWayLock(sessionId),
        this.cancelAllLifecycleTimers(sessionId),
      ]);
      if (previousAssignedAgentIdForHeal) {
        await this.syncAgentWipInRedis(previousAssignedAgentIdForHeal);
      }
    }

    const refreshedAfterUser = this.toSessionDto(
      (await this.getSessionRowById(sessionId)) ?? existingRow,
    );

    const shouldNotifyAdminOnUserMsg =
      !isAdminCopilotChannel &&
      !isLockedTerminal &&
      !isAbuseBlockedForEscalation &&
      !suppressAdminEscalationOnTurn &&
      (isReopenableResolved ||
        shouldBumpUnreadOnUserMsg ||
        isHardMuted ||
        refreshedAfterUser.status === ChatSessionStatus.ESCALATED_TO_HUMAN ||
        refreshedAfterUser.status === ChatSessionStatus.AGENT_HANDLING);

    const unreadTabCountsAfterUser = shouldNotifyAdminOnUserMsg
      ? await this.computeTabCounts({
          allowedChannels:
            channel === ChatChannel.STOREFRONT
              ? [ChatChannel.STOREFRONT]
              : undefined,
        })
      : undefined;

    // Fire realtime event for incoming user message immediately (< 1s)
    await this.emitRealtimeEvent({
      event: CHAT_SOCKET_EVENTS.MESSAGE,
      sessionId,
      channel,
      status: refreshedAfterUser.status,
      aiMuted: isHardMuted || refreshedAfterUser.aiMuted,
      notifyAdminQueue: shouldNotifyAdminOnUserMsg,
      correlationId: caller.correlationId,
      payload: {
        sessionId,
        channel,
        status: refreshedAfterUser.status,
        aiMuted: isHardMuted || refreshedAfterUser.aiMuted,
        message: userMessage,
        ...(shouldNotifyAdminOnUserMsg
          ? {
              unreadStaffCount: refreshedAfterUser.unreadStaffCount ?? 0,
              awaitingStaffReply: Boolean(refreshedAfterUser.awaitingStaffReply),
              lastMessagePreview: userMessage.contentRedacted,
              lastCustomerMessageAt:
                refreshedAfterUser.lastCustomerMessageAt ?? userMessage.createdAt,
              ...(unreadTabCountsAfterUser
                ? { tabCounts: unreadTabCountsAfterUser }
                : {}),
            }
          : {}),
        timestamp: userMessage.createdAt,
      },
    });

    if (shouldNotifyAdminOnUserMsg && shouldBumpUnreadOnUserMsg && !isReopenableResolved) {
      await this.emitRealtimeEvent({
        event: CHAT_SOCKET_EVENTS.SESSION_UNREAD_UPDATED,
        sessionId,
        channel,
        status: refreshedAfterUser.status,
        aiMuted: isHardMuted || refreshedAfterUser.aiMuted,
        notifyAdminQueue: true,
        broadcastToSessionRoom: false,
        correlationId: caller.correlationId,
        payload: {
          sessionId,
          sessionCode: refreshedAfterUser.sessionCode,
          channel,
          status: refreshedAfterUser.status,
          unreadStaffCount: refreshedAfterUser.unreadStaffCount ?? 0,
          awaitingStaffReply: Boolean(refreshedAfterUser.awaitingStaffReply),
          lastCustomerMessageAt:
            refreshedAfterUser.lastCustomerMessageAt ?? userMessage.createdAt,
          lastStaffReadAt: refreshedAfterUser.lastStaffReadAt ?? null,
          lastMessagePreview: userMessage.contentRedacted,
          ...(unreadTabCountsAfterUser ? { tabCounts: unreadTabCountsAfterUser } : {}),
          timestamp: userMessage.createdAt,
        },
      });
    }

    // 2B. RE-OPENED FROM RESOLVED / AUTO_RESOLVED -> Escalate cleanly & notify admin:chat-queue
    if (isReopenableResolved) {
      const esc = await this.transitionToEscalated(sessionId, {
        eventType: ChatHandoverEventType.USER_REQUESTED,
        fromStatusOverride: status,
        actorId: caller.userId || existingRow.user_id || existingRow.guest_session_id,
        actorRole: existingRow.actor_role,
        reason:
          'Khách hàng nhắn tin mới mở lại phiên sau khi đã hoàn tất — đưa trở lại hàng đợi Cần xử lý.',
        customerPreview: userMessage.contentRedacted.slice(0, 140),
        correlationId: caller.correlationId,
        handoverIntentTrigger: SmartHandoverTrigger.CUSTOMER_EXPLICIT_REQUEST,
        verifiedOrderContext:
          trustedVerifiedOrderContextToPersist ??
          refreshedAfterUser.verifiedOrderContext ??
          null,
        customerOrderProfile:
          trustedCustomerOrderProfileToPersist ??
          refreshedAfterUser.customerOrderProfile ??
          null,
        legitimacyVerdict:
          trustedLegitimacyVerdictToPersist ??
          refreshedAfterUser.legitimacyVerdict ??
          null,
        orderCode: safeOrderCodeForSessionRow,
        orderStatus: erp.orderStatus,
        paymentStatus: erp.paymentStatus,
        orderTotalVnd: effectiveOrderTotalVnd,
        erpVerificationStatus: erp.erpVerificationStatus,
        complaintCategory: effectiveComplaintCategory,
        erpContext: erp,
      });
      const reopenTabCounts = await this.computeTabCounts({
        allowedChannels:
          channel === ChatChannel.STOREFRONT
            ? [ChatChannel.STOREFRONT]
            : undefined,
      });
      await this.emitRealtimeEvent({
        event: CHAT_SOCKET_EVENTS.SESSION_UNREAD_UPDATED,
        sessionId: esc.session.id,
        channel: esc.session.channel,
        status: esc.session.status,
        aiMuted: esc.session.aiMuted,
        notifyAdminQueue: true,
        broadcastToSessionRoom: false,
        correlationId: caller.correlationId,
        payload: {
          sessionId: esc.session.id,
          sessionCode: esc.session.sessionCode,
          channel: esc.session.channel,
          status: esc.session.status,
          unreadStaffCount: esc.session.unreadStaffCount ?? 1,
          awaitingStaffReply: true,
          lastCustomerMessageAt:
            esc.session.lastCustomerMessageAt ?? userMessage.createdAt,
          lastStaffReadAt: esc.session.lastStaffReadAt ?? null,
          lastMessagePreview: userMessage.contentRedacted,
          tabCounts: reopenTabCounts,
          timestamp: userMessage.createdAt,
        },
      });
      return {
        session: esc.session,
        userMessage,
        assistantMessage: esc.systemMessage,
        toolTraces: [],
        chatResponse: null,
        aiMuted: esc.session.aiMuted,
        skippedLlm: true,
        escalated: true,
        handoverEvent: esc.handoverEvent,
      };
    }

    // 3. HARD AI MUTE / SESSION_LOCKED / REDIS ONE-WAY LOCK GUARD (0 LLM calls!)
    if (!isAdminCopilotChannel && isSessionAbuseLocked) {
      const lockNotice = await db.transaction(async (tx) =>
        this.appendMessageTx(tx, {
          sessionId,
          senderType: ChatSenderType.SYSTEM,
          senderId: 'system-abuse-guard',
          rawContent: buildAbuseEscapeHatchDeniedMessageVi(
            AbuseRestrictionLevel.SESSION_LOCKED,
            existingCooldownUntil,
          ),
          encryptRawContent: false,
        }),
      );
      await this.emitRealtimeEvent({
        event: CHAT_SOCKET_EVENTS.MESSAGE,
        sessionId,
        channel,
        status: refreshedAfterUser.status,
        aiMuted: true,
        notifyAdminQueue: false,
        correlationId: caller.correlationId,
        payload: {
          sessionId,
          channel,
          status: refreshedAfterUser.status,
          aiMuted: true,
          message: lockNotice,
          timestamp: lockNotice.createdAt,
        },
      });
      return {
        session: {
          ...refreshedAfterUser,
          aiMuted: true,
          handoverLockedOneWay: false,
        },
        userMessage,
        assistantMessage: lockNotice,
        toolTraces: [],
        chatResponse: null,
        aiMuted: true,
        skippedLlm: true,
        escalated: false,
        handoverEvent: null,
      };
    }

    if (isHardMuted) {
      return {
        session: {
          ...refreshedAfterUser,
          aiMuted: true,
          handoverLockedOneWay:
            refreshedAfterUser.handoverLockedOneWay || isRedisOneWayLocked,
        },
        userMessage,
        assistantMessage: null,
        toolTraces: [],
        chatResponse: null,
        aiMuted: true,
        skippedLlm: true,
        escalated: false,
        handoverEvent: null,
      };
    }

    const isStorefrontGuardrailPrompt =
      channel === ChatChannel.STOREFRONT &&
      detectStorefrontPromptInjection(input.message).blocked;
    const isSecurityFollowUpBanterPrompt =
      channel === ChatChannel.STOREFRONT &&
      !isStorefrontGuardrailPrompt &&
      isStorefrontSecurityFollowUpBanterTurn(priorHistory, input.message);

    let currentSessionStatus: ChatSessionStatus = refreshedAfterUser.status;
    const sessionVerifiedOrderContext =
      trustedVerifiedOrderContextToPersist ??
      refreshedAfterUser.verifiedOrderContext ??
      null;
    const sessionCustomerOrderProfile: CustomerOrderProfile | null =
      trustedCustomerOrderProfileToPersist ??
      refreshedAfterUser.customerOrderProfile ??
      null;
    const sessionLegitimacyVerdict: CustomerLegitimacyVerdict | null =
      trustedLegitimacyVerdictToPersist ??
      refreshedAfterUser.legitimacyVerdict ??
      sessionCustomerOrderProfile?.legitimacyVerdict ??
      null;
    const legitimacyVerdictExplicitOnTurn = Boolean(
      trustedCustomerOrderProfileToPersist || trustedLegitimacyVerdictToPersist,
    );
    const attSignals =
      channel === ChatChannel.STOREFRONT &&
      (Number(existingRow.attachment_count ?? 0) > 0 ||
        effectiveComplaintCategory === ChatComplaintCategory.PAID_BUT_CANCELLED ||
        Boolean(input.followUpReceiptReconciliation))
        ? await querySessionAttachmentSignals(await this.getDb(), sessionId)
        : {
            hasGarmentPhoto: false,
            hasOnlyInvalidOrSensitiveImages: false,
            hasNonReceiptImage: false,
            hasValidFinancialReceipt: false,
            latestBankReceipt: null,
            latestAttachment: null,
          };

    // 3.1. Waiting-for-agent state (`ESCALATED_TO_HUMAN` with `ai_muted === false`):
    //      Customer is NOT locked out! They can seamlessly resume AI, ask a question,
    //      or receive a polite queue status notice without duplicating handover events.
    if (
      channel === ChatChannel.STOREFRONT &&
      currentSessionStatus === ChatSessionStatus.ESCALATED_TO_HUMAN &&
      !isStorefrontGuardrailPrompt &&
      !isAbuseBlockedForEscalation
    ) {
      if (isCustomerResumeAiIntent(input.message)) {
        const resumed = await this.resumeAiByCustomer(
          sessionId,
          {
            actorId: caller.userId || existingRow.user_id || existingRow.guest_session_id,
            actorRole: existingRow.actor_role,
            correlationId: caller.correlationId,
            silent: true,
          },
          scope,
        );
        currentSessionStatus = resumed.session.status;
      } else if (isWaitingForAgentPingIntent(input.message)) {
        const waitingNotice = await db.transaction(async (tx) =>
          this.appendMessageTx(tx, {
            sessionId,
            senderType: ChatSenderType.AI_ASSISTANT,
            senderId: 'tryvibe-ai-handover-assistant',
            rawContent:
              'Yêu cầu của Quý khách hiện đang được chuyển tới hàng đợi chuyên viên CSKH TryVibe Fashion Store. Trong lúc chờ chuyên viên tiếp nhận, Quý khách vẫn có thể bấm nút **Quay lại hỏi TryVibe AI** hoặc nhắn tiếp câu hỏi về sản phẩm, đơn hàng để TryVibe AI hỗ trợ ngay nhé!',
            intentDetected: 'HANDOVER_WAITING_STATUS',
            confidenceScore: 0.95,
            ragStatus: ChatRagStatus.SKIPPED,
            modelName: 'tryvibe-ai-handover-assistant',
            traceId: caller.correlationId,
            encryptRawContent: false,
          }),
        );
        await this.emitRealtimeEvent({
          event: CHAT_SOCKET_EVENTS.MESSAGE,
          sessionId,
          channel,
          status: ChatSessionStatus.ESCALATED_TO_HUMAN,
          aiMuted: false,
          notifyAdminQueue: false,
          correlationId: caller.correlationId,
          payload: {
            sessionId,
            channel,
            status: ChatSessionStatus.ESCALATED_TO_HUMAN,
            aiMuted: false,
            message: waitingNotice,
            timestamp: waitingNotice.createdAt,
          },
        });
        const finalSession = this.toSessionDto(
          (await this.getSessionRowById(sessionId)) ?? existingRow,
        );
        return {
          session: finalSession,
          userMessage,
          assistantMessage: waitingNotice,
          toolTraces: [],
          chatResponse: null,
          aiMuted: false,
          skippedLlm: true,
          escalated: false,
          handoverEvent: null,
        };
      }
    }

    // 3A. STAGE-3 BRANCH 3: TEXT FOLLOW-UP RECEIPT RECONCILIATION
    //     When BFF supplies `followUpReceiptReconciliation` OR when a prior BANK_RECEIPT
    //     has `AMOUNT_MISMATCH` / `AMBIGUOUS_RECEIPT` clarification pending (and NOT abuse-restricted).
    if (
      channel === ChatChannel.STOREFRONT &&
      (currentSessionStatus === ChatSessionStatus.WAITING_EVIDENCE ||
        currentSessionStatus === ChatSessionStatus.ACTIVE) &&
      !isAbuseBlockedForEscalation &&
      !isStorefrontGuardrailPrompt &&
      !isSecurityFollowUpBanterPrompt
    ) {
      const latestBankReceipt = attSignals.latestBankReceipt;
      const hasFollowUpReconciliation = Boolean(input.followUpReceiptReconciliation);
      const currentClarificationTurns = Math.max(
        0,
        Math.round(Number(existingRow.evidence_clarification_turns ?? 0)),
      );
      const isClarifiableLatestReceipt =
        latestBankReceipt !== null &&
        (latestBankReceipt.forensicsVerdict === ReceiptForensicsVerdict.AMOUNT_MISMATCH ||
          (latestBankReceipt.forensicsVerdict === ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT &&
            (currentSessionStatus === ChatSessionStatus.WAITING_EVIDENCE ||
              currentClarificationTurns > 0)));

      if (hasFollowUpReconciliation && input.followUpReceiptReconciliation) {
        const recon = input.followUpReceiptReconciliation;
        const targetAttRes = await db.query<ReceiptAttachmentDbRow>(
          `SELECT a.*, dup.order_code AS duplicate_of_order_code
           FROM chat_receipt_attachments a
           LEFT JOIN chat_receipt_attachments dup ON dup.id = a.duplicate_of_attachment_id
           WHERE a.session_id = $1 AND a.id = $2`,
          [sessionId, recon.attachmentId],
        );
        const targetAtt = targetAttRes.rows[0]
          ? mapAttachmentRow(targetAttRes.rows[0])
          : latestBankReceipt;
        const targetAttId = targetAtt?.id ?? recon.attachmentId;

        const crossCheck = recon.erpReceiptCrossCheck;
        const finalVerdict = recon.finalVerdict;
        const abuseSnapshot = recon.abuseStrikeSnapshot ?? null;
        const isUnverifiedOwnership =
          crossCheck.matchStatus === ErpReceiptCrossCheckMatchStatus.UNVERIFIED_ORDER_OWNERSHIP;
        const isBlockedOrderAttribution =
          isUnverifiedOwnership ||
          finalVerdict === ReceiptForensicsVerdict.FORGED_OR_REUSED_RECEIPT;

        const reconOrderCode =
          (!isUnverifiedOwnership
            ? crossCheck.matchedOrderCode?.trim().toUpperCase() || null
            : null) ??
          recon.extractedOrderCode?.trim().toUpperCase() ??
          effectiveOrderCodeForRow ??
          targetAtt?.orderCode ??
          null;
        const reconExpectedAmount = isUnverifiedOwnership
          ? null
          : crossCheck.expectedOrderTotalVnd ??
            erp.orderTotalVnd ??
            targetAtt?.expectedAmountVnd ??
            null;
        const reconExtractedAmount =
          crossCheck.extractedAmountVnd ??
          targetAtt?.receiptExtraction?.extractedAmountVnd ??
          targetAtt?.ocrExtracted.detectedAmountVnd ??
          null;
        const reconDelta = isUnverifiedOwnership
          ? null
          : crossCheck.amountDeltaVnd ??
            (reconExtractedAmount !== null && reconExpectedAmount !== null
              ? reconExtractedAmount - reconExpectedAmount
              : null);

        const reconCloseAsAbuse =
          Boolean(recon.closeSessionAsAbuse) ||
          abuseSnapshot?.restrictionLevel === AbuseRestrictionLevel.SESSION_LOCKED;
        const reconAbuseLevel: AbuseRestrictionLevel = reconCloseAsAbuse
          ? AbuseRestrictionLevel.SESSION_LOCKED
          : abuseSnapshot?.restrictionLevel ?? existingAbuseLevel;
        const reconCooldownUntil =
          abuseSnapshot?.cooldownUntil ?? existingCooldownUntil;
        const maxTurns = this.getMaxReceiptClarificationTurns();
        const currentTurns = Math.max(
          0,
          Math.round(Number(existingRow.evidence_clarification_turns ?? 0)),
        );

        // Persist updated attachment & session cross-check metadata atomically
        await db.transaction(async (tx) => {
          if (targetAtt) {
            await tx.query(
              `UPDATE chat_receipt_attachments
               SET forensics_verdict = $2,
                   order_code = COALESCE($3, order_code),
                   expected_amount_vnd = $4,
                   amount_discrepancy_vnd = $5,
                   erp_receipt_cross_check_jsonb = $6::jsonb
               WHERE id = $1 AND session_id = $7`,
              [
                targetAttId,
                finalVerdict,
                !isBlockedOrderAttribution ? reconOrderCode : null,
                reconExpectedAmount,
                reconDelta,
                JSON.stringify(crossCheck),
                sessionId,
              ],
            );
          }

          await tx.query(
            `UPDATE chat_sessions
             SET erp_receipt_cross_check_jsonb = $2::jsonb,
                 attributed_order_code = COALESCE($3, attributed_order_code),
                 order_total_vnd = COALESCE($4, order_total_vnd),
                 abuse_strike_snapshot_jsonb = COALESCE($5::jsonb, abuse_strike_snapshot_jsonb),
                 abuse_restriction_level = $6,
                 abuse_cooldown_until = $7::timestamptz,
                 updated_at = NOW()
             WHERE id = $1`,
            [
              sessionId,
              JSON.stringify(crossCheck),
              !isBlockedOrderAttribution ? reconOrderCode : null,
              !isBlockedOrderAttribution ? reconExpectedAmount : null,
              abuseSnapshot ? JSON.stringify(abuseSnapshot) : null,
              reconAbuseLevel,
              reconCooldownUntil,
            ],
          );
        });

        // Branch 4 via Follow-Up: FORGED_OR_REUSED_RECEIPT / SESSION_LOCKED / UPLOAD_COOLDOWN
        if (
          reconCloseAsAbuse ||
          finalVerdict === ReceiptForensicsVerdict.FORGED_OR_REUSED_RECEIPT ||
          reconAbuseLevel === AbuseRestrictionLevel.UPLOAD_COOLDOWN
        ) {
          if (reconCloseAsAbuse) {
            const lockOut = await this.executeAbuseSessionLock({
              sessionId,
              existingRow,
              channel,
              snapshot: abuseSnapshot,
              reason:
                abuseSnapshot?.reasonCode
                  ? `Khóa phiên tạm thời khi đối soát bổ sung (${abuseSnapshot.reasonCode}).`
                  : `Khóa phiên tạm thời do biên lai không hợp lệ (${finalVerdict}).`,
              correlationId: caller.correlationId,
            });
            const finalSession = this.toSessionDto(
              (await this.getSessionRowById(sessionId)) ?? existingRow,
            );
            return {
              session: finalSession,
              userMessage,
              assistantMessage: lockOut.systemMessage,
              toolTraces: [],
              chatResponse: null,
              aiMuted: true,
              skippedLlm: true,
              escalated: false,
              handoverEvent: lockOut.handoverEvent,
            };
          }

          const warnText = buildAbuseCooldownWarningMessageVi(
            finalVerdict,
            crossCheck,
            abuseSnapshot,
            reconCooldownUntil,
          );
          const warnMsg = await db.transaction(async (tx) => {
            await tx.query(
              `UPDATE chat_sessions
               SET receipt_verification_outcome = $2,
                   abuse_restriction_level = $3,
                   abuse_cooldown_until = $4::timestamptz,
                   updated_at = NOW()
               WHERE id = $1`,
              [
                sessionId,
                ReceiptVerificationOutcome.FRAUD_OR_ABUSE_BLOCKED,
                reconAbuseLevel,
                reconCooldownUntil,
              ],
            );
            return this.appendMessageTx(tx, {
              sessionId,
              senderType: ChatSenderType.SYSTEM,
              senderId: 'system-receipt-verification-guard',
              rawContent: warnText,
              encryptRawContent: false,
            });
          });
          await this.cancelWaitingEvidenceTimers(sessionId);
          await this.emitRealtimeEvent({
            event: CHAT_SOCKET_EVENTS.MESSAGE,
            sessionId,
            channel,
            status: ChatSessionStatus.WAITING_EVIDENCE,
            aiMuted: false,
            notifyAdminQueue: false,
            correlationId: caller.correlationId,
            payload: {
              sessionId,
              channel,
              status: ChatSessionStatus.WAITING_EVIDENCE,
              aiMuted: false,
              message: warnMsg,
              timestamp: warnMsg.createdAt,
            },
          });
          const finalSession = this.toSessionDto(
            (await this.getSessionRowById(sessionId)) ?? existingRow,
          );
          return {
            session: finalSession,
            userMessage,
            assistantMessage: warnMsg,
            toolTraces: [],
            chatResponse: null,
            aiMuted: false,
            skippedLlm: true,
            escalated: false,
            handoverEvent: null,
          };
        }

        // Branch 1 via Follow-Up: VERIFIED_RECEIPT_MATCH
        if (finalVerdict === ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH) {
          if (crossCheck.matchStatus === ErpReceiptCrossCheckMatchStatus.ALREADY_PAID_IN_ERP) {
            const autoRes = await this.executeAlreadyPaidAutoResolve({
              sessionId,
              existingRow,
              channel,
              orderCode: reconOrderCode,
              orderStatus: crossCheck.orderStatus ?? erp.orderStatus,
              amountVnd: reconExpectedAmount ?? reconExtractedAmount,
              correlationId: caller.correlationId,
            });
            const finalSession = this.toSessionDto(
              (await this.getSessionRowById(sessionId)) ?? existingRow,
            );
            return {
              session: finalSession,
              userMessage,
              assistantMessage: autoRes.assistantMessage,
              toolTraces: [],
              chatResponse: null,
              aiMuted: false,
              skippedLlm: true,
              escalated: false,
              handoverEvent: autoRes.handoverEvent,
            };
          }

          // Branch 1B: EXACT_MATCH / Actionable -> Immediate Escalation without re-upload!
          const effectiveReconTotal = reconExpectedAmount ?? effectiveOrderTotalVnd;
          const isUrgentMatch =
            (effectiveReconTotal !== null &&
              effectiveReconTotal >= HIGH_VALUE_ORDER_THRESHOLD_VND) ||
            effectiveComplaintCategory === ChatComplaintCategory.PAID_BUT_CANCELLED ||
            isPaidButCancelledErp(erp);
          const priorityOverride = isUrgentMatch
            ? { priorityTier: ChatPriorityTier.URGENT, priorityScore: 95, slaMinutes: 5 }
            : { priorityTier: ChatPriorityTier.HIGH, priorityScore: 85, slaMinutes: 10 };
          const confirmMsgText = buildVerifiedReceiptMatchEscalationMessageVi({
            orderCode: reconOrderCode,
            amountVnd: reconExtractedAmount ?? reconExpectedAmount,
            bankOrWalletName:
              targetAtt?.receiptExtraction?.bankOrWalletName ??
              targetAtt?.ocrExtracted.detectedBankName ??
              null,
          });
          const esc = await this.transitionToEscalated(sessionId, {
            eventType: isPaidButCancelledErp(erp)
              ? ChatHandoverEventType.AUTO_ERP_DISCREPANCY_CONFIRMED
              : ChatHandoverEventType.USER_REQUESTED,
            actorId: 'system-receipt-followup-reconciliation',
            actorRole: 'SYSTEM',
            reason: `Đối soát bổ sung qua mã đơn ${formatOrderCodeHash(reconOrderCode)} khớp biên lai đã gửi trước đó (${crossCheck.matchStatus}) — chuyển ưu tiên chuyên viên CSKH.`,
            customerPreview: userMessage.contentRedacted.slice(0, 140),
            correlationId: caller.correlationId,
            handoverIntentTrigger: SmartHandoverTrigger.REPEATED_EXCEPTION_DISPUTE,
            verifiedOrderContext: recon.verifiedOrderContext ?? sessionVerifiedOrderContext,
            orderCode: reconOrderCode,
            orderStatus: crossCheck.orderStatus ?? erp.orderStatus,
            paymentStatus: erp.paymentStatus,
            orderTotalVnd: effectiveReconTotal,
            erpVerificationStatus: erp.erpVerificationStatus,
            complaintCategory:
              effectiveComplaintCategory ?? ChatComplaintCategory.PAYMENT_DISPUTE,
            erpContext: erp,
            erpReceiptCrossCheck: crossCheck,
            receiptVerificationOutcome: ReceiptVerificationOutcome.VERIFIED_MATCH,
            priorityOverride,
            systemMessageContent: confirmMsgText.replace(
              /\s*\(AI đã khóa cứng 1 chiều và tạm dừng tự động trả lời\)/g,
              '',
            ),
          });
          return {
            session: esc.session,
            userMessage,
            assistantMessage: esc.systemMessage,
            toolTraces: [],
            chatResponse: null,
            aiMuted: esc.session.aiMuted,
            skippedLlm: true,
            escalated: true,
            handoverEvent: esc.handoverEvent,
          };
        }

        // Branch 2 via Follow-Up: still AMOUNT_MISMATCH or AMBIGUOUS_RECEIPT
        const newTurns = currentTurns + 1;
        await db.query(
          `UPDATE chat_sessions
           SET evidence_clarification_turns = $2,
               updated_at = NOW()
           WHERE id = $1`,
          [sessionId, newTurns],
        );

        const isStillAmountMismatch =
          finalVerdict === ReceiptForensicsVerdict.AMOUNT_MISMATCH ||
          crossCheck.matchStatus === ErpReceiptCrossCheckMatchStatus.AMOUNT_DISCREPANCY ||
          crossCheck.matchStatus === ErpReceiptCrossCheckMatchStatus.AMOUNT_MISMATCH;

        const followUpGate = shouldEscalateToHumanAgent({
          isAttachmentUploadEvent: false,
          messageText: input.message,
          customerOrderProfile: sessionCustomerOrderProfile,
          legitimacyVerdict: sessionLegitimacyVerdict,
          isAbuseBlocked: reconAbuseLevel !== AbuseRestrictionLevel.NONE,
          suppressAdminEscalation: suppressAdminEscalationOnTurn,
          hasClarifiableFinancialReceipt: true,
          receiptClarificationTurnsUsed: newTurns,
          maxReceiptClarificationTurns: maxTurns,
        });

        if (followUpGate.shouldEscalate) {
          const outcome = isStillAmountMismatch
            ? ReceiptVerificationOutcome.AMOUNT_DISCREPANCY_REVIEW
            : ReceiptVerificationOutcome.MANUAL_VERIFY_NEEDED;
          const isHighValueVerified =
            !isUnverifiedOwnership &&
            reconExpectedAmount !== null &&
            reconExpectedAmount >= HIGH_VALUE_ORDER_THRESHOLD_VND;
          const priorityOverride = isHighValueVerified
            ? { priorityTier: ChatPriorityTier.HIGH, priorityScore: 80, slaMinutes: 10 }
            : { priorityTier: ChatPriorityTier.MEDIUM, priorityScore: 60, slaMinutes: 20 };
          const esc = await this.transitionToEscalated(sessionId, {
            eventType: ChatHandoverEventType.USER_REQUESTED,
            actorId: 'system-receipt-clarification-fsm',
            actorRole: 'SYSTEM',
            reason: `Đã hoàn tất ${newTurns}/${maxTurns} lượt xác minh biên lai (${outcome}) — chuyển chuyên viên CSKH kiểm tra thủ công.`,
            customerPreview: userMessage.contentRedacted.slice(0, 140),
            correlationId: caller.correlationId,
            handoverIntentTrigger: followUpGate.trigger,
            orderCode: !isBlockedOrderAttribution ? reconOrderCode : null,
            orderStatus: crossCheck.orderStatus ?? erp.orderStatus,
            paymentStatus: erp.paymentStatus,
            orderTotalVnd: reconExpectedAmount ?? effectiveOrderTotalVnd,
            erpVerificationStatus: isStillAmountMismatch
              ? ChatErpVerificationStatus.AMOUNT_MISMATCH
              : erp.erpVerificationStatus,
            complaintCategory:
              effectiveComplaintCategory ?? ChatComplaintCategory.PAYMENT_DISPUTE,
            erpContext: erp,
            erpReceiptCrossCheck: crossCheck,
            receiptVerificationOutcome: outcome,
            priorityOverride,
            clarificationTurnsUsed: newTurns,
            systemMessageContent: buildManualVerifyEscalationMessageVi({
              outcome,
              turnsUsed: newTurns,
              maxTurns,
              orderCode: reconOrderCode,
            }).replace(/\s*\(AI đã khóa cứng 1 chiều và tạm dừng tự động trả lời\)/g, ''),
          });
          return {
            session: esc.session,
            userMessage,
            assistantMessage: esc.systemMessage,
            toolTraces: [],
            chatResponse: null,
            aiMuted: esc.session.aiMuted,
            skippedLlm: true,
            escalated: true,
            handoverEvent: esc.handoverEvent,
          };
        }

        const clarifyMsgText = buildReceiptClarificationMessageVi({
          turn: newTurns,
          maxTurns,
          verdict: finalVerdict,
          crossCheck,
          extraction: targetAtt?.receiptExtraction ?? null,
          ocr: targetAtt?.ocrExtracted ?? null,
          orderCode: reconOrderCode,
          expectedOrderTotalVnd: reconExpectedAmount,
          amountDiscrepancyVnd: reconDelta,
        });
        const clarifyMsg = await db.transaction(async (tx) =>
          this.appendMessageTx(tx, {
            sessionId,
            senderType: ChatSenderType.SYSTEM,
            senderId: 'system-receipt-clarification-fsm',
            rawContent: clarifyMsgText,
            encryptRawContent: false,
          }),
        );
        await this.scheduleWaitingEvidenceTimers(sessionId);
        const currentClarifyStatus =
          (String(existingRow.status) as ChatSessionStatus) || ChatSessionStatus.ACTIVE;
        await this.emitRealtimeEvent({
          event: CHAT_SOCKET_EVENTS.MESSAGE,
          sessionId,
          channel,
          status: currentClarifyStatus,
          aiMuted: false,
          notifyAdminQueue: false,
          correlationId: caller.correlationId,
          payload: {
            sessionId,
            channel,
            status: currentClarifyStatus,
            aiMuted: false,
            message: clarifyMsg,
            timestamp: clarifyMsg.createdAt,
          },
        });
        const finalSession = this.toSessionDto(
          (await this.getSessionRowById(sessionId)) ?? existingRow,
        );
        return {
          session: finalSession,
          userMessage,
          assistantMessage: clarifyMsg,
          toolTraces: [],
          chatResponse: null,
          aiMuted: false,
          skippedLlm: true,
          escalated: false,
          handoverEvent: null,
        };
      }

      // Sub-branch 3B: NO followUpReceiptReconciliation, customer sent text explanation/clarification
      // while latest BANK_RECEIPT is AMBIGUOUS_RECEIPT or AMOUNT_MISMATCH
      if (isClarifiableLatestReceipt && latestBankReceipt) {
        const customerExplanation = userMessage.contentRedacted.trim().slice(0, 500);
        const maxTurns = this.getMaxReceiptClarificationTurns();
        const currentTurns = Math.max(
          0,
          Math.round(Number(existingRow.evidence_clarification_turns ?? 0)),
        );
        const newTurns = currentTurns + 1;
        await db.query(
          `UPDATE chat_sessions
           SET evidence_clarification_turns = $2,
               updated_at = NOW()
           WHERE id = $1`,
          [sessionId, newTurns],
        );

        const latestCrossCheck =
          latestBankReceipt.erpReceiptCrossCheck ?? existingDto.erpReceiptCrossCheck ?? null;
        const isAmountMismatchReceipt =
          latestBankReceipt.forensicsVerdict === ReceiptForensicsVerdict.AMOUNT_MISMATCH ||
          latestCrossCheck?.matchStatus ===
            ErpReceiptCrossCheckMatchStatus.AMOUNT_DISCREPANCY ||
          latestCrossCheck?.matchStatus === ErpReceiptCrossCheckMatchStatus.AMOUNT_MISMATCH;
        const isOwnershipVerified =
          latestCrossCheck?.matchStatus !==
            ErpReceiptCrossCheckMatchStatus.UNVERIFIED_ORDER_OWNERSHIP &&
          (latestCrossCheck?.expectedOrderTotalVnd != null ||
            latestBankReceipt.expectedAmountVnd != null ||
            toNullableNumber(existingRow.order_total_vnd) !== null);
        const hasValidExplanation = customerExplanation.length >= 8;

        const resolvedOrderCode =
          latestCrossCheck?.matchedOrderCode ??
          latestBankReceipt.orderCode ??
          (isOwnershipVerified ? effectiveOrderCodeForRow : null) ??
          existingRow.attributed_order_code ??
          null;
        const resolvedOrderTotal =
          latestCrossCheck?.matchStatus ===
          ErpReceiptCrossCheckMatchStatus.UNVERIFIED_ORDER_OWNERSHIP
            ? null
            : latestCrossCheck?.expectedOrderTotalVnd ??
              latestBankReceipt.expectedAmountVnd ??
              effectiveOrderTotalVnd;

        const explainGate = shouldEscalateToHumanAgent({
          isAttachmentUploadEvent: false,
          messageText: input.message,
          customerOrderProfile: sessionCustomerOrderProfile,
          legitimacyVerdict: sessionLegitimacyVerdict,
          isAbuseBlocked: existingAbuseLevel !== AbuseRestrictionLevel.NONE,
          suppressAdminEscalation: suppressAdminEscalationOnTurn,
          hasVerifiedAmountDiscrepancyExplanation:
            isAmountMismatchReceipt && hasValidExplanation && isOwnershipVerified,
          hasClarifiableFinancialReceipt: true,
          receiptClarificationTurnsUsed: newTurns,
          maxReceiptClarificationTurns: maxTurns,
        });

        if (explainGate.shouldEscalate) {
          const outcome = isAmountMismatchReceipt
            ? ReceiptVerificationOutcome.AMOUNT_DISCREPANCY_REVIEW
            : ReceiptVerificationOutcome.MANUAL_VERIFY_NEEDED;
          const isHighValueVerified =
            isOwnershipVerified &&
            resolvedOrderTotal !== null &&
            resolvedOrderTotal >= HIGH_VALUE_ORDER_THRESHOLD_VND;
          const priorityOverride = isHighValueVerified
            ? { priorityTier: ChatPriorityTier.HIGH, priorityScore: 80, slaMinutes: 10 }
            : { priorityTier: ChatPriorityTier.MEDIUM, priorityScore: 60, slaMinutes: 20 };
          const esc = await this.transitionToEscalated(sessionId, {
            eventType: ChatHandoverEventType.USER_REQUESTED,
            actorId: 'system-receipt-clarification-fsm',
            actorRole: 'SYSTEM',
            reason: isAmountMismatchReceipt && hasValidExplanation
              ? `Khách hàng đã giải trình chênh lệch số tiền biên lai (${resolvedOrderCode ?? 'đơn hàng'}) — chuyển chuyên viên CSKH kiểm tra thủ công.`
              : `Đã hoàn tất ${newTurns}/${maxTurns} lượt thu thập thông tin xác minh biên lai — chuyển chuyên viên CSKH kiểm tra thủ công.`,
            customerPreview: userMessage.contentRedacted.slice(0, 140),
            correlationId: caller.correlationId,
            handoverIntentTrigger: explainGate.trigger,
            orderCode: resolvedOrderCode,
            orderStatus: latestCrossCheck?.orderStatus ?? erp.orderStatus,
            paymentStatus: erp.paymentStatus,
            orderTotalVnd: resolvedOrderTotal,
            erpVerificationStatus: isAmountMismatchReceipt
              ? ChatErpVerificationStatus.AMOUNT_MISMATCH
              : erp.erpVerificationStatus,
            complaintCategory:
              effectiveComplaintCategory ?? ChatComplaintCategory.PAYMENT_DISPUTE,
            erpContext: erp,
            erpReceiptCrossCheck: latestCrossCheck,
            receiptVerificationOutcome: outcome,
            customerExplanation: hasValidExplanation ? customerExplanation : null,
            priorityOverride,
            clarificationTurnsUsed: newTurns,
            systemMessageContent: buildManualVerifyEscalationMessageVi({
              outcome,
              turnsUsed: newTurns,
              maxTurns,
              orderCode: resolvedOrderCode,
              hasExplanation: isAmountMismatchReceipt && hasValidExplanation,
            }).replace(/\s*\(AI đã khóa cứng 1 chiều và tạm dừng tự động trả lời\)/g, ''),
          });
          return {
            session: esc.session,
            userMessage,
            assistantMessage: esc.systemMessage,
            toolTraces: [],
            chatResponse: null,
            aiMuted: esc.session.aiMuted,
            skippedLlm: true,
            escalated: true,
            handoverEvent: esc.handoverEvent,
          };
        }

        const guideText = buildReceiptClarificationMessageVi({
          turn: newTurns,
          maxTurns,
          verdict: latestBankReceipt.forensicsVerdict,
          crossCheck: latestCrossCheck,
          extraction: latestBankReceipt.receiptExtraction ?? null,
          ocr: latestBankReceipt.ocrExtracted,
          orderCode: resolvedOrderCode,
          expectedOrderTotalVnd: resolvedOrderTotal,
          amountDiscrepancyVnd: latestBankReceipt.amountDiscrepancyVnd,
        });
        const guideMsg = await db.transaction(async (tx) =>
          this.appendMessageTx(tx, {
            sessionId,
            senderType: ChatSenderType.SYSTEM,
            senderId: 'system-receipt-clarification-fsm',
            rawContent: guideText,
            encryptRawContent: false,
          }),
        );
        await this.scheduleWaitingEvidenceTimers(sessionId);
        const currentGuideStatus =
          (String(existingRow.status) as ChatSessionStatus) || ChatSessionStatus.ACTIVE;
        await this.emitRealtimeEvent({
          event: CHAT_SOCKET_EVENTS.MESSAGE,
          sessionId,
          channel,
          status: currentGuideStatus,
          aiMuted: false,
          notifyAdminQueue: false,
          correlationId: caller.correlationId,
          payload: {
            sessionId,
            channel,
            status: currentGuideStatus,
            aiMuted: false,
            message: guideMsg,
            timestamp: guideMsg.createdAt,
          },
        });
        const finalSession = this.toSessionDto(
          (await this.getSessionRowById(sessionId)) ?? existingRow,
        );
        return {
          session: finalSession,
          userMessage,
          assistantMessage: guideMsg,
          toolTraces: [],
          chatResponse: null,
          aiMuted: false,
          skippedLlm: true,
          escalated: false,
          handoverEvent: null,
        };
      }
    }

    // 3A-GUARD: Escape Hatch Anti-Bypass for UPLOAD_COOLDOWN / FRAUD_OR_ABUSE_BLOCKED sessions
    // If customer tries frustrated text or complaint escalation during abuse restriction -> polite refusal, NO escalation!
    if (channel === ChatChannel.STOREFRONT && isAbuseBlockedForEscalation) {
      const frustrationProbe = detectFrustrationOrRepeatedRma(
        input.message,
        priorUserMessages,
      );
      const isComplaintProbe =
        isComplaintOrDisputeMessage(input.message, effectiveComplaintCategory) ||
        isPaidButCancelledErp(erp);
      if (frustrationProbe.triggered || isComplaintProbe) {
        const deniedMsg = await db.transaction(async (tx) =>
          this.appendMessageTx(tx, {
            sessionId,
            senderType: ChatSenderType.SYSTEM,
            senderId: 'system-abuse-guard',
            rawContent: buildAbuseEscapeHatchDeniedMessageVi(
              existingAbuseLevel,
              existingCooldownUntil,
            ),
            encryptRawContent: false,
          }),
        );
        await this.emitRealtimeEvent({
          event: CHAT_SOCKET_EVENTS.MESSAGE,
          sessionId,
          channel,
          status: refreshedAfterUser.status,
          aiMuted: false,
          notifyAdminQueue: false,
          correlationId: caller.correlationId,
          payload: {
            sessionId,
            channel,
            status: refreshedAfterUser.status,
            aiMuted: false,
            message: deniedMsg,
            timestamp: deniedMsg.createdAt,
          },
        });
        const finalSession = this.toSessionDto(
          (await this.getSessionRowById(sessionId)) ?? existingRow,
        );
        return {
          session: finalSession,
          userMessage,
          assistantMessage: deniedMsg,
          toolTraces: [],
          chatResponse: null,
          aiMuted: finalSession.aiMuted,
          skippedLlm: true,
          escalated: false,
          handoverEvent: null,
        };
      }
    }

    // 3B. SILENT ERP DISCREPANCY AUTO-CONFIRMATION (`PAID_BUT_CANCELLED`):
    // Confirmed by Smart Handover Gate (`REPEATED_EXCEPTION_DISPUTE`), sets URGENT (score 100, SLA 5m),
    // waiting state `ESCALATED_TO_HUMAN` with `ai_muted = FALSE` & `customerCanResumeAi = TRUE` until agent takes over.
    if (
      channel === ChatChannel.STOREFRONT &&
      !isStorefrontGuardrailPrompt &&
      !isSecurityFollowUpBanterPrompt &&
      !isAbuseBlockedForEscalation &&
      isPaidButCancelledErp(erp)
    ) {
      const paidCancelledGate = shouldEscalateToHumanAgent({
        isAttachmentUploadEvent: false,
        messageText: input.message,
        customerOrderProfile: sessionCustomerOrderProfile,
        legitimacyVerdict: sessionLegitimacyVerdict,
        isAbuseBlocked: isAbuseBlockedForEscalation,
        suppressAdminEscalation: suppressAdminEscalationOnTurn,
        isPaidButCancelledErpConfirmed: true,
        hasOnlyInvalidOrSensitiveImages: attSignals.hasOnlyInvalidOrSensitiveImages,
        isSubstantiveComplaint: true,
      });

      if (paidCancelledGate.shouldEscalate) {
        const confirmedOrderLabel = effectiveOrderCodeForRow
          ? ` **#${effectiveOrderCodeForRow}**`
          : '';
        const isPendingOrder = isOrderPendingPaymentStatus(erp.orderStatus);
        const suggestedActionLabel = isPendingOrder
          ? 'Xác nhận đơn hàng sang CONFIRMED + Tặng Voucher 50.000₫ xin lỗi'
          : 'Hoàn tiền thanh toán muộn + Tặng Voucher 50.000₫ xin lỗi';
        const orderStateDesc = isPendingOrder
          ? `CHỜ THANH TOÁN / GIỮ CHỖ (${erp.orderStatus})`
          : `ĐÃ HỦY / HẾT GIỮ HÀNG (${erp.orderStatus ?? 'CANCELLED'})`;
        const confirmationText = `Hệ thống TryVibe Fashion Store đã đối chiếu đơn hàng${confirmedOrderLabel}: xác nhận **thanh toán THÀNH CÔNG (${erp.paymentStatus ?? 'PAID'})** nhưng đơn hàng ở trạng thái **${orderStateDesc}** — **XÁC NHẬN SỰ CỐ TỰ ĐỘNG**. Hồ sơ đã được chuyển ưu tiên **KHẨN CẤP** tới chuyên viên CSKH kèm đề xuất **${suggestedActionLabel}**.`;

        const confirmMsg = await db.transaction(async (tx) =>
          this.appendMessageTx(tx, {
            sessionId,
            senderType: ChatSenderType.AI_ASSISTANT,
            senderId: 'tryvibe-ai-discrepancy-assistant',
            rawContent: confirmationText,
            intentDetected: 'ERP_DISCREPANCY_CONFIRMED',
            confidenceScore: 0.99,
            ragStatus: ChatRagStatus.SKIPPED,
            modelName: 'tryvibe-ai-discrepancy-assistant',
            traceId: caller.correlationId,
            encryptRawContent: false,
          }),
        );

        await this.emitRealtimeEvent({
          event: CHAT_SOCKET_EVENTS.MESSAGE,
          sessionId,
          channel,
          status: ChatSessionStatus.ESCALATED_TO_HUMAN,
          aiMuted: false,
          notifyAdminQueue: true,
          correlationId: caller.correlationId,
          payload: {
            sessionId,
            channel,
            status: ChatSessionStatus.ESCALATED_TO_HUMAN,
            aiMuted: false,
            message: confirmMsg,
            timestamp: confirmMsg.createdAt,
          },
        });

        const esc = await this.transitionToEscalated(sessionId, {
          eventType: ChatHandoverEventType.AUTO_ERP_DISCREPANCY_CONFIRMED,
          actorId: 'system-silent-erp-triage',
          actorRole: 'SYSTEM',
          reason: `Đối chiếu xác nhận sự cố tự động: thanh toán thành công nhưng đơn${effectiveOrderCodeForRow ? ` ${effectiveOrderCodeForRow}` : ''} đã hủy (PAID_BUT_CANCELLED).`,
          triggerConfidence: 0.99,
          customerPreview: userMessage.contentRedacted.slice(0, 140),
          correlationId: caller.correlationId,
          handoverIntentTrigger: paidCancelledGate.trigger,
          customerOrderProfile: sessionCustomerOrderProfile,
          legitimacyVerdict: sessionLegitimacyVerdict,
          orderCode: effectiveOrderCodeForRow,
          orderStatus: erp.orderStatus ?? 'CANCELLED',
          paymentStatus: erp.paymentStatus ?? 'PAID',
          orderTotalVnd: effectiveOrderTotalVnd,
          erpVerificationStatus: ChatErpVerificationStatus.PAID_BUT_CANCELLED,
          complaintCategory: ChatComplaintCategory.PAID_BUT_CANCELLED,
          erpContext: erp,
        });

        return {
          session: esc.session,
          userMessage,
          assistantMessage: confirmMsg,
          toolTraces: [],
          chatResponse: null,
          aiMuted: esc.session.aiMuted,
          skippedLlm: true,
          escalated: true,
          handoverEvent: esc.handoverEvent,
        };
      }
    }

    // 3C. SMART HANDOVER PRE-LLM FAST-PATH:
    //     Handles (a) `CUSTOMER_EXPLICIT_REQUEST` and (b) `VERIFIED_RETURN_CONFIRMED` cleanly
    //     on ACTIVE / WAITING_EVIDENCE sessions without wasting an LLM round-trip.
    //     NEVER triggers on pure social small-talk (`SMALL_TALK_*`).
    const isPreGateSmallTalk =
      channel === ChatChannel.STOREFRONT &&
      classifyConversationalIntent(input.message).isSmallTalk;
    if (
      channel === ChatChannel.STOREFRONT &&
      (currentSessionStatus === ChatSessionStatus.ACTIVE ||
        currentSessionStatus === ChatSessionStatus.WAITING_EVIDENCE) &&
      !isStorefrontGuardrailPrompt &&
      !isSecurityFollowUpBanterPrompt &&
      !isAbuseBlockedForEscalation &&
      !isPreGateSmallTalk
    ) {
      const blocksPreGateOnFakeReceipt =
        attSignals.hasNonReceiptImage && !attSignals.hasValidFinancialReceipt;

      const preGate = shouldEscalateToHumanAgent({
        isAttachmentUploadEvent: false,
        messageText: input.message,
        verifiedOrderContext: sessionVerifiedOrderContext,
        customerOrderProfile: sessionCustomerOrderProfile,
        legitimacyVerdict: sessionLegitimacyVerdict,
        hasGarmentPhoto: attSignals.hasGarmentPhoto,
        isAbuseBlocked: isAbuseBlockedForEscalation,
        suppressAdminEscalation: suppressAdminEscalationOnTurn,
        hasOnlyInvalidOrSensitiveImages: blocksPreGateOnFakeReceipt,
        isSubstantiveComplaint: isComplaintOrDisputeMessage(
          input.message,
          effectiveComplaintCategory,
        ),
      });

      if (
        preGate.shouldEscalate &&
        preGate.trigger === SmartHandoverTrigger.VERIFIED_RETURN_CONFIRMED &&
        sessionVerifiedOrderContext?.matched
      ) {
        const orderCodeTag = sessionVerifiedOrderContext.orderCode
          ? `#${sessionVerifiedOrderContext.orderCode.trim().replace(/^#/, '').toUpperCase()}`
          : 'đơn hàng của Quý khách';
        const esc = await this.transitionToEscalated(sessionId, {
          eventType: ChatHandoverEventType.USER_REQUESTED,
          actorId: caller.userId || existingRow.user_id || existingRow.guest_session_id,
          actorRole: existingRow.actor_role,
          reason: `Khách hàng xác nhận chuyển hồ sơ đổi trả cho đơn đã xác minh ${orderCodeTag} tới chuyên viên CSKH duyệt.`,
          customerPreview: userMessage.contentRedacted.slice(0, 140),
          correlationId: caller.correlationId,
          handoverIntentTrigger: SmartHandoverTrigger.VERIFIED_RETURN_CONFIRMED,
          verifiedOrderContext: sessionVerifiedOrderContext,
          customerOrderProfile: sessionCustomerOrderProfile,
          legitimacyVerdict: sessionLegitimacyVerdict,
          orderCode: sessionVerifiedOrderContext.orderCode,
          orderStatus: sessionVerifiedOrderContext.orderStatus,
          paymentStatus: sessionVerifiedOrderContext.paymentStatus,
          orderTotalVnd:
            sessionVerifiedOrderContext.grandTotalVnd !== null
              ? Math.round(sessionVerifiedOrderContext.grandTotalVnd)
              : effectiveOrderTotalVnd,
          complaintCategory: attSignals.hasGarmentPhoto
            ? ChatComplaintCategory.DAMAGE_RMA
            : ChatComplaintCategory.SIZE_EXCHANGE,
          systemMessageContent: `TryVibe đã chuyển hồ sơ đổi trả của đơn hàng **${orderCodeTag}** tới chuyên viên CSKH TryVibe Fashion Store để kiểm tra và duyệt hỗ trợ. Trong lúc chờ chuyên viên tiếp nhận, Quý khách vẫn có thể bấm **Quay lại hỏi TryVibe AI** bất cứ lúc nào ạ.`,
        });
        return {
          session: esc.session,
          userMessage,
          assistantMessage: esc.systemMessage,
          toolTraces: [],
          chatResponse: null,
          aiMuted: esc.session.aiMuted,
          skippedLlm: true,
          escalated: true,
          handoverEvent: esc.handoverEvent,
        };
      }

      if (
        preGate.shouldEscalate &&
        preGate.trigger === SmartHandoverTrigger.CUSTOMER_EXPLICIT_REQUEST &&
        !blocksPreGateOnFakeReceipt
      ) {
        const frustrationHint = detectFrustrationOrRepeatedRma(
          input.message,
          priorUserMessages,
        );
        const eventType = frustrationHint.triggered
          ? ChatHandoverEventType.AUTO_FRUSTRATION_RMA
          : ChatHandoverEventType.USER_REQUESTED;
        const esc = await this.transitionToEscalated(sessionId, {
          eventType,
          actorId: caller.userId || existingRow.user_id || existingRow.guest_session_id,
          actorRole: existingRow.actor_role,
          reason:
            'Khách hàng chủ động yêu cầu kết nối chuyên viên CSKH TryVibe Fashion Store hỗ trợ trực tiếp.',
          customerPreview: userMessage.contentRedacted.slice(0, 140),
          correlationId: caller.correlationId,
          handoverIntentTrigger: SmartHandoverTrigger.CUSTOMER_EXPLICIT_REQUEST,
          verifiedOrderContext: sessionVerifiedOrderContext,
          customerOrderProfile: sessionCustomerOrderProfile,
          legitimacyVerdict: sessionLegitimacyVerdict,
          orderCode: effectiveOrderCodeForRow ?? sessionVerifiedOrderContext?.orderCode ?? null,
          orderStatus: erp.orderStatus ?? sessionVerifiedOrderContext?.orderStatus ?? null,
          paymentStatus: erp.paymentStatus ?? sessionVerifiedOrderContext?.paymentStatus ?? null,
          orderTotalVnd: effectiveOrderTotalVnd,
          erpVerificationStatus: erp.erpVerificationStatus,
          complaintCategory: effectiveComplaintCategory,
          erpContext: erp,
        });
        return {
          session: esc.session,
          userMessage,
          assistantMessage: esc.systemMessage,
          toolTraces: [],
          chatResponse: null,
          aiMuted: esc.session.aiMuted,
          skippedLlm: true,
          escalated: true,
          handoverEvent: esc.handoverEvent,
        };
      }
    }

    // 4. Run Orchestrator with 12-turn sliding history from chat_messages
    const portal =
      channel === ChatChannel.STOREFRONT
        ? 'STOREFRONT'
        : channel === ChatChannel.PARTNER
          ? 'PARTNER_PORTAL'
          : 'ADMIN_PORTAL';

    const effectiveCaller: CallerAuthContext =
      channel === ChatChannel.PARTNER
        ? {
            ...caller,
            roles: [Role.SUPPLIER],
            supplierId: existingRow.supplier_id ?? caller.supplierId,
          }
        : caller;

    const isStorefrontStreamEnabled = channel === ChatChannel.STOREFRONT;
    const streamId = isStorefrontStreamEnabled ? randomUUID() : null;
    let currentStageLabel: string | null = null;

    const emitStreamSafe = async (
      eventParams: Omit<Parameters<ChatSessionService['emitRealtimeEvent']>[0], 'timeoutMs'>,
    ): Promise<void> => {
      const maxWaitMs = 150;
      let raceTimer: ReturnType<typeof setTimeout> | null = null;
      try {
        await Promise.race([
          this.emitRealtimeEvent({ ...eventParams, timeoutMs: maxWaitMs }).catch(() => false),
          new Promise<void>((resolve) => {
            raceTimer = setTimeout(resolve, maxWaitMs);
          }),
        ]);
      } catch {
        // Never block or fail AI response due to transient realtime relay errors
      } finally {
        if (raceTimer) {
          clearTimeout(raceTimer);
        }
      }
    };

    const streamHooks =
      isStorefrontStreamEnabled && streamId
        ? {
            onStage: async (label: string) => {
              currentStageLabel = label;
              await emitStreamSafe({
                event: CHAT_SOCKET_EVENTS.TYPING,
                sessionId,
                channel,
                status: refreshedAfterUser.status,
                aiMuted: false,
                notifyAdminQueue: false,
                broadcastToAdminQueue: false,
                correlationId: caller.correlationId,
                payload: {
                  sessionId,
                  senderType: ChatSenderType.AI_ASSISTANT,
                  isTyping: true,
                  typing: true,
                  stageLabel: label,
                  timestamp: new Date().toISOString(),
                },
              });
            },
            onDelta: async (delta: string, accumulatedText: string) => {
              await emitStreamSafe({
                event: CHAT_SOCKET_EVENTS.STREAM,
                sessionId,
                channel,
                status: refreshedAfterUser.status,
                aiMuted: false,
                notifyAdminQueue: false,
                broadcastToAdminQueue: false,
                correlationId: caller.correlationId,
                payload: {
                  sessionId,
                  streamId,
                  delta,
                  accumulatedText,
                  done: false,
                  stageLabel: currentStageLabel,
                  emittedAt: new Date().toISOString(),
                },
              });
            },
          }
        : undefined;

    // Zero-Trust defense-in-depth: NEVER forward raw client-supplied verifiedOrderContext,
    // customerOrderProfile, or legitimacyVerdict inside `input.context`; only trust
    // DB-persisted or top-level BFF-verified context.
    const sanitizedInputContext: Record<string, unknown> = { ...(input.context ?? {}) };
    delete sanitizedInputContext.verifiedOrderContext;
    delete sanitizedInputContext.customerOrderProfile;
    delete sanitizedInputContext.legitimacyVerdict;
    delete sanitizedInputContext.abuseStrikeSnapshot;
    delete sanitizedInputContext.suppressAdminEscalation;
    delete sanitizedInputContext.hasGarmentPhoto;

    // Query most recent AI_ASSISTANT feedback rating (`chat_feedback_annotations`)
    // so AdaptiveModelRouter escalates cleanly to `TIER_2_REASONING` when previous turn received 👎 (`DOWN`)!
    let previousTurnRatedDown = false;
    try {
      const prevFeedbackRes = await db.query<{ rating: string | null }>(
        `SELECT a.rating
         FROM chat_feedback_annotations a
         INNER JOIN chat_messages m ON m.id = a.message_id
         WHERE a.session_id = $1
           AND m.sender_type = 'AI_ASSISTANT'
           AND a.rating IS NOT NULL
         ORDER BY m.seq_no DESC, a.created_at DESC
         LIMIT 1`,
        [sessionId],
      );
      previousTurnRatedDown =
        String(prevFeedbackRes.rows[0]?.rating ?? '').trim().toUpperCase() === 'DOWN';
    } catch {
      previousTurnRatedDown = false;
    }

    const chatResult = await this.orchestrator.handleChat(
      {
        message: input.message,
        sessionId,
        portal,
        channel,
        guestSessionId:
          input.guestSessionId ?? existingRow.guest_session_id ?? undefined,
        guestOrderToken: input.guestOrderToken,
        verifiedOrderCode: input.verifiedOrderCode,
        history: priorHistory,
        bodyProfile: input.bodyProfile,
        savedBodyProfile: input.savedBodyProfile ?? null,
        ambientViewingProduct: input.ambientViewingProduct ?? null,
        customerDisplayName:
          input.customerDisplayName ??
          (typeof sanitizedInputContext.customerDisplayName === 'string'
            ? sanitizedInputContext.customerDisplayName
            : typeof sanitizedInputContext.customerName === 'string'
              ? sanitizedInputContext.customerName
              : null),
        previousTurnRatedDown,
        bypassCache: input.bypassCache,
        complaintCategory: effectiveComplaintCategory ?? undefined,
        erpContext:
          erp.orderCode || erp.orderStatus || erp.paymentStatus || erp.orderTotalVnd !== null
            ? (erp as unknown as Record<string, unknown>)
            : undefined,
        verifiedOrderContext: sessionVerifiedOrderContext,
        customerOrderProfile: sessionCustomerOrderProfile,
        legitimacyVerdict: sessionLegitimacyVerdict,
        legitimacyVerdictExplicitOnTurn,
        context: {
          ...sanitizedInputContext,
          ...(existingRow.supplier_id ? { supplierId: existingRow.supplier_id } : {}),
          ...(input.verifiedOrderCode ? { verifiedOrderCode: input.verifiedOrderCode } : {}),
          ...(erp.orderCode || erp.orderStatus || erp.paymentStatus
            ? { erpContext: erp }
            : {}),
          ...(sessionVerifiedOrderContext
            ? {
                verifiedOrderContext: sessionVerifiedOrderContext,
                hasGarmentPhoto: attSignals.hasGarmentPhoto,
              }
            : attSignals.hasGarmentPhoto
              ? { hasGarmentPhoto: true }
              : {}),
        },
      },
      effectiveCaller,
      streamHooks,
    );

    if (!chatResult.ok) {
      // Persist DENIED_RBAC / ERROR tool traces for forensics even on 403/422/500
      const deniedTracesRaw = Array.isArray(chatResult.details?.toolTraces)
        ? (chatResult.details.toolTraces as Array<{
            toolName?: string;
            latencyMs?: number;
            errorCode?: string | null;
          }>)
        : [];
      if (deniedTracesRaw.length > 0) {
        await db.transaction(async (tx) => {
          for (const tr of deniedTracesRaw) {
            await tx.query(
              `INSERT INTO chat_tool_traces (
                 id, session_id, message_id, trace_id, tool_name,
                 args_redacted_jsonb, result_summary_jsonb, status, latency_ms,
                 hitl_required, hitl_status, created_at
               )
               VALUES ($1, $2, $3, $4, $5, '{}'::jsonb, $6::jsonb, $7, $8, FALSE, 'NONE', NOW())`,
              [
                `tr_${randomUUID()}`,
                sessionId,
                userMessage.id,
                caller.correlationId,
                tr.toolName || 'unknown_tool',
                JSON.stringify({
                  errorCode: chatResult.code,
                  message: chatResult.message,
                }),
                chatResult.statusCode === 403
                  ? ChatToolTraceStatus.DENIED_RBAC
                  : chatResult.code === ErrorCode.PROMPT_INJECTION_BLOCKED
                    ? ChatToolTraceStatus.BLOCKED_GUARDRAIL
                    : ChatToolTraceStatus.ERROR,
                Math.max(0, Math.round(Number(tr.latencyMs ?? 0))),
              ],
            );
          }
        });
      }
      throw new ChatSessionError(
        chatResult.statusCode === 403
          ? 403
          : chatResult.statusCode === 401
            ? 401
            : chatResult.statusCode === 422
              ? 422
              : chatResult.statusCode === 500
                ? 500
                : 400,
        chatResult.code,
        chatResult.message,
        chatResult.details,
      );
    }

    const aiData = chatResult.data;
    const ragStatus: ChatRagStatus =
      aiData.ragStatus === 'HIT'
        ? ChatRagStatus.HIT
        : aiData.ragStatus === 'MISS'
          ? ChatRagStatus.MISS
          : ChatRagStatus.SKIPPED;

    const ragCitations: ChatRagCitationDTO[] = (aiData.citations ?? []).map((c) => ({
      sourceId: c.sourceId,
      docId: c.sourceId.replace(/::chunk_\d+$/, ''),
      title: c.title,
      snippet: c.snippet,
      score: Number(c.score ?? 0),
      rrfScore: Number(c.score ?? 0),
    }));

    const productCards: Record<string, unknown>[] = Array.isArray(
      aiData.recommendedProducts,
    )
      ? (aiData.recommendedProducts as unknown as Record<string, unknown>[])
      : [];
    const actionCards: Record<string, unknown>[] = Array.isArray(aiData.actionCards)
      ? (aiData.actionCards as unknown as Record<string, unknown>[])
      : [];

    const securityFlags: Record<string, unknown> = aiData.securityFlags
      ? {
          ...aiData.securityFlags,
          blocked: aiData.securityFlags.blocked,
          blockedLayer: aiData.securityFlags.blockedLayer,
          matchedRules: aiData.securityFlags.matchedRules,
          promptInjectionDetected: aiData.securityFlags.promptInjectionDetected,
          userId: aiData.securityFlags.userId,
          sessionId,
        }
      : aiData.guardrailBlocked || aiData.promptInjectionDetected
        ? {
            blocked: Boolean(aiData.guardrailBlocked),
            blockedLayer: 'LAYER_6_GUARDRAILS',
            matchedRules: aiData.safetyReport?.matchedPatterns ?? [],
            promptInjectionDetected: Boolean(aiData.promptInjectionDetected),
            userId: caller.userId,
            sessionId,
          }
        : {};

    // Persist internal Adaptive Model Router telemetry inside chat_messages.security_flags_jsonb
    // (exposed on Admin :3001 DTOs, stripped on Storefront :3000 DTOs — NEVER triggers blocked/hasSecurityFlags!)
    const persistedSecurityFlags: Record<string, unknown> = {
      ...securityFlags,
      ...(aiData.routingTier ? { routingTier: aiData.routingTier } : {}),
      ...(Array.isArray(aiData.complexityReasons) && aiData.complexityReasons.length > 0
        ? { complexityReasons: aiData.complexityReasons }
        : {}),
      ...(aiData.conversationalIntent
        ? { conversationalIntent: aiData.conversationalIntent }
        : {}),
    };

    const confidenceScore =
      typeof aiData.confidenceScore === 'number' &&
      Number.isFinite(aiData.confidenceScore)
        ? Number(Math.max(0, Math.min(1, aiData.confidenceScore)).toFixed(3))
        : 0.85;

    // 4. Persist AI_ASSISTANT message + chat_tool_traces + session stats atomically
    const { assistantMessage, persistedTraces } = await db.transaction(async (tx) => {
      const msg = await this.appendMessageTx(tx, {
        sessionId,
        senderType: ChatSenderType.AI_ASSISTANT,
        senderId: aiData.modelUsed || 'atelier-copilot:v1',
        rawContent: aiData.reply,
        intentDetected: aiData.detectedIntent ?? null,
        confidenceScore,
        ragCitations,
        ragStatus,
        productCards,
        actionCards,
        chartPayload: aiData.chartPayload ?? null,
        groundingStatus: aiData.groundingStatus ?? null,
        modelName: aiData.modelUsed || 'atelier-copilot:v1',
        latencyMs: aiData.latencyMs,
        promptTokens: aiData.promptEvalCount,
        completionTokens: aiData.evalCount,
        securityFlags: persistedSecurityFlags,
        traceId: aiData.traceId || caller.correlationId,
        includeRoutingTelemetry: channel !== ChatChannel.STOREFRONT,
      });

      // Mirror security flags onto the triggering USER message if guardrail blocked it
      if (securityFlags.blocked || securityFlags.promptInjectionDetected) {
        const mergedUserSecFlags = parsedFrustrationTrajectory
          ? { ...securityFlags, frustrationTrajectory: parsedFrustrationTrajectory }
          : securityFlags;
        await tx.query(
          `UPDATE chat_messages SET security_flags_jsonb = $2::jsonb WHERE id = $1`,
          [userMessage.id, JSON.stringify(mergedUserSecFlags)],
        );
      }

      const traces: ChatToolTraceDTO[] = [];
      for (let i = 0; i < (aiData.toolTraces ?? []).length; i += 1) {
        const t = aiData.toolTraces[i];
        const matchingCard = actionCards.find((card) => {
          const cardType = String(card.type ?? '');
          if (
            t.toolName === 'validate_and_process_garment_image' &&
            cardType === 'GARMENT_IMAGE_PROCESSED'
          ) {
            return true;
          }
          if (
            t.toolName === 'create_purchase_order_draft' &&
            cardType === 'PO_DRAFT_CREATED'
          ) {
            return true;
          }
          if (
            t.toolName === 'create_clearance_campaign_draft' &&
            cardType === 'CLEARANCE_CAMPAIGN_DRAFT'
          ) {
            return true;
          }
          const cardPayload =
            card.payload && typeof card.payload === 'object' && !Array.isArray(card.payload)
              ? (card.payload as Record<string, unknown>)
              : null;
          if (
            cardPayload &&
            typeof cardPayload.proposedByTool === 'string' &&
            cardPayload.proposedByTool === t.toolName
          ) {
            return true;
          }
          if (
            typeof card.proposalId === 'string' &&
            card.proposalId.length > 0 &&
            HITL_TOOL_NAMES.has(t.toolName)
          ) {
            return true;
          }
          return false;
        });
        const isHitl =
          t.mode === 'MUTATING_DRAFT' ||
          HITL_TOOL_NAMES.has(t.toolName) ||
          Boolean(matchingCard?.requiresHumanApproval);
        const traceStatus: ChatToolTraceStatus = !t.authorized
          ? t.errorCode === ErrorCode.PROMPT_INJECTION_BLOCKED
            ? ChatToolTraceStatus.BLOCKED_GUARDRAIL
            : ChatToolTraceStatus.DENIED_RBAC
          : t.errorCode
            ? ChatToolTraceStatus.ERROR
            : ChatToolTraceStatus.SUCCESS;
        const hitlStatus: ChatHitlStatus =
          isHitl && traceStatus === ChatToolTraceStatus.SUCCESS
            ? ChatHitlStatus.PENDING
            : ChatHitlStatus.NONE;
        const hitlTargetRef =
          matchingCard && typeof matchingCard.proposalId === 'string' && matchingCard.proposalId
            ? matchingCard.proposalId
            : matchingCard && typeof matchingCard.entityId === 'string'
              ? matchingCard.entityId
              : null;

        const trRes = await tx.query<ToolTraceDbRow>(
          `INSERT INTO chat_tool_traces (
             id, session_id, message_id, trace_id, tool_name,
             args_redacted_jsonb, result_summary_jsonb, status, latency_ms,
             hitl_required, hitl_status, hitl_target_ref, created_at
           )
           VALUES (
             $1, $2, $3, $4, $5,
             $6::jsonb, $7::jsonb, $8, $9,
             $10, $11, $12, NOW()
           )
           RETURNING *`,
          [
            `tr_${randomUUID()}`,
            sessionId,
            msg.id,
            aiData.traceId || caller.correlationId,
            t.toolName,
            JSON.stringify({
              mode: t.mode,
              tier: t.tier,
            }),
            JSON.stringify({
              authorized: t.authorized,
              cacheHit: t.cacheHit,
              errorCode: t.errorCode,
              ...(matchingCard
                ? {
                    cardId: matchingCard.id,
                    cardType: matchingCard.type,
                    entityId: matchingCard.entityId,
                    approveEndpoint: matchingCard.approveEndpoint,
                  }
                : {}),
            }),
            traceStatus,
            Math.max(0, Math.round(t.latencyMs ?? 0)),
            isHitl,
            hitlStatus,
            hitlTargetRef,
          ],
        );
        traces.push(mapToolTraceRow(trRes.rows[0]));
      }

      const hitInc = ragStatus === ChatRagStatus.HIT ? 1 : 0;
      const missInc = ragStatus === ChatRagStatus.MISS ? 1 : 0;

      // Persist lightweight SizeExchangeSessionContext onto chat_sessions.handover_summary_jsonb
      // whenever TryVibe AI emits a validated SIZE_EXCHANGE_CARD, so Admin :3001 & @TryVibe AI whisper
      // immediately see order, currentSize -> targetSize, stock & status even while session stays ACTIVE.
      let nextSizeExchangeCtx: SizeExchangeSessionContext | null = null;
      for (const rawCard of actionCards) {
        if (rawCard && rawCard.type === 'SIZE_EXCHANGE_CARD') {
          const parsedCard = SizeExchangeCandidateCardSchema.safeParse(rawCard);
          if (parsedCard.success) {
            nextSizeExchangeCtx = toSizeExchangeSessionContext(parsedCard.data);
            break;
          }
        }
      }

      if (nextSizeExchangeCtx) {
        const curHandoverRes = await tx.query<{ handover_summary_jsonb: unknown }>(
          `SELECT handover_summary_jsonb FROM chat_sessions WHERE id = $1 FOR UPDATE`,
          [sessionId],
        );
        const curHandoverObj =
          parseJsonValue<Record<string, unknown> | null>(
            curHandoverRes.rows[0]?.handover_summary_jsonb,
            null,
          ) ?? {};
        const mergedHandoverJson = {
          ...curHandoverObj,
          sizeExchangeContext: nextSizeExchangeCtx,
        };
        const szOrderCode = nextSizeExchangeCtx.orderCode
          ? nextSizeExchangeCtx.orderCode.trim().toUpperCase()
          : null;
        await tx.query(
          `UPDATE chat_sessions
           SET handover_summary_jsonb = $2::jsonb,
               attributed_order_code = COALESCE($3, attributed_order_code),
               updated_at = NOW()
           WHERE id = $1`,
          [sessionId, JSON.stringify(mergedHandoverJson), szOrderCode],
        );
      }

      await tx.query(
        `UPDATE chat_sessions
         SET primary_intent = COALESCE($2, primary_intent),
             model_name = COALESCE($3, model_name),
             min_confidence = CASE
               WHEN min_confidence IS NULL THEN $4
               ELSE LEAST(min_confidence, $4)
             END,
             last_ai_confidence = $4,
             rag_hit_count = rag_hit_count + $5,
             rag_miss_count = rag_miss_count + $6,
             last_message_at = NOW(),
             updated_at = NOW()
         WHERE id = $1`,
        [
          sessionId,
          aiData.detectedIntent ?? null,
          aiData.modelUsed ?? null,
          confidenceScore,
          hitInc,
          missInc,
        ],
      );

      return { assistantMessage: msg, persistedTraces: traces };
    });

    // Emit terminal chat:stream (done: true) right before the persisted chat:message on Storefront
    if (isStorefrontStreamEnabled && streamId) {
      await emitStreamSafe({
        event: CHAT_SOCKET_EVENTS.STREAM,
        sessionId,
        channel,
        status: refreshedAfterUser.status,
        aiMuted: false,
        notifyAdminQueue: false,
        broadcastToAdminQueue: false,
        correlationId: caller.correlationId,
        payload: {
          sessionId,
          streamId,
          delta: '',
          accumulatedText: assistantMessage.contentRedacted,
          done: true,
          stageLabel: null,
          emittedAt: assistantMessage.createdAt,
        },
      });
    }

    // Emit AI_ASSISTANT realtime message
    await this.emitRealtimeEvent({
      event: CHAT_SOCKET_EVENTS.MESSAGE,
      sessionId,
      channel,
      status: refreshedAfterUser.status,
      aiMuted: false,
      notifyAdminQueue: false,
      correlationId: caller.correlationId,
      payload: {
        sessionId,
        channel,
        status: refreshedAfterUser.status,
        aiMuted: false,
        message: assistantMessage,
        timestamp: assistantMessage.createdAt,
      },
    });

    // 5. SMART HANDOVER INTENT GATE (Post-LLM Evaluation)
    //    Only escalates on genuine `REPEATED_EXCEPTION_DISPUTE` / `CUSTOMER_EXPLICIT_REQUEST` / `VERIFIED_RETURN_CONFIRMED`.
    //    NEVER escalates Layer-6 guardrail refusals, spam/ID-card-only sessions, or Turn 1–2 RAG misses!
    let escalated = false;
    let handoverEvent: ChatHandoverEventDTO | null = null;
    const isLayer6GuardrailRefusal =
      Boolean(aiData.guardrailBlocked) ||
      Boolean(aiData.promptInjectionDetected) ||
      Boolean(securityFlags.blocked) ||
      securityFlags.blockedLayer === 'LAYER_6_GUARDRAILS' ||
      aiData.detectedIntent === 'SECURITY_BLOCKED' ||
      aiData.detectedIntent === 'SECURITY_FOLLOWUP_BANTER';

    const isAutomatedSizeExchangeTurn =
      aiData.detectedIntent === 'SIZE_FIT_EXCHANGE' &&
      !isExplicitCustomerHandoverIntent(input.message);
    const isSocialSmallTalkTurn =
      aiData.routingTier === ChatModelRoutingTier.TIER_0_SOCIAL ||
      isSmallTalkIntent(aiData.conversationalIntent) ||
      isSmallTalkIntent(aiData.detectedIntent);

    if (
      channel === ChatChannel.STOREFRONT &&
      (currentSessionStatus === ChatSessionStatus.ACTIVE ||
        currentSessionStatus === ChatSessionStatus.WAITING_EVIDENCE) &&
      !isLayer6GuardrailRefusal &&
      !isAbuseBlockedForEscalation &&
      !isAutomatedSizeExchangeTurn &&
      !isSocialSmallTalkTurn
    ) {
      const currentClarificationTurns = Math.max(
        0,
        Math.round(Number(existingRow.evidence_clarification_turns ?? 0)),
      );
      const maxClarificationTurns = this.getMaxReceiptClarificationTurns();
      const blocksEscapeHatchWithoutValidReceipt =
        (attSignals.hasNonReceiptImage && !attSignals.hasValidFinancialReceipt) ||
        (effectiveComplaintCategory === ChatComplaintCategory.PAID_BUT_CANCELLED &&
          !isPaidButCancelledErp(erp) &&
          !attSignals.hasValidFinancialReceipt &&
          currentClarificationTurns < maxClarificationTurns);

      const isComplaintTurn =
        isComplaintOrDisputeMessage(input.message, effectiveComplaintCategory) ||
        aiData.detectedIntent === 'COMPLAINT_TRIAGE';
      const isHighValueOrderComplaint =
        effectiveOrderTotalVnd !== null &&
        effectiveOrderTotalVnd >= HIGH_VALUE_ORDER_THRESHOLD_VND &&
        (isComplaintTurn || detectSensitiveDisputeContext([input.message]).sensitive);

      // Update consecutive_unresolved_turns deterministically
      let nextUnresolvedTurns = Math.max(
        0,
        Math.round(Number(existingRow.consecutive_unresolved_turns ?? 0)),
      );
      if (confidenceScore < AUTO_ESCALATION_CONFIDENCE_THRESHOLD) {
        nextUnresolvedTurns += 1;
        await db.query(
          `UPDATE chat_sessions
           SET consecutive_unresolved_turns = $2,
               updated_at = NOW()
           WHERE id = $1`,
          [sessionId, nextUnresolvedTurns],
        );
      } else if (
        confidenceScore >= CLEAN_RESOLUTION_CONFIDENCE_THRESHOLD &&
        !isComplaintTurn
      ) {
        if (nextUnresolvedTurns > 0) {
          nextUnresolvedTurns = 0;
          await db.query(
            `UPDATE chat_sessions
             SET consecutive_unresolved_turns = 0,
                 updated_at = NOW()
             WHERE id = $1`,
            [sessionId],
          );
        }
      }

      if (blocksEscapeHatchWithoutValidReceipt) {
        if (currentSessionStatus !== ChatSessionStatus.WAITING_EVIDENCE) {
          await db.query(
            `UPDATE chat_sessions
             SET status = 'WAITING_EVIDENCE',
                 evidence_requested_at = COALESCE(evidence_requested_at, NOW()),
                 evidence_reminder_sent_at = NULL,
                 updated_at = NOW()
             WHERE id = $1`,
            [sessionId],
          );
          await this.scheduleWaitingEvidenceTimers(sessionId);
        }
      } else {
        const postGate = shouldEscalateToHumanAgent({
          isAttachmentUploadEvent: false,
          messageText: input.message,
          verifiedOrderContext: sessionVerifiedOrderContext,
          customerOrderProfile: sessionCustomerOrderProfile,
          legitimacyVerdict: sessionLegitimacyVerdict,
          hasGarmentPhoto: attSignals.hasGarmentPhoto,
          isAbuseBlocked: isAbuseBlockedForEscalation,
          suppressAdminEscalation: suppressAdminEscalationOnTurn,
          hasOnlyInvalidOrSensitiveImages: attSignals.hasOnlyInvalidOrSensitiveImages,
          isPaidButCancelledErpConfirmed: isPaidButCancelledErp(erp),
          isHighValueErpDispute: isHighValueOrderComplaint,
          consecutiveUnresolvedTurns: nextUnresolvedTurns,
          maxConsecutiveUnresolvedTurns: MAX_CONSECUTIVE_UNRESOLVED_TURNS,
          isSubstantiveComplaint: isComplaintTurn,
        });

        const isIllegitimateOrderClaim =
          sessionLegitimacyVerdict === CustomerLegitimacyVerdict.ZERO_ORDER_ACCOUNT_CLAIM ||
          sessionLegitimacyVerdict === CustomerLegitimacyVerdict.UNOWNED_OR_FABRICATED_ORDER ||
          sessionLegitimacyVerdict === CustomerLegitimacyVerdict.UNVERIFIED_GUEST_ORDER_CLAIM ||
          sessionLegitimacyVerdict === CustomerLegitimacyVerdict.SUSPECTED_ABUSE_OR_FRAUD;
        const candidateIdentifiedOrderCode =
          !isIllegitimateOrderClaim
            ? effectiveOrderCodeForRow ??
              (sessionVerifiedOrderContext?.matched
                ? sessionVerifiedOrderContext.orderCode
                : null) ??
              ORDER_CODE_EXTRACT_RE.exec(input.message)?.[1]?.trim().toUpperCase() ??
              null
            : null;
        const foldedTurnMsg = foldVietnameseText(input.message);
        const isPureEligibilityQuestionOnly =
          /\b(?:con\s+han|qua\s+han|het\s+han|du\s+dieu\s+kien)\b.*\b(?:khong|chua)\s*\??$/i.test(
            foldedTurnMsg,
          ) && !/\b(?:ngoai\s+le|xin\s+ho\s+tro|duyet\s+giup)\b/i.test(foldedTurnMsg);

        const aiTriageGate =
          !suppressAdminEscalationOnTurn &&
          !isIllegitimateOrderClaim &&
          !attSignals.hasOnlyInvalidOrSensitiveImages &&
          !isPureEligibilityQuestionOnly
            ? evaluateAiTriageDispatchGate({
                messageText: input.message,
                conversationalIntent: aiData.conversationalIntent ?? null,
                isExplicitHumanRequest: isExplicitCustomerHandoverIntent(input.message),
                hasIdentifiedOrder: Boolean(candidateIdentifiedOrderCode),
                orderCode: candidateIdentifiedOrderCode,
                hasGarmentPhotoProof: attSignals.hasGarmentPhoto,
                hasValidReceiptProof:
                  attSignals.hasNonReceiptImage && !attSignals.hasValidFinancialReceipt
                    ? false
                    : attSignals.hasValidFinancialReceipt
                      ? true
                      : undefined,
                uploadedImageCategory: attSignals.hasOnlyInvalidOrSensitiveImages
                  ? ChatImageProofCategory.SENSITIVE_ID_CARD
                  : null,
                hasPaymentDiscrepancyConfirmed: isPaidButCancelledErp(erp),
                hasVerifiedReturnDossier: Boolean(
                  sessionVerifiedOrderContext?.matched &&
                    sessionVerifiedOrderContext.returnPolicy.eligible &&
                    /\b(?:xac\s+nhan|gui\s+ho\s+so|duyet\s+doi\s+tra|gui\s+chuyen\s+vien)\b/i.test(
                      foldedTurnMsg,
                    ),
                ),
              })
            : null;

        if (postGate.shouldEscalate || aiTriageGate?.allowAutoDispatch) {
          const isHighValTrigger = postGate.reasonCode === 'HIGH_VALUE_ORDER_DISPUTE';
          const isMaxTurnsTrigger =
            postGate.reasonCode === 'CONSECUTIVE_UNRESOLVED_TURNS_EXCEEDED';
          const eventType = isHighValTrigger
            ? ChatHandoverEventType.AUTO_HIGH_VALUE_ORDER
            : isMaxTurnsTrigger
              ? ChatHandoverEventType.AUTO_MAX_TURNS_UNRESOLVED
              : ChatHandoverEventType.USER_REQUESTED;
          const formattedTotal =
            effectiveOrderTotalVnd !== null
              ? new Intl.NumberFormat('vi-VN').format(effectiveOrderTotalVnd)
              : null;
          const reason = isHighValTrigger
            ? `Đơn hàng giá trị cao (${formattedTotal ?? ''}₫ >= 5.000.000₫) có khiếu nại cần chuyên viên CSKH ưu tiên xử lý.`
            : isMaxTurnsTrigger
              ? `Sau ${nextUnresolvedTurns} lượt trao đổi chưa thể giải đáp trọn vẹn — chuyển chuyên viên CSKH hỗ trợ trực tiếp.`
              : aiTriageGate?.allowAutoDispatch && aiTriageGate.rationaleVi
                ? aiTriageGate.rationaleVi
                : 'Chuyển chuyên viên CSKH TryVibe Fashion Store hỗ trợ trực tiếp.';

          const esc = await this.transitionToEscalated(sessionId, {
            eventType,
            actorId: 'system-smart-handover-gate',
            actorRole: 'SYSTEM',
            reason,
            triggerConfidence: confidenceScore,
            customerPreview: userMessage.contentRedacted.slice(0, 140),
            correlationId: caller.correlationId,
            handoverIntentTrigger:
              postGate.shouldEscalate
                ? postGate.trigger
                : aiTriageGate?.triggerReason ===
                    ChatAutoDispatchReason.CUSTOMER_REQUESTED_HUMAN
                  ? SmartHandoverTrigger.CUSTOMER_EXPLICIT_REQUEST
                  : SmartHandoverTrigger.VERIFIED_RETURN_CONFIRMED,
            autoDispatchReason:
              aiTriageGate?.triggerReason ??
              (postGate.trigger === SmartHandoverTrigger.CUSTOMER_EXPLICIT_REQUEST
                ? ChatAutoDispatchReason.CUSTOMER_REQUESTED_HUMAN
                : ChatAutoDispatchReason.AI_TRIAGE_COMPLETED),
            verifiedOrderContext: sessionVerifiedOrderContext,
            customerOrderProfile: sessionCustomerOrderProfile,
            legitimacyVerdict: sessionLegitimacyVerdict,
            orderCode:
              candidateIdentifiedOrderCode ??
              effectiveOrderCodeForRow ??
              sessionVerifiedOrderContext?.orderCode ??
              null,
            orderStatus: erp.orderStatus ?? sessionVerifiedOrderContext?.orderStatus ?? null,
            paymentStatus: erp.paymentStatus ?? sessionVerifiedOrderContext?.paymentStatus ?? null,
            orderTotalVnd: effectiveOrderTotalVnd,
            erpVerificationStatus: erp.erpVerificationStatus,
            complaintCategory: effectiveComplaintCategory,
            erpContext: erp,
          });
          escalated = true;
          handoverEvent = esc.handoverEvent;
        } else if (confidenceScore < AUTO_ESCALATION_CONFIDENCE_THRESHOLD) {
          // Turns 1–2: Keep in ACTIVE or transition to Branch B (`WAITING_EVIDENCE`) if evidence needed
          const hasAttachments = Number(existingRow.attachment_count ?? 0) > 0;
          const needsEvidence =
            !hasAttachments &&
            mentionsEvidenceWithoutAttachment(input.message, effectiveComplaintCategory);

          if (needsEvidence && currentSessionStatus !== ChatSessionStatus.WAITING_EVIDENCE) {
            await db.transaction(async (tx) => {
              await tx.query(
                `UPDATE chat_sessions
                 SET status = 'WAITING_EVIDENCE',
                     evidence_requested_at = COALESCE(evidence_requested_at, NOW()),
                     evidence_reminder_sent_at = NULL,
                     updated_at = NOW()
                 WHERE id = $1`,
                [sessionId],
              );
              await tx.query(
                `INSERT INTO chat_handover_events (
                   id, session_id, event_type, from_status, to_status,
                   actor_id, actor_role, reason, trigger_confidence, created_at
                 )
                 VALUES ($1, $2, 'EVIDENCE_REQUESTED', $3, 'WAITING_EVIDENCE', 'system-pre-triage', 'SYSTEM', $4, $5, NOW())`,
                [
                  `hev_${randomUUID()}`,
                  sessionId,
                  currentSessionStatus,
                  'Phễu tiền thẩm định yêu cầu khách hàng bổ sung mã đơn / ảnh minh chứng rõ nét.',
                  confidenceScore,
                ],
              );
            });
            await this.scheduleWaitingEvidenceTimers(sessionId);
          }
        }
      }
    }

    const finalSession = this.toSessionDto(
      (await this.getSessionRowById(sessionId)) ?? existingRow,
    );

    if (!isAdminCopilotChannel) {
      if (
        !escalated &&
        !isLayer6GuardrailRefusal &&
        !isAbuseBlockedForEscalation &&
        !isSocialSmallTalkTurn &&
        finalSession.status === ChatSessionStatus.ACTIVE &&
        !finalSession.handoverLockedOneWay &&
        confidenceScore >= CLEAN_RESOLUTION_CONFIDENCE_THRESHOLD
      ) {
        await this.scheduleActiveIdleTimer(sessionId);
      } else if (
        finalSession.status === ChatSessionStatus.WAITING_EVIDENCE &&
        !isAbuseBlockedForEscalation
      ) {
        await this.scheduleWaitingEvidenceTimers(sessionId);
      }
    }

    return {
      session: finalSession,
      userMessage,
      assistantMessage,
      toolTraces: persistedTraces,
      chatResponse: {
        ...aiData,
        actionCards: assistantMessage.actionCards as unknown as ExtendedCopilotChatResponse['actionCards'],
        ...(assistantMessage.chartPayload !== undefined
          ? { chartPayload: assistantMessage.chartPayload }
          : aiData.chartPayload !== undefined
            ? { chartPayload: aiData.chartPayload }
            : {}),
        ...(assistantMessage.groundingStatus !== undefined
          ? { groundingStatus: assistantMessage.groundingStatus }
          : aiData.groundingStatus !== undefined
            ? { groundingStatus: aiData.groundingStatus }
            : {}),
      },
      aiMuted: finalSession.aiMuted,
      skippedLlm: false,
      escalated,
      handoverEvent,
    };
  }

  /**
   * Persists a single turn from legacy `/v1/copilot/chat` or `/v1/copilot/customer-chat`
   * without altering legacy HTTP response shape.
   */
  public async persistLegacyChatTurn(params: {
    sessionId: string;
    channel: ChatChannel;
    userId: string;
    ownerUserId?: string | null;
    guestSessionId?: string;
    actorRole: string;
    supplierId?: string;
    isSuperAdmin?: boolean;
    userMessageRaw: string;
    aiResponse: ExtendedCopilotChatResponse;
  }): Promise<void> {
    return this.withSessionWriteLock(params.sessionId, () =>
      this.persistLegacyChatTurnUnlocked(params),
    );
  }

  private async persistLegacyChatTurnUnlocked(params: {
    sessionId: string;
    channel: ChatChannel;
    userId: string;
    ownerUserId?: string | null;
    guestSessionId?: string;
    actorRole: string;
    supplierId?: string;
    isSuperAdmin?: boolean;
    userMessageRaw: string;
    aiResponse: ExtendedCopilotChatResponse;
  }): Promise<void> {
    const resolvedOwnerUserId =
      params.ownerUserId !== undefined
        ? params.ownerUserId
        : params.guestSessionId
          ? null
          : params.userId;
    const existing = await this.getSessionRowById(params.sessionId);
    if (existing) {
      this.assertSessionOwnership(existing, {
        channel: params.channel,
        userId: resolvedOwnerUserId,
        guestSessionId: params.guestSessionId ?? null,
        supplierId: params.supplierId ?? null,
        isSuperAdmin: params.isSuperAdmin,
        requireOwner: true,
      });
    }
    try {
      if (!existing) {
        await this.createSession({
          id: params.sessionId,
          channel: params.channel,
          userId: resolvedOwnerUserId,
          guestSessionId: params.guestSessionId ?? null,
          actorRole: params.actorRole,
          supplierId: params.supplierId ?? null,
          title: buildSmartTitle(maskPiiWithReport(params.userMessageRaw).maskedText),
        });
      }

      const db = await this.getDb();
      const ragStatus: ChatRagStatus =
        params.aiResponse.ragStatus === 'HIT'
          ? ChatRagStatus.HIT
          : params.aiResponse.ragStatus === 'MISS'
            ? ChatRagStatus.MISS
            : ChatRagStatus.SKIPPED;

      await db.transaction(async (tx) => {
        const userMsg = await this.appendMessageTx(tx, {
          sessionId: params.sessionId,
          senderType: ChatSenderType.USER,
          senderId: params.userId,
          rawContent: params.userMessageRaw,
          traceId: params.aiResponse.traceId,
          securityFlags: params.aiResponse.securityFlags
            ? (params.aiResponse.securityFlags as unknown as Record<string, unknown>)
            : {},
        });
        const aiMsg = await this.appendMessageTx(tx, {
          sessionId: params.sessionId,
          senderType: ChatSenderType.AI_ASSISTANT,
          senderId: params.aiResponse.modelUsed,
          rawContent: params.aiResponse.reply,
          intentDetected: params.aiResponse.detectedIntent ?? null,
          confidenceScore: params.aiResponse.confidenceScore ?? 0.85,
          ragCitations: (params.aiResponse.citations ?? []).map((c) => ({
            sourceId: c.sourceId,
            title: c.title,
            snippet: c.snippet,
            score: c.score,
          })),
          ragStatus,
          productCards: (params.aiResponse.recommendedProducts ??
            []) as unknown as Record<string, unknown>[],
          actionCards: (params.aiResponse.actionCards ??
            []) as unknown as Record<string, unknown>[],
          chartPayload: params.aiResponse.chartPayload ?? null,
          groundingStatus: params.aiResponse.groundingStatus ?? null,
          modelName: params.aiResponse.modelUsed,
          latencyMs: params.aiResponse.latencyMs,
          promptTokens: params.aiResponse.promptEvalCount,
          completionTokens: params.aiResponse.evalCount,
          securityFlags: params.aiResponse.securityFlags
            ? (params.aiResponse.securityFlags as unknown as Record<string, unknown>)
            : {},
          traceId: params.aiResponse.traceId,
        });

        for (const t of params.aiResponse.toolTraces ?? []) {
          const isHitl = t.mode === 'MUTATING_DRAFT' || HITL_TOOL_NAMES.has(t.toolName);
          await tx.query(
            `INSERT INTO chat_tool_traces (
               id, session_id, message_id, trace_id, tool_name,
               args_redacted_jsonb, result_summary_jsonb, status, latency_ms,
               hitl_required, hitl_status, created_at
             )
             VALUES ($1, $2, $3, $4, $5, '{}'::jsonb, $6::jsonb, $7, $8, $9, $10, NOW())`,
            [
              `tr_${randomUUID()}`,
              params.sessionId,
              aiMsg.id,
              params.aiResponse.traceId,
              t.toolName,
              JSON.stringify({ authorized: t.authorized, errorCode: t.errorCode }),
              !t.authorized
                ? ChatToolTraceStatus.DENIED_RBAC
                : ChatToolTraceStatus.SUCCESS,
              Math.max(0, Math.round(t.latencyMs ?? 0)),
              isHitl,
              isHitl && t.authorized ? ChatHitlStatus.PENDING : ChatHitlStatus.NONE,
            ],
          );
        }

        const legacyConfidence =
          typeof params.aiResponse.confidenceScore === 'number' &&
          Number.isFinite(params.aiResponse.confidenceScore)
            ? Number(Math.max(0, Math.min(1, params.aiResponse.confidenceScore)).toFixed(3))
            : 0.85;
        await tx.query(
          `UPDATE chat_sessions
           SET primary_intent = COALESCE($2, primary_intent),
               model_name = COALESCE($3, model_name),
               last_ai_confidence = $4,
               rag_hit_count = rag_hit_count + $5,
               rag_miss_count = rag_miss_count + $6,
               updated_at = NOW()
           WHERE id = $1`,
          [
            params.sessionId,
            params.aiResponse.detectedIntent ?? null,
            params.aiResponse.modelUsed ?? null,
            legacyConfidence,
            ragStatus === ChatRagStatus.HIT ? 1 : 0,
            ragStatus === ChatRagStatus.MISS ? 1 : 0,
          ],
        );
        void userMsg;
      });
    } catch (err) {
      this.logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'Failed to mirror legacy chat turn to Stage 9A chat_sessions tables',
      );
    }
  }

  private async buildHandoverSummaryCard(params: {
    sessionRow: SessionDbRow;
    messages: readonly Pick<MessageDbRow, 'sender_type' | 'content_redacted' | 'security_flags_jsonb'>[];
    attachments: readonly ChatReceiptAttachment[];
    reasonText: string;
    orderCodeOverride?: string | null;
    orderStatus?: string | null;
    paymentStatus?: string | null;
    orderTotalVnd?: number | null;
    erpVerificationStatus?: ChatErpVerificationStatus | null;
    complaintCategory?: ChatComplaintCategory | null;
    erpContext?: NormalizedSilentErpContext | null;
    erpReceiptCrossCheck?: ErpReceiptCrossCheck | null;
    receiptVerificationOutcome?: ReceiptVerificationOutcome | null;
    customerExplanation?: string | null;
    clarificationTurnsUsed?: number | null;
    verifiedOrderContext?: VerifiedOrderProofContext | null;
    customerOrderProfile?: CustomerOrderProfile | null;
    legitimacyVerdict?: CustomerLegitimacyVerdict | null;
  }): Promise<ChatHandoverSummaryCard> {
    const userTexts = params.messages
      .filter((m) => m.sender_type === ChatSenderType.USER)
      .map((m) => String(m.content_redacted ?? '').trim())
      .filter(Boolean);

    const sessionDtoForVerified = this.toSessionDto(params.sessionRow);
    const verifiedOrderContext: VerifiedOrderProofContext | null =
      params.verifiedOrderContext ??
      sessionDtoForVerified.verifiedOrderContext ??
      [...params.attachments].reverse().find((a) => a.verifiedOrderContext)?.verifiedOrderContext ??
      null;
    const customerOrderProfile: CustomerOrderProfile | null =
      params.customerOrderProfile ??
      sessionDtoForVerified.customerOrderProfile ??
      null;
    const legitimacyVerdict: CustomerLegitimacyVerdict | null =
      params.legitimacyVerdict ??
      sessionDtoForVerified.legitimacyVerdict ??
      customerOrderProfile?.legitimacyVerdict ??
      null;

    const extractedFromMessages = (() => {
      for (let i = userTexts.length - 1; i >= 0; i -= 1) {
        const match = ORDER_CODE_EXTRACT_RE.exec(userTexts[i]);
        if (match?.[1]) return match[1].toUpperCase();
      }
      return null;
    })();
    const extractedFromAttachments =
      params.attachments.find((a) => a.orderCode)?.orderCode ??
      params.attachments.find((a) => a.ocrExtracted.detectedOrderCode)?.ocrExtracted.detectedOrderCode ??
      null;
    const orderCode =
      params.orderCodeOverride?.trim().toUpperCase() ||
      (verifiedOrderContext?.matched && verifiedOrderContext.orderCode
        ? verifiedOrderContext.orderCode.trim().toUpperCase()
        : null) ||
      params.erpContext?.orderCode ||
      params.sessionRow.attributed_order_code?.trim().toUpperCase() ||
      extractedFromAttachments ||
      extractedFromMessages ||
      null;

    const effectiveOrderStatus =
      params.orderStatus?.trim().toUpperCase() ||
      (verifiedOrderContext?.matched && verifiedOrderContext.orderStatus
        ? verifiedOrderContext.orderStatus.trim().toUpperCase()
        : null) ||
      params.erpContext?.orderStatus ||
      null;
    const effectivePaymentStatus =
      params.paymentStatus?.trim().toUpperCase() ||
      (verifiedOrderContext?.matched && verifiedOrderContext.paymentStatus
        ? verifiedOrderContext.paymentStatus.trim().toUpperCase()
        : null) ||
      params.erpContext?.paymentStatus ||
      null;
    const effectiveOrderTotalVnd =
      params.orderTotalVnd ??
      (verifiedOrderContext?.matched && verifiedOrderContext.grandTotalVnd !== null
        ? Math.round(verifiedOrderContext.grandTotalVnd)
        : null) ??
      params.erpContext?.orderTotalVnd ??
      toNullableNumber(params.sessionRow.order_total_vnd);

    let erpVerificationStatus: ChatErpVerificationStatus | null =
      params.erpVerificationStatus ?? params.erpContext?.erpVerificationStatus ?? null;
    if (
      isPaymentPaidStatus(effectivePaymentStatus) &&
      (isOrderCancelledStatus(effectiveOrderStatus) ||
        isOrderPendingPaymentStatus(effectiveOrderStatus))
    ) {
      erpVerificationStatus = ChatErpVerificationStatus.PAID_BUT_CANCELLED;
    } else if (
      !erpVerificationStatus &&
      isPaymentPaidStatus(effectivePaymentStatus) &&
      effectiveOrderStatus &&
      !isOrderCancelledStatus(effectiveOrderStatus) &&
      !isOrderPendingPaymentStatus(effectiveOrderStatus)
    ) {
      erpVerificationStatus = ChatErpVerificationStatus.MATCHED_OK;
    }

    const sensitiveCtx = detectSensitiveDisputeContext([...userTexts, params.reasonText]);
    const hasBankReceipt = params.attachments.some(
      (a) => a.attachmentType === ChatAttachmentType.BANK_RECEIPT,
    );
    const issueCategory =
      erpVerificationStatus === ChatErpVerificationStatus.PAID_BUT_CANCELLED
        ? ChatComplaintCategory.PAID_BUT_CANCELLED
        : params.complaintCategory ??
          (hasBankReceipt ? 'PAYMENT_RECEIPT_DISPUTE' : sensitiveCtx.issueCategory);

    const forensicsAlerts: string[] = [];
    let hasHighRiskForensics = false;
    for (const att of params.attachments) {
      if (att.forensicsVerdict === ReceiptForensicsVerdict.DUPLICATE_RECEIPT) {
        hasHighRiskForensics = true;
        forensicsAlerts.push(
          `Cảnh báo trùng lặp ${att.attachmentType === ChatAttachmentType.DAMAGE_PROOF ? 'ảnh bằng chứng' : 'biên lai'} (pHash Hamming=${att.phashHammingDistance ?? 0}${att.duplicateOfOrderCode ? ` · trùng với đơn ${att.duplicateOfOrderCode}` : att.duplicateOfAttachmentId ? ` · trùng tệp ${att.duplicateOfAttachmentId}` : ''}).`,
        );
      } else if (att.forensicsVerdict === ReceiptForensicsVerdict.AMOUNT_MISMATCH) {
        hasHighRiskForensics = true;
        const detectedStr =
          att.ocrExtracted.detectedAmountVnd != null
            ? `${new Intl.NumberFormat('vi-VN').format(att.ocrExtracted.detectedAmountVnd)}₫`
            : 'N/A';
        const expectedStr =
          att.expectedAmountVnd != null
            ? `${new Intl.NumberFormat('vi-VN').format(att.expectedAmountVnd)}₫`
            : 'N/A';
        forensicsAlerts.push(
          `Lệch số tiền biên lai: OCR đọc ${detectedStr} so với đơn hàng ${expectedStr} (chênh lệch ${att.amountDiscrepancyVnd ?? 0}₫).`,
        );
      } else if (att.forensicsVerdict === ReceiptForensicsVerdict.EXIF_SUSPICIOUS) {
        hasHighRiskForensics = true;
        forensicsAlerts.push(
          `Ảnh đính kèm có dấu hiệu chỉnh sửa EXIF/metadata (${att.exifFlags.join(', ') || 'EXIF_SUSPICIOUS'}).`,
        );
      } else if (att.forensicsVerdict === ReceiptForensicsVerdict.UNVERIFIED_OFFLINE) {
        forensicsAlerts.push(
          'OCR tạm ngoại tuyến — nhân viên CSKH cần đối chiếu thủ công ảnh biên lai đã che PII.',
        );
      }
    }

    const hasSecurityFlags = params.messages.some((m) => {
      const flags = parseJsonValue<Record<string, unknown>>(m.security_flags_jsonb, {});
      return Boolean(flags.blocked || flags.promptInjectionDetected);
    });

    const isPaidCancelled =
      erpVerificationStatus === ChatErpVerificationStatus.PAID_BUT_CANCELLED;
    const isHighValueOrder =
      effectiveOrderTotalVnd !== null &&
      effectiveOrderTotalVnd >= HIGH_VALUE_ORDER_THRESHOLD_VND;

    const riskLevel: 'LOW' | 'MEDIUM' | 'HIGH' =
      hasHighRiskForensics || hasSecurityFlags || isPaidCancelled || isHighValueOrder
        ? 'HIGH'
        : hasBankReceipt || sensitiveCtx.sensitive
          ? 'MEDIUM'
          : 'LOW';

    const isPendingPaymentOrder = isOrderPendingPaymentStatus(effectiveOrderStatus);
    const isCancelledOrLateRefundOrder = isOrderCancelledStatus(effectiveOrderStatus);

    let recommendedResolution: ChatRecommendedResolution | null = null;
    if (isPaidCancelled && isPendingPaymentOrder) {
      recommendedResolution = {
        actionType: ChatCompensationActionType.RESTORE_ORDER_AND_VOUCHER,
        label: 'Xác nhận đơn hàng sang CONFIRMED + Tặng Voucher 50.000₫ xin lỗi',
        reason:
          'Đối chiếu ERP xác nhận thanh toán thành công nhưng đơn hàng vẫn ở trạng thái chờ thanh toán/giữ chỗ.',
        orderCode,
        voucherAmountVnd: DEFAULT_COMPENSATION_VOUCHER_VND,
        minOrderVnd: DEFAULT_COMPENSATION_MIN_ORDER_VND,
        requiresStepUpMfa: false,
      };
    } else if (
      (isPaidCancelled && (isCancelledOrLateRefundOrder || !effectiveOrderStatus)) ||
      params.erpContext?.isLatePaymentNeedsRefund
    ) {
      recommendedResolution = {
        actionType: ChatCompensationActionType.REFUND_LATE_PAYMENT_AND_VOUCHER,
        label: 'Hoàn tiền thanh toán muộn + Tặng Voucher 50.000₫ xin lỗi',
        reason:
          'Đối chiếu ERP xác nhận thanh toán thành công nhưng đơn đã hủy / hết giữ hàng — cần hoàn tiền thanh toán muộn và cấp voucher xin lỗi.',
        orderCode,
        voucherAmountVnd: DEFAULT_COMPENSATION_VOUCHER_VND,
        minOrderVnd: DEFAULT_COMPENSATION_MIN_ORDER_VND,
        requiresStepUpMfa: (effectiveOrderTotalVnd ?? 0) > 2_000_000,
      };
    } else if (isPaidCancelled) {
      recommendedResolution = {
        actionType: ChatCompensationActionType.VOUCHER_ONLY,
        label: 'Tặng Voucher 50.000₫ xin lỗi',
        reason:
          'Đối chiếu ERP xác nhận thanh toán đã đồng bộ — cấp voucher xin lỗi khách hàng nếu cần.',
        orderCode,
        voucherAmountVnd: DEFAULT_COMPENSATION_VOUCHER_VND,
        minOrderVnd: DEFAULT_COMPENSATION_MIN_ORDER_VND,
        requiresStepUpMfa: false,
      };
    } else if (hasHighRiskForensics) {
      recommendedResolution = {
        actionType: ChatCompensationActionType.MANUAL_REVIEW,
        label: 'Đối soát thủ công với Kế toán',
        reason: 'Phát hiện cảnh báo kiểm định chứng từ (trùng pHash / lệch tiền / EXIF) — cần kiểm tra thủ công.',
        orderCode,
        voucherAmountVnd: 0,
        minOrderVnd: 0,
        requiresStepUpMfa: false,
      };
    }

    const keyFacts: string[] = [];
    if (orderCode) {
      keyFacts.push(`Mã đơn liên quan: ${orderCode}`);
    }
    if (effectiveOrderTotalVnd !== null) {
      keyFacts.push(
        `Giá trị đơn hàng: ${new Intl.NumberFormat('vi-VN').format(effectiveOrderTotalVnd)}₫`,
      );
    }
    if (isPaidCancelled) {
      keyFacts.push(
        `Đối chiếu ERP: Thanh toán ${effectivePaymentStatus ?? 'PAID'} · Đơn ${effectiveOrderStatus ?? 'CANCELLED'} (XÁC NHẬN SỰ CỐ TỰ ĐỘNG)`,
      );
    }
    if (params.attachments.length > 0) {
      keyFacts.push(`Số tệp đính kèm đã kiểm định: ${params.attachments.length}`);
    }
    const latestBankAttachment =
      [...params.attachments]
        .reverse()
        .find((a) => a.attachmentType === ChatAttachmentType.BANK_RECEIPT) ?? null;
    const latestCrossCheck =
      params.erpReceiptCrossCheck ??
      latestBankAttachment?.erpReceiptCrossCheck ??
      [...params.attachments]
        .reverse()
        .find((a) => a.erpReceiptCrossCheck)?.erpReceiptCrossCheck ??
      this.toSessionDto(params.sessionRow).erpReceiptCrossCheck ??
      null;
    const sessionDtoForSummary = this.toSessionDto(params.sessionRow);
    const effectiveOutcome =
      params.receiptVerificationOutcome ??
      sessionDtoForSummary.receiptVerificationOutcome ??
      null;
    const effectiveClarificationTurns =
      params.clarificationTurnsUsed ??
      sessionDtoForSummary.evidenceClarificationTurns ??
      0;
    const effectiveAbuseLevel =
      sessionDtoForSummary.abuseRestrictionLevel ?? AbuseRestrictionLevel.NONE;
    const effectiveCooldownUntil = sessionDtoForSummary.abuseCooldownUntil ?? null;
    const effectiveCustomerExplanation =
      params.customerExplanation?.trim() ||
      sessionDtoForSummary.receiptVerificationSummary?.customerExplanation ||
      null;

    const receiptVerificationSummary = buildReceiptVerificationSummary({
      outcome: effectiveOutcome,
      latestVerdict: latestBankAttachment?.forensicsVerdict ?? null,
      crossCheck: latestCrossCheck,
      extraction: latestBankAttachment?.receiptExtraction ?? null,
      ocr: latestBankAttachment?.ocrExtracted ?? null,
      fallbackOrderCode: orderCode,
      fallbackExpectedAmountVnd:
        latestBankAttachment?.expectedAmountVnd ?? effectiveOrderTotalVnd,
      fallbackDiscrepancyVnd: latestBankAttachment?.amountDiscrepancyVnd ?? null,
      clarificationTurnsUsed: effectiveClarificationTurns,
      maxClarificationTurns: this.getMaxReceiptClarificationTurns(),
      abuseRestrictionLevel: effectiveAbuseLevel,
      cooldownUntil: effectiveCooldownUntil,
      customerExplanation: effectiveCustomerExplanation,
    });

    if (verifiedOrderContext?.matched && verifiedOrderContext.orderCode) {
      keyFacts.push(
        `Chứng từ khớp đơn #${verifiedOrderContext.orderCode}: ${verifiedOrderContext.returnPolicy.eligible ? 'ĐỦ ĐIỀU KIỆN ĐỔI TRẢ' : `KHÔNG ĐỦ ĐIỀU KIỆN (${verifiedOrderContext.returnPolicy.reasonCode})`} · ${verifiedOrderContext.returnPolicy.summaryVi}`,
      );
    }
    if (customerOrderProfile) {
      keyFacts.push(
        `Hồ sơ đơn hàng tài khoản (${customerOrderProfile.identityState}): tổng ${customerOrderProfile.totalOrders} đơn (đã giao: ${customerOrderProfile.deliveredOrdersCount}, đủ hạn đổi trả: ${customerOrderProfile.returnEligibleOrdersCount}) · Phân loại: ${legitimacyVerdict ?? customerOrderProfile.legitimacyVerdict}`,
      );
    }
    if (receiptVerificationSummary?.summaryTextVi) {
      keyFacts.push(receiptVerificationSummary.summaryTextVi);
    }
    if (receiptVerificationSummary?.customerExplanation) {
      keyFacts.push(
        `Giải trình khách hàng: ${receiptVerificationSummary.customerExplanation}`,
      );
    }
    if (latestCrossCheck) {
      const amountSummary =
        latestCrossCheck.extractedAmountVnd != null
          ? ` · Biên lai: ${new Intl.NumberFormat('vi-VN').format(latestCrossCheck.extractedAmountVnd)}₫`
          : '';
      const orderStatusSummary = latestCrossCheck.orderStatus
        ? ` · Đơn: ${latestCrossCheck.orderStatus}`
        : '';
      keyFacts.push(
        `Đối soát biên lai ERP: ${latestCrossCheck.matchStatus}${latestCrossCheck.matchedOrderCode ? ` (${latestCrossCheck.matchedOrderCode})` : ''}${amountSummary}${orderStatusSummary}`,
      );
    }
    for (const snippet of userTexts.slice(-3)) {
      keyFacts.push(snippet.length > 160 ? `${snippet.slice(0, 157)}…` : snippet);
    }

    const ragQuery = [
      params.reasonText,
      ...userTexts.slice(-2),
      hasBankReceipt || isPaidCancelled ? 'thanh toán VietQR đối soát hoàn tiền RMA' : '',
    ]
      .filter(Boolean)
      .join(' ')
      .slice(0, 320);

    let suggestedPolicies: ChatHandoverSuggestedPolicy[] = [];
    try {
      const ragRes = await this.ragService.retrieveStorefront(
        ragQuery || 'chính sách đổi trả hoàn tiền thanh toán VietQR',
        3,
      );
      suggestedPolicies = (ragRes.citations ?? []).slice(0, 3).map((c) => ({
        docId: c.sourceId.replace(/::chunk_\d+$/, ''),
        title: c.title,
        excerpt: c.snippet.length > 260 ? `${c.snippet.slice(0, 257)}…` : c.snippet,
        score: Number(Number(c.score ?? 0).toFixed(4)),
      }));
    } catch {
      suggestedPolicies = [];
    }

    const topPolicyTitle = suggestedPolicies[0]?.title;
    const draftAgentReply = isPaidCancelled
      ? isPendingPaymentOrder
        ? `Chào quý khách, chuyên viên CSKH TryVibe Fashion Store đã tiếp nhận hồ sơ sự cố đã được hệ thống xác nhận tự động cho đơn ${orderCode ?? ''}. Em xin phép xác nhận ngay đơn hàng sang trạng thái CONFIRMED và gửi tặng quý khách Voucher đền bù 50.000₫ thay lời xin lỗi vì sự bất tiện ạ.`
        : `Chào quý khách, chuyên viên CSKH TryVibe Fashion Store đã tiếp nhận hồ sơ sự cố đã được hệ thống xác nhận tự động cho đơn ${orderCode ?? ''}. Do đơn đã hết thời gian giữ hàng và chuyển hủy, em xin phép thực hiện hoàn tiền thanh toán muộn ngay lập tức và gửi tặng quý khách Voucher đền bù 50.000₫ thay lời xin lỗi ạ.`
      : hasHighRiskForensics
        ? `Chào quý khách, chuyên viên CSKH TryVibe Fashion Store đã tiếp nhận phiên hỗ trợ${orderCode ? ` cho đơn ${orderCode}` : ''}. Hệ thống đang kiểm tra đối soát thủ công chứng từ thanh toán với bộ phận Kế toán${topPolicyTitle ? ` theo "${topPolicyTitle}"` : ''} và sẽ phản hồi kết quả chính xác trong ít phút tới.`
        : `Chào quý khách, chuyên viên CSKH TryVibe Fashion Store đã tiếp nhận phiên trò chuyện${orderCode ? ` liên quan tới đơn ${orderCode}` : ''}.${topPolicyTitle ? ` Dựa trên "${topPolicyTitle}",` : ''} em xin phép kiểm tra thông tin chi tiết và hỗ trợ quý khách ngay ạ.`;

    const existingHandoverJsonForPreserve = params.sessionRow.handover_summary_jsonb
      ? parseJsonValue<Record<string, unknown> | null>(
          params.sessionRow.handover_summary_jsonb,
          null,
        )
      : null;
    const parsedPreservedSizeExchange =
      existingHandoverJsonForPreserve &&
      typeof existingHandoverJsonForPreserve === 'object' &&
      existingHandoverJsonForPreserve.sizeExchangeContext !== null &&
      existingHandoverJsonForPreserve.sizeExchangeContext !== undefined
        ? SizeExchangeSessionContextSchema.safeParse(
            existingHandoverJsonForPreserve.sizeExchangeContext,
          )
        : null;
    const preservedSizeExchangeContext: SizeExchangeSessionContext | null =
      parsedPreservedSizeExchange?.success ? parsedPreservedSizeExchange.data : null;

    return {
      orderCode: orderCode ?? preservedSizeExchangeContext?.orderCode ?? null,
      orderStatus: effectiveOrderStatus,
      paymentStatus: effectivePaymentStatus,
      issueCategory,
      riskLevel,
      keyFacts,
      forensicsAlerts,
      suggestedPolicies,
      draftAgentReply,
      erpVerificationStatus,
      piiProtected: true,
      recommendedResolution,
      orderTotalVnd: effectiveOrderTotalVnd,
      receiptVerificationSummary,
      verifiedOrderContext,
      customerOrderProfile,
      legitimacyVerdict,
      sizeExchangeContext: preservedSizeExchangeContext,
      generatedAt: new Date().toISOString(),
    };
  }

  private async transitionToEscalated(
    sessionId: string,
    params: {
      eventType: ChatHandoverEventType;
      actorId?: string | null;
      actorRole?: string | null;
      reason?: string | null;
      triggerConfidence?: number | null;
      customerPreview?: string | null;
      correlationId?: string;
      lockOneWay?: boolean;
      lockReason?: string | null;
      handoverIntentTrigger?: SmartHandoverTrigger | null;
      verifiedOrderContext?: VerifiedOrderProofContext | null;
      customerOrderProfile?: CustomerOrderProfile | null;
      legitimacyVerdict?: CustomerLegitimacyVerdict | null;
      orderCode?: string | null;
      orderStatus?: string | null;
      paymentStatus?: string | null;
      orderTotalVnd?: number | null;
      erpVerificationStatus?: ChatErpVerificationStatus | null;
      complaintCategory?: ChatComplaintCategory | null;
      erpContext?: NormalizedSilentErpContext | null;
      erpReceiptCrossCheck?: ErpReceiptCrossCheck | null;
      receiptVerificationOutcome?: ReceiptVerificationOutcome | null;
      customerExplanation?: string | null;
      clarificationTurnsUsed?: number | null;
      priorityOverride?: {
        priorityTier: ChatPriorityTier;
        priorityScore: number;
        slaMinutes: number;
      } | null;
      autoDispatchReason?: ChatAutoDispatchReason | null;
      rmaCode?: string | null;
      productName?: string | null;
      fromSize?: string | null;
      targetSize?: string | null;
      summaryVi?: string | null;
      systemMessageContent?: string | null;
      systemMessageSenderType?: ChatSenderType;
      fromStatusOverride?: ChatSessionStatus;
    },
  ): Promise<{
    session: ChatSessionDTO;
    handoverEvent: ChatHandoverEventDTO;
    systemMessage: ChatMessageDTO;
    whisperMessage: ChatMessageDTO | null;
    handoverSummary: ChatHandoverSummaryCard;
    realtimeBroadcasted: boolean;
  }> {
    const existing = await this.getSessionRowById(sessionId);
    if (!existing) {
      throw new ChatSessionError(
        404,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy phiên trò chuyện "${sessionId}".`,
      );
    }
    const fromStatus =
      params.fromStatusOverride ?? (String(existing.status) as ChatSessionStatus);
    const reasonText =
      params.reason?.trim() || 'Khách hàng yêu cầu kết nối nhân viên tư vấn trực tiếp.';

    const db = await this.getDb();
    const sessionCrypto = this.resolveSessionCryptoContext(existing);
    const [msgsRes, attachRes] = await Promise.all([
      db.query<
        Pick<
          MessageDbRow,
          | 'id'
          | 'session_id'
          | 'sender_type'
          | 'visibility'
          | 'content_redacted'
          | 'content_enc'
          | 'encryption_version'
          | 'security_flags_jsonb'
        >
      >(
        `SELECT id, session_id, sender_type, visibility,
                content_redacted, content_enc, encryption_version, security_flags_jsonb
         FROM chat_messages
         WHERE session_id = $1
           AND COALESCE(visibility, 'PUBLIC') = 'PUBLIC'
         ORDER BY seq_no ASC`,
        [sessionId],
      ),
      db.query<ReceiptAttachmentDbRow>(
        `SELECT a.*, dup.order_code AS duplicate_of_order_code
         FROM chat_receipt_attachments a
         LEFT JOIN chat_receipt_attachments dup ON dup.id = a.duplicate_of_attachment_id
         WHERE a.session_id = $1
         ORDER BY a.created_at ASC`,
        [sessionId],
      ),
    ]);
    const decryptedMessages = msgsRes.rows.map((m) => ({
      ...m,
      content_redacted: this.decryptMessageContentOnRam(m, sessionCrypto),
    }));
    const attachments = attachRes.rows.map(mapAttachmentRow);
    const userTexts = decryptedMessages
      .filter((m) => m.sender_type === ChatSenderType.USER)
      .map((m) => String(m.content_redacted ?? ''));
    const sensitiveCtx = detectSensitiveDisputeContext([...userTexts, reasonText]);
    const hasBankReceipt = attachments.some(
      (a) =>
        a.attachmentType === ChatAttachmentType.BANK_RECEIPT ||
        a.imageCategory === ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF,
    );
    const hasDamageProof = attachments.some(
      (a) =>
        a.attachmentType === ChatAttachmentType.DAMAGE_PROOF ||
        a.imageCategory === ChatImageProofCategory.GARMENT_PHOTO,
    );
    const hasSecurityFlags = msgsRes.rows.some((m) => {
      const flags = parseJsonValue<Record<string, unknown>>(m.security_flags_jsonb, {});
      return Boolean(flags.blocked || flags.promptInjectionDetected);
    });
    const effectiveOrderTotalVnd =
      params.orderTotalVnd ??
      params.erpContext?.orderTotalVnd ??
      toNullableNumber(existing.order_total_vnd);
    const effectiveComplaintCategory =
      params.complaintCategory ??
      params.erpContext?.complaintCategory ??
      (existing.complaint_category
        ? (String(existing.complaint_category) as ChatComplaintCategory)
        : null);
    const effectiveErpVerificationStatus =
      params.erpVerificationStatus ??
      params.erpContext?.erpVerificationStatus ??
      (isPaymentPaidStatus(params.paymentStatus ?? params.erpContext?.paymentStatus) &&
      isOrderCancelledStatus(params.orderStatus ?? params.erpContext?.orderStatus)
        ? ChatErpVerificationStatus.PAID_BUT_CANCELLED
        : null);

    // Smart Handover Waiting State (`ESCALATED_TO_HUMAN`):
    // NEVER hard-mute AI or lock 1-way while waiting in queue!
    // Hard AI mute (`ai_muted = TRUE`) ONLY activates once an agent takes over (`AGENT_HANDLING`).
    const effectiveHandoverTrigger: SmartHandoverTrigger =
      params.handoverIntentTrigger ??
      (params.eventType === ChatHandoverEventType.USER_REQUESTED
        ? SmartHandoverTrigger.CUSTOMER_EXPLICIT_REQUEST
        : SmartHandoverTrigger.REPEATED_EXCEPTION_DISPUTE);

    const priority = params.priorityOverride
      ? {
          priorityTier: params.priorityOverride.priorityTier,
          priorityScore: params.priorityOverride.priorityScore,
          slaMinutes: params.priorityOverride.slaMinutes,
          slaDueAt: new Date(
            Date.now() + params.priorityOverride.slaMinutes * 60_000,
          ).toISOString(),
        }
      : computeEscalationPriority({
          eventType: params.eventType,
          erpVerificationStatus: effectiveErpVerificationStatus,
          forensicsVerdicts: attachments.map((a) => a.forensicsVerdict),
          orderTotalVnd: effectiveOrderTotalVnd,
          hasBankReceipt,
          hasDamageProof,
          hasSecurityFlags,
          isSensitiveDispute: sensitiveCtx.sensitive,
          complaintCategory: effectiveComplaintCategory,
        });

    const handoverSummary = await this.buildHandoverSummaryCard({
      sessionRow: existing,
      messages: decryptedMessages,
      attachments,
      reasonText,
      orderCodeOverride: params.orderCode ?? null,
      orderStatus: params.orderStatus ?? null,
      paymentStatus: params.paymentStatus ?? null,
      orderTotalVnd: effectiveOrderTotalVnd,
      erpVerificationStatus: effectiveErpVerificationStatus,
      complaintCategory: effectiveComplaintCategory,
      erpContext: params.erpContext ?? null,
      erpReceiptCrossCheck: params.erpReceiptCrossCheck ?? null,
      receiptVerificationOutcome: params.receiptVerificationOutcome ?? null,
      customerExplanation: params.customerExplanation ?? null,
      clarificationTurnsUsed: params.clarificationTurnsUsed ?? null,
      verifiedOrderContext: params.verifiedOrderContext ?? null,
      customerOrderProfile: params.customerOrderProfile ?? null,
      legitimacyVerdict: params.legitimacyVerdict ?? null,
    });

    const sessionChannel = String(existing.channel) as ChatChannel;
    const effectiveDispatchReason: ChatAutoDispatchReason =
      params.autoDispatchReason ??
      (params.rmaCode
        ? ChatAutoDispatchReason.SIZE_EXCHANGE_RMA_CREATED
        : params.eventType === ChatHandoverEventType.USER_REQUESTED &&
            effectiveHandoverTrigger === SmartHandoverTrigger.CUSTOMER_EXPLICIT_REQUEST
          ? ChatAutoDispatchReason.CUSTOMER_REQUESTED_HUMAN
          : ChatAutoDispatchReason.AI_TRIAGE_COMPLETED);
    const enrichedHandoverJson: Record<string, unknown> = {
      ...(handoverSummary as unknown as Record<string, unknown>),
    };
    if (params.rmaCode || params.fromSize || params.targetSize) {
      const prevSzCtx =
        handoverSummary.sizeExchangeContext &&
        typeof handoverSummary.sizeExchangeContext === 'object'
          ? { ...handoverSummary.sizeExchangeContext }
          : null;
      if (prevSzCtx) {
        if (params.rmaCode) prevSzCtx.rmaCode = params.rmaCode.trim().toUpperCase();
        if (params.fromSize) prevSzCtx.currentSize = params.fromSize.trim().toUpperCase();
        if (params.targetSize) prevSzCtx.targetSize = params.targetSize.trim().toUpperCase();
        enrichedHandoverJson.sizeExchangeContext = prevSzCtx;
      }
    }

    const assignedIso = this.workloadTracker.nextMonotonicAssignedIso();
    const effectiveOrderCodeClean =
      (params.orderCode?.trim() || handoverSummary.orderCode?.trim() || '')
        .replace(/^#/, '')
        .toUpperCase() || null;
    const returnEligibilityHintVi =
      handoverSummary.verifiedOrderContext?.returnPolicy?.summaryVi ??
      (handoverSummary.sizeExchangeContext?.remainingReturnDays != null
        ? `Còn ${handoverSummary.sizeExchangeContext.remainingReturnDays} ngày trong hạn đổi size`
        : null);

    const {
      handoverEvent,
      systemMessage,
      whisperMessage,
      autoAssignedAgent,
      directPushedToAgentHandling,
    } = await db.transaction(async (tx) => {
      const lockedRes = await tx.query<
        Pick<SessionDbRow, 'id' | 'status' | 'assigned_agent_id' | 'assigned_agent_name'>
      >(
        `SELECT id, status, assigned_agent_id, assigned_agent_name
         FROM chat_sessions
         WHERE id = $1
         FOR UPDATE`,
        [sessionId],
      );
      const lockedRow = lockedRes.rows[0] ?? existing;

      // Step 1 (Sticky Agent): if already assigned to an eligible online agent (or already AGENT_HANDLING by them), keep them!
      let selectedAgent: ChatAgentWorkloadDto | null = null;
      if (lockedRow.assigned_agent_id) {
        const stickyCandidates = await executeListEligibleOnlineStaff(this.getWorkloadDeps(), sessionChannel, tx, {
          allowAtCapAgentId:
            String(lockedRow.status) === ChatSessionStatus.AGENT_HANDLING
              ? String(lockedRow.assigned_agent_id)
              : undefined,
        });
        selectedAgent =
          stickyCandidates.find((c) => c.agentId === String(lockedRow.assigned_agent_id)) ??
          null;
      }
      // Step 2 (Least-Active Online Selection): otherwise pick lowest-WIP online staff < max_concurrent_sessions
      if (!selectedAgent) {
        selectedAgent = await this.selectLeastLoadedAgent(sessionChannel, tx);
      }

      if (selectedAgent) {
        // Step 3A — Zero-Click Direct Push straight to AGENT_HANDLING (`ai_muted = TRUE`)
        const directLockReason =
          params.lockReason?.trim() ||
          `Tự động phân công chuyên viên trực tuyến (${selectedAgent.agentName}) — khóa AI 1 chiều.`;
        await tx.query(
          `UPDATE chat_sessions
           SET status = 'AGENT_HANDLING',
               ai_muted = TRUE,
               escalation_reason = $2,
               handover_locked_one_way = TRUE,
               handover_lock_reason = COALESCE($3, handover_lock_reason),
               handover_intent_trigger = $4,
               customer_can_resume_ai = FALSE,
               handover_summary_jsonb = $5::jsonb,
               attributed_order_code = COALESCE($6, attributed_order_code),
               priority_tier = CASE
                 WHEN COALESCE(priority_score, 10) >= $8 AND priority_tier = 'CRITICAL' THEN 'CRITICAL'
                 WHEN COALESCE(priority_score, 10) > $8 THEN priority_tier
                 ELSE $7
               END,
               priority_score = GREATEST(COALESCE(priority_score, 10), $8),
               sla_due_at = CASE
                 WHEN sla_due_at IS NULL THEN $9::timestamptz
                 ELSE LEAST(sla_due_at, $9::timestamptz)
               END,
               escalated_at = COALESCE(escalated_at, NOW()),
               order_total_vnd = COALESCE($10, order_total_vnd),
               complaint_category = COALESCE($11, complaint_category),
               assigned_agent_id = $12,
               assigned_agent_name = $13,
               auto_assigned_by_round_robin = TRUE,
               dispatch_mode = $15,
               auto_assigned_at = $16::timestamptz,
               receipt_verification_outcome = COALESCE($14, receipt_verification_outcome),
               resolved_at = NULL,
               closed_at = NULL,
               resolved_by_user_id = NULL,
               resolved_by_role = NULL,
               unread_staff_count = GREATEST(COALESCE(unread_staff_count, 0), 1),
               awaiting_staff_reply = TRUE,
               last_customer_message_at = NOW(),
               updated_at = NOW()
           WHERE id = $1`,
          [
            sessionId,
            reasonText,
            directLockReason,
            effectiveHandoverTrigger,
            JSON.stringify(enrichedHandoverJson),
            effectiveOrderCodeClean,
            priority.priorityTier,
            priority.priorityScore,
            priority.slaDueAt,
            effectiveOrderTotalVnd,
            effectiveComplaintCategory,
            selectedAgent.agentId,
            selectedAgent.agentName,
            params.receiptVerificationOutcome ?? null,
            ChatSessionDispatchMode.AUTO_ASSIGNED,
            assignedIso,
          ],
        );

        await tx.query(
          `UPDATE chat_staff_presence
           SET last_assigned_at = $2::timestamptz,
               updated_at = $2::timestamptz
           WHERE staff_user_id = $1`,
          [selectedAgent.agentId, assignedIso],
        );

        const blindIndexTokens = [effectiveOrderCodeClean, params.rmaCode?.trim()]
          .filter(Boolean)
          .join(' ');
        if (blindIndexTokens) {
          await this.appendSessionBlindHashesTx(tx, sessionId, blindIndexTokens);
        }

        let primaryEvRow: HandoverEventDbRow | null = null;
        if (params.eventType !== ChatHandoverEventType.AUTO_ASSIGNED_DIRECT_PUSH) {
          const trigRes = await tx.query<HandoverEventDbRow>(
            `INSERT INTO chat_handover_events (
               id, session_id, event_type, from_status, to_status,
               actor_id, actor_role, reason, trigger_confidence, created_at
             )
             VALUES ($1, $2, $3, $4, 'AGENT_HANDLING', $5, $6, $7, $8, NOW())
             RETURNING *`,
            [
              `hev_${randomUUID()}`,
              sessionId,
              params.eventType,
              fromStatus,
              params.actorId ?? null,
              params.actorRole ?? null,
              reasonText,
              params.triggerConfidence ?? null,
            ],
          );
          primaryEvRow = trigRes.rows[0] ?? null;
        }

        const pushEvRes = await tx.query<HandoverEventDbRow>(
          `INSERT INTO chat_handover_events (
             id, session_id, event_type, from_status, to_status,
             actor_id, actor_role, reason, trigger_confidence, created_at
           )
           VALUES ($1, $2, $3, $4, 'AGENT_HANDLING', $5, $6, $7, $8, NOW())
           RETURNING *`,
          [
            `hev_${randomUUID()}`,
            sessionId,
            ChatHandoverEventType.AUTO_ASSIGNED_DIRECT_PUSH,
            fromStatus,
            selectedAgent.agentId,
            selectedAgent.role ?? Role.ORDER_STAFF,
            `Tự động phân công trực tiếp (Zero-Click Direct Push) tới chuyên viên ${selectedAgent.agentName} (WIP ${Math.min(selectedAgent.wipCap, selectedAgent.activeWipCount + 1)}/${selectedAgent.wipCap}).`,
            params.triggerConfidence ?? null,
          ],
        );

        const dossier = buildAutoDispatchWhisperDossier({
          reason: effectiveDispatchReason,
          assignedAgentName: selectedAgent.agentName,
          orderCode: effectiveOrderCodeClean,
          returnEligibilityTextVi: returnEligibilityHintVi,
          rmaCode: params.rmaCode ?? handoverSummary.sizeExchangeContext?.rmaCode ?? null,
          productName:
            params.productName ??
            handoverSummary.sizeExchangeContext?.productName ??
            null,
          fromSize:
            params.fromSize ??
            handoverSummary.sizeExchangeContext?.currentSize ??
            null,
          targetSize:
            params.targetSize ??
            handoverSummary.sizeExchangeContext?.targetSize ??
            null,
          summaryVi: params.summaryVi ?? null,
          fallbackReasonText: reasonText,
          generatedAtIso: assignedIso,
        });

        const whisperMsg = await this.appendMessageTx(tx, {
          sessionId,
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

        const defaultDirectPushNoticeVi = params.rmaCode
          ? `Đã tạo thành công phiếu đổi size **#${params.rmaCode.trim().replace(/^#/, '').toUpperCase()}**${effectiveOrderCodeClean ? ` cho đơn **#${effectiveOrderCodeClean}**` : ''}${params.fromSize && params.targetSize ? ` (Size ${params.fromSize.trim().toUpperCase()} → Size ${params.targetSize.trim().toUpperCase()})` : ''}. Hệ thống đã tự động kết nối chuyên viên CSKH **${selectedAgent.agentName}** của TryVibe Fashion Store để duyệt phiếu và sắp xếp lịch thu hồi - giao đổi cho Quý khách (Quý khách vui lòng giữ nguyên tem mác và chưa qua giặt ủi giúp shop nhé ạ).`
          : `Phiên trò chuyện đã được kết nối trực tiếp tới chuyên viên CSKH **${selectedAgent.agentName}** của TryVibe Fashion Store để hỗ trợ Quý khách ngay.`;

        const sysMsg = await this.appendMessageTx(tx, {
          sessionId,
          senderType: params.systemMessageSenderType ?? ChatSenderType.SYSTEM,
          senderId: params.actorId ?? selectedAgent.agentId,
          rawContent: params.systemMessageContent?.trim() || defaultDirectPushNoticeVi,
          encryptRawContent: false,
        });

        return {
          handoverEvent: mapHandoverRow(primaryEvRow ?? pushEvRes.rows[0]),
          systemMessage: sysMsg,
          whisperMessage: {
            ...whisperMsg,
            senderName: 'TryVibe AI',
          },
          autoAssignedAgent: selectedAgent,
          directPushedToAgentHandling: true,
        };
      }

      // Step 3B — 0 Staff Online or All at WIP Cap -> Queue in ESCALATED_TO_HUMAN
      await tx.query(
        `UPDATE chat_sessions
         SET status = 'ESCALATED_TO_HUMAN',
             ai_muted = FALSE,
             escalation_reason = $2,
             handover_locked_one_way = FALSE,
             handover_lock_reason = COALESCE($3, handover_lock_reason),
             handover_intent_trigger = $4,
             customer_can_resume_ai = TRUE,
             handover_summary_jsonb = $5::jsonb,
             attributed_order_code = COALESCE($6, attributed_order_code),
             priority_tier = CASE
               WHEN COALESCE(priority_score, 10) >= $8 AND priority_tier = 'CRITICAL' THEN 'CRITICAL'
               WHEN COALESCE(priority_score, 10) > $8 THEN priority_tier
               ELSE $7
             END,
             priority_score = GREATEST(COALESCE(priority_score, 10), $8),
             sla_due_at = CASE
               WHEN sla_due_at IS NULL THEN $9::timestamptz
               ELSE LEAST(sla_due_at, $9::timestamptz)
             END,
             escalated_at = COALESCE(escalated_at, NOW()),
             order_total_vnd = COALESCE($10, order_total_vnd),
             complaint_category = COALESCE($11, complaint_category),
             assigned_agent_id = NULL,
             assigned_agent_name = NULL,
             auto_assigned_by_round_robin = FALSE,
             dispatch_mode = NULL,
             auto_assigned_at = NULL,
             receipt_verification_outcome = COALESCE($12, receipt_verification_outcome),
             resolved_at = NULL,
             closed_at = NULL,
             resolved_by_user_id = NULL,
             resolved_by_role = NULL,
             unread_staff_count = GREATEST(COALESCE(unread_staff_count, 0), 1),
             awaiting_staff_reply = TRUE,
             last_customer_message_at = COALESCE(last_customer_message_at, NOW()),
             updated_at = NOW()
         WHERE id = $1`,
        [
          sessionId,
          reasonText,
          params.lockReason?.trim() || null,
          effectiveHandoverTrigger,
          JSON.stringify(enrichedHandoverJson),
          effectiveOrderCodeClean,
          priority.priorityTier,
          priority.priorityScore,
          priority.slaDueAt,
          effectiveOrderTotalVnd,
          effectiveComplaintCategory,
          params.receiptVerificationOutcome ?? null,
        ],
      );

      const blindIndexTokens = [effectiveOrderCodeClean, params.rmaCode?.trim()]
        .filter(Boolean)
        .join(' ');
      if (blindIndexTokens) {
        await this.appendSessionBlindHashesTx(tx, sessionId, blindIndexTokens);
      }

      const evRes = await tx.query<HandoverEventDbRow>(
        `INSERT INTO chat_handover_events (
           id, session_id, event_type, from_status, to_status,
           actor_id, actor_role, reason, trigger_confidence, created_at
         )
         VALUES ($1, $2, $3, $4, 'ESCALATED_TO_HUMAN', $5, $6, $7, $8, NOW())
         RETURNING *`,
        [
          `hev_${randomUUID()}`,
          sessionId,
          params.eventType,
          fromStatus,
          params.actorId ?? null,
          params.actorRole ?? null,
          reasonText,
          params.triggerConfidence ?? null,
        ],
      );

      const sysMsg = await this.appendMessageTx(tx, {
        sessionId,
        senderType: params.systemMessageSenderType ?? ChatSenderType.SYSTEM,
        senderId: params.actorId ?? 'system',
        rawContent:
          params.systemMessageContent?.trim() ||
          'Yêu cầu của Quý khách đã được chuyển tới hàng đợi chuyên viên CSKH TryVibe Fashion Store. Trong lúc chờ chuyên viên tiếp nhận, Quý khách vẫn có thể nhắn tiếp hoặc bấm "Quay lại hỏi TryVibe AI" bất cứ lúc nào ạ.',
        encryptRawContent: false,
      });

      return {
        handoverEvent: mapHandoverRow(evRes.rows[0]),
        systemMessage: sysMsg,
        whisperMessage: null,
        autoAssignedAgent: null,
        directPushedToAgentHandling: false,
      };
    });

    await this.cancelAllLifecycleTimers(sessionId);

    if (directPushedToAgentHandling && autoAssignedAgent) {
      await Promise.all([
        this.redisCache.setHandoverOneWayLock(
          sessionId,
          params.lockReason?.trim() ||
            `Tự động phân công chuyên viên trực tuyến (${autoAssignedAgent.agentName}) — khóa AI 1 chiều.`,
        ),
        this.redisCache.markAgentAssignedNow(autoAssignedAgent.agentId, assignedIso),
      ]);
      await this.syncAgentWipInRedis(autoAssignedAgent.agentId);
      if (
        existing.assigned_agent_id &&
        existing.assigned_agent_id !== autoAssignedAgent.agentId
      ) {
        await this.syncAgentWipInRedis(existing.assigned_agent_id);
      }

      const updated = this.toSessionDto(
        (await this.getSessionRowById(sessionId)) ?? existing,
      );
      const tabCounts = await this.computeTabCounts({
        allowedChannels:
          updated.channel === ChatChannel.STOREFRONT
            ? [ChatChannel.STOREFRONT]
            : undefined,
        currentAgentId: autoAssignedAgent.agentId,
      });

      const autoAssignedEmitted = await this.emitRealtimeEvent({
        event: CHAT_SOCKET_EVENTS.SESSION_AUTO_ASSIGNED,
        sessionId: updated.id,
        channel: updated.channel,
        status: ChatSessionStatus.AGENT_HANDLING,
        aiMuted: true,
        notifyAdminQueue: true,
        broadcastToAdminQueue: true,
        broadcastToSessionRoom: false,
        correlationId: params.correlationId,
        payload: {
          sessionId: updated.id,
          sessionCode: updated.sessionCode,
          channel: updated.channel,
          status: ChatSessionStatus.AGENT_HANDLING,
          aiMuted: true,
          assignedAgentId: autoAssignedAgent.agentId,
          assignedAgentName: autoAssignedAgent.agentName,
          previousAssignedAgentId: null,
          dispatchMode: ChatSessionDispatchMode.AUTO_ASSIGNED,
          reason: effectiveDispatchReason,
          orderCode: effectiveOrderCodeClean,
          rmaCode: params.rmaCode ?? updated.sizeExchangeContext?.rmaCode ?? null,
          productName:
            params.productName ?? updated.sizeExchangeContext?.productName ?? null,
          fromSize:
            params.fromSize ?? updated.sizeExchangeContext?.currentSize ?? null,
          targetSize:
            params.targetSize ?? updated.sizeExchangeContext?.targetSize ?? null,
          summaryVi: params.summaryVi ?? reasonText,
          unreadStaffCount: updated.unreadStaffCount ?? 1,
          awaitingStaffReply: true,
          slaReassignCount: updated.slaReassignCount ?? 0,
          autoAssignedAt: assignedIso,
          session: updated,
          ...(whisperMessage ? { whisperMessage } : {}),
          tabCounts,
          timestamp: assignedIso,
        },
      });

      const takenEmitted = await this.emitRealtimeEvent({
        event: CHAT_SOCKET_EVENTS.HANDOVER_TAKEN,
        sessionId: updated.id,
        channel: updated.channel,
        status: ChatSessionStatus.AGENT_HANDLING,
        aiMuted: true,
        notifyAdminQueue: true,
        correlationId: params.correlationId,
        payload: {
          sessionId: updated.id,
          sessionCode: updated.sessionCode,
          status: ChatSessionStatus.AGENT_HANDLING,
          aiMuted: true,
          customerCanResumeAi: false,
          assignedAgentId: autoAssignedAgent.agentId,
          assignedAgentName: autoAssignedAgent.agentName,
          assignedAgentRole: autoAssignedAgent.role ?? Role.ORDER_STAFF,
          handoverEvent,
          systemMessage,
          timestamp: assignedIso,
        },
      });

      return {
        session: updated,
        handoverEvent,
        systemMessage,
        whisperMessage,
        handoverSummary,
        realtimeBroadcasted: autoAssignedEmitted || takenEmitted,
      };
    }

    if (existing.assigned_agent_id) {
      await this.syncAgentWipInRedis(existing.assigned_agent_id);
    }

    const updated = this.toSessionDto((await this.getSessionRowById(sessionId)) ?? existing);
    const escalationTabCounts = await this.computeTabCounts({
      allowedChannels:
        updated.channel === ChatChannel.STOREFRONT
          ? [ChatChannel.STOREFRONT]
          : undefined,
    });

    const realtimeBroadcasted = await this.emitRealtimeEvent({
      event: CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED,
      sessionId: updated.id,
      channel: updated.channel,
      status: ChatSessionStatus.ESCALATED_TO_HUMAN,
      aiMuted: false,
      notifyAdminQueue: true,
      correlationId: params.correlationId,
      payload: {
        sessionId: updated.id,
        sessionCode: updated.sessionCode,
        channel: updated.channel,
        eventType: params.eventType,
        status: ChatSessionStatus.ESCALATED_TO_HUMAN,
        aiMuted: false,
        handoverLockedOneWay: false,
        handoverLockReason: updated.handoverLockReason ?? null,
        customerCanResumeAi: true,
        handoverIntentTrigger: effectiveHandoverTrigger,
        verifiedOrderContext: updated.verifiedOrderContext ?? handoverSummary.verifiedOrderContext ?? null,
        customerOrderProfile: updated.customerOrderProfile ?? handoverSummary.customerOrderProfile ?? null,
        legitimacyVerdict: updated.legitimacyVerdict ?? handoverSummary.legitimacyVerdict ?? null,
        handoverSummary,
        receiptVerificationSummary:
          updated.receiptVerificationSummary ?? handoverSummary.receiptVerificationSummary ?? null,
        receiptVerificationOutcome: updated.receiptVerificationOutcome ?? null,
        erpReceiptCrossCheck: updated.erpReceiptCrossCheck ?? null,
        abuseStrikeSnapshot: updated.abuseStrikeSnapshot ?? null,
        priorityTier: updated.priorityTier ?? priority.priorityTier,
        priorityScore: updated.priorityScore ?? priority.priorityScore,
        slaDueAt: updated.slaDueAt ?? priority.slaDueAt,
        complaintCategory: updated.complaintCategory ?? effectiveComplaintCategory,
        assignedAgentId: updated.assignedAgentId ?? null,
        assignedAgentName: updated.assignedAgentName ?? null,
        autoAssignedByRoundRobin: Boolean(updated.autoAssignedByRoundRobin),
        unreadStaffCount: updated.unreadStaffCount ?? 1,
        awaitingStaffReply: true,
        lastMessagePreview: params.customerPreview ?? updated.lastMessagePreview ?? null,
        lastCustomerMessageAt: updated.lastCustomerMessageAt ?? handoverEvent.createdAt,
        tabCounts: escalationTabCounts,
        reason: reasonText,
        triggerConfidence: params.triggerConfidence ?? null,
        customerPreview: params.customerPreview ?? updated.lastMessagePreview ?? null,
        handoverEvent,
        systemMessage,
        timestamp: handoverEvent.createdAt,
      },
    });

    return {
      session: updated,
      handoverEvent,
      systemMessage,
      whisperMessage: null,
      handoverSummary,
      realtimeBroadcasted,
    };
  }

  /**
   * Zero-Click Direct Push Auto-Dispatch (`POST /internal/chatbot/sessions/:id/auto-dispatch`).
   * Used immediately after Size Exchange RMA creation (`SIZE_EXCHANGE_RMA_CREATED`) or AI Triage completion.
   */
  public async autoDispatchSessionToOnlineStaff(
    sessionId: string,
    input: InternalAutoDispatchSessionRequest,
    options?: {
      correlationId?: string;
    },
  ): Promise<InternalAutoDispatchSessionResponse> {
    return this.withSessionWriteLock(sessionId, () =>
      this.autoDispatchSessionToOnlineStaffUnlocked(sessionId, input, options),
    );
  }

  private async autoDispatchSessionToOnlineStaffUnlocked(
    sessionId: string,
    input: InternalAutoDispatchSessionRequest,
    options?: {
      correlationId?: string;
    },
  ): Promise<InternalAutoDispatchSessionResponse> {
    const existing = await this.getSessionRowById(sessionId, {
      includeInternalWhispers: true,
    });
    if (!existing) {
      throw new ChatSessionError(
        404,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy phiên trò chuyện "${sessionId}".`,
      );
    }

    const existingDto = this.toSessionDto(existing);
    const existingAbuseLevel =
      existingDto.abuseRestrictionLevel ?? AbuseRestrictionLevel.NONE;
    if (
      String(existing.status) === ChatSessionStatus.ARCHIVED ||
      isSessionAbuseBlockedForEscalation({
        status: existing.status,
        abuseRestrictionLevel: existingAbuseLevel,
        receiptVerificationOutcome: existingDto.receiptVerificationOutcome ?? null,
      })
    ) {
      return {
        session: existingDto,
        autoAssigned: false,
        queuedForHuman: false,
        assignedAgentId: existingDto.assignedAgentId ?? null,
        assignedAgentName: existingDto.assignedAgentName ?? null,
        dispatchMode: existingDto.dispatchMode ?? null,
        whisperMessageId: null,
      };
    }

    const isSizeExchangeRma =
      input.reason === ChatAutoDispatchReason.SIZE_EXCHANGE_RMA_CREATED ||
      Boolean(input.rmaCode?.trim());
    const cleanRmaCode = input.rmaCode
      ? input.rmaCode.trim().replace(/^#/, '').toUpperCase()
      : null;
    const cleanOrderCode = input.orderCode
      ? input.orderCode.trim().replace(/^#/, '').toUpperCase()
      : existingDto.attributedOrderCode ??
        existingDto.sizeExchangeContext?.orderCode ??
        null;

    const reasonText =
      input.summaryVi?.trim() ||
      (cleanRmaCode
        ? `Khởi tạo phiếu đổi size #${cleanRmaCode}${cleanOrderCode ? ` cho đơn #${cleanOrderCode}` : ''}${input.fromSize && input.targetSize ? ` (Size ${input.fromSize.trim().toUpperCase()} → Size ${input.targetSize.trim().toUpperCase()})` : ''} — tự động phân công chuyên viên CSKH xử lý.`
        : AUTO_DISPATCH_REASON_LABELS_VI[input.reason]);

    const outcome = await this.transitionToEscalated(sessionId, {
      eventType: ChatHandoverEventType.AUTO_ASSIGNED_DIRECT_PUSH,
      actorId: input.actorId ?? 'system-auto-dispatch',
      actorRole: input.actorRole ?? 'SYSTEM',
      reason: reasonText,
      correlationId: options?.correlationId,
      handoverIntentTrigger:
        input.reason === ChatAutoDispatchReason.CUSTOMER_REQUESTED_HUMAN
          ? SmartHandoverTrigger.CUSTOMER_EXPLICIT_REQUEST
          : SmartHandoverTrigger.VERIFIED_RETURN_CONFIRMED,
      autoDispatchReason: input.reason,
      orderCode: cleanOrderCode,
      rmaCode: cleanRmaCode,
      productName: input.productName ?? null,
      fromSize: input.fromSize ?? null,
      targetSize: input.targetSize ?? null,
      summaryVi: input.summaryVi ?? null,
      complaintCategory: isSizeExchangeRma
        ? ChatComplaintCategory.SIZE_EXCHANGE
        : existingDto.complaintCategory ?? null,
      systemMessageContent: input.customerFacingNoticeVi ?? null,
      systemMessageSenderType: isSizeExchangeRma
        ? ChatSenderType.AI_ASSISTANT
        : ChatSenderType.SYSTEM,
    });

    // When a public confirmation message was appended (e.g. RMA creation confirmation),
    // broadcast CHAT_SOCKET_EVENTS.MESSAGE so Storefront :3000 renders it live in the thread.
    if (isSizeExchangeRma || Boolean(input.customerFacingNoticeVi?.trim())) {
      await this.emitRealtimeEvent({
        event: CHAT_SOCKET_EVENTS.MESSAGE,
        sessionId: outcome.session.id,
        channel: outcome.session.channel,
        status: outcome.session.status,
        aiMuted: outcome.session.aiMuted,
        notifyAdminQueue: false,
        correlationId: options?.correlationId,
        payload: {
          sessionId: outcome.session.id,
          channel: outcome.session.channel,
          status: outcome.session.status,
          aiMuted: outcome.session.aiMuted,
          message: outcome.systemMessage,
          timestamp: outcome.systemMessage.createdAt,
        },
      });
    }

    const autoAssigned =
      outcome.session.status === ChatSessionStatus.AGENT_HANDLING &&
      Boolean(outcome.session.assignedAgentId);
    const queuedForHuman =
      outcome.session.status === ChatSessionStatus.ESCALATED_TO_HUMAN;

    return {
      session: outcome.session,
      autoAssigned,
      queuedForHuman,
      assignedAgentId: outcome.session.assignedAgentId ?? null,
      assignedAgentName: outcome.session.assignedAgentName ?? null,
      dispatchMode: outcome.session.dispatchMode ?? null,
      whisperMessageId: outcome.whisperMessage?.id ?? null,
    };
  }

  public async requestHandover(
    sessionId: string,
    input: {
      actorId?: string | null;
      actorRole?: string | null;
      reason?: string | null;
      correlationId?: string;
      complaintCategory?: ChatComplaintCategory;
      orderCode?: string;
      orderStatus?: string;
      paymentStatus?: string;
      orderTotalVnd?: number;
      erpVerificationStatus?: ChatErpVerificationStatus;
      erpContext?: ChatSilentErpContext;
      customerOrderProfile?: CustomerOrderProfile | null;
      legitimacyVerdict?: CustomerLegitimacyVerdict | null;
      abuseStrikeSnapshot?: AbuseStrikeSnapshot | null;
      suppressAdminEscalation?: boolean;
    },
    scope: {
      channel?: ChatChannel;
      userId?: string | null;
      guestSessionId?: string | null;
      requireOwner?: boolean;
    } = {},
  ): Promise<{
    session: ChatSessionDTO;
    handoverEvent: ChatHandoverEventDTO;
    systemMessage: ChatMessageDTO;
    handoverSummary: ChatHandoverSummaryCard;
    realtimeBroadcasted: boolean;
  }> {
    return this.withSessionWriteLock(sessionId, () =>
      this.requestHandoverUnlocked(sessionId, input, scope),
    );
  }

  private async requestHandoverUnlocked(
    sessionId: string,
    input: Parameters<ChatSessionService['requestHandover']>[1],
    scope: Parameters<ChatSessionService['requestHandover']>[2] = {},
  ): ReturnType<ChatSessionService['requestHandover']> {
    const existing = await this.getSessionRowById(sessionId);
    if (!existing) {
      throw new ChatSessionError(
        404,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy phiên trò chuyện "${sessionId}".`,
      );
    }
    this.assertSessionOwnership(existing, scope);

    if (String(existing.status) === ChatSessionStatus.ARCHIVED) {
      throw new ChatSessionError(
        403,
        ErrorCode.FORBIDDEN,
        'Phiên trò chuyện đã được lưu trữ (ARCHIVED) và khóa vĩnh viễn. Quý khách vui lòng mở phiên trò chuyện mới để được hỗ trợ.',
        {
          sessionId,
          status: ChatSessionStatus.ARCHIVED,
          archivedLocked: true,
        },
      );
    }

    // Escape Hatch Anti-Bypass: reject manual handover on abuse-restricted/locked sessions
    const existingDto = this.toSessionDto(existing);
    const existingAbuseLevel =
      existingDto.abuseRestrictionLevel ?? AbuseRestrictionLevel.NONE;
    const existingOutcome = existingDto.receiptVerificationOutcome ?? null;
    if (
      isSessionAbuseBlockedForEscalation({
        status: existing.status,
        abuseRestrictionLevel: existingAbuseLevel,
        receiptVerificationOutcome: existingOutcome,
      })
    ) {
      throw new ChatSessionError(
        403,
        ErrorCode.FORBIDDEN,
        buildAbuseEscapeHatchDeniedMessageVi(
          existingAbuseLevel,
          existingDto.abuseCooldownUntil,
        ),
        {
          sessionId,
          blockedByAbuseGuard: true,
          abuseRestrictionLevel: existingAbuseLevel,
          abuseCooldownUntil: existingDto.abuseCooldownUntil ?? null,
          receiptVerificationOutcome: existingOutcome,
        },
      );
    }

    const erp = normalizeSilentErpContext({
      complaintCategory: input.complaintCategory ?? null,
      orderCode: input.orderCode ?? null,
      orderStatus: input.orderStatus ?? null,
      paymentStatus: input.paymentStatus ?? null,
      orderTotalVnd: input.orderTotalVnd ?? null,
      erpVerificationStatus: input.erpVerificationStatus ?? null,
      erpContext: input.erpContext ?? null,
    });
    const effectiveTotalVnd =
      erp.orderTotalVnd ?? toNullableNumber(existing.order_total_vnd);
    const paidCancelled = isPaidButCancelledErp(erp);
    const effectiveCategory =
      erp.complaintCategory ??
      (existing.complaint_category
        ? (String(existing.complaint_category) as ChatComplaintCategory)
        : null);

    // Anti-Bypass: if customer uploaded only NON_RECEIPT_IMAGE (no valid financial receipt yet),
    // reject manual handover bypass!
    if (Number(existing.attachment_count ?? 0) > 0) {
      const bankSignals = await queryBankReceiptSignals(await this.getDb(), sessionId);
      if (bankSignals.hasNonReceiptImage && !bankSignals.hasValidFinancialReceipt) {
        throw new ChatSessionError(
          403,
          ErrorCode.FORBIDDEN,
          'Quý khách vui lòng tải lên ảnh chụp biên lai chuyển khoản ngân hàng hoặc ví điện tử hợp lệ trước khi kết nối chuyên viên CSKH.',
          {
            sessionId,
            blockedByAbuseGuard: true,
            reasonCode: 'VALID_FINANCIAL_RECEIPT_REQUIRED',
          },
        );
      }
    }
    if (
      effectiveCategory === ChatComplaintCategory.PAID_BUT_CANCELLED &&
      !paidCancelled &&
      Number(existing.evidence_clarification_turns ?? 0) <
        this.getMaxReceiptClarificationTurns()
    ) {
      const bankSignals = await queryBankReceiptSignals(await this.getDb(), sessionId);
      if (!bankSignals.hasValidFinancialReceipt) {
        throw new ChatSessionError(
          403,
          ErrorCode.FORBIDDEN,
          'Để đối soát khiếu nại đã trừ tiền nhưng hủy đơn, quý khách vui lòng gửi ảnh chụp biên lai chuyển khoản hợp lệ trước khi chuyển chuyên viên CSKH.',
          {
            sessionId,
            blockedByAbuseGuard: true,
            reasonCode: 'VALID_FINANCIAL_RECEIPT_REQUIRED',
          },
        );
      }
    }
    const highValueOrder =
      effectiveTotalVnd !== null && effectiveTotalVnd >= HIGH_VALUE_ORDER_THRESHOLD_VND;

    const eventType = paidCancelled
      ? ChatHandoverEventType.AUTO_ERP_DISCREPANCY_CONFIRMED
      : highValueOrder
        ? ChatHandoverEventType.AUTO_HIGH_VALUE_ORDER
        : ChatHandoverEventType.USER_REQUESTED;

    const incomingHandoverProfile = parseWithSchema<CustomerOrderProfile>(
      CustomerOrderProfileSchema,
      input.customerOrderProfile,
    );
    const incomingHandoverVerdict: CustomerLegitimacyVerdict | null =
      parseWithSchema<CustomerLegitimacyVerdict>(
        CustomerLegitimacyVerdictSchema,
        input.legitimacyVerdict,
      ) ??
      incomingHandoverProfile?.legitimacyVerdict ??
      null;
    const incomingHandoverAbuseSnapshot = parseWithSchema<AbuseStrikeSnapshot>(
      AbuseStrikeSnapshotSchema,
      input.abuseStrikeSnapshot,
    );
    const effectiveHandoverAbuseLevel: AbuseRestrictionLevel =
      incomingHandoverAbuseSnapshot?.restrictionLevel ?? existingAbuseLevel;
    const effectiveHandoverCooldownUntil: string | null =
      incomingHandoverAbuseSnapshot?.cooldownUntil ?? existingDto.abuseCooldownUntil ?? null;

    if (
      incomingHandoverProfile ||
      incomingHandoverVerdict ||
      incomingHandoverAbuseSnapshot
    ) {
      const db = await this.getDb();
      await db.query(
        `UPDATE chat_sessions
         SET customer_order_profile_jsonb = COALESCE($2::jsonb, customer_order_profile_jsonb),
             legitimacy_verdict = COALESCE($3, legitimacy_verdict),
             abuse_strike_snapshot_jsonb = COALESCE($4::jsonb, abuse_strike_snapshot_jsonb),
             abuse_restriction_level = $5,
             abuse_cooldown_until = $6::timestamptz,
             updated_at = NOW()
         WHERE id = $1`,
        [
          sessionId,
          incomingHandoverProfile ? JSON.stringify(incomingHandoverProfile) : null,
          incomingHandoverVerdict,
          incomingHandoverAbuseSnapshot
            ? JSON.stringify(incomingHandoverAbuseSnapshot)
            : null,
          effectiveHandoverAbuseLevel,
          effectiveHandoverCooldownUntil,
        ],
      );
    }

    const effectiveHandoverProfile =
      incomingHandoverProfile ?? existingDto.customerOrderProfile ?? null;
    const effectiveHandoverVerdict =
      incomingHandoverVerdict ??
      effectiveHandoverProfile?.legitimacyVerdict ??
      existingDto.legitimacyVerdict ??
      null;
    const isIncomingHandoverAbuseBlocked =
      effectiveHandoverAbuseLevel === AbuseRestrictionLevel.UPLOAD_COOLDOWN ||
      effectiveHandoverAbuseLevel === AbuseRestrictionLevel.SESSION_LOCKED;

    const gateDecision = shouldEscalateToHumanAgent({
      explicitButtonRequest: true,
      messageText: input.reason ?? null,
      isAbuseBlocked: isIncomingHandoverAbuseBlocked,
      suppressAdminEscalation: input.suppressAdminEscalation === true,
      verifiedOrderContext: existingDto.verifiedOrderContext ?? null,
      customerOrderProfile: effectiveHandoverProfile,
      legitimacyVerdict: effectiveHandoverVerdict,
      isSubstantiveComplaint:
        Boolean(
          effectiveCategory && effectiveCategory !== ChatComplaintCategory.GENERAL,
        ) ||
        Boolean(
          input.reason && isComplaintOrDisputeMessage(input.reason, effectiveCategory),
        ),
    });

    if (!gateDecision.shouldEscalate) {
      const rejectMessage =
        effectiveHandoverVerdict === CustomerLegitimacyVerdict.ZERO_ORDER_ACCOUNT_CLAIM ||
        (input.suppressAdminEscalation === true &&
          effectiveHandoverProfile?.totalOrders === 0)
          ? formatZeroOrderAccountReplyVi({ orderCode: erp.orderCode })
          : effectiveHandoverVerdict ===
              CustomerLegitimacyVerdict.UNOWNED_OR_FABRICATED_ORDER
            ? formatUnownedOrFabricatedOrderReplyVi(erp.orderCode)
            : buildAbuseEscapeHatchDeniedMessageVi(
                effectiveHandoverAbuseLevel,
                effectiveHandoverCooldownUntil,
              );
      throw new ChatSessionError(403, ErrorCode.FORBIDDEN, rejectMessage, {
        sessionId,
        blockedByLegitimacyGuard: true,
        suppressAdminEscalation: input.suppressAdminEscalation === true,
        legitimacyVerdict: effectiveHandoverVerdict,
        abuseStrikeSnapshot: incomingHandoverAbuseSnapshot,
        reasonCode: gateDecision.reasonCode,
      });
    }

    return this.transitionToEscalated(sessionId, {
      eventType,
      actorId: input.actorId ?? scope.userId ?? scope.guestSessionId ?? null,
      actorRole: input.actorRole ?? existing.actor_role,
      reason:
        input.reason?.trim() ||
        (paidCancelled
          ? 'Đối chiếu ERP xác nhận đã thanh toán nhưng đơn bị hủy (PAID_BUT_CANCELLED).'
          : 'Khách hàng chủ động yêu cầu gặp chuyên viên CSKH hỗ trợ.'),
      correlationId: input.correlationId,
      handoverIntentTrigger: gateDecision.trigger,
      customerOrderProfile: effectiveHandoverProfile,
      legitimacyVerdict: effectiveHandoverVerdict,
      orderCode: erp.orderCode,
      orderStatus: erp.orderStatus,
      paymentStatus: erp.paymentStatus,
      orderTotalVnd: effectiveTotalVnd,
      erpVerificationStatus: erp.erpVerificationStatus,
      complaintCategory: erp.complaintCategory,
      erpContext: erp,
    });
  }

  /**
   * Allows a customer to resume chatting with TryVibe AI while the session is still
   * waiting in `ESCALATED_TO_HUMAN` (before a specialist takes over).
   * Rejects with `409 AGENT_ALREADY_HANDLING` once a specialist has taken over (`AGENT_HANDLING`).
   */
  public async resumeAiByCustomer(
    sessionId: string,
    input: {
      actorId?: string | null;
      actorRole?: string | null;
      reason?: string | null;
      correlationId?: string;
      silent?: boolean;
    } = {},
    scope: {
      channel?: ChatChannel;
      userId?: string | null;
      guestSessionId?: string | null;
      isSuperAdmin?: boolean;
      requireOwner?: boolean;
    } = {},
  ): Promise<{
    session: ChatSessionDTO;
    resumed: boolean;
    handoverEvent: ChatHandoverEventDTO | null;
    systemMessage: ChatMessageDTO | null;
    realtimeBroadcasted: boolean;
  }> {
    return this.withSessionWriteLock(sessionId, () =>
      this.resumeAiByCustomerUnlocked(sessionId, input, scope),
    );
  }

  private async resumeAiByCustomerUnlocked(
    sessionId: string,
    input: Parameters<ChatSessionService['resumeAiByCustomer']>[1] = {},
    scope: Parameters<ChatSessionService['resumeAiByCustomer']>[2] = {},
  ): ReturnType<ChatSessionService['resumeAiByCustomer']> {
    const existing = await this.getSessionRowById(sessionId);
    if (!existing) {
      throw new ChatSessionError(
        404,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy phiên trò chuyện "${sessionId}".`,
      );
    }
    this.assertSessionOwnership(existing, scope);

    const fromStatus = String(existing.status) as ChatSessionStatus;
    if (fromStatus === ChatSessionStatus.AGENT_HANDLING) {
      throw new ChatSessionError(
        409,
        'AGENT_ALREADY_HANDLING',
        'Chuyên viên CSKH đã tiếp nhận hỗ trợ trực tiếp phiên này.',
        {
          sessionId,
          status: fromStatus,
          assignedAgentId: existing.assigned_agent_id ?? null,
        },
      );
    }
    if (fromStatus === ChatSessionStatus.FLAGGED_ABUSE) {
      throw new ChatSessionError(
        403,
        ErrorCode.FORBIDDEN,
        'Phiên trò chuyện này đang bị tạm khóa do vi phạm quy định sử dụng.',
        { sessionId, status: fromStatus },
      );
    }
    if (
      fromStatus === ChatSessionStatus.RESOLVED ||
      fromStatus === ChatSessionStatus.AUTO_RESOLVED ||
      fromStatus === ChatSessionStatus.ARCHIVED
    ) {
      throw new ChatSessionError(
        409,
        ErrorCode.CONFLICT,
        'Phiên trò chuyện này đã đóng. Quý khách vui lòng mở phiên trò chuyện mới cùng TryVibe AI nhé.',
        { sessionId, status: fromStatus },
      );
    }

    if (fromStatus !== ChatSessionStatus.ESCALATED_TO_HUMAN) {
      const dto = this.toSessionDto(existing);
      return {
        session: dto,
        resumed: true,
        handoverEvent: null,
        systemMessage: null,
        realtimeBroadcasted: false,
      };
    }

    const actorId = input.actorId ?? scope.userId ?? scope.guestSessionId ?? 'customer';
    const actorRole = input.actorRole ?? existing.actor_role ?? 'CUSTOMER';
    const reasonText =
      input.reason?.trim() ||
      'Khách hàng chọn quay lại trò chuyện cùng TryVibe AI khi chưa có chuyên viên tiếp nhận.';

    const db = await this.getDb();
    const { handoverEvent, systemMessage } = await db.transaction(async (tx) => {
      const updRes = await tx.query<SessionDbRow>(
        `UPDATE chat_sessions
         SET status = 'ACTIVE',
             ai_muted = FALSE,
             handover_locked_one_way = FALSE,
             handover_lock_reason = NULL,
             customer_can_resume_ai = FALSE,
             handover_intent_trigger = NULL,
             escalation_reason = NULL,
             assigned_agent_id = NULL,
             assigned_agent_name = NULL,
             auto_assigned_by_round_robin = FALSE,
             sla_due_at = NULL,
             sla_warning_sent_at = NULL,
             escalated_at = NULL,
             unread_staff_count = 0,
             awaiting_staff_reply = FALSE,
             updated_at = NOW()
         WHERE id = $1
           AND status = 'ESCALATED_TO_HUMAN'
         RETURNING *`,
        [sessionId],
      );

      if (updRes.rows.length === 0) {
        const recheck = await tx.query<{ status: string; assigned_agent_id: string | null }>(
          `SELECT status, assigned_agent_id FROM chat_sessions WHERE id = $1`,
          [sessionId],
        );
        if (recheck.rows[0]?.status === ChatSessionStatus.AGENT_HANDLING) {
          throw new ChatSessionError(
            409,
            'AGENT_ALREADY_HANDLING',
            'Chuyên viên CSKH đã tiếp nhận hỗ trợ trực tiếp phiên này.',
            {
              sessionId,
              status: ChatSessionStatus.AGENT_HANDLING,
              assignedAgentId: recheck.rows[0]?.assigned_agent_id ?? null,
            },
          );
        }
      }

      const evRes = await tx.query<HandoverEventDbRow>(
        `INSERT INTO chat_handover_events (
           id, session_id, event_type, from_status, to_status,
           actor_id, actor_role, reason, created_at
         )
         VALUES ($1, $2, 'RELEASED_TO_AI', 'ESCALATED_TO_HUMAN', 'ACTIVE', $3, $4, $5, NOW())
         RETURNING *`,
        [`hev_${randomUUID()}`, sessionId, actorId, actorRole, reasonText],
      );

      const sysMsg = input.silent
        ? null
        : await this.appendMessageTx(tx, {
            sessionId,
            senderType: ChatSenderType.SYSTEM,
            senderId: actorId,
            rawContent:
              'Đã quay lại trò chuyện cùng TryVibe AI. Quý khách có thể tiếp tục đặt câu hỏi về sản phẩm, đơn hàng hoặc chính sách đổi trả của TryVibe Fashion Store ngay tại đây ạ!',
            encryptRawContent: false,
          });

      return { handoverEvent: mapHandoverRow(evRes.rows[0]), systemMessage: sysMsg };
    });

    await this.cancelAllLifecycleTimers(sessionId);
    if (existing.assigned_agent_id) {
      await this.syncAgentWipInRedis(existing.assigned_agent_id);
    }

    const updated = this.toSessionDto((await this.getSessionRowById(sessionId)) ?? existing);

    const realtimeBroadcasted = await this.emitRealtimeEvent({
      event: CHAT_SOCKET_EVENTS.HANDOVER_RELEASED,
      sessionId: updated.id,
      channel: updated.channel,
      status: ChatSessionStatus.ACTIVE,
      aiMuted: false,
      notifyAdminQueue: true,
      correlationId: input.correlationId,
      payload: {
        sessionId: updated.id,
        sessionCode: updated.sessionCode,
        status: ChatSessionStatus.ACTIVE,
        aiMuted: false,
        customerCanResumeAi: false,
        resumedByCustomer: true,
        releasedBy: actorId,
        reason: reasonText,
        handoverEvent,
        systemMessage,
        timestamp: handoverEvent.createdAt,
      },
    });

    return {
      session: updated,
      resumed: true,
      handoverEvent,
      systemMessage,
      realtimeBroadcasted,
    };
  }

  /**
   * Persists a BFF-verified `VerifiedOrderProofContext` onto `chat_sessions.verified_order_context_jsonb`
   * (and optionally onto a specific attachment row). Zero direct SQL to transactional DBs!
   */
  public async saveVerifiedOrderContext(
    sessionId: string,
    verifiedOrderContext: VerifiedOrderProofContext,
    options: {
      attachmentId?: string | null;
    } = {},
    scope: {
      channel?: ChatChannel;
      allowedChannels?: readonly ChatChannel[];
      userId?: string | null;
      guestSessionId?: string | null;
      isSuperAdmin?: boolean;
      requireOwner?: boolean;
    } = {},
  ): Promise<{
    session: ChatSessionDTO;
    verifiedOrderContext: VerifiedOrderProofContext;
  }> {
    return this.withSessionWriteLock(sessionId, () =>
      this.saveVerifiedOrderContextUnlocked(
        sessionId,
        verifiedOrderContext,
        options,
        scope,
      ),
    );
  }

  private async saveVerifiedOrderContextUnlocked(
    sessionId: string,
    verifiedOrderContext: VerifiedOrderProofContext,
    options: Parameters<ChatSessionService['saveVerifiedOrderContext']>[2] = {},
    scope: Parameters<ChatSessionService['saveVerifiedOrderContext']>[3] = {},
  ): ReturnType<ChatSessionService['saveVerifiedOrderContext']> {
    const existing = await this.getSessionRowById(sessionId);
    if (!existing) {
      throw new ChatSessionError(
        404,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy phiên trò chuyện "${sessionId}".`,
      );
    }
    this.assertSessionOwnership(existing, scope);

    const parsed = VerifiedOrderProofContextSchema.parse(verifiedOrderContext);
    const db = await this.getDb();

    await db.transaction(async (tx) => {
      const matchedOrderCode =
        parsed.matched && parsed.orderCode ? parsed.orderCode.trim().toUpperCase() : null;
      const matchedOrderTotal =
        parsed.matched && parsed.grandTotalVnd !== null && Number.isFinite(parsed.grandTotalVnd)
          ? Math.max(0, Math.round(parsed.grandTotalVnd))
          : null;

      const existingHandover =
        existing.handover_summary_jsonb && typeof existing.handover_summary_jsonb === 'object'
          ? (existing.handover_summary_jsonb as Record<string, unknown>)
          : null;
      const nextHandoverJson =
        existingHandover && matchedOrderCode
          ? JSON.stringify({
              ...existingHandover,
              orderCode: matchedOrderCode,
              verifiedOrderContext: parsed,
            })
          : null;

      await tx.query(
        `UPDATE chat_sessions
         SET verified_order_context_jsonb = $2::jsonb,
             attributed_order_code = COALESCE($3, attributed_order_code),
             order_total_vnd = COALESCE($4, order_total_vnd),
             handover_summary_jsonb = COALESCE($5::jsonb, handover_summary_jsonb),
             updated_at = NOW()
         WHERE id = $1`,
        [
          sessionId,
          JSON.stringify(parsed),
          matchedOrderCode,
          matchedOrderTotal,
          nextHandoverJson,
        ],
      );

      if (options.attachmentId?.trim()) {
        const updatedAttRes = await tx.query<ReceiptAttachmentDbRow>(
          `UPDATE chat_receipt_attachments
           SET verified_order_context_json = $2::jsonb,
               order_code = COALESCE($3, order_code),
               reconciliation_diff_vnd = COALESCE($4, reconciliation_diff_vnd)
           WHERE id = $1 AND session_id = $5
           RETURNING *`,
          [
            options.attachmentId.trim(),
            JSON.stringify(parsed),
            matchedOrderCode,
            parsed.amountDiffVnd ?? null,
            sessionId,
          ],
        );
        const updatedRow = updatedAttRes.rows[0];
        if (updatedRow && updatedRow.message_id) {
          const refreshedAtt = mapAttachmentRow(updatedRow);
          const updMsgRes = await tx.query<{ seq_no: number | string }>(
            `UPDATE chat_messages SET attachments_jsonb = $2::jsonb WHERE id = $1 AND session_id = $3 RETURNING seq_no`,
            [updatedRow.message_id, JSON.stringify([refreshedAtt]), sessionId],
          );
          if (updMsgRes.rows[0]?.seq_no !== undefined) {
            await this.recomputeIntegrityChainFromSeqTx(
              tx,
              sessionId,
              Number(updMsgRes.rows[0].seq_no),
            );
          }
        }
      }
      if (matchedOrderCode) {
        await this.appendSessionBlindHashesTx(tx, sessionId, matchedOrderCode);
      }
    });

    const updated = this.toSessionDto((await this.getSessionRowById(sessionId)) ?? existing);
    return {
      session: updated,
      verifiedOrderContext: parsed,
    };
  }

  /**
   * Persists or merges the lightweight `SizeExchangeSessionContext` onto
   * `chat_sessions.handover_summary_jsonb` (and updates the latest `SIZE_EXCHANGE_CARD`
   * action card when an RMA code is linked) so Admin Portal (`:3001`) right column and
   * `@TryVibe AI` whisper immediately see exact order, `currentSize -> targetSize`,
   * live stock, and RMA code. Zero direct SQL to transactional DBs!
   */
  public async saveSizeExchangeContext(
    sessionId: string,
    sizeExchangeContext: SizeExchangeSessionContext,
    options: {
      updateLatestCard?: boolean;
    } = {},
    scope: {
      channel?: ChatChannel;
      allowedChannels?: readonly ChatChannel[];
      userId?: string | null;
      guestSessionId?: string | null;
      isSuperAdmin?: boolean;
      requireOwner?: boolean;
    } = {},
  ): Promise<{
    session: ChatSessionDTO;
    sizeExchangeContext: SizeExchangeSessionContext;
  }> {
    return this.withSessionWriteLock(sessionId, () =>
      this.saveSizeExchangeContextUnlocked(
        sessionId,
        sizeExchangeContext,
        options,
        scope,
      ),
    );
  }

  private async saveSizeExchangeContextUnlocked(
    sessionId: string,
    sizeExchangeContext: SizeExchangeSessionContext,
    options: Parameters<ChatSessionService['saveSizeExchangeContext']>[2] = {},
    scope: Parameters<ChatSessionService['saveSizeExchangeContext']>[3] = {},
  ): ReturnType<ChatSessionService['saveSizeExchangeContext']> {
    const existing = await this.getSessionRowById(sessionId);
    if (!existing) {
      throw new ChatSessionError(
        404,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy phiên trò chuyện "${sessionId}".`,
      );
    }
    this.assertSessionOwnership(existing, scope);

    const parsedIncoming = SizeExchangeSessionContextSchema.parse(sizeExchangeContext);
    const db = await this.getDb();

    let mergedContext: SizeExchangeSessionContext = parsedIncoming;

    await db.transaction(async (tx) => {
      const curRes = await tx.query<{ handover_summary_jsonb: unknown }>(
        `SELECT handover_summary_jsonb FROM chat_sessions WHERE id = $1 FOR UPDATE`,
        [sessionId],
      );
      const existingHandoverObj =
        parseJsonValue<Record<string, unknown> | null>(
          curRes.rows[0]?.handover_summary_jsonb,
          null,
        ) ?? {};
      const existingSizeParsed =
        existingHandoverObj.sizeExchangeContext !== null &&
        existingHandoverObj.sizeExchangeContext !== undefined
          ? SizeExchangeSessionContextSchema.safeParse(
              existingHandoverObj.sizeExchangeContext,
            )
          : null;
      const prevCtx = existingSizeParsed?.success ? existingSizeParsed.data : null;

      mergedContext = SizeExchangeSessionContextSchema.parse({
        orderCode: parsedIncoming.orderCode ?? prevCtx?.orderCode ?? null,
        productName: parsedIncoming.productName ?? prevCtx?.productName ?? null,
        colorName: parsedIncoming.colorName ?? prevCtx?.colorName ?? null,
        currentSize: parsedIncoming.currentSize ?? prevCtx?.currentSize ?? null,
        targetSize: parsedIncoming.targetSize ?? prevCtx?.targetSize ?? null,
        targetAvailableQty:
          parsedIncoming.targetAvailableQty !== null &&
          parsedIncoming.targetAvailableQty !== undefined
            ? parsedIncoming.targetAvailableQty
            : prevCtx?.targetAvailableQty ?? null,
        resolutionStatus: parsedIncoming.resolutionStatus,
        rmaCode: parsedIncoming.rmaCode ?? prevCtx?.rmaCode ?? null,
        rmaStatus: parsedIncoming.rmaStatus ?? prevCtx?.rmaStatus ?? null,
        remainingReturnDays:
          parsedIncoming.remainingReturnDays !== null &&
          parsedIncoming.remainingReturnDays !== undefined
            ? parsedIncoming.remainingReturnDays
            : prevCtx?.remainingReturnDays ?? null,
        daysSinceDelivery:
          parsedIncoming.daysSinceDelivery !== null &&
          parsedIncoming.daysSinceDelivery !== undefined
            ? parsedIncoming.daysSinceDelivery
            : prevCtx?.daysSinceDelivery ?? null,
        exchangeWindowDays:
          parsedIncoming.exchangeWindowDays ?? prevCtx?.exchangeWindowDays ?? null,
        fitDirection: parsedIncoming.fitDirection ?? prevCtx?.fitDirection ?? null,
        updatedAt: parsedIncoming.updatedAt || new Date().toISOString(),
      });

      const nextHandoverObj = {
        ...existingHandoverObj,
        sizeExchangeContext: mergedContext,
      };
      const normalizedOrderCode = mergedContext.orderCode
        ? mergedContext.orderCode.trim().toUpperCase()
        : null;

      await tx.query(
        `UPDATE chat_sessions
         SET handover_summary_jsonb = $2::jsonb,
             attributed_order_code = COALESCE($3, attributed_order_code),
             updated_at = NOW()
         WHERE id = $1`,
        [sessionId, JSON.stringify(nextHandoverObj), normalizedOrderCode],
      );
      if (normalizedOrderCode) {
        await this.appendSessionBlindHashesTx(tx, sessionId, normalizedOrderCode);
      }

      // Persist submittedRmaCode onto latest SIZE_EXCHANGE_CARD action card for durable reload UX
      if (options.updateLatestCard !== false && mergedContext.rmaCode) {
        const recentMsgs = await tx.query<Pick<MessageDbRow, 'id' | 'action_cards_jsonb'>>(
          `SELECT id, action_cards_jsonb
           FROM chat_messages
           WHERE session_id = $1 AND sender_type = 'AI_ASSISTANT'
           ORDER BY seq_no DESC
           LIMIT 10`,
          [sessionId],
        );
        for (const msgRow of recentMsgs.rows) {
          const cards = parseJsonValue<Record<string, unknown>[]>(
            msgRow.action_cards_jsonb,
            [],
          );
          if (!Array.isArray(cards) || cards.length === 0) continue;
          const idx = cards.findIndex((c) => c && c.type === 'SIZE_EXCHANGE_CARD');
          if (idx === -1) continue;
          const nextCards = cards.map((c, i) =>
            i === idx
              ? {
                  ...c,
                  submittedRmaCode: mergedContext.rmaCode,
                  submittedRmaStatus:
                    mergedContext.rmaStatus ??
                    (typeof c.submittedRmaStatus === 'string'
                      ? c.submittedRmaStatus
                      : 'PENDING_APPROVAL'),
                }
              : c,
          );
          await tx.query(
            `UPDATE chat_messages SET action_cards_jsonb = $2::jsonb WHERE id = $1 AND session_id = $3`,
            [msgRow.id, JSON.stringify(nextCards), sessionId],
          );
          break;
        }
      }
    });

    const updated = this.toSessionDto((await this.getSessionRowById(sessionId)) ?? existing);
    return {
      session: updated,
      sizeExchangeContext: mergedContext,
    };
  }

  public async takeoverSession(
    sessionId: string,
    input: {
      agentId: string;
      agentName?: string | null;
      actorRole?: string | null;
      reason?: string | null;
      allowedChannels?: readonly ChatChannel[];
      correlationId?: string;
    },
  ): Promise<{
    session: ChatSessionDTO;
    handoverEvent: ChatHandoverEventDTO;
    systemMessage: ChatMessageDTO;
    realtimeBroadcasted: boolean;
  }> {
    return this.withSessionWriteLock(sessionId, () =>
      this.takeoverSessionUnlocked(sessionId, input),
    );
  }

  private async takeoverSessionUnlocked(
    sessionId: string,
    input: Parameters<ChatSessionService['takeoverSession']>[1],
  ): ReturnType<ChatSessionService['takeoverSession']> {
    const existing = await this.getSessionRowById(sessionId);
    if (!existing) {
      throw new ChatSessionError(
        404,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy phiên trò chuyện "${sessionId}".`,
      );
    }
    this.assertSessionOwnership(existing, { allowedChannels: input.allowedChannels });

    const fromStatus = String(existing.status) as ChatSessionStatus;
    if (
      fromStatus === ChatSessionStatus.ARCHIVED ||
      fromStatus === ChatSessionStatus.FLAGGED_ABUSE ||
      Boolean(existing.dek_shredded_at || existing.crypto_shredded_at)
    ) {
      throw new ChatSessionError(
        409,
        ErrorCode.CONFLICT,
        'Không thể tiếp quản hoặc mở lại phiên đã lưu trữ, bị khóa lạm dụng hoặc đã hủy khóa PII.',
        { sessionId, status: fromStatus },
      );
    }
    const eventType = ChatHandoverEventType.AGENT_CLAIMED;

    const db = await this.getDb();

    // Evaluate whether this session is a sensitive payment/refund dispute so one-way lock engages on agent takeover
    const sessionCryptoForLock = this.resolveSessionCryptoContext(existing);
    const [msgsForLockRes, attForLockRes] = await Promise.all([
      db.query<
        Pick<
          MessageDbRow,
          | 'id'
          | 'session_id'
          | 'sender_type'
          | 'visibility'
          | 'content_redacted'
          | 'content_enc'
          | 'encryption_version'
        >
      >(
        `SELECT id, session_id, sender_type, visibility, content_redacted, content_enc, encryption_version FROM chat_messages WHERE session_id = $1 AND COALESCE(visibility, 'PUBLIC') = 'PUBLIC' ORDER BY seq_no ASC`,
        [sessionId],
      ),
      db.query<Pick<ReceiptAttachmentDbRow, 'attachment_type' | 'image_category' | 'forensics_verdict'>>(
        `SELECT attachment_type, image_category, forensics_verdict FROM chat_receipt_attachments WHERE session_id = $1`,
        [sessionId],
      ),
    ]);
    const userTextsForLock = msgsForLockRes.rows
      .filter((m) => m.sender_type === ChatSenderType.USER)
      .map((m) => this.decryptMessageContentOnRam(m, sessionCryptoForLock));
    const sensitiveTakeoverCtx = detectSensitiveDisputeContext([
      ...userTextsForLock,
      existing.escalation_reason ?? '',
      input.reason ?? '',
    ]);
    const hasVerifiedPaymentAttachment = attForLockRes.rows.some(
      (a) =>
        (a.attachment_type === ChatAttachmentType.BANK_RECEIPT ||
          a.image_category === ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF) &&
        a.forensics_verdict !== ReceiptForensicsVerdict.NON_RECEIPT_IMAGE &&
        a.forensics_verdict !== ReceiptForensicsVerdict.SENSITIVE_ID_REDACTED,
    );
    const shouldLockOneWayOnTakeover =
      Boolean(existing.handover_locked_one_way) ||
      sensitiveTakeoverCtx.sensitive ||
      hasVerifiedPaymentAttachment ||
      existing.complaint_category === ChatComplaintCategory.PAID_BUT_CANCELLED ||
      existing.complaint_category === ChatComplaintCategory.PAYMENT_DISPUTE;
    const effectiveTakeoverLockReason = shouldLockOneWayOnTakeover
      ? existing.handover_lock_reason ||
        sensitiveTakeoverCtx.lockReason ||
        'Phiên khiếu nại/đối soát nhạy cảm đã được chuyên viên CSKH tiếp quản — khóa bàn giao một chiều.'
      : existing.handover_lock_reason ?? null;

    const { handoverEvent, systemMessage } = await db.transaction(async (tx) => {
      // Atomic conditional claim lock: prevents double-claim race between 2 concurrent CSKH agents!
      // Officially activates Hard AI Mute (`ai_muted = TRUE`) and disables `customer_can_resume_ai`.
      const claimRes = await tx.query<SessionDbRow>(
        `UPDATE chat_sessions
         SET status = 'AGENT_HANDLING',
             ai_muted = TRUE,
             customer_can_resume_ai = FALSE,
             handover_locked_one_way = $4,
             handover_lock_reason = COALESCE($5, handover_lock_reason),
             assigned_agent_id = $2,
             assigned_agent_name = COALESCE($3, assigned_agent_name),
             dispatch_mode = 'MANUAL_CLAIM',
             closed_at = NULL,
             resolved_at = NULL,
             resolved_by_role = NULL,
             updated_at = NOW()
         WHERE id = $1
           AND (
             assigned_agent_id IS NULL
             OR assigned_agent_id = $2
             OR status IN ('RESOLVED', 'AUTO_RESOLVED')
           )
         RETURNING *`,
        [
          sessionId,
          input.agentId,
          input.agentName?.trim() || null,
          shouldLockOneWayOnTakeover,
          effectiveTakeoverLockReason,
        ],
      );

      if (claimRes.rows.length === 0) {
        const currentOwnerRes = await tx.query<{ assigned_agent_id: string | null }>(
          `SELECT assigned_agent_id FROM chat_sessions WHERE id = $1`,
          [sessionId],
        );
        const currentOwner = currentOwnerRes.rows[0]?.assigned_agent_id ?? null;
        throw new ChatSessionError(
          409,
          'SESSION_ALREADY_CLAIMED',
          `Phiên trò chuyện này đã được chuyên viên khác${currentOwner ? ` (${currentOwner})` : ''} tiếp quản trước đó.`,
          {
            sessionId,
            assignedAgentId: currentOwner,
          },
        );
      }

      const evRes = await tx.query<HandoverEventDbRow>(
        `INSERT INTO chat_handover_events (
           id, session_id, event_type, from_status, to_status,
           actor_id, actor_role, reason, created_at
         )
         VALUES ($1, $2, $3, $4, 'AGENT_HANDLING', $5, $6, $7, NOW())
         RETURNING *`,
        [
          `hev_${randomUUID()}`,
          sessionId,
          eventType,
          fromStatus,
          input.agentId,
          input.actorRole ?? Role.ORDER_STAFF,
          input.reason ?? 'Chuyên viên CSKH tiếp quản phiên trò chuyện và khóa tự động AI.',
        ],
      );

      const sysMsg = await this.appendMessageTx(tx, {
        sessionId,
        senderType: ChatSenderType.SYSTEM,
        senderId: input.agentId,
        rawContent:
          'Chuyên viên tư vấn TryVibe Fashion Store đã tiếp nhận phiên trò chuyện và đang hỗ trợ trực tiếp.',
        encryptRawContent: false,
      });

      return { handoverEvent: mapHandoverRow(evRes.rows[0]), systemMessage: sysMsg };
    });

    await this.cancelAllLifecycleTimers(sessionId);
    if (shouldLockOneWayOnTakeover) {
      await this.redisCache.setHandoverOneWayLock(
        sessionId,
        effectiveTakeoverLockReason ?? 'Agent takeover one-way lock',
      );
    }
    await this.redisCache.markAgentAssignedNow(
      input.agentId,
      this.workloadTracker.nextMonotonicAssignedIso(),
    );
    await this.syncAgentWipInRedis(input.agentId);
    if (existing.assigned_agent_id && existing.assigned_agent_id !== input.agentId) {
      await this.syncAgentWipInRedis(existing.assigned_agent_id);
    }

    const updated = this.toSessionDto((await this.getSessionRowById(sessionId)) ?? existing);

    const realtimeBroadcasted = await this.emitRealtimeEvent({
      event: CHAT_SOCKET_EVENTS.HANDOVER_TAKEN,
      sessionId: updated.id,
      channel: updated.channel,
      status: ChatSessionStatus.AGENT_HANDLING,
      aiMuted: true,
      notifyAdminQueue: true,
      correlationId: input.correlationId,
      payload: {
        sessionId: updated.id,
        sessionCode: updated.sessionCode,
        status: ChatSessionStatus.AGENT_HANDLING,
        aiMuted: true,
        customerCanResumeAi: false,
        assignedAgentId: input.agentId,
        assignedAgentName: input.agentName ?? updated.assignedAgentName ?? null,
        assignedAgentRole: input.actorRole ?? null,
        handoverEvent,
        systemMessage,
        timestamp: handoverEvent.createdAt,
      },
    });

    return { session: updated, handoverEvent, systemMessage, realtimeBroadcasted };
  }

  public async computeLiveAgentWipCount(
    agentId: string,
    dbOrTx?: Pick<RagVectorDbClient, 'query'>,
  ): Promise<number> {
    return computeLiveAgentWipCountQuery(dbOrTx ?? (await this.getDb()), agentId);
  }

  public async syncAgentWipInRedis(
    agentId: string | null | undefined,
  ): Promise<number> {
    return executeSyncAgentWipInRedis(this.getWorkloadDeps(), agentId);
  }

  public async updateAgentPresence(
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
    return executeUpdateAgentPresence(this.getWorkloadDeps(), actor, input);
  }

  public async updateStaffSocketPresence(
    input: InternalStaffSocketPresenceRequest,
  ): Promise<ChatAgentWorkloadDto> {
    return executeUpdateStaffSocketPresence(this.getWorkloadDeps(), input);
  }

  public async getAgentWorkloadRoster(
    channelFilter?: ChatChannel | 'ADMIN_OPS',
  ): Promise<ChatAgentRosterSummaryDto> {
    return executeGetAgentWorkloadRoster(this.getWorkloadDeps(), channelFilter);
  }

  public async selectLeastLoadedAgent(
    channel: ChatChannel,
    dbOrTx?: Pick<RagVectorDbClient, 'query'>,
    options?: { excludeAgentId?: string | null },
  ): Promise<ChatAgentWorkloadDto | null> {
    const eligible = await executeListEligibleOnlineStaff(
      this.getWorkloadDeps(),
      channel,
      dbOrTx,
      { excludeAgentId: options?.excludeAgentId },
    );
    return eligible[0] ?? null;
  }

  public async drainWaitingQueueToStaff(
    agentId: string,
    maxPull = 1,
  ): Promise<ChatSessionDTO[]> {
    return executeDrainWaitingQueueToStaff(this.getWorkloadDeps(), agentId, maxPull);
  }

  public async drainWaitingQueueToAvailableStaff(
    preferredAgentId?: string | null,
    maxPull = 1,
  ): Promise<ChatSessionDTO[]> {
    if (preferredAgentId?.trim()) {
      const drained = await this.drainWaitingQueueToStaff(
        preferredAgentId.trim(),
        maxPull,
      );
      if (drained.length > 0) {
        return drained;
      }
    }
    const candidate = await this.selectLeastLoadedAgent(ChatChannel.STOREFRONT);
    if (!candidate) {
      return [];
    }
    return this.drainWaitingQueueToStaff(candidate.agentId, maxPull);
  }

  public async reassignUnreadAutoAssignedSessionOnSlaTimeout(
    sessionId: string,
    params: {
      slaCutoffIso: string;
      nowIso: string;
      thresholdSeconds: number;
    },
  ): Promise<ChatSessionDTO | null> {
    return executeReassignUnreadAutoAssignedSessionOnSlaTimeout(
      this.getWorkloadDeps(),
      sessionId,
      params,
    );
  }

  public async claimNextPrioritySession(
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
    return executeClaimNextPrioritySession(this.getWorkloadDeps(), actor, options);
  }

  public async sendHumanAgentReply(
    sessionId: string,
    input: {
      content: string;
      agentId: string;
      agentName?: string | null;
      actorRole?: string | null;
      allowedChannels?: readonly ChatChannel[];
      correlationId?: string;
    },
  ): Promise<{
    session: ChatSessionDTO;
    message: ChatMessageDTO;
    realtimeBroadcasted: boolean;
  }> {
    return this.withSessionWriteLock(sessionId, () =>
      this.sendHumanAgentReplyUnlocked(sessionId, input),
    );
  }

  private async sendHumanAgentReplyUnlocked(
    sessionId: string,
    input: Parameters<ChatSessionService['sendHumanAgentReply']>[1],
  ): ReturnType<ChatSessionService['sendHumanAgentReply']> {
    const existing = await this.getSessionRowById(sessionId);
    if (!existing) {
      throw new ChatSessionError(
        404,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy phiên trò chuyện "${sessionId}".`,
      );
    }
    this.assertSessionOwnership(existing, { allowedChannels: input.allowedChannels });

    const db = await this.getDb();
    const message = await db.transaction(async (tx) => {
      await tx.query(
        `UPDATE chat_sessions
         SET status = 'AGENT_HANDLING',
             ai_muted = TRUE,
             customer_can_resume_ai = FALSE,
             assigned_agent_id = COALESCE(assigned_agent_id, $2),
             assigned_agent_name = COALESCE(assigned_agent_name, $3),
             first_agent_reply_at = COALESCE(first_agent_reply_at, NOW()),
             unread_staff_count = 0,
             awaiting_staff_reply = FALSE,
             last_staff_read_at = NOW(),
             updated_at = NOW()
         WHERE id = $1`,
        [sessionId, input.agentId, input.agentName?.trim() || null],
      );

      const msg = await this.appendMessageTx(tx, {
        sessionId,
        senderType: ChatSenderType.HUMAN_AGENT,
        senderId: input.agentId,
        rawContent: input.content,
        traceId: input.correlationId ?? null,
      });
      return {
        ...msg,
        senderName: input.agentName ?? null,
      };
    });

    const updated = this.toSessionDto((await this.getSessionRowById(sessionId)) ?? existing);
    if (updated.assignedAgentId) {
      await this.syncAgentWipInRedis(updated.assignedAgentId);
    }

    const replyTabCounts = await this.computeTabCounts({
      allowedChannels: input.allowedChannels,
      currentAgentId: input.agentId,
    });

    const realtimeBroadcasted = await this.emitRealtimeEvent({
      event: CHAT_SOCKET_EVENTS.MESSAGE,
      sessionId: updated.id,
      channel: updated.channel,
      status: updated.status,
      aiMuted: true,
      notifyAdminQueue: true,
      correlationId: input.correlationId,
      payload: {
        sessionId: updated.id,
        channel: updated.channel,
        status: updated.status,
        aiMuted: true,
        message,
        unreadStaffCount: 0,
        awaitingStaffReply: false,
        lastMessagePreview: message.contentRedacted,
        lastCustomerMessageAt: updated.lastCustomerMessageAt ?? null,
        tabCounts: replyTabCounts,
        timestamp: message.createdAt,
      },
    });

    await this.emitRealtimeEvent({
      event: CHAT_SOCKET_EVENTS.SESSION_UNREAD_UPDATED,
      sessionId: updated.id,
      channel: updated.channel,
      status: updated.status,
      aiMuted: true,
      notifyAdminQueue: true,
      broadcastToSessionRoom: false,
      correlationId: input.correlationId,
      payload: {
        sessionId: updated.id,
        sessionCode: updated.sessionCode,
        channel: updated.channel,
        status: updated.status,
        unreadStaffCount: 0,
        awaitingStaffReply: false,
        lastCustomerMessageAt: updated.lastCustomerMessageAt ?? null,
        lastStaffReadAt: updated.lastStaffReadAt ?? message.createdAt,
        lastMessagePreview: message.contentRedacted,
        actorId: input.agentId,
        tabCounts: replyTabCounts,
        timestamp: message.createdAt,
      },
    });

    return { session: updated, message, realtimeBroadcasted };
  }

  /**
   * Branch A Self-Close (`AUTO_RESOLVED`): Customer confirms AI resolved their issue cleanly.
   */
  public async confirmResolvedByCustomer(
    sessionId: string,
    input: {
      actorId?: string | null;
      actorRole?: string | null;
      satisfied?: boolean;
      note?: string | null;
      correlationId?: string;
    } = {},
    scope: {
      channel?: ChatChannel;
      userId?: string | null;
      guestSessionId?: string | null;
      isSuperAdmin?: boolean;
      requireOwner?: boolean;
    } = {},
  ): Promise<{
    session: ChatSessionDTO;
    handoverEvent: ChatHandoverEventDTO;
    systemMessage: ChatMessageDTO;
    realtimeBroadcasted: boolean;
  }> {
    return this.withSessionWriteLock(sessionId, () =>
      this.confirmResolvedByCustomerUnlocked(sessionId, input, scope),
    );
  }

  private async confirmResolvedByCustomerUnlocked(
    sessionId: string,
    input: Parameters<ChatSessionService['confirmResolvedByCustomer']>[1] = {},
    scope: Parameters<ChatSessionService['confirmResolvedByCustomer']>[2] = {},
  ): ReturnType<ChatSessionService['confirmResolvedByCustomer']> {
    const existing = await this.getSessionRowById(sessionId);
    if (!existing) {
      throw new ChatSessionError(
        404,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy phiên trò chuyện "${sessionId}".`,
      );
    }
    this.assertSessionOwnership(existing, scope);

    const fromStatus = String(existing.status) as ChatSessionStatus;
    const actorId = input.actorId ?? scope.userId ?? scope.guestSessionId ?? 'customer';
    const actorRole = input.actorRole ?? existing.actor_role ?? 'CUSTOMER';
    const reasonText =
      input.note?.trim() ||
      'Khách hàng xác nhận vấn đề đã được trợ lý AI giải quyết (AUTO_RESOLVED).';

    const db = await this.getDb();
    const resolveCleanup = buildResolvedCleanupPatch(existing);
    const { handoverEvent, systemMessage } = await db.transaction(async (tx) => {
      await tx.query(
        `UPDATE chat_sessions
         SET status = 'AUTO_RESOLVED',
             ai_muted = TRUE,
             resolved_at = NOW(),
             closed_at = COALESCE(closed_at, NOW()),
             resolved_by_user_id = $2,
             resolved_by_role = 'SYSTEM_AI',
             unread_staff_count = 0,
             awaiting_staff_reply = FALSE,
             receipt_verification_outcome = CASE
               WHEN $3::boolean THEN NULL
               ELSE receipt_verification_outcome
             END,
             handover_summary_jsonb = COALESCE($4::jsonb, handover_summary_jsonb),
             consecutive_unresolved_turns = 0,
             updated_at = NOW()
         WHERE id = $1`,
        [
          sessionId,
          actorId,
          resolveCleanup.shouldClearReceiptOutcome,
          resolveCleanup.nextHandoverSummaryJson,
        ],
      );

      const evRes = await tx.query<HandoverEventDbRow>(
        `INSERT INTO chat_handover_events (
           id, session_id, event_type, from_status, to_status,
           actor_id, actor_role, reason, created_at
         )
         VALUES ($1, $2, 'AUTO_RESOLVED_BY_AI', $3, 'AUTO_RESOLVED', $4, $5, $6, NOW())
         RETURNING *`,
        [
          `hev_${randomUUID()}`,
          sessionId,
          fromStatus,
          actorId,
          actorRole,
          reasonText,
        ],
      );

      const sysMsg = await this.appendMessageTx(tx, {
        sessionId,
        senderType: ChatSenderType.SYSTEM,
        senderId: actorId,
        rawContent:
          '✓ Cảm ơn quý khách đã xác nhận vấn đề đã được giải quyết. Phiên hỗ trợ tự động đã hoàn tất — TryVibe Fashion Store rất hân hạnh được đồng hành cùng quý khách!',
        encryptRawContent: false,
      });

      return { handoverEvent: mapHandoverRow(evRes.rows[0]), systemMessage: sysMsg };
    });

    await this.cancelAllLifecycleTimers(sessionId);
    if (existing.assigned_agent_id) {
      await this.syncAgentWipInRedis(existing.assigned_agent_id);
    }

    const updated = this.toSessionDto((await this.getSessionRowById(sessionId)) ?? existing);
    const confirmTabCounts = await this.computeTabCounts({
      allowedChannels:
        updated.channel === ChatChannel.STOREFRONT
          ? [ChatChannel.STOREFRONT]
          : undefined,
    });

    const realtimeBroadcasted = await this.emitRealtimeEvent({
      event: CHAT_SOCKET_EVENTS.SESSION_CLOSED,
      sessionId: updated.id,
      channel: updated.channel,
      status: ChatSessionStatus.AUTO_RESOLVED,
      aiMuted: true,
      notifyAdminQueue: true,
      correlationId: input.correlationId,
      payload: {
        sessionId: updated.id,
        sessionCode: updated.sessionCode,
        status: ChatSessionStatus.AUTO_RESOLVED,
        closedBy: actorId,
        resolvedAt: updated.resolvedAt ?? handoverEvent.createdAt,
        resolvedByUserId: updated.resolvedByUserId ?? actorId,
        resolvedByRole: ChatResolvedByRole.SYSTEM_AI,
        unreadStaffCount: 0,
        awaitingStaffReply: false,
        hasPendingManualReconciliation: false,
        tabCounts: confirmTabCounts,
        reason: reasonText,
        handoverEvent,
        systemMessage,
        timestamp: handoverEvent.createdAt,
      },
    });

    await this.emitRealtimeEvent({
      event: CHAT_SOCKET_EVENTS.SESSION_RESOLVED,
      sessionId: updated.id,
      channel: updated.channel,
      status: ChatSessionStatus.AUTO_RESOLVED,
      aiMuted: true,
      notifyAdminQueue: true,
      broadcastToSessionRoom: false,
      correlationId: input.correlationId,
      payload: {
        sessionId: updated.id,
        sessionCode: updated.sessionCode,
        channel: updated.channel,
        status: ChatSessionStatus.AUTO_RESOLVED,
        resolvedAt: updated.resolvedAt ?? handoverEvent.createdAt,
        closedAt: updated.closedAt ?? handoverEvent.createdAt,
        resolvedByUserId: updated.resolvedByUserId ?? actorId,
        resolvedByRole: ChatResolvedByRole.SYSTEM_AI,
        unreadStaffCount: 0,
        awaitingStaffReply: false,
        hasPendingManualReconciliation: false,
        reason: reasonText,
        tabCounts: confirmTabCounts,
        timestamp: handoverEvent.createdAt,
      },
    });

    return { session: updated, handoverEvent, systemMessage, realtimeBroadcasted };
  }

  /**
   * 1-Tap Compound Compensation Resolution Recorder:
   * Persists `compensation_result_jsonb`, logs `COMPENSATION_EXECUTED`, appends `✓ ĐÃ GIẢI QUYẾT`
   * summary SYSTEM message (with order action + voucher code), and resolves session atomically.
   */
  public async recordCompensationResolution(
    sessionId: string,
    input: {
      compensationResult: ChatCompensationResult;
      actorId?: string | null;
      actorRole?: string | null;
      note?: string | null;
      allowedChannels?: readonly ChatChannel[];
      correlationId?: string;
    },
  ): Promise<{
    session: ChatSessionDTO;
    compensationResult: ChatCompensationResult;
    handoverEvent: ChatHandoverEventDTO | null;
    systemMessage: ChatMessageDTO;
    realtimeBroadcasted: boolean;
    idempotentReplay: boolean;
  }> {
    return this.withSessionWriteLock(sessionId, () =>
      this.recordCompensationResolutionUnlocked(sessionId, input),
    );
  }

  private async recordCompensationResolutionUnlocked(
    sessionId: string,
    input: Parameters<ChatSessionService['recordCompensationResolution']>[1],
  ): ReturnType<ChatSessionService['recordCompensationResolution']> {
    const existing = await this.getSessionRowById(sessionId);
    if (!existing) {
      throw new ChatSessionError(
        404,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy phiên trò chuyện "${sessionId}".`,
      );
    }
    this.assertSessionOwnership(existing, { allowedChannels: input.allowedChannels });

    const db = await this.getDb();
    const existingComp = existing.compensation_result_jsonb
      ? parseJsonValue<ChatCompensationResult | null>(
          existing.compensation_result_jsonb,
          null,
        )
      : null;

    if (existingComp) {
      if (
        existingComp.idempotencyKey &&
        input.compensationResult.idempotencyKey &&
        existingComp.idempotencyKey === input.compensationResult.idempotencyKey
      ) {
        const lastSysRes = await db.query<MessageDbRow>(
          `SELECT * FROM chat_messages
           WHERE session_id = $1 AND sender_type = 'SYSTEM'
           ORDER BY seq_no DESC LIMIT 1`,
          [sessionId],
        );
        const existingCrypto = this.resolveSessionCryptoContext(existing);
        const sysMsg = lastSysRes.rows[0]
          ? this.toMessageDto(lastSysRes.rows[0], existingCrypto)
          : await db.transaction(async (tx) =>
              this.appendMessageTx(tx, {
                sessionId,
                senderType: ChatSenderType.SYSTEM,
                senderId: existingComp.executedBy,
                rawContent: '✓ ĐÃ GIẢI QUYẾT',
                encryptRawContent: false,
              }),
            );
        return {
          session: this.toSessionDto(existing),
          compensationResult: existingComp,
          handoverEvent: null,
          systemMessage: sysMsg,
          realtimeBroadcasted: false,
          idempotentReplay: true,
        };
      }
      throw new ChatSessionError(
        409,
        'ALREADY_COMPENSATED',
        'Phiên hỗ trợ này đã được thực thi phương án đền bù trước đó.',
        {
          sessionId,
          existingCompensation: existingComp,
        },
      );
    }

    const comp = input.compensationResult;
    const fromStatus = String(existing.status) as ChatSessionStatus;
    const actorId = input.actorId?.trim() || comp.executedBy || 'admin';
    const actorRole = input.actorRole?.trim() || Role.ORDER_STAFF;

    const summaryLines: string[] = ['✓ ĐÃ GIẢI QUYẾT'];
    if (comp.orderActionSummary?.trim()) {
      summaryLines.push(`• ${comp.orderActionSummary.trim()}`);
    } else if (comp.orderCode) {
      if (comp.actionType === ChatCompensationActionType.RESTORE_ORDER_AND_VOUCHER) {
        summaryLines.push(`• Khôi phục đơn hàng ${comp.orderCode}`);
      } else if (
        comp.actionType === ChatCompensationActionType.REFUND_LATE_PAYMENT_AND_VOUCHER
      ) {
        summaryLines.push(`• Đã khởi tạo hoàn tiền thanh toán trễ cho đơn ${comp.orderCode}`);
      }
    }
    if (comp.voucherCode && comp.voucherAmountVnd > 0) {
      const formattedAmt = new Intl.NumberFormat('vi-VN').format(comp.voucherAmountVnd);
      summaryLines.push(
        `• Đã gửi Voucher đền bù ${formattedAmt}₫ (Mã: ${comp.voucherCode})`,
      );
    }
    if (input.note?.trim()) {
      summaryLines.push(`• Ghi chú: ${input.note.trim()}`);
    }
    const sysContent = summaryLines.join('\n');

    const resolvedByRole = deriveResolvedByRole({ actorRole });
    const compResolveCleanup = buildResolvedCleanupPatch(existing);
    const { handoverEvent, systemMessage } = await db.transaction(async (tx) => {
      await tx.query(
        `UPDATE chat_sessions
         SET compensation_result_jsonb = $2::jsonb,
             status = 'RESOLVED',
             ai_muted = TRUE,
             resolved_at = NOW(),
             closed_at = COALESCE(closed_at, NOW()),
             resolved_by_user_id = $3::text,
             resolved_by_role = $4,
             unread_staff_count = 0,
             awaiting_staff_reply = FALSE,
             receipt_verification_outcome = CASE
               WHEN $5::boolean THEN NULL
               ELSE receipt_verification_outcome
             END,
             handover_summary_jsonb = COALESCE($6::jsonb, handover_summary_jsonb),
             assigned_agent_id = COALESCE(assigned_agent_id, $3::text),
             first_agent_reply_at = COALESCE(first_agent_reply_at, NOW()),
             updated_at = NOW()
         WHERE id = $1`,
        [
          sessionId,
          JSON.stringify(comp),
          actorId,
          resolvedByRole,
          compResolveCleanup.shouldClearReceiptOutcome,
          compResolveCleanup.nextHandoverSummaryJson,
        ],
      );

      const evRes = await tx.query<HandoverEventDbRow>(
        `INSERT INTO chat_handover_events (
           id, session_id, event_type, from_status, to_status,
           actor_id, actor_role, reason, created_at
         )
         VALUES ($1, $2, 'COMPENSATION_EXECUTED', $3, 'RESOLVED', $4, $5, $6, NOW())
         RETURNING *`,
        [
          `hev_${randomUUID()}`,
          sessionId,
          fromStatus,
          actorId,
          actorRole,
          (input.note?.trim() || sysContent).slice(0, 480),
        ],
      );

      const sysMsg = await this.appendMessageTx(tx, {
        sessionId,
        senderType: ChatSenderType.SYSTEM,
        senderId: actorId,
        rawContent: sysContent,
        encryptRawContent: false,
      });

      return { handoverEvent: mapHandoverRow(evRes.rows[0]), systemMessage: sysMsg };
    });

    await this.cancelAllLifecycleTimers(sessionId);
    if (existing.assigned_agent_id) {
      await this.syncAgentWipInRedis(existing.assigned_agent_id);
    }
    if (actorId && actorId !== existing.assigned_agent_id) {
      await this.syncAgentWipInRedis(actorId);
    }

    const updated = this.toSessionDto((await this.getSessionRowById(sessionId)) ?? existing);
    const compTabCounts = await this.computeTabCounts({
      allowedChannels: input.allowedChannels,
      currentAgentId: actorId,
    });

    const msgEmitted = await this.emitRealtimeEvent({
      event: CHAT_SOCKET_EVENTS.MESSAGE,
      sessionId: updated.id,
      channel: updated.channel,
      status: ChatSessionStatus.RESOLVED,
      aiMuted: true,
      notifyAdminQueue: true,
      correlationId: input.correlationId,
      payload: {
        sessionId: updated.id,
        channel: updated.channel,
        status: ChatSessionStatus.RESOLVED,
        aiMuted: true,
        message: systemMessage,
        compensationResult: comp,
        unreadStaffCount: 0,
        awaitingStaffReply: false,
        tabCounts: compTabCounts,
        timestamp: systemMessage.createdAt,
      },
    });

    const closedEmitted = await this.emitRealtimeEvent({
      event: CHAT_SOCKET_EVENTS.SESSION_CLOSED,
      sessionId: updated.id,
      channel: updated.channel,
      status: ChatSessionStatus.RESOLVED,
      aiMuted: true,
      notifyAdminQueue: true,
      correlationId: input.correlationId,
      payload: {
        sessionId: updated.id,
        sessionCode: updated.sessionCode,
        status: ChatSessionStatus.RESOLVED,
        closedBy: actorId,
        resolvedAt: updated.resolvedAt ?? handoverEvent.createdAt,
        resolvedByUserId: updated.resolvedByUserId ?? actorId,
        resolvedByRole: updated.resolvedByRole ?? resolvedByRole,
        unreadStaffCount: 0,
        awaitingStaffReply: false,
        hasPendingManualReconciliation: false,
        tabCounts: compTabCounts,
        reason: input.note?.trim() || 'COMPENSATION_EXECUTED',
        compensationResult: comp,
        handoverEvent,
        systemMessage,
        timestamp: handoverEvent.createdAt,
      },
    });

    await this.emitRealtimeEvent({
      event: CHAT_SOCKET_EVENTS.SESSION_RESOLVED,
      sessionId: updated.id,
      channel: updated.channel,
      status: ChatSessionStatus.RESOLVED,
      aiMuted: true,
      notifyAdminQueue: true,
      broadcastToSessionRoom: false,
      correlationId: input.correlationId,
      payload: {
        sessionId: updated.id,
        sessionCode: updated.sessionCode,
        channel: updated.channel,
        status: ChatSessionStatus.RESOLVED,
        resolvedAt: updated.resolvedAt ?? handoverEvent.createdAt,
        closedAt: updated.closedAt ?? handoverEvent.createdAt,
        resolvedByUserId: updated.resolvedByUserId ?? actorId,
        resolvedByRole: updated.resolvedByRole ?? resolvedByRole,
        unreadStaffCount: 0,
        awaitingStaffReply: false,
        hasPendingManualReconciliation: false,
        reason: input.note?.trim() || 'COMPENSATION_EXECUTED',
        tabCounts: compTabCounts,
        timestamp: handoverEvent.createdAt,
      },
    });

    return {
      session: updated,
      compensationResult: comp,
      handoverEvent,
      systemMessage,
      realtimeBroadcasted: msgEmitted || closedEmitted,
      idempotentReplay: false,
    };
  }

  public async releaseToAi(
    sessionId: string,
    input: {
      actorId: string;
      actorRole?: string | null;
      reason?: string | null;
      allowedChannels?: readonly ChatChannel[];
      correlationId?: string;
    },
  ): Promise<{
    session: ChatSessionDTO;
    handoverEvent: ChatHandoverEventDTO;
    systemMessage: ChatMessageDTO;
    realtimeBroadcasted: boolean;
  }> {
    return this.withSessionWriteLock(sessionId, () =>
      this.releaseToAiUnlocked(sessionId, input),
    );
  }

  private async releaseToAiUnlocked(
    sessionId: string,
    input: Parameters<ChatSessionService['releaseToAi']>[1],
  ): ReturnType<ChatSessionService['releaseToAi']> {
    const existing = await this.getSessionRowById(sessionId);
    if (!existing) {
      throw new ChatSessionError(
        404,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy phiên trò chuyện "${sessionId}".`,
      );
    }
    this.assertSessionOwnership(existing, { allowedChannels: input.allowedChannels });

    if (existing.handover_locked_one_way) {
      throw new ChatSessionError(
        409,
        'HANDOVER_LOCKED_ONE_WAY',
        'Phiên khiếu nại/đối soát nhạy cảm đã bị khóa bàn giao một chiều — không thể trả lại cho AI tự động.',
        {
          sessionId,
          handoverLockedOneWay: true,
          handoverLockReason: existing.handover_lock_reason ?? null,
        },
      );
    }

    const fromStatus = String(existing.status) as ChatSessionStatus;
    const db = await this.getDb();
    const { handoverEvent, systemMessage } = await db.transaction(async (tx) => {
      await tx.query(
        `UPDATE chat_sessions
         SET status = 'ACTIVE',
             ai_muted = FALSE,
             customer_can_resume_ai = FALSE,
             handover_intent_trigger = NULL,
             escalation_reason = NULL,
             assigned_agent_id = NULL,
             assigned_agent_name = NULL,
             auto_assigned_by_round_robin = FALSE,
             unread_staff_count = 0,
             awaiting_staff_reply = FALSE,
             updated_at = NOW()
         WHERE id = $1`,
        [sessionId],
      );

      const evRes = await tx.query<HandoverEventDbRow>(
        `INSERT INTO chat_handover_events (
           id, session_id, event_type, from_status, to_status,
           actor_id, actor_role, reason, created_at
         )
         VALUES ($1, $2, 'RELEASED_TO_AI', $3, 'ACTIVE', $4, $5, $6, NOW())
         RETURNING *`,
        [
          `hev_${randomUUID()}`,
          sessionId,
          fromStatus,
          input.actorId,
          input.actorRole ?? Role.ORDER_STAFF,
          input.reason ?? 'Nhân viên hoàn tất hỗ trợ và bàn giao phiên lại cho AI.',
        ],
      );

      const sysMsg = await this.appendMessageTx(tx, {
        sessionId,
        senderType: ChatSenderType.SYSTEM,
        senderId: input.actorId,
        rawContent:
          'Nhân viên tư vấn đã hoàn tất hỗ trợ. Cố vấn AI TryVibe Fashion Store đã sẵn sàng tiếp tục đồng hành cùng quý khách.',
        encryptRawContent: false,
      });

      return { handoverEvent: mapHandoverRow(evRes.rows[0]), systemMessage: sysMsg };
    });

    await this.cancelAllLifecycleTimers(sessionId);
    if (existing.assigned_agent_id) {
      await this.syncAgentWipInRedis(existing.assigned_agent_id);
    }
    if (input.actorId && input.actorId !== existing.assigned_agent_id) {
      await this.syncAgentWipInRedis(input.actorId);
    }

    const updated = this.toSessionDto((await this.getSessionRowById(sessionId)) ?? existing);

    const realtimeBroadcasted = await this.emitRealtimeEvent({
      event: CHAT_SOCKET_EVENTS.HANDOVER_RELEASED,
      sessionId: updated.id,
      channel: updated.channel,
      status: ChatSessionStatus.ACTIVE,
      aiMuted: false,
      notifyAdminQueue: true,
      correlationId: input.correlationId,
      payload: {
        sessionId: updated.id,
        sessionCode: updated.sessionCode,
        status: ChatSessionStatus.ACTIVE,
        aiMuted: false,
        releasedBy: input.actorId,
        reason: input.reason ?? null,
        handoverEvent,
        systemMessage,
        timestamp: handoverEvent.createdAt,
      },
    });

    return { session: updated, handoverEvent, systemMessage, realtimeBroadcasted };
  }

  public async resolveSessionByStaffOrAdmin(
    sessionId: string,
    input: {
      actorId: string;
      actorRole?: string | null;
      resolvedByRole?: ChatResolvedByRole | string | null;
      reason?: string | null;
      forceClose?: boolean;
      autoDrainQueue?: boolean;
      allowedChannels?: readonly ChatChannel[];
      correlationId?: string;
    },
  ): Promise<{
    session: ChatSessionDTO;
    handoverEvent: ChatHandoverEventDTO;
    systemMessage: ChatMessageDTO;
    realtimeBroadcasted: boolean;
    tabCounts: AdminChatbotTabCounts;
    resolvedAt: string | null;
    resolvedByUserId: string | null;
    resolvedByRole: ChatResolvedByRole;
  }> {
    return this.closeSession(sessionId, input);
  }

  public async closeSession(
    sessionId: string,
    input: {
      actorId: string;
      actorRole?: string | null;
      resolvedByRole?: ChatResolvedByRole | string | null;
      reason?: string | null;
      forceClose?: boolean;
      autoDrainQueue?: boolean;
      allowedChannels?: readonly ChatChannel[];
      correlationId?: string;
    },
  ): Promise<{
    session: ChatSessionDTO;
    handoverEvent: ChatHandoverEventDTO;
    systemMessage: ChatMessageDTO;
    realtimeBroadcasted: boolean;
    tabCounts: AdminChatbotTabCounts;
    resolvedAt: string | null;
    resolvedByUserId: string | null;
    resolvedByRole: ChatResolvedByRole;
  }> {
    return this.withSessionWriteLock(sessionId, () =>
      this.closeSessionUnlocked(sessionId, input),
    );
  }

  private async closeSessionUnlocked(
    sessionId: string,
    input: Parameters<ChatSessionService['closeSession']>[1],
  ): ReturnType<ChatSessionService['closeSession']> {
    const existing = await this.getSessionRowById(sessionId);
    if (!existing) {
      throw new ChatSessionError(
        404,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy phiên trò chuyện "${sessionId}".`,
      );
    }
    this.assertSessionOwnership(existing, { allowedChannels: input.allowedChannels });

    const fromStatus = String(existing.status) as ChatSessionStatus;
    const eventType = input.forceClose
      ? ChatHandoverEventType.FORCE_CLOSED
      : ChatHandoverEventType.SESSION_RESOLVED;
    const resolvedByRole = deriveResolvedByRole({
      explicitRole: input.resolvedByRole,
      actorRole: input.actorRole,
    });
    const resolveCleanup = buildResolvedCleanupPatch(existing);

    const db = await this.getDb();
    const { handoverEvent, systemMessage } = await db.transaction(async (tx) => {
      await tx.query(
        `UPDATE chat_sessions
         SET status = 'RESOLVED',
             ai_muted = TRUE,
             resolved_at = NOW(),
             closed_at = COALESCE(closed_at, NOW()),
             resolved_by_user_id = $2,
             resolved_by_role = $3,
             unread_staff_count = 0,
             awaiting_staff_reply = FALSE,
             receipt_verification_outcome = CASE
               WHEN $4::boolean THEN NULL
               ELSE receipt_verification_outcome
             END,
             handover_summary_jsonb = COALESCE($5::jsonb, handover_summary_jsonb),
             updated_at = NOW()
         WHERE id = $1`,
        [
          sessionId,
          input.actorId,
          resolvedByRole,
          resolveCleanup.shouldClearReceiptOutcome,
          resolveCleanup.nextHandoverSummaryJson,
        ],
      );

      const evRes = await tx.query<HandoverEventDbRow>(
        `INSERT INTO chat_handover_events (
           id, session_id, event_type, from_status, to_status,
           actor_id, actor_role, reason, created_at
         )
         VALUES ($1, $2, $3, $4, 'RESOLVED', $5, $6, $7, NOW())
         RETURNING *`,
        [
          `hev_${randomUUID()}`,
          sessionId,
          eventType,
          fromStatus,
          input.actorId,
          input.actorRole ?? resolvedByRole,
          input.reason ?? 'Phiên trò chuyện đã được giải quyết và đóng.',
        ],
      );

      const sysMsg = await this.appendMessageTx(tx, {
        sessionId,
        senderType: ChatSenderType.SYSTEM,
        senderId: input.actorId,
        rawContent: 'Phiên hỗ trợ đã kết thúc. Cảm ơn quý khách đã liên hệ TryVibe Fashion Store.',
        encryptRawContent: false,
      });

      return { handoverEvent: mapHandoverRow(evRes.rows[0]), systemMessage: sysMsg };
    });

    await this.cancelAllLifecycleTimers(sessionId);
    if (existing.assigned_agent_id) {
      await this.syncAgentWipInRedis(existing.assigned_agent_id);
    }
    if (input.autoDrainQueue !== false && input.actorId !== 'test-cleanup') {
      await this.drainWaitingQueueToAvailableStaff(
        existing.assigned_agent_id ?? input.actorId,
        1,
      );
    }

    const updated = this.toSessionDto((await this.getSessionRowById(sessionId)) ?? existing);
    const tabCounts = await this.computeTabCounts({
      allowedChannels: input.allowedChannels,
      currentAgentId: input.actorId,
    });

    const closedEmitted = await this.emitRealtimeEvent({
      event: CHAT_SOCKET_EVENTS.SESSION_CLOSED,
      sessionId: updated.id,
      channel: updated.channel,
      status: ChatSessionStatus.RESOLVED,
      aiMuted: true,
      notifyAdminQueue: true,
      correlationId: input.correlationId,
      payload: {
        sessionId: updated.id,
        sessionCode: updated.sessionCode,
        status: ChatSessionStatus.RESOLVED,
        closedBy: input.actorId,
        resolvedAt: updated.resolvedAt ?? handoverEvent.createdAt,
        resolvedByUserId: updated.resolvedByUserId ?? input.actorId,
        resolvedByRole: updated.resolvedByRole ?? resolvedByRole,
        unreadStaffCount: 0,
        awaitingStaffReply: false,
        hasPendingManualReconciliation: false,
        tabCounts,
        reason: input.reason ?? null,
        handoverEvent,
        systemMessage,
        timestamp: handoverEvent.createdAt,
      },
    });

    const resolvedEmitted = await this.emitRealtimeEvent({
      event: CHAT_SOCKET_EVENTS.SESSION_RESOLVED,
      sessionId: updated.id,
      channel: updated.channel,
      status: ChatSessionStatus.RESOLVED,
      aiMuted: true,
      notifyAdminQueue: true,
      broadcastToSessionRoom: false,
      correlationId: input.correlationId,
      payload: {
        sessionId: updated.id,
        sessionCode: updated.sessionCode,
        channel: updated.channel,
        status: ChatSessionStatus.RESOLVED,
        resolvedAt: updated.resolvedAt ?? handoverEvent.createdAt,
        closedAt: updated.closedAt ?? handoverEvent.createdAt,
        resolvedByUserId: updated.resolvedByUserId ?? input.actorId,
        resolvedByRole: updated.resolvedByRole ?? resolvedByRole,
        unreadStaffCount: 0,
        awaitingStaffReply: false,
        hasPendingManualReconciliation: false,
        reason: input.reason ?? null,
        tabCounts,
        timestamp: handoverEvent.createdAt,
      },
    });

    return {
      session: updated,
      handoverEvent,
      systemMessage,
      realtimeBroadcasted: closedEmitted || resolvedEmitted,
      tabCounts,
      resolvedAt: updated.resolvedAt ?? null,
      resolvedByUserId: updated.resolvedByUserId ?? input.actorId,
      resolvedByRole: updated.resolvedByRole ?? resolvedByRole,
    };
  }

  public async flagAbuse(
    sessionId: string,
    input: {
      actorId: string;
      actorRole?: string | null;
      reason: string;
      forceClose?: boolean;
      correlationId?: string;
    },
  ): Promise<{
    session: ChatSessionDTO;
    handoverEvent: ChatHandoverEventDTO;
    systemMessage: ChatMessageDTO;
    realtimeBroadcasted: boolean;
  }> {
    return this.withSessionWriteLock(sessionId, () =>
      this.flagAbuseUnlocked(sessionId, input),
    );
  }

  private async flagAbuseUnlocked(
    sessionId: string,
    input: Parameters<ChatSessionService['flagAbuse']>[1],
  ): ReturnType<ChatSessionService['flagAbuse']> {
    const existing = await this.getSessionRowById(sessionId);
    if (!existing) {
      throw new ChatSessionError(
        404,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy phiên trò chuyện "${sessionId}".`,
      );
    }

    const fromStatus = String(existing.status) as ChatSessionStatus;
    const abuseCleanup = buildResolvedCleanupPatch(existing);
    const db = await this.getDb();
    const { handoverEvent, systemMessage } = await db.transaction(async (tx) => {
      await tx.query(
        `UPDATE chat_sessions
         SET status = 'FLAGGED_ABUSE',
             ai_muted = TRUE,
             closed_at = COALESCE(closed_at, NOW()),
             unread_staff_count = 0,
             awaiting_staff_reply = FALSE,
             receipt_verification_outcome = CASE
               WHEN $3::boolean THEN NULL
               ELSE receipt_verification_outcome
             END,
             handover_summary_jsonb = COALESCE($4::jsonb, handover_summary_jsonb),
             escalation_reason = $2,
             updated_at = NOW()
         WHERE id = $1`,
        [
          sessionId,
          input.reason.trim(),
          abuseCleanup.shouldClearReceiptOutcome,
          abuseCleanup.nextHandoverSummaryJson,
        ],
      );

      const evRes = await tx.query<HandoverEventDbRow>(
        `INSERT INTO chat_handover_events (
           id, session_id, event_type, from_status, to_status,
           actor_id, actor_role, reason, created_at
         )
         VALUES ($1, $2, 'FORCE_CLOSED', $3, 'FLAGGED_ABUSE', $4, $5, $6, NOW())
         RETURNING *`,
        [
          `hev_${randomUUID()}`,
          sessionId,
          fromStatus,
          input.actorId,
          input.actorRole ?? Role.SUPER_ADMIN,
          input.reason.trim(),
        ],
      );

      const sysMsg = await this.appendMessageTx(tx, {
        sessionId,
        senderType: ChatSenderType.SYSTEM,
        senderId: input.actorId,
        rawContent:
          'Phiên trò chuyện đã bị khóa bởi bộ phận quản trị an toàn hệ thống (FLAGGED_ABUSE).',
        encryptRawContent: false,
      });

      return { handoverEvent: mapHandoverRow(evRes.rows[0]), systemMessage: sysMsg };
    });

    await this.cancelAllLifecycleTimers(sessionId);
    if (existing.assigned_agent_id) {
      await this.syncAgentWipInRedis(existing.assigned_agent_id);
    }

    const updated = this.toSessionDto((await this.getSessionRowById(sessionId)) ?? existing);

    const realtimeBroadcasted = await this.emitRealtimeEvent({
      event: CHAT_SOCKET_EVENTS.SESSION_CLOSED,
      sessionId: updated.id,
      channel: updated.channel,
      status: ChatSessionStatus.FLAGGED_ABUSE,
      aiMuted: true,
      notifyAdminQueue: true,
      correlationId: input.correlationId,
      payload: {
        sessionId: updated.id,
        sessionCode: updated.sessionCode,
        status: ChatSessionStatus.FLAGGED_ABUSE,
        closedBy: input.actorId,
        reason: input.reason.trim(),
        handoverEvent,
        systemMessage,
        timestamp: handoverEvent.createdAt,
      },
    });

    return { session: updated, handoverEvent, systemMessage, realtimeBroadcasted };
  }

  private async executeAlreadyPaidAutoResolve(params: {
    sessionId: string;
    existingRow: SessionDbRow;
    channel: ChatChannel;
    orderCode: string | null;
    orderStatus: string | null;
    amountVnd: number | null;
    correlationId?: string;
  }): Promise<{
    handoverEvent: ChatHandoverEventDTO;
    assistantMessage: ChatMessageDTO;
    realtimeBroadcasted: boolean;
  }> {
    const db = await this.getDb();
    const fromStatus = String(params.existingRow.status) as ChatSessionStatus;
    const reasonText = `Đối chiếu ERP xác nhận đơn hàng${params.orderCode ? ` ${formatOrderCodeHash(params.orderCode)}` : ''} đã thanh toán đầy đủ (ALREADY_PAID_IN_ERP) — AI tự động giải quyết và đóng phiên.`;
    const replyText = buildAlreadyPaidInErpMessageVi(
      params.orderCode,
      params.orderStatus,
      params.amountVnd,
    );

    const { handoverEvent, assistantMessage } = await db.transaction(async (tx) => {
      await tx.query(
        `UPDATE chat_sessions
         SET status = 'AUTO_RESOLVED',
             resolved_at = NOW(),
             closed_at = COALESCE(closed_at, NOW()),
             resolved_by_user_id = 'system-receipt-verification',
             resolved_by_role = 'SYSTEM_AI',
             unread_staff_count = 0,
             awaiting_staff_reply = FALSE,
             receipt_verification_outcome = $2,
             handover_locked_one_way = FALSE,
             ai_muted = FALSE,
             last_ai_confidence = 0.960,
             consecutive_unresolved_turns = 0,
             updated_at = NOW()
         WHERE id = $1`,
        [params.sessionId, ReceiptVerificationOutcome.ALREADY_PAID_AUTO_RESOLVED],
      );

      const evRes = await tx.query<HandoverEventDbRow>(
        `INSERT INTO chat_handover_events (
           id, session_id, event_type, from_status, to_status,
           actor_id, actor_role, reason, created_at
         )
         VALUES ($1, $2, $3, $4, 'AUTO_RESOLVED', 'system-receipt-verification', 'SYSTEM', $5, NOW())
         RETURNING *`,
        [
          `hev_${randomUUID()}`,
          params.sessionId,
          ChatHandoverEventType.AUTO_RESOLVED_BY_AI,
          fromStatus,
          reasonText,
        ],
      );

      const msg = await this.appendMessageTx(tx, {
        sessionId: params.sessionId,
        senderType: ChatSenderType.AI_ASSISTANT,
        senderId: 'silent-erp-crosscheck:v3',
        rawContent: replyText,
        intentDetected: 'PAYMENT_ALREADY_PAID_IN_ERP',
        confidenceScore: 0.96,
        ragStatus: ChatRagStatus.SKIPPED,
        modelName: 'silent-erp-crosscheck:v3',
        traceId: params.correlationId ?? null,
        encryptRawContent: false,
      });

      return { handoverEvent: mapHandoverRow(evRes.rows[0]), assistantMessage: msg };
    });

    await this.cancelAllLifecycleTimers(params.sessionId);

    const msgEmitted = await this.emitRealtimeEvent({
      event: CHAT_SOCKET_EVENTS.MESSAGE,
      sessionId: params.sessionId,
      channel: params.channel,
      status: ChatSessionStatus.AUTO_RESOLVED,
      aiMuted: false,
      notifyAdminQueue: false,
      correlationId: params.correlationId,
      payload: {
        sessionId: params.sessionId,
        channel: params.channel,
        status: ChatSessionStatus.AUTO_RESOLVED,
        aiMuted: false,
        receiptVerificationOutcome: ReceiptVerificationOutcome.ALREADY_PAID_AUTO_RESOLVED,
        message: assistantMessage,
        timestamp: assistantMessage.createdAt,
      },
    });

    const closedEmitted = await this.emitRealtimeEvent({
      event: CHAT_SOCKET_EVENTS.SESSION_CLOSED,
      sessionId: params.sessionId,
      channel: params.channel,
      status: ChatSessionStatus.AUTO_RESOLVED,
      aiMuted: false,
      notifyAdminQueue: false,
      correlationId: params.correlationId,
      payload: {
        sessionId: params.sessionId,
        sessionCode: String(params.existingRow.session_code),
        status: ChatSessionStatus.AUTO_RESOLVED,
        aiMuted: false,
        handoverLockedOneWay: false,
        receiptVerificationOutcome: ReceiptVerificationOutcome.ALREADY_PAID_AUTO_RESOLVED,
        closedBy: 'system-receipt-verification',
        reason: reasonText,
        handoverEvent,
        timestamp: handoverEvent.createdAt,
      },
    });

    return {
      handoverEvent,
      assistantMessage,
      realtimeBroadcasted: msgEmitted || closedEmitted,
    };
  }

  private async executeAbuseSessionLock(params: {
    sessionId: string;
    existingRow: SessionDbRow;
    channel: ChatChannel;
    snapshot?: AbuseStrikeSnapshot | null;
    reason: string;
    actorId?: string | null;
    actorRole?: string | null;
    correlationId?: string;
  }): Promise<{
    handoverEvent: ChatHandoverEventDTO | null;
    systemMessage: ChatMessageDTO | null;
    realtimeBroadcasted: boolean;
  }> {
    const db = await this.getDb();
    const fromStatus = String(params.existingRow.status) as ChatSessionStatus;
    const cooldownUntil =
      params.snapshot?.cooldownUntil ?? toNullableIso(params.existingRow.abuse_cooldown_until);
    const lockedNoticeText = buildAbuseSessionLockedMessageVi(
      params.snapshot,
      cooldownUntil,
    );
    const actorId = params.actorId ?? 'system-abuse-guard';
    const actorRole = params.actorRole ?? 'SYSTEM';

    const outcome = await db.transaction(async (tx) => {
      await tx.query(
        `UPDATE chat_sessions
         SET status = 'FLAGGED_ABUSE',
             ai_muted = TRUE,
             handover_locked_one_way = FALSE,
             closed_at = COALESCE(closed_at, NOW()),
             unread_staff_count = 0,
             awaiting_staff_reply = FALSE,
             escalation_reason = $2,
             receipt_verification_outcome = $3,
             abuse_restriction_level = $4,
             abuse_cooldown_until = $5::timestamptz,
             abuse_strike_snapshot_jsonb = COALESCE($6::jsonb, abuse_strike_snapshot_jsonb),
             updated_at = NOW()
         WHERE id = $1`,
        [
          params.sessionId,
          params.reason,
          ReceiptVerificationOutcome.FRAUD_OR_ABUSE_BLOCKED,
          AbuseRestrictionLevel.SESSION_LOCKED,
          cooldownUntil,
          params.snapshot ? JSON.stringify(params.snapshot) : null,
        ],
      );

      if (fromStatus === ChatSessionStatus.FLAGGED_ABUSE) {
        return { ev: null, sysMsg: null };
      }

      const evRes = await tx.query<HandoverEventDbRow>(
        `INSERT INTO chat_handover_events (
           id, session_id, event_type, from_status, to_status,
           actor_id, actor_role, reason, created_at
         )
         VALUES ($1, $2, $3, $4, 'FLAGGED_ABUSE', $5, $6, $7, NOW())
         RETURNING *`,
        [
          `hev_${randomUUID()}`,
          params.sessionId,
          ChatHandoverEventType.ABUSE_SESSION_LOCKED,
          fromStatus,
          actorId,
          actorRole,
          params.reason,
        ],
      );

      const sysMsg = await this.appendMessageTx(tx, {
        sessionId: params.sessionId,
        senderType: ChatSenderType.SYSTEM,
        senderId: actorId,
        rawContent: lockedNoticeText,
        encryptRawContent: false,
      });

      return { ev: mapHandoverRow(evRes.rows[0]), sysMsg };
    });

    await this.cancelAllLifecycleTimers(params.sessionId);
    if (params.existingRow.assigned_agent_id) {
      await this.syncAgentWipInRedis(params.existingRow.assigned_agent_id);
    }

    const realtimeBroadcasted = await this.emitRealtimeEvent({
      event: CHAT_SOCKET_EVENTS.SESSION_CLOSED,
      sessionId: params.sessionId,
      channel: params.channel,
      status: ChatSessionStatus.FLAGGED_ABUSE,
      aiMuted: true,
      notifyAdminQueue: false,
      correlationId: params.correlationId,
      payload: {
        sessionId: params.sessionId,
        sessionCode: String(params.existingRow.session_code),
        status: ChatSessionStatus.FLAGGED_ABUSE,
        aiMuted: true,
        handoverLockedOneWay: false,
        receiptVerificationOutcome: ReceiptVerificationOutcome.FRAUD_OR_ABUSE_BLOCKED,
        abuseRestrictionLevel: AbuseRestrictionLevel.SESSION_LOCKED,
        abuseCooldownUntil: cooldownUntil,
        abuseStrikeSnapshot: params.snapshot ?? null,
        closedBy: actorId,
        reason: params.reason,
        ...(outcome.ev ? { handoverEvent: outcome.ev } : {}),
        ...(outcome.sysMsg ? { systemMessage: outcome.sysMsg, message: outcome.sysMsg } : {}),
        timestamp: outcome.sysMsg?.createdAt ?? new Date().toISOString(),
      },
    });

    return {
      handoverEvent: outcome.ev,
      systemMessage: outcome.sysMsg,
      realtimeBroadcasted,
    };
  }

  public async updateSessionAbuseState(
    sessionId: string,
    input: {
      abuseStrikeSnapshot: AbuseStrikeSnapshot;
      closeSessionAsAbuse?: boolean;
      reason?: string | null;
      actorId?: string | null;
      actorRole?: string | null;
      correlationId?: string;
    },
    scope: {
      allowedChannels?: readonly ChatChannel[];
    } = {},
  ): Promise<{
    session: ChatSessionDTO;
    abuseStrikeSnapshot: AbuseStrikeSnapshot;
    closedAsAbuse: boolean;
    handoverEvent: ChatHandoverEventDTO | null;
    systemMessage: ChatMessageDTO | null;
    realtimeBroadcasted: boolean;
  }> {
    return this.withSessionWriteLock(sessionId, () =>
      this.updateSessionAbuseStateUnlocked(sessionId, input, scope),
    );
  }

  private async updateSessionAbuseStateUnlocked(
    sessionId: string,
    input: Parameters<ChatSessionService['updateSessionAbuseState']>[1],
    scope: Parameters<ChatSessionService['updateSessionAbuseState']>[2] = {},
  ): ReturnType<ChatSessionService['updateSessionAbuseState']> {
    const existing = await this.getSessionRowById(sessionId);
    if (!existing) {
      throw new ChatSessionError(
        404,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy phiên trò chuyện "${sessionId}".`,
      );
    }
    if (scope.allowedChannels && scope.allowedChannels.length > 0) {
      this.assertSessionOwnership(existing, {
        allowedChannels: scope.allowedChannels,
      });
    }

    const snapshot = AbuseStrikeSnapshotSchema.parse(input.abuseStrikeSnapshot);
    const shouldCloseAsAbuse =
      Boolean(input.closeSessionAsAbuse) ||
      snapshot.restrictionLevel === AbuseRestrictionLevel.SESSION_LOCKED;
    const reasonText =
      input.reason?.trim() ||
      (snapshot.reasonCode
        ? `Giới hạn phiên tự động bởi Abuse Guard (${snapshot.reasonCode}).`
        : 'Giới hạn phiên tự động do vi phạm kiểm định chứng từ nhiều lần.');

    const db = await this.getDb();

    let handoverEvent: ChatHandoverEventDTO | null = null;
    let systemMessage: ChatMessageDTO | null = null;
    let realtimeBroadcasted = false;

    if (shouldCloseAsAbuse) {
      const lockOutcome = await this.executeAbuseSessionLock({
        sessionId,
        existingRow: existing,
        channel: String(existing.channel) as ChatChannel,
        snapshot,
        reason: reasonText,
        actorId: input.actorId ?? 'system-abuse-guard',
        actorRole: input.actorRole ?? 'SYSTEM',
        correlationId: input.correlationId,
      });
      handoverEvent = lockOutcome.handoverEvent;
      systemMessage = lockOutcome.systemMessage;
      realtimeBroadcasted = lockOutcome.realtimeBroadcasted;
    } else {
      const nextOutcome =
        snapshot.restrictionLevel === AbuseRestrictionLevel.UPLOAD_COOLDOWN
          ? ReceiptVerificationOutcome.FRAUD_OR_ABUSE_BLOCKED
          : null;
      await db.query(
        `UPDATE chat_sessions
         SET abuse_strike_snapshot_jsonb = $2::jsonb,
             abuse_restriction_level = $3,
             abuse_cooldown_until = $4::timestamptz,
             receipt_verification_outcome = COALESCE($5, receipt_verification_outcome),
             updated_at = NOW()
         WHERE id = $1`,
        [
          sessionId,
          JSON.stringify(snapshot),
          snapshot.restrictionLevel,
          snapshot.cooldownUntil,
          nextOutcome,
        ],
      );
      if (snapshot.restrictionLevel === AbuseRestrictionLevel.UPLOAD_COOLDOWN) {
        await this.cancelWaitingEvidenceTimers(sessionId);
      }
    }

    const updated = this.toSessionDto((await this.getSessionRowById(sessionId)) ?? existing);

    return {
      session: updated,
      abuseStrikeSnapshot: snapshot,
      closedAsAbuse: shouldCloseAsAbuse,
      handoverEvent,
      systemMessage,
      realtimeBroadcasted,
    };
  }

  public async unmaskSessionPii(
    sessionId: string,
    input: {
      actorId: string;
      actorRoles: readonly string[];
      mfaVerified: boolean;
      auditLogId: string;
      reason: string;
      messageIds?: readonly string[];
    },
  ) {
    return executeUnmaskSessionPii({
      db: await this.getDb(),
      cryptoEngine: this.cryptoEngine,
      piiEncryptionSecret: this.config.piiEncryptionSecret,
      sessionId,
      existing: await this.getSessionRowById(sessionId),
      input,
    });
  }

  public async shredSessionPiiDek(
    sessionId: string,
    input: {
      actorId: string;
      actorRoles: readonly string[];
      mfaVerified: boolean;
      auditLogId: string;
      reason: string;
      purgeReceiptImages?: boolean;
    },
  ) {
    return this.withSessionWriteLock(sessionId, async () =>
      executeShredSessionPiiDekUnlocked({
        db: await this.getDb(),
        sessionId,
        existing: await this.getSessionRowById(sessionId),
        input,
      }),
    );
  }

  public async cryptoShredSession(
    sessionId: string,
    input: Parameters<ChatSessionService['shredSessionPiiDek']>[1],
  ): ReturnType<ChatSessionService['shredSessionPiiDek']> {
    return this.shredSessionPiiDek(sessionId, input);
  }

  public async attachReceiptToSession(
    sessionId: string,
    input: AttachReceiptInput,
    scope: AttachmentAccessScope = {},
  ): Promise<AttachReceiptResult> {
    const endUserOp = this.beginInFlightUserChatOp();
    try {
      return await this.withSessionWriteLock(sessionId, () =>
        executeAttachReceiptToSession(
          this.getReceiptForensicsDeps(),
          sessionId,
          input,
          scope,
        ),
      );
    } catch (err) {
      if (isPgliteOrPostgresCorruptionError(err)) {
        await this.ragService.verifyAndHealChatbotTables({ triggerError: err });
      }
      throw err;
    } finally {
      endUserOp();
    }
  }

  public async getSessionAttachment(
    sessionId: string,
    attachmentId: string,
    scope: AttachmentAccessScope = {},
  ) {
    return executeGetSessionAttachment(
      this.getReceiptForensicsDeps(),
      sessionId,
      attachmentId,
      scope,
    );
  }

  public async getMessageAttachmentByIndex(
    messageId: string,
    attachmentIdx: number,
    scope: AttachmentAccessScope = {},
  ) {
    return executeGetMessageAttachmentByIndex(
      this.getReceiptForensicsDeps(),
      messageId,
      attachmentIdx,
      scope,
    );
  }

  public async getPolicySuggestions(
    sessionId: string,
    scope: {
      channel?: ChatChannel;
      allowedChannels?: readonly ChatChannel[];
      userId?: string | null;
      guestSessionId?: string | null;
      isSuperAdmin?: boolean;
      requireOwner?: boolean;
    } = {},
  ): Promise<ChatPolicySuggestionsResponse> {
    const sessionRow = await this.getSessionRowById(sessionId);
    if (!sessionRow) {
      throw new ChatSessionError(
        404,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy phiên trò chuyện "${sessionId}".`,
      );
    }
    this.assertSessionOwnership(sessionRow, scope);

    const db = await this.getDb();
    const sessionCrypto = this.resolveSessionCryptoContext(sessionRow);
    const [msgsRes, attachRes] = await Promise.all([
      db.query<
        Pick<
          MessageDbRow,
          | 'id'
          | 'session_id'
          | 'sender_type'
          | 'visibility'
          | 'content_redacted'
          | 'content_enc'
          | 'encryption_version'
          | 'security_flags_jsonb'
        >
      >(
        `SELECT id, session_id, sender_type, visibility,
                content_redacted, content_enc, encryption_version, security_flags_jsonb
         FROM chat_messages
         WHERE session_id = $1
           AND COALESCE(visibility, 'PUBLIC') = 'PUBLIC'
         ORDER BY seq_no ASC`,
        [sessionId],
      ),
      db.query<ReceiptAttachmentDbRow>(
        `SELECT a.*, dup.order_code AS duplicate_of_order_code
         FROM chat_receipt_attachments a
         LEFT JOIN chat_receipt_attachments dup ON dup.id = a.duplicate_of_attachment_id
         WHERE a.session_id = $1
         ORDER BY a.created_at ASC`,
        [sessionId],
      ),
    ]);
    const decryptedMessages = msgsRes.rows.map((m) => ({
      ...m,
      content_redacted: this.decryptMessageContentOnRam(m, sessionCrypto),
    }));
    const attachments = attachRes.rows.map(mapAttachmentRow);
    const userTexts = decryptedMessages
      .filter((m) => m.sender_type === ChatSenderType.USER)
      .map((m) => String(m.content_redacted ?? '').trim())
      .filter(Boolean);

    const queryUsed = [
      sessionRow.escalation_reason ?? '',
      ...userTexts.slice(-3),
      attachments.some((a) => a.attachmentType === ChatAttachmentType.BANK_RECEIPT)
        ? 'thanh toán VietQR đối soát biên lai hoàn tiền RMA'
        : '',
    ]
      .filter(Boolean)
      .join(' ')
      .slice(0, 320) || 'chính sách đổi trả hoàn tiền thanh toán VietQR';

    const summary = await this.buildHandoverSummaryCard({
      sessionRow,
      messages: decryptedMessages,
      attachments,
      reasonText: sessionRow.escalation_reason ?? queryUsed,
    });

    return {
      sessionId,
      queryUsed,
      suggestedPolicies: summary.suggestedPolicies,
      draftAgentReply: summary.draftAgentReply,
      generatedAt: summary.generatedAt,
    };
  }

  public async submitFeedback(
    sessionId: string,
    input: {
      messageId?: string | null;
      traceId?: string | null;
      rating: ChatFeedbackRating;
      reason?: string | null;
      note?: string | null;
      source?: ChatFeedbackSource;
      reviewerId?: string | null;
      actorRole?: string | null;
    },
    scope: {
      channel?: ChatChannel;
      userId?: string | null;
      guestSessionId?: string | null;
      requireOwner?: boolean;
    } = {},
  ): Promise<{
    annotation: ChatFeedbackAnnotationDTO;
    session: ChatSessionDTO;
  }> {
    const existing = await this.getSessionRowById(sessionId);
    if (!existing) {
      throw new ChatSessionError(
        404,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy phiên trò chuyện "${sessionId}".`,
      );
    }
    this.assertSessionOwnership(existing, scope);

    const db = await this.getDb();
    let targetMessage: MessageDbRow | null = null;
    if (input.messageId) {
      const mRes = await db.query<MessageDbRow>(
        "SELECT * FROM chat_messages WHERE id = $1 AND session_id = $2 AND COALESCE(visibility, 'PUBLIC') = 'PUBLIC'",
        [input.messageId, sessionId],
      );
      targetMessage = mRes.rows[0] ?? null;
    } else if (input.traceId) {
      const mRes = await db.query<MessageDbRow>(
        `SELECT * FROM chat_messages
         WHERE session_id = $1 AND trace_id = $2 AND sender_type = 'AI_ASSISTANT'
           AND COALESCE(visibility, 'PUBLIC') = 'PUBLIC'
         ORDER BY seq_no DESC LIMIT 1`,
        [sessionId, input.traceId],
      );
      targetMessage = mRes.rows[0] ?? null;
    } else {
      const mRes = await db.query<MessageDbRow>(
        `SELECT * FROM chat_messages
         WHERE session_id = $1 AND sender_type = 'AI_ASSISTANT'
           AND COALESCE(visibility, 'PUBLIC') = 'PUBLIC'
         ORDER BY seq_no DESC LIMIT 1`,
        [sessionId],
      );
      targetMessage = mRes.rows[0] ?? null;
    }

    const channel = String(existing.channel) as ChatChannel;
    const source: ChatFeedbackSource =
      input.source ??
      (channel === ChatChannel.ADMIN_MCP
        ? ChatFeedbackSource.ADMIN_COPILOT_CSAT
        : ChatFeedbackSource.CUSTOMER_CSAT);
    const noteText = (input.note ?? input.reason ?? '').trim() || null;

    const annotation = await db.transaction(async (tx) => {
      const aRes = await tx.query<AnnotationDbRow>(
        `INSERT INTO chat_feedback_annotations (
           id, session_id, message_id, source, rating, reviewer_id, note, created_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
         RETURNING *`,
        [
          `ann_${randomUUID()}`,
          sessionId,
          targetMessage?.id ?? null,
          source,
          input.rating,
          input.reviewerId ?? scope.userId ?? scope.guestSessionId ?? null,
          noteText ? maskPiiWithReport(noteText).maskedText.slice(0, 1000) : null,
        ],
      );

      await tx.query(
        `UPDATE chat_sessions
         SET csat_up_count = csat_up_count + $2,
             csat_down_count = csat_down_count + $3,
             updated_at = NOW()
         WHERE id = $1`,
        [
          sessionId,
          input.rating === ChatFeedbackRating.UP ? 1 : 0,
          input.rating === ChatFeedbackRating.DOWN ? 1 : 0,
        ],
      );

      return mapAnnotationRow(aRes.rows[0]);
    });

    // Mirror into ai_copilot_feedback for existing SFT export & AI Ops metrics continuity
    const portal: TelemetryPortalScope =
      channel === ChatChannel.STOREFRONT
        ? 'STOREFRONT'
        : channel === ChatChannel.ADMIN_MCP
          ? 'ADMIN_PORTAL'
          : 'INTERNAL';
    const feedbackCrypto = this.resolveSessionCryptoContext(existing);
    const decryptedTargetResponse = targetMessage
      ? this.decryptMessageContentOnRam(targetMessage, feedbackCrypto)
      : null;
    await this.ragService
      .insertFeedback({
        traceId: targetMessage?.trace_id || input.traceId || annotation.id,
        sessionId,
        portal,
        role: input.actorRole || existing.actor_role || 'CUSTOMER',
        userId: input.reviewerId || scope.userId || scope.guestSessionId || 'anonymous',
        rating: input.rating,
        reason: noteText,
        responseText: decryptedTargetResponse,
      })
      .catch(() => undefined);

    const updated = this.toSessionDto((await this.getSessionRowById(sessionId)) ?? existing);
    return { annotation, session: updated };
  }

  public async annotateMessage(
    messageId: string,
    input: {
      qualityLabel: ChatQualityLabel;
      rating?: ChatFeedbackRating | null;
      reviewerId: string;
      note?: string | null;
      suggestedAnswer?: string | null;
    },
  ): Promise<{ annotation: ChatFeedbackAnnotationDTO; sessionId: string }> {
    const db = await this.getDb();
    const msgRes = await db.query<MessageDbRow>(
      'SELECT * FROM chat_messages WHERE id = $1',
      [messageId],
    );
    const msg = msgRes.rows[0];
    if (!msg) {
      throw new ChatSessionError(
        404,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy tin nhắn "${messageId}".`,
      );
    }

    const annotation = await db.transaction(async (tx) => {
      const res = await tx.query<AnnotationDbRow>(
        `INSERT INTO chat_feedback_annotations (
           id, session_id, message_id, source, rating, quality_label,
           reviewer_id, note, suggested_answer, created_at
         )
         VALUES ($1, $2, $3, 'QA_ANNOTATION', $4, $5, $6, $7, $8, NOW())
         RETURNING *`,
        [
          `ann_${randomUUID()}`,
          msg.session_id,
          msg.id,
          input.rating ?? null,
          input.qualityLabel,
          input.reviewerId,
          input.note ? maskPiiWithReport(input.note).maskedText.slice(0, 1000) : null,
          input.suggestedAnswer
            ? maskPiiWithReport(input.suggestedAnswer).maskedText.slice(0, 4000)
            : null,
        ],
      );

      if (input.rating) {
        await tx.query(
          `UPDATE chat_sessions
           SET csat_up_count = csat_up_count + $2,
               csat_down_count = csat_down_count + $3,
               updated_at = NOW()
           WHERE id = $1`,
          [
            msg.session_id,
            input.rating === ChatFeedbackRating.UP ? 1 : 0,
            input.rating === ChatFeedbackRating.DOWN ? 1 : 0,
          ],
        );
      }

      return mapAnnotationRow(res.rows[0]);
    });

    return { annotation, sessionId: String(msg.session_id) };
  }

  /**
   * 1-Click Knowledge Gap -> RAG Loop (DoD #4):
   * Inserts canonical answer into `rag_documents` via CopilotRagService, immediately runs
   * 768d embedding + HNSW index refresh, flushes semantic cache, and links
   * `chat_feedback_annotations.promoted_rag_doc_id` so subsequent questions hit `rag_status = 'HIT'`.
   */
  public async promoteMessageToRag(
    messageId: string,
    input: {
      title: string;
      content: string;
      category?: string;
      domain?: string;
      tags?: readonly string[];
      reviewerId: string;
      qualityLabel?: ChatQualityLabel;
      note?: string | null;
      sourceAnnotationId?: string | null;
    },
  ): Promise<{
    document: RagStoredDocument;
    promotedRagDocId: string;
    annotation: ChatFeedbackAnnotationDTO;
    reindex: RagReindexResult;
    cacheFlushed: CopilotCacheFlushResult;
  }> {
    const db = await this.getDb();
    const msgRes = await db.query<MessageDbRow>(
      'SELECT * FROM chat_messages WHERE id = $1',
      [messageId],
    );
    const msg = msgRes.rows[0];
    if (!msg) {
      throw new ChatSessionError(
        404,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy tin nhắn "${messageId}".`,
      );
    }

    // Fetch preceding USER message in the same session so promoted doc indexes the real query phrasing!
    const [sessCryptoRes, prevUserRes] = await Promise.all([
      db.query<{
        session_key_salt: string | null;
        crypto_shredded_at: string | Date | null;
        dek_shredded_at: string | Date | null;
      }>(
        `SELECT session_key_salt, crypto_shredded_at, dek_shredded_at
         FROM chat_sessions
         WHERE id = $1`,
        [msg.session_id],
      ),
      db.query<
        Pick<
          MessageDbRow,
          | 'id'
          | 'session_id'
          | 'sender_type'
          | 'visibility'
          | 'content_redacted'
          | 'content_enc'
          | 'encryption_version'
        >
      >(
        `SELECT id, session_id, sender_type, visibility, content_redacted, content_enc, encryption_version
         FROM chat_messages
         WHERE session_id = $1 AND sender_type = 'USER' AND seq_no <= $2
         ORDER BY seq_no DESC
         LIMIT 1`,
        [msg.session_id, Number(msg.seq_no)],
      ),
    ]);
    const promoteCrypto = this.resolveSessionCryptoContext(sessCryptoRes.rows[0] ?? {});
    const triggeringQuestion =
      prevUserRes.rows[0] && !promoteCrypto.cryptoShredded
        ? this.decryptMessageContentOnRam(prevUserRes.rows[0], promoteCrypto)
        : null;

    const category = input.category?.trim() || 'FAQ_POLICY';
    const domain = input.domain?.trim() || category;
    const keywords = extractPromotedKeywords(
      input.title,
      triggeringQuestion,
      input.tags ?? [],
    );

    const enrichedContent = input.content.trim();
    const createdDoc = await this.ragService.createDocument({
      title: input.title.trim(),
      content: enrichedContent,
      category,
      domain,
      metadata: {
        keywords,
        tags: [...(input.tags ?? [])],
        promotedFromMessageId: msg.id,
        promotedFromSessionId: msg.session_id,
        ...(triggeringQuestion ? { sampleQuestion: triggeringQuestion } : {}),
      },
      updatedBy: input.reviewerId,
    });

    // Guarantee immediate 768d HNSW vector index refresh & flush stale semantic cache
    const reindex = await this.ragService.reindexDocuments({
      documentIds: [createdDoc.id],
      updatedBy: input.reviewerId,
    });
    const cacheFlushed = await this.redisCache.flushByPrefix();

    // Update existing annotation or create new QA_ANNOTATION linked to promoted_rag_doc_id
    let annotation: ChatFeedbackAnnotationDTO;
    const existingAnnotRes = input.sourceAnnotationId
      ? await db.query<AnnotationDbRow>(
          'SELECT * FROM chat_feedback_annotations WHERE id = $1',
          [input.sourceAnnotationId],
        )
      : await db.query<AnnotationDbRow>(
          `SELECT * FROM chat_feedback_annotations
           WHERE message_id = $1 AND source = 'QA_ANNOTATION'
           ORDER BY created_at DESC LIMIT 1`,
          [msg.id],
        );

    if (existingAnnotRes.rows[0]) {
      const updRes = await db.query<AnnotationDbRow>(
        `UPDATE chat_feedback_annotations
         SET promoted_rag_doc_id = $2,
             suggested_answer = COALESCE(suggested_answer, $3),
             note = COALESCE($4, note)
         WHERE id = $1
         RETURNING *`,
        [
          existingAnnotRes.rows[0].id,
          createdDoc.id,
          enrichedContent.slice(0, 4000),
          input.note ?? null,
        ],
      );
      annotation = mapAnnotationRow(updRes.rows[0]);
    } else {
      const insRes = await db.query<AnnotationDbRow>(
        `INSERT INTO chat_feedback_annotations (
           id, session_id, message_id, source, quality_label,
           reviewer_id, note, suggested_answer, promoted_rag_doc_id, created_at
         )
         VALUES ($1, $2, $3, 'QA_ANNOTATION', $4, $5, $6, $7, $8, NOW())
         RETURNING *`,
        [
          `ann_${randomUUID()}`,
          msg.session_id,
          msg.id,
          input.qualityLabel ?? ChatQualityLabel.THIEU_TRI_THUC_RAG,
          input.reviewerId,
          input.note ?? `Promoted 1-click to RAG document ${createdDoc.id}`,
          enrichedContent.slice(0, 4000),
          createdDoc.id,
        ],
      );
      annotation = mapAnnotationRow(insRes.rows[0]);
    }

    return {
      document: createdDoc,
      promotedRagDocId: createdDoc.id,
      annotation,
      reindex,
      cacheFlushed,
    };
  }

  /**
   * Synchronizes HITL approval/rejection decisions (PO NHAP_AI, GARMENT_IMAGE_PROCESSED, etc.)
   * into BOTH `chat_tool_traces` (`hitl_status`, `hitl_decided_by`, `hitl_audit_log_id`)
   * AND `chat_messages.action_cards_jsonb` so page reload (F5) preserves exact card states!
   */
  public async recordHitlDecision(input: {
    sessionId?: string | null;
    messageId?: string | null;
    traceId?: string | null;
    cardId?: string | null;
    toolName?: string | null;
    entityId?: string | null;
    jobId?: string | null;
    decision: 'APPROVED' | 'REJECTED';
    decidedBy: string;
    auditLogId?: string | null;
    hitlTargetRef?: string | null;
    note?: string | null;
  }): Promise<{
    updatedTraces: ChatToolTraceDTO[];
    updatedMessageId: string | null;
    decision: 'APPROVED' | 'REJECTED';
    auditLogId: string | null;
  }> {
    const db = await this.getDb();
    const targetRef = input.hitlTargetRef ?? input.entityId ?? input.jobId ?? null;
    const auditLogId = input.auditLogId?.trim() || null;
    const decidedAt = new Date().toISOString();

    return db.transaction(async (tx) => {
      const traceConds: string[] = [];
      const traceParams: unknown[] = [
        input.decision,
        input.decidedBy,
        auditLogId,
        targetRef,
      ];

      if (input.sessionId) {
        traceParams.push(input.sessionId);
        traceConds.push(`session_id = $${traceParams.length}`);
      }
      if (input.messageId) {
        traceParams.push(input.messageId);
        traceConds.push(`message_id = $${traceParams.length}`);
      }
      if (input.traceId) {
        traceParams.push(input.traceId);
        traceConds.push(`trace_id = $${traceParams.length}`);
      }
      if (input.toolName) {
        const normalizedTool = input.toolName.trim();
        if (
          normalizedTool === 'process_garment_image' ||
          normalizedTool === 'validate_and_process_garment_image'
        ) {
          traceParams.push('validate_and_process_garment_image', 'process_garment_image');
          traceConds.push(
            `tool_name IN ($${traceParams.length - 1}, $${traceParams.length})`,
          );
        } else {
          traceParams.push(normalizedTool);
          traceConds.push(`tool_name = $${traceParams.length}`);
        }
      }
      if (targetRef && !input.messageId && !input.traceId) {
        traceParams.push(targetRef);
        traceConds.push(`hitl_target_ref = $${traceParams.length}`);
      }

      let updatedTraces: ChatToolTraceDTO[] = [];
      if (traceConds.length > 0) {
        const trRes = await tx.query<ToolTraceDbRow>(
          `UPDATE chat_tool_traces
           SET hitl_required = TRUE,
               hitl_status = $1,
               hitl_decided_by = $2,
               hitl_audit_log_id = COALESCE($3, hitl_audit_log_id),
               hitl_target_ref = COALESCE($4, hitl_target_ref)
           WHERE ${traceConds.join(' AND ')}
           RETURNING *`,
          traceParams,
        );
        updatedTraces = trRes.rows.map(mapToolTraceRow);
      }

      // Fallback if toolName alias didn't match but sessionId/messageId/traceId/targetRef identifies a HITL trace
      if (updatedTraces.length === 0 && (input.messageId || input.traceId || targetRef || input.sessionId)) {
        const fbConds: string[] = ['hitl_required = TRUE'];
        const fbParams: unknown[] = [
          input.decision,
          input.decidedBy,
          auditLogId,
          targetRef,
        ];
        if (input.sessionId) {
          fbParams.push(input.sessionId);
          fbConds.push(`session_id = $${fbParams.length}`);
        }
        if (input.messageId) {
          fbParams.push(input.messageId);
          fbConds.push(`message_id = $${fbParams.length}`);
        } else if (input.traceId) {
          fbParams.push(input.traceId);
          fbConds.push(`trace_id = $${fbParams.length}`);
        } else if (targetRef) {
          fbParams.push(targetRef);
          fbConds.push(`hitl_target_ref = $${fbParams.length}`);
        }
        const fbRes = await tx.query<ToolTraceDbRow>(
          `UPDATE chat_tool_traces
           SET hitl_status = $1,
               hitl_decided_by = $2,
               hitl_audit_log_id = COALESCE($3, hitl_audit_log_id),
               hitl_target_ref = COALESCE($4, hitl_target_ref)
           WHERE ${fbConds.join(' AND ')}
           RETURNING *`,
          fbParams,
        );
        updatedTraces = fbRes.rows.map(mapToolTraceRow);
      }

      // Sync action_cards_jsonb on the matching chat_messages row
      let updatedMessageId: string | null = null;
      const msgConds: string[] = ["sender_type = 'AI_ASSISTANT'"];
      const msgParams: unknown[] = [];
      if (input.messageId) {
        msgParams.push(input.messageId);
        msgConds.push(`id = $${msgParams.length}`);
      } else if (input.sessionId && input.traceId) {
        msgParams.push(input.sessionId);
        msgConds.push(`session_id = $${msgParams.length}`);
        msgParams.push(input.traceId);
        msgConds.push(`trace_id = $${msgParams.length}`);
      } else if (input.sessionId) {
        msgParams.push(input.sessionId);
        msgConds.push(`session_id = $${msgParams.length}`);
      } else if (input.traceId) {
        msgParams.push(input.traceId);
        msgConds.push(`trace_id = $${msgParams.length}`);
      } else if (updatedTraces[0]?.messageId) {
        msgParams.push(updatedTraces[0].messageId);
        msgConds.push(`id = $${msgParams.length}`);
      }

      if (msgParams.length > 0) {
        const mRes = await tx.query<MessageDbRow>(
          `SELECT * FROM chat_messages
           WHERE ${msgConds.join(' AND ')}
           ORDER BY seq_no DESC
           LIMIT 10`,
          msgParams,
        );

        for (const row of mRes.rows) {
          const cards = parseJsonValue<Record<string, unknown>[]>(
            row.action_cards_jsonb,
            [],
          );
          if (!Array.isArray(cards) || cards.length === 0) continue;

          let matchedAny = false;
          const nextCards = cards.map((card) => {
            const matchesCard =
              (input.cardId && card.id === input.cardId) ||
              (targetRef &&
                (card.entityId === targetRef ||
                  (card.payload &&
                    typeof card.payload === 'object' &&
                    ((card.payload as Record<string, unknown>).draftAssetId ===
                      targetRef ||
                      (card.payload as Record<string, unknown>).jobId ===
                        targetRef ||
                      (card.payload as Record<string, unknown>).poId ===
                        targetRef)))) ||
              (!input.cardId && !targetRef);

            if (!matchesCard) return card;
            matchedAny = true;
            const prevPayload =
              card.payload && typeof card.payload === 'object'
                ? (card.payload as Record<string, unknown>)
                : {};
            return {
              ...card,
              status: input.decision,
              hitlStatus: input.decision,
              hitlDecidedBy: input.decidedBy,
              hitlAuditLogId: auditLogId,
              hitlDecidedAt: decidedAt,
              ...(input.note ? { hitlNote: input.note } : {}),
              payload: {
                ...prevPayload,
                status: input.decision,
                hitlStatus: input.decision,
                hitlDecidedBy: input.decidedBy,
                hitlAuditLogId: auditLogId,
                hitlDecidedAt: decidedAt,
              },
            };
          });

          if (matchedAny) {
            await tx.query(
              `UPDATE chat_messages SET action_cards_jsonb = $2::jsonb WHERE id = $1`,
              [row.id, JSON.stringify(nextCards)],
            );
            updatedMessageId = String(row.id);
            break;
          }
        }
      }

      return {
        updatedTraces,
        updatedMessageId,
        decision: input.decision,
        auditLogId,
      };
    });
  }

  public async getAnalyticsSummary(filter: {
    days?: number;
    channel?: ChatChannel;
    allowedChannels?: readonly ChatChannel[];
  } = {}): Promise<ChatbotAnalyticsSummaryDTO> {
    const db = await this.getDb();
    const periodDays = Math.max(1, Math.min(365, Math.floor(filter.days ?? 30)));
    const cutoffIso = new Date(Date.now() - periodDays * 86_400_000).toISOString();

    const conditions: string[] = ['s.created_at >= $1::timestamptz'];
    const params: unknown[] = [cutoffIso];

    if (filter.channel) {
      params.push(filter.channel);
      conditions.push(`s.channel = $${params.length}`);
    }
    if (filter.allowedChannels && filter.allowedChannels.length > 0) {
      const placeholders = filter.allowedChannels.map((ch) => {
        params.push(ch);
        return `$${params.length}`;
      });
      conditions.push(`s.channel IN (${placeholders.join(', ')})`);
    }
    const whereSql = `WHERE ${conditions.join(' AND ')}`;

    const [sessRes, latRes, secRes, missRes] = await Promise.all([
      db.query<{
        id: string;
        channel: string;
        status: string;
        rag_hit_count: number | string;
        rag_miss_count: number | string;
        csat_up_count: number | string;
        csat_down_count: number | string;
        attributed_order_code: string | null;
        attributed_tryon_job_id: string | null;
        sla_due_at: string | Date | null;
        sla_warning_sent_at: string | Date | null;
        first_agent_reply_at: string | Date | null;
        had_handover: boolean;
        had_auto_closed_inactive: boolean;
      }>(
        `SELECT s.id, s.channel, s.status, s.rag_hit_count, s.rag_miss_count,
                s.csat_up_count, s.csat_down_count,
                s.attributed_order_code, s.attributed_tryon_job_id,
                s.sla_due_at, s.sla_warning_sent_at, s.first_agent_reply_at,
                EXISTS (
                  SELECT 1 FROM chat_handover_events h
                  WHERE h.session_id = s.id
                    AND h.event_type IN (
                      'USER_REQUESTED',
                      'AUTO_LOW_CONFIDENCE',
                      'AUTO_FRUSTRATION_RMA',
                      'AUTO_MAX_TURNS_UNRESOLVED',
                      'AUTO_HIGH_VALUE_ORDER',
                      'AUTO_ERP_DISCREPANCY_CONFIRMED',
                      'AGENT_CLAIMED'
                    )
                ) AS had_handover,
                EXISTS (
                  SELECT 1 FROM chat_handover_events h
                  WHERE h.session_id = s.id
                    AND h.event_type = 'AUTO_CLOSED_INACTIVE'
                ) AS had_auto_closed_inactive
         FROM chat_sessions s
         ${whereSql}`,
        params,
      ),
      db.query<{ latency_ms: number | string }>(
        `SELECT m.latency_ms
         FROM chat_messages m
         INNER JOIN chat_sessions s ON s.id = m.session_id
         ${whereSql}
           AND m.sender_type = 'AI_ASSISTANT'
           AND m.latency_ms > 0
         ORDER BY m.latency_ms ASC`,
        params,
      ),
      db.query<{ cnt: number | string }>(
        `SELECT COUNT(*)::int AS cnt
         FROM chat_messages m
         INNER JOIN chat_sessions s ON s.id = m.session_id
         ${whereSql}
           AND (
             COALESCE((m.security_flags_jsonb->>'blocked')::boolean, FALSE) = TRUE
             OR COALESCE((m.security_flags_jsonb->>'promptInjectionDetected')::boolean, FALSE) = TRUE
           )`,
        params,
      ),
      db.query<{
        message_id: string;
        session_id: string;
        session_key_salt: string | null;
        crypto_shredded_at: string | Date | null;
        dek_shredded_at: string | Date | null;
        user_msg_id: string | null;
        user_msg_sender_type: string | null;
        user_msg_visibility: string | null;
        user_query: string | null;
        user_query_enc: string | null;
        user_msg_encryption_version: number | string | null;
        created_at: string | Date;
        promoted_rag_doc_id: string | null;
      }>(
        `SELECT m.id AS message_id,
                m.session_id,
                s.session_key_salt,
                s.crypto_shredded_at,
                s.dek_shredded_at,
                u.id AS user_msg_id,
                u.sender_type AS user_msg_sender_type,
                u.visibility AS user_msg_visibility,
                u.content_redacted AS user_query,
                u.content_enc AS user_query_enc,
                u.encryption_version AS user_msg_encryption_version,
                m.created_at,
                (
                  SELECT a.promoted_rag_doc_id
                  FROM chat_feedback_annotations a
                  WHERE a.message_id = m.id AND a.promoted_rag_doc_id IS NOT NULL
                  ORDER BY a.created_at DESC
                  LIMIT 1
                ) AS promoted_rag_doc_id
         FROM chat_messages m
         INNER JOIN chat_sessions s ON s.id = m.session_id
         LEFT JOIN LATERAL (
           SELECT u2.id, u2.sender_type, u2.visibility,
                  u2.content_redacted, u2.content_enc, u2.encryption_version
           FROM chat_messages u2
           WHERE u2.session_id = m.session_id
             AND u2.sender_type = 'USER'
             AND u2.seq_no < m.seq_no
           ORDER BY u2.seq_no DESC
           LIMIT 1
         ) u ON TRUE
         ${whereSql}
           AND m.sender_type = 'AI_ASSISTANT'
           AND m.rag_status = 'MISS'
         ORDER BY m.created_at DESC
         LIMIT 100`,
        params,
      ),
    ]);

    const rows = sessRes.rows;
    const totalSessions = rows.length;
    let activeSessions = 0;
    let waitingEvidenceSessions = 0;
    let escalatedSessions = 0;
    let agentHandlingSessions = 0;
    let autoResolvedSessions = 0;
    let resolvedSessions = 0;
    let flaggedAbuseSessions = 0;
    let slaBreachedSessions = 0;
    let slaWarningSessions = 0;
    let autoClosedInactiveSessions = 0;
    let everEscalatedCount = 0;
    let attributedOrdersCount = 0;
    let attributedTryonJobsCount = 0;
    let csatUpCount = 0;
    let csatDownCount = 0;
    let ragHitCount = 0;
    let ragMissCount = 0;

    const channelMap = new Map<
      ChatChannel,
      { sessions: number; escalated: number; up: number; down: number }
    >();
    const nowMs = Date.now();

    for (const r of rows) {
      const ch = String(r.channel) as ChatChannel;
      const st = String(r.status) as ChatSessionStatus;
      if (st === ChatSessionStatus.ACTIVE) activeSessions += 1;
      if (st === ChatSessionStatus.WAITING_EVIDENCE) waitingEvidenceSessions += 1;
      if (st === ChatSessionStatus.ESCALATED_TO_HUMAN) escalatedSessions += 1;
      if (st === ChatSessionStatus.AGENT_HANDLING) agentHandlingSessions += 1;
      if (st === ChatSessionStatus.AUTO_RESOLVED) autoResolvedSessions += 1;
      if (st === ChatSessionStatus.RESOLVED) resolvedSessions += 1;
      if (st === ChatSessionStatus.FLAGGED_ABUSE) flaggedAbuseSessions += 1;

      const slaDueMs = r.sla_due_at ? new Date(r.sla_due_at).getTime() : Number.NaN;
      const firstReplyMs = r.first_agent_reply_at
        ? new Date(r.first_agent_reply_at).getTime()
        : Number.NaN;
      const isBreached = Number.isFinite(slaDueMs)
        ? Number.isFinite(firstReplyMs)
          ? firstReplyMs > slaDueMs
          : (st === ChatSessionStatus.ESCALATED_TO_HUMAN ||
              st === ChatSessionStatus.AGENT_HANDLING) &&
            nowMs > slaDueMs
        : false;
      if (isBreached) slaBreachedSessions += 1;

      const isOpenHandover =
        st === ChatSessionStatus.ESCALATED_TO_HUMAN ||
        st === ChatSessionStatus.AGENT_HANDLING;
      const isSlaWarning =
        isOpenHandover &&
        !Number.isFinite(firstReplyMs) &&
        !isBreached &&
        (Boolean(r.sla_warning_sent_at) ||
          (Number.isFinite(slaDueMs) &&
            slaDueMs - nowMs <= DEFAULT_SLA_WARNING_LEAD_MS &&
            slaDueMs >= nowMs));
      if (isSlaWarning) slaWarningSessions += 1;
      if (r.had_auto_closed_inactive) autoClosedInactiveSessions += 1;

      const wasEscalated =
        Boolean(r.had_handover) ||
        st === ChatSessionStatus.ESCALATED_TO_HUMAN ||
        st === ChatSessionStatus.AGENT_HANDLING;
      if (wasEscalated) everEscalatedCount += 1;

      if (r.attributed_order_code) attributedOrdersCount += 1;
      if (r.attributed_tryon_job_id) attributedTryonJobsCount += 1;

      const up = Number(r.csat_up_count ?? 0);
      const down = Number(r.csat_down_count ?? 0);
      csatUpCount += up;
      csatDownCount += down;
      ragHitCount += Number(r.rag_hit_count ?? 0);
      ragMissCount += Number(r.rag_miss_count ?? 0);

      const entry = channelMap.get(ch) ?? { sessions: 0, escalated: 0, up: 0, down: 0 };
      entry.sessions += 1;
      if (wasEscalated) entry.escalated += 1;
      entry.up += up;
      entry.down += down;
      channelMap.set(ch, entry);
    }

    const escalationRatePct =
      totalSessions > 0
        ? Number(((everEscalatedCount / totalSessions) * 100).toFixed(2))
        : 0;
    const deflectionRatePct =
      totalSessions > 0
        ? Number(Math.max(0, 100 - escalationRatePct).toFixed(2))
        : 0;
    const chatToOrderCvrPct =
      totalSessions > 0
        ? Number(((attributedOrdersCount / totalSessions) * 100).toFixed(2))
        : 0;
    const totalCsat = csatUpCount + csatDownCount;
    const csatScorePct =
      totalCsat > 0 ? Number(((csatUpCount / totalCsat) * 100).toFixed(2)) : 0;
    const totalRag = ragHitCount + ragMissCount;
    const ragHitRatePct =
      totalRag > 0 ? Number(((ragHitCount / totalRag) * 100).toFixed(2)) : 0;

    const latencies = latRes.rows
      .map((r) => Number(r.latency_ms ?? 0))
      .filter((n) => Number.isFinite(n) && n >= 0)
      .sort((a, b) => a - b);

    const missAgg = new Map<
      string,
      {
        query: string;
        count: number;
        sampleMessageId: string;
        sampleSessionId: string;
        lastSeenAt: string;
        promotedRagDocId: string | null;
      }
    >();
    for (const m of missRes.rows) {
      const missCrypto = this.resolveSessionCryptoContext({
        session_key_salt: m.session_key_salt,
        crypto_shredded_at: m.crypto_shredded_at,
        dek_shredded_at: m.dek_shredded_at,
      });
      const decryptedQuery = missCrypto.cryptoShredded
        ? CHAT_CRYPTO_SHREDDED_PLACEHOLDER_VI
        : m.user_msg_id
          ? this.decryptMessageContentOnRam(
              {
                id: String(m.user_msg_id),
                session_id: String(m.session_id),
                sender_type: String(m.user_msg_sender_type ?? ChatSenderType.USER),
                visibility: m.user_msg_visibility ?? ChatMessageVisibility.PUBLIC,
                content_redacted: m.user_query ?? '',
                content_enc: m.user_query_enc,
                encryption_version: m.user_msg_encryption_version ?? 0,
              },
              missCrypto,
            )
          : (m.user_query ?? '');
      const q = decryptedQuery.trim();
      if (!q) continue;
      const key = foldVietnameseText(q).slice(0, 120);
      const existingEntry = missAgg.get(key);
      if (existingEntry) {
        existingEntry.count += 1;
        if (!existingEntry.promotedRagDocId && m.promoted_rag_doc_id) {
          existingEntry.promotedRagDocId = String(m.promoted_rag_doc_id);
        }
      } else {
        missAgg.set(key, {
          query: q.slice(0, 240),
          count: 1,
          sampleMessageId: String(m.message_id),
          sampleSessionId: String(m.session_id),
          lastSeenAt: toIso(m.created_at),
          promotedRagDocId: m.promoted_rag_doc_id ? String(m.promoted_rag_doc_id) : null,
        });
      }
    }

    const topRagMissQueries = Array.from(missAgg.values())
      .sort((a, b) => b.count - a.count)
      .slice(0, 10);

    const byChannel = Array.from(channelMap.entries()).map(([channel, stats]) => {
      const total = stats.up + stats.down;
      return {
        channel,
        sessions: stats.sessions,
        escalated: stats.escalated,
        csatScorePct:
          total > 0 ? Number(((stats.up / total) * 100).toFixed(2)) : 0,
      };
    });

    const effectiveRosterChannel =
      filter.channel ??
      (filter.allowedChannels && filter.allowedChannels.length === 1
        ? filter.allowedChannels[0]
        : undefined);
    const roster = await this.getAgentWorkloadRoster(effectiveRosterChannel);

    return {
      periodDays,
      totalSessions,
      activeSessions,
      waitingEvidenceSessions,
      escalatedSessions,
      agentHandlingSessions,
      autoResolvedSessions,
      resolvedSessions,
      flaggedAbuseSessions,
      slaBreachedSessions,
      slaWarningSessions,
      autoClosedInactiveSessions,
      totalOnlineAgents: roster.totalOnlineAgents,
      totalAgentWipActive: roster.totalActiveWip,
      totalAgentWipCapacity: roster.totalWipCapacity,
      deflectionRatePct,
      escalationRatePct,
      chatToOrderCvrPct,
      attributedOrdersCount,
      attributedTryonJobsCount,
      csatScorePct,
      csatUpCount,
      csatDownCount,
      ragHitCount,
      ragMissCount,
      ragHitRatePct,
      p50LatencyMs: computePercentile(latencies, 50),
      p95LatencyMs: computePercentile(latencies, 95),
      securityBlockedCount: Number(secRes.rows[0]?.cnt ?? 0),
      byChannel,
      topRagMissQueries,
      generatedAt: new Date().toISOString(),
    };
  }

  public async runPiiRetentionJob(nowOverride?: Date): Promise<{
    anonymizedSessions: number;
    clearedMessageRefs: number;
    cutoffIso: string;
  }> {
    return executePiiRetentionJob(await this.getDb(), nowOverride);
  }

  public async verifySessionIntegrity(
    sessionId: string,
  ): Promise<ChatSessionIntegrityAuditDto & { isValid: boolean }> {
    return executeVerifySessionIntegrity(
      await this.getDb(),
      this.cryptoEngine,
      sessionId,
    );
  }

  public async backfillLegacyPlaintextChats(
    batchSize = 20,
  ): Promise<BackfillLegacyPlaintextChatsResult> {
    return executeBackfillLegacyPlaintextChats({
      db: await this.getDb(),
      cryptoEngine: this.cryptoEngine,
      getActiveInFlightUserChatOpsCount: () =>
        this.getActiveInFlightUserChatOpsCount(),
      batchSize,
    });
  }
}

