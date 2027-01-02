import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  asRecord,
  AbuseRestrictionLevel,
  boundedMapSet,
  CustomerLegitimacyVerdict,
  CustomerOrderProfileIdentityState,
  CustomerOrderProfileRecommendedAction,
  CustomerOrderProfileSchema,
  CustomerOrderSnapshotItemSchema,
  extractPurchaseReferences,
  formatCanonicalOrderCodeCandidates,
  normalizeCompactReference,
  Role,
  type AbuseStrikeSnapshot,
  type ChatComplaintCategory,
  type CustomerOrderProfile,
  type CustomerOrderSnapshotItem,
  type ExtractedPurchaseReferences,
  type JwtAccessPayload,
  type VerifiedOrderProofContext,
  type VerifiedOrderProofItem,
} from '@atelier/contracts';
import { createLogger, verifyInternalSecretToken } from '@atelier/observability';
import { HttpProxyService, type ProxyResponseResult } from '../common/http-proxy.service';
import { BffRedisService } from '../common/redis.service';
import { BFF_CONFIG_TOKEN, type BffConfig } from '../config/env';
import type { AuthenticatedRequest } from '../security/auth-types';
import { evaluateOrderReturnPolicy } from './order-proof-verification.service';
import { sanitizeStorefrontChatPayload } from './storefront-bff.controller';

export const CUSTOMER_ORDER_PROFILE_CACHE_TTL_SECONDS = 30;
const CUSTOMER_ORDER_LOOKUP_TIMEOUT_MS = 4_000;
const MAX_FALLBACK_CACHE_ENTRIES = 2_000;
const MAX_RECENT_ORDER_SNAPSHOTS = 10;
const ORDER_RMA_MY_ORDERS_CAP = 100;

export type CustomerLegitimacyAction =
  | 'SEND_MESSAGE'
  | 'UPLOAD_ATTACHMENT'
  | 'REQUEST_HANDOVER';

export interface EvaluateCustomerOrderLegitimacyInput {
  user: JwtAccessPayload | null;
  verifiedGuestOrder?: { ord: string; sub: string; sid: string } | null;
  action: CustomerLegitimacyAction;
  message?: string | null;
  complaintCategory?: ChatComplaintCategory | string | null;
  candidateOrderCode?: string | null;
  extractedReferences?: ExtractedPurchaseReferences | null;
  verifiedOrderContext?: VerifiedOrderProofContext | null;
  existingAbuseSnapshot?: AbuseStrikeSnapshot | null;
  req?: AuthenticatedRequest;
  clientIp?: string;
  correlationId?: string;
  now?: Date | number;
  bypassCache?: boolean;
}

export interface OrderClaimIntentClassification {
  isOrderClaim: boolean;
  hasExplicitOrderReference: boolean;
  claimedOrderCodes: string[];
  claimedCompactOrderCodes: string[];
  reason: string;
}

interface CachedCustomerOrderSummary {
  totalOrders: number;
  paidOrdersCount: number;
  deliveredOrdersCount: number;
  returnEligibleOrdersCount: number;
  pendingPaymentOrdersCount: number;
  cancelledOrdersCount: number;
  recentOrders: CustomerOrderSnapshotItem[];
  ownedCompactOrderCodes: string[];
  cachedAt: string;
}

interface FallbackCacheEntry {
  summary: CachedCustomerOrderSummary;
  expiresAtMs: number;
}

const PAID_ORDER_STATUSES: ReadonlySet<string> = new Set([
  'CONFIRMED',
  'PACKING',
  'SHIPPING',
  'SHIPPED',
  'DELIVERED',
  'COMPLETED',
]);

const DELIVERED_ORDER_STATUSES: ReadonlySet<string> = new Set(['DELIVERED', 'COMPLETED']);

const PENDING_PAYMENT_STATUSES: ReadonlySet<string> = new Set([
  'PENDING',
  'PENDING_PAYMENT',
  'AWAITING_PAYMENT',
  'PAYMENT_PENDING',
]);

const CANCELLED_ORDER_STATUSES: ReadonlySet<string> = new Set([
  'CANCELLED',
  'REFUNDED',
  'LATE_PAYMENT_NEEDS_REFUND',
]);

const SETTLED_PAYMENT_STATUSES: ReadonlySet<string> = new Set([
  'PAID',
  'SETTLED',
  'SUCCEEDED',
  'LATE_SUCCEEDED',
]);

const PRIOR_LEGITIMACY_ABUSE_REASONS: ReadonlySet<string> = new Set([
  CustomerLegitimacyVerdict.ZERO_ORDER_ACCOUNT_CLAIM,
  CustomerLegitimacyVerdict.UNOWNED_OR_FABRICATED_ORDER,
  CustomerLegitimacyVerdict.SUSPECTED_ABUSE_OR_FRAUD,
  'AUTHENTICATED_ZERO_ORDER_CLAIM',
  'ZERO_ORDER_REPEAT_ABUSE_CLAIM',
  'CLAIMED_ORDER_NOT_OWNED_BY_ACCOUNT',
  'GUEST_TOKEN_ORDER_MISMATCH',
]);

const GENERAL_POLICY_QUESTION_PATTERNS: readonly RegExp[] = [
  /\b(?:CHINH SACH|QUY DINH|DIEU KIEN)\s+(?:DOI TRA|HOAN TIEN|BAO HANH|GIAO HANG|VAN CHUYEN)\b/,
  /\b(?:DOI TRA|HOAN TIEN|BAO HANH)\s+(?:TRONG BAO NHIEU NGAY|NHU THE NAO|RA SAO|THE NAO|LA GI)\b/,
  /\b(?:CO DUOC DOI TRA KHONG|CO HO TRO DOI SIZE KHONG|CO SHIP|PHI SHIP BAO NHIEU)\b/,
  /\b(?:TU VAN SIZE|CHON SIZE|MAC SIZE NAO|MAC SIZE GI|TU VAN PHOI DO|PHOI DO)\b/,
];

const PERSONAL_CLAIM_OVERRIDE_PATTERNS: readonly RegExp[] = [
  /\b(?:DON HANG CUA TOI|DON CUA TOI|DON CUA MINH|DON MINH DAT|DON TOI DAT|DON MINH MUA|DON TOI MUA|DON MOI MUA|DON MOI DAT|DON NAY CUA)\b/,
  /\b(?:DA MUA|DA DAT HANG|DA CHUYEN KHOAN|CHUYEN KHOAN ROI|DA THANH TOAN|THANH TOAN ROI|BI TRU TIEN|TRU TIEN ROI|MAT TIEN)\b/,
  /\b(?:TOI MUON DOI TRA|MINH MUON DOI TRA|MUON DOI TRA|MUON TRA HANG|MUON HOAN TIEN|HOAN TIEN CHO TOI|HOAN TIEN NGAY|DOI TIEN|TRA LAI TIEN|BOI THUONG)\b/,
  /\b(?:KHIEU NAI|TO CAO|LUA DAO|HANG BI LOI|SAN PHAM BI LOI|AO BI RACH|VAY BI RACH|BI RACH|BI HONG|BUNG CHI|GIAO SAI|GIAO THIEU|CHUA NHAN DUOC HANG|CHUA NHAN HANG)\b/,
  /\b(?:DON BI HUY|HUY DON|TAO RMA|YEU CAU RMA|YEU CAU DOI TRA|YEU CAU HOAN TIEN)\b/,
];

const ORDER_CLAIM_PATTERNS: readonly RegExp[] = [
  ...PERSONAL_CLAIM_OVERRIDE_PATTERNS,
  /\b(?:KIEM TRA DON|TRA CUU DON|CHECK DON|XEM DON|TRANG THAI DON|TINH TRANG DON|LICH SU DON|MA DON HANG|SO DON HANG)\b/,
  /\b(?:DON HANG|DON NAY)\b(?:\s+\w+){0,4}\s+\b(?:BI HUY|CHUA GIAO|CHUA VE|CHAM|TRE|LOI|DOI|TRA|HOAN|THANH TOAN|CHUYEN KHOAN)\b/,
  /\b(?:DOI TRA|TRA HANG|HOAN TIEN|DOI SIZE DON|DOI HANG|HANG LOI|SAN PHAM LOI|NHAM SIZE|NHAM MAU|KHONG GIONG HINH|GIAO HANG CHAM)\b/,
  /\b(?:BIEN LAI|CHUNG TU|BILL CHUYEN KHOAN|ANH CHUYEN KHOAN|CHUYEN KHOAN NHAM|CHUYEN TIEN ROI|HOA DON VAT|XUAT HOA DON|HOA DON DIEN TU|CHUA XAC NHAN THANH TOAN|CHUA CAP NHAT THANH TOAN|SEPAY)\b/,
];

function stripVietnameseAccentsAndUpper(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'D')
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .trim();
}


function extractDataObject(body: unknown): Record<string, unknown> | null {
  const rec = asRecord(body);
  if (!rec) return null;
  return asRecord(rec.data) ?? rec;
}

/**
 * Strictly extracts an order list ONLY when the payload explicitly contains an array
 * (`Order[]`, `{ data: Order[] }`, `{ data: { orders: Order[] } }`, `{ data: { items: Order[] } }`,
 * `{ orders: Order[] }`, or `{ items: Order[] }`).
 * Returns `{ valid: false }` on ambiguous/empty-object payloads so downstream outages or stubs
 * NEVER produce false 0-order penalties!
 */
function extractOrderListStrict(
  body: unknown,
): { valid: true; orders: Record<string, unknown>[] } | { valid: false; orders: null } {
  const filterRecords = (arr: unknown[]): Record<string, unknown>[] =>
    arr.filter((item): item is Record<string, unknown> => Boolean(asRecord(item)));

  if (Array.isArray(body)) {
    return { valid: true, orders: filterRecords(body) };
  }

  const root = asRecord(body);
  if (!root) {
    return { valid: false, orders: null };
  }

  if (Array.isArray(root.data)) {
    return { valid: true, orders: filterRecords(root.data) };
  }

  const dataRec = asRecord(root.data);
  if (dataRec) {
    if (Array.isArray(dataRec.orders)) {
      return { valid: true, orders: filterRecords(dataRec.orders) };
    }
    if (Array.isArray(dataRec.items)) {
      return { valid: true, orders: filterRecords(dataRec.items) };
    }
  }

  if (Array.isArray(root.orders)) {
    return { valid: true, orders: filterRecords(root.orders) };
  }
  if (Array.isArray(root.items)) {
    return { valid: true, orders: filterRecords(root.items) };
  }

  return { valid: false, orders: null };
}

const timingSafeStringEqual = verifyInternalSecretToken;

function normalizeOptionalString(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeOptionalUpper(raw: unknown): string | null {
  const str = normalizeOptionalString(raw);
  return str ? str.toUpperCase() : null;
}

function normalizeOptionalIso(raw: unknown): string | null {
  if (raw instanceof Date && Number.isFinite(raw.getTime())) {
    return raw.toISOString();
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const parsed = Date.parse(raw.trim());
    if (Number.isFinite(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  return null;
}

function normalizeNonNegativeNumber(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return Math.round(raw);
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const num = Number(raw.trim());
    if (Number.isFinite(num) && num >= 0) {
      return Math.round(num);
    }
  }
  return null;
}

function addUnique(target: string[], value: string | null | undefined): void {
  if (!value) return;
  const trimmed = value.trim();
  if (trimmed.length > 0 && !target.includes(trimmed)) {
    target.push(trimmed);
  }
}

function isOrderOwnedByUser(
  order: Record<string, unknown>,
  actorUserId: string,
  requireExplicitOwner: boolean,
): boolean {
  const ownerId = normalizeOptionalString(
    order.userId ?? order.user_id ?? order.customerId ?? order.customer_id,
  );
  if (!ownerId) {
    return !requireExplicitOwner;
  }
  return timingSafeStringEqual(ownerId.toLowerCase(), actorUserId.toLowerCase());
}

export function isPriorLegitimacyAbuseReason(reasonCode: string | null | undefined): boolean {
  if (typeof reasonCode !== 'string' || !reasonCode.trim()) {
    return false;
  }
  return PRIOR_LEGITIMACY_ABUSE_REASONS.has(reasonCode.trim().toUpperCase());
}

/**
 * Classifies whether a chat message, attachment upload, or handover request represents
 * an order/return/refund/payment claim vs. a general pre-purchase shopping inquiry (T8).
 */
export function classifyOrderClaimIntent(params: {
  action: CustomerLegitimacyAction;
  message?: string | null;
  complaintCategory?: ChatComplaintCategory | string | null;
  candidateOrderCode?: string | null;
  extractedReferences?: ExtractedPurchaseReferences | null;
  existingAbuseSnapshot?: AbuseStrikeSnapshot | null;
}): OrderClaimIntentClassification {
  const claimedOrderCodes: string[] = [];
  const claimedCompactOrderCodes: string[] = [];

  const textRefs =
    typeof params.message === 'string' && params.message.trim().length > 0
      ? extractPurchaseReferences(params.message)
      : null;

  const ingestRefs = (refs: ExtractedPurchaseReferences | null | undefined): void => {
    if (!refs) return;
    for (const code of refs.orderCodes) {
      const upper = code.trim().toUpperCase();
      addUnique(claimedOrderCodes, upper);
      addUnique(claimedCompactOrderCodes, normalizeCompactReference(upper));
    }
    for (const compact of refs.compactOrderCodes) {
      const norm = normalizeCompactReference(compact);
      if (norm) {
        addUnique(claimedCompactOrderCodes, norm);
        for (const cand of formatCanonicalOrderCodeCandidates(norm)) {
          addUnique(claimedOrderCodes, cand);
        }
      }
    }
    for (const extSn of refs.externalOrderSns ?? []) {
      const upper = extSn.trim().toUpperCase();
      if (!upper) continue;
      addUnique(claimedOrderCodes, upper);
      addUnique(claimedCompactOrderCodes, normalizeCompactReference(upper));
      const prefixMatch = /^(?:SHP|TTS|ZLO|ZOA|FBM)-(.+)$/i.exec(upper);
      if (prefixMatch && prefixMatch[1]) {
        const tailUpper = prefixMatch[1].trim().toUpperCase();
        addUnique(claimedOrderCodes, tailUpper);
        addUnique(claimedCompactOrderCodes, normalizeCompactReference(tailUpper));
      }
    }
  };

  if (typeof params.candidateOrderCode === 'string' && params.candidateOrderCode.trim().length >= 4) {
    const upper = params.candidateOrderCode.trim().toUpperCase();
    addUnique(claimedOrderCodes, upper);
    const compact = normalizeCompactReference(upper);
    if (compact.length >= 4) {
      addUnique(claimedCompactOrderCodes, compact);
    }
  }
  ingestRefs(params.extractedReferences);
  ingestRefs(textRefs);

  const hasDocRefs = Boolean(
    (params.extractedReferences &&
      (params.extractedReferences.receiptNumbers.length > 0 ||
        params.extractedReferences.einvoiceNumbers.length > 0 ||
        params.extractedReferences.receiptVerifyTokens.length > 0)) ||
      (textRefs &&
        (textRefs.receiptNumbers.length > 0 ||
          textRefs.einvoiceNumbers.length > 0 ||
          textRefs.receiptVerifyTokens.length > 0)),
  );
  const hasExplicitOrderReference =
    claimedOrderCodes.length > 0 || claimedCompactOrderCodes.length > 0 || hasDocRefs;

  if (params.action === 'UPLOAD_ATTACHMENT') {
    return {
      isOrderClaim: true,
      hasExplicitOrderReference,
      claimedOrderCodes,
      claimedCompactOrderCodes,
      reason: 'ATTACHMENT_EVIDENCE_UPLOAD',
    };
  }

  const normalizedCat =
    typeof params.complaintCategory === 'string'
      ? params.complaintCategory.trim().toUpperCase()
      : '';
  if (normalizedCat && normalizedCat !== 'GENERAL') {
    return {
      isOrderClaim: true,
      hasExplicitOrderReference,
      claimedOrderCodes,
      claimedCompactOrderCodes,
      reason: `COMPLAINT_CATEGORY_${normalizedCat}`,
    };
  }

  if (hasExplicitOrderReference) {
    return {
      isOrderClaim: true,
      hasExplicitOrderReference: true,
      claimedOrderCodes,
      claimedCompactOrderCodes,
      reason: 'EXPLICIT_PURCHASE_REFERENCE',
    };
  }

  const normalizedText =
    typeof params.message === 'string' && params.message.trim().length > 0
      ? stripVietnameseAccentsAndUpper(params.message)
      : '';

  if (normalizedText.length > 0) {
    const hasPersonalClaim = PERSONAL_CLAIM_OVERRIDE_PATTERNS.some((re) =>
      re.test(normalizedText),
    );
    if (hasPersonalClaim) {
      return {
        isOrderClaim: true,
        hasExplicitOrderReference: false,
        claimedOrderCodes,
        claimedCompactOrderCodes,
        reason: 'PERSONAL_ORDER_OR_COMPLAINT_CLAIM',
      };
    }

    const isGenericPolicyOrSizingQuestion = GENERAL_POLICY_QUESTION_PATTERNS.some((re) =>
      re.test(normalizedText),
    );
    if (isGenericPolicyOrSizingQuestion) {
      return {
        isOrderClaim: false,
        hasExplicitOrderReference: false,
        claimedOrderCodes,
        claimedCompactOrderCodes,
        reason: 'GENERAL_POLICY_OR_SIZING_QUESTION',
      };
    }

    const hasOrderClaimPhrase = ORDER_CLAIM_PATTERNS.some((re) => re.test(normalizedText));
    if (hasOrderClaimPhrase) {
      return {
        isOrderClaim: true,
        hasExplicitOrderReference: false,
        claimedOrderCodes,
        claimedCompactOrderCodes,
        reason: 'ORDER_OR_PAYMENT_CLAIM_PHRASE',
      };
    }
  }

  if (
    params.action === 'REQUEST_HANDOVER' &&
    params.existingAbuseSnapshot &&
    params.existingAbuseSnapshot.strikeCount >= 1 &&
    isPriorLegitimacyAbuseReason(params.existingAbuseSnapshot.reasonCode)
  ) {
    return {
      isOrderClaim: true,
      hasExplicitOrderReference: false,
      claimedOrderCodes,
      claimedCompactOrderCodes,
      reason: 'REPEAT_HANDOVER_AFTER_LEGITIMACY_WARN',
    };
  }

  return {
    isOrderClaim: false,
    hasExplicitOrderReference: false,
    claimedOrderCodes,
    claimedCompactOrderCodes,
    reason: 'GENERAL_INQUIRY',
  };
}

/**
 * DB-First Customer Order Legitimacy Engine (BFF Layer).
 *
 * Queries real customer order history via internal HTTP to `order-rma (:4006)` BEFORE
 * processing complaint messages, running CPU OCR / media-pipeline, or escalating handover.
 *
 * Security invariants:
 * - Zero-Direct-DB: 0 `pg`/ORM imports — 100% internal HTTP via `HttpProxyService`.
 * - Zero-IDOR: NEVER sends `x-internal-secret` or admin roles on customer order queries;
 *   verifies `order.userId === user.sub` (timing-safe); never reveals existence of foreign orders.
 * - Layer-5 Cost Redaction: strictly whitelists public-safe `CustomerOrderSnapshotItem` fields
 *   and runs `sanitizeStorefrontChatPayload` + `CustomerOrderProfileSchema.parse`.
 * - 30-second Redis cache (with bounded in-memory TTL fallback) keyed per authenticated `user.sub`.
 */
@Injectable()
export class CustomerOrderLegitimacyService {
  private readonly logger = createLogger('bff:customer-order-legitimacy');
  private readonly fallbackCache = new Map<string, FallbackCacheEntry>();

  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
    @Optional()
    @Inject(BffRedisService)
    private readonly redis?: BffRedisService,
  ) {}

  async evaluate(
    input: EvaluateCustomerOrderLegitimacyInput,
  ): Promise<CustomerOrderProfile | null> {
    const nowMs =
      typeof input.now === 'number'
        ? input.now
        : input.now instanceof Date
          ? input.now.getTime()
          : Date.now();
    const checkedAt = new Date(nowMs).toISOString();
    const correlationId = input.correlationId ?? 'bff-customer-order-legitimacy';

    const intent = classifyOrderClaimIntent({
      action: input.action,
      message: input.message,
      complaintCategory: input.complaintCategory,
      candidateOrderCode: input.candidateOrderCode,
      extractedReferences: input.extractedReferences,
      existingAbuseSnapshot: input.existingAbuseSnapshot,
    });

    const restrictionLevel = input.existingAbuseSnapshot?.restrictionLevel;
    const hasActiveAbuseRestriction =
      restrictionLevel === AbuseRestrictionLevel.SESSION_LOCKED ||
      (restrictionLevel === AbuseRestrictionLevel.UPLOAD_COOLDOWN &&
        (input.action === 'UPLOAD_ATTACHMENT' || input.action === 'REQUEST_HANDOVER'));

    // ------------------------------------------------------------------------
    // Branch 1: Guest / Unauthenticated Caller (T3 Verified Guest OTP / T6 Guest)
    // ------------------------------------------------------------------------
    if (!input.user) {
      if (input.verifiedGuestOrder && input.verifiedGuestOrder.ord.trim().length > 0) {
        const verifiedCompact = normalizeCompactReference(input.verifiedGuestOrder.ord);
        const claimedForeignOrder =
          intent.claimedCompactOrderCodes.length > 0 &&
          !intent.claimedCompactOrderCodes.includes(verifiedCompact);

        let verdict: CustomerLegitimacyVerdict;
        let reasonCode: string;
        let recommendedAction: CustomerOrderProfileRecommendedAction;

        if (claimedForeignOrder) {
          verdict = hasActiveAbuseRestriction
            ? CustomerLegitimacyVerdict.SUSPECTED_ABUSE_OR_FRAUD
            : CustomerLegitimacyVerdict.UNOWNED_OR_FABRICATED_ORDER;
          reasonCode = 'GUEST_TOKEN_ORDER_MISMATCH';
          recommendedAction = hasActiveAbuseRestriction
            ? CustomerOrderProfileRecommendedAction.BLOCK_ABUSE_COOLDOWN
            : CustomerOrderProfileRecommendedAction.PROMPT_VERIFY_OTHER_ACCOUNT_OR_OTP;
        } else if (!intent.isOrderClaim) {
          verdict = CustomerLegitimacyVerdict.GENERAL_INQUIRY;
          reasonCode = 'VERIFIED_GUEST_GENERAL_INQUIRY';
          recommendedAction = CustomerOrderProfileRecommendedAction.PROCEED_NORMAL;
        } else {
          verdict = CustomerLegitimacyVerdict.VERIFIED_ORDER_OWNER;
          reasonCode = 'VERIFIED_GUEST_OTP_ORDER_OWNER';
          recommendedAction = CustomerOrderProfileRecommendedAction.PROCEED_NORMAL;
        }

        return this.finalizeProfile({
          identityState: CustomerOrderProfileIdentityState.VERIFIED_GUEST_ORDER,
          totalOrders: 1,
          paidOrdersCount: 0,
          deliveredOrdersCount: 0,
          returnEligibleOrdersCount: 0,
          pendingPaymentOrdersCount: 0,
          cancelledOrdersCount: 0,
          recentOrders: [],
          legitimacyVerdict: verdict,
          legitimacyReasonCode: reasonCode,
          recommendedAction,
          checkedAt,
        });
      }

      // Unauthenticated guest without verified OTP token (T6)
      if (!intent.isOrderClaim) {
        return this.finalizeProfile({
          identityState: CustomerOrderProfileIdentityState.UNAUTHENTICATED_GUEST,
          totalOrders: 0,
          paidOrdersCount: 0,
          deliveredOrdersCount: 0,
          returnEligibleOrdersCount: 0,
          pendingPaymentOrdersCount: 0,
          cancelledOrdersCount: 0,
          recentOrders: [],
          legitimacyVerdict: CustomerLegitimacyVerdict.GENERAL_INQUIRY,
          legitimacyReasonCode: 'GUEST_GENERAL_INQUIRY',
          recommendedAction: CustomerOrderProfileRecommendedAction.PROCEED_NORMAL,
          checkedAt,
        });
      }

      return this.finalizeProfile({
        identityState: CustomerOrderProfileIdentityState.UNAUTHENTICATED_GUEST,
        totalOrders: 0,
        paidOrdersCount: 0,
        deliveredOrdersCount: 0,
        returnEligibleOrdersCount: 0,
        pendingPaymentOrdersCount: 0,
        cancelledOrdersCount: 0,
        recentOrders: [],
        legitimacyVerdict: hasActiveAbuseRestriction
          ? CustomerLegitimacyVerdict.SUSPECTED_ABUSE_OR_FRAUD
          : CustomerLegitimacyVerdict.UNVERIFIED_GUEST_ORDER_CLAIM,
        legitimacyReasonCode: hasActiveAbuseRestriction
          ? 'GUEST_ABUSE_RESTRICTION_ACTIVE'
          : 'UNAUTHENTICATED_GUEST_ORDER_CLAIM',
        recommendedAction: hasActiveAbuseRestriction
          ? CustomerOrderProfileRecommendedAction.BLOCK_ABUSE_COOLDOWN
          : CustomerOrderProfileRecommendedAction.PROMPT_VERIFY_OTHER_ACCOUNT_OR_OTP,
        checkedAt,
      });
    }

    // ------------------------------------------------------------------------
    // Branch 2: Authenticated Customer — DB-First Lookup via order-rma:4006
    // ------------------------------------------------------------------------
    const summary = await this.loadCustomerOrderSummary({
      user: input.user,
      req: input.req,
      clientIp: input.clientIp,
      correlationId,
      nowMs,
      bypassCache: Boolean(input.bypassCache),
    });

    // Fail-open when order-rma is temporarily unavailable: NEVER falsely brand a real customer as 0-order!
    if (!summary) {
      return null;
    }

    let verdict: CustomerLegitimacyVerdict;
    let reasonCode: string;
    let recommendedAction: CustomerOrderProfileRecommendedAction;

    // T1: Already verified via OrderProofVerificationService (e.g., receipt number / einvoice / QR token)
    if (input.verifiedOrderContext?.matched === true) {
      verdict = CustomerLegitimacyVerdict.VERIFIED_ORDER_OWNER;
      reasonCode = 'VERIFIED_ORDER_PROOF_MATCHED';
      recommendedAction = CustomerOrderProfileRecommendedAction.PROCEED_NORMAL;
    } else if (!intent.isOrderClaim) {
      // T8: General product / sizing / policy inquiry — 0 strikes even on 0-order accounts
      verdict = CustomerLegitimacyVerdict.GENERAL_INQUIRY;
      reasonCode =
        summary.totalOrders > 0
          ? 'AUTHENTICATED_GENERAL_INQUIRY_HAS_ORDERS'
          : 'AUTHENTICATED_ZERO_ORDER_GENERAL_INQUIRY';
      recommendedAction = CustomerOrderProfileRecommendedAction.PROCEED_NORMAL;
    } else if (intent.claimedCompactOrderCodes.length > 0) {
      // Explicit order code claimed: verify ownership against cached/live DB records (T1 vs T5)
      const ownedSet = new Set(summary.ownedCompactOrderCodes);
      let matchedOwnedOrder = intent.claimedCompactOrderCodes.some((compact) =>
        ownedSet.has(compact),
      );

      // If customer has >= 100 orders (listMyOrders cap), verify via customer-scoped direct lookup
      if (!matchedOwnedOrder && summary.totalOrders >= ORDER_RMA_MY_ORDERS_CAP) {
        const directTarget = intent.claimedOrderCodes[0] ?? intent.claimedCompactOrderCodes[0];
        if (directTarget) {
          matchedOwnedOrder = await this.verifySingleOwnedOrderDirect({
            orderCode: directTarget,
            user: input.user,
            req: input.req,
            clientIp: input.clientIp,
            correlationId,
          });
        }
      }

      if (matchedOwnedOrder) {
        // T1: Authenticated owner of claimed order
        verdict = CustomerLegitimacyVerdict.VERIFIED_ORDER_OWNER;
        reasonCode = 'OWNED_ORDER_MATCHED_IN_DB';
        recommendedAction = CustomerOrderProfileRecommendedAction.PROCEED_NORMAL;
      } else {
        // T5: Zero-IDOR — never distinguishes 403 foreign order vs 404 nonexistent order
        verdict = hasActiveAbuseRestriction
          ? CustomerLegitimacyVerdict.SUSPECTED_ABUSE_OR_FRAUD
          : CustomerLegitimacyVerdict.UNOWNED_OR_FABRICATED_ORDER;
        reasonCode = 'CLAIMED_ORDER_NOT_OWNED_BY_ACCOUNT';
        recommendedAction = hasActiveAbuseRestriction
          ? CustomerOrderProfileRecommendedAction.BLOCK_ABUSE_COOLDOWN
          : CustomerOrderProfileRecommendedAction.PROMPT_VERIFY_OTHER_ACCOUNT_OR_OTP;
      }
    } else if (summary.totalOrders >= 1) {
      // T2: Legitimate customer with real orders who hasn't specified the exact order code yet
      verdict = CustomerLegitimacyVerdict.LEGITIMATE_HAS_ORDERS;
      reasonCode = 'AUTHENTICATED_HAS_REAL_ORDERS_NEEDS_SELECTION';
      recommendedAction = CustomerOrderProfileRecommendedAction.SUGGEST_PICK_EXISTING_ORDER;
    } else {
      // T4 / T7: Authenticated 0-order account making an order/return/refund/payment/evidence claim
      verdict = hasActiveAbuseRestriction
        ? CustomerLegitimacyVerdict.SUSPECTED_ABUSE_OR_FRAUD
        : CustomerLegitimacyVerdict.ZERO_ORDER_ACCOUNT_CLAIM;
      reasonCode = hasActiveAbuseRestriction
        ? 'ZERO_ORDER_REPEAT_ABUSE_CLAIM'
        : 'AUTHENTICATED_ZERO_ORDER_CLAIM';
      recommendedAction = hasActiveAbuseRestriction
        ? CustomerOrderProfileRecommendedAction.BLOCK_ABUSE_COOLDOWN
        : CustomerOrderProfileRecommendedAction.WARN_ZERO_ORDER_CLAIM;
    }

    return this.finalizeProfile({
      identityState: CustomerOrderProfileIdentityState.AUTHENTICATED_CUSTOMER,
      totalOrders: summary.totalOrders,
      paidOrdersCount: summary.paidOrdersCount,
      deliveredOrdersCount: summary.deliveredOrdersCount,
      returnEligibleOrdersCount: summary.returnEligibleOrdersCount,
      pendingPaymentOrdersCount: summary.pendingPaymentOrdersCount,
      cancelledOrdersCount: summary.cancelledOrdersCount,
      recentOrders: summary.recentOrders,
      legitimacyVerdict: verdict,
      legitimacyReasonCode: reasonCode,
      recommendedAction,
      checkedAt,
    });
  }

  private finalizeProfile(rawProfile: CustomerOrderProfile): CustomerOrderProfile {
    // Layer-5 Zero-Trust Cost Redaction + strict contract validation
    return CustomerOrderProfileSchema.parse(sanitizeStorefrontChatPayload(rawProfile));
  }

  private cacheKey(userId: string): string {
    return `chat:legitimacy:orders:v1:${userId}`;
  }

  private async loadCustomerOrderSummary(params: {
    user: JwtAccessPayload;
    req?: AuthenticatedRequest;
    clientIp?: string;
    correlationId: string;
    nowMs: number;
    bypassCache: boolean;
  }): Promise<CachedCustomerOrderSummary | null> {
    const userId = params.user.sub.trim();
    if (!userId) {
      return null;
    }

    const key = this.cacheKey(userId);
    if (!params.bypassCache) {
      const cached = await this.readCachedSummary(key, params.nowMs);
      if (cached) {
        return cached;
      }
    }

    const customerHeaders = this.buildCustomerOrderHeaders(
      params.user,
      params.clientIp,
      params.correlationId,
    );

    let res: ProxyResponseResult;
    try {
      res = await this.proxy.request({
        method: 'GET',
        url: `${this.config.orderRmaServiceUrl}/v1/orders/me`,
        req: params.req,
        correlationId: params.correlationId,
        timeoutMs: CUSTOMER_ORDER_LOOKUP_TIMEOUT_MS,
        extraHeaders: customerHeaders,
      });
    } catch (err) {
      this.logger.warn(
        {
          correlationId: params.correlationId,
          err: err instanceof Error ? err.message : String(err),
        },
        'Non-fatal error calling order-rma /v1/orders/me during DB-first legitimacy check; failing open',
      );
      return null;
    }

    if (!res.ok) {
      this.logger.warn(
        {
          correlationId: params.correlationId,
          status: res.status,
        },
        'order-rma /v1/orders/me returned non-2xx during DB-first legitimacy check; failing open',
      );
      return null;
    }

    const extracted = extractOrderListStrict(res.body);
    if (!extracted.valid) {
      return null;
    }

    const summary = this.buildOrderSummary(
      extracted.orders,
      userId,
      normalizeOptionalUpper(params.user.loyaltyTier),
      params.nowMs,
    );

    await this.writeCachedSummary(key, summary, params.nowMs);
    return summary;
  }

  private buildOrderSummary(
    rawOrders: Record<string, unknown>[],
    actorUserId: string,
    loyaltyTier: string | null,
    nowMs: number,
  ): CachedCustomerOrderSummary {
    const ownedOrders = rawOrders.filter((order) =>
      isOrderOwnedByUser(order, actorUserId, false),
    );

    let paidOrdersCount = 0;
    let deliveredOrdersCount = 0;
    let returnEligibleOrdersCount = 0;
    let pendingPaymentOrdersCount = 0;
    let cancelledOrdersCount = 0;

    const snapshots: CustomerOrderSnapshotItem[] = [];
    const ownedCompactOrderCodes: string[] = [];
    const distinctOwnedOrderCodes: string[] = [];

    for (const order of ownedOrders) {
      const orderCode = normalizeOptionalUpper(order.orderCode ?? order.order_code);
      if (!orderCode) {
        continue;
      }

      const compact = normalizeCompactReference(orderCode);
      if (compact) {
        addUnique(distinctOwnedOrderCodes, compact);
        addUnique(ownedCompactOrderCodes, compact);
      }

      const orderChannel = normalizeOptionalUpper(order.orderChannel ?? order.order_channel);
      const externalOrderSn = normalizeOptionalUpper(
        order.externalOrderSn ?? order.external_order_sn,
      );
      if (externalOrderSn) {
        addUnique(ownedCompactOrderCodes, normalizeCompactReference(externalOrderSn));
        const channelPrefix =
          orderChannel === 'SHOPEE_SHOP'
            ? 'SHP'
            : orderChannel === 'TIKTOK_SHOP'
              ? 'TTS'
              : orderChannel === 'ZALO_OA'
                ? 'ZLO'
                : orderChannel === 'FACEBOOK_MESSENGER'
                  ? 'FBM'
                  : null;
        if (channelPrefix) {
          addUnique(
            ownedCompactOrderCodes,
            normalizeCompactReference(`${channelPrefix}-${externalOrderSn}`),
          );
        }
      }

      const orderStatus =
        normalizeOptionalUpper(order.status ?? order.orderStatus ?? order.order_status) ??
        'UNKNOWN';
      const paidAt = normalizeOptionalIso(order.paidAt ?? order.paid_at);
      const deliveredAt = normalizeOptionalIso(order.deliveredAt ?? order.delivered_at);
      const explicitPaymentStatus = normalizeOptionalUpper(
        order.paymentStatus ?? order.payment_status,
      );
      const paymentStatus =
        explicitPaymentStatus ??
        (paidAt
          ? 'PAID'
          : PENDING_PAYMENT_STATUSES.has(orderStatus)
            ? 'UNPAID'
            : orderStatus === 'REFUNDED'
              ? 'REFUNDED'
              : null);

      const grandTotalVnd = normalizeNonNegativeNumber(
        order.grandTotalVnd ??
          order.totalAmountVnd ??
          order.grand_total_vnd ??
          order.totalVnd ??
          order.total_amount_vnd,
      );

      const { itemCount, primaryItemName, policyItems } = this.extractSafeItemsForSnapshot(
        order,
        orderCode,
      );

      const returnPolicy = evaluateOrderReturnPolicy({
        orderCode,
        orderStatus,
        deliveredAt,
        loyaltyTier:
          loyaltyTier ?? normalizeOptionalUpper(order.loyaltyTier ?? order.loyalty_tier),
        items: policyItems,
        nowMs,
      });

      const isPaid =
        Boolean(paidAt) ||
        (paymentStatus !== null && SETTLED_PAYMENT_STATUSES.has(paymentStatus)) ||
        (PAID_ORDER_STATUSES.has(orderStatus) && !CANCELLED_ORDER_STATUSES.has(orderStatus));
      if (isPaid) {
        paidOrdersCount += 1;
      }
      if (DELIVERED_ORDER_STATUSES.has(orderStatus)) {
        deliveredOrdersCount += 1;
      }
      if (returnPolicy.eligible) {
        returnEligibleOrdersCount += 1;
      }
      if (PENDING_PAYMENT_STATUSES.has(orderStatus)) {
        pendingPaymentOrdersCount += 1;
      }
      if (CANCELLED_ORDER_STATUSES.has(orderStatus)) {
        cancelledOrdersCount += 1;
      }

      if (snapshots.length < MAX_RECENT_ORDER_SNAPSHOTS) {
        // Strictly whitelist ONLY public-safe fields (0 costPriceVnd / WAC / COGS)
        const parsedSnapshot = CustomerOrderSnapshotItemSchema.parse(
          sanitizeStorefrontChatPayload({
            orderCode,
            orderStatus,
            paymentStatus,
            grandTotalVnd,
            paidAt,
            deliveredAt,
            returnEligible: returnPolicy.eligible,
            returnReasonCode: returnPolicy.reasonCode,
            windowDays: returnPolicy.windowDays,
            daysSinceDelivery: returnPolicy.daysSinceDelivery,
            itemCount,
            primaryItemName,
            ...(externalOrderSn && orderChannel ? { orderChannel } : {}),
            ...(externalOrderSn ? { externalOrderSn } : {}),
          }),
        );
        snapshots.push(parsedSnapshot);
      }
    }

    return {
      totalOrders: distinctOwnedOrderCodes.length,
      paidOrdersCount,
      deliveredOrdersCount,
      returnEligibleOrdersCount,
      pendingPaymentOrdersCount,
      cancelledOrdersCount,
      recentOrders: snapshots,
      ownedCompactOrderCodes,
      cachedAt: new Date(nowMs).toISOString(),
    };
  }

  private extractSafeItemsForSnapshot(
    order: Record<string, unknown>,
    orderCode: string,
  ): {
    itemCount: number;
    primaryItemName: string | null;
    policyItems: VerifiedOrderProofItem[];
  } {
    const rawItems = Array.isArray(order.items) ? order.items : null;
    if (rawItems !== null) {
      let itemCount = 0;
      let primaryItemName: string | null = null;
      const policyItems: VerifiedOrderProofItem[] = [];

      for (let idx = 0; idx < rawItems.length; idx += 1) {
        const rec = asRecord(rawItems[idx]);
        if (!rec) continue;

        const productName =
          normalizeOptionalString(
            rec.productName ?? rec.product_name ?? rec.itemName ?? rec.name,
          ) ?? 'Sản phẩm TryVibe Fashion Store';
        if (!primaryItemName) {
          primaryItemName = productName.slice(0, 180);
        }

        const qty = Math.max(0, normalizeNonNegativeNumber(rec.qty ?? rec.quantity) ?? 1);
        const cancelledQty = Math.max(
          0,
          normalizeNonNegativeNumber(rec.cancelledQty ?? rec.cancelled_qty) ?? 0,
        );
        const existingRmaQty = Math.max(
          0,
          normalizeNonNegativeNumber(rec.existingRmaQty ?? rec.existing_rma_qty) ?? 0,
        );
        const remainingReturnableQty = Math.max(0, qty - cancelledQty - existingRmaQty);
        const isReturnable = rec.isReturnable !== false && rec.is_returnable !== false;
        const unitPriceVnd = Math.max(
          0,
          normalizeNonNegativeNumber(rec.unitPriceVnd ?? rec.unit_price_vnd) ?? 0,
        );

        itemCount += qty;
        policyItems.push({
          orderItemId:
            normalizeOptionalString(rec.orderItemId ?? rec.order_item_id ?? rec.id) ??
            `${orderCode}-${idx + 1}`,
          productId: normalizeOptionalString(rec.productId ?? rec.product_id),
          productName,
          skuCode: normalizeOptionalString(rec.skuCode ?? rec.sku_code ?? rec.sku),
          variantLabel: null,
          size: null,
          color: null,
          qty,
          cancelledQty,
          existingRmaQty,
          remainingReturnableQty,
          isReturnable,
          unitPriceVnd,
        });
      }

      return { itemCount, primaryItemName, policyItems };
    }

    // Summary-only order record without hydrated `items` array: preserve return window accuracy
    const explicitItemCount =
      normalizeNonNegativeNumber(order.itemCount ?? order.itemsCount ?? order.item_count) ?? 1;
    const primaryItemName =
      normalizeOptionalString(
        order.primaryItemName ?? order.primary_item_name ?? order.productName,
      )?.slice(0, 180) ?? null;

    const syntheticItems: VerifiedOrderProofItem[] =
      explicitItemCount > 0
        ? [
            {
              orderItemId: `${orderCode}-summary-1`,
              productId: null,
              productName: primaryItemName ?? 'Sản phẩm TryVibe Fashion Store',
              skuCode: null,
              variantLabel: null,
              size: null,
              color: null,
              qty: explicitItemCount,
              cancelledQty: 0,
              existingRmaQty: 0,
              remainingReturnableQty: explicitItemCount,
              isReturnable: true,
              unitPriceVnd: 0,
            },
          ]
        : [];

    return {
      itemCount: explicitItemCount,
      primaryItemName,
      policyItems: syntheticItems,
    };
  }

  private async verifySingleOwnedOrderDirect(params: {
    orderCode: string;
    user: JwtAccessPayload;
    req?: AuthenticatedRequest;
    clientIp?: string;
    correlationId: string;
  }): Promise<boolean> {
    try {
      const res = await this.proxy.request({
        method: 'GET',
        url: `${this.config.orderRmaServiceUrl}/v1/orders/${encodeURIComponent(params.orderCode)}`,
        req: params.req,
        correlationId: params.correlationId,
        timeoutMs: CUSTOMER_ORDER_LOOKUP_TIMEOUT_MS,
        extraHeaders: this.buildCustomerOrderHeaders(
          params.user,
          params.clientIp,
          params.correlationId,
        ),
      });
      if (!res.ok) {
        return false;
      }
      const dataObj = extractDataObject(res.body);
      const orderObj = asRecord(dataObj?.order) ?? dataObj;
      if (!orderObj) {
        return false;
      }
      return isOrderOwnedByUser(orderObj, params.user.sub.trim(), true);
    } catch {
      return false;
    }
  }

  private buildCustomerOrderHeaders(
    user: JwtAccessPayload,
    clientIp: string | undefined,
    correlationId: string,
  ): Record<string, string | undefined> {
    // STRICT ZERO-IDOR: NEVER attach x-internal-secret or admin roles here!
    return {
      'x-user-id': user.sub,
      'x-user-roles': Role.CUSTOMER,
      'x-actor-roles': Role.CUSTOMER,
      'x-portal-scope': 'STOREFRONT',
      ...(user.email ? { 'x-user-email': user.email } : {}),
      ...(user.loyaltyTier ? { 'x-loyalty-tier': user.loyaltyTier } : {}),
      ...(clientIp ? { 'x-client-ip': clientIp } : {}),
      'x-correlation-id': correlationId,
    };
  }

  private async readCachedSummary(
    key: string,
    nowMs: number,
  ): Promise<CachedCustomerOrderSummary | null> {
    if (typeof this.redis?.getSafe === 'function') {
      const raw = await this.redis.getSafe(key);
      if (raw) {
        const parsed = this.parseCachedSummary(raw);
        if (parsed) {
          return parsed;
        }
      }
    }

    const fallback = this.fallbackCache.get(key);
    if (!fallback) {
      return null;
    }
    if (fallback.expiresAtMs <= nowMs) {
      this.fallbackCache.delete(key);
      return null;
    }
    return fallback.summary;
  }

  private async writeCachedSummary(
    key: string,
    summary: CachedCustomerOrderSummary,
    nowMs: number,
  ): Promise<void> {
    const serialized = JSON.stringify(summary);
    const storedInRedis =
      typeof this.redis?.setSafe === 'function'
        ? await this.redis.setSafe(key, serialized, CUSTOMER_ORDER_PROFILE_CACHE_TTL_SECONDS)
        : false;
    if (storedInRedis) {
      this.fallbackCache.delete(key);
      return;
    }

    boundedMapSet(
      this.fallbackCache,
      key,
      {
        summary,
        expiresAtMs: nowMs + CUSTOMER_ORDER_PROFILE_CACHE_TTL_SECONDS * 1000,
      },
      MAX_FALLBACK_CACHE_ENTRIES,
      (entry) => entry.expiresAtMs <= nowMs,
    );
  }

  private parseCachedSummary(raw: string): CachedCustomerOrderSummary | null {
    try {
      const parsed = JSON.parse(raw) as Partial<CachedCustomerOrderSummary>;
      if (
        !parsed ||
        typeof parsed.totalOrders !== 'number' ||
        !Array.isArray(parsed.recentOrders) ||
        !Array.isArray(parsed.ownedCompactOrderCodes)
      ) {
        return null;
      }
      const validSnapshots: CustomerOrderSnapshotItem[] = [];
      for (const item of parsed.recentOrders.slice(0, MAX_RECENT_ORDER_SNAPSHOTS)) {
        const check = CustomerOrderSnapshotItemSchema.safeParse(item);
        if (check.success) {
          validSnapshots.push(check.data);
        }
      }
      return {
        totalOrders: Math.max(0, Math.trunc(parsed.totalOrders)),
        paidOrdersCount: Math.max(0, Math.trunc(Number(parsed.paidOrdersCount ?? 0))),
        deliveredOrdersCount: Math.max(0, Math.trunc(Number(parsed.deliveredOrdersCount ?? 0))),
        returnEligibleOrdersCount: Math.max(
          0,
          Math.trunc(Number(parsed.returnEligibleOrdersCount ?? 0)),
        ),
        pendingPaymentOrdersCount: Math.max(
          0,
          Math.trunc(Number(parsed.pendingPaymentOrdersCount ?? 0)),
        ),
        cancelledOrdersCount: Math.max(0, Math.trunc(Number(parsed.cancelledOrdersCount ?? 0))),
        recentOrders: validSnapshots,
        ownedCompactOrderCodes: parsed.ownedCompactOrderCodes
          .filter((code): code is string => typeof code === 'string' && code.trim().length > 0)
          .map((code) => code.trim().toUpperCase()),
        cachedAt: typeof parsed.cachedAt === 'string' ? parsed.cachedAt : new Date().toISOString(),
      };
    } catch {
      return null;
    }
  }
}
