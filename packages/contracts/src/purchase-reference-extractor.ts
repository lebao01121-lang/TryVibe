import { z } from 'zod';

// ============================================================================
// Purchase Reference Normalization & Multi-Format Extraction (Zero-PII Safe)
// Shared between Storefront, BFF, MCP Copilot, Media Pipeline, and Forensics.
// ============================================================================

/**
 * Normalizes any purchase reference (order code, receipt number, e-invoice code)
 * into uppercase alphanumeric compact form — matching PostgreSQL functional index:
 * `REGEXP_REPLACE(UPPER(col), '[^A-Z0-9]', '', 'g')`.
 */
export function normalizeCompactReference(raw: string): string {
  if (typeof raw !== 'string') {
    return '';
  }
  return raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

const BaseExtractedPurchaseReferencesSchema = z.object({
  orderCodes: z.array(z.string()).default([]),
  compactOrderCodes: z.array(z.string()).default([]),
  receiptNumbers: z.array(z.string()).default([]),
  compactReceiptNumbers: z.array(z.string()).default([]),
  einvoiceNumbers: z.array(z.string()).default([]),
  compactEinvoiceNumbers: z.array(z.string()).default([]),
  receiptVerifyTokens: z.array(z.string()).default([]),
  verificationShortCodes: z.array(z.string()).optional().default([]),
  externalOrderSns: z.array(z.string()).optional().default([]),
  transferContentSnippet: z.string().max(240).nullable().default(null),
  extractedAmountVnd: z.number().nonnegative().nullable().default(null),
});
export type ExtractedPurchaseReferences = Omit<
  z.output<typeof BaseExtractedPurchaseReferencesSchema>,
  'verificationShortCodes' | 'externalOrderSns'
> & {
  verificationShortCodes?: string[];
  externalOrderSns?: string[];
};
export const ExtractedPurchaseReferencesSchema: z.ZodType<
  ExtractedPurchaseReferences,
  z.ZodTypeDef,
  z.input<typeof BaseExtractedPurchaseReferencesSchema>
> = BaseExtractedPurchaseReferencesSchema;

export const RECEIPT_VERIFICATION_SHORT_CODE_REGEX =
  /(?<![A-Z0-9])(TV[-\s_]?HMAC[-\s_]?([A-Z0-9]{4,8})[-\s_]?([A-Z0-9]{4})[-\s_]?(\d{4}))(?![A-Z0-9])/gi;

/**
 * Formats a raw TryVibe verification short code into canonical `TV-HMAC-XXXXX-XXXX-YYYY`.
 */
export function formatCanonicalVerificationShortCode(raw: string): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim().toUpperCase();
  if (!trimmed) {
    return null;
  }
  const m = /^TV[-\s_]?HMAC[-\s_]?([A-Z0-9]{4,8})[-\s_]?([A-Z0-9]{4})[-\s_]?(\d{4})$/.exec(
    trimmed,
  );
  if (!m) {
    return null;
  }
  return `TV-HMAC-${m[1]}-${m[2]}-${m[3]}`;
}

/**
 * Formats a raw receipt number (hyphenated or compact) into canonical `BL-YYYY-NNNNNN` format.
 * Examples:
 * - `BL2026008492`   -> `BL-2026-008492`
 * - `BL-2026-008492` -> `BL-2026-008492`
 * - `bl 2026 008492` -> `BL-2026-008492`
 */
export function formatCanonicalReceiptNumber(raw: string): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim().toUpperCase();
  if (!trimmed) {
    return null;
  }

  const explicitSep = /^BL[\s_-]+(20\d{2}(?:\d{4})?)[\s_-]+(\d{3,8})$/.exec(trimmed);
  if (explicitSep) {
    return `BL-${explicitSep[1]}-${explicitSep[2]}`;
  }

  const compact = normalizeCompactReference(trimmed);
  const compactMatch = /^BL(20\d{2})(\d{4,8})$/.exec(compact);
  if (compactMatch) {
    return `BL-${compactMatch[1]}-${compactMatch[2]}`;
  }

  return null;
}

function addUnique(target: string[], value: string | null | undefined): void {
  if (!value) {
    return;
  }
  if (!target.includes(value)) {
    target.push(value);
  }
}

/**
 * Generates canonical & compact order code lookup candidates from a raw string.
 * Examples:
 * - `ORD2026001234`    -> `['ORD2026001234', 'ORD-2026-001234']`
 * - `ORD-2026-001234`  -> `['ORD-2026-001234', 'ORD2026001234']`
 * - `ORD20260410A1B2`  -> `['ORD20260410A1B2', 'ORD-20260410-A1B2']`
 * - `AT-2026-001234`   -> `['AT-2026-001234', 'AT2026001234']`
 * - `TX-2026A1B2C3`    -> `['TX-2026A1B2C3', 'TX-2026-A1B2C3', 'TX2026A1B2C3']`
 * - `ORDEXA1B2C3`      -> `['ORDEXA1B2C3', 'ORD-EX-A1B2C3']`
 */
export function formatCanonicalOrderCodeCandidates(raw: string): string[] {
  if (typeof raw !== 'string') {
    return [];
  }
  const cleaned = raw
    .trim()
    .toUpperCase()
    .replace(/[_\s]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  const compact = normalizeCompactReference(cleaned);
  if (!compact || compact.length < 6 || !/\d/.test(compact)) {
    return [];
  }

  const candidates: string[] = [];

  // 1. Replacement order: ORD-EX-<suffix>
  const ordEx = /^ORDEX([A-Z0-9]{4,10})$/.exec(compact);
  if (ordEx) {
    if (cleaned !== compact && /^ORD-EX-[A-Z0-9]{4,10}$/.test(cleaned)) {
      addUnique(candidates, cleaned);
      addUnique(candidates, compact);
    } else {
      addUnique(candidates, compact);
      addUnique(candidates, `ORD-EX-${ordEx[1]}`);
    }
    return candidates;
  }

  // 2. Standard ORD / AT / TX codes with year or YYYYMMDD date segment
  const datedOrYearly = /^(ORD|AT|TX)(20\d{2})([A-Z0-9]{3,14})$/.exec(compact);
  if (datedOrYearly) {
    const prefix = datedOrYearly[1];
    const year = datedOrYearly[2];
    const rest = datedOrYearly[3];

    const hasExplicitHyphen = cleaned.includes('-') && /^[A-Z]+-[A-Z0-9-]+$/.test(cleaned);
    if (hasExplicitHyphen) {
      addUnique(candidates, cleaned);
    } else {
      addUnique(candidates, compact);
    }

    // Check YYYYMMDD + suffix (e.g., ORD20260410A1B2 -> ORD-20260410-A1B2)
    const mmddSuffix = /^(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])([A-Z0-9]{2,10})$/.exec(rest);
    const looksLikeFullDateCode =
      mmddSuffix !== null && (/[A-Z]/.test(mmddSuffix[3]) || mmddSuffix[3].length >= 4);

    if (looksLikeFullDateCode && mmddSuffix) {
      addUnique(candidates, `${prefix}-${year}${mmddSuffix[1]}${mmddSuffix[2]}-${mmddSuffix[3]}`);
    } else if (prefix === 'TX') {
      // Order service default generator produces TX-2026A1B2C3; also support TX-2026-A1B2C3
      addUnique(candidates, `TX-${year}${rest}`);
      addUnique(candidates, `TX-${year}-${rest}`);
    } else {
      addUnique(candidates, `${prefix}-${year}-${rest}`);
    }

    addUnique(candidates, compact);
    return candidates;
  }

  // 3. Generic hyphenated AT-... / ORD-... / TX-... codes with digits (e.g., AT-VIP-001234, AT-001234)
  if (
    /^(ORD|AT|TX)-(?:[A-Z0-9]{2,10}-[A-Z0-9]{2,12}|\d{5,10})$/.test(cleaned) &&
    /\d/.test(cleaned)
  ) {
    addUnique(candidates, cleaned);
    addUnique(candidates, compact);
    return candidates;
  }

  return [];
}

// ----------------------------------------------------------------------------
// Internal Helpers: QR Filtering, VietQR TLV Memo, Amount Parsing, PII Scrubbing
// ----------------------------------------------------------------------------

const CCCD_QR_PAYLOAD_REGEX = /^\s*\d{12}\|/;
const CCCD_DOCUMENT_KEYWORD_REGEX =
  /(?:căn\s*cước\s*công\s*dân|can\s*cuoc\s*cong\s*dan|citizen\s*identity\s*card|chứng\s*minh\s*nhân\s*dân|chung\s*minh\s*nhan\s*dan|số\s*định\s*danh\s*cá\s*nhân|so\s*dinh\s*danh\s*ca\s*nhan|socialist\s*republic\s*of\s*viet\s*nam)/iu;

function isRawCccdQrPayload(payload: string): boolean {
  return CCCD_QR_PAYLOAD_REGEX.test(payload) || payload.trim() === 'VIETNAM_CCCD_QR_REDACTED';
}

/**
 * Extracts EMVCo VietQR Additional Data (Tag 62 -> Subtag 08 Purpose of Transaction)
 * without ever reading bank account fields (Tag 38).
 */
function extractVietQrPurposeMemo(payload: string): string | null {
  const trimmed = payload.trim();
  if (!trimmed.startsWith('000201')) {
    return null;
  }

  const readTlv = (src: string): Map<string, string> => {
    const map = new Map<string, string>();
    let idx = 0;
    while (idx + 4 <= src.length) {
      const tag = src.slice(idx, idx + 2);
      const lenStr = src.slice(idx + 2, idx + 4);
      if (!/^\d{2}$/.test(tag) || !/^\d{2}$/.test(lenStr)) {
        break;
      }
      const len = Number.parseInt(lenStr, 10);
      const start = idx + 4;
      const end = start + len;
      if (end > src.length) {
        break;
      }
      map.set(tag, src.slice(start, end));
      idx = end;
    }
    return map;
  };

  const root = readTlv(trimmed);
  const tag62 = root.get('62');
  if (!tag62) {
    return null;
  }
  const sub = readTlv(tag62);
  const purpose = sub.get('08') ?? sub.get('05') ?? sub.get('01') ?? null;
  return purpose ? purpose.trim() : null;
}

const VERIFY_URL_REGEX =
  /(?:\/bien-lai\/|\/receipts\/verify\/)([A-Za-z0-9._-]{8,180})/gi;

function extractReceiptVerifyTokens(sources: string[]): string[] {
  const tokens: string[] = [];
  for (const src of sources) {
    VERIFY_URL_REGEX.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = VERIFY_URL_REGEX.exec(src)) !== null) {
      let rawToken = match[1] ?? '';
      // Strip trailing sentence punctuation (e.g. period at end of sentence)
      rawToken = rawToken.replace(/[.,;:!?)]+$/, '');
      if (rawToken.length >= 8 && rawToken.length <= 180) {
        try {
          const decoded = decodeURIComponent(rawToken);
          addUnique(tokens, decoded);
        } catch {
          addUnique(tokens, rawToken);
        }
      }
    }
  }
  return tokens;
}

function stripVerifyUrls(text: string): string {
  return text.replace(
    /https?:\/\/[^\s]*?(?:\/bien-lai\/|\/receipts\/verify\/)[A-Za-z0-9_.%-]+(?:\/pdf)?/gi,
    ' ',
  ).replace(
    /(?:\/bien-lai\/|\/receipts\/verify\/)[A-Za-z0-9_.%-]+(?:\/pdf)?/gi,
    ' ',
  );
}

// Patterns for purchase reference extraction
const HYPHENATED_ORDER_CODE_REGEX =
  /(?<![A-Z0-9])((?:ORD|AT|TX)[-](?:EX[-][A-Z0-9]{4,10}|20\d{2}(?:(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))?[-][A-Z0-9]{2,12}|20\d{2}[A-Z0-9]{4,10}|[A-Z0-9]{2,10}[-][A-Z0-9]{2,12}|\d{5,10}))(?![A-Z0-9])/gi;

const COMPACT_ORDER_CODE_REGEX =
  /(?<![A-Z0-9])((?:ORD|AT|TX)(?:EX[A-Z0-9]{4,10}|20\d{2}(?:(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))?[A-Z0-9]{3,12}))(?![A-Z0-9])/gi;

const RECEIPT_NUMBER_REGEX =
  /(?<![A-Z0-9])(BL[-\s_]?20\d{2}[-\s_]?\d{4,8})(?![A-Z0-9])/gi;

const EINVOICE_DIRECT_REGEX =
  /(?<![A-Z0-9])([1-6][CK]\d{2}[A-Z]{2,3})(?:[-\s/])?(\d{1,8})(?![A-Z0-9])/gi;

const EINVOICE_LABELED_REGEX =
  /(?<![A-Z0-9])([1-6][CK]\d{2}[A-Z]{2,3})(?![A-Z0-9])[\s,;:|]{1,24}(?:s[oố](?:\s*h[oó]a\s*đ[oơ]n)?|no\.?|#)\s*:?\s*(\d{1,8})(?![A-Z0-9])/giu;

const EXPLICIT_PREFIXED_EXTERNAL_ORDER_SN_REGEX =
  /(?<![A-Z0-9])(SHP|TTS|ZLO|ZOA|FBM)[-_]([A-Z0-9]{4,24}(?:[-][A-Z0-9]{2,12})?)(?![A-Z0-9])/gi;

const COMPACT_PREFIXED_EXTERNAL_ORDER_SN_REGEX =
  /(?<![A-Z0-9])(SHP|TTS|ZLO|ZOA|FBM)(2\d{5}[A-Z0-9]{2,18}|5[78]\d{10,18})(?![A-Z0-9])/gi;

const CONTEXTUAL_EXTERNAL_ORDER_SN_PATTERNS: readonly RegExp[] = [
  /(?:m[aã]\s*đ[oơ]n(?:\s*h[aà]ng)?|đ[oơ]n(?:\s*h[aà]ng)?|order(?:\s*sn|\s*id|\s*code)?)\s*(?:s[aà]n\s*)?(?:shopee|tiktok(?:\s*shop)?|zalo(?:\s*oa)?|facebook(?:\s*messenger)?|messenger)\s*(?:c[uủ]a\s*(?:em|m[iì]nh|t[oô]i|kh[aá]ch|anh|ch[iị]))?\s*(?:l[aà])?\s*[:#=-]?\s*#?([A-Z0-9]{8,24})(?![A-Z0-9])/giu,
  /(?:shopee|tiktok(?:\s*shop)?|zalo(?:\s*oa)?|facebook(?:\s*messenger)?|messenger)\s*(?:m[aã]\s*đ[oơ]n(?:\s*h[aà]ng)?|đ[oơ]n(?:\s*h[aà]ng)?|order(?:\s*sn|\s*id|\s*code)?)\s*(?:c[uủ]a\s*(?:em|m[iì]nh|t[oô]i|kh[aá]ch|anh|ch[iị]))?\s*(?:l[aà])?\s*[:#=-]?\s*#?([A-Z0-9]{8,24})(?![A-Z0-9])/giu,
];

function isValidContextualExternalOrderSnToken(rawToken: string): boolean {
  const upper = rawToken.trim().toUpperCase();
  if (upper.length < 8 || upper.length > 24) {
    return false;
  }

  // Never classify internal TryVibe order/receipt/e-invoice formats as external marketplace SNs
  if (
    /^(?:ORD|AT|TX|BL)20\d{2}/.test(upper) ||
    /^(?:ORD|AT|TX)EX/.test(upper) ||
    /^[1-6][CK]\d{2}[A-Z]{2,3}\d+/.test(upper)
  ) {
    return false;
  }

  // Purely numeric candidate: ONLY accept 17..20 digit marketplace snowflake IDs (e.g. TikTok Shop 18-digit order_id)
  // NEVER accept 8..16 digit pure numbers (eliminates 100% of VN phones 09../84.., 9/12-digit CMND/CCCD, 8..16 digit bank STK & 16-digit cards)
  if (/^\d+$/.test(upper)) {
    if (upper.length < 17 || upper.length > 20) {
      return false;
    }
    if (upper.startsWith('0') || upper.startsWith('84')) {
      return false;
    }
    return true;
  }

  // Mixed alphanumeric marketplace order SN (e.g. Shopee 261222AB89CD): must contain >= 1 letter and >= 2 digits
  const hasLetter = /[A-Z]/.test(upper);
  const digitMatches = upper.match(/\d/g);
  return hasLetter && (digitMatches?.length ?? 0) >= 2;
}

/**
 * Extracts explicit external marketplace order references (`SHP-...`, `TTS-...`, `ZLO-...`, `FBM-...`)
 * and contextual marketplace order numbers (`"đơn shopee 261222AB89CD"`, `"mã đơn tiktok 577890123456789012"`)
 * while guaranteeing zero false positives on VN phone numbers, 12-digit CCCD, or bank accounts/cards.
 */
export function extractExternalMarketplaceOrderSns(text: string): string[] {
  if (typeof text !== 'string' || !text.trim()) {
    return [];
  }

  const sanitized = stripVerifyUrls(text);
  const results: string[] = [];

  // 1. Explicit hyphenated / underscored marketplace prefixes: SHP-..., TTS-..., ZLO-..., ZOA-..., FBM-...
  EXPLICIT_PREFIXED_EXTERNAL_ORDER_SN_REGEX.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = EXPLICIT_PREFIXED_EXTERNAL_ORDER_SN_REGEX.exec(sanitized)) !== null) {
    const prefix = (m[1] ?? '').toUpperCase();
    const suffix = (m[2] ?? '').toUpperCase().replace(/_/g, '-');
    if (prefix && suffix && /\d/.test(suffix)) {
      addUnique(results, `${prefix}-${suffix}`);
    }
  }

  // 2. Compact prefixed marketplace codes (e.g. SHP261222AB89CD -> SHP-261222AB89CD)
  COMPACT_PREFIXED_EXTERNAL_ORDER_SN_REGEX.lastIndex = 0;
  while ((m = COMPACT_PREFIXED_EXTERNAL_ORDER_SN_REGEX.exec(sanitized)) !== null) {
    const prefix = (m[1] ?? '').toUpperCase();
    const suffix = (m[2] ?? '').toUpperCase();
    if (prefix && suffix && /\d/.test(suffix)) {
      addUnique(results, `${prefix}-${suffix}`);
    }
  }

  // 3. Contextual marketplace keyword + order SN (Shopee alphanumeric or TikTok 17..20 digit snowflake)
  for (const basePattern of CONTEXTUAL_EXTERNAL_ORDER_SN_PATTERNS) {
    const regex = new RegExp(basePattern.source, basePattern.flags);
    while ((m = regex.exec(sanitized)) !== null) {
      const token = (m[1] ?? '').trim().toUpperCase();
      if (isValidContextualExternalOrderSnToken(token)) {
        addUnique(results, token);
      }
    }
  }

  return results;
}

const NON_AMOUNT_LINE_REGEX =
  /(?:s[oố]\s*d[uư]|balance|s[oố]\s*t[aà]i\s*kho[aả]n|\bstk\b|cccd|cmnd|đ[iị]nh\s*danh|s[oố]\s*đt|sđt|điện\s*thoại|phone|ph[ií]\s*(?:giao\s*d[iị]ch|chuy[eể]n)|fee)/iu;

const PREFERRED_AMOUNT_LINE_REGEX =
  /(?:s[oố]\s*ti[eề]n|t[oổ]ng\s*(?:c[oộ]ng\s*thanh\s*to[aá]n|ti[eề]n|thanh\s*to[aá]n|c[oộ]ng)|th[aà]nh\s*ti[eề]n|amount|total)/iu;

function parseVndNumberToken(rawToken: string): number | null {
  const cleaned = rawToken.replace(/\s+/g, '');
  if (!cleaned || cleaned.startsWith('0')) {
    return null;
  }

  // Grouped format: 1.250.000 or 1,250,000
  if (/^\d{1,3}(?:[.,]\d{3})+$/.test(cleaned)) {
    const digits = cleaned.replace(/[.,]/g, '');
    const value = Number.parseInt(digits, 10);
    return value >= 1_000 && value <= 500_000_000 ? value : null;
  }

  // Plain integer format: 1250000 (4..9 digits, not starting with 0)
  if (/^[1-9]\d{3,8}$/.test(cleaned)) {
    const value = Number.parseInt(cleaned, 10);
    return value >= 1_000 && value <= 500_000_000 ? value : null;
  }

  return null;
}

function extractAmountVndFromText(text: string): number | null {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const preferredCandidates: number[] = [];
  const generalCandidates: number[] = [];

  const currencyPattern =
    /(?:^|[^\dA-Za-z])([+-]?\s*(?:\d{1,3}(?:[.,]\d{3})+|[1-9]\d{3,8}))\s*(?:VN[DĐ]|VND|ĐỒNG|DONG|đ|₫)(?![A-Za-z0-9])/giu;
  const formattedShortDPattern =
    /(?:^|[^\dA-Za-z])([+-]?\s*\d{1,3}(?:[.,]\d{3})+)\s*d(?![A-Za-z0-9])/giu;
  const labeledPattern =
    /(?:s[oố]\s*ti[eề]n|t[oổ]ng\s*(?:c[oộ]ng\s*thanh\s*to[aá]n|ti[eề]n|thanh\s*to[aá]n|c[oộ]ng)|th[aà]nh\s*ti[eề]n|amount|total)\s*[:=-]?\s*[+-]?\s*(\d{1,3}(?:[.,]\d{3})+|[1-9]\d{3,8})(?![\dA-Za-z])/giu;

  for (const line of lines) {
    if (NON_AMOUNT_LINE_REGEX.test(line) && !PREFERRED_AMOUNT_LINE_REGEX.test(line)) {
      continue;
    }

    const isPreferred = PREFERRED_AMOUNT_LINE_REGEX.test(line);

    labeledPattern.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = labeledPattern.exec(line)) !== null) {
      const val = parseVndNumberToken(m[1] ?? '');
      if (val !== null) {
        preferredCandidates.push(val);
      }
    }

    for (const pattern of [currencyPattern, formattedShortDPattern]) {
      pattern.lastIndex = 0;
      while ((m = pattern.exec(line)) !== null) {
        const raw = (m[1] ?? '').replace(/^[+-]\s*/, '');
        const val = parseVndNumberToken(raw);
        if (val !== null) {
          if (isPreferred) {
            preferredCandidates.push(val);
          } else {
            generalCandidates.push(val);
          }
        }
      }
    }
  }

  if (preferredCandidates.length > 0) {
    return preferredCandidates[0] ?? null;
  }
  if (generalCandidates.length > 0) {
    return Math.max(...generalCandidates);
  }
  return null;
}

const TRANSFER_MEMO_LABEL_REGEX =
  /(?:n[oộ]i\s*dung\s*(?:chuy[eể]n\s*kho[aả]n|giao\s*d[iị]ch|ck|thanh\s*to[aá]n)?|di[eễ]n\s*gi[aả]i|l[oờ]i\s*nh[aắ]n|ghi\s*ch[uú]|transfer\s*content|remark|description|memo)\s*[:=-]\s*(.+)/iu;

const PII_ONLY_LINE_REGEX =
  /^\s*(?:stk|s[oố]\s*(?:tk|t[aà]i\s*kho[aả]n|d[uư]|cccd|cmnd|đ[iị]nh\s*danh|đt|điện\s*thoại)|t[aà]i\s*kho[aả]n\s*(?:ngu[oồ]n|chuy[eể]n|nh[aậ]n)|sđt|cccd|cmnd|h[oọ]\s*v[aà]\s*t[eê]n|ng[aà]y\s*sinh|qu[eê]\s*qu[aá]n|n[oơ]i\s*th[uư][oờ]ng\s*tr[uú]|đ[iị]a\s*ch[iỉ]|qu[oố]c\s*t[iị]ch|balance|account)\b/iu;

function scrubPiiFromSnippet(raw: string, protectedRefs: readonly string[]): string | null {
  if (!raw || !raw.trim()) {
    return null;
  }

  let text = raw.trim();

  // Protect verified purchase references so numeric PII scrubbers never alter them
  const uniqueRefs = [...new Set(protectedRefs.filter((r) => r.length >= 6))].sort(
    (a, b) => b.length - a.length,
  );
  const placeholders: Array<{ key: string; value: string }> = [];
  uniqueRefs.forEach((ref, idx) => {
    const key = `__TVREF${idx}__`;
    const escaped = ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(escaped, 'gi');
    if (regex.test(text)) {
      text = text.replace(regex, key);
      placeholders.push({ key, value: ref });
    }
  });

  // 1. Strip raw CCCD QR pipe payloads completely
  text = text.replace(/\b\d{12}\|[^\r\n]*/g, '[CCCD_REDACTED]');

  // 2. Scrub labeled CCCD / CMND / ID numbers
  text = text.replace(
    /(?:cccd|cmnd|s[oố]\s*(?:cccd|cmnd|đ[iị]nh\s*danh|th[eẻ]\s*c[aă]n\s*c[uư][oớ]c))\s*[:#=-]?\s*[\d\s.-]{9,18}/giu,
    '[ID_REDACTED]',
  );

  // 3. Scrub labeled bank account (STK) / card numbers
  text = text.replace(
    /(?:stk|s[oố]\s*(?:tk|t[aà]i\s*kho[aả]n|th[eẻ])|t[aà]i\s*kho[aả]n(?:\s*(?:ngu[oồ]n|đ[ií]ch|nh[aậ]n|chuy[eể]n))?|account(?:\s*no\.?)?)\s*[:#=-]?\s*(?:\d[\d\s.-]{6,22}\d)/giu,
    '[STK_REDACTED]',
  );

  // 4. Scrub bank balance mentions
  text = text.replace(
    /(?:s[oố]\s*d[uư]|balance)\s*[:=-]?\s*[\d.,\s]+(?:vn[dđ]|đồng|dong|đ|₫|d)?/giu,
    '[BALANCE_REDACTED]',
  );

  // 5. Scrub 16-digit spaced/dashed card numbers
  text = text.replace(/\b(?:\d{4}[\s-]){3}\d{4}\b/g, '[CARD_REDACTED]');

  // 6. Scrub standalone 12-digit CCCD numbers (compact or spaced/dashed like 079 095 001 234)
  text = text.replace(
    /(?<!\d)0\d{2}[\s.-]?\d{3}[\s.-]?\d{3}[\s.-]?\d{3}(?!\d)/g,
    '[ID_REDACTED]',
  );
  text = text.replace(/(?<!\d)\d{12}(?!\d)/g, '[ID_REDACTED]');

  // 7. Scrub Vietnamese phone numbers (0xxxxxxxxx, +84xxxxxxxxx, 84xxxxxxxxx, with optional separators)
  text = text.replace(
    /(?<!\d)(?:\+?84|0)(?:[\s.-]?[235789])(?:[\s.-]?\d){7,9}(?!\d)/g,
    '[PHONE_REDACTED]',
  );

  // 8. Scrub emails
  text = text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[EMAIL_REDACTED]');

  // 9. Scrub any remaining grouped 10..20 digit numbers (unlabeled spaced/dashed STK or card)
  text = text.replace(/(?<!\d)\d(?:[\s-]?\d){9,19}(?!\d)/g, (match) => {
    const digitsOnly = match.replace(/\D/g, '');
    if (digitsOnly.length >= 10) {
      return '[STK_REDACTED]';
    }
    return match;
  });

  // 10. Scrub any remaining bare 8..20 digit numbers (unlabeled STK / CMND / card numbers),
  //     preserving valid YYYYMMDD dates (e.g. 20260410)
  text = text.replace(/(?<!\d)(\d{8,20})(?!\d)/g, (digits) => {
    if (/^20\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/.test(digits)) {
      return digits;
    }
    return '[STK_REDACTED]';
  });

  // Restore verified purchase references
  for (const { key, value } of placeholders) {
    text = text.split(key).join(value);
  }

  // Collapse whitespace & truncate to max 240 characters
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) {
    return null;
  }

  // If the entire snippet became only redaction tags with no useful content, return null
  const withoutTags = normalized
    .replace(/\[(?:CCCD|ID|STK|PHONE|CARD|EMAIL|BALANCE)_REDACTED\]/g, '')
    .replace(/[\s,.;:/|-]+/g, '')
    .trim();
  if (!withoutTags) {
    return null;
  }

  return normalized.length > 240 ? normalized.slice(0, 240).trim() : normalized;
}

function selectTransferContentCandidate(
  ocrText: string,
  vietQrMemos: string[],
  hasPurchaseRefs: boolean,
): string | null {
  const lines = ocrText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  // 1. Explicit transfer memo label in OCR text
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const match = TRANSFER_MEMO_LABEL_REGEX.exec(line);
    if (match && match[1]) {
      const value = match[1].trim();
      if (value) {
        return value;
      }
    }
    // Label on one line, value on next line
    if (
      /^(?:n[oộ]i\s*dung\s*(?:chuy[eể]n\s*kho[aả]n|giao\s*d[iị]ch|ck|thanh\s*to[aá]n)?|di[eễ]n\s*gi[aả]i|l[oờ]i\s*nh[aắ]n|ghi\s*ch[uú]|transfer\s*content|remark|description|memo)\s*[:=-]?$/iu.test(
        line,
      ) &&
      i + 1 < lines.length
    ) {
      return lines[i + 1];
    }
  }

  // 2. VietQR EMVCo tag 62->08 memo
  if (vietQrMemos.length > 0) {
    return vietQrMemos[0];
  }

  // 3. Never emit snippet from ID-card text when no purchase reference exists
  if (CCCD_DOCUMENT_KEYWORD_REGEX.test(ocrText) && !hasPurchaseRefs) {
    return null;
  }

  // 4. Lines containing purchase references (excluding PII-labeled header lines)
  const nonPiiLines = lines.filter((l) => !PII_ONLY_LINE_REGEX.test(l) && !isRawCccdQrPayload(l));
  const refLines = nonPiiLines.filter(
    (l) =>
      /(?:ORD|AT|TX)[-\s_]?20\d{2}|(?:ORD|AT|TX)-EX-|BL[-\s_]?20\d{2}|[1-6][CK]\d{2}[A-Z]{2,3}|TV[-\s_]?HMAC[-\s_]?[A-Z0-9]{4,8}|(?:SHP|TTS|ZLO|ZOA|FBM)[-_][A-Z0-9]{4,24}/i.test(
        l,
      ),
  );
  if (refLines.length > 0) {
    return refLines.join(' | ');
  }

  // 5. Fallback to non-PII OCR text only if it contains meaningful non-ID text
  if (nonPiiLines.length > 0 && hasPurchaseRefs) {
    return nonPiiLines.join(' ');
  }

  return null;
}

/**
 * Extracts and normalizes all TryVibe purchase references (order codes, payment receipts,
 * Vietnam TT78 e-invoice numbers, `/bien-lai/<token>` QR verify tokens, transfer memo snippet,
 * and VND amount) from OCR text and decoded QR payloads.
 *
 * Guarantees Zero-PII output in `transferContentSnippet`: never returns 12-digit CCCD,
 * Vietnamese phone numbers, full bank account numbers (STK), or raw CCCD QR payloads.
 */
export function extractPurchaseReferences(
  ocrText: string,
  qrPayloads: string[] = [],
): ExtractedPurchaseReferences {
  const safeOcrText = typeof ocrText === 'string' ? ocrText : '';
  const safeQrPayloads = Array.isArray(qrPayloads)
    ? qrPayloads.filter((p): p is string => typeof p === 'string' && !isRawCccdQrPayload(p))
    : [];

  const vietQrMemos: string[] = [];
  for (const qr of safeQrPayloads) {
    const memo = extractVietQrPurposeMemo(qr);
    if (memo) {
      addUnique(vietQrMemos, memo);
    }
  }

  // 1. Extract /bien-lai/<token> verify tokens from both OCR text and safe QR payloads
  const receiptVerifyTokens = extractReceiptVerifyTokens([safeOcrText, ...safeQrPayloads]);

  // Build combined sanitized corpus with verify URLs stripped so random token hex never false-matches codes
  const combinedForCodes = [
    stripVerifyUrls(safeOcrText),
    ...safeQrPayloads.map((q) => stripVerifyUrls(q)),
    ...vietQrMemos,
  ].join('\n');

  const orderCodes: string[] = [];
  const compactOrderCodes: string[] = [];
  const receiptNumbers: string[] = [];
  const compactReceiptNumbers: string[] = [];
  const einvoiceNumbers: string[] = [];
  const compactEinvoiceNumbers: string[] = [];
  const verificationShortCodes: string[] = [];

  // 1b. TryVibe HMAC verification short codes (TV-HMAC-XXXXX-XXXX-YYYY)
  RECEIPT_VERIFICATION_SHORT_CODE_REGEX.lastIndex = 0;
  let shortCodeMatch: RegExpExecArray | null;
  while ((shortCodeMatch = RECEIPT_VERIFICATION_SHORT_CODE_REGEX.exec(combinedForCodes)) !== null) {
    const canonicalShort = formatCanonicalVerificationShortCode(shortCodeMatch[1] ?? '');
    if (canonicalShort) {
      addUnique(verificationShortCodes, canonicalShort);
    }
  }

  // 2. Order codes (hyphenated first, then compact)
  for (const regex of [HYPHENATED_ORDER_CODE_REGEX, COMPACT_ORDER_CODE_REGEX]) {
    regex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(combinedForCodes)) !== null) {
      const matched = m[1] ?? '';
      const candidates = formatCanonicalOrderCodeCandidates(matched);
      if (candidates.length === 0) {
        continue;
      }
      for (const candidate of candidates) {
        addUnique(orderCodes, candidate);
      }
      addUnique(compactOrderCodes, normalizeCompactReference(matched));
    }
  }

  // 3. Payment receipt numbers (BL-2026-008492 & BL2026008492 -> canonical BL-2026-008492)
  RECEIPT_NUMBER_REGEX.lastIndex = 0;
  let receiptMatch: RegExpExecArray | null;
  while ((receiptMatch = RECEIPT_NUMBER_REGEX.exec(combinedForCodes)) !== null) {
    const rawMatched = receiptMatch[1] ?? '';
    const canonical = formatCanonicalReceiptNumber(rawMatched);
    if (!canonical) {
      continue;
    }
    addUnique(receiptNumbers, canonical);
    addUnique(compactReceiptNumbers, normalizeCompactReference(canonical));
  }

  // 4. Vietnam TT78 E-Invoice numbers (e.g. 1C26TTR0000123, 1C26TTR-0000123)
  for (const regex of [EINVOICE_DIRECT_REGEX, EINVOICE_LABELED_REGEX]) {
    regex.lastIndex = 0;
    let invMatch: RegExpExecArray | null;
    while ((invMatch = regex.exec(combinedForCodes)) !== null) {
      const symbol = (invMatch[1] ?? '').toUpperCase();
      const seq = invMatch[2] ?? '';
      if (!symbol || !seq) {
        continue;
      }
      const compact = `${symbol}${seq}`;
      const hyphenated = `${symbol}-${seq}`;
      addUnique(einvoiceNumbers, compact);
      addUnique(einvoiceNumbers, hyphenated);
      addUnique(compactEinvoiceNumbers, compact);
    }
  }

  // 4b. External marketplace order SNs (SHP-..., TTS-..., ZLO-..., FBM-..., contextual Shopee/TikTok SNs)
  const externalOrderSns = extractExternalMarketplaceOrderSns(combinedForCodes);

  const hasPurchaseRefs =
    orderCodes.length > 0 ||
    receiptNumbers.length > 0 ||
    einvoiceNumbers.length > 0 ||
    receiptVerifyTokens.length > 0 ||
    verificationShortCodes.length > 0 ||
    externalOrderSns.length > 0;

  // 5. Extract VND amount (ignore ID-card-only text)
  const isPureIdCard = CCCD_DOCUMENT_KEYWORD_REGEX.test(safeOcrText) && !hasPurchaseRefs;
  const extractedAmountVnd = isPureIdCard
    ? null
    : extractAmountVndFromText(stripVerifyUrls(safeOcrText));

  // 6. Build PII-free transferContentSnippet (max 240 chars)
  const rawSnippet = selectTransferContentCandidate(
    stripVerifyUrls(safeOcrText),
    vietQrMemos,
    hasPurchaseRefs,
  );
  const protectedRefs = [
    ...orderCodes,
    ...compactOrderCodes,
    ...receiptNumbers,
    ...compactReceiptNumbers,
    ...einvoiceNumbers,
    ...compactEinvoiceNumbers,
    ...verificationShortCodes,
    ...externalOrderSns,
  ];
  const transferContentSnippet = rawSnippet ? scrubPiiFromSnippet(rawSnippet, protectedRefs) : null;

  return ExtractedPurchaseReferencesSchema.parse({
    orderCodes,
    compactOrderCodes,
    receiptNumbers,
    compactReceiptNumbers,
    einvoiceNumbers,
    compactEinvoiceNumbers,
    receiptVerifyTokens,
    verificationShortCodes,
    externalOrderSns,
    transferContentSnippet,
    extractedAmountVnd,
  });
}
