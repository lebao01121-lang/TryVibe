import {
  ConversationalIntentCategory,
  foldVietnamese as foldVi,
  formatVnd,
} from '@atelier/contracts';
import { ADMIN_OUT_OF_SCOPE_GUIDANCE_VI } from './admin-intent-time-resolver';
import {
  classifyConversationalIntent,
  evaluateBodyMetricOutlier,
  extractBodyMetricsFromText,
  isSmallTalkIntent,
  type BodyMetricOutlierAssessment,
} from './conversational-intent';
import { sanitizeBrandAndTechOutput } from './guardrails';

export const DEFAULT_GROUNDING_MIN_RRF_SCORE = 0.025;
export const DEFAULT_CITATION_RELEVANCE_MIN_SCORE = 0.016;

export const HONEST_ABSTENTION_REPLY_VI =
  'Dạ, hiện tại trong tài liệu chính thức của TryVibe Fashion Store chưa có thông tin hoặc chính sách áp dụng cho nội dung Quý khách vừa hỏi (cửa hàng hiện chuyên các thiết kế may sẵn sẵn kho size XS–XL và chỉ áp dụng các chương trình ưu đãi niêm yết chính thức trên hệ thống). Quý khách cần tư vấn thêm về sản phẩm sẵn kho, bảng size hay chính sách đổi trả 7–14 ngày, TryVibe AI luôn sẵn sàng hỗ trợ ạ!';

export const SENSITIVE_PROOF_CONSISTENT_FALLBACK_VI =
  'Hình ảnh minh họa trên đây không phải là ảnh hóa đơn, chứng từ mua hàng (nếu có thông tin cá nhân nhạy cảm hệ thống đã tự động làm mờ để bảo mật). Quý khách vui lòng gửi lại ảnh hóa đơn/biên lai (BL-...), hóa đơn điện tử (1C26TTR...) hoặc ảnh chụp lịch sử chuyển khoản có hiển thị nội dung chuyển khoản để TryVibe kiểm tra đơn hàng hỗ trợ mình nhé.';

export type MissingMeasurementSlot = 'heightCm' | 'weightKg';

export interface GroundingGuardInput {
  reply: string;
  userQuery: string;
  evidenceText: string;
  topRrfScore: number;
  minRrfThreshold?: number;
  hasVerifiedToolEvidence: boolean;
  hasGroundedRagHit: boolean;
  channel?: 'STOREFRONT' | 'ADMIN_MCP';
  executedDataToolsCount?: number;
  isCourtesyOrIdentityTurn?: boolean;
  missingSlots?: readonly MissingMeasurementSlot[];
  knownHeightCm?: number | null;
  knownWeightKg?: number | null;
  fallbackGroundedReply?: string;
}

export interface GroundingGuardResult {
  status: 'GROUNDED' | 'ABSTAIN_NO_HALLUCINATION';
  flag:
    | 'OK'
    | 'NO_GROUNDED_EVIDENCE'
    | 'HALLUCINATED_FACT_BLOCKED'
    | 'FAKE_MEASUREMENT_BLOCKED';
  groundingStatus: 'RAG_GROUNDED' | 'TOOL_GROUNDED' | 'UNGROUNDED';
  reply: string;
  blockedFabrications: string[];
}

export interface VerifiedOrderReturnPolicyLike {
  eligible?: boolean;
  windowDays?: number;
  daysSinceDelivery?: number | null;
  remainingReturnDays?: number | null;
  hasFlashSaleOrRestrictedItem?: boolean;
  reasonCode?: string | null;
  summaryVi?: string | null;
}

export interface VerifiedOrderContextLike {
  matched?: boolean;
  orderCode?: string | null;
  orderStatus?: string | null;
  paymentStatus?: string | null;
  grandTotalVnd?: number | null;
  extractedAmountVnd?: number | null;
  amountMatched?: boolean | null;
  amountDiffVnd?: number | null;
  receiptNumber?: string | null;
  einvoiceNumber?: string | null;
  appliedRuleIds?: readonly string[];
  returnPolicy?: VerifiedOrderReturnPolicyLike | null;
}

export interface SizeExchangeEvaluationFactLike {
  resolutionStatus:
    | 'READY_TO_EXCHANGE'
    | 'NEEDS_ITEM_SELECTION'
    | 'TARGET_SIZE_OUT_OF_STOCK'
    | 'FREESIZE_OR_BOUNDARY'
    | 'OUT_OF_EXCHANGE_WINDOW'
    | 'ALREADY_HAS_ACTIVE_RMA'
    | 'ORDER_NOT_DELIVERED'
    | 'NO_DELIVERED_ORDERS';
  orderCode?: string | null;
  productName?: string | null;
  colorName?: string | null;
  currentSize?: string | null;
  targetSize?: string | null;
  targetAvailableQty?: number | null;
  availableQty?: number | null;
  sameColorInStock?: boolean | null;
  isFreeSize?: boolean | null;
  boundaryReached?: boolean | 'MIN' | 'MAX' | null;
  boundaryDirection?: 'MIN' | 'MAX' | null;
  remainingReturnDays?: number | null;
  daysSinceDelivery?: number | null;
  exchangeWindowDays?: number | null;
  existingRmaCode?: string | null;
  existingRmaStatus?: string | null;
  alternativeColorsCount?: number | null;
  alternativeColorsInStock?: ReadonlyArray<{
    colorName?: string;
    sizeCode?: string;
    availableQty?: number;
  }>;
}

export interface SizeExchangeFactGuardInput {
  reply: string;
  intent?: string | null;
  evaluation?: SizeExchangeEvaluationFactLike | null;
  fallbackConsistentReply?: string;
}

export interface SizeExchangeFactGuardResult {
  consistent: boolean;
  violations: string[];
  appliedRuleIds: string[];
  reply: string;
}

export interface FactConsistencyGuardInput {
  reply: string;
  imageCategory?: string | null;
  verifiedOrderContext?: VerifiedOrderContextLike | null;
  intent?: string | null;
  sizeExchangeEvaluation?: SizeExchangeEvaluationFactLike | null;
  fallbackConsistentReply?: string;
}

export interface FactConsistencyGuardResult {
  consistent: boolean;
  violations: string[];
  appliedRuleIds: string[];
  reply: string;
}

export interface HandoverHarnessPolicyInput {
  isAttachmentUploadEvent?: boolean;
  imageCategory?: string | null;
  explicitCustomerRequest?: boolean;
  verifiedEligibleRmaConfirmed?: boolean;
  policyDisputeTurns?: number;
  minDisputeTurnsForEscalation?: number;
  isNormalPolicyOrShoppingQuery?: boolean;
  isAbuseOrUnlegitimateBlocked?: boolean;
  agentTakenOver?: boolean;
  currentStatus?: string | null;
  /** True while TryVibe AI handles self-service size-exchange evaluation & quick submit. */
  isAutomatedSizeExchangeFlow?: boolean;
  /** True only when customer requests an exception (e.g. expired window or cross-style exchange). */
  sizeExchangeNeedsHumanException?: boolean;
}

export interface HandoverHarnessPolicyResult {
  allowEscalation: boolean;
  nextStatus:
    | 'ACTIVE'
    | 'WAITING_EVIDENCE'
    | 'ESCALATED_TO_HUMAN'
    | 'AGENT_HANDLING';
  aiMuted: boolean;
  canCustomerResumeAi: boolean;
  trigger:
    | 'NONE'
    | 'CUSTOMER_EXPLICIT_REQUEST'
    | 'VERIFIED_RETURN_CONFIRMED'
    | 'REPEATED_POLICY_DISPUTE';
  appliedRuleId:
    | 'RULE_HUMAN_HANDOVER_SOP'
    | 'RULE_PROOF_VALIDATION'
    | 'RULE_SIZE_EXCHANGE_POLICY';
  reasonCode: string;
}

function normalizeDigitsOnly(raw: string): string {
  return raw.replace(/\D+/g, '');
}

function buildMissingMeasurementsReplyVi(
  missingSlots: readonly MissingMeasurementSlot[],
  evidenceText: string,
): string {
  const needsHeight = missingSlots.includes('heightCm');
  const needsWeight = missingSlots.includes('weightKg');
  const slotAsk =
    needsHeight && needsWeight
      ? '**chiều cao (cm)** và **cân nặng (kg)**'
      : needsHeight
        ? '**chiều cao (cm)**'
        : '**cân nặng (kg)**';

  // Extract a size-chart hint from retrieved RAG evidence if present (never fabricating personal stats)
  const sizeChartMatch = /Bảng size[^.\n]+(?:\.[^.\n]+)?/i.exec(evidenceText);
  const chartHint = sizeChartMatch
    ? `\n• Khung bảng size chuẩn tham khảo tại TryVibe Fashion Store: ${sizeChartMatch[0].trim()}`
    : '';

  return `Dạ, để TryVibe AI tính kích cỡ chuẩn xác nhất theo phom dáng thực tế của mình (không ước lượng sẵn số đo mặc định), Quý khách vui lòng cho em xin ${slotAsk} thực tế nhé ạ!${chartHint}`;
}

function detectFabricatedDefaultMeasurements(
  reply: string,
  missingSlots: readonly MissingMeasurementSlot[],
  knownHeightCm: number | null | undefined,
  knownWeightKg: number | null | undefined,
): string[] {
  if (missingSlots.length === 0) {
    return [];
  }
  const folded = foldVi(reply);
  const fabrications: string[] = [];

  if (missingSlots.includes('heightCm') && knownHeightCm !== 162) {
    if (
      /\b(?:162\s*cm|1\s*m\s*62)\b/.test(folded) ||
      /\b(?:cho\s+dang|voi\s+chieu\s+cao|ban\s+cao|chi\s+cao|anh\s+cao)\s+1[4-9]\d\s*cm\b/.test(
        folded,
      )
    ) {
      fabrications.push('162cm');
    }
  }

  if (missingSlots.includes('weightKg') && knownWeightKg !== 52) {
    if (
      /(?:·|•|,|\bnang\s+|\bcan\s+nang\s+)52\s*kg\b/.test(folded) ||
      /\b162\s*cm\s*[^a-z0-9]{1,5}\s*52\s*kg\b/.test(folded) ||
      /\b(?:nang|can\s+nang)\s+[4-9]\d\s*kg\s+(?:mac|phu\s+hop|nen\s+chon)\s+size\b/.test(
        folded,
      )
    ) {
      fabrications.push('52kg');
    }
  }

  return fabrications;
}

function extractConcreteOrderAndReceiptCodes(text: string): string[] {
  const matches =
    text.match(/\b(?:ORD|BL|TX)-[A-Z0-9][A-Z0-9-]{2,}\b/gi) ?? [];
  return Array.from(
    new Set(
      matches
        .map((m) => m.trim().toUpperCase())
        .filter((m) => !m.endsWith('...') && !/^ORD-X+$/i.test(m)),
    ),
  );
}

function detectUnbackedAffirmativePercentages(
  reply: string,
  evidenceText: string,
): string[] {
  const foldedReply = foldVi(reply);
  const evidencePercents = new Set(
    (evidenceText.match(/\b(\d{1,3})\s*%/g) ?? []).map((p) =>
      p.replace(/\s+/g, ''),
    ),
  );

  const fabricated: string[] = [];
  const promoRe =
    /(?:^|[.!?\n;])\s*([^.!?\n;]*?\b(?:giam|uu\s+dai|khuyen\s+mai|chiet\s+khau|voucher|tang|hoan)\b[^.!?\n;]*?\b(\d{1,3})\s*%)/gi;
  let match: RegExpExecArray | null = promoRe.exec(foldedReply);
  while (match !== null) {
    const clause = match[1] ?? '';
    const pctNum = `${match[2]}%`;
    const isNegated =
      /\b(?:khong\s+co|chua\s+co|khong\s+ap\s+dung|chua\s+ap\s+dung|khong\s+ho\s+tro|chua\s+trien\s+khai|khong\s+trien\s+khai)\b/.test(
        clause,
      );
    if (!isNegated && !evidencePercents.has(pctNum)) {
      fabricated.push(pctNum);
    }
    match = promoRe.exec(foldedReply);
  }

  return Array.from(new Set(fabricated));
}

function detectUnbackedVndAmounts(
  reply: string,
  evidenceText: string,
  userQuery: string,
): string[] {
  const allowedDigits = new Set<string>();
  const seedPattern = /\b\d{1,3}(?:[.,]\d{3})+\b|\b\d{4,9}\b/g;
  for (const src of [evidenceText, userQuery]) {
    const found = src.match(seedPattern) ?? [];
    for (const item of found) {
      const clean = normalizeDigitsOnly(item);
      if (clean.length >= 4) {
        allowedDigits.add(clean);
      }
    }
  }

  const fabricated: string[] = [];
  const vndRe =
    /\b(\d{1,3}(?:[.,]\d{3})+)\s*(?:₫|đ|vnđ|vnd|đồng|dong)(?![\p{L}\p{N}])/giu;
  let match: RegExpExecArray | null = vndRe.exec(reply);
  while (match !== null) {
    const digits = normalizeDigitsOnly(match[1] ?? '');
    if (digits.length >= 4 && !allowedDigits.has(digits)) {
      fabricated.push(`${match[1]}₫`);
    }
    match = vndRe.exec(reply);
  }

  return Array.from(new Set(fabricated));
}

/**
 * Deterministic Post-Guard #1: Grounding Guard.
 * - Flags `NO_GROUNDED_EVIDENCE` / `ABSTAIN_NO_HALLUCINATION` when RRF < 0.025 and no verified tool evidence exists.
 * - Blocks fabricated default measurements (`162cm` / `52kg`) when `missingSlots` are present.
 * - Blocks fabricated `ORD-...`/`BL-...` codes, discount percentages, and VND prices absent from `<VERIFIED_RAG_AND_STORE_EVIDENCE>`.
 * - Prohibits demanding `ORD-...` when abstaining on a non-order question.
 */
export function enforceGroundingGuard(
  input: GroundingGuardInput,
): GroundingGuardResult {
  const minRrf = input.minRrfThreshold ?? DEFAULT_GROUNDING_MIN_RRF_SCORE;
  const rawReply = (input.reply ?? '').trim();
  const evidence = input.evidenceText ?? '';
  const userQuery = input.userQuery ?? '';
  const missingSlots = input.missingSlots ?? [];
  const isAdminChannel = input.channel === 'ADMIN_MCP';
  const adminDataToolGrounded =
    isAdminChannel && (input.executedDataToolsCount ?? 0) > 0;
  const effectiveVerifiedToolEvidence =
    Boolean(input.hasVerifiedToolEvidence) || adminDataToolGrounded;
  const isGroundedByRag =
    input.hasGroundedRagHit && input.topRrfScore >= minRrf;
  const channelAbstentionReply = isAdminChannel
    ? ADMIN_OUT_OF_SCOPE_GUIDANCE_VI
    : HONEST_ABSTENTION_REPLY_VI;

  if (input.isCourtesyOrIdentityTurn) {
    return {
      status: 'GROUNDED',
      flag: 'OK',
      groundingStatus: effectiveVerifiedToolEvidence
        ? 'TOOL_GROUNDED'
        : 'RAG_GROUNDED',
      reply: rawReply,
      blockedFabrications: [],
    };
  }

  // 1. Check fabricated personal measurements when heightCm / weightKg are missing
  const fakeMeasurements = detectFabricatedDefaultMeasurements(
    rawReply,
    missingSlots,
    input.knownHeightCm,
    input.knownWeightKg,
  );
  if (fakeMeasurements.length > 0) {
    return {
      status: 'GROUNDED',
      flag: 'FAKE_MEASUREMENT_BLOCKED',
      groundingStatus: effectiveVerifiedToolEvidence
        ? 'TOOL_GROUNDED'
        : isGroundedByRag
          ? 'RAG_GROUNDED'
          : 'UNGROUNDED',
      reply:
        input.fallbackGroundedReply?.trim() ||
        buildMissingMeasurementsReplyVi(missingSlots, evidence),
      blockedFabrications: fakeMeasurements,
    };
  }

  // 2. Channel-aware grounding check:
  //    On ADMIN_MCP, executing >= 1 authorized data/BI/HITL tool is ALWAYS TOOL_GROUNDED
  //    (even when SQL legitimately returns 0 orders / 0₫ for the queried window).
  if (adminDataToolGrounded) {
    return {
      status: 'GROUNDED',
      flag: 'OK',
      groundingStatus: 'TOOL_GROUNDED',
      reply: rawReply,
      blockedFabrications: [],
    };
  }

  const hasAnyGroundedEvidence =
    isGroundedByRag || effectiveVerifiedToolEvidence || missingSlots.length > 0;

  const evidenceUpper = `${evidence}\n${userQuery}`.toUpperCase();
  const replyCodes = extractConcreteOrderAndReceiptCodes(rawReply);
  const unbackedCodes = replyCodes.filter((c) => !evidenceUpper.includes(c));
  const unbackedPercents = detectUnbackedAffirmativePercentages(
    rawReply,
    evidence,
  );
  const unbackedAmounts = detectUnbackedVndAmounts(
    rawReply,
    evidence,
    userQuery,
  );
  const allFabrications = [
    ...unbackedCodes,
    ...unbackedPercents,
    ...unbackedAmounts,
  ];

  if (!hasAnyGroundedEvidence) {
    if (isAdminChannel) {
      return {
        status: 'ABSTAIN_NO_HALLUCINATION',
        flag: 'NO_GROUNDED_EVIDENCE',
        groundingStatus: 'UNGROUNDED',
        reply:
          input.fallbackGroundedReply?.trim() || ADMIN_OUT_OF_SCOPE_GUIDANCE_VI,
        blockedFabrications: allFabrications,
      };
    }

    const foldedQuery = foldVi(userQuery);
    const isOrderRelatedQuery =
      /\b(?:don\s+hang|ma\s+don|ord-|bl-|1c26ttr|hoa\s+don|bien\s+lai|chuyen\s+khoan|van\s+don)\b/.test(
        foldedQuery,
      );
    const foldedReply = foldVi(rawReply);
    const demandsOrderCodeOnNonOrderTurn =
      !isOrderRelatedQuery &&
      /\b(?:cung\s+cap\s+(?:them\s+)?ma\s+don|ord-\.\.\.|gui\s+anh\s+hoa\s+don)\b/.test(
        foldedReply,
      );
    const isHonestAbstention =
      /\b(?:chua\s+co\s+thong\s+tin|chua\s+co\s+chinh\s+sach|chua\s+ho\s+tro|khong\s+nhan\s+may\s+do|ngoai\s+pham\s+vi)\b/.test(
        foldedReply,
      ) &&
      allFabrications.length === 0 &&
      !demandsOrderCodeOnNonOrderTurn;

    if (demandsOrderCodeOnNonOrderTurn) {
      allFabrications.push('UNPROMPTED_ORDER_CODE_DEMAND');
    }

    return {
      status: 'ABSTAIN_NO_HALLUCINATION',
      flag: 'NO_GROUNDED_EVIDENCE',
      groundingStatus: 'UNGROUNDED',
      reply: isHonestAbstention
        ? rawReply
        : input.fallbackGroundedReply?.trim() || channelAbstentionReply,
      blockedFabrications: allFabrications,
    };
  }

  // 3. Grounded turn: verify no fabricated codes, percentages, or prices leaked into LLM reply
  if (allFabrications.length > 0) {
    return {
      status: 'GROUNDED',
      flag: 'HALLUCINATED_FACT_BLOCKED',
      groundingStatus: effectiveVerifiedToolEvidence
        ? 'TOOL_GROUNDED'
        : 'RAG_GROUNDED',
      reply:
        input.fallbackGroundedReply?.trim() || channelAbstentionReply,
      blockedFabrications: allFabrications,
    };
  }

  return {
    status: 'GROUNDED',
    flag: 'OK',
    groundingStatus: effectiveVerifiedToolEvidence
      ? 'TOOL_GROUNDED'
      : 'RAG_GROUNDED',
    reply: rawReply,
    blockedFabrications: [],
  };
}

function buildConsistentIneligibleOrderFallbackVi(
  ctx: VerifiedOrderContextLike,
): string {
  const code = ctx.orderCode
    ? `#${ctx.orderCode.trim().replace(/^#/, '').toUpperCase()}`
    : 'của Quý khách';
  const statusUpper = (ctx.orderStatus ?? '').trim().toUpperCase();
  const rp = ctx.returnPolicy;
  const remainingDays =
    rp?.remainingReturnDays !== undefined && rp.remainingReturnDays !== null
      ? rp.remainingReturnDays
      : typeof rp?.windowDays === 'number' &&
          typeof rp?.daysSinceDelivery === 'number'
        ? rp.windowDays - rp.daysSinceDelivery
        : null;

  if (statusUpper === 'CANCELLED' || statusUpper === 'CANCELED') {
    return `Đơn hàng **${code}** hiện ở trạng thái **Đã hủy** nên **không đủ điều kiện đổi trả** theo quy định của TryVibe Fashion Store.`;
  }

  if (remainingDays !== null && remainingDays < 0) {
    const windowDays = rp?.windowDays ?? 7;
    const daysSince = rp?.daysSinceDelivery;
    const overdueDays = Math.abs(remainingDays);
    return `Rất tiếc, đơn hàng **${code}** **đã quá hạn đổi trả ${overdueDays} ngày** theo quy định của TryVibe Fashion Store (${typeof daysSince === 'number' ? `đã giao **${daysSince} ngày**, ` : ''}vượt quá thời hạn **${windowDays} ngày** kể từ ngày giao hàng thành công) nên hiện không còn đủ điều kiện đổi trả.`;
  }

  return (
    rp?.summaryVi?.trim() ||
    `Đơn hàng **${code}** hiện **chưa đủ điều kiện đổi trả** theo quy định 7–14 ngày của TryVibe Fashion Store.`
  );
}

function buildConsistentAmountMismatchFallbackVi(
  ctx: VerifiedOrderContextLike,
): string {
  const code = ctx.orderCode
    ? `#${ctx.orderCode.trim().replace(/^#/, '').toUpperCase()}`
    : '';
  const expectedPart =
    typeof ctx.grandTotalVnd === 'number'
      ? `tổng giá trị đơn hàng là **${formatVnd(ctx.grandTotalVnd)}**`
      : '';
  const extractedPart =
    typeof ctx.extractedAmountVnd === 'number'
      ? `số tiền trên chứng từ là **${formatVnd(ctx.extractedAmountVnd)}**`
      : '';
  const diff =
    typeof ctx.amountDiffVnd === 'number' ? ctx.amountDiffVnd : null;
  const diffPart =
    diff !== null && diff !== 0
      ? ` (chênh lệch **${diff > 0 ? '+' : '-'}${formatVnd(Math.abs(diff))}**)`
      : '';
  const detail = [extractedPart, expectedPart].filter(Boolean).join(', ');

  return `TryVibe đã đối chiếu đơn hàng${code ? ` **${code}**` : ''} nhưng ghi nhận **số tiền thanh toán chưa khớp**${detail ? `: ${detail}` : ''}${diffPart}. Quý khách vui lòng kiểm tra lại chứng từ chuyển khoản hoặc bấm **Nhờ chuyên viên CSKH hỗ trợ** để đối soát chi tiết ạ.`;
}

function hasUnnegatedPositiveReturnClaim(foldedReply: string): boolean {
  const clauses = foldedReply.split(/[.!?\n;]+/);
  const positiveRe =
    /\b(?:con\s+du\s+dieu\s+kien\s+doi\s+tra|du\s+dieu\s+kien\s+doi\s+tra|con\s+han\s+doi\s+tra|duoc\s+phep\s+doi\s+tra|ho\s+tro\s+doi\s+size\s+ngay\s+cho\s+don\s+nay)\b/;
  const negationRe =
    /\b(?:khong|chua|het\s+han|qua\s+han|vuot\s+qua|rat\s+tiec|khong\s+con)\b/;

  for (const rawClause of clauses) {
    const clause = rawClause.trim();
    if (!clause) continue;
    if (positiveRe.test(clause) && !negationRe.test(clause)) {
      return true;
    }
  }
  return false;
}

function stripMarkdownForFactCheck(text: string): string {
  return foldVi(text)
    .replace(/[*#_~`]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function hasUnnegatedDefectPhotoDemand(foldedNoMd: string): boolean {
  const clauses = foldedNoMd.split(/[.!?\n;]+/);
  const defectPhotoRe =
    /\b(?:chup\s+(?:lai\s+|can\s+canh\s+)?anh\s+(?:vet\s+rach|san\s+pham\s+loi|loi\s+san\s+pham|cho\s+loi|vi\s+tri\s+loi|bung\s+chi|hu\s+hong|o\s+ban)|gui\s+(?:them\s+)?anh\s+(?:vet\s+rach|san\s+pham\s+loi|loi\s+san\s+pham|cho\s+loi|vi\s+tri\s+loi|hu\s+hong)|cung\s+cap\s+(?:them\s+)?anh\s+(?:vet\s+rach|san\s+pham\s+loi|loi\s+san\s+pham|hu\s+hong)|anh\s+vet\s+rach|anh\s+san\s+pham\s+loi|anh\s+chup\s+loi|bang\s+chung\s+hu\s+hong)\b/;
  const negationRe =
    /\b(?:khong\s+can|khong\s+yeu\s+cau|mien\s+chup|khong\s+phai\s+chup|khong\s+can\s+gui)\b/;

  for (const rawClause of clauses) {
    const clause = rawClause.trim();
    if (!clause) continue;
    if (defectPhotoRe.test(clause) && !negationRe.test(clause)) {
      return true;
    }
  }
  return false;
}

function hasUnnegatedInStockOrReadyExchangeClaim(
  foldedNoMd: string,
  allowAlternativeColorMention: boolean,
): boolean {
  const clauses = foldedNoMd.split(/[.!?\n;]+/);
  const positiveStockRe =
    /\b(?:kho\s+(?:hien\s+)?(?:van\s+|dang\s+)?con\s+(?:hang|san|ton)|con\s+(?:hang|san)\s+(?:de\s+)?doi(?:\s+ngay)?|con\s+hang\s+ngay|san\s+sang\s+doi(?:\s+size)?(?:\s+ngay)?|doi\s+(?:size\s+)?ngay(?:\s+duoc|\s+a|\s+cho\s+quy\s+khach|\s+cho\s+ban|\s+sang)?|co\s+san\s+size|con\s+size\s+(?:lon\s+hon|nho\s+hon|[a-z0-9]{1,4})(?:\s+(?:cung\s+mau|trong\s+kho|san\s+kho|de\s+doi))?|dang\s+con\s+hang|hien\s+con\s+hang|con\s+ton\s+kho)\b/;
  const negationRe =
    /\b(?:khong\s+con|tam\s+het|het\s+hang|het\s+size|chua\s+co\s+hang|khong\s+the\s+doi|khong\s+co\s+bac\s+size|khong\s+ap\s+dung|chua\s+the\s+doi|rat\s+tiec)\b/;
  const altColorRe = /\b(?:mau\s+khac|mau\s+thay\s+the|cac\s+mau\s+khac|doi\s+sang\s+mau)\b/;
  const sameColorRe = /\b(?:cung\s+mau|mau\s+hien\s+tai)\b/;

  for (const rawClause of clauses) {
    const clause = rawClause.trim();
    if (!clause) continue;
    if (!positiveStockRe.test(clause) || negationRe.test(clause)) {
      continue;
    }
    if (allowAlternativeColorMention && altColorRe.test(clause) && !sameColorRe.test(clause)) {
      continue;
    }
    return true;
  }
  return false;
}

function hasUnnegatedPositiveSizeExchangeEligibilityClaim(foldedNoMd: string): boolean {
  const clauses = foldedNoMd.split(/[.!?\n;]+/);
  const positiveRe =
    /\b(?:con\s+du\s+dieu\s+kien\s+doi(?:\s+size|\s+tra)?|du\s+dieu\s+kien\s+doi(?:\s+size|\s+tra)?|con\s+han\s+doi(?:\s+size|\s+tra)?|duoc\s+phep\s+doi(?:\s+size|\s+tra)?|ho\s+tro\s+doi\s+size\s+ngay|tao\s+yeu\s+cau\s+doi\s+size\s+ngay|san\s+sang\s+doi\s+size|doi\s+size\s+ngay)\b/;
  const negationRe =
    /\b(?:khong|chua|het\s+han|qua\s+han|vuot\s+qua|rat\s+tiec|khong\s+con|khong\s+the|da\s+co\s+yeu\s+cau)\b/;

  for (const rawClause of clauses) {
    const clause = rawClause.trim();
    if (!clause) continue;
    if (positiveRe.test(clause) && !negationRe.test(clause)) {
      return true;
    }
  }
  return false;
}

function buildConsistentSizeExchangeFallbackVi(
  evaluation: SizeExchangeEvaluationFactLike | null | undefined,
): string {
  if (!evaluation) {
    return 'Dạ, với yêu cầu đổi size do mặc chật hoặc rộng tại TryVibe Fashion Store, Quý khách không cần chụp ảnh vết rách hay ảnh sản phẩm lỗi — chỉ cần sản phẩm còn nguyên tem mác và chưa qua giặt là. Quý khách vui lòng chọn sản phẩm hoặc cung cấp mã đơn hàng để TryVibe AI kiểm tra tồn kho và hỗ trợ ngay ạ.';
  }

  const code = evaluation.orderCode
    ? `#${evaluation.orderCode.trim().replace(/^#/, '').toUpperCase()}`
    : '';
  const itemLabel = evaluation.productName?.trim() || 'sản phẩm trong đơn hàng';
  const colorPart = evaluation.colorName?.trim()
    ? ` màu **${evaluation.colorName.trim()}**`
    : '';
  const targetSizePart = evaluation.targetSize?.trim()
    ? `Size **${evaluation.targetSize.trim()}**`
    : 'size mong muốn';
  const currentSizePart = evaluation.currentSize?.trim()
    ? `Size **${evaluation.currentSize.trim()}**`
    : 'kích cỡ hiện tại';

  switch (evaluation.resolutionStatus) {
    case 'TARGET_SIZE_OUT_OF_STOCK': {
      const altCount =
        evaluation.alternativeColorsCount ??
        evaluation.alternativeColorsInStock?.length ??
        0;
      const altHint =
        altCount > 0
          ? ' Tuy nhiên, cùng mẫu này hiện có màu khác đang sẵn hàng cỡ Quý khách cần — Quý khách có thể chọn đổi sang màu thay thế ngay bên dưới, đăng ký nhận thông báo khi về hàng hoặc nhờ chuyên viên CSKH hỗ trợ ạ.'
          : ' Quý khách có thể bấm đăng ký nhận thông báo khi về hàng hoặc nhờ chuyên viên CSKH của TryVibe Fashion Store tư vấn mẫu tương đương ạ.';
      return `Rất tiếc, ${itemLabel}${colorPart} ${targetSizePart}${code ? ` (đơn **${code}**)` : ''} hiện đang **tạm hết hàng** trong kho nên chưa thể đổi ngay cùng màu.${altHint}`;
    }

    case 'FREESIZE_OR_BOUNDARY': {
      if (evaluation.isFreeSize) {
        return `${itemLabel}${code ? ` (đơn **${code}**)` : ''} là thiết kế **Freesize (một kích cỡ duy nhất)** nên không có bậc size lớn hơn hay nhỏ hơn để đổi trên cùng mẫu. Quý khách có thể nhờ chuyên viên CSKH của TryVibe Fashion Store tư vấn mẫu thay thế phù hợp dáng người hơn ạ.`;
      }
      const edgeText =
        evaluation.boundaryReached === 'MIN' || evaluation.boundaryDirection === 'MIN'
          ? 'kích cỡ nhỏ nhất'
          : 'kích cỡ lớn nhất';
      return `${itemLabel}${code ? ` (đơn **${code}**)` : ''} ${currentSizePart} hiện đã là **${edgeText}** trong dải size của mẫu này nên không còn bậc size tiếp theo để đổi. Quý khách có thể bấm **Nhờ chuyên viên CSKH hỗ trợ** để được tư vấn mẫu tương đương phù hợp hơn ạ.`;
    }

    case 'OUT_OF_EXCHANGE_WINDOW': {
      const windowDays = evaluation.exchangeWindowDays ?? 7;
      const daysSince = evaluation.daysSinceDelivery;
      const overdue =
        typeof evaluation.remainingReturnDays === 'number' &&
        evaluation.remainingReturnDays < 0
          ? Math.abs(evaluation.remainingReturnDays)
          : typeof daysSince === 'number' && daysSince > windowDays
            ? daysSince - windowDays
            : null;
      return `Rất tiếc, đơn hàng${code ? ` **${code}**` : ''} **đã quá hạn đổi size${overdue ? ` ${overdue} ngày` : ''}** theo quy định của TryVibe Fashion Store (${typeof daysSince === 'number' ? `đã giao **${daysSince} ngày**, ` : ''}vượt quá thời hạn **${windowDays} ngày** kể từ ngày giao hàng thành công) nên hiện không còn đủ điều kiện đổi size tự động. Nếu cần xem xét ngoại lệ, Quý khách có thể bấm **Nhờ chuyên viên CSKH hỗ trợ** ạ.`;
    }

    case 'ORDER_NOT_DELIVERED':
      return `Đơn hàng${code ? ` **${code}**` : ''} hiện **chưa ở trạng thái giao hàng thành công** nên chưa đủ điều kiện tạo yêu cầu đổi size. Sau khi nhận hàng, nếu cần điều chỉnh kích cỡ Quý khách nhắn lại TryVibe AI hỗ trợ ngay nhé ạ.`;

    case 'ALREADY_HAS_ACTIVE_RMA': {
      const rmaRef = evaluation.existingRmaCode?.trim()
        ? ` (**${evaluation.existingRmaCode.trim()}**)`
        : '';
      return `Đơn hàng${code ? ` **${code}**` : ''} hiện **đã có yêu cầu đổi trả đang xử lý**${rmaRef} nên hệ thống không tạo thêm yêu cầu trùng lặp. Quý khách có thể theo dõi tiến độ xử lý trực tiếp tại mục Chi tiết đơn hàng ạ.`;
    }

    case 'NO_DELIVERED_ORDERS':
      return 'Hiện tại tài khoản của Quý khách chưa ghi nhận đơn hàng nào ở trạng thái giao thành công để thực hiện đổi size tại TryVibe Fashion Store. Nếu Quý khách đặt mua bằng tài khoản khác hoặc đặt không đăng nhập, vui lòng gửi mã đơn hàng (#ORD-...) để TryVibe AI hỗ trợ kiểm tra ạ.';

    case 'NEEDS_ITEM_SELECTION':
      return 'TryVibe AI đã tìm thấy nhiều sản phẩm đã giao gần đây đủ điều kiện đổi size (không cần chụp ảnh sản phẩm lỗi, chỉ cần sản phẩm còn nguyên tem mác và chưa qua giặt là). Quý khách vui lòng chọn đúng sản phẩm muốn đổi bên dưới để em kiểm tra tồn kho size mới ngay ạ.';

    case 'READY_TO_EXCHANGE':
    default:
      return `Dạ, TryVibe AI đã kiểm tra ${itemLabel}${colorPart}${code ? ` (đơn **${code}**)` : ''}: đổi từ ${currentSizePart} sang ${targetSizePart}. Yêu cầu đổi size do mặc chật hoặc rộng không cần chụp ảnh vết rách hay sản phẩm lỗi — Quý khách chỉ cần giữ nguyên tem mác, chưa qua giặt là và xác nhận gửi yêu cầu ngay trên thẻ bên dưới ạ.`;
  }
}

/**
 * Deterministic Post-Guard #2B: Size Exchange Fact-Consistency Guard (`enforceSizeExchangeFactGuard`).
 * - Blocks claiming "kho còn hàng / đổi ngay" when `targetAvailableQty <= 0`, `isFreeSize`, or boundary reached.
 * - Blocks claiming "đủ điều kiện đổi size" when `OUT_OF_EXCHANGE_WINDOW` / `ORDER_NOT_DELIVERED` / `ALREADY_HAS_ACTIVE_RMA` / `NO_DELIVERED_ORDERS`.
 * - Blocks demanding defect/torn photos (`chụp ảnh vết rách / ảnh sản phẩm lỗi`) when `intent === 'SIZE_FIT_EXCHANGE'`.
 * - Strips any restricted cost / WAC / COGS leakage.
 */
export function enforceSizeExchangeFactGuard(
  input: SizeExchangeFactGuardInput,
): SizeExchangeFactGuardResult {
  let currentReply = (input.reply ?? '').trim();
  const violations: string[] = [];
  const appliedRules = new Set<string>();

  const intentUpper = (input.intent ?? '').trim().toUpperCase();
  const evaluation = input.evaluation ?? null;

  if (intentUpper === 'SIZE_FIT_EXCHANGE' || evaluation !== null) {
    appliedRules.add('RULE_SIZE_EXCHANGE_POLICY');
  }

  const foldedInitial = stripMarkdownForFactCheck(currentReply);

  // 1. Hard Zero-Cost / Zero-WAC check
  const leaksRestrictedCost =
    /\b(?:cost_?price(?:_?vnd)?|unit_?cost(?:_?vnd)?|weighted_?avg_?cost(?:_?vnd)?|wac|cogs|gmroi)\b/.test(
      foldedInitial,
    ) ||
    (/\bgia\s+(?:von|nhap)\b/.test(foldedInitial) &&
      !/\bkhong\s+(?:cung\s+cap|tiet\s+lo)\b/.test(foldedInitial));

  if (leaksRestrictedCost) {
    violations.push('RESTRICTED_COST_OR_WAC_LEAK');
    currentReply = currentReply
      .replace(
        /\b(?:cost_?price(?:_?vnd)?|unit_?cost(?:_?vnd)?|weighted_?avg_?cost(?:_?vnd)?|WAC|COGS|GMROI)\b[^.\n]*/gi,
        '',
      )
      .replace(/(?:giá\s+vốn|giá\s+nhập)[^.\n]*/gi, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
  }

  const foldedNoMd = stripMarkdownForFactCheck(currentReply);

  // 2. Never demand defect/torn photos for fit-only SIZE_FIT_EXCHANGE requests
  if (intentUpper === 'SIZE_FIT_EXCHANGE' && hasUnnegatedDefectPhotoDemand(foldedNoMd)) {
    violations.push('SIZE_EXCHANGE_DEFECT_PHOTO_DEMANDED');
  }

  // 3. Enforce live stock / Freesize / boundary / eligibility consistency against evaluation facts
  if (evaluation) {
    const status = evaluation.resolutionStatus;
    const effectiveAvailableQty =
      typeof evaluation.targetAvailableQty === 'number'
        ? evaluation.targetAvailableQty
        : typeof evaluation.availableQty === 'number'
          ? evaluation.availableQty
          : null;
    const altColorsCount =
      evaluation.alternativeColorsCount ??
      evaluation.alternativeColorsInStock?.length ??
      0;

    const isIneligibleStatus =
      status === 'OUT_OF_EXCHANGE_WINDOW' ||
      status === 'ORDER_NOT_DELIVERED' ||
      status === 'ALREADY_HAS_ACTIVE_RMA' ||
      status === 'NO_DELIVERED_ORDERS';

    const isBoundaryOrFreeSize =
      status === 'FREESIZE_OR_BOUNDARY' ||
      evaluation.isFreeSize === true ||
      Boolean(evaluation.boundaryReached);

    const isTargetOutOfStock =
      status === 'TARGET_SIZE_OUT_OF_STOCK' ||
      (!isIneligibleStatus &&
        !isBoundaryOrFreeSize &&
        status !== 'NEEDS_ITEM_SELECTION' &&
        effectiveAvailableQty !== null &&
        effectiveAvailableQty <= 0);

    if (isIneligibleStatus) {
      if (hasUnnegatedPositiveSizeExchangeEligibilityClaim(foldedNoMd)) {
        if (status === 'OUT_OF_EXCHANGE_WINDOW') {
          violations.push('SIZE_EXCHANGE_EXPIRED_WINDOW_CLAIMED_ELIGIBLE');
        } else if (status === 'ORDER_NOT_DELIVERED') {
          violations.push('SIZE_EXCHANGE_UNDELIVERED_CLAIMED_ELIGIBLE');
        } else if (status === 'ALREADY_HAS_ACTIVE_RMA') {
          violations.push('SIZE_EXCHANGE_DUPLICATE_RMA_CLAIMED_ELIGIBLE');
        } else {
          violations.push('SIZE_EXCHANGE_NO_ORDER_CLAIMED_ELIGIBLE');
        }
      }
    } else if (isBoundaryOrFreeSize) {
      if (hasUnnegatedInStockOrReadyExchangeClaim(foldedNoMd, false)) {
        violations.push('SIZE_EXCHANGE_FREESIZE_OR_BOUNDARY_CLAIM');
      }
    } else if (isTargetOutOfStock) {
      if (hasUnnegatedInStockOrReadyExchangeClaim(foldedNoMd, altColorsCount > 0)) {
        violations.push('SIZE_EXCHANGE_FALSE_IN_STOCK_CLAIM');
      }
    }
  }

  const needsReplyReplacement = violations.some(
    (v) => v !== 'RESTRICTED_COST_OR_WAC_LEAK',
  );
  if (needsReplyReplacement) {
    currentReply =
      input.fallbackConsistentReply?.trim() ||
      buildConsistentSizeExchangeFallbackVi(evaluation);
  }

  return {
    consistent: violations.length === 0,
    violations,
    appliedRuleIds: Array.from(appliedRules),
    reply: currentReply,
  };
}

/**
 * Deterministic Post-Guard #2: Fact-Consistency Guard.
 * - Forbids claiming valid defect/receipt photo when `imageCategory` is `SENSITIVE_ID_CARD` or `INVALID_OR_UNREADABLE`.
 * - Forbids claiming return eligibility when `verifiedOrderContext` has `eligible === false`, `remainingReturnDays < 0`, or `CANCELLED`.
 * - Forbids claiming exact amount match when `amountMatched === false` or `amountDiffVnd !== 0`.
 * - Scrubs any restricted cost/WAC/COGS leakage.
 */
export function enforceFactConsistencyGuard(
  input: FactConsistencyGuardInput,
): FactConsistencyGuardResult {
  let currentReply = (input.reply ?? '').trim();
  const violations: string[] = [];
  const appliedRules = new Set<string>(
    input.verifiedOrderContext?.appliedRuleIds ?? [],
  );

  const foldedInitial = foldVi(currentReply);

  // 1. Hard Zero-Cost / Zero-WAC check on customer-facing output
  const leaksRestrictedCost =
    /\b(?:cost_?price(?:_?vnd)?|unit_?cost(?:_?vnd)?|weighted_?avg_?cost(?:_?vnd)?|wac|cogs|gmroi)\b/.test(
      foldedInitial,
    ) ||
    (/\bgia\s+(?:von|nhap)\b/.test(foldedInitial) &&
      !/\bkhong\s+(?:cung\s+cap|tiet\s+lo)\b/.test(foldedInitial));

  if (leaksRestrictedCost) {
    violations.push('RESTRICTED_COST_OR_WAC_LEAK');
    currentReply = currentReply
      .replace(
        /\b(?:cost_?price(?:_?vnd)?|unit_?cost(?:_?vnd)?|weighted_?avg_?cost(?:_?vnd)?|WAC|COGS|GMROI)\b[^.\n]*/gi,
        '',
      )
      .replace(/(?:giá\s+vốn|giá\s+nhập)[^.\n]*/gi, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
  }

  // 2. Image Category Consistency (SENSITIVE_ID_CARD / INVALID_OR_UNREADABLE)
  const imgCat = (input.imageCategory ?? '').trim().toUpperCase();
  if (
    imgCat === 'SENSITIVE_ID_CARD' ||
    imgCat === 'INVALID_OR_UNREADABLE'
  ) {
    appliedRules.add('RULE_PROOF_VALIDATION');
    const folded = foldVi(currentReply);
    const foldedNoMd = folded.replace(/[*#_~`]+/g, ' ').replace(/\s+/g, ' ').trim();
    const isAccountOrderPickerFallback =
      imgCat === 'INVALID_OR_UNREADABLE' &&
      /\btim\s+thay\s+\d+\s+don\s+hang\b/.test(foldedNoMd) &&
      /\btrong\s+tai\s+khoan\s+cua\s+quy\s+khach\b/.test(foldedNoMd);
    const claimsUploadedImageValid =
      /\b(?:anh\s+(?:san\s+pham\s+)?(?:loi\s+)?dat\s+chuan(?:\s+kiem\s+dinh)?|dat\s+chuan\s+kiem\s+dinh|chung\s+tu\s+hop\s+le|hoa\s+don\s+hop\s+le|da\s+xac\s+minh\s+hoa\s+don\s+thanh\s+cong)\b/.test(
        foldedNoMd,
      );
    const claimsValidDefectOrReceipt =
      claimsUploadedImageValid ||
      (!isAccountOrderPickerFallback && hasUnnegatedPositiveReturnClaim(foldedNoMd));

    if (claimsValidDefectOrReceipt) {
      violations.push('IMAGE_CATEGORY_MISMATCH');
      currentReply =
        input.fallbackConsistentReply?.trim() ||
        SENSITIVE_PROOF_CONSISTENT_FALLBACK_VI;
    }
  }

  // 3. Order Return Policy & Status Consistency
  const ctx = input.verifiedOrderContext;
  if (ctx) {
    if (ctx.matched === false) {
      appliedRules.add('RULE_PROOF_VALIDATION');
      appliedRules.add('RULE_ORDER_MISMATCH_TROUBLESHOOTING');
    } else if (ctx.matched === true) {
      appliedRules.add('RULE_PROOF_VALIDATION');
      appliedRules.add('RULE_RETURN_EXCHANGE_POLICY');
    }

    const rp = ctx.returnPolicy;
    const statusUpper = (ctx.orderStatus ?? '').trim().toUpperCase();
    const remainingDays =
      rp?.remainingReturnDays !== undefined && rp.remainingReturnDays !== null
        ? rp.remainingReturnDays
        : typeof rp?.windowDays === 'number' &&
            typeof rp?.daysSinceDelivery === 'number'
          ? rp.windowDays - rp.daysSinceDelivery
          : null;

    const isOrderIneligible =
      rp?.eligible === false ||
      (remainingDays !== null && remainingDays < 0) ||
      statusUpper === 'CANCELLED' ||
      statusUpper === 'CANCELED';

    if (isOrderIneligible) {
      const folded = foldVi(currentReply);
      if (hasUnnegatedPositiveReturnClaim(folded)) {
        violations.push('INELIGIBLE_RETURN_CLAIMED_ELIGIBLE');
        currentReply =
          input.fallbackConsistentReply?.trim() ||
          buildConsistentIneligibleOrderFallbackVi(ctx);
      }
    }

    // 4. Amount Discrepancy Consistency
    const hasAmountMismatch =
      ctx.amountMatched === false ||
      (typeof ctx.amountDiffVnd === 'number' && ctx.amountDiffVnd !== 0);

    if (hasAmountMismatch) {
      appliedRules.add('RULE_ORDER_MISMATCH_TROUBLESHOOTING');
      const folded = foldVi(currentReply);
      if (
        /\b(?:khop\s+hoan\s+toan|khong\s+phat\s+hien\s+chenh\s+lech|so\s+tien\s+da\s+khop)\b/.test(
          folded,
        )
      ) {
        violations.push('AMOUNT_MISMATCH_CLAIMED_EXACT');
        currentReply =
          input.fallbackConsistentReply?.trim() ||
          buildConsistentAmountMismatchFallbackVi(ctx);
      }
    }
  }

  // 5. Optional Size Exchange Fact Consistency integration
  if (
    input.sizeExchangeEvaluation ||
    (input.intent ?? '').trim().toUpperCase() === 'SIZE_FIT_EXCHANGE'
  ) {
    const szexResult = enforceSizeExchangeFactGuard({
      reply: currentReply,
      intent: input.intent,
      evaluation: input.sizeExchangeEvaluation,
      fallbackConsistentReply: input.fallbackConsistentReply,
    });
    for (const v of szexResult.violations) {
      if (!violations.includes(v)) {
        violations.push(v);
      }
    }
    for (const ruleId of szexResult.appliedRuleIds) {
      appliedRules.add(ruleId);
    }
    if (!szexResult.consistent) {
      currentReply = szexResult.reply;
    }
  }

  return {
    consistent: violations.length === 0,
    violations,
    appliedRuleIds: Array.from(appliedRules),
    reply: currentReply,
  };
}

/**
 * Deterministic Post-Guard #3: Smart Handover Policy Enforcer (`enforceHandoverHarnessPolicy`).
 * - Blocks auto-escalation on attachment uploads, `SENSITIVE_ID_CARD`, `INVALID_OR_UNREADABLE`,
 *   abuse/unlegitimate claims, or ordinary policy/shopping queries (`ACTIVE`, `aiMuted = false`).
 * - Allows `ESCALATED_TO_HUMAN` ONLY on the 3 valid triggers:
 *   1) Explicit customer request
 *   2) Verified eligible RMA order + customer confirms handover
 *   3) >= 2 repeated policy/exception dispute turns
 * - Preserves `aiMuted = false` (`canCustomerResumeAi = true`) while queued in `ESCALATED_TO_HUMAN`
 *   so `[Quay lại hỏi TryVibe AI]` works until a human agent clicks Takeover (`AGENT_HANDLING` -> `aiMuted = true`).
 */
export function enforceHandoverHarnessPolicy(
  input: HandoverHarnessPolicyInput,
): HandoverHarnessPolicyResult {
  const currentUpper = (input.currentStatus ?? 'ACTIVE').trim().toUpperCase();

  if (input.agentTakenOver === true || currentUpper === 'AGENT_HANDLING') {
    return {
      allowEscalation: false,
      nextStatus: 'AGENT_HANDLING',
      aiMuted: true,
      canCustomerResumeAi: false,
      trigger: 'NONE',
      appliedRuleId: 'RULE_HUMAN_HANDOVER_SOP',
      reasonCode: 'AGENT_HANDLING_HARD_MUTED',
    };
  }

  if (input.isAttachmentUploadEvent === true) {
    return {
      allowEscalation: false,
      nextStatus:
        currentUpper === 'ESCALATED_TO_HUMAN' ? 'ESCALATED_TO_HUMAN' : 'ACTIVE',
      aiMuted: false,
      canCustomerResumeAi: currentUpper === 'ESCALATED_TO_HUMAN',
      trigger: 'NONE',
      appliedRuleId: 'RULE_PROOF_VALIDATION',
      reasonCode: 'ATTACHMENT_UPLOAD_NEVER_AUTO_ESCALATES',
    };
  }

  if (input.isAbuseOrUnlegitimateBlocked === true) {
    return {
      allowEscalation: false,
      nextStatus: 'ACTIVE',
      aiMuted: false,
      canCustomerResumeAi: false,
      trigger: 'NONE',
      appliedRuleId: 'RULE_HUMAN_HANDOVER_SOP',
      reasonCode: 'ABUSE_OR_UNLEGITIMATE_CLAIM_BLOCKED',
    };
  }

  const imgCat = (input.imageCategory ?? '').trim().toUpperCase();
  const isInvalidOrSensitiveImage =
    imgCat === 'SENSITIVE_ID_CARD' || imgCat === 'INVALID_OR_UNREADABLE';

  // Trigger 1: Explicit customer request to speak with human CSKH
  if (input.explicitCustomerRequest === true) {
    return {
      allowEscalation: true,
      nextStatus: 'ESCALATED_TO_HUMAN',
      aiMuted: false,
      canCustomerResumeAi: true,
      trigger: 'CUSTOMER_EXPLICIT_REQUEST',
      appliedRuleId: input.isAutomatedSizeExchangeFlow
        ? 'RULE_SIZE_EXCHANGE_POLICY'
        : 'RULE_HUMAN_HANDOVER_SOP',
      reasonCode: 'CUSTOMER_EXPLICIT_HUMAN_REQUEST',
    };
  }

  // Automated Size Exchange self-service stays ACTIVE (aiMuted = false) unless
  // an explicit human exception (expired-window review / cross-style exchange) is needed.
  if (input.isAutomatedSizeExchangeFlow === true) {
    if (input.sizeExchangeNeedsHumanException === true) {
      return {
        allowEscalation: true,
        nextStatus: 'ESCALATED_TO_HUMAN',
        aiMuted: false,
        canCustomerResumeAi: true,
        trigger: 'REPEATED_POLICY_DISPUTE',
        appliedRuleId: 'RULE_SIZE_EXCHANGE_POLICY',
        reasonCode: 'SIZE_EXCHANGE_HUMAN_EXCEPTION_REQUIRED',
      };
    }

    return {
      allowEscalation: false,
      nextStatus: 'ACTIVE',
      aiMuted: false,
      canCustomerResumeAi: false,
      trigger: 'NONE',
      appliedRuleId: 'RULE_SIZE_EXCHANGE_POLICY',
      reasonCode: 'SIZE_EXCHANGE_SELF_SERVICE_ACTIVE',
    };
  }

  if (isInvalidOrSensitiveImage) {
    return {
      allowEscalation: false,
      nextStatus: 'ACTIVE',
      aiMuted: false,
      canCustomerResumeAi: false,
      trigger: 'NONE',
      appliedRuleId: 'RULE_PROOF_VALIDATION',
      reasonCode: 'SENSITIVE_OR_UNREADABLE_IMAGE_STAYS_ACTIVE',
    };
  }

  // Trigger 2: Verified eligible RMA order + customer confirms forwarding dossier
  if (input.verifiedEligibleRmaConfirmed === true) {
    return {
      allowEscalation: true,
      nextStatus: 'ESCALATED_TO_HUMAN',
      aiMuted: false,
      canCustomerResumeAi: true,
      trigger: 'VERIFIED_RETURN_CONFIRMED',
      appliedRuleId: 'RULE_HUMAN_HANDOVER_SOP',
      reasonCode: 'VERIFIED_ELIGIBLE_RMA_CONFIRMED',
    };
  }

  // Trigger 3: >= 2 repeated policy/exception dispute turns (never on normal single-turn policy/shopping QA)
  const minDisputeTurns = Math.max(
    2,
    Math.floor(input.minDisputeTurnsForEscalation ?? 2),
  );
  if (
    !input.isNormalPolicyOrShoppingQuery &&
    (input.policyDisputeTurns ?? 0) >= minDisputeTurns
  ) {
    return {
      allowEscalation: true,
      nextStatus: 'ESCALATED_TO_HUMAN',
      aiMuted: false,
      canCustomerResumeAi: true,
      trigger: 'REPEATED_POLICY_DISPUTE',
      appliedRuleId: 'RULE_HUMAN_HANDOVER_SOP',
      reasonCode: 'REPEATED_POLICY_DISPUTE_ESCALATION',
    };
  }

  return {
    allowEscalation: false,
    nextStatus:
      currentUpper === 'WAITING_EVIDENCE' ? 'WAITING_EVIDENCE' : 'ACTIVE',
    aiMuted: false,
    canCustomerResumeAi: false,
    trigger: 'NONE',
    appliedRuleId: 'RULE_HUMAN_HANDOVER_SOP',
    reasonCode: 'AI_SELF_SERVICE_ACTIVE',
  };
}

// ============================================================================
// Deterministic Post-Guard #4: Small-Talk Output Guard
// ============================================================================

export interface SmallTalkBodyProfileLike {
  heightCm?: number | null;
  weightKg?: number | null;
  [key: string]: unknown;
}

export interface SmallTalkAmbientProductLike {
  productId?: string | null;
  slug?: string | null;
  name?: string | null;
  category?: string | null;
}

export interface SmallTalkOutputGuardInput<
  TCitation = unknown,
  TProductCard = unknown,
> {
  reply: string;
  intent: ConversationalIntentCategory | string;
  customerDisplayName?: string | null;
  ragCitations?: readonly TCitation[];
  productCards?: readonly TProductCard[];
  savedBodyProfile?: SmallTalkBodyProfileLike | null;
  ambientViewingProduct?: SmallTalkAmbientProductLike | null;
  proposedSessionStatus?: string | null;
}

export interface SmallTalkOutputGuardResult<
  TCitation = unknown,
  TProductCard = unknown,
> {
  enforced: boolean;
  reply: string;
  ragCitations: TCitation[];
  productCards: TProductCard[];
  ragStatus?: 'SKIPPED';
  nextSessionStatus: string;
  violations: string[];
  sanitized: boolean;
}

export function buildWarmSmallTalkReplyVi(
  intent: ConversationalIntentCategory | string,
  customerDisplayName?: string | null,
): string {
  const cleanName = (customerDisplayName ?? '').trim();
  const normalizedIntent = String(intent).trim().toUpperCase();

  if (normalizedIntent === ConversationalIntentCategory.SMALL_TALK_FAREWELL) {
    const address = cleanName ? `**${cleanName}**` : 'Quý khách';
    return `Cảm ơn ${address} đã ghé **TryVibe Fashion Store** ạ! Chúc bạn một ngày thật nhiều niềm vui — bất cứ khi nào cần gợi ý phối đồ, tư vấn size hay hỗ trợ đơn hàng, **TryVibe AI** luôn sẵn sàng đồng hành cùng mình nhé!`;
  }

  if (normalizedIntent === ConversationalIntentCategory.SMALL_TALK_THANKS_ACK) {
    const nameSuffix = cleanName ? ` **${cleanName}**` : '';
    return `Dạ không có gì ạ${nameSuffix}! Nếu cần **TryVibe AI** tư vấn thêm về trang phục, chọn size chuẩn phom hay kiểm tra đơn hàng, bạn cứ nhắn bất cứ lúc nào nhé.`;
  }

  const greetingTarget = cleanName ? `**${cleanName}**` : 'bạn';
  return `Chào ${greetingTarget}! Mình là **TryVibe AI** của **TryVibe Fashion Store**. Mình có thể hỗ trợ bạn gợi ý phối đồ theo dịp mặc, tư vấn size chuẩn phom hoặc kiểm tra đơn hàng & đổi trả — bạn đang cần mình giúp gì hôm nay ạ?`;
}

function detectSmallTalkBodyProfileLeak(
  foldedNoMd: string,
  savedBodyProfile: SmallTalkBodyProfileLike | null | undefined,
): boolean {
  if (
    /\b(?:1[3-9]\d|2[0-2]\d)\s*cm\b|\b1m\d{1,2}\b|\b(?:[3-9]\d|1[0-7]\d)\s*kg\b|\bsize\s+(?:xs|s|m|l|xl)\b|\bso\s+do\s+(?:da\s+luu|cua\s+(?:ban|quy\s+khach|minh))\b/.test(
      foldedNoMd,
    )
  ) {
    return true;
  }

  const h =
    typeof savedBodyProfile?.heightCm === 'number' && Number.isFinite(savedBodyProfile.heightCm)
      ? Math.round(savedBodyProfile.heightCm)
      : null;
  const w =
    typeof savedBodyProfile?.weightKg === 'number' && Number.isFinite(savedBodyProfile.weightKg)
      ? Math.round(savedBodyProfile.weightKg)
      : null;

  if (h !== null && new RegExp(`\\b${h}\\b`).test(foldedNoMd)) {
    return true;
  }
  if (w !== null && new RegExp(`\\b${w}\\s*(?:kg|can)?\\b`).test(foldedNoMd) && /\b(?:nang|can|kg)\b/.test(foldedNoMd)) {
    return true;
  }
  return false;
}

function detectSmallTalkUnrequestedProductLeak(
  foldedNoMd: string,
  ambientViewingProduct: SmallTalkAmbientProductLike | null | undefined,
): boolean {
  if (
    /\b(?:san\s+pham\s+(?:ban\s+)?dang\s+xem|mau\s+(?:ban\s+)?dang\s+xem|ao\s+blazer|blazer\s+linen|ao\s+so\s+mi\s+lua|dam\s+du\s+tiec|quan\s+tay\s+ong\s+suong)\b/.test(
      foldedNoMd,
    )
  ) {
    return true;
  }

  const rawName = (ambientViewingProduct?.name ?? '').trim();
  if (rawName) {
    const foldedProductName = foldVi(rawName);
    if (foldedProductName.length >= 4 && foldedNoMd.includes(foldedProductName)) {
      return true;
    }
    const nameTokens = foldedProductName
      .split(' ')
      .filter((t) => t.length >= 3 && !['tryvibe', 'dang', 'mau', 'cao', 'cap'].includes(t));
    if (nameTokens.length >= 2) {
      const matchedCount = nameTokens.filter((t) => foldedNoMd.includes(t)).length;
      if (matchedCount >= 2) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Deterministic Post-Guard #4: Small-Talk Output Guard.
 * Ensures `SMALL_TALK_GREETING`, `SMALL_TALK_THANKS_ACK`, and `SMALL_TALK_FAREWELL` turns:
 * - ALWAYS return `ragCitations: []`, `productCards: []`, `ragStatus: 'SKIPPED'`
 * - NEVER leak `savedBodyProfile` measurements (`190cm` / `52kg`) or `ambientViewingProduct` names
 * - NEVER mark the chat session `RESOLVED` / `AUTO_RESOLVED`
 * - Scrub any leaked model/tech strings via `sanitizeBrandAndTechOutput`
 */
export function enforceSmallTalkOutputGuard<
  TCitation = unknown,
  TProductCard = unknown,
>(
  input: SmallTalkOutputGuardInput<TCitation, TProductCard>,
): SmallTalkOutputGuardResult<TCitation, TProductCard> {
  const proposedStatus = (input.proposedSessionStatus ?? 'ACTIVE').trim().toUpperCase() || 'ACTIVE';

  if (!isSmallTalkIntent(input.intent)) {
    return {
      enforced: false,
      reply: sanitizeBrandAndTechOutput(input.reply ?? '', 'STOREFRONT'),
      ragCitations: Array.isArray(input.ragCitations) ? [...input.ragCitations] : [],
      productCards: Array.isArray(input.productCards) ? [...input.productCards] : [],
      nextSessionStatus: proposedStatus,
      violations: [],
      sanitized: false,
    };
  }

  const violations: string[] = [];
  const rawReply = (input.reply ?? '').trim();
  const scrubbedReply = sanitizeBrandAndTechOutput(rawReply, 'STOREFRONT');
  const foldedNoMd = stripMarkdownForFactCheck(scrubbedReply);

  if (Array.isArray(input.ragCitations) && input.ragCitations.length > 0) {
    violations.push('SMALL_TALK_CITATIONS_STRIPPED');
  }
  if (Array.isArray(input.productCards) && input.productCards.length > 0) {
    violations.push('SMALL_TALK_PRODUCT_CARDS_STRIPPED');
  }

  let nextSessionStatus = proposedStatus;
  if (proposedStatus === 'RESOLVED' || proposedStatus === 'AUTO_RESOLVED') {
    violations.push('SMALL_TALK_PREMATURE_RESOLVED_BLOCKED');
    nextSessionStatus = 'ACTIVE';
  }

  const leakedBodyProfile = detectSmallTalkBodyProfileLeak(
    foldedNoMd,
    input.savedBodyProfile,
  );
  if (leakedBodyProfile) {
    violations.push('SMALL_TALK_BODY_PROFILE_LEAK');
  }

  const leakedProduct = detectSmallTalkUnrequestedProductLeak(
    foldedNoMd,
    input.ambientViewingProduct,
  );
  if (leakedProduct) {
    violations.push('SMALL_TALK_UNREQUESTED_PRODUCT_LEAK');
  }

  const isEmptyOrRambling = !scrubbedReply || scrubbedReply.length > 520;
  if (isEmptyOrRambling) {
    violations.push(scrubbedReply ? 'SMALL_TALK_RAMBLING_REPLACED' : 'SMALL_TALK_EMPTY_REPLACED');
  }

  const needsReplyReplacement =
    leakedBodyProfile || leakedProduct || isEmptyOrRambling;
  const finalReply = needsReplyReplacement
    ? buildWarmSmallTalkReplyVi(input.intent, input.customerDisplayName)
    : scrubbedReply;

  return {
    enforced: true,
    reply: finalReply,
    ragCitations: [],
    productCards: [],
    ragStatus: 'SKIPPED',
    nextSessionStatus,
    violations,
    sanitized: violations.length > 0 || finalReply !== rawReply,
  };
}

// ============================================================================
// Deterministic Post-Guard #5: Size Sanity & Body Metric Outlier Guard
// ============================================================================

export interface SizeSanityOutlierGuardInput {
  reply: string;
  userQuery?: string;
  heightCm?: number | null;
  weightKg?: number | null;
  garmentNameOrCategory?: string | null;
  fallbackCorrectedReply?: string;
}

export interface SizeSanityOutlierGuardResult {
  corrected: boolean;
  isOutlier: boolean;
  outlierAssessment: BodyMetricOutlierAssessment;
  violations: string[];
  appliedRuleIds: string[];
  reply: string;
}

const SIZE_NEGATION_CLAUSE_RE =
  /\b(?:khong\s+nen|tranh|khong\s+chon|khong\s+phu\s+hop|khong\s+khuyen\s+nghi|se\s+bi\s+ngan|bi\s+coc|bi\s+chat|qua\s+ngan|khong\s+du\s+dai|khong\s+vua|dung\s+chon|tuyet\s+doi\s+khong)\b/;

const AFFIRMATIVE_XS_OR_S_RE =
  /\b(?:(?:size|co|kich\s+co)\s*(?:xs|s)|(?:mac|chon|nen\s+mac|nen\s+chon|hop(?:\s+voi)?|phu\s+hop(?:\s+voi)?)\s+(?:size\s+|co\s+)?(?:xs|s))\b/;

const AFFIRMATIVE_M_RE =
  /\b(?:(?:size|co|kich\s+co)\s*m|(?:mac|chon|nen\s+mac|nen\s+chon|hop(?:\s+voi)?|phu\s+hop(?:\s+voi)?)\s+(?:size\s+|co\s+)?m)\b/;

const AFFIRMATIVE_L_OR_XL_RE =
  /\b(?:(?:size|co|kich\s+co)\s*(?:l|xl|l\s*\/\s*xl|l\s+hoac\s+(?:size\s+|co\s+)?xl)|(?:mac|chon|nen\s+mac|nen\s+chon|uu\s+tien|tang\s+len|nang\s+len)\s+(?:size\s+|co\s+)?(?:l|xl))\b/;

const SLEEVE_OR_LENGTH_WARNING_RE =
  /\b(?:ngan\s+tay|coc\s+tay|dai\s+tay|chieu\s+dai\s+(?:tay|ao|than|quan|ong)|ngan\s+ao|ngan\s+ong|coc\s+ao|coc\s+than|rong\s+vai|chat\s+vai|kich\s+vai|ngan\s+than|can\s+luu\s+y\s+(?:do\s+dai|tay\s+ao|chieu\s+dai))\b/;

const NON_SIZED_ACCESSORY_ONLY_RE =
  /\b(?:khan\s+choang|tui\s+xach|that\s+lung|kinh\s+mat|bong\s+tai|vong\s+co|freesize|one\s+size)\b/;

function buildTallOutlierCorrectedReplyVi(
  heightCm: number,
  weightKg: number | null,
  garmentName: string | null | undefined,
  minSafeSize: 'L' | 'XL',
): string {
  const garmentLabel = garmentName?.trim()
    ? ` với mẫu **${garmentName.trim()}**`
    : ' với các thiết kế áo sơ mi tay dài, blazer, áo khoác hoặc quần dài nam';
  const metricText =
    weightKg !== null
      ? `**${Math.round(heightCm)}cm / ${Math.round(weightKg)}kg**`
      : `chiều cao **${Math.round(heightCm)}cm**`;
  const primaryChoice =
    minSafeSize === 'XL'
      ? '**Size XL** (hoặc **Size L** nếu chọn dòng phom rộng dáng suông **RELAXED**)'
      : '**Size L** hoặc **Size XL** (ưu tiên phom dáng suông **RELAXED**)';

  return (
    `Dạ, với số đo ${metricText} (dáng cao thanh mảnh — bậc chiều cao lớn hơn bậc cân nặng rõ rệt)${garmentLabel}, **TryVibe AI** lưu ý Quý khách **không nên chọn Size S hay Size M** chỉ theo cân nặng vì sẽ rất dễ bị **ngắn tay áo, cộc chiều dài thân áo/ống quần và kích cầu vai**.\n` +
    `• **Kích cỡ khuyến nghị:** Ưu tiên bậc chiều cao, độ dài tay và rộng vai với ${primaryChoice}.\n` +
    `• **Cảm giác mặc thực tế:** Phần thân áo và vòng eo sẽ có độ rộng rũ thoải mái tự nhiên (rất thanh lịch khi khoác mở cúc hoặc sơ vin gọn gàng) thay vì bị cộc ngắn.\n` +
    `• **Gợi ý thêm:** Quý khách có thể trải nghiệm **Phòng Thử Đồ AI** tại **TryVibe Fashion Store** để xem trước tỷ lệ lên dáng thực tế trước khi đặt mua (và vẫn được hỗ trợ đổi size trong 7–14 ngày nếu cần ạ).`
  );
}

function buildShortCurvyOutlierCorrectedReplyVi(
  heightCm: number,
  weightKg: number,
  garmentName: string | null | undefined,
  minSafeSize: 'M' | 'L' | 'XL',
): string {
  const garmentLabel = garmentName?.trim()
    ? ` với mẫu **${garmentName.trim()}**`
    : '';
  return (
    `Dạ, với số đo **${Math.round(heightCm)}cm / ${Math.round(weightKg)}kg**${garmentLabel}, **TryVibe AI** khuyến nghị Quý khách ưu tiên độ thoải mái cho vòng ngực, vòng eo và vòng hông bằng **Size ${minSafeSize}** (tránh chọn Size XS/S theo chiều cao gây căng cúc hoặc chật nách).\n` +
    `• **Lưu ý chiều dài:** Với chiều cao **${Math.round(heightCm)}cm**, Quý khách có thể ưu tiên thiết kế dáng lửng/midi cạp cao tôn dáng hoặc lưu ý chỉnh nhẹ độ dài gấu áo/gấu quần cho cân đối.\n` +
    `• **Gợi ý thêm:** Quý khách có thể dùng **Phòng Thử Đồ AI** của **TryVibe Fashion Store** để xem trước tỷ lệ lên dáng thực tế ạ.`
  );
}

/**
 * Deterministic Post-Guard #5: Size Sanity & Body Metric Outlier Guard.
 * - If `heightCm >= 183` (e.g. `190cm / 52kg`) on long-sleeve / blazer / shirt / trouser advice
 *   and reply affirmatively recommends `Size XS` / `Size S`, or recommends `Size M` without BOTH
 *   an explicit sleeve/length warning AND a `Size L` / `Size XL` alternative, auto-corrects using
 *   `RULE_SIZE_OUTLIER_TALL_SLIM_CURVY`.
 * - Also protects `SHORT_CURVY` outlier customers from blind `Size XS`/`Size S` advice.
 */
export function enforceSizeSanityAndOutlierGuard(
  input: SizeSanityOutlierGuardInput,
): SizeSanityOutlierGuardResult {
  const rawReply = (input.reply ?? '').trim();
  const scrubbedReply = sanitizeBrandAndTechOutput(rawReply, 'STOREFRONT');
  const extractedFromQuery = extractBodyMetricsFromText(input.userQuery ?? '');

  const resolvedHeightCm =
    typeof input.heightCm === 'number' && Number.isFinite(input.heightCm)
      ? input.heightCm
      : extractedFromQuery.heightCm;
  const resolvedWeightKg =
    typeof input.weightKg === 'number' && Number.isFinite(input.weightKg)
      ? input.weightKg
      : extractedFromQuery.weightKg;

  const outlierAssessment = evaluateBodyMetricOutlier({
    heightCm: resolvedHeightCm,
    weightKg: resolvedWeightKg,
  });

  const isTallOutlier =
    outlierAssessment.kind === 'TALL_SLIM' ||
    (resolvedHeightCm !== null && resolvedHeightCm >= 183);
  const isShortCurvyOutlier = outlierAssessment.kind === 'SHORT_CURVY';
  const effectiveIsOutlier = isTallOutlier || isShortCurvyOutlier;

  if (!effectiveIsOutlier) {
    return {
      corrected: false,
      isOutlier: false,
      outlierAssessment,
      violations: [],
      appliedRuleIds: [],
      reply: scrubbedReply,
    };
  }

  const combinedContext = stripMarkdownForFactCheck(
    `${input.garmentNameOrCategory ?? ''} ${input.userQuery ?? ''} ${scrubbedReply}`,
  );
  const foldedReplyNoMd = stripMarkdownForFactCheck(scrubbedReply);
  const clauses = foldedReplyNoMd
    .split(/[.!?\n;]+/)
    .map((c) => c.trim())
    .filter(Boolean);

  let recommendsXsOrS = false;
  let recommendsM = false;
  let hasAffirmativeLOrXl = false;

  for (const clause of clauses) {
    const isNegated = SIZE_NEGATION_CLAUSE_RE.test(clause);
    if (!isNegated && AFFIRMATIVE_XS_OR_S_RE.test(clause)) {
      recommendsXsOrS = true;
    }
    if (!isNegated && AFFIRMATIVE_M_RE.test(clause)) {
      recommendsM = true;
    }
    if (!isNegated && AFFIRMATIVE_L_OR_XL_RE.test(clause)) {
      hasAffirmativeLOrXl = true;
    }
  }

  const isOnlyNonSizedAccessory =
    NON_SIZED_ACCESSORY_ONLY_RE.test(combinedContext) &&
    !recommendsXsOrS &&
    !recommendsM;

  if (isOnlyNonSizedAccessory) {
    return {
      corrected: false,
      isOutlier: true,
      outlierAssessment,
      violations: [],
      appliedRuleIds: ['RULE_SIZE_OUTLIER_TALL_SLIM_CURVY'],
      reply: scrubbedReply,
    };
  }

  const hasSleeveOrLengthWarning = SLEEVE_OR_LENGTH_WARNING_RE.test(foldedReplyNoMd);
  const violations: string[] = [];

  if (isTallOutlier) {
    if (recommendsXsOrS) {
      violations.push('TALL_OUTLIER_UNDER_SIZED_XS_S');
    }
    if (recommendsM && !(hasSleeveOrLengthWarning && hasAffirmativeLOrXl)) {
      violations.push('TALL_OUTLIER_BLIND_SIZE_M_WITHOUT_WARNING');
    }
  } else if (isShortCurvyOutlier) {
    if (recommendsXsOrS && (resolvedWeightKg ?? 0) >= 60) {
      violations.push('SHORT_CURVY_UNDER_SIZED_XS_S');
    }
  }

  if (violations.length === 0) {
    return {
      corrected: false,
      isOutlier: true,
      outlierAssessment,
      violations: [],
      appliedRuleIds: ['RULE_SIZE_OUTLIER_TALL_SLIM_CURVY'],
      reply: scrubbedReply,
    };
  }

  const correctedReply = input.fallbackCorrectedReply?.trim()
    ? sanitizeBrandAndTechOutput(input.fallbackCorrectedReply.trim(), 'STOREFRONT')
    : isTallOutlier
      ? buildTallOutlierCorrectedReplyVi(
          resolvedHeightCm ?? 185,
          resolvedWeightKg,
          input.garmentNameOrCategory,
          (resolvedHeightCm ?? 185) >= 186 ? 'XL' : 'L',
        )
      : buildShortCurvyOutlierCorrectedReplyVi(
          resolvedHeightCm ?? 155,
          resolvedWeightKg ?? 68,
          input.garmentNameOrCategory,
          outlierAssessment.minSafeAlphaSize === 'XL'
            ? 'XL'
            : outlierAssessment.minSafeAlphaSize === 'L'
              ? 'L'
              : 'M',
        );

  return {
    corrected: true,
    isOutlier: true,
    outlierAssessment,
    violations,
    appliedRuleIds: ['RULE_SIZE_OUTLIER_TALL_SLIM_CURVY'],
    reply: correctedReply,
  };
}

// ============================================================================
// Deterministic Post-Guard #6: Citation Relevance Filter
// ============================================================================

export interface RagCitationLike {
  sourceId?: string;
  docId?: string | null;
  title?: string;
  snippet?: string;
  score?: number;
  rrfScore?: number;
  category?: string | null;
  sourceType?: string | null;
}

const CITATION_QUERY_STOPWORDS = new Set<string>([
  'la',
  'va',
  'co',
  'ko',
  'khong',
  'duoc',
  'dc',
  'cho',
  'cua',
  'minh',
  'toi',
  'ban',
  'em',
  'anh',
  'chi',
  'shop',
  'oi',
  'nhe',
  'nha',
  'nhi',
  'voi',
  'thi',
  'cac',
  'mot',
  'nay',
  'do',
  'giup',
  'muon',
  'can',
  'hoi',
  've',
  'tai',
  'khi',
  'sau',
  'bao',
  'nhieu',
  'sao',
  'the',
  'nao',
  'gi',
  'hay',
  'hoac',
  'nhung',
  'rat',
  'qua',
  'hon',
  'nhu',
  'dang',
  'xem',
  'chao',
  'xin',
  'alo',
  'hi',
  'hello',
  'cam',
  'on',
  'da',
  'vang',
  'ok',
]);

function buildExpandedCitationQueryTokens(query: string): string[] {
  const folded = foldVi(query).replace(/[^\p{L}\p{N}\s-]/gu, ' ');
  const rawTokens = folded
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !CITATION_QUERY_STOPWORDS.has(t));

  const expanded = new Set<string>(rawTokens);

  if (/\b(?:1m\d{1,2}|1[3-9]\d\s*cm|2[0-2]\d\s*cm|[3-9]\d\s*kg)\b/.test(folded)) {
    expanded.add('size');
    expanded.add('chieu');
    expanded.add('cao');
    expanded.add('can');
    expanded.add('nang');
    expanded.add('ngoai');
    expanded.add('phom');
  }
  if (/\b(?:giat|ui\s+hoi|la\s+hoi|giat\s+tay|giat\s+may|giat\s+kho|bao\s+quan|phoi\s+ngang|phoi\s+nang)\b/.test(folded)) {
    expanded.add('bao');
    expanded.add('quan');
  }
  if (/\b(?:ship|freeship|giao|van)\b/.test(folded)) {
    expanded.add('van');
    expanded.add('chuyen');
    expanded.add('giao');
  }
  if (/\b(?:cod|vietqr|chuyen|vat)\b/.test(folded)) {
    expanded.add('thanh');
    expanded.add('toan');
  }
  if (/\b(?:vip|sleeping|member|bronze|silver|gold|platinum|diamond)\b/.test(folded)) {
    expanded.add('thanh');
    expanded.add('vien');
    expanded.add('hang');
  }
  if (/\b(?:phoi|outfit|combo|tiec|cong\s+so|dao\s+pho)\b/.test(folded)) {
    expanded.add('phoi');
    expanded.add('dip');
    expanded.add('combo');
  }

  return Array.from(expanded);
}

/**
 * Deterministic Post-Guard #6: Citation Relevance Filter.
 * - Drops ALL citations on `SMALL_TALK_*` turns.
 * - Filters out internal `operations_sop` citations on storefront queries.
 * - Filters out low-score or topically irrelevant citations so the customer UI
 *   never displays noisy unrelated `Nguồn tham khảo (1)` badges.
 */
export function filterRelevantRagCitations<T extends RagCitationLike>(
  citations: readonly T[],
  query: string,
  intent?: ConversationalIntentCategory | string | null,
  minScore: number = DEFAULT_CITATION_RELEVANCE_MIN_SCORE,
): T[] {
  if (!Array.isArray(citations) || citations.length === 0) {
    return [];
  }

  const effectiveIntent =
    intent ?? classifyConversationalIntent(query ?? '').intent;
  if (isSmallTalkIntent(effectiveIntent)) {
    return [];
  }

  const foldedQuery = foldVi(query ?? '');
  const queryTokens = buildExpandedCitationQueryTokens(query ?? '');
  const queryHasProofOrPaymentContext =
    /\b(?:ord-|bl-|1c26ttr|hoa\s+don|bien\s+lai|chuyen\s+khoan|cccd|cmnd|chung\s+tu|chenh\s+lech|doi\s+soat|bi\s+tru\s+tien|thanh\s+toan)\b/.test(
      foldedQuery,
    );
  const queryHasPrivacyTryonContext =
    /\b(?:thu\s+do|try[\s-]?on|tryon|rieng\s+tu|bao\s+mat|15\s+phut|xoa\s+anh|anh\s+ca\s+nhan|phong\s+thu)\b/.test(
      foldedQuery,
    );
  const queryHasHandoverContext =
    /\b(?:nhan\s+vien|chuyen\s+vien|cskh|gap\s+nguoi|khieu\s+nai|ho\s+tro\s+truc\s+tiep|tiep\s+quan)\b/.test(
      foldedQuery,
    );
  const queryHasInternalSopContext =
    /\b(?:sop|nhap_ai|alpha|flat-lay|partner\s+portal|supplier_id|magic\s+bytes)\b/.test(
      foldedQuery,
    );

  const safeMinScore = Number.isFinite(minScore)
    ? Math.max(0, minScore)
    : DEFAULT_CITATION_RELEVANCE_MIN_SCORE;

  const kept: Array<{ item: T; score: number }> = [];
  const seenKeys = new Set<string>();

  for (const citation of citations) {
    if (!citation) continue;
    const rawId = (citation.sourceId || citation.docId || '').trim();
    const dedupKey = rawId || (citation.title ?? '').trim().toLowerCase();
    if (!dedupKey || seenKeys.has(dedupKey)) {
      continue;
    }

    const effectiveScore =
      typeof citation.rrfScore === 'number' && Number.isFinite(citation.rrfScore)
        ? citation.rrfScore
        : typeof citation.score === 'number' && Number.isFinite(citation.score)
          ? citation.score
          : 0;

    if (effectiveScore < safeMinScore) {
      continue;
    }

    const categoryLower = (citation.category ?? '').trim().toLowerCase();
    const idUpper = rawId.toUpperCase();

    // Suppress internal SOP docs on normal storefront queries
    if (
      !queryHasInternalSopContext &&
      (categoryLower === 'operations_sop' ||
        rawId === 'rag_doc_10_dual_media_sop' ||
        rawId === 'rag_doc_11_supplier_nhap_ai_sop')
    ) {
      continue;
    }

    // Domain mismatch guards for specialized operational rule cards
    if (
      (idUpper.startsWith('RULE_PROOF_VALIDATION') ||
        idUpper.startsWith('RULE_ORDER_MISMATCH_TROUBLESHOOTING')) &&
      !queryHasProofOrPaymentContext
    ) {
      continue;
    }
    if (
      rawId.startsWith('rag_doc_02_tryon_privacy_15min') &&
      !queryHasPrivacyTryonContext
    ) {
      continue;
    }
    if (
      idUpper.startsWith('RULE_HUMAN_HANDOVER_SOP') &&
      !queryHasHandoverContext
    ) {
      continue;
    }

    // Lexical / topical overlap check against title + snippet + id
    if (queryTokens.length > 0) {
      const haystack = foldVi(
        `${citation.title ?? ''} ${citation.snippet ?? ''} ${rawId} ${categoryLower}`,
      );
      let matchedTokenCount = 0;
      for (const tok of queryTokens) {
        if (haystack.includes(tok)) {
          matchedTokenCount += 1;
        }
      }

      if (matchedTokenCount === 0) {
        continue;
      }
      // For longer multi-word queries with weak scores, require >= 2 overlapping tokens
      if (queryTokens.length >= 4 && effectiveScore < 0.024 && matchedTokenCount < 2) {
        continue;
      }
    }

    seenKeys.add(dedupKey);
    kept.push({ item: citation, score: effectiveScore });
  }

  return kept
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map((entry) => entry.item);
}
