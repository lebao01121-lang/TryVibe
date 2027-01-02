import { z } from 'zod';

// ============================================================================
// Stage 7: Vietnam Tax Code (MST), Circular 78/2021/TT-BTC XML Validator &
// Parser, Vietnamese Dong Words Formatter, Purchase Receipts & E-Invoice DTOs
// ============================================================================

// ----------------------------------------------------------------------------
// 1. Vietnam Tax Code (Mã số thuế — MST) Normalization & Validation
// ----------------------------------------------------------------------------

/**
 * Vietnam enterprise tax code (10 digits) or branch tax code (10 digits + '-' + 3 digits).
 * Example: `0109998888` or `0109998888-001`.
 */
export const VIETNAM_TAX_CODE_REGEX = /^\d{10}(-\d{3})?$/;

export interface VietnamTaxCodeValidationResult {
  valid: boolean;
  normalized: string;
  error?: string;
}

/**
 * Trims leading/trailing spaces and strips all internal whitespace from a raw tax code.
 */
export function normalizeVietnamTaxCode(raw: string): string {
  if (typeof raw !== 'string') {
    return '';
  }
  return raw.trim().replace(/\s+/g, '');
}

/**
 * Validates a Vietnamese Tax Code (MST) strictly against `^\d{10}(-\d{3})?$`.
 */
export function validateVietnamTaxCode(raw: string): VietnamTaxCodeValidationResult {
  const normalized = normalizeVietnamTaxCode(raw);
  if (!normalized) {
    return {
      valid: false,
      normalized: '',
      error: 'Mã số thuế không được để trống.',
    };
  }
  if (!VIETNAM_TAX_CODE_REGEX.test(normalized)) {
    return {
      valid: false,
      normalized,
      error:
        'Mã số thuế Việt Nam không hợp lệ. Phải gồm đúng 10 chữ số (doanh nghiệp) hoặc 10-3 chữ số (chi nhánh), ví dụ: 0109998888 hoặc 0109998888-001.',
    };
  }
  return {
    valid: true,
    normalized,
  };
}

export function isValidVietnamTaxCode(raw: string): boolean {
  return validateVietnamTaxCode(raw).valid;
}

// ----------------------------------------------------------------------------
// 2. Vietnamese VND Amount-to-Words Formatter (Chuẩn Kế Toán Việt Nam / TT 78)
// ----------------------------------------------------------------------------

const VI_DIGITS = [
  'không',
  'một',
  'hai',
  'ba',
  'bốn',
  'năm',
  'sáu',
  'bảy',
  'tám',
  'chín',
] as const;

function readVietnameseThreeDigits(group: number, showLeadingZeroHundred: boolean): string {
  if (group <= 0 || group > 999) {
    return '';
  }
  const hundreds = Math.floor(group / 100);
  const tens = Math.floor((group % 100) / 10);
  const units = group % 10;
  const parts: string[] = [];

  if (hundreds > 0 || showLeadingZeroHundred) {
    parts.push(`${VI_DIGITS[hundreds]} trăm`);
  }

  if (tens === 0) {
    if (units > 0 && (hundreds > 0 || showLeadingZeroHundred)) {
      parts.push('lẻ');
    }
  } else if (tens === 1) {
    parts.push('mười');
  } else {
    parts.push(`${VI_DIGITS[tens]} mươi`);
  }

  if (units > 0) {
    if (units === 1 && tens >= 2) {
      parts.push('mốt');
    } else if (units === 5 && tens >= 1) {
      parts.push('lăm');
    } else {
      parts.push(VI_DIGITS[units]);
    }
  }

  return parts.join(' ');
}

function readVietnameseNineDigitChunk(chunk: number, hasHigherNonZero: boolean): string {
  const millions = Math.floor(chunk / 1_000_000);
  const thousands = Math.floor((chunk % 1_000_000) / 1_000);
  const ones = chunk % 1_000;
  const parts: string[] = [];
  let higherSeen = hasHigherNonZero;

  if (millions > 0) {
    parts.push(`${readVietnameseThreeDigits(millions, higherSeen)} triệu`);
    higherSeen = true;
  }
  if (thousands > 0) {
    parts.push(`${readVietnameseThreeDigits(thousands, higherSeen)} nghìn`);
    higherSeen = true;
  }
  if (ones > 0) {
    parts.push(readVietnameseThreeDigits(ones, higherSeen));
  }

  return parts.join(' ');
}

/**
 * Converts an integer VND amount into standard Vietnamese accounting words.
 * - `0` -> `"Không đồng"`
 * - Positive integer -> `"Hai triệu tám trăm chín mươi nghìn đồng chẵn"`
 * - Negative integer (e.g. adjustment decrease) -> `"Âm năm trăm nghìn đồng chẵn"`
 */
export function numberToVietnameseDongWords(amountVnd: number): string {
  if (typeof amountVnd !== 'number' || !Number.isFinite(amountVnd)) {
    throw new RangeError('amountVnd must be a finite number');
  }

  const rounded = Math.round(amountVnd);
  if (rounded === 0) {
    return 'Không đồng';
  }

  const isNegative = rounded < 0;
  let remaining = BigInt(Math.abs(rounded));
  const chunks: number[] = [];

  while (remaining > 0n) {
    chunks.push(Number(remaining % 1_000_000_000n));
    remaining /= 1_000_000_000n;
  }

  const parts: string[] = [];
  let higherSeen = false;

  for (let i = chunks.length - 1; i >= 0; i -= 1) {
    const chunkValue = chunks[i] ?? 0;
    if (chunkValue === 0) {
      continue;
    }
    const chunkWords = readVietnameseNineDigitChunk(chunkValue, higherSeen);
    if (chunkWords) {
      const billionSuffix = i > 0 ? ` ${Array(i).fill('tỷ').join(' ')}` : '';
      parts.push(`${chunkWords}${billionSuffix}`);
      higherSeen = true;
    }
  }

  const body = parts.join(' ').replace(/\s+/g, ' ').trim();
  if (isNegative) {
    return `Âm ${body} đồng chẵn`;
  }
  return `${body.charAt(0).toUpperCase()}${body.slice(1)} đồng chẵn`;
}

/**
 * Formats an integer VND amount into standard Vietnamese accounting words
 * with sentence capitalization and a trailing period (`.`) for printed TryVibe receipts.
 * Example: `6_510_000` -> `"Sáu triệu năm trăm mười nghìn đồng chẵn."`
 */
export function readVndToVietnameseWords(amountVnd: number): string {
  const words = numberToVietnameseDongWords(amountVnd).trim();
  if (!words) {
    return 'Không đồng.';
  }
  const capitalized = `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
  return capitalized.endsWith('.') ? capitalized : `${capitalized}.`;
}

const SHORT_CODE_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

function fnv1a32(input: string, seed: number): number {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function encodeBase36Fixed(value: number, length: number): string {
  let remaining = value >>> 0;
  const chars: string[] = [];
  for (let i = 0; i < length; i += 1) {
    chars.push(SHORT_CODE_ALPHABET[remaining % 36] ?? '0');
    remaining = Math.floor(remaining / 36);
  }
  return chars.reverse().join('');
}

/**
 * Produces a deterministic uppercase alphanumeric TryVibe receipt verification short code:
 * `TV-HMAC-XXXXX-XXXX-YYYY` from `(hmacHex, year, seqNo)`.
 */
export function formatReceiptVerificationShortCode(
  hmacHex: string,
  year: number,
  seqNo: number,
): string {
  const normalizedHmac = typeof hmacHex === 'string' ? hmacHex.trim().toUpperCase() : '';
  const safeYear =
    Number.isFinite(year) && Math.trunc(year) >= 2000 && Math.trunc(year) <= 9999
      ? Math.trunc(year)
      : new Date().getUTCFullYear();
  const safeSeq = Number.isFinite(seqNo) && Math.trunc(seqNo) >= 0 ? Math.trunc(seqNo) : 0;
  const seedInput = `${normalizedHmac}|${safeYear}|${safeSeq}`;
  const partA = encodeBase36Fixed(fnv1a32(seedInput, 0x811c9dc5), 5);
  const partB = encodeBase36Fixed(fnv1a32(`TV:${safeSeq}:${seedInput}`, 0x9e3779b9), 4);
  const yearStr = String(safeYear).padStart(4, '0').slice(-4);
  return `TV-HMAC-${partA}-${partB}-${yearStr}`;
}

export const formatVerificationShortCode = formatReceiptVerificationShortCode;

// ----------------------------------------------------------------------------
// 3. Stage 7 Enums (Buyer VAT Type, Receipt Type, E-Invoice Kind/Status/Provider)
// ----------------------------------------------------------------------------

export const BuyerVatType = {
  PERSONAL: 'PERSONAL',
  CORPORATE: 'CORPORATE',
} as const;
export type BuyerVatType = (typeof BuyerVatType)[keyof typeof BuyerVatType];
export const BuyerVatTypeSchema = z.enum([BuyerVatType.PERSONAL, BuyerVatType.CORPORATE]);

export const ReceiptType = {
  PAYMENT: 'PAYMENT',
  COD_COLLECTED: 'COD_COLLECTED',
  REFUND_VOUCHER: 'REFUND_VOUCHER',
} as const;
export type ReceiptType = (typeof ReceiptType)[keyof typeof ReceiptType];
export const ReceiptTypeSchema = z.enum([
  ReceiptType.PAYMENT,
  ReceiptType.COD_COLLECTED,
  ReceiptType.REFUND_VOUCHER,
]);

export const EInvoiceKind = {
  ORIGINAL: 'ORIGINAL',
  ADJUSTMENT_DECREASE: 'ADJUSTMENT_DECREASE',
  ADJUSTMENT_INCREASE: 'ADJUSTMENT_INCREASE',
  REPLACEMENT: 'REPLACEMENT',
} as const;
export type EInvoiceKind = (typeof EInvoiceKind)[keyof typeof EInvoiceKind];
export const EInvoiceKindSchema = z.enum([
  EInvoiceKind.ORIGINAL,
  EInvoiceKind.ADJUSTMENT_DECREASE,
  EInvoiceKind.ADJUSTMENT_INCREASE,
  EInvoiceKind.REPLACEMENT,
]);

export const EInvoiceStatus = {
  REQUESTED: 'REQUESTED',
  DRAFT: 'DRAFT',
  ISSUED_XML: 'ISSUED_XML',
  CQT_SIGNED: 'CQT_SIGNED',
  SENT_TO_BUYER: 'SENT_TO_BUYER',
  ADJUSTED: 'ADJUSTED',
  REPLACED: 'REPLACED',
  CANCELLED: 'CANCELLED',
} as const;
export type EInvoiceStatus = (typeof EInvoiceStatus)[keyof typeof EInvoiceStatus];
export const EInvoiceStatusSchema = z.enum([
  EInvoiceStatus.REQUESTED,
  EInvoiceStatus.DRAFT,
  EInvoiceStatus.ISSUED_XML,
  EInvoiceStatus.CQT_SIGNED,
  EInvoiceStatus.SENT_TO_BUYER,
  EInvoiceStatus.ADJUSTED,
  EInvoiceStatus.REPLACED,
  EInvoiceStatus.CANCELLED,
]);

export const EInvoiceProvider = {
  SANDBOX_LOCAL: 'SANDBOX_LOCAL',
  MISA_MEINVOICE: 'MISA_MEINVOICE',
  VNPT_INVOICE: 'VNPT_INVOICE',
  VIETTEL_SINVOICE: 'VIETTEL_SINVOICE',
} as const;
export type EInvoiceProvider = (typeof EInvoiceProvider)[keyof typeof EInvoiceProvider];
export const EInvoiceProviderSchema = z.enum([
  EInvoiceProvider.SANDBOX_LOCAL,
  EInvoiceProvider.MISA_MEINVOICE,
  EInvoiceProvider.VNPT_INVOICE,
  EInvoiceProvider.VIETTEL_SINVOICE,
]);

// ----------------------------------------------------------------------------
// 4. Circular 78/2021/TT-BTC XML Validator & Parser
// ----------------------------------------------------------------------------

export interface TT78RelatedInvoiceRef {
  /** `<TCHDon>`: `'1'` (Thay thế / Replacement) | `'2'` (Điều chỉnh / Adjustment) */
  adjustmentType: string;
  /** `<LHDCLQuan>`: Loại hóa đơn có liên quan (mặc định `'1'` theo NĐ 123) */
  relatedInvoiceType: string;
  /** `<KHMSHDCLQuan>`: Ký hiệu mẫu số hóa đơn có liên quan */
  formCode: string;
  /** `<KHHDCLQuan>`: Ký hiệu hóa đơn có liên quan */
  symbol: string;
  /** `<SHDCLQuan>`: Số hóa đơn có liên quan */
  invoiceNumber: string;
  /** `<NLHDCLQuan>`: Ngày lập hóa đơn có liên quan (YYYY-MM-DD) */
  issuedDate: string;
  /** `<GChu>`: Ghi chú điều chỉnh / thay thế (nếu có) */
  note: string | null;
}

export interface TT78ParsedItem {
  lineNumber: number;
  skuCode: string | null;
  itemName: string;
  unit: string | null;
  qty: number;
  unitPriceBeforeVatVnd: number;
  discountVnd: number;
  subtotalBeforeVatVnd: number;
  vatRateText: string | null;
  vatRatePct: number | null;
  vatAmountVnd: number | null;
}

export interface TT78ParsedInvoice {
  schemaVersion: string | null;
  invoiceName: string | null;
  formCode: string | null;
  symbol: string | null;
  invoiceNumber: string | null;
  issuedDate: string | null;
  currency: string | null;
  paymentMethodText: string | null;
  sellerName: string | null;
  sellerTaxCode: string | null;
  sellerAddress: string | null;
  buyerName: string | null;
  buyerFullName: string | null;
  buyerTaxCode: string | null;
  buyerAddress: string | null;
  buyerEmail: string | null;
  cqtCode: string | null;
  subtotalBeforeVatVnd: number | null;
  discountTotalVnd: number | null;
  vatAmountVnd: number | null;
  grandTotalVnd: number | null;
  grandTotalWords: string | null;
  items: TT78ParsedItem[];
  hasSignatureBlock: boolean;
  relatedInvoiceRef: TT78RelatedInvoiceRef | null;
}

export interface TT78XmlValidateOptions {
  /** Require `<TTHDLQuan>` with all 6 mandatory fields (for adjustment/replacement XML). */
  requireRelatedInvoice?: boolean;
  /** Optional invoice kind to enforce `<TTHDLQuan>` presence and `TCHDon` (`1` vs `2`). */
  invoiceKind?: EInvoiceKind;
  /** When false, `<MCCQT>` may be omitted (e.g. pre-CQT unsigned draft). Defaults to `true`. */
  requireCqtCode?: boolean;
  /** When false, `<DSCKS>` may be omitted. Defaults to `true`. */
  requireSignatureBlock?: boolean;
}

export interface TT78XmlValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  parsed: TT78ParsedInvoice | null;
}

const ISO_DATE_PREFIX_REGEX = /^\d{4}-\d{2}-\d{2}/;
const TT78_INVOICE_NUMBER_REGEX = /^\d{1,8}$/;
const FORBIDDEN_DTD_OR_ENTITY_REGEX = /<!\s*(?:DOCTYPE|ENTITY)\b/i;

function escapeCdataSections(xml: string): string {
  return xml.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, inner: string) =>
    inner.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
  );
}

function stripXmlCommentsAndBom(xml: string): string {
  return escapeCdataSections(xml.replace(/^\uFEFF/, '').replace(/<!--[\s\S]*?-->/g, ''));
}

function decodeSafeCodePoint(codePoint: number, rawEntity: string): string {
  if (
    !Number.isSafeInteger(codePoint) ||
    codePoint < 0 ||
    codePoint > 0x10ffff ||
    (codePoint >= 0xd800 && codePoint <= 0xdfff)
  ) {
    return rawEntity;
  }
  return String.fromCodePoint(codePoint);
}

function decodeXmlText(raw: string): string {
  const withoutCdata = raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  return withoutCdata
    .replace(/&#x([0-9a-fA-F]+);/g, (match, hex: string) => {
      if (hex.length > 8) {
        return match;
      }
      return decodeSafeCodePoint(parseInt(hex, 16), match);
    })
    .replace(/&#(\d+);/g, (match, dec: string) => {
      if (dec.length > 10) {
        return match;
      }
      return decodeSafeCodePoint(parseInt(dec, 10), match);
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .trim();
}

function extractTagInner(segment: string, tagName: string): string | null {
  const pattern = new RegExp(
    `<${tagName}(?:\\s(?:"[^"]*"|'[^']*'|[^<>"'])*)?>([\\s\\S]*?)<\\/${tagName}\\s*>`,
  );
  const match = pattern.exec(segment);
  return match ? (match[1] ?? '') : null;
}

function extractAllTagInners(segment: string, tagName: string): string[] {
  const pattern = new RegExp(
    `<${tagName}(?:\\s(?:"[^"]*"|'[^']*'|[^<>"'])*)?>([\\s\\S]*?)<\\/${tagName}\\s*>`,
    'g',
  );
  const results: string[] = [];
  let match: RegExpExecArray | null = pattern.exec(segment);
  while (match !== null) {
    results.push(match[1] ?? '');
    match = pattern.exec(segment);
  }
  return results;
}

function extractTagText(segment: string, tagName: string): string | null {
  const inner = extractTagInner(segment, tagName);
  if (inner === null) {
    return null;
  }
  const text = decodeXmlText(inner);
  return text.length > 0 ? text : null;
}

function parseXmlNumber(raw: string | null): number | null {
  if (raw === null) {
    return null;
  }
  const cleaned = raw.replace(/,/g, '').trim();
  if (!cleaned) {
    return null;
  }
  const value = Number(cleaned);
  return Number.isFinite(value) ? value : null;
}

function parseVatRatePct(raw: string | null): number | null {
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim().toUpperCase();
  if (trimmed === 'KCT' || trimmed === 'KKKNT') {
    return 0;
  }
  const numeric = Number(trimmed.replace(/%$/, '').trim());
  return Number.isFinite(numeric) ? numeric : null;
}

function checkXmlTagBalance(cleanXml: string): string[] {
  const errors: string[] = [];

  if (FORBIDDEN_DTD_OR_ENTITY_REGEX.test(cleanXml)) {
    errors.push(
      'Cấu trúc XML không hợp lệ: không cho phép khai báo <!DOCTYPE> hoặc <!ENTITY> trong hóa đơn điện tử.',
    );
  }
  if (cleanXml.includes('<![CDATA[')) {
    errors.push('Cấu trúc XML không hợp lệ: khối <![CDATA[...]]> chưa được đóng.');
    return errors;
  }

  const withoutNoise = cleanXml.replace(/<\?[\s\S]*?\?>/g, '');

  const tagRegex = /<(\/?)([A-Za-z_][\w:.-]*)(?:\s(?:"[^"]*"|'[^']*'|[^<>"'])*)?(\/?)>/g;
  const stack: string[] = [];

  let match: RegExpExecArray | null = tagRegex.exec(withoutNoise);
  while (match !== null) {
    const isClosing = match[1] === '/';
    const tagName = match[2] ?? '';
    const isSelfClosing = match[3] === '/';

    if (isClosing) {
      if (stack.length === 0) {
        errors.push(`Cấu trúc XML không hợp lệ: thẻ đóng </${tagName}> không có thẻ mở tương ứng.`);
        break;
      }
      const expected = stack.pop();
      if (expected !== tagName) {
        errors.push(
          `Cấu trúc XML không khớp thẻ: mong đợi </${expected}> nhưng gặp </${tagName}>.`,
        );
        break;
      }
    } else if (!isSelfClosing) {
      stack.push(tagName);
    }

    match = tagRegex.exec(withoutNoise);
  }

  if (errors.length === 0 && stack.length > 0) {
    errors.push(`Cấu trúc XML chưa đóng thẻ: <${stack[stack.length - 1]}>.`);
  }

  return errors;
}

function parseRelatedInvoiceRef(block: string | null): TT78RelatedInvoiceRef | null {
  if (block === null) {
    return null;
  }
  return {
    adjustmentType: extractTagText(block, 'TCHDon') ?? '',
    relatedInvoiceType: extractTagText(block, 'LHDCLQuan') ?? '',
    formCode: extractTagText(block, 'KHMSHDCLQuan') ?? '',
    symbol: extractTagText(block, 'KHHDCLQuan') ?? '',
    invoiceNumber: extractTagText(block, 'SHDCLQuan') ?? '',
    issuedDate: extractTagText(block, 'NLHDCLQuan') ?? '',
    note: extractTagText(block, 'GChu'),
  };
}

function parseItemNodes(dshhdvuXml: string | null): TT78ParsedItem[] {
  if (!dshhdvuXml) {
    return [];
  }
  const nodes = extractAllTagInners(dshhdvuXml, 'HHDVu');
  return nodes.map((node, index) => {
    const vatRateText = extractTagText(node, 'TSuat');
    const stt = parseXmlNumber(extractTagText(node, 'STT'));
    return {
      lineNumber: stt !== null ? Math.trunc(stt) : index + 1,
      skuCode: extractTagText(node, 'MHHDVu'),
      itemName: extractTagText(node, 'THHDVu') ?? '',
      unit: extractTagText(node, 'DVTinh'),
      qty: parseXmlNumber(extractTagText(node, 'SLuong')) ?? 0,
      unitPriceBeforeVatVnd: parseXmlNumber(extractTagText(node, 'DGia')) ?? 0,
      discountVnd: parseXmlNumber(extractTagText(node, 'STCKhau')) ?? 0,
      subtotalBeforeVatVnd: parseXmlNumber(extractTagText(node, 'ThTien')) ?? 0,
      vatRateText,
      vatRatePct: parseVatRatePct(vatRateText),
      vatAmountVnd: parseXmlNumber(extractTagText(node, 'TThue')),
    };
  });
}

function extractOutsideDlhdon(hdonXml: string, dlhdonXml: string | null, tagName: string): string | null {
  if (dlhdonXml !== null) {
    const dlhdonPattern = /<DLHDon(?:\s(?:"[^"]*"|'[^']*'|[^<>"'])*)?>[\s\S]*?<\/DLHDon\s*>/;
    const withoutDlhdon = hdonXml.replace(dlhdonPattern, '');
    const outside = extractTagInner(withoutDlhdon, tagName);
    if (outside !== null) {
      return outside;
    }
  }
  return extractTagInner(hdonXml, tagName);
}

/**
 * Parses a Circular 78/2021/TT-BTC Vietnamese E-Invoice XML string into a normalized
 * structured object shared by both outbound `EInvoiceService` and inbound B2B `supplier_invoices`.
 */
export function parseTT78Xml(xml: string): TT78ParsedInvoice {
  const empty: TT78ParsedInvoice = {
    schemaVersion: null,
    invoiceName: null,
    formCode: null,
    symbol: null,
    invoiceNumber: null,
    issuedDate: null,
    currency: null,
    paymentMethodText: null,
    sellerName: null,
    sellerTaxCode: null,
    sellerAddress: null,
    buyerName: null,
    buyerFullName: null,
    buyerTaxCode: null,
    buyerAddress: null,
    buyerEmail: null,
    cqtCode: null,
    subtotalBeforeVatVnd: null,
    discountTotalVnd: null,
    vatAmountVnd: null,
    grandTotalVnd: null,
    grandTotalWords: null,
    items: [],
    hasSignatureBlock: false,
    relatedInvoiceRef: null,
  };

  if (typeof xml !== 'string' || !xml.trim()) {
    return empty;
  }

  const cleanXml = stripXmlCommentsAndBom(xml);
  if (FORBIDDEN_DTD_OR_ENTITY_REGEX.test(cleanXml) || cleanXml.includes('<![CDATA[')) {
    return empty;
  }
  const hdonXml = extractTagInner(cleanXml, 'HDon');
  if (hdonXml === null) {
    return empty;
  }

  const dlhdonXml = extractTagInner(hdonXml, 'DLHDon');
  const ttChungXml = dlhdonXml !== null ? extractTagInner(dlhdonXml, 'TTChung') : null;
  const ndHdonXml = dlhdonXml !== null ? extractTagInner(dlhdonXml, 'NDHDon') : null;
  const nBanXml = ndHdonXml !== null ? extractTagInner(ndHdonXml, 'NBan') : null;
  const nMuaXml = ndHdonXml !== null ? extractTagInner(ndHdonXml, 'NMua') : null;
  const dsHhdvuXml = ndHdonXml !== null ? extractTagInner(ndHdonXml, 'DSHHDVu') : null;
  const tToanXml = ndHdonXml !== null ? extractTagInner(ndHdonXml, 'TToan') : null;
  const tthdlQuanXml =
    ttChungXml !== null
      ? extractTagInner(ttChungXml, 'TTHDLQuan')
      : dlhdonXml !== null
        ? extractTagInner(dlhdonXml, 'TTHDLQuan')
        : null;

  const mccqtInner = extractOutsideDlhdon(hdonXml, dlhdonXml, 'MCCQT');
  const dscksInner = extractOutsideDlhdon(hdonXml, dlhdonXml, 'DSCKS');

  const rawSellerMst = nBanXml !== null ? extractTagText(nBanXml, 'MST') : null;
  const rawBuyerMst = nMuaXml !== null ? extractTagText(nMuaXml, 'MST') : null;

  return {
    schemaVersion: ttChungXml !== null ? extractTagText(ttChungXml, 'PBan') : null,
    invoiceName: ttChungXml !== null ? extractTagText(ttChungXml, 'THDon') : null,
    formCode: ttChungXml !== null ? extractTagText(ttChungXml, 'KHMSHDon') : null,
    symbol: ttChungXml !== null ? extractTagText(ttChungXml, 'KHHDon') : null,
    invoiceNumber: ttChungXml !== null ? extractTagText(ttChungXml, 'SHDon') : null,
    issuedDate: ttChungXml !== null ? extractTagText(ttChungXml, 'NLap') : null,
    currency: ttChungXml !== null ? extractTagText(ttChungXml, 'DVTTe') : null,
    paymentMethodText: ttChungXml !== null ? extractTagText(ttChungXml, 'HTTToan') : null,
    sellerName: nBanXml !== null ? extractTagText(nBanXml, 'Ten') : null,
    sellerTaxCode: rawSellerMst !== null ? normalizeVietnamTaxCode(rawSellerMst) : null,
    sellerAddress: nBanXml !== null ? extractTagText(nBanXml, 'DChi') : null,
    buyerName: nMuaXml !== null ? extractTagText(nMuaXml, 'Ten') : null,
    buyerFullName: nMuaXml !== null ? extractTagText(nMuaXml, 'HVTNMHang') : null,
    buyerTaxCode: rawBuyerMst !== null ? normalizeVietnamTaxCode(rawBuyerMst) : null,
    buyerAddress: nMuaXml !== null ? extractTagText(nMuaXml, 'DChi') : null,
    buyerEmail: nMuaXml !== null ? extractTagText(nMuaXml, 'DCTDTu') : null,
    cqtCode: mccqtInner !== null ? decodeXmlText(mccqtInner) || null : null,
    subtotalBeforeVatVnd:
      tToanXml !== null ? parseXmlNumber(extractTagText(tToanXml, 'TgTCThue')) : null,
    discountTotalVnd:
      tToanXml !== null ? parseXmlNumber(extractTagText(tToanXml, 'TTCKTMai')) : null,
    vatAmountVnd:
      tToanXml !== null ? parseXmlNumber(extractTagText(tToanXml, 'TgTThue')) : null,
    grandTotalVnd:
      tToanXml !== null ? parseXmlNumber(extractTagText(tToanXml, 'TgTTTBSo')) : null,
    grandTotalWords: tToanXml !== null ? extractTagText(tToanXml, 'TgTTTBChu') : null,
    items: parseItemNodes(dsHhdvuXml),
    hasSignatureBlock: dscksInner !== null && dscksInner.trim().length > 0,
    relatedInvoiceRef: parseRelatedInvoiceRef(tthdlQuanXml),
  };
}

function looksLikeAdjustmentOrReplacementName(invoiceName: string | null): boolean {
  if (!invoiceName) {
    return false;
  }
  const upper = invoiceName.toUpperCase();
  return (
    upper.includes('ĐIỀU CHỈNH') ||
    upper.includes('DIEU CHINH') ||
    upper.includes('THAY THẾ') ||
    upper.includes('THAY THE')
  );
}

/**
 * Validates a Circular 78/2021/TT-BTC Vietnamese E-Invoice XML document.
 * Verifies well-formedness, `<HDon>`, `<DLHDon>`, `<TTChung>` (`PBan`, `THDon`,
 * `KHMSHDon`, `KHHDon`, `SHDon`, `NLap`, `DVTTe === 'VND'`), `<NDHDon>` (`<NBan>`,
 * `<NMua>`, `<DSHHDVu>` with >= 1 `<HHDVu>`, `<TToan>`), `<MCCQT>`, `<DSCKS>`,
 * and `<TTHDLQuan>` (`TCHDon`, `LHDCLQuan`, `KHMSHDCLQuan`, `KHHDCLQuan`, `SHDCLQuan`,
 * `NLHDCLQuan`) for adjustment/replacement invoices.
 */
export function validateTT78Xml(
  xml: string,
  options: TT78XmlValidateOptions = {},
): TT78XmlValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (typeof xml !== 'string' || !xml.trim()) {
    return {
      valid: false,
      errors: ['Nội dung XML hóa đơn điện tử không được để trống.'],
      warnings,
      parsed: null,
    };
  }

  const cleanXml = stripXmlCommentsAndBom(xml);
  const balanceErrors = checkXmlTagBalance(cleanXml);
  errors.push(...balanceErrors);

  const hdonXml = extractTagInner(cleanXml, 'HDon');
  if (hdonXml === null) {
    errors.push('Thiếu thẻ gốc bắt buộc <HDon> theo chuẩn TT 78/2021/TT-BTC.');
    return { valid: false, errors, warnings, parsed: null };
  }

  const parsed = parseTT78Xml(cleanXml);
  const dlhdonXml = extractTagInner(hdonXml, 'DLHDon');
  if (dlhdonXml === null) {
    errors.push('Thiếu thẻ bắt buộc <DLHDon> bên trong <HDon>.');
  }

  const ttChungXml = dlhdonXml !== null ? extractTagInner(dlhdonXml, 'TTChung') : null;
  if (ttChungXml === null) {
    errors.push('Thiếu thẻ bắt buộc <TTChung> bên trong <DLHDon>.');
  } else {
    if (!parsed.schemaVersion) {
      errors.push('Thiếu trường bắt buộc <PBan> trong <TTChung>.');
    }
    if (!parsed.invoiceName) {
      errors.push('Thiếu trường bắt buộc <THDon> trong <TTChung>.');
    }
    if (!parsed.formCode) {
      errors.push('Thiếu trường bắt buộc <KHMSHDon> trong <TTChung>.');
    }
    if (!parsed.symbol) {
      errors.push('Thiếu trường bắt buộc <KHHDon> trong <TTChung>.');
    }
    if (!parsed.invoiceNumber) {
      errors.push('Thiếu trường bắt buộc <SHDon> trong <TTChung>.');
    } else if (!TT78_INVOICE_NUMBER_REGEX.test(parsed.invoiceNumber)) {
      errors.push(
        `Số hóa đơn <SHDon> không hợp lệ ("${parsed.invoiceNumber}"): phải gồm 1 đến 8 chữ số.`,
      );
    }
    if (!parsed.issuedDate) {
      errors.push('Thiếu ngày lập hóa đơn <NLap> trong <TTChung>.');
    } else if (!ISO_DATE_PREFIX_REGEX.test(parsed.issuedDate)) {
      errors.push(
        `Ngày lập <NLap> không đúng định dạng YYYY-MM-DD ("${parsed.issuedDate}").`,
      );
    }
    if (parsed.currency !== 'VND') {
      errors.push(
        `Đơn vị tiền tệ <DVTTe> bắt buộc là "VND" (hiện tại: "${parsed.currency ?? ''}").`,
      );
    }
  }

  const requireRelated =
    options.requireRelatedInvoice === true ||
    options.invoiceKind === EInvoiceKind.ADJUSTMENT_DECREASE ||
    options.invoiceKind === EInvoiceKind.ADJUSTMENT_INCREASE ||
    options.invoiceKind === EInvoiceKind.REPLACEMENT ||
    parsed.relatedInvoiceRef !== null ||
    looksLikeAdjustmentOrReplacementName(parsed.invoiceName);

  if (requireRelated) {
    const ref = parsed.relatedInvoiceRef;
    if (!ref) {
      errors.push(
        'Hóa đơn điều chỉnh/thay thế bắt buộc có khối <TTHDLQuan> tham chiếu hóa đơn gốc.',
      );
    } else {
      if (ref.adjustmentType !== '1' && ref.adjustmentType !== '2') {
        errors.push(
          `Trường <TCHDon> trong <TTHDLQuan> phải là "1" (Thay thế) hoặc "2" (Điều chỉnh), hiện tại: "${ref.adjustmentType}".`,
        );
      } else if (options.invoiceKind === EInvoiceKind.REPLACEMENT && ref.adjustmentType !== '1') {
        errors.push('Hóa đơn thay thế bắt buộc <TCHDon> = "1".');
      } else if (
        (options.invoiceKind === EInvoiceKind.ADJUSTMENT_DECREASE ||
          options.invoiceKind === EInvoiceKind.ADJUSTMENT_INCREASE) &&
        ref.adjustmentType !== '2'
      ) {
        errors.push('Hóa đơn điều chỉnh bắt buộc <TCHDon> = "2".');
      }

      if (!ref.relatedInvoiceType) {
        errors.push('Thiếu trường bắt buộc <LHDCLQuan> trong <TTHDLQuan>.');
      }
      if (!ref.formCode) {
        errors.push('Thiếu trường bắt buộc <KHMSHDCLQuan> trong <TTHDLQuan>.');
      }
      if (!ref.symbol) {
        errors.push('Thiếu trường bắt buộc <KHHDCLQuan> trong <TTHDLQuan>.');
      }
      if (!ref.invoiceNumber) {
        errors.push('Thiếu trường bắt buộc <SHDCLQuan> trong <TTHDLQuan>.');
      }
      if (!ref.issuedDate) {
        errors.push('Thiếu trường bắt buộc <NLHDCLQuan> trong <TTHDLQuan>.');
      } else if (!ISO_DATE_PREFIX_REGEX.test(ref.issuedDate)) {
        errors.push(
          `Ngày lập hóa đơn liên quan <NLHDCLQuan> không đúng định dạng YYYY-MM-DD ("${ref.issuedDate}").`,
        );
      }
    }
  }

  const ndHdonXml = dlhdonXml !== null ? extractTagInner(dlhdonXml, 'NDHDon') : null;
  if (ndHdonXml === null) {
    errors.push('Thiếu thẻ bắt buộc <NDHDon> bên trong <DLHDon>.');
  } else {
    const nBanXml = extractTagInner(ndHdonXml, 'NBan');
    if (nBanXml === null) {
      errors.push('Thiếu thẻ thông tin người bán <NBan> trong <NDHDon>.');
    } else {
      if (!parsed.sellerName) {
        errors.push('Thiếu tên người bán <Ten> trong <NBan>.');
      }
      if (!parsed.sellerTaxCode) {
        errors.push('Thiếu mã số thuế người bán <MST> trong <NBan>.');
      } else {
        const mstCheck = validateVietnamTaxCode(parsed.sellerTaxCode);
        if (!mstCheck.valid) {
          errors.push(`Mã số thuế người bán <NBan><MST> không hợp lệ: ${mstCheck.error}`);
        }
      }
    }

    const nMuaXml = extractTagInner(ndHdonXml, 'NMua');
    if (nMuaXml === null) {
      errors.push('Thiếu thẻ thông tin người mua <NMua> trong <NDHDon>.');
    } else {
      if (!parsed.buyerName && !parsed.buyerFullName) {
        errors.push('Thiếu tên người mua (<Ten> hoặc <HVTNMHang>) trong <NMua>.');
      }
      if (parsed.buyerTaxCode) {
        const buyerMstCheck = validateVietnamTaxCode(parsed.buyerTaxCode);
        if (!buyerMstCheck.valid) {
          errors.push(`Mã số thuế người mua <NMua><MST> không hợp lệ: ${buyerMstCheck.error}`);
        }
      }
    }

    const dsHhdvuXml = extractTagInner(ndHdonXml, 'DSHHDVu');
    if (dsHhdvuXml === null) {
      errors.push('Thiếu danh sách hàng hóa dịch vụ <DSHHDVu> trong <NDHDon>.');
    } else {
      const rawItemBlocks = extractAllTagInners(dsHhdvuXml, 'HHDVu');
      if (rawItemBlocks.length === 0) {
        errors.push('<DSHHDVu> phải chứa ít nhất 1 dòng hàng hóa/dịch vụ <HHDVu>.');
      } else {
        rawItemBlocks.forEach((itemBlock, idx) => {
          const itemName = extractTagText(itemBlock, 'THHDVu');
          const lineSubtotal = parseXmlNumber(extractTagText(itemBlock, 'ThTien'));
          if (!itemName) {
            errors.push(`Dòng <HHDVu> #${idx + 1} thiếu tên hàng hóa/dịch vụ <THHDVu>.`);
          }
          if (lineSubtotal === null) {
            errors.push(`Dòng <HHDVu> #${idx + 1} thiếu hoặc sai định dạng số <ThTien>.`);
          }
        });
      }
    }

    const tToanXml = extractTagInner(ndHdonXml, 'TToan');
    if (tToanXml === null) {
      errors.push('Thiếu khối tổng hợp thanh toán <TToan> trong <NDHDon>.');
    } else {
      if (parsed.subtotalBeforeVatVnd === null) {
        errors.push('Thiếu hoặc sai định dạng <TgTCThue> trong <TToan>.');
      }
      if (parsed.vatAmountVnd === null) {
        errors.push('Thiếu hoặc sai định dạng <TgTThue> trong <TToan>.');
      }
      if (parsed.grandTotalVnd === null) {
        errors.push('Thiếu hoặc sai định dạng <TgTTTBSo> trong <TToan>.');
      }
      if (
        parsed.subtotalBeforeVatVnd !== null &&
        parsed.vatAmountVnd !== null &&
        parsed.grandTotalVnd !== null
      ) {
        const directSum = Math.round(parsed.subtotalBeforeVatVnd + parsed.vatAmountVnd);
        const discount = parsed.discountTotalVnd ?? 0;
        const discountedSum = Math.round(
          parsed.subtotalBeforeVatVnd - discount + parsed.vatAmountVnd,
        );
        const grand = Math.round(parsed.grandTotalVnd);
        if (directSum !== grand && discountedSum !== grand) {
          errors.push(
            `Sai lệch tổng tiền trong <TToan>: TgTCThue (${parsed.subtotalBeforeVatVnd}) + TgTThue (${parsed.vatAmountVnd}) != TgTTTBSo (${parsed.grandTotalVnd}).`,
          );
        }
      }
      if (!parsed.grandTotalWords) {
        warnings.push('Thiếu trường <TgTTTBChu> (số tiền viết bằng chữ) trong <TToan>.');
      }
    }
  }

  const requireCqt = options.requireCqtCode !== false;
  if (requireCqt && !parsed.cqtCode) {
    errors.push('Thiếu mã của Cơ quan Thuế <MCCQT> theo chuẩn TT 78/2021/TT-BTC.');
  }

  const requireSignature = options.requireSignatureBlock !== false;
  if (requireSignature && !parsed.hasSignatureBlock) {
    errors.push('Thiếu khối chữ ký số <DSCKS> theo chuẩn TT 78/2021/TT-BTC.');
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    parsed,
  };
}

export class TT78XmlParser {
  static parse(xml: string): TT78ParsedInvoice {
    return parseTT78Xml(xml);
  }

  parse(xml: string): TT78ParsedInvoice {
    return parseTT78Xml(xml);
  }
}

export class TT78XmlValidator {
  static validate(xml: string, options?: TT78XmlValidateOptions): TT78XmlValidationResult {
    return validateTT78Xml(xml, options);
  }

  validate(xml: string, options?: TT78XmlValidateOptions): TT78XmlValidationResult {
    return validateTT78Xml(xml, options);
  }
}

// ----------------------------------------------------------------------------
// 5. Buyer VAT Info Schema (Personal / Corporate + Strict VN MST SuperRefine)
// ----------------------------------------------------------------------------

export const BuyerVatInfoBaseSchema = z.object({
  buyerType: BuyerVatTypeSchema.default(BuyerVatType.PERSONAL),
  taxCode: z.string().trim().max(32).nullable().optional(),
  companyName: z.string().trim().max(240).nullable().optional(),
  fullName: z.string().trim().max(160).nullable().optional(),
  taxAddress: z.string().trim().max(400).nullable().optional(),
  invoiceEmail: z.string().trim().email('Email nhận hóa đơn không hợp lệ.').max(200).nullable().optional(),
});

function refineBuyerVatInfo(
  value: z.infer<typeof BuyerVatInfoBaseSchema>,
  ctx: z.RefinementCtx,
): void {
  const rawTaxCode = value.taxCode?.trim() ?? '';

  if (value.buyerType === BuyerVatType.CORPORATE) {
    if (!rawTaxCode) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['taxCode'],
        message: 'Doanh nghiệp bắt buộc nhập Mã số thuế Việt Nam (10 số hoặc 10-3 số).',
      });
    } else {
      const check = validateVietnamTaxCode(rawTaxCode);
      if (!check.valid) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['taxCode'],
          message: check.error ?? 'Mã số thuế Việt Nam không hợp lệ.',
        });
      }
    }

    if (!value.companyName || value.companyName.trim().length < 2) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['companyName'],
        message: 'Doanh nghiệp bắt buộc nhập tên công ty trên hóa đơn VAT.',
      });
    }
  } else if (rawTaxCode) {
    const check = validateVietnamTaxCode(rawTaxCode);
    if (!check.valid) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['taxCode'],
        message: check.error ?? 'Mã số thuế cá nhân không hợp lệ.',
      });
    }
  }
}

export const BuyerVatInfoSchema = BuyerVatInfoBaseSchema.superRefine(refineBuyerVatInfo);
export type BuyerVatInfo = z.infer<typeof BuyerVatInfoSchema>;
export type BuyerVatInfoDto = BuyerVatInfo;
export type BuyerVatInfoDTO = BuyerVatInfo;

// ----------------------------------------------------------------------------
// 6. Purchase Receipts DTO & Public HMAC Verify Response Schemas
// ----------------------------------------------------------------------------

export const PaymentReceiptLineItemSchema = z.object({
  orderItemId: z.string().min(1).optional(),
  skuCode: z.string().min(1).optional(),
  productName: z.string().min(1),
  colorName: z.string().optional(),
  sizeCode: z.string().optional(),
  unit: z.string().min(1).optional(),
  qty: z.number().int().positive(),
  unitPriceVnd: z.number().int().nonnegative(),
  discountVnd: z.number().int().nonnegative().optional(),
  allocatedDiscountVnd: z.number().int().nonnegative().optional(),
  lineTotalVnd: z.number().int(),
});
export type PaymentReceiptLineItem = z.infer<typeof PaymentReceiptLineItemSchema>;

export const TryVibeReceiptSnapshotSchema = z
  .object({
    brandDisplayName: z.string().min(1).default('TRYVIBE FASHION STORE'),
    sellerLegalName: z.string().min(1).optional(),
    sellerTaxCode: z.string().min(1).optional(),
    sellerAddress: z.string().nullable().optional(),
    sellerHotline: z.string().nullable().optional(),
    sellerEmail: z.string().nullable().optional(),
    receiptNumber: z.string().min(1).optional(),
    receiptType: ReceiptTypeSchema.optional(),
    receiptYear: z.number().int().positive().nullable().optional(),
    seqNo: z.number().int().nonnegative().nullable().optional(),
    parentReceiptId: z.string().min(1).nullable().optional(),
    parentReceiptNumber: z.string().min(1).nullable().optional(),
    orderId: z.string().min(1).optional(),
    orderCode: z.string().min(1).optional(),
    orderChannel: z.string().min(1).nullable().optional(),
    cashierDisplayName: z.string().min(1).nullable().optional(),
    verificationShortCode: z.string().min(1).nullable().optional(),
    hasCorporateBuyer: z.boolean().optional(),
    buyerName: z.string().nullable().optional(),
    buyerCompanyName: z.string().nullable().optional(),
    buyerTaxCode: z.string().nullable().optional(),
    buyerPhone: z.string().nullable().optional(),
    buyerEmail: z.string().nullable().optional(),
    buyerAddress: z.string().nullable().optional(),
    items: z.array(PaymentReceiptLineItemSchema).optional(),
    subtotalVnd: z.number().int().optional(),
    subtotalBeforeVatVnd: z.number().int().nullable().optional(),
    vatRatePct: z.number().min(0).max(20).nullable().optional(),
    vatAmountVnd: z.number().int().nullable().optional(),
    discountVnd: z.number().int().nonnegative().optional(),
    comboDiscountVnd: z.number().int().nonnegative().optional(),
    voucherDiscountVnd: z.number().int().nonnegative().optional(),
    loyaltyDiscountVnd: z.number().int().nonnegative().optional(),
    shippingFeeVnd: z.number().int().nonnegative().optional(),
    grandTotalVnd: z.number().int().optional(),
    amountInWordsVi: z.string().optional(),
  })
  .passthrough();
export type TryVibeReceiptSnapshot = z.infer<typeof TryVibeReceiptSnapshotSchema>;

export const PaymentReceiptDtoSchema = z.object({
  id: z.string().min(1),
  receiptNumber: z.string().min(1),
  receiptYear: z.number().int().positive().nullable().optional(),
  seqNo: z.number().int().nonnegative().nullable().optional(),
  parentReceiptId: z.string().min(1).nullable().optional(),
  parentReceiptNumber: z.string().min(1).nullable().optional(),
  orderId: z.string().min(1),
  orderCode: z.string().min(1),
  orderChannel: z.string().min(1).nullable().optional(),
  cashierDisplayName: z.string().min(1).nullable().optional(),
  verificationShortCode: z.string().min(1).nullable().optional(),
  hasCorporateBuyer: z.boolean().optional(),
  buyerCompanyName: z.string().nullable().optional(),
  buyerTaxCode: z.string().nullable().optional(),
  paymentTxId: z.string().nullable().optional(),
  rmaId: z.string().nullable().optional(),
  receiptType: ReceiptTypeSchema,
  subtotalBeforeVatVnd: z.number().int().nullable().optional(),
  vatRatePct: z.number().min(0).max(20).nullable().optional(),
  vatAmountVnd: z.number().int().nullable().optional(),
  discountVnd: z.number().int().nonnegative().optional(),
  comboDiscountVnd: z.number().int().nonnegative().optional(),
  voucherDiscountVnd: z.number().int().nonnegative().optional(),
  loyaltyDiscountVnd: z.number().int().nonnegative().optional(),
  shippingFeeVnd: z.number().int().nonnegative().optional(),
  amountVnd: z.number().int(),
  amountInWordsVi: z.string().optional(),
  paymentMethod: z.string().min(1),
  paidAt: z.string(),
  snapshot: z.record(z.unknown()).optional(),
  pdfObjectKey: z.string().nullable().optional(),
  pdfUrl: z.string().nullable().optional(),
  hmacSignature: z.string().optional(),
  publicVerifyToken: z.string().min(1),
  publicVerifyUrl: z.string().nullable().optional(),
  createdAt: z.string(),
});
export const PaymentReceiptDTOSchema = PaymentReceiptDtoSchema;
export type PaymentReceiptDTO = z.infer<typeof PaymentReceiptDtoSchema>;
export type PaymentReceiptDto = PaymentReceiptDTO;

export const PublicReceiptVerifyResponseSchema = z.object({
  valid: z.boolean(),
  signatureVerified: z.boolean(),
  receiptId: z.string().min(1).optional(),
  receiptNumber: z.string().min(1),
  receiptYear: z.number().int().positive().nullable().optional(),
  seqNo: z.number().int().nonnegative().nullable().optional(),
  parentReceiptId: z.string().min(1).nullable().optional(),
  parentReceiptNumber: z.string().min(1).nullable().optional(),
  receiptType: ReceiptTypeSchema,
  orderCode: z.string().min(1),
  orderChannel: z.string().min(1).nullable().optional(),
  cashierDisplayName: z.string().min(1).nullable().optional(),
  verificationShortCode: z.string().min(1).nullable().optional(),
  hasCorporateBuyer: z.boolean().optional(),
  buyerCompanyName: z.string().nullable().optional(),
  buyerTaxCode: z.string().nullable().optional(),
  amountVnd: z.number().int(),
  amountInWordsVi: z.string().optional(),
  currency: z.literal('VND').default('VND'),
  paymentMethod: z.string().min(1),
  paidAt: z.string(),
  sellerName: z.string().min(1),
  sellerTaxCode: z.string().min(1),
  sellerAddress: z.string().nullable().optional(),
  maskedBuyerName: z.string().nullable().optional(),
  maskedPhone: z.string().nullable().optional(),
  maskedEmail: z.string().nullable().optional(),
  maskedAddress: z.string().nullable().optional(),
  subtotalVnd: z.number().int().nonnegative().optional(),
  subtotalBeforeVatVnd: z.number().int().nullable().optional(),
  vatRatePct: z.number().min(0).max(20).nullable().optional(),
  vatAmountVnd: z.number().int().nullable().optional(),
  discountVnd: z.number().int().nonnegative().optional(),
  comboDiscountVnd: z.number().int().nonnegative().optional(),
  voucherDiscountVnd: z.number().int().nonnegative().optional(),
  loyaltyDiscountVnd: z.number().int().nonnegative().optional(),
  shippingFeeVnd: z.number().int().nonnegative().optional(),
  items: z.array(PaymentReceiptLineItemSchema).default([]),
  hmacFingerprint: z.string().optional(),
  pdfDownloadUrl: z.string().nullable().optional(),
  verifiedAt: z.string(),
});
export type PublicReceiptVerifyResponse = z.infer<typeof PublicReceiptVerifyResponseSchema>;
export type PublicReceiptVerifyResponseDto = PublicReceiptVerifyResponse;
export type PublicReceiptVerifyResponseDTO = PublicReceiptVerifyResponse;

// ----------------------------------------------------------------------------
// 7. Vietnam E-Invoice Series, Line Items, Invoice & Audit Log DTO Schemas
// ----------------------------------------------------------------------------

export const TT78_SERIES_SYMBOL_REGEX = /^[1-6][CK]\d{2}[A-Z0-9]{2,8}$/i;

export const EInvoiceSeriesDtoSchema = z.object({
  id: z.string().min(1),
  formCode: z.string().min(1).max(16),
  symbol: z.string().min(4).max(20),
  currentSeq: z.number().int().nonnegative(),
  maxSeq: z.number().int().positive().default(99_999_999),
  isActive: z.boolean(),
  provider: EInvoiceProviderSchema.default(EInvoiceProvider.SANDBOX_LOCAL),
  defaultVatRatePct: z.number().min(0).max(20).default(8),
  sellerLegalName: z.string().min(1),
  sellerTaxCode: z.string().min(10),
  sellerAddress: z.string().min(1),
  taxAuthorityRegNo: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string().optional(),
});
export type EInvoiceSeriesDTO = z.infer<typeof EInvoiceSeriesDtoSchema>;
export type EInvoiceSeriesDto = EInvoiceSeriesDTO;

export const CreateEInvoiceSeriesSchema = z.object({
  formCode: z.string().trim().min(1).max(16).default('1'),
  symbol: z
    .string()
    .trim()
    .min(4)
    .max(20)
    .regex(
      TT78_SERIES_SYMBOL_REGEX,
      'Ký hiệu hóa đơn phải theo chuẩn TT 78 (ví dụ: 1C26TTR, 1K26TTR).',
    ),
  provider: EInvoiceProviderSchema.default(EInvoiceProvider.SANDBOX_LOCAL),
  defaultVatRatePct: z.coerce.number().min(0).max(20).default(8),
  sellerLegalName: z.string().trim().min(2).max(240),
  sellerTaxCode: z
    .string()
    .trim()
    .min(10)
    .max(32)
    .refine((val) => validateVietnamTaxCode(val).valid, {
      message: 'Mã số thuế người bán không hợp lệ (phải gồm 10 số hoặc 10-3 số).',
    }),
  sellerAddress: z.string().trim().min(2).max(400),
  taxAuthorityRegNo: z.string().trim().max(120).nullable().optional(),
  isActive: z.boolean().default(true),
  startSeq: z.coerce.number().int().nonnegative().max(99_999_998).default(0),
});
export type CreateEInvoiceSeriesInput = z.infer<typeof CreateEInvoiceSeriesSchema>;
export type CreateEInvoiceSeriesDto = CreateEInvoiceSeriesInput;
export type CreateEInvoiceSeriesDTO = CreateEInvoiceSeriesInput;

export const EInvoiceItemDtoSchema = z.object({
  id: z.string().min(1).optional(),
  einvoiceId: z.string().min(1).optional(),
  lineNumber: z.number().int().positive(),
  orderItemId: z.string().nullable().optional(),
  skuId: z.string().nullable().optional(),
  skuCode: z.string().nullable().optional(),
  itemName: z.string().min(1),
  unit: z.string().min(1).default('Chiếc'),
  uom: z.string().min(1).optional(),
  qty: z.number().int(),
  unitPriceBeforeVatVnd: z.number().int(),
  discountAllocatedVnd: z.number().int().default(0),
  voucherDiscountAllocatedVnd: z.number().int().optional(),
  comboDiscountAllocatedVnd: z.number().int().optional(),
  loyaltyDiscountAllocatedVnd: z.number().int().optional(),
  subtotalBeforeVatVnd: z.number().int(),
  netAmountBeforeVatVnd: z.number().int().optional(),
  vatRatePct: z.number().min(0).max(20),
  vatAmountVnd: z.number().int(),
  lineTotalVnd: z.number().int(),
});
export type EInvoiceItemDTO = z.infer<typeof EInvoiceItemDtoSchema>;
export type EInvoiceItemDto = EInvoiceItemDTO;

export const EInvoiceDtoSchema = z.object({
  id: z.string().min(1),
  seriesId: z.string().min(1).nullable().optional(),
  orderId: z.string().min(1),
  orderCode: z.string().min(1),
  rmaId: z.string().nullable().optional(),
  parentEinvoiceId: z.string().nullable().optional(),
  parentSymbol: z.string().nullable().optional(),
  parentInvoiceNumber: z.string().nullable().optional(),
  parentIssuedAt: z.string().nullable().optional(),
  invoiceKind: EInvoiceKindSchema,
  formCode: z.string().min(1),
  symbol: z.string().min(1),
  invoiceNumber: z.string().nullable(),
  status: EInvoiceStatusSchema,
  buyerType: BuyerVatTypeSchema,
  buyerTaxCode: z.string().nullable().optional(),
  buyerCompanyName: z.string().nullable().optional(),
  buyerFullName: z.string().nullable().optional(),
  buyerAddress: z.string().nullable().optional(),
  buyerEmail: z.string().nullable().optional(),
  currency: z.literal('VND').default('VND'),
  subtotalBeforeVatVnd: z.number().int(),
  discountTotalVnd: z.number().int().default(0),
  shippingFeeBeforeVatVnd: z.number().int().default(0),
  vatRatePct: z.number().min(0).max(20),
  vatAmountVnd: z.number().int(),
  grandTotalVnd: z.number().int(),
  grandTotalWordsVi: z.string().optional(),
  cqtCode: z.string().nullable().optional(),
  lookupCode: z.string().nullable().optional(),
  provider: EInvoiceProviderSchema,
  providerInvoiceId: z.string().nullable().optional(),
  xmlObjectKey: z.string().nullable().optional(),
  pdfObjectKey: z.string().nullable().optional(),
  xmlSha256: z.string().nullable().optional(),
  pdfUrl: z.string().nullable().optional(),
  xmlUrl: z.string().nullable().optional(),
  form04ssRef: z.string().nullable().optional(),
  adjustmentReason: z.string().nullable().optional(),
  issuedAt: z.string().nullable().optional(),
  cqtSignedAt: z.string().nullable().optional(),
  sentAt: z.string().nullable().optional(),
  items: z.array(EInvoiceItemDtoSchema).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type EInvoiceDTO = z.infer<typeof EInvoiceDtoSchema>;
export type EInvoiceDto = EInvoiceDTO;

export interface ParsedSupplierEinvoiceXml {
  valid: boolean;
  errors: string[];
  invoiceNumber: string | null;
  invoiceSymbol: string | null;
  invoiceDate: string | null;
  sellerTaxCode: string | null;
  sellerTaxCodeValid: boolean;
  sellerName: string | null;
  buyerTaxCode: string | null;
  subtotalVnd: number | null;
  vatRatePct: number | null;
  vatAmountVnd: number | null;
  totalAmountVnd: number | null;
  parsed: TT78ParsedInvoice | null;
}

/**
 * Architecture v9.0 (Stage 7.3 — Reusable Circular 78 XML Parser for Admin Inbound AP):
 * Parses a supplier VAT E-Invoice XML file (Circular 78/2021/TT-BTC), validates seller MST
 * and structural totals, and extracts fields ready for 3-Way Match (`PO <-> GRN <-> Invoice`).
 */
export function parseSupplierEinvoiceXml(xml: string): ParsedSupplierEinvoiceXml {
  const validation = validateTT78Xml(xml);
  const parsed = validation.parsed;
  const sellerMstCheck = parsed?.sellerTaxCode
    ? validateVietnamTaxCode(parsed.sellerTaxCode)
    : { valid: false, normalized: '' };
  const primaryVatRate =
    parsed?.items.find((it) => it.vatRatePct !== null)?.vatRatePct ??
    (parsed?.subtotalBeforeVatVnd &&
    parsed.vatAmountVnd !== null &&
    parsed.subtotalBeforeVatVnd > 0
      ? Math.round((parsed.vatAmountVnd / parsed.subtotalBeforeVatVnd) * 100)
      : 8);

  return {
    valid: validation.valid,
    errors: validation.errors,
    invoiceNumber: parsed?.invoiceNumber ?? null,
    invoiceSymbol: parsed?.symbol ?? null,
    invoiceDate: parsed?.issuedDate ?? null,
    sellerTaxCode: sellerMstCheck.normalized || (parsed?.sellerTaxCode ?? null),
    sellerTaxCodeValid: sellerMstCheck.valid,
    sellerName: parsed?.sellerName ?? null,
    buyerTaxCode: parsed?.buyerTaxCode ?? null,
    subtotalVnd: parsed?.subtotalBeforeVatVnd ?? null,
    vatRatePct: primaryVatRate,
    vatAmountVnd: parsed?.vatAmountVnd ?? null,
    totalAmountVnd: parsed?.grandTotalVnd ?? null,
    parsed,
  };
}

export const EInvoiceAuditLogDtoSchema = z.object({
  id: z.string().min(1),
  einvoiceId: z.string().min(1),
  action: z.string().min(1),
  fromStatus: EInvoiceStatusSchema.nullable().optional(),
  toStatus: EInvoiceStatusSchema.nullable().optional(),
  actorId: z.string().nullable().optional(),
  actorRole: z.string().nullable().optional(),
  xmlSha256: z.string().nullable().optional(),
  providerPayloadSummary: z.record(z.unknown()).nullable().optional(),
  note: z.string().nullable().optional(),
  createdAt: z.string(),
});
export type EInvoiceAuditLogDTO = z.infer<typeof EInvoiceAuditLogDtoSchema>;
export type EInvoiceAuditLogDto = EInvoiceAuditLogDTO;

// ----------------------------------------------------------------------------
// 8. Customer & Admin E-Invoice Action Request Schemas
// ----------------------------------------------------------------------------

export const CustomerRequestEInvoiceSchema = BuyerVatInfoBaseSchema.extend({
  note: z.string().trim().max(500).nullable().optional(),
}).superRefine(refineBuyerVatInfo);
export type CustomerRequestEInvoiceInput = z.infer<typeof CustomerRequestEInvoiceSchema>;
export type CustomerRequestEInvoiceDto = CustomerRequestEInvoiceInput;
export type CustomerRequestEInvoiceDTO = CustomerRequestEInvoiceInput;

export const AdminIssueEInvoiceSchema = z.object({
  seriesId: z.string().min(1).optional(),
  vatRatePct: z.coerce.number().min(0).max(20).optional(),
  buyerVatInfo: BuyerVatInfoSchema.optional(),
  note: z.string().trim().max(500).optional(),
  sendEmailImmediately: z.boolean().default(true),
});
export type AdminIssueEInvoiceInput = z.infer<typeof AdminIssueEInvoiceSchema>;
export type AdminIssueEInvoiceDto = AdminIssueEInvoiceInput;
export type AdminIssueEInvoiceDTO = AdminIssueEInvoiceInput;

export const AdminAdjustEInvoiceLineSchema = z.object({
  orderItemId: z.string().nullable().optional(),
  skuCode: z.string().nullable().optional(),
  itemName: z.string().trim().min(1).max(240),
  unit: z.string().trim().min(1).max(32).default('Chiếc'),
  qty: z.coerce.number().int(),
  unitPriceBeforeVatVnd: z.coerce.number().int().optional(),
  grossAmountVnd: z.coerce.number().int().optional(),
  vatRatePct: z.coerce.number().min(0).max(20).optional(),
});
export type AdminAdjustEInvoiceLineInput = z.infer<typeof AdminAdjustEInvoiceLineSchema>;

export const AdminAdjustEInvoiceSchema = z.object({
  direction: z.enum(['DECREASE', 'INCREASE']).default('DECREASE'),
  invoiceKind: z
    .enum([EInvoiceKind.ADJUSTMENT_DECREASE, EInvoiceKind.ADJUSTMENT_INCREASE])
    .optional(),
  reason: z.string().trim().min(3).max(500),
  rmaId: z.string().min(1).nullable().optional(),
  adjustmentAmountVnd: z.coerce.number().int().positive().optional(),
  seriesId: z.string().min(1).optional(),
  items: z.array(AdminAdjustEInvoiceLineSchema).min(1).max(100).optional(),
  note: z.string().trim().max(500).optional(),
});
export type AdminAdjustEInvoiceInput = z.infer<typeof AdminAdjustEInvoiceSchema>;
export type AdminAdjustEInvoiceDto = AdminAdjustEInvoiceInput;
export type AdminAdjustEInvoiceDTO = AdminAdjustEInvoiceInput;

export const AdminReplaceEInvoiceLineSchema = z.object({
  orderItemId: z.string().nullable().optional(),
  skuCode: z.string().nullable().optional(),
  itemName: z.string().trim().min(1).max(240),
  unit: z.string().trim().min(1).max(32).default('Chiếc'),
  qty: z.coerce.number().int().positive(),
  grossAmountVnd: z.coerce.number().int().nonnegative(),
  discountVnd: z.coerce.number().int().nonnegative().default(0),
  vatRatePct: z.coerce.number().min(0).max(20).optional(),
});
export type AdminReplaceEInvoiceLineInput = z.infer<typeof AdminReplaceEInvoiceLineSchema>;

export const AdminReplaceEInvoiceSchema = z.object({
  reason: z.string().trim().min(3).max(500),
  buyerVatInfo: BuyerVatInfoSchema.optional(),
  vatRatePct: z.coerce.number().min(0).max(20).optional(),
  seriesId: z.string().min(1).optional(),
  items: z.array(AdminReplaceEInvoiceLineSchema).min(1).max(100).optional(),
  note: z.string().trim().max(500).optional(),
});
export type AdminReplaceEInvoiceInput = z.infer<typeof AdminReplaceEInvoiceSchema>;
export type AdminReplaceEInvoiceDto = AdminReplaceEInvoiceInput;
export type AdminReplaceEInvoiceDTO = AdminReplaceEInvoiceInput;

export const AdminCancelEInvoiceSchema = z.object({
  reason: z.string().trim().min(3).max(500),
  form04ssRef: z.string().trim().max(80).optional(),
  notifyTaxAuthority: z.boolean().default(true),
  note: z.string().trim().max(500).optional(),
});
export type AdminCancelEInvoiceInput = z.infer<typeof AdminCancelEInvoiceSchema>;
export type AdminCancelEInvoiceDto = AdminCancelEInvoiceInput;
export type AdminCancelEInvoiceDTO = AdminCancelEInvoiceInput;

export const AdminReceiptsQuerySchema = z.object({
  orderCode: z.string().trim().optional(),
  receiptType: ReceiptTypeSchema.optional(),
  q: z.string().trim().optional(),
  dateFrom: z.string().trim().optional(),
  dateTo: z.string().trim().optional(),
  page: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().positive().max(200).optional(),
});
export type AdminReceiptsQuery = z.infer<typeof AdminReceiptsQuerySchema>;

export const AdminEInvoicesQuerySchema = z.object({
  orderCode: z.string().trim().optional(),
  status: EInvoiceStatusSchema.optional(),
  invoiceKind: EInvoiceKindSchema.optional(),
  buyerTaxCode: z.string().trim().optional(),
  symbol: z.string().trim().optional(),
  q: z.string().trim().optional(),
  dateFrom: z.string().trim().optional(),
  dateTo: z.string().trim().optional(),
  page: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().positive().max(200).optional(),
});
export type AdminEInvoicesQuery = z.infer<typeof AdminEInvoicesQuerySchema>;
