'use client';

import {
  AbuseRestrictionLevel,
  ALL_CHAT_INTEGRITY_CHAIN_REASONS,
  ALL_CHAT_MODEL_ROUTING_TIERS,
  ChatAgentChannelScope,
  ChatAgentPresenceStatus,
  ChatAttachmentType,
  ChatChannel,
  ChatComplaintCategory,
  ChatFeedbackRating,
  ChatFeedbackSource,
  ChatHandoverEventType,
  ChatHitlStatus,
  ChatImageProofCategory,
  ChatIntegrityChainReason,
  ChatMessageVisibility,
  ChatModelRoutingTier,
  ChatPriorityTier,
  ChatProofViewLevel,
  ChatQualityLabel,
  ChatRagStatus,
  ChatResolvedByRole,
  ChatSenderType,
  ChatSessionDekStatus,
  ChatSessionStatus,
  ChatToolTraceStatus,
  ConversationalIntentCategory,
  CopilotActionCardType,
  DEFAULT_AGENT_WIP_CAP,
  MAX_AGENT_WIP_CAP,
  ReceiptForensicsVerdict,
  ReceiptOcrMode,
  ReceiptVerificationOutcome,
  SmartHandoverTrigger,
  WhisperIntentMode,
  WhisperPolicyCheckStatus,
  WhisperReturnEligibilityHint,
  DamageProofForensicsReportSchema,
  DamageProofResolutionOptionType,
  FraudClusterRiskLevel,
  OmnichannelPlatform,
  normalizeAbuseStrikeSnapshot,
  normalizeCompensationResult,
  normalizeCustomerLegitimacyVerdict,
  normalizeCustomerOrderProfile,
  normalizeErpReceiptCrossCheck,
  normalizeExtractedPurchaseReferences,
  normalizeHandoverSummaryCard,
  normalizeOmnichannelPlatform,
  normalizeReceiptSemanticExtraction,
  normalizeReceiptVerificationSummary,
  normalizeSizeExchangeSessionContext,
  normalizeSuggestedPolicy,
  normalizeVerifiedOrderProofContext,
  type AdminChatbotTabCounts,
  type ChatAgentRosterSummaryDto,
  type ChatAgentWorkloadDto,
  type ChatFeedbackAnnotationDto,
  type ChatHandoverEventDto,
  type ChatHandoverSuggestedPolicy,
  type ChatMessageDto,
  type ChatPolicySuggestionsResponse,
  type ChatRagCitationDto,
  type ChatReceiptAttachment,
  type ChatSecurityFlagsDto,
  type ChatSessionDetailDto,
  type ChatSessionDto,
  type ChatSessionIntegrityAuditDto,
  type ChatToolTraceDto,
  type ChatbotAnalyticsSummaryDto,
  type CustomerOrderMentionItem,
  type DamageProofForensicsReport,
  type DamageProofResolutionOption,
  type SizeExchangeSessionContext,
  type VerifiedOrderProofContext,
  type WhisperAssistMetadata,
  type WhisperOrderSnapshotCard,
  type WhisperPolicyCheckResult,
  type WhisperStockAvailabilityItem,
} from '@atelier/contracts';
import {
  asFiniteNumber,
  asNullableStr,
  asRecord as asRec,
  asStr,
  asStringArray,
} from '@/lib/admin-format';
import {
  type DualTierProofViewLevel,
  normalizeChatSessionDispatchMode,
  type ChatbotInboxTabKey,
  normalizeFrustrationLevelValue,
} from './chatbot-permissions-sla';

export type RealtimeSessionReceiptPatch = Partial<
  Pick<
    ChatSessionDto,
    | 'receiptVerificationSummary'
    | 'receiptVerificationOutcome'
    | 'abuseRestrictionLevel'
    | 'abuseCooldownUntil'
    | 'evidenceClarificationTurns'
    | 'erpReceiptCrossCheck'
    | 'abuseStrikeSnapshot'
    | 'verifiedOrderContext'
    | 'customerOrderProfile'
    | 'legitimacyVerdict'
    | 'sizeExchangeContext'
    | 'customerCanResumeAi'
    | 'handoverIntentTrigger'
    | 'sourcePlatform'
    | 'externalThreadId'
    | 'externalOrderSn'
    | 'replyWindowExpiresAt'
    | 'frustrationScore'
    | 'frustrationLevel'
    | 'fraudClusterRisk'
  >
>;

/**
 * Wraps `@atelier/contracts` `normalizeVerifiedOrderProofContext` while preserving
 * public-safe `imageUrl` and `productSlug` on every `VerifiedOrderProofItem` and
 * hydrating missing item photos from authoritative `orderDossier.items` (strictly
 * 0 Layer-5 costPriceVnd / WAC / COGS fields).
 */
export function normalizeAdminVerifiedOrderProofContext(
  rawInput: unknown,
  rawOrderDossier?: unknown,
): VerifiedOrderProofContext | null {
  const base = normalizeVerifiedOrderProofContext(rawInput);
  if (!base) return null;

  const ctxRec = asRec(rawInput);
  const rawCtxItems = Array.isArray(ctxRec?.items)
    ? (ctxRec.items as unknown[])
    : [];
  const dossierRec = asRec(rawOrderDossier);
  const rawDossierItems = Array.isArray(dossierRec?.items)
    ? (dossierRec.items as unknown[])
    : [];

  if (rawCtxItems.length === 0 && rawDossierItems.length === 0) {
    return base;
  }

  const findMatchingRawItem = (
    list: readonly unknown[],
    target: VerifiedOrderProofContext['items'][number],
    fallbackIndex: number,
    allowIndexFallback: boolean,
  ): Record<string, unknown> | null => {
    for (const rawEntry of list) {
      const rec = asRec(rawEntry);
      if (!rec) continue;
      const entryItemId = asNullableStr(
        rec.orderItemId ?? rec.order_item_id ?? rec.id,
      );
      if (entryItemId && entryItemId === target.orderItemId) return rec;
      const entrySku = asNullableStr(rec.skuCode ?? rec.sku_code);
      if (entrySku && target.skuCode && entrySku === target.skuCode) return rec;
      const entryPid = asNullableStr(rec.productId ?? rec.product_id);
      if (entryPid && target.productId && entryPid === target.productId) {
        return rec;
      }
    }
    if (allowIndexFallback && fallbackIndex < list.length) {
      return asRec(list[fallbackIndex]);
    }
    return null;
  };

  const enrichedItems = base.items.map((item, idx) => {
    const itemRec = item as unknown as Record<string, unknown>;
    const ctxMatch = findMatchingRawItem(rawCtxItems, item, idx, true);
    const dossierMatch = findMatchingRawItem(
      rawDossierItems,
      item,
      idx,
      rawDossierItems.length === base.items.length,
    );
    const imageUrl = asNullableStr(
      itemRec.imageUrl ??
        dossierMatch?.imageUrl ??
        dossierMatch?.image_url ??
        dossierMatch?.thumbnailUrl ??
        dossierMatch?.thumbnail_url ??
        dossierMatch?.lookbookUrl ??
        ctxMatch?.imageUrl ??
        ctxMatch?.image_url ??
        ctxMatch?.thumbnailUrl ??
        ctxMatch?.thumbnail_url ??
        ctxMatch?.lookbookUrl,
    );
    const productSlug = asNullableStr(
      itemRec.productSlug ??
        dossierMatch?.productSlug ??
        dossierMatch?.product_slug ??
        ctxMatch?.productSlug ??
        ctxMatch?.product_slug,
    );
    if (!imageUrl && !productSlug) return item;
    return {
      ...item,
      ...(imageUrl ? { imageUrl } : {}),
      ...(productSlug ? { productSlug } : {}),
    } as VerifiedOrderProofContext['items'][number];
  });

  return {
    ...base,
    items: enrichedItems,
  };
}

/**
 * Extract Stage-3/4 receipt verification & abuse metadata from realtime Socket.io event payloads
 * without losing fields when partial updates arrive.
 */
export function extractRealtimeReceiptSessionPatch(
  rawEvent: unknown,
): RealtimeSessionReceiptPatch | null {
  const outer = asRec(rawEvent);
  if (!outer) return null;
  const payloadRec = asRec(outer.payload);
  const sessionRec =
    asRec(payloadRec?.session) ?? asRec(outer.session) ?? null;

  const sources = [sessionRec, payloadRec, outer].filter(
    (src): src is Record<string, unknown> => Boolean(src),
  );
  if (sources.length === 0) return null;

  const pickFirst = (keys: readonly string[]): unknown => {
    for (const src of sources) {
      for (const key of keys) {
        if (src[key] !== undefined) {
          return src[key];
        }
      }
    }
    return undefined;
  };

  const patch: RealtimeSessionReceiptPatch = {};
  let hasAny = false;

  const rawSummary = pickFirst([
    'receiptVerificationSummary',
    'receipt_verification_summary',
    'receipt_verification_summary_jsonb',
  ]);
  if (rawSummary !== undefined) {
    const normalizedSummary = normalizeReceiptVerificationSummary(rawSummary);
    if (normalizedSummary) {
      patch.receiptVerificationSummary = normalizedSummary;
      hasAny = true;
    }
  }

  const rawOutcome = pickFirst([
    'receiptVerificationOutcome',
    'receipt_verification_outcome',
  ]);
  if (typeof rawOutcome === 'string' && rawOutcome.trim().length > 0) {
    const upper = rawOutcome.trim().toUpperCase();
    if (
      (Object.values(ReceiptVerificationOutcome) as string[]).includes(upper)
    ) {
      patch.receiptVerificationOutcome = upper as ReceiptVerificationOutcome;
      hasAny = true;
    }
  }

  const rawAbuseLevel = pickFirst([
    'abuseRestrictionLevel',
    'abuse_restriction_level',
  ]);
  if (typeof rawAbuseLevel === 'string' && rawAbuseLevel.trim().length > 0) {
    patch.abuseRestrictionLevel = asEnum(
      rawAbuseLevel,
      Object.values(AbuseRestrictionLevel),
      AbuseRestrictionLevel.NONE,
    );
    hasAny = true;
  }

  const rawCooldown = pickFirst(['abuseCooldownUntil', 'abuse_cooldown_until']);
  if (rawCooldown !== undefined) {
    patch.abuseCooldownUntil = asNullableStr(rawCooldown);
    hasAny = true;
  }

  const rawTurns = pickFirst([
    'evidenceClarificationTurns',
    'evidence_clarification_turns',
  ]);
  if (rawTurns !== undefined) {
    const turns = asNullableNum(rawTurns);
    if (turns !== null) {
      patch.evidenceClarificationTurns = Math.max(0, Math.round(turns));
      hasAny = true;
    }
  }

  const rawCrossCheck = pickFirst([
    'erpReceiptCrossCheck',
    'erp_receipt_cross_check',
    'erp_receipt_cross_check_jsonb',
  ]);
  if (rawCrossCheck !== undefined) {
    const normalizedCrossCheck = normalizeErpReceiptCrossCheck(rawCrossCheck);
    if (normalizedCrossCheck) {
      patch.erpReceiptCrossCheck = normalizedCrossCheck;
      hasAny = true;
    }
  }

  const rawAbuseSnapshot = pickFirst([
    'abuseStrikeSnapshot',
    'abuse_strike_snapshot',
    'abuse_strike_snapshot_jsonb',
  ]);
  if (rawAbuseSnapshot !== undefined) {
    const normalizedSnapshot = normalizeAbuseStrikeSnapshot(rawAbuseSnapshot);
    if (normalizedSnapshot) {
      patch.abuseStrikeSnapshot = normalizedSnapshot;
      hasAny = true;
    }
  }

  const rawVerifiedOrder = pickFirst([
    'verifiedOrderContext',
    'verified_order_context',
    'verified_order_context_jsonb',
  ]);
  if (rawVerifiedOrder !== undefined) {
    const normalizedVerified =
      normalizeAdminVerifiedOrderProofContext(rawVerifiedOrder);
    if (normalizedVerified) {
      patch.verifiedOrderContext = normalizedVerified;
      hasAny = true;
    }
  }

  const rawCustomerProfile = pickFirst([
    'customerOrderProfile',
    'customer_order_profile',
    'customer_order_profile_jsonb',
  ]);
  if (rawCustomerProfile !== undefined) {
    const normalizedProfile = normalizeCustomerOrderProfile(rawCustomerProfile);
    if (normalizedProfile) {
      patch.customerOrderProfile = normalizedProfile;
      hasAny = true;
    }
  }

  const rawLegitimacyVerdict = pickFirst([
    'legitimacyVerdict',
    'legitimacy_verdict',
  ]);
  if (rawLegitimacyVerdict !== undefined) {
    const normalizedVerdict =
      normalizeCustomerLegitimacyVerdict(rawLegitimacyVerdict);
    if (normalizedVerdict) {
      patch.legitimacyVerdict = normalizedVerdict;
      hasAny = true;
    }
  } else if (patch.customerOrderProfile?.legitimacyVerdict) {
    patch.legitimacyVerdict = patch.customerOrderProfile.legitimacyVerdict;
  }

  const rawSizeExchange = pickFirst([
    'sizeExchangeContext',
    'size_exchange_context',
    'size_exchange_context_jsonb',
  ]);
  if (rawSizeExchange !== undefined) {
    const normalizedSizeExchange =
      normalizeSizeExchangeSessionContext(rawSizeExchange);
    if (normalizedSizeExchange) {
      patch.sizeExchangeContext = normalizedSizeExchange;
      hasAny = true;
    }
  }

  const rawCanResume = pickFirst([
    'customerCanResumeAi',
    'customer_can_resume_ai',
  ]);
  if (typeof rawCanResume === 'boolean') {
    patch.customerCanResumeAi = rawCanResume;
    hasAny = true;
  }

  const rawHandoverTrigger = pickFirst([
    'handoverIntentTrigger',
    'handover_intent_trigger',
  ]);
  if (
    typeof rawHandoverTrigger === 'string' &&
    rawHandoverTrigger.trim().length > 0
  ) {
    const upper = rawHandoverTrigger.trim().toUpperCase();
    if ((Object.values(SmartHandoverTrigger) as string[]).includes(upper)) {
      patch.handoverIntentTrigger = upper as SmartHandoverTrigger;
      hasAny = true;
    }
  }

  const rawSourcePlatform = pickFirst(['sourcePlatform', 'source_platform']);
  if (typeof rawSourcePlatform === 'string' && rawSourcePlatform.trim().length > 0) {
    patch.sourcePlatform = normalizeOmnichannelPlatform(
      rawSourcePlatform,
      OmnichannelPlatform.WEB_STOREFRONT,
    );
    hasAny = true;
  }

  const rawExtThreadId = pickFirst(['externalThreadId', 'external_thread_id']);
  if (rawExtThreadId !== undefined) {
    patch.externalThreadId = asNullableStr(rawExtThreadId);
    hasAny = true;
  }

  const rawExtOrderSn = pickFirst(['externalOrderSn', 'external_order_sn']);
  if (rawExtOrderSn !== undefined) {
    patch.externalOrderSn = asNullableStr(rawExtOrderSn);
    hasAny = true;
  }

  const rawReplyWindow = pickFirst([
    'replyWindowExpiresAt',
    'reply_window_expires_at',
  ]);
  if (rawReplyWindow !== undefined) {
    patch.replyWindowExpiresAt = asNullableStr(rawReplyWindow);
    hasAny = true;
  }

  const rawFrustrationScore = pickFirst([
    'frustrationScore',
    'frustration_score',
  ]);
  if (rawFrustrationScore !== undefined) {
    const score = asNullableNum(rawFrustrationScore);
    patch.frustrationScore =
      score !== null ? Math.min(100, Math.max(0, score)) : null;
    hasAny = true;
  }

  const rawFrustrationLevel = pickFirst([
    'frustrationLevel',
    'frustration_level',
  ]);
  if (rawFrustrationLevel !== undefined) {
    patch.frustrationLevel = normalizeFrustrationLevelValue(rawFrustrationLevel);
    hasAny = true;
  }

  const rawFraudClusterRisk = pickFirst([
    'fraudClusterRisk',
    'fraud_cluster_risk',
  ]);
  if (rawFraudClusterRisk !== undefined) {
    patch.fraudClusterRisk = normalizeFraudClusterRiskValue(rawFraudClusterRisk);
    hasAny = true;
  }

  return hasAny ? patch : null;
}

export function mergeRealtimeSessionReceiptFields(
  session: ChatSessionDto,
  patch: RealtimeSessionReceiptPatch | null | undefined,
): ChatSessionDto {
  if (!patch) return session;
  return {
    ...session,
    receiptVerificationSummary:
      patch.receiptVerificationSummary !== undefined
        ? patch.receiptVerificationSummary
        : session.receiptVerificationSummary,
    receiptVerificationOutcome:
      patch.receiptVerificationOutcome !== undefined
        ? patch.receiptVerificationOutcome
        : session.receiptVerificationOutcome,
    abuseRestrictionLevel:
      patch.abuseRestrictionLevel !== undefined
        ? patch.abuseRestrictionLevel
        : session.abuseRestrictionLevel,
    abuseCooldownUntil:
      patch.abuseCooldownUntil !== undefined
        ? patch.abuseCooldownUntil
        : session.abuseCooldownUntil,
    evidenceClarificationTurns:
      patch.evidenceClarificationTurns !== undefined
        ? patch.evidenceClarificationTurns
        : session.evidenceClarificationTurns,
    erpReceiptCrossCheck:
      patch.erpReceiptCrossCheck !== undefined
        ? patch.erpReceiptCrossCheck
        : session.erpReceiptCrossCheck,
    abuseStrikeSnapshot:
      patch.abuseStrikeSnapshot !== undefined
        ? patch.abuseStrikeSnapshot
        : session.abuseStrikeSnapshot,
    verifiedOrderContext:
      patch.verifiedOrderContext !== undefined
        ? patch.verifiedOrderContext
        : session.verifiedOrderContext,
    customerOrderProfile:
      patch.customerOrderProfile !== undefined
        ? patch.customerOrderProfile
        : session.customerOrderProfile,
    legitimacyVerdict:
      patch.legitimacyVerdict !== undefined
        ? patch.legitimacyVerdict
        : session.legitimacyVerdict,
    sizeExchangeContext:
      patch.sizeExchangeContext !== undefined
        ? patch.sizeExchangeContext
        : session.sizeExchangeContext,
    customerCanResumeAi:
      patch.customerCanResumeAi !== undefined
        ? patch.customerCanResumeAi
        : session.customerCanResumeAi,
    handoverIntentTrigger:
      patch.handoverIntentTrigger !== undefined
        ? patch.handoverIntentTrigger
        : session.handoverIntentTrigger,
    sourcePlatform:
      patch.sourcePlatform !== undefined
        ? patch.sourcePlatform
        : session.sourcePlatform,
    externalThreadId:
      patch.externalThreadId !== undefined
        ? patch.externalThreadId
        : session.externalThreadId,
    externalOrderSn:
      patch.externalOrderSn !== undefined
        ? patch.externalOrderSn
        : session.externalOrderSn,
    replyWindowExpiresAt:
      patch.replyWindowExpiresAt !== undefined
        ? patch.replyWindowExpiresAt
        : session.replyWindowExpiresAt,
    frustrationScore:
      patch.frustrationScore !== undefined
        ? patch.frustrationScore
        : session.frustrationScore,
    frustrationLevel:
      patch.frustrationLevel !== undefined
        ? patch.frustrationLevel
        : session.frustrationLevel,
    fraudClusterRisk:
      patch.fraudClusterRisk !== undefined
        ? patch.fraudClusterRisk
        : session.fraudClusterRisk,
  };
}

// ---------------------------------------------------------------------------
// Defensive DTO normalizers (accept both camelCase and snake_case payloads)
// ---------------------------------------------------------------------------

const asNullableNum = asFiniteNumber;

function asNum(value: unknown, fallback = 0): number {
  return asFiniteNumber(value) ?? fallback;
}

function asNullableNonNegInt(value: unknown): number | null {
  const n = asFiniteNumber(value);
  return n !== null ? Math.max(0, Math.round(n)) : null;
}

function asNullableNonNegNum(value: unknown): number | null {
  const n = asFiniteNumber(value);
  return n !== null ? Math.max(0, n) : null;
}

function asEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  fallback: T,
): T {
  const upper = typeof value === 'string' ? value.trim().toUpperCase() : '';
  return (allowed as readonly string[]).includes(upper) ? (upper as T) : fallback;
}

export function normalizeChatReceiptAttachment(
  rawInput: unknown,
  fallbackSessionId = '',
): ChatReceiptAttachment | null {
  const r = asRec(rawInput);
  if (!r) return null;
  const id = asStr(r.id ?? r.attachmentId ?? r.attachment_id);
  if (!id) return null;

  const sessionId = asStr(r.sessionId ?? r.session_id, fallbackSessionId);
  const rawExifFlags = r.exifFlags ?? r.exif_flags ?? r.exif_flags_jsonb;
  const exifFlags = Array.isArray(rawExifFlags)
    ? rawExifFlags.map((x) => String(x).trim()).filter(Boolean)
    : [];

  const ocrRec =
    asRec(r.ocrExtracted ?? r.ocr_extracted ?? r.ocr_extracted_jsonb) ?? {};
  const rawHints =
    ocrRec.maskedAccountHints ?? ocrRec.masked_account_hints;
  const maskedAccountHints = Array.isArray(rawHints)
    ? rawHints.map((x) => String(x).trim()).filter(Boolean)
    : [];

  const hasExplicitRedactedField =
    'redactedUrl' in r || 'redacted_url' in r;
  const rawRedactedUrl = asNullableStr(r.redactedUrl ?? r.redacted_url);

  const hasExplicitImageUrl =
    'imageUrl' in r ||
    'image_url' in r ||
    hasExplicitRedactedField;
  const rawImageUrlVal =
    r.imageUrl ?? r.image_url ?? r.redactedUrl ?? r.redacted_url;
  const rawImageUrl = asStr(rawImageUrlVal, '').trim();
  const defaultRedactedStreamPath = sessionId
    ? `/api/v1/admin/chatbot/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(id)}/image`
    : '';
  const imageUrl =
    hasExplicitImageUrl && rawImageUrlVal !== undefined
      ? rawImageUrl
      : rawImageUrl || defaultRedactedStreamPath;

  return {
    id,
    sessionId,
    messageId: asNullableStr(r.messageId ?? r.message_id),
    attachmentType: asEnum(
      r.attachmentType ?? r.attachment_type,
      Object.values(ChatAttachmentType),
      ChatAttachmentType.BANK_RECEIPT,
    ),
    orderCode: asNullableStr(r.orderCode ?? r.order_code),
    mimeType: asStr(r.mimeType ?? r.mime_type, 'image/png'),
    byteSize: Math.max(0, Math.round(asNum(r.byteSize ?? r.byte_size, 0))),
    imageUrl,
    phashHex: asStr(r.phashHex ?? r.phash_hex, ''),
    duplicateOfAttachmentId: asNullableStr(
      r.duplicateOfAttachmentId ?? r.duplicate_of_attachment_id,
    ),
    duplicateOfOrderCode: asNullableStr(
      r.duplicateOfOrderCode ?? r.duplicate_of_order_code,
    ),
    phashHammingDistance: asNullableNum(
      r.phashHammingDistance ?? r.phash_hamming_distance,
    ),
    exifSuspicious: Boolean(r.exifSuspicious ?? r.exif_suspicious ?? false),
    exifFlags,
    ocrMode: asEnum(
      r.ocrMode ?? r.ocr_mode,
      Object.values(ReceiptOcrMode),
      ReceiptOcrMode.SKIPPED,
    ),
    ocrExtracted: {
      detectedAmountVnd: asNullableNum(
        ocrRec.detectedAmountVnd ?? ocrRec.detected_amount_vnd,
      ),
      detectedOrderCode: asNullableStr(
        ocrRec.detectedOrderCode ?? ocrRec.detected_order_code,
      ),
      detectedBankName: asNullableStr(
        ocrRec.detectedBankName ?? ocrRec.detected_bank_name,
      ),
      detectedTxRef: asNullableStr(
        ocrRec.detectedTxRef ?? ocrRec.detected_tx_ref,
      ),
      maskedAccountHints,
    },
    redactedBoxCount: Math.max(
      0,
      Math.round(asNum(r.redactedBoxCount ?? r.redacted_box_count, 0)),
    ),
    expectedAmountVnd: asNullableNum(
      r.expectedAmountVnd ?? r.expected_amount_vnd,
    ),
    amountDiscrepancyVnd: asNullableNum(
      r.amountDiscrepancyVnd ?? r.amount_discrepancy_vnd,
    ),
    forensicsVerdict: asEnum(
      r.forensicsVerdict ?? r.forensics_verdict,
      Object.values(ReceiptForensicsVerdict),
      ReceiptForensicsVerdict.CLEAN,
    ),
    qualityIssue: (() => {
      const qi = String(r.qualityIssue ?? r.quality_issue ?? '')
        .trim()
        .toUpperCase();
      return qi === 'BLURRY' || qi === 'TOO_DARK' || qi === 'BLANK' ? qi : null;
    })(),
    qualityScore: asNullableNum(r.qualityScore ?? r.quality_score),
    receiptExtraction: normalizeReceiptSemanticExtraction(
      r.receiptExtraction ?? r.receipt_extraction ?? r.receipt_extraction_jsonb,
    ),
    erpReceiptCrossCheck: normalizeErpReceiptCrossCheck(
      r.erpReceiptCrossCheck ??
        r.erp_receipt_cross_check ??
        r.erp_receipt_cross_check_jsonb,
    ),
    ...(() => {
      const rawCat = asNullableStr(
        r.imageCategory ?? r.image_category ?? r.category,
      );
      const upperCat = rawCat ? rawCat.trim().toUpperCase() : '';
      const imageCategory = (
        Object.values(ChatImageProofCategory) as string[]
      ).includes(upperCat)
        ? (upperCat as ChatImageProofCategory)
        : undefined;
      const rawPii = r.piiRedacted ?? r.pii_redacted;
      const piiRedacted = typeof rawPii === 'boolean' ? rawPii : undefined;
      const rawRegions =
        r.redactedRegions ??
        r.redacted_regions ??
        r.redacted_regions_json ??
        r.redactedFields ??
        r.redacted_fields ??
        r.redacted_fields_jsonb;
      const redactedRegions = Array.isArray(rawRegions)
        ? rawRegions.map((x) => String(x).trim()).filter(Boolean)
        : undefined;
      const rawRedactedFields =
        r.redactedFields ?? r.redacted_fields ?? r.redacted_fields_jsonb;
      const redactedFields = Array.isArray(rawRedactedFields)
        ? rawRedactedFields.map((x) => String(x).trim()).filter(Boolean)
        : undefined;
      const rawRot = asNullableNum(
        r.detectedRotationDeg ?? r.detected_rotation_deg,
      );
      const detectedRotationDeg =
        rawRot !== null ? Math.round(rawRot) : undefined;
      const rawQr = r.detectedQrPayloads ?? r.detected_qr_payloads;
      const detectedQrPayloads = Array.isArray(rawQr)
        ? rawQr.map((x) => String(x).trim()).filter(Boolean)
        : undefined;
      const extractedReferences = normalizeExtractedPurchaseReferences(
        r.extractedReferences ??
          r.extracted_references ??
          r.extracted_references_json,
      );
      const verifiedOrderContext = normalizeAdminVerifiedOrderProofContext(
        r.verifiedOrderContext ??
          r.verified_order_context ??
          r.verified_order_context_json ??
          r.verified_order_context_jsonb,
      );
      const effectiveVerdict = asEnum(
        r.forensicsVerdict ?? r.forensics_verdict,
        Object.values(ReceiptForensicsVerdict),
        ReceiptForensicsVerdict.CLEAN,
      );
      const isSensitiveIdCard =
        imageCategory === ChatImageProofCategory.SENSITIVE_ID_CARD ||
        effectiveVerdict === ReceiptForensicsVerdict.SENSITIVE_ID_REDACTED;
      const originalPrivateObjectKey = isSensitiveIdCard
        ? null
        : asNullableStr(
            r.originalPrivateObjectKey ?? r.original_private_object_key,
          );
      const originalPrivateBucket = isSensitiveIdCard
        ? null
        : asNullableStr(
            r.originalPrivateBucket ?? r.original_private_bucket,
          );
      const originalImageUrl = isSensitiveIdCard
        ? null
        : asNullableStr(r.originalImageUrl ?? r.original_image_url);
      const rawHasOrigSuper =
        r.hasOriginalForSuperAdmin ?? r.has_original_for_super_admin;
      const rawHasOrig =
        r.hasOriginalProof ??
        r.has_original_proof ??
        rawHasOrigSuper;
      const hasOriginalProof = isSensitiveIdCard
        ? false
        : typeof rawHasOrig === 'boolean'
          ? rawHasOrig
          : Boolean(originalImageUrl || originalPrivateObjectKey);
      const hasOriginalForSuperAdmin = isSensitiveIdCard
        ? false
        : typeof rawHasOrigSuper === 'boolean'
          ? rawHasOrigSuper
          : hasOriginalProof;
      const redactedUrl = hasExplicitRedactedField
        ? rawRedactedUrl
        : undefined;
      const rawViewLvl = asNullableStr(r.viewLevel ?? r.view_level)
        ?.trim()
        .toUpperCase();
      const viewLevel: DualTierProofViewLevel | undefined =
        rawViewLvl === 'FULL_UNREDACTED' ||
        rawViewLvl === 'PARTIAL_STAFF_REDACTED' ||
        rawViewLvl === 'LEGACY_REDACTED_ONLY'
          ? rawViewLvl
          : undefined;
      const rawIsRedactedViewer =
        r.isRedactedForViewer ?? r.is_redacted_for_viewer;
      const isRedactedForViewer =
        typeof rawIsRedactedViewer === 'boolean'
          ? rawIsRedactedViewer
          : undefined;
      const rawIncomplete =
        r.isIncompleteOrCropped ?? r.is_incomplete_or_cropped;
      const isIncompleteOrCropped =
        typeof rawIncomplete === 'boolean' ? rawIncomplete : undefined;
      const rawOcrAmount = asNullableNum(r.ocrAmountVnd ?? r.ocr_amount_vnd);
      const ocrAmountVnd =
        rawOcrAmount !== null && rawOcrAmount >= 0
          ? Math.round(rawOcrAmount)
          : undefined;
      const rawOrderRefs = r.extractedOrderRefs ?? r.extracted_order_refs;
      const extractedOrderRefs = Array.isArray(rawOrderRefs)
        ? rawOrderRefs.map((x) => String(x).trim()).filter(Boolean)
        : undefined;
      const matchedOrderCode = asNullableStr(
        r.matchedOrderCode ?? r.matched_order_code,
      );
      const rawRecDiff = asNullableNum(
        r.reconciliationDiffVnd ?? r.reconciliation_diff_vnd,
      );
      const reconciliationDiffVnd =
        rawRecDiff !== null ? Math.round(rawRecDiff) : undefined;
      const badgeLabelVi = asNullableStr(r.badgeLabelVi ?? r.badge_label_vi);

      return {
        ...(redactedUrl !== undefined ? { redactedUrl } : {}),
        ...(originalPrivateObjectKey !== null
          ? { originalPrivateObjectKey }
          : isSensitiveIdCard &&
              ('originalPrivateObjectKey' in r ||
                'original_private_object_key' in r)
            ? { originalPrivateObjectKey: null }
            : {}),
        ...(originalPrivateBucket !== null
          ? { originalPrivateBucket }
          : isSensitiveIdCard &&
              ('originalPrivateBucket' in r || 'original_private_bucket' in r)
            ? { originalPrivateBucket: null }
            : {}),
        ...(imageCategory ? { imageCategory } : {}),
        ...(piiRedacted !== undefined ? { piiRedacted } : {}),
        ...(redactedRegions !== undefined ? { redactedRegions } : {}),
        ...(redactedFields !== undefined ? { redactedFields } : {}),
        ...(detectedRotationDeg !== undefined ? { detectedRotationDeg } : {}),
        ...(detectedQrPayloads !== undefined ? { detectedQrPayloads } : {}),
        ...(extractedReferences ? { extractedReferences } : {}),
        ...(verifiedOrderContext !== null ? { verifiedOrderContext } : {}),
        ...(originalImageUrl !== null ? { originalImageUrl } : {}),
        ...(rawHasOrig !== undefined ||
        originalImageUrl !== null ||
        originalPrivateObjectKey !== null ||
        isSensitiveIdCard
          ? { hasOriginalProof }
          : {}),
        ...(rawHasOrigSuper !== undefined ||
        originalPrivateObjectKey !== null ||
        isSensitiveIdCard
          ? { hasOriginalForSuperAdmin }
          : {}),
        ...(viewLevel ? { viewLevel } : {}),
        ...(isRedactedForViewer !== undefined ? { isRedactedForViewer } : {}),
        ...(isIncompleteOrCropped !== undefined
          ? { isIncompleteOrCropped }
          : {}),
        ...(ocrAmountVnd !== undefined ? { ocrAmountVnd } : {}),
        ...(extractedOrderRefs !== undefined ? { extractedOrderRefs } : {}),
        ...(matchedOrderCode !== null ? { matchedOrderCode } : {}),
        ...(reconciliationDiffVnd !== undefined
          ? { reconciliationDiffVnd }
          : {}),
        ...(badgeLabelVi !== null ? { badgeLabelVi } : {}),
        ...(Array.isArray(r.phashLshBands ?? r.phash_lsh_bands)
          ? {
              phashLshBands: (
                (r.phashLshBands ?? r.phash_lsh_bands) as unknown[]
              )
                .map((x) => String(x).trim())
                .filter(Boolean),
            }
          : {}),
        ...(() => {
          const dmgReport = normalizeDamageProofForensicsReport(
            r.damageProofForensics ??
              r.damage_proof_forensics ??
              r.damage_proof_forensics_jsonb,
          );
          return dmgReport !== null ? { damageProofForensics: dmgReport } : {};
        })(),
      };
    })(),
    createdAt: asStr(r.createdAt ?? r.created_at, new Date().toISOString()),
  };
}

export function normalizePolicySuggestionsResponse(
  rawInput: unknown,
): ChatPolicySuggestionsResponse | null {
  const r = asRec(rawInput);
  if (!r) return null;
  const rawPolicies = r.suggestedPolicies ?? r.suggested_policies;
  const suggestedPolicies = Array.isArray(rawPolicies)
    ? rawPolicies
        .map(normalizeSuggestedPolicy)
        .filter((x): x is ChatHandoverSuggestedPolicy => Boolean(x))
    : [];
  return {
    sessionId: asStr(r.sessionId ?? r.session_id, ''),
    queryUsed: asStr(r.queryUsed ?? r.query_used, ''),
    suggestedPolicies,
    draftAgentReply: asStr(r.draftAgentReply ?? r.draft_agent_reply, ''),
    generatedAt: asStr(
      r.generatedAt ?? r.generated_at,
      new Date().toISOString(),
    ),
  };
}

export function extractSizeExchangeContextFromActionCards(
  messages: readonly Pick<ChatMessageDto, 'actionCards' | 'createdAt'>[],
): SizeExchangeSessionContext | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    const cards = msg?.actionCards;
    if (!Array.isArray(cards) || cards.length === 0) continue;

    for (let j = cards.length - 1; j >= 0; j -= 1) {
      const cardRec = asRec(cards[j]);
      if (!cardRec) continue;
      const cardType = asNullableStr(cardRec.type)?.toUpperCase();
      if (cardType !== CopilotActionCardType.SIZE_EXCHANGE_CARD) {
        continue;
      }
      const nestedPayload = asRec(cardRec.payload);
      const src =
        nestedPayload &&
        (nestedPayload.resolutionStatus ||
          nestedPayload.resolution_status ||
          nestedPayload.orderCode ||
          nestedPayload.order_code)
          ? nestedPayload
          : cardRec;

      const normalized = normalizeSizeExchangeSessionContext({
        ...src,
        updatedAt:
          asNullableStr(src.updatedAt ?? src.updated_at) ??
          msg.createdAt ??
          new Date().toISOString(),
      });
      if (normalized) {
        return normalized;
      }
    }
  }
  return null;
}

export function resolveAdminSizeExchangeDossier(params: {
  detail?: ChatSessionDetailDto | null;
  session?: ChatSessionDto | null;
  messages?: readonly ChatMessageDto[];
}): SizeExchangeSessionContext | null {
  const fromCard = extractSizeExchangeContextFromActionCards(
    params.messages ?? params.detail?.messages ?? [],
  );
  const primary =
    params.detail?.sizeExchangeContext ??
    params.session?.sizeExchangeContext ??
    params.detail?.session?.sizeExchangeContext ??
    params.session?.handoverSummary?.sizeExchangeContext ??
    params.detail?.session?.handoverSummary?.sizeExchangeContext ??
    null;

  if (!primary) {
    return fromCard;
  }

  if (fromCard && !primary.rmaCode && fromCard.rmaCode) {
    return {
      ...primary,
      rmaCode: fromCard.rmaCode,
      rmaStatus: primary.rmaStatus ?? fromCard.rmaStatus ?? null,
    };
  }

  return primary;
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
  const dekShreddedAt = asNullableStr(r.dekShreddedAt ?? r.dek_shredded_at);
  const cryptoShreddedAt = asNullableStr(
    r.cryptoShreddedAt ?? r.crypto_shredded_at,
  );
  const encryptionVersion =
    r.encryptionVersion !== undefined || r.encryption_version !== undefined
      ? Math.max(
          0,
          Math.round(asNum(r.encryptionVersion ?? r.encryption_version, 0)),
        )
      : undefined;
  const storageEncrypted =
    r.storageEncrypted !== undefined || r.storage_encrypted !== undefined
      ? Boolean(r.storageEncrypted ?? r.storage_encrypted)
      : undefined;
  const rawDekStatus = r.dekStatus ?? r.dek_status;
  const dekStatus =
    typeof rawDekStatus === 'string' && rawDekStatus.trim().length > 0
      ? asEnum(
          rawDekStatus,
          Object.values(ChatSessionDekStatus),
          ChatSessionDekStatus.ACTIVE,
        )
      : dekShreddedAt || cryptoShreddedAt
        ? ChatSessionDekStatus.SHREDDED
        : undefined;

  const handoverSummary = normalizeHandoverSummaryCard(
    r.handoverSummary ?? r.handover_summary ?? r.handover_summary_jsonb,
  );
  const customerOrderProfile =
    normalizeCustomerOrderProfile(
      r.customerOrderProfile ??
        r.customer_order_profile ??
        r.customer_order_profile_jsonb,
    ) ??
    handoverSummary?.customerOrderProfile ??
    null;
  const legitimacyVerdict =
    normalizeCustomerLegitimacyVerdict(
      r.legitimacyVerdict ?? r.legitimacy_verdict,
    ) ??
    customerOrderProfile?.legitimacyVerdict ??
    handoverSummary?.legitimacyVerdict ??
    null;
  const sizeExchangeContext =
    normalizeSizeExchangeSessionContext(
      r.sizeExchangeContext ??
        r.size_exchange_context ??
        r.size_exchange_context_jsonb,
    ) ??
    handoverSummary?.sizeExchangeContext ??
    null;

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
    handoverLockedOneWay: Boolean(
      r.handoverLockedOneWay ?? r.handover_locked_one_way ?? false,
    ),
    handoverLockReason: asNullableStr(
      r.handoverLockReason ?? r.handover_lock_reason,
    ),
    handoverSummary,
    dekStatus,
    dekShreddedAt,
    ...(encryptionVersion !== undefined ? { encryptionVersion } : {}),
    ...(r.cryptoShreddedAt !== undefined || r.crypto_shredded_at !== undefined
      ? { cryptoShreddedAt }
      : {}),
    ...(storageEncrypted !== undefined ? { storageEncrypted } : {}),
    priorityTier: (() => {
      const rawTier = r.priorityTier ?? r.priority_tier;
      return typeof rawTier === 'string' && rawTier.trim().length > 0
        ? asEnum(
            rawTier,
            Object.values(ChatPriorityTier),
            ChatPriorityTier.LOW,
          )
        : null;
    })(),
    priorityScore: asNullableNum(r.priorityScore ?? r.priority_score),
    slaDueAt: asNullableStr(r.slaDueAt ?? r.sla_due_at),
    escalatedAt: asNullableStr(r.escalatedAt ?? r.escalated_at),
    firstAgentReplyAt: asNullableStr(
      r.firstAgentReplyAt ?? r.first_agent_reply_at,
    ),
    slaBreached:
      r.slaBreached !== undefined || r.sla_breached !== undefined
        ? Boolean(r.slaBreached ?? r.sla_breached)
        : undefined,
    consecutiveUnresolvedTurns:
      r.consecutiveUnresolvedTurns !== undefined ||
      r.consecutive_unresolved_turns !== undefined
        ? Math.max(
            0,
            Math.round(
              asNum(
                r.consecutiveUnresolvedTurns ?? r.consecutive_unresolved_turns,
                0,
              ),
            ),
          )
        : undefined,
    orderTotalVnd: (() => {
      const v = asNullableNum(r.orderTotalVnd ?? r.order_total_vnd);
      return v !== null ? Math.max(0, Math.round(v)) : null;
    })(),
    complaintCategory: (() => {
      const rawCat = r.complaintCategory ?? r.complaint_category;
      return typeof rawCat === 'string' && rawCat.trim().length > 0
        ? asEnum(
            rawCat,
            Object.values(ChatComplaintCategory),
            ChatComplaintCategory.GENERAL,
          )
        : null;
    })(),
    compensationResult: normalizeCompensationResult(
      r.compensationResult ??
        r.compensation_result ??
        r.compensation_result_jsonb,
    ),
    evidenceRequestedAt: asNullableStr(
      r.evidenceRequestedAt ?? r.evidence_requested_at,
    ),
    evidenceReminderSentAt: asNullableStr(
      r.evidenceReminderSentAt ?? r.evidence_reminder_sent_at,
    ),
    slaWarningSentAt: asNullableStr(
      r.slaWarningSentAt ?? r.sla_warning_sent_at,
    ),
    slaWarningActive:
      r.slaWarningActive !== undefined || r.sla_warning_active !== undefined
        ? Boolean(r.slaWarningActive ?? r.sla_warning_active)
        : undefined,
    autoAssignedByRoundRobin:
      r.autoAssignedByRoundRobin !== undefined ||
      r.auto_assigned_by_round_robin !== undefined
        ? Boolean(
            r.autoAssignedByRoundRobin ?? r.auto_assigned_by_round_robin,
          )
        : undefined,
    ...(r.dispatchMode !== undefined || r.dispatch_mode !== undefined
      ? {
          dispatchMode: normalizeChatSessionDispatchMode(
            r.dispatchMode ?? r.dispatch_mode,
          ),
        }
      : {}),
    ...(r.autoAssignedAt !== undefined || r.auto_assigned_at !== undefined
      ? {
          autoAssignedAt: asNullableStr(
            r.autoAssignedAt ?? r.auto_assigned_at,
          ),
        }
      : {}),
    ...(r.slaReassignCount !== undefined || r.sla_reassign_count !== undefined
      ? {
          slaReassignCount: Math.max(
            0,
            Math.round(asNum(r.slaReassignCount ?? r.sla_reassign_count, 0)),
          ),
        }
      : {}),
    abuseStrikeSnapshot: normalizeAbuseStrikeSnapshot(
      r.abuseStrikeSnapshot ??
        r.abuse_strike_snapshot ??
        r.abuse_strike_snapshot_jsonb,
    ),
    erpReceiptCrossCheck: normalizeErpReceiptCrossCheck(
      r.erpReceiptCrossCheck ??
        r.erp_receipt_cross_check ??
        r.erp_receipt_cross_check_jsonb,
    ),
    evidenceClarificationTurns:
      r.evidenceClarificationTurns !== undefined ||
      r.evidence_clarification_turns !== undefined
        ? Math.max(
            0,
            Math.round(
              asNum(
                r.evidenceClarificationTurns ?? r.evidence_clarification_turns,
                0,
              ),
            ),
          )
        : undefined,
    receiptVerificationOutcome: (() => {
      const rawOut =
        r.receiptVerificationOutcome ?? r.receipt_verification_outcome;
      if (typeof rawOut !== 'string' || !rawOut.trim()) return null;
      const upper = rawOut.trim().toUpperCase();
      return (Object.values(ReceiptVerificationOutcome) as string[]).includes(
        upper,
      )
        ? (upper as ReceiptVerificationOutcome)
        : null;
    })(),
    abuseRestrictionLevel: (() => {
      const rawLvl = r.abuseRestrictionLevel ?? r.abuse_restriction_level;
      if (typeof rawLvl === 'string' && rawLvl.trim().length > 0) {
        return asEnum(
          rawLvl,
          Object.values(AbuseRestrictionLevel),
          AbuseRestrictionLevel.NONE,
        );
      }
      return undefined;
    })(),
    abuseCooldownUntil: asNullableStr(
      r.abuseCooldownUntil ?? r.abuse_cooldown_until,
    ),
    receiptVerificationSummary: normalizeReceiptVerificationSummary(
      r.receiptVerificationSummary ??
        r.receipt_verification_summary ??
        r.receipt_verification_summary_jsonb,
    ),
    verifiedOrderContext: normalizeAdminVerifiedOrderProofContext(
      r.verifiedOrderContext ??
        r.verified_order_context ??
        r.verified_order_context_jsonb,
    ),
    customerOrderProfile,
    legitimacyVerdict,
    ...(sizeExchangeContext !== null ? { sizeExchangeContext } : {}),
    handoverIntentTrigger: (() => {
      const rawTrig = asNullableStr(
        r.handoverIntentTrigger ?? r.handover_intent_trigger,
      );
      if (!rawTrig) return null;
      const upper = rawTrig.trim().toUpperCase();
      return (Object.values(SmartHandoverTrigger) as string[]).includes(upper)
        ? (upper as SmartHandoverTrigger)
        : null;
    })(),
    customerCanResumeAi:
      r.customerCanResumeAi !== undefined ||
      r.customer_can_resume_ai !== undefined
        ? Boolean(r.customerCanResumeAi ?? r.customer_can_resume_ai)
        : undefined,
    unreadStaffCount: Math.max(
      0,
      Math.round(asNum(r.unreadStaffCount ?? r.unread_staff_count, 0)),
    ),
    awaitingStaffReply: Boolean(
      r.awaitingStaffReply ?? r.awaiting_staff_reply ?? false,
    ),
    lastCustomerMessageAt: asNullableStr(
      r.lastCustomerMessageAt ?? r.last_customer_message_at,
    ),
    lastStaffReadAt: asNullableStr(
      r.lastStaffReadAt ?? r.last_staff_read_at,
    ),
    resolvedAt: asNullableStr(r.resolvedAt ?? r.resolved_at),
    closedAt: asNullableStr(r.closedAt ?? r.closed_at),
    resolvedByUserId: asNullableStr(
      r.resolvedByUserId ?? r.resolved_by_user_id,
    ),
    resolvedByRole: (() => {
      const rawRole = asNullableStr(
        r.resolvedByRole ?? r.resolved_by_role,
      );
      if (!rawRole) return null;
      const upper = rawRole.trim().toUpperCase();
      return (Object.values(ChatResolvedByRole) as string[]).includes(upper)
        ? (upper as ChatResolvedByRole)
        : null;
    })(),
    hasPendingManualReconciliation: Boolean(
      r.hasPendingManualReconciliation ??
        r.has_pending_manual_reconciliation ??
        false,
    ),
    sourcePlatform: normalizeOmnichannelPlatform(
      r.sourcePlatform ?? r.source_platform,
      OmnichannelPlatform.WEB_STOREFRONT,
    ),
    externalThreadId: asNullableStr(
      r.externalThreadId ?? r.external_thread_id,
    ),
    externalOrderSn: asNullableStr(
      r.externalOrderSn ?? r.external_order_sn,
    ),
    replyWindowExpiresAt: asNullableStr(
      r.replyWindowExpiresAt ?? r.reply_window_expires_at,
    ),
    frustrationScore: (() => {
      const v = asNullableNum(r.frustrationScore ?? r.frustration_score);
      return v !== null ? Math.min(100, Math.max(0, v)) : null;
    })(),
    frustrationLevel: normalizeFrustrationLevelValue(
      r.frustrationLevel ?? r.frustration_level,
    ),
    fraudClusterRisk: normalizeFraudClusterRiskValue(
      r.fraudClusterRisk ?? r.fraud_cluster_risk,
    ),
    createdAt: asStr(r.createdAt ?? r.created_at, new Date().toISOString()),
    updatedAt: asStr(r.updatedAt ?? r.updated_at, new Date().toISOString()),
  };
}

export const DEFAULT_ADMIN_CHATBOT_TAB_COUNTS: AdminChatbotTabCounts = {
  needsActionCount: 0,
  mineCount: 0,
  waitingImageCount: 0,
  completedCount: 0,
  totalUnreadMessages: 0,
};

export function normalizeTabCounts(
  rawInput: unknown,
): AdminChatbotTabCounts | null {
  const r = asRec(rawInput);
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
    needsActionCount: Math.max(
      0,
      Math.round(asNum(r.needsActionCount ?? r.needs_action_count, 0)),
    ),
    mineCount: Math.max(
      0,
      Math.round(asNum(r.mineCount ?? r.mine_count, 0)),
    ),
    waitingImageCount: Math.max(
      0,
      Math.round(asNum(r.waitingImageCount ?? r.waiting_image_count, 0)),
    ),
    completedCount: Math.max(
      0,
      Math.round(asNum(r.completedCount ?? r.completed_count, 0)),
    ),
    totalUnreadMessages: Math.max(
      0,
      Math.round(asNum(r.totalUnreadMessages ?? r.total_unread_messages, 0)),
    ),
  };
}

/**
 * Safely merges `tabCounts` from a shared `admin:chat-queue` Socket.io broadcast
 * into the logged-in agent's local `tabCounts`.
 *
 * Shared broadcasts on `admin:chat-queue` either omit `currentAgentId` (`mineCount: 0`
 * for customer-triggered events) or are computed for *another* agent's `actorId`.
 * Therefore, `mineCount` is ONLY overwritten when the response is authoritative for the
 * logged-in agent (`isAuthoritativeMineCount`) or `eventActorId === currentAdminId`.
 */
export function mergeSocketTabCounts(
  prev: AdminChatbotTabCounts,
  incoming: AdminChatbotTabCounts,
  options: {
    currentAdminId: string | null | undefined;
    eventActorId?: string | null;
    isAuthoritativeMineCount?: boolean;
    decrementMineIfMatched?: boolean;
    incrementMineIfMatched?: boolean;
  },
): AdminChatbotTabCounts {
  const normalizedCurrent = options.currentAdminId?.trim() || null;
  const normalizedActor = options.eventActorId?.trim() || null;
  const actorMatchesCurrent = Boolean(
    normalizedCurrent &&
      normalizedActor &&
      normalizedCurrent === normalizedActor,
  );

  let nextMineCount: number;
  if (options.isAuthoritativeMineCount) {
    nextMineCount = incoming.mineCount;
  } else if (actorMatchesCurrent) {
    nextMineCount =
      options.incrementMineIfMatched && incoming.mineCount <= 0
        ? Math.max(1, prev.mineCount + 1)
        : incoming.mineCount;
  } else if (options.incrementMineIfMatched) {
    nextMineCount = Math.max(1, prev.mineCount + 1);
  } else if (options.decrementMineIfMatched) {
    nextMineCount = Math.max(0, prev.mineCount - 1);
  } else {
    nextMineCount = prev.mineCount;
  }

  return {
    ...incoming,
    mineCount: nextMineCount,
  };
}


export interface NormalizedAutoAssignedSocketEvent {
  sessionId: string;
  sessionCode: string;
  channel: ChatChannel;
  sourcePlatform: OmnichannelPlatform;
  assignedAgentId: string | null;
  assignedAgentName: string | null;
  previousAssignedAgentId: string | null;
  previousAgentId: string | null;
  dispatchMode: 'AUTO_ASSIGNED' | 'SLA_REASSIGNED';
  slaReassignCount?: number;
  autoAssignedAt: string;
  orderCode: string | null;
  rmaCode: string | null;
  unreadStaffCount: number;
  awaitingStaffReply: boolean;
  lastMessagePreview: string | null;
  session: ChatSessionDto | null;
  tabCounts: AdminChatbotTabCounts | null;
}

export function normalizeAutoAssignedSocketEvent(
  rawInput: unknown,
): NormalizedAutoAssignedSocketEvent | null {
  const raw = asRec(rawInput);
  if (!raw) return null;
  const inner = asRec(raw.payload) ?? raw;
  const parsedSession = inner.session
    ? normalizeChatSession(inner.session)
    : raw.session
      ? normalizeChatSession(raw.session)
      : null;

  const sessionId = asStr(
    inner.sessionId ??
      inner.session_id ??
      raw.sessionId ??
      raw.session_id ??
      parsedSession?.id,
  ).trim();
  if (!sessionId) return null;

  const sessionCode = asStr(
    inner.sessionCode ??
      inner.session_code ??
      raw.sessionCode ??
      raw.session_code ??
      parsedSession?.sessionCode,
    sessionId.slice(0, 12),
  ).trim();

  const channel =
    parsedSession?.channel ??
    asEnum(
      inner.channel ?? raw.channel,
      Object.values(ChatChannel),
      ChatChannel.STOREFRONT,
    );

  const assignedAgentId =
    asNullableStr(
      inner.assignedAgentId ??
        inner.assigned_agent_id ??
        raw.assignedAgentId ??
        raw.assigned_agent_id,
    ) ??
    parsedSession?.assignedAgentId ??
    null;

  const assignedAgentName =
    asNullableStr(
      inner.assignedAgentName ??
        inner.assigned_agent_name ??
        raw.assignedAgentName ??
        raw.assigned_agent_name,
    ) ??
    parsedSession?.assignedAgentName ??
    null;

  const previousAssignedAgentId = asNullableStr(
    inner.previousAssignedAgentId ??
      inner.previous_assigned_agent_id ??
      raw.previousAssignedAgentId ??
      raw.previous_assigned_agent_id ??
      inner.previousAgentId ??
      inner.previous_agent_id ??
      raw.previousAgentId ??
      raw.previous_agent_id,
  );
  const previousAgentId = previousAssignedAgentId;

  const rawSlaReassignCount =
    inner.slaReassignCount ??
    inner.sla_reassign_count ??
    raw.slaReassignCount ??
    raw.sla_reassign_count ??
    parsedSession?.slaReassignCount;
  const slaReassignCount =
    rawSlaReassignCount !== undefined && rawSlaReassignCount !== null
      ? Math.max(0, Math.round(asNum(rawSlaReassignCount, 0)))
      : undefined;

  const rawMode = normalizeChatSessionDispatchMode(
    inner.dispatchMode ??
      inner.dispatch_mode ??
      raw.dispatchMode ??
      raw.dispatch_mode ??
      (parsedSession as { dispatchMode?: unknown } | null)?.dispatchMode,
  );
  const rawReasonUpper = asStr(
    inner.reason ??
      inner.autoDispatchReason ??
      inner.eventType ??
      inner.event_type ??
      raw.reason,
  )
    .trim()
    .toUpperCase();
  const dispatchMode: 'AUTO_ASSIGNED' | 'SLA_REASSIGNED' =
    rawMode === 'SLA_REASSIGNED' ||
    rawReasonUpper === 'SLA_UNREAD_REASSIGN' ||
    rawReasonUpper === 'AUTO_REASSIGNED_SLA_TIMEOUT' ||
    (typeof slaReassignCount === 'number' && slaReassignCount > 0)
      ? 'SLA_REASSIGNED'
      : 'AUTO_ASSIGNED';

  const autoAssignedAt =
    asNullableStr(
      inner.autoAssignedAt ??
        inner.auto_assigned_at ??
        (parsedSession as { autoAssignedAt?: unknown } | null)
          ?.autoAssignedAt ??
        inner.timestamp ??
        raw.timestamp,
    ) ?? new Date().toISOString();

  const rawOrderCode =
    asNullableStr(inner.orderCode ?? inner.order_code) ??
    parsedSession?.sizeExchangeContext?.orderCode ??
    parsedSession?.attributedOrderCode ??
    parsedSession?.handoverSummary?.orderCode ??
    null;
  const orderCode = rawOrderCode
    ? rawOrderCode.replace(/^#+/, '').trim() || null
    : null;

  const rawRmaCode =
    asNullableStr(inner.rmaCode ?? inner.rma_code) ??
    parsedSession?.sizeExchangeContext?.rmaCode ??
    null;
  const rmaCode = rawRmaCode
    ? rawRmaCode.replace(/^#+/, '').trim() || null
    : null;

  const rawUnread = asNum(
    inner.unreadStaffCount ??
      inner.unread_staff_count ??
      raw.unreadStaffCount ??
      raw.unread_staff_count ??
      parsedSession?.unreadStaffCount,
    1,
  );
  const unreadStaffCount = Math.max(1, Math.round(rawUnread));

  const lastMessagePreview =
    asNullableStr(
      inner.lastMessagePreview ??
        inner.last_message_preview ??
        inner.summaryVi ??
        inner.summary_vi,
    ) ??
    parsedSession?.lastMessagePreview ??
    null;

  const tabCounts = normalizeTabCounts(
    inner.tabCounts ?? inner.tab_counts ?? raw.tabCounts ?? raw.tab_counts,
  );

  const sourcePlatform = normalizeOmnichannelPlatform(
    inner.sourcePlatform ??
      inner.source_platform ??
      raw.sourcePlatform ??
      raw.source_platform ??
      parsedSession?.sourcePlatform,
    OmnichannelPlatform.WEB_STOREFRONT,
  );

  return {
    sessionId,
    sessionCode,
    channel,
    sourcePlatform,
    assignedAgentId,
    assignedAgentName,
    previousAssignedAgentId,
    previousAgentId,
    dispatchMode,
    ...(slaReassignCount !== undefined ? { slaReassignCount } : {}),
    autoAssignedAt,
    orderCode,
    rmaCode,
    unreadStaffCount,
    awaitingStaffReply: true,
    lastMessagePreview,
    session: parsedSession,
    tabCounts,
  };
}

export function upsertAutoAssignedSessionForTab(
  prevSessions: readonly ChatSessionDto[],
  event: NormalizedAutoAssignedSocketEvent,
  options: {
    activeTab: ChatbotInboxTabKey;
    currentAdminId: string | null | undefined;
    allowedChannels: readonly ChatChannel[];
    activeSourcePlatformFilter?: 'ALL' | OmnichannelPlatform;
  },
): ChatSessionDto[] {
  if (!options.allowedChannels.includes(event.channel)) {
    return [...prevSessions];
  }

  const eventPlatform = normalizeOmnichannelPlatform(
    event.sourcePlatform ?? event.session?.sourcePlatform,
    OmnichannelPlatform.WEB_STOREFRONT,
  );
  if (
    options.activeSourcePlatformFilter &&
    options.activeSourcePlatformFilter !== 'ALL' &&
    eventPlatform !== options.activeSourcePlatformFilter
  ) {
    return prevSessions.filter((s) => s.id !== event.sessionId);
  }

  const normalizedCurrent = options.currentAdminId?.trim() || null;
  const isAssignedToMe = Boolean(
    normalizedCurrent &&
      event.assignedAgentId &&
      normalizedCurrent === event.assignedAgentId,
  );

  if (options.activeTab === 'mine' && !isAssignedToMe) {
    return prevSessions.filter((s) => s.id !== event.sessionId);
  }
  if (
    options.activeTab === 'waiting_evidence' ||
    options.activeTab === 'completed'
  ) {
    return prevSessions.filter((s) => s.id !== event.sessionId);
  }

  const existing = prevSessions.find((s) => s.id === event.sessionId) ?? null;
  const baseSession: ChatSessionDto = event.session ??
    existing ?? {
      id: event.sessionId,
      sessionCode: event.sessionCode,
      channel: event.channel,
      status: ChatSessionStatus.AGENT_HANDLING,
      aiMuted: true,
      ragHitCount: 0,
      ragMissCount: 0,
      csatUpCount: 0,
      csatDownCount: 0,
      hasSecurityFlags: false,
      handoverLockedOneWay: true,
      createdAt: event.autoAssignedAt,
      updatedAt: event.autoAssignedAt,
    };

  const upserted: ChatSessionDto = {
    ...existing,
    ...baseSession,
    sourcePlatform: eventPlatform,
    status: ChatSessionStatus.AGENT_HANDLING,
    aiMuted: true,
    handoverLockedOneWay: true,
    assignedAgentId:
      event.assignedAgentId ?? baseSession.assignedAgentId ?? null,
    assignedAgentName:
      event.assignedAgentName ?? baseSession.assignedAgentName ?? null,
    dispatchMode: event.dispatchMode,
    ...(event.slaReassignCount !== undefined
      ? { slaReassignCount: event.slaReassignCount }
      : baseSession.slaReassignCount !== undefined
        ? { slaReassignCount: baseSession.slaReassignCount }
        : existing?.slaReassignCount !== undefined
          ? { slaReassignCount: existing.slaReassignCount }
          : {}),
    autoAssignedAt: event.autoAssignedAt,
    unreadStaffCount: Math.max(
      1,
      event.unreadStaffCount,
      existing?.unreadStaffCount ?? 0,
    ),
    awaitingStaffReply: true,
    attributedOrderCode:
      event.orderCode ??
      baseSession.attributedOrderCode ??
      existing?.attributedOrderCode ??
      null,
    lastMessagePreview:
      event.lastMessagePreview ??
      baseSession.lastMessagePreview ??
      existing?.lastMessagePreview ??
      null,
    lastMessageAt: event.autoAssignedAt,
    updatedAt: event.autoAssignedAt,
  } as ChatSessionDto;

  const withoutTarget = prevSessions.filter((s) => s.id !== event.sessionId);
  return [upserted, ...withoutTarget];
}

export function buildAutoAssignedToastNotification(
  event: Pick<
    NormalizedAutoAssignedSocketEvent,
    'sessionCode' | 'dispatchMode' | 'orderCode' | 'rmaCode'
  >,
): {
  title: string;
  message: string;
} {
  const title =
    event.dispatchMode === 'SLA_REASSIGNED'
      ? '⚡ Điều chuyển SLA tự động'
      : '⚡ Phiên mới được tự động phân công';

  const refs: string[] = [];
  if (event.orderCode) {
    refs.push(`Đơn #${event.orderCode}`);
  }
  if (event.rmaCode) {
    refs.push(`Phiếu #${event.rmaCode}`);
  }
  if (refs.length === 0) {
    refs.push(`Phiên #${event.sessionCode}`);
  }

  const prefix =
    event.dispatchMode === 'SLA_REASSIGNED'
      ? '⚡ Phiên mới được tự động phân công (Điều chuyển SLA)'
      : '⚡ Phiên mới được tự động phân công';

  return {
    title,
    message: `${prefix} · ${refs.join(' · ')} — đã đẩy lên đầu tab Của tôi.`,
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
    snippet: asStr(r.snippet ?? r.excerpt ?? r.content, ''),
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

export function normalizeChatMessageVisibility(
  raw: unknown,
): ChatMessageVisibility {
  const upper = String(raw ?? '').trim().toUpperCase();
  return upper === ChatMessageVisibility.INTERNAL_WHISPER
    ? ChatMessageVisibility.INTERNAL_WHISPER
    : ChatMessageVisibility.PUBLIC;
}

export function normalizeCustomerOrderMentionItem(
  raw: unknown,
): CustomerOrderMentionItem | null {
  const r = asRec(raw);
  if (!r) return null;
  const orderCode = asStr(r.orderCode ?? r.order_code).trim();
  if (!orderCode) return null;
  return {
    orderCode,
    status: asStr(r.status ?? r.orderStatus ?? r.order_status, 'PENDING').trim(),
    createdAt: asNullableStr(r.createdAt ?? r.created_at),
    deliveredAt: asNullableStr(r.deliveredAt ?? r.delivered_at),
    daysSinceDelivery: asNullableNonNegInt(
      r.daysSinceDelivery ?? r.days_since_delivery,
    ),
    totalVnd:
      asNullableNonNegNum(r.totalVnd ?? r.total_vnd ?? r.grandTotalVnd) ?? 0,
    itemCount: asNullableNonNegInt(r.itemCount ?? r.item_count) ?? 0,
    primaryItemName: asNullableStr(r.primaryItemName ?? r.primary_item_name),
    receiptNumber: asNullableStr(r.receiptNumber ?? r.receipt_number),
    returnEligibleHint: asEnum(
      r.returnEligibleHint ?? r.return_eligible_hint,
      Object.values(WhisperReturnEligibilityHint),
      WhisperReturnEligibilityHint.UNKNOWN,
    ),
    isSessionActiveOrder: Boolean(
      r.isSessionActiveOrder ?? r.is_session_active_order ?? false,
    ),
    paymentStatus: asNullableStr(r.paymentStatus ?? r.payment_status),
    customerName: asNullableStr(r.customerName ?? r.customer_name),
  };
}

export function normalizeWhisperOrderSnapshotCard(
  raw: unknown,
): WhisperOrderSnapshotCard | null {
  const r = asRec(raw);
  if (!r) return null;
  const orderCode = asStr(r.orderCode ?? r.order_code).trim();
  if (!orderCode) return null;
  return {
    orderCode,
    orderStatus: asStr(r.orderStatus ?? r.order_status ?? r.status, 'UNKNOWN').trim(),
    paymentStatus: asNullableStr(r.paymentStatus ?? r.payment_status),
    paymentMethod: asNullableStr(r.paymentMethod ?? r.payment_method),
    totalVnd: asNullableNonNegNum(r.totalVnd ?? r.total_vnd ?? r.grandTotalVnd),
    createdAt: asNullableStr(r.createdAt ?? r.created_at),
    paidAt: asNullableStr(r.paidAt ?? r.paid_at),
    deliveredAt: asNullableStr(r.deliveredAt ?? r.delivered_at),
    daysSinceDelivery: asNullableNonNegInt(
      r.daysSinceDelivery ?? r.days_since_delivery,
    ),
    receiptNumber: asNullableStr(r.receiptNumber ?? r.receipt_number),
    einvoiceNumber: asNullableStr(r.einvoiceNumber ?? r.einvoice_number),
    isFlashSaleOrFinalSale: Boolean(
      r.isFlashSaleOrFinalSale ?? r.is_flash_sale_or_final_sale ?? false,
    ),
    existingRmaCount:
      asNullableNonNegInt(r.existingRmaCount ?? r.existing_rma_count) ?? 0,
    existingRmaStatus: asNullableStr(
      r.existingRmaStatus ?? r.existing_rma_status,
    ),
    loyaltyTier: asNullableStr(r.loyaltyTier ?? r.loyalty_tier),
    customerName: asNullableStr(r.customerName ?? r.customer_name),
    customerPhone: asNullableStr(r.customerPhone ?? r.customer_phone),
    shippingAddress: asNullableStr(r.shippingAddress ?? r.shipping_address),
    itemsSummary: asStringArray(r.itemsSummary ?? r.items_summary),
  };
}

export function normalizeWhisperPolicyCheckResult(
  raw: unknown,
): WhisperPolicyCheckResult | null {
  const r = asRec(raw);
  if (!r) return null;
  const summaryVi = asStr(r.summaryVi ?? r.summary_vi ?? r.summary).trim();
  if (!summaryVi) return null;
  const windowRaw = asNum(r.returnWindowDays ?? r.return_window_days, 7);
  return {
    status: asEnum(
      r.status,
      Object.values(WhisperPolicyCheckStatus),
      WhisperPolicyCheckStatus.NEEDS_MANUAL_REVIEW,
    ),
    daysSinceDelivery: asNullableNonNegInt(
      r.daysSinceDelivery ?? r.days_since_delivery,
    ),
    returnWindowDays: windowRaw > 0 ? Math.round(windowRaw) : 7,
    summaryVi,
    reasonsVi: asStringArray(r.reasonsVi ?? r.reasons_vi),
    matchedRuleCodes: asStringArray(
      r.matchedRuleCodes ?? r.matched_rule_codes,
    ),
  };
}

export function normalizeWhisperStockAvailabilityItem(
  raw: unknown,
): WhisperStockAvailabilityItem | null {
  const r = asRec(raw);
  if (!r) return null;
  const skuCode = asStr(r.skuCode ?? r.sku_code).trim();
  const productName = asStr(r.productName ?? r.product_name).trim();
  if (!skuCode || !productName) return null;
  const availableQty =
    asNullableNonNegInt(r.availableQty ?? r.available_qty) ?? 0;
  const inStockRaw = r.inStock ?? r.in_stock;
  return {
    skuCode,
    productName,
    colorName: asNullableStr(r.colorName ?? r.color_name),
    sizeCode: asNullableStr(r.sizeCode ?? r.size_code),
    availableQty,
    inStock: typeof inStockRaw === 'boolean' ? inStockRaw : availableQty > 0,
    warehouseName: asNullableStr(r.warehouseName ?? r.warehouse_name),
    isRequestedTarget: Boolean(
      r.isRequestedTarget ?? r.is_requested_target ?? false,
    ),
  };
}

export function normalizeWhisperIntentMode(
  raw: unknown,
): WhisperIntentMode | undefined {
  const upper = String(raw ?? '').trim().toUpperCase();
  return (Object.values(WhisperIntentMode) as string[]).includes(upper)
    ? (upper as WhisperIntentMode)
    : undefined;
}

export function normalizeWhisperAssistMetadata(
  raw: unknown,
): WhisperAssistMetadata | null {
  const r = asRec(raw);
  if (!r) return null;

  const internalAnalysisVi = asStr(
    r.internalAnalysisVi ?? r.internal_analysis_vi,
  ).trim();
  const suggestedCustomerReplyVi = asStr(
    r.suggestedCustomerReplyVi ?? r.suggested_customer_reply_vi,
  ).trim();
  const intentMode = normalizeWhisperIntentMode(r.intentMode ?? r.intent_mode);
  const orderSnapshotCard = normalizeWhisperOrderSnapshotCard(
    r.orderSnapshotCard ?? r.order_snapshot_card,
  );
  const policyCheckResult = normalizeWhisperPolicyCheckResult(
    r.policyCheckResult ?? r.policy_check_result,
  );

  const rawCustomerOrders = r.customerOrders ?? r.customer_orders;
  const customerOrders = Array.isArray(rawCustomerOrders)
    ? rawCustomerOrders
        .map(normalizeCustomerOrderMentionItem)
        .filter((x): x is CustomerOrderMentionItem => Boolean(x))
        .slice(0, 10)
    : undefined;
  const hasCustomerOrderTotalCountField =
    r.customerOrderTotalCount !== undefined ||
    r.customer_order_total_count !== undefined;
  const customerOrderTotalCount = hasCustomerOrderTotalCountField
    ? asNullableNonNegInt(
        r.customerOrderTotalCount ?? r.customer_order_total_count,
      )
    : undefined;

  const rawStock = r.stockAvailabilityItems ?? r.stock_availability_items;
  const stockAvailabilityItems = Array.isArray(rawStock)
    ? rawStock
        .map(normalizeWhisperStockAvailabilityItem)
        .filter((x): x is WhisperStockAvailabilityItem => Boolean(x))
    : [];

  if (
    !internalAnalysisVi &&
    !suggestedCustomerReplyVi &&
    !intentMode &&
    !orderSnapshotCard &&
    !policyCheckResult &&
    stockAvailabilityItems.length === 0 &&
    (!customerOrders || customerOrders.length === 0)
  ) {
    return null;
  }

  const rawCitations = r.citations ?? r.ragCitations ?? r.rag_citations;
  const citations = Array.isArray(rawCitations)
    ? rawCitations
        .map(normalizeRagCitation)
        .filter((x): x is ChatRagCitationDto => Boolean(x))
    : [];

  return {
    internalAnalysisVi:
      internalAnalysisVi ||
      policyCheckResult?.summaryVi ||
      'Đã hoàn tất đối chiếu nội bộ cho phiên hỗ trợ.',
    ...(intentMode ? { intentMode } : {}),
    orderSnapshotCard,
    ...(customerOrders !== undefined ? { customerOrders } : {}),
    ...(hasCustomerOrderTotalCountField ? { customerOrderTotalCount } : {}),
    policyCheckResult,
    stockAvailabilityItems,
    suggestedCustomerReplyVi: suggestedCustomerReplyVi || '',
    citations,
    aiMutedPreserved:
      typeof (r.aiMutedPreserved ?? r.ai_muted_preserved) === 'boolean'
        ? Boolean(r.aiMutedPreserved ?? r.ai_muted_preserved)
        : true,
    mentionedOrderCodes: asStringArray(
      r.mentionedOrderCodes ?? r.mentioned_order_codes,
    ),
    visibilityLevel: asEnum(
      r.visibilityLevel ?? r.visibility_level,
      Object.values(ChatProofViewLevel),
      ChatProofViewLevel.PARTIAL_STAFF_REDACTED,
    ),
    modelUsed: asNullableStr(r.modelUsed ?? r.model_used),
    usedDeterministicFallback: Boolean(
      r.usedDeterministicFallback ?? r.used_deterministic_fallback ?? false,
    ),
    generatedAt: asNullableStr(r.generatedAt ?? r.generated_at) ?? undefined,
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
  const id = asStr(r.id).trim();
  if (!id) return null;

  const rawCitations = r.ragCitations ?? r.rag_citations_jsonb ?? r.citations;
  const ragCitations = Array.isArray(rawCitations)
    ? rawCitations
        .map(normalizeRagCitation)
        .filter((x): x is ChatRagCitationDto => Boolean(x))
    : [];

  const rawPii = r.piiMaskedTypes ?? r.pii_masked_types_jsonb;
  const piiMaskedTypes = Array.isArray(rawPii)
    ? rawPii.map((x) => String(x).trim()).filter(Boolean)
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

  const sessionId = asStr(r.sessionId ?? r.session_id);
  const rawAttachments =
    r.attachments ?? r.receiptAttachments ?? r.receipt_attachments;
  const attachments = Array.isArray(rawAttachments)
    ? rawAttachments
        .map((item) => normalizeChatReceiptAttachment(item, sessionId))
        .filter((x): x is ChatReceiptAttachment => Boolean(x))
    : undefined;

  const routingTelemetry = extractMessageRoutingTelemetry(r);
  const whisperMetadata = normalizeWhisperAssistMetadata(
    r.whisperMetadata ?? r.whisper_metadata ?? r.whisper_metadata_jsonb,
  );
  const visibility = normalizeChatMessageVisibility(
    r.visibility ??
      (whisperMetadata ? ChatMessageVisibility.INTERNAL_WHISPER : undefined),
  );

  return {
    id,
    sessionId,
    seqNo: Math.max(1, Math.round(asNum(r.seqNo ?? r.seq_no, 1))),
    senderType: asEnum(
      r.senderType ?? r.sender_type,
      Object.values(ChatSenderType),
      ChatSenderType.USER,
    ),
    senderId: asNullableStr(r.senderId ?? r.sender_id),
    senderName: asNullableStr(r.senderName ?? r.sender_name),
    visibility,
    whisperMetadata,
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
    routingTier: routingTelemetry.routingTier,
    ...(routingTelemetry.complexityReasons.length > 0
      ? { complexityReasons: routingTelemetry.complexityReasons }
      : {}),
    conversationalIntent: routingTelemetry.conversationalIntent,
    traceId: asNullableStr(r.traceId ?? r.trace_id),
    feedbackRating,
    attachments,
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
  const rawAttachments = Array.isArray(
    r.attachments ?? r.receiptAttachments ?? r.receipt_attachments,
  )
    ? ((r.attachments ?? r.receiptAttachments ?? r.receipt_attachments) as unknown[])
    : [];

  const attachments = rawAttachments
    .map((item) => normalizeChatReceiptAttachment(item, session.id))
    .filter((x): x is ChatReceiptAttachment => Boolean(x));

  const attachmentsByMessageId = new Map<string, ChatReceiptAttachment[]>();
  for (const att of attachments) {
    if (!att.messageId) continue;
    const list = attachmentsByMessageId.get(att.messageId) ?? [];
    list.push(att);
    attachmentsByMessageId.set(att.messageId, list);
  }

  const normalizedMessages = rawMsgs
    .map(normalizeChatMessage)
    .filter((x): x is ChatMessageDto => Boolean(x))
    .map((msg) => {
      const fromDetail = attachmentsByMessageId.get(msg.id) ?? [];
      if (fromDetail.length === 0) return msg;
      const existing = msg.attachments ?? [];
      const seen = new Set(existing.map((a) => a.id));
      const merged = [
        ...existing,
        ...fromDetail.filter((a) => !seen.has(a.id)),
      ];
      return { ...msg, attachments: merged };
    })
    .sort((a, b) => a.seqNo - b.seqNo);

  const rawOrderDossier = r.orderDossier ?? r.order_dossier;
  const hasExplicitNullVerifiedOrder =
    ('verifiedOrderContext' in r && r.verifiedOrderContext === null) ||
    ('verified_order_context' in r && r.verified_order_context === null);
  const serverEvictedOrder =
    hasExplicitNullVerifiedOrder &&
    (rawOrderDossier === null || rawOrderDossier === undefined);

  const topVerifiedOrderContext = serverEvictedOrder
    ? null
    : normalizeAdminVerifiedOrderProofContext(
        r.verifiedOrderContext ??
          r.verified_order_context ??
          r.verified_order_context_jsonb,
        rawOrderDossier,
      ) ??
      (session.verifiedOrderContext
        ? normalizeAdminVerifiedOrderProofContext(
            session.verifiedOrderContext,
            rawOrderDossier,
          )
        : null) ??
      (session.handoverSummary?.verifiedOrderContext
        ? normalizeAdminVerifiedOrderProofContext(
            session.handoverSummary.verifiedOrderContext,
            rawOrderDossier,
          )
        : null) ??
      attachments.find((a) => a.verifiedOrderContext?.matched)
        ?.verifiedOrderContext ??
      attachments.find((a) => a.verifiedOrderContext)?.verifiedOrderContext ??
      null;

  const topCustomerOrderProfile =
    normalizeCustomerOrderProfile(
      r.customerOrderProfile ??
        r.customer_order_profile ??
        r.customer_order_profile_jsonb,
    ) ??
    session.customerOrderProfile ??
    session.handoverSummary?.customerOrderProfile ??
    null;

  const topLegitimacyVerdict =
    normalizeCustomerLegitimacyVerdict(
      r.legitimacyVerdict ?? r.legitimacy_verdict,
    ) ??
    session.legitimacyVerdict ??
    topCustomerOrderProfile?.legitimacyVerdict ??
    session.handoverSummary?.legitimacyVerdict ??
    null;

  const fallbackSizeExchangeFromCards =
    extractSizeExchangeContextFromActionCards(normalizedMessages);
  const topSizeExchangeContext =
    normalizeSizeExchangeSessionContext(
      r.sizeExchangeContext ??
        r.size_exchange_context ??
        r.size_exchange_context_jsonb,
    ) ??
    session.sizeExchangeContext ??
    session.handoverSummary?.sizeExchangeContext ??
    fallbackSizeExchangeFromCards ??
    null;

  const topSourcePlatform = normalizeOmnichannelPlatform(
    r.sourcePlatform ?? r.source_platform ?? session.sourcePlatform,
    OmnichannelPlatform.WEB_STOREFRONT,
  );
  const topExternalThreadId =
    asNullableStr(r.externalThreadId ?? r.external_thread_id) ??
    session.externalThreadId ??
    null;
  const topExternalOrderSn =
    asNullableStr(r.externalOrderSn ?? r.external_order_sn) ??
    session.externalOrderSn ??
    null;
  const topReplyWindowExpiresAt =
    asNullableStr(r.replyWindowExpiresAt ?? r.reply_window_expires_at) ??
    session.replyWindowExpiresAt ??
    null;
  const rawTopFrustrationScore = asNullableNum(
    r.frustrationScore ?? r.frustration_score,
  );
  const topFrustrationScore =
    rawTopFrustrationScore !== null
      ? Math.min(100, Math.max(0, rawTopFrustrationScore))
      : (session.frustrationScore ?? null);
  const topFrustrationLevel =
    normalizeFrustrationLevelValue(r.frustrationLevel ?? r.frustration_level) ??
    session.frustrationLevel ??
    null;
  const topFraudClusterRisk =
    normalizeFraudClusterRiskValue(r.fraudClusterRisk ?? r.fraud_cluster_risk) ??
    session.fraudClusterRisk ??
    null;

  const enrichedSession: ChatSessionDto = {
    ...session,
    sourcePlatform: topSourcePlatform,
    externalThreadId: topExternalThreadId,
    externalOrderSn: topExternalOrderSn,
    replyWindowExpiresAt: topReplyWindowExpiresAt,
    frustrationScore: topFrustrationScore,
    frustrationLevel: topFrustrationLevel,
    fraudClusterRisk: topFraudClusterRisk,
    ...(serverEvictedOrder
      ? {
          verifiedOrderContext: null,
          attributedOrderCode: null,
          ...(session.handoverSummary
            ? {
                handoverSummary: {
                  ...session.handoverSummary,
                  verifiedOrderContext: null,
                  orderCode: null,
                },
              }
            : {}),
        }
      : topVerifiedOrderContext
        ? { verifiedOrderContext: topVerifiedOrderContext }
        : {}),
    ...(topCustomerOrderProfile && !session.customerOrderProfile
      ? { customerOrderProfile: topCustomerOrderProfile }
      : {}),
    ...(topLegitimacyVerdict && !session.legitimacyVerdict
      ? { legitimacyVerdict: topLegitimacyVerdict }
      : {}),
    ...(topSizeExchangeContext && !session.sizeExchangeContext
      ? { sizeExchangeContext: topSizeExchangeContext }
      : {}),
  };

  return {
    session: enrichedSession,
    messages: normalizedMessages,
    toolTraces: rawTraces
      .map(normalizeToolTrace)
      .filter((x): x is ChatToolTraceDto => Boolean(x)),
    handoverEvents: rawHandovers
      .map(normalizeHandoverEvent)
      .filter((x): x is ChatHandoverEventDto => Boolean(x)),
    feedbackAnnotations: rawFeedbacks
      .map(normalizeFeedbackAnnotation)
      .filter((x): x is ChatFeedbackAnnotationDto => Boolean(x)),
    attachments,
    sourcePlatform: topSourcePlatform,
    externalThreadId: topExternalThreadId,
    externalOrderSn: topExternalOrderSn,
    replyWindowExpiresAt: topReplyWindowExpiresAt,
    frustrationScore: topFrustrationScore,
    frustrationLevel: topFrustrationLevel,
    fraudClusterRisk: topFraudClusterRisk,
    ...(serverEvictedOrder
      ? { verifiedOrderContext: null }
      : topVerifiedOrderContext !== null
        ? { verifiedOrderContext: topVerifiedOrderContext }
        : {}),
    ...(topCustomerOrderProfile !== null
      ? { customerOrderProfile: topCustomerOrderProfile }
      : {}),
    ...(topLegitimacyVerdict !== null
      ? { legitimacyVerdict: topLegitimacyVerdict }
      : {}),
    ...(topSizeExchangeContext !== null
      ? { sizeExchangeContext: topSizeExchangeContext }
      : {}),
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
    waitingEvidenceSessions: Math.max(
      0,
      Math.round(
        asNum(r.waitingEvidenceSessions ?? r.waiting_evidence_sessions, 0),
      ),
    ),
    autoResolvedSessions: Math.max(
      0,
      Math.round(asNum(r.autoResolvedSessions ?? r.auto_resolved_sessions, 0)),
    ),
    slaBreachedSessions: Math.max(
      0,
      Math.round(asNum(r.slaBreachedSessions ?? r.sla_breached_sessions, 0)),
    ),
    slaWarningSessions: Math.max(
      0,
      Math.round(asNum(r.slaWarningSessions ?? r.sla_warning_sessions, 0)),
    ),
    autoClosedInactiveSessions: Math.max(
      0,
      Math.round(
        asNum(
          r.autoClosedInactiveSessions ?? r.auto_closed_inactive_sessions,
          0,
        ),
      ),
    ),
    totalOnlineAgents: Math.max(
      0,
      Math.round(asNum(r.totalOnlineAgents ?? r.total_online_agents, 0)),
    ),
    totalAgentWipActive: Math.max(
      0,
      Math.round(asNum(r.totalAgentWipActive ?? r.total_agent_wip_active, 0)),
    ),
    totalAgentWipCapacity: Math.max(
      0,
      Math.round(
        asNum(r.totalAgentWipCapacity ?? r.total_agent_wip_capacity, 0),
      ),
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

export function normalizeAgentWorkload(
  rawInput: unknown,
): ChatAgentWorkloadDto | null {
  const r = asRec(rawInput);
  if (!r) return null;
  const agentId = asStr(r.agentId ?? r.agent_id).trim();
  if (!agentId) return null;

  const wipCap = Math.min(
    MAX_AGENT_WIP_CAP,
    Math.max(1, Math.round(asNum(r.wipCap ?? r.wip_cap, DEFAULT_AGENT_WIP_CAP))),
  );
  const activeWipCount = Math.max(
    0,
    Math.round(asNum(r.activeWipCount ?? r.active_wip_count, 0)),
  );
  const rawAvailable = asNullableNum(r.availableSlots ?? r.available_slots);
  const status = asEnum(
    r.status,
    Object.values(ChatAgentPresenceStatus),
    ChatAgentPresenceStatus.OFFLINE,
  );
  const availableSlots =
    rawAvailable !== null
      ? Math.max(0, Math.round(rawAvailable))
      : status === ChatAgentPresenceStatus.ONLINE
        ? Math.max(0, wipCap - activeWipCount)
        : 0;

  return {
    agentId,
    agentName:
      asStr(r.agentName ?? r.agent_name).trim() ||
      asNullableStr(r.agentEmail ?? r.agent_email) ||
      agentId,
    agentEmail: asNullableStr(r.agentEmail ?? r.agent_email),
    role: asNullableStr(r.role),
    status,
    activeWipCount,
    wipCap,
    availableSlots,
    channelScope: asEnum(
      r.channelScope ?? r.channel_scope,
      Object.values(ChatAgentChannelScope),
      ChatAgentChannelScope.STOREFRONT_ONLY,
    ),
    lastAssignedAt: asNullableStr(r.lastAssignedAt ?? r.last_assigned_at),
    lastHeartbeatAt: asNullableStr(r.lastHeartbeatAt ?? r.last_heartbeat_at),
  };
}

export function normalizeAgentRosterSummary(
  rawInput: unknown,
): ChatAgentRosterSummaryDto | null {
  const r = asRec(rawInput);
  if (!r) return null;

  const rawAgents = Array.isArray(r.agents) ? r.agents : [];
  const agents = rawAgents
    .map(normalizeAgentWorkload)
    .filter((item): item is ChatAgentWorkloadDto => Boolean(item));

  const defaultWipCap = Math.min(
    MAX_AGENT_WIP_CAP,
    Math.max(
      1,
      Math.round(
        asNum(r.defaultWipCap ?? r.default_wip_cap, DEFAULT_AGENT_WIP_CAP),
      ),
    ),
  );
  const computedOnline = agents.filter(
    (a) => a.status === ChatAgentPresenceStatus.ONLINE,
  );
  const computedAway = agents.filter(
    (a) => a.status === ChatAgentPresenceStatus.AWAY,
  );
  const computedActiveWip = agents.reduce((acc, a) => acc + a.activeWipCount, 0);
  const computedCapacity = computedOnline.reduce((acc, a) => acc + a.wipCap, 0);
  const computedAvailable = computedOnline.reduce(
    (acc, a) => acc + a.availableSlots,
    0,
  );

  return {
    defaultWipCap,
    totalOnlineAgents: Math.max(
      0,
      Math.round(
        asNum(
          r.totalOnlineAgents ?? r.total_online_agents,
          computedOnline.length,
        ),
      ),
    ),
    totalAwayAgents: Math.max(
      0,
      Math.round(
        asNum(r.totalAwayAgents ?? r.total_away_agents, computedAway.length),
      ),
    ),
    totalActiveWip: Math.max(
      0,
      Math.round(
        asNum(r.totalActiveWip ?? r.total_active_wip, computedActiveWip),
      ),
    ),
    totalWipCapacity: Math.max(
      0,
      Math.round(
        asNum(r.totalWipCapacity ?? r.total_wip_capacity, computedCapacity),
      ),
    ),
    totalAvailableSlots: Math.max(
      0,
      Math.round(
        asNum(
          r.totalAvailableSlots ?? r.total_available_slots,
          computedAvailable,
        ),
      ),
    ),
    agents,
  };
}


export interface MessageRoutingTelemetry {
  routingTier: ChatModelRoutingTier | null;
  complexityReasons: string[];
  conversationalIntent: string | null;
}

export function normalizeChatModelRoutingTier(
  rawInput: unknown,
): ChatModelRoutingTier | null {
  if (typeof rawInput !== 'string') return null;
  const upper = rawInput.trim().toUpperCase();
  return (ALL_CHAT_MODEL_ROUTING_TIERS as readonly string[]).includes(upper)
    ? (upper as ChatModelRoutingTier)
    : null;
}

export function normalizeComplexityReasons(rawInput: unknown): string[] {
  if (!Array.isArray(rawInput)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of rawInput) {
    if (typeof item !== 'string') continue;
    const cleaned = item.trim().slice(0, 160);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= 12) break;
  }
  return out;
}

export function normalizeConversationalIntent(
  rawInput: unknown,
): string | null {
  if (typeof rawInput !== 'string') return null;
  const trimmed = rawInput.trim().slice(0, 96);
  if (!trimmed) return null;
  const upper = trimmed.toUpperCase();
  if (
    (Object.values(ConversationalIntentCategory) as string[]).includes(upper)
  ) {
    return upper;
  }
  return trimmed;
}

/**
 * Extracts Adaptive Model Router telemetry (`routingTier`, `complexityReasons`,
 * `conversationalIntent`) from either top-level message DTO fields or nested
 * `securityFlags` / `security_flags_jsonb` / `metadata` containers (camelCase & snake_case).
 */
export function extractMessageRoutingTelemetry(
  rawInput: unknown,
): MessageRoutingTelemetry {
  const r = asRec(rawInput);
  if (!r) {
    return {
      routingTier: null,
      complexityReasons: [],
      conversationalIntent: null,
    };
  }

  const secRec = asRec(r.securityFlags ?? r.security_flags_jsonb);
  const metaRec = asRec(r.metadata);
  const routerRec =
    asRec(r.routingTelemetry ?? r.routing_telemetry ?? r.modelRouter) ??
    asRec(
      secRec?.routingTelemetry ??
        secRec?.routing_telemetry ??
        secRec?.modelRouter,
    );

  const sources = [r, secRec, routerRec, metaRec].filter(
    (src): src is Record<string, unknown> => Boolean(src),
  );

  let routingTier: ChatModelRoutingTier | null = null;
  for (const src of sources) {
    const candidate = normalizeChatModelRoutingTier(
      src.routingTier ?? src.routing_tier,
    );
    if (candidate) {
      routingTier = candidate;
      break;
    }
  }

  let complexityReasons: string[] = [];
  for (const src of sources) {
    const candidate = normalizeComplexityReasons(
      src.complexityReasons ?? src.complexity_reasons,
    );
    if (candidate.length > 0) {
      complexityReasons = candidate;
      break;
    }
  }

  let conversationalIntent: string | null = null;
  for (const src of sources) {
    const candidate = normalizeConversationalIntent(
      src.conversationalIntent ?? src.conversational_intent,
    );
    if (candidate) {
      conversationalIntent = candidate;
      break;
    }
  }

  return {
    routingTier,
    complexityReasons,
    conversationalIntent,
  };
}

export function resolveMessageRoutingTelemetry(
  message: ChatMessageDto | null | undefined,
): MessageRoutingTelemetry {
  if (!message) {
    return {
      routingTier: null,
      complexityReasons: [],
      conversationalIntent: null,
    };
  }
  return extractMessageRoutingTelemetry(message);
}


export function normalizeChatSessionIntegrityAudit(
  rawInput: unknown,
): ChatSessionIntegrityAuditDto | null {
  const root = asRec(rawInput);
  if (!root) return null;
  const r = asRec(root.data) ?? root;

  const sessionId = asStr(r.sessionId ?? r.session_id);
  if (!sessionId) return null;

  const encryptionVersion = Math.max(
    0,
    Math.round(asNum(r.encryptionVersion ?? r.encryption_version, 0)),
  );
  const cryptoShreddedAt = asNullableStr(
    r.cryptoShreddedAt ?? r.crypto_shredded_at,
  );
  const cryptoShredded = Boolean(
    r.cryptoShredded ?? r.crypto_shredded ?? Boolean(cryptoShreddedAt),
  );
  const storageEncrypted = Boolean(
    r.storageEncrypted ??
      r.storage_encrypted ??
      (encryptionVersion >= 1 && !cryptoShredded),
  );

  const rawReason = asStr(r.reason).trim().toUpperCase();
  const reason: ChatIntegrityChainReason = (
    ALL_CHAT_INTEGRITY_CHAIN_REASONS as readonly string[]
  ).includes(rawReason)
    ? (rawReason as ChatIntegrityChainReason)
    : cryptoShredded
      ? ChatIntegrityChainReason.CRYPTO_SHREDDED
      : r.valid
        ? ChatIntegrityChainReason.VALID
        : ChatIntegrityChainReason.HASH_MISMATCH;

  const rawKeyVersion = asNullableNum(r.keyVersion ?? r.key_version);
  const keyVersion =
    rawKeyVersion !== null && rawKeyVersion >= 1
      ? Math.round(rawKeyVersion)
      : undefined;

  const rawBrokenSeq = asNullableNum(r.brokenAtSeqNo ?? r.broken_at_seq_no);
  const brokenAtSeqNo =
    rawBrokenSeq !== null && rawBrokenSeq >= 0
      ? Math.round(rawBrokenSeq)
      : null;

  return {
    sessionId,
    sessionCode: asNullableStr(r.sessionCode ?? r.session_code),
    encryptionVersion,
    storageEncrypted,
    cryptoShredded,
    cryptoShreddedAt,
    ...(keyVersion !== undefined ? { keyVersion } : {}),
    valid: Boolean(r.valid),
    totalMessages: Math.max(
      0,
      Math.round(asNum(r.totalMessages ?? r.total_messages, 0)),
    ),
    verifiedMessages: Math.max(
      0,
      Math.round(asNum(r.verifiedMessages ?? r.verified_messages, 0)),
    ),
    legacyUnchainedMessages: Math.max(
      0,
      Math.round(
        asNum(r.legacyUnchainedMessages ?? r.legacy_unchained_messages, 0),
      ),
    ),
    brokenAtMessageId: asNullableStr(
      r.brokenAtMessageId ?? r.broken_at_message_id,
    ),
    brokenAtSeqNo,
    reason,
    checkedAt: asStr(r.checkedAt ?? r.checked_at, new Date().toISOString()),
  };
}

// ============================================================================
// Stage U5 (CHK-17 & CHK-18): Unified 5-Platform Omnichannel CSKH Desk Helpers
// Platform Badges, 24h/48h Reply Window SLA, Frustration Thermal Indicator &
// Damage-Proof Forensics (Shades-of-Gray + CIELAB + Localized Seam ELA)
// ============================================================================


export function normalizeFraudClusterRiskValue(
  raw: unknown,
): FraudClusterRiskLevel | null {
  if (typeof raw !== 'string') return null;
  const upper = raw.trim().toUpperCase();
  if (upper === FraudClusterRiskLevel.HIGH_CLUSTER_RISK) {
    return FraudClusterRiskLevel.HIGH_CLUSTER_RISK;
  }
  if (upper === FraudClusterRiskLevel.WATCH) {
    return FraudClusterRiskLevel.WATCH;
  }
  if (upper === FraudClusterRiskLevel.NONE) {
    return FraudClusterRiskLevel.NONE;
  }
  return null;
}

export function normalizeDamageProofForensicsReport(
  rawInput: unknown,
): DamageProofForensicsReport | null {
  const r = asRec(rawInput);
  if (!r) return null;

  const direct = DamageProofForensicsReportSchema.safeParse(r);
  if (direct.success) {
    return direct.data;
  }

  const rawVerdict = asNullableStr(
    r.skuMatchVerdict ?? r.sku_match_verdict,
  )?.toUpperCase();
  const rawElaFlag = asNullableStr(
    r.elaAdvisoryFlag ?? r.ela_advisory_flag,
  )?.toUpperCase();
  if (!rawVerdict || !rawElaFlag) {
    return null;
  }

  const rawOptions = Array.isArray(
    r.recommendedResolutionOptions ?? r.recommended_resolution_options,
  )
    ? ((r.recommendedResolutionOptions ??
        r.recommended_resolution_options) as unknown[])
    : [];

  const normalizedOptions: DamageProofResolutionOption[] = rawOptions
    .map((item): DamageProofResolutionOption | null => {
      const opt = asRec(item);
      if (!opt) return null;
      const rawCode = asNullableStr(
        opt.optionCode ?? opt.option_code,
      )?.toUpperCase();
      if (
        !rawCode ||
        !(
          Object.values(DamageProofResolutionOptionType) as string[]
        ).includes(rawCode)
      ) {
        return null;
      }
      const labelVi = asStr(opt.labelVi ?? opt.label_vi).trim();
      const rationaleVi = asStr(opt.rationaleVi ?? opt.rationale_vi).trim();
      if (!labelVi || !rationaleVi) return null;
      const voucherRaw = asNullableNum(
        opt.voucherAmountVnd ?? opt.voucher_amount_vnd,
      );
      const shippingRaw = asNullableNum(
        opt.estimatedTwoWayShippingVnd ?? opt.estimated_two_way_shipping_vnd,
      );
      return {
        optionCode: rawCode as DamageProofResolutionOption['optionCode'],
        labelVi,
        rationaleVi,
        voucherAmountVnd:
          voucherRaw !== null && voucherRaw >= 0
            ? Math.round(voucherRaw)
            : null,
        estimatedTwoWayShippingVnd:
          shippingRaw !== null && shippingRaw >= 0
            ? Math.round(shippingRaw)
            : null,
        quarantineDisposition: Boolean(
          opt.quarantineDisposition ?? opt.quarantine_disposition ?? false,
        ),
        isMarginOptimal: Boolean(
          opt.isMarginOptimal ?? opt.is_margin_optimal ?? false,
        ),
        hitlApprovalRequired: true,
      };
    })
    .filter((x): x is DamageProofResolutionOption => Boolean(x));

  const deltaERaw = asNullableNum(
    r.cielabChromaDeltaE ?? r.cielab_chroma_delta_e,
  );
  const elaRatioRaw = asNullableNum(
    r.localizedElaRatio ?? r.localized_ela_ratio,
  );
  const latencyRaw = asNullableNum(
    r.processingLatencyMs ?? r.processing_latency_ms,
  );

  const candidate = {
    whiteBalanceNormalized: Boolean(
      r.whiteBalanceNormalized ?? r.white_balance_normalized ?? false,
    ),
    matchedSkuCode: asNullableStr(r.matchedSkuCode ?? r.matched_sku_code),
    cielabChromaDeltaE:
      deltaERaw !== null && deltaERaw >= 0 ? deltaERaw : null,
    skuMatchVerdict: rawVerdict,
    localizedElaRatio:
      elaRatioRaw !== null && elaRatioRaw >= 0 ? elaRatioRaw : 1,
    elaAdvisoryFlag: rawElaFlag,
    recommendedResolutionOptions: normalizedOptions,
    hitlOnlyNoAutoReject: true as const,
    summaryVi: asNullableStr(r.summaryVi ?? r.summary_vi),
    ...(latencyRaw !== null && latencyRaw >= 0
      ? { processingLatencyMs: latencyRaw }
      : {}),
    ...(asNullableStr(r.analyzedAt ?? r.analyzed_at)
      ? { analyzedAt: asNullableStr(r.analyzedAt ?? r.analyzed_at)! }
      : {}),
  };

  const parsed = DamageProofForensicsReportSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}
