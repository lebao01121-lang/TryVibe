import { randomBytes } from 'node:crypto';
import {
  detectStorefrontPromptInjection,
  isStorefrontSecurityFollowUpBanterUtterance,
  isWittyStorefrontSecurityReplyContent,
} from '@atelier/ai-harness';
import {
  AbuseRestrictionLevel,
  AbuseStrikeSnapshotSchema,
  ChatAgentChannelScope,
  ChatAutoDispatchReason,
  ChatChannel,
  ChatComplaintCategory,
  ChatErpVerificationStatus,
  ChatFeedbackRating,
  ChatFeedbackSource,
  ChatHandoverEventType,
  ChatHitlStatus,
  ChatMessageVisibility,
  ChatModelRoutingTier,
  ChatModelRoutingTierSchema,
  ChatPriorityTier,
  ChatProofViewLevel,
  ChatQualityLabel,
  ChatRagStatus,
  ChatResolvedByRole,
  ChatResolvedByRoleSchema,
  ChatSenderType,
  ChatSessionDekStatus,
  ChatSessionDispatchModeSchema,
  ChatSessionStatus,
  ChatToolTraceStatus,
  CopilotChartPayloadSchema,
  CopilotGroundingStatusSchema,
  CustomerLegitimacyVerdict,
  CustomerLegitimacyVerdictSchema,
  CustomerOrderProfileSchema,
  DEFAULT_MAX_RECEIPT_CLARIFICATION_TURNS,
  ErpReceiptCrossCheckSchema,
  ErrorCode,
  FraudClusterRiskLevel,
  FraudClusterRiskLevelSchema,
  FrustrationLevel,
  FrustrationLevelSchema,
  OmnichannelPlatform,
  ReceiptForensicsVerdict,
  ReceiptSemanticExtractionSchema,
  ReceiptVerificationSummarySchema,
  Role,
  SizeExchangeSessionContextSchema,
  SmartHandoverTrigger,
  SmartHandoverTriggerSchema,
  VerifiedOrderProofContextSchema,
  WhisperAssistMetadataSchema,
  WhisperIntentMode,
  foldVietnamese as foldVietnameseText,
  normalizeOmnichannelPlatform,
  toIso,
  toIsoNullable as toNullableIso,
  type AbuseStrikeSnapshot,
  type ChatBroadcastEventName,
  type ChatCompensationResult,
  type ChatFeedbackAnnotationDTO,
  type ChatHandoverEventDTO,
  type ChatHandoverSummaryCard,
  type ChatMessageDTO,
  type ChatRagCitationDTO,
  type ChatSecurityFlagsDTO,
  type ChatSessionDTO,
  type ChatToolTraceDTO,
  type CopilotChartPayload,
  type CopilotGroundingStatus,
  type CustomerOrderProfile,
  type ErpReceiptCrossCheck,
  type ReceiptOcrExtracted,
  type ReceiptSemanticExtraction,
  type ReceiptVerificationSummary,
  type SizeExchangeSessionContext,
  type VerifiedOrderProofContext,
  type WhisperAssistMetadata,
} from '@atelier/contracts';
import { DEFAULT_SLA_WARNING_LEAD_MS } from '../chat-lifecycle-scheduler.js';
import { normalizeVietnameseChatNlp } from '../contextual-nlu-rewriter.js';
import { parseJsonValue } from '../shared/bff-order-stock-hydrator.js';
import {
  ALL_PENDING_RECEIPT_OUTCOMES,
  CLOSED_OR_TERMINAL_CHAT_STATUSES,
  MANUAL_RECONCILIATION_PENDING_OUTCOMES,
  buildReceiptVerificationSummary,
  normalizeAbuseRestrictionLevelValue,
  normalizePersistedMessageAttachment,
  normalizeReceiptForensicsVerdictNullable,
  normalizeReceiptVerificationOutcomeValue,
  parseWithSchema,
  toNullableNumber,
  type NormalizedChatMessageAttachment,
} from './receipt-and-image-forensics.js';

export const DEFAULT_SESSION_TITLE = 'Phiên trò chuyện mới';
export const ENCRYPTED_TITLE_PLACEHOLDER_VI = 'Phiên hội thoại được mã hóa';
export const CHAT_INTEGRITY_DECRYPT_ERROR_VI =
  '[Không thể xác thực toàn vẹn nội dung tin nhắn]';
export const MAX_SESSION_BLIND_INDEX_HASHES = 160;
export const MAX_MESSAGE_BLIND_INDEX_HASHES = 64;
export const HIGH_VALUE_ORDER_THRESHOLD_VND = 5_000_000;
export const PII_RETENTION_DAYS = 90;
export const PII_RETENTION_MS = PII_RETENTION_DAYS * 24 * 60 * 60 * 1000;
export const RETENTION_BATCH_SIZE = 500;
export const MAX_SYNCED_PRESENCE_IDS = 1_024;
export const ENCRYPTION_PREFIX = 'aes256gcm:v1:';
export const ENCRYPTION_PREFIX_V2 = 'aes256gcm:v2:';
export const WRAPPED_DEK_PREFIX = 'kek:v1:';
export const STAFF_HEARTBEAT_ACTIVE_WINDOW_MS = 90_000;
export const IN_FLIGHT_USER_CHAT_OP_TTL_MS = 45_000;

export const CLOSED_STATUS_SQL_LIST =
  "('RESOLVED', 'AUTO_RESOLVED', 'FLAGGED_ABUSE', 'ARCHIVED')";

export const MANUAL_RECONCILIATION_SQL_LIST =
  "('MANUAL_VERIFY_NEEDED', 'MANUAL_RECONCILIATION_REQUIRED', 'AMOUNT_DISCREPANCY_REVIEW')";

export const NEEDS_ACTION_PREDICATE_SQL = `(
  s.status NOT IN ${CLOSED_STATUS_SQL_LIST}
  AND (
    s.status = 'ESCALATED_TO_HUMAN'
    OR (
      s.status = 'AGENT_HANDLING'
      AND (
        COALESCE(s.unread_staff_count, 0) > 0
        OR COALESCE(s.awaiting_staff_reply, FALSE) = TRUE
      )
    )
    OR s.receipt_verification_outcome IN ${MANUAL_RECONCILIATION_SQL_LIST}
  )
)`;

export type ChatSessionErrorCode =
  | ErrorCode
  | 'HANDOVER_LOCKED_ONE_WAY'
  | 'AGENT_ALREADY_HANDLING'
  | 'ATTACHMENT_SHREDDED'
  | 'SESSION_ALREADY_CLAIMED'
  | 'ALREADY_COMPENSATED'
  | 'WIP_CAP_REACHED';

export class ChatSessionError extends Error {
  public readonly statusCode: 400 | 401 | 403 | 404 | 409 | 410 | 422 | 500;
  public readonly code: ChatSessionErrorCode;
  public readonly details?: Record<string, unknown>;

  constructor(
    statusCode: 400 | 401 | 403 | 404 | 409 | 410 | 422 | 500,
    code: ChatSessionErrorCode,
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

export interface SessionCryptoContext {
  sessionKeySalt: string | null;
  cryptoShredded: boolean;
  dek: Buffer | null;
}

export interface BackfillLegacyPlaintextChatsResult {
  processed: number;
  migratedMessages: number;
  skippedBusy: boolean;
}

export interface SessionDbRow {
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
  assigned_agent_name?: string | null;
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
  handover_locked_one_way?: boolean | null;
  handover_lock_reason?: string | null;
  handover_summary_jsonb?: unknown;
  dek_shredded_at?: string | Date | null;
  dek_status?: string | null;
  session_key_salt?: string | null;
  encryption_version?: number | string | null;
  crypto_shredded_at?: string | Date | null;
  last_message_preview_enc?: string | null;
  title_enc?: string | null;
  session_blind_hashes?: string[] | string | null;
  latest_msg_content_redacted?: string | null;
  latest_msg_content_enc?: string | null;
  latest_msg_id?: string | null;
  latest_msg_sender_type?: string | null;
  latest_msg_visibility?: string | null;
  latest_msg_encryption_version?: number | string | null;
  priority_tier?: string | null;
  priority_score?: number | string | null;
  sla_due_at?: string | Date | null;
  escalated_at?: string | Date | null;
  first_agent_reply_at?: string | Date | null;
  consecutive_unresolved_turns?: number | string | null;
  order_total_vnd?: number | string | null;
  complaint_category?: string | null;
  compensation_result_jsonb?: unknown;
  evidence_requested_at?: string | Date | null;
  evidence_reminder_sent_at?: string | Date | null;
  sla_warning_sent_at?: string | Date | null;
  last_ai_confidence?: number | string | null;
  auto_assigned_by_round_robin?: boolean | null;
  dispatch_mode?: string | null;
  auto_assigned_at?: string | Date | null;
  sla_reassign_count?: number | string | null;
  closed_at?: string | Date | null;
  erp_receipt_cross_check_jsonb?: unknown;
  abuse_strike_snapshot_jsonb?: unknown;
  evidence_clarification_turns?: number | string | null;
  receipt_verification_outcome?: string | null;
  abuse_restriction_level?: string | null;
  abuse_cooldown_until?: string | Date | null;
  latest_receipt_verdict?: string | null;
  latest_receipt_extraction_jsonb?: unknown;
  latest_receipt_ocr_jsonb?: unknown;
  latest_receipt_expected_amount_vnd?: number | string | null;
  latest_receipt_discrepancy_vnd?: number | string | null;
  latest_receipt_order_code?: string | null;
  latest_receipt_cross_check_jsonb?: unknown;
  verified_order_context_jsonb?: unknown;
  customer_order_profile_jsonb?: unknown;
  legitimacy_verdict?: string | null;
  handover_intent_trigger?: string | null;
  customer_can_resume_ai?: boolean | null;
  unread_staff_count?: number | string | null;
  awaiting_staff_reply?: boolean | null;
  last_customer_message_at?: string | Date | null;
  last_staff_read_at?: string | Date | null;
  resolved_at?: string | Date | null;
  resolved_by_user_id?: string | null;
  resolved_by_role?: string | null;
  source_platform?: string | null;
  external_thread_id?: string | null;
  external_order_sn?: string | null;
  reply_window_expires_at?: string | Date | null;
  frustration_score?: number | string | null;
  frustration_level?: string | null;
  fraud_cluster_risk?: string | null;
  attachment_count?: number | string | null;
  created_at: string | Date;
  updated_at: string | Date;
  message_count?: number | string | null;
  last_message_preview?: string | null;
  avg_latency_ms?: number | string | null;
  has_security_flags?: boolean | null;
}

export interface SessionDekDbRow {
  session_id: string;
  wrapped_dek: string | null;
  key_version: number | string;
  status: string;
  created_at: string | Date;
  shredded_at: string | Date | null;
  shredded_by: string | null;
  shred_reason: string | null;
}

export interface MessageDbRow {
  id: string;
  session_id: string;
  seq_no: number | string;
  sender_type: string;
  sender_id: string | null;
  visibility?: string | null;
  whisper_metadata_jsonb?: unknown;
  whisper_metadata_enc?: string | null;
  encryption_version?: number | string | null;
  content_enc?: string | null;
  prev_integrity_hash?: string | null;
  integrity_hash?: string | null;
  search_blind_hashes?: string[] | string | null;
  content_redacted: string;
  content_encrypted_ref: string | null;
  pii_masked_types_jsonb: unknown;
  intent_detected: string | null;
  confidence_score: number | string | null;
  rag_citations_jsonb: unknown;
  rag_status: string;
  product_cards_jsonb: unknown;
  action_cards_jsonb: unknown;
  chart_payload_jsonb?: unknown;
  grounding_status?: string | null;
  attachments_jsonb?: unknown;
  model_name: string | null;
  latency_ms: number | string;
  prompt_tokens: number | string;
  completion_tokens: number | string;
  security_flags_jsonb: unknown;
  trace_id: string | null;
  created_at: string | Date;
  feedback_rating?: string | null;
}

export interface ToolTraceDbRow {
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

export interface HandoverEventDbRow {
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

export interface AnnotationDbRow {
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

export interface StaffPresenceDbRow {
  staff_user_id: string;
  staff_display_name: string;
  staff_role: string;
  channel_scope: string;
  is_accepting_chats: boolean;
  presence_status: string;
  active_socket_count: number | string;
  last_seen_at: string | Date;
  last_assigned_at: string | Date | null;
  max_concurrent_sessions: number | string;
  updated_at: string | Date;
}

export interface SlidingWindowHistoryEntry {
  role: 'user' | 'assistant';
  content: string;
  detectedIntent?: string | null;
  matchedSecurityRules?: string[];
}

export interface AppendMessageTxParams {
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
}

export interface EmitRealtimeEventParams {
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
}

export function buildSessionSelectFromSql(msgVisFilter: string): string {
  return `SELECT s.*,
            d.status AS dek_status,
            (SELECT COUNT(*)::int FROM chat_messages m WHERE m.session_id = s.id${msgVisFilter}) AS message_count,
            (SELECT COUNT(*)::int FROM chat_receipt_attachments a WHERE a.session_id = s.id) AS attachment_count,
            (SELECT m.content_redacted FROM chat_messages m WHERE m.session_id = s.id${msgVisFilter} ORDER BY m.seq_no DESC LIMIT 1) AS latest_msg_content_redacted,
            (SELECT m.content_enc FROM chat_messages m WHERE m.session_id = s.id${msgVisFilter} ORDER BY m.seq_no DESC LIMIT 1) AS latest_msg_content_enc,
            (SELECT m.id FROM chat_messages m WHERE m.session_id = s.id${msgVisFilter} ORDER BY m.seq_no DESC LIMIT 1) AS latest_msg_id,
            (SELECT m.sender_type FROM chat_messages m WHERE m.session_id = s.id${msgVisFilter} ORDER BY m.seq_no DESC LIMIT 1) AS latest_msg_sender_type,
            (SELECT m.visibility FROM chat_messages m WHERE m.session_id = s.id${msgVisFilter} ORDER BY m.seq_no DESC LIMIT 1) AS latest_msg_visibility,
            (SELECT m.encryption_version FROM chat_messages m WHERE m.session_id = s.id${msgVisFilter} ORDER BY m.seq_no DESC LIMIT 1) AS latest_msg_encryption_version,
            (SELECT COALESCE(AVG(NULLIF(m.latency_ms, 0)), 0)::float8 FROM chat_messages m WHERE m.session_id = s.id AND m.sender_type = 'AI_ASSISTANT'${msgVisFilter}) AS avg_latency_ms,
            (SELECT a.forensics_verdict FROM chat_receipt_attachments a WHERE a.session_id = s.id AND a.attachment_type = 'BANK_RECEIPT' ORDER BY a.created_at DESC LIMIT 1) AS latest_receipt_verdict,
            (SELECT a.receipt_extraction_jsonb FROM chat_receipt_attachments a WHERE a.session_id = s.id AND a.attachment_type = 'BANK_RECEIPT' ORDER BY a.created_at DESC LIMIT 1) AS latest_receipt_extraction_jsonb,
            (SELECT a.ocr_extracted_jsonb FROM chat_receipt_attachments a WHERE a.session_id = s.id AND a.attachment_type = 'BANK_RECEIPT' ORDER BY a.created_at DESC LIMIT 1) AS latest_receipt_ocr_jsonb,
            (SELECT a.expected_amount_vnd FROM chat_receipt_attachments a WHERE a.session_id = s.id AND a.attachment_type = 'BANK_RECEIPT' ORDER BY a.created_at DESC LIMIT 1) AS latest_receipt_expected_amount_vnd,
            (SELECT a.amount_discrepancy_vnd FROM chat_receipt_attachments a WHERE a.session_id = s.id AND a.attachment_type = 'BANK_RECEIPT' ORDER BY a.created_at DESC LIMIT 1) AS latest_receipt_discrepancy_vnd,
            (SELECT a.order_code FROM chat_receipt_attachments a WHERE a.session_id = s.id AND a.attachment_type = 'BANK_RECEIPT' ORDER BY a.created_at DESC LIMIT 1) AS latest_receipt_order_code,
            (SELECT a.erp_receipt_cross_check_jsonb FROM chat_receipt_attachments a WHERE a.session_id = s.id AND a.attachment_type = 'BANK_RECEIPT' ORDER BY a.created_at DESC LIMIT 1) AS latest_receipt_cross_check_jsonb,
            EXISTS (
              SELECT 1 FROM chat_messages m
              WHERE m.session_id = s.id${msgVisFilter}
                AND (
                  COALESCE((m.security_flags_jsonb->>'blocked')::boolean, FALSE) = TRUE
                  OR COALESCE((m.security_flags_jsonb->>'promptInjectionDetected')::boolean, FALSE) = TRUE
                )
            ) AS has_security_flags
     FROM chat_sessions s
     LEFT JOIN chat_session_deks d ON d.session_id = s.id`;
}

export function resolvePrimaryStaffRoleLabel(
  roleStr?: string | null,
  roles?: readonly string[],
): string {
  const tokens: string[] = [];
  if (Array.isArray(roles)) {
    for (const r of roles) {
      if (typeof r === 'string' && r.trim()) tokens.push(r.trim().toUpperCase());
    }
  }
  if (typeof roleStr === 'string' && roleStr.trim()) {
    for (const part of roleStr.split(',')) {
      if (part.trim()) tokens.push(part.trim().toUpperCase());
    }
  }
  if (tokens.includes(Role.SUPER_ADMIN)) return Role.SUPER_ADMIN;
  if (tokens.includes(Role.ORDER_STAFF)) return Role.ORDER_STAFF;
  if (tokens.includes(Role.CATALOG_AI_OPERATOR)) return Role.CATALOG_AI_OPERATOR;
  if (tokens.includes(Role.WAREHOUSE_MANAGER)) return Role.WAREHOUSE_MANAGER;
  return tokens[0] || Role.ORDER_STAFF;
}

export const AUTO_DISPATCH_REASON_LABELS_VI: Record<ChatAutoDispatchReason, string> = {
  [ChatAutoDispatchReason.SIZE_EXCHANGE_RMA_CREATED]:
    'Khách hàng vừa tạo phiếu đổi size nhanh trên khung chat',
  [ChatAutoDispatchReason.AI_TRIAGE_COMPLETED]:
    'Hồ sơ đơn hàng đã đủ thông tin thẩm định cần chuyên viên duyệt',
  [ChatAutoDispatchReason.CUSTOMER_REQUESTED_HUMAN]:
    'Khách hàng chủ động yêu cầu kết nối trực tiếp chuyên viên CSKH',
  [ChatAutoDispatchReason.QUEUE_DRAIN_ON_AVAILABLE]:
    'Tự động rút phiên ưu tiên từ hàng đợi chờ khi chuyên viên trực tuyến',
  [ChatAutoDispatchReason.SLA_UNREAD_REASSIGN]:
    'Tự động điều chuyển phiên quá hạn SLA 3 phút chưa đọc sang chuyên viên trực tuyến kế tiếp',
};

export function buildAutoDispatchWhisperDossier(params: {
  reason: ChatAutoDispatchReason;
  assignedAgentName?: string | null;
  previousAgentName?: string | null;
  orderCode?: string | null;
  returnEligibilityTextVi?: string | null;
  rmaCode?: string | null;
  productName?: string | null;
  fromSize?: string | null;
  targetSize?: string | null;
  summaryVi?: string | null;
  fallbackReasonText?: string | null;
  generatedAtIso: string;
}): {
  internalContentVi: string;
  whisperMetadata: WhisperAssistMetadata;
} {
  const reasonLabel =
    AUTO_DISPATCH_REASON_LABELS_VI[params.reason] ??
    'Tự động phân công chuyên viên CSKH trực tuyến';
  const cleanOrderCode = params.orderCode
    ? params.orderCode.trim().replace(/^#/, '').toUpperCase()
    : null;
  const cleanRmaCode = params.rmaCode
    ? params.rmaCode.trim().replace(/^#/, '').toUpperCase()
    : null;

  const orderStatusLine = cleanOrderCode
    ? `Đơn **#${cleanOrderCode}** · ${params.returnEligibilityTextVi?.trim() || 'Đã gắn mã đơn trên phiên hỗ trợ'}`
    : params.returnEligibilityTextVi?.trim() ||
      'Chưa gắn mã đơn cụ thể — chuyên viên vui lòng kiểm tra mã đơn trong tin nhắn của khách';

  const rmaParts: string[] = [];
  if (cleanRmaCode) {
    rmaParts.push(`Mã phiếu **#${cleanRmaCode}**`);
  }
  if (params.productName?.trim()) {
    rmaParts.push(params.productName.trim());
  }
  if (params.fromSize?.trim() && params.targetSize?.trim()) {
    rmaParts.push(
      `Đổi Size **${params.fromSize.trim().toUpperCase()} → ${params.targetSize.trim().toUpperCase()}**`,
    );
  } else if (params.targetSize?.trim()) {
    rmaParts.push(`Size yêu cầu **${params.targetSize.trim().toUpperCase()}**`);
  }
  if (params.summaryVi?.trim()) {
    rmaParts.push(params.summaryVi.trim());
  } else if (!cleanRmaCode && params.fallbackReasonText?.trim()) {
    rmaParts.push(params.fallbackReasonText.trim());
  }
  const detailLine =
    rmaParts.length > 0
      ? rmaParts.join(' · ')
      : 'Khách hàng cần chuyên viên CSKH hỗ trợ trực tiếp trên khung chat.';

  let nextActionLine: string;
  if (cleanRmaCode) {
    const targetSzLabel = params.targetSize?.trim()
      ? ` Size ${params.targetSize.trim().toUpperCase()}`
      : '';
    nextActionLine = `Kiểm tra tồn kho thực tế${targetSzLabel}, duyệt phiếu **#${cleanRmaCode}** và nhắn xác nhận lịch thu hồi / giao đổi với khách hàng (lưu ý sản phẩm còn nguyên tem mác & chưa giặt ủi).`;
  } else if (params.reason === ChatAutoDispatchReason.SLA_UNREAD_REASSIGN) {
    nextActionLine = `Phiên được điều chuyển từ ${params.previousAgentName?.trim() || 'chuyên viên trước'} do quá hạn SLA 3 phút chưa mở đọc — vui lòng mở hồ sơ và phản hồi khách hàng ngay.`;
  } else {
    nextActionLine =
      'Xem nhanh tóm tắt hội thoại phía trên, kiểm tra trạng thái đơn hàng liên quan và gửi phản hồi trực tiếp cho khách hàng.';
  }

  const internalContentVi = [
    `[⚡ Tự động phân công: ${reasonLabel}]`,
    `• Đơn hàng & hạn đổi trả: ${orderStatusLine}`,
    `• Hồ sơ phiếu / yêu cầu: ${detailLine}`,
    `• Việc chuyên viên cần xử lý tiếp: ${nextActionLine}`,
  ]
    .join('\n')
    .slice(0, 3900);

  const agentGreetingName = params.assignedAgentName?.trim()
    ? `Chuyên viên ${params.assignedAgentName.trim()}`
    : 'Chuyên viên CSKH';
  const suggestedCustomerReplyVi = cleanRmaCode
    ? `Dạ ${agentGreetingName} của TryVibe Fashion Store xin chào Quý khách ạ! Em đã tiếp nhận phiếu đổi size #${cleanRmaCode}${cleanOrderCode ? ` cho đơn #${cleanOrderCode}` : ''}${params.fromSize && params.targetSize ? ` (Size ${params.fromSize.trim().toUpperCase()} sang Size ${params.targetSize.trim().toUpperCase()})` : ''}. Em đang kiểm tra kho xuất và sẽ xác nhận lịch hỗ trợ thu hồi - giao đổi cho mình ngay bây giờ ạ!`
    : `Dạ ${agentGreetingName} của TryVibe Fashion Store xin chào Quý khách ạ! Em đã tiếp nhận hồ sơ${cleanOrderCode ? ` đơn #${cleanOrderCode}` : ''} của mình và đang kiểm tra trực tiếp để hỗ trợ Quý khách ngay ạ.`;

  const whisperMetadata: WhisperAssistMetadata = {
    internalAnalysisVi: internalContentVi,
    intentMode: WhisperIntentMode.CONVERSATION_ASSIST,
    orderSnapshotCard: null,
    policyCheckResult: null,
    stockAvailabilityItems: [],
    suggestedCustomerReplyVi: suggestedCustomerReplyVi.slice(0, 3900),
    citations: [],
    aiMutedPreserved: true,
    mentionedOrderCodes: cleanOrderCode ? [cleanOrderCode] : [],
    visibilityLevel: ChatProofViewLevel.PARTIAL_STAFF_REDACTED,
    modelUsed: 'tryvibe-auto-dispatch-dossier',
    usedDeterministicFallback: true,
    generatedAt: params.generatedAtIso,
  };

  return {
    internalContentVi,
    whisperMetadata,
  };
}

export function extractMatchedSecurityRulesFromFlags(rawFlags: unknown): string[] | undefined {
  const flags = parseJsonValue<Record<string, unknown> | null>(rawFlags, null);
  if (!flags || !Array.isArray(flags.matchedRules)) {
    return undefined;
  }
  const matched = flags.matchedRules.filter(
    (rule): rule is string => typeof rule === 'string' && rule.trim().length > 0,
  );
  return matched.length > 0 ? matched : undefined;
}

export function isPriorHistoryInSecurityBanterContext(
  priorHistory: ReadonlyArray<SlidingWindowHistoryEntry>,
): boolean {
  if (!Array.isArray(priorHistory) || priorHistory.length === 0) {
    return false;
  }
  for (let i = priorHistory.length - 1; i >= 0; i -= 1) {
    const turn = priorHistory[i];
    if (!turn) continue;
    if (turn.role === 'assistant') {
      const intent = (turn.detectedIntent ?? '').trim().toUpperCase();
      if (intent === 'SECURITY_BLOCKED' || intent === 'SECURITY_FOLLOWUP_BANTER') {
        return true;
      }
      if (Array.isArray(turn.matchedSecurityRules) && turn.matchedSecurityRules.length > 0) {
        return true;
      }
      if (isWittyStorefrontSecurityReplyContent(turn.content)) {
        return true;
      }
      const prevTurn = i > 0 ? priorHistory[i - 1] : undefined;
      if (prevTurn && prevTurn.role === 'user') {
        if (
          Array.isArray(prevTurn.matchedSecurityRules) &&
          prevTurn.matchedSecurityRules.length > 0
        ) {
          return true;
        }
        if (detectStorefrontPromptInjection(prevTurn.content).blocked) {
          return true;
        }
      }
      return false;
    }
  }
  const trailingUser = priorHistory[priorHistory.length - 1];
  if (trailingUser?.role === 'user') {
    return (
      (Array.isArray(trailingUser.matchedSecurityRules) &&
        trailingUser.matchedSecurityRules.length > 0) ||
      detectStorefrontPromptInjection(trailingUser.content).blocked
    );
  }
  return false;
}

export function isStorefrontSecurityFollowUpBanterTurn(
  priorHistory: ReadonlyArray<SlidingWindowHistoryEntry>,
  rawMessage: string,
): boolean {
  if (!isPriorHistoryInSecurityBanterContext(priorHistory)) {
    return false;
  }
  const normalized = normalizeVietnameseChatNlp(rawMessage);
  return (
    isStorefrontSecurityFollowUpBanterUtterance(normalized) ||
    isStorefrontSecurityFollowUpBanterUtterance(rawMessage)
  );
}

export function generateSessionCode(channel: ChatChannel): string {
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

export function buildSmartTitle(redactedMessage: string): string {
  const singleLine = redactedMessage.replace(/\s+/g, ' ').trim();
  if (!singleLine) return DEFAULT_SESSION_TITLE;
  if (singleLine.length <= 64) return singleLine;
  return `${singleLine.slice(0, 61).trimEnd()}…`;
}

export function detectSensitiveDisputeContext(texts: readonly string[]): {
  sensitive: boolean;
  issueCategory: string;
  lockReason: string | null;
} {
  const combined = texts
    .filter(Boolean)
    .map((t) => foldVietnameseText(t))
    .join(' ');
  if (!combined) {
    return { sensitive: false, issueCategory: 'GENERAL_CSKH', lockReason: null };
  }

  const paymentReceiptRe =
    /\b(bien lai|unc|chuyen khoan|vietqr|tru tien|mat tien|chua nhan duoc tien|thanh toan trung|lech tien|sao ke|doi soat|hoa don thanh toan|ngan hang|sepay|bank receipt)\b/i;
  if (paymentReceiptRe.test(combined)) {
    return {
      sensitive: true,
      issueCategory: 'PAYMENT_DISPUTE',
      lockReason:
        'Phiên khiếu nại/đối soát thanh toán hoặc biên lai chuyển khoản — khóa bàn giao một chiều cho nhân viên CSKH.',
    };
  }

  const refundDisputeRe =
    /\b(hoan tien|doi hoan|tra hang hoan tien|lua dao|tranh chap|khieu nai don|khieu nai thanh toan|rma)\b/i;
  if (refundDisputeRe.test(combined)) {
    return {
      sensitive: true,
      issueCategory: 'REFUND_RMA_DISPUTE',
      lockReason:
        'Phiên khiếu nại hoàn tiền / RMA nhạy cảm — khóa bàn giao một chiều cho nhân viên CSKH.',
    };
  }

  return { sensitive: false, issueCategory: 'GENERAL_CSKH', lockReason: null };
}

export function computePercentile(sortedAsc: readonly number[], pct: number): number {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(
    sortedAsc.length - 1,
    Math.max(0, Math.ceil((pct / 100) * sortedAsc.length) - 1),
  );
  return Number(Number(sortedAsc[idx] ?? 0).toFixed(2));
}

export function extractPromotedKeywords(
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

export function detectFrustrationOrRepeatedRma(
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

export function isComplaintOrDisputeMessage(
  message: string,
  complaintCategory?: ChatComplaintCategory | null,
): boolean {
  if (complaintCategory && complaintCategory !== ChatComplaintCategory.GENERAL) {
    return true;
  }
  const folded = foldVietnameseText(message);
  return /\b(khieu nai|su co|bao loi|hang loi|bi rach|rach|hong|loi duong may|sai hang|gui nham|tre giao|chua nhan|tru tien|mat tien|hoan tien|doi tra|rma|thanh toan|bien lai|chuyen khoan|huy don|tranh chap|vietqr|sepay|lech tien)\b/i.test(
    folded,
  );
}

export function mentionsEvidenceWithoutAttachment(
  message: string,
  complaintCategory?: ChatComplaintCategory | null,
): boolean {
  if (
    complaintCategory === ChatComplaintCategory.PAYMENT_DISPUTE ||
    complaintCategory === ChatComplaintCategory.PAID_BUT_CANCELLED ||
    complaintCategory === ChatComplaintCategory.DAMAGE_RMA
  ) {
    return true;
  }
  const folded = foldVietnameseText(message);
  return /\b(bien lai|unc|chuyen khoan|vietqr|tru tien|mat tien|hoa don|sao ke|hang loi|bi rach|rach|hong|loi duong may|o ban|sai mau|sai san pham|gui nham|hu hong|anh chup|minh chung|bang chung)\b/i.test(
    folded,
  );
}

export function computeEscalationPriority(params: {
  eventType: ChatHandoverEventType;
  erpVerificationStatus?: ChatErpVerificationStatus | null;
  forensicsVerdicts?: readonly ReceiptForensicsVerdict[];
  orderTotalVnd?: number | null;
  hasBankReceipt?: boolean;
  hasDamageProof?: boolean;
  hasSecurityFlags?: boolean;
  isSensitiveDispute?: boolean;
  complaintCategory?: ChatComplaintCategory | null;
  now?: Date;
}): {
  priorityTier: ChatPriorityTier;
  priorityScore: number;
  slaMinutes: number;
  slaDueAt: string;
} {
  const verdicts = new Set(params.forensicsVerdicts ?? []);
  const nowMs = (params.now ?? new Date()).getTime();
  const orderTotal = params.orderTotalVnd ?? 0;

  let priorityTier: ChatPriorityTier = ChatPriorityTier.LOW;
  let priorityScore = 25;
  let slaMinutes = 30;

  if (
    params.erpVerificationStatus === ChatErpVerificationStatus.PAID_BUT_CANCELLED ||
    params.eventType === ChatHandoverEventType.AUTO_ERP_DISCREPANCY_CONFIRMED
  ) {
    priorityTier = ChatPriorityTier.URGENT;
    priorityScore = 100;
    slaMinutes = 5;
  } else if (verdicts.has(ReceiptForensicsVerdict.DUPLICATE_RECEIPT)) {
    priorityTier = ChatPriorityTier.URGENT;
    priorityScore = 98;
    slaMinutes = 5;
  } else if (verdicts.has(ReceiptForensicsVerdict.EXIF_SUSPICIOUS)) {
    priorityTier = ChatPriorityTier.URGENT;
    priorityScore = 96;
    slaMinutes = 5;
  } else if (
    params.eventType === ChatHandoverEventType.AUTO_HIGH_VALUE_ORDER ||
    orderTotal >= HIGH_VALUE_ORDER_THRESHOLD_VND
  ) {
    priorityTier = ChatPriorityTier.URGENT;
    priorityScore = 95;
    slaMinutes = 5;
  } else if (
    verdicts.has(ReceiptForensicsVerdict.AMOUNT_MISMATCH) ||
    params.erpVerificationStatus === ChatErpVerificationStatus.AMOUNT_MISMATCH
  ) {
    priorityTier = ChatPriorityTier.HIGH;
    priorityScore = 88;
    slaMinutes = 10;
  } else if (verdicts.has(ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH)) {
    if (
      orderTotal >= HIGH_VALUE_ORDER_THRESHOLD_VND ||
      params.complaintCategory === ChatComplaintCategory.PAID_BUT_CANCELLED
    ) {
      priorityTier = ChatPriorityTier.URGENT;
      priorityScore = 95;
      slaMinutes = 5;
    } else {
      priorityTier = ChatPriorityTier.HIGH;
      priorityScore = 85;
      slaMinutes = 10;
    }
  } else if (params.hasSecurityFlags) {
    priorityTier = ChatPriorityTier.HIGH;
    priorityScore = 85;
    slaMinutes = 10;
  } else if (params.eventType === ChatHandoverEventType.AUTO_MAX_TURNS_UNRESOLVED) {
    priorityTier = ChatPriorityTier.HIGH;
    priorityScore = 82;
    slaMinutes = 10;
  } else if (params.eventType === ChatHandoverEventType.AUTO_FRUSTRATION_RMA) {
    priorityTier = ChatPriorityTier.HIGH;
    priorityScore = 80;
    slaMinutes = 10;
  } else if (
    params.hasBankReceipt ||
    params.complaintCategory === ChatComplaintCategory.PAYMENT_DISPUTE ||
    params.complaintCategory === ChatComplaintCategory.PAID_BUT_CANCELLED
  ) {
    priorityTier = ChatPriorityTier.MEDIUM;
    priorityScore = 65;
    slaMinutes = 20;
  } else if (
    params.hasDamageProof ||
    params.complaintCategory === ChatComplaintCategory.DAMAGE_RMA
  ) {
    priorityTier = ChatPriorityTier.MEDIUM;
    priorityScore = 60;
    slaMinutes = 20;
  } else if (
    params.isSensitiveDispute ||
    params.complaintCategory === ChatComplaintCategory.SHIPPING_DELAY ||
    params.complaintCategory === ChatComplaintCategory.SIZE_EXCHANGE
  ) {
    priorityTier = ChatPriorityTier.MEDIUM;
    priorityScore = 58;
    slaMinutes = 20;
  }

  return {
    priorityTier,
    priorityScore,
    slaMinutes,
    slaDueAt: new Date(nowMs + slaMinutes * 60_000).toISOString(),
  };
}

export function normalizeChatChannelInput(
  raw?: string | null,
): ChatChannel | undefined {
  if (!raw || !raw.trim()) return undefined;
  const upper = raw.trim().toUpperCase();
  if (upper === ChatChannel.STOREFRONT) return ChatChannel.STOREFRONT;
  if (upper === ChatChannel.ADMIN_MCP || upper === 'ADMIN_OPS') {
    return ChatChannel.ADMIN_MCP;
  }
  if (upper === ChatChannel.PARTNER) return ChatChannel.PARTNER;
  return undefined;
}

export function deriveAgentChannelScope(
  roles?: readonly string[] | string | null,
): ChatAgentChannelScope {
  const roleList = Array.isArray(roles)
    ? roles
    : typeof roles === 'string'
      ? roles.split(',')
      : [];
  const normalized = roleList
    .map((r) => String(r).trim().toUpperCase())
    .filter(Boolean);
  const hasBroadRole = normalized.some(
    (r) =>
      r === Role.SUPER_ADMIN ||
      r === Role.CATALOG_AI_OPERATOR ||
      r === Role.WAREHOUSE_MANAGER,
  );
  return hasBroadRole
    ? ChatAgentChannelScope.ALL_CHANNELS
    : ChatAgentChannelScope.STOREFRONT_ONLY;
}

export function isAgentPermittedForChannel(
  scope: ChatAgentChannelScope,
  channel: ChatChannel,
): boolean {
  if (scope === ChatAgentChannelScope.ALL_CHANNELS) {
    return true;
  }
  return channel === ChatChannel.STOREFRONT;
}

export function deriveResolvedByRole(params: {
  explicitRole?: string | null;
  actorRole?: string | null;
  isAutoResolved?: boolean;
}): ChatResolvedByRole {
  if (params.isAutoResolved) {
    return ChatResolvedByRole.SYSTEM_AI;
  }
  const candidates = [params.explicitRole, params.actorRole];
  for (const raw of candidates) {
    if (!raw || typeof raw !== 'string') continue;
    const upper = raw.trim().toUpperCase();
    if (upper === ChatResolvedByRole.SUPER_ADMIN || upper.includes('SUPER_ADMIN')) {
      return ChatResolvedByRole.SUPER_ADMIN;
    }
    if (upper === ChatResolvedByRole.SYSTEM_AI || upper === 'SYSTEM') {
      return ChatResolvedByRole.SYSTEM_AI;
    }
    if (upper === ChatResolvedByRole.ORDER_STAFF || upper.includes('ORDER_STAFF')) {
      return ChatResolvedByRole.ORDER_STAFF;
    }
  }
  return ChatResolvedByRole.ORDER_STAFF;
}

export function buildResolvedCleanupPatch(
  existing: Pick<SessionDbRow, 'receipt_verification_outcome' | 'handover_summary_jsonb'>,
  options?: { preserveReceiptOutcome?: boolean; archivedAtIso?: string },
): {
  shouldClearReceiptOutcome: boolean;
  nextHandoverSummaryJson: string | null;
} {
  const rawOutcome = existing.receipt_verification_outcome
    ? String(existing.receipt_verification_outcome).trim().toUpperCase()
    : null;
  const hasPendingOutcomeCol =
    !options?.preserveReceiptOutcome &&
    Boolean(rawOutcome && ALL_PENDING_RECEIPT_OUTCOMES.has(rawOutcome));

  const rawHandover = existing.handover_summary_jsonb
    ? parseJsonValue<Record<string, unknown> | null>(
        existing.handover_summary_jsonb,
        null,
      )
    : null;
  const summaryRec =
    rawHandover &&
    typeof rawHandover === 'object' &&
    rawHandover.receiptVerificationSummary &&
    typeof rawHandover.receiptVerificationSummary === 'object' &&
    !Array.isArray(rawHandover.receiptVerificationSummary)
      ? (rawHandover.receiptVerificationSummary as Record<string, unknown>)
      : null;
  const rawSummaryOutcome =
    summaryRec && typeof summaryRec.outcome === 'string'
      ? summaryRec.outcome.trim().toUpperCase()
      : null;
  const hasPendingSummaryOutcome =
    !options?.preserveReceiptOutcome &&
    Boolean(rawSummaryOutcome && ALL_PENDING_RECEIPT_OUTCOMES.has(rawSummaryOutcome));

  if (!hasPendingOutcomeCol && !hasPendingSummaryOutcome) {
    return {
      shouldClearReceiptOutcome: false,
      nextHandoverSummaryJson: null,
    };
  }

  const archivedAt = options?.archivedAtIso ?? new Date().toISOString();
  const baseHandover: Record<string, unknown> =
    rawHandover && typeof rawHandover === 'object' && !Array.isArray(rawHandover)
      ? { ...rawHandover }
      : {};

  baseHandover.resolvedArchivedFlags = {
    ...(hasPendingOutcomeCol ? { receiptVerificationOutcome: rawOutcome } : {}),
    ...(hasPendingSummaryOutcome
      ? { receiptSummaryOutcome: rawSummaryOutcome }
      : {}),
    archivedAt,
  };

  if (hasPendingSummaryOutcome && summaryRec) {
    baseHandover.receiptVerificationSummary = {
      ...summaryRec,
      outcome: null,
    };
  }

  return {
    shouldClearReceiptOutcome: hasPendingOutcomeCol,
    nextHandoverSummaryJson: JSON.stringify(baseHandover),
  };
}

export function mapSessionRow(
  row: SessionDbRow,
  maxClarificationTurns = DEFAULT_MAX_RECEIPT_CLARIFICATION_TURNS,
  cryptoOverrides?: {
    title?: string;
    lastMessagePreview?: string | null;
    hasLastMessagePreviewOverride?: boolean;
  },
): ChatSessionDTO {
  const statusVal = String(row.status) as ChatSessionStatus;
  const slaDueIso = toNullableIso(row.sla_due_at);
  const firstAgentReplyIso = toNullableIso(row.first_agent_reply_at);
  const slaWarningSentIso = toNullableIso(row.sla_warning_sent_at);
  const slaDueMs = slaDueIso ? new Date(slaDueIso).getTime() : Number.NaN;
  const firstReplyMs = firstAgentReplyIso ? new Date(firstAgentReplyIso).getTime() : Number.NaN;
  const nowMs = Date.now();
  const isOpenHandover =
    statusVal === ChatSessionStatus.ESCALATED_TO_HUMAN ||
    statusVal === ChatSessionStatus.AGENT_HANDLING;
  const slaBreached = Number.isFinite(slaDueMs)
    ? Number.isFinite(firstReplyMs)
      ? firstReplyMs > slaDueMs
      : isOpenHandover && nowMs > slaDueMs
    : false;
  const slaWarningActive =
    isOpenHandover &&
    !firstAgentReplyIso &&
    !slaBreached &&
    (Boolean(slaWarningSentIso) ||
      (Number.isFinite(slaDueMs) &&
        slaDueMs - nowMs <= DEFAULT_SLA_WARNING_LEAD_MS &&
        slaDueMs >= nowMs));

  const rawPriorityTier = row.priority_tier
    ? String(row.priority_tier).toUpperCase()
    : ChatPriorityTier.LOW;
  const priorityTier = (
    rawPriorityTier === 'CRITICAL' ||
    Object.values(ChatPriorityTier).includes(rawPriorityTier as ChatPriorityTier)
      ? rawPriorityTier
      : ChatPriorityTier.LOW
  ) as ChatPriorityTier;

  const rawComplaintCategory = row.complaint_category
    ? String(row.complaint_category).toUpperCase()
    : null;
  const complaintCategory =
    rawComplaintCategory &&
    Object.values(ChatComplaintCategory).includes(
      rawComplaintCategory as ChatComplaintCategory,
    )
      ? (rawComplaintCategory as ChatComplaintCategory)
      : null;

  const erpReceiptCrossCheck = parseWithSchema<ErpReceiptCrossCheck>(
    ErpReceiptCrossCheckSchema,
    parseJsonValue<unknown>(
      row.erp_receipt_cross_check_jsonb ?? row.latest_receipt_cross_check_jsonb,
      null,
    ),
  );
  const abuseStrikeSnapshot = parseWithSchema<AbuseStrikeSnapshot>(
    AbuseStrikeSnapshotSchema,
    parseJsonValue<unknown>(row.abuse_strike_snapshot_jsonb, null),
  );

  const evidenceClarificationTurns = Math.max(
    0,
    Math.round(Number(row.evidence_clarification_turns ?? 0)),
  );
  const isClosedOrResolved = CLOSED_OR_TERMINAL_CHAT_STATUSES.has(statusVal);
  const rawOutcomeUpper = row.receipt_verification_outcome
    ? String(row.receipt_verification_outcome).trim().toUpperCase()
    : null;
  const isRawOutcomePending = Boolean(
    rawOutcomeUpper && ALL_PENDING_RECEIPT_OUTCOMES.has(rawOutcomeUpper),
  );
  const hasPendingManualReconciliation =
    !isClosedOrResolved &&
    Boolean(
      rawOutcomeUpper && MANUAL_RECONCILIATION_PENDING_OUTCOMES.has(rawOutcomeUpper),
    );
  const receiptVerificationOutcome =
    isClosedOrResolved && isRawOutcomePending
      ? null
      : normalizeReceiptVerificationOutcomeValue(row.receipt_verification_outcome);
  const abuseRestrictionLevel = normalizeAbuseRestrictionLevelValue(
    row.abuse_restriction_level,
    abuseStrikeSnapshot?.restrictionLevel ?? AbuseRestrictionLevel.NONE,
  );
  const abuseCooldownUntil =
    toNullableIso(row.abuse_cooldown_until) ??
    abuseStrikeSnapshot?.cooldownUntil ??
    null;

  const rawHandoverJson = row.handover_summary_jsonb
    ? parseJsonValue<Record<string, unknown> | null>(row.handover_summary_jsonb, null)
    : null;
  const sizeExchangeContext = parseWithSchema<SizeExchangeSessionContext>(
    SizeExchangeSessionContextSchema,
    rawHandoverJson && typeof rawHandoverJson === 'object'
      ? rawHandoverJson.sizeExchangeContext
      : null,
  );

  const isRealHandoverCard = Boolean(
    rawHandoverJson &&
      typeof rawHandoverJson === 'object' &&
      (typeof rawHandoverJson.generatedAt === 'string' ||
        typeof rawHandoverJson.issueCategory === 'string' ||
        typeof rawHandoverJson.riskLevel === 'string' ||
        typeof rawHandoverJson.draftAgentReply === 'string'),
  );
  const handoverSummary: ChatHandoverSummaryCard | null = isRealHandoverCard
    ? (rawHandoverJson as unknown as ChatHandoverSummaryCard)
    : null;

  const latestExtraction = parseWithSchema<ReceiptSemanticExtraction>(
    ReceiptSemanticExtractionSchema,
    parseJsonValue<unknown>(row.latest_receipt_extraction_jsonb, null),
  );

  const latestOcr = parseJsonValue<Partial<ReceiptOcrExtracted> | null>(
    row.latest_receipt_ocr_jsonb,
    null,
  );
  const latestReceiptVerdict = normalizeReceiptForensicsVerdictNullable(
    row.latest_receipt_verdict,
  );

  const rawPersistedSummary = parseWithSchema<ReceiptVerificationSummary>(
    ReceiptVerificationSummarySchema,
    handoverSummary?.receiptVerificationSummary ?? null,
  );
  const persistedSummary: ReceiptVerificationSummary | null =
    rawPersistedSummary &&
    isClosedOrResolved &&
    rawPersistedSummary.outcome &&
    ALL_PENDING_RECEIPT_OUTCOMES.has(String(rawPersistedSummary.outcome).toUpperCase())
      ? { ...rawPersistedSummary, outcome: null }
      : rawPersistedSummary;

  const computedReceiptSummary = buildReceiptVerificationSummary({
    outcome: receiptVerificationOutcome ?? persistedSummary?.outcome ?? null,
    latestVerdict: latestReceiptVerdict ?? persistedSummary?.latestVerdict ?? null,
    crossCheck: erpReceiptCrossCheck,
    extraction: latestExtraction,
    ocr: latestOcr,
    fallbackOrderCode:
      (row.latest_receipt_order_code ? String(row.latest_receipt_order_code) : null) ??
      (row.attributed_order_code ? String(row.attributed_order_code) : null) ??
      persistedSummary?.matchedOrderCode ??
      null,
    fallbackExpectedAmountVnd:
      toNullableNumber(row.latest_receipt_expected_amount_vnd) ??
      persistedSummary?.expectedOrderTotalVnd ??
      null,
    fallbackDiscrepancyVnd:
      toNullableNumber(row.latest_receipt_discrepancy_vnd) ??
      persistedSummary?.amountDeltaVnd ??
      null,
    clarificationTurnsUsed:
      evidenceClarificationTurns || persistedSummary?.clarificationTurnsUsed || 0,
    maxClarificationTurns:
      persistedSummary?.maxClarificationTurns ?? maxClarificationTurns,
    abuseRestrictionLevel,
    cooldownUntil: abuseCooldownUntil,
    customerExplanation: persistedSummary?.customerExplanation ?? null,
  });

  const receiptVerificationSummary: ReceiptVerificationSummary | null =
    computedReceiptSummary ?? persistedSummary ?? null;

  const verifiedOrderContext = parseWithSchema<VerifiedOrderProofContext>(
    VerifiedOrderProofContextSchema,
    parseJsonValue<unknown>(row.verified_order_context_jsonb, null),
  );
  const customerOrderProfile = parseWithSchema<CustomerOrderProfile>(
    CustomerOrderProfileSchema,
    parseJsonValue<unknown>(row.customer_order_profile_jsonb, null),
  );
  const legitimacyVerdict: CustomerLegitimacyVerdict | null =
    parseWithSchema<CustomerLegitimacyVerdict>(
      CustomerLegitimacyVerdictSchema,
      typeof row.legitimacy_verdict === 'string' && row.legitimacy_verdict.trim()
        ? row.legitimacy_verdict.trim().toUpperCase()
        : null,
    ) ??
    customerOrderProfile?.legitimacyVerdict ??
    null;
  const handoverIntentTrigger = parseWithSchema<SmartHandoverTrigger>(
    SmartHandoverTriggerSchema,
    typeof row.handover_intent_trigger === 'string' && row.handover_intent_trigger.trim()
      ? row.handover_intent_trigger.trim().toUpperCase()
      : null,
  );

  const customerCanResumeAi =
    statusVal === ChatSessionStatus.ESCALATED_TO_HUMAN &&
    !row.ai_muted &&
    (row.customer_can_resume_ai === undefined || row.customer_can_resume_ai === null
      ? true
      : Boolean(row.customer_can_resume_ai));

  const parsedResolvedByRole =
    typeof row.resolved_by_role === 'string' && row.resolved_by_role.trim()
      ? ChatResolvedByRoleSchema.safeParse(row.resolved_by_role.trim().toUpperCase())
      : null;
  const resolvedByRole: ChatResolvedByRole | null = parsedResolvedByRole?.success
    ? parsedResolvedByRole.data
    : statusVal === ChatSessionStatus.AUTO_RESOLVED
      ? ChatResolvedByRole.SYSTEM_AI
      : null;
  const closedAtIso = toNullableIso(row.closed_at);
  const resolvedAtIso =
    toNullableIso(row.resolved_at) ??
    (statusVal === ChatSessionStatus.RESOLVED ||
    statusVal === ChatSessionStatus.AUTO_RESOLVED
      ? closedAtIso
      : null);
  const unreadStaffCount = isClosedOrResolved
    ? 0
    : Math.max(0, Math.round(Number(row.unread_staff_count ?? 0)));
  const awaitingStaffReply = isClosedOrResolved
    ? false
    : Boolean(row.awaiting_staff_reply);

  const encryptionVersion = Math.max(
    0,
    Math.round(Number(row.encryption_version ?? 0)),
  );
  const cryptoShreddedAtIso =
    toNullableIso(row.crypto_shredded_at) ?? toNullableIso(row.dek_shredded_at);
  const resolvedTitle =
    cryptoOverrides?.title !== undefined
      ? cryptoOverrides.title
      : row.title
        ? String(row.title)
        : DEFAULT_SESSION_TITLE;
  const hasPreviewField =
    cryptoOverrides?.hasLastMessagePreviewOverride === true ||
    row.last_message_preview !== undefined ||
    row.last_message_preview_enc !== undefined ||
    row.latest_msg_id !== undefined;
  const resolvedPreview =
    cryptoOverrides?.hasLastMessagePreviewOverride === true
      ? (cryptoOverrides.lastMessagePreview ?? null)
      : (row.last_message_preview ?? null);

  return {
    id: String(row.id),
    sessionCode: String(row.session_code),
    channel: String(row.channel) as ChatChannel,
    status: statusVal,
    userId: row.user_id ? String(row.user_id) : null,
    guestSessionId: row.guest_session_id ? String(row.guest_session_id) : null,
    actorRole: row.actor_role ? String(row.actor_role) : null,
    supplierId: row.supplier_id ? String(row.supplier_id) : null,
    title: resolvedTitle,
    primaryIntent: row.primary_intent ? String(row.primary_intent) : null,
    modelName: row.model_name ? String(row.model_name) : null,
    aiMuted: Boolean(row.ai_muted),
    assignedAgentId: row.assigned_agent_id ? String(row.assigned_agent_id) : null,
    assignedAgentName: row.assigned_agent_name ? String(row.assigned_agent_name) : null,
    escalationReason: row.escalation_reason ? String(row.escalation_reason) : null,
    minConfidence: toNullableNumber(row.min_confidence),
    ragHitCount: Number(row.rag_hit_count ?? 0),
    ragMissCount: Number(row.rag_miss_count ?? 0),
    csatUpCount: Number(row.csat_up_count ?? 0),
    csatDownCount: Number(row.csat_down_count ?? 0),
    ...(row.message_count !== undefined && row.message_count !== null
      ? { messageCount: Number(row.message_count) }
      : {}),
    ...(hasPreviewField
      ? { lastMessagePreview: resolvedPreview }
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
    handoverLockedOneWay: Boolean(row.handover_locked_one_way),
    handoverLockReason: row.handover_lock_reason ? String(row.handover_lock_reason) : null,
    handoverSummary,
    dekStatus: (cryptoShreddedAtIso || row.dek_status === ChatSessionDekStatus.SHREDDED
      ? ChatSessionDekStatus.SHREDDED
      : row.dek_status === ChatSessionDekStatus.ACTIVE || encryptionVersion >= 1
        ? ChatSessionDekStatus.ACTIVE
        : ChatSessionDekStatus.LEGACY) as ChatSessionDekStatus,
    dekShreddedAt: toNullableIso(row.dek_shredded_at) ?? cryptoShreddedAtIso,
    encryptionVersion,
    cryptoShreddedAt: cryptoShreddedAtIso,
    storageEncrypted: encryptionVersion >= 1,
    priorityTier,
    priorityScore: Number(row.priority_score ?? 10),
    slaDueAt: slaDueIso,
    escalatedAt: toNullableIso(row.escalated_at),
    firstAgentReplyAt: firstAgentReplyIso,
    slaBreached,
    consecutiveUnresolvedTurns: Math.max(
      0,
      Math.round(Number(row.consecutive_unresolved_turns ?? 0)),
    ),
    orderTotalVnd: toNullableNumber(row.order_total_vnd),
    complaintCategory,
    compensationResult: row.compensation_result_jsonb
      ? parseJsonValue<ChatCompensationResult | null>(row.compensation_result_jsonb, null)
      : null,
    evidenceRequestedAt: toNullableIso(row.evidence_requested_at),
    evidenceReminderSentAt: toNullableIso(row.evidence_reminder_sent_at),
    slaWarningSentAt: slaWarningSentIso,
    slaWarningActive,
    autoAssignedByRoundRobin: Boolean(row.auto_assigned_by_round_robin),
    dispatchMode: (() => {
      if (!row.dispatch_mode) return null;
      const parsedMode = ChatSessionDispatchModeSchema.safeParse(
        String(row.dispatch_mode).trim().toUpperCase(),
      );
      return parsedMode.success ? parsedMode.data : null;
    })(),
    autoAssignedAt: toNullableIso(row.auto_assigned_at),
    slaReassignCount: Math.max(
      0,
      Math.round(Number(row.sla_reassign_count ?? 0)),
    ),
    abuseStrikeSnapshot,
    erpReceiptCrossCheck,
    evidenceClarificationTurns,
    receiptVerificationOutcome,
    abuseRestrictionLevel,
    abuseCooldownUntil,
    receiptVerificationSummary,
    verifiedOrderContext,
    customerOrderProfile,
    legitimacyVerdict,
    sizeExchangeContext,
    handoverIntentTrigger,
    customerCanResumeAi,
    unreadStaffCount,
    awaitingStaffReply,
    lastCustomerMessageAt: toNullableIso(row.last_customer_message_at),
    lastStaffReadAt: toNullableIso(row.last_staff_read_at),
    resolvedAt: resolvedAtIso,
    closedAt: closedAtIso,
    resolvedByUserId: row.resolved_by_user_id ? String(row.resolved_by_user_id) : null,
    resolvedByRole,
    hasPendingManualReconciliation,
    sourcePlatform: normalizeOmnichannelPlatform(
      row.source_platform,
      OmnichannelPlatform.WEB_STOREFRONT,
    ),
    externalThreadId: row.external_thread_id ? String(row.external_thread_id) : null,
    externalOrderSn: row.external_order_sn ? String(row.external_order_sn) : null,
    replyWindowExpiresAt: toNullableIso(row.reply_window_expires_at),
    frustrationScore:
      row.frustration_score !== undefined && row.frustration_score !== null
        ? Math.max(0, Math.min(100, Math.round(Number(row.frustration_score))))
        : 0,
    frustrationLevel: (() => {
      if (!row.frustration_level) return FrustrationLevel.CALM;
      const parsed = FrustrationLevelSchema.safeParse(
        String(row.frustration_level).trim().toUpperCase(),
      );
      return parsed.success ? parsed.data : FrustrationLevel.CALM;
    })(),
    fraudClusterRisk: (() => {
      if (!row.fraud_cluster_risk) return FraudClusterRiskLevel.NONE;
      const parsed = FraudClusterRiskLevelSchema.safeParse(
        String(row.fraud_cluster_risk).trim().toUpperCase(),
      );
      return parsed.success ? parsed.data : FraudClusterRiskLevel.NONE;
    })(),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

export function mapMessageRow(
  row: MessageDbRow,
  options?: {
    includeRoutingTelemetry?: boolean;
    contentRedactedOverride?: string;
    whisperMetadataOverride?: WhisperAssistMetadata | null;
    hasWhisperMetadataOverride?: boolean;
  },
): ChatMessageDTO {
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
  const rawPersistedAttachments = parseJsonValue<unknown[]>(
    row.attachments_jsonb,
    [],
  );
  const persistedAttachments: NormalizedChatMessageAttachment[] = Array.isArray(
    rawPersistedAttachments,
  )
    ? rawPersistedAttachments
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .map((item) => normalizePersistedMessageAttachment(item))
    : [];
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

  const includeRoutingTelemetry = options?.includeRoutingTelemetry === true;
  const parsedRoutingTier =
    includeRoutingTelemetry && rawSecFlags.routingTier !== undefined
      ? ChatModelRoutingTierSchema.safeParse(rawSecFlags.routingTier)
      : null;
  const routingTier: ChatModelRoutingTier | undefined = parsedRoutingTier?.success
    ? parsedRoutingTier.data
    : undefined;
  const complexityReasons: string[] | undefined =
    includeRoutingTelemetry && Array.isArray(rawSecFlags.complexityReasons)
      ? rawSecFlags.complexityReasons
          .map((item) => String(item).trim())
          .filter(Boolean)
      : undefined;
  const conversationalIntent: string | undefined =
    includeRoutingTelemetry &&
    typeof rawSecFlags.conversationalIntent === 'string' &&
    rawSecFlags.conversationalIntent.trim()
      ? rawSecFlags.conversationalIntent.trim()
      : undefined;

  if (!includeRoutingTelemetry && securityFlags) {
    const secRecord = securityFlags as Record<string, unknown>;
    delete secRecord.routingTier;
    delete secRecord.complexityReasons;
    delete secRecord.conversationalIntent;
  }

  const normalizedVisibility: ChatMessageVisibility =
    String(row.visibility ?? '').trim().toUpperCase() ===
    ChatMessageVisibility.INTERNAL_WHISPER
      ? ChatMessageVisibility.INTERNAL_WHISPER
      : ChatMessageVisibility.PUBLIC;
  const rawWhisperMeta =
    options?.hasWhisperMetadataOverride === true
      ? null
      : row.whisper_metadata_jsonb !== null && row.whisper_metadata_jsonb !== undefined
        ? parseJsonValue<unknown>(row.whisper_metadata_jsonb, null)
        : null;
  const parsedWhisperMeta = rawWhisperMeta
    ? WhisperAssistMetadataSchema.safeParse(rawWhisperMeta)
    : null;
  const whisperMetadata: WhisperAssistMetadata | null =
    options?.hasWhisperMetadataOverride === true
      ? (options.whisperMetadataOverride ?? null)
      : parsedWhisperMeta?.success
        ? parsedWhisperMeta.data
        : null;

  const rawChartPayload =
    row.chart_payload_jsonb !== null && row.chart_payload_jsonb !== undefined
      ? parseJsonValue<unknown>(row.chart_payload_jsonb, null)
      : null;
  const parsedChartPayload =
    rawChartPayload !== null
      ? CopilotChartPayloadSchema.safeParse(rawChartPayload)
      : null;
  const chartPayload: CopilotChartPayload | null = parsedChartPayload?.success
    ? parsedChartPayload.data
    : null;

  const parsedGroundingStatus =
    typeof row.grounding_status === 'string' && row.grounding_status.trim()
      ? CopilotGroundingStatusSchema.safeParse(row.grounding_status.trim().toUpperCase())
      : null;
  const groundingStatus: CopilotGroundingStatus | undefined =
    parsedGroundingStatus?.success ? parsedGroundingStatus.data : undefined;

  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    seqNo: Number(row.seq_no),
    senderType: String(row.sender_type) as ChatSenderType,
    senderId: row.sender_id ? String(row.sender_id) : null,
    senderName: null,
    visibility: normalizedVisibility,
    ...(whisperMetadata ? { whisperMetadata } : {}),
    contentRedacted:
      options?.contentRedactedOverride !== undefined
        ? options.contentRedactedOverride
        : String(row.content_redacted ?? ''),
    hasEncryptedContent: Boolean(row.content_encrypted_ref || row.content_enc),
    piiMaskedTypes: Array.isArray(piiMaskedTypes) ? piiMaskedTypes.map(String) : [],
    intentDetected: row.intent_detected ? String(row.intent_detected) : null,
    confidenceScore: toNullableNumber(row.confidence_score),
    ragCitations: Array.isArray(ragCitations) ? ragCitations : [],
    ragStatus: (String(row.rag_status || 'SKIPPED') as ChatRagStatus),
    productCards: Array.isArray(productCards) ? productCards : [],
    actionCards: Array.isArray(actionCards) ? actionCards : [],
    ...(chartPayload ? { chartPayload } : {}),
    ...(groundingStatus ? { groundingStatus } : {}),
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
    ...(Array.isArray(persistedAttachments) && persistedAttachments.length > 0
      ? { attachments: persistedAttachments }
      : {}),
    ...(routingTier !== undefined ? { routingTier } : {}),
    ...(complexityReasons !== undefined ? { complexityReasons } : {}),
    ...(conversationalIntent !== undefined ? { conversationalIntent } : {}),
    createdAt: toIso(row.created_at),
  };
}

export function mapToolTraceRow(row: ToolTraceDbRow): ChatToolTraceDTO {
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

export function mapHandoverRow(row: HandoverEventDbRow): ChatHandoverEventDTO {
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

export function mapAnnotationRow(row: AnnotationDbRow): ChatFeedbackAnnotationDTO {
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
