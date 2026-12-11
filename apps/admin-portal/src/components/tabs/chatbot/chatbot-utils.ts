'use client';

import {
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
  Permission,
  Role,
  canReadCostPrice,
  hasPermission,
  type ChatFeedbackAnnotationDto,
  type ChatHandoverEventDto,
  type ChatMessageDto,
  type ChatRagCitationDto,
  type ChatSecurityFlagsDto,
  type ChatSessionDetailDto,
  type ChatSessionDto,
  type ChatToolTraceDto,
  type ChatbotAnalyticsSummaryDto,
} from '@atelier/contracts';

export interface ChatbotPermissions {
  isSuperAdmin: boolean;
  isOrderStaff: boolean;
  isWarehouseManager: boolean;
  isCatalogAiOperator: boolean;
  isReadOnly: boolean;
  canRead: boolean;
  canHandover: boolean;
  canAnnotate: boolean;
  canModerate: boolean;
  canUnmaskPii: boolean;
  canUnmaskPiiNow: boolean;
  canSeeLayer5Cost: boolean;
  canNavigateRagKb: boolean;
  lockedToStorefrontOnly: boolean;
  allowedChannels: readonly ChatChannel[];
}

export function computeChatbotPermissions(
  roles: readonly Role[],
  mfaVerified: boolean,
): ChatbotPermissions {
  const isSuperAdmin = roles.includes(Role.SUPER_ADMIN);
  const isOrderStaff = roles.includes(Role.ORDER_STAFF);
  const isWarehouseManager = roles.includes(Role.WAREHOUSE_MANAGER);
  const isCatalogAiOperator = roles.includes(Role.CATALOG_AI_OPERATOR);

  const canRead = hasPermission(roles, Permission.CHATBOT_SESSION_READ);
  const canHandover = hasPermission(roles, Permission.CHATBOT_SESSION_HANDOVER);
  const canAnnotate = hasPermission(roles, Permission.CHATBOT_SESSION_ANNOTATE);
  const canModerate =
    isSuperAdmin && hasPermission(roles, Permission.CHATBOT_SESSION_MODERATE);
  const canUnmaskPii = isSuperAdmin;
  const canUnmaskPiiNow = isSuperAdmin && mfaVerified;
  const canSeeLayer5Cost = canReadCostPrice(roles);
  const canNavigateRagKb =
    isSuperAdmin ||
    (isCatalogAiOperator &&
      hasPermission(roles, Permission.CATALOG_PRODUCT_WRITE) &&
      hasPermission(roles, Permission.CATALOG_AI_APPROVE));

  const lockedToStorefrontOnly =
    isOrderStaff && !isSuperAdmin && !isCatalogAiOperator && !isWarehouseManager;

  // Architecture v9.0 (2 Portals :3000 & :3001): strictly 2 active channels (STOREFRONT & ADMIN_MCP)
  const allowedChannels: readonly ChatChannel[] = lockedToStorefrontOnly
    ? [ChatChannel.STOREFRONT]
    : [ChatChannel.STOREFRONT, ChatChannel.ADMIN_MCP];

  const isReadOnly =
    canRead && !canHandover && !canAnnotate && !canModerate;

  return {
    isSuperAdmin,
    isOrderStaff,
    isWarehouseManager,
    isCatalogAiOperator,
    isReadOnly,
    canRead,
    canHandover,
    canAnnotate,
    canModerate,
    canUnmaskPii,
    canUnmaskPiiNow,
    canSeeLayer5Cost,
    canNavigateRagKb,
    lockedToStorefrontOnly,
    allowedChannels,
  };
}

export const CHAT_CHANNEL_LABELS_VI: Record<ChatChannel, string> = {
  [ChatChannel.STOREFRONT]: 'Storefront Khách hàng',
  [ChatChannel.ADMIN_MCP]: 'Admin MCP Copilot',
  [ChatChannel.PARTNER]: 'Đối tác B2B',
};

export const CHAT_CHANNEL_SHORT_VI: Record<ChatChannel, string> = {
  [ChatChannel.STOREFRONT]: 'Storefront',
  [ChatChannel.ADMIN_MCP]: 'Admin MCP',
  [ChatChannel.PARTNER]: 'Đối tác B2B',
};

export const CHAT_STATUS_LABELS_VI: Record<ChatSessionStatus, string> = {
  [ChatSessionStatus.ACTIVE]: 'AI đang hoạt động',
  [ChatSessionStatus.ESCALATED_TO_HUMAN]: 'Chờ nhân viên tiếp quản',
  [ChatSessionStatus.AGENT_HANDLING]: 'Nhân viên đang hỗ trợ',
  [ChatSessionStatus.RESOLVED]: 'Đã đóng phiên',
  [ChatSessionStatus.FLAGGED_ABUSE]: 'Gắn cờ Lạm dụng',
  [ChatSessionStatus.ARCHIVED]: 'Đã lưu trữ (90d)',
};

export const CHAT_QUALITY_LABELS_VI: Record<ChatQualityLabel, string> = {
  [ChatQualityLabel.CHINH_XAC]: 'Chính xác (Đạt chuẩn)',
  [ChatQualityLabel.AO_GIAC]: 'Ảo giác (Hallucination)',
  [ChatQualityLabel.THIEU_TRI_THUC_RAG]: 'Thiếu tri thức RAG',
  [ChatQualityLabel.SAI_CHINH_SACH]: 'Sai chính sách / Quy trình',
};

export const CHAT_HANDOVER_EVENT_LABELS_VI: Record<ChatHandoverEventType, string> = {
  [ChatHandoverEventType.USER_REQUESTED]: 'Khách hàng yêu cầu gặp nhân viên',
  [ChatHandoverEventType.AUTO_LOW_CONFIDENCE]: 'Tự động bàn giao (Độ tin cậy thấp)',
  [ChatHandoverEventType.AUTO_FRUSTRATION_RMA]: 'Tự động bàn giao (Khiếu nại / RMA)',
  [ChatHandoverEventType.AGENT_CLAIMED]: 'Nhân viên đã tiếp quản (Khóa AI)',
  [ChatHandoverEventType.AGENT_TRANSFERRED]: 'Chuyển phiên sang nhân viên khác',
  [ChatHandoverEventType.RELEASED_TO_AI]: 'Trả phiên lại cho AI tự động',
  [ChatHandoverEventType.SESSION_RESOLVED]: 'Đã giải quyết & Đóng phiên',
  [ChatHandoverEventType.FORCE_CLOSED]: 'Buộc đóng phiên (Kiểm duyệt)',
};

export const CHAT_PII_LABELS_VI: Record<string, string> = {
  EMAIL: 'Email',
  PHONE: 'SĐT',
  ADDRESS: 'Địa chỉ',
  CCCD: 'CCCD/CMND',
  BANK_CARD: 'Thẻ ngân hàng',
  BANK_ACCOUNT: 'STK ngân hàng',
};

export const RAG_PROMOTE_CATEGORIES = [
  { value: 'policy_rma', label: 'Chính sách Đổi/Trả (policy_rma)' },
  { value: 'fabric_care', label: 'Bảo quản Vải (fabric_care)' },
  { value: 'sizing', label: 'Bảng Size & Phom (sizing)' },
  { value: 'operations_sop', label: 'SOP Kho vận (operations_sop)' },
  { value: 'privacy_tryon', label: 'Quyền riêng tư Try-On (privacy_tryon)' },
  { value: 'FAQ_POLICY', label: 'FAQ / Chính sách chung (FAQ_POLICY)' },
] as const;

export function getStatusBadgeClasses(
  status: ChatSessionStatus,
  darkMode: boolean,
): string {
  switch (status) {
    case ChatSessionStatus.ESCALATED_TO_HUMAN:
      return darkMode
        ? 'border-rose-400/50 bg-rose-950/75 text-rose-200'
        : 'border-rose-500/40 bg-rose-50 text-rose-800';
    case ChatSessionStatus.AGENT_HANDLING:
      return darkMode
        ? 'border-emerald-400/50 bg-emerald-950/70 text-emerald-200'
        : 'border-emerald-600/35 bg-emerald-50 text-emerald-800';
    case ChatSessionStatus.ACTIVE:
      return darkMode
        ? 'border-[#EBCF8F]/40 bg-[#B08A4A]/20 text-[#EBCF8F]'
        : 'border-[#B08A4A]/40 bg-[#F4EBDA] text-[#7D5B22]';
    case ChatSessionStatus.FLAGGED_ABUSE:
      return darkMode
        ? 'border-red-500/60 bg-red-950/85 text-red-200'
        : 'border-red-600/45 bg-red-50 text-red-800';
    case ChatSessionStatus.RESOLVED:
      return darkMode
        ? 'border-sky-400/35 bg-sky-950/60 text-sky-200'
        : 'border-sky-600/30 bg-sky-50 text-sky-800';
    case ChatSessionStatus.ARCHIVED:
    default:
      return darkMode
        ? 'border-[#B08A4A]/20 bg-[#231912] text-[#C2B3A3]'
        : 'border-[#B08A4A]/25 bg-[#FBF7EF] text-[#7A6A5B]';
  }
}

export function getChannelBadgeClasses(
  channel: ChatChannel,
  darkMode: boolean,
): string {
  switch (channel) {
    case ChatChannel.ADMIN_MCP:
      return darkMode
        ? 'border-amber-400/45 bg-amber-950/60 text-amber-200'
        : 'border-amber-700/30 bg-amber-50 text-amber-900';
    case ChatChannel.PARTNER:
      return darkMode
        ? 'border-indigo-400/45 bg-indigo-950/60 text-indigo-200'
        : 'border-indigo-600/30 bg-indigo-50 text-indigo-800';
    case ChatChannel.STOREFRONT:
    default:
      return darkMode
        ? 'border-[#EBCF8F]/35 bg-[#2A1E17] text-[#EBCF8F]'
        : 'border-[#B08A4A]/35 bg-[#FBF7EF] text-[#5C4630]';
  }
}

export function formatDateTimeVi(iso: string | null | undefined): string {
  if (!iso) return '—';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso.slice(0, 16);
  return new Intl.DateTimeFormat('vi-VN', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(dt);
}

export function formatRelativeTimeVi(iso: string | null | undefined): string {
  if (!iso) return '—';
  const ts = new Date(iso).getTime();
  if (Number.isNaN(ts)) return '—';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'Vừa xong';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} phút trước`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} giờ trước`;
  return formatDateTimeVi(iso);
}

export function formatVnd(amount: number): string {
  return `${new Intl.NumberFormat('vi-VN').format(Math.round(amount))}₫`;
}

// ---------------------------------------------------------------------------
// Defensive DTO normalizers (accept both camelCase and snake_case payloads)
// ---------------------------------------------------------------------------

function asRec(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asStr(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asNullableStr(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function asNum(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function asNullableNum(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function asEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  fallback: T,
): T {
  const upper = typeof value === 'string' ? value.trim().toUpperCase() : '';
  return (allowed as readonly string[]).includes(upper) ? (upper as T) : fallback;
}

export function normalizeChatSession(rawInput: unknown): ChatSessionDto | null {
  const r = asRec(rawInput);
  if (!r) return null;
  const id = asStr(r.id);
  if (!id) return null;

  const channel = asEnum(
    r.channel,
    Object.values(ChatChannel),
    ChatChannel.STOREFRONT,
  );
  const status = asEnum(
    r.status,
    Object.values(ChatSessionStatus),
    ChatSessionStatus.ACTIVE,
  );

  return {
    id,
    sessionCode: asStr(r.sessionCode ?? r.session_code, id.slice(0, 12)),
    channel,
    status,
    userId: asNullableStr(r.userId ?? r.user_id),
    guestSessionId: asNullableStr(r.guestSessionId ?? r.guest_session_id),
    actorRole: asNullableStr(r.actorRole ?? r.actor_role),
    supplierId: asNullableStr(r.supplierId ?? r.supplier_id),
    title: asNullableStr(r.title),
    primaryIntent: asNullableStr(r.primaryIntent ?? r.primary_intent),
    modelName: asNullableStr(r.modelName ?? r.model_name),
    aiMuted: Boolean(r.aiMuted ?? r.ai_muted ?? false),
    assignedAgentId: asNullableStr(r.assignedAgentId ?? r.assigned_agent_id),
    assignedAgentName: asNullableStr(
      r.assignedAgentName ?? r.assigned_agent_name,
    ),
    escalationReason: asNullableStr(r.escalationReason ?? r.escalation_reason),
    minConfidence: asNullableNum(r.minConfidence ?? r.min_confidence),
    ragHitCount: Math.max(0, Math.round(asNum(r.ragHitCount ?? r.rag_hit_count, 0))),
    ragMissCount: Math.max(
      0,
      Math.round(asNum(r.ragMissCount ?? r.rag_miss_count, 0)),
    ),
    csatUpCount: Math.max(0, Math.round(asNum(r.csatUpCount ?? r.csat_up_count, 0))),
    csatDownCount: Math.max(
      0,
      Math.round(asNum(r.csatDownCount ?? r.csat_down_count, 0)),
    ),
    messageCount:
      r.messageCount !== undefined || r.message_count !== undefined
        ? Math.max(0, Math.round(asNum(r.messageCount ?? r.message_count, 0)))
        : undefined,
    lastMessagePreview: asNullableStr(
      r.lastMessagePreview ?? r.last_message_preview,
    ),
    avgLatencyMs: asNullableNum(r.avgLatencyMs ?? r.avg_latency_ms),
    hasSecurityFlags: Boolean(
      r.hasSecurityFlags ?? r.has_security_flags ?? false,
    ),
    attributedTryonJobId: asNullableStr(
      r.attributedTryonJobId ?? r.attributed_tryon_job_id,
    ),
    attributedOrderCode: asNullableStr(
      r.attributedOrderCode ?? r.attributed_order_code,
    ),
    lastMessageAt: asNullableStr(r.lastMessageAt ?? r.last_message_at),
    anonymizedAt: asNullableStr(r.anonymizedAt ?? r.anonymized_at),
    createdAt: asStr(r.createdAt ?? r.created_at, new Date().toISOString()),
    updatedAt: asStr(r.updatedAt ?? r.updated_at, new Date().toISOString()),
  };
}

export function normalizeRagCitation(rawInput: unknown): ChatRagCitationDto | null {
  const r = asRec(rawInput);
  if (!r) return null;
  const sourceId = asStr(
    r.sourceId ?? r.source_id ?? r.docId ?? r.doc_id ?? r.id,
    'rag-doc',
  );
  const title = asStr(r.title, sourceId);
  const score = Math.max(0, asNum(r.rrfScore ?? r.rrf_score ?? r.score, 0));
  return {
    sourceId,
    docId: asNullableStr(r.docId ?? r.doc_id),
    title,
    snippet: asStr(r.snippet ?? r.content, ''),
    score,
    rrfScore: asNullableNum(r.rrfScore ?? r.rrf_score) ?? score,
    cosineSimilarity: asNullableNum(
      r.cosineSimilarity ?? r.cosine_similarity ?? r.vectorScore ?? r.vector_score,
    ),
    keywordScore: asNullableNum(r.keywordScore ?? r.keyword_score),
    category: asNullableStr(r.category),
    sourceType: asNullableStr(r.sourceType ?? r.source_type),
  };
}

export function normalizeSecurityFlags(
  rawInput: unknown,
): ChatSecurityFlagsDto | null {
  const r = asRec(rawInput);
  if (!r) return null;
  const matchedRaw = r.matchedRules ?? r.matched_rules ?? r.matchedPatterns;
  const matchedRules = Array.isArray(matchedRaw)
    ? matchedRaw.map(String).filter(Boolean)
    : [];
  const promptInjectionDetected = Boolean(
    r.promptInjectionDetected ?? r.prompt_injection_detected ?? false,
  );
  const blocked = Boolean(r.blocked ?? false);
  const blockedLayer = asNullableStr(r.blockedLayer ?? r.blocked_layer);
  if (!promptInjectionDetected && !blocked && matchedRules.length === 0 && !blockedLayer) {
    return null;
  }
  const sevRaw = String(r.severity ?? 'NONE').toUpperCase();
  const severity =
    sevRaw === 'LOW' || sevRaw === 'HIGH' || sevRaw === 'CRITICAL'
      ? sevRaw
      : promptInjectionDetected || blocked
        ? 'HIGH'
        : 'NONE';

  return {
    promptInjectionDetected,
    blocked,
    blockedLayer,
    severity,
    matchedRules,
    reason: asNullableStr(r.reason),
  };
}

export function normalizeChatMessage(rawInput: unknown): ChatMessageDto | null {
  const r = asRec(rawInput);
  if (!r) return null;
  const id = asStr(r.id);
  if (!id) return null;

  const rawCitations = r.ragCitations ?? r.rag_citations_jsonb ?? r.citations;
  const ragCitations = Array.isArray(rawCitations)
    ? rawCitations
        .map(normalizeRagCitation)
        .filter((x): x is ChatRagCitationDto => Boolean(x))
    : [];

  const rawPii = r.piiMaskedTypes ?? r.pii_masked_types_jsonb;
  const piiMaskedTypes = Array.isArray(rawPii)
    ? rawPii.map(String).filter(Boolean)
    : [];

  const rawProducts = r.productCards ?? r.product_cards_jsonb;
  const productCards = Array.isArray(rawProducts)
    ? rawProducts.filter((x): x is Record<string, unknown> => Boolean(asRec(x)))
    : [];

  const rawActionCards = r.actionCards ?? r.action_cards_jsonb;
  const actionCards = Array.isArray(rawActionCards)
    ? rawActionCards.filter((x): x is Record<string, unknown> => Boolean(asRec(x)))
    : [];

  const rawRating = String(r.feedbackRating ?? r.feedback_rating ?? '').toUpperCase();
  const feedbackRating =
    rawRating === ChatFeedbackRating.UP
      ? ChatFeedbackRating.UP
      : rawRating === ChatFeedbackRating.DOWN
        ? ChatFeedbackRating.DOWN
        : null;

  return {
    id,
    sessionId: asStr(r.sessionId ?? r.session_id),
    seqNo: Math.max(1, Math.round(asNum(r.seqNo ?? r.seq_no, 1))),
    senderType: asEnum(
      r.senderType ?? r.sender_type,
      Object.values(ChatSenderType),
      ChatSenderType.USER,
    ),
    senderId: asNullableStr(r.senderId ?? r.sender_id),
    senderName: asNullableStr(r.senderName ?? r.sender_name),
    contentRedacted: asStr(
      r.contentRedacted ?? r.content_redacted ?? r.content ?? r.text,
      '',
    ),
    contentUnmasked: asNullableStr(r.contentUnmasked ?? r.content_unmasked),
    hasEncryptedContent: Boolean(
      r.hasEncryptedContent ?? r.has_encrypted_content ?? false,
    ),
    piiMaskedTypes,
    intentDetected: asNullableStr(r.intentDetected ?? r.intent_detected),
    confidenceScore: asNullableNum(r.confidenceScore ?? r.confidence_score),
    ragCitations,
    ragStatus: asEnum(
      r.ragStatus ?? r.rag_status,
      Object.values(ChatRagStatus),
      ChatRagStatus.SKIPPED,
    ),
    productCards,
    actionCards,
    modelName: asNullableStr(r.modelName ?? r.model_name),
    latencyMs: asNullableNum(r.latencyMs ?? r.latency_ms),
    promptTokens: asNullableNum(r.promptTokens ?? r.prompt_tokens),
    completionTokens: asNullableNum(r.completionTokens ?? r.completion_tokens),
    securityFlags: normalizeSecurityFlags(
      r.securityFlags ?? r.security_flags_jsonb,
    ),
    traceId: asNullableStr(r.traceId ?? r.trace_id),
    feedbackRating,
    createdAt: asStr(r.createdAt ?? r.created_at, new Date().toISOString()),
  };
}

export function normalizeToolTrace(rawInput: unknown): ChatToolTraceDto | null {
  const r = asRec(rawInput);
  if (!r) return null;
  const id = asStr(r.id);
  const toolName = asStr(r.toolName ?? r.tool_name);
  if (!id && !toolName) return null;

  return {
    id: id || `${toolName}-${asStr(r.createdAt ?? r.created_at)}`,
    sessionId: asStr(r.sessionId ?? r.session_id),
    messageId: asNullableStr(r.messageId ?? r.message_id),
    traceId: asNullableStr(r.traceId ?? r.trace_id),
    toolName: toolName || 'unknown_tool',
    argsRedacted:
      asRec(r.argsRedacted ?? r.args_redacted_jsonb) ?? {},
    resultSummary: asRec(r.resultSummary ?? r.result_summary_jsonb),
    status: asEnum(
      r.status,
      Object.values(ChatToolTraceStatus),
      ChatToolTraceStatus.SUCCESS,
    ),
    latencyMs: Math.max(0, Math.round(asNum(r.latencyMs ?? r.latency_ms, 0))),
    hitlRequired: Boolean(r.hitlRequired ?? r.hitl_required ?? false),
    hitlStatus: asEnum(
      r.hitlStatus ?? r.hitl_status,
      Object.values(ChatHitlStatus),
      ChatHitlStatus.NONE,
    ),
    hitlTargetRef: asNullableStr(r.hitlTargetRef ?? r.hitl_target_ref),
    hitlDecidedBy: asNullableStr(r.hitlDecidedBy ?? r.hitl_decided_by),
    hitlAuditLogId: asNullableStr(r.hitlAuditLogId ?? r.hitl_audit_log_id),
    createdAt: asStr(r.createdAt ?? r.created_at, new Date().toISOString()),
  };
}

export function normalizeHandoverEvent(
  rawInput: unknown,
): ChatHandoverEventDto | null {
  const r = asRec(rawInput);
  if (!r) return null;
  const id = asStr(r.id);
  if (!id) return null;

  const fromRaw = r.fromStatus ?? r.from_status;
  const fromStatus = fromRaw
    ? asEnum(fromRaw, Object.values(ChatSessionStatus), ChatSessionStatus.ACTIVE)
    : null;

  return {
    id,
    sessionId: asStr(r.sessionId ?? r.session_id),
    eventType: asEnum(
      r.eventType ?? r.event_type,
      Object.values(ChatHandoverEventType),
      ChatHandoverEventType.USER_REQUESTED,
    ),
    fromStatus,
    toStatus: asEnum(
      r.toStatus ?? r.to_status,
      Object.values(ChatSessionStatus),
      ChatSessionStatus.ESCALATED_TO_HUMAN,
    ),
    actorId: asNullableStr(r.actorId ?? r.actor_id),
    actorRole: asNullableStr(r.actorRole ?? r.actor_role),
    reason: asNullableStr(r.reason),
    triggerConfidence: asNullableNum(
      r.triggerConfidence ?? r.trigger_confidence,
    ),
    createdAt: asStr(r.createdAt ?? r.created_at, new Date().toISOString()),
  };
}

export function normalizeFeedbackAnnotation(
  rawInput: unknown,
): ChatFeedbackAnnotationDto | null {
  const r = asRec(rawInput);
  if (!r) return null;
  const id = asStr(r.id);
  if (!id) return null;

  const ratingRaw = String(r.rating ?? '').toUpperCase();
  const rating =
    ratingRaw === ChatFeedbackRating.UP
      ? ChatFeedbackRating.UP
      : ratingRaw === ChatFeedbackRating.DOWN
        ? ChatFeedbackRating.DOWN
        : null;

  const labelRaw = r.qualityLabel ?? r.quality_label;
  const qualityLabel = labelRaw
    ? asEnum(labelRaw, Object.values(ChatQualityLabel), ChatQualityLabel.CHINH_XAC)
    : null;

  return {
    id,
    sessionId: asStr(r.sessionId ?? r.session_id),
    messageId: asNullableStr(r.messageId ?? r.message_id),
    source: asEnum(
      r.source,
      Object.values(ChatFeedbackSource),
      ChatFeedbackSource.QA_ANNOTATION,
    ),
    rating,
    qualityLabel,
    reviewerId: asNullableStr(r.reviewerId ?? r.reviewer_id),
    note: asNullableStr(r.note),
    suggestedAnswer: asNullableStr(r.suggestedAnswer ?? r.suggested_answer),
    promotedRagDocId: asNullableStr(r.promotedRagDocId ?? r.promoted_rag_doc_id),
    createdAt: asStr(r.createdAt ?? r.created_at, new Date().toISOString()),
  };
}

export function normalizeSessionDetail(
  rawInput: unknown,
): ChatSessionDetailDto | null {
  const r = asRec(rawInput);
  if (!r) return null;
  const session = normalizeChatSession(r.session ?? r);
  if (!session) return null;

  const rawMsgs = Array.isArray(r.messages) ? r.messages : [];
  const rawTraces = Array.isArray(r.toolTraces ?? r.tool_traces)
    ? ((r.toolTraces ?? r.tool_traces) as unknown[])
    : [];
  const rawHandovers = Array.isArray(r.handoverEvents ?? r.handover_events)
    ? ((r.handoverEvents ?? r.handover_events) as unknown[])
    : [];
  const rawFeedbacks = Array.isArray(
    r.feedbackAnnotations ?? r.feedback_annotations ?? r.annotations,
  )
    ? ((r.feedbackAnnotations ?? r.feedback_annotations ?? r.annotations) as unknown[])
    : [];

  return {
    session,
    messages: rawMsgs
      .map(normalizeChatMessage)
      .filter((x): x is ChatMessageDto => Boolean(x))
      .sort((a, b) => a.seqNo - b.seqNo),
    toolTraces: rawTraces
      .map(normalizeToolTrace)
      .filter((x): x is ChatToolTraceDto => Boolean(x)),
    handoverEvents: rawHandovers
      .map(normalizeHandoverEvent)
      .filter((x): x is ChatHandoverEventDto => Boolean(x)),
    feedbackAnnotations: rawFeedbacks
      .map(normalizeFeedbackAnnotation)
      .filter((x): x is ChatFeedbackAnnotationDto => Boolean(x)),
  };
}

export function normalizeAnalyticsSummary(
  rawInput: unknown,
): ChatbotAnalyticsSummaryDto | null {
  const r = asRec(rawInput);
  if (!r) return null;

  const rawByChannel = Array.isArray(r.byChannel ?? r.by_channel)
    ? ((r.byChannel ?? r.by_channel) as unknown[])
    : [];
  const byChannel = rawByChannel
    .map((item) => {
      const rec = asRec(item);
      if (!rec) return null;
      return {
        channel: asEnum(
          rec.channel,
          Object.values(ChatChannel),
          ChatChannel.STOREFRONT,
        ),
        sessions: Math.max(0, Math.round(asNum(rec.sessions, 0))),
        escalated: Math.max(0, Math.round(asNum(rec.escalated, 0))),
        csatScorePct: Math.min(
          100,
          Math.max(0, asNum(rec.csatScorePct ?? rec.csat_score_pct, 0)),
        ),
      };
    })
    .filter((x): x is NonNullable<typeof x> => Boolean(x));

  const rawMiss = Array.isArray(r.topRagMissQueries ?? r.top_rag_miss_queries)
    ? ((r.topRagMissQueries ?? r.top_rag_miss_queries) as unknown[])
    : [];
  const topRagMissQueries = rawMiss
    .map((item) => {
      const rec = asRec(item);
      if (!rec) return null;
      const query = asStr(rec.query).trim();
      if (!query) return null;
      return {
        query,
        count: Math.max(1, Math.round(asNum(rec.count, 1))),
        sampleMessageId: asNullableStr(
          rec.sampleMessageId ?? rec.sample_message_id,
        ),
        sampleSessionId: asNullableStr(
          rec.sampleSessionId ?? rec.sample_session_id,
        ),
        lastSeenAt: asNullableStr(rec.lastSeenAt ?? rec.last_seen_at),
        promotedRagDocId: asNullableStr(
          rec.promotedRagDocId ?? rec.promoted_rag_doc_id,
        ),
      };
    })
    .filter((x): x is NonNullable<typeof x> => Boolean(x));

  return {
    periodDays: Math.max(1, Math.round(asNum(r.periodDays ?? r.period_days, 30))),
    totalSessions: Math.max(
      0,
      Math.round(asNum(r.totalSessions ?? r.total_sessions, 0)),
    ),
    activeSessions: Math.max(
      0,
      Math.round(asNum(r.activeSessions ?? r.active_sessions, 0)),
    ),
    escalatedSessions: Math.max(
      0,
      Math.round(asNum(r.escalatedSessions ?? r.escalated_sessions, 0)),
    ),
    agentHandlingSessions: Math.max(
      0,
      Math.round(asNum(r.agentHandlingSessions ?? r.agent_handling_sessions, 0)),
    ),
    resolvedSessions: Math.max(
      0,
      Math.round(asNum(r.resolvedSessions ?? r.resolved_sessions, 0)),
    ),
    flaggedAbuseSessions: Math.max(
      0,
      Math.round(asNum(r.flaggedAbuseSessions ?? r.flagged_abuse_sessions, 0)),
    ),
    deflectionRatePct: Math.min(
      100,
      Math.max(0, asNum(r.deflectionRatePct ?? r.deflection_rate_pct, 0)),
    ),
    escalationRatePct: Math.min(
      100,
      Math.max(0, asNum(r.escalationRatePct ?? r.escalation_rate_pct, 0)),
    ),
    chatToOrderCvrPct: Math.min(
      100,
      Math.max(0, asNum(r.chatToOrderCvrPct ?? r.chat_to_order_cvr_pct, 0)),
    ),
    attributedOrdersCount: Math.max(
      0,
      Math.round(asNum(r.attributedOrdersCount ?? r.attributed_orders_count, 0)),
    ),
    attributedTryonJobsCount: Math.max(
      0,
      Math.round(
        asNum(r.attributedTryonJobsCount ?? r.attributed_tryon_jobs_count, 0),
      ),
    ),
    csatScorePct: Math.min(
      100,
      Math.max(0, asNum(r.csatScorePct ?? r.csat_score_pct, 0)),
    ),
    csatUpCount: Math.max(0, Math.round(asNum(r.csatUpCount ?? r.csat_up_count, 0))),
    csatDownCount: Math.max(
      0,
      Math.round(asNum(r.csatDownCount ?? r.csat_down_count, 0)),
    ),
    ragHitCount: Math.max(0, Math.round(asNum(r.ragHitCount ?? r.rag_hit_count, 0))),
    ragMissCount: Math.max(
      0,
      Math.round(asNum(r.ragMissCount ?? r.rag_miss_count, 0)),
    ),
    ragHitRatePct: Math.min(
      100,
      Math.max(0, asNum(r.ragHitRatePct ?? r.rag_hit_rate_pct, 0)),
    ),
    p50LatencyMs: Math.max(0, Math.round(asNum(r.p50LatencyMs ?? r.p50_latency_ms, 0))),
    p95LatencyMs: Math.max(0, Math.round(asNum(r.p95LatencyMs ?? r.p95_latency_ms, 0))),
    securityBlockedCount: Math.max(
      0,
      Math.round(asNum(r.securityBlockedCount ?? r.security_blocked_count, 0)),
    ),
    byChannel,
    topRagMissQueries,
    generatedAt: asStr(
      r.generatedAt ?? r.generated_at,
      new Date().toISOString(),
    ),
  };
}
