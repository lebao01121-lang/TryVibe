import {
  AbuseRestrictionLevel,
  ChatCompensationActionType,
  ChatErpVerificationStatus,
  ChatProofViewLevel,
  ChatRiskLevel,
  CustomerLegitimacyVerdict,
  CustomerOrderProfileIdentityState,
  CustomerOrderProfileRecommendedAction,
  DEFAULT_MAX_RECEIPT_CLARIFICATION_TURNS,
  ErpReceiptCrossCheckMatchStatus,
  OrderReturnEligibilityReason,
  ReceiptDocumentClass,
  ReceiptForensicsVerdict,
  ReceiptMissingRequiredField,
  ReceiptVerificationOutcome,
  VerifiedOrderProofMatchedBy,
  type AbuseStrikeSnapshot,
  type ChatCompensationResult,
  type ChatHandoverSuggestedPolicy,
  type ChatHandoverSummaryCard,
  type ChatRecommendedResolution,
  type CustomerOrderProfile,
  type CustomerOrderSnapshotItem,
  type ErpReceiptCrossCheck,
  type OrderReturnPolicyEvaluation,
  type ReceiptSemanticExtraction,
  type ReceiptVerificationSummary,
  type VerifiedOrderProofContext,
  type VerifiedOrderProofItem,
} from './chatbot-sessions';
import type { ExtractedPurchaseReferences } from './purchase-reference-extractor';
import {
  SizeExchangeFitDirection,
  SizeExchangeResolutionStatus,
  SizeExchangeSessionContextSchema,
  type SizeExchangeSessionContext,
} from './size-exchange';
import { asFiniteNumber, asNullableStr, asRecord, asStr } from './shared-web/common-utils';

export interface DualTierOrderDossierFields {
  customerName?: string | null;
  customerPhone?: string | null;
  customerEmail?: string | null;
  shippingAddress?: string | null;
  bankAccount?: string | null;
  providerTxId?: string | null;
  reconciliationDiffVnd?: number | null;
  viewLevel?: ChatProofViewLevel;
}

export type ProjectedVerifiedOrderProofContext = VerifiedOrderProofContext &
  DualTierOrderDossierFields;

const RECEIVER_ACCOUNT_LAST4_RE = /^\d{4}$/;

function asNum(value: unknown, fallback = 0): number {
  return asFiniteNumber(value) ?? fallback;
}

function asEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  fallback: T,
): T {
  const upper = typeof value === 'string' ? value.trim().toUpperCase() : '';
  return (allowed as readonly string[]).includes(upper) ? (upper as T) : fallback;
}

function asTrimmedStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((entry) => String(entry).trim()).filter(Boolean);
}

export function normalizeCustomerLegitimacyVerdict(
  rawInput: unknown,
): CustomerLegitimacyVerdict | null {
  if (typeof rawInput !== 'string') return null;
  const upper = rawInput.trim().toUpperCase();
  return (Object.values(CustomerLegitimacyVerdict) as string[]).includes(upper)
    ? (upper as CustomerLegitimacyVerdict)
    : null;
}

export function normalizeSuggestedPolicy(
  rawInput: unknown,
): ChatHandoverSuggestedPolicy | null {
  const r = asRecord(rawInput);
  if (!r) return null;
  const docId = asStr(
    r.docId ?? r.doc_id ?? r.sourceId ?? r.source_id ?? r.id,
  ).trim();
  const title = asStr(r.title, docId).trim();
  if (!docId && !title) return null;
  return {
    docId: docId || title,
    title: title || docId,
    excerpt: asStr(r.excerpt ?? r.snippet ?? r.content, ''),
    score: Math.max(0, asNum(r.score ?? r.rrfScore ?? r.rrf_score, 0)),
  };
}

export function normalizeRecommendedResolution(
  rawInput: unknown,
): ChatRecommendedResolution | null {
  const r = asRecord(rawInput);
  if (!r) return null;
  const label = asStr(r.label, '').trim();
  const reason = asStr(r.reason, '').trim();
  const rawAction = r.actionType ?? r.action_type;
  if (!label && !reason && !rawAction) return null;

  const voucherAmount = asFiniteNumber(
    r.voucherAmountVnd ?? r.voucher_amount_vnd,
  );
  const minOrder = asFiniteNumber(r.minOrderVnd ?? r.min_order_vnd);
  const hasMfaFlag =
    typeof r.requiresStepUpMfa === 'boolean' ||
    typeof r.requires_step_up_mfa === 'boolean';

  return {
    actionType: asEnum(
      rawAction,
      Object.values(ChatCompensationActionType),
      ChatCompensationActionType.MANUAL_REVIEW,
    ),
    label: label || 'Đề xuất xử lý CSKH',
    reason,
    orderCode: asNullableStr(r.orderCode ?? r.order_code),
    ...(voucherAmount !== null
      ? { voucherAmountVnd: Math.max(0, Math.round(voucherAmount)) }
      : {}),
    ...(minOrder !== null
      ? { minOrderVnd: Math.max(0, Math.round(minOrder)) }
      : {}),
    ...(hasMfaFlag
      ? {
          requiresStepUpMfa: Boolean(
            r.requiresStepUpMfa ?? r.requires_step_up_mfa,
          ),
        }
      : {}),
  };
}

export function normalizeCompensationResult(
  rawInput: unknown,
): ChatCompensationResult | null {
  const r = asRecord(rawInput);
  if (!r) return null;
  const rawAction = r.actionType ?? r.action_type;
  const executedBy = asStr(
    r.executedBy ?? r.executed_by ?? r.actorName ?? r.actorId,
    '',
  ).trim();
  const executedAt = asStr(
    r.executedAt ?? r.executed_at ?? r.createdAt,
    '',
  ).trim();
  const voucherCode = asNullableStr(r.voucherCode ?? r.voucher_code);
  const orderActionSummary = asNullableStr(
    r.orderActionSummary ?? r.order_action_summary ?? r.summary,
  );
  if (!rawAction && !executedBy && !voucherCode && !orderActionSummary) {
    return null;
  }

  const idempotencyKey = asNullableStr(r.idempotencyKey ?? r.idempotency_key);
  return {
    actionType: asEnum(
      rawAction,
      Object.values(ChatCompensationActionType),
      ChatCompensationActionType.VOUCHER_ONLY,
    ),
    orderCode: asNullableStr(r.orderCode ?? r.order_code),
    orderActionSummary,
    voucherCode,
    voucherAmountVnd: Math.max(
      0,
      Math.round(asNum(r.voucherAmountVnd ?? r.voucher_amount_vnd, 0)),
    ),
    minOrderVnd: Math.max(
      0,
      Math.round(asNum(r.minOrderVnd ?? r.min_order_vnd, 0)),
    ),
    voucherExpiresAt: asNullableStr(r.voucherExpiresAt ?? r.voucher_expires_at),
    executedBy: executedBy || 'Chuyên viên CSKH',
    executedAt: executedAt || new Date().toISOString(),
    ...(idempotencyKey ? { idempotencyKey } : {}),
  };
}

export function normalizeExtractedPurchaseReferences(
  rawInput: unknown,
): ExtractedPurchaseReferences | undefined {
  const r = asRecord(rawInput);
  if (!r) return undefined;

  const rawAmount = asFiniteNumber(
    r.extractedAmountVnd ?? r.extracted_amount_vnd,
  );
  const snippet = asNullableStr(
    r.transferContentSnippet ?? r.transfer_content_snippet,
  );

  return {
    orderCodes: asTrimmedStringList(r.orderCodes ?? r.order_codes),
    compactOrderCodes: asTrimmedStringList(
      r.compactOrderCodes ?? r.compact_order_codes,
    ),
    receiptNumbers: asTrimmedStringList(r.receiptNumbers ?? r.receipt_numbers),
    compactReceiptNumbers: asTrimmedStringList(
      r.compactReceiptNumbers ?? r.compact_receipt_numbers,
    ),
    einvoiceNumbers: asTrimmedStringList(
      r.einvoiceNumbers ?? r.einvoice_numbers,
    ),
    compactEinvoiceNumbers: asTrimmedStringList(
      r.compactEinvoiceNumbers ?? r.compact_einvoice_numbers,
    ),
    receiptVerifyTokens: asTrimmedStringList(
      r.receiptVerifyTokens ?? r.receipt_verify_tokens,
    ),
    transferContentSnippet: snippet ? snippet.trim().slice(0, 240) : null,
    extractedAmountVnd:
      rawAmount !== null && rawAmount >= 0 ? Math.round(rawAmount) : null,
  };
}

/**
 * Normalizes VerifiedOrderProofContext (camelCase or snake_case).
 * Intentionally omits ALL cost-price / WAC / COGS fields (Layer-5 Zero-Trust).
 */
export function normalizeVerifiedOrderProofContext(
  rawInput: unknown,
): ProjectedVerifiedOrderProofContext | null {
  const r = asRecord(rawInput);
  if (!r) return null;

  const rawMatched = r.matched;
  const rawPolicy = asRecord(r.returnPolicy ?? r.return_policy);
  if (
    typeof rawMatched !== 'boolean' &&
    !rawPolicy &&
    !asNullableStr(r.orderCode ?? r.order_code)
  ) {
    return null;
  }

  const rawMatchedBy = asNullableStr(r.matchedBy ?? r.matched_by);
  const matchedBy: VerifiedOrderProofMatchedBy | null = rawMatchedBy
    ? (Object.values(VerifiedOrderProofMatchedBy) as string[]).includes(
        rawMatchedBy.trim().toUpperCase(),
      )
      ? (rawMatchedBy.trim().toUpperCase() as VerifiedOrderProofMatchedBy)
      : null
    : null;

  const rawWindowDays = asFiniteNumber(
    rawPolicy?.windowDays ?? rawPolicy?.window_days,
  );
  const rawDaysSince = asFiniteNumber(
    rawPolicy?.daysSinceDelivery ?? rawPolicy?.days_since_delivery,
  );
  const rawRemainingDays = asFiniteNumber(
    rawPolicy?.remainingReturnDays ?? rawPolicy?.remaining_return_days,
  );
  const rawHasFlashSaleFlag =
    rawPolicy?.hasFlashSaleOrRestrictedItem ??
    rawPolicy?.has_flash_sale_or_restricted_item;
  const rawEligibleItems = asFiniteNumber(
    rawPolicy?.eligibleItemCount ?? rawPolicy?.eligible_item_count,
  );
  const rawTotalRemQty = asFiniteNumber(
    rawPolicy?.totalRemainingReturnableQty ??
      rawPolicy?.total_remaining_returnable_qty,
  );

  const normalizedWindowDays =
    rawWindowDays !== null && rawWindowDays >= 1
      ? Math.round(rawWindowDays)
      : 7;
  const normalizedDaysSinceDelivery =
    rawDaysSince !== null && rawDaysSince >= 0
      ? Math.round(rawDaysSince)
      : null;
  const normalizedRemainingReturnDays =
    rawRemainingDays !== null
      ? Math.round(rawRemainingDays)
      : normalizedDaysSinceDelivery !== null
        ? normalizedWindowDays - normalizedDaysSinceDelivery
        : null;

  const rawItems = Array.isArray(r.items) ? r.items : [];
  const items: VerifiedOrderProofItem[] = [];
  for (const rawItem of rawItems) {
    const itemRec = asRecord(rawItem);
    if (!itemRec) continue;
    const orderItemId = asStr(
      itemRec.orderItemId ?? itemRec.order_item_id ?? itemRec.id,
    ).trim();
    const productName = asStr(
      itemRec.productName ?? itemRec.product_name ?? itemRec.name,
    ).trim();
    if (!orderItemId || !productName) continue;
    const productSlug = asNullableStr(
      itemRec.productSlug ?? itemRec.product_slug ?? itemRec.slug,
    );
    const imageUrl = asNullableStr(
      itemRec.imageUrl ??
        itemRec.image_url ??
        itemRec.thumbnailUrl ??
        itemRec.thumbnail_url ??
        itemRec.productImageUrl ??
        itemRec.product_image_url,
    );
    items.push({
      orderItemId,
      productId: asNullableStr(itemRec.productId ?? itemRec.product_id),
      productName,
      ...(productSlug !== null ? { productSlug: productSlug.slice(0, 256) } : {}),
      ...(imageUrl !== null ? { imageUrl: imageUrl.slice(0, 2048) } : {}),
      skuCode: asNullableStr(itemRec.skuCode ?? itemRec.sku_code),
      variantLabel: asNullableStr(
        itemRec.variantLabel ?? itemRec.variant_label,
      ),
      size: asNullableStr(
        itemRec.size ?? itemRec.sizeCode ?? itemRec.size_code,
      ),
      color: asNullableStr(
        itemRec.color ?? itemRec.colorName ?? itemRec.color_name,
      ),
      qty: Math.max(0, Math.round(asNum(itemRec.qty ?? itemRec.quantity, 0))),
      cancelledQty: Math.max(
        0,
        Math.round(asNum(itemRec.cancelledQty ?? itemRec.cancelled_qty, 0)),
      ),
      existingRmaQty: Math.max(
        0,
        Math.round(
          asNum(itemRec.existingRmaQty ?? itemRec.existing_rma_qty, 0),
        ),
      ),
      remainingReturnableQty: Math.max(
        0,
        Math.round(
          asNum(
            itemRec.remainingReturnableQty ??
              itemRec.remaining_returnable_qty,
            0,
          ),
        ),
      ),
      isReturnable: Boolean(itemRec.isReturnable ?? itemRec.is_returnable),
      unitPriceVnd: Math.max(
        0,
        Math.round(asNum(itemRec.unitPriceVnd ?? itemRec.unit_price_vnd, 0)),
      ),
    });
  }

  const normalizedHasFlashSaleOrRestrictedItem =
    typeof rawHasFlashSaleFlag === 'boolean'
      ? rawHasFlashSaleFlag
      : items.some((item) => !item.isReturnable);

  const returnPolicy: OrderReturnPolicyEvaluation = {
    windowDays: normalizedWindowDays,
    daysSinceDelivery: normalizedDaysSinceDelivery,
    remainingReturnDays: normalizedRemainingReturnDays,
    hasFlashSaleOrRestrictedItem: normalizedHasFlashSaleOrRestrictedItem,
    eligible: Boolean(rawPolicy?.eligible ?? false),
    reasonCode: asEnum(
      rawPolicy?.reasonCode ?? rawPolicy?.reason_code,
      Object.values(OrderReturnEligibilityReason),
      rawMatched === true
        ? OrderReturnEligibilityReason.ELIGIBLE
        : OrderReturnEligibilityReason.ORDER_NOT_FOUND,
    ),
    eligibleItemCount: Math.max(0, Math.round(rawEligibleItems ?? 0)),
    totalRemainingReturnableQty: Math.max(0, Math.round(rawTotalRemQty ?? 0)),
    summaryVi: asStr(rawPolicy?.summaryVi ?? rawPolicy?.summary_vi, ''),
  };

  const grandTotalRaw = asFiniteNumber(r.grandTotalVnd ?? r.grand_total_vnd);
  const grandTotalVnd =
    grandTotalRaw !== null && grandTotalRaw >= 0
      ? Math.round(grandTotalRaw)
      : null;
  const extractedAmountRaw = asFiniteNumber(
    r.extractedAmountVnd ?? r.extracted_amount_vnd,
  );
  const extractedAmountVnd =
    extractedAmountRaw !== null && extractedAmountRaw >= 0
      ? Math.round(extractedAmountRaw)
      : null;
  const rawAmountDiff = asFiniteNumber(r.amountDiffVnd ?? r.amount_diff_vnd);
  const amountDiffVnd =
    rawAmountDiff !== null
      ? Math.round(rawAmountDiff)
      : extractedAmountVnd !== null && grandTotalVnd !== null
        ? Math.round(extractedAmountVnd - grandTotalVnd)
        : null;
  const rawAmountMatched = r.amountMatched ?? r.amount_matched;
  const amountMatched =
    typeof rawAmountMatched === 'boolean'
      ? rawAmountMatched
      : amountDiffVnd !== null
        ? Math.abs(amountDiffVnd) === 0
        : null;

  const rawAppliedRules = r.appliedRuleIds ?? r.applied_rule_ids;
  const appliedRuleIds: string[] = [];
  if (Array.isArray(rawAppliedRules)) {
    for (const entry of rawAppliedRules) {
      if (typeof entry === 'string') {
        const cleaned = entry.trim().slice(0, 96);
        if (cleaned.length > 0 && !appliedRuleIds.includes(cleaned)) {
          appliedRuleIds.push(cleaned);
        }
      }
    }
  }

  const rawReconciliationDiff = asFiniteNumber(
    r.reconciliationDiffVnd ?? r.reconciliation_diff_vnd,
  );
  const effectiveDiffVnd =
    rawReconciliationDiff !== null
      ? Math.round(rawReconciliationDiff)
      : amountDiffVnd;

  const formatShippingAddrField = (val: unknown): string | null => {
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim().slice(0, 400);
    }
    const addrObj = asRecord(val);
    if (!addrObj) return null;
    const joined = [
      asNullableStr(
        addrObj.streetLine ??
          addrObj.street_line ??
          addrObj.streetAddress ??
          addrObj.street_address,
      ),
      asNullableStr(addrObj.wardName ?? addrObj.ward_name),
      asNullableStr(addrObj.districtName ?? addrObj.district_name),
      asNullableStr(addrObj.provinceName ?? addrObj.province_name),
    ]
      .filter(Boolean)
      .join(', ');
    return joined.length > 0 ? joined.slice(0, 400) : null;
  };

  const customerName = asNullableStr(
    r.customerName ??
      r.customer_name ??
      r.buyerName ??
      r.buyer_name ??
      r.recipientName ??
      r.recipient_name,
  );
  const customerPhone = asNullableStr(
    r.customerPhone ??
      r.customer_phone ??
      r.buyerPhone ??
      r.buyer_phone ??
      r.recipientPhone ??
      r.recipient_phone ??
      r.phone ??
      r.maskedPhone ??
      r.masked_phone,
  );
  const customerEmail = asNullableStr(
    r.customerEmail ??
      r.customer_email ??
      r.buyerEmail ??
      r.buyer_email ??
      r.email,
  );
  const shippingAddress =
    formatShippingAddrField(
      r.shippingAddress ??
        r.shipping_address ??
        r.buyerAddress ??
        r.buyer_address ??
        r.address ??
        r.maskedAddress ??
        r.masked_address,
    ) ?? null;
  const bankAccount = asNullableStr(
    r.bankAccount ?? r.bank_account ?? r.receiverAccount ?? r.account,
  );
  const providerTxId = asNullableStr(
    r.providerTxId ?? r.provider_tx_id ?? r.transactionRef ?? r.transaction_ref,
  );
  const rawViewLevelStr = asNullableStr(r.viewLevel ?? r.view_level)
    ?.trim()
    .toUpperCase();
  const viewLevel: ChatProofViewLevel | undefined =
    rawViewLevelStr === ChatProofViewLevel.FULL_UNREDACTED ||
    rawViewLevelStr === ChatProofViewLevel.PARTIAL_STAFF_REDACTED ||
    rawViewLevelStr === ChatProofViewLevel.LEGACY_REDACTED_ONLY
      ? rawViewLevelStr
      : undefined;

  return {
    matched: rawMatched === true,
    matchedBy,
    matchedReference: asNullableStr(r.matchedReference ?? r.matched_reference),
    orderCode: asNullableStr(r.orderCode ?? r.order_code),
    receiptNumber: asNullableStr(r.receiptNumber ?? r.receipt_number),
    einvoiceNumber: asNullableStr(r.einvoiceNumber ?? r.einvoice_number),
    orderStatus: asNullableStr(r.orderStatus ?? r.order_status),
    paymentStatus: asNullableStr(r.paymentStatus ?? r.payment_status),
    grandTotalVnd,
    extractedAmountVnd,
    amountMatched:
      amountMatched ??
      (effectiveDiffVnd !== null ? Math.abs(effectiveDiffVnd) === 0 : null),
    amountDiffVnd: effectiveDiffVnd,
    paidAt: asNullableStr(r.paidAt ?? r.paid_at),
    deliveredAt: asNullableStr(r.deliveredAt ?? r.delivered_at),
    loyaltyTier: asNullableStr(r.loyaltyTier ?? r.loyalty_tier),
    returnPolicy,
    items,
    appliedRuleIds,
    checkedAt: asStr(r.checkedAt ?? r.checked_at, new Date().toISOString()),
    ...(customerName !== null ? { customerName } : {}),
    ...(customerPhone !== null ? { customerPhone } : {}),
    ...(customerEmail !== null ? { customerEmail } : {}),
    ...(shippingAddress !== null ? { shippingAddress } : {}),
    ...(bankAccount !== null ? { bankAccount } : {}),
    ...(providerTxId !== null ? { providerTxId } : {}),
    ...(effectiveDiffVnd !== null
      ? { reconciliationDiffVnd: effectiveDiffVnd }
      : {}),
    ...(viewLevel ? { viewLevel } : {}),
  };
}

/**
 * Normalizes CustomerOrderSnapshotItem (camelCase or snake_case).
 * Intentionally omits ALL cost-price / WAC / COGS fields (Layer-5 Zero-Trust).
 */
export function normalizeCustomerOrderSnapshotItem(
  rawInput: unknown,
): CustomerOrderSnapshotItem | null {
  const r = asRecord(rawInput);
  if (!r) return null;

  const orderCode = asNullableStr(r.orderCode ?? r.order_code)?.trim();
  if (!orderCode) return null;

  const orderStatus =
    asNullableStr(r.orderStatus ?? r.order_status)?.trim() ?? 'UNKNOWN';
  const paymentStatus =
    asNullableStr(r.paymentStatus ?? r.payment_status)?.trim() ?? null;
  const rawGrandTotal = asFiniteNumber(r.grandTotalVnd ?? r.grand_total_vnd);
  const returnEligible = Boolean(r.returnEligible ?? r.return_eligible);
  const rawWindowDays = asFiniteNumber(r.windowDays ?? r.window_days);
  const rawDaysSince = asFiniteNumber(
    r.daysSinceDelivery ?? r.days_since_delivery,
  );
  const rawItemCount = asFiniteNumber(r.itemCount ?? r.item_count);
  const primaryItemName =
    asNullableStr(r.primaryItemName ?? r.primary_item_name)?.trim() ?? null;
  const orderChannel =
    asNullableStr(r.orderChannel ?? r.order_channel)?.trim() ?? null;
  const externalOrderSn =
    asNullableStr(r.externalOrderSn ?? r.external_order_sn)?.trim() ?? null;

  return {
    orderCode: orderCode.slice(0, 64),
    orderStatus: orderStatus.slice(0, 64),
    paymentStatus: paymentStatus ? paymentStatus.slice(0, 64) : null,
    grandTotalVnd:
      rawGrandTotal !== null && rawGrandTotal >= 0
        ? Math.round(rawGrandTotal)
        : null,
    paidAt: asNullableStr(r.paidAt ?? r.paid_at),
    deliveredAt: asNullableStr(r.deliveredAt ?? r.delivered_at),
    returnEligible,
    returnReasonCode: asEnum(
      r.returnReasonCode ?? r.return_reason_code,
      Object.values(OrderReturnEligibilityReason),
      returnEligible
        ? OrderReturnEligibilityReason.ELIGIBLE
        : OrderReturnEligibilityReason.ORDER_NOT_FOUND,
    ),
    windowDays:
      rawWindowDays !== null && rawWindowDays >= 1
        ? Math.round(rawWindowDays)
        : 7,
    daysSinceDelivery:
      rawDaysSince !== null && rawDaysSince >= 0
        ? Math.round(rawDaysSince)
        : null,
    itemCount: Math.max(0, Math.round(rawItemCount ?? 0)),
    primaryItemName: primaryItemName ? primaryItemName.slice(0, 180) : null,
    ...(orderChannel ? { orderChannel: orderChannel.slice(0, 64) } : {}),
    ...(externalOrderSn
      ? { externalOrderSn: externalOrderSn.slice(0, 96) }
      : {}),
  };
}

/**
 * Normalizes CustomerOrderProfile (camelCase or snake_case).
 * Intentionally omits ALL cost-price / WAC / COGS fields (Layer-5 Zero-Trust).
 */
export function normalizeCustomerOrderProfile(
  rawInput: unknown,
): CustomerOrderProfile | null {
  const r = asRecord(rawInput);
  if (!r) return null;

  const rawIdentity = asNullableStr(r.identityState ?? r.identity_state);
  const rawVerdict = normalizeCustomerLegitimacyVerdict(
    r.legitimacyVerdict ?? r.legitimacy_verdict,
  );
  const rawTotalOrders = asFiniteNumber(r.totalOrders ?? r.total_orders);
  const rawRecent = r.recentOrders ?? r.recent_orders;

  if (
    !rawIdentity &&
    !rawVerdict &&
    rawTotalOrders === null &&
    !Array.isArray(rawRecent)
  ) {
    return null;
  }

  const recentOrders: CustomerOrderSnapshotItem[] = Array.isArray(rawRecent)
    ? rawRecent
        .map(normalizeCustomerOrderSnapshotItem)
        .filter((x): x is CustomerOrderSnapshotItem => Boolean(x))
        .slice(0, 10)
    : [];

  const totalOrders = Math.max(
    0,
    Math.round(rawTotalOrders ?? recentOrders.length),
  );
  const rawReturnEligible = asFiniteNumber(
    r.returnEligibleOrdersCount ?? r.return_eligible_orders_count,
  );
  const reasonCode =
    asNullableStr(
      r.legitimacyReasonCode ?? r.legitimacy_reason_code,
    )?.trim() || 'PROFILE_SYNCED';

  return {
    identityState: asEnum(
      rawIdentity,
      Object.values(CustomerOrderProfileIdentityState),
      CustomerOrderProfileIdentityState.UNAUTHENTICATED_GUEST,
    ),
    totalOrders,
    paidOrdersCount: Math.max(
      0,
      Math.round(asNum(r.paidOrdersCount ?? r.paid_orders_count, 0)),
    ),
    deliveredOrdersCount: Math.max(
      0,
      Math.round(asNum(r.deliveredOrdersCount ?? r.delivered_orders_count, 0)),
    ),
    returnEligibleOrdersCount: Math.max(
      0,
      Math.round(
        rawReturnEligible ??
          recentOrders.filter((item) => item.returnEligible).length,
      ),
    ),
    pendingPaymentOrdersCount: Math.max(
      0,
      Math.round(
        asNum(
          r.pendingPaymentOrdersCount ?? r.pending_payment_orders_count,
          0,
        ),
      ),
    ),
    cancelledOrdersCount: Math.max(
      0,
      Math.round(asNum(r.cancelledOrdersCount ?? r.cancelled_orders_count, 0)),
    ),
    recentOrders,
    legitimacyVerdict: rawVerdict ?? CustomerLegitimacyVerdict.GENERAL_INQUIRY,
    legitimacyReasonCode: reasonCode.slice(0, 120),
    recommendedAction: asEnum(
      r.recommendedAction ?? r.recommended_action,
      Object.values(CustomerOrderProfileRecommendedAction),
      CustomerOrderProfileRecommendedAction.PROCEED_NORMAL,
    ),
    checkedAt: asStr(r.checkedAt ?? r.checked_at, new Date().toISOString()),
  };
}

export function normalizeReceiptSemanticExtraction(
  rawInput: unknown,
): ReceiptSemanticExtraction | null {
  const r = asRecord(rawInput);
  if (!r) return null;

  const rawClass = asNullableStr(r.documentClass ?? r.document_class);
  const rawIsReceipt =
    typeof r.isFinancialReceipt === 'boolean'
      ? r.isFinancialReceipt
      : typeof r.is_financial_receipt === 'boolean'
        ? r.is_financial_receipt
        : undefined;
  const rawConfidence = asFiniteNumber(
    r.receiptConfidence ?? r.receipt_confidence,
  );
  if (!rawClass && rawIsReceipt === undefined && rawConfidence === null) {
    return null;
  }

  const documentClass = asEnum(
    rawClass,
    Object.values(ReceiptDocumentClass),
    rawIsReceipt === false
      ? ReceiptDocumentClass.NON_RECEIPT_IMAGE
      : ReceiptDocumentClass.AMBIGUOUS_DOCUMENT,
  );
  const isFinancialReceipt =
    rawIsReceipt ??
    (documentClass === ReceiptDocumentClass.BANK_TRANSFER_RECEIPT ||
      documentClass === ReceiptDocumentClass.EWALLET_RECEIPT);
  const receiptConfidence = Math.min(1, Math.max(0, rawConfidence ?? 0));
  const semanticSignals = asTrimmedStringList(
    r.semanticSignals ?? r.semantic_signals,
  );

  const rawMissing = r.missingRequiredFields ?? r.missing_required_fields;
  const allowedMissing = new Set<string>(
    Object.values(ReceiptMissingRequiredField),
  );
  const missingRequiredFields: ReceiptMissingRequiredField[] = Array.isArray(
    rawMissing,
  )
    ? rawMissing
        .map((x) => String(x).trim().toUpperCase())
        .filter((x): x is ReceiptMissingRequiredField => allowedMissing.has(x))
    : [];

  const rawAmount = asFiniteNumber(
    r.extractedAmountVnd ?? r.extracted_amount_vnd,
  );
  const extractedAmountVnd =
    rawAmount !== null && rawAmount >= 0 ? Math.round(rawAmount) : null;

  const rawCurrency = asStr(r.currency, 'VND').trim().toUpperCase();
  const currency: 'VND' | 'UNKNOWN' =
    rawCurrency === 'UNKNOWN' ? 'UNKNOWN' : 'VND';

  const rawLast4 = asNullableStr(
    r.receiverAccountLast4 ?? r.receiver_account_last4,
  )?.trim();
  const receiverAccountLast4 =
    rawLast4 && RECEIVER_ACCOUNT_LAST4_RE.test(rawLast4) ? rawLast4 : null;

  const clampStr = (val: string | null, maxLen: number): string | null =>
    val ? val.trim().slice(0, maxLen) : null;

  return {
    isFinancialReceipt,
    documentClass,
    receiptConfidence,
    semanticSignals,
    extractedAmountVnd,
    amountRawText: clampStr(
      asNullableStr(r.amountRawText ?? r.amount_raw_text),
      64,
    ),
    currency,
    extractedOrderCode: clampStr(
      asNullableStr(r.extractedOrderCode ?? r.extracted_order_code),
      64,
    ),
    transactionRef: clampStr(
      asNullableStr(r.transactionRef ?? r.transaction_ref),
      64,
    ),
    bankOrWalletName: clampStr(
      asNullableStr(r.bankOrWalletName ?? r.bank_or_wallet_name),
      64,
    ),
    receiverNameHint: clampStr(
      asNullableStr(r.receiverNameHint ?? r.receiver_name_hint),
      120,
    ),
    receiverAccountLast4,
    transactionTimestampText: clampStr(
      asNullableStr(
        r.transactionTimestampText ?? r.transaction_timestamp_text,
      ),
      64,
    ),
    missingRequiredFields,
  };
}

export function normalizeErpReceiptCrossCheck(
  rawInput: unknown,
): ErpReceiptCrossCheck | null {
  const r = asRecord(rawInput);
  if (!r) return null;

  const rawMatchStatus = asNullableStr(r.matchStatus ?? r.match_status);
  const checkedAt = asNullableStr(r.checkedAt ?? r.checked_at);
  const matchedOrderCode = asNullableStr(
    r.matchedOrderCode ?? r.matched_order_code,
  );
  const reasonCode = asNullableStr(r.reasonCode ?? r.reason_code);
  if (!rawMatchStatus && !checkedAt && !matchedOrderCode && !reasonCode) {
    return null;
  }

  const rawExpected = asFiniteNumber(
    r.expectedOrderTotalVnd ?? r.expected_order_total_vnd,
  );
  const rawExtracted = asFiniteNumber(
    r.extractedAmountVnd ?? r.extracted_amount_vnd,
  );
  const rawDelta = asFiniteNumber(r.amountDeltaVnd ?? r.amount_delta_vnd);
  const orderStatus = asNullableStr(r.orderStatus ?? r.order_status);
  const rawReceiverVerified = r.receiverVerified ?? r.receiver_verified;
  const receiverVerified =
    typeof rawReceiverVerified === 'boolean' ? rawReceiverVerified : null;

  return {
    matchedOrderCode: matchedOrderCode
      ? matchedOrderCode.trim().slice(0, 64)
      : null,
    expectedOrderTotalVnd:
      rawExpected !== null && rawExpected >= 0 ? Math.round(rawExpected) : null,
    extractedAmountVnd:
      rawExtracted !== null && rawExtracted >= 0
        ? Math.round(rawExtracted)
        : null,
    amountDeltaVnd: rawDelta !== null ? Math.round(rawDelta) : null,
    orderStatus: orderStatus ? orderStatus.trim().slice(0, 64) : null,
    receiverVerified,
    matchStatus: asEnum(
      rawMatchStatus,
      Object.values(ErpReceiptCrossCheckMatchStatus),
      ErpReceiptCrossCheckMatchStatus.UNVERIFIED,
    ),
    reasonCode: reasonCode ? reasonCode.trim().slice(0, 96) : null,
    checkedAt: checkedAt ?? new Date().toISOString(),
  };
}

export function normalizeAbuseStrikeSnapshot(
  rawInput: unknown,
): AbuseStrikeSnapshot | null {
  const r = asRecord(rawInput);
  if (!r) return null;

  const rawStrikeCount = asFiniteNumber(r.strikeCount ?? r.strike_count);
  const rawRestriction = asNullableStr(
    r.restrictionLevel ?? r.restriction_level,
  );
  const cooldownUntil = asNullableStr(r.cooldownUntil ?? r.cooldown_until);
  const reasonCode = asNullableStr(r.reasonCode ?? r.reason_code);
  const rawRemaining = asFiniteNumber(
    r.remainingUploadsBeforeCooldown ?? r.remaining_uploads_before_cooldown,
  );
  if (
    rawStrikeCount === null &&
    !rawRestriction &&
    !cooldownUntil &&
    !reasonCode &&
    rawRemaining === null
  ) {
    return null;
  }

  return {
    strikeCount: Math.max(0, Math.round(rawStrikeCount ?? 0)),
    restrictionLevel: asEnum(
      rawRestriction,
      Object.values(AbuseRestrictionLevel),
      AbuseRestrictionLevel.NONE,
    ),
    cooldownUntil,
    reasonCode: reasonCode ? reasonCode.trim().slice(0, 96) : null,
    remainingUploadsBeforeCooldown:
      rawRemaining !== null && rawRemaining >= 0
        ? Math.round(rawRemaining)
        : null,
  };
}

export function normalizeReceiptVerificationSummary(
  rawInput: unknown,
): ReceiptVerificationSummary | null {
  const r = asRecord(rawInput);
  if (!r) return null;

  const rawOutcome = asNullableStr(r.outcome);
  const rawVerdict = asNullableStr(r.latestVerdict ?? r.latest_verdict);
  const rawMatchStatus = asNullableStr(r.matchStatus ?? r.match_status);
  const rawSummaryText = asNullableStr(r.summaryTextVi ?? r.summary_text_vi);
  const rawTurns = asFiniteNumber(
    r.clarificationTurnsUsed ?? r.clarification_turns_used,
  );
  const rawAbuse = asNullableStr(
    r.abuseRestrictionLevel ?? r.abuse_restriction_level,
  );
  const matchedOrderCode = asNullableStr(
    r.matchedOrderCode ?? r.matched_order_code,
  );
  const rawExtracted = asFiniteNumber(
    r.extractedAmountVnd ?? r.extracted_amount_vnd,
  );
  const rawExpected = asFiniteNumber(
    r.expectedOrderTotalVnd ?? r.expected_order_total_vnd,
  );

  if (
    !rawOutcome &&
    !rawVerdict &&
    !rawMatchStatus &&
    !rawSummaryText &&
    rawTurns === null &&
    !rawAbuse &&
    !matchedOrderCode &&
    rawExtracted === null &&
    rawExpected === null
  ) {
    return null;
  }

  const allowedOutcomes = new Set<string>(
    Object.values(ReceiptVerificationOutcome),
  );
  const outcomeStr = rawOutcome ? rawOutcome.trim().toUpperCase() : '';
  const outcome: ReceiptVerificationOutcome | null = allowedOutcomes.has(
    outcomeStr,
  )
    ? (outcomeStr as ReceiptVerificationOutcome)
    : null;

  const allowedVerdicts = new Set<string>(
    Object.values(ReceiptForensicsVerdict),
  );
  const verdictStr = rawVerdict ? rawVerdict.trim().toUpperCase() : '';
  const latestVerdict: ReceiptForensicsVerdict | null = allowedVerdicts.has(
    verdictStr,
  )
    ? (verdictStr as ReceiptForensicsVerdict)
    : null;

  const allowedMatchStatuses = new Set<string>(
    Object.values(ErpReceiptCrossCheckMatchStatus),
  );
  const matchStr = rawMatchStatus ? rawMatchStatus.trim().toUpperCase() : '';
  const matchStatus: ErpReceiptCrossCheckMatchStatus | null =
    allowedMatchStatuses.has(matchStr)
      ? (matchStr as ErpReceiptCrossCheckMatchStatus)
      : null;

  const rawDelta = asFiniteNumber(r.amountDeltaVnd ?? r.amount_delta_vnd);
  const rawMaxTurns = asFiniteNumber(
    r.maxClarificationTurns ?? r.max_clarification_turns,
  );
  const rawLast4 = asNullableStr(
    r.receiverAccountLast4 ?? r.receiver_account_last4,
  )?.trim();
  const receiverAccountLast4 =
    rawLast4 && RECEIVER_ACCOUNT_LAST4_RE.test(rawLast4) ? rawLast4 : null;

  const bankOrWalletName = asNullableStr(
    r.bankOrWalletName ?? r.bank_or_wallet_name,
  );
  const transactionRef = asNullableStr(r.transactionRef ?? r.transaction_ref);
  const customerExplanation = asNullableStr(
    r.customerExplanation ?? r.customer_explanation,
  );

  return {
    outcome,
    latestVerdict,
    matchStatus,
    extractedAmountVnd:
      rawExtracted !== null && rawExtracted >= 0
        ? Math.round(rawExtracted)
        : null,
    expectedOrderTotalVnd:
      rawExpected !== null && rawExpected >= 0 ? Math.round(rawExpected) : null,
    amountDeltaVnd: rawDelta !== null ? Math.round(rawDelta) : null,
    matchedOrderCode: matchedOrderCode
      ? matchedOrderCode.trim().slice(0, 64)
      : null,
    bankOrWalletName: bankOrWalletName
      ? bankOrWalletName.trim().slice(0, 64)
      : null,
    receiverAccountLast4,
    transactionRef: transactionRef ? transactionRef.trim().slice(0, 64) : null,
    clarificationTurnsUsed: Math.max(0, Math.round(rawTurns ?? 0)),
    maxClarificationTurns:
      rawMaxTurns !== null && rawMaxTurns >= 1
        ? Math.round(rawMaxTurns)
        : DEFAULT_MAX_RECEIPT_CLARIFICATION_TURNS,
    abuseRestrictionLevel: asEnum(
      rawAbuse,
      Object.values(AbuseRestrictionLevel),
      AbuseRestrictionLevel.NONE,
    ),
    cooldownUntil: asNullableStr(r.cooldownUntil ?? r.cooldown_until),
    summaryTextVi: rawSummaryText ? rawSummaryText.trim().slice(0, 500) : null,
    customerExplanation: customerExplanation
      ? customerExplanation.trim().slice(0, 500)
      : null,
  };
}

export function normalizeSizeExchangeSessionContext(
  rawInput: unknown,
): SizeExchangeSessionContext | null {
  const r = asRecord(rawInput);
  if (!r) return null;

  const direct = SizeExchangeSessionContextSchema.safeParse(r);
  if (direct.success) {
    return direct.data;
  }

  const rawStatus = asNullableStr(
    r.resolutionStatus ?? r.resolution_status,
  )?.toUpperCase();
  if (
    !rawStatus ||
    !(Object.values(SizeExchangeResolutionStatus) as string[]).includes(
      rawStatus,
    )
  ) {
    return null;
  }

  const rawFit = asNullableStr(
    r.fitDirection ?? r.fit_direction,
  )?.toUpperCase();
  const fitDirection =
    rawFit &&
    (Object.values(SizeExchangeFitDirection) as string[]).includes(rawFit)
      ? (rawFit as SizeExchangeFitDirection)
      : null;

  const targetQtyRaw = asFiniteNumber(
    r.targetAvailableQty ??
      r.target_available_qty ??
      r.availableQty ??
      r.available_qty,
  );
  const remainingDaysRaw = asFiniteNumber(
    r.remainingReturnDays ?? r.remaining_return_days,
  );
  const daysSinceRaw = asFiniteNumber(
    r.daysSinceDelivery ?? r.days_since_delivery,
  );
  const windowDaysRaw = asFiniteNumber(
    r.exchangeWindowDays ?? r.exchange_window_days,
  );

  const candidate = {
    orderCode: asNullableStr(r.orderCode ?? r.order_code),
    productName: asNullableStr(r.productName ?? r.product_name),
    colorName: asNullableStr(r.colorName ?? r.color_name),
    currentSize: asNullableStr(r.currentSize ?? r.current_size),
    targetSize: asNullableStr(r.targetSize ?? r.target_size),
    targetAvailableQty:
      targetQtyRaw !== null ? Math.max(0, Math.round(targetQtyRaw)) : null,
    resolutionStatus: rawStatus as SizeExchangeResolutionStatus,
    rmaCode: asNullableStr(
      r.rmaCode ??
        r.rma_code ??
        r.submittedRmaCode ??
        r.submitted_rma_code ??
        r.existingRmaCode ??
        r.existing_rma_code,
    ),
    rmaStatus: asNullableStr(
      r.rmaStatus ??
        r.rma_status ??
        r.submittedRmaStatus ??
        r.submitted_rma_status ??
        r.existingRmaStatus ??
        r.existing_rma_status,
    ),
    remainingReturnDays:
      remainingDaysRaw !== null ? Math.round(remainingDaysRaw) : null,
    daysSinceDelivery:
      daysSinceRaw !== null ? Math.max(0, Math.round(daysSinceRaw)) : null,
    exchangeWindowDays:
      windowDaysRaw !== null && windowDaysRaw > 0
        ? Math.round(windowDaysRaw)
        : null,
    fitDirection,
    updatedAt: asStr(r.updatedAt ?? r.updated_at, new Date().toISOString()),
  };

  const parsed = SizeExchangeSessionContextSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

export function normalizeHandoverSummaryCard(
  rawInput: unknown,
): ChatHandoverSummaryCard | null {
  const r = asRecord(rawInput);
  if (!r) return null;

  const issueCategory = asStr(r.issueCategory ?? r.issue_category, '').trim();
  const keyFacts = asTrimmedStringList(r.keyFacts ?? r.key_facts);
  const forensicsAlerts = asTrimmedStringList(
    r.forensicsAlerts ?? r.forensics_alerts,
  );
  const policiesRaw = r.suggestedPolicies ?? r.suggested_policies;
  const suggestedPolicies = Array.isArray(policiesRaw)
    ? policiesRaw
        .map(normalizeSuggestedPolicy)
        .filter((x): x is ChatHandoverSuggestedPolicy => Boolean(x))
    : [];
  const draftAgentReply = asStr(
    r.draftAgentReply ?? r.draft_agent_reply,
    '',
  );
  const recommendedResolution = normalizeRecommendedResolution(
    r.recommendedResolution ?? r.recommended_resolution,
  );
  const rawErpStatus = r.erpVerificationStatus ?? r.erp_verification_status;
  const erpVerificationStatus =
    typeof rawErpStatus === 'string' && rawErpStatus.trim().length > 0
      ? asEnum(
          rawErpStatus,
          Object.values(ChatErpVerificationStatus),
          ChatErpVerificationStatus.UNVERIFIED,
        )
      : null;

  const receiptVerificationSummary = normalizeReceiptVerificationSummary(
    r.receiptVerificationSummary ??
      r.receipt_verification_summary ??
      r.receipt_verification_summary_jsonb,
  );
  const verifiedOrderContext = normalizeVerifiedOrderProofContext(
    r.verifiedOrderContext ??
      r.verified_order_context ??
      r.verified_order_context_jsonb,
  );
  const customerOrderProfile = normalizeCustomerOrderProfile(
    r.customerOrderProfile ??
      r.customer_order_profile ??
      r.customer_order_profile_jsonb,
  );
  const legitimacyVerdict =
    normalizeCustomerLegitimacyVerdict(
      r.legitimacyVerdict ?? r.legitimacy_verdict,
    ) ??
    customerOrderProfile?.legitimacyVerdict ??
    null;
  const sizeExchangeContext = normalizeSizeExchangeSessionContext(
    r.sizeExchangeContext ??
      r.size_exchange_context ??
      r.size_exchange_context_jsonb,
  );

  if (
    !issueCategory &&
    keyFacts.length === 0 &&
    forensicsAlerts.length === 0 &&
    suggestedPolicies.length === 0 &&
    !draftAgentReply &&
    !recommendedResolution &&
    !erpVerificationStatus &&
    !receiptVerificationSummary &&
    !verifiedOrderContext &&
    !customerOrderProfile &&
    !legitimacyVerdict &&
    !sizeExchangeContext &&
    !asNullableStr(r.orderCode ?? r.order_code)
  ) {
    return null;
  }

  const riskRaw = String(r.riskLevel ?? r.risk_level ?? 'LOW')
    .trim()
    .toUpperCase();
  const riskLevel: ChatRiskLevel =
    riskRaw === ChatRiskLevel.HIGH
      ? ChatRiskLevel.HIGH
      : riskRaw === ChatRiskLevel.MEDIUM
        ? ChatRiskLevel.MEDIUM
        : ChatRiskLevel.LOW;

  const orderTotalRaw = asFiniteNumber(r.orderTotalVnd ?? r.order_total_vnd);
  const hasPiiFlag =
    typeof r.piiProtected === 'boolean' ||
    typeof r.pii_protected === 'boolean';

  return {
    orderCode: asNullableStr(r.orderCode ?? r.order_code),
    orderStatus: asNullableStr(r.orderStatus ?? r.order_status),
    paymentStatus: asNullableStr(r.paymentStatus ?? r.payment_status),
    issueCategory: issueCategory || 'Hỗ trợ CSKH',
    riskLevel,
    keyFacts,
    forensicsAlerts,
    suggestedPolicies,
    draftAgentReply,
    erpVerificationStatus,
    ...(hasPiiFlag
      ? { piiProtected: Boolean(r.piiProtected ?? r.pii_protected) }
      : {}),
    recommendedResolution,
    orderTotalVnd:
      orderTotalRaw !== null ? Math.max(0, Math.round(orderTotalRaw)) : null,
    receiptVerificationSummary,
    ...(verifiedOrderContext !== null ? { verifiedOrderContext } : {}),
    ...(customerOrderProfile !== null ? { customerOrderProfile } : {}),
    ...(legitimacyVerdict !== null ? { legitimacyVerdict } : {}),
    ...(sizeExchangeContext !== null ? { sizeExchangeContext } : {}),
    generatedAt: asStr(
      r.generatedAt ?? r.generated_at,
      new Date().toISOString(),
    ),
  };
}
