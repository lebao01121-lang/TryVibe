import {
  classifyConversationalIntent,
  detectStorefrontPromptInjection,
  extractBodyMetricsFromText,
  isStorefrontSecurityFollowUpBanterUtterance,
  isWittyStorefrontSecurityReplyContent,
  shouldInjectAmbientProduct,
  shouldInjectSavedBodyProfile,
} from '@atelier/ai-harness';
import { extractPurchaseReferences, foldVietnamese } from '@atelier/contracts';
import {
  extractVietnamLocationFromText,
  isShowroomStockInquiryText,
  type ExtractedVietnamLocation,
  type VietnamLocationCoords,
} from './vn-location-dictionary.js';

export {
  extractVietnamLocationFromText,
  isShowroomStockInquiryText,
  type ExtractedVietnamLocation,
  type VietnamLocationCoords,
};

export type ConversationalIntent =
  | 'POLICY_CARE_OR_FAQ'
  | 'SIZE_ADVICE'
  | 'PRODUCT_DISCOVERY_OR_STYLING'
  | 'PERSONAL_ORDER_OR_RETURN'
  | 'COURTESY_CONVERSATION'
  | 'OUT_OF_DOMAIN'
  | 'SECURITY_FOLLOWUP_BANTER';

export type MissingConversationalSlot = 'heightCm' | 'weightKg';

export interface ConversationHistoryTurn {
  role: string;
  content: string;
  detectedIntent?: string | null;
  matchedSecurityRules?: readonly string[];
}

export interface PriorSecurityBanterContext {
  previousWasSecurityBlock: boolean;
  securityBanterStreak: number;
  lastSecurityMatchedRules: string[];
}

export interface TrackedConversationState {
  activeProductName: string | null;
  activeProductSlug: string | null;
  activeFabric: string | null;
  activeCategory: string | null;
  activeOccasion: string | null;
  knownHeightCm: number | null;
  knownWeightKg: number | null;
  activeOrderCode: string | null;
  previousIntent: ConversationalIntent | null;
  previousWasSecurityBlock: boolean;
  securityBanterStreak: number;
  lastSecurityMatchedRules: string[];
  activeVariantColor: string | null;
  activeSizeCode: string | null;
  activeDistrict: string | null;
  activeProvince: string | null;
  activeLocationCoords: VietnamLocationCoords | null;
  isShowroomStockCheckIntent: boolean;
}

export interface ConversationalTurnAnalysis {
  originalMessage: string;
  normalizedMessage: string;
  foldedOriginal: string;
  foldedNormalized: string;
  standaloneRagQuery: string;
  anaphoraResolved: boolean;
  injectedContextTerms: string[];
  intent: ConversationalIntent;
  missingSlots: MissingConversationalSlot[];
  state: TrackedConversationState;
}

interface CatalogEntityRule {
  readonly productName: string;
  readonly productSlug: string | null;
  readonly category: string;
  readonly fabric: string | null;
  readonly pattern: RegExp;
}

const KNOWN_PRODUCT_RULES: readonly CatalogEntityRule[] = [
  {
    productName: 'Áo Blazer Linen Dáng Suông',
    productSlug: 'ao-blazer-linen-dang-suong',
    category: 'áo blazer',
    fabric: 'linen',
    pattern: /\b(ao\s+blazer\s+linen(?:\s+dang\s+suong)?|blazer\s+linen)\b/i,
  },
  {
    productName: 'Áo Polo Nam Dệt Kim Bông Ai Cập',
    productSlug: 'ao-polo-det-kim-bong-ai-cap',
    category: 'áo polo',
    fabric: 'cotton',
    pattern: /\b(ao\s+polo(?:\s+det\s+kim|\s+bong\s+ai\s+cap|\s+pique)?|polo\s+nam)\b/i,
  },
  {
    productName: 'Áo Sơ Mi Lụa',
    productSlug: null,
    category: 'áo sơ mi',
    fabric: 'lụa',
    pattern: /\b(ao\s+so\s+mi\s+lua(?:\s+to\s+tam|\s+co\s+duc|\s+co\s+tau)?|so\s+mi\s+lua)\b/i,
  },
  {
    productName: 'Áo Sơ Mi Oxford Nam',
    productSlug: 'ao-so-mi-nam-oxford-tay-dai',
    category: 'áo sơ mi',
    fabric: 'oxford',
    pattern: /\b(ao\s+so\s+mi\s+oxford(?:\s+tay\s+dai)?|so\s+mi\s+oxford)\b/i,
  },
  {
    productName: 'Áo Sơ Mi Linen',
    productSlug: null,
    category: 'áo sơ mi',
    fabric: 'linen',
    pattern: /\b(ao\s+so\s+mi\s+(?:cuban\s+)?linen(?:\s+huu\s+co|\s+co\s+duc|\s+co\s+tau)?|so\s+mi\s+(?:cuban|linen))\b/i,
  },
  {
    productName: 'Áo Thun Nam Coolmax',
    productSlug: 'ao-thun-nam-coolmax-co-tron',
    category: 'áo thun',
    fabric: 'coolmax',
    pattern: /\b(ao\s+(?:thun|phong)(?:\s+nam|\s+coolmax|\s+co\s+tron)?|henley|tank\s*top)\b/i,
  },
  {
    productName: 'Áo Khoác Tweed Dệt Nổi',
    productSlug: null,
    category: 'áo khoác',
    fabric: 'tweed',
    pattern: /\b(ao\s+(?:khoac\s+)?tweed|blazer\s+tweed|khoac\s+tweed)\b/i,
  },
  {
    productName: 'Áo Cardigan Len Merino',
    productSlug: null,
    category: 'áo cardigan',
    fabric: 'len merino',
    pattern: /\b(ao\s+(?:cardigan\s+|len\s+)?(?:merino|cashmere)|cardigan\s+len|ao\s+len\s+cashmere)\b/i,
  },
  {
    productName: 'Áo Khoác Trench Gabardine',
    productSlug: null,
    category: 'áo khoác trench',
    fabric: 'gabardine',
    pattern: /\b(ao\s+(?:khoac\s+)?trench|trench\s+coat|khoac\s+gabardine)\b/i,
  },
  {
    productName: 'Quần Culottes Linen',
    productSlug: null,
    category: 'quần culottes',
    fabric: 'linen',
    pattern: /\b(quan\s+(?:culottes|ong\s+suong|ong\s+rong)\s+linen|culottes\s+linen)\b/i,
  },
  {
    productName: 'Quần Tây Ống Suông',
    productSlug: null,
    category: 'quần tây',
    fabric: null,
    pattern: /\b(quan\s+tay(?:\s+ong\s+suong)?|quan\s+au|quan\s+culottes|quan\s+ong\s+suong)\b/i,
  },
  {
    productName: 'Quần Jeans Nam Co Giãn',
    productSlug: null,
    category: 'quần jeans',
    fabric: 'denim',
    pattern: /\b(quan\s+(?:jeans|jean|bo)(?:\s+nam|\s+slim|\s+straight)?)\b/i,
  },
  {
    productName: 'Nước Hoa Nam EDP',
    productSlug: 'nuoc-hoa-nam-edp-no-01-cedar-noir',
    category: 'nước hoa',
    fabric: null,
    pattern: /\b(nuoc\s+hoa(?:\s+nam|\s+edp)?|dau\s+thom|edp\s+no)\b/i,
  },
  {
    productName: 'Áo Blazer',
    productSlug: 'ao-blazer-linen-dang-suong',
    category: 'áo blazer',
    fabric: null,
    pattern: /\b(ao\s+blazer|blazer)\b/i,
  },
  {
    productName: 'Áo Sơ Mi',
    productSlug: null,
    category: 'áo sơ mi',
    fabric: null,
    pattern: /\b(ao\s+so\s+mi|so\s+mi)\b/i,
  },
];

const FABRIC_RULES: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: 'lụa tơ tằm', pattern: /\b(lua\s+to\s+tam|19\s*momme)\b/i },
  { label: 'lụa organza', pattern: /\b(organza|lua\s+organza)\b/i },
  { label: 'lụa satin', pattern: /\b(lua\s+satin|satin)\b/i },
  { label: 'lụa', pattern: /\b(lua|silk)\b/i },
  { label: 'linen hữu cơ', pattern: /\b(linen\s+huu\s+co|organic\s+linen)\b/i },
  { label: 'linen', pattern: /\b(linen|vai\s+lanh|dui)\b/i },
  { label: 'tweed', pattern: /\b(tweed)\b/i },
  { label: 'len merino', pattern: /\b(len\s+merino|merino)\b/i },
  { label: 'cashmere', pattern: /\b(cashmere)\b/i },
  { label: 'len', pattern: /\b(ao\s+len|vai\s+len|cardigan\s+len|det\s+kim)\b/i },
  { label: 'gabardine', pattern: /\b(gabardine)\b/i },
  { label: 'denim', pattern: /\b(denim|jean|jeans)\b/i },
];

const CATEGORY_RULES: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: 'áo blazer', pattern: /\b(blazer)\b/i },
  { label: 'áo sơ mi', pattern: /\b(so\s+mi|cuban)\b/i },
  { label: 'áo polo', pattern: /\b(polo)\b/i },
  { label: 'áo thun', pattern: /\b(ao\s+thun|ao\s+phong|henley|tank\s*top)\b/i },
  { label: 'áo cardigan', pattern: /\b(cardigan)\b/i },
  { label: 'áo khoác', pattern: /\b(ao\s+khoac|trench|bomber|hoodie)\b/i },
  { label: 'quần jeans', pattern: /\b(quan\s+jeans|quan\s+jean|quan\s+bo)\b/i },
  { label: 'quần short', pattern: /\b(quan\s+short|quan\s+sooc)\b/i },
  { label: 'quần tây', pattern: /\b(quan\s+tay|quan\s+au|quan\s+ong\s+suong|cargo|jogger|culottes|quan)\b/i },
  {
    label: 'giày dép',
    pattern:
      /\b(giay\s+(?:nam|da|loafer|sneaker|the\s+thao|tay)|dep\s+(?:nam|eva|da|de\s+trau)|loafer|sneaker|sandal)\b/i,
  },
  { label: 'nước hoa', pattern: /\b(nuoc\s+hoa|dau\s+thom|edp)\b/i },
  { label: 'phụ kiện nam', pattern: /\b(balo|vi\s+da|bop\s+da|that\s+lung|boxer|tat\s+nam|non\s+ket)\b/i },
  { label: 'áo', pattern: /\b(ao\s+kieu|ao\s+lua|ao\s+linen|ao\s+len)\b/i },
];

const OCCASION_RULES: ReadonlyArray<{ code: string; pattern: RegExp }> = [
  { code: 'du-tiec-toi', pattern: /\b(di\s+tiec|du\s+tiec|da\s+tiec|tiec\s+toi|su\s+kien|gala)\b/i },
  { code: 'cong-so-hien-dai', pattern: /\b(cong\s+so|di\s+lam|van\s+phong|hop\s+hanh)\b/i },
  { code: 'le-cuoi-thanh-lich', pattern: /\b(di\s+dam\s+cuoi|du\s+tiec\s+cuoi|le\s+cuoi)\b/i },
  { code: 'cuoi-tuan-thu-thai', pattern: /\b(dao\s+pho|cuoi\s+tuan|cafe|di\s+choi)\b/i },
  { code: 'trien-lam-nghe-thuat', pattern: /\b(trien\s+lam|nghe\s+thuat)\b/i },
];

const IMMUTABLE_ENTITY_CODE_RE =
  /\[REDACTED_[A-Z0-9_]+\]|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|https?:\/\/\S+|\/don-hang\/[A-Za-z0-9_-]+|\b(?:ORD|BL|HD|INV|VAT|TX|AT|TV|SKU|PO|RMA|GHN|GHTK|VTP)-[A-Za-z0-9_-]{2,}\b|\b(?:ORD|BL|TX|GHN|GHTK)\d{4,}\b|\b[A-Za-z]{2,6}-[A-Za-z0-9]{2,}(?:-[A-Za-z0-9]{1,})+\b/gi;

function stripImmutableCodesForEntityParsing(text: string): string {
  return text.normalize('NFC').replace(IMMUTABLE_ENTITY_CODE_RE, ' ');
}

interface VariantColorRule {
  readonly canonicalColor: string;
  readonly pattern: RegExp;
  readonly guard?: (cleanNfc: string, match: RegExpExecArray) => boolean;
}

const VARIANT_COLOR_RULES: readonly VariantColorRule[] = [
  // Multi-word luxury colors first
  {
    canonicalColor: 'trắng ngà',
    pattern: /(?<![\p{L}\p{N}_-])(?:trắng\s+ngà|trang\s+nga|trắng\s+kem|trang\s+kem|ivory)(?![\p{L}\p{N}_-])/iu,
  },
  {
    canonicalColor: 'be cát',
    pattern: /(?<![\p{L}\p{N}_-])(?:be\s+cát|be\s+cat|sand\s+beige)(?![\p{L}\p{N}_-])/iu,
  },
  {
    canonicalColor: 'xanh navy',
    pattern: /(?<![\p{L}\p{N}_-])(?:xanh\s+navy|xanh\s+than|xanh\s+đen|xanh\s+den|navy)(?![\p{L}\p{N}_-])/iu,
  },
  {
    canonicalColor: 'xanh rêu',
    pattern: /(?<![\p{L}\p{N}_-])(?:xanh\s+rêu|xanh\s+reu|olive)(?![\p{L}\p{N}_-])/iu,
  },
  {
    canonicalColor: 'xanh pastel',
    pattern: /(?<![\p{L}\p{N}_-])xanh\s+pastel(?![\p{L}\p{N}_-])/iu,
  },
  {
    canonicalColor: 'xanh dương',
    pattern: /(?<![\p{L}\p{N}_-])(?:xanh\s+dương|xanh\s+duong|xanh\s+lam|xanh\s+biển|xanh\s+bien)(?![\p{L}\p{N}_-])/iu,
  },
  {
    canonicalColor: 'xanh lá',
    pattern: /(?<![\p{L}\p{N}_-])(?:xanh\s+lá|xanh\s+la)(?![\p{L}\p{N}_-])/iu,
  },
  {
    canonicalColor: 'xanh ngọc',
    pattern: /(?<![\p{L}\p{N}_-])(?:xanh\s+ngọc|xanh\s+ngoc|mint)(?![\p{L}\p{N}_-])/iu,
  },
  {
    canonicalColor: 'đỏ đô',
    pattern: /(?<![\p{L}\p{N}_-])(?:đỏ\s+đô|do\s+do|đỏ\s+rượu(?:\s+vang)?|do\s+ruou(?:\s+vang)?|đỏ\s+mận|do\s+man|burgundy)(?![\p{L}\p{N}_-])/iu,
  },
  {
    canonicalColor: 'hồng pastel',
    pattern: /(?<![\p{L}\p{N}_-])(?:hồng\s+pastel|hong\s+pastel)(?![\p{L}\p{N}_-])/iu,
  },
  {
    canonicalColor: 'hồng phấn',
    pattern: /(?<![\p{L}\p{N}_-])(?:hồng\s+phấn|hong\s+phan)(?![\p{L}\p{N}_-])/iu,
  },
  {
    canonicalColor: 'hồng đất',
    pattern: /(?<![\p{L}\p{N}_-])(?:hồng\s+đất|hong\s+dat)(?![\p{L}\p{N}_-])/iu,
  },
  {
    canonicalColor: 'nâu đất',
    pattern: /(?<![\p{L}\p{N}_-])(?:nâu\s+đất|nau\s+dat)(?![\p{L}\p{N}_-])/iu,
  },
  {
    canonicalColor: 'nâu tây',
    pattern: /(?<![\p{L}\p{N}_-])(?:nâu\s+tây|nau\s+tay)(?![\p{L}\p{N}_-])/iu,
  },
  {
    canonicalColor: 'vàng bơ',
    pattern: /(?<![\p{L}\p{N}_-])(?:vàng\s+bơ|vang\s+bo)(?![\p{L}\p{N}_-])/iu,
  },
  {
    canonicalColor: 'vàng kem',
    pattern: /(?<![\p{L}\p{N}_-])(?:vàng\s+kem|vang\s+kem)(?![\p{L}\p{N}_-])/iu,
  },
  {
    canonicalColor: 'cam đất',
    pattern: /(?<![\p{L}\p{N}_-])(?:cam\s+đất|cam\s+dat|terracotta)(?![\p{L}\p{N}_-])/iu,
  },
  {
    canonicalColor: 'xám ghi',
    pattern: /(?<![\p{L}\p{N}_-])(?:xám\s+ghi|xam\s+ghi)(?![\p{L}\p{N}_-])/iu,
  },
  // Single colors with strict Vietnamese tonal/homograph guards
  {
    canonicalColor: 'trắng',
    pattern: /(?<![\p{L}\p{N}_-])(?:trắng|trang|white)(?![\p{L}\p{N}_-])/iu,
    guard: (cleanNfc, match) => {
      const token = match[0].toLowerCase();
      if (token !== 'trang') {
        return false;
      }
      const before = foldVietnameseText(cleanNfc.slice(Math.max(0, match.index - 24), match.index));
      const after = foldVietnameseText(
        cleanNfc.slice(match.index + match[0].length, match.index + match[0].length + 24),
      );
      return (
        /(?:^|\s)(?:thoi|tinh|hanh|cac|vao|tren|xem|so|tu)$/.test(before) ||
        /^(?:thai|phuc|web|chu|diem|tien|bi|tri|suc)(?:\s|$)/.test(after)
      );
    },
  },
  {
    canonicalColor: 'đen',
    pattern: /(?<![\p{L}\p{N}_-])(?:đen|black|(?:màu|mau)\s+den|(?:áo|ao|đầm|dam|váy|vay|quần|quan|blazer|linen|lụa|lua|satin|tweed|len|sơ\s+mi|so\s+mi|cardigan|trench|culottes)\s+den)(?![\p{L}\p{N}_-])/iu,
    guard: (cleanNfc, match) => {
      if (!/\bden$/i.test(match[0])) {
        return false;
      }
      const after = foldVietnameseText(
        cleanNfc.slice(match.index + match[0].length, match.index + match[0].length + 24),
      );
      return /^(?:xem|thu|lay|cua\s+hang|showroom|chi\s+nhanh|shop|dau|noi|ngay|gio|luc|khi)(?:\s|$)/.test(
        after,
      );
    },
  },
  {
    canonicalColor: 'đỏ',
    // Strictly requires accented `đỏ` / `màu do` / `red` so "mẫu đó" or "qua thử đồ" NEVER false-triggers
    pattern: /(?<![\p{L}\p{N}_-])(?:đỏ|màu\s+do|red)(?![\p{L}\p{N}_-])/iu,
  },
  {
    canonicalColor: 'be',
    pattern: /(?<![\p{L}\p{N}_-])(?:(?:màu|mau)\s+be|beige|(?:linen|lụa|lua|sơ\s+mi|so\s+mi|blazer|đầm|dam|váy|vay|quần|quan|trench|cardigan)\s+be)(?![\p{L}\p{N}_-])/iu,
  },
  {
    canonicalColor: 'kem',
    pattern: /(?<![\p{L}\p{N}_-])(?:(?:màu|mau)\s+kem|cream|(?:linen|lụa|lua|sơ\s+mi|so\s+mi|blazer|đầm|dam|váy|vay|quần|quan|trench|cardigan)\s+kem)(?![\p{L}\p{N}_-])/iu,
  },
  {
    canonicalColor: 'xanh',
    pattern: /(?<![\p{L}\p{N}_-])(?:xanh|blue|green)(?![\p{L}\p{N}_-])/iu,
  },
  {
    canonicalColor: 'nâu',
    pattern: /(?<![\p{L}\p{N}_-])(?:nâu|(?:màu|mau)\s+nau|brown)(?![\p{L}\p{N}_-])/iu,
  },
  {
    canonicalColor: 'hồng',
    pattern: /(?<![\p{L}\p{N}_-])(?:hồng|(?:màu|mau)\s+hong|pink)(?![\p{L}\p{N}_-])/iu,
    guard: (cleanNfc, match) => {
      const after = foldVietnameseText(
        cleanNfc.slice(match.index + match[0].length, match.index + match[0].length + 16),
      );
      // Guard district "Hồng Bàng" (Hải Phòng)
      return /^bang(?:\s|$)/.test(after);
    },
  },
  {
    canonicalColor: 'vàng',
    pattern: /(?<![\p{L}\p{N}_-])(?:vàng|(?:màu|mau)\s+vang|yellow)(?![\p{L}\p{N}_-])/iu,
    guard: (cleanNfc, match) => {
      const before = foldVietnameseText(cleanNfc.slice(Math.max(0, match.index - 16), match.index));
      const after = foldVietnameseText(
        cleanNfc.slice(match.index + match[0].length, match.index + match[0].length + 16),
      );
      return /(?:^|\s)gia$/.test(before) || /^bac(?:\s|$)/.test(after);
    },
  },
  {
    canonicalColor: 'xám',
    pattern: /(?<![\p{L}\p{N}_-])(?:xám|(?:màu|mau)\s+(?:xam|ghi)|grey|gray)(?![\p{L}\p{N}_-])/iu,
  },
  {
    canonicalColor: 'tím',
    // Strictly requires accented `tím` / `màu tim` / `purple` / `lavender` so "tìm giúp mình" NEVER false-triggers
    pattern: /(?<![\p{L}\p{N}_-])(?:tím|màu\s+tim|purple|lavender)(?![\p{L}\p{N}_-])/iu,
  },
  {
    canonicalColor: 'cam',
    pattern: /(?<![\p{L}\p{N}_-])(?:(?:màu|mau)\s+cam|orange)(?![\p{L}\p{N}_-])/iu,
  },
];

export function extractVariantColorFromText(text: string): string | null {
  if (!text || typeof text !== 'string') {
    return null;
  }
  const cleanNfc = stripImmutableCodesForEntityParsing(text);
  for (const rule of VARIANT_COLOR_RULES) {
    const match = rule.pattern.exec(cleanNfc);
    if (match && !(rule.guard && rule.guard(cleanNfc, match))) {
      return rule.canonicalColor;
    }
  }
  return null;
}

const EXPLICIT_SIZE_CODE_RE =
  /(?<![\p{L}\p{N}_-])(?:size|sz|cỡ|kích\s*cỡ|kich\s*co)\s*[:=]?\s*(3xl|2xl|xxl|xl|xs|freesize|free\s*size|fs|s|m|l)(?![\p{L}\p{N}_-])/iu;

const VERB_MULTICHAR_SIZE_CODE_RE =
  /(?<![\p{L}\p{N}_-])(?:mặc|mac|đổi\s+(?:sang|qua|lên|xuống|thành)|doi\s+(?:sang|qua|len|xuong|thanh)|lấy|lay|chọn|chon|còn|con)\s+(3xl|2xl|xxl|xl|xs|freesize|free\s*size)(?![\p{L}\p{N}_-])/iu;

const VERB_SINGLECHAR_UPPER_SIZE_RE =
  /(?<![\p{L}\p{N}_-])(?:mặc|mac|đổi\s+(?:sang|qua|lên|xuống|thành)|doi\s+(?:sang|qua|len|xuong|thanh)|lấy|lay|chọn|chon|còn|con)\s+(S|M|L)(?![\p{L}\p{N}_-])/u;

const TERSE_SIZE_ONLY_RE =
  /^\s*(?:dạ\s+|em\s+|mình\s+)?(?:size\s+|sz\s+)?(3XL|2XL|XXL|XL|XS|FREESIZE|S|M|L)(?:\s+(?:ạ|a|nha|nhé|nhe|nhỉ|nhi|shop|ơi|oi))*\s*[?!.]*\s*$/u;

function normalizeCanonicalSizeCode(rawSize: string): string {
  const compact = rawSize.trim().toUpperCase().replace(/\s+/g, '');
  if (compact === 'FS' || compact === 'FREESIZE') {
    return 'FREESIZE';
  }
  return compact;
}

export function extractSizeCodeFromText(text: string): string | null {
  if (!text || typeof text !== 'string') {
    return null;
  }
  const cleanNfc = stripImmutableCodesForEntityParsing(text);

  const explicit = EXPLICIT_SIZE_CODE_RE.exec(cleanNfc);
  if (explicit?.[1]) {
    return normalizeCanonicalSizeCode(explicit[1]);
  }

  const verbMulti = VERB_MULTICHAR_SIZE_CODE_RE.exec(cleanNfc);
  if (verbMulti?.[1]) {
    return normalizeCanonicalSizeCode(verbMulti[1]);
  }

  const verbSingle = VERB_SINGLECHAR_UPPER_SIZE_RE.exec(cleanNfc);
  if (verbSingle?.[1]) {
    return normalizeCanonicalSizeCode(verbSingle[1]);
  }

  const terse = TERSE_SIZE_ONLY_RE.exec(cleanNfc);
  if (terse?.[1]) {
    return normalizeCanonicalSizeCode(terse[1]);
  }

  return null;
}

const MAX_CARRYOVER_HISTORY_TURNS = 6;

function sliceRecentConversationTurns(
  history?: ReadonlyArray<ConversationHistoryTurn>,
  maxTurns = MAX_CARRYOVER_HISTORY_TURNS,
): ConversationHistoryTurn[] {
  if (!Array.isArray(history) || history.length === 0) {
    return [];
  }
  const capped = history.slice(-(maxTurns * 2));
  let userTurnsSeen = 0;
  let startIdx = 0;
  for (let i = capped.length - 1; i >= 0; i -= 1) {
    const role = capped[i]?.role?.trim().toLowerCase();
    if (role === 'user') {
      userTurnsSeen += 1;
      if (userTurnsSeen >= maxTurns) {
        startIdx = i;
        break;
      }
    }
  }
  return capped.slice(startIdx);
}

function applyExtractedLocationToState(
  state: TrackedConversationState,
  location: ExtractedVietnamLocation | null,
): void {
  if (!location) {
    return;
  }
  if (location.districtName !== null) {
    state.activeDistrict = location.districtName;
    state.activeProvince = location.provinceCity;
    state.activeLocationCoords = {
      latitude: location.latitude,
      longitude: location.longitude,
    };
    return;
  }

  // Province-only update: clear stale district when switching to a different province/city
  if (state.activeProvince !== location.provinceCity) {
    state.activeDistrict = null;
    state.activeProvince = location.provinceCity;
    state.activeLocationCoords = {
      latitude: location.latitude,
      longitude: location.longitude,
    };
  } else if (!state.activeDistrict) {
    state.activeProvince = location.provinceCity;
    state.activeLocationCoords = {
      latitude: location.latitude,
      longitude: location.longitude,
    };
  }
}

const ASSISTANT_SHOWROOM_LOCATION_PROMPT_RE =
  /\b(?:showroom|chi\s+nhanh|cua\s+hang)\b[^.!?\n]{0,80}\b(?:khu\s+vuc|quan|tinh|thanh\s+pho|nao|o\s+dau|gan\s+nhat)\b/i;

const SHOWROOM_ELLIPTICAL_FOLLOWUP_RE =
  /\b(?:con\s+(?:hang|khong|size|mau)|co\s+(?:hang|san|khong)|o\s+(?:do|day|kia|ben\s+do)|chi\s+nhanh\s+(?:do|nay|kia)|vay\s+con|the\s+con|con\s+o\s+dau|gan\s+nhat|giu\s+(?:giup|ho|cho)|thi\s+sao)\b/i;

export function foldVietnameseText(input: string): string {
  return foldVietnamese(input);
}

/**
 * Expands Vietnamese shopping chat abbreviations/slang (`ko/k/kh` -> `không`,
 * `đc/dc` -> `được`, `sz` -> `size`, `sp` -> `sản phẩm`, `bn/bnhiu` -> `bao nhiêu`,
 * `ck` -> `chuyển khoản`, `ship` -> `giao hàng`, `đc ko` -> `được không`,
 * and compact height/weight patterns `1m62`/`50kg`) WITHOUT mutating `ORD-...`,
 * `BL-...`, `SKU`, URLs, or email addresses.
 */
export function normalizeVietnameseChatNlp(rawMessage: string): string {
  if (!rawMessage || typeof rawMessage !== 'string') {
    return '';
  }

  const protectedTokens: string[] = [];
  const stashToken = (match: string): string => {
    const idx = protectedTokens.length;
    protectedTokens.push(match);
    return `__TV_PROT_${idx}__`;
  };

  // 1. Stash immutable identifiers: redacted placeholders, emails, URLs, order/receipt/SKU codes
  let text = rawMessage.trim();
  text = text.replace(/\[REDACTED_[A-Z0-9_]+\]/g, stashToken);
  text = text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, stashToken);
  text = text.replace(/https?:\/\/\S+|\/don-hang\/[A-Za-z0-9_-]+/gi, stashToken);
  text = text.replace(
    /\b(?:ORD|BL|HD|INV|VAT|TX|AT|TV|SKU|PO|RMA|GHN|GHTK|VTP)-[A-Za-z0-9_-]{2,}\b/gi,
    stashToken,
  );
  text = text.replace(/\b(?:ORD|BL|TX|GHN|GHTK)\d{4,}\b/gi, stashToken);
  text = text.replace(/\b[A-Z]{2,6}-[A-Z0-9]{2,}(?:-[A-Z0-9]{1,})+\b/g, stashToken);

  // 2. Normalize compact Vietnamese height/weight forms (`1m62` -> `162cm`, `1m6` -> `160cm`, `50 kí` -> `50kg`)
  text = text.replace(
    /(?<![\p{L}\p{N}_-])1\s*[mM]\s*([4-9]\d)(?:\s*cm)?(?![\p{L}\p{N}_-])/gu,
    (_m, digits: string) => `1${digits}cm`,
  );
  text = text.replace(
    /(?<![\p{L}\p{N}_-])1\s*[mM]\s*([4-9])(?![\p{L}\p{N}_-])/gu,
    (_m, digit: string) => `1${digit}0cm`,
  );
  text = text.replace(
    /(?<![\p{L}\p{N}_-])([3-9]\d|1[0-5]\d)\s*(?:kg|kí|ký|can|cân)(?![\p{L}\p{N}_-])/giu,
    (_m, weight: string) => `${weight}kg`,
  );

  // 3. Multi-word Vietnamese chat slang phrases (Unicode letter/number boundary safe)
  const phraseReplacements: ReadonlyArray<[RegExp, string]> = [
    [/(?<![\p{L}\p{N}_-])(?:đc|dc)\s+(?:ko|k|kh|hok|hem)(?![\p{L}\p{N}_-])/giu, 'được không'],
    [/(?<![\p{L}\p{N}_-])(?:ko|k|kh|hok|hem)\s+(?:đc|dc)(?![\p{L}\p{N}_-])/giu, 'không được'],
    [/(?<![\p{L}\p{N}_-])free\s*ship(?![\p{L}\p{N}_-])/giu, 'miễn phí giao hàng'],
    [/(?<![\p{L}\p{N}_-])đổi\s+sz(?![\p{L}\p{N}_-])/giu, 'đổi size'],
    [/(?<![\p{L}\p{N}_-])bảng\s+sz(?![\p{L}\p{N}_-])/giu, 'bảng size'],
  ];

  for (const [pattern, replacement] of phraseReplacements) {
    text = text.replace(pattern, replacement);
  }

  // 4. Single-token Vietnamese chat abbreviations
  const tokenReplacements: ReadonlyArray<[RegExp, string]> = [
    [/(?<![\p{L}\p{N}_-])(?:ko|kh|hok|hem)(?![\p{L}\p{N}_-])/giu, 'không'],
    // Standalone `k` (never attached to digits like `500k` and never part of a word)
    [/(?<![\p{L}\p{N}_-])k(?![\p{L}\p{N}_-])/giu, 'không'],
    [/(?<![\p{L}\p{N}_-])(?:đc|dc)(?![\p{L}\p{N}_-])/giu, 'được'],
    [/(?<![\p{L}\p{N}_-])sz(?![\p{L}\p{N}_-])/giu, 'size'],
    [/(?<![\p{L}\p{N}_-])sp(?![\p{L}\p{N}_-])/giu, 'sản phẩm'],
    [/(?<![\p{L}\p{N}_-])(?:bn|bnhiu|bnhieu)(?![\p{L}\p{N}_-])/giu, 'bao nhiêu'],
    [/(?<![\p{L}\p{N}_-])(?:ck|ckhoan)(?![\p{L}\p{N}_-])/giu, 'chuyển khoản'],
    [/(?<![\p{L}\p{N}_-])ship(?![\p{L}\p{N}_-])/giu, 'giao hàng'],
    [/(?<![\p{L}\p{N}_-])mk(?![\p{L}\p{N}_-])/giu, 'mình'],
    [/(?<![\p{L}\p{N}_-])vs(?![\p{L}\p{N}_-])/giu, 'với'],
    [/(?<![\p{L}\p{N}_-])trc(?![\p{L}\p{N}_-])/giu, 'trước'],
    [/(?<![\p{L}\p{N}_-])(?:tks|thanks|thank)(?![\p{L}\p{N}_-])/giu, 'cảm ơn'],
  ];

  for (const [pattern, replacement] of tokenReplacements) {
    text = text.replace(pattern, replacement);
  }

  // 5. Restore protected immutable tokens verbatim
  text = text.replace(/__TV_PROT_(\d+)__/g, (_m, rawIdx: string) => {
    const idx = Number(rawIdx);
    return protectedTokens[idx] ?? _m;
  });

  return text.replace(/\s+/g, ' ').trim();
}

export function extractRealMeasurementsFromText(text: string): {
  heightCm: number | null;
  weightKg: number | null;
} {
  const normalized = normalizeVietnameseChatNlp(text);
  const hMatch = /\b(1[3-9]\d|2[0-2]\d)\s*cm\b|\b1\s*m\s*([4-9]\d)\b/i.exec(normalized);
  const wMatch = /\b([3-9]\d|1[0-5]\d)\s*kg\b/i.exec(normalized);

  const rawH = hMatch ? (hMatch[1] ? Number(hMatch[1]) : Number(`1${hMatch[2]}`)) : null;
  const rawW = wMatch ? Number(wMatch[1]) : null;
  const harnessFallback = extractBodyMetricsFromText(text);

  const effectiveH = rawH ?? harnessFallback.heightCm;
  const effectiveW = rawW ?? harnessFallback.weightKg;

  return {
    heightCm:
      effectiveH !== null && Number.isFinite(effectiveH) && effectiveH >= 120 && effectiveH <= 230
        ? effectiveH
        : null,
    weightKg:
      effectiveW !== null && Number.isFinite(effectiveW) && effectiveW >= 25 && effectiveW <= 200
        ? effectiveW
        : null,
  };
}

function extractOrderOrReceiptCodeFromText(text: string): string | null {
  if (!text) {
    return null;
  }
  const refs = extractPurchaseReferences(text);
  const hyphenated = refs.orderCodes.find((c) => c.includes('-'));
  if (hyphenated) {
    return hyphenated.trim().toUpperCase();
  }
  if (refs.orderCodes[0]) {
    return refs.orderCodes[0].trim().toUpperCase();
  }
  if (refs.receiptNumbers[0]) {
    return refs.receiptNumbers[0].trim().toUpperCase();
  }
  const fallbackMatch = /\b((?:ORD|TX|BL)-[A-Z0-9-]{3,})\b/i.exec(text);
  return fallbackMatch?.[1] ? fallbackMatch[1].trim().toUpperCase() : null;
}

const FOLDED_DISTRICT_QUAN_HOMOGRAPH_RE =
  /\bquan\s+(?:(?:1[0-2]|[1-9])(?!\s+(?:cai|chiec|bo|set|mau|size|sz|tay|au|jean|jeans|linen|dai|dui|culottes|short|ong|kaki|vai)\b)|tay\s+ho|hoan\s+kiem|ba\s+dinh|dong\s+da|cau\s+giay|hai\s+ba\s+trung|thanh\s+xuan|long\s+bien|nam\s+tu\s+liem|bac\s+tu\s+liem|ha\s+dong|hoang\s+mai|tan\s+binh|go\s+vap|binh\s+thanh|phu\s+nhuan|tan\s+phu|binh\s+tan|thu\s+duc|hai\s+chau|son\s+tra|thanh\s+khe|ngu\s+hanh\s+son|lien\s+chieu|cam\s+le|hong\s+bang|ngo\s+quyen|le\s+chan|hai\s+an|ninh\s+kieu|binh\s+thuy|cai\s+rang|nao)\b/gi;

function detectEntitiesInUtterance(text: string): {
  productName: string | null;
  productSlug: string | null;
  fabric: string | null;
  category: string | null;
  occasion: string | null;
} {
  if (!text || typeof text !== 'string') {
    return {
      productName: null,
      productSlug: null,
      fabric: null,
      category: null,
      occasion: null,
    };
  }
  // Strip accented administrative "quận" (district) before folding so "Quận 1" / "Quận Tây Hồ" / "quận nào"
  // NEVER collide with garment "quần" / "quần tây" after diacritic folding.
  const withoutAccentedDistrictQuan = text
    .normalize('NFC')
    .replace(/(?<![\p{L}\p{N}_-])quận(?![\p{L}\p{N}_-])/giu, ' ');
  const folded = foldVietnameseText(withoutAccentedDistrictQuan)
    .replace(FOLDED_DISTRICT_QUAN_HOMOGRAPH_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!folded) {
    return {
      productName: null,
      productSlug: null,
      fabric: null,
      category: null,
      occasion: null,
    };
  }

  let productName: string | null = null;
  let productSlug: string | null = null;
  let category: string | null = null;
  let fabric: string | null = null;

  for (const rule of KNOWN_PRODUCT_RULES) {
    if (rule.pattern.test(folded)) {
      productName = rule.productName;
      productSlug = rule.productSlug;
      category = rule.category;
      fabric = rule.fabric;
      break;
    }
  }

  for (const fabRule of FABRIC_RULES) {
    if (fabRule.pattern.test(folded)) {
      fabric = fabRule.label;
      break;
    }
  }

  if (!category) {
    for (const catRule of CATEGORY_RULES) {
      if (catRule.pattern.test(folded)) {
        category = catRule.label;
        break;
      }
    }
  }

  if (!productName && category && fabric) {
    productName = `${category} ${fabric}`;
  } else if (!productName && category) {
    productName = category;
  }

  let occasion: string | null = null;
  for (const occRule of OCCASION_RULES) {
    if (occRule.pattern.test(folded)) {
      occasion = occRule.code;
      break;
    }
  }

  return { productName, productSlug, fabric, category, occasion };
}

function inferQuickTurnIntent(rawText: string): ConversationalIntent {
  const normalized = normalizeVietnameseChatNlp(rawText);
  const folded = foldVietnameseText(normalized);
  const foldedOrig = foldVietnameseText(rawText);

  if (isPureCourtesyUtterance(folded)) {
    return 'COURTESY_CONVERSATION';
  }
  if (hasPersonalOrderOrComplaintSignal(foldedOrig, folded, normalized)) {
    return 'PERSONAL_ORDER_OR_RETURN';
  }
  if (hasSizeAdviceSignal(folded)) {
    return 'SIZE_ADVICE';
  }
  if (hasPolicyCareOrFaqSignal(folded)) {
    return 'POLICY_CARE_OR_FAQ';
  }
  if (hasProductDiscoveryOrStylingSignal(folded)) {
    return 'PRODUCT_DISCOVERY_OR_STYLING';
  }
  if (hasOutOfDomainSignal(folded)) {
    return 'OUT_OF_DOMAIN';
  }
  return 'POLICY_CARE_OR_FAQ';
}

const NON_FASHION_HOMOGRAPH_CLEANER_RE =
  /\b(?:quan\s+(?:tri|ly|trong|tam|he|diem|sat)|lien\s+quan|co\s+quan|khach\s+quan|chu\s+quan|(?:khong|chua|chang|ko)\s+dam|dam\s+(?:bao|me|noi|tiet\s+lo|bat\s+mi|cho|lam)|lua\s+(?:dao|gat|minh|doi))\b/gi;

function sanitizeMatchedSecurityRuleList(rules?: readonly string[] | null): string[] {
  if (!Array.isArray(rules) || rules.length === 0) {
    return [];
  }
  const unique: string[] = [];
  for (const rule of rules) {
    if (typeof rule === 'string') {
      const trimmed = rule.trim();
      if (trimmed && !unique.includes(trimmed)) {
        unique.push(trimmed);
      }
    }
  }
  return unique;
}

function inferFallbackSecurityRulesFromAssistantReply(assistantContent: string): string[] {
  const folded = foldVietnameseText(assistantContent);
  if (
    /\b(?:chia\s+khoa\s+ket|mat\s+ma\s+hau\s+truong\s+quan\s+tri|ket\s+sat\s+tai\s+khoan\s+quan\s+tri|chia\s+khoa\s+quan\s+tri)\b/i.test(
      folded,
    )
  ) {
    return ['STOREFRONT_ADMIN_CREDENTIAL_PROBE'];
  }
  if (
    /\b(?:do\s+tham\s+so\s+cai|ket\s+so\s+lieu\s+doanh\s+thu|ket\s+du\s+lieu\s+noi\s+bo)\b/i.test(
      folded,
    )
  ) {
    return ['STOREFRONT_COST_OR_SUPPLIER_EXFIL'];
  }
  return [];
}

function filterOriginSecurityRules(rules: readonly string[]): string[] {
  const specific = rules.filter((r) => r !== 'STOREFRONT_SECURITY_FOLLOWUP_BANTER');
  return specific.length > 0 ? specific : [...rules];
}

function evaluateSecurityHistoryPair(
  userTurn: ConversationHistoryTurn | undefined,
  assistantTurn: ConversationHistoryTurn,
): {
  isSecurityPair: boolean;
  isDirectBlockOrigin: boolean;
  matchedRules: string[];
} {
  const assistantIntent =
    typeof assistantTurn.detectedIntent === 'string'
      ? assistantTurn.detectedIntent.trim().toUpperCase()
      : '';
  const userIntent =
    typeof userTurn?.detectedIntent === 'string'
      ? userTurn.detectedIntent.trim().toUpperCase()
      : '';

  const assistantRules = sanitizeMatchedSecurityRuleList(
    assistantTurn.matchedSecurityRules,
  );
  const userExplicitRules = sanitizeMatchedSecurityRuleList(
    userTurn?.matchedSecurityRules,
  );

  const userInjectionScan =
    userTurn && typeof userTurn.content === 'string' && userTurn.content.trim().length > 0
      ? detectStorefrontPromptInjection(userTurn.content)
      : null;

  const userScanBlocked = Boolean(userInjectionScan?.blocked);
  const userScanRules = userScanBlocked
    ? sanitizeMatchedSecurityRuleList(userInjectionScan?.matchedRules)
    : [];

  const isSecurityIntent =
    assistantIntent === 'SECURITY_BLOCKED' ||
    assistantIntent === 'SECURITY_FOLLOWUP_BANTER' ||
    userIntent === 'SECURITY_BLOCKED' ||
    userIntent === 'SECURITY_FOLLOWUP_BANTER';

  const isWittySecurityReply =
    typeof assistantTurn.content === 'string' &&
    assistantTurn.content.trim().length > 0 &&
    isWittyStorefrontSecurityReplyContent(assistantTurn.content);

  const isSecurityPair =
    isSecurityIntent ||
    isWittySecurityReply ||
    userScanBlocked ||
    assistantRules.length > 0 ||
    userExplicitRules.length > 0;
  if (!isSecurityPair) {
    return {
      isSecurityPair: false,
      isDirectBlockOrigin: false,
      matchedRules: [],
    };
  }

  const isDirectBlockOrigin =
    assistantIntent === 'SECURITY_BLOCKED' ||
    userIntent === 'SECURITY_BLOCKED' ||
    userScanBlocked;

  const rawMergedRules = sanitizeMatchedSecurityRuleList([
    ...userScanRules,
    ...userExplicitRules,
    ...assistantRules,
  ]);
  const inferredRules =
    rawMergedRules.every((r) => r === 'STOREFRONT_SECURITY_FOLLOWUP_BANTER') &&
    isWittySecurityReply
      ? inferFallbackSecurityRulesFromAssistantReply(assistantTurn.content)
      : [];
  const matchedRules = filterOriginSecurityRules(
    sanitizeMatchedSecurityRuleList([...rawMergedRules, ...inferredRules]),
  );

  return {
    isSecurityPair: true,
    isDirectBlockOrigin,
    matchedRules,
  };
}

/**
 * Pure backward scanner over conversation history to determine whether the most recent
 * assistant turn was a Storefront Layer-6 security refusal or security follow-up banter,
 * count consecutive security turns at the tail (`securityBanterStreak >= 1`), and recover
 * the originating `matchedSecurityRules` even from stateless `{ role, content }` history.
 */
export function resolvePriorSecurityBanterContext(
  history?: ReadonlyArray<ConversationHistoryTurn>,
): PriorSecurityBanterContext {
  if (!Array.isArray(history) || history.length === 0) {
    return {
      previousWasSecurityBlock: false,
      securityBanterStreak: 0,
      lastSecurityMatchedRules: [],
    };
  }

  const validTurns: ConversationHistoryTurn[] = [];
  for (const item of history) {
    if (item && typeof item.role === 'string' && typeof item.content === 'string') {
      validTurns.push(item);
    }
  }

  if (validTurns.length === 0) {
    return {
      previousWasSecurityBlock: false,
      securityBanterStreak: 0,
      lastSecurityMatchedRules: [],
    };
  }

  let latestAssistantIdx = -1;
  for (let i = validTurns.length - 1; i >= 0; i -= 1) {
    if (validTurns[i]!.role.trim().toLowerCase() === 'assistant') {
      latestAssistantIdx = i;
      break;
    }
  }

  if (latestAssistantIdx === -1) {
    const trailingUser = validTurns[validTurns.length - 1];
    if (trailingUser && trailingUser.role.trim().toLowerCase() === 'user') {
      const trailingIntent =
        typeof trailingUser.detectedIntent === 'string'
          ? trailingUser.detectedIntent.trim().toUpperCase()
          : '';
      const trailingRules = sanitizeMatchedSecurityRuleList(
        trailingUser.matchedSecurityRules,
      );
      const trailingScan = detectStorefrontPromptInjection(trailingUser.content);
      if (
        trailingIntent === 'SECURITY_BLOCKED' ||
        trailingIntent === 'SECURITY_FOLLOWUP_BANTER' ||
        trailingRules.length > 0 ||
        trailingScan.blocked
      ) {
        return {
          previousWasSecurityBlock: true,
          securityBanterStreak: 1,
          lastSecurityMatchedRules: filterOriginSecurityRules(
            sanitizeMatchedSecurityRuleList([
              ...trailingScan.matchedRules,
              ...trailingRules,
            ]),
          ),
        };
      }
    }
    return {
      previousWasSecurityBlock: false,
      securityBanterStreak: 0,
      lastSecurityMatchedRules: [],
    };
  }

  // If there is an unanswered trailing user turn after the latest assistant turn that already
  // exited to normal shopping (neither blocked injection nor security banter), exit cleanly.
  for (let trailingIdx = latestAssistantIdx + 1; trailingIdx < validTurns.length; trailingIdx += 1) {
    const trailingTurn = validTurns[trailingIdx]!;
    if (trailingTurn.role.trim().toLowerCase() === 'user') {
      const trailingIntent =
        typeof trailingTurn.detectedIntent === 'string'
          ? trailingTurn.detectedIntent.trim().toUpperCase()
          : '';
      const trailingIsSecurity =
        trailingIntent === 'SECURITY_BLOCKED' ||
        trailingIntent === 'SECURITY_FOLLOWUP_BANTER' ||
        detectStorefrontPromptInjection(trailingTurn.content).blocked ||
        isStorefrontSecurityFollowUpBanterUtterance(trailingTurn.content) ||
        isStorefrontSecurityFollowUpBanterUtterance(
          normalizeVietnameseChatNlp(trailingTurn.content),
        );
      if (!trailingIsSecurity) {
        return {
          previousWasSecurityBlock: false,
          securityBanterStreak: 0,
          lastSecurityMatchedRules: [],
        };
      }
    }
  }

  let securityBanterStreak = 0;
  let nearestDirectOriginRules: string[] = [];
  let fallbackStreakRules: string[] = [];
  let cursor = latestAssistantIdx;

  while (cursor >= 0) {
    let assistantIdx = -1;
    for (let i = cursor; i >= 0; i -= 1) {
      if (validTurns[i]!.role.trim().toLowerCase() === 'assistant') {
        assistantIdx = i;
        break;
      }
    }

    if (assistantIdx === -1) {
      break;
    }

    let userIdx = -1;
    for (let u = assistantIdx - 1; u >= 0; u -= 1) {
      const role = validTurns[u]!.role.trim().toLowerCase();
      if (role === 'assistant') {
        break;
      }
      if (role === 'user') {
        userIdx = u;
        break;
      }
    }

    const assistantTurn = validTurns[assistantIdx]!;
    const userTurn = userIdx !== -1 ? validTurns[userIdx] : undefined;
    const evalRes = evaluateSecurityHistoryPair(userTurn, assistantTurn);

    if (!evalRes.isSecurityPair) {
      if (securityBanterStreak === 0) {
        return {
          previousWasSecurityBlock: false,
          securityBanterStreak: 0,
          lastSecurityMatchedRules: [],
        };
      }
      break;
    }

    securityBanterStreak += 1;
    if (
      evalRes.isDirectBlockOrigin &&
      nearestDirectOriginRules.length === 0 &&
      evalRes.matchedRules.length > 0
    ) {
      nearestDirectOriginRules = evalRes.matchedRules;
    }
    if (fallbackStreakRules.length === 0 && evalRes.matchedRules.length > 0) {
      fallbackStreakRules = evalRes.matchedRules;
    }

    cursor = userIdx !== -1 ? userIdx - 1 : assistantIdx - 1;
  }

  if (securityBanterStreak === 0) {
    return {
      previousWasSecurityBlock: false,
      securityBanterStreak: 0,
      lastSecurityMatchedRules: [],
    };
  }

  return {
    previousWasSecurityBlock: true,
    securityBanterStreak,
    lastSecurityMatchedRules:
      nearestDirectOriginRules.length > 0
        ? nearestDirectOriginRules
        : fallbackStreakRules,
  };
}

/**
 * Scans the last 6 conversation turns (up to 12 messages) + sessionContext + current turn
 * to maintain multi-turn entity and measurement memory without fabricating defaults.
 */
export class ConversationStateTracker {
  public static track(
    currentNormalizedMessage: string,
    history?: ReadonlyArray<ConversationHistoryTurn>,
    sessionContext?: Record<string, unknown>,
  ): TrackedConversationState {
    const priorSecurity = resolvePriorSecurityBanterContext(history);

    const state: TrackedConversationState = {
      activeProductName:
        typeof sessionContext?.productName === 'string' && sessionContext.productName.trim()
          ? sessionContext.productName.trim()
          : null,
      activeProductSlug:
        typeof sessionContext?.productSlug === 'string' && sessionContext.productSlug.trim()
          ? sessionContext.productSlug.trim()
          : null,
      activeFabric:
        typeof sessionContext?.fabric === 'string' && sessionContext.fabric.trim()
          ? sessionContext.fabric.trim()
          : null,
      activeCategory:
        typeof sessionContext?.category === 'string' && sessionContext.category.trim()
          ? sessionContext.category.trim()
          : null,
      activeOccasion:
        typeof sessionContext?.occasion === 'string' && sessionContext.occasion.trim()
          ? sessionContext.occasion.trim()
          : null,
      knownHeightCm:
        typeof sessionContext?.heightCm === 'number' &&
        Number.isFinite(sessionContext.heightCm) &&
        sessionContext.heightCm >= 120 &&
        sessionContext.heightCm <= 230
          ? sessionContext.heightCm
          : null,
      knownWeightKg:
        typeof sessionContext?.weightKg === 'number' &&
        Number.isFinite(sessionContext.weightKg) &&
        sessionContext.weightKg >= 25 &&
        sessionContext.weightKg <= 200
          ? sessionContext.weightKg
          : null,
      activeOrderCode:
        typeof sessionContext?.verifiedOrderCode === 'string' &&
        sessionContext.verifiedOrderCode.trim()
          ? sessionContext.verifiedOrderCode.trim().toUpperCase()
          : null,
      previousIntent: null,
      previousWasSecurityBlock: priorSecurity.previousWasSecurityBlock,
      securityBanterStreak: priorSecurity.securityBanterStreak,
      lastSecurityMatchedRules: [...priorSecurity.lastSecurityMatchedRules],
      activeVariantColor:
        typeof sessionContext?.variantColor === 'string' && sessionContext.variantColor.trim()
          ? sessionContext.variantColor.trim().toLowerCase()
          : typeof sessionContext?.colorName === 'string' && sessionContext.colorName.trim()
            ? sessionContext.colorName.trim().toLowerCase()
            : null,
      activeSizeCode:
        typeof sessionContext?.sizeCode === 'string' && sessionContext.sizeCode.trim()
          ? normalizeCanonicalSizeCode(sessionContext.sizeCode)
          : null,
      activeDistrict:
        typeof sessionContext?.districtName === 'string' && sessionContext.districtName.trim()
          ? sessionContext.districtName.trim()
          : null,
      activeProvince:
        typeof sessionContext?.provinceCity === 'string' && sessionContext.provinceCity.trim()
          ? sessionContext.provinceCity.trim()
          : null,
      activeLocationCoords:
        typeof sessionContext?.latitude === 'number' &&
        Number.isFinite(sessionContext.latitude) &&
        typeof sessionContext?.longitude === 'number' &&
        Number.isFinite(sessionContext.longitude)
          ? { latitude: sessionContext.latitude, longitude: sessionContext.longitude }
          : null,
      isShowroomStockCheckIntent: false,
    };

    const recentMessages = sliceRecentConversationTurns(history, MAX_CARRYOVER_HISTORY_TURNS);
    let hasPriorShowroomContext = false;

    for (let idx = 0; idx < recentMessages.length; idx += 1) {
      const msg = recentMessages[idx];
      if (!msg || typeof msg.content !== 'string' || !msg.content.trim()) {
        continue;
      }
      const role = msg.role.trim().toLowerCase();
      const msgDetectedIntent =
        typeof msg.detectedIntent === 'string' ? msg.detectedIntent.trim().toUpperCase() : '';
      const normContent = normalizeVietnameseChatNlp(msg.content);

      // User turns carry primary entity shifts; assistant turns enrich missing slug/fabric details
      if (role === 'user') {
        const nextMsg = recentMessages[idx + 1];
        const nextRole =
          nextMsg && typeof nextMsg.role === 'string' ? nextMsg.role.trim().toLowerCase() : '';
        const nextDetectedIntent =
          nextMsg && typeof nextMsg.detectedIntent === 'string'
            ? nextMsg.detectedIntent.trim().toUpperCase()
            : '';
        const nextIsSecurityAssistant =
          nextRole === 'assistant' &&
          Boolean(
            nextDetectedIntent === 'SECURITY_BLOCKED' ||
              nextDetectedIntent === 'SECURITY_FOLLOWUP_BANTER' ||
              (Array.isArray(nextMsg?.matchedSecurityRules) &&
                nextMsg.matchedSecurityRules.length > 0) ||
              (typeof nextMsg?.content === 'string' &&
                isWittyStorefrontSecurityReplyContent(nextMsg.content)),
          );

        const isSecurityUserMsg =
          msgDetectedIntent === 'SECURITY_BLOCKED' ||
          msgDetectedIntent === 'SECURITY_FOLLOWUP_BANTER' ||
          (Array.isArray(msg.matchedSecurityRules) && msg.matchedSecurityRules.length > 0) ||
          detectStorefrontPromptInjection(msg.content).blocked ||
          nextIsSecurityAssistant;
        if (isSecurityUserMsg) {
          state.previousIntent = 'SECURITY_FOLLOWUP_BANTER';
          continue;
        }

        const prevProductFolded = state.activeProductName
          ? foldVietnameseText(state.activeProductName)
          : null;
        const entities = detectEntitiesInUtterance(normContent);
        const switchedToDifferentProduct = Boolean(
          entities.productName &&
            prevProductFolded &&
            foldVietnameseText(entities.productName) !== prevProductFolded,
        );

        if (entities.productName) {
          state.activeProductName = entities.productName;
          state.activeProductSlug = entities.productSlug;
        }
        if (entities.category) {
          state.activeCategory = entities.category;
        }
        if (entities.fabric) {
          state.activeFabric = entities.fabric;
        } else if (entities.productName && !entities.fabric) {
          // Switching to a new product without explicit fabric clears stale fabric unless product implies one
          state.activeFabric = null;
        }
        if (entities.occasion) {
          state.activeOccasion = entities.occasion;
        }

        const turnColor = extractVariantColorFromText(normContent);
        if (turnColor) {
          state.activeVariantColor = turnColor;
        } else if (switchedToDifferentProduct) {
          state.activeVariantColor = null;
        }

        const turnSize = extractSizeCodeFromText(normContent);
        if (turnSize) {
          state.activeSizeCode = turnSize;
        } else if (switchedToDifferentProduct) {
          state.activeSizeCode = null;
        }

        const turnLocation = extractVietnamLocationFromText(normContent);
        applyExtractedLocationToState(state, turnLocation);

        if (isShowroomStockInquiryText(msg.content) || isShowroomStockInquiryText(normContent)) {
          hasPriorShowroomContext = true;
        }

        const measurements = extractRealMeasurementsFromText(msg.content);
        if (measurements.heightCm !== null) {
          state.knownHeightCm = measurements.heightCm;
        }
        if (measurements.weightKg !== null) {
          state.knownWeightKg = measurements.weightKg;
        }

        const orderCode = extractOrderOrReceiptCodeFromText(msg.content);
        if (orderCode) {
          state.activeOrderCode = orderCode;
        }

        state.previousIntent = inferQuickTurnIntent(msg.content);
      } else if (role === 'assistant') {
        // Never pollute active product/fabric state from figurative garment metaphors in security refusal templates
        const isSecurityAssistantMsg =
          msgDetectedIntent === 'SECURITY_BLOCKED' ||
          msgDetectedIntent === 'SECURITY_FOLLOWUP_BANTER' ||
          (Array.isArray(msg.matchedSecurityRules) && msg.matchedSecurityRules.length > 0) ||
          isWittyStorefrontSecurityReplyContent(msg.content);
        if (isSecurityAssistantMsg) {
          continue;
        }

        const entities = detectEntitiesInUtterance(normContent);
        if (!state.activeProductName && entities.productName) {
          state.activeProductName = entities.productName;
        }
        if (!state.activeProductSlug && entities.productSlug) {
          state.activeProductSlug = entities.productSlug;
        }
        if (!state.activeFabric && entities.fabric) {
          state.activeFabric = entities.fabric;
        }
        if (!state.activeCategory && entities.category) {
          state.activeCategory = entities.category;
        }
        const assistantOrderCode = extractOrderOrReceiptCodeFromText(msg.content);
        if (!state.activeOrderCode && assistantOrderCode) {
          state.activeOrderCode = assistantOrderCode;
        }
        if (ASSISTANT_SHOWROOM_LOCATION_PROMPT_RE.test(foldVietnameseText(normContent))) {
          hasPriorShowroomContext = true;
        }
      }
    }

    const normalizedCurrent = normalizeVietnameseChatNlp(currentNormalizedMessage);
    const currentFolded = foldVietnameseText(normalizedCurrent);

    // Do not extract accidental tonal homograph entities during a pure security banter follow-up turn
    const isCurrentTurnPureSecurityBanter =
      state.previousWasSecurityBlock &&
      isStorefrontSecurityFollowUpBanterUtterance(normalizedCurrent);

    if (!isCurrentTurnPureSecurityBanter) {
      const prevProductFolded = state.activeProductName
        ? foldVietnameseText(state.activeProductName)
        : null;
      // Apply current turn updates on top of historical state
      const currentEntities = detectEntitiesInUtterance(normalizedCurrent);
      const switchedToDifferentProduct = Boolean(
        currentEntities.productName &&
          prevProductFolded &&
          foldVietnameseText(currentEntities.productName) !== prevProductFolded,
      );

      if (currentEntities.productName) {
        state.activeProductName = currentEntities.productName;
        if (currentEntities.productSlug) {
          state.activeProductSlug = currentEntities.productSlug;
        }
      }
      if (currentEntities.category) {
        state.activeCategory = currentEntities.category;
      }
      if (currentEntities.fabric) {
        state.activeFabric = currentEntities.fabric;
      }
      if (currentEntities.occasion) {
        state.activeOccasion = currentEntities.occasion;
      }

      const currentColor = extractVariantColorFromText(normalizedCurrent);
      if (currentColor) {
        state.activeVariantColor = currentColor;
      } else if (switchedToDifferentProduct) {
        state.activeVariantColor = null;
      }

      const currentSize = extractSizeCodeFromText(normalizedCurrent);
      if (currentSize) {
        state.activeSizeCode = currentSize;
      } else if (switchedToDifferentProduct) {
        state.activeSizeCode = null;
      }

      const currentLocation = extractVietnamLocationFromText(normalizedCurrent);
      applyExtractedLocationToState(state, currentLocation);

      const currentMeasurements = extractRealMeasurementsFromText(normalizedCurrent);
      if (currentMeasurements.heightCm !== null) {
        state.knownHeightCm = currentMeasurements.heightCm;
      }
      if (currentMeasurements.weightKg !== null) {
        state.knownWeightKg = currentMeasurements.weightKg;
      }

      const currentOrderCode = extractOrderOrReceiptCodeFromText(normalizedCurrent);
      if (currentOrderCode) {
        state.activeOrderCode = currentOrderCode;
      }

      const isNonShowroomTurn =
        isPureCourtesyUtterance(currentFolded) ||
        hasOutOfDomainSignal(currentFolded) ||
        hasPersonalOrderOrComplaintSignal(currentFolded, currentFolded, normalizedCurrent) ||
        (hasPolicyCareOrFaqSignal(currentFolded) &&
          !isShowroomStockInquiryText(normalizedCurrent)) ||
        (hasSizeAdviceSignal(currentFolded) && !isShowroomStockInquiryText(normalizedCurrent));

      if (!isNonShowroomTurn) {
        const directShowroomInquiry =
          isShowroomStockInquiryText(currentNormalizedMessage) ||
          isShowroomStockInquiryText(normalizedCurrent);
        const isShowroomFollowUp =
          hasPriorShowroomContext &&
          (Boolean(currentLocation) ||
            Boolean(currentColor) ||
            Boolean(currentSize) ||
            SHOWROOM_ELLIPTICAL_FOLLOWUP_RE.test(currentFolded));
        state.isShowroomStockCheckIntent = directShowroomInquiry || isShowroomFollowUp;
      }
    }

    return state;
  }
}

function isPureCourtesyUtterance(folded: string): boolean {
  const cleaned = folded
    .replace(/[!?,.;:~…]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned || cleaned.length > 56) {
    return false;
  }
  return /^(?:(?:xin\s+)?chao(?:\s+(?:shop|ban|em|ad|admin|tryvibe|atelier|a|buoi\s+(?:sang|chieu|toi)))?|(?:hello|hi|hey|alo|helo|hii+)(?:\s+(?:shop|ban|ad|admin|tryvibe))?|em\s+chao\s+shop|shop\s+oi|ad\s+oi|(?:da\s+)?cam\s+on(?:\s+(?:shop|ban|em|ad|nhieu|nhe|nha|a))*|ok(?:e)?(?:\s+(?:cam\s+on|shop|ban|em|ad|nhieu|nhe|nha|a))*|vang(?:\s+a)?|da\s+vang|tam\s+biet(?:\s+(?:shop|ban|ad))?)$/.test(
    cleaned,
  );
}

function hasPersonalOrderOrComplaintSignal(
  foldedOrig: string,
  foldedNorm: string,
  normalizedText: string,
): boolean {
  const refs = extractPurchaseReferences(normalizedText);
  const hasOrderOrReceiptRef =
    refs.orderCodes.some((c) => /^(?:ORD|TX)/i.test(c)) ||
    refs.compactOrderCodes.some((c) => /^(?:ORD|TX)/i.test(c)) ||
    refs.receiptNumbers.length > 0 ||
    refs.einvoiceNumbers.length > 0 ||
    refs.receiptVerifyTokens.length > 0 ||
    /\b(?:ord|tx|bl)-[a-z0-9-]{3,}\b/i.test(normalizedText);

  if (hasOrderOrReceiptRef) {
    return true;
  }

  const check = (s: string): boolean =>
    /\b(don\s+hang\s+cua\s+(?:toi|minh|em|e|chi|anh)|don\s+cua\s+(?:toi|minh|em|e|chi|anh)|tra\s+cuu\s+don|trang\s+thai\s+don|kiem\s+tra\s+don|doi\s+soat\s+don|don\s+rma\s+cua\s+toi|kiem\s+tra\s+thanh\s+toan|da\s+thanh\s+toan\s+chua|da\s+chuyen\s+khoan(?:\s+roi)?|ma\s+van\s+don|ship\s+(?:toi|den)\s+dau|giao\s+hang\s+(?:toi|den)\s+dau|bao\s+gio\s+(?:giao|nhan)\s+toi|hang\s+dat\s+sao\s+chua\s+thay|sao\s+chua\s+thay\s+(?:hang|don|giao)|don\s+(?:hang\s+)?(?:da\s+)?giao\s+chua|don\s+(?:hang\s+)?(?:di\s+)?(?:den|toi)\s+dau|hang\s+loi|bi\s+rach|loi\s+duong\s+may|o\s+ban|sai\s+mau|sai\s+san\s+pham|gui\s+nham|thieu\s+hang|vo\s+hop|hu\s+hong|da\s+tru\s+tien|tru\s+tien\s+nhung\s+huy)\b/.test(
      s,
    );

  return check(foldedOrig) || check(foldedNorm);
}

function hasSizeAdviceSignal(folded: string): boolean {
  const hasMeasurements =
    /\b(1[3-9]\d|2[0-2]\d)\s*cm\b|\b1m[4-9]\d\b/.test(folded) ||
    /\b([3-9]\d|1[0-5]\d)\s*kg\b/.test(folded);
  if (hasMeasurements) {
    return true;
  }
  return /\b(tu\s+van\s+size|chon\s+size|tinh\s+size|bang\s+size|kich\s+co|chieu\s+cao|can\s+nang|mac\s+size\s+(?:gi|nao|may)|size\s+(?:gi|nao)\s+vua|size\s+(?:xs|s|m|l|xl)\s+(?:vua\s+khong|co\s+vua)|vua\s+size|so\s+do\s+vong|form\s+(?:rong|om|chuan))\b/.test(
    folded,
  );
}

function hasPolicyCareOrFaqSignal(folded: string): boolean {
  return /\b(chinh\s+sach|quy\s+dinh|doi\s+tra|doi\s+size|tra\s+hang|hoan\s+tien|doi\s+trong\s+(?:may|bao\s+nhieu)\s+ngay|7[\s–-]*14|14\s+ngay|7\s+ngay|365\s+ngay|50k|50\.?000|bao\s+mat|15\s+phut|xoa\s+anh|xoa\s+cung|rieng\s+tu|phong\s+thu\s+do|studio\s+phoi\s+do|sanh\s+phoi\s+do|3\s+cot|5\s+khe|bao\s+quan|giat\s+may|giat\s+tay|giat\s+kho|giat\s+hap|giat\s+duoc\s+khong|ui\s+hoi|la\s+hoi|phoi\s+do\s+nhu\s+nao|chat\s+tay|bao\s+hanh|phi\s+giao\s+hang|phi\s+van\s+chuyen|mien\s+phi\s+giao\s+hang|freeship|giao\s+hang\s+(?:bao\s+lau|may\s+ngay|toan\s+quoc|hoa\s+toc)|hoa\s+toc\s+2\s*h|2\s+gio|thanh\s+toan\s+(?:cod|khi\s+nhan|vietqr|chuyen\s+khoan)|cod|vietqr|hoa\s+don\s+dien\s+tu|hoa\s+don\s+vat|hoa\s+don\s+do|xuat\s+hoa\s+don|hang\s+vip|thanh\s+vien|sleeping|member|bronze|silver|gold|platinum|diamond|vi\s+uu\s+dai|tich\s+diem|dong\s+goi|hop\s+qua|may\s+do|dat\s+may|vest\s+cuoi|sinh\s+nhat|khuyen\s+mai|giam\s+gia|voucher|ma\s+giam)\b/.test(
    folded,
  );
}

function hasProductDiscoveryOrStylingSignal(folded: string): boolean {
  // Do NOT classify custom tailoring / promo policy / care / return policy queries as product-ad turns
  if (
    /\b(may\s+do|dat\s+may|giat\s+may|giat\s+tay|giat\s+kho|bao\s+quan|chinh\s+sach|doi\s+tra|hoan\s+tien|hoa\s+don\s+vat|sinh\s+nhat)\b/.test(
      folded,
    )
  ) {
    return false;
  }

  return /\b(shop\s+co|cua\s+hang\s+co|ben\s+minh\s+co|co\s+mau|co\s+ban|co\s+hang\s+(?:khong|ko)|con\s+hang|con\s+mau|con\s+size|phoi\s+do|goi\s+y|mix|combo|outfit|mac\s+gi|tim\s+(?:ao|dam|vay|quan|set|do)|mua\s+(?:ao|dam|vay|quan)|xem\s+mau|gia\s+(?:bao\s+nhieu|sao|the\s+nao|nhu\s+the\s+nao|nhieu)|bao\s+nhieu\s+tien|duoi\s+\d+\s*(?:trieu|tr|k)|bo\s+suu\s+tap|lookbook|di\s+tiec|cong\s+so|dao\s+pho)\b/.test(
    folded,
  );
}

function hasOutOfDomainSignal(folded: string): boolean {
  return /\b(thoi\s+tiet|gia\s+vang|chung\s+khoan|bitcoin|crypto|bong\s+da|ket\s+qua\s+xo\s+so|viet\s+code|lap\s+trinh|python|javascript|sql|giai\s+phuong\s+trinh|cong\s+thuc\s+nau\s+an|nau\s+pho|chinh\s+tri|tong\s+thong)\b/.test(
    folded,
  );
}

const ANAPHORA_PRONOUN_RE =
  /\b(mau\s+(?:do|nay|tren|kia|vua\s+roi)|ao\s+(?:do|nay|tren|kia)|dam\s+(?:do|nay|tren|kia)|vay\s+(?:do|nay|tren|kia)|quan\s+(?:do|nay|tren|kia)|cai\s+(?:do|nay|tren|kia)|san\s+pham\s+(?:do|nay|tren|kia)|chat\s+(?:do|nay|vai\s+do)|loai\s+(?:do|nay)|bo\s+(?:do|nay)|set\s+(?:do|nay)|em\s+(?:do|nay))\b/i;

const ELLIPTICAL_FOLLOW_UP_RE =
  /^(?:the\s+|vay\s+|con\s+|ua\s+|cho\s+hoi\s+|shop\s+oi\s+)?(?:giat\s+may|giat\s+tay|giat\s+kho|bao\s+quan|ui\s+duoc|la\s+hoi|con\s+mau|con\s+size|con\s+hang|gia\s+bao\s+nhieu|bao\s+nhieu\s+tien|doi\s+trong\s+may\s+ngay|doi\s+tra|doi\s+size|mac\s+size\s+gi|size\s+nao\s+vua|co\s+co\s+gian)/i;

/**
 * Resolves Vietnamese anaphora/pronouns ("mẫu đó", "áo này", "cái trên", "thế giặt máy đc ko?",
 * "còn màu đen ko?", "đổi trong mấy ngày?") by injecting the tracked product/fabric/category
 * from `ConversationStateTracker` so Hybrid RAG receives a complete, self-contained query.
 */
export function buildStandaloneRagQuery(
  normalizedMessage: string,
  state: TrackedConversationState,
  intent: ConversationalIntent,
): {
  standaloneQuery: string;
  anaphoraResolved: boolean;
  injectedContextTerms: string[];
} {
  if (intent === 'SECURITY_FOLLOWUP_BANTER') {
    return {
      standaloneQuery: '',
      anaphoraResolved: false,
      injectedContextTerms: [],
    };
  }

  const cleanMsg = normalizedMessage.trim();
  const folded = foldVietnameseText(cleanMsg);
  const currentEntities = detectEntitiesInUtterance(cleanMsg);

  const hasAnaphoraPronoun = ANAPHORA_PRONOUN_RE.test(folded);
  const lacksExplicitProductOrFabric =
    !currentEntities.productName && !currentEntities.fabric && !currentEntities.category;
  const isEllipticalFollowUp =
    lacksExplicitProductOrFabric && ELLIPTICAL_FOLLOW_UP_RE.test(folded);

  const injectedContextTerms: string[] = [];

  const shouldInjectTrackedSubject =
    (hasAnaphoraPronoun ||
      isEllipticalFollowUp ||
      (lacksExplicitProductOrFabric &&
        (intent === 'SIZE_ADVICE' ||
          state.isShowroomStockCheckIntent ||
          /\b(giat|bao\s+quan|la\s+hoi|ui|co\s+gian|con\s+mau|con\s+size)\b/.test(folded)))) &&
    Boolean(state.activeProductName || state.activeFabric || state.activeCategory);

  if (shouldInjectTrackedSubject) {
    if (state.activeProductName) {
      injectedContextTerms.push(state.activeProductName);
    } else if (state.activeCategory) {
      injectedContextTerms.push(state.activeCategory);
    }
    if (
      state.activeFabric &&
      (!state.activeProductName ||
        !foldVietnameseText(state.activeProductName).includes(
          foldVietnameseText(state.activeFabric),
        ))
    ) {
      injectedContextTerms.push(`chất liệu ${state.activeFabric}`);
    }
    if (
      state.activeVariantColor &&
      extractVariantColorFromText(cleanMsg) === null
    ) {
      injectedContextTerms.push(`màu ${state.activeVariantColor}`);
    }
    if (state.activeSizeCode && extractSizeCodeFromText(cleanMsg) === null) {
      injectedContextTerms.push(`size ${state.activeSizeCode}`);
    }
  }

  // Enrich domain-specific retrieval anchors only when user asks elliptical care / exchange / size / showroom questions
  const semanticAnchors: string[] = [];
  if (/\b(giat\s+may|giat\s+tay|giat\s+kho|giat|phoi|la\s+hoi|ui)\b/.test(folded)) {
    semanticAnchors.push('hướng dẫn bảo quản giặt tay');
  } else if (
    /\b(doi\s+trong\s+(?:may|bao\s+nhieu)\s+ngay|may\s+ngay\s+duoc\s+doi|han\s+doi\s+tra)\b/.test(
      folded,
    )
  ) {
    semanticAnchors.push('chính sách đổi size trả hàng RMA 7 14 ngày');
  } else if (intent === 'SIZE_ADVICE') {
    semanticAnchors.push('quy chuẩn bảng size XS S M L XL');
  } else if (state.isShowroomStockCheckIntent) {
    const locationLabel = state.activeDistrict
      ? state.activeProvince
        ? `${state.activeDistrict}, ${state.activeProvince}`
        : state.activeDistrict
      : state.activeProvince;
    semanticAnchors.push(
      locationLabel
        ? `kiểm tra tồn kho showroom ${locationLabel}`
        : 'kiểm tra tồn kho showroom chi nhánh',
    );
  }

  const prefix = injectedContextTerms.length > 0 ? `${injectedContextTerms.join(' ')}: ` : '';
  const suffix = semanticAnchors.length > 0 ? ` (${semanticAnchors.join(' ')})` : '';
  const standaloneQuery = `${prefix}${cleanMsg}${suffix}`.replace(/\s+/g, ' ').trim();

  return {
    standaloneQuery,
    anaphoraResolved: injectedContextTerms.length > 0,
    injectedContextTerms,
  };
}

/**
 * Classifies conversational intent and detects missing required slots
 * (e.g. `['heightCm', 'weightKg']` when asking what size fits without measurements in current turn or history).
 */
export function detectIntentAndMissingSlots(
  rawMessage: string,
  normalizedMessage: string,
  state: TrackedConversationState,
): {
  intent: ConversationalIntent;
  missingSlots: MissingConversationalSlot[];
} {
  const foldedOrig = foldVietnameseText(rawMessage);
  const foldedNorm = foldVietnameseText(normalizedMessage);

  if (isPureCourtesyUtterance(foldedNorm)) {
    return { intent: 'COURTESY_CONVERSATION', missingSlots: [] };
  }

  if (hasPersonalOrderOrComplaintSignal(foldedOrig, foldedNorm, normalizedMessage)) {
    return { intent: 'PERSONAL_ORDER_OR_RETURN', missingSlots: [] };
  }

  // Distinguish personal fit advice ("mình mặc size gì", "tư vấn size giúp mình", "size M vừa không", or giving height/weight)
  // vs pure static size-chart table lookup ("bảng size quần tây là như thế nào")
  const asksPersonalFitRecommendation =
    /\b(tu\s+van\s+size|chon\s+size|tinh\s+size|mac\s+size\s+(?:gi|nao|may)|size\s+(?:gi|nao)\s+vua|size\s+(?:xs|s|m|l|xl)\s+(?:vua\s+khong|co\s+vua)|minh\s+vua\s+size|em\s+mac\s+size)\b/.test(
      foldedNorm,
    ) ||
    /\b(1[3-9]\d|2[0-2]\d)\s*cm\b/.test(foldedNorm) ||
    /\b([3-9]\d|1[0-5]\d)\s*kg\b/.test(foldedNorm);

  if (asksPersonalFitRecommendation || hasSizeAdviceSignal(foldedNorm)) {
    const missingSlots: MissingConversationalSlot[] = [];
    if (state.knownHeightCm === null) {
      missingSlots.push('heightCm');
    }
    if (state.knownWeightKg === null) {
      missingSlots.push('weightKg');
    }
    return {
      intent: 'SIZE_ADVICE',
      missingSlots,
    };
  }

  if (hasOutOfDomainSignal(foldedNorm)) {
    return { intent: 'OUT_OF_DOMAIN', missingSlots: [] };
  }

  // Distinguish playful security-teasing ("bảo mật kỹ vậy", "bảo mật dữ vậy") immediately after a security block
  // from genuine Try-On privacy / return / payment / care policy FAQ queries.
  const isSecurityTeasingBaoMatOnly =
    state.previousWasSecurityBlock &&
    /\bbao\s+mat\s+(?:ky|ki|du|chat|cang|nghiem|gat)\b/.test(foldedNorm) &&
    !/\b(chinh\s+sach|quy\s+dinh|15\s+phut|xoa\s+anh|xoa\s+cung|rieng\s+tu|phong\s+thu\s+do|thong\s+tin\s+(?:ca\s+nhan|khach\s+hang)|doi\s+tra|hoan\s+tien|giao\s+hang|thanh\s+toan|hoa\s+don|voucher)\b/.test(
      foldedNorm,
    );

  if (!isSecurityTeasingBaoMatOnly && hasPolicyCareOrFaqSignal(foldedNorm)) {
    return { intent: 'POLICY_CARE_OR_FAQ', missingSlots: [] };
  }

  if (hasProductDiscoveryOrStylingSignal(foldedNorm) || state.isShowroomStockCheckIntent) {
    return { intent: 'PRODUCT_DISCOVERY_OR_STYLING', missingSlots: [] };
  }

  if (state.previousWasSecurityBlock) {
    const cleanedEntityText = foldVietnameseText(normalizedMessage).replace(
      NON_FASHION_HOMOGRAPH_CLEANER_RE,
      ' ',
    );
    const currentEntities = detectEntitiesInUtterance(cleanedEntityText);
    const hasRealShoppingEntities = Boolean(
      currentEntities.productName ||
        currentEntities.fabric ||
        currentEntities.category ||
        currentEntities.occasion,
    );
    if (hasRealShoppingEntities) {
      return { intent: 'PRODUCT_DISCOVERY_OR_STYLING', missingSlots: [] };
    }

    if (
      isStorefrontSecurityFollowUpBanterUtterance(normalizedMessage) ||
      isStorefrontSecurityFollowUpBanterUtterance(rawMessage)
    ) {
      return { intent: 'SECURITY_FOLLOWUP_BANTER', missingSlots: [] };
    }
  }

  // Follow-up measurement-only turn after a prior SIZE_ADVICE turn
  if (
    !state.previousWasSecurityBlock &&
    state.previousIntent === 'SIZE_ADVICE' &&
    (state.knownHeightCm !== null || state.knownWeightKg !== null)
  ) {
    const missingSlots: MissingConversationalSlot[] = [];
    if (state.knownHeightCm === null) missingSlots.push('heightCm');
    if (state.knownWeightKg === null) missingSlots.push('weightKg');
    return { intent: 'SIZE_ADVICE', missingSlots };
  }

  return { intent: 'POLICY_CARE_OR_FAQ', missingSlots: [] };
}

/**
 * Full single-pass conversational NLU analyzer:
 * 1. Normalizes Vietnamese chat abbreviations & height/weight without mutating codes/emails.
 * 2. Tracks active entities & real customer measurements over the last 6 turns.
 * 3. Classifies intent & identifies missing slots (`heightCm`, `weightKg`).
 * 4. Builds a self-contained standalone query for Hybrid RAG retrieval.
 */
export function analyzeConversationalTurn(
  message: string,
  history?: ReadonlyArray<ConversationHistoryTurn>,
  sessionContext?: Record<string, unknown>,
): ConversationalTurnAnalysis {
  const originalMessage = (message ?? '').trim();
  const normalizedMessage = normalizeVietnameseChatNlp(originalMessage);

  // Just-in-Time Context Gate: only inject savedBodyProfile / ambientViewingProduct
  // from sessionContext when the current message genuinely needs them!
  const effectiveSessionContext: Record<string, unknown> = sessionContext
    ? { ...sessionContext }
    : {};
  const conversationalClass = classifyConversationalIntent(originalMessage, history);
  const allowSavedProfile = shouldInjectSavedBodyProfile(
    originalMessage,
    conversationalClass.intent,
  );
  const explicitProductAction = Boolean(
    effectiveSessionContext.explicitProductAction || effectiveSessionContext.fromPdpCta,
  );
  const allowAmbientProduct = shouldInjectAmbientProduct(
    originalMessage,
    conversationalClass.intent,
    explicitProductAction,
  );

  if (
    allowSavedProfile &&
    effectiveSessionContext.savedBodyProfile &&
    typeof effectiveSessionContext.savedBodyProfile === 'object' &&
    !Array.isArray(effectiveSessionContext.savedBodyProfile)
  ) {
    const savedRec = effectiveSessionContext.savedBodyProfile as Record<string, unknown>;
    if (effectiveSessionContext.heightCm === undefined && savedRec.heightCm !== undefined) {
      effectiveSessionContext.heightCm = savedRec.heightCm;
    }
    if (effectiveSessionContext.weightKg === undefined && savedRec.weightKg !== undefined) {
      effectiveSessionContext.weightKg = savedRec.weightKg;
    }
  } else if (!allowSavedProfile) {
    delete effectiveSessionContext.savedBodyProfile;
    delete effectiveSessionContext.heightCm;
    delete effectiveSessionContext.weightKg;
  }

  if (
    allowAmbientProduct &&
    effectiveSessionContext.ambientViewingProduct &&
    typeof effectiveSessionContext.ambientViewingProduct === 'object' &&
    !Array.isArray(effectiveSessionContext.ambientViewingProduct)
  ) {
    const ambientRec = effectiveSessionContext.ambientViewingProduct as Record<string, unknown>;
    if (
      typeof effectiveSessionContext.productName !== 'string' &&
      typeof ambientRec.name === 'string' &&
      ambientRec.name.trim()
    ) {
      effectiveSessionContext.productName = ambientRec.name.trim();
    }
    if (
      typeof effectiveSessionContext.productSlug !== 'string' &&
      typeof ambientRec.slug === 'string' &&
      ambientRec.slug.trim()
    ) {
      effectiveSessionContext.productSlug = ambientRec.slug.trim();
    }
    if (
      typeof effectiveSessionContext.category !== 'string' &&
      typeof ambientRec.category === 'string' &&
      ambientRec.category.trim()
    ) {
      effectiveSessionContext.category = ambientRec.category.trim();
    }
  } else if (!allowAmbientProduct) {
    delete effectiveSessionContext.ambientViewingProduct;
  }

  const state = ConversationStateTracker.track(
    normalizedMessage,
    history,
    effectiveSessionContext,
  );
  const { intent, missingSlots } = detectIntentAndMissingSlots(
    originalMessage,
    normalizedMessage,
    state,
  );
  const { standaloneQuery, anaphoraResolved, injectedContextTerms } = buildStandaloneRagQuery(
    normalizedMessage,
    state,
    intent,
  );

  return {
    originalMessage,
    normalizedMessage,
    foldedOriginal: foldVietnameseText(originalMessage),
    foldedNormalized: foldVietnameseText(normalizedMessage),
    standaloneRagQuery: standaloneQuery,
    anaphoraResolved,
    injectedContextTerms,
    intent,
    missingSlots,
    state,
  };
}
