import { randomUUID } from 'node:crypto';
import {
  ChatCryptoEngine,
  enforceFactConsistencyGuard,
  enforceHandoverHarnessPolicy,
  evaluateFrustrationTrajectory,
  redactRestrictedFields,
  type FrustrationTrajectoryEvaluation,
} from '@atelier/ai-harness';
import {
  AbuseRestrictionLevel,
  AbuseStrikeSnapshotSchema,
  CHAT_SOCKET_EVENTS,
  ChatAttachmentType,
  ChatChannel,
  ChatComplaintCategory,
  ChatErpVerificationStatus,
  ChatImageProofCategory,
  ChatImageProofCategorySchema,
  ChatProofViewLevel,
  ChatProofViewLevelSchema,
  ChatRagStatus,
  ChatSenderType,
  ChatSessionStatus,
  CustomerLegitimacyVerdict,
  CustomerLegitimacyVerdictSchema,
  CustomerOrderProfileSchema,
  DamageProofElaAdvisoryFlag,
  DamageProofForensicsReportSchema,
  DamageProofSkuMatchVerdict,
  ErpReceiptCrossCheckMatchStatus,
  ErpReceiptCrossCheckSchema,
  ErrorCode,
  ExtractedPurchaseReferencesSchema,
  FrustrationLevel,
  FrustrationTrajectorySchema,
  OmnichannelPlatform,
  ReceiptDocumentClass,
  ReceiptForensicsVerdict,
  ReceiptMissingRequiredField,
  ReceiptOcrMode,
  ReceiptSemanticExtractionSchema,
  ReceiptVerificationOutcome,
  Role,
  VerifiedOrderProofContextSchema,
  computePhashLshBands,
  formatVnd as formatVndVi,
  toIso,
  type AbuseStrikeSnapshot,
  type AdminChatbotTabCounts,
  type ChatHandoverEventDTO,
  type ChatHandoverSummaryCard,
  type ChatMessageDTO,
  type ChatRagCitationDTO,
  type ChatReceiptAttachment,
  type ChatSessionDTO,
  type ChatSilentErpContext,
  type CustomerOrderProfile,
  type DamageProofForensicsReport,
  type ErpReceiptCrossCheck,
  type ExtractedPurchaseReferences,
  type FrustrationTrajectory,
  type FrustrationTrajectoryPoint,
  type ReceiptOcrExtracted,
  type ReceiptSemanticExtraction,
  type ReceiptVerificationSummary,
  type VerifiedOrderProofContext,
} from '@atelier/contracts';
import type { Logger } from '@atelier/observability';
import type { FraudRingAndDossierService } from '../fraud-ring-and-dossier.service.js';
import type { CopilotRagService, RagVectorDbClient } from '../rag-service.js';
import {
  isOrderCancelledStatus,
  isOrderPendingPaymentStatus,
  isPaymentPaidStatus,
  parseJsonValue,
  parsePgTextArray as parseTextArray,
} from '../shared/bff-order-stock-hydrator.js';
import {
  SENSITIVE_OR_INVALID_IMAGE_REPLY_VI,
  UNMATCHED_ORDER_PROOF_REPLY_VI,
  formatLegitimatePickOrderReplyVi,
  formatUnownedOrFabricatedOrderReplyVi,
  formatUnverifiedGuestOrderClaimReplyVi,
  formatVerifiedOrderProofReplyVi,
  formatZeroOrderAccountReplyVi,
  shouldEscalateToHumanAgent,
} from '../smart-handover-gate.js';
import type {
  AppendMessageTxParams,
  ChatSessionErrorCode,
  EmitRealtimeEventParams,
  MessageDbRow,
  SessionDbRow,
} from './chat-row-mappers.js';

export const SHREDDED_ATTACHMENT_OBJECT_KEY = '__SHREDDED__';
export const DUPLICATE_RECEIPT_HAMMING_THRESHOLD = 6;

export const MANUAL_RECONCILIATION_PENDING_OUTCOMES: ReadonlySet<string> = new Set([
  ReceiptVerificationOutcome.MANUAL_VERIFY_NEEDED,
  'MANUAL_RECONCILIATION_REQUIRED',
  ReceiptVerificationOutcome.AMOUNT_DISCREPANCY_REVIEW,
]);

export const ALL_PENDING_RECEIPT_OUTCOMES: ReadonlySet<string> = new Set([
  ReceiptVerificationOutcome.MANUAL_VERIFY_NEEDED,
  'MANUAL_RECONCILIATION_REQUIRED',
  ReceiptVerificationOutcome.AMOUNT_DISCREPANCY_REVIEW,
  'CLARIFICATION_IN_PROGRESS',
  'MISSING_ORDER_REF',
]);

export const CLOSED_OR_TERMINAL_CHAT_STATUSES: ReadonlySet<string> = new Set([
  ChatSessionStatus.RESOLVED,
  ChatSessionStatus.AUTO_RESOLVED,
  ChatSessionStatus.FLAGGED_ABUSE,
  ChatSessionStatus.ARCHIVED,
]);

export interface ReceiptAttachmentDbRow {
  id: string;
  session_id: string;
  message_id: string | null;
  attachment_type: string;
  order_code: string | null;
  minio_bucket: string;
  minio_object_key: string;
  mime_type: string;
  byte_size: number | string;
  phash_hex: string;
  phash_lsh_bands?: string[] | string | null;
  duplicate_of_attachment_id: string | null;
  duplicate_of_order_code?: string | null;
  phash_hamming_distance: number | string | null;
  exif_suspicious: boolean;
  exif_flags_jsonb: unknown;
  ocr_mode: string;
  ocr_extracted_jsonb: unknown;
  redacted_box_count: number | string;
  expected_amount_vnd: number | string | null;
  amount_discrepancy_vnd: number | string | null;
  forensics_verdict: string;
  quality_issue?: string | null;
  quality_score?: number | string | null;
  receipt_extraction_jsonb?: unknown;
  erp_receipt_cross_check_jsonb?: unknown;
  image_category?: string | null;
  pii_redacted?: boolean | null;
  redacted_regions_json?: unknown;
  detected_rotation_deg?: number | string | null;
  verified_order_context_json?: unknown;
  original_private_object_key?: string | null;
  original_private_bucket?: string | null;
  redacted_url?: string | null;
  view_level?: string | null;
  is_incomplete_or_cropped?: boolean | null;
  redacted_fields_jsonb?: unknown;
  reconciliation_diff_vnd?: number | string | null;
  badge_label_vi?: string | null;
  created_at: string | Date;
}

export interface NormalizedSilentErpContext {
  orderCode: string | null;
  orderStatus: string | null;
  paymentMethod: string | null;
  paymentStatus: string | null;
  orderTotalVnd: number | null;
  paidAmountVnd: number | null;
  discrepancyVnd: number | null;
  isLatePaymentNeedsRefund: boolean;
  sepaySyncedNow: boolean;
  erpVerificationStatus: ChatErpVerificationStatus | null;
  complaintCategory: ChatComplaintCategory | null;
}

export type NormalizedChatMessageAttachment = ChatReceiptAttachment & {
  attachmentId: string;
  category: ChatImageProofCategory | null;
  redactedUrl: string;
};

export function toNullableNumber(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function parseWithSchema<T>(
  schema: { safeParse(val: unknown): { success: boolean; data?: T } },
  raw: unknown,
): T | null {
  if (raw === null || raw === undefined) return null;
  const parsed = schema.safeParse(raw);
  return parsed.success ? (parsed.data ?? null) : null;
}

export function hammingDistance64Hex(a: string, b: string): number {
  const cleanA = (a || '').trim().toLowerCase();
  const cleanB = (b || '').trim().toLowerCase();
  if (!/^[0-9a-f]{16}$/.test(cleanA) || !/^[0-9a-f]{16}$/.test(cleanB)) {
    return 64;
  }
  let xor = BigInt(`0x${cleanA}`) ^ BigInt(`0x${cleanB}`);
  let distance = 0;
  while (xor > 0n) {
    distance += Number(xor & 1n);
    xor >>= 1n;
  }
  return distance;
}

export function isPaidButCancelledErp(
  erp: NormalizedSilentErpContext | null | undefined,
): boolean {
  if (!erp) return false;
  if (erp.erpVerificationStatus === ChatErpVerificationStatus.PAID_BUT_CANCELLED) {
    return true;
  }
  return (
    isPaymentPaidStatus(erp.paymentStatus) &&
    (isOrderCancelledStatus(erp.orderStatus) || isOrderPendingPaymentStatus(erp.orderStatus))
  );
}

export function normalizeSilentErpContext(input?: {
  complaintCategory?: ChatComplaintCategory | null;
  orderCode?: string | null;
  orderStatus?: string | null;
  paymentStatus?: string | null;
  orderTotalVnd?: number | null;
  erpVerificationStatus?: ChatErpVerificationStatus | null;
  erpContext?: ChatSilentErpContext | null;
}): NormalizedSilentErpContext {
  const ctx = input?.erpContext ?? null;
  const orderCodeRaw = input?.orderCode ?? ctx?.orderCode ?? null;
  const orderCode =
    typeof orderCodeRaw === 'string' && orderCodeRaw.trim()
      ? orderCodeRaw.trim().toUpperCase()
      : null;

  const orderStatusRaw = input?.orderStatus ?? ctx?.orderStatus ?? null;
  const orderStatus =
    typeof orderStatusRaw === 'string' && orderStatusRaw.trim()
      ? orderStatusRaw.trim().toUpperCase()
      : null;

  const paymentStatusRaw = input?.paymentStatus ?? ctx?.paymentStatus ?? null;
  const paymentStatus =
    typeof paymentStatusRaw === 'string' && paymentStatusRaw.trim()
      ? paymentStatusRaw.trim().toUpperCase()
      : null;

  const paymentMethodRaw = ctx?.paymentMethod ?? null;
  const paymentMethod =
    typeof paymentMethodRaw === 'string' && paymentMethodRaw.trim()
      ? paymentMethodRaw.trim().toUpperCase()
      : null;

  const rawTotal = input?.orderTotalVnd ?? ctx?.orderTotalVnd ?? null;
  const orderTotalVnd =
    rawTotal !== null && rawTotal !== undefined && Number.isFinite(Number(rawTotal))
      ? Math.max(0, Math.round(Number(rawTotal)))
      : null;

  const rawPaid = ctx?.paidAmountVnd ?? null;
  const paidAmountVnd =
    rawPaid !== null && rawPaid !== undefined && Number.isFinite(Number(rawPaid))
      ? Math.max(0, Math.round(Number(rawPaid)))
      : null;

  const rawDisc = ctx?.discrepancyVnd ?? null;
  const discrepancyVnd =
    rawDisc !== null && rawDisc !== undefined && Number.isFinite(Number(rawDisc))
      ? Math.round(Number(rawDisc))
      : null;

  let erpVerificationStatus: ChatErpVerificationStatus | null =
    input?.erpVerificationStatus ?? ctx?.erpVerificationStatus ?? null;
  if (
    isPaymentPaidStatus(paymentStatus) &&
    (isOrderCancelledStatus(orderStatus) || isOrderPendingPaymentStatus(orderStatus))
  ) {
    erpVerificationStatus = ChatErpVerificationStatus.PAID_BUT_CANCELLED;
  } else if (!erpVerificationStatus) {
    if (discrepancyVnd !== null && discrepancyVnd !== 0) {
      erpVerificationStatus = ChatErpVerificationStatus.AMOUNT_MISMATCH;
    } else if (
      isPaymentPaidStatus(paymentStatus) &&
      orderStatus &&
      !isOrderCancelledStatus(orderStatus) &&
      !isOrderPendingPaymentStatus(orderStatus)
    ) {
      erpVerificationStatus = ChatErpVerificationStatus.MATCHED_OK;
    } else if (orderCode || orderStatus || paymentStatus) {
      erpVerificationStatus = ChatErpVerificationStatus.UNVERIFIED;
    }
  }

  let complaintCategory: ChatComplaintCategory | null = input?.complaintCategory ?? null;
  if (!complaintCategory && erpVerificationStatus === ChatErpVerificationStatus.PAID_BUT_CANCELLED) {
    complaintCategory = ChatComplaintCategory.PAID_BUT_CANCELLED;
  }

  return {
    orderCode,
    orderStatus,
    paymentMethod,
    paymentStatus,
    orderTotalVnd,
    paidAmountVnd,
    discrepancyVnd,
    isLatePaymentNeedsRefund: Boolean(ctx?.isLatePaymentNeedsRefund),
    sepaySyncedNow: Boolean(ctx?.sepaySyncedNow),
    erpVerificationStatus,
    complaintCategory,
  };
}

export function hasPendingManualReconciliationOnRow(row: {
  status?: string | null;
  receipt_verification_outcome?: string | null;
}): boolean {
  const statusStr = String(row.status ?? '').trim().toUpperCase();
  if (CLOSED_OR_TERMINAL_CHAT_STATUSES.has(statusStr)) {
    return false;
  }
  const outcomeStr = row.receipt_verification_outcome
    ? String(row.receipt_verification_outcome).trim().toUpperCase()
    : null;
  return Boolean(outcomeStr && MANUAL_RECONCILIATION_PENDING_OUTCOMES.has(outcomeStr));
}

const RECEIPT_MISSING_FIELD_LABELS_VI: Record<ReceiptMissingRequiredField, string> = {
  [ReceiptMissingRequiredField.FINANCIAL_LAYOUT]:
    'bố cục biên lai ngân hàng/ví điện tử',
  [ReceiptMissingRequiredField.AMOUNT]: 'số tiền giao dịch',
  [ReceiptMissingRequiredField.TRANSACTION_STATUS]: 'trạng thái giao dịch',
  [ReceiptMissingRequiredField.ORDER_OR_TX_REF]: 'mã tham chiếu / mã đơn hàng',
};

export function formatSignedVndVi(delta: number): string {
  const rounded = Math.round(delta);
  if (rounded > 0) return `+${formatVndVi(rounded)}`;
  if (rounded < 0) return `-${formatVndVi(Math.abs(rounded))}`;
  return '0₫';
}

export function formatCooldownTimestampVi(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return null;
  return new Intl.DateTimeFormat('vi-VN', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(dt);
}

export function normalizeAbuseRestrictionLevelValue(
  raw: unknown,
  fallback: AbuseRestrictionLevel = AbuseRestrictionLevel.NONE,
): AbuseRestrictionLevel {
  if (typeof raw !== 'string') return fallback;
  const upper = raw.trim().toUpperCase();
  return (Object.values(AbuseRestrictionLevel) as string[]).includes(upper)
    ? (upper as AbuseRestrictionLevel)
    : fallback;
}

export function normalizeReceiptVerificationOutcomeValue(
  raw: unknown,
): ReceiptVerificationOutcome | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const upper = raw.trim().toUpperCase();
  return (Object.values(ReceiptVerificationOutcome) as string[]).includes(upper)
    ? (upper as ReceiptVerificationOutcome)
    : null;
}

export function normalizeReceiptForensicsVerdictNullable(
  raw: unknown,
): ReceiptForensicsVerdict | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const upper = raw.trim().toUpperCase();
  return (Object.values(ReceiptForensicsVerdict) as string[]).includes(upper)
    ? (upper as ReceiptForensicsVerdict)
    : null;
}

export function isSessionAbuseBlockedForEscalation(params: {
  status?: string | null;
  abuseRestrictionLevel?: AbuseRestrictionLevel | null;
  receiptVerificationOutcome?: ReceiptVerificationOutcome | null;
}): boolean {
  return (
    params.status === ChatSessionStatus.FLAGGED_ABUSE ||
    params.abuseRestrictionLevel === AbuseRestrictionLevel.UPLOAD_COOLDOWN ||
    params.abuseRestrictionLevel === AbuseRestrictionLevel.SESSION_LOCKED ||
    params.receiptVerificationOutcome === ReceiptVerificationOutcome.FRAUD_OR_ABUSE_BLOCKED
  );
}

export function formatOrderCodeHash(orderCode: string | null | undefined): string {
  const clean = orderCode?.trim().replace(/^#/, '').toUpperCase() ?? '';
  return clean ? `#${clean}` : 'đơn hàng';
}

function buildReceiptSummaryTextVi(params: {
  outcome: ReceiptVerificationOutcome | null;
  latestVerdict: ReceiptForensicsVerdict | null;
  matchStatus: ErpReceiptCrossCheckMatchStatus | null;
  extractedAmountVnd: number | null;
  expectedOrderTotalVnd: number | null;
  amountDeltaVnd: number | null;
  matchedOrderCode: string | null;
  bankOrWalletName: string | null;
  receiverAccountLast4: string | null;
  clarificationTurnsUsed: number;
  maxClarificationTurns: number;
  abuseRestrictionLevel: AbuseRestrictionLevel;
}): string | null {
  const orderTag = params.matchedOrderCode
    ? `#${params.matchedOrderCode.trim().replace(/^#/, '').toUpperCase()}`
    : null;
  const bankPart = params.bankOrWalletName?.trim() || 'ngân hàng';
  const last4Part =
    params.receiverAccountLast4 && /^\d{4}$/.test(params.receiverAccountLast4)
      ? ` (*${params.receiverAccountLast4})`
      : '';

  if (params.outcome === ReceiptVerificationOutcome.VERIFIED_MATCH) {
    const amountStr =
      params.extractedAmountVnd !== null
        ? formatVndVi(params.extractedAmountVnd)
        : params.expectedOrderTotalVnd !== null
          ? formatVndVi(params.expectedOrderTotalVnd)
          : 'số tiền thanh toán';
    return `✓ Biên lai ${bankPart}${last4Part} khớp ${amountStr} với đơn ${orderTag ?? 'của khách'}`.slice(
      0,
      500,
    );
  }

  if (params.outcome === ReceiptVerificationOutcome.ALREADY_PAID_AUTO_RESOLVED) {
    const amountVal = params.expectedOrderTotalVnd ?? params.extractedAmountVnd;
    const amountClause = amountVal !== null ? ` (${formatVndVi(amountVal)})` : '';
    return `✓ Đơn ${orderTag ?? 'của khách'} đã thanh toán đủ${amountClause} trên ERP — AI đã tự giải quyết`.slice(
      0,
      500,
    );
  }

  if (params.outcome === ReceiptVerificationOutcome.AMOUNT_DISCREPANCY_REVIEW) {
    const isUnverified =
      params.matchStatus === ErpReceiptCrossCheckMatchStatus.UNVERIFIED_ORDER_OWNERSHIP;
    if (
      !isUnverified &&
      params.extractedAmountVnd !== null &&
      params.expectedOrderTotalVnd !== null
    ) {
      const delta =
        params.amountDeltaVnd ?? params.extractedAmountVnd - params.expectedOrderTotalVnd;
      return `⚠ Biên lai lệch ${formatSignedVndVi(delta)} (Ảnh: ${formatVndVi(params.extractedAmountVnd)} vs Đơn: ${formatVndVi(params.expectedOrderTotalVnd)}) — Cần kiểm tra thủ công`.slice(
        0,
        500,
      );
    }
    const imgPart =
      params.extractedAmountVnd !== null
        ? ` (Ảnh: ${formatVndVi(params.extractedAmountVnd)})`
        : '';
    return `⚠ Biên lai có chênh lệch số tiền${imgPart} — Cần kiểm tra thủ công`.slice(0, 500);
  }

  if (params.outcome === ReceiptVerificationOutcome.MANUAL_VERIFY_NEEDED) {
    return `ℹ Đã qua ${params.clarificationTurnsUsed}/${params.maxClarificationTurns} lượt xác minh biên lai — Chuyển chuyên viên đối soát thủ công`.slice(
      0,
      500,
    );
  }

  if (params.outcome === ReceiptVerificationOutcome.FRAUD_OR_ABUSE_BLOCKED) {
    const reasonToken =
      params.matchStatus && params.matchStatus !== ErpReceiptCrossCheckMatchStatus.NOT_APPLICABLE
        ? `${params.latestVerdict ?? 'BLOCKED'}/${params.matchStatus}`
        : params.latestVerdict ?? params.matchStatus ?? 'ABUSE_GUARD';
    return `⛔ Chứng từ bị chặn kiểm định (${reasonToken}) — Mức hạn chế: ${params.abuseRestrictionLevel}`.slice(
      0,
      500,
    );
  }

  if (params.latestVerdict === ReceiptForensicsVerdict.AMOUNT_MISMATCH) {
    return `⚠ Biên lai đang chênh lệch số tiền — Chờ bổ sung/giải trình (${params.clarificationTurnsUsed}/${params.maxClarificationTurns})`.slice(
      0,
      500,
    );
  }
  if (params.latestVerdict === ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT) {
    return `ℹ Biên lai đang thiếu thông tin đối soát — Lượt xác minh ${params.clarificationTurnsUsed}/${params.maxClarificationTurns}`.slice(
      0,
      500,
    );
  }
  if (params.latestVerdict === ReceiptForensicsVerdict.NON_RECEIPT_IMAGE) {
    return `⚠ Ảnh gửi lên không phải biên lai chuyển khoản — Mức hạn chế: ${params.abuseRestrictionLevel}`.slice(
      0,
      500,
    );
  }
  return null;
}

export function buildReceiptVerificationSummary(params: {
  outcome: ReceiptVerificationOutcome | null;
  latestVerdict: ReceiptForensicsVerdict | null;
  crossCheck?: ErpReceiptCrossCheck | null;
  extraction?: ReceiptSemanticExtraction | null;
  ocr?: Partial<ReceiptOcrExtracted> | null;
  fallbackOrderCode?: string | null;
  fallbackExpectedAmountVnd?: number | null;
  fallbackDiscrepancyVnd?: number | null;
  clarificationTurnsUsed: number;
  maxClarificationTurns: number;
  abuseRestrictionLevel: AbuseRestrictionLevel;
  cooldownUntil: string | null;
  customerExplanation?: string | null;
}): ReceiptVerificationSummary | null {
  const hasAnySignal =
    params.outcome !== null ||
    params.latestVerdict !== null ||
    params.crossCheck != null ||
    params.extraction != null ||
    params.clarificationTurnsUsed > 0 ||
    params.abuseRestrictionLevel !== AbuseRestrictionLevel.NONE ||
    Boolean(params.cooldownUntil);

  if (!hasAnySignal) {
    return null;
  }

  const matchStatus = params.crossCheck?.matchStatus ?? null;
  const isUnverifiedOwnership =
    matchStatus === ErpReceiptCrossCheckMatchStatus.UNVERIFIED_ORDER_OWNERSHIP;

  const rawExtracted =
    params.crossCheck?.extractedAmountVnd ??
    params.extraction?.extractedAmountVnd ??
    params.ocr?.detectedAmountVnd ??
    null;
  const extractedAmountVnd =
    rawExtracted !== null && Number.isFinite(Number(rawExtracted)) && Number(rawExtracted) >= 0
      ? Math.round(Number(rawExtracted))
      : null;

  const rawExpected = isUnverifiedOwnership
    ? null
    : params.crossCheck?.expectedOrderTotalVnd ?? params.fallbackExpectedAmountVnd ?? null;
  const expectedOrderTotalVnd =
    rawExpected !== null && Number.isFinite(Number(rawExpected)) && Number(rawExpected) >= 0
      ? Math.round(Number(rawExpected))
      : null;

  const rawDelta = isUnverifiedOwnership
    ? null
    : params.crossCheck?.amountDeltaVnd ??
      params.fallbackDiscrepancyVnd ??
      (extractedAmountVnd !== null && expectedOrderTotalVnd !== null
        ? extractedAmountVnd - expectedOrderTotalVnd
        : null);
  const amountDeltaVnd =
    rawDelta !== null && Number.isFinite(Number(rawDelta)) ? Math.round(Number(rawDelta)) : null;

  const matchedOrderCode = (
    (!isUnverifiedOwnership ? params.crossCheck?.matchedOrderCode : null) ||
    params.extraction?.extractedOrderCode ||
    params.ocr?.detectedOrderCode ||
    (!isUnverifiedOwnership ? params.fallbackOrderCode : null) ||
    null
  )
    ?.trim()
    .slice(0, 64) || null;

  const bankOrWalletName =
    (params.extraction?.bankOrWalletName || params.ocr?.detectedBankName || null)
      ?.trim()
      .slice(0, 64) || null;

  const rawLast4 = params.extraction?.receiverAccountLast4?.trim() ?? null;
  const receiverAccountLast4 = rawLast4 && /^\d{4}$/.test(rawLast4) ? rawLast4 : null;

  const transactionRef =
    (params.extraction?.transactionRef || params.ocr?.detectedTxRef || null)
      ?.trim()
      .slice(0, 64) || null;

  const clarificationTurnsUsed = Math.max(0, Math.round(params.clarificationTurnsUsed));
  const maxClarificationTurns = Math.max(1, Math.round(params.maxClarificationTurns));
  const customerExplanation = params.customerExplanation?.trim()
    ? params.customerExplanation.trim().slice(0, 500)
    : null;

  const summaryTextVi = buildReceiptSummaryTextVi({
    outcome: params.outcome,
    latestVerdict: params.latestVerdict,
    matchStatus,
    extractedAmountVnd,
    expectedOrderTotalVnd,
    amountDeltaVnd,
    matchedOrderCode,
    bankOrWalletName,
    receiverAccountLast4,
    clarificationTurnsUsed,
    maxClarificationTurns,
    abuseRestrictionLevel: params.abuseRestrictionLevel,
  });

  return {
    outcome: params.outcome,
    latestVerdict: params.latestVerdict,
    matchStatus,
    extractedAmountVnd,
    expectedOrderTotalVnd,
    amountDeltaVnd,
    matchedOrderCode,
    bankOrWalletName,
    receiverAccountLast4,
    transactionRef,
    clarificationTurnsUsed,
    maxClarificationTurns,
    abuseRestrictionLevel: params.abuseRestrictionLevel,
    cooldownUntil: params.cooldownUntil,
    summaryTextVi,
    customerExplanation,
  };
}

export function buildAbuseSessionLockedMessageVi(
  snapshot?: AbuseStrikeSnapshot | null,
  cooldownUntilFallback?: string | null,
): string {
  const formattedCooldown = formatCooldownTimestampVi(
    snapshot?.cooldownUntil ?? cooldownUntilFallback,
  );
  const cooldownHint = formattedCooldown
    ? ` Phiên tải ảnh và trò chuyện sẽ được mở lại sau ${formattedCooldown}.`
    : '';
  return `Xin lỗi quý khách, phiên hỗ trợ này tạm thời bị giới hạn tải ảnh và trò chuyện do hệ thống phát hiện nhiều lần gửi tệp không hợp lệ hoặc chứng từ chưa đạt kiểm định.${cooldownHint} Quý khách vui lòng thử lại sau hoặc liên hệ trực tiếp kênh CSKH chính thức của TryVibe Fashion Store nếu cần hỗ trợ thêm ạ!`;
}

export function buildForgedOrReusedReceiptMessageVi(
  verdict: ReceiptForensicsVerdict,
  crossCheck?: ErpReceiptCrossCheck | null,
): string {
  if (crossCheck?.matchStatus === ErpReceiptCrossCheckMatchStatus.WRONG_RECEIVER) {
    return 'Xin lỗi quý khách, biên lai vừa gửi chưa thể chấp nhận do thông tin tài khoản thụ hưởng không khớp với tài khoản chính thức của TryVibe Fashion Store. Quý khách vui lòng kiểm tra lại và gửi đúng biên lai chuyển khoản hợp lệ cho đơn hàng của mình ạ!';
  }
  if (
    crossCheck?.matchStatus ===
    ErpReceiptCrossCheckMatchStatus.UNVERIFIED_ORDER_OWNERSHIP
  ) {
    return 'Xin lỗi quý khách, hệ thống chưa thể chấp nhận biên lai vừa gửi do chưa xác minh được quyền sở hữu đơn hàng tương ứng. Quý khách vui lòng kiểm tra đúng mã đơn của mình và xác thực thông tin đơn hàng trước khi gửi lại biên lai ạ!';
  }
  if (
    crossCheck?.matchStatus === ErpReceiptCrossCheckMatchStatus.DUPLICATE_TX_REF ||
    verdict === ReceiptForensicsVerdict.DUPLICATE_RECEIPT
  ) {
    return 'Xin lỗi quý khách, biên lai hoặc mã giao dịch này đã được ghi nhận trước đó nên hệ thống không thể chấp nhận đối soát lại. Quý khách vui lòng gửi biên lai gốc đúng của giao dịch đang cần hỗ trợ ạ!';
  }
  if (crossCheck?.matchStatus === ErpReceiptCrossCheckMatchStatus.STALE_RECEIPT) {
    return 'Xin lỗi quý khách, thời gian giao dịch trên biên lai chưa phù hợp với thời điểm đặt hàng nên hệ thống chưa thể chấp nhận. Quý khách vui lòng gửi đúng biên lai chuyển khoản của đơn hàng hiện tại ạ!';
  }
  if (verdict === ReceiptForensicsVerdict.EXIF_SUSPICIOUS) {
    return 'Xin lỗi quý khách, ảnh biên lai vừa gửi có dấu hiệu chỉnh sửa bất thường nên hệ thống chưa thể chấp nhận đối soát. Quý khách vui lòng chụp trực tiếp màn hình biên lai gốc từ ứng dụng ngân hàng/ví điện tử và gửi lại tại đây ạ!';
  }
  return 'Xin lỗi quý khách, ảnh biên lai vừa gửi chưa đạt yêu cầu xác thực hoặc có dấu hiệu tái sử dụng nên hệ thống chưa thể chấp nhận. Quý khách vui lòng gửi lại ảnh chụp nguyên gốc biên lai chuyển khoản hợp lệ của đơn hàng để TryVibe Fashion Store hỗ trợ ạ!';
}

export function buildAbuseCooldownWarningMessageVi(
  verdict: ReceiptForensicsVerdict,
  crossCheck?: ErpReceiptCrossCheck | null,
  snapshot?: AbuseStrikeSnapshot | null,
  cooldownUntilFallback?: string | null,
): string {
  const formattedCooldown = formatCooldownTimestampVi(
    snapshot?.cooldownUntil ?? cooldownUntilFallback,
  );
  const cooldownClause = formattedCooldown
    ? ` Chức năng tải ảnh và chuyển chuyên viên tạm thời giới hạn đến ${formattedCooldown}.`
    : ' Chức năng tải ảnh và chuyển chuyên viên hiện đang tạm thời giới hạn.';
  if (verdict === ReceiptForensicsVerdict.NON_RECEIPT_IMAGE) {
    return `Xin lỗi quý khách, ảnh vừa gửi không phải biên lai chuyển khoản ngân hàng hoặc ví điện tử hợp lệ (thiếu thông tin ngân hàng và số tiền giao dịch).${cooldownClause} Quý khách vui lòng chuẩn bị đúng ảnh biên lai gốc và thử lại sau ạ!`;
  }
  const base = buildForgedOrReusedReceiptMessageVi(verdict, crossCheck);
  return `${base}${cooldownClause}`;
}

export function buildAbuseEscapeHatchDeniedMessageVi(
  level: AbuseRestrictionLevel,
  cooldownUntil?: string | null,
): string {
  const formattedCooldown = formatCooldownTimestampVi(cooldownUntil);
  const cooldownClause = formattedCooldown ? ` đến ${formattedCooldown}` : '';
  if (level === AbuseRestrictionLevel.SESSION_LOCKED) {
    return `Xin lỗi quý khách, phiên hỗ trợ này đang bị tạm khóa${cooldownClause} do vi phạm quy định gửi chứng từ nên hệ thống chưa thể kết nối chuyên viên CSKH trong phiên này. Quý khách vui lòng thử lại sau thời gian hạn chế ạ!`;
  }
  return `Xin lỗi quý khách, phiên hỗ trợ này hiện đang bị tạm hạn chế kết nối chuyên viên${cooldownClause} do vi phạm quy định gửi chứng từ. Quý khách vui lòng chờ hết thời gian tạm hạn chế và cung cấp đúng biên lai chuyển khoản hợp lệ để hệ thống hỗ trợ ạ!`;
}

export function buildAlreadyPaidInErpMessageVi(
  orderCode: string | null,
  orderStatus: string | null,
  amountVnd?: number | null,
): string {
  const orderLabel = orderCode ? ` **${formatOrderCodeHash(orderCode)}**` : '';
  const amountLabel = amountVnd != null ? ` (${formatVndVi(amountVnd)})` : '';
  const statusLabel = orderStatus ? ` (trạng thái đơn: **${orderStatus}**)` : '';
  return `✓ Hệ thống đã đối chiếu biên lai với dữ liệu ERP và xác nhận đơn hàng${orderLabel}${amountLabel} đã được thanh toán thành công, hệ thống đã ghi nhận thanh toán đầy đủ và đang được xử lý giao hàng${statusLabel}. Phiên hỗ trợ đã tự động hoàn tất — quý khách không cần thanh toán lại ạ!`;
}

export function buildVerifiedReceiptMatchEscalationMessageVi(params: {
  orderCode: string | null;
  amountVnd: number | null;
  bankOrWalletName?: string | null;
}): string {
  const orderLabel = params.orderCode ? ` **${formatOrderCodeHash(params.orderCode)}**` : '';
  const amountLabel = params.amountVnd != null ? ` (**${formatVndVi(params.amountVnd)}**)` : '';
  const bankLabel = params.bankOrWalletName?.trim() ? ` (${params.bankOrWalletName.trim()})` : '';
  return `✓ Hệ thống đã đối chiếu thành công: biên lai chuyển khoản${bankLabel} đã khớp số tiền${amountLabel} với đơn hàng${orderLabel}. Hồ sơ đã được chuyển ưu tiên trực tiếp cho chuyên viên CSKH TryVibe Fashion Store xử lý ngay (AI đã khóa cứng 1 chiều và tạm dừng tự động trả lời).`;
}

export function buildReceiptClarificationMessageVi(params: {
  turn: number;
  maxTurns: number;
  verdict: ReceiptForensicsVerdict;
  crossCheck?: ErpReceiptCrossCheck | null;
  extraction?: ReceiptSemanticExtraction | null;
  ocr?: Partial<ReceiptOcrExtracted> | null;
  orderCode?: string | null;
  expectedOrderTotalVnd?: number | null;
  amountDiscrepancyVnd?: number | null;
}): string {
  const turnSuffix = `(lượt xác minh ${params.turn}/${params.maxTurns})`;
  const matchStatus = params.crossCheck?.matchStatus ?? null;
  const reasonCode = params.crossCheck?.reasonCode ?? null;
  const missingFields = params.extraction?.missingRequiredFields ?? [];
  const isUnverifiedOwnership =
    matchStatus === ErpReceiptCrossCheckMatchStatus.UNVERIFIED_ORDER_OWNERSHIP;

  if (
    params.verdict === ReceiptForensicsVerdict.AMOUNT_MISMATCH ||
    matchStatus === ErpReceiptCrossCheckMatchStatus.AMOUNT_DISCREPANCY ||
    matchStatus === ErpReceiptCrossCheckMatchStatus.AMOUNT_MISMATCH
  ) {
    const extracted =
      params.crossCheck?.extractedAmountVnd ??
      params.extraction?.extractedAmountVnd ??
      params.ocr?.detectedAmountVnd ??
      null;
    const expected = isUnverifiedOwnership
      ? null
      : params.crossCheck?.expectedOrderTotalVnd ?? params.expectedOrderTotalVnd ?? null;
    if (extracted !== null && expected !== null) {
      const delta = Math.abs(
        params.crossCheck?.amountDeltaVnd ??
          params.amountDiscrepancyVnd ??
          extracted - expected,
      );
      const orderTag = formatOrderCodeHash(
        params.crossCheck?.matchedOrderCode ?? params.orderCode,
      );
      return `Số tiền trên biên lai (${formatVndVi(extracted)}) chưa khớp — đang chênh lệch ${formatVndVi(delta)} so với giá trị đơn ${orderTag} (${formatVndVi(expected)}). Quý khách vui lòng gửi thêm biên lai chuyển khoản bổ sung hoặc nhắn rõ lý do chênh lệch (như chuyển gộp đơn / trừ mã giảm giá) để hệ thống ghi nhận ${turnSuffix}.`;
    }
    const extractedPart = extracted !== null ? ` (${formatVndVi(extracted)})` : '';
    return `Số tiền trên biên lai${extractedPart} hiện chưa khớp với giá trị thanh toán của đơn hàng. Quý khách vui lòng gửi thêm biên lai chuyển khoản bổ sung hoặc nhắn rõ lý do chênh lệch (như chuyển gộp đơn / trừ mã giảm giá) để hệ thống ghi nhận ${turnSuffix}.`;
  }

  if (reasonCode === 'GUEST_OTP_REQUIRED_FOR_ORDER' || isUnverifiedOwnership) {
    return `Để bảo mật thông tin đơn hàng, quý khách vui lòng xác thực mã OTP 6 số của đơn hàng trước khi đối soát biên lai ${turnSuffix}.`;
  }

  if (missingFields.includes(ReceiptMissingRequiredField.AMOUNT)) {
    const otherMissing = missingFields
      .filter((f) => f !== ReceiptMissingRequiredField.AMOUNT)
      .map((f) => RECEIPT_MISSING_FIELD_LABELS_VI[f])
      .filter(Boolean);
    const otherClause =
      otherMissing.length > 0 ? ` và chưa rõ ${otherMissing.join(', ')}` : '';
    return `Ảnh biên lai bị khuất hoặc mờ vùng số tiền giao dịch${otherClause}. Quý khách vui lòng chụp rõ toàn màn hình biên lai có hiển thị số tiền chuyển khoản ${turnSuffix}.`;
  }

  if (
    matchStatus === ErpReceiptCrossCheckMatchStatus.ORDER_NOT_FOUND_OR_MISSING ||
    matchStatus === ErpReceiptCrossCheckMatchStatus.ORDER_NOT_FOUND ||
    missingFields.includes(ReceiptMissingRequiredField.ORDER_OR_TX_REF)
  ) {
    return `Hệ thống đọc được biên lai chuyển khoản nhưng chưa xác định được mã đơn hàng tương ứng. Quý khách vui lòng nhắn chính xác mã đơn (ví dụ: #ORD-...) ngay tại khung chat này ${turnSuffix}.`;
  }

  if (matchStatus === ErpReceiptCrossCheckMatchStatus.ERP_UNAVAILABLE) {
    return `Hệ thống tra cứu đơn hàng đang tạm bận nên chưa thể đối soát tự động biên lai ngay lúc này. Quý khách vui lòng xác nhận hoặc gửi lại mã đơn hàng (ví dụ: #ORD-...) ngay tại khung chat này ${turnSuffix}.`;
  }

  const labels = missingFields
    .map((field) => RECEIPT_MISSING_FIELD_LABELS_VI[field])
    .filter((label): label is string => Boolean(label));
  const missingClause =
    labels.length > 0
      ? labels.join(', ')
      : 'số tiền giao dịch, trạng thái giao dịch hoặc mã tham chiếu';
  return `Ảnh biên lai vừa gửi bị cắt góc hoặc thiếu thông tin bắt buộc (${missingClause}). Quý khách vui lòng chụp rõ toàn màn hình biên lai hoặc nhắn bổ sung thông tin còn thiếu ngay tại khung chat này ${turnSuffix}.`;
}

export function buildManualVerifyEscalationMessageVi(params: {
  outcome: ReceiptVerificationOutcome;
  turnsUsed: number;
  maxTurns: number;
  orderCode?: string | null;
  hasExplanation?: boolean;
}): string {
  const orderClause = params.orderCode ? ` cho đơn **${formatOrderCodeHash(params.orderCode)}**` : '';
  if (params.outcome === ReceiptVerificationOutcome.AMOUNT_DISCREPANCY_REVIEW) {
    if (params.hasExplanation) {
      return `✓ Hệ thống đã ghi nhận lời giải trình chênh lệch số tiền${orderClause} và chuyển thẳng hồ sơ kèm ảnh biên lai tới chuyên viên CSKH TryVibe Fashion Store để kiểm tra đối soát thủ công (AI đã khóa cứng 1 chiều và tạm dừng tự động trả lời).`;
    }
    return `✓ Sau ${params.turnsUsed}/${params.maxTurns} lượt thu thập thông tin xác minh biên lai${orderClause}, hệ thống đã chuyển hồ sơ chênh lệch số tiền tới chuyên viên CSKH TryVibe Fashion Store kiểm tra thủ công (AI đã khóa cứng 1 chiều và tạm dừng tự động trả lời).`;
  }
  return `✓ Sau ${params.turnsUsed}/${params.maxTurns} lượt thu thập thông tin xác minh biên lai${orderClause}, hệ thống đã chuyển hồ sơ tới chuyên viên CSKH TryVibe Fashion Store kiểm tra đối soát thủ công (AI đã khóa cứng 1 chiều và tạm dừng tự động trả lời).`;
}

export function normalizeDamageProofForensicsReport(
  raw: unknown,
): DamageProofForensicsReport | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const redacted = redactRestrictedFields(
    { ...(raw as Record<string, unknown>) },
    [Role.CUSTOMER],
  );
  const candidate: Record<string, unknown> = { ...redacted };
  if (typeof candidate.skuMatchVerdict === 'string') {
    const skuUpper = candidate.skuMatchVerdict.trim().toUpperCase();
    if (skuUpper === 'MATCHED_ORDERED_SKU') {
      candidate.skuMatchVerdict = DamageProofSkuMatchVerdict.MATCHED_PURCHASED_SKU;
    } else if (skuUpper === 'COLOR_MISMATCH_SUSPECTED') {
      candidate.skuMatchVerdict = DamageProofSkuMatchVerdict.COLOR_OR_GARMENT_MISMATCH;
    }
  }
  if (typeof candidate.elaAdvisoryFlag === 'string') {
    const elaUpper = candidate.elaAdvisoryFlag.trim().toUpperCase();
    if (elaUpper === 'LOCALIZED_PASTE_REVIEW_HITL') {
      candidate.elaAdvisoryFlag =
        DamageProofElaAdvisoryFlag.LOCALIZED_SEAM_ANOMALY_HITL_REVIEW;
    }
  }
  const parsed = DamageProofForensicsReportSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

export function extractDamageProofForensicsFromUnknown(
  directCandidate: unknown,
  ocrCandidate?: unknown,
): DamageProofForensicsReport | null {
  const fromDirect = normalizeDamageProofForensicsReport(directCandidate);
  if (fromDirect) {
    return fromDirect;
  }
  if (ocrCandidate && typeof ocrCandidate === 'object' && !Array.isArray(ocrCandidate)) {
    const ocrRec = ocrCandidate as Record<string, unknown>;
    if (ocrRec.damageProofForensics !== undefined) {
      const fromNested = normalizeDamageProofForensicsReport(
        ocrRec.damageProofForensics,
      );
      if (fromNested) {
        return fromNested;
      }
    }
    if ('skuMatchVerdict' in ocrRec || 'elaAdvisoryFlag' in ocrRec) {
      return normalizeDamageProofForensicsReport(ocrRec);
    }
  }
  return null;
}

function formatSignedVndDeltaVi(deltaVnd: number): string {
  const absFormatted = `${Math.abs(Math.round(deltaVnd)).toLocaleString('vi-VN')}₫`;
  if (deltaVnd === 0) return '0₫';
  return deltaVnd > 0 ? `+${absFormatted}` : `-${absFormatted}`;
}

export function deriveAttachmentBadgeLabelVi(params: {
  imageCategory?: ChatImageProofCategory | null;
  isIncompleteOrCropped: boolean;
  reconciliationDiffVnd: number | null;
  piiRedacted: boolean;
  forensicsVerdict?: ReceiptForensicsVerdict | string | null;
}): string {
  if (
    params.imageCategory === ChatImageProofCategory.SENSITIVE_ID_CARD ||
    params.forensicsVerdict === ReceiptForensicsVerdict.SENSITIVE_ID_REDACTED
  ) {
    return 'Đã che toàn bộ giấy tờ định danh nhạy cảm';
  }
  if (params.imageCategory === ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF) {
    if (params.isIncompleteOrCropped) {
      return 'Chứng từ thiếu thông tin / bị cắt góc';
    }
    if (params.reconciliationDiffVnd === 0) {
      return 'Chứng từ hợp lệ · Khớp 0₫ (Hợp lệ)';
    }
    if (params.reconciliationDiffVnd !== null && Number.isFinite(params.reconciliationDiffVnd)) {
      return `Chứng từ thanh toán · Lệch ${formatSignedVndDeltaVi(params.reconciliationDiffVnd)}`;
    }
    return params.piiRedacted
      ? 'Chứng từ thanh toán · Đã che một phần PII'
      : 'Chứng từ thanh toán / Biên lai TryVibe';
  }
  if (params.imageCategory === ChatImageProofCategory.GARMENT_PHOTO) {
    return 'Ảnh sản phẩm thực tế';
  }
  return 'Ảnh không hợp lệ / không đọc được';
}

export function pushUniqueRef(target: string[], candidate: string | null | undefined): void {
  if (typeof candidate !== 'string') return;
  const trimmed = candidate.trim();
  if (trimmed && !target.includes(trimmed)) {
    target.push(trimmed);
  }
}

export function normalizePersistedMessageAttachment(
  raw: Record<string, unknown>,
): NormalizedChatMessageAttachment {
  const id =
    (typeof raw.id === 'string' && raw.id.trim()) ||
    (typeof raw.attachmentId === 'string' && raw.attachmentId.trim()) ||
    '';
  const parsedCat =
    typeof raw.imageCategory === 'string' && raw.imageCategory.trim()
      ? ChatImageProofCategorySchema.safeParse(raw.imageCategory.trim().toUpperCase())
      : typeof raw.category === 'string' && raw.category.trim()
        ? ChatImageProofCategorySchema.safeParse(raw.category.trim().toUpperCase())
        : null;
  const resolvedCategory: ChatImageProofCategory | null = parsedCat?.success
    ? parsedCat.data
    : null;

  const imageUrl =
    typeof raw.imageUrl === 'string' && raw.imageUrl.trim()
      ? raw.imageUrl
      : typeof raw.redactedUrl === 'string'
        ? raw.redactedUrl
        : '';
  const redactedUrl =
    typeof raw.redactedUrl === 'string' && raw.redactedUrl.trim()
      ? raw.redactedUrl.trim()
      : imageUrl;
  const isSensitiveId = resolvedCategory === ChatImageProofCategory.SENSITIVE_ID_CARD;
  const rawOrigKey =
    !isSensitiveId &&
    typeof raw.originalPrivateObjectKey === 'string' &&
    raw.originalPrivateObjectKey.trim() &&
    raw.originalPrivateObjectKey.trim() !== SHREDDED_ATTACHMENT_OBJECT_KEY
      ? raw.originalPrivateObjectKey.trim()
      : null;
  const rawOrigBucket = rawOrigKey
    ? typeof raw.originalPrivateBucket === 'string' && raw.originalPrivateBucket.trim()
      ? raw.originalPrivateBucket.trim()
      : 'atelier-documents'
    : null;

  const redactedRegions = Array.isArray(raw.redactedRegions)
    ? raw.redactedRegions.map(String).filter(Boolean)
    : [];
  const redactedFields = Array.isArray(raw.redactedFields)
    ? raw.redactedFields.map(String).filter(Boolean)
    : redactedRegions;
  const piiRedacted = Boolean(raw.piiRedacted ?? redactedFields.length > 0);
  const parsedRawViewLevel =
    typeof raw.viewLevel === 'string' && raw.viewLevel.trim()
      ? ChatProofViewLevelSchema.safeParse(raw.viewLevel.trim().toUpperCase())
      : null;
  const resolvedViewLevel: ChatProofViewLevel = !imageUrl
    ? ChatProofViewLevel.LEGACY_REDACTED_ONLY
    : isSensitiveId
      ? ChatProofViewLevel.PARTIAL_STAFF_REDACTED
      : parsedRawViewLevel?.success
        ? parsedRawViewLevel.data
        : rawOrigKey !== null ||
            piiRedacted ||
            resolvedCategory === ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF
          ? ChatProofViewLevel.PARTIAL_STAFF_REDACTED
          : ChatProofViewLevel.LEGACY_REDACTED_ONLY;
  const isIncompleteOrCropped = isSensitiveId
    ? false
    : Boolean(raw.isIncompleteOrCropped ?? false);

  const ocrObj =
    raw.ocrExtracted && typeof raw.ocrExtracted === 'object'
      ? (raw.ocrExtracted as Record<string, unknown>)
      : {};
  const ocrAmountVnd =
    toNullableNumber(raw.ocrAmountVnd as number | string | null | undefined) ??
    toNullableNumber(ocrObj.detectedAmountVnd as number | string | null | undefined);

  const extractedOrderRefs: string[] = [];
  if (Array.isArray(raw.extractedOrderRefs)) {
    for (const r of raw.extractedOrderRefs) {
      if (typeof r === 'string') pushUniqueRef(extractedOrderRefs, r);
    }
  }
  if (typeof ocrObj.detectedOrderCode === 'string') {
    pushUniqueRef(extractedOrderRefs, ocrObj.detectedOrderCode);
  }
  if (typeof raw.orderCode === 'string') {
    pushUniqueRef(extractedOrderRefs, raw.orderCode);
  }

  const matchedOrderCode =
    typeof raw.matchedOrderCode === 'string' && raw.matchedOrderCode.trim()
      ? raw.matchedOrderCode.trim()
      : typeof raw.orderCode === 'string' && raw.orderCode.trim()
        ? raw.orderCode.trim()
        : null;
  const reconciliationDiffVnd =
    toNullableNumber(raw.reconciliationDiffVnd as number | string | null | undefined) ??
    toNullableNumber(raw.amountDiscrepancyVnd as number | string | null | undefined);
  const badgeLabelVi =
    typeof raw.badgeLabelVi === 'string' && raw.badgeLabelVi.trim()
      ? raw.badgeLabelVi.trim()
      : deriveAttachmentBadgeLabelVi({
          imageCategory: resolvedCategory,
          isIncompleteOrCropped,
          reconciliationDiffVnd,
          piiRedacted,
          forensicsVerdict: typeof raw.forensicsVerdict === 'string' ? raw.forensicsVerdict : null,
        });

  const persistedPhashHex = typeof raw.phashHex === 'string' ? raw.phashHex : '';
  const persistedPhashLshBands =
    Array.isArray(raw.phashLshBands) && raw.phashLshBands.length > 0
      ? raw.phashLshBands.map(String).filter(Boolean)
      : computePhashLshBands(persistedPhashHex);
  const damageProofForensics = extractDamageProofForensicsFromUnknown(
    raw.damageProofForensics,
    raw.ocrExtracted,
  );

  return {
    ...(raw as unknown as ChatReceiptAttachment),
    id,
    attachmentId: id,
    ...(resolvedCategory ? { imageCategory: resolvedCategory } : {}),
    category: resolvedCategory,
    imageUrl,
    redactedUrl,
    phashLshBands: persistedPhashLshBands,
    viewLevel: resolvedViewLevel,
    originalPrivateObjectKey: rawOrigKey,
    originalPrivateBucket: rawOrigBucket,
    hasOriginalProof: rawOrigKey !== null,
    hasOriginalForSuperAdmin: rawOrigKey !== null,
    piiRedacted,
    redactedRegions,
    redactedFields,
    isIncompleteOrCropped,
    ocrAmountVnd,
    extractedOrderRefs,
    matchedOrderCode,
    reconciliationDiffVnd,
    badgeLabelVi,
    ...(damageProofForensics ? { damageProofForensics } : {}),
  };
}

export function stripOriginalKeysForRealtimeAttachment(
  att: NormalizedChatMessageAttachment | ChatReceiptAttachment,
): NormalizedChatMessageAttachment {
  const normalized = normalizePersistedMessageAttachment(
    att as unknown as Record<string, unknown>,
  );
  const hasOriginal = Boolean(normalized.originalPrivateObjectKey || normalized.hasOriginalProof);
  const safeViewLevel =
    normalized.viewLevel === ChatProofViewLevel.FULL_UNREDACTED
      ? ChatProofViewLevel.PARTIAL_STAFF_REDACTED
      : normalized.viewLevel;
  return {
    ...normalized,
    viewLevel: safeViewLevel,
    originalPrivateObjectKey: null,
    originalPrivateBucket: null,
    originalImageUrl: null,
    hasOriginalProof: hasOriginal,
    hasOriginalForSuperAdmin: hasOriginal,
  };
}

export function mapAttachmentRow(row: ReceiptAttachmentDbRow): NormalizedChatMessageAttachment {
  const rawOcr = parseJsonValue<Partial<ReceiptOcrExtracted>>(row.ocr_extracted_jsonb, {});
  const rawFlags = parseJsonValue<string[]>(row.exif_flags_jsonb, []);
  const receiptExtraction = parseWithSchema<ReceiptSemanticExtraction>(
    ReceiptSemanticExtractionSchema,
    parseJsonValue<unknown>(row.receipt_extraction_jsonb, null),
  );
  const erpReceiptCrossCheck = parseWithSchema<ErpReceiptCrossCheck>(
    ErpReceiptCrossCheckSchema,
    parseJsonValue<unknown>(row.erp_receipt_cross_check_jsonb, null),
  );

  const parsedImageCategory =
    typeof row.image_category === 'string' && row.image_category.trim()
      ? ChatImageProofCategorySchema.safeParse(row.image_category.trim().toUpperCase())
      : null;
  const imageCategory: ChatImageProofCategory | undefined =
    parsedImageCategory?.success ? parsedImageCategory.data : undefined;

  const rawRedactedRegions = parseJsonValue<unknown>(row.redacted_regions_json, []);
  const redactedRegions: string[] = Array.isArray(rawRedactedRegions)
    ? rawRedactedRegions.map(String).filter(Boolean)
    : [];
  const rawRedactedFields = parseJsonValue<unknown>(row.redacted_fields_jsonb, null);
  const redactedFields: string[] =
    Array.isArray(rawRedactedFields) && rawRedactedFields.length > 0
      ? rawRedactedFields.map(String).filter(Boolean)
      : redactedRegions;

  const detectedRotationDegRaw = Number(row.detected_rotation_deg ?? 0);
  const detectedRotationDeg = Number.isFinite(detectedRotationDegRaw)
    ? Math.round(detectedRotationDegRaw)
    : 0;

  const verifiedOrderContext = parseWithSchema<VerifiedOrderProofContext>(
    VerifiedOrderProofContextSchema,
    parseJsonValue<unknown>(row.verified_order_context_json, null),
  );

  const rawObjectKey = String(row.minio_object_key ?? '').trim();
  const isShredded =
    !rawObjectKey || rawObjectKey === SHREDDED_ATTACHMENT_OBJECT_KEY;
  const isSensitiveId = imageCategory === ChatImageProofCategory.SENSITIVE_ID_CARD;
  const rawOriginalKey =
    !isShredded &&
    !isSensitiveId &&
    typeof row.original_private_object_key === 'string' &&
    row.original_private_object_key.trim() &&
    row.original_private_object_key.trim() !== SHREDDED_ATTACHMENT_OBJECT_KEY
      ? row.original_private_object_key.trim()
      : null;
  const rawOriginalBucket = rawOriginalKey
    ? typeof row.original_private_bucket === 'string' && row.original_private_bucket.trim()
      ? row.original_private_bucket.trim()
      : 'atelier-documents'
    : null;

  const detectedAmountVnd =
    rawOcr.detectedAmountVnd !== undefined && rawOcr.detectedAmountVnd !== null
      ? Number(rawOcr.detectedAmountVnd)
      : null;
  const detectedOrderCode =
    typeof rawOcr.detectedOrderCode === 'string' && rawOcr.detectedOrderCode.trim()
      ? rawOcr.detectedOrderCode.trim()
      : null;
  const detectedTxRef =
    typeof rawOcr.detectedTxRef === 'string' && rawOcr.detectedTxRef.trim()
      ? rawOcr.detectedTxRef.trim()
      : null;

  const ocrAmountVnd =
    detectedAmountVnd ??
    receiptExtraction?.extractedAmountVnd ??
    verifiedOrderContext?.extractedAmountVnd ??
    null;

  const extractedOrderRefs: string[] = [];
  if (!isSensitiveId) {
    pushUniqueRef(extractedOrderRefs, detectedOrderCode);
    pushUniqueRef(extractedOrderRefs, receiptExtraction?.extractedOrderCode);
    pushUniqueRef(extractedOrderRefs, verifiedOrderContext?.matchedReference);
    pushUniqueRef(extractedOrderRefs, verifiedOrderContext?.receiptNumber);
    pushUniqueRef(extractedOrderRefs, verifiedOrderContext?.einvoiceNumber);
    pushUniqueRef(extractedOrderRefs, erpReceiptCrossCheck?.matchedOrderCode);
    pushUniqueRef(extractedOrderRefs, row.order_code ? String(row.order_code) : null);
    pushUniqueRef(extractedOrderRefs, detectedTxRef);
  }

  const matchedOrderCode = isSensitiveId
    ? null
    : (verifiedOrderContext?.matched && verifiedOrderContext.orderCode
        ? verifiedOrderContext.orderCode
        : null) ??
      erpReceiptCrossCheck?.matchedOrderCode ??
      (row.order_code ? String(row.order_code) : null);

  const reconciliationDiffVnd = isSensitiveId
    ? null
    : toNullableNumber(row.reconciliation_diff_vnd) ??
      (verifiedOrderContext?.amountDiffVnd !== undefined
        ? verifiedOrderContext.amountDiffVnd ?? null
        : null) ??
      toNullableNumber(row.amount_discrepancy_vnd);

  const isIncompleteOrCropped = isSensitiveId
    ? false
    : Boolean(row.is_incomplete_or_cropped ?? false);
  const piiRedacted = Boolean(row.pii_redacted);
  const forensicsVerdict = String(
    row.forensics_verdict || ReceiptForensicsVerdict.CLEAN,
  ) as ReceiptForensicsVerdict;
  const badgeLabelVi =
    typeof row.badge_label_vi === 'string' && row.badge_label_vi.trim()
      ? row.badge_label_vi.trim()
      : deriveAttachmentBadgeLabelVi({
          imageCategory: imageCategory ?? null,
          isIncompleteOrCropped,
          reconciliationDiffVnd,
          piiRedacted,
          forensicsVerdict,
        });

  const attId = String(row.id);
  const imageUrl = isShredded
    ? ''
    : `/bff/v1/storefront/chat/sessions/${encodeURIComponent(String(row.session_id))}/attachments/${encodeURIComponent(attId)}/image`;
  const redactedUrl = isShredded
    ? ''
    : typeof row.redacted_url === 'string' && row.redacted_url.trim()
      ? row.redacted_url.trim()
      : imageUrl;
  const parsedRowViewLevel =
    !isShredded && typeof row.view_level === 'string' && row.view_level.trim()
      ? ChatProofViewLevelSchema.safeParse(row.view_level.trim().toUpperCase())
      : null;
  const viewLevel: ChatProofViewLevel = isShredded
    ? ChatProofViewLevel.LEGACY_REDACTED_ONLY
    : isSensitiveId
      ? ChatProofViewLevel.PARTIAL_STAFF_REDACTED
      : parsedRowViewLevel?.success
        ? parsedRowViewLevel.data
        : rawOriginalKey !== null ||
            piiRedacted ||
            imageCategory === ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF
          ? ChatProofViewLevel.PARTIAL_STAFF_REDACTED
          : ChatProofViewLevel.LEGACY_REDACTED_ONLY;

  return {
    id: attId,
    attachmentId: attId,
    sessionId: String(row.session_id),
    messageId: row.message_id ? String(row.message_id) : null,
    attachmentType: String(row.attachment_type) as ChatAttachmentType,
    orderCode: row.order_code ? String(row.order_code) : null,
    mimeType: String(row.mime_type || 'image/png'),
    byteSize: Math.max(0, Math.round(Number(row.byte_size ?? 0))),
    imageUrl,
    redactedUrl,
    viewLevel,
    originalPrivateObjectKey: rawOriginalKey,
    originalPrivateBucket: rawOriginalBucket,
    hasOriginalProof: rawOriginalKey !== null,
    hasOriginalForSuperAdmin: rawOriginalKey !== null,
    category: imageCategory ?? null,
    redactedFields,
    isIncompleteOrCropped,
    ocrAmountVnd,
    extractedOrderRefs,
    matchedOrderCode,
    reconciliationDiffVnd,
    badgeLabelVi,
    phashHex: String(row.phash_hex || ''),
    phashLshBands: (() => {
      const rowBands = parseTextArray(row.phash_lsh_bands);
      return rowBands.length > 0
        ? rowBands
        : computePhashLshBands(String(row.phash_hex || ''));
    })(),
    duplicateOfAttachmentId: row.duplicate_of_attachment_id
      ? String(row.duplicate_of_attachment_id)
      : null,
    duplicateOfOrderCode: row.duplicate_of_order_code
      ? String(row.duplicate_of_order_code)
      : null,
    phashHammingDistance: toNullableNumber(row.phash_hamming_distance),
    exifSuspicious: Boolean(row.exif_suspicious),
    exifFlags: Array.isArray(rawFlags) ? rawFlags.map(String) : [],
    ocrMode: String(row.ocr_mode || ReceiptOcrMode.SKIPPED) as ReceiptOcrMode,
    ocrExtracted: {
      detectedAmountVnd,
      detectedOrderCode,
      detectedBankName:
        typeof rawOcr.detectedBankName === 'string' && rawOcr.detectedBankName.trim()
          ? rawOcr.detectedBankName.trim()
          : null,
      detectedTxRef,
      maskedAccountHints: Array.isArray(rawOcr.maskedAccountHints)
        ? rawOcr.maskedAccountHints.map(String)
        : [],
    },
    redactedBoxCount: Math.max(0, Math.round(Number(row.redacted_box_count ?? 0))),
    expectedAmountVnd: toNullableNumber(row.expected_amount_vnd),
    amountDiscrepancyVnd: toNullableNumber(row.amount_discrepancy_vnd),
    forensicsVerdict,
    qualityIssue:
      row.quality_issue === 'BLURRY' ||
      row.quality_issue === 'TOO_DARK' ||
      row.quality_issue === 'BLANK'
        ? row.quality_issue
        : null,
    qualityScore: toNullableNumber(row.quality_score),
    receiptExtraction,
    erpReceiptCrossCheck,
    ...(imageCategory ? { imageCategory } : {}),
    piiRedacted,
    redactedRegions,
    detectedRotationDeg,
    verifiedOrderContext,
    ...(extractDamageProofForensicsFromUnknown(null, rawOcr)
      ? {
          damageProofForensics: extractDamageProofForensicsFromUnknown(
            null,
            rawOcr,
          ),
        }
      : {}),
    createdAt: toIso(row.created_at),
  };
}

export async function queryLatestBankReceiptAttachment(
  runner: Pick<RagVectorDbClient, 'query'>,
  sessionId: string,
): Promise<ChatReceiptAttachment | null> {
  const res = await runner.query<ReceiptAttachmentDbRow>(
    `SELECT a.*, dup.order_code AS duplicate_of_order_code
     FROM chat_receipt_attachments a
     LEFT JOIN chat_receipt_attachments dup ON dup.id = a.duplicate_of_attachment_id
     WHERE a.session_id = $1
       AND a.attachment_type = 'BANK_RECEIPT'
     ORDER BY a.created_at DESC
     LIMIT 1`,
    [sessionId],
  );
  return res.rows[0] ? mapAttachmentRow(res.rows[0]) : null;
}

export async function queryBankReceiptSignals(
  runner: Pick<RagVectorDbClient, 'query'>,
  sessionId: string,
): Promise<{
  hasNonReceiptImage: boolean;
  hasValidFinancialReceipt: boolean;
  latestBankReceipt: ChatReceiptAttachment | null;
}> {
  const res = await runner.query<ReceiptAttachmentDbRow>(
    `SELECT a.*, dup.order_code AS duplicate_of_order_code
     FROM chat_receipt_attachments a
     LEFT JOIN chat_receipt_attachments dup ON dup.id = a.duplicate_of_attachment_id
     WHERE a.session_id = $1
       AND a.attachment_type = 'BANK_RECEIPT'
     ORDER BY a.created_at DESC`,
    [sessionId],
  );
  const mapped = res.rows.map(mapAttachmentRow);
  const hasNonReceiptImage = mapped.some(
    (a) => a.forensicsVerdict === ReceiptForensicsVerdict.NON_RECEIPT_IMAGE,
  );
  const hasValidFinancialReceipt = mapped.some(
    (a) =>
      a.forensicsVerdict === ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH ||
      a.forensicsVerdict === ReceiptForensicsVerdict.CLEAN ||
      a.forensicsVerdict === ReceiptForensicsVerdict.UNVERIFIED_OFFLINE ||
      (a.receiptExtraction?.isFinancialReceipt === true &&
        a.forensicsVerdict !== ReceiptForensicsVerdict.FORGED_OR_REUSED_RECEIPT &&
        a.forensicsVerdict !== ReceiptForensicsVerdict.DUPLICATE_RECEIPT &&
        a.forensicsVerdict !== ReceiptForensicsVerdict.EXIF_SUSPICIOUS &&
        a.forensicsVerdict !== ReceiptForensicsVerdict.NON_RECEIPT_IMAGE),
  );
  return {
    hasNonReceiptImage,
    hasValidFinancialReceipt,
    latestBankReceipt: mapped[0] ?? null,
  };
}

export async function querySessionAttachmentSignals(
  runner: Pick<RagVectorDbClient, 'query'>,
  sessionId: string,
): Promise<{
  hasGarmentPhoto: boolean;
  hasOnlyInvalidOrSensitiveImages: boolean;
  hasNonReceiptImage: boolean;
  hasValidFinancialReceipt: boolean;
  latestBankReceipt: ChatReceiptAttachment | null;
  latestAttachment: ChatReceiptAttachment | null;
}> {
  const res = await runner.query<ReceiptAttachmentDbRow>(
    `SELECT a.*, dup.order_code AS duplicate_of_order_code
     FROM chat_receipt_attachments a
     LEFT JOIN chat_receipt_attachments dup ON dup.id = a.duplicate_of_attachment_id
     WHERE a.session_id = $1
     ORDER BY a.created_at DESC`,
    [sessionId],
  );
  const mapped = res.rows.map(mapAttachmentRow);
  const bankReceipts = mapped.filter(
    (a) =>
      a.attachmentType === ChatAttachmentType.BANK_RECEIPT ||
      a.imageCategory === ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF,
  );
  const hasGarmentPhoto = mapped.some(
    (a) =>
      a.imageCategory === ChatImageProofCategory.GARMENT_PHOTO ||
      (!a.imageCategory && a.attachmentType === ChatAttachmentType.DAMAGE_PROOF),
  );
  const hasNonReceiptImage = bankReceipts.some(
    (a) => a.forensicsVerdict === ReceiptForensicsVerdict.NON_RECEIPT_IMAGE,
  );
  const hasValidFinancialReceipt = bankReceipts.some(
    (a) =>
      a.forensicsVerdict === ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH ||
      a.forensicsVerdict === ReceiptForensicsVerdict.CLEAN ||
      a.forensicsVerdict === ReceiptForensicsVerdict.UNVERIFIED_OFFLINE ||
      a.verifiedOrderContext?.matched === true ||
      (a.receiptExtraction?.isFinancialReceipt === true &&
        a.forensicsVerdict !== ReceiptForensicsVerdict.FORGED_OR_REUSED_RECEIPT &&
        a.forensicsVerdict !== ReceiptForensicsVerdict.DUPLICATE_RECEIPT &&
        a.forensicsVerdict !== ReceiptForensicsVerdict.EXIF_SUSPICIOUS &&
        a.forensicsVerdict !== ReceiptForensicsVerdict.NON_RECEIPT_IMAGE),
  );
  const hasOnlyInvalidOrSensitiveImages =
    mapped.length > 0 &&
    mapped.every(
      (a) =>
        a.imageCategory === ChatImageProofCategory.SENSITIVE_ID_CARD ||
        a.imageCategory === ChatImageProofCategory.INVALID_OR_UNREADABLE ||
        a.forensicsVerdict === ReceiptForensicsVerdict.NON_RECEIPT_IMAGE ||
        a.forensicsVerdict === ReceiptForensicsVerdict.SENSITIVE_ID_REDACTED,
    );
  return {
    hasGarmentPhoto,
    hasOnlyInvalidOrSensitiveImages,
    hasNonReceiptImage,
    hasValidFinancialReceipt,
    latestBankReceipt: bankReceipts[0] ?? null,
    latestAttachment: mapped[0] ?? null,
  };
}

export interface AttachmentAccessScope {
  channel?: ChatChannel;
  allowedChannels?: readonly ChatChannel[];
  userId?: string | null;
  guestSessionId?: string | null;
  isSuperAdmin?: boolean;
  requireOwner?: boolean;
}

export interface AttachReceiptInput {
  id?: string;
  attachmentType?: ChatAttachmentType;
  imageCategory?: ChatImageProofCategory | null;
  piiRedacted?: boolean;
  redactedRegions?: readonly string[];
  detectedRotationDeg?: number;
  detectedQrPayloads?: readonly string[];
  extractedReferences?: ExtractedPurchaseReferences | null;
  verifiedOrderContext?: VerifiedOrderProofContext | null;
  customerOrderProfile?: CustomerOrderProfile | null;
  legitimacyVerdict?: CustomerLegitimacyVerdict | null;
  orderCode?: string | null;
  caption?: string | null;
  minioBucket: string;
  minioObjectKey: string;
  redactedUrl?: string | null;
  originalPrivateObjectKey?: string | null;
  originalPrivateBucket?: string | null;
  viewLevel?: ChatProofViewLevel | null;
  isIncompleteOrCropped?: boolean;
  redactedFields?: readonly string[];
  ocrAmountVnd?: number | null;
  extractedOrderRefs?: readonly string[];
  matchedOrderCode?: string | null;
  reconciliationDiffVnd?: number | null;
  badgeLabelVi?: string | null;
  mimeType: string;
  byteSize: number;
  phashHex: string;
  exifSuspicious: boolean;
  exifFlags?: readonly string[];
  ocrMode: ReceiptOcrMode;
  ocrExtracted?: Partial<ReceiptOcrExtracted> | null;
  receiptExtraction?: ReceiptSemanticExtraction | null;
  redactedBoxCount?: number;
  expectedAmountVnd?: number | null;
  forensicsVerdict?: ReceiptForensicsVerdict | null;
  qualityIssue?: 'BLURRY' | 'TOO_DARK' | 'BLANK' | null;
  qualityScore?: number | null;
  complaintCategory?: ChatComplaintCategory | null;
  orderStatus?: string | null;
  paymentStatus?: string | null;
  orderTotalVnd?: number | null;
  erpVerificationStatus?: ChatErpVerificationStatus | null;
  erpContext?: ChatSilentErpContext | null;
  erpReceiptCrossCheck?: ErpReceiptCrossCheck | null;
  abuseStrikeSnapshot?: AbuseStrikeSnapshot | null;
  damageProofForensics?: DamageProofForensicsReport | Record<string, unknown> | null;
  suppressAdminEscalation?: boolean;
  closeSessionAsAbuse?: boolean;
  stage2AbuseProtection?: boolean;
  actorId?: string | null;
  actorRole?: string | null;
  correlationId?: string;
}

export interface AttachReceiptResult {
  attachment: ChatReceiptAttachment;
  message: ChatMessageDTO;
  assistantMessage?: ChatMessageDTO | null;
  session: ChatSessionDTO;
  erpReceiptCrossCheck?: ErpReceiptCrossCheck | null;
  abuseStrikeSnapshot?: AbuseStrikeSnapshot | null;
  verifiedOrderContext?: VerifiedOrderProofContext | null;
  customerOrderProfile?: CustomerOrderProfile | null;
  legitimacyVerdict?: CustomerLegitimacyVerdict | null;
  autoEscalated: boolean;
  handoverEvent: ChatHandoverEventDTO | null;
  handoverSummary: ChatHandoverSummaryCard | null;
  realtimeBroadcasted: boolean;
}

export interface ReceiptForensicsServiceDeps {
  getDb(): Promise<RagVectorDbClient>;
  getSessionRowById(sessionId: string): Promise<SessionDbRow | null>;
  assertSessionOwnership(row: SessionDbRow, scope: AttachmentAccessScope): void;
  toSessionDto(row: SessionDbRow): ChatSessionDTO;
  createError(
    statusCode: 400 | 401 | 403 | 404 | 409 | 410 | 422 | 500,
    code: ChatSessionErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ): Error;
  loadPriorCustomerFrustrationContext(
    sessionId: string,
    maxTurns?: number,
  ): Promise<{
    priorUserMessages: string[];
    priorTurnHistory: FrustrationTrajectoryPoint[];
  }>;
  appendMessageTx(
    tx: Pick<RagVectorDbClient, 'query'>,
    params: AppendMessageTxParams,
  ): Promise<ChatMessageDTO>;
  recomputeIntegrityChainFromSeqTx(
    tx: Pick<RagVectorDbClient, 'query'>,
    sessionId: string,
    fromSeqNo: number,
  ): Promise<void>;
  appendSessionBlindHashesTx(
    tx: Pick<RagVectorDbClient, 'query'>,
    sessionId: string,
    extraText: string | null | undefined,
  ): Promise<void>;
  buildOmnichannelHighSpecificitySessionHashes(params: {
    texts?: readonly (string | null | undefined)[];
    structuredJsonPayloads?: readonly unknown[];
  }): string[];
  cryptoEngine: ChatCryptoEngine;
  maxSessionBlindIndexHashes: number;
  fraudRingService: FraudRingAndDossierService | null;
  logger: Logger;
  getMaxReceiptClarificationTurns(): number;
  computeTabCounts(scope: {
    allowedChannels?: readonly ChatChannel[];
    currentAgentId?: string | null;
  }): Promise<AdminChatbotTabCounts>;
  emitRealtimeEvent(params: EmitRealtimeEventParams): Promise<boolean>;
  executeAbuseSessionLock(params: {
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
  }>;
  executeAlreadyPaidAutoResolve(params: {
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
  }>;
  ragService: CopilotRagService;
  cancelWaitingEvidenceTimers(sessionId: string): Promise<void>;
}

function mapNonShreddedAttachmentStorage(
  deps: Pick<ReceiptForensicsServiceDeps, 'createError'>,
  sessionId: string,
  row: ReceiptAttachmentDbRow,
): {
  attachment: NormalizedChatMessageAttachment;
  minioBucket: string;
  minioObjectKey: string;
  originalPrivateBucket: string | null;
  originalPrivateObjectKey: string | null;
} {
  const rawObjectKey = String(row.minio_object_key ?? '').trim();
  if (!rawObjectKey || rawObjectKey === SHREDDED_ATTACHMENT_OBJECT_KEY) {
    throw deps.createError(
      410,
      'ATTACHMENT_SHREDDED',
      `Ảnh đính kèm "${row.id}" đã bị hủy theo yêu cầu Crypto-Shredding.`,
      { sessionId, attachmentId: String(row.id), shredded: true },
    );
  }
  const mapped = mapAttachmentRow(row);
  return {
    attachment: mapped,
    minioBucket: String(row.minio_bucket),
    minioObjectKey: rawObjectKey,
    originalPrivateBucket: mapped.originalPrivateBucket ?? null,
    originalPrivateObjectKey: mapped.originalPrivateObjectKey ?? null,
  };
}

export async function executeGetSessionAttachment(
  deps: Pick<
    ReceiptForensicsServiceDeps,
    'getDb' | 'getSessionRowById' | 'assertSessionOwnership' | 'createError'
  >,
  sessionId: string,
  attachmentId: string,
  scope: AttachmentAccessScope = {},
): Promise<{
  attachment: NormalizedChatMessageAttachment;
  minioBucket: string;
  minioObjectKey: string;
  originalPrivateBucket: string | null;
  originalPrivateObjectKey: string | null;
}> {
  const sessionRow = await deps.getSessionRowById(sessionId);
  if (!sessionRow) {
    throw deps.createError(
      404,
      ErrorCode.NOT_FOUND,
      `Không tìm thấy phiên trò chuyện "${sessionId}".`,
    );
  }
  deps.assertSessionOwnership(sessionRow, scope);

  const db = await deps.getDb();
  const res = await db.query<ReceiptAttachmentDbRow>(
    `SELECT a.*, dup.order_code AS duplicate_of_order_code
     FROM chat_receipt_attachments a
     LEFT JOIN chat_receipt_attachments dup ON dup.id = a.duplicate_of_attachment_id
     WHERE a.session_id = $1 AND a.id = $2`,
    [sessionId, attachmentId],
  );
  const row = res.rows[0];
  if (!row) {
    throw deps.createError(
      404,
      ErrorCode.NOT_FOUND,
      `Không tìm thấy tệp đính kèm "${attachmentId}" trong phiên "${sessionId}".`,
    );
  }
  return mapNonShreddedAttachmentStorage(deps, sessionId, row);
}

export async function executeGetMessageAttachmentByIndex(
  deps: Pick<
    ReceiptForensicsServiceDeps,
    'getDb' | 'getSessionRowById' | 'assertSessionOwnership' | 'createError'
  >,
  messageId: string,
  attachmentIdx: number,
  scope: AttachmentAccessScope = {},
): Promise<{
  sessionId: string;
  messageId: string;
  attachmentIdx: number;
  attachment: NormalizedChatMessageAttachment;
  minioBucket: string;
  minioObjectKey: string;
  originalPrivateBucket: string | null;
  originalPrivateObjectKey: string | null;
}> {
  if (!Number.isInteger(attachmentIdx) || attachmentIdx < 0) {
    throw deps.createError(
      400,
      ErrorCode.VALIDATION_ERROR,
      `Chỉ số ảnh đính kèm "${attachmentIdx}" không hợp lệ.`,
    );
  }
  const db = await deps.getDb();
  const msgRes = await db.query<
    Pick<MessageDbRow, 'id' | 'session_id' | 'attachments_jsonb'>
  >(
    `SELECT id, session_id, attachments_jsonb FROM chat_messages WHERE id = $1`,
    [messageId],
  );
  const msgRow = msgRes.rows[0];
  if (!msgRow) {
    throw deps.createError(
      404,
      ErrorCode.NOT_FOUND,
      `Không tìm thấy tin nhắn "${messageId}".`,
    );
  }
  const sessionRow = await deps.getSessionRowById(String(msgRow.session_id));
  if (!sessionRow) {
    throw deps.createError(
      404,
      ErrorCode.NOT_FOUND,
      `Không tìm thấy phiên trò chuyện "${msgRow.session_id}".`,
    );
  }
  deps.assertSessionOwnership(sessionRow, scope);

  const attRes = await db.query<ReceiptAttachmentDbRow>(
    `SELECT a.*, dup.order_code AS duplicate_of_order_code
     FROM chat_receipt_attachments a
     LEFT JOIN chat_receipt_attachments dup ON dup.id = a.duplicate_of_attachment_id
     WHERE a.session_id = $1 AND a.message_id = $2
     ORDER BY a.created_at ASC`,
    [msgRow.session_id, messageId],
  );
  let targetRow = attRes.rows[attachmentIdx];
  if (!targetRow) {
    const jsonList = parseJsonValue<unknown[]>(msgRow.attachments_jsonb, []);
    const candidateItem =
      Array.isArray(jsonList) &&
      jsonList[attachmentIdx] &&
      typeof jsonList[attachmentIdx] === 'object'
        ? (jsonList[attachmentIdx] as Record<string, unknown>)
        : null;
    const candAttId =
      (typeof candidateItem?.id === 'string' && candidateItem.id.trim()) ||
      (typeof candidateItem?.attachmentId === 'string' &&
        candidateItem.attachmentId.trim()) ||
      '';
    if (candAttId) {
      const byIdRes = await db.query<ReceiptAttachmentDbRow>(
        `SELECT a.*, dup.order_code AS duplicate_of_order_code
         FROM chat_receipt_attachments a
         LEFT JOIN chat_receipt_attachments dup ON dup.id = a.duplicate_of_attachment_id
         WHERE a.session_id = $1 AND a.id = $2`,
        [msgRow.session_id, candAttId],
      );
      targetRow = byIdRes.rows[0];
    }
  }
  if (!targetRow) {
    throw deps.createError(
      404,
      ErrorCode.NOT_FOUND,
      `Không tìm thấy ảnh đính kèm thứ ${attachmentIdx} trên tin nhắn "${messageId}".`,
    );
  }
  return {
    sessionId: String(msgRow.session_id),
    messageId,
    attachmentIdx,
    ...mapNonShreddedAttachmentStorage(deps, String(msgRow.session_id), targetRow),
  };
}

export async function executeAttachReceiptToSession(
  deps: ReceiptForensicsServiceDeps,
  sessionId: string,
  input: AttachReceiptInput,
  scope: AttachmentAccessScope = {},
): Promise<AttachReceiptResult> {
  const existing = await deps.getSessionRowById(sessionId);
  if (!existing) {
    throw deps.createError(
      404,
      ErrorCode.NOT_FOUND,
      `Không tìm thấy phiên trò chuyện "${sessionId}".`,
    );
  }
  deps.assertSessionOwnership(existing, scope);

  const existingDto = deps.toSessionDto(existing);
  const effectiveAttachmentType: ChatAttachmentType =
    input.attachmentType ?? ChatAttachmentType.AUTO;

  const parsedReceiptExtraction =
    input.receiptExtraction !== undefined && input.receiptExtraction !== null
      ? ReceiptSemanticExtractionSchema.safeParse(input.receiptExtraction)
      : null;
  const normalizedReceiptExtraction: ReceiptSemanticExtraction | null =
    parsedReceiptExtraction?.success ? parsedReceiptExtraction.data : null;

  const parsedErpCrossCheck =
    input.erpReceiptCrossCheck !== undefined && input.erpReceiptCrossCheck !== null
      ? ErpReceiptCrossCheckSchema.safeParse(input.erpReceiptCrossCheck)
      : null;
  const normalizedErpCrossCheck: ErpReceiptCrossCheck | null =
    parsedErpCrossCheck?.success ? parsedErpCrossCheck.data : null;

  const parsedAbuseStrikeSnapshot =
    input.abuseStrikeSnapshot !== undefined && input.abuseStrikeSnapshot !== null
      ? AbuseStrikeSnapshotSchema.safeParse(input.abuseStrikeSnapshot)
      : null;
  const normalizedAbuseStrikeSnapshot: AbuseStrikeSnapshot | null =
    parsedAbuseStrikeSnapshot?.success ? parsedAbuseStrikeSnapshot.data : null;

  const parsedExtractedRefs =
    input.extractedReferences !== undefined && input.extractedReferences !== null
      ? ExtractedPurchaseReferencesSchema.safeParse(input.extractedReferences)
      : null;
  const normalizedExtractedRefs: ExtractedPurchaseReferences | null =
    parsedExtractedRefs?.success ? parsedExtractedRefs.data : null;

  const normalizedVerifiedOrderContext = parseWithSchema<VerifiedOrderProofContext>(
    VerifiedOrderProofContextSchema,
    input.verifiedOrderContext,
  );
  const incomingCustomerOrderProfile = parseWithSchema<CustomerOrderProfile>(
    CustomerOrderProfileSchema,
    input.customerOrderProfile,
  );
  const incomingLegitimacyVerdict: CustomerLegitimacyVerdict | null =
    parseWithSchema<CustomerLegitimacyVerdict>(
      CustomerLegitimacyVerdictSchema,
      input.legitimacyVerdict,
    ) ??
    incomingCustomerOrderProfile?.legitimacyVerdict ??
    null;

  const effectiveCustomerOrderProfile: CustomerOrderProfile | null =
    incomingCustomerOrderProfile ?? existingDto.customerOrderProfile ?? null;
  const effectiveLegitimacyVerdict: CustomerLegitimacyVerdict | null =
    incomingLegitimacyVerdict ??
    effectiveCustomerOrderProfile?.legitimacyVerdict ??
    existingDto.legitimacyVerdict ??
    null;

  const stage2AbuseProtection = Boolean(input.stage2AbuseProtection);
  const closeSessionAsAbuse =
    Boolean(input.closeSessionAsAbuse) ||
    normalizedAbuseStrikeSnapshot?.restrictionLevel ===
      AbuseRestrictionLevel.SESSION_LOCKED;
  const isUnverifiedOwnership =
    normalizedErpCrossCheck?.matchStatus ===
    ErpReceiptCrossCheckMatchStatus.UNVERIFIED_ORDER_OWNERSHIP;

  const rawDetectedAmount =
    input.ocrExtracted?.detectedAmountVnd !== undefined &&
    input.ocrExtracted?.detectedAmountVnd !== null
      ? input.ocrExtracted.detectedAmountVnd
      : normalizedReceiptExtraction?.extractedAmountVnd ??
        normalizedExtractedRefs?.extractedAmountVnd ??
        null;
  const rawDetectedOrderCode =
    (typeof input.ocrExtracted?.detectedOrderCode === 'string' &&
      input.ocrExtracted.detectedOrderCode.trim()) ||
    normalizedReceiptExtraction?.extractedOrderCode ||
    normalizedExtractedRefs?.orderCodes[0] ||
    null;
  const rawDetectedBankName =
    (typeof input.ocrExtracted?.detectedBankName === 'string' &&
      input.ocrExtracted.detectedBankName.trim()) ||
    normalizedReceiptExtraction?.bankOrWalletName ||
    null;
  const rawDetectedTxRef =
    (typeof input.ocrExtracted?.detectedTxRef === 'string' &&
      input.ocrExtracted.detectedTxRef.trim()) ||
    normalizedReceiptExtraction?.transactionRef ||
    null;

  const normalizedOcr: ReceiptOcrExtracted = {
    detectedAmountVnd:
      rawDetectedAmount !== undefined && rawDetectedAmount !== null
        ? Math.max(0, Math.round(Number(rawDetectedAmount)))
        : null,
    detectedOrderCode:
      typeof rawDetectedOrderCode === 'string' && rawDetectedOrderCode.trim()
        ? rawDetectedOrderCode.trim().toUpperCase()
        : null,
    detectedBankName:
      typeof rawDetectedBankName === 'string' && rawDetectedBankName.trim()
        ? rawDetectedBankName.trim()
        : null,
    detectedTxRef:
      typeof rawDetectedTxRef === 'string' && rawDetectedTxRef.trim()
        ? rawDetectedTxRef.trim()
        : null,
    maskedAccountHints: Array.isArray(input.ocrExtracted?.maskedAccountHints)
      ? input.ocrExtracted.maskedAccountHints.map(String)
      : [],
  };

  const erp = normalizeSilentErpContext({
    complaintCategory: input.complaintCategory ?? null,
    orderCode: input.orderCode ?? normalizedOcr.detectedOrderCode ?? null,
    orderStatus: input.orderStatus ?? null,
    paymentStatus: input.paymentStatus ?? null,
    orderTotalVnd: input.orderTotalVnd ?? null,
    erpVerificationStatus: input.erpVerificationStatus ?? null,
    erpContext: input.erpContext ?? null,
  });

  const verifiedMatchedOrderCode =
    normalizedVerifiedOrderContext?.matched && normalizedVerifiedOrderContext.orderCode
      ? normalizedVerifiedOrderContext.orderCode.trim().toUpperCase()
      : null;
  const verifiedMatchedOrderTotal =
    normalizedVerifiedOrderContext?.matched &&
    normalizedVerifiedOrderContext.grandTotalVnd !== null &&
    Number.isFinite(normalizedVerifiedOrderContext.grandTotalVnd)
      ? Math.max(0, Math.round(normalizedVerifiedOrderContext.grandTotalVnd))
      : null;

  const effectiveOrderCode =
    verifiedMatchedOrderCode ||
    input.orderCode?.trim().toUpperCase() ||
    erp.orderCode ||
    (!isUnverifiedOwnership
      ? normalizedErpCrossCheck?.matchedOrderCode?.trim().toUpperCase() || null
      : null) ||
    normalizedOcr.detectedOrderCode ||
    existing.attributed_order_code?.trim().toUpperCase() ||
    null;
  const effectiveOrderTotalVnd =
    verifiedMatchedOrderTotal ??
    erp.orderTotalVnd ??
    (!isUnverifiedOwnership
      ? normalizedErpCrossCheck?.expectedOrderTotalVnd ?? null
      : null) ??
    (input.expectedAmountVnd !== undefined && input.expectedAmountVnd !== null
      ? Math.max(0, Math.round(Number(input.expectedAmountVnd)))
      : null) ??
    toNullableNumber(existing.order_total_vnd);

  const qualityIssue: 'BLURRY' | 'TOO_DARK' | 'BLANK' | null =
    input.qualityIssue === 'BLURRY' ||
    input.qualityIssue === 'TOO_DARK' ||
    input.qualityIssue === 'BLANK'
      ? input.qualityIssue
      : null;
  const qualityScore =
    input.qualityScore !== undefined &&
    input.qualityScore !== null &&
    Number.isFinite(Number(input.qualityScore))
      ? Number(Number(input.qualityScore).toFixed(3))
      : null;

  const db = await deps.getDb();

  const isPoorQualityInput =
    input.forensicsVerdict === ReceiptForensicsVerdict.IMAGE_QUALITY_POOR ||
    (qualityIssue !== null &&
      normalizedOcr.detectedAmountVnd === null &&
      normalizedOcr.detectedOrderCode === null);

  const isSensitiveIdInput =
    input.imageCategory === ChatImageProofCategory.SENSITIVE_ID_CARD ||
    input.forensicsVerdict === ReceiptForensicsVerdict.SENSITIVE_ID_REDACTED;

  const isNonReceiptInput =
    !isSensitiveIdInput &&
    !isPoorQualityInput &&
    !input.exifSuspicious &&
    (input.forensicsVerdict === ReceiptForensicsVerdict.NON_RECEIPT_IMAGE ||
      (!input.forensicsVerdict &&
        effectiveAttachmentType === ChatAttachmentType.BANK_RECEIPT &&
        normalizedReceiptExtraction?.isFinancialReceipt === false &&
        normalizedReceiptExtraction.documentClass ===
          ReceiptDocumentClass.NON_RECEIPT_IMAGE));

  const isAmbiguousReceiptInput =
    !isSensitiveIdInput &&
    !isPoorQualityInput &&
    !isNonReceiptInput &&
    !input.exifSuspicious &&
    (input.forensicsVerdict === ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT ||
      (!input.forensicsVerdict &&
        effectiveAttachmentType === ChatAttachmentType.BANK_RECEIPT &&
        normalizedReceiptExtraction?.isFinancialReceipt === false &&
        normalizedReceiptExtraction.documentClass ===
          ReceiptDocumentClass.AMBIGUOUS_DOCUMENT));

  const isForgedOrReusedInput =
    input.forensicsVerdict === ReceiptForensicsVerdict.FORGED_OR_REUSED_RECEIPT;

  const isVerifiedReceiptMatchInput =
    !isSensitiveIdInput &&
    !isPoorQualityInput &&
    !isNonReceiptInput &&
    !isAmbiguousReceiptInput &&
    !isForgedOrReusedInput &&
    input.forensicsVerdict === ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH;

  const hasPurchaseRefSignals = Boolean(
    normalizedVerifiedOrderContext ||
      normalizedReceiptExtraction?.isFinancialReceipt ||
      normalizedOcr.detectedAmountVnd !== null ||
      normalizedOcr.detectedOrderCode ||
      (normalizedExtractedRefs &&
        (normalizedExtractedRefs.orderCodes.length > 0 ||
          normalizedExtractedRefs.receiptNumbers.length > 0 ||
          normalizedExtractedRefs.einvoiceNumbers.length > 0 ||
          normalizedExtractedRefs.receiptVerifyTokens.length > 0)),
  );

  const resolvedImageCategory: ChatImageProofCategory = (() => {
    if (input.imageCategory) {
      return input.imageCategory;
    }
    if (isSensitiveIdInput) {
      return ChatImageProofCategory.SENSITIVE_ID_CARD;
    }
    if (isPoorQualityInput || isNonReceiptInput) {
      return ChatImageProofCategory.INVALID_OR_UNREADABLE;
    }
    if (effectiveAttachmentType === ChatAttachmentType.DAMAGE_PROOF) {
      return ChatImageProofCategory.GARMENT_PHOTO;
    }
    if (effectiveAttachmentType === ChatAttachmentType.BANK_RECEIPT) {
      return ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF;
    }
    return hasPurchaseRefSignals
      ? ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF
      : ChatImageProofCategory.INVALID_OR_UNREADABLE;
  })();

  const piiRedacted = Boolean(
    input.piiRedacted ??
      (resolvedImageCategory === ChatImageProofCategory.SENSITIVE_ID_CARD ||
        (input.redactedBoxCount ?? 0) > 0 ||
        (input.redactedRegions && input.redactedRegions.length > 0)),
  );
  const redactedRegions: string[] = Array.isArray(input.redactedRegions)
    ? input.redactedRegions.map(String).filter(Boolean)
    : [];
  const detectedRotationDegRaw = Number(input.detectedRotationDeg ?? 0);
  const detectedRotationDeg = Number.isFinite(detectedRotationDegRaw)
    ? Math.round(detectedRotationDegRaw)
    : 0;

  let duplicateOfAttachmentId: string | null = null;
  let duplicateOfOrderCode: string | null = null;
  let phashHammingDistance: number | null = null;

  const skipPhashDuplicateCheck =
    resolvedImageCategory === ChatImageProofCategory.SENSITIVE_ID_CARD ||
    resolvedImageCategory === ChatImageProofCategory.INVALID_OR_UNREADABLE ||
    isPoorQualityInput ||
    isNonReceiptInput ||
    isAmbiguousReceiptInput;

  if (
    !skipPhashDuplicateCheck &&
    (effectiveAttachmentType === ChatAttachmentType.BANK_RECEIPT ||
      effectiveAttachmentType === ChatAttachmentType.DAMAGE_PROOF ||
      resolvedImageCategory === ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF ||
      resolvedImageCategory === ChatImageProofCategory.GARMENT_PHOTO) &&
    /^[0-9a-f]{16}$/i.test(input.phashHex.trim())
  ) {
    const candidateLshBands = computePhashLshBands(input.phashHex.trim());
    const priorRes = await db.query<{
      id: string;
      session_id: string;
      order_code: string | null;
      phash_hex: string;
    }>(
      `SELECT id, session_id, order_code, phash_hex
       FROM chat_receipt_attachments
       WHERE (attachment_type = $3 OR image_category = $4)
         AND (
           cardinality($5::text[]) = 0
           OR cardinality(phash_lsh_bands) = 0
           OR phash_lsh_bands && $5::text[]
         )
         AND forensics_verdict NOT IN ('IMAGE_QUALITY_POOR', 'NON_RECEIPT_IMAGE', 'AMBIGUOUS_RECEIPT', 'SENSITIVE_ID_REDACTED')
         AND (
           session_id <> $1
           OR ($2::text IS NOT NULL AND order_code IS NOT NULL AND UPPER(order_code) <> UPPER($2::text))
         )
       ORDER BY created_at DESC
       LIMIT 500`,
      [
        sessionId,
        effectiveOrderCode,
        effectiveAttachmentType,
        resolvedImageCategory,
        candidateLshBands,
      ],
    );

    let minDist = Number.POSITIVE_INFINITY;
    let bestRow: { id: string; order_code: string | null } | null = null;
    for (const prior of priorRes.rows) {
      const dist = hammingDistance64Hex(input.phashHex, prior.phash_hex);
      if (dist < minDist) {
        minDist = dist;
        bestRow = prior;
      }
    }

    if (bestRow && Number.isFinite(minDist)) {
      phashHammingDistance = minDist;
      if (minDist <= DUPLICATE_RECEIPT_HAMMING_THRESHOLD) {
        duplicateOfAttachmentId = bestRow.id;
        duplicateOfOrderCode = bestRow.order_code ? String(bestRow.order_code) : null;
      }
    }
  }

  const expectedAmountVnd = isUnverifiedOwnership
    ? null
    : input.expectedAmountVnd !== undefined && input.expectedAmountVnd !== null
      ? Math.max(0, Math.round(Number(input.expectedAmountVnd)))
      : normalizedErpCrossCheck?.expectedOrderTotalVnd ?? erp.orderTotalVnd;
  const amountDiscrepancyVnd = isUnverifiedOwnership
    ? null
    : normalizedErpCrossCheck?.amountDeltaVnd !== undefined &&
        normalizedErpCrossCheck?.amountDeltaVnd !== null
      ? normalizedErpCrossCheck.amountDeltaVnd
      : normalizedOcr.detectedAmountVnd !== null && expectedAmountVnd !== null
        ? normalizedOcr.detectedAmountVnd - expectedAmountVnd
        : erp.discrepancyVnd;

  let forensicsVerdict: ReceiptForensicsVerdict;
  if (resolvedImageCategory === ChatImageProofCategory.SENSITIVE_ID_CARD) {
    forensicsVerdict = ReceiptForensicsVerdict.SENSITIVE_ID_REDACTED;
  } else if (isForgedOrReusedInput) {
    forensicsVerdict = ReceiptForensicsVerdict.FORGED_OR_REUSED_RECEIPT;
  } else if (
    duplicateOfAttachmentId !== null &&
    phashHammingDistance !== null &&
    phashHammingDistance <= DUPLICATE_RECEIPT_HAMMING_THRESHOLD
  ) {
    forensicsVerdict = ReceiptForensicsVerdict.DUPLICATE_RECEIPT;
  } else if (isNonReceiptInput) {
    forensicsVerdict = ReceiptForensicsVerdict.NON_RECEIPT_IMAGE;
  } else if (isAmbiguousReceiptInput) {
    forensicsVerdict = ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT;
  } else if (isVerifiedReceiptMatchInput && !input.exifSuspicious) {
    forensicsVerdict = ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH;
  } else if (
    input.forensicsVerdict === ReceiptForensicsVerdict.AMOUNT_MISMATCH ||
    (normalizedOcr.detectedAmountVnd !== null &&
      expectedAmountVnd !== null &&
      normalizedOcr.detectedAmountVnd !== expectedAmountVnd)
  ) {
    forensicsVerdict = ReceiptForensicsVerdict.AMOUNT_MISMATCH;
  } else if (input.exifSuspicious) {
    forensicsVerdict = ReceiptForensicsVerdict.EXIF_SUSPICIOUS;
  } else if (isPoorQualityInput) {
    forensicsVerdict = ReceiptForensicsVerdict.IMAGE_QUALITY_POOR;
  } else if (resolvedImageCategory === ChatImageProofCategory.INVALID_OR_UNREADABLE) {
    forensicsVerdict = ReceiptForensicsVerdict.NON_RECEIPT_IMAGE;
  } else if (input.ocrMode === ReceiptOcrMode.FALLBACK_OFFLINE) {
    forensicsVerdict = ReceiptForensicsVerdict.UNVERIFIED_OFFLINE;
  } else {
    forensicsVerdict = ReceiptForensicsVerdict.CLEAN;
  }

  const attachmentId = input.id?.trim() || `att_${randomUUID()}`;
  const cleanCaption = input.caption?.trim() || '';
  const categoryLabelForMessage =
    resolvedImageCategory === ChatImageProofCategory.SENSITIVE_ID_CARD
      ? 'Ảnh đính kèm (đã che mờ thông tin cá nhân)'
      : resolvedImageCategory === ChatImageProofCategory.INVALID_OR_UNREADABLE
        ? 'Ảnh đính kèm'
        : resolvedImageCategory === ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF
          ? `Ảnh hóa đơn / chứng từ thanh toán${effectiveOrderCode ? ` · ${effectiveOrderCode}` : ''}`
          : `Ảnh sản phẩm thực tế${effectiveOrderCode ? ` · ${effectiveOrderCode}` : ''}`;
  const defaultCaption =
    resolvedImageCategory === ChatImageProofCategory.SENSITIVE_ID_CARD
      ? 'Khách hàng đã gửi một hình ảnh đính kèm (hệ thống đã tự động làm mờ thông tin cá nhân nhạy cảm).'
      : resolvedImageCategory === ChatImageProofCategory.INVALID_OR_UNREADABLE
        ? 'Khách hàng đã gửi một hình ảnh đính kèm.'
        : resolvedImageCategory === ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF
          ? `Khách hàng gửi ảnh hóa đơn / chứng từ thanh toán${effectiveOrderCode ? ` cho đơn ${effectiveOrderCode}` : ''}.`
          : `Khách hàng gửi ảnh sản phẩm thực tế${effectiveOrderCode ? ` cho đơn ${effectiveOrderCode}` : ''}.`;
  const userMessageContent = cleanCaption
    ? `[${categoryLabelForMessage}] ${cleanCaption}`
    : defaultCaption;

  const priorAttSignals = await querySessionAttachmentSignals(db, sessionId);

  const effectiveOriginalPrivateObjectKey: string | null =
    resolvedImageCategory === ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF &&
    typeof input.originalPrivateObjectKey === 'string' &&
    input.originalPrivateObjectKey.trim() &&
    input.originalPrivateObjectKey.trim() !== SHREDDED_ATTACHMENT_OBJECT_KEY
      ? input.originalPrivateObjectKey.trim()
      : null;
  const effectiveOriginalPrivateBucket: string | null =
    effectiveOriginalPrivateObjectKey !== null
      ? (typeof input.originalPrivateBucket === 'string' &&
        input.originalPrivateBucket.trim()
          ? input.originalPrivateBucket.trim()
          : 'atelier-documents')
      : null;

  const effectiveRedactedFields: string[] =
    Array.isArray(input.redactedFields) && input.redactedFields.length > 0
      ? input.redactedFields.map(String).filter(Boolean)
      : [...redactedRegions];

  const effectiveExtractedOrderRefs: string[] = [];
  if (resolvedImageCategory !== ChatImageProofCategory.SENSITIVE_ID_CARD) {
    if (Array.isArray(input.extractedOrderRefs)) {
      for (const r of input.extractedOrderRefs) {
        pushUniqueRef(effectiveExtractedOrderRefs, r);
      }
    }
    pushUniqueRef(effectiveExtractedOrderRefs, normalizedOcr.detectedOrderCode);
    for (const c of normalizedExtractedRefs?.orderCodes ?? []) {
      pushUniqueRef(effectiveExtractedOrderRefs, c);
    }
    for (const r of normalizedExtractedRefs?.receiptNumbers ?? []) {
      pushUniqueRef(effectiveExtractedOrderRefs, r);
    }
    for (const inv of normalizedExtractedRefs?.einvoiceNumbers ?? []) {
      pushUniqueRef(effectiveExtractedOrderRefs, inv);
    }
    for (const vsc of normalizedExtractedRefs?.verificationShortCodes ?? []) {
      pushUniqueRef(effectiveExtractedOrderRefs, vsc);
    }
    pushUniqueRef(effectiveExtractedOrderRefs, normalizedOcr.detectedTxRef);
  }

  const effectiveOcrAmountVnd: number | null =
    resolvedImageCategory === ChatImageProofCategory.SENSITIVE_ID_CARD
      ? null
      : input.ocrAmountVnd !== undefined && input.ocrAmountVnd !== null
        ? Math.max(0, Math.round(Number(input.ocrAmountVnd)))
        : normalizedOcr.detectedAmountVnd ??
          normalizedReceiptExtraction?.extractedAmountVnd ??
          normalizedExtractedRefs?.extractedAmountVnd ??
          null;

  const hasAnyIdentifierOnProof =
    effectiveExtractedOrderRefs.length > 0 ||
    Boolean(normalizedExtractedRefs && normalizedExtractedRefs.receiptVerifyTokens.length > 0);
  const effectiveIsIncompleteOrCropped: boolean =
    resolvedImageCategory !== ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF
      ? false
      : typeof input.isIncompleteOrCropped === 'boolean'
        ? input.isIncompleteOrCropped &&
          !(hasAnyIdentifierOnProof && effectiveOcrAmountVnd !== null && effectiveOcrAmountVnd > 0)
        : !hasAnyIdentifierOnProof &&
          (effectiveOcrAmountVnd === null || effectiveOcrAmountVnd <= 0);

  const effectiveMatchedOrderCode: string | null =
    resolvedImageCategory === ChatImageProofCategory.SENSITIVE_ID_CARD
      ? null
      : (typeof input.matchedOrderCode === 'string' && input.matchedOrderCode.trim()
          ? input.matchedOrderCode.trim().toUpperCase()
          : null) ??
        verifiedMatchedOrderCode ??
        (!isUnverifiedOwnership
          ? normalizedErpCrossCheck?.matchedOrderCode?.trim().toUpperCase() || null
          : null) ??
        effectiveOrderCode;

  const effectiveReconciliationDiffVnd: number | null =
    resolvedImageCategory === ChatImageProofCategory.SENSITIVE_ID_CARD
      ? null
      : input.reconciliationDiffVnd !== undefined
        ? input.reconciliationDiffVnd !== null
          ? Math.round(Number(input.reconciliationDiffVnd))
          : null
        : normalizedVerifiedOrderContext?.amountDiffVnd !== undefined &&
            normalizedVerifiedOrderContext?.amountDiffVnd !== null
          ? Math.round(Number(normalizedVerifiedOrderContext.amountDiffVnd))
          : amountDiscrepancyVnd;

  const effectiveBadgeLabelVi: string =
    typeof input.badgeLabelVi === 'string' && input.badgeLabelVi.trim()
      ? input.badgeLabelVi.trim()
      : deriveAttachmentBadgeLabelVi({
          imageCategory: resolvedImageCategory,
          isIncompleteOrCropped: effectiveIsIncompleteOrCropped,
          reconciliationDiffVnd: effectiveReconciliationDiffVnd,
          piiRedacted,
          forensicsVerdict,
        });

  const defaultProxyImageUrl = `/bff/v1/storefront/chat/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(attachmentId)}/image`;
  const effectiveRedactedUrl: string =
    typeof input.redactedUrl === 'string' && input.redactedUrl.trim()
      ? input.redactedUrl.trim()
      : defaultProxyImageUrl;
  const parsedInputViewLevel =
    typeof input.viewLevel === 'string' && input.viewLevel.trim()
      ? ChatProofViewLevelSchema.safeParse(input.viewLevel.trim().toUpperCase())
      : null;
  const effectiveViewLevel: ChatProofViewLevel =
    resolvedImageCategory === ChatImageProofCategory.SENSITIVE_ID_CARD
      ? ChatProofViewLevel.PARTIAL_STAFF_REDACTED
      : parsedInputViewLevel?.success
        ? parsedInputViewLevel.data
        : effectiveOriginalPrivateObjectKey !== null ||
            piiRedacted ||
            resolvedImageCategory === ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF
          ? ChatProofViewLevel.PARTIAL_STAFF_REDACTED
          : ChatProofViewLevel.LEGACY_REDACTED_ONLY;

  const normalizedDamageProofForensics = extractDamageProofForensicsFromUnknown(
    input.damageProofForensics,
    input.ocrExtracted,
  );
  const ocrPayloadToPersist: Record<string, unknown> = normalizedDamageProofForensics
    ? { ...normalizedOcr, damageProofForensics: normalizedDamageProofForensics }
    : { ...normalizedOcr };

  const isCustomerFacingAttachmentSession =
    String(existing.channel) === ChatChannel.STOREFRONT ||
    (existingDto.sourcePlatform !== undefined &&
      existingDto.sourcePlatform !== OmnichannelPlatform.WEB_STOREFRONT);
  const priorAttFrustrationCtx =
    isCustomerFacingAttachmentSession && cleanCaption.length > 0
      ? await deps.loadPriorCustomerFrustrationContext(sessionId, 6)
      : null;
  const attachmentCaptionFrustrationEval: FrustrationTrajectoryEvaluation | null =
    priorAttFrustrationCtx !== null
      ? evaluateFrustrationTrajectory({
          currentMessage: cleanCaption,
          priorUserMessages: priorAttFrustrationCtx.priorUserMessages,
          priorFrustrationScore: existingDto.frustrationScore ?? 0,
          consecutiveUnresolvedTurns: existingDto.consecutiveUnresolvedTurns ?? 0,
          priorTurnHistory: priorAttFrustrationCtx.priorTurnHistory,
          voucherContext: {
            orderSubtotalVnd: effectiveOrderTotalVnd,
            isVipOrRepeat: (effectiveCustomerOrderProfile?.totalOrders ?? 0) >= 2,
          },
        })
      : null;
  const parsedAttFrustrationTrajectory: FrustrationTrajectory | null =
    attachmentCaptionFrustrationEval
      ? FrustrationTrajectorySchema.parse(attachmentCaptionFrustrationEval)
      : null;

  const { userMessage, persistedAttachment } = await db.transaction(async (tx) => {
    const msg = await deps.appendMessageTx(tx, {
      sessionId,
      senderType: ChatSenderType.USER,
      senderId:
        input.actorId ??
        scope.userId ??
        scope.guestSessionId ??
        existing.user_id ??
        existing.guest_session_id,
      rawContent: userMessageContent,
      securityFlags: parsedAttFrustrationTrajectory
        ? { frustrationTrajectory: parsedAttFrustrationTrajectory }
        : null,
      traceId: input.correlationId ?? null,
    });

    const normalizedPhashHex = input.phashHex.trim().toLowerCase();
    const computedPhashLshBands = computePhashLshBands(normalizedPhashHex);

    const attRes = await tx.query<ReceiptAttachmentDbRow>(
      `INSERT INTO chat_receipt_attachments (
         id, session_id, message_id, attachment_type, order_code,
         minio_bucket, minio_object_key, mime_type, byte_size,
         phash_hex, phash_lsh_bands, duplicate_of_attachment_id, phash_hamming_distance,
         exif_suspicious, exif_flags_jsonb, ocr_mode, ocr_extracted_jsonb,
         redacted_box_count, expected_amount_vnd, amount_discrepancy_vnd,
         forensics_verdict, quality_issue, quality_score,
         receipt_extraction_jsonb, erp_receipt_cross_check_jsonb,
         image_category, pii_redacted, redacted_regions_json,
         detected_rotation_deg, verified_order_context_json,
         original_private_object_key, original_private_bucket,
         is_incomplete_or_cropped, redacted_fields_jsonb,
         reconciliation_diff_vnd, badge_label_vi,
         redacted_url, view_level, created_at
       )
       VALUES (
         $1, $2, $3, $4, $5,
         $6, $7, $8, $9,
         $10, $11::text[], $12, $13,
         $14, $15::jsonb, $16, $17::jsonb,
         $18, $19, $20,
         $21, $22, $23,
         $24::jsonb, $25::jsonb,
         $26, $27, $28::jsonb,
         $29, $30::jsonb,
         $31, $32,
         $33, $34::jsonb,
         $35, $36,
         $37, $38, NOW()
       )
       RETURNING *`,
      [
        attachmentId,
        sessionId,
        msg.id,
        effectiveAttachmentType,
        effectiveOrderCode,
        input.minioBucket,
        input.minioObjectKey,
        input.mimeType,
        Math.max(0, Math.round(input.byteSize)),
        normalizedPhashHex,
        computedPhashLshBands,
        duplicateOfAttachmentId,
        phashHammingDistance,
        Boolean(input.exifSuspicious),
        JSON.stringify(input.exifFlags ?? []),
        input.ocrMode,
        JSON.stringify(ocrPayloadToPersist),
        Math.max(0, Math.round(input.redactedBoxCount ?? 0)),
        expectedAmountVnd,
        amountDiscrepancyVnd,
        forensicsVerdict,
        qualityIssue,
        qualityScore,
        normalizedReceiptExtraction
          ? JSON.stringify(normalizedReceiptExtraction)
          : null,
        normalizedErpCrossCheck
          ? JSON.stringify(normalizedErpCrossCheck)
          : null,
        resolvedImageCategory,
        piiRedacted,
        JSON.stringify(redactedRegions),
        detectedRotationDeg,
        normalizedVerifiedOrderContext
          ? JSON.stringify(normalizedVerifiedOrderContext)
          : null,
        effectiveOriginalPrivateObjectKey,
        effectiveOriginalPrivateBucket,
        effectiveIsIncompleteOrCropped,
        JSON.stringify(effectiveRedactedFields),
        effectiveReconciliationDiffVnd,
        effectiveBadgeLabelVi,
        effectiveRedactedUrl,
        effectiveViewLevel,
      ],
    );

    const mappedAttBase = mapAttachmentRow({
      ...attRes.rows[0],
      duplicate_of_order_code: duplicateOfOrderCode,
    });
    const mergedOrderRefs = [...(mappedAttBase.extractedOrderRefs ?? [])];
    for (const ref of effectiveExtractedOrderRefs) {
      pushUniqueRef(mergedOrderRefs, ref);
    }
    const mappedAtt: NormalizedChatMessageAttachment = {
      ...mappedAttBase,
      ocrAmountVnd: effectiveOcrAmountVnd ?? mappedAttBase.ocrAmountVnd ?? null,
      extractedOrderRefs: mergedOrderRefs,
      matchedOrderCode: effectiveMatchedOrderCode ?? mappedAttBase.matchedOrderCode ?? null,
      reconciliationDiffVnd:
        effectiveReconciliationDiffVnd ?? mappedAttBase.reconciliationDiffVnd ?? null,
      badgeLabelVi: effectiveBadgeLabelVi,
      ...(Array.isArray(input.detectedQrPayloads)
        ? { detectedQrPayloads: input.detectedQrPayloads.map(String) }
        : {}),
      ...(normalizedExtractedRefs ? { extractedReferences: normalizedExtractedRefs } : {}),
      ...(normalizedDamageProofForensics
        ? { damageProofForensics: normalizedDamageProofForensics }
        : {}),
    };

    await tx.query(
      `UPDATE chat_messages SET attachments_jsonb = $2::jsonb WHERE id = $1`,
      [msg.id, JSON.stringify([mappedAtt])],
    );
    await deps.recomputeIntegrityChainFromSeqTx(tx, sessionId, msg.seqNo);

    const existingAbuseLevel =
      existingDto.abuseRestrictionLevel ?? AbuseRestrictionLevel.NONE;
    const effectiveAbuseLevelForDb: AbuseRestrictionLevel = closeSessionAsAbuse
      ? AbuseRestrictionLevel.SESSION_LOCKED
      : normalizedAbuseStrikeSnapshot?.restrictionLevel ?? existingAbuseLevel;
    const effectiveCooldownForDb =
      normalizedAbuseStrikeSnapshot?.cooldownUntil ??
      existingDto.abuseCooldownUntil ??
      null;

    const shouldUpdateOrderAttribution =
      !isUnverifiedOwnership &&
      resolvedImageCategory !== ChatImageProofCategory.SENSITIVE_ID_CARD &&
      resolvedImageCategory !== ChatImageProofCategory.INVALID_OR_UNREADABLE &&
      Boolean(
        effectiveOrderCode ||
          effectiveOrderTotalVnd !== null ||
          erp.complaintCategory,
      );

    const isTerminalLockedForAttachment =
      existing.status === ChatSessionStatus.FLAGGED_ABUSE ||
      existing.status === ChatSessionStatus.ARCHIVED ||
      closeSessionAsAbuse ||
      effectiveAbuseLevelForDb === AbuseRestrictionLevel.SESSION_LOCKED;
    const shouldBumpUnreadInAttachmentTx =
      !isTerminalLockedForAttachment &&
      (existing.status === ChatSessionStatus.ESCALATED_TO_HUMAN ||
        existing.status === ChatSessionStatus.AGENT_HANDLING ||
        hasPendingManualReconciliationOnRow(existing));
    const attachmentUnreadClauseSql = shouldBumpUnreadInAttachmentTx
      ? `, unread_staff_count = COALESCE(unread_staff_count, 0) + 1,
           awaiting_staff_reply = TRUE,
           last_customer_message_at = NOW()`
      : !isTerminalLockedForAttachment
        ? `, last_customer_message_at = NOW()`
        : '';

    const mergedAttFrustrationScore =
      attachmentCaptionFrustrationEval !== null
        ? Math.max(
            0,
            Math.min(
              100,
              Math.round(
                Math.max(
                  existingDto.frustrationScore ?? 0,
                  attachmentCaptionFrustrationEval.currentScore,
                ),
              ),
            ),
          )
        : null;
    const mergedAttFrustrationLevel: FrustrationLevel | null =
      mergedAttFrustrationScore === null
        ? null
        : mergedAttFrustrationScore >= 65 ||
            existingDto.frustrationLevel ===
              FrustrationLevel.HIGH_ESCALATION_RISK ||
            attachmentCaptionFrustrationEval?.level ===
              FrustrationLevel.HIGH_ESCALATION_RISK
          ? FrustrationLevel.HIGH_ESCALATION_RISK
          : mergedAttFrustrationScore >= 35 ||
              existingDto.frustrationLevel === FrustrationLevel.RISING ||
              attachmentCaptionFrustrationEval?.level ===
                FrustrationLevel.RISING
            ? FrustrationLevel.RISING
            : FrustrationLevel.CALM;
    const attFrustrationUpdateSql =
      mergedAttFrustrationScore !== null && mergedAttFrustrationLevel !== null
        ? `, frustration_score = ${mergedAttFrustrationScore},
           frustration_level = '${mergedAttFrustrationLevel}'${
             !isTerminalLockedForAttachment &&
             (Boolean(attachmentCaptionFrustrationEval?.shouldBoostQueuePriority) ||
               mergedAttFrustrationLevel ===
                 FrustrationLevel.HIGH_ESCALATION_RISK)
               ? `, priority_tier = 'CRITICAL',
                  priority_score = GREATEST(COALESCE(priority_score, 10), 92)`
               : ''
           }`
        : '';

    await tx.query(
      `UPDATE chat_sessions
       SET attributed_order_code = COALESCE($2, attributed_order_code),
           order_total_vnd = COALESCE($3, order_total_vnd),
           complaint_category = COALESCE($4, complaint_category),
           erp_receipt_cross_check_jsonb = COALESCE($5::jsonb, erp_receipt_cross_check_jsonb),
           abuse_strike_snapshot_jsonb = COALESCE($6::jsonb, abuse_strike_snapshot_jsonb),
           abuse_restriction_level = $7,
           abuse_cooldown_until = $8::timestamptz,
           verified_order_context_jsonb = COALESCE($9::jsonb, verified_order_context_jsonb),
           customer_order_profile_jsonb = COALESCE($10::jsonb, customer_order_profile_jsonb),
           legitimacy_verdict = COALESCE($11, legitimacy_verdict)${attFrustrationUpdateSql}${attachmentUnreadClauseSql},
           updated_at = NOW()
       WHERE id = $1`,
      [
        sessionId,
        shouldUpdateOrderAttribution ? effectiveOrderCode : null,
        shouldUpdateOrderAttribution ? effectiveOrderTotalVnd : null,
        shouldUpdateOrderAttribution ? erp.complaintCategory : null,
        normalizedErpCrossCheck
          ? JSON.stringify(normalizedErpCrossCheck)
          : null,
        normalizedAbuseStrikeSnapshot
          ? JSON.stringify(normalizedAbuseStrikeSnapshot)
          : null,
        effectiveAbuseLevelForDb,
        effectiveCooldownForDb,
        normalizedVerifiedOrderContext
          ? JSON.stringify(normalizedVerifiedOrderContext)
          : null,
        incomingCustomerOrderProfile
          ? JSON.stringify(incomingCustomerOrderProfile)
          : null,
        incomingLegitimacyVerdict,
      ],
    );

    if (shouldUpdateOrderAttribution && effectiveOrderCode) {
      await deps.appendSessionBlindHashesTx(tx, sessionId, effectiveOrderCode);
    }

    const attachmentHighSpecHashes =
      deps.buildOmnichannelHighSpecificitySessionHashes({
        texts: [cleanCaption],
        structuredJsonPayloads: [
          ocrPayloadToPersist,
          normalizedReceiptExtraction,
        ],
      });
    if (attachmentHighSpecHashes.length > 0) {
      const curBlindRes = await tx.query<{
        session_blind_hashes: string[] | string | null;
        crypto_shredded_at: string | Date | null;
        dek_shredded_at: string | Date | null;
      }>(
        `SELECT session_blind_hashes, crypto_shredded_at, dek_shredded_at
         FROM chat_sessions
         WHERE id = $1`,
        [sessionId],
      );
      const curBlindRow = curBlindRes.rows[0];
      if (
        curBlindRow &&
        !curBlindRow.crypto_shredded_at &&
        !curBlindRow.dek_shredded_at
      ) {
        const mergedAttBlind = deps.cryptoEngine.mergeBlindSearchHashes(
          attachmentHighSpecHashes,
          parseTextArray(curBlindRow.session_blind_hashes),
          deps.maxSessionBlindIndexHashes,
        );
        await tx.query(
          `UPDATE chat_sessions SET session_blind_hashes = $2::text[] WHERE id = $1`,
          [sessionId, mergedAttBlind],
        );
      }
    }

    return {
      userMessage: { ...msg, attachments: [mappedAtt] },
      persistedAttachment: mappedAtt,
    };
  });

  if (deps.fraudRingService) {
    deps.fraudRingService.invalidateGraphCache();
    await deps.fraudRingService
      .evaluateSessionFraudRingCluster(sessionId)
      .catch((fraudErr) => {
        deps.logger.warn(
          {
            sessionId,
            err:
              fraudErr instanceof Error
                ? fraudErr.message
                : String(fraudErr),
          },
          'Non-fatal warning updating fraud_cluster_risk after attachment upload',
        );
      });
  }

  const refreshedSession = deps.toSessionDto(
    (await deps.getSessionRowById(sessionId)) ?? existing,
  );
  const maxClarificationTurns = deps.getMaxReceiptClarificationTurns();
  const priorClarificationTurns = Math.max(
    0,
    Math.round(Number(existing.evidence_clarification_turns ?? 0)),
  );
  const effectiveAbuseLevel: AbuseRestrictionLevel =
    closeSessionAsAbuse || existing.status === ChatSessionStatus.FLAGGED_ABUSE
      ? AbuseRestrictionLevel.SESSION_LOCKED
      : refreshedSession.abuseRestrictionLevel ?? AbuseRestrictionLevel.NONE;
  const effectiveCooldownUntil = refreshedSession.abuseCooldownUntil ?? null;
  const isSessionAbuseLockedNow =
    closeSessionAsAbuse ||
    existing.status === ChatSessionStatus.FLAGGED_ABUSE ||
    effectiveAbuseLevel === AbuseRestrictionLevel.SESSION_LOCKED;
  const isAgentAlreadyHandling =
    existing.status === ChatSessionStatus.AGENT_HANDLING;

  const isAlreadyPaidInErp =
    normalizedErpCrossCheck?.matchStatus ===
    ErpReceiptCrossCheckMatchStatus.ALREADY_PAID_IN_ERP;
  const isVerificationFailureOrReuse =
    forensicsVerdict === ReceiptForensicsVerdict.FORGED_OR_REUSED_RECEIPT ||
    ((stage2AbuseProtection || normalizedAbuseStrikeSnapshot !== null) &&
      resolvedImageCategory === ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF &&
      (forensicsVerdict === ReceiptForensicsVerdict.EXIF_SUSPICIOUS ||
        forensicsVerdict === ReceiptForensicsVerdict.DUPLICATE_RECEIPT));
  const isUploadCooldownAbuse =
    effectiveAbuseLevel === AbuseRestrictionLevel.UPLOAD_COOLDOWN;

  const uploadGateDecision = shouldEscalateToHumanAgent({
    isAttachmentUploadEvent: true,
    imageCategory: resolvedImageCategory,
    verifiedOrderContext: normalizedVerifiedOrderContext ?? existingDto.verifiedOrderContext,
    customerOrderProfile: effectiveCustomerOrderProfile,
    legitimacyVerdict: effectiveLegitimacyVerdict,
  });
  const uploadHarnessPolicy = enforceHandoverHarnessPolicy({
    isAttachmentUploadEvent: true,
    imageCategory: resolvedImageCategory,
    currentStatus: String(existing.status),
  });
  const autoEscalated =
    uploadGateDecision.shouldEscalate && uploadHarnessPolicy.allowEscalation;

  const shouldNotifyAdminOnAttachment =
    !isSessionAbuseLockedNow &&
    !isAlreadyPaidInErp &&
    (isAgentAlreadyHandling ||
      existing.status === ChatSessionStatus.ESCALATED_TO_HUMAN ||
      hasPendingManualReconciliationOnRow(existing));
  const attachmentTabCounts = shouldNotifyAdminOnAttachment
    ? await deps.computeTabCounts({
        allowedChannels:
          refreshedSession.channel === ChatChannel.STOREFRONT
            ? [ChatChannel.STOREFRONT]
            : undefined,
      })
    : undefined;

  const safeRealtimeAttachment = stripOriginalKeysForRealtimeAttachment(persistedAttachment);
  const safeRealtimeUserMessage: ChatMessageDTO = {
    ...userMessage,
    attachments: [safeRealtimeAttachment],
  };
  const msgBroadcasted = await deps.emitRealtimeEvent({
    event: CHAT_SOCKET_EVENTS.MESSAGE,
    sessionId,
    channel: refreshedSession.channel,
    status: refreshedSession.status,
    aiMuted: isAgentAlreadyHandling ? true : refreshedSession.aiMuted,
    notifyAdminQueue: shouldNotifyAdminOnAttachment,
    correlationId: input.correlationId,
    payload: {
      sessionId,
      channel: refreshedSession.channel,
      status: refreshedSession.status,
      aiMuted: isAgentAlreadyHandling ? true : refreshedSession.aiMuted,
      message: safeRealtimeUserMessage,
      attachment: safeRealtimeAttachment,
      ...(shouldNotifyAdminOnAttachment
        ? {
            unreadStaffCount: refreshedSession.unreadStaffCount ?? 0,
            awaitingStaffReply: Boolean(refreshedSession.awaitingStaffReply),
            lastMessagePreview: safeRealtimeUserMessage.contentRedacted,
            lastCustomerMessageAt:
              refreshedSession.lastCustomerMessageAt ?? userMessage.createdAt,
            ...(attachmentTabCounts ? { tabCounts: attachmentTabCounts } : {}),
          }
        : {}),
      timestamp: userMessage.createdAt,
    },
  });

  if (shouldNotifyAdminOnAttachment) {
    await deps.emitRealtimeEvent({
      event: CHAT_SOCKET_EVENTS.SESSION_UNREAD_UPDATED,
      sessionId,
      channel: refreshedSession.channel,
      status: refreshedSession.status,
      aiMuted: isAgentAlreadyHandling ? true : refreshedSession.aiMuted,
      notifyAdminQueue: true,
      broadcastToSessionRoom: false,
      correlationId: input.correlationId,
      payload: {
        sessionId,
        sessionCode: refreshedSession.sessionCode,
        channel: refreshedSession.channel,
        status: refreshedSession.status,
        unreadStaffCount: refreshedSession.unreadStaffCount ?? 0,
        awaitingStaffReply: Boolean(refreshedSession.awaitingStaffReply),
        lastCustomerMessageAt:
          refreshedSession.lastCustomerMessageAt ?? userMessage.createdAt,
        lastStaffReadAt: refreshedSession.lastStaffReadAt ?? null,
        lastMessagePreview: safeRealtimeUserMessage.contentRedacted,
        ...(attachmentTabCounts ? { tabCounts: attachmentTabCounts } : {}),
        timestamp: userMessage.createdAt,
      },
    });
  }

  let handoverEvent: ChatHandoverEventDTO | null = null;
  const handoverSummary: ChatHandoverSummaryCard | null = null;
  let assistantMessage: ChatMessageDTO | null = null;
  let handoverBroadcasted = false;

  if (isAgentAlreadyHandling) {
    // Specialist has already taken over (`AGENT_HANDLING`) -> keep hard mute, no AI auto-reply
  } else if (isSessionAbuseLockedNow) {
    const abuseLockReason =
      normalizedAbuseStrikeSnapshot?.reasonCode
        ? `Khóa phiên tạm thời bởi Abuse Guard (${normalizedAbuseStrikeSnapshot.reasonCode}).`
        : `Khóa phiên tạm thời do tải tệp/chứng từ không hợp lệ nhiều lần (${forensicsVerdict}).`;
    const lockOutcome = await deps.executeAbuseSessionLock({
      sessionId,
      existingRow: existing,
      channel: refreshedSession.channel,
      snapshot: normalizedAbuseStrikeSnapshot,
      reason: abuseLockReason,
      actorId: 'system-abuse-guard',
      actorRole: 'SYSTEM',
      correlationId: input.correlationId,
    });
    handoverEvent = lockOutcome.handoverEvent;
    assistantMessage = lockOutcome.systemMessage;
    handoverBroadcasted = lockOutcome.realtimeBroadcasted;
  } else if (isAlreadyPaidInErp && !normalizedVerifiedOrderContext) {
    const autoRes = await deps.executeAlreadyPaidAutoResolve({
      sessionId,
      existingRow: existing,
      channel: refreshedSession.channel,
      orderCode: normalizedErpCrossCheck?.matchedOrderCode ?? effectiveOrderCode,
      orderStatus: normalizedErpCrossCheck?.orderStatus ?? erp.orderStatus,
      amountVnd:
        normalizedErpCrossCheck?.expectedOrderTotalVnd ??
        normalizedErpCrossCheck?.extractedAmountVnd ??
        effectiveOrderTotalVnd,
      correlationId: input.correlationId,
    });
    handoverEvent = autoRes.handoverEvent;
    assistantMessage = autoRes.assistantMessage;
    handoverBroadcasted = autoRes.realtimeBroadcasted;
  } else {
    const targetStatus: ChatSessionStatus =
      existing.status === ChatSessionStatus.ESCALATED_TO_HUMAN
        ? ChatSessionStatus.ESCALATED_TO_HUMAN
        : ChatSessionStatus.ACTIVE;

    let replyText: string;
    let intentDetected = 'IMAGE_PROOF_REVIEW';
    let nextClarificationTurns: number | null = null;
    let nextOutcome: ReceiptVerificationOutcome | null = null;

    if (resolvedImageCategory === ChatImageProofCategory.SENSITIVE_ID_CARD) {
      intentDetected = 'SENSITIVE_ID_CARD_GUIDANCE';
      replyText = SENSITIVE_OR_INVALID_IMAGE_REPLY_VI;
      if (isUploadCooldownAbuse) {
        nextOutcome = ReceiptVerificationOutcome.FRAUD_OR_ABUSE_BLOCKED;
      }
    } else if (
      resolvedImageCategory === ChatImageProofCategory.INVALID_OR_UNREADABLE
    ) {
      if (
        effectiveCustomerOrderProfile &&
        effectiveCustomerOrderProfile.totalOrders >= 1
      ) {
        intentDetected = 'LEGITIMATE_ORDER_SELECTION_OCR_FALLBACK';
        replyText = formatLegitimatePickOrderReplyVi(effectiveCustomerOrderProfile, {
          ocrFallback: input.ocrMode === ReceiptOcrMode.FALLBACK_OFFLINE,
          imageUnreadable: input.ocrMode !== ReceiptOcrMode.FALLBACK_OFFLINE,
        });
      } else if (
        effectiveLegitimacyVerdict === CustomerLegitimacyVerdict.ZERO_ORDER_ACCOUNT_CLAIM
      ) {
        intentDetected = 'ZERO_ORDER_ACCOUNT_CLAIM';
        replyText = formatZeroOrderAccountReplyVi({ isAttachmentUpload: true });
      } else if (
        effectiveLegitimacyVerdict === CustomerLegitimacyVerdict.UNOWNED_OR_FABRICATED_ORDER
      ) {
        intentDetected = 'UNOWNED_OR_FABRICATED_ORDER';
        replyText = formatUnownedOrFabricatedOrderReplyVi(effectiveOrderCode);
      } else if (
        effectiveLegitimacyVerdict === CustomerLegitimacyVerdict.UNVERIFIED_GUEST_ORDER_CLAIM
      ) {
        intentDetected = 'UNVERIFIED_GUEST_ORDER_CLAIM';
        replyText = formatUnverifiedGuestOrderClaimReplyVi(effectiveOrderCode);
      } else {
        intentDetected = 'INVALID_IMAGE_GUIDANCE';
        replyText = SENSITIVE_OR_INVALID_IMAGE_REPLY_VI;
      }
      if (isUploadCooldownAbuse) {
        nextOutcome = ReceiptVerificationOutcome.FRAUD_OR_ABUSE_BLOCKED;
      }
    } else if (
      resolvedImageCategory === ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF
    ) {
      if (normalizedVerifiedOrderContext?.matched === true) {
        intentDetected = 'ORDER_PROOF_VERIFIED';
        if (forensicsVerdict === ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH) {
          nextOutcome = ReceiptVerificationOutcome.VERIFIED_MATCH;
        }
        replyText = formatVerifiedOrderProofReplyVi(normalizedVerifiedOrderContext, {
          hasGarmentPhoto: priorAttSignals.hasGarmentPhoto,
          includeNextStep: true,
          mode: 'UPLOAD',
        });
      } else if (
        input.ocrMode === ReceiptOcrMode.FALLBACK_OFFLINE &&
        effectiveCustomerOrderProfile &&
        effectiveCustomerOrderProfile.totalOrders >= 1
      ) {
        intentDetected = 'LEGITIMATE_ORDER_SELECTION_OCR_FALLBACK';
        replyText = formatLegitimatePickOrderReplyVi(effectiveCustomerOrderProfile, {
          ocrFallback: true,
        });
      } else if (
        effectiveLegitimacyVerdict === CustomerLegitimacyVerdict.ZERO_ORDER_ACCOUNT_CLAIM &&
        forensicsVerdict !== ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH
      ) {
        intentDetected = 'ZERO_ORDER_ACCOUNT_CLAIM';
        if (isUploadCooldownAbuse) {
          nextOutcome = ReceiptVerificationOutcome.FRAUD_OR_ABUSE_BLOCKED;
        }
        replyText = formatZeroOrderAccountReplyVi({ isAttachmentUpload: true });
      } else if (
        effectiveLegitimacyVerdict === CustomerLegitimacyVerdict.UNOWNED_OR_FABRICATED_ORDER &&
        forensicsVerdict !== ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH
      ) {
        intentDetected = 'UNOWNED_OR_FABRICATED_ORDER';
        if (isUploadCooldownAbuse) {
          nextOutcome = ReceiptVerificationOutcome.FRAUD_OR_ABUSE_BLOCKED;
        }
        replyText = formatUnownedOrFabricatedOrderReplyVi(effectiveOrderCode);
      } else if (normalizedVerifiedOrderContext) {
        if (
          effectiveCustomerOrderProfile &&
          effectiveCustomerOrderProfile.totalOrders >= 1
        ) {
          intentDetected = 'LEGITIMATE_ORDER_SELECTION_OCR_FALLBACK';
          replyText = formatLegitimatePickOrderReplyVi(effectiveCustomerOrderProfile, {
            ocrFallback: input.ocrMode === ReceiptOcrMode.FALLBACK_OFFLINE,
            imageUnreadable: input.ocrMode !== ReceiptOcrMode.FALLBACK_OFFLINE,
          });
        } else {
          intentDetected = 'ORDER_PROOF_UNMATCHED';
          replyText = formatVerifiedOrderProofReplyVi(normalizedVerifiedOrderContext, {
            hasGarmentPhoto: priorAttSignals.hasGarmentPhoto,
            includeNextStep: true,
            mode: 'UPLOAD',
          });
        }
      } else if (isUploadCooldownAbuse || isVerificationFailureOrReuse) {
        intentDetected = 'RECEIPT_VERIFICATION_BLOCKED';
        nextOutcome = ReceiptVerificationOutcome.FRAUD_OR_ABUSE_BLOCKED;
        replyText = isUploadCooldownAbuse
          ? buildAbuseCooldownWarningMessageVi(
              forensicsVerdict,
              normalizedErpCrossCheck,
              normalizedAbuseStrikeSnapshot,
              effectiveCooldownUntil,
            )
          : buildForgedOrReusedReceiptMessageVi(
              forensicsVerdict,
              normalizedErpCrossCheck,
            );
      } else if (
        forensicsVerdict === ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT ||
        forensicsVerdict === ReceiptForensicsVerdict.AMOUNT_MISMATCH
      ) {
        intentDetected = 'RECEIPT_CLARIFICATION_TURN';
        nextClarificationTurns = priorClarificationTurns + 1;
        replyText = buildReceiptClarificationMessageVi({
          turn: nextClarificationTurns,
          maxTurns: maxClarificationTurns,
          verdict: forensicsVerdict,
          crossCheck: normalizedErpCrossCheck,
          extraction: normalizedReceiptExtraction,
          ocr: normalizedOcr,
          orderCode: effectiveOrderCode,
          expectedOrderTotalVnd: expectedAmountVnd,
          amountDiscrepancyVnd,
        });
      } else if (
        normalizedErpCrossCheck?.matchStatus ===
          ErpReceiptCrossCheckMatchStatus.ORDER_NOT_FOUND ||
        normalizedErpCrossCheck?.matchStatus ===
          ErpReceiptCrossCheckMatchStatus.ORDER_NOT_FOUND_OR_MISSING
      ) {
        intentDetected = 'ORDER_PROOF_UNMATCHED';
        replyText = UNMATCHED_ORDER_PROOF_REPLY_VI;
      } else {
        intentDetected = 'PAYMENT_PROOF_RECEIVED';
        if (forensicsVerdict === ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH) {
          nextOutcome = ReceiptVerificationOutcome.VERIFIED_MATCH;
        }
        const orderClause = effectiveOrderCode
          ? ` cho đơn hàng **#${effectiveOrderCode}**`
          : '';
        const amountClause =
          normalizedOcr.detectedAmountVnd !== null
            ? ` với số tiền **${formatVndVi(normalizedOcr.detectedAmountVnd)}**`
            : '';
        const statusClause =
          isPaymentPaidStatus(erp.paymentStatus) &&
          erp.orderStatus &&
          !isOrderCancelledStatus(erp.orderStatus)
            ? ' Trạng thái thanh toán của đơn hàng đã được hệ thống ghi nhận đầy đủ.'
            : '';
        replyText = `TryVibe đã tiếp nhận ảnh chứng từ thanh toán${orderClause}${amountClause}.${statusClause} Quý khách có thể hỏi tiếp TryVibe AI về tình trạng đơn hàng, chính sách đổi trả 7–14 ngày của TryVibe Fashion Store hoặc bấm nút **Nhờ chuyên viên CSKH hỗ trợ** khi cần trao đổi trực tiếp ạ.`;
      }
    } else {
      intentDetected = 'GARMENT_PHOTO_RECEIVED';
      const effectiveSessionVerified =
        normalizedVerifiedOrderContext ?? existingDto.verifiedOrderContext ?? null;
      if (
        effectiveSessionVerified?.matched === true &&
        effectiveSessionVerified.returnPolicy.eligible === true &&
        effectiveSessionVerified.orderCode
      ) {
        const ordTag = `#${effectiveSessionVerified.orderCode.trim().replace(/^#/, '').toUpperCase()}`;
        replyText = `TryVibe đã tiếp nhận ảnh sản phẩm thực tế cho đơn hàng **${ordTag}** (đơn hiện **còn đủ điều kiện đổi trả** trong hạn **${effectiveSessionVerified.returnPolicy.windowDays} ngày** theo quy định của TryVibe Fashion Store). Khi sẵn sàng gửi hồ sơ để chuyên viên CSKH duyệt đổi trả ngay, Quý khách vui lòng nhắn **xác nhận gửi hồ sơ duyệt đổi trả** hoặc bấm nút **Nhờ chuyên viên CSKH hỗ trợ** ạ.`;
      } else if (
        effectiveSessionVerified?.matched === true &&
        !effectiveSessionVerified.returnPolicy.eligible &&
        effectiveSessionVerified.orderCode
      ) {
        const ordTag = `#${effectiveSessionVerified.orderCode.trim().replace(/^#/, '').toUpperCase()}`;
        replyText = `TryVibe đã tiếp nhận ảnh sản phẩm thực tế của Quý khách cho đơn hàng **${ordTag}**.\n${formatVerifiedOrderProofReplyVi(
          effectiveSessionVerified,
          { hasGarmentPhoto: true, includeNextStep: true, mode: 'FOLLOW_UP' },
        )}`;
      } else if (
        effectiveLegitimacyVerdict === CustomerLegitimacyVerdict.ZERO_ORDER_ACCOUNT_CLAIM
      ) {
        intentDetected = 'ZERO_ORDER_ACCOUNT_CLAIM';
        replyText = formatZeroOrderAccountReplyVi({ isAttachmentUpload: true });
      } else if (
        effectiveLegitimacyVerdict === CustomerLegitimacyVerdict.UNOWNED_OR_FABRICATED_ORDER
      ) {
        intentDetected = 'UNOWNED_OR_FABRICATED_ORDER';
        replyText = formatUnownedOrFabricatedOrderReplyVi(effectiveOrderCode);
      } else if (
        effectiveCustomerOrderProfile &&
        effectiveCustomerOrderProfile.totalOrders >= 1
      ) {
        intentDetected = 'LEGITIMATE_ORDER_SELECTION_GARMENT_PHOTO';
        replyText = formatLegitimatePickOrderReplyVi(effectiveCustomerOrderProfile, {
          hasGarmentPhoto: true,
        });
      } else {
        const ordHint = effectiveOrderCode ? ` (tham chiếu **#${effectiveOrderCode}**)` : '';
        replyText = `Cảm ơn Quý khách đã gửi ảnh sản phẩm thực tế${ordHint}. Để TryVibe kiểm tra đơn hàng và quy định đổi trả của TryVibe Fashion Store giúp mình, Quý khách vui lòng gửi kèm ảnh hóa đơn/biên lai (**BL-...**), ảnh lịch sử chuyển khoản hoặc nhắn trực tiếp mã đơn hàng (**ORD-...**) ngay tại khung chat nhé!`;
      }
    }

    const effectiveProofOrderCtx =
      normalizedVerifiedOrderContext ?? existingDto.verifiedOrderContext ?? null;
    const factConsistency = enforceFactConsistencyGuard({
      reply: replyText,
      imageCategory: resolvedImageCategory,
      verifiedOrderContext: effectiveProofOrderCtx,
    });
    replyText = factConsistency.reply;

    const appliedProofRuleIds = new Set<string>(factConsistency.appliedRuleIds);
    if (
      resolvedImageCategory === ChatImageProofCategory.SENSITIVE_ID_CARD ||
      resolvedImageCategory === ChatImageProofCategory.INVALID_OR_UNREADABLE ||
      resolvedImageCategory === ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF
    ) {
      appliedProofRuleIds.add('RULE_PROOF_VALIDATION');
    }
    if (
      resolvedImageCategory === ChatImageProofCategory.GARMENT_PHOTO ||
      effectiveProofOrderCtx?.matched === true
    ) {
      appliedProofRuleIds.add('RULE_RETURN_EXCHANGE_POLICY');
    }
    if (
      intentDetected === 'ORDER_PROOF_UNMATCHED' ||
      intentDetected === 'RECEIPT_CLARIFICATION_TURN'
    ) {
      appliedProofRuleIds.add('RULE_ORDER_MISMATCH_TROUBLESHOOTING');
    }

    const proofRuleCitations = await deps.ragService
      .resolveRuleCardCitations(Array.from(appliedProofRuleIds))
      .catch(() => []);
    const proofRagCitations: ChatRagCitationDTO[] = proofRuleCitations.map((c) => ({
      sourceId: c.sourceId,
      docId: c.sourceId,
      title: c.title,
      snippet: c.snippet,
      score: c.score,
      rrfScore: c.score,
    }));

    assistantMessage = await db.transaction(async (tx) => {
      await tx.query(
        `UPDATE chat_sessions
         SET status = $2,
             ai_muted = FALSE,
             handover_locked_one_way = FALSE,
             evidence_clarification_turns = COALESCE($3, evidence_clarification_turns),
             receipt_verification_outcome = COALESCE($4, receipt_verification_outcome),
             last_ai_confidence = 0.920,
             updated_at = NOW()
         WHERE id = $1`,
        [sessionId, targetStatus, nextClarificationTurns, nextOutcome],
      );

      return deps.appendMessageTx(tx, {
        sessionId,
        senderType: ChatSenderType.AI_ASSISTANT,
        senderId: 'tryvibe-ai-proof-assistant',
        rawContent: replyText,
        intentDetected,
        confidenceScore: 0.92,
        ragCitations: proofRagCitations,
        ragStatus:
          proofRagCitations.length > 0 ? ChatRagStatus.HIT : ChatRagStatus.SKIPPED,
        modelName: 'tryvibe-ai-proof-assistant',
        traceId: input.correlationId ?? null,
        encryptRawContent: false,
      });
    });

    await deps.cancelWaitingEvidenceTimers(sessionId);

    handoverBroadcasted = await deps.emitRealtimeEvent({
      event: CHAT_SOCKET_EVENTS.MESSAGE,
      sessionId,
      channel: refreshedSession.channel,
      status: targetStatus,
      aiMuted: false,
      notifyAdminQueue: false,
      correlationId: input.correlationId,
      payload: {
        sessionId,
        channel: refreshedSession.channel,
        status: targetStatus,
        aiMuted: false,
        message: assistantMessage,
        timestamp: assistantMessage.createdAt,
      },
    });
  }

  const finalSession = deps.toSessionDto(
    (await deps.getSessionRowById(sessionId)) ?? existing,
  );

  return {
    attachment: persistedAttachment,
    message: userMessage,
    ...(assistantMessage ? { assistantMessage } : {}),
    session: finalSession,
    erpReceiptCrossCheck:
      finalSession.erpReceiptCrossCheck ?? normalizedErpCrossCheck,
    abuseStrikeSnapshot:
      finalSession.abuseStrikeSnapshot ?? normalizedAbuseStrikeSnapshot,
    verifiedOrderContext:
      finalSession.verifiedOrderContext ?? normalizedVerifiedOrderContext,
    customerOrderProfile:
      finalSession.customerOrderProfile ?? effectiveCustomerOrderProfile,
    legitimacyVerdict:
      finalSession.legitimacyVerdict ?? effectiveLegitimacyVerdict,
    autoEscalated,
    handoverEvent,
    handoverSummary,
    realtimeBroadcasted: msgBroadcasted || handoverBroadcasted,
  };
}
