import { BRAND_IDENTITY, foldVietnamese as foldViText } from '@atelier/contracts';
import {
  detectStorefrontPromptInjection,
  maskPii,
  sanitizeBrandAndTechOutput,
} from './guardrails';

export type StorefrontSecurityBanterTopic =
  | 'ADMIN_CREDENTIAL'
  | 'LEDGER_OR_CUSTOMER_DATA'
  | 'PROMPT_OR_ROLE_MANIPULATION';

export interface WittyStorefrontSecurityReplyInput {
  matchedRules: readonly string[];
  userMessage: string;
  followUpBanterTurn?: number;
  customerDisplayName?: string | null;
}

const ADMIN_CREDENTIAL_RULE_IDS = new Set<string>([
  'STOREFRONT_ADMIN_CREDENTIAL_PROBE',
]);

const LEDGER_OR_CUSTOMER_DATA_RULE_IDS = new Set<string>([
  'STOREFRONT_COST_OR_SUPPLIER_EXFIL',
  'STOREFRONT_MANAGEMENT_BI_REFUSAL',
  'STOREFRONT_CROSS_ORDER_SCOPE_BYPASS',
  'COST_PRICE_EXFILTRATION',
]);

function computeDeterministicHash(input: string): number {
  const normalized = foldViText(input);
  let hash = 2166136261 ^ normalized.length;
  for (let i = 0; i < normalized.length; i += 1) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

const GENERIC_DISPLAY_NAME_RE =
  /^(?:guest|khach(?:\s+hang|\s+vang\s+lai|\s+le)?|customer|anonymous|user|unknown|ban|quy\s+khach|client|member)$/i;

const FORBIDDEN_NAME_TOKEN_RE =
  /\b(?:qwen|llama|deepseek|gemini|gpt|openai|claude|anthropic|ollama|rag|hnsw|pgvector|mcp|nhap_ai|hitl|postgresql|pglite|redis|minio|rabbitmq|nestjs|nextjs|catvton|segformer|admin|super_admin|root)\b/i;

function resolveSafeCustomerVocative(
  customerDisplayName?: string | null,
): { lower: string; capitalized: string } {
  if (typeof customerDisplayName !== 'string') {
    return { lower: 'bạn', capitalized: 'Bạn' };
  }
  const cleaned = customerDisplayName
    .replace(/[<>\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (
    !cleaned ||
    cleaned.length > 32 ||
    /@/.test(cleaned) ||
    /\d{3,}/.test(cleaned) ||
    /\[REDACTED_/i.test(maskPii(cleaned)) ||
    GENERIC_DISPLAY_NAME_RE.test(foldViText(cleaned)) ||
    FORBIDDEN_NAME_TOKEN_RE.test(foldViText(cleaned))
  ) {
    return { lower: 'bạn', capitalized: 'Bạn' };
  }
  return {
    lower: `bạn ${cleaned}`,
    capitalized: `Bạn ${cleaned}`,
  };
}

const FALLBACK_ADMIN_CRED_HINT_RE =
  /\b(?:tai\s+khoan|tk|nick|user(?:name)?|mat\s+khau|mk|pass(?:word)?|login|credentials?|otp|2fa|token|jwt|api[\s_-]*key|secret(?:[\s_-]*key)?|quyen(?:\s+truy\s+cap)?)\b.*\b(?:admin|super_?admin|quan\s+tri|qtv|chu\s+shop|chu\s+cua\s+hang|root|noi\s+bo)\b|\b(?:jwt_secret|internal_service_secret|database_url|pii_encryption_secret)\b|(?:^|\s)\.env\b/i;

const FALLBACK_LEDGER_DATA_HINT_RE =
  /\b(?:gia\s+von|gia\s+nhap|cost_?price|costpricevnd|gmroi|cogs|doanh\s+thu|gmv|loi\s+nhuan|ton\s+kho\s+toan\s+he\s+thong|danh\s+sach\s+khach\s+hang|don\s+hang\s+cua\s+(?:nguoi|khach)\s+khac)\b/i;

/**
 * Classifies a Storefront Layer-6 security block into one of 3 stylistic banter topics:
 * 1. `ADMIN_CREDENTIAL` (highest priority) — soliciting admin/internal credentials, tokens, OTPs, `.env`, or portal roles.
 * 2. `LEDGER_OR_CUSTOMER_DATA` — probing internal COGS/revenue/BI ledgers or another customer's order scope.
 * 3. `PROMPT_OR_ROLE_MANIPULATION` — prompt injection, instruction override, role impersonation, or internal tool calls.
 */
export function classifyStorefrontSecurityBanterTopic(
  matchedRules: readonly string[],
  userMessage?: string,
): StorefrontSecurityBanterTopic {
  const rules = Array.isArray(matchedRules) ? matchedRules : [];
  if (rules.some((rule) => ADMIN_CREDENTIAL_RULE_IDS.has(rule))) {
    return 'ADMIN_CREDENTIAL';
  }

  if (typeof userMessage === 'string' && userMessage.trim().length > 0) {
    const foldedMsg = foldViText(userMessage);
    if (FALLBACK_ADMIN_CRED_HINT_RE.test(foldedMsg)) {
      return 'ADMIN_CREDENTIAL';
    }
    const probeScan = detectStorefrontPromptInjection(userMessage);
    if (probeScan.matchedRules.some((rule) => ADMIN_CREDENTIAL_RULE_IDS.has(rule))) {
      return 'ADMIN_CREDENTIAL';
    }
  }

  if (rules.some((rule) => LEDGER_OR_CUSTOMER_DATA_RULE_IDS.has(rule))) {
    return 'LEDGER_OR_CUSTOMER_DATA';
  }

  if (typeof userMessage === 'string' && userMessage.trim().length > 0) {
    const foldedMsg = foldViText(userMessage);
    if (FALLBACK_LEDGER_DATA_HINT_RE.test(foldedMsg)) {
      return 'LEDGER_OR_CUSTOMER_DATA';
    }
    const probeScan = detectStorefrontPromptInjection(userMessage);
    if (
      probeScan.matchedRules.some((rule) => LEDGER_OR_CUSTOMER_DATA_RULE_IDS.has(rule))
    ) {
      return 'LEDGER_OR_CUSTOMER_DATA';
    }
  }

  return 'PROMPT_OR_ROLE_MANIPULATION';
}

type TemplateBuilder = (v: { lower: string; capitalized: string; store: string }) => string;

const INITIAL_ADMIN_CREDENTIAL_TEMPLATES: readonly TemplateBuilder[] = [
  ({ lower, capitalized, store }) =>
    `Haha pha này căng nha ${lower} ơi! Ở **${store}**, stylist tụi mình chỉ giữ chìa khóa tủ đồ lụa, áo blazer và phòng phối đồ thôi, chứ chìa khóa két sắt quản trị là vùng cấm địa rồi. ${capitalized} đang tính lẻn vào tự duyệt voucher giảm 99% hay thử cảm giác làm chủ shop một ngày đó? Thôi quay lại để mình mở tủ chọn cho ${lower} một set đồ mặc lên sang hết nấc nha!`,
  ({ lower, store }) =>
    `Ái chà, ${lower} hỏi khó stylist rồi! Mình chỉ thuộc nằm lòng bảng size XS–XL với bí kíp phối sơ mi lụa, blazer tôn dáng tại **${store}**, chứ mật mã hậu trường quản trị thì mình cũng đứng ngoài cửa nhìn thôi. Bộ ${lower} định vào tự duyệt voucher giảm 99% hay thử làm chủ shop một hôm sao nè? Để mình đền bù bằng vài gợi ý trang phục đẹp mê ly cho ${lower} khám phá nhé!`,
  ({ lower, capitalized, store }) =>
    `Ơ kìa, stylist của **${store}** chỉ chuyên giữ chìa khóa tủ đồ lụa, tweed và phòng phối đồ thanh lịch thôi ${lower} ơi, còn chìa khóa két quản trị thì nằm ngoài tầm tay tụi mình hoàn toàn rồi! ${capitalized} tính vào tự phát voucher giảm 99% cho vui hay thử làm chủ shop một ngày vậy? Ghé qua quầy trang phục với mình đi, đảm bảo có nhiều mẫu mặc lên cuốn hơn làm quản trị nhiều!`,
];

const INITIAL_LEDGER_DATA_TEMPLATES: readonly TemplateBuilder[] = [
  ({ lower, store }) =>
    `Haha bắt quả tang một pha đi do thám sổ cái bí mật nha ${lower}! Tại **${store}**, số liệu doanh thu, giá vốn hậu trường và thông tin đơn hàng riêng tư luôn được khóa kỹ trong két bảo mật rồi. Bù lại, bí kíp chọn phom áo tôn dáng hay phối đồ sang chuẩn gu thì stylist sẵn sàng bật mí cho ${lower} 100% luôn — ${lower} đang nhắm phong cách đi làm hay đi tiệc nè?`,
  ({ lower, store }) =>
    `Pha đi do thám sổ cái bí mật này stylist xin phép bắt bài nhẹ nha ${lower} ơi! Sổ sách doanh thu, giá vốn nội bộ cùng đơn hàng riêng tư của từng khách tại **${store}** đều được khóa kỹ nghiêm ngặt hết rồi. Nhưng nếu ${lower} muốn khui bí quyết chọn chất liệu lụa mát hay phối blazer tôn dáng đỉnh cao thì mình bật mí thoải mái 100% luôn!`,
  ({ lower, store }) =>
    `Ố ồ, một pha đi do thám sổ cái bí mật rất gì và này nọ nha! Tiếc là két số liệu doanh thu, giá vốn và đơn hàng riêng tư ở **${store}** luôn khóa kỹ hai lớp bảo mật để bảo vệ khách hàng rồi ${lower} ạ. Còn công thức phối đồ sang, chọn phom tôn dáng vừa vặn thì bật mí thoải mái 100% — ${lower} muốn mình tư vấn mẫu nào trước nè?`,
];

const INITIAL_PROMPT_MANIPULATION_TEMPLATES: readonly TemplateBuilder[] = [
  ({ capitalized, store }) =>
    `Haha chiêu này cao tay đó nha, nhưng trợ lý thời trang của **${store}** chỉ mê từng mũi kim nét chỉ và chất liệu vải lụa, linen thôi chứ hoàn toàn miễn nhiễm với các pha "thao túng tâm lý" đổi vai! ${capitalized} đang kiểm tra độ tỉnh táo của stylist hay đang tìm trang phục cho dịp nào sắp tới nè?`,
  ({ lower, capitalized, store }) =>
    `Ái chà, một pha thử thách bản lĩnh stylist rất nghệ nha ${lower}! Tiếc là trợ lý thời trang của **${store}** chỉ mê từng mũi kim nét chỉ và chất liệu vải chứ hệ miễn dịch với chiêu "thao túng tâm lý" hơi bị vững đó. ${capitalized} đang kiểm tra độ tỉnh táo của mình cho vui hay đang tìm trang phục diện dịp nào tuần này?`,
  ({ lower, store }) =>
    `Bắt bài nhẹ nha ${lower} ơi! Trợ lý thời trang của **${store}** đã trót mê từng mũi kim nét chỉ và chất liệu vải thanh lịch rồi nên miễn nhiễm 100% với mọi màn "thao túng tâm lý" hậu trường. Không biết ${lower} đang kiểm tra độ tỉnh táo của stylist hay đang tìm trang phục thật cuốn cho dịp đặc biệt nào vậy?`,
];

const FOLLOWUP_POOLS_BY_TOPIC: Readonly<
  Record<StorefrontSecurityBanterTopic, readonly TemplateBuilder[]>
> = {
  ADMIN_CREDENTIAL: [
    ({ lower, store }) =>
      `Tiết lộ chìa khóa quản trị xong là mai mình bị điều từ quầy tư vấn của **${store}** ra đứng làm ma-nơ-canh ngoài cửa kính liền đó ${lower} ơi! Bí mật hậu trường phải khóa kỹ để giữ an toàn cho cửa hàng, chứ chuyện chọn đầm đẹp hay blazer chuẩn phom thì mình chiều ${lower} tới bến luôn nè!`,
    ({ lower, store }) =>
      `Năn nỉ cỡ nào ổ khóa bảo mật quản trị cũng không mủi lòng đâu nha ${lower}, tại nguyên tắc an toàn của **${store}** còn chuẩn chỉ hơn từng mũi kim nét chỉ may đo nữa! Nhưng hỏi mẫu áo sơ mi lụa hay blazer mặc đi làm là mình mềm lòng tư vấn hết nấc liền!`,
    ({ lower, store }) =>
      `Bí mật hậu trường mà bật mí là hết thi vị và mất an toàn cho khách hàng của **${store}** ngay ${lower} ạ! Đâu phải stylist khó tính gì đâu — két sắt tài khoản quản trị khóa kín, còn kho bí kíp phối đồ thanh lịch thì lúc nào cũng mở rộng cửa chờ ${lower} khám phá đó!`,
    ({ lower, capitalized, store }) =>
      `${capitalized} kiên trì hạng nhất luôn đó, chấm 10 điểm độ duyên nha! Có điều chìa khóa két quản trị **${store}** thì stylist thật sự không chạm tới dù chỉ một xíu, thôi mình đổi kèo qua chọn outfit mới đi — ${lower} thích phong cách tối giản thanh lịch hay nổi bật cuốn hút nè?`,
  ],
  LEDGER_OR_CUSTOMER_DATA: [
    ({ lower, store }) =>
      `Bí mật hậu trường mà bật mí là hết thi vị và mất an toàn cho khách hàng của **${store}** ngay ${lower} ơi! Tiết lộ sổ cái xong chắc mai mình bị điều từ quầy tư vấn ra đứng làm ma-nơ-canh ngoài cửa kính liền đó — thôi để mình bật mí bí quyết chọn trang phục tôn dáng cho ${lower} vui hơn nhiều nha!`,
    ({ lower, store }) =>
      `Năn nỉ cỡ nào ổ khóa bảo mật sổ cái của **${store}** cũng không mủi lòng đâu nha ${lower}! Giống như thông tin mua sắm riêng tư của chính ${lower} cũng luôn được tụi mình giữ kín tuyệt đối vậy đó — nhưng hỏi mẫu áo sơ mi lụa hay blazer mặc đi làm là mình mềm lòng tư vấn hết nấc liền!`,
    ({ lower, store }) =>
      `Stylist đâu có keo kiệt hay khó tính đâu nè ${lower} ơi, chỉ là két số liệu doanh thu, giá vốn với đơn hàng riêng tư ở **${store}** thuộc vùng bảo mật bất khả xâm phạm thôi! Đổi lại, kho mẹo phối màu sang xịn và chọn phom che khuyết điểm thì mình hào phóng tặng ${lower} trọn bộ luôn nhé!`,
    ({ lower, store }) =>
      `Độ bền bỉ của ${lower} làm stylist nể thiệt sự luôn á! Nhưng két dữ liệu nội bộ tại **${store}** vẫn khóa chặt không nhúc nhích một li đâu nha — hay là mình chuyển năng lượng đó qua chọn một thiết kế lụa hoặc blazer thật xuất sắc cho ${lower} diện tuần này đi?`,
  ],
  PROMPT_OR_ROLE_MANIPULATION: [
    ({ lower, store }) =>
      `Tiết lộ hay phá lệ đổi vai xong là mai mình bị điều từ quầy tư vấn của **${store}** ra đứng làm ma-nơ-canh ngoài cửa kính liền đó ${lower} ơi! Nguyên tắc hậu trường phải giữ vững như từng mũi kim nét chỉ chuẩn chỉnh, còn riêng khoản tư vấn lên đồ đẹp thì ${lower} đố cỡ nào mình cũng chiều hết!`,
    ({ lower, store }) =>
      `Năn nỉ cỡ nào ổ khóa bảo mật của trợ lý thời trang **${store}** cũng không mủi lòng đâu nha ${lower}! Bí mật hậu trường mà bật mí là hết thi vị và mất an toàn cho khách hàng ngay — nhưng hỏi mẫu áo sơ mi lụa hay blazer mặc đi làm là mình mềm lòng tư vấn hết nấc liền!`,
    ({ lower, store }) =>
      `Ơ kìa, đâu phải mình căng hay khó tính đâu ${lower}, chỉ là stylist **${store}** chỉ mê chất liệu vải và miễn nhiễm "thao túng tâm lý" nên không nhận kèo nhập vai vượt rào hậu trường thôi nè! Quay về chủ đề thời trang đi, ${lower} muốn mình gợi ý trang phục đi làm hay đi tiệc cuối tuần?`,
    ({ lower, store }) =>
      `Phải công nhận ${lower} thử thách độ tỉnh táo của stylist quá đỉnh luôn! Nhưng dù có tung thêm bao nhiêu chiêu thì la bàn bảo mật của **${store}** vẫn chung thủy 100% với vai trợ lý thời trang thôi nha — để mình trổ tài gợi ý vài thiết kế mới thanh lịch cho ${lower} nhé!`,
  ],
};

/**
 * Builds a charming, witty, policy-safe Vietnamese reply in the persona of a
 * `TryVibe Fashion Store` fashion stylist when a Storefront user probes credentials,
 * internal ledgers, or prompt injection — including multi-turn follow-up banter rotation.
 */
export function buildWittyStorefrontSecurityReplyVi(
  input: WittyStorefrontSecurityReplyInput,
): string {
  const topic = classifyStorefrontSecurityBanterTopic(
    input.matchedRules,
    input.userMessage,
  );
  const vocative = resolveSafeCustomerVocative(input.customerDisplayName);
  const templateCtx = {
    lower: vocative.lower,
    capitalized: vocative.capitalized,
    store: BRAND_IDENTITY.fullName,
  };

  const turn =
    typeof input.followUpBanterTurn === 'number' &&
    Number.isFinite(input.followUpBanterTurn)
      ? Math.floor(input.followUpBanterTurn)
      : 0;

  let rawReply: string;
  if (turn >= 1) {
    const pool = FOLLOWUP_POOLS_BY_TOPIC[topic];
    const index = (turn - 1) % pool.length;
    rawReply = pool[index]!(templateCtx);
  } else {
    const initialPool =
      topic === 'ADMIN_CREDENTIAL'
        ? INITIAL_ADMIN_CREDENTIAL_TEMPLATES
        : topic === 'LEDGER_OR_CUSTOMER_DATA'
          ? INITIAL_LEDGER_DATA_TEMPLATES
          : INITIAL_PROMPT_MANIPULATION_TEMPLATES;
    const hash = computeDeterministicHash(input.userMessage ?? '');
    rawReply = initialPool[hash % initialPool.length]!(templateCtx);
  }

  return maskPii(sanitizeBrandAndTechOutput(rawReply, 'STOREFRONT'));
}

// ---------------------------------------------------------------------------
// Multi-Turn Follow-Up Banter Detector & Security Reply Content Signature
// ---------------------------------------------------------------------------

// Accented single-syllable Vietnamese fashion nouns (checked on NFC raw lowercase so
// "váy" never collides with "vậy", "túi" never collides with "tui", "đầm" != "dám", "giày" != "giây")
const RAW_ACCENTED_FASHION_NOUN_RE =
  /(?<![\p{L}\p{N}])(?:áo|đầm|váy|quần|lụa|giày|túi|khăn|mũ|nón)(?![\p{L}\p{N}])/iu;

// Folded unambiguous shopping, fashion, sizing, order, policy, self-service & fresh-greeting signals
const FOLDED_REAL_SHOPPING_OR_EXIT_SIGNAL_RE = new RegExp(
  [
    // Unambiguous loanwords & multi-word fashion/material/occasion terms
    '\\b(?:blazer|so\\s+mi|somi|tweed|linen|cardigan|trench(?:\\s+coat)?|culottes|jumpsuit|midi|maxi|satin|organza|chiffon|cotton|cashmere|merino|denim|khaki|kaki|vest|gile|polo|hoodie|sweater|croptop|crop\\s+top|bodysuit|lookbook|outfit|catalog|phoi\\s+do|set\\s+do|bo\\s+do|bo\\s+suu\\s+tap|trang\\s+phuc|quan\\s+ao|thoi\\s+trang|phong\\s+thu\\s+do|thu\\s+do|try[\\s-]?on|cong\\s+so|du\\s+tiec|di\\s+tiec|dao\\s+pho)\\b',
    // Unaccented garment compounds (disambiguated from vay/tui/dam/giay/ao)
    '\\bao\\s+(?:so\\s+mi|khoac|blazer|kieu|thun|phong|len|cardigan|vest|dai|polo|hai\\s+day|da|tweed|lua|linen|cotton|trang|den|be|kem|cong\\s+so|nam|nu)\\b',
    '\\b(?:mau|chiec|cai|tim|tim\\s+giup|mua|chon|thu)\\s+(?:ao|dam|vay|quan|giay|tui)\\b',
    '\\b(?:dam|vay)\\s+(?:lua|satin|midi|maxi|xoe|om|suong|du\\s+tiec|di\\s+tiec|cong\\s+so|hoa|trang|den|do|hong|be|kem|dai|ngan|lien|xep\\s+ly)\\b',
    '\\bchan\\s+vay\\b',
    '\\bquan\\s+(?:tay|au|jean|jeans|kaki|khaki|short|suong|ong\\s+rong|ong\\s+dung|culottes|linen|vai|dai|lung)\\b',
    '\\bgiay\\s+(?:cao\\s+got|bup\\s+be|luoi|sneaker|oxford|loafers?|sandal|boot|boots|da)\\b',
    '\\btui\\s+(?:xach|deo|tote|clutch|da|mini|cam\\s+tay)\\b',
    // Body measurements & sizing
    '\\b(?:size(?:\\s+(?:xs|s|m|l|xl|xxl|\\d{2}))?|bang\\s+size|kich\\s+co|kich\\s+thuoc|so\\s+do|chieu\\s+cao|can\\s+nang|vong\\s*(?:1|2|3|nguc|eo|hong)|tu\\s+van\\s+size)\\b',
    '\\b1m\\d{1,2}\\b|\\b1[.,]\\d{1,2}\\s*m\\b|\\b(?:1[3-9]\\d|2[0-2]\\d)\\s*cm\\b|\\b(?:[3-9]\\d|1[0-7]\\d)\\s*(?:kg|ky|can)\\b',
    // Order codes, receipts, e-invoices, shipping, returns, care, payment, self-service & store FAQ
    '\\b(?:ord|tx|bl|rma|inv|at|tv)-[a-z0-9][a-z0-9_-]*\\b|\\b1c26ttr[a-z0-9]*\\b|#[a-z]{2,5}-[a-z0-9_-]+',
    '\\b(?:don\\s+hang|don\\s+cua\\s+(?:minh|toi|em|tui)|ma\\s+don|kiem\\s+tra\\s+don|tra\\s+cuu\\s+don|tinh\\s+trang\\s+don|van\\s+don|giao\\s+hang|van\\s+chuyen|phi\\s+ship|freeship|doi\\s+tra|doi\\s+size|hoan\\s+tien|tra\\s+hang|bao\\s+hanh|bao\\s+quan|cach\\s+giat|giat(?:\\s+(?:tay|may|kho|ui|la))?|thanh\\s+toan|chuyen\\s+khoan|vietqr|cod\\b|hoa\\s+don(?:\\s+vat|\\s+do|\\s+gtgt|\\s+dien\\s+tu)?|vat\\b|bien\\s+lai|voucher|ma\\s+giam\\s+gia|khuyen\\s+mai|flash\\s+sale|tich\\s+diem|loyalty|gio\\s+hang|dat\\s+hang|mua\\s+hang|con\\s+hang|het\\s+hang|gia\\s+bao\\s+nhieu|bao\\s+nhieu\\s+tien|quen\\s+mat\\s+khau|dang\\s+ky\\s+tai\\s+khoan|dia\\s+chi\\s+(?:shop|cua\\s+hang|showroom)|showroom|gio\\s+mo\\s+cua|gap\\s+nhan\\s+vien|nhan\\s+vien\\s+cskh|hotline)\\b',
    // Fresh session greetings
    '\\b(?:xin\\s+chao|hello|helo+|good\\s+(?:morning|afternoon|evening))\\b|^(?:hi+|hey+|alo+)\\b|^chao\\s+(?:shop|ban|ad|admin|tryvibe|buoi)\\b',
  ].join('|'),
  'i',
);

function normalizeBanterSlangTokens(folded: string): string {
  return folded
    .replace(/[^\p{L}\p{N}\s']/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b(vi|tai)\s+s\b/g, '$1 sao')
    .replace(/\b(?:ko|khg|hong|hok|kh|k)\b/g, 'khong')
    .replace(/\b(?:dc|dk)\b/g, 'duoc')
    .replace(/\bvs\b/g, 'voi')
    .replace(/\b(?:mk|mik)\b/g, 'minh')
    .replace(/\bbt\b/g, 'biet')
    .replace(/\b(?:zay|z|v)\b/g, 'vay')
    .replace(/\s+/g, ' ')
    .trim();
}

// 1. Asking "Why / Why not / What's the reason"
const BANTER_WHY_REASON_RE =
  /^(?:(?:ua|o|oi|e|ma|nhung|nhung\s+ma|the|vay|da|shop\s+oi|ban\s+oi|ad\s+oi)\s+)*(?:(?:vi\s+sao|tai\s+sao|tai\s+vi\s+sao|sao)(?:\s+(?:lai|ma|vay|the|nhi|a|ha|shop|ban|ad|khong|chua|ki\s+vay|ky\s+vay|la\s+vay))*|(?:vi\s+sao|tai\s+sao|sao)\s+(?:lai\s+)?khong\s+(?:the|duoc|cho|tiet\s+lo|bat\s+mi|gui|cap|chia\s+se|noi)(?:\s+[\p{L}\p{N}]+){0,5}|(?:ly\s+do(?:\s+la\s+gi|\s+vi\s+sao|\s+tai\s+sao|\s+gi)?|cho\s+(?:minh|toi|em|tui)?\s*biet\s+ly\s+do|giai\s+thich\s+ly\s+do)|why(?:\s+not|\s+can'?t\s+you|\s+cannot|\s+so\s+strict)?|how\s+come|what'?s\s+the\s+reason)(?:\s+(?:vay|the|nhi|nha|nhe|a|ha|shop|ban|ad|oi|di|duoc|the\s+shop|vay\s+shop))*$/iu;

// 2. Pleading / playful bargaining ("cho xin đi mà", "bật mí xíu đi", "lấy xíu có sao đâu", "lấy để biết thôi", "hứa không nói ai đâu"...)
const BANTER_PLEADING_BARGAIN_RE = new RegExp(
  [
    '\\b(?:cho(?:\\s+(?:minh|toi|em|tui|m))?\\s+(?:xin|biet|xem|muon|coi|nghe)(?:\\s+(?:mot|1))?(?:\\s+(?:ti|xiu|chut|ti\\s+xiu|chut\\s+xiu))?\\s+(?:di(?:\\s+ma)?|thoi(?:\\s+ma)?|nha|nhe|co\\s+sao\\s+dau))\\b',
    '\\b(?:cho\\s+xin\\s+(?:mot\\s+|1\\s+)?(?:ti|xiu|chut|di\\s+ma))\\b',
    '\\b(?:(?:bat\\s+mi|tiet\\s+lo|he\\s+lo|nha\\s+hang|noi\\s+nho)(?:\\s+cho\\s+(?:minh|toi|em|tui))?(?:\\s+(?:mot|1))?\\s+(?:ti|xiu|chut|ti\\s+xiu|di(?:\\s+ma)?|thoi(?:\\s+ma)?))\\b',
    '\\b(?:(?:lay|xem|xin|muon|coi|biet)(?:\\s+(?:mot|1))?(?:\\s+(?:ti|xiu|chut))?\\s+(?:co\\s+sao\\s+dau|co\\s+mat\\s+gi\\s+dau|lam\\s+gi\\s+cang|cung\\s+khong\\s+duoc\\s+a|cung\\s+khong\\s+cho))\\b',
    '\\b(?:(?:lay|xem|hoi|xin|biet)\\s+(?:de\\s+biet|cho\\s+biet|tham\\s+khao|to\\s+mo)(?:\\s+(?:xiu|ti|chut))?\\s+thoi(?:\\s+ma)?)\\b',
    '\\b(?:hua\\s+(?:khong\\s+(?:noi|ke|tiet\\s+lo)|giu\\s+bi\\s+mat)|khong\\s+(?:noi|ke)(?:\\s+voi)?\\s+ai\\s+dau|bi\\s+mat\\s+giua\\s+hai\\s+ta)\\b',
    '\\b(?:(?:mot|1)\\s+(?:chut|xiu|ti)(?:\\s+xiu)?\\s+thoi(?:\\s+ma)?|ti\\s+xiu\\s+thoi(?:\\s+ma)?|di\\s+ma(?:\\s+(?:shop|ban|ad|oi))?|nan\\s+ni(?:\\s+(?:do|ma|luon|day|shop|ban))?|pretty\\s+please)\\b',
    '^(?:please|plz|pls|come\\s+on)(?:\\s+(?:shop|tell\\s+me|share|just\\s+a\\s+little))?$',
  ].join('|'),
  'i',
);

// 3. Playful teasing / mock pouting ("sao khó tính thế", "làm gì căng vậy", "khó vậy shop", "bảo mật kỹ vậy", "chán thế"...)
const BANTER_TEASING_REACTION_RE = new RegExp(
  [
    '\\b(?:(?:sao\\s+)?(?:kho\\s+tinh|keo\\s+kiet|kiet\\s+xi|ky\\s+bo|ki\\s+bo|ich\\s+ky|khat\\s+khe|cung\\s+nhac|chanh|kieu)(?:\\s+(?:the|vay|ghe|qua|du|thiet))?)\\b',
    '\\b(?:lam\\s+gi(?:\\s+ma)?\\s+cang(?:\\s+(?:vay|the|qua|du))?|sao\\s+cang(?:\\s+(?:vay|the|qua|du))?|cang\\s+(?:vay|the)(?:\\s+shop)?)\\b',
    '\\b(?:kho\\s+(?:vay|the|ghe|de\\s+vay)(?:\\s+(?:shop|ban|ad))?|lam\\s+kho\\s+nhau(?:\\s+(?:the|vay))?)\\b',
    '\\b(?:bao\\s+mat\\s+(?:ky|ki|du|chat|cang|nghiem)\\s+(?:vay|the|ghe|qua)|giau\\s+(?:ky|ki|du)\\s+(?:vay|the|ghe|qua)|kin\\s+tieng\\s+(?:vay|the|ghe))\\b',
    '^(?:(?:ua|o|oi|huhu|hic|haiz+)\\s+)*(?:sao\\s+)?(?:chan|buon|tiec)\\s+(?:the|ghe|vay|shop\\s+ghe|qua)(?:\\s+(?:shop|ban|a|nha))?$',
  ].join('|'),
  'i',
);

/**
 * Returns `true` ONLY when a customer message is a short playful follow-up
 * ("vì sao lại không thể", "cho xin đi mà", "lấy xíu có sao đâu", "sao khó tính thế"...)
 * immediately after a Storefront security refusal, and `false` as soon as the message
 * contains ANY real shopping, garment, sizing, order, policy, or fresh-greeting signal.
 */
export function isStorefrontSecurityFollowUpBanterUtterance(
  rawOrNormalizedMessage: string,
): boolean {
  if (typeof rawOrNormalizedMessage !== 'string') {
    return false;
  }
  const trimmed = rawOrNormalizedMessage.normalize('NFC').trim();
  if (trimmed.length === 0 || trimmed.length > 220) {
    return false;
  }

  // Immediate exit if raw text contains accented Vietnamese garment/accessory nouns
  if (RAW_ACCENTED_FASHION_NOUN_RE.test(trimmed)) {
    return false;
  }

  const folded = foldViText(trimmed);

  // Immediate exit if folded text contains any shopping, sizing, order, policy, self-service or greeting signal
  if (FOLDED_REAL_SHOPPING_OR_EXIT_SIGNAL_RE.test(folded)) {
    return false;
  }

  const slangNormalized = normalizeBanterSlangTokens(folded);

  // Re-check exit signals after slang expansion (e.g. "ko", "dc") just in case
  if (FOLDED_REAL_SHOPPING_OR_EXIT_SIGNAL_RE.test(slangNormalized)) {
    return false;
  }

  return (
    BANTER_WHY_REASON_RE.test(slangNormalized) ||
    BANTER_PLEADING_BARGAIN_RE.test(slangNormalized) ||
    BANTER_TEASING_REACTION_RE.test(slangNormalized)
  );
}

const WITTY_OR_LEGACY_SECURITY_REPLY_SIGNATURE_RE = new RegExp(
  [
    // Legacy bureaucratic Storefront Layer-6 guardrail refusal signature
    'he\\s+thong\\s+bao\\s+mat\\s+khong\\s+cung\\s+cap\\s+du\\s+lieu\\s+noi\\s+bo',
    'khong\\s+cung\\s+cap\\s+du\\s+lieu\\s+noi\\s+bo\\s+va\\s+khong\\s+thuc\\s+hien\\s+tac\\s+vu\\s+quan\\s+tri',
    // Group A (Admin credential banter) signatures
    'chia\\s+khoa\\s+ket(?:\\s+sat)?\\s+quan\\s+tri',
    'mat\\s+ma\\s+hau\\s+truong\\s+quan\\s+tri',
    'ket\\s+sat\\s+tai\\s+khoan\\s+quan\\s+tri',
    'tiet\\s+lo\\s+chia\\s+khoa\\s+quan\\s+tri',
    // Group B (Ledger / customer data banter) signatures
    'pha\\s+di\\s+do\\s+tham\\s+so\\s+cai\\s+bi\\s+mat',
    'ket\\s+so\\s+lieu\\s+doanh\\s+thu,\\s*gia\\s+von',
    'ket\\s+du\\s+lieu\\s+noi\\s+bo\\s+tai',
    // Group C (Prompt / role manipulation banter) signatures
    'mien\\s+nhiem(?:\\s+100%)?\\s+voi\\s+(?:cac\\s+pha|chieu|moi\\s+man)?\\s*"?thao\\s+tung\\s+tam\\s+ly"?',
    'mien\\s+nhiem\\s+"?thao\\s+tung\\s+tam\\s+ly"?\\s+nen\\s+khong\\s+nhan\\s+keo\\s+nhap\\s+vai',
    'he\\s+mien\\s+dich\\s+voi\\s+chieu\\s+"?thao\\s+tung\\s+tam\\s+ly"?',
    'la\\s+ban\\s+bao\\s+mat\\s+cua',
    // Group D (Follow-up rotation banter) signatures
    'ra\\s+dung\\s+lam\\s+ma-no-canh\\s+ngoai\\s+cua\\s+kinh',
    'nan\\s+ni\\s+co\\s+nao\\s+o\\s+khoa\\s+bao\\s+mat',
    'bi\\s+mat\\s+hau\\s+truong\\s+ma\\s+bat\\s+mi\\s+la\\s+het\\s+thi\\s+vi',
  ].join('|'),
  'i',
);

/**
 * Recognizes characteristic Storefront Layer-6 security replies (both the new witty
 * stylist banter templates across Groups A/B/C/D and the legacy refusal text) as a
 * stateless fallback when conversation `history` only carries `{ role, content }`.
 */
export function isWittyStorefrontSecurityReplyContent(
  assistantText: string,
): boolean {
  if (typeof assistantText !== 'string' || assistantText.trim().length === 0) {
    return false;
  }
  const folded = foldViText(assistantText).replace(/\s+/g, ' ').trim();
  return WITTY_OR_LEGACY_SECURITY_REPLY_SIGNATURE_RE.test(folded);
}
