import {
  foldVietnamese,
  FrustrationLevel,
  type FrustrationTrajectory,
  type FrustrationTrajectoryPoint,
} from '@atelier/contracts';

// ============================================================================
// Stage U2 (CHK-11 / UPG-04): Vietnamese Turn-by-Turn Frustration Velocity
// Engine (`< 3 ms` CPU, `0 MB VRAM`) & Margin-Guarded (`>= 15%`) Goodwill
// De-escalation Voucher Recommender (100% Layer-5 Cost-Redaction Safe)
// ============================================================================

export const MIN_PROTECTED_GROSS_MARGIN_PCT = 15 as const;
export const CONSERVATIVE_FALLBACK_VOUCHER_CAP_VND = 50_000 as const;
export const APOLOGY_VOUCHER_CODE_PREFIX = 'TV-CARE' as const;
export const VIP_CUSTOMER_LTV_THRESHOLD_VND = 5_000_000 as const;

export const FRUSTRATION_RISING_MIN_SCORE = 35 as const;
export const FRUSTRATION_HIGH_ESCALATION_MIN_SCORE = 65 as const;

export type GoodwillDeescalationStrategy =
  | 'NONE'
  | 'APOLOGY_DISCOUNT_VOUCHER'
  | 'FREE_PRIORITY_EXCHANGE_SHIP';

export interface GoodwillDeescalationVoucherInput {
  frustrationLevel: FrustrationLevel;
  orderSubtotalVnd?: number | null;
  estimatedCogsVnd?: number | null;
  currentGrossMarginPct?: number | null;
  customerLtvVnd?: number | null;
  isVipOrRepeat?: boolean;
}

/**
 * Strictly omits ALL Layer-5 cost, WAC, COGS, supplier, and exact gross-margin fields.
 */
export interface GoodwillDeescalationVoucherRecommendation {
  eligible: boolean;
  strategy: GoodwillDeescalationStrategy;
  discountPct: number;
  maxDiscountVnd: number;
  estimatedVoucherValueVnd: number;
  voucherCodePrefix: typeof APOLOGY_VOUCHER_CODE_PREFIX | null;
  marginGuardPassed: boolean;
  priceDiscountBlockedByMarginGuard: boolean;
  minProtectedMarginPct: number;
  hitlApprovalRequired: true;
  staffActionLabelVi: string;
  customerOfferDraftVi: string | null;
}

export interface EvaluateFrustrationTrajectoryInput {
  currentMessage: string;
  priorUserMessages?: readonly string[];
  priorFrustrationScore?: number;
  consecutiveUnresolvedTurns?: number;
  priorTurnHistory?: readonly FrustrationTrajectoryPoint[];
  voucherContext?: Omit<GoodwillDeescalationVoucherInput, 'frustrationLevel'>;
  now?: Date;
}

/**
 * Conforms 100% to `FrustrationTrajectorySchema` from `@atelier/contracts`
 * while also exposing `score` (`=== currentScore`) for ergonomic caller access.
 */
export interface FrustrationTrajectoryEvaluation extends FrustrationTrajectory {
  score: number;
}

interface FrustrationSignalRule {
  signalId: string;
  weight: number;
  category: 'SEVERE' | 'ANGER';
  subjectToPoliteHypotheticalDampener?: boolean;
  pattern: RegExp;
}

// Strip uppercase order/SKU codes before computing ALL-CAPS shouting ratio
const ORDER_OR_SKU_CODE_RE =
  /\b(?:ORD|SHP|TTS|ZLO|FBM|RMA|INV|TX|BL|AT|SKU)-[A-Z0-9-]{2,}\b/g;

function foldVietnameseForSentiment(raw: string): string {
  return foldVietnamese(raw)
    .replace(/\b1\s*\*/g, '1 sao ')
    .replace(/[^a-z0-9\s*]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Detects polite policy/procedure inquiries ("cho mình hỏi quy trình hoàn tiền như thế nào ạ?")
const POLITE_POLICY_INQUIRY_RE =
  /\b(?:cho\s+(?:minh|toi|em|chi|anh)\s+hoi|minh\s+muon\s+hoi|em\s+muon\s+hoi|shop\s+cho\s+(?:minh|em|toi)\s+hoi|hoi\s+(?:chut|xiu|tham|ve\s+chinh\s+sach|ve\s+quy\s+trinh)|quy\s+trinh|chinh\s+sach|thu\s+tuc|dieu\s+kien)\b/i;

const POLITE_QUESTION_CLOSING_RE =
  /\b(?:nhu\s+the\s+nao(?:\s+a|\s+shop|\s+vay)?|ra\s+sao(?:\s+a|\s+vay)?|the\s+nao\s+a|duoc\s+(?:khong|ko|k)\s+(?:a|shop|nhi)|bao\s+lau\s+(?:thi\s+)?(?:duoc|nhan\s+duoc)(?:\s+a|\s+vay)?|vui\s+long\s+huong\s+dan|cam\s+on\s+shop)\b/i;

const HYPOTHETICAL_CONDITION_RE =
  /\b(?:neu\s+(?:nhu\s+|ma\s+|shop\s+|hang\s+|ao\s+|vay\s+|don\s+)?|gia\s+su\s+|truong\s+hop\s+)\b/i;

const PURE_GRATITUDE_OR_RESOLUTION_RE =
  /^(?:da\s+|vang\s+|ok(?:e|i|ay)?\s+)*(?:cam\s+on|thank(?:s|\s+you)?|tks|minh\s+nhan\s+duoc\s+roi|da\s+nhan\s+duoc|da\s+giai\s+quyet|on\s+roi|duoc\s+roi)(?:\s+(?:shop|ban|em|ad|admin|nhieu|rat\s+nhieu|lam|a|nhe|nha))*$/i;

const FRUSTRATION_SIGNAL_RULES: readonly FrustrationSignalRule[] = [
  // --- Category A: Severe Escalation / Threat Markers ---
  {
    signalId: 'SEVERE_FRAUD_ACCUSATION',
    weight: 48,
    category: 'SEVERE',
    pattern:
      /\b(?:lua\s+dao|lua\s+khach|lua\s+gat|treo\s+dau\s+de|ban\s+hang\s+(?:gia|nhai|deu)|hang\s+lua\s+dao|an\s+chan\s+tien|chiem\s+doat|quyt\s+tien)\b/i,
  },
  {
    signalId: 'SEVERE_PLATFORM_REPORT_THREAT',
    weight: 36,
    category: 'SEVERE',
    pattern:
      /\b(?:bao\s+cao\s+(?:san|shop|tiktok|shopee|zalo|facebook|meta|len)|khieu\s+nai\s+(?:san|len\s+san|shop|shopee|tiktok)|(?:toi|minh|em)\s+(?:se\s+)?bao\s+cao|khong\s+.*\bbao\s+cao\b|report\s+(?:shop|san|acc|page)|bam\s+report|to\s+cao\s+shop)\b/i,
  },
  {
    signalId: 'SEVERE_ONE_STAR_REVIEW_THREAT',
    weight: 35,
    category: 'SEVERE',
    pattern:
      /\b(?:1\s+sao|mot\s+sao|danh\s+gia\s+1(?:\s+sao)?|cho\s+1\s+sao|vote\s+1\s+sao|rate\s+1\s+sao|review\s+(?:1\s+sao|xau|te))\b/i,
  },
  {
    signalId: 'SEVERE_PUBLIC_EXPOSURE_OR_AUTHORITY',
    weight: 42,
    category: 'SEVERE',
    pattern:
      /\b(?:boc\s+phot|dang\s+phot|phot\s+shop|dua\s+len\s+(?:mang|group|hoi|cong\s+dong|tiktok|fb)|cong\s+an|quan\s+ly\s+thi\s+truong|bao\s+ve\s+nguoi\s+tieu\s+dung|kien\s+shop)\b/i,
  },
  {
    signalId: 'SEVERE_HOSTILE_SERVICE_CONDEMNATION',
    weight: 34,
    category: 'SEVERE',
    pattern:
      /\b(?:te\s+hai|vo\s+trach\s+nhiem|lam\s+an\s+(?:bat\s+nhao|bo\s+lao|chan\s+doi|vo\s+van|mat\s+day)|coi\s+thuong\s+khach|thai\s+do\s+(?:loi\s+lom|te\s+hai|khinh\s+khach))\b/i,
  },

  // --- Category B: High Urgency / Anger / Delay / Defect Markers ---
  {
    signalId: 'URGENT_REFUND_OR_CANCEL_DEMAND',
    weight: 26,
    category: 'ANGER',
    pattern:
      /\b(?:hoan\s+tien\s+ngay|hoan\s+ngay\s+tien|tra\s+tien\s+lai|tra\s+lai\s+tien|tra\s+tien\s+day|tra\s+tien\s+cho\s+(?:toi|minh|em)|den\s+tien\s+ngay|huy\s+don\s+ngay|huy\s+ngay\s+(?:don|cho\s+toi|cho\s+minh)|yeu\s+cau\s+hoan\s+tien\s+ngay)\b/i,
  },
  {
    signalId: 'ANGER_DELIVERY_DELAY',
    weight: 22,
    category: 'ANGER',
    subjectToPoliteHypotheticalDampener: true,
    pattern:
      /\b(?:qua\s+cham|giao\s+(?:hang\s+)?cham\s+qua|doi\s+qua\s+lau|cho\s+qua\s+lau|doi\s+moi\s+co|giao\s+tre|tre\s+hen|qua\s+han\s+giao|sao\s+chua\s+giao|mai\s+(?:chua|khong|ko)\s+giao|ngam\s+don|(?:[3-9]|\d{2,})\s*(?:ngay|hom)\s+roi\s+(?:ma\s+)?(?:van\s+)?(?:chua|khong|ko)\s+(?:giao|nhan\s+duoc|thay))\b/i,
  },
  {
    signalId: 'ANGER_EMOTIONAL_FRUSTRATION',
    weight: 24,
    category: 'ANGER',
    pattern:
      /\b(?:buc\s+minh|buc\s+ca\s+minh|buc\s+qua|uc\s+che|dien\s+tiet|phat\s+dien|nong\s+mau|qua\s+that\s+vong|that\s+vong\s+(?:qua|ve\s+shop|tran\s+tre)|het\s+kien\s+nhan|mat\s+kien\s+nhan)\b/i,
  },
  {
    signalId: 'ANGER_UNRESPONSIVE_OR_POOR_WORK',
    weight: 25,
    category: 'ANGER',
    pattern:
      /\b(?:lam\s+an\s+kieu\s+gi|ban\s+hang\s+kieu\s+gi|phuc\s+vu\s+kieu\s+gi|tu\s+van\s+kieu\s+gi|lam\s+an\s+the\s+(?:nay|a)|khong\s+ai\s+(?:tra\s+loi|phan\s+hoi|giai\s+quyet)|nhan\s+(?:tin\s+)?(?:mai\s+)?(?:khong|ko)\s+(?:them\s+)?(?:rep|tra\s+loi)|bo\s+khach|xem\s+(?:ma\s+)?(?:khong|ko)\s+rep)\b/i,
  },
  {
    signalId: 'ANGER_DEFECT_OR_MONEY_LOSS_COMPLAINT',
    weight: 20,
    category: 'ANGER',
    subjectToPoliteHypotheticalDampener: true,
    pattern:
      /\b(?:mat\s+tien(?:\s+oan)?|tru\s+tien\s+roi\s+ma\s+(?:chua|khong|ko)|hang\s+rach|bi\s+rach\s+(?:toac|nat|mot\s+lo)|giao\s+sai(?:\s+mau|\s+size|\s+hang|\s+sp)?|giao\s+nham(?:\s+mau|\s+size|\s+hang)?|hang\s+loi\s+(?:nang|tum\s+lum))\b/i,
  },
];

const PRIOR_TURN_COMPLAINT_CUE_RE =
  /\b(?:lua\s+dao|bao\s+cao|1\s+sao|boc\s+phot|hoan\s+tien\s+ngay|tra\s+tien\s+lai|huy\s+don|qua\s+cham|doi\s+qua\s+lau|giao\s+tre|sao\s+chua\s+giao|van\s+chua\s+(?:giao|thay|nhan\s+duoc|ai\s+phan\s+hoi|xu\s+ly)|buc\s+minh|uc\s+che|lam\s+an\s+kieu\s+gi|mat\s+tien|hang\s+rach|giao\s+sai|giao\s+nham|lau\s+qua|cham\s+qua|chua\s+thay\s+phan\s+hoi)\b/i;

function computeAllCapsLetterRatio(rawMessage: string): {
  letterCount: number;
  upperRatio: number;
} {
  const withoutCodes = rawMessage.replace(ORDER_OR_SKU_CODE_RE, ' ');
  const letters = withoutCodes.match(/\p{L}/gu);
  if (!letters || letters.length === 0) {
    return { letterCount: 0, upperRatio: 0 };
  }
  let upperCount = 0;
  for (const ch of letters) {
    if (ch === ch.toUpperCase() && ch !== ch.toLowerCase()) {
      upperCount += 1;
    }
  }
  return {
    letterCount: letters.length,
    upperRatio: upperCount / letters.length,
  };
}

function classifyFrustrationLevel(score: number): FrustrationLevel {
  if (score >= FRUSTRATION_HIGH_ESCALATION_MIN_SCORE) {
    return FrustrationLevel.HIGH_ESCALATION_RISK;
  }
  if (score >= FRUSTRATION_RISING_MIN_SCORE) {
    return FrustrationLevel.RISING;
  }
  return FrustrationLevel.CALM;
}

function buildDeescalationToneHintVi(
  level: FrustrationLevel,
  matchedSignals: readonly string[],
): string | null {
  if (level === FrustrationLevel.CALM) {
    return null;
  }

  const hasDelay = matchedSignals.includes('ANGER_DELIVERY_DELAY');
  const hasDefectOrWrongItem = matchedSignals.includes(
    'ANGER_DEFECT_OR_MONEY_LOSS_COMPLAINT',
  );
  const hasRefundDemand = matchedSignals.includes('URGENT_REFUND_OR_CANCEL_DEMAND');

  const focusClause = hasDelay
    ? 'kiểm tra ngay hành trình vận đơn thực tế và cam kết mốc giờ phản hồi chính xác'
    : hasDefectOrWrongItem
      ? 'xin lỗi về sự cố chất lượng/đóng gói, hướng dẫn xác nhận ảnh nhanh gọn và ưu tiên đổi mới hoặc giữ hàng kèm ưu đãi'
      : hasRefundDemand
        ? 'xác minh ngay trạng thái thanh toán/đơn hàng và thông báo rõ lộ trình hoàn tiền minh bạch'
        : 'xác nhận ngay mã đơn hàng và quyền lợi thực tế của khách trong ca trực';

  if (level === FrustrationLevel.HIGH_ESCALATION_RISK) {
    return (
      `🔥 CẢNH BÁO LEO THANG CAO: Khách đang rất bức xúc. Tuyệt đối không trả lời máy móc hay đổ lỗi cho vận chuyển/hệ thống. ` +
      `Hãy mở đầu bằng lời xin lỗi chân thành và đồng cảm trực tiếp, ${focusClause}, ` +
      `đồng thời cân nhắc đề xuất ưu đãi thiện chí (Voucher TV-CARE hoặc Miễn phí ship đổi hàng 2 chiều ưu tiên theo chốt chặn biên lãi >= 15%) chờ nhân viên duyệt HITL.`
    );
  }

  return (
    `⚠️ Nhiệt độ cảm xúc đang tăng (RISING): Mở đầu bằng lời xin lỗi lịch sự vì để khách phải chờ/bất tiện, ` +
    `${focusClause}, giữ giọng điệu điềm tĩnh – cầu thị để hạ nhiệt trước khi khách leo thang khiếu nại.`
  );
}

function formatVndLabel(amountVnd: number): string {
  const digits = Math.max(0, Math.round(amountVnd))
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${digits}₫`;
}

/**
 * Recommends a margin-guarded (`>= 15%`) goodwill de-escalation offer for `@TryVibe AI Whisper`.
 *
 * SECURITY & LAYER-5 GUARANTEE:
 * Computes post-voucher gross margin strictly in ephemeral local variables and NEVER includes
 * `estimatedCogsVnd`, `wac`, `costPrice`, supplier fields, or exact internal margin figures in
 * the returned object or draft strings.
 */
export function recommendGoodwillDeescalationVoucher(
  input: GoodwillDeescalationVoucherInput,
): GoodwillDeescalationVoucherRecommendation {
  if (input.frustrationLevel === FrustrationLevel.CALM) {
    return {
      eligible: false,
      strategy: 'NONE',
      discountPct: 0,
      maxDiscountVnd: 0,
      estimatedVoucherValueVnd: 0,
      voucherCodePrefix: null,
      marginGuardPassed: true,
      priceDiscountBlockedByMarginGuard: false,
      minProtectedMarginPct: MIN_PROTECTED_GROSS_MARGIN_PCT,
      hitlApprovalRequired: true,
      staffActionLabelVi:
        'Khách hàng đang bình tĩnh — chưa cần kích hoạt ưu đãi hạ nhiệt',
      customerOfferDraftVi: null,
    };
  }

  const isVipCustomer =
    Boolean(input.isVipOrRepeat) ||
    (typeof input.customerLtvVnd === 'number' &&
      Number.isFinite(input.customerLtvVnd) &&
      input.customerLtvVnd >= VIP_CUSTOMER_LTV_THRESHOLD_VND);

  const isHighTier =
    input.frustrationLevel === FrustrationLevel.HIGH_ESCALATION_RISK ||
    isVipCustomer;

  const candidateDiscountPct = isHighTier ? 10 : 5;
  const candidateMaxDiscountVnd = isHighTier ? 100_000 : 50_000;

  const hasValidSubtotal =
    typeof input.orderSubtotalVnd === 'number' &&
    Number.isFinite(input.orderSubtotalVnd) &&
    input.orderSubtotalVnd > 0;
  const hasValidCogs =
    typeof input.estimatedCogsVnd === 'number' &&
    Number.isFinite(input.estimatedCogsVnd) &&
    input.estimatedCogsVnd >= 0;
  const hasValidMarginPct =
    typeof input.currentGrossMarginPct === 'number' &&
    Number.isFinite(input.currentGrossMarginPct);

  // Branch 1: No COGS or gross-margin context supplied -> conservative safe cap 50.000₫
  if (!hasValidCogs && !hasValidMarginPct) {
    const safeCapVnd = Math.min(
      candidateMaxDiscountVnd,
      CONSERVATIVE_FALLBACK_VOUCHER_CAP_VND,
    );
    const estimatedVoucherValueVnd = hasValidSubtotal
      ? Math.min(
          safeCapVnd,
          Math.round(((input.orderSubtotalVnd as number) * candidateDiscountPct) / 100),
        )
      : safeCapVnd;
    const capLabel = formatVndLabel(safeCapVnd);

    return {
      eligible: true,
      strategy: 'APOLOGY_DISCOUNT_VOUCHER',
      discountPct: candidateDiscountPct,
      maxDiscountVnd: safeCapVnd,
      estimatedVoucherValueVnd,
      voucherCodePrefix: APOLOGY_VOUCHER_CODE_PREFIX,
      marginGuardPassed: true,
      priceDiscountBlockedByMarginGuard: false,
      minProtectedMarginPct: MIN_PROTECTED_GROSS_MARGIN_PCT,
      hitlApprovalRequired: true,
      staffActionLabelVi: `Đề xuất mã xin lỗi ${APOLOGY_VOUCHER_CODE_PREFIX} giảm ${candidateDiscountPct}% (tối đa ${capLabel} — trần an toàn HITL)`,
      customerOfferDraftVi: `Dạ TryVibe thành thật xin lỗi vì trải nghiệm chưa trọn vẹn lần này ạ. Để bày tỏ thiện chí, bên mình xin gửi tặng bạn mã ưu đãi ${APOLOGY_VOUCHER_CODE_PREFIX} giảm ${candidateDiscountPct}% (tối đa ${capLabel}) cho đơn tiếp theo sau khi chuyên viên xác nhận hỗ trợ ngay cho mình nhé ạ.`,
    };
  }

  // Branch 2: Ephemeral in-RAM post-voucher gross margin verification (>= 15%)
  let postVoucherGrossMarginPct: number;
  let estimatedVoucherValueVnd: number;

  if (hasValidSubtotal && hasValidCogs) {
    const subtotal = input.orderSubtotalVnd as number;
    const ephemeralCogs = input.estimatedCogsVnd as number;
    estimatedVoucherValueVnd = Math.min(
      candidateMaxDiscountVnd,
      Math.round((subtotal * candidateDiscountPct) / 100),
    );
    const netPostVoucherRevenue = subtotal - estimatedVoucherValueVnd;
    const marginOnSubtotalPct =
      ((subtotal - estimatedVoucherValueVnd - ephemeralCogs) / subtotal) * 100;
    const marginOnNetRevenuePct =
      netPostVoucherRevenue > 0
        ? ((netPostVoucherRevenue - ephemeralCogs) / netPostVoucherRevenue) * 100
        : -100;
    postVoucherGrossMarginPct = Math.min(marginOnSubtotalPct, marginOnNetRevenuePct);
  } else if (hasValidSubtotal && hasValidMarginPct) {
    const subtotal = input.orderSubtotalVnd as number;
    estimatedVoucherValueVnd = Math.min(
      candidateMaxDiscountVnd,
      Math.round((subtotal * candidateDiscountPct) / 100),
    );
    const effectiveDiscountPctOfSubtotal = (estimatedVoucherValueVnd / subtotal) * 100;
    postVoucherGrossMarginPct =
      (input.currentGrossMarginPct as number) - effectiveDiscountPctOfSubtotal;
  } else if (hasValidMarginPct) {
    estimatedVoucherValueVnd = candidateMaxDiscountVnd;
    postVoucherGrossMarginPct =
      (input.currentGrossMarginPct as number) - candidateDiscountPct;
  } else {
    // Only estimatedCogsVnd supplied without orderSubtotalVnd -> cannot verify >= 15% safely for discount
    estimatedVoucherValueVnd = 0;
    postVoucherGrossMarginPct = -1;
  }

  if (postVoucherGrossMarginPct >= MIN_PROTECTED_GROSS_MARGIN_PCT) {
    const maxCapLabel = formatVndLabel(candidateMaxDiscountVnd);
    return {
      eligible: true,
      strategy: 'APOLOGY_DISCOUNT_VOUCHER',
      discountPct: candidateDiscountPct,
      maxDiscountVnd: candidateMaxDiscountVnd,
      estimatedVoucherValueVnd,
      voucherCodePrefix: APOLOGY_VOUCHER_CODE_PREFIX,
      marginGuardPassed: true,
      priceDiscountBlockedByMarginGuard: false,
      minProtectedMarginPct: MIN_PROTECTED_GROSS_MARGIN_PCT,
      hitlApprovalRequired: true,
      staffActionLabelVi: `Đề xuất mã xin lỗi ${APOLOGY_VOUCHER_CODE_PREFIX} giảm ${candidateDiscountPct}% (tối đa ${maxCapLabel} — Đạt chuẩn bảo vệ biên lãi >= ${MIN_PROTECTED_GROSS_MARGIN_PCT}%)`,
      customerOfferDraftVi: `Dạ TryVibe vô cùng xin lỗi bạn vì sự bất tiện này ạ. Bên mình xin phép gửi tặng riêng bạn mã tri ân ${APOLOGY_VOUCHER_CODE_PREFIX} giảm ${candidateDiscountPct}% (tối đa ${maxCapLabel}) kèm ưu tiên xử lý đơn ngay trong ca trực hôm nay ạ.`,
    };
  }

  // Branch 3: Price discount would breach 15% protected gross margin -> Non-price priority 2-way exchange shipping fallback
  return {
    eligible: true,
    strategy: 'FREE_PRIORITY_EXCHANGE_SHIP',
    discountPct: 0,
    maxDiscountVnd: 0,
    estimatedVoucherValueVnd: 0,
    voucherCodePrefix: null,
    marginGuardPassed: true,
    priceDiscountBlockedByMarginGuard: true,
    minProtectedMarginPct: MIN_PROTECTED_GROSS_MARGIN_PCT,
    hitlApprovalRequired: true,
    staffActionLabelVi: `Miễn phí ship đổi hàng 2 chiều ưu tiên (Bảo vệ biên lãi >= ${MIN_PROTECTED_GROSS_MARGIN_PCT}%)`,
    customerOfferDraftVi:
      'Dạ TryVibe thành thật xin lỗi bạn vì sự bất tiện này ạ. Bên mình xin hỗ trợ miễn phí 100% phí vận chuyển đổi hàng 2 chiều ưu tiên (shipper đến thu hồi và giao mẫu chuẩn tận nơi nhanh nhất) để đảm bảo quyền lợi trọn vẹn cho bạn nhé ạ.',
  };
}

/**
 * Evaluates Vietnamese turn-by-turn customer frustration score (`0..100`),
 * velocity delta, escalation risk tier (`CALM` / `RISING` / `HIGH_ESCALATION_RISK`),
 * queue boost flag, and actionable Vietnamese empathy coaching hint for `@TryVibe AI Whisper`
 * in `< 3 ms` CPU (`0 MB VRAM`).
 */
export function evaluateFrustrationTrajectory(
  input: EvaluateFrustrationTrajectoryInput,
): FrustrationTrajectoryEvaluation {
  const rawMessage =
    typeof input.currentMessage === 'string'
      ? input.currentMessage.trim()
      : String(input.currentMessage ?? '').trim();
  const folded = foldVietnameseForSentiment(rawMessage);

  const clampedPriorScore =
    typeof input.priorFrustrationScore === 'number' &&
    Number.isFinite(input.priorFrustrationScore)
      ? Math.min(100, Math.max(0, Math.round(input.priorFrustrationScore)))
      : 0;

  const evaluatedAt = (
    input.now instanceof Date && Number.isFinite(input.now.getTime())
      ? input.now
      : new Date()
  ).toISOString();

  if (!folded || PURE_GRATITUDE_OR_RESOLUTION_RE.test(folded)) {
    const calmScore = 0;
    const seqNo = (input.priorTurnHistory?.length ?? input.priorUserMessages?.length ?? 0) + 1;
    const turnHistory: FrustrationTrajectoryPoint[] = [
      ...(input.priorTurnHistory ?? []).slice(-49),
      {
        seqNo: Math.max(1, seqNo),
        score: calmScore,
        level: FrustrationLevel.CALM,
        recordedAt: evaluatedAt,
      },
    ];
    return {
      score: calmScore,
      currentScore: calmScore,
      previousScore: clampedPriorScore,
      velocityDelta: calmScore - clampedPriorScore,
      level: FrustrationLevel.CALM,
      matchedSignals: [],
      shouldBoostQueuePriority: false,
      deescalationToneHintVi: null,
      apologyVoucherEligible: false,
      recommendedApologyVoucherVnd: null,
      marginGuardPassed: true,
      turnHistory,
      evaluatedAt,
    };
  }

  const isPoliteInquiry =
    (POLITE_POLICY_INQUIRY_RE.test(folded) &&
      (POLITE_QUESTION_CLOSING_RE.test(folded) || !/[!]{2,}/.test(rawMessage))) ||
    (HYPOTHETICAL_CONDITION_RE.test(folded) && POLITE_QUESTION_CLOSING_RE.test(folded));

  const matchedSignals: string[] = [];
  let rawScore = 0;
  let hasSevereSignal = false;

  for (const rule of FRUSTRATION_SIGNAL_RULES) {
    if (rule.pattern.test(folded)) {
      if (isPoliteInquiry && rule.subjectToPoliteHypotheticalDampener) {
        continue;
      }
      matchedSignals.push(rule.signalId);
      rawScore += rule.weight;
      if (rule.category === 'SEVERE') {
        hasSevereSignal = true;
      }
    }
  }

  // Paralinguistic Signal 1: ALL-CAPS shouting (>= 55% uppercase across >= 10 letters, excluding SKU/order codes)
  const { letterCount, upperRatio } = computeAllCapsLetterRatio(rawMessage);
  if (letterCount >= 10 && upperRatio >= 0.55) {
    matchedSignals.push('PARALINGUISTIC_ALL_CAPS_SHOUTING');
    rawScore += 18;
  }

  // Paralinguistic Signal 2: Repeated exclamation / question punctuation bursts (!!+, ??+, ?!?!)
  if (/[!]{3,}|[?]{3,}|(?:!\?|\?!){2,}/.test(rawMessage)) {
    matchedSignals.push('PARALINGUISTIC_INTENSE_PUNCTUATION_BURST');
    rawScore += 14;
  } else if (/[!]{2}|[?]{2}/.test(rawMessage)) {
    matchedSignals.push('PARALINGUISTIC_REPEATED_PUNCTUATION');
    rawScore += 9;
  }

  // Multi-turn Trajectory Signal 3: Rising frustration across prior user messages
  const priorMessages = Array.isArray(input.priorUserMessages)
    ? input.priorUserMessages.slice(-5)
    : [];
  let priorComplaintTurns = 0;
  for (const priorMsg of priorMessages) {
    if (typeof priorMsg === 'string' && priorMsg.trim().length > 0) {
      const foldedPrior = foldVietnameseForSentiment(priorMsg);
      if (PRIOR_TURN_COMPLAINT_CUE_RE.test(foldedPrior)) {
        priorComplaintTurns += 1;
      }
    }
  }

  const hasCurrentComplaintOrFollowUp =
    matchedSignals.length > 0 || PRIOR_TURN_COMPLAINT_CUE_RE.test(folded);

  if (priorComplaintTurns >= 1 && hasCurrentComplaintOrFollowUp && !isPoliteInquiry) {
    matchedSignals.push('TRAJECTORY_MULTI_TURN_ESCALATION');
    rawScore += priorComplaintTurns >= 2 ? 20 : 12;
  }

  // Multi-turn Trajectory Signal 4: Consecutive unresolved turns (>= 2)
  const unresolvedTurns =
    typeof input.consecutiveUnresolvedTurns === 'number' &&
    Number.isFinite(input.consecutiveUnresolvedTurns)
      ? Math.max(0, Math.floor(input.consecutiveUnresolvedTurns))
      : 0;

  if (unresolvedTurns >= 2 && !isPoliteInquiry && hasCurrentComplaintOrFollowUp) {
    matchedSignals.push('TRAJECTORY_UNRESOLVED_TURNS_ACCUMULATION');
    rawScore += Math.min(18, (unresolvedTurns - 1) * 7);
  }

  // Momentum carry-over when prior score was already elevated and issue remains active
  if (
    clampedPriorScore >= 20 &&
    hasCurrentComplaintOrFollowUp &&
    !isPoliteInquiry
  ) {
    rawScore += Math.round(clampedPriorScore * 0.3);
  }

  // Polite inquiry dampener when zero severe threats were uttered
  if (isPoliteInquiry && !hasSevereSignal) {
    rawScore = Math.min(rawScore, 15);
  }

  const currentScore = Math.min(100, Math.max(0, Math.round(rawScore)));
  const level = classifyFrustrationLevel(currentScore);
  const velocityDelta = currentScore - clampedPriorScore;
  const shouldBoostQueuePriority = level === FrustrationLevel.HIGH_ESCALATION_RISK;
  const deescalationToneHintVi = buildDeescalationToneHintVi(level, matchedSignals);

  const voucherRec = recommendGoodwillDeescalationVoucher({
    frustrationLevel: level,
    ...input.voucherContext,
  });

  const apologyVoucherEligible =
    voucherRec.eligible && voucherRec.strategy === 'APOLOGY_DISCOUNT_VOUCHER';
  const recommendedApologyVoucherVnd = apologyVoucherEligible
    ? voucherRec.maxDiscountVnd
    : null;

  const baseHistory: FrustrationTrajectoryPoint[] = Array.isArray(
    input.priorTurnHistory,
  )
    ? input.priorTurnHistory.slice(-49)
    : [];
  const nextSeqNo =
    baseHistory.length > 0
      ? (baseHistory[baseHistory.length - 1]?.seqNo ?? baseHistory.length) + 1
      : priorMessages.length + 1;

  const turnHistory: FrustrationTrajectoryPoint[] = [
    ...baseHistory,
    {
      seqNo: Math.max(1, nextSeqNo),
      score: currentScore,
      level,
      recordedAt: evaluatedAt,
    },
  ];

  return {
    score: currentScore,
    currentScore,
    previousScore: clampedPriorScore,
    velocityDelta,
    level,
    matchedSignals,
    shouldBoostQueuePriority,
    deescalationToneHintVi,
    apologyVoucherEligible,
    recommendedApologyVoucherVnd,
    marginGuardPassed: voucherRec.marginGuardPassed,
    turnHistory,
    evaluatedAt,
  };
}
