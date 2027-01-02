import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import type { AiSecurityHarness, CallerAuthContext } from '@atelier/ai-harness';
import {
  AbuseStrikeSnapshotSchema,
  ChatAttachmentTypeSchema,
  ChatChannel,
  ChatChannelSchema,
  ChatCompensationResultSchema,
  ChatComplaintCategorySchema,
  ChatErpVerificationStatusSchema,
  ChatImageProofCategorySchema,
  ChatProofViewLevelSchema,
  ChatSilentErpContextSchema,
  CryptoShredSessionRequestSchema,
  CustomerLegitimacyVerdictSchema,
  CustomerOrderProfileSchema,
  ErpReceiptCrossCheckSchema,
  ExtractedPurchaseReferencesSchema,
  FollowUpReceiptReconciliationSchema,
  OmnichannelPlatformSchema,
  ReceiptForensicsVerdictSchema,
  ReceiptOcrExtractedSchema,
  ReceiptOcrModeSchema,
  ReceiptSemanticExtractionSchema,
  RecordChatHitlDecisionSchema,
  RequestChatHandoverSchema,
  Role,
  SendChatSessionMessageSchema,
  SizeExchangeSessionContextSchema,
  VerifiedOrderProofContextSchema,
  normalizeOmnichannelPlatform,
} from '@atelier/contracts';
import type { Logger } from '@atelier/observability';
import type { AdminBiHitlService } from '../admin-bi-hitl-service.js';
import type { BffPassThroughClient } from '../bff-client.js';
import type { ChatLifecycleScheduler } from '../chat-lifecycle-scheduler.js';
import type { ChatSessionService } from '../chat-session-service.js';
import type { McpCopilotConfig } from '../config.js';
import type { FraudRingAndDossierService } from '../fraud-ring-and-dossier.service.js';
import type { OmnichannelIdentityService } from '../omnichannel-identity.service.js';
import type { CopilotOpsMetricsTracker } from '../ops-metrics.js';
import type { RuleBasedMcpOrchestrator } from '../orchestrator.js';
import type { CopilotRagService } from '../rag-service.js';

export interface ChatbotRouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  method: string;
  pathname: string;
  requestUrl: URL;
  correlationId: string;
  traceparent: string;
  config: McpCopilotConfig;
  harness: AiSecurityHarness;
  ragService: CopilotRagService;
  opsMetrics: CopilotOpsMetricsTracker;
  chatSessionService: ChatSessionService;
  omnichannelIdentityService?: OmnichannelIdentityService;
  fraudRingAndDossierService?: FraudRingAndDossierService;
  chatLifecycleScheduler?: ChatLifecycleScheduler;
  bffClient?: BffPassThroughClient;
  adminBiHitlService?: AdminBiHitlService;
  orchestrator?: RuleBasedMcpOrchestrator;
  logger?: Logger;
  ensureHydrated: () => Promise<void>;
  hasValidInternalSecret: (req: IncomingMessage, secret: string) => boolean;
  getSingleHeader: (req: IncomingMessage, name: string) => string | undefined;
  readJsonBody: (req: IncomingMessage) => Promise<unknown>;
  sendJson: (
    res: ServerResponse,
    statusCode: number,
    body: unknown,
    correlationId: string,
    traceparent: string,
  ) => void;
  extractCallerFromRequest: (
    req: IncomingMessage,
    bodyCaller: { userId: string; roles: Role[]; supplierId?: string } | undefined,
    correlationId: string,
    traceparent: string,
  ) => CallerAuthContext;
  getVerifiedJwtPayload?: (req: IncomingMessage) => Record<string, unknown> | null;
}

const KNOWN_OMNICHANNEL_PLATFORM_ALIASES: ReadonlySet<string> = new Set([
  'WEB_STOREFRONT',
  'WEB',
  'WEBSITE',
  'STOREFRONT',
  'PWA',
  'TIKTOK_SHOP',
  'TIKTOK',
  'TIKTOKSHOP',
  'TTS',
  'SHOPEE_SHOP',
  'SHOPEE',
  'SHOPEESHOP',
  'SHP',
  'ZALO_OA',
  'ZALO',
  'ZALOOA',
  'ZOA',
  'ZLO',
  'FACEBOOK_MESSENGER',
  'FACEBOOK',
  'MESSENGER',
  'FB_MESSENGER',
  'FB',
  'FBM',
  'META',
]);

export const OmnichannelPlatformOrAliasSchema = z
  .string()
  .trim()
  .min(1)
  .refine(
    (raw) =>
      KNOWN_OMNICHANNEL_PLATFORM_ALIASES.has(
        raw.toUpperCase().replace(/[\s-]+/g, '_'),
      ),
    {
      message:
        'Invalid sourcePlatform: expected WEB_STOREFRONT, TIKTOK_SHOP, SHOPEE_SHOP, ZALO_OA, or FACEBOOK_MESSENGER.',
    },
  )
  .transform((raw) => normalizeOmnichannelPlatform(raw))
  .pipe(OmnichannelPlatformSchema);

export const InternalResolveOmnichannelIdentityBodySchema = z
  .object({
    sourcePlatform: OmnichannelPlatformOrAliasSchema,
    externalSenderHash: z.string().trim().min(16).max(128).optional(),
    externalSenderId: z.string().trim().min(1).max(160).optional(),
    senderDisplayNameEnc: z.string().max(1024).nullable().optional(),
    senderDisplayName: z.string().trim().max(160).nullable().optional(),
    identityBlindHashes: z
      .array(z.string().trim().min(16).max(128))
      .max(50)
      .optional()
      .default([]),
    linkedUserId: z.string().trim().max(128).nullable().optional(),
    userId: z.string().trim().max(128).nullable().optional(),
    phone: z.string().trim().max(48).nullable().optional(),
    phones: z.array(z.string().trim().max(48)).max(20).optional(),
    email: z.string().trim().max(255).nullable().optional(),
    emails: z.array(z.string().trim().max(255)).max(20).optional(),
    bankAccount: z.string().trim().max(64).nullable().optional(),
    bankAccounts: z.array(z.string().trim().max(64)).max(20).optional(),
    externalOrderSn: z.string().trim().max(96).nullable().optional(),
    externalOrderSns: z.array(z.string().trim().max(96)).max(20).optional(),
    incrementSessionCount: z.boolean().optional().default(true),
  })
  .refine((v) => Boolean(v.externalSenderHash || v.externalSenderId), {
    message: 'Either externalSenderHash or externalSenderId is required.',
  });

export const InternalPhashLshSearchBodySchema = z.object({
  phashHex: z.string().trim().regex(/^[0-9a-fA-F]{16}$/, {
    message:
      'phashHex must be a valid 16-character hexadecimal 64-bit perceptual hash.',
  }),
  excludeSessionId: z.string().trim().min(1).max(128).optional(),
  excludeAttachmentId: z.string().trim().min(1).max(128).optional(),
  maxHammingDistance: z.coerce.number().int().min(0).max(64).default(6),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const InternalFindOrCreateOmnichannelThreadSessionBodySchema = z.object({
  sourcePlatform: OmnichannelPlatformOrAliasSchema,
  externalThreadId: z.string().trim().min(1).max(128),
  externalOrderSn: z.string().trim().max(64).nullable().optional(),
  replyWindowExpiresAt: z.string().trim().max(64).nullable().optional(),
  userId: z.string().trim().max(128).nullable().optional(),
  guestSessionId: z.string().trim().max(128).nullable().optional(),
  actorRole: z.string().trim().max(64).optional(),
  title: z.string().trim().max(200).nullable().optional(),
  attributedOrderCode: z.string().trim().max(64).nullable().optional(),
});

export const InternalGenerateDisputeDossierBodySchema = z.object({
  generatedByUserId: z.string().trim().min(1).max(128).optional(),
  orderStatus: z.string().trim().max(64).nullable().optional(),
  shipmentStatus: z.string().trim().max(64).nullable().optional(),
  trackingCode: z.string().trim().max(96).nullable().optional(),
});

export const InternalVerifyDisputeDossierBodySchema = z.object({
  dossier: z.record(z.unknown()),
});

export const StorefrontRagQuerySchema = z.object({
  query: z.string().trim().min(1).max(2000),
  limit: z.coerce.number().int().min(1).max(10).default(5),
});

export const InternalStorefrontSendMessageSchema = SendChatSessionMessageSchema.extend({
  customerDisplayName: z.string().trim().max(120).nullable().optional(),
  followUpReceiptReconciliation: FollowUpReceiptReconciliationSchema.nullable().optional(),
  verifiedOrderContext: VerifiedOrderProofContextSchema.nullable().optional(),
  customerOrderProfile: CustomerOrderProfileSchema.nullable().optional(),
  legitimacyVerdict: CustomerLegitimacyVerdictSchema.nullable().optional(),
  abuseStrikeSnapshot: AbuseStrikeSnapshotSchema.nullable().optional(),
  suppressAdminEscalation: z.boolean().optional(),
});

export const InternalHandoverRequestSchema = RequestChatHandoverSchema.extend({
  customerOrderProfile: CustomerOrderProfileSchema.nullable().optional(),
  legitimacyVerdict: CustomerLegitimacyVerdictSchema.nullable().optional(),
  abuseStrikeSnapshot: AbuseStrikeSnapshotSchema.nullable().optional(),
  suppressAdminEscalation: z.boolean().optional(),
});

export const InternalUnmaskPiiBodySchema = z.object({
  actorId: z.string().trim().min(1).optional(),
  actorRoles: z.array(z.string().trim().min(1)).optional(),
  mfaVerified: z.boolean(),
  auditLogId: z.string().trim().min(1),
  reason: z.string().trim().min(3).max(500),
  messageIds: z.array(z.string().trim().min(1)).max(100).optional(),
});

export const InternalHitlDecisionBodySchema = RecordChatHitlDecisionSchema.extend({
  jobId: z.string().trim().min(1).optional(),
  draftAssetId: z.string().trim().min(1).optional(),
  auditLogId: z.string().trim().max(255).optional(),
  decidedBy: z.string().trim().min(1).optional(),
  decision: z.enum(['APPROVED', 'REJECTED']).default('APPROVED'),
});

export const InternalAttachReceiptBodySchema = z.object({
  id: z.string().trim().min(1).max(128).optional(),
  attachmentId: z.string().trim().min(1).max(128).optional(),
  attachmentType: ChatAttachmentTypeSchema.default('AUTO'),
  imageCategory: ChatImageProofCategorySchema.nullable().optional(),
  piiRedacted: z.boolean().optional(),
  redactedRegions: z.array(z.string()).optional(),
  detectedRotationDeg: z.coerce.number().int().optional(),
  detectedQrPayloads: z.array(z.string()).optional(),
  extractedReferences: ExtractedPurchaseReferencesSchema.nullable().optional(),
  verifiedOrderContext: VerifiedOrderProofContextSchema.nullable().optional(),
  customerOrderProfile: CustomerOrderProfileSchema.nullable().optional(),
  legitimacyVerdict: CustomerLegitimacyVerdictSchema.nullable().optional(),
  orderCode: z.string().trim().max(64).nullable().optional(),
  caption: z.string().trim().max(1000).nullable().optional(),
  minioBucket: z.string().trim().min(1).max(128).default('atelier-private-tryon'),
  minioObjectKey: z.string().trim().min(1).max(255),
  redactedUrl: z.string().trim().max(2048).nullable().optional(),
  originalPrivateObjectKey: z.string().trim().max(255).nullable().optional(),
  originalPrivateBucket: z.string().trim().max(64).nullable().optional(),
  viewLevel: ChatProofViewLevelSchema.nullable().optional(),
  isIncompleteOrCropped: z.boolean().optional(),
  redactedFields: z.array(z.string()).optional(),
  ocrAmountVnd: z.coerce.number().int().nonnegative().nullable().optional(),
  extractedOrderRefs: z.array(z.string()).optional(),
  matchedOrderCode: z.string().trim().max(64).nullable().optional(),
  reconciliationDiffVnd: z.coerce.number().int().nullable().optional(),
  badgeLabelVi: z.string().trim().max(180).nullable().optional(),
  mimeType: z.string().trim().min(1).max(128).default('image/png'),
  byteSize: z.coerce.number().int().nonnegative(),
  phashHex: z.string().trim().regex(/^[0-9a-fA-F]{16}$/),
  exifSuspicious: z.boolean().default(false),
  exifFlags: z.array(z.string()).default([]),
  ocrMode: ReceiptOcrModeSchema.default('SKIPPED'),
  ocrExtracted: ReceiptOcrExtractedSchema.partial().passthrough().nullable().optional(),
  damageProofForensics: z.record(z.unknown()).nullable().optional(),
  receiptExtraction: ReceiptSemanticExtractionSchema.nullable().optional(),
  extractedAmountVnd: z.coerce.number().int().nonnegative().nullable().optional(),
  extractedOrderCode: z.string().trim().max(64).nullable().optional(),
  extractedTxRef: z.string().trim().max(64).nullable().optional(),
  redactedBoxCount: z.coerce.number().int().nonnegative().default(0),
  expectedAmountVnd: z.coerce.number().int().nonnegative().nullable().optional(),
  forensicsVerdict: ReceiptForensicsVerdictSchema.nullable().optional(),
  qualityIssue: z.enum(['BLURRY', 'TOO_DARK', 'BLANK']).nullable().optional(),
  qualityScore: z.coerce.number().nonnegative().nullable().optional(),
  complaintCategory: ChatComplaintCategorySchema.nullable().optional(),
  orderStatus: z.string().trim().max(64).nullable().optional(),
  paymentStatus: z.string().trim().max(64).nullable().optional(),
  orderTotalVnd: z.coerce.number().int().nonnegative().nullable().optional(),
  erpVerificationStatus: ChatErpVerificationStatusSchema.nullable().optional(),
  erpContext: ChatSilentErpContextSchema.nullable().optional(),
  erpReceiptCrossCheck: ErpReceiptCrossCheckSchema.nullable().optional(),
  abuseStrikeSnapshot: AbuseStrikeSnapshotSchema.nullable().optional(),
  suppressAdminEscalation: z.boolean().optional(),
  closeSessionAsAbuse: z.boolean().optional(),
  stage2AbuseProtection: z.boolean().optional(),
  guestSessionId: z.string().trim().min(1).optional(),
  userId: z.string().trim().min(1).optional(),
});

export const InternalResumeAiBodySchema = z.object({
  reason: z.string().trim().max(500).optional(),
  guestSessionId: z.string().trim().min(1).max(128).optional(),
  userId: z.string().trim().min(1).max(128).optional(),
});

export const NullableOptionalTrimmedIdSchema = z.preprocess(
  (value) => {
    if (value === undefined) return undefined;
    if (value === null) return null;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      return trimmed.length > 0 ? trimmed : null;
    }
    return value;
  },
  z.string().min(1).max(128).nullable().optional(),
);

export const InternalVerifiedOrderContextBodySchema = z.union([
  z.object({
    verifiedOrderContext: VerifiedOrderProofContextSchema,
    attachmentId: NullableOptionalTrimmedIdSchema,
    guestSessionId: NullableOptionalTrimmedIdSchema,
    userId: NullableOptionalTrimmedIdSchema,
  }),
  VerifiedOrderProofContextSchema.transform((ctx) => ({
    verifiedOrderContext: ctx,
    attachmentId: undefined,
    guestSessionId: undefined,
    userId: undefined,
  })),
]);

export const SizeExchangeContextWithDefaultTimestampSchema =
  SizeExchangeSessionContextSchema.extend({
    updatedAt: z
      .string()
      .min(1)
      .optional()
      .transform((v) => v ?? new Date().toISOString()),
  });

export const InternalSizeExchangeContextBodySchema = z.union([
  z.object({
    sizeExchangeContext: SizeExchangeContextWithDefaultTimestampSchema,
    guestSessionId: NullableOptionalTrimmedIdSchema,
    userId: NullableOptionalTrimmedIdSchema,
    updateLatestCard: z.boolean().optional(),
  }),
  SizeExchangeContextWithDefaultTimestampSchema.extend({
    guestSessionId: NullableOptionalTrimmedIdSchema,
    userId: NullableOptionalTrimmedIdSchema,
    updateLatestCard: z.boolean().optional(),
  }).transform(({ guestSessionId, userId, updateLatestCard, ...ctx }) => ({
    sizeExchangeContext: ctx,
    guestSessionId,
    userId,
    updateLatestCard,
  })),
]);

export const InternalAbuseStateBodySchema = z.object({
  abuseStrikeSnapshot: AbuseStrikeSnapshotSchema,
  closeSessionAsAbuse: z.boolean().optional(),
  reason: z.string().trim().max(500).nullable().optional(),
  actorId: z.string().trim().min(1).optional(),
  actorRole: z.string().trim().min(1).optional(),
  guestSessionId: z.string().trim().min(1).optional(),
  userId: z.string().trim().min(1).optional(),
});

export const InternalRecordCompensationBodySchema = z.object({
  compensationResult: ChatCompensationResultSchema,
  actorId: z.string().trim().min(1).optional(),
  actorRole: z.string().trim().min(1).optional(),
  note: z.string().trim().max(500).optional(),
});

export const InternalCryptoShredBodySchema = CryptoShredSessionRequestSchema.extend({
  actorId: z.string().trim().min(1).optional(),
  actorRoles: z.array(z.string().trim().min(1)).optional(),
  mfaVerified: z.boolean(),
  auditLogId: z.string().trim().min(1),
});

export const InternalTransitionAdminAiProposalBodySchema = z.object({
  status: z.enum(['APPROVED_EXECUTED', 'REJECTED_BY_ADMIN', 'EXPIRED']),
  actorUserId: z.string().trim().max(128).nullable().optional(),
  actorId: z.string().trim().max(128).nullable().optional(),
  decidedBy: z.string().trim().max(128).nullable().optional(),
  actorRole: z.string().trim().max(64).nullable().optional(),
  approvedByUserId: z.string().trim().max(128).nullable().optional(),
  approvedByRole: z.string().trim().max(64).nullable().optional(),
  approvedAt: z.string().trim().max(64).nullable().optional(),
  rejectedByUserId: z.string().trim().max(128).nullable().optional(),
  rejectedAt: z.string().trim().max(64).nullable().optional(),
  rejectionReason: z.string().trim().max(500).nullable().optional(),
  reason: z.string().trim().max(500).nullable().optional(),
  executedEntityType: z.string().trim().max(64).nullable().optional(),
  executedEntityId: z.string().trim().max(128).nullable().optional(),
  executedEntityCode: z.string().trim().max(128).nullable().optional(),
  auditLogId: z.string().trim().max(128).nullable().optional(),
  editedParams: z.record(z.unknown()).nullable().optional(),
});

export function safeDecodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw).trim();
  } catch {
    return raw.trim();
  }
}

export function computeRoleChannelCeiling(
  actorRoles: readonly Role[],
  options?: { allowOwnAdminMcpDetail?: boolean },
): ChatChannel[] {
  if (actorRoles.includes(Role.SUPER_ADMIN)) {
    return [ChatChannel.STOREFRONT, ChatChannel.ADMIN_MCP, ChatChannel.PARTNER];
  }
  if (
    actorRoles.some(
      (r) => r === Role.CATALOG_AI_OPERATOR || r === Role.WAREHOUSE_MANAGER,
    )
  ) {
    return options?.allowOwnAdminMcpDetail
      ? [ChatChannel.STOREFRONT, ChatChannel.PARTNER, ChatChannel.ADMIN_MCP]
      : [ChatChannel.STOREFRONT, ChatChannel.PARTNER];
  }
  return [ChatChannel.STOREFRONT];
}

export function hasExplicitChannelOutsideRoleCeiling(
  rawList: string | undefined,
  actorRoles: readonly Role[],
  options?: { allowOwnAdminMcpDetail?: boolean },
): boolean {
  if (!rawList || !rawList.trim()) {
    return false;
  }
  const parsed = rawList
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter((s): s is ChatChannel => ChatChannelSchema.safeParse(s).success);
  if (parsed.length === 0) {
    return false;
  }
  const ceiling = computeRoleChannelCeiling(actorRoles, options);
  return parsed.every((ch) => !ceiling.includes(ch));
}

export function parseAllowedChannels(
  rawList: string | undefined,
  actorRoles: readonly Role[],
  options?: { allowOwnAdminMcpDetail?: boolean },
): ChatChannel[] {
  const ceiling = computeRoleChannelCeiling(actorRoles, options);
  if (rawList && rawList.trim()) {
    const parsed = rawList
      .split(',')
      .map((s) => s.trim().toUpperCase())
      .filter((s): s is ChatChannel => ChatChannelSchema.safeParse(s).success);
    if (parsed.length > 0) {
      const intersected = parsed.filter((ch) => ceiling.includes(ch));
      return intersected.length > 0 ? intersected : ceiling;
    }
  }
  return ceiling;
}

export function normalizeMessagePayload(rawBody: unknown): unknown {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return rawBody;
  }
  const rec = { ...(rawBody as Record<string, unknown>) };
  if (
    (typeof rec.message !== 'string' || !rec.message.trim()) &&
    typeof rec.prompt === 'string' &&
    rec.prompt.trim()
  ) {
    rec.message = rec.prompt.trim();
  }
  return rec;
}

export function asRecord(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

export const VALID_ROLE_SET: ReadonlySet<string> = new Set(Object.values(Role));

export function resolveInternalAdminRoles(
  req: IncomingMessage,
  rawCaller: CallerAuthContext,
  getSingleHeader: (req: IncomingMessage, name: string) => string | undefined,
  bodyRole?: unknown,
): Role[] {
  const hasExplicitHeaderOrJwtRoles = Boolean(
    rawCaller.bearerToken ||
      getSingleHeader(req, 'x-caller-roles') ||
      getSingleHeader(req, 'x-actor-roles') ||
      getSingleHeader(req, 'x-user-roles'),
  );
  if (hasExplicitHeaderOrJwtRoles) {
    return [...rawCaller.roles];
  }
  if (typeof bodyRole === 'string' && bodyRole.trim()) {
    const parsed = bodyRole
      .split(',')
      .map((item) => item.trim().toUpperCase())
      .filter((item): item is Role => VALID_ROLE_SET.has(item));
    if (parsed.length > 0) {
      return parsed;
    }
  }
  return [];
}
