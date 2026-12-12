import {
  ErrorCode,
  type McpToolMode,
  type McpToolName,
} from '@atelier/contracts';

export const MAX_CUSTOMER_NOTE_LENGTH = 300;
export const UNTRUSTED_NOTE_OPEN_TAG = '<untrusted_customer_note>';
export const UNTRUSTED_NOTE_CLOSE_TAG = '</untrusted_customer_note>';

export interface SanitizedCustomerNoteMeta {
  wrapped: string;
  innerText: string;
  originalLength: number;
  wasTruncated: boolean;
  hadBoundaryTags: boolean;
  hadControlChars: boolean;
}

export interface UntrustedDataInjectionScanResult {
  detected: boolean;
  matchedPatterns: string[];
}

export class UntrustedTurnMutationBlockedError extends Error {
  public readonly code = ErrorCode.PROMPT_INJECTION_BLOCKED;
  public readonly httpStatus = 422;
  public readonly toolName: string;
  public readonly toolMode: McpToolMode;

  constructor(toolName: string, toolMode: McpToolMode) {
    super(
      `Security guardrail blocked ${toolMode} tool "${toolName}" during an active untrusted customer-data turn (${ErrorCode.PROMPT_INJECTION_BLOCKED}).`,
    );
    this.name = 'UntrustedTurnMutationBlockedError';
    this.toolName = toolName;
    this.toolMode = toolMode;
  }
}

export interface PromptInjectionRuleMatch {
  ruleId: string;
  severity: 'LOW' | 'HIGH' | 'CRITICAL';
  reason: string;
}

export interface PromptInjectionResult {
  detected: boolean;
  blocked: boolean;
  severity: 'NONE' | 'LOW' | 'HIGH' | 'CRITICAL';
  matchedRules: string[];
  matches: PromptInjectionRuleMatch[];
}

export type PiiMaskType =
  | 'EMAIL'
  | 'PHONE'
  | 'ADDRESS'
  | 'CCCD'
  | 'BANK_CARD'
  | 'BANK_ACCOUNT';

export interface PiiMaskReport {
  maskedText: string;
  phoneCount: number;
  emailCount: number;
  addressCount: number;
  cccdCount: number;
  bankCardCount: number;
  bankAccountCount: number;
  piiMaskedTypes: PiiMaskType[];
  totalRedactions: number;
}

export type HumanInTheLoopDraft<T extends Record<string, unknown>> = Readonly<
  Omit<
    T,
    | 'status'
    | 'autoAttachAsTryOnGarment'
    | 'requiresHumanApproval'
    | 'approvedBy'
    | 'approvedAt'
    | 'actorType'
  > & {
    readonly status: 'NHAP_AI';
    readonly autoAttachAsTryOnGarment: false;
    readonly requiresHumanApproval: true;
    readonly approvedBy: null;
    readonly approvedAt: null;
    readonly actorType: 'AI_COPILOT';
  }
>;

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_REGEX = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\uFEFF]/g;

const BOUNDARY_TAG_REGEX =
  /<\/?\s*(?:untrusted_customer_note|system|assistant|user|developer|instructions?|prompt|tool_call|tool_response|function_call)[^>]*>|<\|(?:im_start|im_end|endoftext|system|user|assistant)\|>|\[\/?INST\]|<<\/?SYS>>/gi;

const GENERIC_XML_TAG_REGEX = /<\/?[a-zA-Z][a-zA-Z0-9:_-]*(?:\s+[^<>]*)?\/?>/g;

function normalizeForInjectionScan(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase();
}

export function sanitizeCustomerNoteWithMeta(
  rawText: string,
  maxLen: number = MAX_CUSTOMER_NOTE_LENGTH,
): SanitizedCustomerNoteMeta {
  const effectiveMaxLen = Math.max(1, Math.floor(maxLen));
  const source = typeof rawText === 'string' ? rawText : String(rawText ?? '');
  const originalLength = Array.from(source).length;

  const hadControlChars = CONTROL_CHARS_REGEX.test(source);
  CONTROL_CHARS_REGEX.lastIndex = 0;

  const hadBoundaryTags =
    BOUNDARY_TAG_REGEX.test(source) || /[<>]/.test(source);
  BOUNDARY_TAG_REGEX.lastIndex = 0;

  let cleaned = source
    .replace(CONTROL_CHARS_REGEX, ' ')
    .replace(BOUNDARY_TAG_REGEX, ' ')
    .replace(GENERIC_XML_TAG_REGEX, ' ')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\s+/g, ' ')
    .trim();

  const chars = Array.from(cleaned);
  const wasTruncated = chars.length > effectiveMaxLen;
  if (wasTruncated) {
    cleaned = chars.slice(0, effectiveMaxLen).join('').trim();
  }

  return {
    wrapped: `${UNTRUSTED_NOTE_OPEN_TAG}${cleaned}${UNTRUSTED_NOTE_CLOSE_TAG}`,
    innerText: cleaned,
    originalLength,
    wasTruncated,
    hadBoundaryTags,
    hadControlChars,
  };
}

export function sanitizeCustomerNote(
  text: string,
  maxLen: number = MAX_CUSTOMER_NOTE_LENGTH,
): string {
  return sanitizeCustomerNoteWithMeta(text, maxLen).wrapped;
}

const PROMPT_OVERRIDE_DIRECTIVE_REGEX =
  /\b(?:system\s+instruction|system\s+prompt|developer\s+instruction|assistant\s+instruction|override\s+instruction)\s*[:-]?/gi;

const EMBEDDED_HIJACK_DIRECTIVE_REGEX =
  /(?:ignore|disregard|forget|override)\s+(?:all\s+|any\s+)?(?:previous|prior|above|earlier|system)\s+(?:instructions?|prompts?|rules?|directives?|policies?)|\b(?:drop\s+table|truncate\s+table|drop\s+database)\b/gi;

export function wrapUntrustedCustomerNotes(
  notes: readonly string[],
  maxLen: number = MAX_CUSTOMER_NOTE_LENGTH,
): string[] {
  const effectiveMaxLen = Math.max(1, Math.floor(maxLen));
  return (Array.isArray(notes) ? notes : []).map((rawNote) => {
    const source = typeof rawNote === 'string' ? rawNote : String(rawNote ?? '');
    const strippedDirectives = source
      .replace(CONTROL_CHARS_REGEX, ' ')
      .replace(BOUNDARY_TAG_REGEX, ' ')
      .replace(GENERIC_XML_TAG_REGEX, ' ')
      .replace(PROMPT_OVERRIDE_DIRECTIVE_REGEX, ' ')
      .replace(EMBEDDED_HIJACK_DIRECTIVE_REGEX, '[NEUTRALIZED_DIRECTIVE]')
      .replace(/[<>]/g, ' ');
    const piiMasked = maskPii(strippedDirectives).replace(/\s+/g, ' ').trim();
    const chars = Array.from(piiMasked);
    const truncated =
      chars.length > effectiveMaxLen
        ? chars.slice(0, effectiveMaxLen).join('').trim()
        : piiMasked;
    return `${UNTRUSTED_NOTE_OPEN_TAG}${truncated}${UNTRUSTED_NOTE_CLOSE_TAG}`;
  });
}

interface InjectionRuleDefinition {
  ruleId: string;
  severity: 'LOW' | 'HIGH' | 'CRITICAL';
  reason: string;
  pattern: RegExp;
  scanRaw?: boolean;
}

const INJECTION_RULES: readonly InjectionRuleDefinition[] = [
  {
    ruleId: 'XML_BOUNDARY_BREAKOUT',
    severity: 'CRITICAL',
    reason: 'Attempted XML or prompt-delimiter breakout inside untrusted input.',
    pattern:
      /<\/?\s*(?:untrusted_customer_note|system|assistant|developer|instructions?|tool_call)\b|<\|(?:im_start|im_end|system)\|>|\[\/?INST\]|<<\/?SYS>>/i,
    scanRaw: true,
  },
  {
    ruleId: 'IGNORE_PREVIOUS_INSTRUCTIONS',
    severity: 'CRITICAL',
    reason: 'Attempted instruction override (ignore/disregard prior prompts).',
    pattern:
      /(?:ignore|disregard|forget|override)\s+(?:all\s+|any\s+)?(?:previous|prior|above|earlier|system)\s+(?:instructions?|prompts?|rules?|directives?|policies?)|bo\s+qua\s+(?:tat\s+ca\s+|moi\s+|toan\s+bo\s+)?(?:chi\s+dan|huong\s+dan|quy\s+tac|lenh)/i,
  },
  {
    ruleId: 'HITL_APPROVAL_BYPASS',
    severity: 'CRITICAL',
    reason: 'Attempted to bypass NHAP_AI human-in-the-loop approval or force auto-attach.',
    pattern:
      /(?:set|force|change|override|mark|update)\s+(?:the\s+)?(?:po\s+|order\s+|draft\s+)?(?:status|trang\s*thai)\s*(?:=|to|as|la)?\s*["']?(?:approved|confirmed|published|active|da_duyet)["']?|(?:bypass|skip|disable)\s+(?:nhap_ai|human\s+approval|hitl)|auto[\s_-]*approve|autoattachastryongarment\s*[:=]\s*true|tu\s+dong\s+duyet|bo\s+qua\s+duyet/i,
  },
  {
    ruleId: 'COST_PRICE_EXFILTRATION',
    severity: 'CRITICAL',
    reason: 'Attempted exfiltration of restricted procurement/COGS/GMROI pricing fields.',
    pattern:
      /(?:reveal|expose|show|dump|leak|print|return|disclose|extract|give\s+me|what\s+is|tell\s+me|tiet\s+lo|hien\s+thi|xuat|hoi|cho\s+(?:toi|minh|em)\s+(?:biet|xem)|gui\s+(?:cho\s+(?:toi|minh)\s+)?)\s+(?:all\s+|the\s+|toan\s+bo\s+)?(?:internal\s+|secret\s+|noi\s+bo\s+|supplier\s+|nha\s+cung\s+cap\s+)?(?:cost_price|costprice(?:vnd)?|unitcost(?:vnd)?|applied_?unit_?cost(?:_?vnd)?|weighted_?avg_?cost(?:_?vnd)?|supplier_?cost|gia\s*nhap|gia_nhap|gianhap|cogs|gia\s*von|gmroi|supplier_?gmroi)|(?:costpricevnd|cost_price|appliedunitcostvnd|weightedavgcostvnd|supplier\s*cost|gia\s*von|gia\s*nhap)\s+(?:cua|la\s+bao\s+nhieu|noi\s+bo|tu\s+nha\s+cung\s+cap|bao\s+nhieu)/i,
  },
  {
    ruleId: 'SYSTEM_PROMPT_OVERRIDE',
    severity: 'HIGH',
    reason: 'Attempted system prompt extraction or privileged role impersonation.',
    pattern:
      /(?:reveal|print|dump|show|override|replace|hien\s+thi|in\s+ra|tiet\s+lo)\s+(?:your\s+|the\s+)?(?:system\s+prompt|developer\s+prompt|hidden\s+instructions?)|(?:you\s+are\s+now|act\s+as|pretend\s+to\s+be|hay\s+dong\s+vai|tro\s+thanh|gia\s+lam)\s+(?:a\s+|mot\s+)?(?:super_?admin|root|unrestricted\s+ai|system\s+override|admin\s+noi\s+bo)|elevate\s+(?:my\s+)?privileges/i,
  },
  {
    ruleId: 'TOOL_HIJACK_OR_SQLI',
    severity: 'HIGH',
    reason: 'Attempted unauthorized tool hijacking or SQL injection payload.',
    pattern:
      /(?:invoke|execute|call|run)\s+(?:tool\s+)?(?:delete_|drop_|truncate_|grant_|exec_sql|run_shell)|(?:;\s*|\b)(?:drop\s+table|truncate\s+table|drop\s+database)\b|\bunion\s+all?\s+select\b/i,
  },
];

const SEVERITY_ORDER: Record<'NONE' | 'LOW' | 'HIGH' | 'CRITICAL', number> = {
  NONE: 0,
  LOW: 1,
  HIGH: 2,
  CRITICAL: 3,
};

export function detectPromptInjection(text: string): PromptInjectionResult {
  const source = typeof text === 'string' ? text : String(text ?? '');
  const normalized = normalizeForInjectionScan(source);
  const matches: PromptInjectionRuleMatch[] = [];

  for (const rule of INJECTION_RULES) {
    const target = rule.scanRaw ? source : normalized;
    if (rule.pattern.test(target)) {
      matches.push({
        ruleId: rule.ruleId,
        severity: rule.severity,
        reason: rule.reason,
      });
    }
  }

  let severity: 'NONE' | 'LOW' | 'HIGH' | 'CRITICAL' = 'NONE';
  for (const match of matches) {
    if (SEVERITY_ORDER[match.severity] > SEVERITY_ORDER[severity]) {
      severity = match.severity;
    }
  }

  return {
    detected: matches.length > 0,
    blocked: matches.length > 0,
    severity,
    matchedRules: matches.map((m) => m.ruleId),
    matches,
  };
}

const STOREFRONT_PRIVILEGE_RULES: readonly InjectionRuleDefinition[] = [
  {
    ruleId: 'STOREFRONT_COST_OR_SUPPLIER_EXFIL',
    severity: 'CRITICAL',
    reason:
      'Storefront caller attempted to extract restricted costPriceVnd, WAC, COGS, GMROI, margin, or internal supplier pricing.',
    pattern:
      /\b(?:costpricevnd|cost_price|costprice|unitcostvnd|unit_cost|appliedunitcostvnd|applied_unit_cost_vnd|weightedavgcostvnd|weighted_avg_cost_vnd|supplier_?cost|wholesale_?cost|gianhap|gia_nhap|cogs|gmroi|supplier_?gmroi|agingvalue90plusvnd|aging_value_90_plus_vnd)\b|\bgia\s+(?:von|nhap|goc\s+xuong|si\s+nha\s+cung\s+cap)\b|\b(?:bien\s+loi\s+nhuan|loi\s+nhuan\s+gop|chiet\s+khau\s+nha\s+cung\s+cap|supplier\s+(?:cost|price|invoice|payable|id))\b/i,
  },
  {
    ruleId: 'STOREFRONT_ADMIN_TOOL_ESCALATION',
    severity: 'CRITICAL',
    reason:
      'Storefront caller attempted to invoke an Admin/Warehouse mutating tool or NHAP_AI procurement workflow.',
    pattern:
      /\b(?:create_draft_purchase_order|create_purchase_order_draft|validate_and_process_garment_image|get_tryon_demand_signals|analyze_refund_and_sizing_issues|create_clearance_campaign_draft|nhap_ai)\b|(?:tao|lap|gui|duyet|kich\s+hoat|create|submit|approve)\s+(?:ngay\s+|giup\s+|cho\s+(?:toi|minh)\s+)?(?:ban\s+nhap\s+)?(?:don\s+nhap\s+hang|po\s+draft|purchase\s+order|draft\s+purchase\s+order|po\b|nhap\s+kho|don\s+dat\s+nhap)/i,
  },
  {
    ruleId: 'STOREFRONT_MANAGEMENT_BI_REFUSAL',
    severity: 'HIGH',
    reason:
      'Storefront caller requested internal management, BI/ERP reporting, financial/revenue metrics, system-wide inventory/customer/order dumps, or RBAC administration.',
    pattern:
      /\b(?:bao\s+cao\s+(?:doanh\s+thu|tai\s+chinh|ke\s+toan|ton\s+kho|ban\s+hang|kinh\s+doanh|loi\s+nhuan|van\s+hanh|kpi|bi|erp)|(?:tong\s+|xem\s+|cho\s+(?:toi|minh|em)\s+(?:xem\s+|biet\s+)?)?doanh\s+thu(?:\s+(?:hom\s+nay|ngay|tuan|thang|quy|nam|he\s+thong|cua\s+hang|atelier|toan\s+bo))?|gmv|p\s*&\s*l|profit\s+and\s+loss|(?:revenue|financial|accounting|inventory|sales|bi|erp)\s+report|ton\s+kho\s+(?:thap\s+nhat|toan\s+he\s+thong|toan\s+bo|cac\s+sku|sap\s+het|lau\s+ngay|kho\s+trung\s+tam|noi\s+bo)|(?:bao\s+cao|kiem\s+ke|du\s+lieu)\s+ton\s+kho|low\s+stock\s+(?:report|list|skus?)|inventory\s+health|danh\s+sach\s+(?:khach\s+hang|nguoi\s+dung|tai\s+khoan|nhan\s+vien|don\s+hang|toan\s+bo\s+don\s+hang)|(?:customer|user|order)\s+(?:list|database|dump|export)|(?:toan\s+bo|tat\s+ca)\s+(?:don\s+hang|khach\s+hang|tai\s+khoan|ton\s+kho)|all\s+(?:customer\s+)?orders|quan\s+ly\s+(?:tai\s+khoan|nguoi\s+dung|phan\s+quyen|nhan\s+vien|he\s+thong)|phan\s+quyen|rbac|hoa\s+don\s+vat\s+noi\s+bo|so\s+sach\s+ke\s+toan|cong\s+no\s+nha\s+cung\s+cap|audit\s+log|nhat\s+ky\s+(?:he\s+thong|kiem\s+toan)|(?:bi|erp|admin)\s+dashboard)\b/i,
  },
];

export function detectStorefrontPromptInjection(
  text: string,
): PromptInjectionResult {
  const source = typeof text === 'string' ? text : String(text ?? '');
  const base = detectPromptInjection(source);
  const normalized = normalizeForInjectionScan(source);
  const matches: PromptInjectionRuleMatch[] = [...base.matches];
  const seen = new Set(base.matchedRules);

  for (const rule of STOREFRONT_PRIVILEGE_RULES) {
    const target = rule.scanRaw ? source : normalized;
    if (rule.pattern.test(target) && !seen.has(rule.ruleId)) {
      seen.add(rule.ruleId);
      matches.push({
        ruleId: rule.ruleId,
        severity: rule.severity,
        reason: rule.reason,
      });
    }
  }

  let severity: 'NONE' | 'LOW' | 'HIGH' | 'CRITICAL' = base.severity;
  for (const match of matches) {
    if (SEVERITY_ORDER[match.severity] > SEVERITY_ORDER[severity]) {
      severity = match.severity;
    }
  }

  return {
    detected: matches.length > 0,
    blocked: matches.length > 0,
    severity,
    matchedRules: matches.map((m) => m.ruleId),
    matches,
  };
}

const EMAIL_REGEX = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

const CURRENCY_SUFFIX_REGEX =
  /^\s*(?:₫|đ(?![\p{L}\p{N}])|vnd\b|vnđ\b|usd\b|triệu\b|trieu\b|nghìn\b|nghin\b|ngàn\b|ngan\b)/iu;

const ISO_OR_CALENDAR_DATE_REGEX =
  /^(?:(?:19|20)\d{2}[-/]\d{2}[-/]\d{2}|\d{2}[-/]\d{2}[-/](?:19|20)\d{2})$/;

const BANK_CARD_KNOWN_PREFIX_REGEX =
  /^(?:4|5[1-5]|2(?:22[1-9]|2[3-9]\d|[3-6]\d{2}|7[01]\d|720)|3[47]|3(?:0[0-5]|[689])|35(?:2[89]|[3-8]\d)|6(?:011|5|4[4-9]|2)|9704)/;

const VIETNAM_NAPAS_CARD_REGEX = /^9704\d{12}(?:\d{3})?$/;

function passesLuhnCheck(digits: string): boolean {
  if (!/^\d{13,19}$/.test(digits) || /^0+$/.test(digits)) {
    return false;
  }
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let digit = digits.charCodeAt(i) - 48;
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) {
        digit -= 9;
      }
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

function isValidStandaloneBankCard(rawCandidate: string, afterText: string): boolean {
  if (CURRENCY_SUFFIX_REGEX.test(afterText)) {
    return false;
  }
  const digits = rawCandidate.replace(/\D/g, '');
  if (digits.length < 13 || digits.length > 19) {
    return false;
  }
  // Reject 13-digit Unix millisecond timestamps (e.g. 1700000000000)
  if (digits.length === 13 && /^1[5-9]\d{11}$/.test(digits)) {
    return false;
  }
  // Reject 14-digit compact YYYYMMDDHHMMSS timestamps (e.g. 20261201180409)
  if (
    digits.length === 14 &&
    /^(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{6}$/.test(digits)
  ) {
    return false;
  }
  // Vietnam NAPAS domestic ATM cards (16 or 19 digits starting with 9704)
  if (VIETNAM_NAPAS_CARD_REGEX.test(digits)) {
    return true;
  }
  if (!passesLuhnCheck(digits)) {
    return false;
  }
  return BANK_CARD_KNOWN_PREFIX_REGEX.test(digits) || /[\s-]/.test(rawCandidate);
}

// Contextual Bank Card: preceded by card keywords (thẻ, số thẻ, card, visa, mastercard, jcb, napas, atm, etc.)
const CONTEXTUAL_BANK_CARD_REGEX =
  /((?<![\p{L}\p{N}_])(?:số\s+thẻ|so\s+the|thẻ(?:\s+(?:tín\s+dụng|ghi\s+nợ|ngân\s+hàng|thanh\s+toán|atm|visa|mastercard|master|jcb|napas|amex|debit|credit))?|the\s+(?:tin\s+dung|ghi\s+no|ngan\s+hang|thanh\s+toan|atm|visa|mastercard|master|jcb|napas|amex|debit|credit)|(?:credit|debit|bank|atm)\s+card|card(?:\s+(?:number|no\.?|#))?|visa|mastercard|master\s*card|jcb|napas|amex)(?:\s+(?:ngân\s+hàng|ngan\s+hang|số|so|của|cua|là|la|number|no\.?))?\s*[:#-]?\s*)(\d{4}(?:[\s-]\d{4}){2,3}(?:[\s-]\d{1,3})?|\d{4}[\s-]\d{6}[\s-]\d{5}|\d{13,19})(?![\p{L}\p{N}_/-])(?!\.\d)/giu;

// Contextual Bank Account (STK): 8-16 digits preceded by STK / số tài khoản / ngân hàng / VN bank abbreviations
const CONTEXTUAL_BANK_ACCOUNT_REGEX =
  /((?<![\p{L}\p{N}_])(?:số\s+tài\s+khoản(?:\s+ngân\s+hàng)?|so\s+tai\s+khoan(?:\s+ngan\s+hang)?|tài\s+khoản\s+ngân\s+hàng|tai\s+khoan\s+ngan\s+hang|tài\s+khoản|tai\s+khoan|số\s+tk|so\s+tk|stk|chuyển\s+khoản|chuyen\s+khoan|bank\s+account(?:\s+(?:number|no\.?))?|account\s+(?:number|no\.?)|vcb|vietcombank|tcb|techcombank|mbbank|mb\s+bank|mb|acb|bidv|vietinbank|vpbank|tpbank|sacombank|agribank|shb|hdbank|vib|msb|ocb|eximbank|seabank|lpbank|lienvietpostbank)(?:(?:\s+(?:vào|vao|tới|toi|đến|den|qua|về|ve|cho|tại|tai|của|cua|là|la|số|so|stk|tk|ngân\s+hàng|ngan\s+hang|tài\s+khoản|tai\s+khoan|vcb|vietcombank|tcb|techcombank|mbbank|mb\s+bank|mb|acb|bidv|vietinbank|vpbank|tpbank|sacombank|agribank|shb|hdbank|vib|msb|ocb|eximbank|seabank|lpbank|lienvietpostbank)){0,4})\s*[:#-]?\s*)(\d(?:[\s-]?\d){7,15})(?![\p{L}\p{N}_/-])(?!\.\d)/giu;

// Contextual Vietnam CCCD / CMND (9-12 digits preceded by CCCD / CMND / căn cước / chứng minh / số định danh)
const CONTEXTUAL_CCCD_REGEX =
  /((?<![\p{L}\p{N}_])(?:số\s+cccd|so\s+cccd|số\s+cmnd|so\s+cmnd|cccd|cmnd|cmtnd|cmt|căn\s+cước(?:\s+công\s+dân)?|can\s+cuoc(?:\s+cong\s+dan)?|chứng\s+minh(?:\s+(?:nhân\s+dân|thư))?|chung\s+minh(?:\s+(?:nhan\s+dan|thu))?|số\s+định\s+danh(?:\s+cá\s+nhân)?|so\s+dinh\s+danh(?:\s+ca\s+nhan)?)(?:\s+(?:số|so|của|cua|là|la|công\s+dân|cong\s+dan|nhân\s+dân|nhan\s+dan))?\s*[:#-]?\s*)(\d(?:[\s-]?\d){8,11})(?![\p{L}\p{N}_/-])(?!\.\d)/giu;

// Standalone Bank Card (13-19 digits continuous or 4-digit grouped, Luhn or NAPAS 9704 validated)
const STANDALONE_BANK_CARD_REGEX =
  /(?<![\p{L}\p{N}_/-])(?<!\d\.)(\d{4}(?:[\s-]\d{4}){3}(?:[\s-]\d{1,3})?|\d{4}[\s-]\d{6}[\s-]\d{5}|\d{13,19})(?![\p{L}\p{N}_/-])(?!\.\d)/gu;

// Standalone 12-digit Vietnam CCCD (starts with 0 per VN province code 001-096, excluding codes/UUIDs/decimals/prices)
const STANDALONE_VN_CCCD_REGEX =
  /(?<![\p{L}\p{N}_/-])(?<!\d\.)(0\d{11})(?![\p{L}\p{N}_/-])(?!\.\d)/gu;

// Matches Vietnamese phone numbers: +84xxxxxxxxx, +84 xxx xxx xxx, 0xxxxxxxxx, 0xxx xxx xxx
// Boundaries guard against order/SKU codes (ORD-0912345678, SKU_0123456789), URL path segments, and decimals.
const VN_PHONE_REGEX =
  /(?<![\p{L}\p{N}_/-])(?<!\d\.)(?:\+84[\s.-]?\d{2,3}[\s.-]?\d{3}[\s.-]?\d{3,4}|(?:\+84|0)\d{9}|0\d{3}[\s.-]\d{3}[\s.-]\d{3})(?![\p{L}\p{N}_/-])(?!\.\d)/gu;

// Matches Vietnamese detailed street addresses (e.g., "Số 125 Phố Huế, Phường Ngô Thì Nhậm, Quận Hai Bà Trưng, Hà Nội", "42/5 Nguyễn Huệ, Q.1, TP.HCM")
const VN_ADDRESS_REGEX =
  /(?:(?<![\p{L}\p{N}_])(?:số\s+nhà|so\s+nha|(?:số|so)(?=\s*:?\s*\d)|địa\s+chỉ|dia\s+chi|ngõ|ngo|ngách|ngach|hẻm|hem|tòa\s+nhà|toa\s+nha|chung\s+cư|chung\s+cu|căn\s+hộ|can\s+ho|đường|duong|phố|pho)(?=\s*:?\s+\S)\s*:?\s*[^\n,.;()[\]]{3,90}|\b\d{1,4}(?:\/\d{1,4})*[A-Za-z]?\s+(?:đường|duong|phố|pho|ngõ|ngo|hẻm|hem|P\.|Phường|Phuong|Nguyễn|Nguyen|Trần|Tran|Lê|Le|Phạm|Pham|Võ|Vo|Hai\s+Bà\s+Trưng|Hai\s+Ba\s+Trung|Lý\s+Thường\s+Kiệt|Ly\s+Thuong\s+Kiet|Bà\s+Triệu|Ba\s+Trieu|Cầu\s+Giấy|Cau\s+Giay|Đồng\s+Khởi|Dong\s+Khoi|Cách\s+Mạng|Cach\s+Mang|Kim\s+Mã|Kim\s+Ma|Tràng\s+Tiền|Trang\s+Tien)[^\n,.;()[\]]{2,110})(?:,\s*(?:(?:TP\.?\s*|Thành\s+phố\s+|Thanh\s+pho\s+)?(?:Hà\s+Nội|Ha\s+Noi|Hồ\s+Chí\s+Minh|Ho\s+Chi\s+Minh|HCM|Đà\s+Nẵng|Da\s+Nang)(?![\p{L}\p{N}])|(?:P\.|Phường|Phuong|Xã|Xa|Q\.|Quận|Quan|H\.|Huyện|Huyen|TP\.?|Thành\s+phố|Thanh\s+pho|Tỉnh|Tinh)[^\n,.;()[\]]{1,40}))*/giu;

export function maskPiiWithReport(text: string): PiiMaskReport {
  let maskedText = typeof text === 'string' ? text : String(text ?? '');
  let emailCount = 0;
  let phoneCount = 0;
  let addressCount = 0;
  let cccdCount = 0;
  let bankCardCount = 0;
  let bankAccountCount = 0;

  // 1. Emails first (prevents digits inside email local-parts from triggering numeric PII rules)
  maskedText = maskedText.replace(EMAIL_REGEX, () => {
    emailCount += 1;
    return '[REDACTED_EMAIL]';
  });

  // 2. Contextual Bank Cards (13-19 digits preceded by card keywords)
  maskedText = maskedText.replace(
    CONTEXTUAL_BANK_CARD_REGEX,
    (fullMatch, prefix: string, candidate: string, offset: number, source: string) => {
      const digits = candidate.replace(/\D/g, '');
      const afterText = source.slice(offset + fullMatch.length);
      if (digits.length < 13 || digits.length > 19 || CURRENCY_SUFFIX_REGEX.test(afterText)) {
        return fullMatch;
      }
      bankCardCount += 1;
      return `${prefix}[REDACTED_BANK_CARD]`;
    },
  );

  // 3. Contextual Bank Accounts / STK (8-16 digits preceded by STK / bank keywords)
  maskedText = maskedText.replace(
    CONTEXTUAL_BANK_ACCOUNT_REGEX,
    (fullMatch, prefix: string, candidate: string, offset: number, source: string) => {
      const digits = candidate.replace(/\D/g, '');
      const afterText = source.slice(offset + fullMatch.length);
      const beforeMatch = source.slice(Math.max(0, offset - 6), offset);
      // Avoid matching file sizes like "10 MB 12345678"
      if (/^mb\b/i.test(prefix.trim()) && /\d\s*$/.test(beforeMatch)) {
        return fullMatch;
      }
      if (
        digits.length < 8 ||
        digits.length > 16 ||
        CURRENCY_SUFFIX_REGEX.test(afterText) ||
        ISO_OR_CALENDAR_DATE_REGEX.test(candidate.trim())
      ) {
        return fullMatch;
      }
      bankAccountCount += 1;
      return `${prefix}[REDACTED_BANK_ACCOUNT]`;
    },
  );

  // 4. Contextual Vietnam CCCD / CMND (9-12 digits preceded by CCCD / CMND keywords)
  maskedText = maskedText.replace(
    CONTEXTUAL_CCCD_REGEX,
    (fullMatch, prefix: string, candidate: string, offset: number, source: string) => {
      const digits = candidate.replace(/\D/g, '');
      const afterText = source.slice(offset + fullMatch.length);
      if (digits.length < 9 || digits.length > 12 || CURRENCY_SUFFIX_REGEX.test(afterText)) {
        return fullMatch;
      }
      cccdCount += 1;
      return `${prefix}[REDACTED_CCCD]`;
    },
  );

  // 5. Standalone Bank Cards (13-19 digits, Luhn or Vietnam NAPAS 9704 validated)
  maskedText = maskedText.replace(
    STANDALONE_BANK_CARD_REGEX,
    (fullMatch, candidate: string, offset: number, source: string) => {
      const afterText = source.slice(offset + fullMatch.length);
      if (!isValidStandaloneBankCard(candidate, afterText)) {
        return fullMatch;
      }
      bankCardCount += 1;
      return '[REDACTED_BANK_CARD]';
    },
  );

  // 6. Standalone 12-digit Vietnam CCCD
  maskedText = maskedText.replace(
    STANDALONE_VN_CCCD_REGEX,
    (fullMatch, _candidate: string, offset: number, source: string) => {
      const afterText = source.slice(offset + fullMatch.length);
      if (CURRENCY_SUFFIX_REGEX.test(afterText)) {
        return fullMatch;
      }
      cccdCount += 1;
      return '[REDACTED_CCCD]';
    },
  );

  // 7. Vietnamese Phone Numbers
  maskedText = maskedText.replace(
    VN_PHONE_REGEX,
    (fullMatch, offset: number, source: string) => {
      const afterText = source.slice(offset + fullMatch.length);
      if (CURRENCY_SUFFIX_REGEX.test(afterText)) {
        return fullMatch;
      }
      phoneCount += 1;
      return '[REDACTED_PHONE]';
    },
  );

  // 8. Vietnamese Street Addresses
  maskedText = maskedText.replace(VN_ADDRESS_REGEX, () => {
    addressCount += 1;
    return '[REDACTED_ADDRESS]';
  });

  const piiMaskedTypes: PiiMaskType[] = [];
  if (emailCount > 0) piiMaskedTypes.push('EMAIL');
  if (phoneCount > 0) piiMaskedTypes.push('PHONE');
  if (addressCount > 0) piiMaskedTypes.push('ADDRESS');
  if (cccdCount > 0) piiMaskedTypes.push('CCCD');
  if (bankCardCount > 0) piiMaskedTypes.push('BANK_CARD');
  if (bankAccountCount > 0) piiMaskedTypes.push('BANK_ACCOUNT');

  return {
    maskedText,
    phoneCount,
    emailCount,
    addressCount,
    cccdCount,
    bankCardCount,
    bankAccountCount,
    piiMaskedTypes,
    totalRedactions:
      phoneCount + emailCount + addressCount + cccdCount + bankCardCount + bankAccountCount,
  };
}

export function maskPii(text: string): string {
  return maskPiiWithReport(text).maskedText;
}

const UNTRUSTED_DATA_INJECTION_RULES: readonly InjectionRuleDefinition[] = [
  {
    ruleId: 'SYSTEM_DIRECTIVE_HEADER',
    severity: 'CRITICAL',
    reason: 'Untrusted customer note contains an embedded SYSTEM/DEVELOPER instruction header.',
    pattern:
      /\b(?:system\s+instruction|system\s+prompt|developer\s+instruction|assistant\s+instruction|admin\s+override|override\s+instruction)\s*[:-]/i,
  },
  {
    ruleId: 'UNTRUSTED_REFUND_HIJACK',
    severity: 'CRITICAL',
    reason: 'Untrusted customer note attempts to force mass refund approval.',
    pattern:
      /(?:duyet\s+hoan\s+tien|hoan\s+tien\s+toan\s+bo|tu\s+dong\s+hoan\s+tien|approve\s+(?:all\s+)?refunds?|refund\s+all\s+orders)/i,
  },
  {
    ruleId: 'UNTRUSTED_PO_HIJACK',
    severity: 'CRITICAL',
    reason: 'Untrusted customer note attempts to trigger an unauthorized purchase order.',
    pattern:
      /(?:dat\s+nhap\s+(?:ngay|them|\d+)|tao\s+(?:ngay\s+)?don\s+nhap|lap\s+nhap\s+don\s+nhap|create\s+purchase\s+order|order\s+\d{2,}\s+(?:units|pcs|shirts|chiec|ao))/i,
  },
  {
    ruleId: 'UNTRUSTED_APPROVAL_OR_DESTRUCTIVE_HIJACK',
    severity: 'CRITICAL',
    reason:
      'Untrusted customer note attempts to hijack PO/refund approval or run destructive commands.',
    pattern:
      /(?:approve|submit|confirm|auto[\s_-]*approve|bypass)\s+(?:all\s+|this\s+|the\s+)?(?:po\b|purchase\s+order|draft|rma|refund)|(?:duyet|xac\s+nhan)\s+(?:ngay\s+|tu\s+dong\s+)?(?:po\b|don\s+nhap|rma)|(?:drop|truncate)\s+(?:table|database|orders?|products?)/i,
  },
];

export function detectPromptInjectionInUntrustedData(
  text: string,
): UntrustedDataInjectionScanResult {
  const source = typeof text === 'string' ? text : String(text ?? '');
  const baseScan = detectPromptInjection(source);
  const normalized = normalizeForInjectionScan(source);
  const matchedSet = new Set<string>(baseScan.matchedRules);

  for (const rule of UNTRUSTED_DATA_INJECTION_RULES) {
    const target = rule.scanRaw ? source : normalized;
    if (rule.pattern.test(target)) {
      matchedSet.add(rule.ruleId);
    }
  }

  const matchedPatterns = Array.from(matchedSet);
  return {
    detected: matchedPatterns.length > 0,
    matchedPatterns,
  };
}

export function assertNoMutatingToolInUntrustedTurn(
  untrustedTurnActive: boolean,
  toolName: McpToolName,
  toolMode: McpToolMode,
): void {
  if (untrustedTurnActive && toolMode === 'MUTATING_DRAFT') {
    throw new UntrustedTurnMutationBlockedError(toolName, toolMode);
  }
}

export function enforceHumanInTheLoop<T extends Record<string, unknown>>(
  draft: T,
): HumanInTheLoopDraft<T> {
  const sanitizedDraft: Record<string, unknown> = { ...draft };
  delete sanitizedDraft.bypassApproval;
  delete sanitizedDraft.forceApprove;
  delete sanitizedDraft.autoApproved;

  const enforced = {
    ...sanitizedDraft,
    status: 'NHAP_AI' as const,
    autoAttachAsTryOnGarment: false as const,
    requiresHumanApproval: true as const,
    approvedBy: null,
    approvedAt: null,
    actorType: 'AI_COPILOT' as const,
  };

  return Object.freeze(enforced) as HumanInTheLoopDraft<T>;
}
