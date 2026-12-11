import { z } from 'zod';

// ============================================================================
// Stage 9A (P1): Chatbot Session Management, Human Handover Realtime,
// Extended PII Masking Metadata, HITL Trace Persistence & RAG Feedback Loop
// ============================================================================

// ----------------------------------------------------------------------------
// 1. Canonical Enums & Zod Schemas
// ----------------------------------------------------------------------------

export const ChatChannel = {
  STOREFRONT: 'STOREFRONT',
  ADMIN_MCP: 'ADMIN_MCP',
  PARTNER: 'PARTNER',
} as const;
export type ChatChannel = (typeof ChatChannel)[keyof typeof ChatChannel];
export const ChatChannelSchema = z.enum([
  ChatChannel.STOREFRONT,
  ChatChannel.ADMIN_MCP,
  ChatChannel.PARTNER,
]);

export const ChatSessionStatus = {
  ACTIVE: 'ACTIVE',
  ESCALATED_TO_HUMAN: 'ESCALATED_TO_HUMAN',
  AGENT_HANDLING: 'AGENT_HANDLING',
  RESOLVED: 'RESOLVED',
  FLAGGED_ABUSE: 'FLAGGED_ABUSE',
  ARCHIVED: 'ARCHIVED',
} as const;
export type ChatSessionStatus = (typeof ChatSessionStatus)[keyof typeof ChatSessionStatus];
export const ChatSessionStatusSchema = z.enum([
  ChatSessionStatus.ACTIVE,
  ChatSessionStatus.ESCALATED_TO_HUMAN,
  ChatSessionStatus.AGENT_HANDLING,
  ChatSessionStatus.RESOLVED,
  ChatSessionStatus.FLAGGED_ABUSE,
  ChatSessionStatus.ARCHIVED,
]);

export const ChatSenderType = {
  USER: 'USER',
  AI_ASSISTANT: 'AI_ASSISTANT',
  HUMAN_AGENT: 'HUMAN_AGENT',
  SYSTEM: 'SYSTEM',
} as const;
export type ChatSenderType = (typeof ChatSenderType)[keyof typeof ChatSenderType];
export const ChatSenderTypeSchema = z.enum([
  ChatSenderType.USER,
  ChatSenderType.AI_ASSISTANT,
  ChatSenderType.HUMAN_AGENT,
  ChatSenderType.SYSTEM,
]);

export const ChatRagStatus = {
  HIT: 'HIT',
  MISS: 'MISS',
  SKIPPED: 'SKIPPED',
} as const;
export type ChatRagStatus = (typeof ChatRagStatus)[keyof typeof ChatRagStatus];
export const ChatRagStatusSchema = z.enum([
  ChatRagStatus.HIT,
  ChatRagStatus.MISS,
  ChatRagStatus.SKIPPED,
]);

export const ChatToolTraceStatus = {
  SUCCESS: 'SUCCESS',
  DENIED_RBAC: 'DENIED_RBAC',
  BLOCKED_GUARDRAIL: 'BLOCKED_GUARDRAIL',
  ERROR: 'ERROR',
} as const;
export type ChatToolTraceStatus =
  (typeof ChatToolTraceStatus)[keyof typeof ChatToolTraceStatus];
export const ChatToolTraceStatusSchema = z.enum([
  ChatToolTraceStatus.SUCCESS,
  ChatToolTraceStatus.DENIED_RBAC,
  ChatToolTraceStatus.BLOCKED_GUARDRAIL,
  ChatToolTraceStatus.ERROR,
]);

export const ChatHitlStatus = {
  NONE: 'NONE',
  PENDING: 'PENDING',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
} as const;
export type ChatHitlStatus = (typeof ChatHitlStatus)[keyof typeof ChatHitlStatus];
export const ChatHitlStatusSchema = z.enum([
  ChatHitlStatus.NONE,
  ChatHitlStatus.PENDING,
  ChatHitlStatus.APPROVED,
  ChatHitlStatus.REJECTED,
]);

export const ChatHandoverEventType = {
  USER_REQUESTED: 'USER_REQUESTED',
  AUTO_LOW_CONFIDENCE: 'AUTO_LOW_CONFIDENCE',
  AUTO_FRUSTRATION_RMA: 'AUTO_FRUSTRATION_RMA',
  AGENT_CLAIMED: 'AGENT_CLAIMED',
  AGENT_TRANSFERRED: 'AGENT_TRANSFERRED',
  RELEASED_TO_AI: 'RELEASED_TO_AI',
  SESSION_RESOLVED: 'SESSION_RESOLVED',
  FORCE_CLOSED: 'FORCE_CLOSED',
} as const;
export type ChatHandoverEventType =
  (typeof ChatHandoverEventType)[keyof typeof ChatHandoverEventType];
export const ChatHandoverEventTypeSchema = z.enum([
  ChatHandoverEventType.USER_REQUESTED,
  ChatHandoverEventType.AUTO_LOW_CONFIDENCE,
  ChatHandoverEventType.AUTO_FRUSTRATION_RMA,
  ChatHandoverEventType.AGENT_CLAIMED,
  ChatHandoverEventType.AGENT_TRANSFERRED,
  ChatHandoverEventType.RELEASED_TO_AI,
  ChatHandoverEventType.SESSION_RESOLVED,
  ChatHandoverEventType.FORCE_CLOSED,
]);

export const ChatFeedbackSource = {
  CUSTOMER_CSAT: 'CUSTOMER_CSAT',
  ADMIN_COPILOT_CSAT: 'ADMIN_COPILOT_CSAT',
  QA_ANNOTATION: 'QA_ANNOTATION',
} as const;
export type ChatFeedbackSource =
  (typeof ChatFeedbackSource)[keyof typeof ChatFeedbackSource];
export const ChatFeedbackSourceSchema = z.enum([
  ChatFeedbackSource.CUSTOMER_CSAT,
  ChatFeedbackSource.ADMIN_COPILOT_CSAT,
  ChatFeedbackSource.QA_ANNOTATION,
]);

export const ChatFeedbackRating = {
  UP: 'UP',
  DOWN: 'DOWN',
} as const;
export type ChatFeedbackRating =
  (typeof ChatFeedbackRating)[keyof typeof ChatFeedbackRating];
export const ChatFeedbackRatingSchema = z.enum([
  ChatFeedbackRating.UP,
  ChatFeedbackRating.DOWN,
]);

export const ChatQualityLabel = {
  CHINH_XAC: 'CHINH_XAC',
  AO_GIAC: 'AO_GIAC',
  THIEU_TRI_THUC_RAG: 'THIEU_TRI_THUC_RAG',
  SAI_CHINH_SACH: 'SAI_CHINH_SACH',
} as const;
export type ChatQualityLabel = (typeof ChatQualityLabel)[keyof typeof ChatQualityLabel];
export const ChatQualityLabelSchema = z.enum([
  ChatQualityLabel.CHINH_XAC,
  ChatQualityLabel.AO_GIAC,
  ChatQualityLabel.THIEU_TRI_THUC_RAG,
  ChatQualityLabel.SAI_CHINH_SACH,
]);

export const ChatPiiType = {
  EMAIL: 'EMAIL',
  PHONE: 'PHONE',
  ADDRESS: 'ADDRESS',
  CCCD: 'CCCD',
  BANK_CARD: 'BANK_CARD',
  BANK_ACCOUNT: 'BANK_ACCOUNT',
} as const;
export type ChatPiiType = (typeof ChatPiiType)[keyof typeof ChatPiiType];
export const ChatPiiTypeSchema = z.enum([
  ChatPiiType.EMAIL,
  ChatPiiType.PHONE,
  ChatPiiType.ADDRESS,
  ChatPiiType.CCCD,
  ChatPiiType.BANK_CARD,
  ChatPiiType.BANK_ACCOUNT,
]);

// ----------------------------------------------------------------------------
// 2. DTO Schemas
// ----------------------------------------------------------------------------

export const ChatRagCitationDtoSchema = z.object({
  sourceId: z.string().min(1),
  docId: z.string().nullable().optional(),
  title: z.string().min(1),
  snippet: z.string(),
  score: z.number().min(0),
  rrfScore: z.number().min(0).optional(),
  cosineSimilarity: z.number().min(-1).max(1).nullable().optional(),
  keywordScore: z.number().min(0).nullable().optional(),
  category: z.string().nullable().optional(),
  sourceType: z.string().nullable().optional(),
});
export type ChatRagCitationDTO = z.infer<typeof ChatRagCitationDtoSchema>;
export type ChatRagCitationDto = ChatRagCitationDTO;

export const ChatSecurityFlagsDtoSchema = z
  .object({
    promptInjectionDetected: z.boolean().optional(),
    blocked: z.boolean().optional(),
    blockedLayer: z.string().nullable().optional(),
    severity: z.enum(['NONE', 'LOW', 'HIGH', 'CRITICAL']).optional(),
    matchedRules: z.array(z.string()).default([]),
    reason: z.string().nullable().optional(),
  })
  .passthrough();
export type ChatSecurityFlagsDTO = z.infer<typeof ChatSecurityFlagsDtoSchema>;
export type ChatSecurityFlagsDto = ChatSecurityFlagsDTO;

export const ChatSessionDtoSchema = z.object({
  id: z.string().min(1),
  sessionCode: z.string().min(1),
  channel: ChatChannelSchema,
  status: ChatSessionStatusSchema,
  userId: z.string().nullable().optional(),
  guestSessionId: z.string().nullable().optional(),
  actorRole: z.string().nullable().optional(),
  supplierId: z.string().nullable().optional(),
  title: z.string().nullable().optional(),
  primaryIntent: z.string().nullable().optional(),
  modelName: z.string().nullable().optional(),
  aiMuted: z.boolean().default(false),
  assignedAgentId: z.string().nullable().optional(),
  assignedAgentName: z.string().nullable().optional(),
  escalationReason: z.string().nullable().optional(),
  minConfidence: z.number().min(0).max(1).nullable().optional(),
  ragHitCount: z.number().int().nonnegative().default(0),
  ragMissCount: z.number().int().nonnegative().default(0),
  csatUpCount: z.number().int().nonnegative().default(0),
  csatDownCount: z.number().int().nonnegative().default(0),
  messageCount: z.number().int().nonnegative().optional(),
  lastMessagePreview: z.string().nullable().optional(),
  avgLatencyMs: z.number().nonnegative().nullable().optional(),
  hasSecurityFlags: z.boolean().optional(),
  attributedTryonJobId: z.string().nullable().optional(),
  attributedOrderCode: z.string().nullable().optional(),
  lastMessageAt: z.string().nullable().optional(),
  anonymizedAt: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ChatSessionDTO = z.infer<typeof ChatSessionDtoSchema>;
export type ChatSessionDto = ChatSessionDTO;

export const ChatMessageDtoSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  seqNo: z.number().int().positive(),
  senderType: ChatSenderTypeSchema,
  senderId: z.string().nullable().optional(),
  senderName: z.string().nullable().optional(),
  contentRedacted: z.string(),
  contentUnmasked: z.string().nullable().optional(),
  hasEncryptedContent: z.boolean().optional(),
  piiMaskedTypes: z.array(z.string()).default([]),
  intentDetected: z.string().nullable().optional(),
  confidenceScore: z.number().min(0).max(1).nullable().optional(),
  ragCitations: z.array(ChatRagCitationDtoSchema).default([]),
  ragStatus: ChatRagStatusSchema.default(ChatRagStatus.SKIPPED),
  productCards: z.array(z.record(z.unknown())).default([]),
  actionCards: z.array(z.record(z.unknown())).default([]),
  modelName: z.string().nullable().optional(),
  latencyMs: z.number().int().nonnegative().nullable().optional(),
  promptTokens: z.number().int().nonnegative().nullable().optional(),
  completionTokens: z.number().int().nonnegative().nullable().optional(),
  securityFlags: ChatSecurityFlagsDtoSchema.nullable().optional(),
  traceId: z.string().nullable().optional(),
  feedbackRating: ChatFeedbackRatingSchema.nullable().optional(),
  createdAt: z.string(),
});
export type ChatMessageDTO = z.infer<typeof ChatMessageDtoSchema>;
export type ChatMessageDto = ChatMessageDTO;

export const ChatToolTraceDtoSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  messageId: z.string().nullable().optional(),
  traceId: z.string().nullable().optional(),
  toolName: z.string().min(1),
  argsRedacted: z.record(z.unknown()).default({}),
  resultSummary: z.record(z.unknown()).nullable().optional(),
  status: ChatToolTraceStatusSchema,
  latencyMs: z.number().int().nonnegative().default(0),
  hitlRequired: z.boolean().default(false),
  hitlStatus: ChatHitlStatusSchema.default(ChatHitlStatus.NONE),
  hitlTargetRef: z.string().nullable().optional(),
  hitlDecidedBy: z.string().nullable().optional(),
  hitlAuditLogId: z.string().nullable().optional(),
  createdAt: z.string(),
});
export type ChatToolTraceDTO = z.infer<typeof ChatToolTraceDtoSchema>;
export type ChatToolTraceDto = ChatToolTraceDTO;

export const ChatHandoverEventDtoSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  eventType: ChatHandoverEventTypeSchema,
  fromStatus: ChatSessionStatusSchema.nullable().optional(),
  toStatus: ChatSessionStatusSchema,
  actorId: z.string().nullable().optional(),
  actorRole: z.string().nullable().optional(),
  reason: z.string().nullable().optional(),
  triggerConfidence: z.number().min(0).max(1).nullable().optional(),
  createdAt: z.string(),
});
export type ChatHandoverEventDTO = z.infer<typeof ChatHandoverEventDtoSchema>;
export type ChatHandoverEventDto = ChatHandoverEventDTO;

export const ChatFeedbackAnnotationDtoSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  messageId: z.string().nullable().optional(),
  source: ChatFeedbackSourceSchema,
  rating: ChatFeedbackRatingSchema.nullable().optional(),
  qualityLabel: ChatQualityLabelSchema.nullable().optional(),
  reviewerId: z.string().nullable().optional(),
  note: z.string().nullable().optional(),
  suggestedAnswer: z.string().nullable().optional(),
  promotedRagDocId: z.string().nullable().optional(),
  createdAt: z.string(),
});
export type ChatFeedbackAnnotationDTO = z.infer<typeof ChatFeedbackAnnotationDtoSchema>;
export type ChatFeedbackAnnotationDto = ChatFeedbackAnnotationDTO;

export const ChatSessionDetailDtoSchema = z.object({
  session: ChatSessionDtoSchema,
  messages: z.array(ChatMessageDtoSchema),
  toolTraces: z.array(ChatToolTraceDtoSchema).default([]),
  handoverEvents: z.array(ChatHandoverEventDtoSchema).default([]),
  feedbackAnnotations: z.array(ChatFeedbackAnnotationDtoSchema).default([]),
});
export type ChatSessionDetailDTO = z.infer<typeof ChatSessionDetailDtoSchema>;
export type ChatSessionDetailDto = ChatSessionDetailDTO;

export const ChatbotAnalyticsChannelBreakdownSchema = z.object({
  channel: ChatChannelSchema,
  sessions: z.number().int().nonnegative(),
  escalated: z.number().int().nonnegative(),
  csatScorePct: z.number().min(0).max(100),
});

export const ChatbotTopRagMissQuerySchema = z.object({
  query: z.string().min(1),
  count: z.number().int().positive(),
  sampleMessageId: z.string().nullable().optional(),
  sampleSessionId: z.string().nullable().optional(),
  lastSeenAt: z.string().nullable().optional(),
  promotedRagDocId: z.string().nullable().optional(),
});

export const ChatbotAnalyticsSummaryDtoSchema = z.object({
  periodDays: z.number().int().positive().default(30),
  totalSessions: z.number().int().nonnegative(),
  activeSessions: z.number().int().nonnegative(),
  escalatedSessions: z.number().int().nonnegative(),
  agentHandlingSessions: z.number().int().nonnegative(),
  resolvedSessions: z.number().int().nonnegative(),
  flaggedAbuseSessions: z.number().int().nonnegative().default(0),
  deflectionRatePct: z.number().min(0).max(100),
  escalationRatePct: z.number().min(0).max(100),
  chatToOrderCvrPct: z.number().min(0).max(100),
  attributedOrdersCount: z.number().int().nonnegative().default(0),
  attributedTryonJobsCount: z.number().int().nonnegative().default(0),
  csatScorePct: z.number().min(0).max(100),
  csatUpCount: z.number().int().nonnegative().default(0),
  csatDownCount: z.number().int().nonnegative().default(0),
  ragHitCount: z.number().int().nonnegative().default(0),
  ragMissCount: z.number().int().nonnegative().default(0),
  ragHitRatePct: z.number().min(0).max(100).default(0),
  p50LatencyMs: z.number().nonnegative(),
  p95LatencyMs: z.number().nonnegative(),
  securityBlockedCount: z.number().int().nonnegative().default(0),
  byChannel: z.array(ChatbotAnalyticsChannelBreakdownSchema).default([]),
  topRagMissQueries: z.array(ChatbotTopRagMissQuerySchema).default([]),
  generatedAt: z.string(),
});
export type ChatbotAnalyticsSummaryDTO = z.infer<typeof ChatbotAnalyticsSummaryDtoSchema>;
export type ChatbotAnalyticsSummaryDto = ChatbotAnalyticsSummaryDTO;

// ----------------------------------------------------------------------------
// 3. Request & Query Schemas
// ----------------------------------------------------------------------------

export const CreateChatSessionSchema = z.object({
  channel: ChatChannelSchema.optional(),
  title: z.string().trim().min(1).max(200).optional(),
  guestSessionId: z.string().trim().min(1).max(128).optional(),
  userId: z.string().trim().min(1).max(128).optional(),
  attributedTryonJobId: z.string().trim().min(1).max(128).optional(),
  attributedOrderCode: z.string().trim().min(1).max(64).optional(),
  initialMessage: z.string().trim().min(1).max(2000).optional(),
  context: z.record(z.unknown()).optional(),
});
export type CreateChatSessionInput = z.infer<typeof CreateChatSessionSchema>;
export type CreateChatSessionDto = CreateChatSessionInput;
export type CreateChatSessionDTO = CreateChatSessionInput;

export const SendChatSessionMessageSchema = z.object({
  message: z.string().trim().min(1).max(4000),
  guestSessionId: z.string().trim().min(1).max(128).optional(),
  bodyProfile: z.record(z.unknown()).optional(),
  context: z.record(z.unknown()).optional(),
  bypassCache: z.boolean().optional(),
  attributedTryonJobId: z.string().trim().min(1).max(128).optional(),
  attributedOrderCode: z.string().trim().min(1).max(64).optional(),
});
export type SendChatSessionMessageInput = z.infer<typeof SendChatSessionMessageSchema>;
export type SendChatSessionMessageDto = SendChatSessionMessageInput;
export type SendChatSessionMessageDTO = SendChatSessionMessageInput;

export const ClaimGuestChatSessionsSchema = z.object({
  guestSessionId: z.string().trim().min(1).max(128),
});
export type ClaimGuestChatSessionsInput = z.infer<typeof ClaimGuestChatSessionsSchema>;
export type ClaimGuestChatSessionsDto = ClaimGuestChatSessionsInput;
export type ClaimGuestChatSessionsDTO = ClaimGuestChatSessionsInput;

export const SubmitChatSessionFeedbackSchema = z
  .object({
    messageId: z.string().trim().min(1).optional(),
    traceId: z.string().trim().min(1).optional(),
    rating: ChatFeedbackRatingSchema,
    reason: z.string().trim().max(500).optional(),
    note: z.string().trim().max(1000).optional(),
    source: ChatFeedbackSourceSchema.optional(),
    guestSessionId: z.string().trim().min(1).max(128).optional(),
  })
  .refine((v) => Boolean(v.messageId || v.traceId), {
    message: 'Either messageId or traceId is required',
  });
export type SubmitChatSessionFeedbackInput = z.infer<typeof SubmitChatSessionFeedbackSchema>;
export type SubmitChatSessionFeedbackDto = SubmitChatSessionFeedbackInput;
export type SubmitChatSessionFeedbackDTO = SubmitChatSessionFeedbackInput;

export const RequestChatHandoverSchema = z.object({
  reason: z.string().trim().max(500).optional(),
  guestSessionId: z.string().trim().min(1).max(128).optional(),
});
export type RequestChatHandoverInput = z.infer<typeof RequestChatHandoverSchema>;
export type RequestChatHandoverDto = RequestChatHandoverInput;
export type RequestChatHandoverDTO = RequestChatHandoverInput;

export const AdminChatReplySchema = z
  .object({
    content: z.string().trim().min(1).max(4000).optional(),
    message: z.string().trim().min(1).max(4000).optional(),
    internalNote: z.string().trim().max(500).optional(),
  })
  .refine((v) => Boolean(v.content || v.message), {
    message: 'Either content or message is required',
  });
export type AdminChatReplyInput = z.infer<typeof AdminChatReplySchema>;
export type AdminChatReplyDto = AdminChatReplyInput;
export type AdminChatReplyDTO = AdminChatReplyInput;

export const AdminFlagAbuseSchema = z.object({
  reason: z.string().trim().min(3).max(500),
  forceClose: z.boolean().default(true),
});
export type AdminFlagAbuseInput = z.infer<typeof AdminFlagAbuseSchema>;
export type AdminFlagAbuseDto = AdminFlagAbuseInput;
export type AdminFlagAbuseDTO = AdminFlagAbuseInput;

export const AdminUnmaskPiiSchema = z.object({
  reason: z.string().trim().min(5).max(500),
  messageIds: z.array(z.string().min(1)).max(100).optional(),
});
export type AdminUnmaskPiiInput = z.infer<typeof AdminUnmaskPiiSchema>;
export type AdminUnmaskPiiDto = AdminUnmaskPiiInput;
export type AdminUnmaskPiiDTO = AdminUnmaskPiiInput;

export const AdminAnnotateMessageSchema = z.object({
  qualityLabel: ChatQualityLabelSchema,
  rating: ChatFeedbackRatingSchema.optional(),
  note: z.string().trim().max(1000).optional(),
  suggestedAnswer: z.string().trim().max(4000).optional(),
});
export type AdminAnnotateMessageInput = z.infer<typeof AdminAnnotateMessageSchema>;
export type AdminAnnotateMessageDto = AdminAnnotateMessageInput;
export type AdminAnnotateMessageDTO = AdminAnnotateMessageInput;

export const PromoteMessageToRagSchema = z.object({
  title: z.string().trim().min(3).max(200),
  category: z.string().trim().min(2).max(64).default('FAQ_POLICY'),
  content: z.string().trim().min(10).max(8000),
  tags: z.array(z.string().trim().min(1).max(64)).max(20).default([]),
  qualityLabel: ChatQualityLabelSchema.optional(),
  note: z.string().trim().max(1000).optional(),
  sourceAnnotationId: z.string().trim().min(1).optional(),
});
export type PromoteMessageToRagInput = z.infer<typeof PromoteMessageToRagSchema>;
export type PromoteMessageToRagDto = PromoteMessageToRagInput;
export type PromoteMessageToRagDTO = PromoteMessageToRagInput;

const OptionalQueryBooleanSchema = z
  .union([z.boolean(), z.enum(['true', 'false']).transform((v) => v === 'true')])
  .optional();

export const AdminChatbotSessionsQuerySchema = z.object({
  channel: ChatChannelSchema.optional(),
  status: ChatSessionStatusSchema.optional(),
  intent: z.string().trim().max(128).optional(),
  csat: ChatFeedbackRatingSchema.optional(),
  ragStatus: ChatRagStatusSchema.optional(),
  model: z.string().trim().max(128).optional(),
  modelName: z.string().trim().max(128).optional(),
  minLatencyMs: z.coerce.number().int().nonnegative().optional(),
  maxLatencyMs: z.coerce.number().int().nonnegative().optional(),
  assignedAgentId: z.string().trim().max(128).optional(),
  search: z.string().trim().max(200).optional(),
  hasSecurityFlags: OptionalQueryBooleanSchema,
  page: z.coerce.number().int().positive().default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  offset: z.coerce.number().int().nonnegative().optional(),
});
export type AdminChatbotSessionsQueryInput = z.infer<typeof AdminChatbotSessionsQuerySchema>;
export type AdminChatbotSessionsQuery = AdminChatbotSessionsQueryInput;

export const GarmentHitlApproveSchema = z.object({
  sessionId: z.string().trim().min(1).optional(),
  messageId: z.string().trim().min(1).optional(),
  traceId: z.string().trim().min(1).optional(),
  cardId: z.string().trim().min(1).optional(),
  jobId: z.string().trim().min(1).optional(),
  entityId: z.string().trim().min(1).optional(),
  draftAssetId: z.string().trim().min(1).optional(),
  productId: z.string().trim().min(1).optional(),
  decision: z.enum(['APPROVED', 'REJECTED']).default('APPROVED'),
  note: z.string().trim().max(500).optional(),
  reason: z.string().trim().max(500).optional(),
  attachAsTryOnGarment: z.boolean().default(false),
});
export type GarmentHitlApproveInput = z.infer<typeof GarmentHitlApproveSchema>;
export type GarmentHitlApproveDto = GarmentHitlApproveInput;
export type GarmentHitlApproveDTO = GarmentHitlApproveInput;

export const RecordChatHitlDecisionSchema = z.object({
  sessionId: z.string().trim().min(1).optional(),
  messageId: z.string().trim().min(1).optional(),
  traceId: z.string().trim().min(1).optional(),
  cardId: z.string().trim().min(1).optional(),
  toolName: z.string().trim().min(1).optional(),
  entityId: z.string().trim().min(1).optional(),
  decision: z.enum(['APPROVED', 'REJECTED']),
  hitlTargetRef: z.string().trim().max(255).optional(),
  hitlAuditLogId: z.string().trim().max(255).optional(),
  note: z.string().trim().max(500).optional(),
});
export type RecordChatHitlDecisionInput = z.infer<typeof RecordChatHitlDecisionSchema>;
export type RecordChatHitlDecisionDto = RecordChatHitlDecisionInput;

// ----------------------------------------------------------------------------
// 4. Socket.io Chat Rooms, 7 Events & Realtime Event Schemas
// ----------------------------------------------------------------------------

export const CHAT_ADMIN_QUEUE_ROOM = 'admin:chat-queue' as const;

export function getChatSessionRoom(sessionId: string): string {
  return `chat:${sessionId}`;
}

export const CHAT_SOCKET_EVENTS = {
  SUBSCRIBE: 'chat:subscribe',
  MESSAGE: 'chat:message',
  TYPING: 'chat:typing',
  HANDOVER_REQUESTED: 'chat:handover:requested',
  HANDOVER_TAKEN: 'chat:handover:taken',
  HANDOVER_RELEASED: 'chat:handover:released',
  SESSION_CLOSED: 'chat:session:closed',
} as const;

export type ChatSocketEventName =
  (typeof CHAT_SOCKET_EVENTS)[keyof typeof CHAT_SOCKET_EVENTS];

export const ALL_CHAT_SOCKET_EVENTS: readonly ChatSocketEventName[] = [
  CHAT_SOCKET_EVENTS.SUBSCRIBE,
  CHAT_SOCKET_EVENTS.MESSAGE,
  CHAT_SOCKET_EVENTS.TYPING,
  CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED,
  CHAT_SOCKET_EVENTS.HANDOVER_TAKEN,
  CHAT_SOCKET_EVENTS.HANDOVER_RELEASED,
  CHAT_SOCKET_EVENTS.SESSION_CLOSED,
] as const;

export const ChatSocketEventNameSchema = z.enum([
  CHAT_SOCKET_EVENTS.SUBSCRIBE,
  CHAT_SOCKET_EVENTS.MESSAGE,
  CHAT_SOCKET_EVENTS.TYPING,
  CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED,
  CHAT_SOCKET_EVENTS.HANDOVER_TAKEN,
  CHAT_SOCKET_EVENTS.HANDOVER_RELEASED,
  CHAT_SOCKET_EVENTS.SESSION_CLOSED,
]);

export const ChatBroadcastEventNameSchema = z.enum([
  CHAT_SOCKET_EVENTS.MESSAGE,
  CHAT_SOCKET_EVENTS.TYPING,
  CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED,
  CHAT_SOCKET_EVENTS.HANDOVER_TAKEN,
  CHAT_SOCKET_EVENTS.HANDOVER_RELEASED,
  CHAT_SOCKET_EVENTS.SESSION_CLOSED,
]);
export type ChatBroadcastEventName = z.infer<typeof ChatBroadcastEventNameSchema>;

export const ChatSubscribePayloadSchema = z
  .object({
    sessionId: z.string().trim().min(1).optional(),
    guestSessionId: z.string().trim().min(1).max(128).optional(),
    room: z.string().trim().min(1).optional(),
    adminQueue: z.boolean().optional(),
    joinAdminQueue: z.boolean().optional(),
  })
  .refine(
    (v) => Boolean(v.sessionId || v.room || v.adminQueue || v.joinAdminQueue),
    {
      message: 'At least one of sessionId, room, adminQueue, or joinAdminQueue is required',
    },
  );
export type ChatSubscribePayload = z.infer<typeof ChatSubscribePayloadSchema>;

export const ChatMessageEventPayloadSchema = z.object({
  sessionId: z.string().min(1),
  channel: ChatChannelSchema.optional(),
  status: ChatSessionStatusSchema.optional(),
  aiMuted: z.boolean().optional(),
  message: ChatMessageDtoSchema,
  timestamp: z.string(),
});
export type ChatMessageEventPayload = z.infer<typeof ChatMessageEventPayloadSchema>;

export const ChatTypingEventPayloadSchema = z.object({
  sessionId: z.string().min(1),
  senderType: ChatSenderTypeSchema.optional(),
  senderId: z.string().nullable().optional(),
  senderName: z.string().nullable().optional(),
  isTyping: z.boolean(),
  timestamp: z.string().optional(),
});
export type ChatTypingEventPayload = z.infer<typeof ChatTypingEventPayloadSchema>;

export const ChatHandoverRequestedEventPayloadSchema = z.object({
  sessionId: z.string().min(1),
  sessionCode: z.string().optional(),
  channel: ChatChannelSchema.default(ChatChannel.STOREFRONT),
  eventType: ChatHandoverEventTypeSchema,
  status: ChatSessionStatusSchema.default(ChatSessionStatus.ESCALATED_TO_HUMAN),
  reason: z.string().nullable().optional(),
  triggerConfidence: z.number().min(0).max(1).nullable().optional(),
  customerPreview: z.string().nullable().optional(),
  timestamp: z.string(),
});
export type ChatHandoverRequestedEventPayload = z.infer<
  typeof ChatHandoverRequestedEventPayloadSchema
>;

export const ChatHandoverTakenEventPayloadSchema = z.object({
  sessionId: z.string().min(1),
  sessionCode: z.string().optional(),
  status: ChatSessionStatusSchema.default(ChatSessionStatus.AGENT_HANDLING),
  aiMuted: z.literal(true).default(true),
  assignedAgentId: z.string().min(1),
  assignedAgentName: z.string().nullable().optional(),
  assignedAgentRole: z.string().nullable().optional(),
  timestamp: z.string(),
});
export type ChatHandoverTakenEventPayload = z.infer<
  typeof ChatHandoverTakenEventPayloadSchema
>;

export const ChatHandoverReleasedEventPayloadSchema = z.object({
  sessionId: z.string().min(1),
  sessionCode: z.string().optional(),
  status: ChatSessionStatusSchema.default(ChatSessionStatus.ACTIVE),
  aiMuted: z.literal(false).default(false),
  releasedBy: z.string().nullable().optional(),
  reason: z.string().nullable().optional(),
  timestamp: z.string(),
});
export type ChatHandoverReleasedEventPayload = z.infer<
  typeof ChatHandoverReleasedEventPayloadSchema
>;

export const ChatSessionClosedEventPayloadSchema = z.object({
  sessionId: z.string().min(1),
  sessionCode: z.string().optional(),
  status: z.enum([
    ChatSessionStatus.RESOLVED,
    ChatSessionStatus.FLAGGED_ABUSE,
    ChatSessionStatus.ARCHIVED,
  ]),
  closedBy: z.string().nullable().optional(),
  reason: z.string().nullable().optional(),
  timestamp: z.string(),
});
export type ChatSessionClosedEventPayload = z.infer<
  typeof ChatSessionClosedEventPayloadSchema
>;

export const ChatSocketEventPayloadSchemas = {
  [CHAT_SOCKET_EVENTS.SUBSCRIBE]: ChatSubscribePayloadSchema,
  [CHAT_SOCKET_EVENTS.MESSAGE]: ChatMessageEventPayloadSchema,
  [CHAT_SOCKET_EVENTS.TYPING]: ChatTypingEventPayloadSchema,
  [CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED]: ChatHandoverRequestedEventPayloadSchema,
  [CHAT_SOCKET_EVENTS.HANDOVER_TAKEN]: ChatHandoverTakenEventPayloadSchema,
  [CHAT_SOCKET_EVENTS.HANDOVER_RELEASED]: ChatHandoverReleasedEventPayloadSchema,
  [CHAT_SOCKET_EVENTS.SESSION_CLOSED]: ChatSessionClosedEventPayloadSchema,
} as const;

export const InternalChatRealtimeEventSchema = z.object({
  event: ChatBroadcastEventNameSchema,
  sessionId: z.string().trim().min(1),
  channel: ChatChannelSchema.optional(),
  status: ChatSessionStatusSchema.optional(),
  aiMuted: z.boolean().optional(),
  notifyAdminQueue: z.boolean().optional(),
  broadcastToAdminQueue: z.boolean().optional(),
  payload: z.record(z.unknown()).default({}),
  correlationId: z.string().optional(),
  timestamp: z.string().optional(),
  emittedAt: z.string().optional(),
});
export type InternalChatRealtimeEvent = z.infer<typeof InternalChatRealtimeEventSchema>;
export type InternalChatRealtimeEventDTO = InternalChatRealtimeEvent;
export type InternalChatRealtimeEventDto = InternalChatRealtimeEvent;
