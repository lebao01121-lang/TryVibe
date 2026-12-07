import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from 'node:crypto';
import {
  maskPiiWithReport,
  type CallerAuthContext,
  type RagReindexResult,
  type RagStoredDocument,
  type TelemetryPortalScope,
} from '@atelier/ai-harness';
import {
  CHAT_SOCKET_EVENTS,
  ChatChannel,
  ChatFeedbackRating,
  ChatFeedbackSource,
  ChatHandoverEventType,
  ChatHitlStatus,
  ChatQualityLabel,
  ChatRagStatus,
  ChatSenderType,
  ChatSessionStatus,
  ChatToolTraceStatus,
  ErrorCode,
  Role,
  type ChatBroadcastEventName,
  type ChatFeedbackAnnotationDTO,
  type ChatHandoverEventDTO,
  type ChatMessageDTO,
  type ChatRagCitationDTO,
  type ChatSecurityFlagsDTO,
  type ChatSessionDTO,
  type ChatSessionDetailDTO,
  type ChatToolTraceDTO,
  type ChatbotAnalyticsSummaryDTO,
  type InternalChatRealtimeEvent,
} from '@atelier/contracts';
import type { Logger } from '@atelier/observability';
import type { McpCopilotConfig } from './config.js';
import type {
  ExtendedCopilotChatResponse,
  RuleBasedMcpOrchestrator,
} from './orchestrator.js';
import type { CopilotRagService, RagVectorDbClient } from './rag-service.js';
import type {
  CopilotCacheFlushResult,
  RedisSemanticCache,
} from './redis-cache.js';

const DEFAULT_SESSION_TITLE = 'Phiên trò chuyện mới';
const AUTO_ESCALATION_CONFIDENCE_THRESHOLD = 0.65;
const PII_RETENTION_DAYS = 90;
const PII_RETENTION_MS = PII_RETENTION_DAYS * 24 * 60 * 60 * 1000;
const ENCRYPTION_PREFIX = 'aes256gcm:v1:';

const HITL_TOOL_NAMES: ReadonlySet<string> = new Set([
  'validate_and_process_garment_image',
  'create_purchase_order_draft',
  'suggest_nhap_ai_from_tryon_demand',
  'create_clearance_campaign_draft',
]);

export class ChatSessionError extends Error {
  public readonly statusCode: 400 | 401 | 403 | 404 | 409 | 422 | 500;
  public readonly code: ErrorCode;
  public readonly details?: Record<string, unknown>;

  constructor(
    statusCode: 400 | 401 | 403 | 404 | 409 | 422 | 500,
    code: ErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ChatSessionError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export type RealtimeChatEventSink = (
  event: InternalChatRealtimeEvent,
) => Promise<void> | void;

export interface ChatSessionServiceOptions {
  onRealtimeEvent?: RealtimeChatEventSink;
  disableHttpRealtimeCallback?: boolean;
}

interface SessionDbRow {
  id: string;
  session_code: string;
  channel: string;
  status: string;
  user_id: string | null;
  guest_session_id: string | null;
  actor_role: string;
  supplier_id: string | null;
  title: string;
  primary_intent: string | null;
  model_name: string | null;
  ai_muted: boolean;
  assigned_agent_id: string | null;
  escalation_reason: string | null;
  min_confidence: number | string | null;
  rag_hit_count: number | string;
  rag_miss_count: number | string;
  csat_up_count: number | string;
  csat_down_count: number | string;
  attributed_tryon_job_id: string | null;
  attributed_order_code: string | null;
  last_message_at: string | Date;
  anonymized_at: string | Date | null;
  created_at: string | Date;
  updated_at: string | Date;
  message_count?: number | string | null;
  last_message_preview?: string | null;
  avg_latency_ms?: number | string | null;
  has_security_flags?: boolean | null;
}

interface MessageDbRow {
  id: string;
  session_id: string;
  seq_no: number | string;
  sender_type: string;
  sender_id: string | null;
  content_redacted: string;
  content_encrypted_ref: string | null;
  pii_masked_types_jsonb: unknown;
  intent_detected: string | null;
  confidence_score: number | string | null;
  rag_citations_jsonb: unknown;
  rag_status: string;
  product_cards_jsonb: unknown;
  action_cards_jsonb: unknown;
  model_name: string | null;
  latency_ms: number | string;
  prompt_tokens: number | string;
  completion_tokens: number | string;
  security_flags_jsonb: unknown;
  trace_id: string | null;
  created_at: string | Date;
  feedback_rating?: string | null;
}

interface ToolTraceDbRow {
  id: string;
  session_id: string;
  message_id: string | null;
  trace_id: string;
  tool_name: string;
  args_redacted_jsonb: unknown;
  result_summary_jsonb: unknown;
  status: string;
  latency_ms: number | string;
  hitl_required: boolean;
  hitl_status: string;
  hitl_target_ref: string | null;
  hitl_decided_by: string | null;
  hitl_audit_log_id: string | null;
  created_at: string | Date;
}

interface HandoverEventDbRow {
  id: string;
  session_id: string;
  event_type: string;
  from_status: string | null;
  to_status: string;
  actor_id: string | null;
  actor_role: string | null;
  reason: string | null;
  trigger_confidence: number | string | null;
  created_at: string | Date;
}

interface AnnotationDbRow {
  id: string;
  session_id: string;
  message_id: string | null;
  source: string;
  rating: string | null;
  quality_label: string | null;
  reviewer_id: string | null;
  note: string | null;
  suggested_answer: string | null;
  promoted_rag_doc_id: string | null;
  created_at: string | Date;
}

function toIso(value: string | Date | null | undefined): string {
  if (!value) return new Date().toISOString();
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function toNullableIso(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function toNullableNumber(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function parseJsonValue<T>(raw: unknown, fallback: T): T {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }
  return raw as T;
}

function foldVietnameseText(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function generateSessionCode(channel: ChatChannel): string {
  const prefix =
    channel === ChatChannel.ADMIN_MCP
      ? 'ADM'
      : channel === ChatChannel.PARTNER
        ? 'PTN'
        : 'SF';
  const now = new Date();
  const ymd = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}${String(now.getUTCDate()).padStart(2, '0')}`;
  const suffix = randomBytes(3).toString('hex').toUpperCase();
  return `${prefix}-${ymd}-${suffix}`;
}

function buildSmartTitle(redactedMessage: string): string {
  const singleLine = redactedMessage.replace(/\s+/g, ' ').trim();
  if (!singleLine) return DEFAULT_SESSION_TITLE;
  if (singleLine.length <= 64) return singleLine;
  return `${singleLine.slice(0, 61).trimEnd()}…`;
}

function deriveAes256Key(secret: string): Buffer {
  return createHash('sha256').update(secret || 'Atelier_Internal_Svc_2026!', 'utf8').digest();
}

export function encryptPiiContent(plainText: string, secret: string): string {
  const key = deriveAes256Key(secret);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${ENCRYPTION_PREFIX}${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptPiiContent(
  encryptedRef: string | null | undefined,
  secret: string,
): string | null {
  if (!encryptedRef || !encryptedRef.startsWith(ENCRYPTION_PREFIX)) {
    return null;
  }
  try {
    const rest = encryptedRef.slice(ENCRYPTION_PREFIX.length);
    const parts = rest.split(':');
    if (parts.length !== 3) return null;
    const [ivHex, tagHex, dataHex] = parts;
    const key = deriveAes256Key(secret);
    const iv = Buffer.from(ivHex, 'hex');
    const authTag = Buffer.from(tagHex, 'hex');
    const data = Buffer.from(dataHex, 'hex');
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(data), decipher.final()]);
    return decrypted.toString('utf8');
  } catch {
    return null;
  }
}

function computePercentile(sortedAsc: readonly number[], pct: number): number {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(
    sortedAsc.length - 1,
    Math.max(0, Math.ceil((pct / 100) * sortedAsc.length) - 1),
  );
  return Number(Number(sortedAsc[idx] ?? 0).toFixed(2));
}

function extractPromotedKeywords(
  title: string,
  userQuestion: string | null,
  explicitTags: readonly string[],
): string[] {
  const stopWords = new Set([
    'cua',
    'cho',
    'voi',
    'nhu',
    'the',
    'nao',
    'khi',
    'tai',
    'trong',
    'la',
    'gi',
    'co',
    'khong',
    'va',
    'hoac',
    'mot',
    'cac',
    'nay',
    'kia',
    'toi',
    'ban',
    'quy',
    'khach',
    'duoc',
    've',
    'la',
    'bi',
  ]);
  const set = new Set<string>();
  for (const tag of explicitTags) {
    const folded = foldVietnameseText(tag);
    if (folded.length >= 2) set.add(folded);
  }
  for (const text of [title, userQuestion ?? '']) {
    const folded = foldVietnameseText(text).replace(/[^a-z0-9\s]/g, ' ');
    const tokens = folded
      .split(/\s+/)
      .filter((t) => t.length >= 2 && !stopWords.has(t));
    for (const tok of tokens.slice(0, 12)) {
      set.add(tok);
    }
    for (let i = 0; i + 1 < tokens.length && set.size < 24; i += 1) {
      set.add(`${tokens[i]} ${tokens[i + 1]}`);
    }
  }
  return Array.from(set).slice(0, 24);
}

function detectFrustrationOrRepeatedRma(
  currentMessage: string,
  priorUserMessages: readonly string[],
): { triggered: boolean; reason: string | null } {
  const folded = foldVietnameseText(currentMessage);
  const frustrationRe =
    /\b(buc xuc|that vong|te qua|qua te|lua dao|khieu nai|gap quan ly|gap nhan vien|nhan vien that|nguoi that|noi chuyen voi nguoi|khong giai quyet duoc|qua cham|tuc gian|kho chiu|doi hoan tien ngay|chan qua|chay hang mai|angry|furious|complaint|speak to human|real human|human agent)\b/i;

  if (frustrationRe.test(folded)) {
    return {
      triggered: true,
      reason: 'Phát hiện tín hiệu bức xúc / yêu cầu gặp nhân viên hỗ trợ trực tiếp',
    };
  }

  const rmaComplaintRe =
    /\b(rma|doi tra|hoan tien|hang loi|sai size|rach|hong|gui nham|khong nhan duoc hang|tre giao hang)\b/i;
  if (rmaComplaintRe.test(folded)) {
    const priorRmaCount = priorUserMessages.filter((m) =>
      rmaComplaintRe.test(foldVietnameseText(m)),
    ).length;
    if (priorRmaCount >= 1) {
      return {
        triggered: true,
        reason: 'Phát hiện khiếu nại RMA / đổi trả lặp lại nhiều lượt trong phiên',
      };
    }
  }

  return { triggered: false, reason: null };
}

function mapSessionRow(row: SessionDbRow): ChatSessionDTO {
  return {
    id: String(row.id),
    sessionCode: String(row.session_code),
    channel: String(row.channel) as ChatChannel,
    status: String(row.status) as ChatSessionStatus,
    userId: row.user_id ? String(row.user_id) : null,
    guestSessionId: row.guest_session_id ? String(row.guest_session_id) : null,
    actorRole: row.actor_role ? String(row.actor_role) : null,
    supplierId: row.supplier_id ? String(row.supplier_id) : null,
    title: row.title ? String(row.title) : DEFAULT_SESSION_TITLE,
    primaryIntent: row.primary_intent ? String(row.primary_intent) : null,
    modelName: row.model_name ? String(row.model_name) : null,
    aiMuted: Boolean(row.ai_muted),
    assignedAgentId: row.assigned_agent_id ? String(row.assigned_agent_id) : null,
    assignedAgentName: null,
    escalationReason: row.escalation_reason ? String(row.escalation_reason) : null,
    minConfidence: toNullableNumber(row.min_confidence),
    ragHitCount: Number(row.rag_hit_count ?? 0),
    ragMissCount: Number(row.rag_miss_count ?? 0),
    csatUpCount: Number(row.csat_up_count ?? 0),
    csatDownCount: Number(row.csat_down_count ?? 0),
    ...(row.message_count !== undefined && row.message_count !== null
      ? { messageCount: Number(row.message_count) }
      : {}),
    ...(row.last_message_preview !== undefined
      ? { lastMessagePreview: row.last_message_preview }
      : {}),
    ...(row.avg_latency_ms !== undefined && row.avg_latency_ms !== null
      ? { avgLatencyMs: Number(Number(row.avg_latency_ms).toFixed(2)) }
      : {}),
    ...(row.has_security_flags !== undefined && row.has_security_flags !== null
      ? { hasSecurityFlags: Boolean(row.has_security_flags) }
      : {}),
    attributedTryonJobId: row.attributed_tryon_job_id
      ? String(row.attributed_tryon_job_id)
      : null,
    attributedOrderCode: row.attributed_order_code
      ? String(row.attributed_order_code)
      : null,
    lastMessageAt: toIso(row.last_message_at),
    anonymizedAt: toNullableIso(row.anonymized_at),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function mapMessageRow(row: MessageDbRow): ChatMessageDTO {
  const piiMaskedTypes = parseJsonValue<string[]>(row.pii_masked_types_jsonb, []);
  const ragCitations = parseJsonValue<ChatRagCitationDTO[]>(row.rag_citations_jsonb, []);
  const productCards = parseJsonValue<Record<string, unknown>[]>(
    row.product_cards_jsonb,
    [],
  );
  const actionCards = parseJsonValue<Record<string, unknown>[]>(
    row.action_cards_jsonb,
    [],
  );
  const rawSecFlags = parseJsonValue<Record<string, unknown>>(
    row.security_flags_jsonb,
    {},
  );
  const hasSecFlags =
    Boolean(rawSecFlags.blocked) ||
    Boolean(rawSecFlags.promptInjectionDetected) ||
    (Array.isArray(rawSecFlags.matchedRules) && rawSecFlags.matchedRules.length > 0);
  const securityFlags: ChatSecurityFlagsDTO | null = hasSecFlags
    ? {
        ...rawSecFlags,
        blocked: Boolean(rawSecFlags.blocked),
        promptInjectionDetected: Boolean(rawSecFlags.promptInjectionDetected),
        blockedLayer:
          typeof rawSecFlags.blockedLayer === 'string'
            ? rawSecFlags.blockedLayer
            : null,
        matchedRules: Array.isArray(rawSecFlags.matchedRules)
          ? rawSecFlags.matchedRules.map(String)
          : [],
      }
    : null;

  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    seqNo: Number(row.seq_no),
    senderType: String(row.sender_type) as ChatSenderType,
    senderId: row.sender_id ? String(row.sender_id) : null,
    senderName: null,
    contentRedacted: String(row.content_redacted ?? ''),
    hasEncryptedContent: Boolean(row.content_encrypted_ref),
    piiMaskedTypes: Array.isArray(piiMaskedTypes) ? piiMaskedTypes.map(String) : [],
    intentDetected: row.intent_detected ? String(row.intent_detected) : null,
    confidenceScore: toNullableNumber(row.confidence_score),
    ragCitations: Array.isArray(ragCitations) ? ragCitations : [],
    ragStatus: (String(row.rag_status || 'SKIPPED') as ChatRagStatus),
    productCards: Array.isArray(productCards) ? productCards : [],
    actionCards: Array.isArray(actionCards) ? actionCards : [],
    modelName: row.model_name ? String(row.model_name) : null,
    latencyMs: Math.max(0, Math.round(Number(row.latency_ms ?? 0))),
    promptTokens: Math.max(0, Math.round(Number(row.prompt_tokens ?? 0))),
    completionTokens: Math.max(0, Math.round(Number(row.completion_tokens ?? 0))),
    securityFlags,
    traceId: row.trace_id ? String(row.trace_id) : null,
    feedbackRating:
      row.feedback_rating === 'UP' || row.feedback_rating === 'DOWN'
        ? row.feedback_rating
        : null,
    createdAt: toIso(row.created_at),
  };
}

function mapToolTraceRow(row: ToolTraceDbRow): ChatToolTraceDTO {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    messageId: row.message_id ? String(row.message_id) : null,
    traceId: row.trace_id ? String(row.trace_id) : null,
    toolName: String(row.tool_name),
    argsRedacted: parseJsonValue<Record<string, unknown>>(row.args_redacted_jsonb, {}),
    resultSummary: parseJsonValue<Record<string, unknown>>(
      row.result_summary_jsonb,
      {},
    ),
    status: String(row.status) as ChatToolTraceStatus,
    latencyMs: Math.max(0, Math.round(Number(row.latency_ms ?? 0))),
    hitlRequired: Boolean(row.hitl_required),
    hitlStatus: String(row.hitl_status || ChatHitlStatus.NONE) as ChatHitlStatus,
    hitlTargetRef: row.hitl_target_ref ? String(row.hitl_target_ref) : null,
    hitlDecidedBy: row.hitl_decided_by ? String(row.hitl_decided_by) : null,
    hitlAuditLogId: row.hitl_audit_log_id ? String(row.hitl_audit_log_id) : null,
    createdAt: toIso(row.created_at),
  };
}

function mapHandoverRow(row: HandoverEventDbRow): ChatHandoverEventDTO {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    eventType: String(row.event_type) as ChatHandoverEventType,
    fromStatus: row.from_status ? (String(row.from_status) as ChatSessionStatus) : null,
    toStatus: String(row.to_status) as ChatSessionStatus,
    actorId: row.actor_id ? String(row.actor_id) : null,
    actorRole: row.actor_role ? String(row.actor_role) : null,
    reason: row.reason ? String(row.reason) : null,
    triggerConfidence: toNullableNumber(row.trigger_confidence),
    createdAt: toIso(row.created_at),
  };
}

function mapAnnotationRow(row: AnnotationDbRow): ChatFeedbackAnnotationDTO {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    messageId: row.message_id ? String(row.message_id) : null,
    source: String(row.source) as ChatFeedbackSource,
    rating:
      row.rating === 'UP' || row.rating === 'DOWN'
        ? (row.rating as ChatFeedbackRating)
        : null,
    qualityLabel: row.quality_label
      ? (String(row.quality_label) as ChatQualityLabel)
      : null,
    reviewerId: row.reviewer_id ? String(row.reviewer_id) : null,
    note: row.note ? String(row.note) : null,
    suggestedAnswer: row.suggested_answer ? String(row.suggested_answer) : null,
    promotedRagDocId: row.promoted_rag_doc_id ? String(row.promoted_rag_doc_id) : null,
    createdAt: toIso(row.created_at),
  };
}

export class ChatSessionService {
  private retentionTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly ragService: CopilotRagService,
    private readonly orchestrator: RuleBasedMcpOrchestrator,
    private readonly redisCache: RedisSemanticCache,
    private readonly config: McpCopilotConfig,
    private readonly logger: Logger,
    private readonly options: ChatSessionServiceOptions = {},
  ) {}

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
    payload: Record<string, unknown>;
    correlationId?: string;
  }): Promise<boolean> {
    const nowIso = new Date().toISOString();
    const notifyAdmin = params.notifyAdminQueue ?? true;
    const envelope: InternalChatRealtimeEvent = {
      event: params.event,
      sessionId: params.sessionId,
      channel: params.channel,
      status: params.status,
      aiMuted: params.aiMuted,
      notifyAdminQueue: notifyAdmin,
      broadcastToAdminQueue: notifyAdmin,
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
    const timer = setTimeout(() => controller.abort(), 900);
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

  private async appendMessageTx(
    tx: Pick<RagVectorDbClient, 'query'>,
    params: {
      sessionId: string;
      senderType: ChatSenderType;
      senderId?: string | null;
      rawContent: string;
      intentDetected?: string | null;
      confidenceScore?: number | null;
      ragCitations?: readonly ChatRagCitationDTO[];
      ragStatus?: ChatRagStatus;
      productCards?: readonly Record<string, unknown>[];
      actionCards?: readonly Record<string, unknown>[];
      modelName?: string | null;
      latencyMs?: number;
      promptTokens?: number;
      completionTokens?: number;
      securityFlags?: Record<string, unknown> | null;
      traceId?: string | null;
      encryptRawContent?: boolean;
    },
  ): Promise<ChatMessageDTO> {
    // Lock session row inside transaction for strictly atomic seq_no allocation
    await tx.query('SELECT id FROM chat_sessions WHERE id = $1 FOR UPDATE', [
      params.sessionId,
    ]);
    const seqRes = await tx.query<{ next_seq: number | string }>(
      'SELECT COALESCE(MAX(seq_no), 0)::int + 1 AS next_seq FROM chat_messages WHERE session_id = $1',
      [params.sessionId],
    );
    const nextSeq = Number(seqRes.rows[0]?.next_seq ?? 1);

    const piiReport = maskPiiWithReport(params.rawContent);
    const encryptedRef =
      params.encryptRawContent === false
        ? null
        : encryptPiiContent(params.rawContent, this.config.piiEncryptionSecret);
    const messageId = `msg_${randomUUID()}`;

    const enrichedActionCards = (params.actionCards ?? []).map((card) => ({
      ...card,
      sessionId: params.sessionId,
      messageId,
      ...(params.traceId ? { traceId: params.traceId } : {}),
    }));

    const insertRes = await tx.query<MessageDbRow>(
      `INSERT INTO chat_messages (
         id, session_id, seq_no, sender_type, sender_id,
         content_redacted, content_encrypted_ref, pii_masked_types_jsonb,
         intent_detected, confidence_score, rag_citations_jsonb, rag_status,
         product_cards_jsonb, action_cards_jsonb, model_name,
         latency_ms, prompt_tokens, completion_tokens, security_flags_jsonb, trace_id, created_at
       )
       VALUES (
         $1, $2, $3, $4, $5,
         $6, $7, $8::jsonb,
         $9, $10, $11::jsonb, $12,
         $13::jsonb, $14::jsonb, $15,
         $16, $17, $18, $19::jsonb, $20, NOW()
       )
       RETURNING *`,
      [
        messageId,
        params.sessionId,
        nextSeq,
        params.senderType,
        params.senderId ?? null,
        piiReport.maskedText,
        encryptedRef,
        JSON.stringify(piiReport.piiMaskedTypes),
        params.intentDetected ?? null,
        params.confidenceScore ?? null,
        JSON.stringify(params.ragCitations ?? []),
        params.ragStatus ?? ChatRagStatus.SKIPPED,
        JSON.stringify(params.productCards ?? []),
        JSON.stringify(enrichedActionCards),
        params.modelName ?? null,
        Math.max(0, Math.round(params.latencyMs ?? 0)),
        Math.max(0, Math.round(params.promptTokens ?? 0)),
        Math.max(0, Math.round(params.completionTokens ?? 0)),
        JSON.stringify(params.securityFlags ?? {}),
        params.traceId ?? null,
      ],
    );

    await tx.query(
      'UPDATE chat_sessions SET last_message_at = NOW(), updated_at = NOW() WHERE id = $1',
      [params.sessionId],
    );

    return mapMessageRow(insertRes.rows[0]);
  }

  private async getSessionRowById(sessionId: string): Promise<SessionDbRow | null> {
    const db = await this.getDb();
    const res = await db.query<SessionDbRow>(
      `SELECT s.*,
              (SELECT COUNT(*)::int FROM chat_messages m WHERE m.session_id = s.id) AS message_count,
              (SELECT m.content_redacted FROM chat_messages m WHERE m.session_id = s.id ORDER BY m.seq_no DESC LIMIT 1) AS last_message_preview,
              (SELECT COALESCE(AVG(NULLIF(m.latency_ms, 0)), 0)::float8 FROM chat_messages m WHERE m.session_id = s.id AND m.sender_type = 'AI_ASSISTANT') AS avg_latency_ms,
              EXISTS (
                SELECT 1 FROM chat_messages m
                WHERE m.session_id = s.id
                  AND (
                    COALESCE((m.security_flags_jsonb->>'blocked')::boolean, FALSE) = TRUE
                    OR COALESCE((m.security_flags_jsonb->>'promptInjectionDetected')::boolean, FALSE) = TRUE
                  )
              ) AS has_security_flags
       FROM chat_sessions s
       WHERE s.id = $1`,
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
        if (scope.userId && session.user_id && session.user_id !== scope.userId) {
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
    channel: ChatChannel;
    userId?: string | null;
    guestSessionId?: string | null;
    actorRole?: string;
    supplierId?: string | null;
    title?: string | null;
    attributedTryonJobId?: string | null;
    attributedOrderCode?: string | null;
  }): Promise<ChatSessionDTO> {
    if (input.channel === ChatChannel.PARTNER && !input.supplierId?.trim()) {
      throw new ChatSessionError(
        403,
        ErrorCode.FORBIDDEN,
        'Partner Copilot yêu cầu supplier_id xác thực từ JWT.',
      );
    }

    const db = await this.getDb();
    const id = input.id?.trim() || randomUUID();
    const sessionCode = generateSessionCode(input.channel);
    const title = input.title?.trim()
      ? buildSmartTitle(maskPiiWithReport(input.title.trim()).maskedText)
      : DEFAULT_SESSION_TITLE;
    const actorRole =
      input.actorRole?.trim() ||
      (input.channel === ChatChannel.PARTNER
        ? Role.SUPPLIER
        : input.userId
          ? Role.CUSTOMER
          : 'GUEST_CUSTOMER');

    const res = await db.query<SessionDbRow>(
      `INSERT INTO chat_sessions (
         id, session_code, channel, status, user_id, guest_session_id,
         actor_role, supplier_id, title, attributed_tryon_job_id, attributed_order_code,
         last_message_at, created_at, updated_at
       )
       VALUES ($1, $2, $3, 'ACTIVE', $4, $5, $6, $7, $8, $9, $10, NOW(), NOW(), NOW())
       ON CONFLICT (id) DO UPDATE SET updated_at = NOW()
       RETURNING *`,
      [
        id,
        sessionCode,
        input.channel,
        input.userId?.trim() || null,
        input.guestSessionId?.trim() || null,
        actorRole,
        input.supplierId?.trim() || null,
        title,
        input.attributedTryonJobId?.trim() || null,
        input.attributedOrderCode?.trim() || null,
      ],
    );

    return mapSessionRow({ ...res.rows[0], message_count: 0 });
  }

  public async listSessions(filter: {
    channel?: ChatChannel;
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
    minLatencyMs?: number;
    maxLatencyMs?: number;
    includeArchived?: boolean;
    pinEscalatedFirst?: boolean;
    limit?: number;
    offset?: number;
  }): Promise<{
    sessions: ChatSessionDTO[];
    items: ChatSessionDTO[];
    total: number;
    escalatedCount: number;
  }> {
    const db = await this.getDb();
    const conditions: string[] = [];
    const params: unknown[] = [];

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
    if (filter.assignedAgentId) {
      params.push(filter.assignedAgentId.trim());
      conditions.push(`s.assigned_agent_id = $${params.length}`);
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
        WHERE m.session_id = s.id
          AND (
            COALESCE((m.security_flags_jsonb->>'blocked')::boolean, FALSE) = TRUE
            OR COALESCE((m.security_flags_jsonb->>'promptInjectionDetected')::boolean, FALSE) = TRUE
          )
      )`);
    }
    if (filter.search && filter.search.trim()) {
      params.push(`%${filter.search.trim()}%`);
      const qIdx = params.length;
      conditions.push(
        `(s.title ILIKE $${qIdx} OR s.session_code ILIKE $${qIdx} OR COALESCE(s.primary_intent, '') ILIKE $${qIdx} OR EXISTS (SELECT 1 FROM chat_messages m WHERE m.session_id = s.id AND m.content_redacted ILIKE $${qIdx}))`,
      );
    }

    const whereSql =
      conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(100, Math.floor(filter.limit ?? 30)));
    const offset = Math.max(0, Math.floor(filter.offset ?? 0));

    const orderSql = filter.pinEscalatedFirst
      ? `ORDER BY CASE
           WHEN s.status = 'ESCALATED_TO_HUMAN' THEN 0
           WHEN s.status = 'AGENT_HANDLING' THEN 1
           WHEN s.status = 'FLAGGED_ABUSE' THEN 2
           ELSE 3
         END ASC, s.last_message_at DESC`
      : 'ORDER BY s.last_message_at DESC';

    const countRes = await db.query<{ total: number | string; escalated: number | string }>(
      `SELECT COUNT(*)::int AS total,
              COALESCE(SUM(CASE WHEN s.status = 'ESCALATED_TO_HUMAN' THEN 1 ELSE 0 END), 0)::int AS escalated
       FROM chat_sessions s
       ${whereSql}`,
      params,
    );

    const listParams = [...params, limit, offset];
    const rowsRes = await db.query<SessionDbRow>(
      `SELECT s.*,
              (SELECT COUNT(*)::int FROM chat_messages m WHERE m.session_id = s.id) AS message_count,
              (SELECT m.content_redacted FROM chat_messages m WHERE m.session_id = s.id ORDER BY m.seq_no DESC LIMIT 1) AS last_message_preview,
              (SELECT COALESCE(AVG(NULLIF(m.latency_ms, 0)), 0)::float8 FROM chat_messages m WHERE m.session_id = s.id AND m.sender_type = 'AI_ASSISTANT') AS avg_latency_ms,
              EXISTS (
                SELECT 1 FROM chat_messages m
                WHERE m.session_id = s.id
                  AND (
                    COALESCE((m.security_flags_jsonb->>'blocked')::boolean, FALSE) = TRUE
                    OR COALESCE((m.security_flags_jsonb->>'promptInjectionDetected')::boolean, FALSE) = TRUE
                  )
              ) AS has_security_flags
       FROM chat_sessions s
       ${whereSql}
       ${orderSql}
       LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams,
    );

    let sessions = rowsRes.rows.map(mapSessionRow);
    if (filter.minLatencyMs !== undefined) {
      sessions = sessions.filter((s) => (s.avgLatencyMs ?? 0) >= filter.minLatencyMs!);
    }
    if (filter.maxLatencyMs !== undefined) {
      sessions = sessions.filter((s) => (s.avgLatencyMs ?? 0) <= filter.maxLatencyMs!);
    }

    return {
      sessions,
      items: sessions,
      total: Number(countRes.rows[0]?.total ?? sessions.length),
      escalatedCount: Number(countRes.rows[0]?.escalated ?? 0),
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
    } = {},
  ): Promise<ChatSessionDetailDTO> {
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
    const [msgsRes, tracesRes, handoverRes, annotRes] = await Promise.all([
      db.query<MessageDbRow>(
        `SELECT m.*,
                (
                  SELECT a.rating FROM chat_feedback_annotations a
                  WHERE a.message_id = m.id AND a.rating IS NOT NULL
                  ORDER BY a.created_at DESC
                  LIMIT 1
                ) AS feedback_rating
         FROM chat_messages m
         WHERE m.session_id = $1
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
    ]);

    return {
      session: mapSessionRow(row),
      messages: msgsRes.rows.map(mapMessageRow),
      toolTraces: tracesRes.rows.map(mapToolTraceRow),
      handoverEvents: handoverRes.rows.map(mapHandoverRow),
      feedbackAnnotations: annotRes.rows.map(mapAnnotationRow),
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
       SET status = 'ARCHIVED', ai_muted = TRUE, updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [sessionId],
    );
    const updated = mapSessionRow(updatedRes.rows[0]);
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

    const sessions = res.rows.map(mapSessionRow);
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
  public async loadSlidingWindowHistory(
    sessionId: string,
    maxTurns = 12,
  ): Promise<Array<{ role: 'user' | 'assistant'; content: string }>> {
    const db = await this.getDb();
    const maxMessages = Math.max(2, Math.min(48, Math.floor(maxTurns) * 2));
    const res = await db.query<{ sender_type: string; content_redacted: string }>(
      `SELECT sender_type, content_redacted
       FROM (
         SELECT seq_no, sender_type, content_redacted
         FROM chat_messages
         WHERE session_id = $1
           AND sender_type IN ('USER', 'AI_ASSISTANT', 'HUMAN_AGENT')
         ORDER BY seq_no DESC
         LIMIT $2
       ) recent
       ORDER BY seq_no ASC`,
      [sessionId, maxMessages],
    );

    return res.rows.map((row) => ({
      role: row.sender_type === ChatSenderType.USER ? 'user' : 'assistant',
      content: String(row.content_redacted ?? ''),
    }));
  }

  public async sendMessage(
    sessionId: string,
    input: {
      message: string;
      context?: Record<string, unknown>;
      bodyProfile?: Record<string, unknown>;
      bypassCache?: boolean;
      attributedTryonJobId?: string;
      attributedOrderCode?: string;
      guestSessionId?: string;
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
    const status = String(existingRow.status) as ChatSessionStatus;

    // Load prior 12-turn sliding history BEFORE appending current message
    const priorHistory = await this.loadSlidingWindowHistory(sessionId, 12);
    const priorUserMessages = priorHistory
      .filter((h) => h.role === 'user')
      .map((h) => h.content);

    // 1. Persist USER message atomically (with PII redaction + AES-256-GCM ref)
    const userMessage = await db.transaction(async (tx) => {
      const msg = await this.appendMessageTx(tx, {
        sessionId,
        senderType: ChatSenderType.USER,
        senderId: caller.userId || existingRow.user_id || existingRow.guest_session_id,
        rawContent: input.message,
        traceId: caller.correlationId,
      });

      // Smart auto-title on first USER turn + attribution updates
      const shouldSetTitle =
        !existingRow.title ||
        existingRow.title.trim() === DEFAULT_SESSION_TITLE ||
        existingRow.title.trim().length === 0;
      const nextTitle = shouldSetTitle
        ? buildSmartTitle(msg.contentRedacted)
        : existingRow.title;

      await tx.query(
        `UPDATE chat_sessions
         SET title = $2,
             attributed_tryon_job_id = COALESCE($3, attributed_tryon_job_id),
             attributed_order_code = COALESCE($4, attributed_order_code),
             updated_at = NOW()
         WHERE id = $1`,
        [
          sessionId,
          nextTitle,
          input.attributedTryonJobId?.trim() || null,
          input.attributedOrderCode?.trim() || null,
        ],
      );
      return msg;
    });

    const refreshedAfterUser = mapSessionRow(
      (await this.getSessionRowById(sessionId)) ?? existingRow,
    );

    // Fire realtime event for incoming user message immediately (< 1s)
    await this.emitRealtimeEvent({
      event: CHAT_SOCKET_EVENTS.MESSAGE,
      sessionId,
      channel,
      status: refreshedAfterUser.status,
      aiMuted: refreshedAfterUser.aiMuted,
      notifyAdminQueue:
        refreshedAfterUser.status === ChatSessionStatus.ESCALATED_TO_HUMAN ||
        refreshedAfterUser.status === ChatSessionStatus.AGENT_HANDLING,
      correlationId: caller.correlationId,
      payload: {
        sessionId,
        channel,
        status: refreshedAfterUser.status,
        aiMuted: refreshedAfterUser.aiMuted,
        message: userMessage,
        timestamp: userMessage.createdAt,
      },
    });

    // 2. HARD AI MUTE GUARD (DoD #3 & DoD #5):
    // When ai_muted === true OR status is AGENT_HANDLING / FLAGGED_ABUSE / ARCHIVED,
    // NEVER invoke LLM or Orchestrator (0 LLM calls!).
    const isHardMuted =
      Boolean(existingRow.ai_muted) ||
      status === ChatSessionStatus.AGENT_HANDLING ||
      status === ChatSessionStatus.FLAGGED_ABUSE ||
      status === ChatSessionStatus.ARCHIVED;

    if (isHardMuted) {
      return {
        session: refreshedAfterUser,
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

    // 3. Run Orchestrator with 12-turn sliding history from chat_messages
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

    const chatResult = await this.orchestrator.handleChat(
      {
        message: input.message,
        sessionId,
        portal,
        channel,
        guestSessionId:
          input.guestSessionId ?? existingRow.guest_session_id ?? undefined,
        history: priorHistory,
        bodyProfile: input.bodyProfile,
        bypassCache: input.bypassCache,
        context: {
          ...(input.context ?? {}),
          ...(existingRow.supplier_id ? { supplierId: existingRow.supplier_id } : {}),
        },
      },
      effectiveCaller,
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
        modelName: aiData.modelUsed || 'atelier-copilot:v1',
        latencyMs: aiData.latencyMs,
        promptTokens: aiData.promptEvalCount,
        completionTokens: aiData.evalCount,
        securityFlags,
        traceId: aiData.traceId || caller.correlationId,
      });

      // Mirror security flags onto the triggering USER message if guardrail blocked it
      if (securityFlags.blocked || securityFlags.promptInjectionDetected) {
        await tx.query(
          `UPDATE chat_messages SET security_flags_jsonb = $2::jsonb WHERE id = $1`,
          [userMessage.id, JSON.stringify(securityFlags)],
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
          matchingCard && typeof matchingCard.entityId === 'string'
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

      await tx.query(
        `UPDATE chat_sessions
         SET primary_intent = COALESCE($2, primary_intent),
             model_name = COALESCE($3, model_name),
             min_confidence = CASE
               WHEN min_confidence IS NULL THEN $4
               ELSE LEAST(min_confidence, $4)
             END,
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

    // 5. STOREFRONT AUTO-ESCALATION CHECK (< 0.65 confidence OR frustration/repeated RMA)
    // Never escalate Layer-6 guardrail / STOREFRONT_PRIVILEGE_RULES refusals to CSKH!
    let escalated = false;
    let handoverEvent: ChatHandoverEventDTO | null = null;
    const isLayer6GuardrailRefusal =
      Boolean(aiData.guardrailBlocked) ||
      Boolean(aiData.promptInjectionDetected) ||
      Boolean(securityFlags.blocked) ||
      securityFlags.blockedLayer === 'LAYER_6_GUARDRAILS' ||
      aiData.detectedIntent === 'SECURITY_BLOCKED';
    if (
      channel === ChatChannel.STOREFRONT &&
      status === ChatSessionStatus.ACTIVE &&
      !isLayer6GuardrailRefusal
    ) {
      const frustration = detectFrustrationOrRepeatedRma(
        input.message,
        priorUserMessages,
      );
      if (frustration.triggered) {
        const esc = await this.transitionToEscalated(sessionId, {
          eventType: ChatHandoverEventType.AUTO_FRUSTRATION_RMA,
          actorId: 'system-auto-escalation',
          actorRole: 'SYSTEM',
          reason:
            frustration.reason ??
            'Phát hiện tín hiệu cần hỗ trợ ưu tiên từ nhân viên tư vấn.',
          triggerConfidence: confidenceScore,
          customerPreview: userMessage.contentRedacted.slice(0, 140),
          correlationId: caller.correlationId,
        });
        escalated = true;
        handoverEvent = esc.handoverEvent;
      } else if (confidenceScore < AUTO_ESCALATION_CONFIDENCE_THRESHOLD) {
        const esc = await this.transitionToEscalated(sessionId, {
          eventType: ChatHandoverEventType.AUTO_LOW_CONFIDENCE,
          actorId: 'system-auto-escalation',
          actorRole: 'SYSTEM',
          reason: `Độ tin cậy AI thấp (${confidenceScore} < ${AUTO_ESCALATION_CONFIDENCE_THRESHOLD}) — tự động chuyển chuyên viên hỗ trợ.`,
          triggerConfidence: confidenceScore,
          customerPreview: userMessage.contentRedacted.slice(0, 140),
          correlationId: caller.correlationId,
        });
        escalated = true;
        handoverEvent = esc.handoverEvent;
      }
    }

    const finalSession = mapSessionRow(
      (await this.getSessionRowById(sessionId)) ?? existingRow,
    );

    return {
      session: finalSession,
      userMessage,
      assistantMessage,
      toolTraces: persistedTraces,
      chatResponse: {
        ...aiData,
        actionCards: assistantMessage.actionCards as unknown as ExtendedCopilotChatResponse['actionCards'],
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
    guestSessionId?: string;
    actorRole: string;
    supplierId?: string;
    userMessageRaw: string;
    aiResponse: ExtendedCopilotChatResponse;
  }): Promise<void> {
    try {
      const existing = await this.getSessionRowById(params.sessionId);
      if (!existing) {
        await this.createSession({
          id: params.sessionId,
          channel: params.channel,
          userId: params.guestSessionId ? null : params.userId,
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

        await tx.query(
          `UPDATE chat_sessions
           SET primary_intent = COALESCE($2, primary_intent),
               model_name = COALESCE($3, model_name),
               rag_hit_count = rag_hit_count + $4,
               rag_miss_count = rag_miss_count + $5,
               updated_at = NOW()
           WHERE id = $1`,
          [
            params.sessionId,
            params.aiResponse.detectedIntent ?? null,
            params.aiResponse.modelUsed ?? null,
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
    },
  ): Promise<{
    session: ChatSessionDTO;
    handoverEvent: ChatHandoverEventDTO;
    systemMessage: ChatMessageDTO;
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
    const fromStatus = String(existing.status) as ChatSessionStatus;
    const reasonText =
      params.reason?.trim() || 'Khách hàng yêu cầu kết nối nhân viên tư vấn trực tiếp.';

    const db = await this.getDb();
    const { handoverEvent, systemMessage } = await db.transaction(async (tx) => {
      await tx.query(
        `UPDATE chat_sessions
         SET status = 'ESCALATED_TO_HUMAN',
             escalation_reason = $2,
             updated_at = NOW()
         WHERE id = $1`,
        [sessionId, reasonText],
      );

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
        senderType: ChatSenderType.SYSTEM,
        senderId: params.actorId ?? 'system',
        rawContent:
          'Phiên trò chuyện đã được chuyển tới hàng đợi chuyên viên tư vấn TryVibe Atelier. Nhân viên sẽ tham gia hỗ trợ quý khách trong giây lát.',
        encryptRawContent: false,
      });

      return { handoverEvent: mapHandoverRow(evRes.rows[0]), systemMessage: sysMsg };
    });

    const updated = mapSessionRow((await this.getSessionRowById(sessionId)) ?? existing);

    const realtimeBroadcasted = await this.emitRealtimeEvent({
      event: CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED,
      sessionId: updated.id,
      channel: updated.channel,
      status: ChatSessionStatus.ESCALATED_TO_HUMAN,
      aiMuted: updated.aiMuted,
      notifyAdminQueue: true,
      correlationId: params.correlationId,
      payload: {
        sessionId: updated.id,
        sessionCode: updated.sessionCode,
        channel: updated.channel,
        eventType: params.eventType,
        status: ChatSessionStatus.ESCALATED_TO_HUMAN,
        reason: reasonText,
        triggerConfidence: params.triggerConfidence ?? null,
        customerPreview: params.customerPreview ?? updated.lastMessagePreview ?? null,
        handoverEvent,
        systemMessage,
        timestamp: handoverEvent.createdAt,
      },
    });

    return { session: updated, handoverEvent, systemMessage, realtimeBroadcasted };
  }

  public async requestHandover(
    sessionId: string,
    input: {
      actorId?: string | null;
      actorRole?: string | null;
      reason?: string | null;
      correlationId?: string;
    },
    scope: {
      userId?: string | null;
      guestSessionId?: string | null;
      requireOwner?: boolean;
    } = {},
  ): Promise<{
    session: ChatSessionDTO;
    handoverEvent: ChatHandoverEventDTO;
    systemMessage: ChatMessageDTO;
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
    this.assertSessionOwnership(existing, scope);

    return this.transitionToEscalated(sessionId, {
      eventType: ChatHandoverEventType.USER_REQUESTED,
      actorId: input.actorId ?? scope.userId ?? scope.guestSessionId ?? null,
      actorRole: input.actorRole ?? existing.actor_role,
      reason: input.reason ?? 'Khách hàng chủ động yêu cầu gặp nhân viên tư vấn.',
      correlationId: input.correlationId,
    });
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
    const isTransfer =
      Boolean(existing.assigned_agent_id) &&
      existing.assigned_agent_id !== input.agentId;
    const eventType = isTransfer
      ? ChatHandoverEventType.AGENT_TRANSFERRED
      : ChatHandoverEventType.AGENT_CLAIMED;

    const db = await this.getDb();
    const { handoverEvent, systemMessage } = await db.transaction(async (tx) => {
      await tx.query(
        `UPDATE chat_sessions
         SET status = 'AGENT_HANDLING',
             ai_muted = TRUE,
             assigned_agent_id = $2,
             updated_at = NOW()
         WHERE id = $1`,
        [sessionId, input.agentId],
      );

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
          input.reason ?? 'Nhân viên tư vấn tiếp quản phiên trò chuyện (Hard AI Mute).',
        ],
      );

      const sysMsg = await this.appendMessageTx(tx, {
        sessionId,
        senderType: ChatSenderType.SYSTEM,
        senderId: input.agentId,
        rawContent:
          'Nhân viên tư vấn TryVibe Atelier đã tiếp nhận phiên trò chuyện và đang hỗ trợ trực tiếp.',
        encryptRawContent: false,
      });

      return { handoverEvent: mapHandoverRow(evRes.rows[0]), systemMessage: sysMsg };
    });

    const updated = mapSessionRow((await this.getSessionRowById(sessionId)) ?? existing);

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
        assignedAgentId: input.agentId,
        assignedAgentName: input.agentName ?? null,
        assignedAgentRole: input.actorRole ?? null,
        handoverEvent,
        systemMessage,
        timestamp: handoverEvent.createdAt,
      },
    });

    return { session: updated, handoverEvent, systemMessage, realtimeBroadcasted };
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
      if (
        !existing.ai_muted ||
        existing.status !== ChatSessionStatus.AGENT_HANDLING
      ) {
        await tx.query(
          `UPDATE chat_sessions
           SET status = 'AGENT_HANDLING',
               ai_muted = TRUE,
               assigned_agent_id = COALESCE(assigned_agent_id, $2),
               updated_at = NOW()
           WHERE id = $1`,
          [sessionId, input.agentId],
        );
      }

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

    const updated = mapSessionRow((await this.getSessionRowById(sessionId)) ?? existing);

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
        timestamp: message.createdAt,
      },
    });

    return { session: updated, message, realtimeBroadcasted };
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
    const db = await this.getDb();
    const { handoverEvent, systemMessage } = await db.transaction(async (tx) => {
      await tx.query(
        `UPDATE chat_sessions
         SET status = 'ACTIVE',
             ai_muted = FALSE,
             escalation_reason = NULL,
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
          'Nhân viên tư vấn đã hoàn tất hỗ trợ. Cố vấn AI TryVibe Atelier đã sẵn sàng tiếp tục đồng hành cùng quý khách.',
        encryptRawContent: false,
      });

      return { handoverEvent: mapHandoverRow(evRes.rows[0]), systemMessage: sysMsg };
    });

    const updated = mapSessionRow((await this.getSessionRowById(sessionId)) ?? existing);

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

  public async closeSession(
    sessionId: string,
    input: {
      actorId: string;
      actorRole?: string | null;
      reason?: string | null;
      forceClose?: boolean;
      allowedChannels?: readonly ChatChannel[];
      correlationId?: string;
    },
  ): Promise<{
    session: ChatSessionDTO;
    handoverEvent: ChatHandoverEventDTO;
    systemMessage: ChatMessageDTO;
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
    this.assertSessionOwnership(existing, { allowedChannels: input.allowedChannels });

    const fromStatus = String(existing.status) as ChatSessionStatus;
    const eventType = input.forceClose
      ? ChatHandoverEventType.FORCE_CLOSED
      : ChatHandoverEventType.SESSION_RESOLVED;

    const db = await this.getDb();
    const { handoverEvent, systemMessage } = await db.transaction(async (tx) => {
      await tx.query(
        `UPDATE chat_sessions
         SET status = 'RESOLVED',
             ai_muted = TRUE,
             updated_at = NOW()
         WHERE id = $1`,
        [sessionId],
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
          input.actorRole ?? Role.ORDER_STAFF,
          input.reason ?? 'Phiên trò chuyện đã được giải quyết và đóng.',
        ],
      );

      const sysMsg = await this.appendMessageTx(tx, {
        sessionId,
        senderType: ChatSenderType.SYSTEM,
        senderId: input.actorId,
        rawContent: 'Phiên hỗ trợ đã kết thúc. Cảm ơn quý khách đã liên hệ TryVibe Atelier.',
        encryptRawContent: false,
      });

      return { handoverEvent: mapHandoverRow(evRes.rows[0]), systemMessage: sysMsg };
    });

    const updated = mapSessionRow((await this.getSessionRowById(sessionId)) ?? existing);

    const realtimeBroadcasted = await this.emitRealtimeEvent({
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
        reason: input.reason ?? null,
        handoverEvent,
        systemMessage,
        timestamp: handoverEvent.createdAt,
      },
    });

    return { session: updated, handoverEvent, systemMessage, realtimeBroadcasted };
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
    const existing = await this.getSessionRowById(sessionId);
    if (!existing) {
      throw new ChatSessionError(
        404,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy phiên trò chuyện "${sessionId}".`,
      );
    }

    const fromStatus = String(existing.status) as ChatSessionStatus;
    const db = await this.getDb();
    const { handoverEvent, systemMessage } = await db.transaction(async (tx) => {
      await tx.query(
        `UPDATE chat_sessions
         SET status = 'FLAGGED_ABUSE',
             ai_muted = TRUE,
             escalation_reason = $2,
             updated_at = NOW()
         WHERE id = $1`,
        [sessionId, input.reason.trim()],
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

    const updated = mapSessionRow((await this.getSessionRowById(sessionId)) ?? existing);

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

  /**
   * Decrypts `content_encrypted_ref` (AES-256-GCM) ONLY when BFF confirms:
   * SUPER_ADMIN + mfaVerified === true (2FA) + valid auditLogId!
   */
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
  ): Promise<{
    sessionId: string;
    auditLogId: string;
    reason: string;
    unmaskedAt: string;
    messages: Array<{
      id: string;
      seqNo: number;
      senderType: ChatSenderType;
      contentRedacted: string;
      contentUnmasked: string | null;
      anonymized: boolean;
      piiMaskedTypes: string[];
      createdAt: string;
    }>;
  }> {
    const normalizedRoles = input.actorRoles.map((r) => String(r).toUpperCase());
    if (!normalizedRoles.includes(Role.SUPER_ADMIN)) {
      throw new ChatSessionError(
        403,
        ErrorCode.FORBIDDEN,
        'Chỉ SUPER_ADMIN mới được phép giải che PII phiên trò chuyện.',
      );
    }
    if (!input.mfaVerified) {
      throw new ChatSessionError(
        403,
        ErrorCode.FORBIDDEN,
        'Giải che PII bắt buộc xác thực 2FA (mfaVerified === true).',
      );
    }
    if (!input.auditLogId || !input.auditLogId.trim()) {
      throw new ChatSessionError(
        403,
        ErrorCode.FORBIDDEN,
        'Thiếu auditLogId xác nhận ghi nhật ký giải che PII.',
      );
    }

    const existing = await this.getSessionRowById(sessionId);
    if (!existing) {
      throw new ChatSessionError(
        404,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy phiên trò chuyện "${sessionId}".`,
      );
    }

    const db = await this.getDb();
    const res = await db.query<MessageDbRow>(
      `SELECT * FROM chat_messages
       WHERE session_id = $1
       ORDER BY seq_no ASC`,
      [sessionId],
    );

    const filterIds =
      Array.isArray(input.messageIds) && input.messageIds.length > 0
        ? new Set(input.messageIds)
        : null;

    const messages = res.rows
      .filter((r) => (!filterIds ? true : filterIds.has(String(r.id))))
      .map((r) => {
        const decrypted = decryptPiiContent(
          r.content_encrypted_ref,
          this.config.piiEncryptionSecret,
        );
        const anonymized = Boolean(existing.anonymized_at) || !r.content_encrypted_ref;
        return {
          id: String(r.id),
          seqNo: Number(r.seq_no),
          senderType: String(r.sender_type) as ChatSenderType,
          contentRedacted: String(r.content_redacted ?? ''),
          contentUnmasked: anonymized ? null : decrypted,
          anonymized,
          piiMaskedTypes: parseJsonValue<string[]>(r.pii_masked_types_jsonb, []),
          createdAt: toIso(r.created_at),
        };
      });

    return {
      sessionId,
      auditLogId: input.auditLogId.trim(),
      reason: input.reason.trim(),
      unmaskedAt: new Date().toISOString(),
      messages,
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
        'SELECT * FROM chat_messages WHERE id = $1 AND session_id = $2',
        [input.messageId, sessionId],
      );
      targetMessage = mRes.rows[0] ?? null;
    } else if (input.traceId) {
      const mRes = await db.query<MessageDbRow>(
        `SELECT * FROM chat_messages
         WHERE session_id = $1 AND trace_id = $2 AND sender_type = 'AI_ASSISTANT'
         ORDER BY seq_no DESC LIMIT 1`,
        [sessionId, input.traceId],
      );
      targetMessage = mRes.rows[0] ?? null;
    } else {
      const mRes = await db.query<MessageDbRow>(
        `SELECT * FROM chat_messages
         WHERE session_id = $1 AND sender_type = 'AI_ASSISTANT'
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
    await this.ragService
      .insertFeedback({
        traceId: targetMessage?.trace_id || input.traceId || annotation.id,
        sessionId,
        portal,
        role: input.actorRole || existing.actor_role || 'CUSTOMER',
        userId: input.reviewerId || scope.userId || scope.guestSessionId || 'anonymous',
        rating: input.rating,
        reason: noteText,
        responseText: targetMessage?.content_redacted ?? null,
      })
      .catch(() => undefined);

    const updated = mapSessionRow((await this.getSessionRowById(sessionId)) ?? existing);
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
    const prevUserRes = await db.query<{ content_redacted: string }>(
      `SELECT content_redacted
       FROM chat_messages
       WHERE session_id = $1 AND sender_type = 'USER' AND seq_no <= $2
       ORDER BY seq_no DESC
       LIMIT 1`,
      [msg.session_id, Number(msg.seq_no)],
    );
    const triggeringQuestion = prevUserRes.rows[0]?.content_redacted ?? null;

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
        had_handover: boolean;
      }>(
        `SELECT s.id, s.channel, s.status, s.rag_hit_count, s.rag_miss_count,
                s.csat_up_count, s.csat_down_count,
                s.attributed_order_code, s.attributed_tryon_job_id,
                EXISTS (
                  SELECT 1 FROM chat_handover_events h
                  WHERE h.session_id = s.id
                    AND h.event_type IN ('USER_REQUESTED', 'AUTO_LOW_CONFIDENCE', 'AUTO_FRUSTRATION_RMA', 'AGENT_CLAIMED')
                ) AS had_handover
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
        user_query: string | null;
        created_at: string | Date;
        promoted_rag_doc_id: string | null;
      }>(
        `SELECT m.id AS message_id,
                m.session_id,
                (
                  SELECT u.content_redacted
                  FROM chat_messages u
                  WHERE u.session_id = m.session_id
                    AND u.sender_type = 'USER'
                    AND u.seq_no < m.seq_no
                  ORDER BY u.seq_no DESC
                  LIMIT 1
                ) AS user_query,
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
    let escalatedSessions = 0;
    let agentHandlingSessions = 0;
    let resolvedSessions = 0;
    let flaggedAbuseSessions = 0;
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

    for (const r of rows) {
      const ch = String(r.channel) as ChatChannel;
      const st = String(r.status) as ChatSessionStatus;
      if (st === ChatSessionStatus.ACTIVE) activeSessions += 1;
      if (st === ChatSessionStatus.ESCALATED_TO_HUMAN) escalatedSessions += 1;
      if (st === ChatSessionStatus.AGENT_HANDLING) agentHandlingSessions += 1;
      if (st === ChatSessionStatus.RESOLVED) resolvedSessions += 1;
      if (st === ChatSessionStatus.FLAGGED_ABUSE) flaggedAbuseSessions += 1;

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
      const q = (m.user_query ?? '').trim();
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

    return {
      periodDays,
      totalSessions,
      activeSessions,
      escalatedSessions,
      agentHandlingSessions,
      resolvedSessions,
      flaggedAbuseSessions,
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

  /**
   * 90-Day PII Auto-Anonymization Job (DoD #5):
   * Nullifies `content_encrypted_ref`, clears `guest_session_id`, sets `status = 'ARCHIVED'`
   * & `anonymized_at = NOW()` for sessions whose `last_message_at` is older than 90 days.
   */
  public async runPiiRetentionJob(nowOverride?: Date): Promise<{
    anonymizedSessions: number;
    clearedMessageRefs: number;
    cutoffIso: string;
  }> {
    const db = await this.getDb();
    const now = nowOverride ?? new Date();
    const cutoff = new Date(now.getTime() - PII_RETENTION_MS);
    const cutoffIso = cutoff.toISOString();
    const nowIso = now.toISOString();

    return db.transaction(async (tx) => {
      const expiredRes = await tx.query<{ id: string }>(
        `SELECT id FROM chat_sessions
         WHERE anonymized_at IS NULL
           AND last_message_at < $1::timestamptz`,
        [cutoffIso],
      );
      const ids = expiredRes.rows.map((r) => String(r.id));
      if (ids.length === 0) {
        return {
          anonymizedSessions: 0,
          clearedMessageRefs: 0,
          cutoffIso,
        };
      }

      const placeholders = ids.map((_, idx) => `$${idx + 1}`).join(', ');
      const clearMsgRes = await tx.query<{ id: string }>(
        `UPDATE chat_messages
         SET content_encrypted_ref = NULL
         WHERE session_id IN (${placeholders})
           AND content_encrypted_ref IS NOT NULL
         RETURNING id`,
        ids,
      );

      await tx.query(
        `UPDATE chat_sessions
         SET guest_session_id = NULL,
             status = 'ARCHIVED',
             ai_muted = TRUE,
             anonymized_at = $${ids.length + 1}::timestamptz,
             updated_at = $${ids.length + 1}::timestamptz
         WHERE id IN (${placeholders})`,
        [...ids, nowIso],
      );

      return {
        anonymizedSessions: ids.length,
        clearedMessageRefs: clearMsgRes.rows.length,
        cutoffIso,
      };
    });
  }
}
