import { z } from 'zod';
import {
  CopilotChartPayloadSchema,
  CopilotGroundingStatusSchema,
} from './mcp-tools';
import {
  DamageProofForensicsReportSchema,
  FraudClusterRiskLevelSchema,
  FraudRingClusterAlertSchema,
  FrustrationLevelSchema,
  FrustrationTrajectorySchema,
  OmnichannelPlatform,
  OmnichannelPlatformSchema,
  type FraudClusterRiskLevel,
  type FrustrationLevel,
} from './omnichannel-cskh';
import { ExtractedPurchaseReferencesSchema } from './purchase-reference-extractor';
import { SizeExchangeSessionContextSchema } from './size-exchange';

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
  WAITING_EVIDENCE: 'WAITING_EVIDENCE',
  ESCALATED_TO_HUMAN: 'ESCALATED_TO_HUMAN',
  AGENT_HANDLING: 'AGENT_HANDLING',
  AUTO_RESOLVED: 'AUTO_RESOLVED',
  RESOLVED: 'RESOLVED',
  FLAGGED_ABUSE: 'FLAGGED_ABUSE',
  ARCHIVED: 'ARCHIVED',
} as const;
export type ChatSessionStatus = (typeof ChatSessionStatus)[keyof typeof ChatSessionStatus];
export const ChatSessionStatusSchema = z.enum([
  ChatSessionStatus.ACTIVE,
  ChatSessionStatus.WAITING_EVIDENCE,
  ChatSessionStatus.ESCALATED_TO_HUMAN,
  ChatSessionStatus.AGENT_HANDLING,
  ChatSessionStatus.AUTO_RESOLVED,
  ChatSessionStatus.RESOLVED,
  ChatSessionStatus.FLAGGED_ABUSE,
  ChatSessionStatus.ARCHIVED,
]);
export const ALL_CHAT_SESSION_STATUSES: readonly ChatSessionStatus[] = [
  ChatSessionStatus.ACTIVE,
  ChatSessionStatus.WAITING_EVIDENCE,
  ChatSessionStatus.ESCALATED_TO_HUMAN,
  ChatSessionStatus.AGENT_HANDLING,
  ChatSessionStatus.AUTO_RESOLVED,
  ChatSessionStatus.RESOLVED,
  ChatSessionStatus.FLAGGED_ABUSE,
  ChatSessionStatus.ARCHIVED,
] as const;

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

export const ChatMessageVisibility = {
  PUBLIC: 'PUBLIC',
  INTERNAL_WHISPER: 'INTERNAL_WHISPER',
} as const;
export type ChatMessageVisibility =
  (typeof ChatMessageVisibility)[keyof typeof ChatMessageVisibility];
export const ChatMessageVisibilitySchema = z.enum([
  ChatMessageVisibility.PUBLIC,
  ChatMessageVisibility.INTERNAL_WHISPER,
]);

export const WhisperReturnEligibilityHint = {
  IN_WINDOW: 'IN_WINDOW',
  EXPIRED: 'EXPIRED',
  NOT_DELIVERED: 'NOT_DELIVERED',
  CANCELLED: 'CANCELLED',
  UNKNOWN: 'UNKNOWN',
} as const;
export type WhisperReturnEligibilityHint =
  (typeof WhisperReturnEligibilityHint)[keyof typeof WhisperReturnEligibilityHint];
export const WhisperReturnEligibilityHintSchema = z.enum([
  WhisperReturnEligibilityHint.IN_WINDOW,
  WhisperReturnEligibilityHint.EXPIRED,
  WhisperReturnEligibilityHint.NOT_DELIVERED,
  WhisperReturnEligibilityHint.CANCELLED,
  WhisperReturnEligibilityHint.UNKNOWN,
]);

export const WhisperPolicyCheckStatus = {
  ELIGIBLE: 'ELIGIBLE',
  INELIGIBLE: 'INELIGIBLE',
  NEEDS_MANUAL_REVIEW: 'NEEDS_MANUAL_REVIEW',
} as const;
export type WhisperPolicyCheckStatus =
  (typeof WhisperPolicyCheckStatus)[keyof typeof WhisperPolicyCheckStatus];
export const WhisperPolicyCheckStatusSchema = z.enum([
  WhisperPolicyCheckStatus.ELIGIBLE,
  WhisperPolicyCheckStatus.INELIGIBLE,
  WhisperPolicyCheckStatus.NEEDS_MANUAL_REVIEW,
]);

export const WhisperIntentMode = {
  ORDER_LOOKUP: 'ORDER_LOOKUP',
  POLICY_RETURN_CHECK: 'POLICY_RETURN_CHECK',
  CONVERSATION_ASSIST: 'CONVERSATION_ASSIST',
  GENERAL_QA: 'GENERAL_QA',
} as const;
export type WhisperIntentMode =
  (typeof WhisperIntentMode)[keyof typeof WhisperIntentMode];
export const WhisperIntentModeSchema = z.enum([
  WhisperIntentMode.ORDER_LOOKUP,
  WhisperIntentMode.POLICY_RETURN_CHECK,
  WhisperIntentMode.CONVERSATION_ASSIST,
  WhisperIntentMode.GENERAL_QA,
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

export const ChatModelRoutingTier = {
  TIER_0_SOCIAL: 'TIER_0_SOCIAL',
  TIER_1_FAST: 'TIER_1_FAST',
  TIER_2_REASONING: 'TIER_2_REASONING',
} as const;
export type ChatModelRoutingTier =
  (typeof ChatModelRoutingTier)[keyof typeof ChatModelRoutingTier];
export const ChatModelRoutingTierSchema = z.enum([
  ChatModelRoutingTier.TIER_0_SOCIAL,
  ChatModelRoutingTier.TIER_1_FAST,
  ChatModelRoutingTier.TIER_2_REASONING,
]);
export const ALL_CHAT_MODEL_ROUTING_TIERS: readonly ChatModelRoutingTier[] = [
  ChatModelRoutingTier.TIER_0_SOCIAL,
  ChatModelRoutingTier.TIER_1_FAST,
  ChatModelRoutingTier.TIER_2_REASONING,
] as const;

export const ConversationalIntentCategory = {
  SMALL_TALK_GREETING: 'SMALL_TALK_GREETING',
  SMALL_TALK_THANKS_ACK: 'SMALL_TALK_THANKS_ACK',
  SMALL_TALK_FAREWELL: 'SMALL_TALK_FAREWELL',
  PRODUCT_OR_SIZE_INQUIRY: 'PRODUCT_OR_SIZE_INQUIRY',
  ORDER_OR_RMA_SUPPORT: 'ORDER_OR_RMA_SUPPORT',
  POLICY_OR_STORE_FAQ: 'POLICY_OR_STORE_FAQ',
  GENERAL_STYLING_INQUIRY: 'GENERAL_STYLING_INQUIRY',
} as const;
export type ConversationalIntentCategory =
  (typeof ConversationalIntentCategory)[keyof typeof ConversationalIntentCategory];
export const ConversationalIntentCategorySchema = z.enum([
  ConversationalIntentCategory.SMALL_TALK_GREETING,
  ConversationalIntentCategory.SMALL_TALK_THANKS_ACK,
  ConversationalIntentCategory.SMALL_TALK_FAREWELL,
  ConversationalIntentCategory.PRODUCT_OR_SIZE_INQUIRY,
  ConversationalIntentCategory.ORDER_OR_RMA_SUPPORT,
  ConversationalIntentCategory.POLICY_OR_STORE_FAQ,
  ConversationalIntentCategory.GENERAL_STYLING_INQUIRY,
]);
export const ALL_CONVERSATIONAL_INTENT_CATEGORIES: readonly ConversationalIntentCategory[] = [
  ConversationalIntentCategory.SMALL_TALK_GREETING,
  ConversationalIntentCategory.SMALL_TALK_THANKS_ACK,
  ConversationalIntentCategory.SMALL_TALK_FAREWELL,
  ConversationalIntentCategory.PRODUCT_OR_SIZE_INQUIRY,
  ConversationalIntentCategory.ORDER_OR_RMA_SUPPORT,
  ConversationalIntentCategory.POLICY_OR_STORE_FAQ,
  ConversationalIntentCategory.GENERAL_STYLING_INQUIRY,
] as const;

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
  AUTO_MAX_TURNS_UNRESOLVED: 'AUTO_MAX_TURNS_UNRESOLVED',
  AUTO_HIGH_VALUE_ORDER: 'AUTO_HIGH_VALUE_ORDER',
  AUTO_ERP_DISCREPANCY_CONFIRMED: 'AUTO_ERP_DISCREPANCY_CONFIRMED',
  AUTO_RESOLVED_BY_AI: 'AUTO_RESOLVED_BY_AI',
  EVIDENCE_REQUESTED: 'EVIDENCE_REQUESTED',
  COMPENSATION_EXECUTED: 'COMPENSATION_EXECUTED',
  AGENT_CLAIMED: 'AGENT_CLAIMED',
  AGENT_TRANSFERRED: 'AGENT_TRANSFERRED',
  RELEASED_TO_AI: 'RELEASED_TO_AI',
  SESSION_RESOLVED: 'SESSION_RESOLVED',
  FORCE_CLOSED: 'FORCE_CLOSED',
  AUTO_ASSIGNED_ROUND_ROBIN: 'AUTO_ASSIGNED_ROUND_ROBIN',
  EVIDENCE_REMINDER_SENT: 'EVIDENCE_REMINDER_SENT',
  AUTO_CLOSED_INACTIVE: 'AUTO_CLOSED_INACTIVE',
  SLA_WARNING_TRIGGERED: 'SLA_WARNING_TRIGGERED',
  ABUSE_SESSION_LOCKED: 'ABUSE_SESSION_LOCKED',
  AUTO_ASSIGNED_DIRECT_PUSH: 'AUTO_ASSIGNED_DIRECT_PUSH',
  AUTO_REASSIGNED_SLA_TIMEOUT: 'AUTO_REASSIGNED_SLA_TIMEOUT',
} as const;
export type ChatHandoverEventType =
  (typeof ChatHandoverEventType)[keyof typeof ChatHandoverEventType];
export const ChatHandoverEventTypeSchema = z.enum([
  ChatHandoverEventType.USER_REQUESTED,
  ChatHandoverEventType.AUTO_LOW_CONFIDENCE,
  ChatHandoverEventType.AUTO_FRUSTRATION_RMA,
  ChatHandoverEventType.AUTO_MAX_TURNS_UNRESOLVED,
  ChatHandoverEventType.AUTO_HIGH_VALUE_ORDER,
  ChatHandoverEventType.AUTO_ERP_DISCREPANCY_CONFIRMED,
  ChatHandoverEventType.AUTO_RESOLVED_BY_AI,
  ChatHandoverEventType.EVIDENCE_REQUESTED,
  ChatHandoverEventType.COMPENSATION_EXECUTED,
  ChatHandoverEventType.AGENT_CLAIMED,
  ChatHandoverEventType.AGENT_TRANSFERRED,
  ChatHandoverEventType.RELEASED_TO_AI,
  ChatHandoverEventType.SESSION_RESOLVED,
  ChatHandoverEventType.FORCE_CLOSED,
  ChatHandoverEventType.AUTO_ASSIGNED_ROUND_ROBIN,
  ChatHandoverEventType.EVIDENCE_REMINDER_SENT,
  ChatHandoverEventType.AUTO_CLOSED_INACTIVE,
  ChatHandoverEventType.SLA_WARNING_TRIGGERED,
  ChatHandoverEventType.ABUSE_SESSION_LOCKED,
  ChatHandoverEventType.AUTO_ASSIGNED_DIRECT_PUSH,
  ChatHandoverEventType.AUTO_REASSIGNED_SLA_TIMEOUT,
]);

export const ChatSessionDispatchMode = {
  AUTO_ASSIGNED: 'AUTO_ASSIGNED',
  MANUAL_CLAIM: 'MANUAL_CLAIM',
  SLA_REASSIGNED: 'SLA_REASSIGNED',
} as const;
export type ChatSessionDispatchMode =
  (typeof ChatSessionDispatchMode)[keyof typeof ChatSessionDispatchMode];
export const ChatSessionDispatchModeSchema = z.enum([
  ChatSessionDispatchMode.AUTO_ASSIGNED,
  ChatSessionDispatchMode.MANUAL_CLAIM,
  ChatSessionDispatchMode.SLA_REASSIGNED,
]);

export const ChatAutoDispatchReason = {
  SIZE_EXCHANGE_RMA_CREATED: 'SIZE_EXCHANGE_RMA_CREATED',
  AI_TRIAGE_COMPLETED: 'AI_TRIAGE_COMPLETED',
  CUSTOMER_REQUESTED_HUMAN: 'CUSTOMER_REQUESTED_HUMAN',
  QUEUE_DRAIN_ON_AVAILABLE: 'QUEUE_DRAIN_ON_AVAILABLE',
  SLA_UNREAD_REASSIGN: 'SLA_UNREAD_REASSIGN',
} as const;
export type ChatAutoDispatchReason =
  (typeof ChatAutoDispatchReason)[keyof typeof ChatAutoDispatchReason];
export const ChatAutoDispatchReasonSchema = z.enum([
  ChatAutoDispatchReason.SIZE_EXCHANGE_RMA_CREATED,
  ChatAutoDispatchReason.AI_TRIAGE_COMPLETED,
  ChatAutoDispatchReason.CUSTOMER_REQUESTED_HUMAN,
  ChatAutoDispatchReason.QUEUE_DRAIN_ON_AVAILABLE,
  ChatAutoDispatchReason.SLA_UNREAD_REASSIGN,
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
  BANK_BALANCE: 'BANK_BALANCE',
} as const;
export type ChatPiiType = (typeof ChatPiiType)[keyof typeof ChatPiiType];
export const ChatPiiTypeSchema = z.enum([
  ChatPiiType.EMAIL,
  ChatPiiType.PHONE,
  ChatPiiType.ADDRESS,
  ChatPiiType.CCCD,
  ChatPiiType.BANK_CARD,
  ChatPiiType.BANK_ACCOUNT,
  ChatPiiType.BANK_BALANCE,
]);

export const PiiMaskType = ChatPiiType;
export type PiiMaskType = ChatPiiType;
export const PiiMaskTypeSchema = ChatPiiTypeSchema;
export const PII_MASK_TYPES: readonly PiiMaskType[] = [
  ChatPiiType.EMAIL,
  ChatPiiType.PHONE,
  ChatPiiType.ADDRESS,
  ChatPiiType.CCCD,
  ChatPiiType.BANK_CARD,
  ChatPiiType.BANK_ACCOUNT,
  ChatPiiType.BANK_BALANCE,
] as const;

export const ChatImageProofCategory = {
  SENSITIVE_ID_CARD: 'SENSITIVE_ID_CARD',
  PAYMENT_OR_RECEIPT_PROOF: 'PAYMENT_OR_RECEIPT_PROOF',
  GARMENT_PHOTO: 'GARMENT_PHOTO',
  INVALID_OR_UNREADABLE: 'INVALID_OR_UNREADABLE',
} as const;
export type ChatImageProofCategory =
  (typeof ChatImageProofCategory)[keyof typeof ChatImageProofCategory];
export const ChatImageProofCategorySchema = z.enum([
  ChatImageProofCategory.SENSITIVE_ID_CARD,
  ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF,
  ChatImageProofCategory.GARMENT_PHOTO,
  ChatImageProofCategory.INVALID_OR_UNREADABLE,
]);

export const ChatAttachmentType = {
  BANK_RECEIPT: 'BANK_RECEIPT',
  DAMAGE_PROOF: 'DAMAGE_PROOF',
  AUTO: 'AUTO',
} as const;
export type ChatAttachmentType = (typeof ChatAttachmentType)[keyof typeof ChatAttachmentType];
export const ChatAttachmentTypeSchema = z.enum([
  ChatAttachmentType.BANK_RECEIPT,
  ChatAttachmentType.DAMAGE_PROOF,
  ChatAttachmentType.AUTO,
]);

export const ChatProofViewLevel = {
  FULL_UNREDACTED: 'FULL_UNREDACTED',
  PARTIAL_STAFF_REDACTED: 'PARTIAL_STAFF_REDACTED',
  LEGACY_REDACTED_ONLY: 'LEGACY_REDACTED_ONLY',
} as const;
export type ChatProofViewLevel = (typeof ChatProofViewLevel)[keyof typeof ChatProofViewLevel];
export const ChatProofViewLevelSchema = z.enum([
  ChatProofViewLevel.FULL_UNREDACTED,
  ChatProofViewLevel.PARTIAL_STAFF_REDACTED,
  ChatProofViewLevel.LEGACY_REDACTED_ONLY,
]);

export const ReceiptForensicsVerdict = {
  CLEAN: 'CLEAN',
  DUPLICATE_RECEIPT: 'DUPLICATE_RECEIPT',
  EXIF_SUSPICIOUS: 'EXIF_SUSPICIOUS',
  AMOUNT_MISMATCH: 'AMOUNT_MISMATCH',
  UNVERIFIED_OFFLINE: 'UNVERIFIED_OFFLINE',
  IMAGE_QUALITY_POOR: 'IMAGE_QUALITY_POOR',
  NON_RECEIPT_IMAGE: 'NON_RECEIPT_IMAGE',
  AMBIGUOUS_RECEIPT: 'AMBIGUOUS_RECEIPT',
  VERIFIED_RECEIPT_MATCH: 'VERIFIED_RECEIPT_MATCH',
  FORGED_OR_REUSED_RECEIPT: 'FORGED_OR_REUSED_RECEIPT',
  SENSITIVE_ID_REDACTED: 'SENSITIVE_ID_REDACTED',
} as const;
export type ReceiptForensicsVerdict =
  (typeof ReceiptForensicsVerdict)[keyof typeof ReceiptForensicsVerdict];
export const ReceiptForensicsVerdictSchema = z.enum([
  ReceiptForensicsVerdict.CLEAN,
  ReceiptForensicsVerdict.DUPLICATE_RECEIPT,
  ReceiptForensicsVerdict.EXIF_SUSPICIOUS,
  ReceiptForensicsVerdict.AMOUNT_MISMATCH,
  ReceiptForensicsVerdict.UNVERIFIED_OFFLINE,
  ReceiptForensicsVerdict.IMAGE_QUALITY_POOR,
  ReceiptForensicsVerdict.NON_RECEIPT_IMAGE,
  ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT,
  ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH,
  ReceiptForensicsVerdict.FORGED_OR_REUSED_RECEIPT,
  ReceiptForensicsVerdict.SENSITIVE_ID_REDACTED,
]);

export const OrderReturnEligibilityReason = {
  ELIGIBLE: 'ELIGIBLE',
  WINDOW_EXPIRED: 'WINDOW_EXPIRED',
  NOT_DELIVERED_YET: 'NOT_DELIVERED_YET',
  ORDER_CANCELLED: 'ORDER_CANCELLED',
  NO_RETURNABLE_ITEMS: 'NO_RETURNABLE_ITEMS',
  FULLY_CLAIMED_BY_RMA: 'FULLY_CLAIMED_BY_RMA',
  ORDER_NOT_FOUND: 'ORDER_NOT_FOUND',
} as const;
export type OrderReturnEligibilityReason =
  (typeof OrderReturnEligibilityReason)[keyof typeof OrderReturnEligibilityReason];
export const OrderReturnEligibilityReasonSchema = z.enum([
  OrderReturnEligibilityReason.ELIGIBLE,
  OrderReturnEligibilityReason.WINDOW_EXPIRED,
  OrderReturnEligibilityReason.NOT_DELIVERED_YET,
  OrderReturnEligibilityReason.ORDER_CANCELLED,
  OrderReturnEligibilityReason.NO_RETURNABLE_ITEMS,
  OrderReturnEligibilityReason.FULLY_CLAIMED_BY_RMA,
  OrderReturnEligibilityReason.ORDER_NOT_FOUND,
]);

export const VerifiedOrderProofMatchedBy = {
  ORDER_CODE: 'ORDER_CODE',
  RECEIPT_NUMBER: 'RECEIPT_NUMBER',
  EINVOICE_NUMBER: 'EINVOICE_NUMBER',
  RECEIPT_TOKEN: 'RECEIPT_TOKEN',
  TRANSFER_MEMO: 'TRANSFER_MEMO',
} as const;
export type VerifiedOrderProofMatchedBy =
  (typeof VerifiedOrderProofMatchedBy)[keyof typeof VerifiedOrderProofMatchedBy];
export const VerifiedOrderProofMatchedBySchema = z.enum([
  VerifiedOrderProofMatchedBy.ORDER_CODE,
  VerifiedOrderProofMatchedBy.RECEIPT_NUMBER,
  VerifiedOrderProofMatchedBy.EINVOICE_NUMBER,
  VerifiedOrderProofMatchedBy.RECEIPT_TOKEN,
  VerifiedOrderProofMatchedBy.TRANSFER_MEMO,
]);

export const SmartHandoverTrigger = {
  CUSTOMER_EXPLICIT_REQUEST: 'CUSTOMER_EXPLICIT_REQUEST',
  VERIFIED_RETURN_CONFIRMED: 'VERIFIED_RETURN_CONFIRMED',
  REPEATED_EXCEPTION_DISPUTE: 'REPEATED_EXCEPTION_DISPUTE',
  NONE: 'NONE',
} as const;
export type SmartHandoverTrigger =
  (typeof SmartHandoverTrigger)[keyof typeof SmartHandoverTrigger];
export const SmartHandoverTriggerSchema = z.enum([
  SmartHandoverTrigger.CUSTOMER_EXPLICIT_REQUEST,
  SmartHandoverTrigger.VERIFIED_RETURN_CONFIRMED,
  SmartHandoverTrigger.REPEATED_EXCEPTION_DISPUTE,
  SmartHandoverTrigger.NONE,
]);

export const CustomerLegitimacyVerdictValues = [
  'VERIFIED_ORDER_OWNER',
  'LEGITIMATE_HAS_ORDERS',
  'ZERO_ORDER_ACCOUNT_CLAIM',
  'UNOWNED_OR_FABRICATED_ORDER',
  'UNVERIFIED_GUEST_ORDER_CLAIM',
  'SUSPECTED_ABUSE_OR_FRAUD',
  'GENERAL_INQUIRY',
] as const;
export const CustomerLegitimacyVerdict = {
  VERIFIED_ORDER_OWNER: 'VERIFIED_ORDER_OWNER',
  LEGITIMATE_HAS_ORDERS: 'LEGITIMATE_HAS_ORDERS',
  ZERO_ORDER_ACCOUNT_CLAIM: 'ZERO_ORDER_ACCOUNT_CLAIM',
  UNOWNED_OR_FABRICATED_ORDER: 'UNOWNED_OR_FABRICATED_ORDER',
  UNVERIFIED_GUEST_ORDER_CLAIM: 'UNVERIFIED_GUEST_ORDER_CLAIM',
  SUSPECTED_ABUSE_OR_FRAUD: 'SUSPECTED_ABUSE_OR_FRAUD',
  GENERAL_INQUIRY: 'GENERAL_INQUIRY',
} as const;
export type CustomerLegitimacyVerdict =
  (typeof CustomerLegitimacyVerdict)[keyof typeof CustomerLegitimacyVerdict];
export const CustomerLegitimacyVerdictSchema = z.enum(CustomerLegitimacyVerdictValues);

export const CustomerOrderProfileIdentityStateValues = [
  'AUTHENTICATED_CUSTOMER',
  'VERIFIED_GUEST_ORDER',
  'UNAUTHENTICATED_GUEST',
] as const;
export const CustomerOrderProfileIdentityState = {
  AUTHENTICATED_CUSTOMER: 'AUTHENTICATED_CUSTOMER',
  VERIFIED_GUEST_ORDER: 'VERIFIED_GUEST_ORDER',
  UNAUTHENTICATED_GUEST: 'UNAUTHENTICATED_GUEST',
} as const;
export type CustomerOrderProfileIdentityState =
  (typeof CustomerOrderProfileIdentityState)[keyof typeof CustomerOrderProfileIdentityState];
export const CustomerOrderProfileIdentityStateSchema = z.enum(
  CustomerOrderProfileIdentityStateValues,
);

export const CustomerOrderProfileRecommendedActionValues = [
  'PROCEED_NORMAL',
  'SUGGEST_PICK_EXISTING_ORDER',
  'PROMPT_VERIFY_OTHER_ACCOUNT_OR_OTP',
  'WARN_ZERO_ORDER_CLAIM',
  'BLOCK_ABUSE_COOLDOWN',
] as const;
export const CustomerOrderProfileRecommendedAction = {
  PROCEED_NORMAL: 'PROCEED_NORMAL',
  SUGGEST_PICK_EXISTING_ORDER: 'SUGGEST_PICK_EXISTING_ORDER',
  PROMPT_VERIFY_OTHER_ACCOUNT_OR_OTP: 'PROMPT_VERIFY_OTHER_ACCOUNT_OR_OTP',
  WARN_ZERO_ORDER_CLAIM: 'WARN_ZERO_ORDER_CLAIM',
  BLOCK_ABUSE_COOLDOWN: 'BLOCK_ABUSE_COOLDOWN',
} as const;
export type CustomerOrderProfileRecommendedAction =
  (typeof CustomerOrderProfileRecommendedAction)[keyof typeof CustomerOrderProfileRecommendedAction];
export const CustomerOrderProfileRecommendedActionSchema = z.enum(
  CustomerOrderProfileRecommendedActionValues,
);

export const ReceiptDocumentClass = {
  BANK_TRANSFER_RECEIPT: 'BANK_TRANSFER_RECEIPT',
  EWALLET_RECEIPT: 'EWALLET_RECEIPT',
  NON_RECEIPT_IMAGE: 'NON_RECEIPT_IMAGE',
  AMBIGUOUS_DOCUMENT: 'AMBIGUOUS_DOCUMENT',
  DAMAGE_PHOTO: 'DAMAGE_PHOTO',
} as const;
export type ReceiptDocumentClass =
  (typeof ReceiptDocumentClass)[keyof typeof ReceiptDocumentClass];
export const ReceiptDocumentClassSchema = z.enum([
  ReceiptDocumentClass.BANK_TRANSFER_RECEIPT,
  ReceiptDocumentClass.EWALLET_RECEIPT,
  ReceiptDocumentClass.NON_RECEIPT_IMAGE,
  ReceiptDocumentClass.AMBIGUOUS_DOCUMENT,
  ReceiptDocumentClass.DAMAGE_PHOTO,
]);

export const ReceiptMissingRequiredField = {
  FINANCIAL_LAYOUT: 'FINANCIAL_LAYOUT',
  AMOUNT: 'AMOUNT',
  TRANSACTION_STATUS: 'TRANSACTION_STATUS',
  ORDER_OR_TX_REF: 'ORDER_OR_TX_REF',
} as const;
export type ReceiptMissingRequiredField =
  (typeof ReceiptMissingRequiredField)[keyof typeof ReceiptMissingRequiredField];
export const ReceiptMissingRequiredFieldSchema = z.enum([
  ReceiptMissingRequiredField.FINANCIAL_LAYOUT,
  ReceiptMissingRequiredField.AMOUNT,
  ReceiptMissingRequiredField.TRANSACTION_STATUS,
  ReceiptMissingRequiredField.ORDER_OR_TX_REF,
]);

export const ErpReceiptCrossCheckMatchStatus = {
  MATCHED: 'MATCHED',
  AMOUNT_MISMATCH: 'AMOUNT_MISMATCH',
  ORDER_NOT_FOUND: 'ORDER_NOT_FOUND',
  RECEIVER_MISMATCH: 'RECEIVER_MISMATCH',
  UNVERIFIED: 'UNVERIFIED',
  EXACT_MATCH: 'EXACT_MATCH',
  AMOUNT_DISCREPANCY: 'AMOUNT_DISCREPANCY',
  ALREADY_PAID_IN_ERP: 'ALREADY_PAID_IN_ERP',
  ORDER_NOT_FOUND_OR_MISSING: 'ORDER_NOT_FOUND_OR_MISSING',
  UNVERIFIED_ORDER_OWNERSHIP: 'UNVERIFIED_ORDER_OWNERSHIP',
  WRONG_RECEIVER: 'WRONG_RECEIVER',
  DUPLICATE_TX_REF: 'DUPLICATE_TX_REF',
  STALE_RECEIPT: 'STALE_RECEIPT',
  ERP_UNAVAILABLE: 'ERP_UNAVAILABLE',
  NOT_APPLICABLE: 'NOT_APPLICABLE',
} as const;
export type ErpReceiptCrossCheckMatchStatus =
  (typeof ErpReceiptCrossCheckMatchStatus)[keyof typeof ErpReceiptCrossCheckMatchStatus];
export const ErpReceiptCrossCheckMatchStatusSchema = z.enum([
  ErpReceiptCrossCheckMatchStatus.MATCHED,
  ErpReceiptCrossCheckMatchStatus.AMOUNT_MISMATCH,
  ErpReceiptCrossCheckMatchStatus.ORDER_NOT_FOUND,
  ErpReceiptCrossCheckMatchStatus.RECEIVER_MISMATCH,
  ErpReceiptCrossCheckMatchStatus.UNVERIFIED,
  ErpReceiptCrossCheckMatchStatus.EXACT_MATCH,
  ErpReceiptCrossCheckMatchStatus.AMOUNT_DISCREPANCY,
  ErpReceiptCrossCheckMatchStatus.ALREADY_PAID_IN_ERP,
  ErpReceiptCrossCheckMatchStatus.ORDER_NOT_FOUND_OR_MISSING,
  ErpReceiptCrossCheckMatchStatus.UNVERIFIED_ORDER_OWNERSHIP,
  ErpReceiptCrossCheckMatchStatus.WRONG_RECEIVER,
  ErpReceiptCrossCheckMatchStatus.DUPLICATE_TX_REF,
  ErpReceiptCrossCheckMatchStatus.STALE_RECEIPT,
  ErpReceiptCrossCheckMatchStatus.ERP_UNAVAILABLE,
  ErpReceiptCrossCheckMatchStatus.NOT_APPLICABLE,
]);

export const AbuseRestrictionLevel = {
  NONE: 'NONE',
  WARN: 'WARN',
  UPLOAD_COOLDOWN: 'UPLOAD_COOLDOWN',
  SESSION_LOCKED: 'SESSION_LOCKED',
} as const;
export type AbuseRestrictionLevel =
  (typeof AbuseRestrictionLevel)[keyof typeof AbuseRestrictionLevel];
export const AbuseRestrictionLevelSchema = z.enum([
  AbuseRestrictionLevel.NONE,
  AbuseRestrictionLevel.WARN,
  AbuseRestrictionLevel.UPLOAD_COOLDOWN,
  AbuseRestrictionLevel.SESSION_LOCKED,
]);

export const ReceiptVerificationOutcome = {
  VERIFIED_MATCH: 'VERIFIED_MATCH',
  ALREADY_PAID_AUTO_RESOLVED: 'ALREADY_PAID_AUTO_RESOLVED',
  AMOUNT_DISCREPANCY_REVIEW: 'AMOUNT_DISCREPANCY_REVIEW',
  MANUAL_VERIFY_NEEDED: 'MANUAL_VERIFY_NEEDED',
  FRAUD_OR_ABUSE_BLOCKED: 'FRAUD_OR_ABUSE_BLOCKED',
} as const;
export type ReceiptVerificationOutcome =
  (typeof ReceiptVerificationOutcome)[keyof typeof ReceiptVerificationOutcome];
export const ReceiptVerificationOutcomeSchema = z.enum([
  ReceiptVerificationOutcome.VERIFIED_MATCH,
  ReceiptVerificationOutcome.ALREADY_PAID_AUTO_RESOLVED,
  ReceiptVerificationOutcome.AMOUNT_DISCREPANCY_REVIEW,
  ReceiptVerificationOutcome.MANUAL_VERIFY_NEEDED,
  ReceiptVerificationOutcome.FRAUD_OR_ABUSE_BLOCKED,
]);

export const ChatPriorityTier = {
  URGENT: 'URGENT',
  HIGH: 'HIGH',
  MEDIUM: 'MEDIUM',
  LOW: 'LOW',
} as const;
export type ChatPriorityTier = (typeof ChatPriorityTier)[keyof typeof ChatPriorityTier];
export const ChatPriorityTierSchema = z.enum([
  ChatPriorityTier.URGENT,
  ChatPriorityTier.HIGH,
  ChatPriorityTier.MEDIUM,
  ChatPriorityTier.LOW,
]);

export const ChatErpVerificationStatus = {
  MATCHED_OK: 'MATCHED_OK',
  PAID_BUT_CANCELLED: 'PAID_BUT_CANCELLED',
  AMOUNT_MISMATCH: 'AMOUNT_MISMATCH',
  UNVERIFIED: 'UNVERIFIED',
} as const;
export type ChatErpVerificationStatus =
  (typeof ChatErpVerificationStatus)[keyof typeof ChatErpVerificationStatus];
export const ChatErpVerificationStatusSchema = z.enum([
  ChatErpVerificationStatus.MATCHED_OK,
  ChatErpVerificationStatus.PAID_BUT_CANCELLED,
  ChatErpVerificationStatus.AMOUNT_MISMATCH,
  ChatErpVerificationStatus.UNVERIFIED,
]);

export const ChatComplaintCategory = {
  PAID_BUT_CANCELLED: 'PAID_BUT_CANCELLED',
  PAYMENT_DISPUTE: 'PAYMENT_DISPUTE',
  DAMAGE_RMA: 'DAMAGE_RMA',
  SHIPPING_DELAY: 'SHIPPING_DELAY',
  SIZE_EXCHANGE: 'SIZE_EXCHANGE',
  GENERAL: 'GENERAL',
} as const;
export type ChatComplaintCategory =
  (typeof ChatComplaintCategory)[keyof typeof ChatComplaintCategory];
export const ChatComplaintCategorySchema = z.enum([
  ChatComplaintCategory.PAID_BUT_CANCELLED,
  ChatComplaintCategory.PAYMENT_DISPUTE,
  ChatComplaintCategory.DAMAGE_RMA,
  ChatComplaintCategory.SHIPPING_DELAY,
  ChatComplaintCategory.SIZE_EXCHANGE,
  ChatComplaintCategory.GENERAL,
]);

export const ChatCompensationActionType = {
  RESTORE_ORDER_AND_VOUCHER: 'RESTORE_ORDER_AND_VOUCHER',
  REFUND_LATE_PAYMENT_AND_VOUCHER: 'REFUND_LATE_PAYMENT_AND_VOUCHER',
  VOUCHER_ONLY: 'VOUCHER_ONLY',
  MANUAL_REVIEW: 'MANUAL_REVIEW',
} as const;
export type ChatCompensationActionType =
  (typeof ChatCompensationActionType)[keyof typeof ChatCompensationActionType];
export const ChatCompensationActionTypeSchema = z.enum([
  ChatCompensationActionType.RESTORE_ORDER_AND_VOUCHER,
  ChatCompensationActionType.REFUND_LATE_PAYMENT_AND_VOUCHER,
  ChatCompensationActionType.VOUCHER_ONLY,
  ChatCompensationActionType.MANUAL_REVIEW,
]);

export const ChatRiskLevel = {
  LOW: 'LOW',
  MEDIUM: 'MEDIUM',
  HIGH: 'HIGH',
} as const;
export type ChatRiskLevel = (typeof ChatRiskLevel)[keyof typeof ChatRiskLevel];
export const ChatRiskLevelSchema = z.enum([
  ChatRiskLevel.LOW,
  ChatRiskLevel.MEDIUM,
  ChatRiskLevel.HIGH,
]);

export const AdminChatbotSessionsSortBy = {
  PRIORITY_SLA_FIFO: 'priority_sla_fifo',
  NEWEST: 'newest',
  OLDEST: 'oldest',
} as const;
export type AdminChatbotSessionsSortBy =
  (typeof AdminChatbotSessionsSortBy)[keyof typeof AdminChatbotSessionsSortBy];
export const AdminChatbotSessionsSortBySchema = z.enum([
  AdminChatbotSessionsSortBy.PRIORITY_SLA_FIFO,
  AdminChatbotSessionsSortBy.NEWEST,
  AdminChatbotSessionsSortBy.OLDEST,
]);

export const AdminChatbotInboxTab = {
  NEEDS_ACTION: 'NEEDS_ACTION',
  MINE: 'MINE',
  WAITING_IMAGE: 'WAITING_IMAGE',
  COMPLETED: 'COMPLETED',
  ALL: 'ALL',
} as const;
export type AdminChatbotInboxTab =
  (typeof AdminChatbotInboxTab)[keyof typeof AdminChatbotInboxTab];
export const AdminChatbotInboxTabSchema = z.enum([
  AdminChatbotInboxTab.NEEDS_ACTION,
  AdminChatbotInboxTab.MINE,
  AdminChatbotInboxTab.WAITING_IMAGE,
  AdminChatbotInboxTab.COMPLETED,
  AdminChatbotInboxTab.ALL,
]);
export const ALL_ADMIN_CHATBOT_INBOX_TABS: readonly AdminChatbotInboxTab[] = [
  AdminChatbotInboxTab.NEEDS_ACTION,
  AdminChatbotInboxTab.MINE,
  AdminChatbotInboxTab.WAITING_IMAGE,
  AdminChatbotInboxTab.COMPLETED,
  AdminChatbotInboxTab.ALL,
] as const;

export const ChatResolvedByRole = {
  SUPER_ADMIN: 'SUPER_ADMIN',
  ORDER_STAFF: 'ORDER_STAFF',
  SYSTEM_AI: 'SYSTEM_AI',
} as const;
export type ChatResolvedByRole =
  (typeof ChatResolvedByRole)[keyof typeof ChatResolvedByRole];
export const ChatResolvedByRoleSchema = z.enum([
  ChatResolvedByRole.SUPER_ADMIN,
  ChatResolvedByRole.ORDER_STAFF,
  ChatResolvedByRole.SYSTEM_AI,
]);

export const AdminChatbotTabCountsSchema = z.object({
  needsActionCount: z.number().int().nonnegative().default(0),
  mineCount: z.number().int().nonnegative().default(0),
  waitingImageCount: z.number().int().nonnegative().default(0),
  completedCount: z.number().int().nonnegative().default(0),
  totalUnreadMessages: z.number().int().nonnegative().default(0),
});
export type AdminChatbotTabCounts = z.infer<typeof AdminChatbotTabCountsSchema>;
export type AdminChatbotTabCountsDto = AdminChatbotTabCounts;
export type AdminChatbotTabCountsDTO = AdminChatbotTabCounts;

export const ReceiptOcrMode = {
  SKIPPED: 'SKIPPED',
  RAPIDOCR_ONNX_CPU: 'RAPIDOCR_ONNX_CPU',
  FALLBACK_OFFLINE: 'FALLBACK_OFFLINE',
} as const;
export type ReceiptOcrMode = (typeof ReceiptOcrMode)[keyof typeof ReceiptOcrMode];
export const ReceiptOcrModeSchema = z.enum([
  ReceiptOcrMode.SKIPPED,
  ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
  ReceiptOcrMode.FALLBACK_OFFLINE,
]);

export const ChatSessionDekStatus = {
  ACTIVE: 'ACTIVE',
  SHREDDED: 'SHREDDED',
  LEGACY: 'LEGACY',
} as const;
export type ChatSessionDekStatus =
  (typeof ChatSessionDekStatus)[keyof typeof ChatSessionDekStatus];
export const ChatSessionDekStatusSchema = z.enum([
  ChatSessionDekStatus.ACTIVE,
  ChatSessionDekStatus.SHREDDED,
  ChatSessionDekStatus.LEGACY,
]);

export const ChatIntegrityChainReason = {
  VALID: 'VALID',
  HASH_MISMATCH: 'HASH_MISMATCH',
  CHAIN_LINK_BROKEN: 'CHAIN_LINK_BROKEN',
  DECRYPTION_AUTH_FAILED: 'DECRYPTION_AUTH_FAILED',
  CRYPTO_SHREDDED: 'CRYPTO_SHREDDED',
} as const;
export type ChatIntegrityChainReason =
  (typeof ChatIntegrityChainReason)[keyof typeof ChatIntegrityChainReason];
export const ChatIntegrityChainReasonSchema = z.enum([
  ChatIntegrityChainReason.VALID,
  ChatIntegrityChainReason.HASH_MISMATCH,
  ChatIntegrityChainReason.CHAIN_LINK_BROKEN,
  ChatIntegrityChainReason.DECRYPTION_AUTH_FAILED,
  ChatIntegrityChainReason.CRYPTO_SHREDDED,
]);
export const ALL_CHAT_INTEGRITY_CHAIN_REASONS: readonly ChatIntegrityChainReason[] = [
  ChatIntegrityChainReason.VALID,
  ChatIntegrityChainReason.HASH_MISMATCH,
  ChatIntegrityChainReason.CHAIN_LINK_BROKEN,
  ChatIntegrityChainReason.DECRYPTION_AUTH_FAILED,
  ChatIntegrityChainReason.CRYPTO_SHREDDED,
] as const;

export const ChatAgentPresenceStatus = {
  ONLINE: 'ONLINE',
  AWAY: 'AWAY',
  OFFLINE: 'OFFLINE',
} as const;
export type ChatAgentPresenceStatus =
  (typeof ChatAgentPresenceStatus)[keyof typeof ChatAgentPresenceStatus];
export const ChatAgentPresenceStatusSchema = z.enum([
  ChatAgentPresenceStatus.ONLINE,
  ChatAgentPresenceStatus.AWAY,
  ChatAgentPresenceStatus.OFFLINE,
]);

export const ChatAgentChannelScope = {
  STOREFRONT_ONLY: 'STOREFRONT_ONLY',
  ALL_CHANNELS: 'ALL_CHANNELS',
} as const;
export type ChatAgentChannelScope =
  (typeof ChatAgentChannelScope)[keyof typeof ChatAgentChannelScope];
export const ChatAgentChannelScopeSchema = z.enum([
  ChatAgentChannelScope.STOREFRONT_ONLY,
  ChatAgentChannelScope.ALL_CHANNELS,
]);

export const ClaimNextPrioritySessionReason = {
  CLAIMED: 'CLAIMED',
  QUEUE_EMPTY: 'QUEUE_EMPTY',
  WIP_CAP_REACHED: 'WIP_CAP_REACHED',
} as const;
export type ClaimNextPrioritySessionReason =
  (typeof ClaimNextPrioritySessionReason)[keyof typeof ClaimNextPrioritySessionReason];
export const ClaimNextPrioritySessionReasonSchema = z.enum([
  ClaimNextPrioritySessionReason.CLAIMED,
  ClaimNextPrioritySessionReason.QUEUE_EMPTY,
  ClaimNextPrioritySessionReason.WIP_CAP_REACHED,
]);

export const DEFAULT_AGENT_WIP_CAP = 5;
export const MAX_AGENT_WIP_CAP = 20;
export const DEFAULT_MAX_RECEIPT_CLARIFICATION_TURNS = 3;

export const ReceiptOcrExtractedSchema = z.object({
  detectedAmountVnd: z.number().int().nonnegative().nullable(),
  detectedOrderCode: z.string().nullable(),
  detectedBankName: z.string().nullable(),
  detectedTxRef: z.string().nullable(),
  maskedAccountHints: z.array(z.string()).default([]),
});
export type ReceiptOcrExtracted = z.infer<typeof ReceiptOcrExtractedSchema>;

export const ReceiptSemanticExtractionSchema = z.object({
  isFinancialReceipt: z.boolean(),
  documentClass: ReceiptDocumentClassSchema,
  receiptConfidence: z.number().min(0).max(1),
  semanticSignals: z.array(z.string()).default([]),
  extractedAmountVnd: z.number().int().nonnegative().nullable().default(null),
  amountRawText: z.string().max(64).nullable().default(null),
  currency: z.enum(['VND', 'UNKNOWN']).default('VND'),
  extractedOrderCode: z.string().max(64).nullable().default(null),
  transactionRef: z.string().max(64).nullable().default(null),
  bankOrWalletName: z.string().max(64).nullable().default(null),
  receiverNameHint: z.string().max(120).nullable().default(null),
  receiverAccountLast4: z.string().regex(/^\d{4}$/).nullable().default(null),
  transactionTimestampText: z.string().max(64).nullable().default(null),
  missingRequiredFields: z.array(ReceiptMissingRequiredFieldSchema).default([]),
});
export type ReceiptSemanticExtraction = z.infer<typeof ReceiptSemanticExtractionSchema>;
export type ExtractedReceiptFields = ReceiptSemanticExtraction;

export const ErpReceiptCrossCheckSchema = z.object({
  matchedOrderCode: z.string().max(64).nullable().default(null),
  expectedOrderTotalVnd: z.number().int().nonnegative().nullable().default(null), // ONLY set when order ownership verified!
  extractedAmountVnd: z.number().int().nonnegative().nullable().optional().default(null),
  amountDeltaVnd: z.number().int().nullable().default(null),
  orderStatus: z.string().max(64).nullable().optional().default(null),
  receiverVerified: z.boolean().nullable().optional().default(null),
  matchStatus: ErpReceiptCrossCheckMatchStatusSchema,
  reasonCode: z.string().max(96).nullable().optional().default(null),
  checkedAt: z.string().min(1),
});
export type ErpReceiptCrossCheck = z.infer<typeof ErpReceiptCrossCheckSchema>;

export const AbuseStrikeSnapshotSchema = z.object({
  strikeCount: z.number().int().nonnegative().default(0),
  restrictionLevel: AbuseRestrictionLevelSchema.default(AbuseRestrictionLevel.NONE),
  cooldownUntil: z.string().nullable().default(null),
  reasonCode: z.string().max(96).nullable().optional().default(null),
  remainingUploadsBeforeCooldown: z.number().int().nonnegative().nullable().optional().default(null),
});
export type AbuseStrikeSnapshot = z.infer<typeof AbuseStrikeSnapshotSchema>;

export const ReceiptVerificationSummarySchema = z.object({
  outcome: ReceiptVerificationOutcomeSchema.nullable().default(null),
  latestVerdict: ReceiptForensicsVerdictSchema.nullable().default(null),
  matchStatus: ErpReceiptCrossCheckMatchStatusSchema.nullable().default(null),
  extractedAmountVnd: z.number().int().nonnegative().nullable().default(null),
  expectedOrderTotalVnd: z.number().int().nonnegative().nullable().default(null),
  amountDeltaVnd: z.number().int().nullable().default(null),
  matchedOrderCode: z.string().max(64).nullable().default(null),
  bankOrWalletName: z.string().max(64).nullable().default(null),
  receiverAccountLast4: z.string().regex(/^\d{4}$/).nullable().default(null),
  transactionRef: z.string().max(64).nullable().default(null),
  clarificationTurnsUsed: z.number().int().nonnegative().default(0),
  maxClarificationTurns: z
    .number()
    .int()
    .positive()
    .default(DEFAULT_MAX_RECEIPT_CLARIFICATION_TURNS),
  abuseRestrictionLevel: AbuseRestrictionLevelSchema.default(AbuseRestrictionLevel.NONE),
  cooldownUntil: z.string().nullable().default(null),
  summaryTextVi: z.string().max(500).nullable().optional().default(null),
  customerExplanation: z.string().max(500).nullable().optional().default(null),
});
export type ReceiptVerificationSummary = z.infer<typeof ReceiptVerificationSummarySchema>;
export type ReceiptVerificationSummaryDto = ReceiptVerificationSummary;
export type ReceiptVerificationSummaryDTO = ReceiptVerificationSummary;

/**
 * Public-safe verified order line item returned after ERP purchase-proof verification.
 * Intentionally omits ALL cost-price / WAC / COGS fields (Layer 5 Zero-Trust).
 */
export const VerifiedOrderProofItemSchema = z.object({
  orderItemId: z.string().min(1),
  productId: z.string().min(1).nullable().optional(),
  productName: z.string().min(1),
  productSlug: z.string().max(256).nullable().optional(),
  imageUrl: z.string().max(2048).nullable().optional(),
  skuCode: z.string().min(1).nullable().optional(),
  variantLabel: z.string().nullable().optional(),
  size: z.string().nullable().optional(),
  color: z.string().nullable().optional(),
  qty: z.number().int().nonnegative(),
  cancelledQty: z.number().int().nonnegative().default(0),
  existingRmaQty: z.number().int().nonnegative().default(0),
  remainingReturnableQty: z.number().int().nonnegative(),
  isReturnable: z.boolean(),
  unitPriceVnd: z.number().nonnegative(),
});
export type VerifiedOrderProofItem = z.infer<typeof VerifiedOrderProofItemSchema>;

const BaseOrderReturnPolicyEvaluationSchema = z.object({
  windowDays: z.number().int().positive(),
  daysSinceDelivery: z.number().int().nonnegative().nullable(),
  remainingReturnDays: z.number().int().nullable().optional().default(null),
  hasFlashSaleOrRestrictedItem: z.boolean().optional().default(false),
  eligible: z.boolean(),
  reasonCode: OrderReturnEligibilityReasonSchema,
  eligibleItemCount: z.number().int().nonnegative(),
  totalRemainingReturnableQty: z.number().int().nonnegative(),
  summaryVi: z.string(),
});
export type OrderReturnPolicyEvaluation = Omit<
  z.output<typeof BaseOrderReturnPolicyEvaluationSchema>,
  'remainingReturnDays' | 'hasFlashSaleOrRestrictedItem'
> & {
  remainingReturnDays?: number | null;
  hasFlashSaleOrRestrictedItem?: boolean;
};
export const OrderReturnPolicyEvaluationSchema: z.ZodType<
  OrderReturnPolicyEvaluation,
  z.ZodTypeDef,
  z.input<typeof BaseOrderReturnPolicyEvaluationSchema>
> = BaseOrderReturnPolicyEvaluationSchema;

const BaseVerifiedOrderProofContextSchema = z.object({
  matched: z.boolean(),
  matchedBy: VerifiedOrderProofMatchedBySchema.nullable(),
  matchedReference: z.string().nullable(),
  orderCode: z.string().nullable(),
  receiptNumber: z.string().max(64).nullable().optional().default(null),
  einvoiceNumber: z.string().max(64).nullable().optional().default(null),
  orderStatus: z.string().nullable(),
  paymentStatus: z.string().nullable(),
  grandTotalVnd: z.number().nonnegative().nullable(),
  extractedAmountVnd: z.number().int().nonnegative().nullable().optional().default(null),
  amountMatched: z.boolean().nullable().optional().default(null),
  amountDiffVnd: z.number().int().nullable().optional().default(null),
  paidAt: z.string().nullable(),
  deliveredAt: z.string().nullable(),
  loyaltyTier: z.string().nullable(),
  returnPolicy: OrderReturnPolicyEvaluationSchema,
  items: z.array(VerifiedOrderProofItemSchema).default([]),
  appliedRuleIds: z.array(z.string().max(96)).optional().default([]),
  checkedAt: z.string(),
});
export type VerifiedOrderProofContext = Omit<
  z.output<typeof BaseVerifiedOrderProofContextSchema>,
  | 'receiptNumber'
  | 'einvoiceNumber'
  | 'extractedAmountVnd'
  | 'amountMatched'
  | 'amountDiffVnd'
  | 'appliedRuleIds'
> & {
  receiptNumber?: string | null;
  einvoiceNumber?: string | null;
  extractedAmountVnd?: number | null;
  amountMatched?: boolean | null;
  amountDiffVnd?: number | null;
  appliedRuleIds?: string[];
};
export const VerifiedOrderProofContextSchema: z.ZodType<
  VerifiedOrderProofContext,
  z.ZodTypeDef,
  z.input<typeof BaseVerifiedOrderProofContextSchema>
> = BaseVerifiedOrderProofContextSchema;
export type VerifiedOrderProofContextDto = VerifiedOrderProofContext;
export type VerifiedOrderProofContextDTO = VerifiedOrderProofContext;

export const VerifyOrderProofRequestSchema = z
  .object({
    sessionId: z.string().trim().min(1).max(128).optional(),
    guestSessionId: z.string().trim().min(1).max(128).optional(),
    attachmentId: z.string().trim().min(1).max(128).optional(),
    orderCode: z.string().trim().min(1).max(64).optional(),
    externalOrderSn: z.string().trim().min(1).max(96).optional(),
    receiptNumber: z.string().trim().min(1).max(64).optional(),
    einvoiceNumber: z.string().trim().min(1).max(64).optional(),
    receiptVerifyToken: z.string().trim().min(8).max(180).optional(),
    verificationShortCode: z.string().trim().min(10).max(64).optional(),
    referenceText: z.string().trim().min(1).max(4000).optional(),
    qrPayloads: z.array(z.string().max(1024)).max(10).optional(),
    extractedAmountVnd: z.number().int().nonnegative().nullable().optional(),
    extractedReferences: ExtractedPurchaseReferencesSchema.optional(),
  })
  .refine(
    (v) =>
      Boolean(
        v.attachmentId ||
          v.orderCode ||
          v.externalOrderSn ||
          v.receiptNumber ||
          v.einvoiceNumber ||
          v.receiptVerifyToken ||
          v.verificationShortCode ||
          v.referenceText ||
          (v.qrPayloads && v.qrPayloads.length > 0) ||
          v.extractedReferences,
      ),
    {
      message:
        'At least one purchase reference (orderCode, externalOrderSn, receiptNumber, einvoiceNumber, receiptVerifyToken, verificationShortCode, referenceText, qrPayloads, attachmentId, or extractedReferences) is required',
    },
  );
export type VerifyOrderProofRequest = z.infer<typeof VerifyOrderProofRequestSchema>;
export type VerifyOrderProofRequestDto = VerifyOrderProofRequest;
export type VerifyOrderProofRequestDTO = VerifyOrderProofRequest;

export const VerifyOrderProofResponseSchema = z.object({
  verified: z.boolean(),
  extractedReferences: ExtractedPurchaseReferencesSchema,
  verifiedOrderContext: VerifiedOrderProofContextSchema,
  sessionId: z.string().nullable().optional(),
  attachmentId: z.string().nullable().optional(),
  messageVi: z.string().optional(),
});
export type VerifyOrderProofResponse = z.infer<typeof VerifyOrderProofResponseSchema>;
export type VerifyOrderProofResponseDto = VerifyOrderProofResponse;
export type VerifyOrderProofResponseDTO = VerifyOrderProofResponse;

export const SmartHandoverDecisionSchema = z.object({
  shouldEscalate: z.boolean(),
  trigger: SmartHandoverTriggerSchema,
  reason: z.string().nullable().default(null),
  customerCanResumeAi: z.boolean().default(false),
  handoverLockedOneWay: z.boolean().default(false),
  priorityTier: ChatPriorityTierSchema.nullable().optional(),
  matchedOrderCode: z.string().nullable().optional(),
  evaluatedAt: z.string().optional(),
});
export type SmartHandoverDecision = z.infer<typeof SmartHandoverDecisionSchema>;
export type SmartHandoverDecisionDto = SmartHandoverDecision;
export type SmartHandoverDecisionDTO = SmartHandoverDecision;

/**
 * Public-safe customer order snapshot item for DB-First Customer Order Legitimacy Engine.
 * Intentionally omits ALL cost-price / WAC / COGS fields (Layer 5 Zero-Trust).
 */
export const CustomerOrderSnapshotItemSchema = z.object({
  orderCode: z.string().trim().min(1).max(64),
  orderStatus: z.string().trim().min(1).max(64),
  paymentStatus: z.string().trim().max(64).nullable().optional(),
  grandTotalVnd: z.number().nonnegative().nullable().optional(),
  paidAt: z.string().nullable().optional(),
  deliveredAt: z.string().nullable().optional(),
  returnEligible: z.boolean(),
  returnReasonCode: OrderReturnEligibilityReasonSchema,
  windowDays: z.number().int().positive(),
  daysSinceDelivery: z.number().int().nonnegative().nullable(),
  itemCount: z.number().int().nonnegative(),
  primaryItemName: z.string().trim().max(180).nullable().optional(),
  orderChannel: z.string().trim().max(64).nullable().optional(),
  externalOrderSn: z.string().trim().max(96).nullable().optional(),
});
export type CustomerOrderSnapshotItem = z.infer<typeof CustomerOrderSnapshotItemSchema>;
export type CustomerOrderSnapshotItemDto = CustomerOrderSnapshotItem;
export type CustomerOrderSnapshotItemDTO = CustomerOrderSnapshotItem;

export const CustomerOrderProfileSchema = z.object({
  identityState: CustomerOrderProfileIdentityStateSchema,
  totalOrders: z.number().int().nonnegative(),
  paidOrdersCount: z.number().int().nonnegative().default(0),
  deliveredOrdersCount: z.number().int().nonnegative().default(0),
  returnEligibleOrdersCount: z.number().int().nonnegative().default(0),
  pendingPaymentOrdersCount: z.number().int().nonnegative().default(0),
  cancelledOrdersCount: z.number().int().nonnegative().default(0),
  recentOrders: z.array(CustomerOrderSnapshotItemSchema).max(10).default([]),
  legitimacyVerdict: CustomerLegitimacyVerdictSchema,
  legitimacyReasonCode: z.string().trim().min(1).max(120),
  recommendedAction: CustomerOrderProfileRecommendedActionSchema,
  checkedAt: z.string(),
});
export type CustomerOrderProfile = z.infer<typeof CustomerOrderProfileSchema>;
export type CustomerOrderProfileDto = CustomerOrderProfile;
export type CustomerOrderProfileDTO = CustomerOrderProfile;

// Internal BFF -> MCP contract (MUST NOT be added to SendChatSessionMessageSchema to preserve Zero-Trust)
export const FollowUpReceiptReconciliationSchema = z.object({
  attachmentId: z.string().min(1),
  finalVerdict: ReceiptForensicsVerdictSchema,
  erpReceiptCrossCheck: ErpReceiptCrossCheckSchema,
  abuseStrikeSnapshot: AbuseStrikeSnapshotSchema.optional().nullable(),
  suppressAdminEscalation: z.boolean().optional(),
  closeSessionAsAbuse: z.boolean().optional(),
  extractedOrderCode: z.string().max(64).nullable().optional(),
  imageCategory: ChatImageProofCategorySchema.optional(),
  extractedReferences: ExtractedPurchaseReferencesSchema.optional(),
  verifiedOrderContext: VerifiedOrderProofContextSchema.nullable().optional(),
});
export type FollowUpReceiptReconciliation = z.infer<typeof FollowUpReceiptReconciliationSchema>;
export type FollowUpReceiptReconciliationDto = FollowUpReceiptReconciliation;
export type FollowUpReceiptReconciliationDTO = FollowUpReceiptReconciliation;

const BaseChatReceiptAttachmentSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  messageId: z.string().nullable(),
  attachmentType: ChatAttachmentTypeSchema,
  orderCode: z.string().nullable(),
  mimeType: z.string(),
  byteSize: z.number().int().nonnegative(),
  imageUrl: z.string(),
  redactedUrl: z.string().max(2048).nullable().optional(),
  originalPrivateObjectKey: z.string().max(255).nullable().optional().default(null),
  originalPrivateBucket: z.string().max(64).nullable().optional().default(null),
  originalImageUrl: z.string().max(512).nullable().optional().default(null),
  hasOriginalProof: z.boolean().optional(),
  hasOriginalForSuperAdmin: z.boolean().optional(),
  viewLevel: ChatProofViewLevelSchema.optional(),
  isRedactedForViewer: z.boolean().optional(),
  redactedFields: z.array(z.string()).optional().default([]),
  isIncompleteOrCropped: z.boolean().optional().default(false),
  ocrAmountVnd: z.number().int().nonnegative().nullable().optional().default(null),
  extractedOrderRefs: z.array(z.string()).optional().default([]),
  matchedOrderCode: z.string().max(64).nullable().optional().default(null),
  reconciliationDiffVnd: z.number().int().nullable().optional().default(null),
  badgeLabelVi: z.string().max(180).nullable().optional().default(null),
  phashHex: z.string(),
  phashLshBands: z.array(z.string().max(16)).optional(),
  duplicateOfAttachmentId: z.string().nullable(),
  duplicateOfOrderCode: z.string().nullable().optional(),
  phashHammingDistance: z.number().int().nonnegative().nullable(),
  exifSuspicious: z.boolean(),
  exifFlags: z.array(z.string()).default([]),
  ocrMode: ReceiptOcrModeSchema,
  ocrExtracted: ReceiptOcrExtractedSchema,
  redactedBoxCount: z.number().int().nonnegative().default(0),
  expectedAmountVnd: z.number().int().nonnegative().nullable(),
  amountDiscrepancyVnd: z.number().int().nullable(),
  forensicsVerdict: ReceiptForensicsVerdictSchema,
  qualityIssue: z.enum(['BLURRY', 'TOO_DARK', 'BLANK']).nullable().optional(),
  qualityScore: z.number().nonnegative().nullable().optional(),
  receiptExtraction: ReceiptSemanticExtractionSchema.optional().nullable(),
  erpReceiptCrossCheck: ErpReceiptCrossCheckSchema.optional().nullable(),
  imageCategory: ChatImageProofCategorySchema.optional(),
  piiRedacted: z.boolean().optional(),
  redactedRegions: z.array(z.string()).optional(),
  detectedRotationDeg: z.number().int().optional(),
  detectedQrPayloads: z.array(z.string()).optional(),
  extractedReferences: ExtractedPurchaseReferencesSchema.optional(),
  verifiedOrderContext: VerifiedOrderProofContextSchema.nullable().optional(),
  damageProofForensics: DamageProofForensicsReportSchema.nullable().optional(),
  createdAt: z.string(),
});
export type ChatReceiptAttachment = Omit<
  z.output<typeof BaseChatReceiptAttachmentSchema>,
  | 'originalPrivateObjectKey'
  | 'originalPrivateBucket'
  | 'originalImageUrl'
  | 'redactedFields'
  | 'isIncompleteOrCropped'
  | 'ocrAmountVnd'
  | 'extractedOrderRefs'
  | 'matchedOrderCode'
  | 'reconciliationDiffVnd'
  | 'badgeLabelVi'
> & {
  originalPrivateObjectKey?: string | null;
  originalPrivateBucket?: string | null;
  originalImageUrl?: string | null;
  redactedFields?: string[];
  isIncompleteOrCropped?: boolean;
  ocrAmountVnd?: number | null;
  extractedOrderRefs?: string[];
  matchedOrderCode?: string | null;
  reconciliationDiffVnd?: number | null;
  badgeLabelVi?: string | null;
};
export const ChatReceiptAttachmentSchema: z.ZodType<
  ChatReceiptAttachment,
  z.ZodTypeDef,
  z.input<typeof BaseChatReceiptAttachmentSchema>
> = BaseChatReceiptAttachmentSchema;
export const ChatReceiptAttachmentDtoSchema = ChatReceiptAttachmentSchema;
export type ChatReceiptAttachmentDto = ChatReceiptAttachment;
export type ChatReceiptAttachmentDTO = ChatReceiptAttachment;

export const DualTierChatProofBlurBoxSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
});
export type DualTierChatProofBlurBox = z.infer<typeof DualTierChatProofBlurBoxSchema>;

export const DualTierChatProofStoreRequestSchema = z.object({
  imageBase64: z.string().min(1).optional(),
  fileName: z.string().trim().max(255).optional(),
  mimeType: z.string().trim().max(120).optional(),
  sessionId: z.string().trim().max(128).nullable().optional(),
  messageId: z.string().trim().max(128).nullable().optional(),
  orderCode: z.string().trim().max(64).nullable().optional(),
  ocrText: z.string().max(20000).nullable().optional(),
  imageCategoryHint: ChatImageProofCategorySchema.nullable().optional(),
  blurRegions: z.array(DualTierChatProofBlurBoxSchema).optional(),
  blurSigma: z.number().positive().optional(),
});
export type DualTierChatProofStoreRequest = z.infer<typeof DualTierChatProofStoreRequestSchema>;
export type DualTierChatProofStoreRequestDto = DualTierChatProofStoreRequest;
export type DualTierChatProofStoreRequestDTO = DualTierChatProofStoreRequest;

export const DualTierChatProofStoreResponseSchema = z.object({
  imageCategory: ChatImageProofCategorySchema,
  piiRedacted: z.boolean(),
  exifStripped: z.boolean(),
  detectedRotationDeg: z.number().int(),
  redactedBucket: z.string().min(1),
  redactedObjectKey: z.string().min(1),
  redactedUrl: z.string().max(2048).nullable().optional(),
  originalPrivateBucket: z.string().min(1).nullable(),
  originalPrivateObjectKey: z.string().min(1).nullable(),
  viewLevel: ChatProofViewLevelSchema,
  redactedRegions: z.array(z.string()).default([]),
  detectedQrPayloads: z.array(z.string()).default([]),
  receiptVerifyTokens: z.array(z.string()).default([]),
  extractedOrderCodes: z.array(z.string()).default([]),
  extractedReceiptNumbers: z.array(z.string()).default([]),
  width: z.number().int().nonnegative(),
  height: z.number().int().nonnegative(),
  byteSize: z.number().int().nonnegative(),
  mimeType: z.string().min(1),
});
export type DualTierChatProofStoreResponse = z.infer<typeof DualTierChatProofStoreResponseSchema>;
export type DualTierChatProofStoreResponseDto = DualTierChatProofStoreResponse;
export type DualTierChatProofStoreResponseDTO = DualTierChatProofStoreResponse;

export const ChatRecommendedResolutionSchema = z.object({
  actionType: ChatCompensationActionTypeSchema,
  label: z.string(),
  reason: z.string(),
  orderCode: z.string().nullable().optional(),
  voucherAmountVnd: z.number().int().min(0).optional(),
  minOrderVnd: z.number().int().min(0).optional(),
  requiresStepUpMfa: z.boolean().optional(),
});
export type ChatRecommendedResolution = z.infer<typeof ChatRecommendedResolutionSchema>;

export const ChatCompensationResultSchema = z.object({
  actionType: ChatCompensationActionTypeSchema,
  orderCode: z.string().nullable().optional(),
  orderActionSummary: z.string().nullable().optional(),
  voucherCode: z.string().nullable().optional(),
  voucherAmountVnd: z.number().int().min(0).default(0),
  minOrderVnd: z.number().int().min(0).default(0),
  voucherExpiresAt: z.string().nullable().optional(),
  executedBy: z.string(),
  executedAt: z.string(),
  idempotencyKey: z.string().optional(),
});
export type ChatCompensationResult = z.infer<typeof ChatCompensationResultSchema>;

export const ChatSilentErpContextSchema = z
  .object({
    orderCode: z.string().trim().min(1).max(64).optional(),
    orderStatus: z.string().trim().min(1).max(64).nullable().optional(),
    paymentMethod: z.string().trim().min(1).max(64).nullable().optional(),
    paymentStatus: z.string().trim().min(1).max(64).nullable().optional(),
    orderTotalVnd: z.number().int().nonnegative().nullable().optional(),
    paidAmountVnd: z.number().int().nonnegative().nullable().optional(),
    discrepancyVnd: z.number().int().nullable().optional(),
    isLatePaymentNeedsRefund: z.boolean().optional(),
    sepaySyncedNow: z.boolean().optional(),
    erpVerificationStatus: ChatErpVerificationStatusSchema.optional(),
    verifiedBy: z.enum(['AUTHENTICATED_USER', 'GUEST_OTP_TOKEN', 'INTERNAL_BFF']).optional(),
  })
  .passthrough();
export type ChatSilentErpContext = z.infer<typeof ChatSilentErpContextSchema>;

export const ChatHandoverSuggestedPolicySchema = z.object({
  docId: z.string(),
  title: z.string(),
  excerpt: z.string(),
  score: z.number(),
});
export type ChatHandoverSuggestedPolicy = z.infer<typeof ChatHandoverSuggestedPolicySchema>;

export const ChatHandoverSummaryCardSchema = z.object({
  orderCode: z.string().nullable(),
  orderStatus: z.string().nullable(),
  paymentStatus: z.string().nullable(),
  issueCategory: z.string(),
  riskLevel: ChatRiskLevelSchema,
  keyFacts: z.array(z.string()).default([]),
  forensicsAlerts: z.array(z.string()).default([]),
  suggestedPolicies: z.array(ChatHandoverSuggestedPolicySchema).default([]),
  draftAgentReply: z.string(),
  erpVerificationStatus: ChatErpVerificationStatusSchema.nullable().optional(),
  piiProtected: z.boolean().optional(),
  recommendedResolution: ChatRecommendedResolutionSchema.nullable().optional(),
  orderTotalVnd: z.number().int().nonnegative().nullable().optional(),
  receiptVerificationSummary: ReceiptVerificationSummarySchema.nullable().optional(),
  verifiedOrderContext: VerifiedOrderProofContextSchema.nullable().optional(),
  customerOrderProfile: CustomerOrderProfileSchema.nullable().optional(),
  legitimacyVerdict: CustomerLegitimacyVerdictSchema.nullable().optional(),
  sizeExchangeContext: SizeExchangeSessionContextSchema.nullable().optional(),
  generatedAt: z.string(),
});
export type ChatHandoverSummaryCard = z.infer<typeof ChatHandoverSummaryCardSchema>;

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

const BaseChatSessionDtoSchema = z.object({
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
  handoverLockedOneWay: z.boolean().optional(),
  handoverLockReason: z.string().nullable().optional(),
  handoverSummary: ChatHandoverSummaryCardSchema.nullable().optional(),
  dekStatus: ChatSessionDekStatusSchema.optional(),
  dekShreddedAt: z.string().nullable().optional(),
  encryptionVersion: z.number().int().nonnegative().optional(),
  cryptoShreddedAt: z.string().nullable().optional(),
  storageEncrypted: z.boolean().optional(),
  priorityTier: ChatPriorityTierSchema.nullable().optional(),
  priorityScore: z.number().nonnegative().nullable().optional(),
  slaDueAt: z.string().nullable().optional(),
  escalatedAt: z.string().nullable().optional(),
  firstAgentReplyAt: z.string().nullable().optional(),
  slaBreached: z.boolean().optional(),
  consecutiveUnresolvedTurns: z.number().int().nonnegative().optional(),
  orderTotalVnd: z.number().int().nonnegative().nullable().optional(),
  complaintCategory: ChatComplaintCategorySchema.nullable().optional(),
  compensationResult: ChatCompensationResultSchema.nullable().optional(),
  evidenceRequestedAt: z.string().nullable().optional(),
  evidenceReminderSentAt: z.string().nullable().optional(),
  slaWarningSentAt: z.string().nullable().optional(),
  slaWarningActive: z.boolean().optional(),
  autoAssignedByRoundRobin: z.boolean().optional(),
  dispatchMode: ChatSessionDispatchModeSchema.nullable().optional(),
  autoAssignedAt: z.string().nullable().optional(),
  slaReassignCount: z.number().int().nonnegative().optional(),
  abuseStrikeSnapshot: AbuseStrikeSnapshotSchema.optional().nullable(),
  erpReceiptCrossCheck: ErpReceiptCrossCheckSchema.optional().nullable(),
  evidenceClarificationTurns: z.number().int().nonnegative().optional(),
  receiptVerificationOutcome: ReceiptVerificationOutcomeSchema.nullable().optional(),
  abuseRestrictionLevel: AbuseRestrictionLevelSchema.optional(),
  abuseCooldownUntil: z.string().nullable().optional(),
  receiptVerificationSummary: ReceiptVerificationSummarySchema.nullable().optional(),
  verifiedOrderContext: VerifiedOrderProofContextSchema.nullable().optional(),
  customerOrderProfile: CustomerOrderProfileSchema.nullable().optional(),
  legitimacyVerdict: CustomerLegitimacyVerdictSchema.nullable().optional(),
  sizeExchangeContext: SizeExchangeSessionContextSchema.nullable().optional(),
  handoverIntentTrigger: SmartHandoverTriggerSchema.nullable().optional(),
  customerCanResumeAi: z.boolean().optional(),
  unreadStaffCount: z.number().int().nonnegative().default(0),
  awaitingStaffReply: z.boolean().default(false),
  lastCustomerMessageAt: z.string().nullable().optional(),
  lastStaffReadAt: z.string().nullable().optional(),
  resolvedAt: z.string().nullable().optional(),
  closedAt: z.string().nullable().optional(),
  resolvedByUserId: z.string().nullable().optional(),
  resolvedByRole: ChatResolvedByRoleSchema.nullable().optional(),
  hasPendingManualReconciliation: z.boolean().default(false),
  sourcePlatform: OmnichannelPlatformSchema.default(OmnichannelPlatform.WEB_STOREFRONT),
  externalThreadId: z.string().nullable().optional(),
  externalOrderSn: z.string().nullable().optional(),
  replyWindowExpiresAt: z.string().nullable().optional(),
  frustrationScore: z.number().min(0).max(100).nullable().optional(),
  frustrationLevel: FrustrationLevelSchema.nullable().optional(),
  fraudClusterRisk: FraudClusterRiskLevelSchema.nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ChatSessionDTO = Omit<
  z.output<typeof BaseChatSessionDtoSchema>,
  | 'unreadStaffCount'
  | 'awaitingStaffReply'
  | 'hasPendingManualReconciliation'
  | 'sourcePlatform'
  | 'frustrationLevel'
  | 'fraudClusterRisk'
> & {
  unreadStaffCount?: number;
  awaitingStaffReply?: boolean;
  hasPendingManualReconciliation?: boolean;
  sourcePlatform?: OmnichannelPlatform;
  frustrationLevel?: FrustrationLevel | null;
  fraudClusterRisk?: FraudClusterRiskLevel | null;
};
export const ChatSessionDtoSchema: z.ZodType<
  ChatSessionDTO,
  z.ZodTypeDef,
  z.input<typeof BaseChatSessionDtoSchema>
> = BaseChatSessionDtoSchema;
export const ChatSessionSummarySchema = ChatSessionDtoSchema;
export type ChatSessionDto = ChatSessionDTO;
export type ChatSessionSummary = ChatSessionDTO;

export const MarkChatSessionReadResponseSchema = z.object({
  session: ChatSessionDtoSchema,
  tabCounts: AdminChatbotTabCountsSchema,
});
export type MarkChatSessionReadResponse = z.infer<typeof MarkChatSessionReadResponseSchema>;
export type MarkChatSessionReadResponseDto = MarkChatSessionReadResponse;
export type MarkChatSessionReadResponseDTO = MarkChatSessionReadResponse;

export const ResolveChatSessionRequestSchema = z.object({
  reason: z.string().trim().max(500).optional(),
});
export type ResolveChatSessionRequest = z.infer<typeof ResolveChatSessionRequestSchema>;
export type ResolveChatSessionRequestDto = ResolveChatSessionRequest;
export type ResolveChatSessionRequestDTO = ResolveChatSessionRequest;

export const ResolveChatSessionResponseSchema = z.object({
  session: ChatSessionDtoSchema,
  tabCounts: AdminChatbotTabCountsSchema.optional(),
  resolvedAt: z.string().nullable().optional(),
  resolvedByUserId: z.string().nullable().optional(),
  resolvedByRole: ChatResolvedByRoleSchema.nullable().optional(),
});
export type ResolveChatSessionResponse = z.infer<typeof ResolveChatSessionResponseSchema>;
export type ResolveChatSessionResponseDto = ResolveChatSessionResponse;
export type ResolveChatSessionResponseDTO = ResolveChatSessionResponse;

// ----------------------------------------------------------------------------
// 2A. In-Thread Agent Whisper AI Assist (@TryVibe AI) & @-Order Mention Schemas
// ----------------------------------------------------------------------------

export const WhisperQuickPromptSchema = z.object({
  id: z.string().trim().min(1).max(64),
  labelVi: z.string().trim().min(1).max(160),
  promptTemplate: z.string().trim().min(1).max(400),
  requiresOrder: z.boolean().default(true),
});
export type WhisperQuickPrompt = z.infer<typeof WhisperQuickPromptSchema>;
export type WhisperQuickPromptDTO = WhisperQuickPrompt;

export const DEFAULT_WHISPER_QUICK_PROMPTS: readonly WhisperQuickPrompt[] = [
  {
    id: 'check_return_eligibility',
    labelVi: 'Kiểm tra điều kiện đổi trả đơn này',
    promptTemplate: '@TryVibe AI kiểm tra điều kiện đổi trả đơn {{orderCode}}',
    requiresOrder: true,
  },
  {
    id: 'reconcile_receipt_payment',
    labelVi: 'Đối soát biên lai & thanh toán đơn này',
    promptTemplate: '@TryVibe AI đối soát biên lai và thanh toán đơn {{orderCode}}',
    requiresOrder: true,
  },
  {
    id: 'check_exchange_stock',
    labelVi: 'Kiểm tra tồn kho đổi size cho đơn này',
    promptTemplate: '@TryVibe AI kiểm tra tồn kho đổi size cho đơn {{orderCode}}',
    requiresOrder: true,
  },
] as const;

/**
 * Public/staff-safe recent order option for `@`-autocomplete inside Admin CSKH transcript.
 * Strictly omits ALL Layer-5 cost/WAC/COGS fields.
 */
export const CustomerOrderMentionItemSchema = z.object({
  orderCode: z.string().trim().min(1).max(64),
  status: z.string().trim().min(1).max(64),
  createdAt: z.string().nullable().default(null),
  deliveredAt: z.string().nullable().default(null),
  daysSinceDelivery: z.number().int().nonnegative().nullable().default(null),
  totalVnd: z.number().nonnegative().default(0),
  itemCount: z.number().int().nonnegative().default(0),
  primaryItemName: z.string().trim().max(200).nullable().default(null),
  receiptNumber: z.string().trim().max(64).nullable().default(null),
  returnEligibleHint: WhisperReturnEligibilityHintSchema.default(
    WhisperReturnEligibilityHint.UNKNOWN,
  ),
  isSessionActiveOrder: z.boolean().default(false),
  paymentStatus: z.string().trim().max(64).nullable().optional(),
  customerName: z.string().trim().max(160).nullable().optional(),
  orderChannel: z.string().trim().max(64).nullable().optional(),
  externalOrderSn: z.string().trim().max(96).nullable().optional(),
});
export type CustomerOrderMentionItem = z.infer<typeof CustomerOrderMentionItemSchema>;
export type CustomerOrderMentionItemDTO = CustomerOrderMentionItem;
export const MentionableOrderItemSchema = CustomerOrderMentionItemSchema;
export type MentionableOrderItem = CustomerOrderMentionItem;
export type MentionableOrderItemDto = CustomerOrderMentionItem;
export type MentionableOrderItemDTO = CustomerOrderMentionItemDTO;

export const MentionableOrdersResponseSchema = z.object({
  sessionId: z.string().min(1),
  orders: z.array(CustomerOrderMentionItemSchema).default([]),
  activeOrderCode: z.string().trim().max(64).nullable().default(null),
  quickPrompts: z.array(WhisperQuickPromptSchema).default([]),
});
export type MentionableOrdersResponse = z.infer<typeof MentionableOrdersResponseSchema>;
export type MentionableOrdersResponseDTO = MentionableOrdersResponse;

/**
 * Role-projectable order snapshot embedded inside an INTERNAL_WHISPER assist card.
 * `customerPhone` and `shippingAddress` are auto-redacted by `projectChatProofAndOrderByRole`
 * for `ORDER_STAFF` and preserved intact for `SUPER_ADMIN`. Zero WAC/COGS fields.
 */
export const WhisperOrderSnapshotCardSchema = z.object({
  orderCode: z.string().trim().min(1).max(64),
  orderStatus: z.string().trim().min(1).max(64),
  paymentStatus: z.string().trim().max(64).nullable().default(null),
  paymentMethod: z.string().trim().max(64).nullable().optional().default(null),
  totalVnd: z.number().nonnegative().nullable().default(null),
  createdAt: z.string().nullable().optional().default(null),
  paidAt: z.string().nullable().optional().default(null),
  deliveredAt: z.string().nullable().optional().default(null),
  daysSinceDelivery: z.number().int().nonnegative().nullable().default(null),
  receiptNumber: z.string().trim().max(64).nullable().optional().default(null),
  einvoiceNumber: z.string().trim().max(64).nullable().optional().default(null),
  isFlashSaleOrFinalSale: z.boolean().optional().default(false),
  existingRmaCount: z.number().int().nonnegative().optional().default(0),
  existingRmaStatus: z.string().trim().max(64).nullable().optional().default(null),
  loyaltyTier: z.string().trim().max(32).nullable().optional().default(null),
  customerName: z.string().trim().max(160).nullable().optional().default(null),
  customerPhone: z.string().trim().max(64).nullable().optional().default(null),
  shippingAddress: z.string().trim().max(500).nullable().optional().default(null),
  orderChannel: z.string().trim().max(64).nullable().optional(),
  externalOrderSn: z.string().trim().max(96).nullable().optional(),
  itemsSummary: z.array(z.string().max(240)).max(20).optional().default([]),
});
export type WhisperOrderSnapshotCard = z.infer<typeof WhisperOrderSnapshotCardSchema>;
export type WhisperOrderSnapshotCardDTO = WhisperOrderSnapshotCard;

export const WhisperPolicyCheckResultSchema = z.object({
  status: WhisperPolicyCheckStatusSchema,
  daysSinceDelivery: z.number().int().nonnegative().nullable().default(null),
  returnWindowDays: z.number().int().positive().default(7),
  summaryVi: z.string().trim().min(1).max(1000),
  reasonsVi: z.array(z.string().max(400)).default([]),
  matchedRuleCodes: z.array(z.string().max(96)).default([]),
});
export type WhisperPolicyCheckResult = z.infer<typeof WhisperPolicyCheckResultSchema>;
export type WhisperPolicyCheckResultDTO = WhisperPolicyCheckResult;

export const WhisperStockAvailabilityItemSchema = z.object({
  skuCode: z.string().trim().min(1).max(64),
  productName: z.string().trim().min(1).max(200),
  colorName: z.string().trim().max(64).nullable().default(null),
  sizeCode: z.string().trim().max(32).nullable().default(null),
  availableQty: z.number().int().nonnegative(),
  inStock: z.boolean(),
  warehouseName: z.string().trim().max(120).nullable().optional().default(null),
  isRequestedTarget: z.boolean().optional().default(false),
});
export type WhisperStockAvailabilityItem = z.infer<typeof WhisperStockAvailabilityItemSchema>;
export type WhisperStockAvailabilityItemDTO = WhisperStockAvailabilityItem;

export const WhisperAssistMetadataSchema = z.object({
  internalAnalysisVi: z.string().trim().min(1).max(4000),
  intentMode: WhisperIntentModeSchema.optional(),
  orderSnapshotCard: WhisperOrderSnapshotCardSchema.nullable().default(null),
  customerOrders: z.array(CustomerOrderMentionItemSchema).max(10).optional(),
  customerOrderTotalCount: z.number().int().nonnegative().nullable().optional(),
  policyCheckResult: WhisperPolicyCheckResultSchema.nullable().default(null),
  stockAvailabilityItems: z.array(WhisperStockAvailabilityItemSchema).default([]),
  suggestedCustomerReplyVi: z.string().trim().min(1).max(4000),
  citations: z.array(ChatRagCitationDtoSchema).default([]),
  aiMutedPreserved: z.boolean().default(true),
  mentionedOrderCodes: z.array(z.string().trim().min(1).max(64)).default([]),
  visibilityLevel: ChatProofViewLevelSchema.default(
    ChatProofViewLevel.PARTIAL_STAFF_REDACTED,
  ),
  modelUsed: z.string().trim().max(120).nullable().optional().default(null),
  usedDeterministicFallback: z.boolean().optional().default(false),
  generatedAt: z.string().optional(),
});
export type WhisperAssistMetadata = z.infer<typeof WhisperAssistMetadataSchema>;
export type WhisperAssistMetadataDTO = WhisperAssistMetadata;

const BaseChatMessageDtoSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  seqNo: z.number().int().positive(),
  senderType: ChatSenderTypeSchema,
  senderId: z.string().nullable().optional(),
  senderName: z.string().nullable().optional(),
  visibility: ChatMessageVisibilitySchema.default(ChatMessageVisibility.PUBLIC),
  whisperMetadata: WhisperAssistMetadataSchema.nullable().optional(),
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
  chartPayload: CopilotChartPayloadSchema.nullable().optional(),
  groundingStatus: CopilotGroundingStatusSchema.optional(),
  modelName: z.string().nullable().optional(),
  latencyMs: z.number().int().nonnegative().nullable().optional(),
  promptTokens: z.number().int().nonnegative().nullable().optional(),
  completionTokens: z.number().int().nonnegative().nullable().optional(),
  securityFlags: ChatSecurityFlagsDtoSchema.nullable().optional(),
  routingTier: ChatModelRoutingTierSchema.nullable().optional(),
  complexityReasons: z.array(z.string().max(160)).optional(),
  conversationalIntent: z.string().max(96).nullable().optional(),
  traceId: z.string().nullable().optional(),
  feedbackRating: ChatFeedbackRatingSchema.nullable().optional(),
  attachments: z.array(ChatReceiptAttachmentSchema).optional(),
  createdAt: z.string(),
});
export type ChatMessageDTO = Omit<
  z.output<typeof BaseChatMessageDtoSchema>,
  'visibility' | 'whisperMetadata'
> & {
  visibility?: ChatMessageVisibility;
  whisperMetadata?: WhisperAssistMetadata | null;
};
export const ChatMessageDtoSchema: z.ZodType<
  ChatMessageDTO,
  z.ZodTypeDef,
  z.input<typeof BaseChatMessageDtoSchema>
> = BaseChatMessageDtoSchema;
export const ChatMessageDTOSchema = ChatMessageDtoSchema;
export const ChatMessageSchema = ChatMessageDtoSchema;

export const WhisperAiAssistRequestSchema = z.object({
  promptText: z.string().trim().min(1).max(2000),
  mentionedOrderCodes: z.array(z.string().trim().min(1).max(64)).max(10).optional(),
});
export type WhisperAiAssistRequest = z.infer<typeof WhisperAiAssistRequestSchema>;
export type WhisperAiAssistRequestDTO = WhisperAiAssistRequest;

export const InternalCopilotWhisperRequestSchema = WhisperAiAssistRequestSchema.extend({
  actorId: z.string().trim().min(1).max(128).optional(),
  actorRole: z.string().trim().min(1).max(64).optional(),
  actorName: z.string().trim().max(160).optional(),
  mentionableOrdersHint: z.array(CustomerOrderMentionItemSchema).max(15).optional(),
  orderDossierHint: WhisperOrderSnapshotCardSchema.nullable().optional(),
});
export type InternalCopilotWhisperRequest = z.infer<
  typeof InternalCopilotWhisperRequestSchema
>;

export const WhisperAiAssistResponseSchema = z.object({
  sessionId: z.string().min(1),
  promptMessage: ChatMessageDtoSchema,
  whisperMessage: ChatMessageDtoSchema,
  metadata: WhisperAssistMetadataSchema,
  aiMutedPreserved: z.literal(true).default(true),
  sessionStatus: ChatSessionStatusSchema,
  aiMuted: z.boolean(),
});
export type WhisperAiAssistResponse = z.infer<typeof WhisperAiAssistResponseSchema>;
export type WhisperAiAssistResponseDTO = WhisperAiAssistResponse;
export type ChatMessageDto = ChatMessageDTO;
export type ChatMessage = ChatMessageDTO;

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
  attachments: z.array(ChatReceiptAttachmentSchema).optional(),
  verifiedOrderContext: VerifiedOrderProofContextSchema.nullable().optional(),
  customerOrderProfile: CustomerOrderProfileSchema.nullable().optional(),
  legitimacyVerdict: CustomerLegitimacyVerdictSchema.nullable().optional(),
  sizeExchangeContext: SizeExchangeSessionContextSchema.nullable().optional(),
  sourcePlatform: OmnichannelPlatformSchema.optional(),
  externalThreadId: z.string().nullable().optional(),
  externalOrderSn: z.string().nullable().optional(),
  replyWindowExpiresAt: z.string().nullable().optional(),
  frustrationScore: z.number().min(0).max(100).nullable().optional(),
  frustrationLevel: FrustrationLevelSchema.nullable().optional(),
  fraudClusterRisk: FraudClusterRiskLevelSchema.nullable().optional(),
  frustrationTrajectory: FrustrationTrajectorySchema.nullable().optional(),
  fraudClusterAlert: FraudRingClusterAlertSchema.nullable().optional(),
});
export const ChatSessionDetailSchema = ChatSessionDetailDtoSchema;
export type ChatSessionDetailDTO = z.infer<typeof ChatSessionDetailDtoSchema>;
export type ChatSessionDetailDto = ChatSessionDetailDTO;
export type ChatSessionDetail = ChatSessionDetailDTO;

// ----------------------------------------------------------------------------
// 2B. SafeCSKH Copilot Schemas (Guest OTP, Payment Reconciliation,
//     Crypto-Shredding & Policy Suggestions)
// ----------------------------------------------------------------------------

export const GuestOrderOtpSendRequestSchema = z.object({
  sessionId: z.string().min(1),
  orderCode: z.string().trim().min(4).max(64),
  contact: z.string().trim().min(5).max(255),
});
export type GuestOrderOtpSendRequest = z.infer<typeof GuestOrderOtpSendRequestSchema>;

export const GuestOrderOtpSendResponseSchema = z.object({
  sent: z.boolean(),
  orderCode: z.string(),
  maskedEmail: z.string(),
  expiresInSeconds: z.number().int().positive(),
});
export type GuestOrderOtpSendResponse = z.infer<typeof GuestOrderOtpSendResponseSchema>;

export const GuestOrderOtpVerifyRequestSchema = z.object({
  sessionId: z.string().min(1),
  orderCode: z.string().trim().min(4).max(64),
  otp: z.string().trim().regex(/^\d{6}$/),
});
export type GuestOrderOtpVerifyRequest = z.infer<typeof GuestOrderOtpVerifyRequestSchema>;

export const GuestOrderVerifyResponseSchema = z.object({
  verified: z.boolean(),
  guestOrderToken: z.string(),
  orderCode: z.string(),
  maskedEmail: z.string(),
  expiresAt: z.string(),
});
export type GuestOrderVerifyResponse = z.infer<typeof GuestOrderVerifyResponseSchema>;

export const OrderPaymentReconciliationSchema = z.object({
  orderCode: z.string(),
  orderStatus: z.string(),
  paymentMethod: z.string().nullable(),
  paymentStatus: z.string(),
  expectedAmountVnd: z.number().int().nonnegative(),
  paidAmountVnd: z.number().int().nonnegative(),
  discrepancyVnd: z.number().int(),
  isLatePaymentNeedsRefund: z.boolean(),
  sepaySyncedNow: z.boolean(),
  rmaSummary: z
    .object({
      count: z.number().int().nonnegative(),
      latestStatus: z.string().nullable(),
    })
    .nullable(),
  recommendedAction: z.string(),
});
export type OrderPaymentReconciliation = z.infer<typeof OrderPaymentReconciliationSchema>;

export const CryptoShredSessionRequestSchema = z.object({
  reason: z.string().trim().min(5).max(500),
  purgeReceiptImages: z.boolean().optional().default(false),
});
export type CryptoShredSessionRequest = z.infer<typeof CryptoShredSessionRequestSchema>;

export const CryptoShredSessionResponseSchema = z.object({
  sessionId: z.string(),
  shredded: z.boolean(),
  dekStatus: z.literal('SHREDDED'),
  shreddedAt: z.string(),
  purgedAttachmentCount: z.number().int().nonnegative(),
  auditLogId: z.string(),
});
export type CryptoShredSessionResponse = z.infer<typeof CryptoShredSessionResponseSchema>;

export const ChatSessionIntegrityAuditDtoSchema = z.object({
  sessionId: z.string().min(1),
  sessionCode: z.string().nullable().optional(),
  encryptionVersion: z.number().int().nonnegative(),
  storageEncrypted: z.boolean(),
  cryptoShredded: z.boolean(),
  cryptoShreddedAt: z.string().nullable(),
  keyVersion: z.number().int().positive().optional(),
  valid: z.boolean(),
  totalMessages: z.number().int().nonnegative(),
  verifiedMessages: z.number().int().nonnegative(),
  legacyUnchainedMessages: z.number().int().nonnegative(),
  brokenAtMessageId: z.string().nullable(),
  brokenAtSeqNo: z.number().int().nonnegative().nullable(),
  reason: ChatIntegrityChainReasonSchema,
  checkedAt: z.string().min(1),
});
export type ChatSessionIntegrityAuditDto = z.infer<typeof ChatSessionIntegrityAuditDtoSchema>;
export type ChatSessionIntegrityAuditDTO = ChatSessionIntegrityAuditDto;

export const ChatPolicySuggestionsResponseSchema = z.object({
  sessionId: z.string(),
  queryUsed: z.string(),
  suggestedPolicies: z.array(ChatHandoverSuggestedPolicySchema),
  draftAgentReply: z.string(),
  generatedAt: z.string(),
});
export type ChatPolicySuggestionsResponse = z.infer<
  typeof ChatPolicySuggestionsResponseSchema
>;

export const ExecuteCompensationResolutionRequestSchema = z.object({
  actionType: ChatCompensationActionTypeSchema,
  orderCode: z.string().trim().min(3).max(64).optional(),
  voucherAmountVnd: z.number().int().min(0).max(500_000).default(50_000),
  minOrderVnd: z.number().int().min(0).max(5_000_000).default(300_000),
  note: z.string().trim().max(500).optional(),
});
export type ExecuteCompensationResolutionRequest = z.infer<
  typeof ExecuteCompensationResolutionRequestSchema
>;
export type ExecuteCompensationResolutionInput = ExecuteCompensationResolutionRequest;
export type ExecuteCompensationResolutionDto = ExecuteCompensationResolutionRequest;
export type ExecuteCompensationResolutionDTO = ExecuteCompensationResolutionRequest;

export const ExecuteCompensationResolutionResponseSchema = z.object({
  session: ChatSessionDtoSchema,
  compensationResult: ChatCompensationResultSchema,
  systemMessage: ChatMessageDtoSchema,
});
export type ExecuteCompensationResolutionResponse = z.infer<
  typeof ExecuteCompensationResolutionResponseSchema
>;

export const CustomerConfirmResolvedSchema = z.object({
  satisfied: z.boolean().optional(),
  note: z.string().trim().max(500).optional(),
  guestSessionId: z.string().trim().min(1).max(128).optional(),
});
export type CustomerConfirmResolvedInput = z.infer<typeof CustomerConfirmResolvedSchema>;
export type CustomerConfirmResolvedDto = CustomerConfirmResolvedInput;
export type CustomerConfirmResolvedDTO = CustomerConfirmResolvedInput;

// ----------------------------------------------------------------------------
// 2C. P2.7 Agent Workload Balancing (WIP Cap / Round-Robin / Claim-Next) &
//     Distributed Timeout / SLA Warning Lifecycle Sweep Schemas
// ----------------------------------------------------------------------------

export const ChatAgentWorkloadDtoSchema = z.object({
  agentId: z.string().min(1),
  agentName: z.string().min(1),
  agentEmail: z.string().nullable().optional(),
  role: z.string().nullable().optional(),
  status: ChatAgentPresenceStatusSchema,
  activeWipCount: z.number().int().nonnegative().default(0),
  wipCap: z.number().int().min(1).max(MAX_AGENT_WIP_CAP).default(DEFAULT_AGENT_WIP_CAP),
  availableSlots: z.number().int().nonnegative().default(0),
  channelScope: ChatAgentChannelScopeSchema.default(ChatAgentChannelScope.STOREFRONT_ONLY),
  lastAssignedAt: z.string().nullable().optional(),
  lastHeartbeatAt: z.string().nullable().optional(),
});
export type ChatAgentWorkloadDTO = z.infer<typeof ChatAgentWorkloadDtoSchema>;
export type ChatAgentWorkloadDto = ChatAgentWorkloadDTO;

export const ChatAgentPresenceUpdateRequestSchema = z.object({
  status: ChatAgentPresenceStatusSchema,
  wipCap: z.number().int().min(1).max(MAX_AGENT_WIP_CAP).optional(),
  agentName: z.string().trim().min(1).max(120).optional(),
  autoDrainQueue: z.boolean().optional(),
});
export type ChatAgentPresenceUpdateRequest = z.infer<
  typeof ChatAgentPresenceUpdateRequestSchema
>;
export type ChatAgentPresenceUpdateInput = ChatAgentPresenceUpdateRequest;
export type ChatAgentPresenceUpdateDto = ChatAgentPresenceUpdateRequest;
export type ChatAgentPresenceUpdateDTO = ChatAgentPresenceUpdateRequest;

export const ChatAgentRosterSummaryDtoSchema = z.object({
  defaultWipCap: z.number().int().min(1).max(MAX_AGENT_WIP_CAP).default(DEFAULT_AGENT_WIP_CAP),
  totalOnlineAgents: z.number().int().nonnegative().default(0),
  totalAwayAgents: z.number().int().nonnegative().default(0),
  totalActiveWip: z.number().int().nonnegative().default(0),
  totalWipCapacity: z.number().int().nonnegative().default(0),
  totalAvailableSlots: z.number().int().nonnegative().default(0),
  agents: z.array(ChatAgentWorkloadDtoSchema).default([]),
});
export type ChatAgentRosterSummaryDTO = z.infer<typeof ChatAgentRosterSummaryDtoSchema>;
export type ChatAgentRosterSummaryDto = ChatAgentRosterSummaryDTO;

export const ClaimNextPrioritySessionRequestSchema = z.object({
  channel: ChatChannelSchema.optional(),
  priorityTier: ChatPriorityTierSchema.optional(),
  bypassWipCap: z.boolean().optional(),
});
export type ClaimNextPrioritySessionRequest = z.infer<
  typeof ClaimNextPrioritySessionRequestSchema
>;
export type ClaimNextPrioritySessionInput = ClaimNextPrioritySessionRequest;
export type ClaimNextPrioritySessionDto = ClaimNextPrioritySessionRequest;
export type ClaimNextPrioritySessionDTO = ClaimNextPrioritySessionRequest;

export const ClaimNextPrioritySessionResponseSchema = z.object({
  claimed: z.boolean(),
  session: ChatSessionDtoSchema.nullable(),
  agentWorkload: ChatAgentWorkloadDtoSchema,
  reason: ClaimNextPrioritySessionReasonSchema.nullable().optional(),
  message: z.string().nullable().optional(),
});
export type ClaimNextPrioritySessionResponse = z.infer<
  typeof ClaimNextPrioritySessionResponseSchema
>;
export type ClaimNextPrioritySessionResponseDto = ClaimNextPrioritySessionResponse;
export type ClaimNextPrioritySessionResponseDTO = ClaimNextPrioritySessionResponse;

export const ChatLifecycleSweepResultDtoSchema = z.object({
  evidenceRemindersSent: z.number().int().nonnegative().default(0),
  evidenceExpiredAutoClosed: z.number().int().nonnegative().default(0),
  activeIdleAutoClosed: z.number().int().nonnegative().default(0),
  slaWarningsSent: z.number().int().nonnegative().default(0),
  slaAutoReassigned: z.number().int().nonnegative().optional(),
  scannedAt: z.string(),
});
export type ChatLifecycleSweepResultDTO = z.infer<typeof ChatLifecycleSweepResultDtoSchema>;
export type ChatLifecycleSweepResultDto = ChatLifecycleSweepResultDTO;

export const InternalAutoDispatchSessionRequestSchema = z.object({
  reason: ChatAutoDispatchReasonSchema,
  orderCode: z.string().trim().max(64).nullable().optional(),
  rmaCode: z.string().trim().max(64).nullable().optional(),
  productName: z.string().trim().max(240).nullable().optional(),
  fromSize: z.string().trim().max(32).nullable().optional(),
  targetSize: z.string().trim().max(32).nullable().optional(),
  issueType: z.string().trim().max(96).nullable().optional(),
  summaryVi: z.string().trim().max(2000).nullable().optional(),
  customerFacingNoticeVi: z.string().trim().max(2000).nullable().optional(),
  actorId: z.string().trim().max(128).nullable().optional(),
  actorRole: z.string().trim().max(64).nullable().optional(),
});
export type InternalAutoDispatchSessionRequest = z.infer<
  typeof InternalAutoDispatchSessionRequestSchema
>;
export type InternalAutoDispatchSessionRequestDto = InternalAutoDispatchSessionRequest;
export type InternalAutoDispatchSessionRequestDTO = InternalAutoDispatchSessionRequest;

export const InternalAutoDispatchSessionResponseSchema = z.object({
  session: ChatSessionDtoSchema,
  autoAssigned: z.boolean(),
  queuedForHuman: z.boolean(),
  assignedAgentId: z.string().nullable(),
  assignedAgentName: z.string().nullable(),
  dispatchMode: ChatSessionDispatchModeSchema.nullable(),
  whisperMessageId: z.string().nullable(),
});
export type InternalAutoDispatchSessionResponse = z.infer<
  typeof InternalAutoDispatchSessionResponseSchema
>;
export type InternalAutoDispatchSessionResponseDto = InternalAutoDispatchSessionResponse;
export type InternalAutoDispatchSessionResponseDTO = InternalAutoDispatchSessionResponse;

export const InternalStaffSocketPresenceRequestSchema = z.object({
  staffUserId: z.string().trim().min(1).max(128),
  staffDisplayName: z.string().trim().max(160).nullable().optional(),
  staffRole: z.string().trim().max(64).nullable().optional(),
  delta: z.number().int().min(-10).max(10).optional(),
  activeSocketCount: z.number().int().nonnegative().optional(),
  isAcceptingChats: z.boolean().optional(),
  maxConcurrentSessions: z.number().int().min(1).max(MAX_AGENT_WIP_CAP).optional(),
});
export type InternalStaffSocketPresenceRequest = z.infer<
  typeof InternalStaffSocketPresenceRequestSchema
>;
export type InternalStaffSocketPresenceRequestDto = InternalStaffSocketPresenceRequest;
export type InternalStaffSocketPresenceRequestDTO = InternalStaffSocketPresenceRequest;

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
  waitingEvidenceSessions: z.number().int().nonnegative().optional(),
  autoResolvedSessions: z.number().int().nonnegative().optional(),
  slaBreachedSessions: z.number().int().nonnegative().optional(),
  slaWarningSessions: z.number().int().nonnegative().optional(),
  autoClosedInactiveSessions: z.number().int().nonnegative().optional(),
  totalOnlineAgents: z.number().int().nonnegative().optional(),
  totalAgentWipActive: z.number().int().nonnegative().optional(),
  totalAgentWipCapacity: z.number().int().nonnegative().optional(),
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
  sourcePlatform: OmnichannelPlatformSchema.optional(),
  externalThreadId: z.string().trim().min(1).max(160).nullable().optional(),
  externalOrderSn: z.string().trim().min(1).max(96).nullable().optional(),
  replyWindowExpiresAt: z.string().trim().min(1).max(64).nullable().optional(),
  frustrationScore: z.number().min(0).max(100).nullable().optional(),
  frustrationLevel: FrustrationLevelSchema.nullable().optional(),
  fraudClusterRisk: FraudClusterRiskLevelSchema.nullable().optional(),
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

export const ChatAmbientViewingProductSchema = z
  .object({
    productId: z.string().trim().max(128).nullable().optional(),
    slug: z.string().trim().max(200).nullable().optional(),
    name: z.string().trim().max(240).nullable().optional(),
    category: z.string().trim().max(120).nullable().optional(),
  })
  .passthrough();
export type ChatAmbientViewingProduct = z.infer<typeof ChatAmbientViewingProductSchema>;
export type ChatAmbientViewingProductDto = ChatAmbientViewingProduct;
export type ChatAmbientViewingProductDTO = ChatAmbientViewingProduct;

export const SendChatSessionMessageSchema = z.object({
  message: z.string().trim().min(1).max(4000),
  guestSessionId: z.string().trim().min(1).max(128).optional(),
  bodyProfile: z.record(z.unknown()).optional(),
  savedBodyProfile: z.record(z.unknown()).nullable().optional(),
  ambientViewingProduct: ChatAmbientViewingProductSchema.nullable().optional(),
  context: z.record(z.unknown()).optional(),
  bypassCache: z.boolean().optional(),
  attributedTryonJobId: z.string().trim().min(1).max(128).optional(),
  attributedOrderCode: z.string().trim().min(1).max(64).optional(),
  complaintCategory: ChatComplaintCategorySchema.optional(),
  orderCode: z.string().trim().min(1).max(64).optional(),
  orderStatus: z.string().trim().min(1).max(64).optional(),
  paymentStatus: z.string().trim().min(1).max(64).optional(),
  orderTotalVnd: z.number().int().nonnegative().optional(),
  erpVerificationStatus: ChatErpVerificationStatusSchema.optional(),
  erpContext: ChatSilentErpContextSchema.optional(),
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
  complaintCategory: ChatComplaintCategorySchema.optional(),
  orderCode: z.string().trim().min(1).max(64).optional(),
  orderStatus: z.string().trim().min(1).max(64).optional(),
  paymentStatus: z.string().trim().min(1).max(64).optional(),
  orderTotalVnd: z.number().int().nonnegative().optional(),
  erpVerificationStatus: ChatErpVerificationStatusSchema.optional(),
  erpContext: ChatSilentErpContextSchema.optional(),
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
  .union([
    z.boolean(),
    z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1'),
  ])
  .optional();

export const AdminChatbotSessionsQuerySchema = z.object({
  tab: AdminChatbotInboxTabSchema.optional(),
  channel: ChatChannelSchema.optional(),
  sourcePlatform: OmnichannelPlatformSchema.optional(),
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
  riskLevel: ChatRiskLevelSchema.optional(),
  priorityTier: ChatPriorityTierSchema.optional(),
  issueCategory: z.string().trim().max(64).optional(),
  slaBreached: OptionalQueryBooleanSchema,
  unassignedOnly: OptionalQueryBooleanSchema,
  sortBy: AdminChatbotSessionsSortBySchema.optional(),
  page: z.coerce.number().int().positive().default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  offset: z.coerce.number().int().nonnegative().optional(),
});
export type AdminChatbotSessionsQueryInput = z.infer<typeof AdminChatbotSessionsQuerySchema>;
export type AdminChatbotSessionsQuery = AdminChatbotSessionsQueryInput;
export const AdminListChatSessionsQuerySchema = AdminChatbotSessionsQuerySchema;
export type AdminListChatSessionsQueryInput = AdminChatbotSessionsQueryInput;
export type AdminListChatSessionsQuery = AdminChatbotSessionsQuery;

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
// 4. Socket.io Chat Rooms, 9 Events & Realtime Event Schemas
// ----------------------------------------------------------------------------

export const CHAT_ADMIN_QUEUE_ROOM = 'admin:chat-queue' as const;

export function getChatSessionRoom(sessionId: string): string {
  return `chat:${sessionId}`;
}

export function getAdminUserRealtimeRoom(userId: string): string {
  return `admin:user:${userId.trim()}`;
}

export const CHAT_SOCKET_EVENTS = {
  SUBSCRIBE: 'chat:subscribe',
  MESSAGE: 'chat:message',
  TYPING: 'chat:typing',
  HANDOVER_REQUESTED: 'chat:handover:requested',
  HANDOVER_TAKEN: 'chat:handover:taken',
  HANDOVER_RELEASED: 'chat:handover:released',
  SESSION_CLOSED: 'chat:session:closed',
  SLA_WARNING: 'chat:sla:warning',
  STREAM: 'chat:stream',
  INTERNAL_WHISPER: 'chat:internal_whisper',
  SESSION_UNREAD_UPDATED: 'chat:session_unread_updated',
  SESSION_RESOLVED: 'chat:session_resolved',
  SESSION_AUTO_ASSIGNED: 'chat:session_auto_assigned',
} as const;

export type ChatSocketEventName =
  (typeof CHAT_SOCKET_EVENTS)[keyof typeof CHAT_SOCKET_EVENTS];

/**
 * The 9 session-scoped/public chat socket events (strictly excludes admin-only
 * `INTERNAL_WHISPER`, `SESSION_UNREAD_UPDATED`, `SESSION_RESOLVED`, and
 * `SESSION_AUTO_ASSIGNED`, which must NEVER be broadcast to customer session rooms).
 */
export const ALL_CHAT_SOCKET_EVENTS: readonly ChatSocketEventName[] = [
  CHAT_SOCKET_EVENTS.SUBSCRIBE,
  CHAT_SOCKET_EVENTS.MESSAGE,
  CHAT_SOCKET_EVENTS.TYPING,
  CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED,
  CHAT_SOCKET_EVENTS.HANDOVER_TAKEN,
  CHAT_SOCKET_EVENTS.HANDOVER_RELEASED,
  CHAT_SOCKET_EVENTS.SESSION_CLOSED,
  CHAT_SOCKET_EVENTS.SLA_WARNING,
  CHAT_SOCKET_EVENTS.STREAM,
] as const;

export const ADMIN_ONLY_CHAT_SOCKET_EVENTS: readonly ChatSocketEventName[] = [
  CHAT_SOCKET_EVENTS.INTERNAL_WHISPER,
  CHAT_SOCKET_EVENTS.SESSION_UNREAD_UPDATED,
  CHAT_SOCKET_EVENTS.SESSION_RESOLVED,
  CHAT_SOCKET_EVENTS.SESSION_AUTO_ASSIGNED,
] as const;

export const ChatSocketEventNameSchema = z.enum([
  CHAT_SOCKET_EVENTS.SUBSCRIBE,
  CHAT_SOCKET_EVENTS.MESSAGE,
  CHAT_SOCKET_EVENTS.TYPING,
  CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED,
  CHAT_SOCKET_EVENTS.HANDOVER_TAKEN,
  CHAT_SOCKET_EVENTS.HANDOVER_RELEASED,
  CHAT_SOCKET_EVENTS.SESSION_CLOSED,
  CHAT_SOCKET_EVENTS.SLA_WARNING,
  CHAT_SOCKET_EVENTS.STREAM,
  CHAT_SOCKET_EVENTS.INTERNAL_WHISPER,
  CHAT_SOCKET_EVENTS.SESSION_UNREAD_UPDATED,
  CHAT_SOCKET_EVENTS.SESSION_RESOLVED,
  CHAT_SOCKET_EVENTS.SESSION_AUTO_ASSIGNED,
]);

export const ChatBroadcastEventNameSchema = z.enum([
  CHAT_SOCKET_EVENTS.MESSAGE,
  CHAT_SOCKET_EVENTS.TYPING,
  CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED,
  CHAT_SOCKET_EVENTS.HANDOVER_TAKEN,
  CHAT_SOCKET_EVENTS.HANDOVER_RELEASED,
  CHAT_SOCKET_EVENTS.SESSION_CLOSED,
  CHAT_SOCKET_EVENTS.SLA_WARNING,
  CHAT_SOCKET_EVENTS.STREAM,
  CHAT_SOCKET_EVENTS.SESSION_UNREAD_UPDATED,
  CHAT_SOCKET_EVENTS.SESSION_RESOLVED,
  CHAT_SOCKET_EVENTS.SESSION_AUTO_ASSIGNED,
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
  unreadStaffCount: z.number().int().nonnegative().optional(),
  awaitingStaffReply: z.boolean().optional(),
  lastMessagePreview: z.string().nullable().optional(),
  lastCustomerMessageAt: z.string().nullable().optional(),
  tabCounts: AdminChatbotTabCountsSchema.optional(),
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
  /** Optional human-readable AI pipeline stage (e.g. "Đang tra cứu đơn hàng…"). */
  stageLabel: z.string().max(120).nullable().optional(),
});
export type ChatTypingEventPayload = z.infer<typeof ChatTypingEventPayloadSchema>;

/**
 * `chat:stream` — incremental AI reply tokens (Local Ollama streaming) for a chat session.
 * Clients append `delta` (or replace with `accumulatedText`) until `done === true`;
 * the final persisted reply is still delivered via `chat:message`.
 */
export const ChatStreamEventPayloadSchema = z.object({
  sessionId: z.string().min(1),
  streamId: z.string().min(1).max(128),
  delta: z.string(),
  accumulatedText: z.string(),
  done: z.boolean(),
  stageLabel: z.string().max(120).nullable().optional(),
  emittedAt: z.string().optional(),
});
export type ChatStreamEventPayload = z.infer<typeof ChatStreamEventPayloadSchema>;

export const ChatHandoverRequestedEventPayloadSchema = z.object({
  sessionId: z.string().min(1),
  sessionCode: z.string().optional(),
  channel: ChatChannelSchema.default(ChatChannel.STOREFRONT),
  eventType: ChatHandoverEventTypeSchema,
  status: ChatSessionStatusSchema.default(ChatSessionStatus.ESCALATED_TO_HUMAN),
  reason: z.string().nullable().optional(),
  triggerConfidence: z.number().min(0).max(1).nullable().optional(),
  customerPreview: z.string().nullable().optional(),
  priorityTier: ChatPriorityTierSchema.nullable().optional(),
  priorityScore: z.number().nonnegative().nullable().optional(),
  slaDueAt: z.string().nullable().optional(),
  complaintCategory: ChatComplaintCategorySchema.nullable().optional(),
  unreadStaffCount: z.number().int().nonnegative().optional(),
  awaitingStaffReply: z.boolean().optional(),
  lastMessagePreview: z.string().nullable().optional(),
  lastCustomerMessageAt: z.string().nullable().optional(),
  tabCounts: AdminChatbotTabCountsSchema.optional(),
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
    ChatSessionStatus.AUTO_RESOLVED,
    ChatSessionStatus.RESOLVED,
    ChatSessionStatus.FLAGGED_ABUSE,
    ChatSessionStatus.ARCHIVED,
  ]),
  closedBy: z.string().nullable().optional(),
  resolvedAt: z.string().nullable().optional(),
  resolvedByUserId: z.string().nullable().optional(),
  resolvedByRole: ChatResolvedByRoleSchema.nullable().optional(),
  unreadStaffCount: z.number().int().nonnegative().optional(),
  awaitingStaffReply: z.boolean().optional(),
  tabCounts: AdminChatbotTabCountsSchema.optional(),
  reason: z.string().nullable().optional(),
  timestamp: z.string(),
});
export type ChatSessionClosedEventPayload = z.infer<
  typeof ChatSessionClosedEventPayloadSchema
>;

export const ChatSlaWarningEventPayloadSchema = z.object({
  sessionId: z.string().min(1),
  sessionCode: z.string().optional(),
  channel: ChatChannelSchema.optional(),
  status: ChatSessionStatusSchema.optional(),
  priorityTier: ChatPriorityTierSchema.nullable().optional(),
  priorityScore: z.number().nonnegative().nullable().optional(),
  slaDueAt: z.string().nullable().optional(),
  slaWarningSentAt: z.string().nullable().optional(),
  remainingSeconds: z.number().int().nullable().optional(),
  assignedAgentId: z.string().nullable().optional(),
  assignedAgentName: z.string().nullable().optional(),
  reason: z.string().nullable().optional(),
  timestamp: z.string(),
});
export type ChatSlaWarningEventPayload = z.infer<
  typeof ChatSlaWarningEventPayloadSchema
>;

export const ChatInternalWhisperEventPayloadSchema = z.object({
  sessionId: z.string().min(1),
  channel: ChatChannelSchema.optional(),
  status: ChatSessionStatusSchema.optional(),
  aiMuted: z.boolean().optional(),
  visibility: z.literal(ChatMessageVisibility.INTERNAL_WHISPER).default(
    ChatMessageVisibility.INTERNAL_WHISPER,
  ),
  actorId: z.string().nullable().optional(),
  promptMessage: ChatMessageDtoSchema.optional(),
  whisperMessage: ChatMessageDtoSchema.optional(),
  metadata: WhisperAssistMetadataSchema.nullable().optional(),
  timestamp: z.string(),
});
export type ChatInternalWhisperEventPayload = z.infer<
  typeof ChatInternalWhisperEventPayloadSchema
>;

export const ChatSessionUnreadUpdatedEventPayloadSchema = z.object({
  sessionId: z.string().min(1),
  sessionCode: z.string().optional(),
  channel: ChatChannelSchema.optional(),
  status: ChatSessionStatusSchema.optional(),
  unreadStaffCount: z.number().int().nonnegative(),
  awaitingStaffReply: z.boolean(),
  lastCustomerMessageAt: z.string().nullable().optional(),
  lastStaffReadAt: z.string().nullable().optional(),
  lastMessagePreview: z.string().nullable().optional(),
  actorId: z.string().nullable().optional(),
  tabCounts: AdminChatbotTabCountsSchema.optional(),
  timestamp: z.string(),
});
export type ChatSessionUnreadUpdatedEventPayload = z.infer<
  typeof ChatSessionUnreadUpdatedEventPayloadSchema
>;

export const ChatSessionResolvedEventPayloadSchema = z.object({
  sessionId: z.string().min(1),
  sessionCode: z.string().optional(),
  channel: ChatChannelSchema.optional(),
  status: z
    .enum([
      ChatSessionStatus.RESOLVED,
      ChatSessionStatus.AUTO_RESOLVED,
      ChatSessionStatus.FLAGGED_ABUSE,
      ChatSessionStatus.ARCHIVED,
    ])
    .default(ChatSessionStatus.RESOLVED),
  resolvedAt: z.string().nullable().optional(),
  closedAt: z.string().nullable().optional(),
  resolvedByUserId: z.string().nullable().optional(),
  resolvedByRole: ChatResolvedByRoleSchema.nullable().optional(),
  unreadStaffCount: z.number().int().nonnegative().default(0),
  awaitingStaffReply: z.boolean().default(false),
  hasPendingManualReconciliation: z.boolean().default(false),
  reason: z.string().nullable().optional(),
  tabCounts: AdminChatbotTabCountsSchema.optional(),
  timestamp: z.string(),
});
export type ChatSessionResolvedEventPayload = z.infer<
  typeof ChatSessionResolvedEventPayloadSchema
>;

export const ChatSessionAutoAssignedEventPayloadSchema = z.object({
  sessionId: z.string().min(1),
  sessionCode: z.string().optional(),
  channel: ChatChannelSchema.optional(),
  status: ChatSessionStatusSchema.default(ChatSessionStatus.AGENT_HANDLING),
  aiMuted: z.boolean().default(true),
  assignedAgentId: z.string().min(1),
  assignedAgentName: z.string().nullable().optional(),
  previousAssignedAgentId: z.string().nullable().optional(),
  dispatchMode: ChatSessionDispatchModeSchema.default(
    ChatSessionDispatchMode.AUTO_ASSIGNED,
  ),
  reason: z.string().nullable().optional(),
  orderCode: z.string().nullable().optional(),
  rmaCode: z.string().nullable().optional(),
  productName: z.string().nullable().optional(),
  fromSize: z.string().nullable().optional(),
  targetSize: z.string().nullable().optional(),
  summaryVi: z.string().nullable().optional(),
  unreadStaffCount: z.number().int().nonnegative().default(1),
  awaitingStaffReply: z.boolean().default(true),
  slaReassignCount: z.number().int().nonnegative().optional(),
  autoAssignedAt: z.string().nullable().optional(),
  session: ChatSessionDtoSchema.optional(),
  whisperMessage: ChatMessageDtoSchema.optional(),
  tabCounts: AdminChatbotTabCountsSchema.optional(),
  timestamp: z.string(),
});
export type ChatSessionAutoAssignedEventPayload = z.infer<
  typeof ChatSessionAutoAssignedEventPayloadSchema
>;

export const ChatSocketEventPayloadSchemas = {
  [CHAT_SOCKET_EVENTS.SUBSCRIBE]: ChatSubscribePayloadSchema,
  [CHAT_SOCKET_EVENTS.MESSAGE]: ChatMessageEventPayloadSchema,
  [CHAT_SOCKET_EVENTS.TYPING]: ChatTypingEventPayloadSchema,
  [CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED]: ChatHandoverRequestedEventPayloadSchema,
  [CHAT_SOCKET_EVENTS.HANDOVER_TAKEN]: ChatHandoverTakenEventPayloadSchema,
  [CHAT_SOCKET_EVENTS.HANDOVER_RELEASED]: ChatHandoverReleasedEventPayloadSchema,
  [CHAT_SOCKET_EVENTS.SESSION_CLOSED]: ChatSessionClosedEventPayloadSchema,
  [CHAT_SOCKET_EVENTS.SLA_WARNING]: ChatSlaWarningEventPayloadSchema,
  [CHAT_SOCKET_EVENTS.STREAM]: ChatStreamEventPayloadSchema,
  [CHAT_SOCKET_EVENTS.INTERNAL_WHISPER]: ChatInternalWhisperEventPayloadSchema,
  [CHAT_SOCKET_EVENTS.SESSION_UNREAD_UPDATED]: ChatSessionUnreadUpdatedEventPayloadSchema,
  [CHAT_SOCKET_EVENTS.SESSION_RESOLVED]: ChatSessionResolvedEventPayloadSchema,
  [CHAT_SOCKET_EVENTS.SESSION_AUTO_ASSIGNED]: ChatSessionAutoAssignedEventPayloadSchema,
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
