import {
  ChatModelRoutingTier,
  ConversationalIntentCategory,
  foldVietnamese,
} from '@atelier/contracts';

export interface ConversationalHistoryTurn {
  role?: string;
  senderType?: string;
  content?: string;
  text?: string;
}

export interface ConversationalIntentResult {
  intent: ConversationalIntentCategory;
  isSmallTalk: boolean;
  confidence: number;
  matchedSignals: string[];
  hasMixedBusinessIntent: boolean;
  recommendedRoutingTierHint: ChatModelRoutingTier;
}

export type BodyMetricOutlierKind = 'TALL_SLIM' | 'SHORT_CURVY' | 'NONE';

export type AlphaSizeCode = 'XS' | 'S' | 'M' | 'L' | 'XL';

export interface BodyMetricOutlierInput {
  heightCm?: number | null;
  weightKg?: number | null;
}

export interface BodyMetricOutlierAssessment {
  isOutlier: boolean;
  kind: BodyMetricOutlierKind;
  bmi: number | null;
  heightTierIndex: number;
  weightTierIndex: number;
  tierDelta: number;
  signedTierDelta: number;
  minSafeAlphaSize: AlphaSizeCode | null;
  guidanceSummaryVi: string;
}

export interface ExtractedBodyMetrics {
  heightCm: number | null;
  weightKg: number | null;
}

const SMALL_TALK_INTENT_SET = new Set<string>([
  ConversationalIntentCategory.SMALL_TALK_GREETING,
  ConversationalIntentCategory.SMALL_TALK_THANKS_ACK,
  ConversationalIntentCategory.SMALL_TALK_FAREWELL,
]);

export function isSmallTalkIntent(
  intent: ConversationalIntentCategory | string | null | undefined,
): boolean {
  if (!intent) return false;
  return SMALL_TALK_INTENT_SET.has(String(intent).trim().toUpperCase());
}

function foldViIntentText(input: string): string {
  return foldVietnamese(input)
    .replace(/[^a-z0-9\s.,/-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripPunctuationForSmallTalk(folded: string): string {
  return folded
    .replace(/[.,!?;:/-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// ---------------------------------------------------------------------------
// Business Intent Detectors (Always take precedence over greeting prefixes)
// ---------------------------------------------------------------------------

const ORDER_CODE_SIGNAL_RE =
  /\b(?:ord|bl|tx|rma|inv)-[a-z0-9][a-z0-9-]{1,}\b|\b1c26ttr[a-z0-9]*\b/i;

const ORDER_OR_RMA_ACTION_RE =
  /\b(?:kiem\s+tra\s+don|tra\s+cuu\s+don|don\s+hang\s+(?:cua|nay|so|ma|da|chua|bi|toi|minh)|ma\s+don(?:\s+hang)?|van\s+don|trang\s+thai\s+don|don\s+giao\s+den\s+dau|chua\s+nhan\s+duoc\s+(?:hang|don)|huy\s+don|doi\s+size\s+(?:don|cho\s+don|giup|san\s+pham\s+vua)|muon\s+doi\s+(?:size|hang|tra)|can\s+doi\s+(?:size|hang|tra)|tra\s+hang\s+don|yeu\s+cau\s+(?:doi|tra|hoan|rma)|hoan\s+tien\s+(?:don|cho)|bi\s+rach|bung\s+chi|san\s+pham\s+loi|hang\s+loi|giao\s+nham|giao\s+sai|thieu\s+hang|bien\s+lai|da\s+chuyen\s+khoan|bi\s+tru\s+tien|doi\s+soat|khieu\s+nai|gap\s+nhan\s+vien|noi\s+chuyen\s+voi\s+nhan\s+vien|nhan\s+vien\s+cskh|chuyen\s+vien\s+cskh|ho\s+tro\s+truc\s+tiep|ma\s+otp|xac\s+minh\s+don|vua\s+nhan\s+(?:ao|vay|dam|quan|hang))\b/i;

const POLICY_OR_STORE_FAQ_RE =
  /\b(?:chinh\s+sach|quy\s+dinh|bao\s+hanh|365\s+ngay|phi\s+ship|phi\s+van\s+chuyen|freeship|50k|50\.?000|mien\s+phi\s+van\s+chuyen|van\s+chuyen|giao\s+hang\s+(?:bao\s+lau|toan\s+quoc|hoa\s+toc|nhanh)|giao\s+hoa\s+toc|bao\s+lau\s+nhan\s+duoc|thanh\s+toan(?:\s+(?:cod|vietqr|khi\s+nhan))?|cod\b|vietqr|hoa\s+don\s+(?:dien\s+tu|do|vat|gtgt)|thanh\s+vien|hang\s+vip|loyalty|tich\s+diem|quyen\s+loi\s+(?:hang|vip|thanh\s+vien)|sleeping|member|bronze|silver|gold|platinum|diamond|vi\s+uu\s+dai|uu\s+dai|khuyen\s+mai|voucher|ma\s+giam\s+gia|giam\s+gia|bao\s+mat|rieng\s+tu|xoa\s+anh|15\s+phut|may\s+do|showroom|dia\s+chi\s+(?:shop|cua\s+hang)|gio\s+mo\s+cua|ban\s+la\s+ai|tryvibe\s+la\s+gi|gioi\s+thieu\s+ve|doi\s+tra\s+(?:bao\s+nhieu\s+ngay|may\s+ngay|the\s+nao|ra\s+sao|duoc\s+khong)|doi\s+size\s+(?:bao\s+nhieu\s+ngay|may\s+ngay|mat\s+phi\s+khong|the\s+nao)|chi\s+phi\s+doi\s+size)\b/i;

const SIZE_OR_BODY_SIGNAL_RE =
  /\b(?:size|co\s+nao|kich\s+co|bang\s+size|tu\s+van\s+size|chon\s+size|mac\s+(?:size|co)\s*(?:gi|nao|vua)|mac\s+(?:co\s+)?vua|co\s+vua\s+(?:khong|ko|k)|vua\s+(?:khong|ko|k|voi\s+(?:minh|toi|em|dang))|mac\s+(?:chat|rong)|bi\s+(?:chat|rong)|chat\s+(?:vai|nguc|eo|tay|khong|ko)|rong\s+(?:vai|nguc|eo|tay|khong|ko)|ngan\s+tay|coc\s+tay|dai\s+tay|dai\s+ao|ngan\s+ao|so\s+do|chieu\s+cao|can\s+nang|dang\s+nguoi|than\s+hinh|vong\s+(?:eo|nguc|hong|1|2|3)|rong\s+vai|thu\s+do|try[\s-]?on|tryon|phong\s+thu\s+do|len\s+dang|mac\s+thu|co\s+gian|dang\s+(?:suong|om|rong)|phom\s+(?:nay|gi|rong|om|suong)|form\s+(?:nay|gi|rong|om|suong)|oversized|relaxed|tailored)\b|\b1m\d{1,2}\b|\b1[.,]\d{1,2}\s*m\b|\b(?:1[3-9]\d|2[0-2]\d)\s*cm\b|\b(?:[3-9]\d|1[0-7]\d)\s*(?:kg|can)\b/i;

const PRODUCT_CATALOG_SIGNAL_RE =
  /\b(?:blazer|so\s+mi|ao\s+khoac|ao\s+kieu|ao\s+phong|ao\s+thun|ao\s+polo|polo|henley|hoodie|bomber|ao\s+len|cardigan|trench|tweed|quan\s+tay|quan\s+au|quan\s+jeans|quan\s+bo|quan\s+dai|quan\s+short|cargo|jogger|culottes|giay\s+loafer|sneaker|dep\s+eva|nuoc\s+hoa|dau\s+thom|edp|balo|vi\s+da|that\s+lung|boxer|tat\s+nam|non\s+ket|linen|coolmax|oxford|pique|ripstop|cotton|len\s+merino|merino|denim|gabardine|san\s+pham|mau\s+(?:nay|nao|gi|khac|moi|ban\s+chay)|ao\s+nay|quan\s+nay|giay\s+nay|chai\s+nay|cai\s+dang\s+xem|con\s+hang|con\s+size|het\s+hang|ton\s+kho|gia\s+bao\s+nhieu|bao\s+nhieu\s+tien|gia\s+sao|co\s+mau|mau\s+sac|chat\s+lieu|chat\s+vai|vai\s+gi|giat\s+may|giat\s+tay|giat\s+kho|bao\s+quan|tim\s+(?:ao|quan|giay|dep|balo|vi|nuoc\s+hoa|mau|blazer|san\s+pham))\b/i;

const GENERAL_STYLING_SIGNAL_RE =
  /\b(?:phoi\s+do|mix\s*(?:&|va)?\s*match|combo\s+set|combo|set\s+do|outfit|mac\s+di\s+(?:lam|tiec|choi|cuoi|bien|du\s+lich|hen\s+ho|su\s+kien)|di\s+tiec|du\s+tiec|di\s+lam|cong\s+so|dao\s+pho|cuoi\s+tuan|di\s+cuoi|su\s+kien|gala|hen\s+ho|du\s+lich|tu\s+van\s+(?:trang\s+phuc|phoi\s+do|mac\s+dep|do)|goi\s+y\s+(?:trang\s+phuc|phoi\s+do|do|mau|set)|phong\s+cach|style|thanh\s+lich|toi\s+gian|minimalist|ngan\s+sach|duoi\s+\d+(?:[.,]\d+)?\s*(?:trieu|tr|k|nghin|ngan|d|vnd))\b/i;

// ---------------------------------------------------------------------------
// Pure Small-Talk Patterns (Matched ONLY when NO business signal is present)
// ---------------------------------------------------------------------------

const GREETING_OPENING_PREFIX_RE =
  /^(?:xin\s+chao|chao(?:\s+buoi\s+(?:sang|trua|chieu|toi))?|hello|helo+|hi+|hey+|alo+|good\s+(?:morning|afternoon|evening)|shop\s+oi|ad\s+oi|admin\s+oi|ban\s+oi|em\s+oi|chi\s+oi|anh\s+oi)\b/i;

const RAW_VN_GARMENT_NOUN_RE =
  /(?<![\p{L}\p{N}])(?:áo|quần|giày|dép|balo|ví)(?![\p{L}\p{N}])/iu;

const PURE_GREETING_RE =
  /^(?:(?:da|vang|u|um|uhm|a|oi|nay|ne|e)\s+)*(?:xin\s+chao|chao(?:\s+buoi\s+(?:sang|trua|chieu|toi))?|hello|helo+|hi+|hey+|alo+|good\s+(?:morning|afternoon|evening)|co\s+ai(?:\s+(?:truc|o\s+do|ho\s+tro))?\s+(?:khong|ko|k)|shop(?:\s+oi)?(?:\s+co\s+ai\s+(?:truc|o\s+do)\s+(?:khong|ko|k))?|ad(?:\s+oi)?|admin(?:\s+oi)?|ban(?:\s+oi)?|tryvibe(?:\s+oi)?)(?:\s+(?:ban|bn|b|shop|cua\s+hang|ad|admin|em|chi|anh|tryvibe|ai|bot|oi|a|nhe|nha|nhi|ne|nay|co\s+ai\s+(?:truc|o\s+do)\s+(?:khong|ko|k)|co\s+do\s+(?:khong|ko|k)|co\s+hoat\s+dong\s+(?:khong|ko|k)|cho\s+(?:minh|toi|em)\s+hoi\s+(?:xiu|chut|ti)(?:\s+duoc\s+(?:khong|ko|k))?|minh\s+hoi\s+(?:xiu|chut|ti)(?:\s+duoc\s+(?:khong|ko|k))?))*$/i;

const PURE_PRESENCE_CHECK_RE =
  /^(?:(?:shop|ad|admin|ban|tryvibe)\s+)?(?:(?:co\s+ai(?:\s+(?:truc|o\s+do|dang\s+truc|ho\s+tro))?\s+(?:khong|ko|k))|(?:cho\s+(?:minh|toi|em)\s+hoi\s+(?:mot\s+)?(?:xiu|chut|ti)(?:\s+duoc\s+(?:khong|ko|k))?))(?:\s+(?:a|nhi|nhe|nha|shop|ban|oi))*$/i;

const PURE_THANKS_ACK_TOKEN_RE =
  /^(?:(?:da|vang|vay|ok|oke|okay|oki|u|um|uhm|ro\s+roi|hieu\s+roi|da\s+hieu|minh\s+hieu\s+roi|toi\s+hieu\s+roi|em\s+hieu\s+roi|duoc\s+roi|dc\s+roi|tuyet\s+voi|qua\s+on|hay\s+qua|cam\s+on|thank\s+you|thanks|thank|tks|ty|thx|ban|bn|b|shop|ad|admin|em|chi|anh|tryvibe|ai|nhieu|rat\s+nhieu|lam|a|nhe|nha|nhi|ne|nhen|thoi)(?:\s+|$))+$/i;

const HAS_THANKS_ACK_CORE_RE =
  /\b(?:da|vang|ok|oke|okay|oki|u|um|uhm|ro\s+roi|hieu\s+roi|da\s+hieu|duoc\s+roi|dc\s+roi|tuyet\s+voi|qua\s+on|hay\s+qua|cam\s+on|thank\s+you|thanks|thank|tks|ty|thx)\b/i;

const PURE_FAREWELL_TOKEN_RE =
  /^(?:(?:da|vang|vay|ok|oke|okay|cam\s+on|thanks|thank\s+you|chao|tam\s+biet|bye|byebye|goodbye|good\s+bye|see\s+you|later|hen\s+gap\s+lai|chuc|ngu\s+ngon|mot\s+ngay|tot\s+lanh|vui\s+ve|pp|ban|bn|b|shop|ad|admin|em|chi|anh|tryvibe|ai|nhieu|a|nhe|nha|nhi|ne|thoi)(?:\s+|$))+$/i;

const HAS_FAREWELL_CORE_RE =
  /\b(?:tam\s+biet|bye|byebye|goodbye|good\s+bye|see\s+you|hen\s+gap\s+lai|ngu\s+ngon|pp)\b/i;

/**
 * Classifies a customer message into a canonical `ConversationalIntentCategory`
 * BEFORE RAG retrieval and BEFORE product search.
 *
 * ANTI-FALSE-POSITIVE RULE:
 * Any message combining a greeting/thanks prefix with a real business question
 * (product, size, order, RMA, policy, or styling) is ALWAYS classified as the
 * corresponding business intent (`isSmallTalk: false`, `hasMixedBusinessIntent: true`).
 */
export function classifyConversationalIntent(
  messageText: string,
  _history?: readonly ConversationalHistoryTurn[],
): ConversationalIntentResult {
  const raw = typeof messageText === 'string' ? messageText.trim() : '';
  const folded = foldViIntentText(raw);
  const cleanTokens = stripPunctuationForSmallTalk(folded);

  if (!cleanTokens) {
    return {
      intent: ConversationalIntentCategory.SMALL_TALK_GREETING,
      isSmallTalk: true,
      confidence: 0.9,
      matchedSignals: ['EMPTY_INPUT_GREETING'],
      hasMixedBusinessIntent: false,
      recommendedRoutingTierHint: ChatModelRoutingTier.TIER_0_SOCIAL,
    };
  }

  const matchedSignals: string[] = [];
  const hasGreetingPrefix = GREETING_OPENING_PREFIX_RE.test(cleanTokens);

  const hasOrderCode = ORDER_CODE_SIGNAL_RE.test(folded);
  const hasOrderOrRmaAction = ORDER_OR_RMA_ACTION_RE.test(cleanTokens);
  const hasPolicyFaq = POLICY_OR_STORE_FAQ_RE.test(cleanTokens);
  const hasSizeOrBody = SIZE_OR_BODY_SIGNAL_RE.test(folded);
  const hasProductCatalog =
    PRODUCT_CATALOG_SIGNAL_RE.test(cleanTokens) || RAW_VN_GARMENT_NOUN_RE.test(raw);
  const hasGeneralStyling = GENERAL_STYLING_SIGNAL_RE.test(cleanTokens);

  if (hasOrderCode) matchedSignals.push('ORDER_OR_RECEIPT_CODE');
  if (hasOrderOrRmaAction) matchedSignals.push('ORDER_OR_RMA_ACTION');
  if (hasPolicyFaq) matchedSignals.push('POLICY_OR_STORE_FAQ');
  if (hasSizeOrBody) matchedSignals.push('SIZE_OR_BODY_METRICS');
  if (hasProductCatalog) matchedSignals.push('PRODUCT_OR_CATALOG');
  if (hasGeneralStyling) matchedSignals.push('OCCASION_OR_STYLING');

  const hasAnyBusinessSignal = matchedSignals.length > 0;

  if (hasAnyBusinessSignal) {
    // 1. Order / RMA / Payment / Live support takes highest priority when explicit
    //    order code or active post-purchase issue is present.
    if (hasOrderCode || hasOrderOrRmaAction) {
      return {
        intent: ConversationalIntentCategory.ORDER_OR_RMA_SUPPORT,
        isSmallTalk: false,
        confidence: hasOrderCode ? 0.98 : 0.92,
        matchedSignals,
        hasMixedBusinessIntent: hasGreetingPrefix,
        recommendedRoutingTierHint: ChatModelRoutingTier.TIER_1_FAST,
      };
    }

    // 2. Product / Size / Fit / Measurements / Fabric care
    if (hasSizeOrBody || hasProductCatalog) {
      return {
        intent: ConversationalIntentCategory.PRODUCT_OR_SIZE_INQUIRY,
        isSmallTalk: false,
        confidence: hasSizeOrBody ? 0.94 : 0.9,
        matchedSignals,
        hasMixedBusinessIntent: hasGreetingPrefix,
        recommendedRoutingTierHint: ChatModelRoutingTier.TIER_1_FAST,
      };
    }

    // 3. Store Policy / Shipping / Payment / VIP FAQ
    if (hasPolicyFaq) {
      return {
        intent: ConversationalIntentCategory.POLICY_OR_STORE_FAQ,
        isSmallTalk: false,
        confidence: 0.92,
        matchedSignals,
        hasMixedBusinessIntent: hasGreetingPrefix,
        recommendedRoutingTierHint: ChatModelRoutingTier.TIER_1_FAST,
      };
    }

    // 4. General Occasion / Outfit / Budget Styling
    return {
      intent: ConversationalIntentCategory.GENERAL_STYLING_INQUIRY,
      isSmallTalk: false,
      confidence: 0.9,
      matchedSignals,
      hasMixedBusinessIntent: hasGreetingPrefix,
      recommendedRoutingTierHint: ChatModelRoutingTier.TIER_1_FAST,
    };
  }

  // Pure Small-Talk checks (only reachable when ZERO business signals matched)
  const wordCount = cleanTokens.split(' ').filter(Boolean).length;
  if (wordCount <= 12) {
    if (
      PURE_FAREWELL_TOKEN_RE.test(cleanTokens) &&
      HAS_FAREWELL_CORE_RE.test(cleanTokens)
    ) {
      return {
        intent: ConversationalIntentCategory.SMALL_TALK_FAREWELL,
        isSmallTalk: true,
        confidence: 0.96,
        matchedSignals: ['PURE_FAREWELL'],
        hasMixedBusinessIntent: false,
        recommendedRoutingTierHint: ChatModelRoutingTier.TIER_0_SOCIAL,
      };
    }

    if (PURE_GREETING_RE.test(cleanTokens) || PURE_PRESENCE_CHECK_RE.test(cleanTokens)) {
      return {
        intent: ConversationalIntentCategory.SMALL_TALK_GREETING,
        isSmallTalk: true,
        confidence: 0.96,
        matchedSignals: ['PURE_GREETING'],
        hasMixedBusinessIntent: false,
        recommendedRoutingTierHint: ChatModelRoutingTier.TIER_0_SOCIAL,
      };
    }

    if (
      PURE_THANKS_ACK_TOKEN_RE.test(cleanTokens) &&
      HAS_THANKS_ACK_CORE_RE.test(cleanTokens)
    ) {
      return {
        intent: ConversationalIntentCategory.SMALL_TALK_THANKS_ACK,
        isSmallTalk: true,
        confidence: 0.95,
        matchedSignals: ['PURE_THANKS_OR_ACK'],
        hasMixedBusinessIntent: false,
        recommendedRoutingTierHint: ChatModelRoutingTier.TIER_0_SOCIAL,
      };
    }
  }

  // Fallback for unrecognized non-small-talk messages: never silently swallow as small talk
  return {
    intent: ConversationalIntentCategory.GENERAL_STYLING_INQUIRY,
    isSmallTalk: false,
    confidence: 0.65,
    matchedSignals: ['UNMATCHED_BUSINESS_FALLBACK'],
    hasMixedBusinessIntent: hasGreetingPrefix,
    recommendedRoutingTierHint: ChatModelRoutingTier.TIER_1_FAST,
  };
}

// ---------------------------------------------------------------------------
// Just-in-Time Context Injection Gates
// ---------------------------------------------------------------------------

const SAVED_BODY_PROFILE_NEED_RE =
  /\b(?:size|co\s+nao|kich\s+co|chon\s+size|tu\s+van\s+size|bang\s+size|mac\s+(?:size|co)\s*(?:gi|nao|vua)|mac\s+(?:co\s+)?vua|co\s+vua\s+(?:khong|ko|k)|vua\s+(?:khong|ko|k|voi\s+(?:minh|toi|em|dang))|mac\s+chat|mac\s+rong|bi\s+chat|bi\s+rong|chat\s+(?:vai|nguc|eo|tay|khong|ko)|rong\s+(?:vai|nguc|eo|tay|khong|ko)|ngan\s+tay|coc\s+tay|dai\s+tay|dai\s+ao|ngan\s+ao|om\s+sat|dang\s+(?:om|rong|suong|nguoi|minh|toi|em)|so\s+do|chieu\s+cao|can\s+nang|body\s+profile|than\s+hinh|cao\s+gay|nguoi\s+(?:cao|gay|beo|tron|nho)|vong\s+(?:eo|nguc|hong|1|2|3)|rong\s+vai|thu\s+do|try[\s-]?on|tryon|phong\s+thu\s+do|len\s+dang|mac\s+thu|phom\s+(?:nay|gi|rong|om|suong)\s+(?:hop|vua|mac)|form\s+(?:nay|gi|rong|om|suong)\s+(?:hop|vua|mac))\b|\b1m\d{1,2}\b|\b1[.,]\d{1,2}\s*m\b|\b(?:1[3-9]\d|2[0-2]\d)\s*cm\b|\b(?:[3-9]\d|1[0-7]\d)\s*(?:kg|can)\b/i;

/**
 * Returns `true` ONLY when the customer's message genuinely asks about size,
 * fit, tight/loose comfort, body measurements, or virtual try-on.
 * Always returns `false` on small-talk turns.
 */
export function shouldInjectSavedBodyProfile(
  messageText: string,
  intent?: ConversationalIntentCategory | string | null,
): boolean {
  const effectiveIntent = intent ?? classifyConversationalIntent(messageText).intent;
  if (isSmallTalkIntent(effectiveIntent)) {
    return false;
  }
  const folded = foldViIntentText(messageText);
  if (!folded) {
    return false;
  }
  return SAVED_BODY_PROFILE_NEED_RE.test(folded);
}

const AMBIENT_PRODUCT_DEICTIC_RE =
  /\b(?:(?:mau|ao|vay|dam|quan|san\s+pham|chiec|mon|set|bo|blazer|so\s+mi|cardigan|khoac|chan\s+vay|item|product|phom|form)\s+(?:nay|dang\s+xem|o\s+day|tren\s+man\s+hinh|hien\s+tai)|(?:cai|con|em)\s+(?:nay|dang\s+xem)|dang\s+xem\s+(?:nay|day|o\s+day|co|gia|size|mau)|trang\s+san\s+pham\s+nay|this\s+(?:item|product|blazer|shirt|dress|coat|one))\b/i;

/**
 * Returns `true` ONLY on an explicit PDP product action or when the customer's
 * message contains Vietnamese/English deictic references to the currently viewed
 * product (e.g. `"mẫu này"`, `"áo này"`, `"váy này"`, `"sản phẩm này"`, `"cái đang xem"`).
 */
export function shouldInjectAmbientProduct(
  messageText: string,
  intent?: ConversationalIntentCategory | string | null,
  explicitProductAction = false,
): boolean {
  if (explicitProductAction === true) {
    return true;
  }
  const effectiveIntent = intent ?? classifyConversationalIntent(messageText).intent;
  if (isSmallTalkIntent(effectiveIntent)) {
    return false;
  }
  const folded = foldViIntentText(messageText);
  if (!folded) {
    return false;
  }
  return AMBIENT_PRODUCT_DEICTIC_RE.test(folded);
}

// ---------------------------------------------------------------------------
// Body Metric Extraction & Outlier Proportion Evaluator (Tall-Slim / Short-Curvy)
// ---------------------------------------------------------------------------

/**
 * Extracts height (cm) and weight (kg) from free-form Vietnamese or English text
 * (e.g. `"1m90"`, `"1m9"`, `"190cm"`, `"1,85m"`, `"52kg"`, `"52 cân"`).
 */
export function extractBodyMetricsFromText(text: string): ExtractedBodyMetrics {
  const folded = foldViIntentText(text);
  if (!folded) {
    return { heightCm: null, weightKg: null };
  }

  let heightCm: number | null = null;
  let weightKg: number | null = null;

  const cmMatch = /\b(1[3-9]\d|2[0-2]\d)\s*cm\b/i.exec(folded);
  if (cmMatch) {
    heightCm = Number(cmMatch[1]);
  } else {
    const meterCompactMatch = /\b([12])m(\d{1,2})\b/i.exec(folded);
    if (meterCompactMatch) {
      const meters = Number(meterCompactMatch[1]);
      const fracRaw = meterCompactMatch[2];
      const cmFrac = fracRaw.length === 1 ? Number(fracRaw) * 10 : Number(fracRaw);
      const computed = meters * 100 + cmFrac;
      if (computed >= 130 && computed <= 225) {
        heightCm = computed;
      }
    } else {
      const meterDecimalMatch = /\b([12])[.,](\d{1,2})\s*m\b/i.exec(folded);
      if (meterDecimalMatch) {
        const meters = Number(meterDecimalMatch[1]);
        const fracRaw = meterDecimalMatch[2];
        const cmFrac = fracRaw.length === 1 ? Number(fracRaw) * 10 : Number(fracRaw);
        const computed = meters * 100 + cmFrac;
        if (computed >= 130 && computed <= 225) {
          heightCm = computed;
        }
      }
    }
  }

  const kgMatch = /\b([3-9]\d|1[0-7]\d)(?:[.,]\d)?\s*(?:kg|ky|ki|can)\b/i.exec(folded);
  if (kgMatch) {
    weightKg = Math.round(Number(kgMatch[1]));
  } else {
    const nangMatch = /\bnang\s+([3-9]\d|1[0-7]\d)\b/i.exec(folded);
    if (nangMatch) {
      weightKg = Number(nangMatch[1]);
    }
  }

  return { heightCm, weightKg };
}

const ALPHA_LADDER: readonly AlphaSizeCode[] = ['XS', 'S', 'M', 'L', 'XL'] as const;

function resolveHeightTierIndex(heightCm: number): number {
  if (heightCm < 156) return 0; // XS
  if (heightCm <= 162) return 1; // S
  if (heightCm <= 169) return 2; // M
  if (heightCm <= 176) return 3; // L
  if (heightCm <= 182) return 4; // XL
  return 5; // Tall > 182cm (requires XL or relaxed L+ sleeve/length check)
}

function resolveWeightTierIndex(weightKg: number): number {
  if (weightKg < 46) return 0; // XS
  if (weightKg <= 52) return 1; // S
  if (weightKg <= 59) return 2; // M
  if (weightKg <= 67) return 3; // L
  if (weightKg <= 76) return 4; // XL
  return 5; // Plus > 76kg
}

function tierIndexToAlphaSize(index: number): AlphaSizeCode {
  const clamped = Math.max(0, Math.min(ALPHA_LADDER.length - 1, Math.round(index)));
  return ALPHA_LADDER[clamped] ?? 'M';
}

/**
 * Evaluates whether a customer's height/weight proportions represent a sizing outlier
 * (`TALL_SLIM` such as `190cm / 52kg`, or `SHORT_CURVY` such as `155cm / 72kg`) where
 * naive weight-only or height-only size lookup would fail (too short sleeves/length or
 * tight chest/waist).
 */
export function evaluateBodyMetricOutlier(
  input: BodyMetricOutlierInput,
): BodyMetricOutlierAssessment {
  const heightCm =
    typeof input.heightCm === 'number' && Number.isFinite(input.heightCm)
      ? input.heightCm
      : null;
  const weightKg =
    typeof input.weightKg === 'number' && Number.isFinite(input.weightKg)
      ? input.weightKg
      : null;

  if (
    heightCm === null ||
    weightKg === null ||
    heightCm < 120 ||
    heightCm > 230 ||
    weightKg < 25 ||
    weightKg > 200
  ) {
    return {
      isOutlier: false,
      kind: 'NONE',
      bmi: null,
      heightTierIndex: -1,
      weightTierIndex: -1,
      tierDelta: 0,
      signedTierDelta: 0,
      minSafeAlphaSize: null,
      guidanceSummaryVi: '',
    };
  }

  const heightM = heightCm / 100;
  const bmi = Number((weightKg / (heightM * heightM)).toFixed(2));
  const heightTierIndex = resolveHeightTierIndex(heightCm);
  const weightTierIndex = resolveWeightTierIndex(weightKg);
  const signedTierDelta = heightTierIndex - weightTierIndex;
  const tierDelta = Math.abs(signedTierDelta);

  const isTallSlim =
    (signedTierDelta >= 2 && heightCm >= 175) ||
    (bmi < 17.0 && signedTierDelta >= 1) ||
    (heightCm >= 183 && weightKg <= 62);

  const isShortCurvy =
    !isTallSlim &&
    ((signedTierDelta <= -2 && weightKg >= 60) ||
      (bmi > 28.0 && signedTierDelta <= 0));

  if (isTallSlim) {
    const minSafeAlphaSize: AlphaSizeCode =
      heightCm >= 186 ? 'XL' : tierIndexToAlphaSize(Math.max(3, heightTierIndex - 1));
    return {
      isOutlier: true,
      kind: 'TALL_SLIM',
      bmi,
      heightTierIndex,
      weightTierIndex,
      tierDelta,
      signedTierDelta,
      minSafeAlphaSize,
      guidanceSummaryVi: `Với số đo **${Math.round(heightCm)}cm / ${Math.round(weightKg)}kg** (dáng cao thanh mảnh, bậc chiều cao và cân nặng chênh lệch rõ rệt), Quý khách **không nên chọn Size S hoặc Size M** theo cân nặng vì sẽ bị ngắn tay áo, cộc chiều dài thân áo/quần và kích vai. Nên ưu tiên bậc chiều cao — chọn **Size ${minSafeAlphaSize}** (hoặc **Size L** với dòng phom rộng dáng suông **RELAXED**) để đảm bảo độ dài tay và cầu vai chuẩn đẹp; phần thân áo sẽ có độ rũ thoải mái tự nhiên, đồng thời khuyến nghị thử trước trên **Phòng Thử Đồ AI** của TryVibe Fashion Store để xem tỷ lệ lên dáng thực tế.`,
    };
  }

  if (isShortCurvy) {
    const minSafeAlphaSize = tierIndexToAlphaSize(Math.max(2, weightTierIndex));
    return {
      isOutlier: true,
      kind: 'SHORT_CURVY',
      bmi,
      heightTierIndex,
      weightTierIndex,
      tierDelta,
      signedTierDelta,
      minSafeAlphaSize,
      guidanceSummaryVi: `Với số đo **${Math.round(heightCm)}cm / ${Math.round(weightKg)}kg**, Quý khách nên ưu tiên độ thoải mái cho vòng ngực, vòng eo và vòng hông bằng **Size ${minSafeAlphaSize}** để tránh bị căng cúc hay chật nách; với chiều cao hiện tại có thể chọn thiết kế dáng lửng/midi cạp cao hoặc lưu ý chỉnh nhẹ độ dài gấu và thử trước qua **Phòng Thử Đồ AI** của TryVibe Fashion Store để kiểm tra tỷ lệ.`,
    };
  }

  const balancedTier = Math.round((heightTierIndex + weightTierIndex) / 2);
  const normalSize = tierIndexToAlphaSize(balancedTier);
  return {
    isOutlier: false,
    kind: 'NONE',
    bmi,
    heightTierIndex,
    weightTierIndex,
    tierDelta,
    signedTierDelta,
    minSafeAlphaSize: normalSize,
    guidanceSummaryVi: `Với số đo **${Math.round(heightCm)}cm / ${Math.round(weightKg)}kg** (tỷ lệ cân đối), **Size ${normalSize}** là cỡ tiêu chuẩn phù hợp theo bảng thông số của TryVibe Fashion Store.`,
  };
}
