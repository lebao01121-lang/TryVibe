import {
  BRAND_IDENTITY,
  foldVietnamese,
  formatVnd as formatVndVi,
  SizeExchangeFitDirection,
  SizeExchangeResolutionStatus,
  SizeExchangeSessionContextSchema,
  normalizeSizeCode,
  type EvaluateSizeExchangeResponse,
  type SizeExchangeCandidateCard,
  type SizeExchangeMeasurements,
  type SizeExchangeSessionContext,
} from '@atelier/contracts';

import { formatDateVi } from './shared/bff-order-stock-hydrator.js';

export interface SizeFitExchangeIntentResult {
  matched: boolean;
  isDefectReport: boolean;
  fitDirection: SizeExchangeFitDirection | null;
  stepCount: 1 | 2;
  explicitTargetSize: string | null;
  productKeyword: string | null;
  orderCode: string | null;
  orderItemId: string | null;
  measurements: SizeExchangeMeasurements | null;
  isFollowUpItemSelection: boolean;
  matchedTriggers: string[];
}

/**
 * Strips explicitly negated defect mentions (e.g. "không bị rách, chỉ mặc hơi chật")
 * so pure fit complaints are never misrouted as defect/damage RMA claims.
 */
function stripNegatedDefectClauses(folded: string): string {
  return folded.replace(
    /\b(?:khong|ko|chua)\s+(?:bi\s+|co\s+|phai\s+)?(?:rach|loi|loi\s+duong\s+may|hong\s+khoa|o\s+ban|ban|thung|hu\s+hong|bung\s+chi|dut\s+cuc)\b/g,
    ' ',
  );
}

const DEFECT_OR_WRONG_ITEM_RE =
  /\b(?:bi\s+rach|rach|thung|loi\s+duong\s+may|duong\s+may\s+loi|bung\s+chi|tuot\s+chi|sut\s+chi|hong\s+khoa|ket\s+khoa|khoa\s+keo\s+hong|dut\s+cuc|mat\s+cuc|o\s+ban|bi\s+ban|dinh\s+ban|lem\s+mau|phai\s+mau|xu\s+long|vo\s+hop|hu\s+hong|hang\s+loi|san\s+pham\s+loi|bi\s+loi|giao\s+nham|gui\s+nham|sai\s+mau|sai\s+san\s+pham|thieu\s+hang|tray\s+xuoc|meo\s+form)\b/;

const LARGER_PATTERNS: ReadonlyArray<{ tag: string; re: RegExp }> = [
  { tag: 'tight_general', re: /\b(?:hoi\s+chat|bi\s+chat|mac\s+chat|chat\s+qua|rat\s+chat|chat\s+lam|kha\s+chat|chat\s+cung|mac\s+bi\s+chat|mac\s+hoi\s+chat)\b/ },
  { tag: 'tight_body_area', re: /\b(?:chat\s+(?:vai|nguc|eo|bung|hong|tay|nach|co|lung|mong|dui|ong))\b/ },
  { tag: 'snug_kich', re: /\b(?:kich\s+(?:nguc|vai|nach|bung|eo|mong|tay|qua)|bi\s+kich|hoi\s+kich)\b/ },
  { tag: 'tight_bo_cang', re: /\b(?:bo\s+(?:bung|eo|vai|nguc|tay|hong|mong|qua)|bi\s+bo|hoi\s+bo|om\s+sat\s+qua|cang\s+(?:eo|nguc|bung|vai|hong|qua)|bi\s+cang|com\s+vai)\b/ },
  { tag: 'too_short', re: /\b(?:ngan\s+qua|hoi\s+ngan|bi\s+ngan|coc\s+qua|hoi\s+coc)\b/ },
  { tag: 'step_up_explicit', re: /\b(?:doi\s+(?:sang\s+|qua\s+)?(?:size|co|sz)\s*(?:lon\s+hon|to\s+hon)|tang\s+(?:[12]\s+)?(?:size|co)|len\s+(?:[12]\s+)?(?:size|co)|nhich\s+(?:[12]\s+)?(?:size|co)|(?:size|co)\s+(?:lon\s+hon|to\s+hon)|nang\s+(?:[12]\s+)?(?:size|co))\b/ },
];

const SMALLER_PATTERNS: ReadonlyArray<{ tag: string; re: RegExp }> = [
  { tag: 'loose_general', re: /\b(?:hoi\s+rong|bi\s+rong|mac\s+rong|rong\s+qua|rat\s+rong|rong\s+lam|kha\s+rong|rong\s+thung\s+thinh|thung\s+thinh|mac\s+bi\s+rong|mac\s+hoi\s+rong)\b/ },
  { tag: 'loose_body_area', re: /\b(?:rong\s+(?:vai|eo|bung|nguc|hong|tay|nach|co|lung|mong|dui|ong))\b/ },
  { tag: 'swimming_in_garment', re: /\b(?:boi\s+trong\s+(?:ao|vay|dam|quan|do)|mac\s+nhu\s+boi|dai\s+rong\s+qua)\b/ },
  { tag: 'slipping_loose', re: /\b(?:tuot\s+(?:lung|eo|vai|quan)|long\s+(?:eo|bung|lung|qua)|bi\s+long|hoi\s+long|dai\s+qua|hoi\s+dai)\b/ },
  { tag: 'step_down_explicit', re: /\b(?:doi\s+(?:sang\s+|qua\s+)?(?:size|co|sz)\s*(?:nho\s+hon|be\s+hon)|lui\s+(?:[12]\s+)?(?:size|co)|xuong\s+(?:[12]\s+)?(?:size|co)|giam\s+(?:[12]\s+)?(?:size|co)|ha\s+(?:[12]\s+)?(?:size|co)|(?:size|co)\s+(?:nho\s+hon|be\s+hon))\b/ },
];

const SMALL_TOO_TIGHT_CONTEXT_RE =
  /\b(?:nho\s+qua|hoi\s+nho|be\s+qua|hoi\s+be)\b/;
const BIG_TOO_LOOSE_CONTEXT_RE =
  /\b(?:to\s+qua|hoi\s+to|lon\s+qua|hoi\s+lon)\b/;

const POST_DELIVERY_OR_EXCHANGE_CUE_RE =
  /\b(?:doi\s+size|doi\s+co|doi\s+sz|doi\s+sang\s+(?:size|co|sz)|doi\s+qua\s+(?:size|co|sz)|doi\s+thanh\s+(?:size|co|sz)|da\s+mua|moi\s+mua|vua\s+mua|minh\s+mua|em\s+mua|toi\s+mua|chi\s+mua|anh\s+mua|nhan\s+duoc|moi\s+nhan|vua\s+nhan|da\s+nhan|giao\s+toi|giao\s+hang|thu\s+thay|mac\s+thu|mac\s+len|don\s+#?ord-|#?ord-)\b/;

const PRE_PURCHASE_SIZING_RE =
  /\b(?:tu\s+van\s+size|chon\s+size\s+nao|mac\s+size\s+(?:gi|nao|may)|nen\s+chon\s+size|so\s+bi\s+chat|tranh\s+bi\s+chat|khong\s+bi\s+chat|so\s+bi\s+rong|tranh\s+bi\s+rong|bang\s+size)\b/;

const ABSTRACT_POLICY_QUESTION_RE =
  /\b(?:chinh\s+sach|quy\s+dinh|dieu\s+kien|phi\s+doi\s+size|phi\s+van\s+chuyen\s+doi|bao\s+nhieu\s+ngay\s+doi|co\s+duoc\s+doi\s+size\s+khong|shop\s+co\s+cho\s+doi\s+size\s+khong)\b/;

const FOLLOW_UP_SELECTION_RE =
  /(?:muon\s+(?:xac\s+nhan\s+)?doi\s+size\s+(?:cho\s+)?(?:mon|san\s+pham|chiec|cai)|chon\s+doi\s+size\s+(?:cho\s+)?(?:mon|san\s+pham)?|doi\s+size\s+cho\s+(?:mon|san\s+pham))/i;

const EXPLICIT_TARGET_SIZE_PATTERNS: readonly RegExp[] = [
  /\b(?:doi|chuyen|len|xuong|tang|lui|giam|sang|qua|thanh)\s*(?:sang|qua|thanh|len|xuong)?\s*(?:size|co|sz)\s*(xxs|xs|s|m|l|xl|xxl|2xl|3xl|2[6-9]|3[0-6]|39|4[0-5])\b/i,
  /\b(?:doi\s+size|doi\s+co|doi\s+sz)\s+(?:sang|qua|thanh|len|xuong)?\s*(xxs|xs|s|m|l|xl|xxl|2xl|3xl|2[6-9]|3[0-6]|39|4[0-5])\b/i,
  /\b(?:muon\s+lay|muon\s+doi|lay\s+sang|doi\s+thanh)\s+(?:size|co|sz)\s*(xxs|xs|s|m|l|xl|xxl|2xl|3xl|2[6-9]|3[0-6]|39|4[0-5])\b/i,
];

const PRODUCT_KEYWORDS_ORDERED: ReadonlyArray<{ folded: string; display: string }> = [
  { folded: 'ao so mi', display: 'áo sơ mi' },
  { folded: 'so mi', display: 'sơ mi' },
  { folded: 'ao blazer', display: 'áo blazer' },
  { folded: 'trench coat', display: 'trench coat' },
  { folded: 'ao trench', display: 'áo trench' },
  { folded: 'ao khoac gio', display: 'áo khoác gió' },
  { folded: 'ao khoac', display: 'áo khoác' },
  { folded: 'ao hoodie', display: 'áo hoodie' },
  { folded: 'ao bomber', display: 'áo bomber' },
  { folded: 'quan tay', display: 'quần tây' },
  { folded: 'quan au', display: 'quần âu' },
  { folded: 'quan jeans', display: 'quần jeans' },
  { folded: 'quan jean', display: 'quần jean' },
  { folded: 'quan cargo', display: 'quần cargo' },
  { folded: 'quan jogger', display: 'quần jogger' },
  { folded: 'quan ong suong', display: 'quần ống suông' },
  { folded: 'quan short', display: 'quần short' },
  { folded: 'giay loafer', display: 'giày loafer' },
  { folded: 'giay sneaker', display: 'giày sneaker' },
  { folded: 'giay nam', display: 'giày nam' },
  { folded: 'dep eva', display: 'dép eva' },
  { folded: 'ao polo', display: 'áo polo' },
  { folded: 'ao len', display: 'áo len' },
  { folded: 'ao thun', display: 'áo thun' },
  { folded: 'ao phong', display: 'áo phông' },
  { folded: 'ao lua', display: 'áo lụa' },
  { folded: 'ao kieu', display: 'áo kiểu' },
  { folded: 'ao vest', display: 'áo vest' },
  { folded: 'blazer', display: 'blazer' },
  { folded: 'cardigan', display: 'cardigan' },
  { folded: 'hoodie', display: 'hoodie' },
  { folded: 'bomber', display: 'bomber' },
  { folded: 'khoac', display: 'khoác' },
  { folded: 'polo', display: 'polo' },
  { folded: 'vest', display: 'vest' },
  { folded: 'gile', display: 'gile' },
  { folded: 'quan', display: 'quần' },
  { folded: 'len', display: 'len' },
  { folded: 'ao', display: 'áo' },
];

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractOrderCode(raw: string): string | null {
  const match = /#?\b(ORD-[A-Z0-9]{2,}(?:-[A-Z0-9]+)*)\b/i.exec(raw);
  return match?.[1] ? match[1].trim().toUpperCase() : null;
}

function extractOrderItemId(raw: string): string | null {
  const match = /\[(?:itemId|orderItemId)\s*:\s*([A-Za-z0-9_-]{3,80})\]/i.exec(raw);
  return match?.[1] ? match[1].trim() : null;
}

function extractExplicitTargetSize(folded: string): string | null {
  for (const pattern of EXPLICIT_TARGET_SIZE_PATTERNS) {
    const match = pattern.exec(folded);
    if (match?.[1]) {
      const normalized = normalizeSizeCode(match[1]);
      if (normalized) return normalized;
    }
  }
  return null;
}

function extractFollowUpProductName(rawMessage: string): string | null {
  const cleaned = rawMessage
    .normalize('NFC')
    .replace(/["'“”]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const match =
    /(?:(?:muốn|muon)\s+(?:(?:xác\s+nhận|xac\s+nhan)\s+)?(?:đổi|doi)\s+size\s+(?:cho\s+)?(?:món|mon|sản\s+phẩm|san\s+pham|chiếc|chiec|cái|cai)|(?:chọn|chon)\s+(?:đổi|doi)\s+size\s+(?:cho\s+)?(?:món|mon|sản\s+phẩm|san\s+pham)?|(?:đổi|doi)\s+size\s+cho\s+(?:món|mon|sản\s+phẩm|san\s+pham))\s+(.+?)(?=\s*(?:\(\s*(?:đã\s+mua|da\s+mua|đơn|don|#|ord-|size|cỡ|sz)|\s+(?:trong\s+)?(?:đơn|don)\s+#?ord-|\s+(?:sang|qua|thành|thanh)\s+(?:size|cỡ|sz)|\s+(?:vì|vi)\s+(?:mặc|mac)|\s+\[itemId|\s*[,.;!?]|$))/i.exec(
      cleaned,
    );
  const candidate = match?.[1]
    ?.replace(/\s*[-–·]\s*(?:size|cỡ|sz)\s*[A-Za-z0-9]+.*$/i, '')
    .replace(/\s*\((?:đã\s+mua|da\s+mua|size|cỡ|sz)[^)]*\)/gi, '')
    .replace(/\s+trong\s*$/i, '')
    .trim();
  if (candidate && candidate.length >= 2 && candidate.length <= 140) {
    return candidate;
  }
  return null;
}

function extractProductKeyword(rawMessage: string, folded: string): string | null {
  const followUpName = extractFollowUpProductName(rawMessage);
  if (followUpName) {
    return followUpName;
  }

  for (const entry of PRODUCT_KEYWORDS_ORDERED) {
    const re = new RegExp(`(?:^|\\s)${escapeRegex(entry.folded)}(?:$|\\s|[,.;!?()/-])`, 'i');
    if (re.test(folded)) {
      return entry.display;
    }
  }
  return null;
}

function extractStepCount(folded: string): 1 | 2 {
  if (
    /\b(?:tang|len|nhich|nang|lui|xuong|giam|ha)\s+2\s*(?:size|co|sz)\b/.test(folded) ||
    /\b2\s*(?:size|co|sz)\s+(?:lon\s+hon|to\s+hon|nho\s+hon|be\s+hon)\b/.test(folded)
  ) {
    return 2;
  }
  return 1;
}

function parseBoundedNumber(raw: string | undefined, min: number, max: number): number | undefined {
  if (!raw) return undefined;
  const num = Number(raw.replace(',', '.'));
  if (!Number.isFinite(num) || num < min || num > max) return undefined;
  return Math.round(num * 10) / 10;
}

export function extractSizeExchangeMeasurements(
  messageText: string,
): SizeExchangeMeasurements | null {
  const folded = foldVietnamese(messageText);
  const out: SizeExchangeMeasurements = {};

  // Height: 1m65, 1m6, 1.65m, 165cm, cao 165
  const meterShort = /\b1\s*m\s*([3-9]\d?)\b/.exec(folded);
  if (meterShort?.[1]) {
    const digits = meterShort[1];
    const cm = digits.length === 1 ? 100 + Number(digits) * 10 : 100 + Number(digits);
    if (cm >= 100 && cm <= 240) out.heightCm = cm;
  }
  if (out.heightCm === undefined) {
    const meterDec = /\b(1[.,][3-9]\d?)\s*m\b/.exec(folded);
    if (meterDec?.[1]) {
      const cm = Math.round(Number(meterDec[1].replace(',', '.')) * 100);
      if (cm >= 100 && cm <= 240) out.heightCm = cm;
    }
  }
  if (out.heightCm === undefined) {
    const cmMatch =
      /\b(1[3-9]\d|2[0-3]\d)\s*cm\b/.exec(folded) ??
      /\bcao\s*(?:khoang\s*)?(1[3-9]\d|2[0-3]\d)\b/.exec(folded);
    const parsed = parseBoundedNumber(cmMatch?.[1], 100, 240);
    if (parsed !== undefined) out.heightCm = parsed;
  }

  // Weight: 55kg, nặng 55, 55 cân, 55 ký
  const weightMatch =
    /\b(\d{2,3}(?:[.,]\d)?)\s*(?:kg|ky|can)\b/.exec(folded) ??
    /\bnang\s*(?:khoang\s*)?(\d{2,3}(?:[.,]\d)?)\b/.exec(folded);
  const parsedW = parseBoundedNumber(weightMatch?.[1], 20, 220);
  if (parsedW !== undefined) out.weightKg = parsedW;

  // Compact 3-round format: "số đo 88-68-94" or "88/68/94"
  const threeRound = /\b(7\d|8\d|9\d|1[0-3]\d)\s*[-/]\s*(5\d|6\d|7\d|8\d|9\d|10\d)\s*[-/]\s*(7\d|8\d|9\d|1[0-3]\d)\b/.exec(
    folded,
  );
  if (threeRound) {
    out.bustCm = parseBoundedNumber(threeRound[1], 45, 190);
    out.waistCm = parseBoundedNumber(threeRound[2], 35, 180);
    out.hipCm = parseBoundedNumber(threeRound[3], 45, 200);
  }

  // Individual bust / waist / hip
  if (out.bustCm === undefined) {
    const bustMatch = /\b(?:nguc|vong\s*1|v1)\s*(?:la\s*)?(\d{2,3}(?:[.,]\d)?)\s*(?:cm)?\b/.exec(
      folded,
    );
    const parsed = parseBoundedNumber(bustMatch?.[1], 45, 190);
    if (parsed !== undefined) out.bustCm = parsed;
  }
  if (out.waistCm === undefined) {
    const waistMatch = /\b(?:eo|vong\s*2|v2|bung)\s*(?:la\s*)?(\d{2,3}(?:[.,]\d)?)\s*(?:cm)?\b/.exec(
      folded,
    );
    const parsed = parseBoundedNumber(waistMatch?.[1], 35, 180);
    if (parsed !== undefined) out.waistCm = parsed;
  }
  if (out.hipCm === undefined) {
    const hipMatch = /\b(?:mong|hong|vong\s*3|v3)\s*(?:la\s*)?(\d{2,3}(?:[.,]\d)?)\s*(?:cm)?\b/.exec(
      folded,
    );
    const parsed = parseBoundedNumber(hipMatch?.[1], 45, 200);
    if (parsed !== undefined) out.hipCm = parsed;
  }

  return Object.keys(out).length > 0 ? out : null;
}

function detectSingleMessageCore(messageText: string): SizeFitExchangeIntentResult {
  const raw = (messageText ?? '').trim();
  const folded = foldVietnamese(raw);
  const emptyResult: SizeFitExchangeIntentResult = {
    matched: false,
    isDefectReport: false,
    fitDirection: null,
    stepCount: 1,
    explicitTargetSize: null,
    productKeyword: null,
    orderCode: extractOrderCode(raw),
    orderItemId: extractOrderItemId(raw),
    measurements: extractSizeExchangeMeasurements(raw),
    isFollowUpItemSelection: false,
    matchedTriggers: [],
  };

  if (!folded) return emptyResult;

  // 1. Strict separation: defect / torn / wrong-item reports MUST stay on damage RMA flow
  const defectScanText = stripNegatedDefectClauses(folded);
  if (DEFECT_OR_WRONG_ITEM_RE.test(defectScanText)) {
    return {
      ...emptyResult,
      isDefectReport: true,
    };
  }

  const matchedTriggers: string[] = [];
  let hasLargerSignal = false;
  let hasSmallerSignal = false;

  for (const pat of LARGER_PATTERNS) {
    if (pat.re.test(folded)) {
      hasLargerSignal = true;
      matchedTriggers.push(pat.tag);
    }
  }
  for (const pat of SMALLER_PATTERNS) {
    if (pat.re.test(folded)) {
      hasSmallerSignal = true;
      matchedTriggers.push(pat.tag);
    }
  }

  const hasPostDeliveryCue = POST_DELIVERY_OR_EXCHANGE_CUE_RE.test(folded);
  if (!hasLargerSignal && hasPostDeliveryCue && SMALL_TOO_TIGHT_CONTEXT_RE.test(folded)) {
    hasLargerSignal = true;
    matchedTriggers.push('too_small_post_delivery');
  }
  if (!hasSmallerSignal && hasPostDeliveryCue && BIG_TOO_LOOSE_CONTEXT_RE.test(folded)) {
    hasSmallerSignal = true;
    matchedTriggers.push('too_big_post_delivery');
  }

  const explicitTargetSize = extractExplicitTargetSize(folded);
  if (explicitTargetSize) {
    matchedTriggers.push(`explicit_size_${explicitTargetSize}`);
  }

  const isFollowUpItemSelection = FOLLOW_UP_SELECTION_RE.test(folded);
  if (isFollowUpItemSelection) {
    matchedTriggers.push('follow_up_item_selection');
  }

  const mentionsPersonalSizeExchange =
    /\b(?:minh|toi|em|chi|anh)\s+(?:muon|can)\s+doi\s+(?:size|co|sz)\b/.test(folded) ||
    /\b(?:muon|can|ho\s+tro|giup\s+(?:minh|toi|em))\s+doi\s+(?:size|co|sz)\b/.test(folded) ||
    (/\bdoi\s+(?:size|co|sz)\b/.test(folded) &&
      (Boolean(emptyResult.orderCode) || /\b(?:don\s+hang|don\s+nay|da\s+mua|moi\s+mua|vua\s+nhan)\b/.test(folded)));

  if (mentionsPersonalSizeExchange && !matchedTriggers.includes('personal_size_exchange')) {
    matchedTriggers.push('personal_size_exchange');
  }

  // Pure abstract policy FAQ ("Chính sách đổi size của shop thế nào?") -> route to RAG, not order lookup
  const hasFitOrSelectionSignal =
    hasLargerSignal ||
    hasSmallerSignal ||
    Boolean(explicitTargetSize) ||
    isFollowUpItemSelection ||
    mentionsPersonalSizeExchange;

  if (!hasFitOrSelectionSignal) {
    return emptyResult;
  }

  const isAbstractPolicyOnly =
    ABSTRACT_POLICY_QUESTION_RE.test(folded) &&
    !hasLargerSignal &&
    !hasSmallerSignal &&
    !explicitTargetSize &&
    !isFollowUpItemSelection &&
    !emptyResult.orderCode &&
    !mentionsPersonalSizeExchange;

  if (isAbstractPolicyOnly) {
    return emptyResult;
  }

  // Pre-purchase sizing question ("Cao 1m65 nặng 55kg mặc size gì không bị chật?") -> route to CALCULATE_VERIFIED_SIZE
  const isPrePurchaseOnly =
    PRE_PURCHASE_SIZING_RE.test(folded) &&
    !hasPostDeliveryCue &&
    !explicitTargetSize &&
    !isFollowUpItemSelection &&
    !mentionsPersonalSizeExchange &&
    !matchedTriggers.some((t) => t === 'step_up_explicit' || t === 'step_down_explicit');

  if (isPrePurchaseOnly) {
    return emptyResult;
  }

  let fitDirection: SizeExchangeFitDirection | null = null;
  if (hasLargerSignal && !hasSmallerSignal) {
    fitDirection = SizeExchangeFitDirection.LARGER;
  } else if (hasSmallerSignal && !hasLargerSignal) {
    fitDirection = SizeExchangeFitDirection.SMALLER;
  } else if (explicitTargetSize) {
    fitDirection = SizeExchangeFitDirection.EXACT;
  }

  return {
    matched: true,
    isDefectReport: false,
    fitDirection,
    stepCount: extractStepCount(folded),
    explicitTargetSize,
    productKeyword: extractProductKeyword(raw, folded),
    orderCode: emptyResult.orderCode,
    orderItemId: emptyResult.orderItemId,
    measurements: emptyResult.measurements,
    isFollowUpItemSelection,
    matchedTriggers,
  };
}

/**
 * Detects natural Vietnamese post-delivery size/fit exchange intents (`SIZE_FIT_EXCHANGE`),
 * separating pure fit complaints from defect/torn reports, pre-purchase sizing advice,
 * and abstract policy questions. Supports inheriting fitDirection/stepCount/measurements
 * from recent user history on follow-up item selection turns.
 */
export function detectSizeFitExchangeIntent(
  messageText: string,
  history?: ReadonlyArray<{ role: string; content: string }>,
): SizeFitExchangeIntentResult {
  const current = detectSingleMessageCore(messageText);
  if (!current.matched) {
    return current;
  }

  // On follow-up item selection (e.g. "Mình muốn đổi size cho món Áo Sơ Mi (Đơn #ORD-...)"),
  // inherit fitDirection / stepCount / explicitTargetSize / measurements from recent user turns if omitted.
  if (
    Array.isArray(history) &&
    history.length > 0 &&
    (current.isFollowUpItemSelection || current.fitDirection === null)
  ) {
    const recentUsers = history
      .filter((h) => h.role === 'user' && typeof h.content === 'string')
      .slice(-4)
      .reverse();

    for (const prev of recentUsers) {
      const prior = detectSingleMessageCore(prev.content);
      if (!prior.matched) continue;
      return {
        ...current,
        fitDirection: current.fitDirection ?? prior.fitDirection,
        stepCount: current.stepCount === 2 ? 2 : prior.stepCount,
        explicitTargetSize: current.explicitTargetSize ?? prior.explicitTargetSize,
        measurements: current.measurements ?? prior.measurements,
      };
    }
  }

  return current;
}

const POLICY_TAG_REMINDER_VI =
  'Lưu ý nhẹ theo chính sách TryVibe Fashion Store: sản phẩm đổi size chỉ cần còn nguyên tem mác, chưa qua giặt ủi hoặc chỉnh sửa ạ.';

function buildOrderTag(orderCode: string | null | undefined): string {
  if (!orderCode || !orderCode.trim()) return '';
  return `#${orderCode.trim().replace(/^#/, '').toUpperCase()}`;
}

/**
 * Grounded natural Vietnamese reply builder for every `SizeExchangeResolutionStatus`.
 * Strictly references real order/stock/window facts from `evaluation.card`,
 * reminds lightly about intact tags/unwashed condition, and NEVER leaks internal tech jargon.
 */
export function buildSizeExchangeReplyVi(
  evaluation: EvaluateSizeExchangeResponse,
  _intent?: SizeFitExchangeIntentResult,
): string {
  const card = evaluation.card;
  const orderTag = buildOrderTag(card.orderCode);
  const productLabel = card.productName?.trim() || 'sản phẩm trong đơn hàng';
  const colorClause = card.colorName?.trim() ? ` màu **${card.colorName.trim()}**` : '';
  const currentSize = card.currentSize?.trim() || '';
  const targetSize = card.targetSize?.trim() || '';
  const windowDays = card.exchangeWindowDays ?? 7;

  switch (card.resolutionStatus) {
    case SizeExchangeResolutionStatus.READY_TO_EXCHANGE: {
      const lines: string[] = [];
      const qtyAvailable = Math.max(0, card.availableQty ?? 0);
      const remainingDaysPart =
        typeof card.remainingReturnDays === 'number' && card.remainingReturnDays >= 0
          ? `còn **${card.remainingReturnDays} ngày** trong hạn đổi **${windowDays} ngày**`
          : `còn trong hạn đổi **${windowDays} ngày**`;
      const deliveredPart =
        typeof card.daysSinceDelivery === 'number'
          ? ` (đã giao **${card.daysSinceDelivery} ngày**, ${remainingDaysPart})`
          : ` (${remainingDaysPart})`;

      lines.push(
        `Dạ, ${BRAND_IDENTITY.aiAssistantName} đã kiểm tra đơn **${orderTag || 'gần nhất của Quý khách'}** và tồn kho thực tế cho **${productLabel}**${colorClause}:`,
      );
      lines.push(
        `• **Đổi kích cỡ khả dụng**: **Size ${currentSize} → Size ${targetSize}** (cùng màu hiện còn **${qtyAvailable} sản phẩm** trong kho${card.remainingExchangeableQty > 0 ? ` · còn **${card.remainingExchangeableQty} sản phẩm** trong đơn đủ điều kiện đổi` : ''})${deliveredPart}.`,
      );
      if (card.priceDifferenceVnd && card.priceDifferenceVnd !== 0) {
        const sign = card.priceDifferenceVnd > 0 ? '+' : '-';
        lines.push(
          `• **Chênh lệch giá niêm yết**: ${sign}${formatVndVi(Math.abs(card.priceDifferenceVnd))}.`,
        );
      }
      if (card.alternativeSizesInStock.length > 0) {
        const altSizes = card.alternativeSizesInStock
          .slice(0, 4)
          .map((s) => `Size ${s.sizeCode} (${s.availableQty} sp)`)
          .join(', ');
        lines.push(`• **Các size khác cùng màu đang sẵn kho**: ${altSizes}.`);
      }
      lines.push(`• ${POLICY_TAG_REMINDER_VI}`);
      lines.push(
        `Quý khách bấm nút **Gửi yêu cầu đổi sang Size ${targetSize}** ngay trên thẻ bên dưới để tạo phiếu đổi size ngay lập tức ạ.`,
      );
      return lines.join('\n');
    }

    case SizeExchangeResolutionStatus.NEEDS_ITEM_SELECTION: {
      const items = card.selectableItems ?? [];
      const lines: string[] = [
        `Dạ, ${BRAND_IDENTITY.aiAssistantName} tìm thấy **${items.length} sản phẩm** đã giao gần đây trong tài khoản của Quý khách đủ điều kiện kiểm tra đổi size:`,
      ];
      for (const item of items.slice(0, 5)) {
        const tag = buildOrderTag(item.orderCode);
        const dateStr = formatDateVi(item.deliveredAt);
        const variant = [
          item.colorName ? `Màu ${item.colorName}` : null,
          `Đã mua: Size ${item.currentSize}`,
        ]
          .filter(Boolean)
          .join(' · ');
        lines.push(
          `• **${item.productName}** (${variant}) — Đơn **${tag}**${dateStr ? ` · Giao ${dateStr}` : ''}`,
        );
      }
      lines.push(`• ${POLICY_TAG_REMINDER_VI}`);
      lines.push(
        'Quý khách vui lòng bấm chọn đúng sản phẩm muốn đổi trên thẻ bên dưới để em kiểm tra tồn kho size mới ngay ạ.',
      );
      return lines.join('\n');
    }

    case SizeExchangeResolutionStatus.TARGET_SIZE_OUT_OF_STOCK: {
      const lines: string[] = [
        `Rất tiếc, ${BRAND_IDENTITY.aiAssistantName} đã kiểm tra kho cho **${productLabel}**${colorClause}${orderTag ? ` (đơn **${orderTag}**)` : ''}: **Size ${targetSize || 'Quý khách cần'}** cùng màu hiện đang **tạm hết hàng** (tồn khả dụng: **0 sản phẩm**).`,
      ];
      if (card.alternativeColorsInStock.length > 0) {
        const altColorsText = card.alternativeColorsInStock
          .slice(0, 4)
          .map((c) => `Màu **${c.colorName}** · Size **${c.sizeCode}** (còn ${c.availableQty} sp)`)
          .join('; ');
        lines.push(
          `• **Màu thay thế cùng mẫu đang sẵn Size ${targetSize}**: ${altColorsText} — Quý khách có thể bấm chọn ngay bên dưới để đổi sang màu này.`,
        );
      }
      if (card.alternativeSizesInStock.length > 0) {
        const altSizesText = card.alternativeSizesInStock
          .slice(0, 4)
          .map((s) => `Size ${s.sizeCode} (${s.availableQty} sp)`)
          .join(', ');
        lines.push(`• **Size lân cận cùng màu đang còn**: ${altSizesText}.`);
      }
      lines.push(
        '• Quý khách cũng có thể bấm **Báo cho tôi khi về hàng** trên thẻ bên dưới hoặc bấm **Nhờ chuyên viên CSKH hỗ trợ** để được tư vấn mẫu tương đương phù hợp ạ.',
      );
      lines.push(`• ${POLICY_TAG_REMINDER_VI}`);
      return lines.join('\n');
    }

    case SizeExchangeResolutionStatus.FREESIZE_OR_BOUNDARY: {
      const lines: string[] = [];
      if (card.isFreeSize) {
        lines.push(
          `Dạ, **${productLabel}**${colorClause}${orderTag ? ` (đơn **${orderTag}**)` : ''} là thiết kế **Freesize (một kích cỡ duy nhất)** nên hiện không có bậc size lớn hơn hay nhỏ hơn để đổi trên cùng mẫu.`,
        );
      } else {
        const edgeVi =
          card.boundaryDirection === 'MIN'
            ? 'kích cỡ nhỏ nhất'
            : 'kích cỡ lớn nhất';
        lines.push(
          `Dạ, **${productLabel}**${colorClause}${orderTag ? ` (đơn **${orderTag}**)` : ''} **Size ${currentSize}** hiện đã là **${edgeVi}** trong dải size của mẫu này nên không còn bậc size tiếp theo để đổi.`,
        );
      }
      lines.push(
        `• Quý khách có thể bấm **Nhờ chuyên viên CSKH hỗ trợ** để chuyên viên ${BRAND_IDENTITY.fullName} tư vấn đổi sang mẫu tương đương có phom dáng vừa vặn hơn (với điều kiện sản phẩm còn nguyên tem mác, chưa qua giặt ủi ạ).`,
      );
      return lines.join('\n');
    }

    case SizeExchangeResolutionStatus.OUT_OF_EXCHANGE_WINDOW: {
      const daysSince = card.daysSinceDelivery;
      const overdue =
        typeof card.remainingReturnDays === 'number' && card.remainingReturnDays < 0
          ? Math.abs(card.remainingReturnDays)
          : typeof daysSince === 'number' && daysSince > windowDays
            ? daysSince - windowDays
            : null;
      const within365Warranty = typeof daysSince !== 'number' || daysSince <= 365;
      const orderHref = card.orderCode
        ? `/don-hang/${encodeURIComponent(card.orderCode.trim())}`
        : '/don-hang';
      const lines: string[] = [
        `Rất tiếc, đơn hàng **${orderTag || 'của Quý khách'}** (${productLabel}) hiện **đã quá hạn đổi size${overdue ? ` ${overdue} ngày` : ''}** theo chính sách của ${BRAND_IDENTITY.fullName}.`,
        `• **Thời hạn áp dụng**: ${typeof daysSince === 'number' ? `Đơn đã giao **${daysSince} ngày**, ` : ''}vượt quá hạn đổi **${windowDays} ngày** kể từ ngày giao hàng thành công (${windowDays >= 14 ? 'hạng thành viên VIP 14 ngày' : 'tiêu chuẩn 7 ngày · VIP 14 ngày'}).`,
        within365Warranty
          ? `• **Đặc quyền Bảo hành 365 ngày miễn phí (\`WARRANTY_REPAIR\`)**: Nếu sản phẩm phát sinh lỗi kỹ thuật về **đường may, khóa kéo, cúc hoặc phụ kiện kim loại**, Quý khách vẫn được **bảo hành sửa chữa miễn phí trong 365 ngày** ngay tại mục **Chi tiết đơn hàng** (${orderHref}) hoặc bấm **Nhờ chuyên viên CSKH hỗ trợ** ạ.`
          : '• Hệ thống chưa thể tạo yêu cầu đổi size tự động cho đơn đã quá hạn. Nếu Quý khách cần kiểm tra hỗ trợ chỉnh sửa phom dáng hoặc xem xét ngoại lệ, Quý khách có thể bấm **Nhờ chuyên viên CSKH hỗ trợ** ạ.',
      ];
      return lines.join('\n');
    }

    case SizeExchangeResolutionStatus.ALREADY_HAS_ACTIVE_RMA: {
      const rmaCodeText = card.existingRmaCode?.trim()
        ? ` (**${card.existingRmaCode.trim()}**${card.existingRmaStatus ? ` · ${card.existingRmaStatus}` : ''})`
        : '';
      const orderHref = card.orderCode
        ? `/don-hang/${encodeURIComponent(card.orderCode.trim())}`
        : '/don-hang';
      return [
        `Dạ, đơn hàng **${orderTag || 'của Quý khách'}** (${productLabel}) hiện **đã có yêu cầu đổi trả đang xử lý**${rmaCodeText} trên hệ thống nên chưa thể tạo thêm yêu cầu trùng lặp.`,
        `• Quý khách có thể theo dõi tiến độ xử lý chi tiết trực tiếp tại mục **Chi tiết đơn hàng** (${orderHref}) hoặc trên thẻ bên dưới ạ.`,
      ].join('\n');
    }

    case SizeExchangeResolutionStatus.ORDER_NOT_DELIVERED: {
      return [
        `Dạ, đơn hàng **${orderTag || 'của Quý khách'}** hiện **chưa giao hàng thành công** nên chưa mở quy trình đổi size sau khi nhận hàng.`,
        `• Sau khi nhận và thử sản phẩm, nếu thấy hơi chật hoặc rộng, Quý khách chỉ cần nhắn lại ${BRAND_IDENTITY.aiAssistantName} trong vòng **14 ngày** khi sản phẩm còn nguyên tem mác, chưa qua giặt ủi để em kiểm tra tồn kho và hỗ trợ đổi size ngay ạ.`,
        '• Trường hợp Quý khách muốn kiểm tra điều chỉnh đơn trước khi xuất kho, Quý khách có thể bấm **Nhờ chuyên viên CSKH hỗ trợ** ạ.',
      ].join('\n');
    }

    case SizeExchangeResolutionStatus.NO_DELIVERED_ORDERS:
    default: {
      return [
        `Dạ, ${BRAND_IDENTITY.aiAssistantName} đã kiểm tra nhưng hiện chưa ghi nhận đơn hàng nào ở trạng thái đã giao thành công trong tài khoản hiện tại của Quý khách để thực hiện đổi size.`,
        '• Nếu Quý khách đặt mua bằng **tài khoản/email khác** hoặc **đặt hàng không đăng nhập**, Quý khách vui lòng đăng nhập đúng tài khoản đã mua hoặc gửi trực tiếp **mã đơn hàng (#ORD-...)** / **mã biên lai (BL-...)** để em hỗ trợ tra cứu ngay ạ.',
        `• ${POLICY_TAG_REMINDER_VI}`,
      ].join('\n');
    }
  }
}

/**
 * Grounded polite reply for unauthenticated Storefront guests asking to exchange size.
 * Invites sign-in OR `#ORD-...` / `BL-...` without demanding defect photos or escalating prematurely.
 */
export function buildGuestSizeExchangeReplyVi(
  intent?: SizeFitExchangeIntentResult,
): string {
  const itemHint = intent?.productKeyword ? ` cho **${intent.productKeyword}**` : '';
  const sizeHint = intent?.explicitTargetSize
    ? ` sang **Size ${intent.explicitTargetSize}**`
    : intent?.fitDirection === SizeExchangeFitDirection.LARGER
      ? ' sang **size lớn hơn**'
      : intent?.fitDirection === SizeExchangeFitDirection.SMALLER
        ? ' sang **size nhỏ hơn**'
        : '';

  return [
    `Dạ, ${BRAND_IDENTITY.aiAssistantName} sẵn sàng hỗ trợ Quý khách kiểm tra đổi size${itemHint}${sizeHint} ngay tại ${BRAND_IDENTITY.fullName}!`,
    '• **Cách nhanh nhất**: Quý khách vui lòng **đăng nhập tài khoản đã mua hàng** để em tự động đối chiếu đơn hàng đã giao và kiểm tra tồn kho size mới ngay lập tức.',
    '• **Nếu đặt hàng không đăng nhập**: Quý khách có thể cung cấp trực tiếp **mã đơn hàng (#ORD-...)** hoặc **mã biên lai (BL-...)** ngay trong khung chat để em kiểm tra điều kiện đổi size giúp mình ạ.',
    `• ${POLICY_TAG_REMINDER_VI} Thời hạn đổi size áp dụng đồng nhất là **14 ngày** kể từ ngày giao hàng thành công (riêng tất/vớ, quần lót boxer và nước hoa EDP không áp dụng đổi trả; hàng giảm giá từ 20% hỗ trợ đổi size cùng mã).`,
  ].join('\n');
}

/**
 * Converts a validated `SizeExchangeCandidateCard` into the lightweight
 * `SizeExchangeSessionContext` stored on `chat_sessions` for Admin `:3001` & `@TryVibe AI` whisper.
 */
export function toSizeExchangeSessionContext(
  card: SizeExchangeCandidateCard,
  nowIso: string = new Date().toISOString(),
): SizeExchangeSessionContext {
  return SizeExchangeSessionContextSchema.parse({
    orderCode: card.orderCode ?? null,
    productName: card.productName ?? null,
    colorName: card.colorName ?? null,
    currentSize: card.currentSize ?? null,
    targetSize: card.targetSize ?? null,
    targetAvailableQty:
      typeof card.availableQty === 'number' && Number.isFinite(card.availableQty)
        ? Math.max(0, Math.round(card.availableQty))
        : null,
    resolutionStatus: card.resolutionStatus,
    rmaCode: card.submittedRmaCode ?? card.existingRmaCode ?? null,
    rmaStatus: card.submittedRmaStatus ?? card.existingRmaStatus ?? null,
    remainingReturnDays:
      typeof card.remainingReturnDays === 'number' ? card.remainingReturnDays : null,
    daysSinceDelivery:
      typeof card.daysSinceDelivery === 'number' ? card.daysSinceDelivery : null,
    exchangeWindowDays:
      typeof card.exchangeWindowDays === 'number' ? card.exchangeWindowDays : 7,
    fitDirection: card.fitDirection ?? null,
    updatedAt: nowIso,
  });
}
