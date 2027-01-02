import {
  AbuseRestrictionLevel,
  AdminChatbotInboxTab,
  ChatAgentChannelScope,
  ChatAgentPresenceStatus,
  ChatFeedbackRating,
  ChatImageProofCategory,
  ChatMessageVisibility,
  ChatProofViewLevel,
  ChatRagStatus,
  ChatResolvedByRole,
  ChatSessionStatus,
  ClaimNextPrioritySessionReason,
  DEFAULT_AGENT_WIP_CAP,
  DEFAULT_WHISPER_QUICK_PROMPTS,
  ErpReceiptCrossCheckMatchStatus,
  OrderReturnEligibilityReason,
  ReceiptForensicsVerdict,
  ReceiptVerificationOutcome,
  SmartHandoverTrigger,
  VerifiedOrderProofMatchedBy,
  WhisperIntentMode,
  WhisperPolicyCheckStatus,
  WhisperReturnEligibilityHint,
  type AbuseStrikeSnapshot,
  type AdminChatbotSessionsSortBy,
  type AdminChatbotTabCounts,
  type ChatAgentPresenceUpdateRequest,
  type ChatAgentRosterSummaryDto,
  type ChatAgentWorkloadDto,
  type ChatChannel,
  type ChatMessageDto,
  type ChatPriorityTier,
  type ChatRiskLevel,
  type ChatSessionDetailDto,
  type ClaimNextPrioritySessionRequest,
  type ClaimNextPrioritySessionResponseDto,
  type CustomerOrderMentionItem,
  type DamageProofForensicsReport,
  type ErpReceiptCrossCheck,
  type ExecuteCompensationResolutionRequest,
  type ExecuteCompensationResolutionResponse,
  type ExtractedPurchaseReferences,
  type MarkChatSessionReadResponse,
  type MentionableOrdersResponse,
  type MirrorExternalOrderRequest,
  type MirroredExternalOrderSummary,
  type OmnichannelPlatform,
  type OrderReturnPolicyEvaluation,
  type OutboundChannelDeliveryJob,
  type ReceiptSemanticExtraction,
  type ReceiptVerificationSummary,
  type ResolveChatSessionResponse,
  type VerifiedOrderProofContext,
  type VerifiedOrderProofItem,
  type WhisperAiAssistRequest,
  type WhisperAiAssistResponse,
  type WhisperAssistMetadata,
  type WhisperOrderSnapshotCard,
  type WhisperPolicyCheckResult,
  type WhisperQuickPrompt,
  type WhisperStockAvailabilityItem,
} from '@atelier/contracts';
import {
  adminFetch,
  buildQueryString,
  type ApiFetchResult,
} from '@/lib/api-client';
import {
  asFiniteNumber,
  asNullableStr,
  asRecord,
  asStr,
  asStringArray,
} from '@/lib/admin-format';

function asNullableNonNegInt(val: unknown): number | null {
  const num = asFiniteNumber(val);
  return num !== null ? Math.max(0, Math.round(num)) : null;
}
import {
  normalizeChatMessage,
  normalizeChatMessageVisibility,
  normalizeCustomerOrderMentionItem,
  normalizeWhisperAssistMetadata,
  normalizeWhisperIntentMode,
  normalizeWhisperOrderSnapshotCard,
  normalizeWhisperPolicyCheckResult,
  normalizeWhisperStockAvailabilityItem,
} from '@/components/tabs/chatbot/chatbot-utils';

export {
  normalizeChatMessage,
  normalizeChatMessageVisibility,
  normalizeCustomerOrderMentionItem,
  normalizeWhisperAssistMetadata,
  normalizeWhisperIntentMode,
  normalizeWhisperOrderSnapshotCard,
  normalizeWhisperPolicyCheckResult,
  normalizeWhisperStockAvailabilityItem,
};

export {
  AbuseRestrictionLevel,
  AdminChatbotInboxTab,
  ChatImageProofCategory,
  ChatMessageVisibility,
  ChatProofViewLevel,
  ChatResolvedByRole,
  DEFAULT_WHISPER_QUICK_PROMPTS,
  ErpReceiptCrossCheckMatchStatus,
  OrderReturnEligibilityReason,
  ReceiptForensicsVerdict,
  ReceiptVerificationOutcome,
  SmartHandoverTrigger,
  VerifiedOrderProofMatchedBy,
  WhisperIntentMode,
  WhisperPolicyCheckStatus,
  WhisperReturnEligibilityHint,
  type AbuseStrikeSnapshot,
  type AdminChatbotTabCounts,
  type ChatMessageDto,
  type CustomerOrderMentionItem,
  type ErpReceiptCrossCheck,
  type ExtractedPurchaseReferences,
  type MarkChatSessionReadResponse,
  type MentionableOrdersResponse,
  type OrderReturnPolicyEvaluation,
  type ReceiptSemanticExtraction,
  type ReceiptVerificationSummary,
  type ResolveChatSessionResponse,
  type VerifiedOrderProofContext,
  type VerifiedOrderProofItem,
  type WhisperAiAssistRequest,
  type WhisperAiAssistResponse,
  type WhisperAssistMetadata,
  type WhisperOrderSnapshotCard,
  type WhisperPolicyCheckResult,
  type WhisperQuickPrompt,
  type WhisperStockAvailabilityItem,
};

export interface AdminChatbotSessionsListParams {
  tab?: AdminChatbotInboxTab;
  channel?: ChatChannel;
  sourcePlatform?: 'ALL' | OmnichannelPlatform;
  status?: ChatSessionStatus;
  ragStatus?: ChatRagStatus;
  csat?: ChatFeedbackRating;
  intent?: string;
  model?: string;
  minLatencyMs?: string | number;
  hasSecurityFlags?: boolean;
  assignedAgentId?: string;
  search?: string;
  riskLevel?: ChatRiskLevel;
  priorityTier?: ChatPriorityTier;
  issueCategory?: string;
  slaBreached?: boolean;
  unassignedOnly?: boolean;
  sortBy?: AdminChatbotSessionsSortBy;
  page?: number;
  pageSize?: number;
  limit?: number;
  offset?: number;
}

export function buildAdminChatbotSessionsQuery(
  params: AdminChatbotSessionsListParams,
): string {
  const minLatency =
    typeof params.minLatencyMs === 'number'
      ? String(params.minLatencyMs)
      : params.minLatencyMs?.trim() || undefined;

  return buildQueryString({
    tab: params.tab,
    channel: params.channel,
    sourcePlatform:
      params.sourcePlatform && params.sourcePlatform !== 'ALL'
        ? params.sourcePlatform
        : undefined,
    status: params.status,
    ragStatus: params.ragStatus,
    csat: params.csat,
    intent: params.intent?.trim() || undefined,
    model: params.model?.trim() || undefined,
    minLatencyMs: minLatency,
    hasSecurityFlags: params.hasSecurityFlags ? 'true' : undefined,
    assignedAgentId: params.assignedAgentId?.trim() || undefined,
    search: params.search?.trim() || undefined,
    riskLevel: params.riskLevel,
    priorityTier: params.priorityTier,
    issueCategory: params.issueCategory?.trim() || undefined,
    slaBreached: params.slaBreached ? 'true' : undefined,
    unassignedOnly: params.unassignedOnly ? 'true' : undefined,
    sortBy: params.sortBy,
    page: params.page,
    pageSize: params.pageSize,
    limit: params.limit,
    offset: params.offset,
  });
}

export interface ListAdminChatbotSessionsResult extends ApiFetchResult<unknown> {
  tabCounts: AdminChatbotTabCounts | null;
}

export interface MarkAdminChatbotSessionReadResult
  extends ApiFetchResult<unknown> {
  session: unknown | null;
  tabCounts: AdminChatbotTabCounts | null;
}

export interface ResolveAdminChatbotSessionResult
  extends ApiFetchResult<unknown> {
  session: unknown | null;
  tabCounts: AdminChatbotTabCounts | null;
  resolvedAt: string | null;
  resolvedByUserId: string | null;
  resolvedByRole: ChatResolvedByRole | null;
}

export function parseAdminChatbotTabCounts(
  raw: unknown,
): AdminChatbotTabCounts | null {
  const r = asRecord(raw);
  if (!r) return null;
  const hasAny =
    r.needsActionCount !== undefined ||
    r.needs_action_count !== undefined ||
    r.mineCount !== undefined ||
    r.mine_count !== undefined ||
    r.waitingImageCount !== undefined ||
    r.waiting_image_count !== undefined ||
    r.completedCount !== undefined ||
    r.completed_count !== undefined ||
    r.totalUnreadMessages !== undefined ||
    r.total_unread_messages !== undefined;
  if (!hasAny) return null;

  return {
    needsActionCount:
      asNullableNonNegInt(r.needsActionCount ?? r.needs_action_count) ?? 0,
    mineCount: asNullableNonNegInt(r.mineCount ?? r.mine_count) ?? 0,
    waitingImageCount:
      asNullableNonNegInt(r.waitingImageCount ?? r.waiting_image_count) ?? 0,
    completedCount:
      asNullableNonNegInt(r.completedCount ?? r.completed_count) ?? 0,
    totalUnreadMessages:
      asNullableNonNegInt(r.totalUnreadMessages ?? r.total_unread_messages) ??
      0,
  };
}

export async function listAdminChatbotSessions(
  params: AdminChatbotSessionsListParams,
): Promise<ListAdminChatbotSessionsResult> {
  const qs = buildAdminChatbotSessionsQuery(params);
  const res = await adminFetch<unknown>(`/api/v1/admin/chatbot/sessions${qs}`);
  const rec = asRecord(res.data);
  return {
    ...res,
    tabCounts: parseAdminChatbotTabCounts(rec?.tabCounts ?? rec?.tab_counts),
  };
}

export async function markAdminChatbotSessionRead(
  sessionId: string,
): Promise<MarkAdminChatbotSessionReadResult> {
  const res = await adminFetch<unknown>(
    `/api/v1/admin/chat/sessions/${encodeURIComponent(sessionId)}/mark-read`,
    {
      method: 'POST',
      body: JSON.stringify({}),
      timeoutMs: 10_000,
    },
  );
  const rec = asRecord(res.data);
  return {
    ...res,
    session: rec?.session ?? null,
    tabCounts: parseAdminChatbotTabCounts(rec?.tabCounts ?? rec?.tab_counts),
  };
}

export async function resolveAdminChatbotSession(
  sessionId: string,
  reason?: string,
): Promise<ResolveAdminChatbotSessionResult> {
  const trimmedReason = reason?.trim();
  const res = await adminFetch<unknown>(
    `/api/v1/admin/chat/sessions/${encodeURIComponent(sessionId)}/resolve`,
    {
      method: 'POST',
      body: JSON.stringify(trimmedReason ? { reason: trimmedReason } : {}),
      timeoutMs: 15_000,
    },
  );
  const rec = asRecord(res.data);
  const sessionRec = asRecord(rec?.session);
  const roleRaw = String(
    rec?.resolvedByRole ??
      rec?.resolved_by_role ??
      sessionRec?.resolvedByRole ??
      sessionRec?.resolved_by_role ??
      '',
  )
    .trim()
    .toUpperCase();
  const resolvedByRole: ChatResolvedByRole | null =
    roleRaw === ChatResolvedByRole.SUPER_ADMIN
      ? ChatResolvedByRole.SUPER_ADMIN
      : roleRaw === ChatResolvedByRole.ORDER_STAFF
        ? ChatResolvedByRole.ORDER_STAFF
        : roleRaw === ChatResolvedByRole.SYSTEM_AI
          ? ChatResolvedByRole.SYSTEM_AI
          : null;

  return {
    ...res,
    session: rec?.session ?? null,
    tabCounts: parseAdminChatbotTabCounts(rec?.tabCounts ?? rec?.tab_counts),
    resolvedAt:
      asNullableStr(
        rec?.resolvedAt ??
          rec?.resolved_at ??
          sessionRec?.resolvedAt ??
          sessionRec?.resolved_at,
      ) ?? null,
    resolvedByUserId:
      asNullableStr(
        rec?.resolvedByUserId ??
          rec?.resolved_by_user_id ??
          sessionRec?.resolvedByUserId ??
          sessionRec?.resolved_by_user_id,
      ) ?? null,
    resolvedByRole,
  };
}

export async function executeChatbotCompensation(
  sessionId: string,
  payload: ExecuteCompensationResolutionRequest,
  idempotencyKey: string,
): Promise<ApiFetchResult<ExecuteCompensationResolutionResponse>> {
  return adminFetch<ExecuteCompensationResolutionResponse>(
    `/api/v1/admin/chatbot/sessions/${encodeURIComponent(sessionId)}/execute-compensation`,
    {
      method: 'POST',
      headers: {
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify(payload),
      timeoutMs: 20_000,
    },
  );
}

export function buildAdminChatbotAgentWorkloadQuery(
  channel?: ChatChannel,
): string {
  return buildQueryString({ channel });
}

export async function getAdminChatbotAgentWorkload(
  channel?: ChatChannel,
): Promise<ApiFetchResult<ChatAgentRosterSummaryDto>> {
  const qs = buildAdminChatbotAgentWorkloadQuery(channel);
  return adminFetch<ChatAgentRosterSummaryDto>(
    `/api/v1/admin/chatbot/agents/workload${qs}`,
  );
}

export async function updateAdminChatbotAgentPresence(
  payload: ChatAgentPresenceUpdateRequest,
): Promise<ApiFetchResult<ChatAgentWorkloadDto>> {
  return adminFetch<ChatAgentWorkloadDto>(
    '/api/v1/admin/chatbot/agents/presence',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
  );
}

export interface WipCapConflictInfo {
  isWipCapReached: boolean;
  activeWipCount: number | null;
  wipCap: number | null;
  agentWorkload: ChatAgentWorkloadDto | null;
  message: string | null;
}

export interface ClaimNextPriorityChatbotSessionResult
  extends ApiFetchResult<ClaimNextPrioritySessionResponseDto> {
  wipCapReached: boolean;
  wipCapActiveCount: number | null;
  wipCapLimit: number | null;
  wipCapWorkload: ChatAgentWorkloadDto | null;
}

function parseWorkloadObject(raw: unknown): ChatAgentWorkloadDto | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const r = raw as Record<string, unknown>;
  const agentId = typeof (r.agentId ?? r.agent_id) === 'string'
    ? String(r.agentId ?? r.agent_id).trim()
    : '';
  if (!agentId) return null;

  const activeWipRaw = Number(r.activeWipCount ?? r.active_wip_count ?? 0);
  const wipCapRaw = Number(r.wipCap ?? r.wip_cap ?? DEFAULT_AGENT_WIP_CAP);
  const activeWipCount = Number.isFinite(activeWipRaw)
    ? Math.max(0, Math.round(activeWipRaw))
    : 0;
  const wipCap = Number.isFinite(wipCapRaw)
    ? Math.max(1, Math.round(wipCapRaw))
    : DEFAULT_AGENT_WIP_CAP;
  const availRaw = Number(
    r.availableSlots ?? r.available_slots ?? Math.max(0, wipCap - activeWipCount),
  );
  const statusUpper = String(r.status ?? ChatAgentPresenceStatus.ONLINE).toUpperCase();
  const status: ChatAgentPresenceStatus =
    statusUpper === ChatAgentPresenceStatus.AWAY
      ? ChatAgentPresenceStatus.AWAY
      : statusUpper === ChatAgentPresenceStatus.OFFLINE
        ? ChatAgentPresenceStatus.OFFLINE
        : ChatAgentPresenceStatus.ONLINE;
  const scopeUpper = String(
    r.channelScope ?? r.channel_scope ?? ChatAgentChannelScope.STOREFRONT_ONLY,
  ).toUpperCase();
  const channelScope: ChatAgentChannelScope =
    scopeUpper === ChatAgentChannelScope.ALL_CHANNELS
      ? ChatAgentChannelScope.ALL_CHANNELS
      : ChatAgentChannelScope.STOREFRONT_ONLY;

  return {
    agentId,
    agentName:
      typeof (r.agentName ?? r.agent_name) === 'string' &&
      String(r.agentName ?? r.agent_name).trim().length > 0
        ? String(r.agentName ?? r.agent_name).trim()
        : agentId,
    agentEmail:
      typeof (r.agentEmail ?? r.agent_email) === 'string'
        ? String(r.agentEmail ?? r.agent_email)
        : null,
    role: typeof r.role === 'string' ? r.role : null,
    status,
    activeWipCount,
    wipCap,
    availableSlots: Number.isFinite(availRaw)
      ? Math.max(0, Math.round(availRaw))
      : Math.max(0, wipCap - activeWipCount),
    channelScope,
    lastAssignedAt:
      typeof (r.lastAssignedAt ?? r.last_assigned_at) === 'string'
        ? String(r.lastAssignedAt ?? r.last_assigned_at)
        : null,
    lastHeartbeatAt:
      typeof (r.lastHeartbeatAt ?? r.last_heartbeat_at) === 'string'
        ? String(r.lastHeartbeatAt ?? r.last_heartbeat_at)
        : null,
  };
}

export function extractWipCapConflictInfo(
  res: ApiFetchResult<ClaimNextPrioritySessionResponseDto>,
): WipCapConflictInfo {
  const details =
    res.error?.details && typeof res.error.details === 'object'
      ? (res.error.details as Record<string, unknown>)
      : null;

  const errorCodeUpper = String(res.error?.code ?? '').trim().toUpperCase();
  const detailReasonUpper = String(
    details?.reason ?? details?.code ?? '',
  ).trim().toUpperCase();
  const dataReasonUpper = String(res.data?.reason ?? '').trim().toUpperCase();

  const agentWorkload =
    parseWorkloadObject(details?.agentWorkload ?? details?.agent_workload) ??
    parseWorkloadObject(res.data?.agentWorkload) ??
    null;

  const isWipCapReached =
    dataReasonUpper === ClaimNextPrioritySessionReason.WIP_CAP_REACHED ||
    errorCodeUpper === ClaimNextPrioritySessionReason.WIP_CAP_REACHED ||
    detailReasonUpper === ClaimNextPrioritySessionReason.WIP_CAP_REACHED ||
    (res.status === 409 &&
      (Boolean(agentWorkload) ||
        details?.activeWipCount !== undefined ||
        details?.active_wip_count !== undefined ||
        details?.wipCap !== undefined ||
        details?.wip_cap !== undefined ||
        errorCodeUpper === 'CONFLICT'));

  const rawActive =
    agentWorkload?.activeWipCount ??
    (details?.activeWipCount ?? details?.active_wip_count);
  const rawCap =
    agentWorkload?.wipCap ?? (details?.wipCap ?? details?.wip_cap);

  const activeNum =
    rawActive !== undefined && rawActive !== null ? Number(rawActive) : NaN;
  const capNum = rawCap !== undefined && rawCap !== null ? Number(rawCap) : NaN;

  return {
    isWipCapReached,
    activeWipCount: Number.isFinite(activeNum)
      ? Math.max(0, Math.round(activeNum))
      : null,
    wipCap: Number.isFinite(capNum) ? Math.max(1, Math.round(capNum)) : null,
    agentWorkload,
    message: res.error?.message ?? res.data?.message ?? null,
  };
}

export async function claimNextPriorityChatbotSession(
  payload: ClaimNextPrioritySessionRequest = {},
): Promise<ClaimNextPriorityChatbotSessionResult> {
  const res = await adminFetch<ClaimNextPrioritySessionResponseDto>(
    '/api/v1/admin/chatbot/sessions/claim-next',
    {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: 15_000,
    },
  );

  const wipInfo = extractWipCapConflictInfo(res);
  return {
    ...res,
    wipCapReached: wipInfo.isWipCapReached,
    wipCapActiveCount: wipInfo.activeWipCount,
    wipCapLimit: wipInfo.wipCap,
    wipCapWorkload: wipInfo.agentWorkload,
  };
}

// ============================================================================
// In-Thread @TryVibe AI Whisper Assist & @-Mentionable Orders API + Normalizers
// ============================================================================

/**
 * Hydrates `visibility` and `whisperMetadata` from a raw session detail response
 * onto an already-normalized `ChatSessionDetailDto` so whisper messages & cards
 * render reliably in the Admin Portal transcript.
 */
export function applyWhisperFieldsToSessionDetail(
  detail: ChatSessionDetailDto,
  rawResponse: unknown,
): ChatSessionDetailDto {
  const root = asRecord(rawResponse);
  const rawMessages = Array.isArray(root?.messages) ? root.messages : [];
  if (rawMessages.length === 0) {
    return detail;
  }

  const byId = new Map<
    string,
    {
      visibility: ChatMessageVisibility;
      whisperMetadata: WhisperAssistMetadata | null;
    }
  >();

  for (const item of rawMessages) {
    const rec = asRecord(item);
    if (!rec) continue;
    const id = asStr(rec.id).trim();
    if (!id) continue;
    const whisperMetadata = normalizeWhisperAssistMetadata(
      rec.whisperMetadata ?? rec.whisper_metadata ?? rec.whisper_metadata_jsonb,
    );
    const visibility = normalizeChatMessageVisibility(
      rec.visibility ??
        (whisperMetadata ? ChatMessageVisibility.INTERNAL_WHISPER : undefined),
    );
    byId.set(id, { visibility, whisperMetadata });
  }

  return {
    ...detail,
    messages: detail.messages.map((msg) => {
      const extra = byId.get(msg.id);
      if (!extra) {
        return {
          ...msg,
          visibility: msg.visibility ?? ChatMessageVisibility.PUBLIC,
        };
      }
      return {
        ...msg,
        visibility: extra.visibility,
        whisperMetadata: extra.whisperMetadata,
      };
    }),
  };
}

function normalizeQuickPrompt(raw: unknown): WhisperQuickPrompt | null {
  const r = asRecord(raw);
  if (!r) return null;
  const id = asStr(r.id).trim();
  const labelVi = asStr(r.labelVi ?? r.label_vi ?? r.label).trim();
  const promptTemplate = asStr(
    r.promptTemplate ?? r.prompt_template ?? r.prompt,
  ).trim();
  if (!id || !labelVi || !promptTemplate) return null;
  return {
    id,
    labelVi,
    promptTemplate,
    requiresOrder:
      typeof (r.requiresOrder ?? r.requires_order) === 'boolean'
        ? Boolean(r.requiresOrder ?? r.requires_order)
        : true,
  };
}

export function normalizeMentionableOrdersResponse(
  raw: unknown,
  fallbackSessionId: string,
): MentionableOrdersResponse {
  const r = asRecord(raw);
  const rawOrders = Array.isArray(r?.orders)
    ? r.orders
    : Array.isArray(r?.items)
      ? r.items
      : [];
  const orders = rawOrders
    .map(normalizeCustomerOrderMentionItem)
    .filter((x): x is CustomerOrderMentionItem => Boolean(x));

  const rawPrompts = Array.isArray(r?.quickPrompts ?? r?.quick_prompts)
    ? ((r?.quickPrompts ?? r?.quick_prompts) as unknown[])
    : [];
  const quickPrompts = rawPrompts
    .map(normalizeQuickPrompt)
    .filter((x): x is WhisperQuickPrompt => Boolean(x));

  return {
    sessionId: asStr(r?.sessionId ?? r?.session_id, fallbackSessionId),
    orders,
    activeOrderCode:
      asNullableStr(r?.activeOrderCode ?? r?.active_order_code) ??
      orders.find((o) => o.isSessionActiveOrder)?.orderCode ??
      null,
    quickPrompts:
      quickPrompts.length > 0
        ? quickPrompts
        : [...DEFAULT_WHISPER_QUICK_PROMPTS],
  };
}

export function normalizeWhisperAiAssistResponse(
  raw: unknown,
  fallbackSessionId: string,
): WhisperAiAssistResponse | null {
  const r = asRecord(raw);
  if (!r) return null;

  const promptMessage = normalizeChatMessage(
    r.promptMessage ?? r.prompt_message,
  );
  const whisperMessage = normalizeChatMessage(
    r.whisperMessage ?? r.whisper_message,
  );
  const metadata =
    normalizeWhisperAssistMetadata(r.metadata) ??
    whisperMessage?.whisperMetadata ??
    null;

  if (!promptMessage || !whisperMessage || !metadata) {
    return null;
  }

  const statusUpper = String(
    r.sessionStatus ?? r.session_status ?? ChatSessionStatus.AGENT_HANDLING,
  )
    .trim()
    .toUpperCase();
  const validStatuses = Object.values(ChatSessionStatus) as string[];
  const sessionStatus = (
    validStatuses.includes(statusUpper)
      ? statusUpper
      : ChatSessionStatus.AGENT_HANDLING
  ) as ChatSessionStatus;

  return {
    sessionId: asStr(r.sessionId ?? r.session_id, fallbackSessionId),
    promptMessage: {
      ...promptMessage,
      visibility: ChatMessageVisibility.INTERNAL_WHISPER,
    },
    whisperMessage: {
      ...whisperMessage,
      visibility: ChatMessageVisibility.INTERNAL_WHISPER,
      whisperMetadata: whisperMessage.whisperMetadata ?? metadata,
    },
    metadata,
    aiMutedPreserved: true,
    sessionStatus,
    aiMuted: Boolean(r.aiMuted ?? r.ai_muted ?? false),
  };
}

export async function fetchAdminMentionableOrders(
  sessionId: string,
  query?: string,
): Promise<ApiFetchResult<MentionableOrdersResponse>> {
  const qs = buildQueryString({
    q: query?.trim() || undefined,
  });
  const res = await adminFetch<unknown>(
    `/api/v1/admin/chat/sessions/${encodeURIComponent(sessionId)}/mentionable-orders${qs}`,
    {
      timeoutMs: 12_000,
    },
  );

  if (res.ok && res.data) {
    return {
      ...res,
      data: normalizeMentionableOrdersResponse(res.data, sessionId),
    };
  }

  return {
    ...res,
    data: null,
  };
}

export async function sendAdminWhisperAiAssist(
  sessionId: string,
  payload: WhisperAiAssistRequest,
): Promise<ApiFetchResult<WhisperAiAssistResponse>> {
  const bodyPayload: WhisperAiAssistRequest = {
    promptText: payload.promptText.trim(),
    ...(payload.mentionedOrderCodes && payload.mentionedOrderCodes.length > 0
      ? { mentionedOrderCodes: payload.mentionedOrderCodes }
      : {}),
  };

  const res = await adminFetch<unknown>(
    `/api/v1/admin/chat/sessions/${encodeURIComponent(sessionId)}/whisper-ai`,
    {
      method: 'POST',
      body: JSON.stringify(bodyPayload),
      timeoutMs: 45_000,
    },
  );

  if (res.ok && res.data) {
    return {
      ...res,
      data: normalizeWhisperAiAssistResponse(res.data, sessionId),
    };
  }

  return {
    ...res,
    data: null,
  };
}

// ============================================================================
// Stage U5 (CHK-18): Omnichannel Gateway Status, Sandbox HMAC Inbound Simulator,
// External Order Mirror & Deterministic Zero-Random PNG Proof Generator
// ============================================================================

export interface AdminOmnichannelCoalescerTelemetry {
  pendingThreadBuffers: number;
  inFlightFlushes: number;
  activeSessionLocks: number;
  debounceMs: number;
  maxCoalesceWaitMs: number;
  totalAcceptedEvents: number;
  totalDuplicatesIgnored: number;
  totalCoalescedFlushes: number;
  totalSsrfBlockedAttachments: number;
}

export interface AdminOmnichannelFunnelTelemetry {
  tier0CacheSize: number;
  tier0CacheMaxEntries: number;
  tier0CacheTtlMs: number;
  tier0Hits: number;
  tier0Misses: number;
  activeLlmTurns: number;
  peakActiveLlmTurns: number;
  maxConcurrentLlmStreams: number;
  allowZeroPiiCloudSpillover: boolean;
  zeroCostLocalMode: boolean;
  backpressureTriggeredCount: number;
}

export interface AdminOmnichannelGatewayStatusDto {
  enabledPlatforms: string[];
  allowedMediaCdnDomains: string[];
  coalescer: AdminOmnichannelCoalescerTelemetry;
  trafficFunnel: AdminOmnichannelFunnelTelemetry;
  recentOutboundDeliveries: OutboundChannelDeliveryJob[];
}

export function normalizeOmnichannelGatewayStatus(
  rawInput: unknown,
): AdminOmnichannelGatewayStatusDto {
  const r = asRecord(rawInput) ?? {};
  const c = asRecord(r.coalescer) ?? {};
  const f = asRecord(r.trafficFunnel ?? r.traffic_funnel) ?? {};
  const rawJobs = Array.isArray(
    r.recentOutboundDeliveries ?? r.recent_outbound_deliveries,
  )
    ? ((r.recentOutboundDeliveries ??
        r.recent_outbound_deliveries) as unknown[])
    : [];

  const recentOutboundDeliveries: OutboundChannelDeliveryJob[] = rawJobs
    .map((item): OutboundChannelDeliveryJob | null => {
      const j = asRecord(item);
      if (!j) return null;
      const jobId = asStr(j.jobId ?? j.job_id).trim();
      const sessionId = asStr(j.sessionId ?? j.session_id).trim();
      if (!jobId || !sessionId) return null;
      return {
        jobId,
        sessionId,
        messageId: asNullableStr(j.messageId ?? j.message_id),
        platform: (asStr(j.platform, 'SHOPEE_SHOP')
          .trim()
          .toUpperCase() || 'SHOPEE_SHOP') as OmnichannelPlatform,
        externalThreadId: asStr(
          j.externalThreadId ?? j.external_thread_id,
          'sandbox-thread',
        ),
        externalRecipientId: asNullableStr(
          j.externalRecipientId ?? j.external_recipient_id,
        ),
        formattedText: asStr(j.formattedText ?? j.formatted_text, '—'),
        status: (asStr(j.status, 'DELIVERED')
          .trim()
          .toUpperCase() || 'DELIVERED') as OutboundChannelDeliveryJob['status'],
        attemptCount:
          asNullableNonNegInt(j.attemptCount ?? j.attempt_count) ?? 1,
        maxAttempts:
          asNullableNonNegInt(j.maxAttempts ?? j.max_attempts) ?? 4,
        nextRetryAt: asNullableStr(j.nextRetryAt ?? j.next_retry_at),
        replyWindowExpiresAt: asNullableStr(
          j.replyWindowExpiresAt ?? j.reply_window_expires_at,
        ),
        policyViolationsStripped: asStringArray(
          j.policyViolationsStripped ?? j.policy_violations_stripped,
        ),
        lastError: asNullableStr(j.lastError ?? j.last_error),
        isSandboxSimulation: Boolean(
          j.isSandboxSimulation ?? j.is_sandbox_simulation ?? false,
        ),
        createdAt: asStr(
          j.createdAt ?? j.created_at,
          new Date().toISOString(),
        ),
        updatedAt: asNullableStr(j.updatedAt ?? j.updated_at) ?? undefined,
        deliveredAt: asNullableStr(j.deliveredAt ?? j.delivered_at),
      };
    })
    .filter((x): x is OutboundChannelDeliveryJob => Boolean(x));

  return {
    enabledPlatforms: asStringArray(
      r.enabledPlatforms ?? r.enabled_platforms,
    ),
    allowedMediaCdnDomains: asStringArray(
      r.allowedMediaCdnDomains ?? r.allowed_media_cdn_domains,
    ),
    coalescer: {
      pendingThreadBuffers:
        asNullableNonNegInt(c.pendingThreadBuffers) ?? 0,
      inFlightFlushes: asNullableNonNegInt(c.inFlightFlushes) ?? 0,
      activeSessionLocks: asNullableNonNegInt(c.activeSessionLocks) ?? 0,
      debounceMs: asNullableNonNegInt(c.debounceMs) ?? 1800,
      maxCoalesceWaitMs: asNullableNonNegInt(c.maxCoalesceWaitMs) ?? 5000,
      totalAcceptedEvents: asNullableNonNegInt(c.totalAcceptedEvents) ?? 0,
      totalDuplicatesIgnored:
        asNullableNonNegInt(c.totalDuplicatesIgnored) ?? 0,
      totalCoalescedFlushes:
        asNullableNonNegInt(c.totalCoalescedFlushes) ?? 0,
      totalSsrfBlockedAttachments:
        asNullableNonNegInt(c.totalSsrfBlockedAttachments) ?? 0,
    },
    trafficFunnel: {
      tier0CacheSize: asNullableNonNegInt(f.tier0CacheSize) ?? 0,
      tier0CacheMaxEntries:
        asNullableNonNegInt(f.tier0CacheMaxEntries) ?? 512,
      tier0CacheTtlMs: asNullableNonNegInt(f.tier0CacheTtlMs) ?? 600_000,
      tier0Hits: asNullableNonNegInt(f.tier0Hits) ?? 0,
      tier0Misses: asNullableNonNegInt(f.tier0Misses) ?? 0,
      activeLlmTurns: asNullableNonNegInt(f.activeLlmTurns) ?? 0,
      peakActiveLlmTurns: asNullableNonNegInt(f.peakActiveLlmTurns) ?? 0,
      maxConcurrentLlmStreams:
        asNullableNonNegInt(f.maxConcurrentLlmStreams) ?? 4,
      allowZeroPiiCloudSpillover: Boolean(
        f.allowZeroPiiCloudSpillover ?? false,
      ),
      zeroCostLocalMode:
        typeof f.zeroCostLocalMode === 'boolean' ? f.zeroCostLocalMode : true,
      backpressureTriggeredCount:
        asNullableNonNegInt(f.backpressureTriggeredCount) ?? 0,
    },
    recentOutboundDeliveries,
  };
}

export async function getAdminOmnichannelGatewayStatus(): Promise<
  ApiFetchResult<AdminOmnichannelGatewayStatusDto>
> {
  const res = await adminFetch<unknown>('/api/v1/admin/omnichannel/status', {
    timeoutMs: 10_000,
  });
  if (res.ok && res.data) {
    return {
      ...res,
      data: normalizeOmnichannelGatewayStatus(res.data),
    };
  }
  return {
    ...res,
    data: null,
  };
}

export async function mirrorAdminExternalMarketplaceOrder(
  payload: MirrorExternalOrderRequest,
): Promise<ApiFetchResult<MirroredExternalOrderSummary>> {
  return adminFetch<MirroredExternalOrderSummary>(
    '/api/v1/admin/orders/mirror-external',
    {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: 12_000,
    },
  );
}

export async function evaluateAdminDamageProofForensics(payload: {
  imageBase64?: string | null;
  sourceUrl?: string | null;
  fileName?: string | null;
  mimeType?: string | null;
  sessionId?: string | null;
  platform?: string | null;
  orderCode?: string | null;
  externalOrderSn?: string | null;
  skuCode?: string | null;
  referenceColorName?: string | null;
  unitPriceVnd?: number | null;
}): Promise<
  ApiFetchResult<{
    orderCode: string | null;
    externalOrderSn: string | null;
    resolvedSku: {
      skuCode: string | null;
      productName: string | null;
      colorName: string | null;
      sizeCode: string | null;
      unitPriceVnd: number | null;
    };
    forensicsReport: DamageProofForensicsReport;
  }>
> {
  return adminFetch(
    '/api/v1/admin/omnichannel/forensics/evaluate-damage-proof',
    {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: 20_000,
    },
  );
}
