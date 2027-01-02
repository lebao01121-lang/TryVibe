import {
  ChatAutoDispatchReason,
  ChatImageProofCategory,
  ConversationalIntentCategory,
  foldVietnamese,
  normalizeSizeCode,
} from '@atelier/contracts';
import {
  classifyConversationalIntent,
  extractBodyMetricsFromText,
  isSmallTalkIntent,
  shouldInjectAmbientProduct,
} from './conversational-intent';

// ============================================================================
// Stage 1: ExplicitProductQueryGate, Strict Post-Retrieval Product Card Filter,
// and Pure 3-Tier AI Triage Auto-Dispatch Gate
// ============================================================================

export type ExplicitProductQueryKind =
  | 'NONE'
  | 'PRODUCT_SEARCH'
  | 'STYLING_RECOMMENDATION'
  | 'DEICTIC_AMBIENT_PRODUCT'
  | 'EXCHANGE_ALTERNATIVE_SEARCH';

export type CanonicalProductCategoryType =
  | 'BLAZER_OUTERWEAR'
  | 'SHIRT_TOP'
  | 'DRESS_JUMPSUIT'
  | 'SKIRT'
  | 'TROUSERS_PANTS'
  | 'FOOTWEAR'
  | 'BAG_ACCESSORY';

export type CanonicalProductColorGroup =
  | 'WHITE_CREAM'
  | 'BLACK'
  | 'BEIGE_SAND'
  | 'BROWN_CACAO'
  | 'RED_BURGUNDY'
  | 'PURPLE_VIOLET'
  | 'BLUE_NAVY'
  | 'GREEN_OLIVE'
  | 'PINK'
  | 'GREY'
  | 'GOLD_YELLOW';

export type RequestedProductSizeCode =
  | 'XS'
  | 'S'
  | 'M'
  | 'L'
  | 'XL'
  | 'XXL'
  | '28'
  | '29'
  | '30'
  | '31'
  | '32'
  | '33'
  | '34'
  | '36'
  | '39'
  | '40'
  | '41'
  | '42'
  | '43'
  | '44'
  | '45'
  | '8ML'
  | '50ML'
  | 'FREESIZE';

export interface ProductQueryConstraints {
  categoryTypes: CanonicalProductCategoryType[];
  strictRequiredKeywords: string[];
  specificNounPhrase?: string | null;
  colorKeywords: CanonicalProductColorGroup[];
  requestedSize: RequestedProductSizeCode | null;
  minPriceVnd: number | null;
  maxPriceVnd: number | null;
  occasion: string | null;
  referencesAmbientProduct: boolean;
  preferredStyleTokens?: string[];
}

export interface DetectExplicitProductQueryOptions {
  hasExplicitProductAction?: boolean;
  activeOrderOrRmaTurn?: boolean;
  conversationalIntent?: ConversationalIntentCategory | string | null;
}

export interface ExplicitProductQueryDetectionResult {
  shouldQueryCatalogProducts: boolean;
  queryKind: ExplicitProductQueryKind;
  queryType: ExplicitProductQueryKind;
  matchedSignals: string[];
  constraints: ProductQueryConstraints;
}

// ----------------------------------------------------------------------------
// Text Normalization Helpers (NFC Accented + Accent-Folded ASCII)
// ----------------------------------------------------------------------------

function normalizeNfcLower(input: string): string {
  return (input ?? '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function foldViAscii(input: string): string {
  return foldVietnamese(input)
    .replace(/[^a-z0-9\s.,/_-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function foldSlugToWords(input: string): string {
  return foldViAscii(input)
    .replace(/[_./-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function uniquePush<T>(list: T[], value: T): void {
  if (!list.includes(value)) {
    list.push(value);
  }
}

// ----------------------------------------------------------------------------
// Category Extraction (Vietnamese + English Fashion Synonyms)
// ----------------------------------------------------------------------------

const CATEGORY_RULES: ReadonlyArray<{
  category: CanonicalProductCategoryType;
  regex: RegExp;
}> = [
  {
    category: 'SKIRT',
    regex: /\b(?:skirt|skirts)\b/i,
  },
  {
    category: 'BLAZER_OUTERWEAR',
    regex:
      /\b(?:blazer|blazers|ao\s+blazer|ao\s+khoac|khoac\s+ngoai|khoac\s+gio|bomber|hoodie|trench(?:\s+coat)?|tweed|ao\s+tweed|cardigan|mang\s+to|ao\s+vest|vest\s+(?:nam|cong\s+so)|jacket|coat|gile\s+khoac)\b/i,
  },
  {
    category: 'SHIRT_TOP',
    regex:
      /\b(?:so\s+mi|ao\s+so\s+mi|cuban|shirt|blouse|ao\s+kieu|ao\s+thun|ao\s+phong|t[\s-]?shirt|polo|ao\s+polo|henley|tank\s*top|ao\s+ba\s+lo|ao\s+len|cashmere|len\s+merino|merino\s+cardigan|sweater|ao\s+co\s+lo|ao\s+co\s+tau|ao\s+lua)\b/i,
  },
  {
    category: 'DRESS_JUMPSUIT',
    regex: /\b(?:jumpsuit|dress|dresses|dam|mau\s+vay|chiec\s+vay|tim\s+vay)\b/i,
  },
  {
    category: 'TROUSERS_PANTS',
    regex:
      /\b(?:quan\s+tay|quan\s+au|chinos|culottes|quan\s+suong|quan\s+ong\s+suong|quan\s+ong\s+rong|quan\s+xep\s+ly|quan\s+dai|quan\s+jeans|quan\s+bo|quan\s+short|quan\s+sooc|cargo|jogger|trousers|pants|slacks|(?:mau|chiec|tim|mua)\s+quan)\b/i,
  },
  {
    category: 'FOOTWEAR',
    regex:
      /\b(?:giay|dep|eva|boots|boot|guoc|sandal|sandals|xang\s+dan|loafer|loafers|oxford|sneaker|sneakers|shoes|heels|cao\s+got)\b/i,
  },
  {
    category: 'BAG_ACCESSORY',
    regex:
      /\b(?:balo|backpack|tui\s+xach|tui\s+deo|tui\s+cheo|tui\s+da|tui\s+cam\s+tay|vi\s+da|bop\s+da|rfid|handbag|clutch|vi\s+cam\s+tay|khan\s+choang|that\s+lung|day\s+nit|nuoc\s+hoa|dau\s+thom|perfume|edp|boxer|quan\s+lot|quan\s+sip|tat\s+nam|tat\s+co|vo\s+nam|non\s+ket|mu\s+luoi\s+trai|phu\s+kien|trang\s+suc|kinh\s+mat|kinh\s+boi|mu\s+bao\s+hiem)\b/i,
  },
];

function extractCategoryTypesFromFolded(
  foldedWords: string,
): CanonicalProductCategoryType[] {
  if (!foldedWords) return [];
  const categories: CanonicalProductCategoryType[] = [];
  for (const rule of CATEGORY_RULES) {
    if (rule.regex.test(foldedWords)) {
      uniquePush(categories, rule.category);
    }
  }
  return categories;
}

// ----------------------------------------------------------------------------
// Non-Generic / Unstocked Specific Product Noun Extraction
// ----------------------------------------------------------------------------

const UNSTOCKED_NOUN_KEYWORDS = [
  ['giay truot bang', 'giay\\s+truot\\s+bang'],
  ['giay patin', 'giay\\s+(?:truot\\s+)?patin'],
  ['giay da bong', 'giay\\s+da\\s+(?:bong|banh)'],
  ['giay leo nui', 'giay\\s+leo\\s+nui'],
  ['giay cau long', 'giay\\s+cau\\s+long'],
  ['giay tennis', 'giay\\s+tennis'],
  ['giay bong ro', 'giay\\s+bong\\s+ro'],
  ['do boi', '(?:ao|do|quan|kinh)\\s+boi|bikini'],
  ['mu bao hiem', '(?:mu|non)\\s+bao\\s+hiem'],
  ['ao mua', 'ao\\s+mua|ao\\s+phao\\s+cuu\\s+sinh'],
  ['do ngu', 'do\\s+ngu|pijama|pyjama'],
  ['vay cuoi', '(?:vay|ao)\\s+cuoi\\s+co\\s+dau'],
  ['vali', 'vali(?:\\s+keo)?'],
  ['dong ho', 'dong\\s+ho(?:\\s+deo\\s+tay|\\s+thong\\s+minh)?'],
  ['my pham', 'my\\s+pham|son\\s+moi|kem\\s+chong\\s+nang'],
  ['dien thoai', 'dien\\s+thoai|iphone|laptop|tai\\s+nghe'],
] as const;

const SPECIALIZED_NOUN_PATTERNS = UNSTOCKED_NOUN_KEYWORDS.map(([keyword, src]) => ({
  keyword,
  regex: new RegExp(`\\b(?:${src})\\b`, 'i'),
}));

function extractStrictRequiredKeywords(foldedWords: string): string[] {
  const matched: string[] = [];
  for (const item of SPECIALIZED_NOUN_PATTERNS) {
    if (item.regex.test(foldedWords)) {
      uniquePush(matched, item.keyword);
    }
  }
  return matched;
}

const PREFERRED_STYLE_TOKENS = [
  'linen',
  'lua',
  'satin',
  'tweed',
  'cashmere',
  'merino',
  'organza',
  'gabardine',
  'cotton',
  'denim',
  'blazer',
  'cardigan',
  'trench',
  'culottes',
  'midi',
] as const;

function extractPreferredStyleTokens(foldedWords: string): string[] {
  const tokens: string[] = [];
  for (const tok of PREFERRED_STYLE_TOKENS) {
    const re = new RegExp(`\\b${tok}\\b`, 'i');
    if (re.test(foldedWords)) {
      tokens.push(tok);
    }
  }
  return tokens;
}

// ----------------------------------------------------------------------------
// Color Extraction (Diacritic-Safe Vietnamese + Explicit Unaccented "mau <x>")
// ----------------------------------------------------------------------------

interface ColorMatcherRule {
  group: CanonicalProductColorGroup;
  /** Matched against NFC-normalized lowercase Vietnamese + English */
  nfcRegex: RegExp;
  /** Matched against accent-folded text ONLY with explicit color prefix / unambiguous words */
  foldedExplicitRegex: RegExp;
  /** Matched against standalone `colorName` field values (even if unaccented) */
  standaloneColorFieldRegex: RegExp;
}

const COLOR_MATCHER_RULES: readonly ColorMatcherRule[] = [
  {
    group: 'WHITE_CREAM',
    nfcRegex:
      /(?<![\p{L}\p{N}])(?:trắng(?:\s+ngà|\s+sữa|\s+kem)?|(?:màu|tông|gam|tone|satin|lụa|linen|áo|đầm|váy|quần|blazer)\s+kem|kem\s+(?:ngà|sáng)|trắng\s+ivory|white|off[\s-]?white|cream|ivory)(?![\p{L}\p{N}])/iu,
    foldedExplicitRegex:
      /\b(?:(?:mau|tone|tong|gam)\s+(?:trang(?:\s+nga|\s+kem)?|kem|nga)|white|off[\s-]?white|cream|ivory|trang\s+nga)\b/i,
    standaloneColorFieldRegex:
      /\b(?:trang|kem|nga|white|off[\s-]?white|cream|ivory|ecru)\b/i,
  },
  {
    group: 'BLACK',
    nfcRegex: /(?<![\p{L}\p{N}])(?:đen|black|onyx)(?![\p{L}\p{N}])/iu,
    foldedExplicitRegex: /\b(?:(?:mau|tone|tong|gam)\s+den|black|onyx)\b/i,
    standaloneColorFieldRegex: /\b(?:den|black|onyx|jet)\b/i,
  },
  {
    group: 'BEIGE_SAND',
    nfcRegex:
      /(?<![\p{L}\p{N}])(?:(?:màu|tông|gam|tone)\s+be|be\s+(?:sáng|đậm|tự\s+nhiên|nhạt|cát)|màu\s+cát|vàng\s+cát|yến\s+mạch|beige|sand|nude|oatmeal|taupe)(?![\p{L}\p{N}])/iu,
    foldedExplicitRegex:
      /\b(?:(?:mau|tone|tong|gam)\s+(?:be|cat|nude)|beige|sand|nude|oatmeal|taupe|yen\s+mach)\b/i,
    standaloneColorFieldRegex:
      /\b(?:be|beige|cat|sand|nude|oatmeal|taupe|yen\s+mach)\b/i,
  },
  {
    group: 'BROWN_CACAO',
    nfcRegex:
      /(?<![\p{L}\p{N}])(?:nâu|cacao|cà\s+phê|brown|chocolate|camel|coffee|espresso|cognac|mocha)(?![\p{L}\p{N}])/iu,
    foldedExplicitRegex:
      /\b(?:(?:mau|tone|tong|gam)\s+(?:nau|cacao|ca\s+phe|camel)|brown|cacao|chocolate|camel|coffee|espresso|cognac|mocha)\b/i,
    standaloneColorFieldRegex:
      /\b(?:nau|brown|cacao|chocolate|camel|coffee|ca\s+phe|espresso|cognac|mocha)\b/i,
  },
  {
    group: 'RED_BURGUNDY',
    nfcRegex:
      /(?<![\p{L}\p{N}])(?:đỏ(?:\s+rượu|\s+đô|\s+tươi|\s+ẫm)?|màu\s+rượu\s+vang|burgundy|maroon|crimson|wine\s+red|(?<!cổ\s)red)(?![\p{L}\p{N}])/iu,
    foldedExplicitRegex:
      /\b(?:(?:mau|tone|tong|gam)\s+(?:do(?:\s+ruou|\s+do)?|ruou\s+vang)|burgundy|maroon|crimson|do\s+ruou|do\s+do)\b/i,
    standaloneColorFieldRegex:
      /\b(?:do|do\s+ruou|do\s+do|burgundy|maroon|crimson|red|wine)\b/i,
  },
  {
    group: 'PURPLE_VIOLET',
    nfcRegex:
      /(?<![\p{L}\p{N}])(?:tím|purple|violet|lavender|lilac|plum|mauve)(?![\p{L}\p{N}])/iu,
    foldedExplicitRegex:
      /\b(?:(?:mau|tone|tong|gam)\s+tim|purple|violet|lavender|lilac|plum|mauve)\b/i,
    standaloneColorFieldRegex:
      /\b(?:tim|purple|violet|lavender|lilac|plum|mauve)\b/i,
  },
  {
    group: 'BLUE_NAVY',
    nfcRegex:
      /(?<![\p{L}\p{N}])(?:xanh\s+(?:navy|dương|biển|lam|than|da\s+trời|coban)|navy|blue|cobalt|indigo|denim\s+xanh)(?![\p{L}\p{N}])/iu,
    foldedExplicitRegex:
      /\b(?:(?:mau|tone|tong|gam)\s+xanh\s+(?:navy|duong|bien|lam|than|da\s+troi|coban)|navy|blue|cobalt|indigo|xanh\s+navy|xanh\s+duong|xanh\s+than)\b/i,
    standaloneColorFieldRegex:
      /\b(?:xanh\s+(?:navy|duong|bien|lam|than|da\s+troi|coban)|navy|blue|cobalt|indigo)\b/i,
  },
  {
    group: 'GREEN_OLIVE',
    nfcRegex:
      /(?<![\p{L}\p{N}])(?:xanh\s+(?:rêu|lá|olive|lục|bạc\s+hà|mint|ngọc|sage)|olive|green|emerald|sage|mint)(?![\p{L}\p{N}])/iu,
    foldedExplicitRegex:
      /\b(?:(?:mau|tone|tong|gam)\s+xanh\s+(?:reu|la|olive|luc|mint|ngoc|sage)|olive|green|emerald|sage|mint|xanh\s+reu|xanh\s+olive|xanh\s+la)\b/i,
    standaloneColorFieldRegex:
      /\b(?:xanh\s+(?:reu|la|olive|luc|bac\s+ha|mint|ngoc|sage)|olive|green|emerald|sage|mint)\b/i,
  },
  {
    group: 'PINK',
    nfcRegex:
      /(?<![\p{L}\p{N}])(?:hồng(?:\s+phấn|\s+pastel|\s+đất|\s+cam)?|pink|blush|rose\s+pink|pastel\s+pink)(?![\p{L}\p{N}])/iu,
    foldedExplicitRegex:
      /\b(?:(?:mau|tone|tong|gam)\s+hong|pink|blush|hong\s+phan|hong\s+dat)\b/i,
    standaloneColorFieldRegex: /\b(?:hong|pink|blush|rose)\b/i,
  },
  {
    group: 'GREY',
    nfcRegex:
      /(?<![\p{L}\p{N}])(?:xám|(?:màu|tông|gam|tone|xám)\s+ghi|grey|gray|charcoal|silver)(?![\p{L}\p{N}])/iu,
    foldedExplicitRegex:
      /\b(?:(?:mau|tone|tong|gam)\s+(?:xam|ghi)|grey|gray|charcoal|silver|xam\s+ghi|xam\s+tro)\b/i,
    standaloneColorFieldRegex: /\b(?:xam|ghi|grey|gray|charcoal|silver)\b/i,
  },
  {
    group: 'GOLD_YELLOW',
    nfcRegex:
      /(?<![\p{L}\p{N}])(?:vàng(?:\s+đồng|\s+ánh\s+kim|\s+kem|\s+nhạt|\s+chanh|\s+mù\s+tạt)?|gold|yellow|mustard|champagne)(?![\p{L}\p{N}])/iu,
    foldedExplicitRegex:
      /\b(?:(?:mau|tone|tong|gam)\s+(?:vang|dong)|gold|yellow|mustard|champagne|vang\s+dong)\b/i,
    standaloneColorFieldRegex:
      /\b(?:vang|gold|yellow|mustard|champagne|vang\s+dong)\b/i,
  },
];

function extractColorGroupsFromQuery(
  rawText: string,
  foldedWords: string,
): CanonicalProductColorGroup[] {
  const nfc = normalizeNfcLower(rawText);
  const colors: CanonicalProductColorGroup[] = [];
  for (const rule of COLOR_MATCHER_RULES) {
    if (rule.nfcRegex.test(nfc) || rule.foldedExplicitRegex.test(foldedWords)) {
      uniquePush(colors, rule.group);
    }
  }
  return colors;
}

// ----------------------------------------------------------------------------
// Requested Size & Vietnamese Budget Parsing
// ----------------------------------------------------------------------------

const ALLOWED_REQUESTED_SIZES = new Set<RequestedProductSizeCode>([
  'XS',
  'S',
  'M',
  'L',
  'XL',
  'XXL',
  '28',
  '29',
  '30',
  '31',
  '32',
  '33',
  '34',
  '36',
  '39',
  '40',
  '41',
  '42',
  '43',
  '44',
  '45',
  '8ML',
  '50ML',
  'FREESIZE',
]);

function normalizeRequestedSizeToken(
  token: string | null | undefined,
): RequestedProductSizeCode | null {
  if (!token) return null;
  const normalized = normalizeSizeCode(token);
  if (ALLOWED_REQUESTED_SIZES.has(normalized as RequestedProductSizeCode)) {
    return normalized as RequestedProductSizeCode;
  }
  return null;
}

function extractRequestedSizeFromQuery(
  foldedWords: string,
): RequestedProductSizeCode | null {
  if (!foldedWords) return null;

  if (/\b(?:freesize|free\s+size|one\s+size)\b/i.test(foldedWords)) {
    return 'FREESIZE';
  }

  const prefixedMatch =
    /\b(?:size|co|sz|dung\s+tich)\s*(2xl|xxl|xl|xs|s|m|l|28|29|30|31|32|33|34|36|39|40|41|42|43|44|45|8ml|50ml|freesize)\b/i.exec(
      foldedWords,
    );
  if (prefixedMatch?.[1]) {
    return normalizeRequestedSizeToken(prefixedMatch[1]);
  }

  const volumeMatch = /\b(8ml|50ml)\b/i.exec(foldedWords);
  if (volumeMatch?.[1]) {
    return normalizeRequestedSizeToken(volumeMatch[1]);
  }

  const actionVerbSizeMatch =
    /\b(?:con\s+hang|con\s+san|mac|lay|chon)\s+(2xl|xxl|xl|xs)\b/i.exec(
      foldedWords,
    );
  if (actionVerbSizeMatch?.[1]) {
    return normalizeRequestedSizeToken(actionVerbSizeMatch[1]);
  }

  return null;
}

function parseViMoneyTokenToVnd(rawAmount: string): number | null {
  const folded = foldViAscii(rawAmount).trim();
  if (!folded) return null;

  // Compact million shorthand: "1tr5", "2tr850", "1trieu5", "1cu5"
  const compactMillion =
    /^(\d{1,3})\s*(?:tr|trieu|cu)\s*(\d{1,3})\b/i.exec(folded);
  if (compactMillion) {
    const whole = Number(compactMillion[1]);
    const fracStr = compactMillion[2]!;
    const fracScale =
      fracStr.length === 1
        ? 100_000
        : fracStr.length === 2
          ? 10_000
          : 1_000;
    const total = whole * 1_000_000 + Number(fracStr) * fracScale;
    return Number.isFinite(total) && total > 0 ? Math.round(total) : null;
  }

  // Decimal/integer millions: "3 trieu", "3.5tr", "1,5 trieu"
  const millionMatch =
    /^(\d{1,3}(?:[.,]\d{1,2})?)\s*(?:tr|trieu|cu)\b/i.exec(folded);
  if (millionMatch) {
    const val = Number(millionMatch[1]!.replace(',', '.'));
    return Number.isFinite(val) && val > 0
      ? Math.round(val * 1_000_000)
      : null;
  }

  // Thousands shorthand: "100k", "500 nghin", "250 ngan"
  const thousandMatch =
    /^(\d{1,5}(?:[.,]\d{1,2})?)\s*(?:k|nghin|ngan)\b/i.exec(folded);
  if (thousandMatch) {
    const val = Number(thousandMatch[1]!.replace(',', '.'));
    return Number.isFinite(val) && val > 0 ? Math.round(val * 1_000) : null;
  }

  // Formatted VND with thousands separators or explicit currency: "3.000.000", "3000000 vnd", "2,000,000d"
  const explicitVndMatch =
    /^(\d{1,3}(?:[.,]\d{3})+|\d{5,9})\s*(?:vnd|vnđ|dong|d)?\b/i.exec(folded);
  if (explicitVndMatch) {
    const digitsOnly = explicitVndMatch[1]!.replace(/[.,]/g, '');
    const val = Number(digitsOnly);
    return Number.isFinite(val) && val >= 10_000 ? Math.round(val) : null;
  }

  return null;
}

const MONEY_TOKEN_SOURCE =
  '(?:\\d{1,3}\\s*(?:tr|trieu|cu)\\s*\\d{1,3}|\\d{1,3}(?:[.,]\\d{1,2})?\\s*(?:tr|trieu|cu)|\\d{1,5}(?:[.,]\\d{1,2})?\\s*(?:k|nghin|ngan)|\\d{1,3}(?:[.,]\\d{3})+(?:\\s*(?:vnd|dong|d))?|\\d{5,9}\\s*(?:vnd|dong|d))';

function extractBudgetBoundsVnd(foldedText: string): {
  minPriceVnd: number | null;
  maxPriceVnd: number | null;
} {
  if (!foldedText) {
    return { minPriceVnd: null, maxPriceVnd: null };
  }

  // 1. Range: "tam 1tr5 - 2tr5", "tu 1 trieu den 3 trieu"
  const rangeRe = new RegExp(
    `(?:\\b(?:tam|khoang|tu|gia)\\s+)?(${MONEY_TOKEN_SOURCE})\\s*(?:-|–|—|~|\\bden\\b|\\btoi\\b)\\s*(${MONEY_TOKEN_SOURCE})`,
    'i',
  );
  const rangeMatch = rangeRe.exec(foldedText);
  if (rangeMatch?.[1] && rangeMatch?.[2]) {
    const lo = parseViMoneyTokenToVnd(rangeMatch[1]);
    const hi = parseViMoneyTokenToVnd(rangeMatch[2]);
    if (lo !== null && hi !== null) {
      return {
        minPriceVnd: Math.min(lo, hi),
        maxPriceVnd: Math.max(lo, hi),
      };
    }
  }

  let minPriceVnd: number | null = null;
  let maxPriceVnd: number | null = null;

  // 2. Upper bound: "duoi 100k", "duoi 3 trieu", "toi da 3500000 vnd", "khong qua 2tr", "ngan sach 3 trieu"
  const maxRe = new RegExp(
    `(?:\\b(?:duoi|toi\\s+da|khong\\s+qua|do\\s+lai|tro\\s+xuong|ngan\\s+sach(?:\\s+toi\\s+da)?)\\s+|<=?\\s*)(${MONEY_TOKEN_SOURCE}|\\d{5,9})`,
    'i',
  );
  const maxMatch = maxRe.exec(foldedText);
  if (maxMatch?.[1]) {
    maxPriceVnd = parseViMoneyTokenToVnd(
      /\d$/.test(maxMatch[1]) ? `${maxMatch[1]} vnd` : maxMatch[1],
    );
  }

  // 3. Lower bound: "tren 2 trieu", "toi thieu 1tr", "tu 1tr5 tro len"
  const minRe = new RegExp(
    `(?:\\b(?:tren|toi\\s+thieu|it\\s+nhat)\\s+|>=?\\s*)(${MONEY_TOKEN_SOURCE}|\\d{5,9})`,
    'i',
  );
  const minMatch = minRe.exec(foldedText);
  if (minMatch?.[1]) {
    minPriceVnd = parseViMoneyTokenToVnd(
      /\d$/.test(minMatch[1]) ? `${minMatch[1]} vnd` : minMatch[1],
    );
  } else {
    const fromUpRe = new RegExp(
      `\\btu\\s+(${MONEY_TOKEN_SOURCE})\\s+tro\\s+len\\b`,
      'i',
    );
    const fromUpMatch = fromUpRe.exec(foldedText);
    if (fromUpMatch?.[1]) {
      minPriceVnd = parseViMoneyTokenToVnd(fromUpMatch[1]);
    }
  }

  return { minPriceVnd, maxPriceVnd };
}

function extractOccasionHint(foldedWords: string): string | null {
  if (!foldedWords) return null;
  if (/\b(?:cong\s+so|di\s+lam|van\s+phong|hop)\b/i.test(foldedWords)) {
    return 'cong-so-hien-dai';
  }
  if (/\b(?:du\s+tiec|di\s+tiec|tiec\s+toi|gala|da\s+hoi)\b/i.test(foldedWords)) {
    return 'du-tiec-toi';
  }
  if (/\b(?:di\s+cuoi|le\s+cuoi|dam\s+cuoi)\b/i.test(foldedWords)) {
    return 'le-cuoi-thanh-lich';
  }
  if (/\b(?:trien\s+lam|nghe\s+thuat)\b/i.test(foldedWords)) {
    return 'trien-lam-nghe-thuat';
  }
  if (/\b(?:cuoi\s+tuan|dao\s+pho|di\s+choi|du\s+lich|hen\s+ho)\b/i.test(foldedWords)) {
    return 'cuoi-tuan-thu-thai';
  }
  return null;
}

// ----------------------------------------------------------------------------
// 1. detectExplicitProductQuery
// ----------------------------------------------------------------------------

const EXCHANGE_ALTERNATIVE_BROWSE_RE =
  /\b(?:(?:tim|goi\s+y|xem|chon|tu\s+van|doi\s+sang|mua\s+sang)\s+(?:cac\s+|nhung\s+)?(?:mau\s+)?(?:ao\s+blazer|ao\s+so\s+mi|ao\s+polo|ao\s+thun|san\s+pham|ao|dam|vay|quan|blazer|giay|dep|balo|vi|nuoc\s+hoa|tui|do|mau)\s+khac|mau\s+(?:[a-z]+\s+){0,2}khac\s+de\s+(?:minh\s+|em\s+|chi\s+|anh\s+)?doi)\b/i;

const EXTENDED_AMBIENT_DEICTIC_RE =
  /\b(?:mau|ao|vay|dam|quan|san\s+pham|chiec|mon|set|bo|blazer|so\s+mi|polo|giay|dep|balo|vi|chai|nuoc\s+hoa|cai)(?:\s+(?:ma\s+)?(?:minh|toi|em|chi|anh|khach))?\s+(?:nay|dang\s+xem)\b/i;

const DISCOUNT_PERCENT_FAQ_RE =
  /\b(?:uu\s+dai\s+.*\s+giam\s+bao\s+nhieu|giam\s+bao\s+nhieu\s+(?:phan\s+tram|%))\b/i;

const EXPLICIT_RECOMMEND_OR_FILTER_VERB_RE =
  /\b(?:goi\s+y|tu\s+van|tim(?:\s+giup|\s+kiem)?|loc\s+giup|chon\s+phoi|dang\s+chon\s+phoi|mac\s+gi)\b/i;

const ORDER_OR_POST_PURCHASE_BLOCK_RE =
  /\b(?:(?:ord|bl|tx|rma|inv)-[a-z0-9][a-z0-9-]{1,}|1c26ttr[a-z0-9]*|kiem\s+tra\s+don|tra\s+cuu\s+don|don\s+hang|ma\s+don|van\s+don|trang\s+thai\s+don|giao\s+den\s+dau|chua\s+nhan\s+duoc|huy\s+don|(?:ao|vay|dam|quan|hang|do)\s+(?:vua\s+)?nhan(?:\s+roi|\s+ve)?|vua\s+nhan\s+(?:ao|vay|dam|quan|hang|do)|moi\s+nhan\s+hang|muon\s+doi\s+(?:size|do|hang|tra)|can\s+doi\s+(?:size|do|hang|tra)|doi\s+size\s+(?:don|giup|cho|ao|vay|dam|quan)|muon\s+tra\s+hang|yeu\s+cau\s+(?:doi|tra|hoan|rma)|hoan\s+tien|bi\s+rach|bung\s+chi|hang\s+loi|san\s+pham\s+loi|hang\s+co\s+van\s+de|giao\s+nham|giao\s+sai|thieu\s+hang|bien\s+lai|da\s+chuyen\s+khoan|bi\s+tru\s+tien|doi\s+soat|khieu\s+nai|shop\s+ho\s+tro\s+giup|can\s+ho\s+tro\s+don|gap\s+nhan\s+vien|noi\s+chuyen\s+voi\s+nhan\s+vien|chuyen\s+vien\s+cskh|nhan\s+vien\s+cskh)\b/i;

const STORE_POLICY_OR_FAQ_BLOCK_RE =
  /\b(?:mo\s+cua\s+may\s+gio|gio\s+mo\s+cua|dong\s+cua\s+may\s+gio|dia\s+chi\s+(?:shop|cua\s+hang|showroom)|showroom\s+o\s+dau|chinh\s+sach|quy\s+dinh|phi\s+ship|phi\s+van\s+chuyen|freeship|mien\s+phi\s+van\s+chuyen|giao\s+hang\s+(?:bao\s+lau|mat\s+may|hoa\s+toc)|giao\s+hoa\s+toc\s+noi\s+thanh|thanh\s+toan\s+(?:vietqr|cod|bitcoin|tien\s+ma\s+hoa)|bao\s+mat|quyen\s+rieng\s+tu|tu\s+dong\s+xoa\s+cung|15\s+phut|huan\s+luyen\s+ai|ma\s+giam\s+gia|voucher|black\s+friday|hoan\s+tien\s+100|sop\s+kiem\s+dinh|nhap_ai)\b/i;

const FABRIC_CARE_FAQ_RE =
  /\b(?:giat\s+may|giat\s+tay|giat\s+kho|dry\s+clean|cach\s+giat|nen\s+giat|phoi\s+nang|phoi\s+ngang|bong\s+ram|la\s+hoi|ui\s+hoi|bao\s+quan|moc\s+go|tui\s+giat|vat\s+xoan|ph\s+trung\s+tinh)\b/i;

const EXPLICIT_PRODUCT_BROWSE_ACTION_RE =
  /\b(?:tim(?:\s+giup|\s+kiem|\s+cho)?|loc\s+giup|goi\s+y\s+(?:mau|san\s+pham|ao|dam|vay|quan|blazer|giay|dep|balo|vi|nuoc\s+hoa|trang\s+phuc|outfit|set|phoi\s+do|do)|shop\s+co\s+(?:mau|ban|ao|dam|vay|quan|blazer|giay|dep|balo|vi|nuoc\s+hoa|boxer|tat|tui|san\s+pham)|co\s+mau\s+.*\s+(?:khong|ko|k)\b|co\s+ban\s+|con\s+size|con\s+hang|con\s+san|con\s+mau|co\s+mau\s+gi|gia\s+bao\s+nhieu|bao\s+nhieu\s+tien|gia\s+ao|gia\s+quan|gia\s+blazer|gia\s+giay|gia\s+nuoc\s+hoa|muon\s+mua|can\s+mua|cho\s+(?:minh|em|chi|anh)\s+xem\s+mau)\b/i;

const STYLING_RECOMMENDATION_RE =
  /\b(?:phoi\s+do|mix\s*(?:&|and|va)?\s*match|len\s+set|set\s+do|outfit|outfits|goi\s+y\s+(?:phoi\s+do|trang\s+phuc|set|do\s+di)|tu\s+van\s+(?:phoi\s+do|trang\s+phuc)|mac\s+gi\s+di|trang\s+phuc\s+.*\s+(?:cho\s+dip|di\s+tiec|du\s+tiec|di\s+lam|cong\s+so))\b/i;

const EXPLICIT_PRODUCT_SLUG_OR_ID_RE =
  /\b(?:prod_[a-z0-9_]+|(?:ao|quan|giay|dep|nuoc-hoa|balo|vi|that-lung|non|tat)-[a-z0-9]+-[a-z0-9-]+)\b/i;

const PERSONAL_FIT_ON_PRODUCT_RE =
  /\b(?:mac|chon|lay|hop|vua|tinh\s+giup\s+.*\s+size|size\s+nao(?:\s+hop|\s+vua|\s+chuan)?)\b/i;

export function detectExplicitProductQuery(
  messageText: string,
  options?: DetectExplicitProductQueryOptions,
): ExplicitProductQueryDetectionResult {
  const raw = typeof messageText === 'string' ? messageText.trim() : '';
  const foldedText = foldViAscii(raw);
  const foldedWords = foldSlugToWords(raw);

  const categoryTypes = extractCategoryTypesFromFolded(foldedWords);
  const strictRequiredKeywords = extractStrictRequiredKeywords(foldedWords);
  const colorKeywords = extractColorGroupsFromQuery(raw, foldedWords);
  const requestedSize = extractRequestedSizeFromQuery(foldedWords);
  const { minPriceVnd, maxPriceVnd } = extractBudgetBoundsVnd(foldedText);
  const occasion = extractOccasionHint(foldedWords);
  const preferredStyleTokens = extractPreferredStyleTokens(foldedWords);

  const effectiveIntent =
    options?.conversationalIntent ?? classifyConversationalIntent(raw).intent;
  const referencesAmbientProduct =
    shouldInjectAmbientProduct(
      raw,
      effectiveIntent,
      Boolean(options?.hasExplicitProductAction),
    ) ||
    (!isSmallTalkIntent(effectiveIntent) &&
      EXTENDED_AMBIENT_DEICTIC_RE.test(foldedWords));

  const constraints: ProductQueryConstraints = {
    categoryTypes,
    strictRequiredKeywords,
    specificNounPhrase: strictRequiredKeywords[0] ?? null,
    colorKeywords,
    requestedSize,
    minPriceVnd,
    maxPriceVnd,
    occasion,
    referencesAmbientProduct,
    preferredStyleTokens,
  };

  const makeNone = (signals: string[] = []): ExplicitProductQueryDetectionResult => ({
    shouldQueryCatalogProducts: false,
    queryKind: 'NONE',
    queryType: 'NONE',
    matchedSignals: signals,
    constraints,
  });

  const makeHit = (
    kind: Exclude<ExplicitProductQueryKind, 'NONE'>,
    signals: string[],
  ): ExplicitProductQueryDetectionResult => ({
    shouldQueryCatalogProducts: true,
    queryKind: kind,
    queryType: kind,
    matchedSignals: signals,
    constraints,
  });

  if (!foldedWords) {
    return makeNone(['EMPTY_MESSAGE']);
  }

  // 0. Explicit PDP product action button
  if (options?.hasExplicitProductAction === true) {
    return makeHit('DEICTIC_AMBIENT_PRODUCT', ['EXPLICIT_PDP_PRODUCT_ACTION']);
  }

  // 1. Pure small talk (greetings, thanks, farewells) -> NEVER query products
  if (isSmallTalkIntent(effectiveIntent)) {
    return makeNone(['SMALL_TALK_SUPPRESSED']);
  }

  // 2. Explicit request to browse alternative product models for exchange
  if (EXCHANGE_ALTERNATIVE_BROWSE_RE.test(foldedWords)) {
    return makeHit('EXCHANGE_ALTERNATIVE_SEARCH', ['EXCHANGE_ALTERNATIVE_BROWSE']);
  }

  // 3. Order tracking, RMA, receipt verification, size exchange on existing purchased item, or vague support
  if (
    options?.activeOrderOrRmaTurn === true ||
    effectiveIntent === ConversationalIntentCategory.ORDER_OR_RMA_SUPPORT ||
    ORDER_OR_POST_PURCHASE_BLOCK_RE.test(foldedText)
  ) {
    return makeNone(['ORDER_OR_RMA_TURN_SUPPRESSED']);
  }

  const isPureDiscountPolicyFaq =
    DISCOUNT_PERCENT_FAQ_RE.test(foldedWords) &&
    !EXPLICIT_RECOMMEND_OR_FILTER_VERB_RE.test(foldedWords);

  const hasBrowseAction = EXPLICIT_PRODUCT_BROWSE_ACTION_RE.test(foldedWords);
  const hasStylingSignal =
    !isPureDiscountPolicyFaq && STYLING_RECOMMENDATION_RE.test(foldedWords);
  const hasProductSlugOrId = EXPLICIT_PRODUCT_SLUG_OR_ID_RE.test(foldedText);

  // 4. Pure Fabric Care / Washing FAQ (unless explicitly asking to search/buy a product)
  if (FABRIC_CARE_FAQ_RE.test(foldedWords) && !hasBrowseAction && !hasStylingSignal) {
    return makeNone(['FABRIC_CARE_FAQ_SUPPRESSED']);
  }

  // 5. Store Policy / Opening Hours / Shipping / Privacy / Voucher FAQ
  if (
    STORE_POLICY_OR_FAQ_BLOCK_RE.test(foldedWords) &&
    !hasBrowseAction &&
    !hasStylingSignal &&
    !hasProductSlugOrId
  ) {
    return makeNone(['STORE_POLICY_FAQ_SUPPRESSED']);
  }

  // 6. Deictic reference to the currently viewed product ("mẫu mình đang xem còn màu gì?", "áo này size M còn không?")
  if (referencesAmbientProduct) {
    return makeHit('DEICTIC_AMBIENT_PRODUCT', ['AMBIENT_DEICTIC_REFERENCE']);
  }

  // 7. Styling / Outfit / Occasion recommendation
  if (hasStylingSignal) {
    const signals = ['STYLING_OR_OUTFIT_REQUEST'];
    if (occasion) signals.push(`OCCASION:${occasion}`);
    if (maxPriceVnd !== null) signals.push(`MAX_BUDGET:${maxPriceVnd}`);
    return makeHit('STYLING_RECOMMENDATION', signals);
  }

  const hasTargetProductNoun =
    categoryTypes.length > 0 ||
    strictRequiredKeywords.length > 0 ||
    hasProductSlugOrId;

  // 8. Explicit product search / stock / price / color / catalog query
  if (hasBrowseAction && (hasTargetProductNoun || occasion !== null || maxPriceVnd !== null)) {
    const signals = ['EXPLICIT_PRODUCT_SEARCH'];
    if (categoryTypes.length > 0) signals.push(`CATEGORIES:${categoryTypes.join(',')}`);
    if (strictRequiredKeywords.length > 0) {
      signals.push(`STRICT_NOUNS:${strictRequiredKeywords.join(',')}`);
    }
    if (requestedSize) signals.push(`SIZE:${requestedSize}`);
    if (colorKeywords.length > 0) signals.push(`COLORS:${colorKeywords.join(',')}`);
    if (maxPriceVnd !== null) signals.push(`MAX_PRICE:${maxPriceVnd}`);
    return makeHit('PRODUCT_SEARCH', signals);
  }

  // 9. Personal body measurements paired with a concrete target product/category/slug fit inquiry
  //    (e.g. "mình cao 1m65 nặng 52kg mặc Áo Blazer Linen Dáng Suông size nào hợp?")
  //    NOTE: Bare measurements WITHOUT a target product/category return false!
  const bodyMetrics = extractBodyMetricsFromText(raw);
  const hasBodyMeasurements =
    bodyMetrics.heightCm !== null || bodyMetrics.weightKg !== null;
  if (
    hasBodyMeasurements &&
    hasTargetProductNoun &&
    PERSONAL_FIT_ON_PRODUCT_RE.test(foldedWords)
  ) {
    const signals = ['PERSONAL_PRODUCT_FIT_QUERY'];
    if (hasProductSlugOrId) signals.push('EXPLICIT_PRODUCT_IDENTIFIER');
    if (categoryTypes.length > 0) signals.push(`CATEGORIES:${categoryTypes.join(',')}`);
    return makeHit('PRODUCT_SEARCH', signals);
  }

  return makeNone(['NO_EXPLICIT_PRODUCT_QUERY']);
}

// ----------------------------------------------------------------------------
// 2. filterStrictlyMatchingProductCards
// ----------------------------------------------------------------------------

function readStringField(
  card: Record<string, unknown>,
  keys: readonly string[],
): string {
  for (const key of keys) {
    const val = card[key];
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return '';
}

function extractCardPriceVnd(card: Record<string, unknown>): number | null {
  const priceKeys = [
    'salePriceVnd',
    'priceVnd',
    'minPriceVnd',
    'basePriceVnd',
    'price',
  ] as const;
  for (const key of priceKeys) {
    const val = card[key];
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
      return val;
    }
    if (typeof val === 'string' && val.trim()) {
      const n = Number(val.replace(/[^\d.-]/g, ''));
      if (Number.isFinite(n) && n > 0) {
        return n;
      }
    }
  }
  return null;
}

function resolveCandidateCardCategories(
  card: Record<string, unknown>,
): CanonicalProductCategoryType[] {
  // Priority 1: actual item identity (`name`, `title`, `slug`)
  const primaryIdentity = foldSlugToWords(
    [
      readStringField(card, ['name', 'title', 'productName']),
      readStringField(card, ['slug', 'productSlug']),
    ]
      .filter(Boolean)
      .join(' '),
  );
  const fromIdentity = extractCategoryTypesFromFolded(primaryIdentity);
  if (fromIdentity.length > 0) {
    return fromIdentity;
  }

  // Priority 2: explicit category / subCategory / categorySlug metadata
  const categoryMeta = foldSlugToWords(
    [
      readStringField(card, ['category', 'categorySlug', 'categoryName']),
      readStringField(card, ['subCategory', 'subCategorySlug']),
    ]
      .filter(Boolean)
      .join(' '),
  );
  return extractCategoryTypesFromFolded(categoryMeta);
}

function collectCandidateColorTexts(card: Record<string, unknown>): {
  explicitColorFields: string[];
  descriptiveTextNfc: string;
  descriptiveSlugFolded: string;
} {
  const explicitColorFields: string[] = [];
  for (const key of ['colorName', 'color', 'primaryColor']) {
    const v = card[key];
    if (typeof v === 'string' && v.trim()) {
      explicitColorFields.push(v.trim());
    }
  }

  if (Array.isArray(card.colors)) {
    for (const c of card.colors) {
      if (typeof c === 'string' && c.trim()) {
        explicitColorFields.push(c.trim());
      } else if (c && typeof c === 'object') {
        const rec = c as Record<string, unknown>;
        const label = readStringField(rec, ['colorName', 'name', 'label', 'code']);
        if (label) explicitColorFields.push(label);
      }
    }
  }

  if (Array.isArray(card.variants)) {
    for (const v of card.variants) {
      if (v && typeof v === 'object') {
        const rec = v as Record<string, unknown>;
        const inStock =
          rec.inStock !== false &&
          (typeof rec.availableQty !== 'number' || rec.availableQty > 0);
        if (inStock) {
          const label = readStringField(rec, ['colorName', 'color']);
          if (label) explicitColorFields.push(label);
        }
      }
    }
  }

  const descriptiveTextNfc = normalizeNfcLower(
    [
      readStringField(card, ['name', 'title', 'productName']),
      readStringField(card, ['description', 'fabric', 'fabricComposition']),
    ]
      .filter(Boolean)
      .join(' '),
  );

  const descriptiveSlugFolded = foldSlugToWords(
    readStringField(card, ['slug', 'productSlug']),
  );

  return { explicitColorFields, descriptiveTextNfc, descriptiveSlugFolded };
}

function resolveCandidateColorGroups(
  card: Record<string, unknown>,
): CanonicalProductColorGroup[] {
  const { explicitColorFields, descriptiveTextNfc, descriptiveSlugFolded } =
    collectCandidateColorTexts(card);
  const groups: CanonicalProductColorGroup[] = [];

  for (const rawColor of explicitColorFields) {
    const nfc = normalizeNfcLower(rawColor);
    const folded = foldSlugToWords(rawColor);
    for (const rule of COLOR_MATCHER_RULES) {
      if (rule.nfcRegex.test(nfc) || rule.standaloneColorFieldRegex.test(folded)) {
        uniquePush(groups, rule.group);
      }
    }
  }

  for (const rule of COLOR_MATCHER_RULES) {
    if (
      rule.nfcRegex.test(descriptiveTextNfc) ||
      rule.foldedExplicitRegex.test(descriptiveSlugFolded)
    ) {
      uniquePush(groups, rule.group);
    }
  }

  return groups;
}

function isCandidateInStockAndHasSize(
  card: Record<string, unknown>,
  requestedSize: RequestedProductSizeCode | null,
): boolean {
  if (card.inStock === false) {
    return false;
  }
  if (typeof card.availableQty === 'number' && card.availableQty <= 0) {
    return false;
  }
  if (typeof card.stockQty === 'number' && card.stockQty <= 0) {
    return false;
  }

  // Extract in-stock size codes with priority on `inStockSizes` over `availableSizes`
  let hasSizeMetadata = false;
  const inStockSizeSet = new Set<string>();

  if (Array.isArray(card.inStockSizes)) {
    hasSizeMetadata = true;
    if (card.inStockSizes.length === 0) {
      return false;
    }
    for (const entry of card.inStockSizes) {
      if (typeof entry === 'string') {
        const norm = normalizeSizeCode(entry);
        if (norm) inStockSizeSet.add(norm);
      }
    }
  } else if (Array.isArray(card.variants)) {
    const sizedVariants = card.variants.filter(
      (v): v is Record<string, unknown> =>
        Boolean(v && typeof v === 'object' && ('size' in v || 'sizeCode' in v)),
    );
    if (sizedVariants.length > 0) {
      hasSizeMetadata = true;
      for (const v of sizedVariants) {
        const variantInStock =
          v.inStock !== false &&
          (typeof v.availableQty !== 'number' || v.availableQty > 0) &&
          (typeof v.stockQty !== 'number' || v.stockQty > 0);
        if (variantInStock) {
          const norm = normalizeSizeCode(readStringField(v, ['sizeCode', 'size']));
          if (norm) inStockSizeSet.add(norm);
        }
      }
      if (inStockSizeSet.size === 0) {
        return false;
      }
    }
  } else {
    const sizeArray = Array.isArray(card.availableSizes)
      ? card.availableSizes
      : Array.isArray(card.sizes)
        ? card.sizes
        : null;
    if (sizeArray) {
      hasSizeMetadata = true;
      if (sizeArray.length === 0) {
        return false;
      }
      for (const entry of sizeArray) {
        if (typeof entry === 'string') {
          const norm = normalizeSizeCode(entry);
          if (norm) inStockSizeSet.add(norm);
        } else if (entry && typeof entry === 'object') {
          const rec = entry as Record<string, unknown>;
          const entryInStock =
            rec.inStock !== false &&
            (typeof rec.availableQty !== 'number' || rec.availableQty > 0);
          if (entryInStock) {
            const norm = normalizeSizeCode(
              readStringField(rec, ['sizeCode', 'size', 'code']),
            );
            if (norm) inStockSizeSet.add(norm);
          }
        }
      }
      if (inStockSizeSet.size === 0) {
        return false;
      }
    }
  }

  if (requestedSize && hasSizeMetadata) {
    return inStockSizeSet.has(requestedSize);
  }

  return true;
}

function buildSearchableCardCorpusFolded(card: Record<string, unknown>): string {
  return foldSlugToWords(
    [
      readStringField(card, ['name', 'title', 'productName']),
      readStringField(card, ['slug', 'productSlug']),
      readStringField(card, ['category', 'categorySlug', 'subCategory']),
      readStringField(card, ['fabric', 'fabricComposition', 'description']),
    ]
      .filter(Boolean)
      .join(' '),
  );
}

/**
 * Post-retrieval deterministic product card filter.
 * Guarantees 1–3 strictly matching cards (capped at `Math.max(1, Math.min(3, maxCards))`)
 * and returns `[]` (NEVER unrelated fallback products!) when 0 candidates satisfy all constraints.
 */
export function filterStrictlyMatchingProductCards<
  T extends Record<string, unknown>,
>(
  constraints: ProductQueryConstraints,
  candidateCards: readonly T[],
  maxCards = 3,
): T[] {
  if (!Array.isArray(candidateCards) || candidateCards.length === 0) {
    return [];
  }

  const effectiveCap = Math.max(1, Math.min(3, Math.floor(maxCards) || 3));
  const scoredMatches: Array<{ card: T; score: number; index: number }> = [];

  for (let idx = 0; idx < candidateCards.length; idx += 1) {
    const card = candidateCards[idx];
    if (!card || typeof card !== 'object') continue;

    const corpus = buildSearchableCardCorpusFolded(card);
    let score = 0;

    // 1. Strict required non-generic product nouns (e.g. "giay truot bang", "ao boi")
    if (constraints.strictRequiredKeywords.length > 0) {
      const allRequiredMatched = constraints.strictRequiredKeywords.every((kw) => {
        const kwFolded = foldSlugToWords(kw);
        return kwFolded.length > 0 && corpus.includes(kwFolded);
      });
      if (!allRequiredMatched) {
        continue;
      }
      score += 30;
    }

    // 2. Strict category check when user requested specific garment categories
    if (constraints.categoryTypes.length > 0) {
      const cardCategories = resolveCandidateCardCategories(card);
      const matchesCategory = cardCategories.some((cat) =>
        constraints.categoryTypes.includes(cat),
      );
      if (!matchesCategory) {
        continue;
      }
      score += 20;
    }

    // 3. Stock & requested size check
    if (!isCandidateInStockAndHasSize(card, constraints.requestedSize)) {
      continue;
    }
    if (constraints.requestedSize) {
      score += 15;
    }

    // 4. Price ceiling & floor check
    const priceVnd = extractCardPriceVnd(card);
    if (priceVnd !== null && priceVnd > 0) {
      if (
        constraints.maxPriceVnd !== null &&
        priceVnd > constraints.maxPriceVnd
      ) {
        continue;
      }
      if (
        constraints.minPriceVnd !== null &&
        priceVnd < constraints.minPriceVnd
      ) {
        continue;
      }
      if (constraints.maxPriceVnd !== null || constraints.minPriceVnd !== null) {
        score += 10;
      }
    }

    // 5. Color constraint check
    if (constraints.colorKeywords.length > 0) {
      const cardColors = resolveCandidateColorGroups(card);
      const matchesColor = cardColors.some((c) =>
        constraints.colorKeywords.includes(c),
      );
      if (!matchesColor) {
        continue;
      }
      score += 15;
    }

    // 6. Soft ranking boost for fabric/style tokens (e.g. "linen", "lua", "blazer") & occasion
    if (
      Array.isArray(constraints.preferredStyleTokens) &&
      constraints.preferredStyleTokens.length > 0
    ) {
      for (const tok of constraints.preferredStyleTokens) {
        if (corpus.includes(tok)) {
          score += 5;
        }
      }
    }

    if (constraints.occasion) {
      const rawOccasions = (card as Record<string, unknown>).occasionSlugs;
      const occasionSlugs = Array.isArray(rawOccasions)
        ? rawOccasions.map((o: unknown) => String(o))
        : [];
      if (
        occasionSlugs.includes(constraints.occasion) ||
        corpus.includes(foldSlugToWords(constraints.occasion))
      ) {
        score += 6;
      }
    }

    scoredMatches.push({ card, score, index: idx });
  }

  if (scoredMatches.length === 0) {
    return [];
  }

  scoredMatches.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.index - b.index;
  });

  return scoredMatches.slice(0, effectiveCap).map((entry) => entry.card);
}

// ----------------------------------------------------------------------------
// 3. evaluateAiTriageDispatchGate (Pure 3-Tier CSKH Triage Engine)
// ----------------------------------------------------------------------------

export type AiTriageTier =
  | 'TIER_1_SELF_SERVE'
  | 'TIER_2_AI_CLARIFYING'
  | 'TIER_3_AUTO_DISPATCH';

export type AiTriageActionableIssueCategory =
  | 'DAMAGE_WITH_PROOF'
  | 'PRE_SHIP_ORDER_MODIFICATION'
  | 'PAYMENT_OR_VAT_DISCREPANCY'
  | 'POLICY_EXCEPTION_REQUEST'
  | 'VERIFIED_RETURN_DOSSIER_READY';

export type AiTriageClarificationField =
  | 'ORDER_CODE'
  | 'ISSUE_DETAILS'
  | 'GARMENT_DAMAGE_PHOTO'
  | 'VALID_PAYMENT_RECEIPT'
  | 'TARGET_EXCHANGE_SIZE';

export interface AiTriageDispatchGateInput {
  messageText?: string | null;
  conversationalIntent?: ConversationalIntentCategory | string | null;
  isExplicitHumanRequest?: boolean;
  rmaCreated?: boolean;
  rmaCode?: string | null;
  hasIdentifiedOrder?: boolean;
  orderCode?: string | null;
  issueCategory?: AiTriageActionableIssueCategory | string | null;
  hasGarmentPhotoProof?: boolean;
  hasValidReceiptProof?: boolean;
  uploadedImageCategory?: ChatImageProofCategory | string | null;
  hasPaymentDiscrepancyConfirmed?: boolean;
  hasVerifiedReturnDossier?: boolean;
}

export interface AiTriageDispatchGateResult {
  tier: AiTriageTier;
  allowAutoDispatch: boolean;
  triggerReason: ChatAutoDispatchReason | null;
  matchedIssueCategory: AiTriageActionableIssueCategory | null;
  missingClarificationFields: AiTriageClarificationField[];
  rationaleVi: string;
}

const ACTIONABLE_TIER3_ISSUE_SET = new Set<AiTriageActionableIssueCategory>([
  'DAMAGE_WITH_PROOF',
  'PRE_SHIP_ORDER_MODIFICATION',
  'PAYMENT_OR_VAT_DISCREPANCY',
  'POLICY_EXCEPTION_REQUEST',
  'VERIFIED_RETURN_DOSSIER_READY',
]);

const EXPLICIT_HUMAN_CSKH_REQUEST_RE =
  /\b(?:gap\s+(?:truc\s+tiep\s+)?(?:nhan\s+vien|chuyen\s+vien|tu\s+van\s+vien|nguoi\s+that|cskh)|noi\s+chuyen\s+voi\s+(?:nhan\s+vien|chuyen\s+vien|cskh|nguoi\s+that)|chuyen\s+(?:cho\s+|sang\s+)?(?:nhan\s+vien|chuyen\s+vien|cskh)|chat\s+voi\s+(?:nhan\s+vien|nguoi\s+that)|ket\s+noi\s+(?:nhan\s+vien|chuyen\s+vien|cskh)|can\s+nhan\s+vien\s+(?:cskh|tu\s+van|ho\s+tro))\b/i;

const EXPLICIT_ORDER_CODE_IN_MESSAGE_RE =
  /\b(?:ord|bl|tx|inv)-[a-z0-9][a-z0-9-]{1,}\b|\b1c26ttr[a-z0-9]*\b/i;

const DAMAGE_DEFECT_CLAIM_RE =
  /\b(?:bi\s+rach|bung\s+chi|sut\s+chi|loi\s+duong\s+may|hang\s+bi\s+loi|san\s+pham\s+loi|ao\s+bi\s+loi|vay\s+bi\s+loi|dam\s+bi\s+loi|o\s+ban|vet\s+ban|hong\s+khoa|dut\s+cuc|giao\s+sai\s+mau|giao\s+nham\s+mau|thieu\s+hang)\b/i;

const PRE_SHIP_MODIFICATION_RE =
  /\b(?:doi\s+dia\s+chi(?:\s+giao|\s+nhan)?|sua\s+dia\s+chi|thay\s+doi\s+dia\s+chi|doi\s+so\s+dien\s+thoai\s+nhan|huy\s+don(?:\s+hang)?(?:\s+truoc\s+khi\s+giao)?|gop\s+don)\b/i;

const PAYMENT_OR_VAT_DISCREPANCY_RE =
  /\b(?:chuyen\s+khoan\s+roi\s+nhung|da\s+thanh\s+toan\s+nhung\s+(?:don\s+)?(?:bi\s+huy|chua\s+cap\s+nhat)|bi\s+tru\s+tien(?:\s+2\s+lan)?|lech\s+so\s+tien|thua\s+tien|xuat\s+hoa\s+don\s+(?:vat|gtgt|do|cong\s+ty)|sai\s+thong\s+tin\s+hoa\s+don|mst\s+cong\s+ty)\b/i;

const POLICY_EXCEPTION_REQUEST_RE =
  /\b(?:qua\s+han\s+doi\s+tra|het\s+han\s+doi\s+tra|lo\s+cat\s+tag|mat\s+tag|mat\s+mac|ngoai\s+le\s+doi\s+tra|xin\s+ho\s+tro\s+ngoai\s+le)\b/i;

const VAGUE_SUPPORT_OR_EXCHANGE_RE =
  /\b(?:shop\s+ho\s+tro\s+giup|shop\s+oi\s+giup|minh\s+can\s+ho\s+tro|can\s+shop\s+ho\s+tro|hang\s+co\s+van\s+de|don\s+hang\s+co\s+van\s+de|san\s+pham\s+co\s+van\s+de|(?:ao|vay|dam|quan|do)\s+(?:vua\s+)?nhan(?:\s+roi|\s+ve)?\s+mac\s+(?:hoi\s+)?(?:chat|rong)|mac\s+hoi\s+(?:chat|rong)|muon\s+doi\s+(?:do|hang|size|ao|vay|dam|quan)|can\s+doi\s+(?:do|hang|size)|muon\s+tra\s+(?:do|hang)|hoan\s+tien\s+giup)\b/i;

const PURE_ORDER_TRACKING_LOOKUP_RE =
  /\b(?:kiem\s+tra\s+don|tra\s+cuu\s+don|trang\s+thai\s+don|van\s+don|giao\s+(?:den|toi)\s+dau|bao\s+gio\s+giao)\b/i;

export function evaluateAiTriageDispatchGate(
  input: AiTriageDispatchGateInput,
): AiTriageDispatchGateResult {
  const rawMessage =
    typeof input.messageText === 'string' ? input.messageText.trim() : '';
  const foldedText = foldViAscii(rawMessage);
  const foldedWords = foldSlugToWords(rawMessage);

  // 1. Tier 3(a): Explicit customer request to meet/chat with a human CSKH agent
  const isExplicitHuman =
    input.isExplicitHumanRequest === true ||
    (input.isExplicitHumanRequest !== false &&
      EXPLICIT_HUMAN_CSKH_REQUEST_RE.test(foldedWords));

  if (isExplicitHuman) {
    return {
      tier: 'TIER_3_AUTO_DISPATCH',
      allowAutoDispatch: true,
      triggerReason: ChatAutoDispatchReason.CUSTOMER_REQUESTED_HUMAN,
      matchedIssueCategory: null,
      missingClarificationFields: [],
      rationaleVi:
        'Khách hàng chủ động yêu cầu kết nối trực tiếp với chuyên viên CSKH.',
    };
  }

  // 2. Tier 3(b): Size exchange / RMA ticket was just created
  const hasCreatedRma =
    input.rmaCreated === true ||
    Boolean(typeof input.rmaCode === 'string' && input.rmaCode.trim());

  if (hasCreatedRma) {
    return {
      tier: 'TIER_3_AUTO_DISPATCH',
      allowAutoDispatch: true,
      triggerReason: ChatAutoDispatchReason.SIZE_EXCHANGE_RMA_CREATED,
      matchedIssueCategory: 'VERIFIED_RETURN_DOSSIER_READY',
      missingClarificationFields: [],
      rationaleVi:
        'Phiếu đổi size / RMA đã được khởi tạo, tự động phân công chuyên viên CSKH xử lý.',
    };
  }

  // Guard: Invalid / unreadable or sensitive ID card image upload MUST NOT auto-dispatch blank/unsafe proof
  const uploadedCategory = input.uploadedImageCategory
    ? String(input.uploadedImageCategory).trim().toUpperCase()
    : null;
  const hasInvalidOrSensitiveUpload =
    uploadedCategory === ChatImageProofCategory.SENSITIVE_ID_CARD ||
    uploadedCategory === ChatImageProofCategory.INVALID_OR_UNREADABLE;

  const hasIdentifiedOrder =
    typeof input.hasIdentifiedOrder === 'boolean'
      ? input.hasIdentifiedOrder
      : Boolean(
          (typeof input.orderCode === 'string' && input.orderCode.trim()) ||
            EXPLICIT_ORDER_CODE_IN_MESSAGE_RE.test(foldedText),
        );

  const hasGarmentPhoto =
    !hasInvalidOrSensitiveUpload &&
    (input.hasGarmentPhotoProof === true ||
      uploadedCategory === ChatImageProofCategory.GARMENT_PHOTO);

  const rawIssue = input.issueCategory
    ? (String(input.issueCategory).trim().toUpperCase() as AiTriageActionableIssueCategory)
    : null;

  let resolvedActionableIssue: AiTriageActionableIssueCategory | null =
    rawIssue && ACTIONABLE_TIER3_ISSUE_SET.has(rawIssue) ? rawIssue : null;

  // Validate proof requirements even if issueCategory was passed
  if (
    resolvedActionableIssue === 'DAMAGE_WITH_PROOF' &&
    (hasInvalidOrSensitiveUpload || input.hasGarmentPhotoProof === false)
  ) {
    resolvedActionableIssue = null;
  }
  if (
    resolvedActionableIssue === 'PAYMENT_OR_VAT_DISCREPANCY' &&
    (hasInvalidOrSensitiveUpload || input.hasValidReceiptProof === false)
  ) {
    resolvedActionableIssue = null;
  }

  // Infer concrete actionable issue from signals / text when not explicitly provided
  if (!resolvedActionableIssue && !hasInvalidOrSensitiveUpload) {
    if (input.hasVerifiedReturnDossier === true) {
      resolvedActionableIssue = 'VERIFIED_RETURN_DOSSIER_READY';
    } else if (input.hasPaymentDiscrepancyConfirmed === true) {
      resolvedActionableIssue = 'PAYMENT_OR_VAT_DISCREPANCY';
    } else if (DAMAGE_DEFECT_CLAIM_RE.test(foldedWords) && hasGarmentPhoto) {
      resolvedActionableIssue = 'DAMAGE_WITH_PROOF';
    } else if (PRE_SHIP_MODIFICATION_RE.test(foldedWords)) {
      resolvedActionableIssue = 'PRE_SHIP_ORDER_MODIFICATION';
    } else if (
      PAYMENT_OR_VAT_DISCREPANCY_RE.test(foldedWords) &&
      input.hasValidReceiptProof !== false
    ) {
      resolvedActionableIssue = 'PAYMENT_OR_VAT_DISCREPANCY';
    } else if (POLICY_EXCEPTION_REQUEST_RE.test(foldedWords)) {
      resolvedActionableIssue = 'POLICY_EXCEPTION_REQUEST';
    }
  }

  // 3. Tier 3(c): Identified/verified order AND concrete human-decision issue
  if (hasIdentifiedOrder && resolvedActionableIssue !== null) {
    return {
      tier: 'TIER_3_AUTO_DISPATCH',
      allowAutoDispatch: true,
      triggerReason: ChatAutoDispatchReason.AI_TRIAGE_COMPLETED,
      matchedIssueCategory: resolvedActionableIssue,
      missingClarificationFields: [],
      rationaleVi: `AI Triage đã xác thực đơn hàng và hồ sơ nghiệp vụ (${resolvedActionableIssue}), tự động phân công chuyên viên CSKH.`,
    };
  }

  // 4. Tier 2: Post-purchase support / complaint / invalid proof lacking orderCode or actionable details/proof
  const missingClarificationFields: AiTriageClarificationField[] = [];
  const hasDamageClaimText = DAMAGE_DEFECT_CLAIM_RE.test(foldedWords);
  const hasPaymentClaimText = PAYMENT_OR_VAT_DISCREPANCY_RE.test(foldedWords);
  const hasVagueSupportOrExchangeText = VAGUE_SUPPORT_OR_EXCHANGE_RE.test(foldedWords);

  const isTier2ClarifyingCandidate =
    hasInvalidOrSensitiveUpload ||
    resolvedActionableIssue !== null ||
    rawIssue === 'DAMAGE_WITH_PROOF' ||
    rawIssue === 'PAYMENT_OR_VAT_DISCREPANCY' ||
    hasDamageClaimText ||
    hasPaymentClaimText ||
    hasVagueSupportOrExchangeText;

  if (isTier2ClarifyingCandidate) {
    if (!hasIdentifiedOrder) {
      uniquePush(missingClarificationFields, 'ORDER_CODE');
    }
    if (
      hasDamageClaimText ||
      rawIssue === 'DAMAGE_WITH_PROOF' ||
      uploadedCategory === ChatImageProofCategory.SENSITIVE_ID_CARD
    ) {
      if (!hasGarmentPhoto) {
        uniquePush(missingClarificationFields, 'GARMENT_DAMAGE_PHOTO');
      }
    }
    if (
      (hasPaymentClaimText || rawIssue === 'PAYMENT_OR_VAT_DISCREPANCY') &&
      (hasInvalidOrSensitiveUpload || input.hasValidReceiptProof === false)
    ) {
      uniquePush(missingClarificationFields, 'VALID_PAYMENT_RECEIPT');
    }
    if (
      /\b(?:mac\s+(?:hoi\s+)?(?:chat|rong)|doi\s+size)\b/i.test(foldedWords) &&
      extractRequestedSizeFromQuery(foldedWords) === null
    ) {
      uniquePush(missingClarificationFields, 'TARGET_EXCHANGE_SIZE');
    }
    if (missingClarificationFields.length === 0) {
      uniquePush(missingClarificationFields, 'ISSUE_DETAILS');
    }

    return {
      tier: 'TIER_2_AI_CLARIFYING',
      allowAutoDispatch: false,
      triggerReason: null,
      matchedIssueCategory: null,
      missingClarificationFields,
      rationaleVi:
        'Yêu cầu hỗ trợ chưa đủ mã đơn hàng hoặc chi tiết/hình ảnh minh chứng hợp lệ; giữ trạng thái ACTIVE để TryVibe AI hỏi làm rõ trước.',
    };
  }

  // 5. Tier 1: Self-serve greetings, product/size/styling queries, store policy/FAQ, or normal order status tracking
  const isNormalOrderLookup = PURE_ORDER_TRACKING_LOOKUP_RE.test(foldedWords);
  return {
    tier: 'TIER_1_SELF_SERVE',
    allowAutoDispatch: false,
    triggerReason: null,
    matchedIssueCategory: null,
    missingClarificationFields: [],
    rationaleVi: isNormalOrderLookup
      ? 'Tra cứu tiến độ đơn hàng thông thường do TryVibe AI tự phục vụ (Tầng 1).'
      : 'Hỏi đáp tư vấn sản phẩm, bảng size, chính sách hoặc giao tiếp xã giao (Tầng 1).',
  };
}
