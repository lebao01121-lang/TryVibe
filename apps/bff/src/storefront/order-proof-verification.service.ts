import { Inject, Injectable } from '@nestjs/common';
import { redactRestrictedFields } from '@atelier/ai-harness';
import {
  asRecord,
  extractPurchaseReferences,
  formatCanonicalOrderCodeCandidates,
  formatCanonicalReceiptNumber,
  formatCanonicalVerificationShortCode,
  normalizeCompactReference,
  OrderReturnEligibilityReason,
  Role,
  VerifiedOrderProofContextSchema,
  VerifiedOrderProofMatchedBy,
  type ExtractedPurchaseReferences,
  type OrderReturnPolicyEvaluation,
  type VerifiedOrderProofContext,
  type VerifiedOrderProofItem,
} from '@atelier/contracts';
import { createLogger, verifyInternalSecretToken } from '@atelier/observability';
import { HttpProxyService, type ProxyResponseResult } from '../common/http-proxy.service';
import { BFF_CONFIG_TOKEN, type BffConfig } from '../config/env';
import type { AuthenticatedRequest } from '../security/auth-types';
import { sanitizeStorefrontChatPayload } from './storefront-bff.controller';

const MS_PER_DAY = 86_400_000;
const DEFAULT_RETURN_WINDOW_DAYS = 7;
const VIP_RETURN_WINDOW_DAYS = 14;
const DOWNSTREAM_TIMEOUT_MS = 4_000;

const VIP_LOYALTY_TIERS: ReadonlySet<string> = new Set(['GOLD', 'DIAMOND']);

const CANCELLED_ORDER_STATUSES: ReadonlySet<string> = new Set(['CANCELLED', 'REFUNDED']);
const DELIVERED_ORDER_STATUSES: ReadonlySet<string> = new Set(['DELIVERED', 'COMPLETED']);

const EXCLUDED_RMA_STATUSES: ReadonlySet<string> = new Set([
  'REJECTED',
  'RMA_REJECTED',
  'QC_FAILED',
  'CANCELLED',
]);

const EINVOICE_SPLIT_RE = /^([1-6][CK]\d{2}[A-Z]{2,3})(\d{1,8})$/i;

export const ORDER_PROOF_RULE_IDS = {
  PROOF_VALIDATION: 'RULE_PROOF_VALIDATION',
  RETURN_EXCHANGE_POLICY: 'RULE_RETURN_EXCHANGE_POLICY',
  ORDER_MISMATCH_TROUBLESHOOTING: 'RULE_ORDER_MISMATCH_TROUBLESHOOTING',
} as const;

const FLASH_SALE_OR_RESTRICTED_ITEM_RE =
  /flash[\s_-]*sale|final[\s_-]*sale|clearance|không\s*đổi\s*trả|khong\s*doi\s*tra|đồ\s*lót|do\s*lot|nội\s*y|noi\s*y|underwear|lingerie|bikini|swimwear|đồ\s*bơi|do\s*boi|bông\s*tai|bong\s*tai|khuyên\s*tai|khuyen\s*tai|earrings?|tất\s*vớ|\bvớ\b|socks?|phụ\s*kiện\s*hạn\s*chế|restricted[\s_-]*accessory/i;

export interface OrderProofActor {
  userId: string;
  email?: string | null;
  loyaltyTier?: string | null;
  roles?: readonly Role[];
}

export interface VerifyOrderProofInput {
  actor: OrderProofActor;
  extractedReferences?: ExtractedPurchaseReferences | null;
  extractedAmountVnd?: number | null;
  rawText?: string | null;
  qrPayloads?: string[] | null;
  orderCodeHint?: string | null;
  receiptNumberHint?: string | null;
  einvoiceNumberHint?: string | null;
  receiptVerifyTokenHint?: string | null;
  req?: AuthenticatedRequest;
  clientIp?: string;
  correlationId?: string;
  now?: Date | number;
}

export interface OrderProofVerificationResult {
  verified: boolean;
  extractedReferences: ExtractedPurchaseReferences;
  verifiedOrderContext: VerifiedOrderProofContext;
  paidAmountVnd: number | null;
  reconciliationDiffVnd: number | null;
  reconciliationLabelVi: string | null;
  messageVi: string;
}


function extractDataObject(body: unknown): Record<string, unknown> | null {
  const rec = asRecord(body);
  if (!rec) return null;
  return asRecord(rec.data) ?? rec;
}

function extractRecordList(body: unknown, arrayKeys: readonly string[] = ['items', 'orders', 'receipts', 'einvoices', 'rmas']): Record<string, unknown>[] {
  if (Array.isArray(body)) {
    return body.filter((item): item is Record<string, unknown> => Boolean(asRecord(item)));
  }
  const root = asRecord(body);
  if (!root) {
    return [];
  }
  const data = root.data;
  if (Array.isArray(data)) {
    return data.filter((item): item is Record<string, unknown> => Boolean(asRecord(item)));
  }
  const dataRec = asRecord(data) ?? root;
  for (const key of arrayKeys) {
    const candidate = dataRec[key];
    if (Array.isArray(candidate)) {
      return candidate.filter((item): item is Record<string, unknown> => Boolean(asRecord(item)));
    }
  }
  return [];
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
  if (!value) {
    return;
  }
  const trimmed = value.trim();
  if (trimmed.length > 0 && !target.includes(trimmed)) {
    target.push(trimmed);
  }
}

function extractOwnerId(order: Record<string, unknown>): string | null {
  return normalizeOptionalString(
    order.userId ?? order.user_id ?? order.customerId ?? order.customer_id,
  );
}

function isOrderOwnedByUser(
  order: Record<string, unknown>,
  actorUserId: string,
  requireExplicitOwner: boolean,
): boolean {
  const ownerId = extractOwnerId(order);
  if (!ownerId) {
    return !requireExplicitOwner;
  }
  return timingSafeStringEqual(ownerId.toLowerCase(), actorUserId.toLowerCase());
}

function resolveWindowDays(loyaltyTier: string | null): number {
  if (loyaltyTier && VIP_LOYALTY_TIERS.has(loyaltyTier.toUpperCase())) {
    return VIP_RETURN_WINDOW_DAYS;
  }
  return DEFAULT_RETURN_WINDOW_DAYS;
}

function extractOrderCodeFromRecord(order: Record<string, unknown>): string | null {
  return normalizeOptionalUpper(order.orderCode ?? order.order_code);
}

function detectFlashSaleOrRestrictedRawItem(rawItem: Record<string, unknown>): boolean {
  if (
    rawItem.isReturnable === false ||
    rawItem.is_returnable === false ||
    rawItem.isFlashSale === true ||
    rawItem.is_flash_sale === true ||
    rawItem.isFinalSale === true ||
    rawItem.is_final_sale === true ||
    rawItem.isRestrictedItem === true ||
    rawItem.is_restricted_item === true ||
    rawItem.isRestricted === true ||
    rawItem.is_restricted === true
  ) {
    return true;
  }

  if (
    normalizeOptionalString(
      rawItem.flashSaleId ??
        rawItem.flash_sale_id ??
        rawItem.flashSaleItemId ??
        rawItem.flash_sale_item_id ??
        rawItem.flashSaleCampaignId ??
        rawItem.flash_sale_campaign_id,
    )
  ) {
    return true;
  }

  const textCandidates: unknown[] = [
    rawItem.promoType,
    rawItem.promo_type,
    rawItem.promotionType,
    rawItem.promotion_type,
    rawItem.campaignType,
    rawItem.campaign_type,
    rawItem.category,
    rawItem.categoryName,
    rawItem.category_name,
    rawItem.categorySlug,
    rawItem.category_slug,
    rawItem.productType,
    rawItem.product_type,
    rawItem.productName,
    rawItem.product_name,
    rawItem.itemName,
    rawItem.name,
    rawItem.variantLabel,
    rawItem.variant_label,
    rawItem.skuCode,
    rawItem.sku_code,
    rawItem.sku,
  ];
  for (const candidate of textCandidates) {
    if (typeof candidate === 'string' && FLASH_SALE_OR_RESTRICTED_ITEM_RE.test(candidate)) {
      return true;
    }
  }

  for (const listCandidate of [rawItem.tags, rawItem.badges, rawItem.labels]) {
    if (Array.isArray(listCandidate)) {
      for (const entry of listCandidate) {
        if (typeof entry === 'string' && FLASH_SALE_OR_RESTRICTED_ITEM_RE.test(entry)) {
          return true;
        }
      }
    }
  }

  return false;
}

function computeDeterministicAppliedRuleIds(params: {
  matched: boolean;
  amountMatched: boolean | null;
}): string[] {
  const rules: string[] = [
    ORDER_PROOF_RULE_IDS.PROOF_VALIDATION,
    ORDER_PROOF_RULE_IDS.RETURN_EXCHANGE_POLICY,
  ];
  if (!params.matched || params.amountMatched === false) {
    rules.push(ORDER_PROOF_RULE_IDS.ORDER_MISMATCH_TROUBLESHOOTING);
  }
  return rules;
}

function buildUnmatchedContext(
  loyaltyTier: string | null,
  checkedAt: string,
  extractedAmountVnd: number | null = null,
): VerifiedOrderProofContext {
  const windowDays = resolveWindowDays(loyaltyTier);
  return {
    matched: false,
    matchedBy: null,
    matchedReference: null,
    orderCode: null,
    receiptNumber: null,
    einvoiceNumber: null,
    orderStatus: null,
    paymentStatus: null,
    grandTotalVnd: null,
    extractedAmountVnd,
    amountMatched: null,
    amountDiffVnd: null,
    paidAt: null,
    deliveredAt: null,
    loyaltyTier,
    returnPolicy: {
      windowDays,
      daysSinceDelivery: null,
      remainingReturnDays: null,
      hasFlashSaleOrRestrictedItem: false,
      eligible: false,
      reasonCode: OrderReturnEligibilityReason.ORDER_NOT_FOUND,
      eligibleItemCount: 0,
      totalRemainingReturnableQty: 0,
      summaryVi:
        'Chưa tìm thấy đơn hàng khớp với mã chứng từ trong tài khoản TryVibe Fashion Store của bạn. Vui lòng kiểm tra lại mã đơn hàng, số biên lai hoặc hóa đơn và thử lại.',
    },
    items: [],
    appliedRuleIds: computeDeterministicAppliedRuleIds({
      matched: false,
      amountMatched: null,
    }),
    checkedAt,
  };
}

/**
 * Pure return-policy evaluation synced 100% with live `order-rma` rules:
 * - Default return window: 7 days from `deliveredAt` (14 days for GOLD / DIAMOND VIP).
 * - Requires `DELIVERED` or `COMPLETED` status and valid `deliveredAt`.
 * - Excludes cancelled/refunded orders, non-returnable items (`isReturnable === false`),
 *   and items whose `qty - cancelledQty - existingRmaQty` is 0.
 */
export function evaluateOrderReturnPolicy(params: {
  orderCode: string;
  orderStatus: string | null;
  deliveredAt: string | null;
  loyaltyTier: string | null;
  items: VerifiedOrderProofItem[];
  hasFlashSaleOrRestrictedItem?: boolean;
  nowMs: number;
}): OrderReturnPolicyEvaluation {
  const windowDays = resolveWindowDays(params.loyaltyTier);
  const statusUpper = (params.orderStatus ?? '').trim().toUpperCase();
  const isVip = Boolean(
    params.loyaltyTier && VIP_LOYALTY_TIERS.has(params.loyaltyTier.toUpperCase()),
  );

  let daysSinceDelivery: number | null = null;
  if (params.deliveredAt) {
    const deliveredMs = Date.parse(params.deliveredAt);
    if (Number.isFinite(deliveredMs)) {
      daysSinceDelivery = Math.max(0, Math.floor((params.nowMs - deliveredMs) / MS_PER_DAY));
    }
  }

  const remainingReturnDays =
    daysSinceDelivery !== null ? windowDays - daysSinceDelivery : null;
  const hasFlashSaleOrRestrictedItem =
    Boolean(params.hasFlashSaleOrRestrictedItem) ||
    params.items.some(
      (item) =>
        !item.isReturnable ||
        FLASH_SALE_OR_RESTRICTED_ITEM_RE.test(item.productName) ||
        Boolean(item.variantLabel && FLASH_SALE_OR_RESTRICTED_ITEM_RE.test(item.variantLabel)) ||
        Boolean(item.skuCode && FLASH_SALE_OR_RESTRICTED_ITEM_RE.test(item.skuCode)),
    );

  const returnableItems = params.items.filter((item) => item.isReturnable);
  const eligibleItems = returnableItems.filter((item) => item.remainingReturnableQty > 0);
  const eligibleItemCount = eligibleItems.length;
  const totalRemainingReturnableQty = eligibleItems.reduce(
    (sum, item) => sum + item.remainingReturnableQty,
    0,
  );

  if (CANCELLED_ORDER_STATUSES.has(statusUpper)) {
    const statusLabel = statusUpper === 'REFUNDED' ? 'đã hoàn tiền' : 'đã hủy';
    return {
      windowDays,
      daysSinceDelivery,
      remainingReturnDays,
      hasFlashSaleOrRestrictedItem,
      eligible: false,
      reasonCode: OrderReturnEligibilityReason.ORDER_CANCELLED,
      eligibleItemCount: 0,
      totalRemainingReturnableQty: 0,
      summaryVi: `Đơn hàng ${params.orderCode} hiện ở trạng thái ${statusLabel} nên không áp dụng đổi trả theo chính sách TryVibe Fashion Store.`,
    };
  }

  if (
    !DELIVERED_ORDER_STATUSES.has(statusUpper) ||
    !params.deliveredAt ||
    daysSinceDelivery === null
  ) {
    return {
      windowDays,
      daysSinceDelivery,
      remainingReturnDays: null,
      hasFlashSaleOrRestrictedItem,
      eligible: false,
      reasonCode: OrderReturnEligibilityReason.NOT_DELIVERED_YET,
      eligibleItemCount: 0,
      totalRemainingReturnableQty: 0,
      summaryVi: `Đơn hàng ${params.orderCode} chưa hoàn tất giao hàng thành công nên chưa thể mở yêu cầu đổi trả (chính sách TryVibe Fashion Store áp dụng trong ${windowDays} ngày kể từ khi nhận hàng).`,
    };
  }

  if (daysSinceDelivery > windowDays) {
    const tierNote = isVip ? ` dành cho thành viên hạng ${params.loyaltyTier?.toUpperCase()}` : '';
    return {
      windowDays,
      daysSinceDelivery,
      remainingReturnDays,
      hasFlashSaleOrRestrictedItem,
      eligible: false,
      reasonCode: OrderReturnEligibilityReason.WINDOW_EXPIRED,
      eligibleItemCount: 0,
      totalRemainingReturnableQty: 0,
      summaryVi: `Đơn hàng ${params.orderCode} đã nhận được ${daysSinceDelivery} ngày, vượt quá thời hạn đổi trả ${windowDays} ngày${tierNote} theo chính sách TryVibe Fashion Store.`,
    };
  }

  if (returnableItems.length === 0) {
    return {
      windowDays,
      daysSinceDelivery,
      remainingReturnDays,
      hasFlashSaleOrRestrictedItem,
      eligible: false,
      reasonCode: OrderReturnEligibilityReason.NO_RETURNABLE_ITEMS,
      eligibleItemCount: 0,
      totalRemainingReturnableQty: 0,
      summaryVi: `Đơn hàng ${params.orderCode} không có sản phẩm nào thuộc danh mục hỗ trợ đổi trả theo chính sách TryVibe Fashion Store.`,
    };
  }

  if (totalRemainingReturnableQty === 0) {
    return {
      windowDays,
      daysSinceDelivery,
      remainingReturnDays,
      hasFlashSaleOrRestrictedItem,
      eligible: false,
      reasonCode: OrderReturnEligibilityReason.FULLY_CLAIMED_BY_RMA,
      eligibleItemCount: 0,
      totalRemainingReturnableQty: 0,
      summaryVi: `Toàn bộ sản phẩm trong đơn hàng ${params.orderCode} đã được tạo yêu cầu đổi trả hoặc hủy trước đó nên không còn số lượng hiệu lực để đổi trả thêm.`,
    };
  }

  const remainingDays = Math.max(0, windowDays - daysSinceDelivery);
  return {
    windowDays,
    daysSinceDelivery,
    remainingReturnDays,
    hasFlashSaleOrRestrictedItem,
    eligible: true,
    reasonCode: OrderReturnEligibilityReason.ELIGIBLE,
    eligibleItemCount,
    totalRemainingReturnableQty,
    summaryVi: `Đơn hàng ${params.orderCode} đủ điều kiện đổi trả theo chính sách TryVibe Fashion Store: đã nhận ${daysSinceDelivery} ngày (còn ${remainingDays} ngày trong hạn ${windowDays} ngày), còn ${totalRemainingReturnableQty} sản phẩm (${eligibleItemCount} dòng hàng) hiệu lực đổi trả.`,
  };
}

/**
 * Zero-Direct-DB, Zero-IDOR Purchase Proof & Return Policy Verification Engine.
 * - All lookups go exclusively via internal HTTP to `order-rma (:4006)` and `payment-promo (:4007)`.
 * - NEVER bypasses order ownership (`x-internal-secret` is NEVER sent to `order-rma` customer queries).
 * - Strictly enforces `order.userId === actor.userId` (timing-safe) before returning any order data.
 * - Applies Layer-5 Storefront cost/WAC/COGS redaction on 100% of outputs.
 */
@Injectable()
export class OrderProofVerificationService {
  private readonly logger = createLogger('bff:order-proof-verification');

  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
  ) {}

  async verifyOrderProof(
    input: VerifyOrderProofInput,
  ): Promise<OrderProofVerificationResult> {
    const nowMs =
      typeof input.now === 'number'
        ? input.now
        : input.now instanceof Date
          ? input.now.getTime()
          : Date.now();
    const checkedAt = new Date(nowMs).toISOString();
    const correlationId = input.correlationId ?? 'bff-verify-order-proof';
    const actorUserId = input.actor.userId.trim();
    const actorLoyaltyTier = normalizeOptionalUpper(input.actor.loyaltyTier);

    const mergedRefs = this.mergeReferences(input);
    const normalizedExtractedAmountVnd = normalizeNonNegativeNumber(
      mergedRefs.extractedAmountVnd,
    );

    const verificationShortCodes = mergedRefs.verificationShortCodes ?? [];
    const dashlessHintSource = [
      input.rawText,
      input.orderCodeHint,
      input.receiptNumberHint,
      mergedRefs.transferContentSnippet,
    ]
      .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
      .join(' ');
    const hasDashlessTransferCandidate =
      /\b(?:ORD|BL|TX|AT)[-\s_]?20\d{2}[A-Z0-9-]{2,}\b/i.test(dashlessHintSource);

    const hasAnyCandidate =
      mergedRefs.orderCodes.length > 0 ||
      mergedRefs.compactOrderCodes.length > 0 ||
      mergedRefs.receiptNumbers.length > 0 ||
      mergedRefs.compactReceiptNumbers.length > 0 ||
      mergedRefs.einvoiceNumbers.length > 0 ||
      mergedRefs.compactEinvoiceNumbers.length > 0 ||
      mergedRefs.receiptVerifyTokens.length > 0 ||
      verificationShortCodes.length > 0 ||
      hasDashlessTransferCandidate;

    if (!actorUserId || !hasAnyCandidate) {
      const unmatched = buildUnmatchedContext(
        actorLoyaltyTier,
        checkedAt,
        normalizedExtractedAmountVnd,
      );
      return this.finalizeResult(mergedRefs, unmatched, null);
    }

    const customerOrderHeaders = this.buildCustomerOrderHeaders(
      input.actor,
      input.clientIp,
      correlationId,
    );

    // ------------------------------------------------------------------------
    // Step 1: Load customer's own orders (`GET /v1/orders/me`) and match compact orderCodes
    // ------------------------------------------------------------------------
    const myOrderByCompactCode = await this.fetchMyOrdersMap(
      actorUserId,
      customerOrderHeaders,
      input.req,
      correlationId,
    );

    let matchedOrder: Record<string, unknown> | null = null;
    let matchedBy: VerifiedOrderProofMatchedBy | null = null;
    let matchedReference: string | null = null;
    let resolvedReceiptNumber: string | null = null;
    let resolvedReceiptPaidAmountVnd: number | null = null;
    let resolvedEinvoiceNumber: string | null = null;

    // 1a. Match directly in myOrders by compact orderCode (handles ORD2026001234 <-> ORD-2026-001234)
    for (const compactCode of mergedRefs.compactOrderCodes) {
      const found = myOrderByCompactCode.get(compactCode);
      if (found) {
        matchedOrder = found;
        matchedBy = VerifiedOrderProofMatchedBy.ORDER_CODE;
        matchedReference = extractOrderCodeFromRecord(found) ?? compactCode;
        break;
      }
    }

    // 1b. If not in `/v1/orders/me` (e.g., >100 orders), try customer-owned `GET /v1/orders/:code`
    //     WITHOUT x-internal-secret (Zero-IDOR enforced by order-rma + defense-in-depth userId check)
    if (!matchedOrder && mergedRefs.orderCodes.length > 0) {
      const directCandidates = Array.from(
        new Set([
          ...mergedRefs.orderCodes.filter((c) => c.includes('-')),
          ...mergedRefs.orderCodes,
        ]),
      ).slice(0, 6);

      for (const candidate of directCandidates) {
        const owned = await this.verifyAndLoadOwnedOrder({
          orderCode: candidate,
          actorUserId,
          myOrderByCompactCode,
          customerOrderHeaders,
          req: input.req,
          correlationId,
        });
        if (owned) {
          matchedOrder = owned;
          matchedBy = VerifiedOrderProofMatchedBy.ORDER_CODE;
          matchedReference = extractOrderCodeFromRecord(owned) ?? candidate;
          break;
        }
      }
    }

    // ------------------------------------------------------------------------
    // Step 2: Resolve via Payment Receipt (`/bien-lai/[token]` & `BL-...`)
    // ------------------------------------------------------------------------
    if (!matchedOrder && mergedRefs.receiptVerifyTokens.length > 0) {
      for (const token of mergedRefs.receiptVerifyTokens) {
        const resolvedToken = await this.resolveOrderCodeByReceiptToken(
          token,
          correlationId,
        );
        if (!resolvedToken) continue;

        const owned = await this.verifyAndLoadOwnedOrder({
          orderCode: resolvedToken.orderCode,
          actorUserId,
          myOrderByCompactCode,
          customerOrderHeaders,
          req: input.req,
          correlationId,
        });
        if (owned) {
          matchedOrder = owned;
          matchedBy = VerifiedOrderProofMatchedBy.RECEIPT_TOKEN;
          matchedReference = token;
          resolvedReceiptNumber = resolvedToken.matchedReceiptNumber;
          resolvedReceiptPaidAmountVnd = resolvedToken.paidAmountVnd;
          break;
        }
      }
    }

    if (!matchedOrder && mergedRefs.compactReceiptNumbers.length > 0) {
      for (const compactReceipt of mergedRefs.compactReceiptNumbers) {
        const resolved = await this.resolveOrderCodeByReceiptNumber(
          compactReceipt,
          correlationId,
        );
        if (!resolved) continue;

        const owned = await this.verifyAndLoadOwnedOrder({
          orderCode: resolved.orderCode,
          actorUserId,
          myOrderByCompactCode,
          customerOrderHeaders,
          req: input.req,
          correlationId,
        });
        if (owned) {
          matchedOrder = owned;
          matchedBy = VerifiedOrderProofMatchedBy.RECEIPT_NUMBER;
          matchedReference = resolved.matchedReceiptNumber;
          resolvedReceiptNumber = resolved.matchedReceiptNumber;
          resolvedReceiptPaidAmountVnd = resolved.paidAmountVnd;
          break;
        }
      }
    }

    if (!matchedOrder && verificationShortCodes.length > 0) {
      for (const shortCode of verificationShortCodes) {
        const resolved = await this.resolveOrderCodeByVerificationShortCode(
          shortCode,
          correlationId,
        );
        if (!resolved) continue;

        const owned = await this.verifyAndLoadOwnedOrder({
          orderCode: resolved.orderCode,
          actorUserId,
          myOrderByCompactCode,
          customerOrderHeaders,
          req: input.req,
          correlationId,
        });
        if (owned) {
          matchedOrder = owned;
          matchedBy = VerifiedOrderProofMatchedBy.RECEIPT_TOKEN;
          matchedReference = resolved.matchedShortCode;
          resolvedReceiptNumber = resolved.matchedReceiptNumber;
          resolvedReceiptPaidAmountVnd = resolved.paidAmountVnd;
          break;
        }
      }
    }

    // ------------------------------------------------------------------------
    // Step 3: Resolve via Vietnam TT78 E-Invoice (`1C26TTR...`)
    // ------------------------------------------------------------------------
    if (!matchedOrder && mergedRefs.compactEinvoiceNumbers.length > 0) {
      for (const compactInv of mergedRefs.compactEinvoiceNumbers) {
        const resolved = await this.resolveOrderCodeByEInvoice(
          compactInv,
          correlationId,
        );
        if (!resolved) continue;

        const owned = await this.verifyAndLoadOwnedOrder({
          orderCode: resolved.orderCode,
          actorUserId,
          myOrderByCompactCode,
          customerOrderHeaders,
          req: input.req,
          correlationId,
        });
        if (owned) {
          matchedOrder = owned;
          matchedBy = VerifiedOrderProofMatchedBy.EINVOICE_NUMBER;
          matchedReference = resolved.matchedEinvoiceNumber;
          resolvedEinvoiceNumber = resolved.matchedEinvoiceNumber;
          break;
        }
      }
    }

    // ------------------------------------------------------------------------
    // Step 4: Resolve compact / dashless transfer-content codes (`ORD2026...`, `BL2026...`, `TX2026...`)
    //         via `:4006 /internal/orders/resolve-reference`, `:4007 /v1/receipts/internal/resolve-reference`,
    //         and SePay status fallback — STRICTLY enforcing Zero-IDOR ownership check!
    // ------------------------------------------------------------------------
    if (!matchedOrder) {
      const compactCandidates: string[] = [];
      for (const c of mergedRefs.compactOrderCodes) {
        addUnique(compactCandidates, c);
      }
      for (const c of mergedRefs.compactReceiptNumbers) {
        addUnique(compactCandidates, c);
      }
      if (hasDashlessTransferCandidate) {
        const dashlessMatches =
          dashlessHintSource.match(/\b(?:ORD|BL|TX|AT)[A-Z0-9]{6,32}\b/gi) ?? [];
        for (const token of dashlessMatches) {
          addUnique(compactCandidates, normalizeCompactReference(token));
        }
        if (
          typeof mergedRefs.transferContentSnippet === 'string' &&
          mergedRefs.transferContentSnippet.trim().length >= 6
        ) {
          addUnique(compactCandidates, mergedRefs.transferContentSnippet.trim());
        }
      }

      for (const candidateQuery of compactCandidates.slice(0, 6)) {
        const resolvedInternal = await this.resolveOrderCodeByInternalReferenceEndpoints(
          candidateQuery,
          actorUserId,
          customerOrderHeaders,
          input.req,
          correlationId,
        );
        if (!resolvedInternal) {
          continue;
        }
        const owned = await this.verifyAndLoadOwnedOrder({
          orderCode: resolvedInternal.orderCode,
          actorUserId,
          myOrderByCompactCode,
          customerOrderHeaders,
          req: input.req,
          correlationId,
        });
        if (owned) {
          matchedOrder = owned;
          matchedBy = resolvedInternal.matchedBy;
          matchedReference = resolvedInternal.matchedReference ?? candidateQuery;
          if (!resolvedReceiptNumber && resolvedInternal.receiptNumber) {
            resolvedReceiptNumber = resolvedInternal.receiptNumber;
          }
          if (
            resolvedReceiptPaidAmountVnd === null &&
            resolvedInternal.paidAmountVnd !== null
          ) {
            resolvedReceiptPaidAmountVnd = resolvedInternal.paidAmountVnd;
          }
          break;
        }
      }
    }

    if (!matchedOrder && mergedRefs.compactOrderCodes.length > 0) {
      for (const compactCode of mergedRefs.compactOrderCodes) {
        const resolvedOrderCode = await this.resolveOrderCodeBySePayCompact(
          compactCode,
          input.actor,
          correlationId,
        );
        if (!resolvedOrderCode) continue;

        const owned = await this.verifyAndLoadOwnedOrder({
          orderCode: resolvedOrderCode,
          actorUserId,
          myOrderByCompactCode,
          customerOrderHeaders,
          req: input.req,
          correlationId,
        });
        if (owned) {
          matchedOrder = owned;
          matchedBy = VerifiedOrderProofMatchedBy.TRANSFER_MEMO;
          matchedReference = compactCode;
          break;
        }
      }
    }

    if (!matchedOrder) {
      const unmatched = buildUnmatchedContext(
        actorLoyaltyTier,
        checkedAt,
        normalizedExtractedAmountVnd,
      );
      return this.finalizeResult(mergedRefs, unmatched, null);
    }

    // Final Zero-IDOR defense-in-depth assertion before building payload
    if (!isOrderOwnedByUser(matchedOrder, actorUserId, false)) {
      const unmatched = buildUnmatchedContext(
        actorLoyaltyTier,
        checkedAt,
        normalizedExtractedAmountVnd,
      );
      return this.finalizeResult(mergedRefs, unmatched, null);
    }

    const orderCode = extractOrderCodeFromRecord(matchedOrder) ?? matchedReference ?? '';
    const orderStatus = normalizeOptionalUpper(
      matchedOrder.status ?? matchedOrder.orderStatus ?? matchedOrder.order_status,
    );
    const paidAt = normalizeOptionalIso(matchedOrder.paidAt ?? matchedOrder.paid_at);
    const deliveredAt = normalizeOptionalIso(
      matchedOrder.deliveredAt ?? matchedOrder.delivered_at,
    );
    const paymentStatus =
      normalizeOptionalUpper(
        matchedOrder.paymentStatus ?? matchedOrder.payment_status,
      ) ?? (paidAt ? 'PAID' : null);
    const grandTotalVnd = normalizeNonNegativeNumber(
      matchedOrder.grandTotalVnd ??
        matchedOrder.totalAmountVnd ??
        matchedOrder.grand_total_vnd ??
        matchedOrder.totalVnd ??
        matchedOrder.total_amount_vnd,
    );
    const effectiveLoyaltyTier =
      actorLoyaltyTier ??
      normalizeOptionalUpper(matchedOrder.loyaltyTier ?? matchedOrder.loyalty_tier);

    // Fetch existing RMAs for this order to compute `existingRmaQty` per `orderItemId`
    const existingRmaQtyByItemId = orderCode
      ? await this.fetchExistingRmaQtyMap(
          orderCode,
          customerOrderHeaders,
          input.req,
          correlationId,
        )
      : new Map<string, number>();

    const rawItems = Array.isArray(matchedOrder.items) ? matchedOrder.items : [];
    const items: VerifiedOrderProofItem[] = [];
    let hasFlashSaleOrRestrictedRawFlag = Boolean(
      matchedOrder.isFlashSale === true ||
        matchedOrder.is_flash_sale === true ||
        normalizeOptionalString(matchedOrder.flashSaleId ?? matchedOrder.flash_sale_id),
    );
    for (let idx = 0; idx < rawItems.length; idx += 1) {
      const rawItem = asRecord(rawItems[idx]);
      if (!rawItem) continue;
      if (detectFlashSaleOrRestrictedRawItem(rawItem)) {
        hasFlashSaleOrRestrictedRawFlag = true;
      }
      const orderItemId =
        normalizeOptionalString(
          rawItem.orderItemId ?? rawItem.order_item_id ?? rawItem.id,
        ) ?? `${orderCode || 'item'}-${idx + 1}`;
      const productName =
        normalizeOptionalString(
          rawItem.productName ?? rawItem.product_name ?? rawItem.itemName ?? rawItem.name,
        ) ?? 'Sản phẩm TryVibe Fashion Store';
      const productId = normalizeOptionalString(rawItem.productId ?? rawItem.product_id);
      const productSlug = normalizeOptionalString(
        rawItem.productSlug ?? rawItem.product_slug ?? rawItem.slug,
      );
      const imageUrl = normalizeOptionalString(
        rawItem.imageUrl ??
          rawItem.image_url ??
          rawItem.thumbnailUrl ??
          rawItem.thumbnail_url ??
          rawItem.productImageUrl ??
          rawItem.product_image_url,
      );
      const skuCode = normalizeOptionalString(
        rawItem.skuCode ?? rawItem.sku_code ?? rawItem.sku,
      );
      const size = normalizeOptionalString(
        rawItem.size ?? rawItem.sizeCode ?? rawItem.size_code,
      );
      const color = normalizeOptionalString(
        rawItem.color ?? rawItem.colorName ?? rawItem.color_name,
      );
      const variantLabel =
        normalizeOptionalString(rawItem.variantLabel ?? rawItem.variant_label) ??
        ([color, size].filter(Boolean).join(' / ') || null);

      const qty = Math.max(
        0,
        normalizeNonNegativeNumber(rawItem.qty ?? rawItem.quantity) ?? 0,
      );
      const cancelledQty = Math.max(
        0,
        normalizeNonNegativeNumber(rawItem.cancelledQty ?? rawItem.cancelled_qty) ?? 0,
      );
      const fallbackItemRmaQty = Math.max(
        0,
        normalizeNonNegativeNumber(rawItem.existingRmaQty ?? rawItem.existing_rma_qty) ?? 0,
      );
      const existingRmaQty = existingRmaQtyByItemId.has(orderItemId)
        ? existingRmaQtyByItemId.get(orderItemId)!
        : fallbackItemRmaQty;
      const remainingReturnableQty = Math.max(0, qty - cancelledQty - existingRmaQty);
      const isReturnable =
        rawItem.isReturnable !== false && rawItem.is_returnable !== false;
      const unitPriceVnd = Math.max(
        0,
        normalizeNonNegativeNumber(rawItem.unitPriceVnd ?? rawItem.unit_price_vnd) ?? 0,
      );

      // Strictly whitelist public-safe fields ONLY (0 cost_price_vnd / WAC / unit_cost_snapshot_vnd / COGS)
      items.push({
        orderItemId,
        productId,
        productName,
        productSlug: productSlug ? productSlug.slice(0, 256) : null,
        imageUrl: imageUrl ? imageUrl.slice(0, 2048) : null,
        skuCode,
        variantLabel,
        size,
        color,
        qty,
        cancelledQty,
        existingRmaQty,
        remainingReturnableQty,
        isReturnable,
        unitPriceVnd,
      });
    }

    const returnPolicy = evaluateOrderReturnPolicy({
      orderCode,
      orderStatus,
      deliveredAt,
      loyaltyTier: effectiveLoyaltyTier,
      items,
      hasFlashSaleOrRestrictedItem: hasFlashSaleOrRestrictedRawFlag,
      nowMs,
    });

    // Non-fatally enrich receiptNumber & authoritative paidAmountVnd from payment-promo AFTER Zero-IDOR ownership check
    if (
      orderCode &&
      (resolvedReceiptPaidAmountVnd === null || !resolvedReceiptNumber) &&
      normalizedExtractedAmountVnd !== null
    ) {
      const receiptLookup = await this.fetchPrimaryReceiptSummaryByOrderCode(
        orderCode,
        correlationId,
      );
      if (receiptLookup) {
        if (!resolvedReceiptNumber && receiptLookup.receiptNumber) {
          resolvedReceiptNumber = receiptLookup.receiptNumber;
        }
        if (resolvedReceiptPaidAmountVnd === null && receiptLookup.paidAmountVnd !== null) {
          resolvedReceiptPaidAmountVnd = receiptLookup.paidAmountVnd;
        }
      }
    }

    const receiptNumber =
      resolvedReceiptNumber ??
      normalizeOptionalUpper(matchedOrder.receiptNumber ?? matchedOrder.receipt_number) ??
      mergedRefs.receiptNumbers[0] ??
      null;
    const einvoiceNumber =
      resolvedEinvoiceNumber ??
      normalizeOptionalUpper(matchedOrder.einvoiceNumber ?? matchedOrder.einvoice_number) ??
      mergedRefs.einvoiceNumbers[0] ??
      null;
    const authoritativePaidAmountVnd =
      normalizeNonNegativeNumber(matchedOrder.paidAmountVnd ?? matchedOrder.paid_amount_vnd) ??
      resolvedReceiptPaidAmountVnd ??
      grandTotalVnd;
    const amountDiffVnd =
      normalizedExtractedAmountVnd !== null && authoritativePaidAmountVnd !== null
        ? Math.round(normalizedExtractedAmountVnd - authoritativePaidAmountVnd)
        : null;
    const amountMatched =
      amountDiffVnd !== null ? Math.abs(amountDiffVnd) === 0 : null;
    const appliedRuleIds = computeDeterministicAppliedRuleIds({
      matched: true,
      amountMatched,
    });

    const context: VerifiedOrderProofContext = {
      matched: true,
      matchedBy,
      matchedReference,
      orderCode: orderCode || null,
      receiptNumber,
      einvoiceNumber,
      orderStatus,
      paymentStatus,
      grandTotalVnd,
      extractedAmountVnd: normalizedExtractedAmountVnd,
      amountMatched,
      amountDiffVnd,
      paidAt,
      deliveredAt,
      loyaltyTier: effectiveLoyaltyTier,
      returnPolicy,
      items,
      appliedRuleIds,
      checkedAt,
    };

    return this.finalizeResult(mergedRefs, context, authoritativePaidAmountVnd);
  }

  private finalizeResult(
    extractedReferences: ExtractedPurchaseReferences,
    rawContext: VerifiedOrderProofContext,
    paidAmountVnd: number | null,
  ): OrderProofVerificationResult {
    // Layer-5 Zero-Trust Cost Redaction (0% cost_price_vnd / WAC / COGS leakage) before returning to Storefront
    const sanitizedContext = VerifiedOrderProofContextSchema.parse(
      redactRestrictedFields(sanitizeStorefrontChatPayload(rawContext), [Role.CUSTOMER]),
    );
    const sanitizedRefs = redactRestrictedFields(
      sanitizeStorefrontChatPayload(extractedReferences),
      [Role.CUSTOMER],
    );
    const reconciliationDiffVnd =
      typeof sanitizedContext.amountDiffVnd === 'number'
        ? sanitizedContext.amountDiffVnd
        : null;
    const reconciliationLabelVi =
      reconciliationDiffVnd === 0
        ? 'Khớp 0₫ (Hợp lệ)'
        : typeof reconciliationDiffVnd === 'number'
          ? reconciliationDiffVnd > 0
            ? `Chênh lệch +${reconciliationDiffVnd.toLocaleString('vi-VN')}₫`
            : `Chênh lệch ${reconciliationDiffVnd.toLocaleString('vi-VN')}₫`
          : null;

    return {
      verified: sanitizedContext.matched,
      extractedReferences: sanitizedRefs,
      verifiedOrderContext: sanitizedContext,
      paidAmountVnd: sanitizedContext.matched ? paidAmountVnd : null,
      reconciliationDiffVnd,
      reconciliationLabelVi,
      messageVi: sanitizedContext.returnPolicy.summaryVi,
    };
  }

  private mergeReferences(input: VerifyOrderProofInput): ExtractedPurchaseReferences {
    const textParts: string[] = [];
    if (typeof input.rawText === 'string' && input.rawText.trim()) {
      textParts.push(input.rawText.trim());
    }
    if (typeof input.orderCodeHint === 'string' && input.orderCodeHint.trim()) {
      textParts.push(input.orderCodeHint.trim());
    }
    if (typeof input.receiptNumberHint === 'string' && input.receiptNumberHint.trim()) {
      textParts.push(input.receiptNumberHint.trim());
    }
    if (typeof input.einvoiceNumberHint === 'string' && input.einvoiceNumberHint.trim()) {
      textParts.push(input.einvoiceNumberHint.trim());
    }

    const qrList: string[] = Array.isArray(input.qrPayloads)
      ? input.qrPayloads.filter((q): q is string => typeof q === 'string' && q.trim().length > 0)
      : [];
    if (typeof input.receiptVerifyTokenHint === 'string' && input.receiptVerifyTokenHint.trim()) {
      qrList.push(`/bien-lai/${input.receiptVerifyTokenHint.trim()}`);
    }

    const fromText = extractPurchaseReferences(textParts.join('\n'), qrList);
    const incoming = input.extractedReferences ?? null;

    const orderCodes: string[] = [];
    const compactOrderCodes: string[] = [];
    const receiptNumbers: string[] = [];
    const compactReceiptNumbers: string[] = [];
    const einvoiceNumbers: string[] = [];
    const compactEinvoiceNumbers: string[] = [];
    const receiptVerifyTokens: string[] = [];
    const verificationShortCodes: string[] = [];

    const ingestRefs = (refs: ExtractedPurchaseReferences | null): void => {
      if (!refs) return;
      for (const code of refs.orderCodes) {
        addUnique(orderCodes, code);
        addUnique(compactOrderCodes, normalizeCompactReference(code));
      }
      for (const compact of refs.compactOrderCodes) {
        const norm = normalizeCompactReference(compact);
        if (norm) {
          addUnique(compactOrderCodes, norm);
          for (const cand of formatCanonicalOrderCodeCandidates(norm)) {
            addUnique(orderCodes, cand);
          }
        }
      }
      for (const receipt of refs.receiptNumbers) {
        const canonical = formatCanonicalReceiptNumber(receipt) ?? receipt.trim().toUpperCase();
        addUnique(receiptNumbers, canonical);
        addUnique(compactReceiptNumbers, normalizeCompactReference(canonical));
      }
      for (const compactReceipt of refs.compactReceiptNumbers) {
        const norm = normalizeCompactReference(compactReceipt);
        if (norm) {
          addUnique(compactReceiptNumbers, norm);
          const canonical = formatCanonicalReceiptNumber(norm);
          if (canonical) {
            addUnique(receiptNumbers, canonical);
          }
        }
      }
      for (const inv of refs.einvoiceNumbers) {
        addUnique(einvoiceNumbers, inv.trim().toUpperCase());
        addUnique(compactEinvoiceNumbers, normalizeCompactReference(inv));
      }
      for (const compactInv of refs.compactEinvoiceNumbers) {
        const norm = normalizeCompactReference(compactInv);
        if (norm) {
          addUnique(compactEinvoiceNumbers, norm);
          addUnique(einvoiceNumbers, norm);
        }
      }
      for (const token of refs.receiptVerifyTokens) {
        addUnique(receiptVerifyTokens, token);
      }
      for (const shortCode of refs.verificationShortCodes ?? []) {
        const canonicalShort = formatCanonicalVerificationShortCode(shortCode) ?? shortCode.trim().toUpperCase();
        addUnique(verificationShortCodes, canonicalShort);
      }
    };

    // Prioritize explicitly supplied hints first
    if (typeof input.orderCodeHint === 'string' && input.orderCodeHint.trim().length >= 4) {
      const rawHint = input.orderCodeHint.trim().toUpperCase();
      const candidates = formatCanonicalOrderCodeCandidates(rawHint);
      for (const c of candidates) {
        addUnique(orderCodes, c);
      }
      addUnique(orderCodes, rawHint);
      const compact = normalizeCompactReference(rawHint);
      if (compact.length >= 4) {
        addUnique(compactOrderCodes, compact);
      }
    }

    if (typeof input.receiptNumberHint === 'string' && input.receiptNumberHint.trim().length >= 4) {
      const rawHint = input.receiptNumberHint.trim().toUpperCase();
      const canonical = formatCanonicalReceiptNumber(rawHint) ?? rawHint;
      addUnique(receiptNumbers, canonical);
      const compact = normalizeCompactReference(canonical);
      if (compact.length >= 4) {
        addUnique(compactReceiptNumbers, compact);
      }
    }

    if (typeof input.einvoiceNumberHint === 'string' && input.einvoiceNumberHint.trim().length >= 6) {
      const rawHint = input.einvoiceNumberHint.trim().toUpperCase();
      const compact = normalizeCompactReference(rawHint);
      addUnique(einvoiceNumbers, rawHint);
      if (compact.length >= 6) {
        addUnique(einvoiceNumbers, compact);
        addUnique(compactEinvoiceNumbers, compact);
      }
    }

    if (typeof input.receiptVerifyTokenHint === 'string' && input.receiptVerifyTokenHint.trim().length >= 8) {
      addUnique(receiptVerifyTokens, input.receiptVerifyTokenHint.trim());
    }

    ingestRefs(incoming);
    ingestRefs(fromText);

    const explicitAmountVnd = normalizeNonNegativeNumber(input.extractedAmountVnd);
    return {
      orderCodes,
      compactOrderCodes,
      receiptNumbers,
      compactReceiptNumbers,
      einvoiceNumbers,
      compactEinvoiceNumbers,
      receiptVerifyTokens,
      verificationShortCodes,
      transferContentSnippet:
        incoming?.transferContentSnippet ?? fromText.transferContentSnippet ?? null,
      extractedAmountVnd:
        explicitAmountVnd ??
        incoming?.extractedAmountVnd ??
        fromText.extractedAmountVnd ??
        null,
    };
  }

  private buildCustomerOrderHeaders(
    actor: OrderProofActor,
    clientIp: string | undefined,
    correlationId: string,
  ): Record<string, string | undefined> {
    // STRICT ZERO-IDOR: NEVER include x-internal-secret or admin roles here!
    return {
      'x-user-id': actor.userId,
      'x-user-roles': Role.CUSTOMER,
      'x-actor-roles': Role.CUSTOMER,
      'x-portal-scope': 'STOREFRONT',
      ...(actor.email ? { 'x-user-email': actor.email } : {}),
      ...(actor.loyaltyTier ? { 'x-loyalty-tier': actor.loyaltyTier } : {}),
      ...(clientIp ? { 'x-client-ip': clientIp } : {}),
      'x-correlation-id': correlationId,
    };
  }

  private async fetchMyOrdersMap(
    actorUserId: string,
    customerOrderHeaders: Record<string, string | undefined>,
    req: AuthenticatedRequest | undefined,
    correlationId: string,
  ): Promise<Map<string, Record<string, unknown>>> {
    const map = new Map<string, Record<string, unknown>>();
    try {
      const res = await this.proxy.request({
        method: 'GET',
        url: `${this.config.orderRmaServiceUrl}/v1/orders/me`,
        req,
        correlationId,
        timeoutMs: DOWNSTREAM_TIMEOUT_MS,
        extraHeaders: customerOrderHeaders,
      });
      if (!res.ok) {
        return map;
      }
      const list = extractRecordList(res.body, ['orders', 'items']);
      for (const order of list) {
        if (!isOrderOwnedByUser(order, actorUserId, false)) {
          continue;
        }
        const code = extractOrderCodeFromRecord(order);
        if (!code) continue;
        const compact = normalizeCompactReference(code);
        if (compact && !map.has(compact)) {
          map.set(compact, order);
        }
      }
    } catch (err) {
      this.logger.warn(
        {
          correlationId,
          err: err instanceof Error ? err.message : String(err),
        },
        'Non-fatal error fetching /v1/orders/me during order-proof verification',
      );
    }
    return map;
  }

  private async verifyAndLoadOwnedOrder(params: {
    orderCode: string;
    actorUserId: string;
    myOrderByCompactCode: Map<string, Record<string, unknown>>;
    customerOrderHeaders: Record<string, string | undefined>;
    req: AuthenticatedRequest | undefined;
    correlationId: string;
  }): Promise<Record<string, unknown> | null> {
    const compact = normalizeCompactReference(params.orderCode);
    if (!compact) {
      return null;
    }

    const fromMyOrders = params.myOrderByCompactCode.get(compact);
    if (fromMyOrders) {
      if (!isOrderOwnedByUser(fromMyOrders, params.actorUserId, false)) {
        return null;
      }
      return fromMyOrders;
    }

    // Ownership verification via customer-scoped GET /v1/orders/:code (STRICTLY NO x-internal-secret!)
    try {
      const res: ProxyResponseResult = await this.proxy.request({
        method: 'GET',
        url: `${this.config.orderRmaServiceUrl}/v1/orders/${encodeURIComponent(params.orderCode)}`,
        req: params.req,
        correlationId: params.correlationId,
        timeoutMs: DOWNSTREAM_TIMEOUT_MS,
        extraHeaders: params.customerOrderHeaders,
      });
      if (!res.ok) {
        return null;
      }
      const dataObj = extractDataObject(res.body);
      const orderObj = asRecord(dataObj?.order) ?? dataObj;
      if (!orderObj) {
        return null;
      }
      // Strict Zero-IDOR check: require explicit userId matching actor.userId
      if (!isOrderOwnedByUser(orderObj, params.actorUserId, true)) {
        return null;
      }
      return orderObj;
    } catch (err) {
      this.logger.warn(
        {
          correlationId: params.correlationId,
          err: err instanceof Error ? err.message : String(err),
        },
        'Non-fatal error verifying order ownership in order-rma',
      );
      return null;
    }
  }

  private async resolveOrderCodeByReceiptToken(
    token: string,
    correlationId: string,
  ): Promise<{
    orderCode: string;
    matchedReceiptNumber: string | null;
    paidAmountVnd: number | null;
  } | null> {
    try {
      const res = await this.proxy.request({
        method: 'GET',
        url: `${this.config.paymentPromoServiceUrl}/v1/receipts/verify/${encodeURIComponent(token)}`,
        correlationId,
        timeoutMs: DOWNSTREAM_TIMEOUT_MS,
        extraHeaders: {
          'x-correlation-id': correlationId,
        },
      });
      if (!res.ok) {
        return null;
      }
      const data = extractDataObject(res.body);
      if (!data || data.valid === false) {
        return null;
      }
      const orderCode = normalizeOptionalUpper(data.orderCode ?? data.order_code);
      if (!orderCode) {
        return null;
      }
      return {
        orderCode,
        matchedReceiptNumber: normalizeOptionalUpper(
          data.receiptNumber ?? data.receipt_number,
        ),
        paidAmountVnd: normalizeNonNegativeNumber(data.amountVnd ?? data.amount_vnd),
      };
    } catch {
      return null;
    }
  }

  private async resolveOrderCodeByReceiptNumber(
    compactReceipt: string,
    correlationId: string,
  ): Promise<{
    orderCode: string;
    matchedReceiptNumber: string;
    paidAmountVnd: number | null;
  } | null> {
    // 1. Primary indexed lookup via `:4007 GET /v1/receipts/internal/resolve-reference` (supports dashless BL2026...)
    try {
      const resolveRes = await this.proxy.request({
        method: 'GET',
        url: `${this.config.paymentPromoServiceUrl}/v1/receipts/internal/resolve-reference?query=${encodeURIComponent(compactReceipt)}`,
        correlationId,
        timeoutMs: DOWNSTREAM_TIMEOUT_MS,
        extraHeaders: {
          'x-internal-secret': this.config.internalServiceSecret,
          'x-correlation-id': correlationId,
        },
      });
      if (resolveRes.ok) {
        const resolvedData = extractDataObject(resolveRes.body);
        const resolvedOrderCode = normalizeOptionalUpper(
          resolvedData?.orderCode ?? resolvedData?.order_code,
        );
        if (resolvedData?.matched === true && resolvedOrderCode) {
          const matchedReceiptNumber =
            normalizeOptionalUpper(
              resolvedData.receiptNumber ?? resolvedData.receipt_number,
            ) ??
            formatCanonicalReceiptNumber(compactReceipt) ??
            compactReceipt;
          return {
            orderCode: resolvedOrderCode,
            matchedReceiptNumber,
            paidAmountVnd: normalizeNonNegativeNumber(
              resolvedData.receiptAmountVnd ??
                resolvedData.receipt_amount_vnd ??
                resolvedData.grandTotalVnd,
            ),
          };
        }
      }
    } catch {
      // Fall back to legacy `/v1/receipts?q=...` below
    }

    const canonical = formatCanonicalReceiptNumber(compactReceipt) ?? compactReceipt;
    const queries = Array.from(new Set([canonical, compactReceipt]));

    for (const q of queries) {
      try {
        const res = await this.proxy.request({
          method: 'GET',
          url: `${this.config.paymentPromoServiceUrl}/v1/receipts?q=${encodeURIComponent(q)}`,
          correlationId,
          timeoutMs: DOWNSTREAM_TIMEOUT_MS,
          extraHeaders: {
            'x-internal-secret': this.config.internalServiceSecret,
            'x-correlation-id': correlationId,
          },
        });
        if (!res.ok) {
          continue;
        }
        const receipts = extractRecordList(res.body, ['items', 'receipts']);
        for (const r of receipts) {
          const recNum = normalizeOptionalUpper(r.receiptNumber ?? r.receipt_number);
          if (!recNum) continue;
          if (normalizeCompactReference(recNum) !== compactReceipt) {
            continue;
          }
          const orderCode = normalizeOptionalUpper(r.orderCode ?? r.order_code);
          if (orderCode) {
            return {
              orderCode,
              matchedReceiptNumber: recNum,
              paidAmountVnd: normalizeNonNegativeNumber(r.amountVnd ?? r.amount_vnd),
            };
          }
        }
      } catch {
        // Try next query variant
      }
    }

    return null;
  }

  private async resolveOrderCodeByInternalReferenceEndpoints(
    queryText: string,
    actorUserId: string,
    customerOrderHeaders: Record<string, string | undefined>,
    req: AuthenticatedRequest | undefined,
    correlationId: string,
  ): Promise<{
    orderCode: string;
    matchedBy: VerifiedOrderProofMatchedBy;
    matchedReference: string | null;
    receiptNumber: string | null;
    paidAmountVnd: number | null;
  } | null> {
    const trimmed = queryText.trim();
    if (trimmed.length < 6) {
      return null;
    }

    const preferReceiptFirst = /^BL/i.test(trimmed);
    const tryOrderResolve = async (): Promise<{
      orderCode: string;
      matchedBy: VerifiedOrderProofMatchedBy;
      matchedReference: string | null;
      receiptNumber: string | null;
      paidAmountVnd: number | null;
    } | null> => {
      try {
        // STRICT ZERO-IDOR: send ONLY customerOrderHeaders (NO x-internal-secret) to order-rma!
        const res = await this.proxy.request({
          method: 'GET',
          url: `${this.config.orderRmaServiceUrl}/v1/orders/me/resolve-reference?query=${encodeURIComponent(trimmed)}`,
          req,
          correlationId,
          timeoutMs: DOWNSTREAM_TIMEOUT_MS,
          extraHeaders: customerOrderHeaders,
        });
        if (!res.ok) {
          return null;
        }
        const data = extractDataObject(res.body);
        if (!data || data.matched !== true) {
          return null;
        }
        const returnedCustomerId = normalizeOptionalString(
          data.customerId ?? data.customer_id ?? data.userId ?? data.user_id,
        );
        // Zero-IDOR early reject: never proceed if internal index reports a different owner
        if (
          returnedCustomerId &&
          !timingSafeStringEqual(returnedCustomerId.toLowerCase(), actorUserId.toLowerCase())
        ) {
          return null;
        }
        const resolvedOrderCode = normalizeOptionalUpper(
          data.orderCode ?? data.order_code,
        );
        if (!resolvedOrderCode) {
          return null;
        }
        return {
          orderCode: resolvedOrderCode,
          matchedBy: VerifiedOrderProofMatchedBy.TRANSFER_MEMO,
          matchedReference: resolvedOrderCode,
          receiptNumber: normalizeOptionalUpper(
            data.receiptNumber ?? data.receipt_number,
          ),
          paidAmountVnd: normalizeNonNegativeNumber(
            data.receiptAmountVnd ?? data.receipt_amount_vnd,
          ),
        };
      } catch {
        return null;
      }
    };

    const tryReceiptResolve = async (): Promise<{
      orderCode: string;
      matchedBy: VerifiedOrderProofMatchedBy;
      matchedReference: string | null;
      receiptNumber: string | null;
      paidAmountVnd: number | null;
    } | null> => {
      try {
        const res = await this.proxy.request({
          method: 'GET',
          url: `${this.config.paymentPromoServiceUrl}/v1/receipts/internal/resolve-reference?query=${encodeURIComponent(trimmed)}`,
          correlationId,
          timeoutMs: DOWNSTREAM_TIMEOUT_MS,
          extraHeaders: {
            'x-internal-secret': this.config.internalServiceSecret,
            'x-correlation-id': correlationId,
          },
        });
        if (!res.ok) {
          return null;
        }
        const data = extractDataObject(res.body);
        if (!data || data.matched !== true) {
          return null;
        }
        const returnedCustomerId = normalizeOptionalString(
          data.customerId ?? data.customer_id ?? data.userId ?? data.user_id,
        );
        if (
          returnedCustomerId &&
          !timingSafeStringEqual(returnedCustomerId.toLowerCase(), actorUserId.toLowerCase())
        ) {
          return null;
        }
        const resolvedOrderCode = normalizeOptionalUpper(
          data.orderCode ?? data.order_code,
        );
        if (!resolvedOrderCode) {
          return null;
        }
        const resolvedReceiptNumber = normalizeOptionalUpper(
          data.receiptNumber ?? data.receipt_number,
        );
        return {
          orderCode: resolvedOrderCode,
          matchedBy: resolvedReceiptNumber
            ? VerifiedOrderProofMatchedBy.RECEIPT_NUMBER
            : VerifiedOrderProofMatchedBy.TRANSFER_MEMO,
          matchedReference: resolvedReceiptNumber ?? resolvedOrderCode,
          receiptNumber: resolvedReceiptNumber,
          paidAmountVnd: normalizeNonNegativeNumber(
            data.receiptAmountVnd ?? data.receipt_amount_vnd ?? data.grandTotalVnd,
          ),
        };
      } catch {
        return null;
      }
    };

    if (preferReceiptFirst) {
      return (await tryReceiptResolve()) ?? (await tryOrderResolve());
    }
    return (await tryOrderResolve()) ?? (await tryReceiptResolve());
  }

  private async resolveOrderCodeByVerificationShortCode(
    shortCode: string,
    correlationId: string,
  ): Promise<{
    orderCode: string;
    matchedShortCode: string;
    matchedReceiptNumber: string | null;
    paidAmountVnd: number | null;
  } | null> {
    const canonicalShort = formatCanonicalVerificationShortCode(shortCode) ?? shortCode.trim().toUpperCase();
    const compactTarget = normalizeCompactReference(canonicalShort);

    try {
      const res = await this.proxy.request({
        method: 'GET',
        url: `${this.config.paymentPromoServiceUrl}/v1/receipts?q=${encodeURIComponent(canonicalShort)}`,
        correlationId,
        timeoutMs: DOWNSTREAM_TIMEOUT_MS,
        extraHeaders: {
          'x-internal-secret': this.config.internalServiceSecret,
          'x-correlation-id': correlationId,
        },
      });
      if (!res.ok) {
        return null;
      }
      const receipts = extractRecordList(res.body, ['items', 'receipts']);
      for (const r of receipts) {
        const candidateShort = normalizeOptionalUpper(
          r.verificationShortCode ?? r.verification_short_code,
        );
        if (candidateShort && normalizeCompactReference(candidateShort) !== compactTarget) {
          continue;
        }
        const orderCode = normalizeOptionalUpper(r.orderCode ?? r.order_code);
        if (orderCode) {
          return {
            orderCode,
            matchedShortCode: candidateShort ?? canonicalShort,
            matchedReceiptNumber: normalizeOptionalUpper(
              r.receiptNumber ?? r.receipt_number,
            ),
            paidAmountVnd: normalizeNonNegativeNumber(r.amountVnd ?? r.amount_vnd),
          };
        }
      }
    } catch {
      return null;
    }

    return null;
  }

  private async fetchPrimaryReceiptSummaryByOrderCode(
    orderCode: string,
    correlationId: string,
  ): Promise<{ receiptNumber: string | null; paidAmountVnd: number | null } | null> {
    try {
      const res = await this.proxy.request({
        method: 'GET',
        url: `${this.config.paymentPromoServiceUrl}/v1/receipts/by-order/${encodeURIComponent(orderCode)}`,
        correlationId,
        timeoutMs: DOWNSTREAM_TIMEOUT_MS,
        extraHeaders: {
          'x-internal-secret': this.config.internalServiceSecret,
          'x-correlation-id': correlationId,
        },
      });
      if (!res.ok) {
        return null;
      }
      const receipts = extractRecordList(res.body, ['items', 'receipts']);
      if (receipts.length === 0) {
        return null;
      }
      const primary =
        receipts.find((r) => {
          const rType = normalizeOptionalUpper(r.receiptType ?? r.receipt_type);
          return rType === 'PAYMENT' || rType === 'COD_COLLECTED';
        }) ?? receipts[0];
      if (!primary) {
        return null;
      }
      return {
        receiptNumber: normalizeOptionalUpper(
          primary.receiptNumber ?? primary.receipt_number,
        ),
        paidAmountVnd: normalizeNonNegativeNumber(
          primary.amountVnd ?? primary.amount_vnd,
        ),
      };
    } catch {
      return null;
    }
  }

  private async resolveOrderCodeByEInvoice(
    compactInv: string,
    correlationId: string,
  ): Promise<{ orderCode: string; matchedEinvoiceNumber: string } | null> {
    const splitMatch = EINVOICE_SPLIT_RE.exec(compactInv);
    const urls: string[] = [];

    if (splitMatch) {
      const symbol = splitMatch[1]!.toUpperCase();
      const num = splitMatch[2]!;
      const strippedNum = num.replace(/^0+/, '') || num;
      urls.push(
        `${this.config.paymentPromoServiceUrl}/v1/einvoices?symbol=${encodeURIComponent(symbol)}&q=${encodeURIComponent(num)}`,
      );
      if (strippedNum !== num) {
        urls.push(
          `${this.config.paymentPromoServiceUrl}/v1/einvoices?symbol=${encodeURIComponent(symbol)}&q=${encodeURIComponent(strippedNum)}`,
        );
      }
    }
    urls.push(
      `${this.config.paymentPromoServiceUrl}/v1/einvoices?q=${encodeURIComponent(compactInv)}`,
    );

    const parsedSymbol = splitMatch ? splitMatch[1]!.toUpperCase() : null;
    const parsedNumInt = splitMatch ? Number.parseInt(splitMatch[2]!, 10) : Number.NaN;

    for (const url of urls) {
      try {
        const res = await this.proxy.request({
          method: 'GET',
          url,
          correlationId,
          timeoutMs: DOWNSTREAM_TIMEOUT_MS,
          extraHeaders: {
            'x-internal-secret': this.config.internalServiceSecret,
            'x-correlation-id': correlationId,
          },
        });
        if (!res.ok) {
          continue;
        }
        const invoices = extractRecordList(res.body, ['items', 'einvoices']);
        for (const inv of invoices) {
          const sym = normalizeOptionalUpper(inv.symbol) ?? '';
          const invNum =
            normalizeOptionalUpper(inv.invoiceNumber ?? inv.invoice_number) ?? '';
          const combinedCompact = normalizeCompactReference(`${sym}${invNum}`);

          const exactCompactMatch = combinedCompact === compactInv;
          const numericPaddedMatch =
            Boolean(parsedSymbol) &&
            sym === parsedSymbol &&
            /^\d+$/.test(invNum) &&
            Number.isFinite(parsedNumInt) &&
            Number.parseInt(invNum, 10) === parsedNumInt;

          if (!exactCompactMatch && !numericPaddedMatch) {
            continue;
          }

          const orderCode = normalizeOptionalUpper(inv.orderCode ?? inv.order_code);
          if (orderCode) {
            return {
              orderCode,
              matchedEinvoiceNumber: `${sym}${invNum}` || compactInv,
            };
          }
        }
      } catch {
        // Try next query variant
      }
    }

    return null;
  }

  private async resolveOrderCodeBySePayCompact(
    compactCode: string,
    actor: OrderProofActor,
    correlationId: string,
  ): Promise<string | null> {
    try {
      const res = await this.proxy.request({
        method: 'GET',
        url: `${this.config.paymentPromoServiceUrl}/v1/payments/sepay/status/${encodeURIComponent(compactCode)}`,
        correlationId,
        timeoutMs: DOWNSTREAM_TIMEOUT_MS,
        extraHeaders: {
          'x-internal-secret': this.config.internalServiceSecret,
          'x-user-id': actor.userId,
          ...(actor.email ? { 'x-user-email': actor.email } : {}),
          'x-actor-roles': Role.CUSTOMER,
          'x-portal-scope': 'STOREFRONT',
          'x-correlation-id': correlationId,
        },
      });
      if (!res.ok) {
        return null;
      }
      const data = extractDataObject(res.body);
      return normalizeOptionalUpper(data?.orderCode ?? data?.order_code);
    } catch {
      return null;
    }
  }

  private async fetchExistingRmaQtyMap(
    orderCode: string,
    customerOrderHeaders: Record<string, string | undefined>,
    req: AuthenticatedRequest | undefined,
    correlationId: string,
  ): Promise<Map<string, number>> {
    const qtyByOrderItemId = new Map<string, number>();
    const endpoints = [
      `${this.config.orderRmaServiceUrl}/v1/orders/${encodeURIComponent(orderCode)}/rma`,
      `${this.config.orderRmaServiceUrl}/v1/orders/${encodeURIComponent(orderCode)}/rmas`,
    ];

    for (let idx = 0; idx < endpoints.length; idx += 1) {
      const url = endpoints[idx]!;
      try {
        const res = await this.proxy.request({
          method: 'GET',
          url,
          req,
          correlationId,
          timeoutMs: DOWNSTREAM_TIMEOUT_MS,
          extraHeaders: customerOrderHeaders,
        });
        if (!res.ok) {
          if (res.status === 404 && idx === 0) {
            continue;
          }
          break;
        }
        const rmas = extractRecordList(res.body, ['items', 'rmas']);
        for (const rma of rmas) {
          const rmaStatus = normalizeOptionalUpper(rma.status) ?? '';
          if (EXCLUDED_RMA_STATUSES.has(rmaStatus)) {
            continue;
          }
          const rmaItems = Array.isArray(rma.items) ? rma.items : [];
          if (rmaItems.length > 0) {
            for (const rawLine of rmaItems) {
              const line = asRecord(rawLine);
              if (!line) continue;
              const itemId = normalizeOptionalString(
                line.orderItemId ?? line.order_item_id,
              );
              const lineQty = normalizeNonNegativeNumber(line.qty ?? line.quantity) ?? 0;
              if (itemId && lineQty > 0) {
                qtyByOrderItemId.set(
                  itemId,
                  (qtyByOrderItemId.get(itemId) ?? 0) + lineQty,
                );
              }
            }
          } else {
            const itemId = normalizeOptionalString(rma.orderItemId ?? rma.order_item_id);
            const rmaQty = normalizeNonNegativeNumber(rma.qty ?? rma.quantity) ?? 0;
            if (itemId && rmaQty > 0) {
              qtyByOrderItemId.set(
                itemId,
                (qtyByOrderItemId.get(itemId) ?? 0) + rmaQty,
              );
            }
          }
        }
        break;
      } catch {
        break;
      }
    }

    return qtyByOrderItemId;
  }
}
