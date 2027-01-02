import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import * as QRCode from 'qrcode';
import {
  escapeXml,
  formatReceiptVerificationShortCode,
  readVndToVietnameseWords,
} from '@atelier/contracts';

/**
 * Branded TryVibe Fashion Store Vector `%PDF-1.4` Engine with 100% Embedded Vietnamese
 * Unicode TrueType (`/Type0` + `/CIDFontType2` + `/Identity-H` + `/ToUnicode` CMap).
 *
 * Design & Legal Rules:
 * - Zero `toPdfAscii()` accent stripping: renders crisp selectable Vietnamese diacritics
 *   across Windows, macOS, and Linux Docker (`BeVietnamPro-Regular.ttf` & `BeVietnamPro-Bold.ttf`).
 * - Cream paper `#FAF7F0` + double metallic gold border (`#C5A059` / `#8C6D3F`) + `[TV]` gold badge
 *   + `TRYVIBE FASHION STORE`.
 * - ZERO `1C26TTR` or `Mẫu số: 1/001` anywhere on `BL-...` receipts (`Mã đơn hàng: ORD-...` instead).
 * - Auto-hides corporate `Đơn vị (Company)` & `Mã số thuế` row for personal retail buyers.
 * - Decomposes VAT backwards from authoritative `amountVnd` (`paid_amount_vnd`) so
 *   `TỔNG CỘNG THANH TOÁN === amountVnd` (`0₫` discrepancy) + `Số tiền bằng chữ`.
 * - Bottom-left ISO/IEC 18004 vector QR (`{STOREFRONT_PUBLIC_URL}/bien-lai/{token}`) + `TV-HMAC-...`;
 *   bottom-right electronic confirmation, `Hệ thống TryVibe Online` (or POS cashier), and vector red
 *   circular stamp (`ĐÃ THU TIỀN` or `ĐÃ HOÀN TIỀN`).
 */

const QR_QUIET_ZONE_MODULES = 4;
const BEZIER_CIRCLE_KAPPA = 0.5522847498;

interface ParsedTrueTypeFont {
  fontName: string;
  rawLength: number;
  compressedData: Buffer;
  unitsPerEm: number;
  bbox: [number, number, number, number];
  ascent: number;
  descent: number;
  capHeight: number;
  stemV: number;
  glyphAdvance1000: Uint16Array;
  unicodeToGid: Map<number, number>;
}

function readTtfTableDirectory(buf: Buffer): Map<string, { offset: number; length: number }> {
  const numTables = buf.readUInt16BE(4);
  const map = new Map<string, { offset: number; length: number }>();
  for (let i = 0; i < numTables; i += 1) {
    const base = 12 + i * 16;
    const tag = buf.toString('ascii', base, base + 4);
    const offset = buf.readUInt32BE(base + 8);
    const length = buf.readUInt32BE(base + 12);
    map.set(tag, { offset, length });
  }
  return map;
}

function parseCmapFormat4(buf: Buffer, subOff: number): Map<number, number> {
  const map = new Map<number, number>();
  const segCountX2 = buf.readUInt16BE(subOff + 6);
  const segCount = segCountX2 >> 1;
  const endCodeBase = subOff + 14;
  const startCodeBase = endCodeBase + segCountX2 + 2;
  const idDeltaBase = startCodeBase + segCountX2;
  const idRangeOffsetBase = idDeltaBase + segCountX2;

  for (let i = 0; i < segCount; i += 1) {
    const endCode = buf.readUInt16BE(endCodeBase + i * 2);
    const startCode = buf.readUInt16BE(startCodeBase + i * 2);
    if (startCode === 0xffff && endCode === 0xffff) {
      break;
    }
    const idDelta = buf.readInt16BE(idDeltaBase + i * 2);
    const roAddr = idRangeOffsetBase + i * 2;
    const idRangeOffset = buf.readUInt16BE(roAddr);

    for (let code = startCode; code <= endCode; code += 1) {
      let gid = 0;
      if (idRangeOffset === 0) {
        gid = (code + idDelta) & 0xffff;
      } else {
        const glyphIdxAddr = roAddr + idRangeOffset + (code - startCode) * 2;
        if (glyphIdxAddr + 2 <= buf.length) {
          const rawGid = buf.readUInt16BE(glyphIdxAddr);
          gid = rawGid === 0 ? 0 : (rawGid + idDelta) & 0xffff;
        }
      }
      if (gid !== 0) {
        map.set(code, gid);
      }
    }
  }
  return map;
}

function parseTrueTypeFontBuffer(buf: Buffer, fontName: string, stemV: number): ParsedTrueTypeFont {
  const tables = readTtfTableDirectory(buf);
  const head = tables.get('head');
  const hhea = tables.get('hhea');
  const maxp = tables.get('maxp');
  const hmtx = tables.get('hmtx');
  const cmap = tables.get('cmap');
  const os2 = tables.get('OS/2');

  if (!head || !hhea || !maxp || !hmtx || !cmap) {
    throw new Error(`Bundled TrueType font ${fontName} is missing required OpenType tables.`);
  }

  const unitsPerEm = buf.readUInt16BE(head.offset + 18) || 1000;
  const scale = 1000 / unitsPerEm;
  const xMin = Math.round(buf.readInt16BE(head.offset + 36) * scale);
  const yMin = Math.round(buf.readInt16BE(head.offset + 38) * scale);
  const xMax = Math.round(buf.readInt16BE(head.offset + 40) * scale);
  const yMax = Math.round(buf.readInt16BE(head.offset + 42) * scale);

  const ascent = Math.round(buf.readInt16BE(hhea.offset + 4) * scale);
  const descent = Math.round(buf.readInt16BE(hhea.offset + 6) * scale);
  const numberOfHMetrics = buf.readUInt16BE(hhea.offset + 34);
  const numGlyphs = buf.readUInt16BE(maxp.offset + 4);

  let capHeight = Math.round(ascent * 0.72);
  if (os2 && os2.length >= 90) {
    const version = buf.readUInt16BE(os2.offset);
    if (version >= 2) {
      const rawCap = buf.readInt16BE(os2.offset + 88);
      if (rawCap > 0) {
        capHeight = Math.round(rawCap * scale);
      }
    }
  }

  const glyphAdvance1000 = new Uint16Array(Math.max(1, numGlyphs));
  let lastAdvance = 600;
  for (let gid = 0; gid < numGlyphs; gid += 1) {
    if (gid < numberOfHMetrics) {
      const rawAdv = buf.readUInt16BE(hmtx.offset + gid * 4);
      lastAdvance = Math.max(0, Math.round(rawAdv * scale));
    }
    glyphAdvance1000[gid] = lastAdvance;
  }

  // Locate Windows Unicode BMP (3,1) or Unicode (0,*) Format 4 cmap subtable
  const numCmapSubtables = buf.readUInt16BE(cmap.offset + 2);
  let chosenFormat4Offset = -1;
  for (let i = 0; i < numCmapSubtables; i += 1) {
    const recBase = cmap.offset + 4 + i * 8;
    const platformId = buf.readUInt16BE(recBase);
    const encodingId = buf.readUInt16BE(recBase + 2);
    const subOff = cmap.offset + buf.readUInt32BE(recBase + 4);
    const fmt = buf.readUInt16BE(subOff);
    if (fmt === 4) {
      if (platformId === 3 && encodingId === 1) {
        chosenFormat4Offset = subOff;
        break;
      }
      if (platformId === 0 && chosenFormat4Offset < 0) {
        chosenFormat4Offset = subOff;
      }
    }
  }
  if (chosenFormat4Offset < 0) {
    throw new Error(`Bundled TrueType font ${fontName} has no Unicode BMP Format 4 cmap.`);
  }

  const unicodeToGid = parseCmapFormat4(buf, chosenFormat4Offset);

  return {
    fontName,
    rawLength: buf.length,
    compressedData: zlib.deflateSync(buf, { level: 6 }),
    unitsPerEm,
    bbox: [xMin, yMin, xMax, yMax],
    ascent,
    descent,
    capHeight,
    stemV,
    glyphAdvance1000,
    unicodeToGid,
  };
}

let cachedFonts: { regular: ParsedTrueTypeFont; bold: ParsedTrueTypeFont } | null = null;

function resolveBundledFontPath(fileName: string): string {
  const candidates = [
    path.resolve(__dirname, '../../assets/fonts', fileName),
    path.resolve(process.cwd(), 'assets/fonts', fileName),
    path.resolve(process.cwd(), 'services/payment-promo/assets/fonts', fileName),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(`TryVibe bundled Vietnamese TrueType font not found: ${fileName}`);
}

function getTryVibeFonts(): { regular: ParsedTrueTypeFont; bold: ParsedTrueTypeFont } {
  if (cachedFonts) {
    return cachedFonts;
  }
  const regularBuf = fs.readFileSync(resolveBundledFontPath('BeVietnamPro-Regular.ttf'));
  const boldBuf = fs.readFileSync(resolveBundledFontPath('BeVietnamPro-Bold.ttf'));
  cachedFonts = {
    regular: parseTrueTypeFontBuffer(regularBuf, 'BeVietnamPro-Regular', 80),
    bold: parseTrueTypeFontBuffer(boldBuf, 'BeVietnamPro-Bold', 132),
  };
  return cachedFonts;
}

class FontUsageTracker {
  public readonly usedGidToCodePoint = new Map<number, number>();

  constructor(public readonly font: ParsedTrueTypeFont) {}

  private resolveCharGid(codePoint: number): { gid: number; mappedCodePoint: number } {
    const direct = this.font.unicodeToGid.get(codePoint);
    if (direct !== undefined) {
      return { gid: direct, mappedCodePoint: codePoint };
    }
    // Graceful typographic fallbacks for non-BMP or rare symbols
    if (codePoint === 0x20ab) {
      // ₫ fallback to đ if ever missing
      const dStroke = this.font.unicodeToGid.get(0x0111);
      if (dStroke !== undefined) return { gid: dStroke, mappedCodePoint: 0x20ab };
    }
    if (codePoint === 0x2022 || codePoint === 0x00b7) {
      const hyphen = this.font.unicodeToGid.get(0x002d) ?? 0;
      return { gid: hyphen, mappedCodePoint: 0x002d };
    }
    const spaceGid = this.font.unicodeToGid.get(0x0020) ?? 0;
    return { gid: spaceGid, mappedCodePoint: 0x0020 };
  }

  encodeHexText(rawText: string): string {
    const normalized = String(rawText ?? '')
      .normalize('NFC')
      .replace(/[\r\n\t]+/g, ' ');
    let hex = '';
    for (const ch of normalized) {
      const cp = ch.codePointAt(0) ?? 0x0020;
      const { gid, mappedCodePoint } = this.resolveCharGid(cp);
      if (!this.usedGidToCodePoint.has(gid)) {
        this.usedGidToCodePoint.set(gid, mappedCodePoint);
      }
      hex += gid.toString(16).toUpperCase().padStart(4, '0');
    }
    return `<${hex}>`;
  }

  measureTextPt(rawText: string, fontSizePt: number): number {
    const normalized = String(rawText ?? '')
      .normalize('NFC')
      .replace(/[\r\n\t]+/g, ' ');
    let sum1000 = 0;
    for (const ch of normalized) {
      const cp = ch.codePointAt(0) ?? 0x0020;
      const { gid } = this.resolveCharGid(cp);
      sum1000 += this.font.glyphAdvance1000[gid] ?? 550;
    }
    return (sum1000 * fontSizePt) / 1000;
  }

  wrapText(rawText: string, fontSizePt: number, maxWidthPt: number, maxLines: number): string[] {
    const clean = String(rawText ?? '')
      .normalize('NFC')
      .replace(/\s+/g, ' ')
      .trim();
    if (!clean) {
      return [''];
    }
    const words = clean.split(' ');
    const lines: string[] = [];
    let current = '';

    for (let i = 0; i < words.length; i += 1) {
      const word = words[i]!;
      const candidate = current ? `${current} ${word}` : word;
      if (!current || this.measureTextPt(candidate, fontSizePt) <= maxWidthPt) {
        current = candidate;
      } else {
        if (lines.length >= maxLines - 1) {
          // Last allowed line: fit as much as possible + ellipsis
          let fitted = current;
          const rest = words.slice(i).join(' ');
          for (const ch of ` ${rest}`) {
            if (this.measureTextPt(`${fitted}${ch}…`, fontSizePt) <= maxWidthPt) {
              fitted += ch;
            } else {
              break;
            }
          }
          lines.push(`${fitted.trimEnd()}…`);
          current = '';
          break;
        }
        lines.push(current);
        current = word;
      }
    }

    if (current && lines.length < maxLines) {
      if (this.measureTextPt(current, fontSizePt) <= maxWidthPt) {
        lines.push(current);
      } else {
        let fitted = '';
        for (const ch of current) {
          if (this.measureTextPt(`${fitted}${ch}…`, fontSizePt) <= maxWidthPt) {
            fitted += ch;
          } else {
            break;
          }
        }
        lines.push(`${fitted}…`);
      }
    }

    return lines.length > 0 ? lines : [''];
  }

  buildWidthsArrayPdf(): string {
    const entries = [...this.usedGidToCodePoint.keys()].sort((a, b) => a - b);
    if (entries.length === 0) {
      return '[]';
    }
    const parts = entries.map(
      (gid) => `${gid} [${this.font.glyphAdvance1000[gid] ?? 550}]`,
    );
    return `[ ${parts.join(' ')} ]`;
  }

  buildToUnicodeCMap(): string {
    const sorted = [...this.usedGidToCodePoint.entries()].sort((a, b) => a[0] - b[0]);
    const chunks: string[] = [];
    for (let i = 0; i < sorted.length; i += 100) {
      const slice = sorted.slice(i, i + 100);
      const lines = slice.map(([gid, cp]) => {
        const gidHex = gid.toString(16).toUpperCase().padStart(4, '0');
        const utf16Hex = cp.toString(16).toUpperCase().padStart(4, '0');
        return `<${gidHex}> <${utf16Hex}>`;
      });
      chunks.push(`${slice.length} beginbfchar\n${lines.join('\n')}\nendbfchar`);
    }

    return [
      '/CIDInit /ProcSet findresource begin',
      '12 dict begin',
      'begincmap',
      '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
      '/CMapName /Adobe-Identity-UCS def',
      '/CMapType 2 def',
      '1 begincodespacerange',
      '<0000> <FFFF>',
      'endcodespacerange',
      ...chunks,
      'endcmap',
      'CMapName currentdict /CMap defineresource pop',
      'end',
      'end',
    ].join('\n');
  }
}

function rgbFill(hex: string): string {
  const clean = hex.replace('#', '');
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  return `${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} rg`;
}

function rgbStroke(hex: string): string {
  const clean = hex.replace('#', '');
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  return `${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} RG`;
}

function buildRoundedRectPath(x: number, y: number, w: number, h: number, r: number): string {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  const c = radius * BEZIER_CIRCLE_KAPPA;
  const x0 = x;
  const y0 = y;
  const x1 = x + w;
  const y1 = y + h;
  return [
    `${(x0 + radius).toFixed(2)} ${y0.toFixed(2)} m`,
    `${(x1 - radius).toFixed(2)} ${y0.toFixed(2)} l`,
    `${(x1 - radius + c).toFixed(2)} ${y0.toFixed(2)} ${x1.toFixed(2)} ${(y0 + radius - c).toFixed(2)} ${x1.toFixed(2)} ${(y0 + radius).toFixed(2)} c`,
    `${x1.toFixed(2)} ${(y1 - radius).toFixed(2)} l`,
    `${x1.toFixed(2)} ${(y1 - radius + c).toFixed(2)} ${(x1 - radius + c).toFixed(2)} ${y1.toFixed(2)} ${(x1 - radius).toFixed(2)} ${y1.toFixed(2)} c`,
    `${(x0 + radius).toFixed(2)} ${y1.toFixed(2)} l`,
    `${(x0 + radius - c).toFixed(2)} ${y1.toFixed(2)} ${x0.toFixed(2)} ${(y1 - radius + c).toFixed(2)} ${x0.toFixed(2)} ${(y1 - radius).toFixed(2)} c`,
    `${x0.toFixed(2)} ${(y0 + radius).toFixed(2)} l`,
    `${x0.toFixed(2)} ${(y0 + radius - c).toFixed(2)} ${(x0 + radius - c).toFixed(2)} ${y0.toFixed(2)} ${(x0 + radius).toFixed(2)} ${y0.toFixed(2)} c`,
    'h',
  ].join(' ');
}

function buildCirclePath(cx: number, cy: number, r: number): string {
  const c = r * BEZIER_CIRCLE_KAPPA;
  return [
    `${(cx + r).toFixed(2)} ${cy.toFixed(2)} m`,
    `${(cx + r).toFixed(2)} ${(cy + c).toFixed(2)} ${(cx + c).toFixed(2)} ${(cy + r).toFixed(2)} ${cx.toFixed(2)} ${(cy + r).toFixed(2)} c`,
    `${(cx - c).toFixed(2)} ${(cy + r).toFixed(2)} ${(cx - r).toFixed(2)} ${(cy + c).toFixed(2)} ${(cx - r).toFixed(2)} ${cy.toFixed(2)} c`,
    `${(cx - r).toFixed(2)} ${(cy - c).toFixed(2)} ${(cx - c).toFixed(2)} ${(cy - r).toFixed(2)} ${cx.toFixed(2)} ${(cy - r).toFixed(2)} c`,
    `${(cx + c).toFixed(2)} ${(cy - r).toFixed(2)} ${(cx + r).toFixed(2)} ${(cy - c).toFixed(2)} ${(cx + r).toFixed(2)} ${cy.toFixed(2)} c`,
    'h',
  ].join(' ');
}

function renderIsoQrVectorOps(
  qrPayload: string,
  originX: number,
  originY: number,
  boxPt: number,
): { ops: string[]; version: number; moduleCount: number } {
  const qr = QRCode.create(qrPayload || 'https://tryvibe.vn/bien-lai', {
    errorCorrectionLevel: 'M',
  });
  const moduleCount = qr.modules.size;
  const totalMods = moduleCount + QR_QUIET_ZONE_MODULES * 2;
  const modPt = boxPt / totalMods;

  const ops: string[] = [];
  ops.push('1 1 1 rg');
  ops.push(`${originX.toFixed(2)} ${originY.toFixed(2)} ${boxPt.toFixed(2)} ${boxPt.toFixed(2)} re f`);
  ops.push(`${rgbStroke('#C5A059')} 0.75 w`);
  ops.push(`${originX.toFixed(2)} ${originY.toFixed(2)} ${boxPt.toFixed(2)} ${boxPt.toFixed(2)} re S`);

  ops.push(rgbFill('#1C1410'));
  for (let r = 0; r < moduleCount; r += 1) {
    let c = 0;
    while (c < moduleCount) {
      if (qr.modules.get(r, c)) {
        const startC = c;
        while (c < moduleCount && qr.modules.get(r, c)) {
          c += 1;
        }
        const x = originX + (QR_QUIET_ZONE_MODULES + startC) * modPt;
        const y = originY + boxPt - (QR_QUIET_ZONE_MODULES + r + 1) * modPt;
        const w = (c - startC) * modPt;
        ops.push(`${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${modPt.toFixed(2)} re f`);
      } else {
        c += 1;
      }
    }
  }

  return { ops, version: qr.version, moduleCount };
}

function formatVndDot(amountVnd: number, signedPrefix = ''): string {
  const rounded = Math.round(Number(amountVnd) || 0);
  const absFormatted = Math.abs(rounded)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const sign = signedPrefix || (rounded < 0 ? '-' : '');
  return `${sign}${absFormatted} ₫`;
}

function formatVietnamPaidAt(paidAtIso: string): string {
  const dt = new Date(paidAtIso);
  if (Number.isNaN(dt.getTime())) {
    return paidAtIso;
  }
  // Deterministic UTC+7 Vietnam wall-clock formatting: DD/MM/YYYY - HH:mm:ss
  const vnMs = dt.getTime() + 7 * 3600 * 1000;
  const vn = new Date(vnMs);
  const dd = String(vn.getUTCDate()).padStart(2, '0');
  const mm = String(vn.getUTCMonth() + 1).padStart(2, '0');
  const yyyy = String(vn.getUTCFullYear());
  const hh = String(vn.getUTCHours()).padStart(2, '0');
  const mi = String(vn.getUTCMinutes()).padStart(2, '0');
  const ss = String(vn.getUTCSeconds()).padStart(2, '0');
  return `${dd}/${mm}/${yyyy} - ${hh}:${mi}:${ss}`;
}

export function describeReceiptPaymentMethodVi(rawMethod: string): string {
  const upper = String(rawMethod ?? '')
    .trim()
    .toUpperCase();
  switch (upper) {
    case 'VIETQR':
    case 'SEPAY':
    case 'PAYOS':
      return 'Chuyển khoản ngân hàng (VietQR / NAPAS 247)';
    case 'VNPAY':
      return 'Cổng thanh toán điện tử VNPay';
    case 'MOMO':
      return 'Ví điện tử MoMo';
    case 'COD':
      return 'Thanh toán tiền mặt khi nhận hàng (COD)';
    case 'CASH':
      return 'Tiền mặt tại quầy cửa hàng (POS Cash)';
    case 'POS_CARD':
      return 'Thẻ ngân hàng tại quầy (POS Card)';
    case 'RMA_REFUND':
      return 'Hoàn tiền theo yêu cầu đổi trả (RMA)';
    default:
      return upper || 'Thanh toán điện tử';
  }
}

export interface TryVibeReceiptLineItemInput {
  skuCode?: string | null;
  itemName: string;
  colorName?: string | null;
  sizeCode?: string | null;
  unit?: string | null;
  qty: number;
  unitPriceVnd: number;
  lineTotalVnd: number;
}

export interface TryVibeReceiptPdfInput {
  receiptNumber: string;
  receiptYear?: number | null;
  seqNo?: number | null;
  parentReceiptNumber?: string | null;
  receiptType: 'PAYMENT' | 'COD_COLLECTED' | 'REFUND_VOUCHER';
  orderCode: string;
  orderChannel?: string | null;
  cashierDisplayName?: string | null;
  paymentMethod: string;
  amountVnd: number;
  amountInWordsVi?: string | null;
  paidAtIso: string;
  buyerName?: string | null;
  buyerEmail?: string | null;
  buyerPhone?: string | null;
  buyerAddress?: string | null;
  hasCorporateBuyer?: boolean;
  buyerCompanyName?: string | null;
  buyerTaxCode?: string | null;
  providerTxId?: string | null;
  subtotalVnd?: number;
  subtotalBeforeVatVnd?: number | null;
  vatRatePct?: number | null;
  vatAmountVnd?: number | null;
  discountVnd?: number;
  comboDiscountVnd?: number;
  voucherDiscountVnd?: number;
  loyaltyDiscountVnd?: number;
  shippingFeeVnd?: number;
  verifyUrl: string;
  hmacSignature?: string | null;
  hmacPrefix?: string | null;
  verificationShortCode?: string | null;
  sellerLegalName: string;
  sellerTaxCode: string;
  sellerAddress: string;
  sellerHotline?: string | null;
  sellerEmail?: string | null;
  sellerWebsite?: string | null;
  items: TryVibeReceiptLineItemInput[];
}

function assembleUnicodePdf14(params: {
  pageW: number;
  pageH: number;
  streamOps: string[];
  regTracker: FontUsageTracker;
  boldTracker: FontUsageTracker;
  xmpXml: string;
}): Buffer {
  const { pageW, pageH, streamOps, regTracker, boldTracker, xmpXml } = params;

  const contentBuf = Buffer.from(streamOps.join('\n'), 'utf8');
  const xmpBuf = Buffer.from(xmpXml, 'utf8');
  const regCmapBuf = Buffer.from(regTracker.buildToUnicodeCMap(), 'utf8');
  const boldCmapBuf = Buffer.from(boldTracker.buildToUnicodeCMap(), 'utf8');
  const regFont = regTracker.font;
  const boldFont = boldTracker.font;

  // Object layout:
  // 1: Catalog (/Pages 2 0 R, /Metadata 13 0 R)
  // 2: Pages (/Kids [3 0 R])
  // 3: Page (/Resources << /Font << /F1 4 0 R /F2 8 0 R >> >> /Contents 12 0 R)
  // 4: Font /F1 Type0 (BeVietnamPro-Regular) -> Descendant 5, ToUnicode 7
  // 5: CIDFontType2 (BeVietnamPro-Regular) -> FontDescriptor 6
  // 6: FontDescriptor (BeVietnamPro-Regular) -> FontFile2 14
  // 7: ToUnicode CMap stream (/F1)
  // 8: Font /F2 Type0 (BeVietnamPro-Bold) -> Descendant 9, ToUnicode 11
  // 9: CIDFontType2 (BeVietnamPro-Bold) -> FontDescriptor 10
  // 10: FontDescriptor (BeVietnamPro-Bold) -> FontFile2 15
  // 11: ToUnicode CMap stream (/F2)
  // 12: Page Content stream
  // 13: XMP Metadata XML stream (UTF-8)
  // 14: Embedded TrueType stream (/FlateDecode) BeVietnamPro-Regular.ttf
  // 15: Embedded TrueType stream (/FlateDecode) BeVietnamPro-Bold.ttf

  const buildStreamObj = (objNum: number, dictEntries: string, data: Buffer): Buffer => {
    const head = Buffer.from(`${objNum} 0 obj\n<< ${dictEntries} /Length ${data.length} >>\nstream\n`, 'ascii');
    const tail = Buffer.from('\nendstream\nendobj\n', 'ascii');
    return Buffer.concat([head, data, tail]);
  };

  const buildDictObj = (objNum: number, body: string): Buffer =>
    Buffer.from(`${objNum} 0 obj\n${body}\nendobj\n`, 'utf8');

  const objBuffers: Buffer[] = [
    buildDictObj(1, '<< /Type /Catalog /Pages 2 0 R /Metadata 13 0 R >>'),
    buildDictObj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>'),
    buildDictObj(
      3,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW} ${pageH}] /Resources << /Font << /F1 4 0 R /F2 8 0 R >> >> /Contents 12 0 R >>`,
    ),
    buildDictObj(
      4,
      `<< /Type /Font /Subtype /Type0 /BaseFont /${regFont.fontName} /Encoding /Identity-H /DescendantFonts [5 0 R] /ToUnicode 7 0 R >>`,
    ),
    buildDictObj(
      5,
      `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /${regFont.fontName} /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor 6 0 R /DW 600 /W ${regTracker.buildWidthsArrayPdf()} /CIDToGIDMap /Identity >>`,
    ),
    buildDictObj(
      6,
      `<< /Type /FontDescriptor /FontName /${regFont.fontName} /Flags 32 /FontBBox [${regFont.bbox.join(' ')}] /ItalicAngle 0 /Ascent ${regFont.ascent} /Descent ${regFont.descent} /CapHeight ${regFont.capHeight} /StemV ${regFont.stemV} /FontFile2 14 0 R >>`,
    ),
    buildStreamObj(7, '', regCmapBuf),
    buildDictObj(
      8,
      `<< /Type /Font /Subtype /Type0 /BaseFont /${boldFont.fontName} /Encoding /Identity-H /DescendantFonts [9 0 R] /ToUnicode 11 0 R >>`,
    ),
    buildDictObj(
      9,
      `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /${boldFont.fontName} /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor 10 0 R /DW 600 /W ${boldTracker.buildWidthsArrayPdf()} /CIDToGIDMap /Identity >>`,
    ),
    buildDictObj(
      10,
      `<< /Type /FontDescriptor /FontName /${boldFont.fontName} /Flags 32 /FontBBox [${boldFont.bbox.join(' ')}] /ItalicAngle 0 /Ascent ${boldFont.ascent} /Descent ${boldFont.descent} /CapHeight ${boldFont.capHeight} /StemV ${boldFont.stemV} /FontFile2 15 0 R >>`,
    ),
    buildStreamObj(11, '', boldCmapBuf),
    buildStreamObj(12, '', contentBuf),
    buildStreamObj(13, '/Type /Metadata /Subtype /XML', xmpBuf),
    buildStreamObj(
      14,
      `/Length1 ${regFont.rawLength} /Filter /FlateDecode`,
      regFont.compressedData,
    ),
    buildStreamObj(
      15,
      `/Length1 ${boldFont.rawLength} /Filter /FlateDecode`,
      boldFont.compressedData,
    ),
  ];

  const header = Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'binary');
  const chunks: Buffer[] = [header];
  const offsets: number[] = [0];
  let cursor = header.length;

  for (const objBuf of objBuffers) {
    offsets.push(cursor);
    chunks.push(objBuf);
    cursor += objBuf.length;
  }

  const xrefOffset = cursor;
  const xrefLines = [`xref\n0 ${objBuffers.length + 1}\n0000000000 65535 f \n`];
  for (let i = 1; i <= objBuffers.length; i += 1) {
    xrefLines.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  const trailer = `trailer\n<< /Size ${objBuffers.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  chunks.push(Buffer.from(xrefLines.join('') + trailer, 'ascii'));

  return Buffer.concat(chunks);
}

/**
 * Decodes all Unicode text rendered by `/Type0` `/ToUnicode` CMap streams in a `%PDF-1.4` buffer.
 * Used by automated DoD tests to mathematically prove full Vietnamese Unicode glyph rendering
 * without any external native PDF binary dependencies.
 */
export function extractUnicodeTextFromPdfBuffer(pdfBuffer: Buffer): string {
  const rawLatin1 = pdfBuffer.toString('latin1');

  const parseCMapFromObj = (objNum: number): Map<string, string> => {
    const map = new Map<string, string>();
    const objRegex = new RegExp(
      `(?:^|\\n)${objNum}\\s+0\\s+obj\\s*<<[^>]*>>\\s*stream\\n([\\s\\S]*?)\\nendstream`,
    );
    const match = objRegex.exec(rawLatin1);
    if (!match || !match[1]) {
      return map;
    }
    const pairRegex = /<([0-9A-Fa-f]{4})>\s*<([0-9A-Fa-f]{4})>/g;
    let pm: RegExpExecArray | null = pairRegex.exec(match[1]);
    while (pm !== null) {
      map.set(pm[1]!.toUpperCase(), String.fromCharCode(parseInt(pm[2]!, 16)));
      pm = pairRegex.exec(match[1]);
    }
    return map;
  };

  const f1Map = parseCMapFromObj(7);
  const f2Map = parseCMapFromObj(11);
  if (f1Map.size === 0 && f2Map.size === 0) {
    return pdfBuffer.toString('utf8');
  }

  const contentMatch = /(?:^|\n)12\s+0\s+obj\s*<<[^>]*>>\s*stream\n([\s\S]*?)\nendstream/.exec(
    rawLatin1,
  );
  if (!contentMatch || !contentMatch[1]) {
    return '';
  }

  const lines: string[] = [];
  const btRegex = /BT\s+\/(F[12])\s+[\d.]+\s+Tf[\s\S]*?<([0-9A-Fa-f]*)>\s*Tj\s+ET/g;
  let bm: RegExpExecArray | null = btRegex.exec(contentMatch[1]);
  while (bm !== null) {
    const fontKey = bm[1];
    const hex = bm[2] ?? '';
    const cmap = fontKey === 'F2' ? f2Map : f1Map;
    let decoded = '';
    for (let i = 0; i + 4 <= hex.length; i += 4) {
      const gidHex = hex.slice(i, i + 4).toUpperCase();
      decoded += cmap.get(gidHex) ?? '';
    }
    if (decoded) {
      lines.push(decoded);
    }
    bm = btRegex.exec(contentMatch[1]);
  }
  return lines.join('\n');
}

export function buildTryVibeReceiptPdf(input: TryVibeReceiptPdfInput): Buffer {
  const pageW = 595; // A4 width (pt)
  const pageH = 842; // A4 height (pt)
  const fonts = getTryVibeFonts();
  const reg = new FontUsageTracker(fonts.regular);
  const bold = new FontUsageTracker(fonts.bold);
  const ops: string[] = [];

  const drawText = (
    fontKey: 'F1' | 'F2',
    sizePt: number,
    x: number,
    y: number,
    text: string,
    colorHex = '#1C1410',
  ) => {
    const tracker = fontKey === 'F2' ? bold : reg;
    const hexStr = tracker.encodeHexText(text);
    ops.push(rgbFill(colorHex));
    ops.push(`BT /${fontKey} ${sizePt.toFixed(2)} Tf ${x.toFixed(2)} ${y.toFixed(2)} Td ${hexStr} Tj ET`);
  };

  const drawTextRight = (
    fontKey: 'F1' | 'F2',
    sizePt: number,
    rightX: number,
    y: number,
    text: string,
    colorHex = '#1C1410',
  ) => {
    const tracker = fontKey === 'F2' ? bold : reg;
    const w = tracker.measureTextPt(text, sizePt);
    drawText(fontKey, sizePt, Math.max(28, rightX - w), y, text, colorHex);
  };

  const drawTextCenter = (
    fontKey: 'F1' | 'F2',
    sizePt: number,
    centerX: number,
    y: number,
    text: string,
    colorHex = '#1C1410',
  ) => {
    const tracker = fontKey === 'F2' ? bold : reg;
    const w = tracker.measureTextPt(text, sizePt);
    drawText(fontKey, sizePt, centerX - w / 2, y, text, colorHex);
  };

  // Normalize brand & legal company name (strictly TRYVIBE FASHION STORE, zero 1C26TTR)
  const normalizedSellerName = (input.sellerLegalName || '')
    .replace(/TRYVIBE\s+ATELIER/gi, 'TRYVIBE FASHION STORE')
    .trim() || 'CÔNG TY TNHH THỜI TRANG TRYVIBE FASHION STORE';
  const sellerTaxCode = (input.sellerTaxCode || '0109998888').trim();
  const sellerAddress =
    (input.sellerAddress || '').trim() ||
    'Số 88 Phố Tràng Tiền, Phường Tràng Tiền, Quận Hoàn Kiếm, Thành phố Hà Nội';
  const hotline = input.sellerHotline?.trim() || '1900 8888';
  const website = input.sellerWebsite?.trim() || 'www.tryvibe.vn';
  const supportEmail = input.sellerEmail?.trim() || 'support@tryvibe.vn';

  // Parse receipt year & sequence for deterministic TV-HMAC short code
  const receiptNumMatch = /^BL-(\d{4})-(\d+)$/i.exec(input.receiptNumber.trim());
  const resolvedYear =
    input.receiptYear ??
    (receiptNumMatch ? Number.parseInt(receiptNumMatch[1]!, 10) : new Date(input.paidAtIso).getUTCFullYear());
  const resolvedSeq =
    input.seqNo ?? (receiptNumMatch ? Number.parseInt(receiptNumMatch[2]!, 10) : 1);
  const verificationShortCode =
    input.verificationShortCode?.trim() ||
    formatReceiptVerificationShortCode(
      input.hmacSignature || input.hmacPrefix || input.receiptNumber,
      resolvedYear,
      resolvedSeq,
    );

  const isRefund = input.receiptType === 'REFUND_VOUCHER';
  const isCod = input.receiptType === 'COD_COLLECTED';
  const orderChannel = (input.orderChannel || 'STOREFRONT').trim().toUpperCase();
  const isOnlineOrder = orderChannel !== 'POS';
  const cashierDisplayName =
    input.cashierDisplayName?.trim() ||
    (isOnlineOrder ? 'Hệ thống TryVibe Online' : 'Thu ngân POS TryVibe');

  const hasCorporateBuyer = Boolean(
    input.hasCorporateBuyer ||
      (input.buyerCompanyName && input.buyerCompanyName.trim().length > 0) ||
      (input.buyerTaxCode && input.buyerTaxCode.trim().length > 0),
  );

  // 1. Cream Paper #FAF7F0 & Double Metallic Gold Border (#C5A059 / #8C6D3F)
  ops.push(rgbFill('#FAF7F0'));
  ops.push(`0 0 ${pageW} ${pageH} re f`);
  ops.push(`${rgbStroke('#C5A059')} 1.40 w`);
  ops.push(`18 18 ${pageW - 36} ${pageH - 36} re S`);
  ops.push(`${rgbStroke('#8C6D3F')} 0.65 w`);
  ops.push(`23 23 ${pageW - 46} ${pageH - 46} re S`);

  const marginL = 36;
  const marginR = pageW - 36;
  const contentW = marginR - marginL;

  // 2. Top-Left Metallic Gold [TV] Badge + TRYVIBE FASHION STORE
  const badgeX = marginL;
  const badgeY = pageH - 80;
  const badgeSize = 38;
  ops.push(rgbFill('#C5A059'));
  ops.push(`${buildRoundedRectPath(badgeX, badgeY, badgeSize, badgeSize, 7)} f`);
  ops.push(`${rgbStroke('#8C6D3F')} 1.0 w`);
  ops.push(`${buildRoundedRectPath(badgeX, badgeY, badgeSize, badgeSize, 7)} S`);
  // Inner subtle highlight frame inside [TV] badge
  ops.push(`${rgbStroke('#EFE2C2')} 0.5 w`);
  ops.push(`${buildRoundedRectPath(badgeX + 2.5, badgeY + 2.5, badgeSize - 5, badgeSize - 5, 5)} S`);
  drawTextCenter('F2', 14.5, badgeX + badgeSize / 2, badgeY + 13.5, 'TV', '#1C1410');

  drawText('F2', 15.0, badgeX + badgeSize + 10, pageH - 58, 'TRYVIBE FASHION STORE', '#1C1410');
  drawText(
    'F1',
    7.2,
    badgeX + badgeSize + 10,
    pageH - 71,
    'QUIET LUXURY VIETNAMESE FASHION & RETAIL OMS',
    '#5C4B3B',
  );

  // 3. Top-Right Legal Company Info & Receipt Metadata (ZERO 1C26TTR / Mẫu số 1/001!)
  drawTextRight('F2', 8.8, marginR, pageH - 50, normalizedSellerName, '#1C1410');
  const sellerAddrLines = reg.wrapText(`Trụ sở: ${sellerAddress}`, 7.0, 290, 2);
  let headerRightY = pageH - 61;
  for (const addrLine of sellerAddrLines) {
    drawTextRight('F1', 7.0, marginR, headerRightY, addrLine, '#4A3B31');
    headerRightY -= 9.5;
  }
  drawTextRight(
    'F1',
    6.9,
    marginR,
    headerRightY,
    `Hotline: ${hotline} | Website: ${website} | Email: ${supportEmail}`,
    '#5C4B3B',
  );

  let metaY = headerRightY - 13;
  drawTextRight('F1', 7.4, marginR, metaY, `Mã số thuế (Tax Code): ${sellerTaxCode}`, '#2C211B');
  metaY -= 10.5;
  drawTextRight('F2', 7.6, marginR, metaY, `Mã đơn hàng (Order Code): ${input.orderCode}`, '#1C1410');
  metaY -= 10.5;
  drawTextRight('F2', 7.8, marginR, metaY, `Số biên lai (Receipt No): ${input.receiptNumber}`, '#8C6D3F');
  metaY -= 10.5;
  drawTextRight(
    'F1',
    7.4,
    marginR,
    metaY,
    `Ngày thanh toán (Paid At): ${formatVietnamPaidAt(input.paidAtIso)}`,
    '#2C211B',
  );
  if (isRefund && input.parentReceiptNumber) {
    metaY -= 10.5;
    drawTextRight(
      'F2',
      7.4,
      marginR,
      metaY,
      `Tham chiếu biên lai gốc: ${input.parentReceiptNumber}`,
      '#9E2A2B',
    );
  }

  // Gold horizontal divider
  const dividerY = Math.min(pageH - 132, metaY - 9);
  ops.push(`${rgbStroke('#C5A059')} 1.1 w`);
  ops.push(`${marginL} ${dividerY.toFixed(2)} m ${marginR} ${dividerY.toFixed(2)} l S`);

  // 4. Centered Document Heading
  const titleY = dividerY - 22;
  const mainTitleVi = isRefund
    ? 'PHIẾU HOÀN TIỀN & CHỨNG TỪ ĐIỀU CHỈNH'
    : 'BIÊN LAI BÁN HÀNG & CHỨNG TỪ THANH TOÁN';
  const mainTitleEn = isRefund
    ? 'REFUND VOUCHER & PAYMENT ADJUSTMENT RECEIPT'
    : 'SALES RECEIPT & PAYMENT VOUCHER';
  const subTitleVi = isRefund
    ? `Chứng từ xác nhận hoàn trả tiền cho khách hàng${input.parentReceiptNumber ? ` (Biên lai thu gốc: ${input.parentReceiptNumber})` : ''}`
    : isCod
      ? 'Chứng từ xác nhận giao hàng thành công & thu tiền mặt COD tại điểm nhận'
      : 'Chứng từ xác nhận thanh toán đơn hàng thương mại điện tử TryVibe Fashion Store';

  drawTextCenter('F2', 14.5, pageW / 2, titleY, mainTitleVi, isRefund ? '#8B2629' : '#1C1410');
  drawTextCenter('F1', 9.2, pageW / 2, titleY - 13, mainTitleEn, '#4A3B31');
  drawTextCenter('F1', 7.3, pageW / 2, titleY - 24, subTitleVi, '#665547');

  // 5. Customer Information Box (Auto-hides Đơn vị / Mã số thuế for retail personal buyers!)
  let cursorY = titleY - 36;
  const sectionHeaderH = 18;

  ops.push(rgbFill('#EFE6D5'));
  ops.push(`${marginL} ${(cursorY - sectionHeaderH).toFixed(2)} ${contentW} ${sectionHeaderH} re f`);
  ops.push(`${rgbStroke('#C5A059')} 0.8 w`);
  ops.push(`${marginL} ${(cursorY - sectionHeaderH).toFixed(2)} ${contentW} ${sectionHeaderH} re S`);
  drawText(
    'F2',
    8.2,
    marginL + 8,
    cursorY - 12.2,
    'THÔNG TIN KHÁCH HÀNG / CUSTOMER INFORMATION',
    '#1C1410',
  );
  cursorY -= sectionHeaderH;

  const buyerName = input.buyerName?.trim() || 'Khách mua lẻ TryVibe';
  const buyerPhone = input.buyerPhone?.trim() || '—';
  const buyerAddress = input.buyerAddress?.trim() || 'Giao dịch trực tuyến tại TryVibe Fashion Store';
  const buyerEmail = input.buyerEmail?.trim() || '';
  const paymentMethodVi = describeReceiptPaymentMethodVi(input.paymentMethod);
  const statusBadgeText = isRefund
    ? 'ĐÃ HOÀN TIỀN / REFUNDED'
    : isCod
      ? 'ĐÃ THU TIỀN COD / PAID'
      : 'ĐÃ THU TIỀN / PAID';

  interface CustomerInfoRow {
    leftLabel: string;
    leftValue: string;
    rightLabel?: string;
    rightValue?: string;
    rightBoldColor?: string;
  }

  const custRows: CustomerInfoRow[] = [
    {
      leftLabel: 'Khách hàng (Customer):',
      leftValue: buyerName,
      rightLabel: 'Số điện thoại (Phone):',
      rightValue: buyerPhone,
    },
    {
      leftLabel: 'Địa chỉ (Address):',
      leftValue: buyerAddress,
    },
  ];

  // STRICT RULE: Auto-hide corporate Đơn vị (Company) & Mã số thuế row when retail buyer did not provide corporate VAT info!
  if (hasCorporateBuyer) {
    custRows.push({
      leftLabel: 'Đơn vị (Company):',
      leftValue: input.buyerCompanyName?.trim() || '—',
    });
    custRows.push({
      leftLabel: 'Mã số thuế (Tax Code):',
      leftValue: input.buyerTaxCode?.trim() || '—',
      ...(buyerEmail
        ? {
            rightLabel: 'Email chứng từ (Email):',
            rightValue: buyerEmail,
          }
        : {}),
    });
  } else if (buyerEmail) {
    custRows.push({
      leftLabel: 'Email nhận biên lai:',
      leftValue: buyerEmail,
      rightLabel: 'Kênh mua hàng:',
      rightValue: isOnlineOrder ? 'TryVibe Storefront Online' : 'Cửa hàng TryVibe POS',
    });
  }

  custRows.push({
    leftLabel: 'Hình thức thanh toán:',
    leftValue: paymentMethodVi,
    rightLabel: 'Trạng thái (Status):',
    rightValue: statusBadgeText,
    rightBoldColor: isRefund ? '#9E2A2B' : '#1E5E3A',
  });

  const custRowH = 17.5;
  const custBoxH = custRows.length * custRowH;
  const midSplitX = marginL + contentW * 0.54;

  ops.push(rgbFill('#FDFBF6'));
  ops.push(`${marginL} ${(cursorY - custBoxH).toFixed(2)} ${contentW} ${custBoxH.toFixed(2)} re f`);
  ops.push(`${rgbStroke('#C5A059')} 0.8 w`);
  ops.push(`${marginL} ${(cursorY - custBoxH).toFixed(2)} ${contentW} ${custBoxH.toFixed(2)} re S`);

  for (let idx = 0; idx < custRows.length; idx += 1) {
    const row = custRows[idx]!;
    const rowTop = cursorY - idx * custRowH;
    const rowBottom = rowTop - custRowH;
    const textY = rowBottom + 5.5;

    if (idx > 0) {
      ops.push(`${rgbStroke('#E3D7C1')} 0.5 w`);
      ops.push(`${marginL} ${rowTop.toFixed(2)} m ${marginR} ${rowTop.toFixed(2)} l S`);
    }

    drawText('F2', 7.3, marginL + 8, textY, row.leftLabel, '#3A2D25');
    if (row.rightLabel) {
      ops.push(`${rgbStroke('#E3D7C1')} 0.5 w`);
      ops.push(`${midSplitX.toFixed(2)} ${rowBottom.toFixed(2)} m ${midSplitX.toFixed(2)} ${rowTop.toFixed(2)} l S`);
      const leftVal = reg.wrapText(row.leftValue, 7.4, midSplitX - (marginL + 102), 1)[0] ?? '';
      drawText('F1', 7.4, marginL + 98, textY, leftVal, '#1C1410');

      drawText('F2', 7.3, midSplitX + 8, textY, row.rightLabel, '#3A2D25');
      const rightFont = row.rightBoldColor ? 'F2' : 'F1';
      const rightTracker = rightFont === 'F2' ? bold : reg;
      const rightVal =
        rightTracker.wrapText(row.rightValue ?? '', 7.4, marginR - (midSplitX + 104), 1)[0] ?? '';
      drawText(
        rightFont,
        7.4,
        midSplitX + 98,
        textY,
        rightVal,
        row.rightBoldColor ?? '#1C1410',
      );
    } else {
      const fullVal = reg.wrapText(row.leftValue, 7.4, marginR - (marginL + 106), 1)[0] ?? '';
      drawText('F1', 7.4, marginL + 98, textY, fullVal, '#1C1410');
    }
  }
  cursorY -= custBoxH + 11;

  // 6. Line Items Table: CHI TIẾT ĐƠN HÀNG / ITEM DETAILS
  ops.push(rgbFill('#EFE6D5'));
  ops.push(`${marginL} ${(cursorY - sectionHeaderH).toFixed(2)} ${contentW} ${sectionHeaderH} re f`);
  ops.push(`${rgbStroke('#C5A059')} 0.8 w`);
  ops.push(`${marginL} ${(cursorY - sectionHeaderH).toFixed(2)} ${contentW} ${sectionHeaderH} re S`);
  drawText('F2', 8.2, marginL + 8, cursorY - 12.2, 'CHI TIẾT ĐƠN HÀNG / ITEM DETAILS', '#1C1410');
  cursorY -= sectionHeaderH;

  // Column X boundaries (7 columns: STT, Mã SKU, Tên sản phẩm + Màu/Size, ĐVT, SL, Đơn giá, Thành tiền)
  const colX = [
    marginL, // 36: STT
    marginL + 30, // 66: Mã SKU
    marginL + 108, // 144: Tên sản phẩm
    marginL + 324, // 360: ĐVT
    marginL + 362, // 398: SL
    marginL + 392, // 428: Đơn giá
    marginL + 456, // 492: Thành tiền
    marginR, // 559
  ] as const;

  const tblHeadH = 19;
  ops.push(rgbFill('#F6EFE2'));
  ops.push(`${marginL} ${(cursorY - tblHeadH).toFixed(2)} ${contentW} ${tblHeadH} re f`);
  ops.push(`${rgbStroke('#C5A059')} 0.7 w`);
  ops.push(`${marginL} ${(cursorY - tblHeadH).toFixed(2)} ${contentW} ${tblHeadH} re S`);

  const headTextY = cursorY - 12.5;
  drawTextCenter('F2', 7.3, (colX[0] + colX[1]) / 2, headTextY, 'STT');
  drawTextCenter('F2', 7.3, (colX[1] + colX[2]) / 2, headTextY, 'Mã SKU');
  drawTextCenter('F2', 7.3, (colX[2] + colX[3]) / 2, headTextY, 'Tên sản phẩm / Màu · Size');
  drawTextCenter('F2', 7.3, (colX[3] + colX[4]) / 2, headTextY, 'ĐVT');
  drawTextCenter('F2', 7.3, (colX[4] + colX[5]) / 2, headTextY, 'SL');
  drawTextCenter('F2', 7.3, (colX[5] + colX[6]) / 2, headTextY, 'Đơn giá');
  drawTextCenter('F2', 7.3, (colX[6] + colX[7]) / 2, headTextY, 'Thành tiền');

  for (let c = 1; c < colX.length - 1; c += 1) {
    ops.push(`${rgbStroke('#D8C7A8')} 0.5 w`);
    ops.push(`${colX[c]} ${(cursorY - tblHeadH).toFixed(2)} m ${colX[c]} ${cursorY.toFixed(2)} l S`);
  }
  cursorY -= tblHeadH;

  const maxDisplayItems = hasCorporateBuyer ? 8 : 9;
  const displayItems =
    input.items.length > 0
      ? input.items.slice(0, maxDisplayItems)
      : [
          {
            skuCode: 'TRYVIBE',
            itemName: isRefund
              ? `Hoàn tiền đơn hàng ${input.orderCode}`
              : `Thanh toán đơn hàng ${input.orderCode}`,
            unit: 'Đơn',
            qty: 1,
            unitPriceVnd: input.amountVnd,
            lineTotalVnd: input.amountVnd,
          },
        ];

  const itemRowH = 18.5;
  for (let i = 0; i < displayItems.length; i += 1) {
    const it = displayItems[i]!;
    const rTop = cursorY;
    const rBot = cursorY - itemRowH;
    const ty = rBot + 6;

    ops.push(rgbFill(i % 2 === 0 ? '#FFFFFF' : '#FAF6EC'));
    ops.push(`${marginL} ${rBot.toFixed(2)} ${contentW} ${itemRowH} re f`);
    ops.push(`${rgbStroke('#E3D7C1')} 0.5 w`);
    ops.push(`${marginL} ${rBot.toFixed(2)} ${contentW} ${itemRowH} re S`);

    for (let c = 1; c < colX.length - 1; c += 1) {
      ops.push(`${colX[c]} ${rBot.toFixed(2)} m ${colX[c]} ${rTop.toFixed(2)} l S`);
    }

    const variantParts: string[] = [];
    if (it.colorName && !it.itemName.includes(it.colorName)) {
      variantParts.push(it.colorName);
    }
    if (it.sizeCode && !it.itemName.includes(`Size ${it.sizeCode}`) && !it.itemName.includes(`(${it.sizeCode})`)) {
      variantParts.push(`Size ${it.sizeCode}`);
    }
    const fullItemLabel =
      variantParts.length > 0 ? `${it.itemName} (${variantParts.join(' / ')})` : it.itemName;
    const fittedName = reg.wrapText(fullItemLabel, 7.3, colX[3] - colX[2] - 10, 1)[0] ?? '';
    const fittedSku = reg.wrapText(it.skuCode || '—', 7.1, colX[2] - colX[1] - 8, 1)[0] ?? '—';

    drawTextCenter('F1', 7.2, (colX[0] + colX[1]) / 2, ty, String(i + 1).padStart(2, '0'));
    drawTextCenter('F1', 7.1, (colX[1] + colX[2]) / 2, ty, fittedSku, '#3A2D25');
    drawText('F1', 7.3, colX[2] + 5, ty, fittedName, '#1C1410');
    drawTextCenter('F1', 7.2, (colX[3] + colX[4]) / 2, ty, it.unit?.trim() || 'Chiếc');
    drawTextCenter('F1', 7.2, (colX[4] + colX[5]) / 2, ty, String(it.qty));
    drawTextRight('F1', 7.2, colX[6] - 5, ty, formatVndDot(it.unitPriceVnd));
    drawTextRight('F2', 7.3, colX[7] - 5, ty, formatVndDot(it.lineTotalVnd));

    cursorY -= itemRowH;
  }

  if (input.items.length > displayItems.length) {
    const extraH = 15;
    const rBot = cursorY - extraH;
    ops.push(rgbFill('#FAF6EC'));
    ops.push(`${marginL} ${rBot.toFixed(2)} ${contentW} ${extraH} re f`);
    ops.push(`${rgbStroke('#E3D7C1')} 0.5 w`);
    ops.push(`${marginL} ${rBot.toFixed(2)} ${contentW} ${extraH} re S`);
    drawText(
      'F1',
      7.0,
      colX[2] + 5,
      rBot + 4.5,
      `... và +${input.items.length - displayItems.length} dòng sản phẩm khác trong đơn hàng ${input.orderCode}`,
      '#5C4B3B',
    );
    cursorY -= extraH;
  }

  cursorY -= 10;

  // 7. Payment Summary Box (0₫ Variance: TỔNG CỘNG THANH TOÁN === amountVnd!)
  const authoritativePaidVnd = Math.max(0, Math.round(Number(input.amountVnd) || 0));
  const vatRatePct =
    input.vatRatePct !== undefined && input.vatRatePct !== null
      ? Number(input.vatRatePct)
      : 8;
  const subtotalBeforeVatVnd =
    input.subtotalBeforeVatVnd !== undefined && input.subtotalBeforeVatVnd !== null
      ? Math.round(Number(input.subtotalBeforeVatVnd))
      : Math.round(authoritativePaidVnd / (1 + vatRatePct / 100));
  const vatAmountVnd =
    input.vatAmountVnd !== undefined && input.vatAmountVnd !== null &&
    subtotalBeforeVatVnd + Math.round(Number(input.vatAmountVnd)) === authoritativePaidVnd
      ? Math.round(Number(input.vatAmountVnd))
      : authoritativePaidVnd - subtotalBeforeVatVnd;

  const sumItemsGross =
    input.subtotalVnd !== undefined && input.subtotalVnd > 0
      ? Math.round(input.subtotalVnd)
      : input.items.length > 0
        ? input.items.reduce(
            (acc, it) => acc + Math.max(0, Math.round(it.unitPriceVnd * it.qty)),
            0,
          )
        : authoritativePaidVnd;
  const discountVnd = Math.max(0, Math.round(Number(input.discountVnd ?? 0) || 0));
  const shippingFeeVnd = Math.max(0, Math.round(Number(input.shippingFeeVnd ?? 0) || 0));
  const amountInWordsVi =
    input.amountInWordsVi?.trim() || readVndToVietnameseWords(authoritativePaidVnd);

  const sumBoxW = 286;
  const sumBoxX = marginR - sumBoxW;
  const sumValSplitX = sumBoxX + 194;

  ops.push(rgbFill('#EFE6D5'));
  ops.push(`${sumBoxX.toFixed(2)} ${(cursorY - 17).toFixed(2)} ${sumBoxW} 17 re f`);
  ops.push(`${rgbStroke('#C5A059')} 0.8 w`);
  ops.push(`${sumBoxX.toFixed(2)} ${(cursorY - 17).toFixed(2)} ${sumBoxW} 17 re S`);
  drawText(
    'F2',
    8.0,
    sumBoxX + 8,
    cursorY - 11.5,
    'TỔNG HỢP THANH TOÁN / PAYMENT SUMMARY',
    '#1C1410',
  );
  cursorY -= 17;

  const summaryRows: Array<{
    label: string;
    value: string;
    highlight?: boolean;
    valueColor?: string;
  }> = isRefund
    ? [
        {
          label: 'Giá trị hoàn trả trước thuế (Before VAT)',
          value: formatVndDot(subtotalBeforeVatVnd),
        },
        {
          label: `Thuế GTGT tương ứng (VAT ${vatRatePct}%)`,
          value: formatVndDot(vatAmountVnd),
        },
        {
          label: 'TỔNG CỘNG HOÀN TIỀN (TOTAL REFUND)',
          value: formatVndDot(authoritativePaidVnd),
          highlight: true,
          valueColor: '#9E2A2B',
        },
      ]
    : [
        {
          label: 'Cộng tiền hàng (Subtotal)',
          value: formatVndDot(sumItemsGross),
        },
        ...(discountVnd > 0
          ? [
              {
                label: 'Chiết khấu ưu đãi (Discount)',
                value: formatVndDot(discountVnd, '-'),
                valueColor: '#8B2629',
              },
            ]
          : []),
        {
          label: 'Phí vận chuyển (Shipping)',
          value: formatVndDot(shippingFeeVnd),
        },
        {
          label: `Trong đó: Tiền trước thuế / Thuế VAT (${vatRatePct}%)`,
          value: `${Math.abs(subtotalBeforeVatVnd).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.')} / ${formatVndDot(vatAmountVnd)}`,
        },
        {
          label: 'TỔNG CỘNG THANH TOÁN (TOTAL PAID)',
          value: formatVndDot(authoritativePaidVnd),
          highlight: true,
        },
      ];

  for (const sRow of summaryRows) {
    const rH = sRow.highlight ? 20 : 15.5;
    const rBot = cursorY - rH;
    ops.push(rgbFill(sRow.highlight ? '#F5ECD8' : '#FDFBF6'));
    ops.push(`${sumBoxX.toFixed(2)} ${rBot.toFixed(2)} ${sumBoxW} ${rH} re f`);
    ops.push(`${rgbStroke(sRow.highlight ? '#C5A059' : '#E3D7C1')} ${sRow.highlight ? '0.8' : '0.5'} w`);
    ops.push(`${sumBoxX.toFixed(2)} ${rBot.toFixed(2)} ${sumBoxW} ${rH} re S`);
    ops.push(`${sumValSplitX.toFixed(2)} ${rBot.toFixed(2)} m ${sumValSplitX.toFixed(2)} ${cursorY.toFixed(2)} l S`);

    const ty = rBot + (sRow.highlight ? 6.5 : 4.8);
    drawText(
      sRow.highlight ? 'F2' : 'F1',
      sRow.highlight ? 7.6 : 7.0,
      sumBoxX + 7,
      ty,
      sRow.label,
      '#1C1410',
    );
    drawTextRight(
      sRow.highlight ? 'F2' : 'F1',
      sRow.highlight ? 8.8 : 7.2,
      marginR - 6,
      ty,
      sRow.value,
      sRow.valueColor ?? '#1C1410',
    );
    cursorY -= rH;
  }

  // Amount in Vietnamese words box
  const wordsPrefix = 'Số tiền bằng chữ: ';
  const wordsLines = bold.wrapText(`${wordsPrefix}${amountInWordsVi}`, 7.1, sumBoxW - 14, 2);
  const wordsBoxH = wordsLines.length > 1 ? 25 : 17;
  const wordsBot = cursorY - wordsBoxH;
  ops.push(rgbFill('#FDFBF6'));
  ops.push(`${sumBoxX.toFixed(2)} ${wordsBot.toFixed(2)} ${sumBoxW} ${wordsBoxH} re f`);
  ops.push(`${rgbStroke('#C5A059')} 0.8 w`);
  ops.push(`${sumBoxX.toFixed(2)} ${wordsBot.toFixed(2)} ${sumBoxW} ${wordsBoxH} re S`);
  for (let wl = 0; wl < wordsLines.length; wl += 1) {
    drawText(
      'F2',
      7.1,
      sumBoxX + 7,
      cursorY - 11.2 - wl * 9.5,
      wordsLines[wl]!,
      '#2C211B',
    );
  }
  cursorY = wordsBot - 12;

  // 8. Bottom Zone: Left ISO/IEC 18004 QR + TV-HMAC-... | Right Signatures + Red Vector Stamp
  const bottomTopY = Math.min(cursorY, 156);
  const qrSize = 72;
  const qrX = marginL;
  const qrY = Math.max(66, bottomTopY - qrSize - 4);
  const qrRendered = renderIsoQrVectorOps(input.verifyUrl, qrX, qrY, qrSize);
  ops.push(...qrRendered.ops);

  const qrTextX = qrX + qrSize + 10;
  drawText('F2', 8.2, qrTextX, qrY + qrSize - 11, 'QUÉT MÃ TRA CỨU BIÊN LAI', '#1C1410');
  drawText('F2', 8.2, qrTextX, qrY + qrSize - 22, '& XÁC THỰC CHỨNG TỪ ĐIỆN TỬ', '#1C1410');
  drawText('F1', 6.9, qrTextX, qrY + qrSize - 35, 'Mã tra cứu / HMAC Verification:', '#5C4B3B');
  drawText('F2', 7.5, qrTextX, qrY + qrSize - 46, verificationShortCode, '#8C6D3F');
  drawText(
    'F1',
    6.4,
    qrTextX,
    qrY + qrSize - 58,
    `ISO/IEC 18004 QR v${qrRendered.version} · Ký xác thực SHA-256`,
    '#665547',
  );

  drawText(
    'F1',
    6.3,
    marginL,
    qrY - 10,
    'Biên lai này là chứng từ hợp lệ ghi nhận giao dịch tại TryVibe Fashion Store.',
    '#5C4B3B',
  );
  drawText(
    'F1',
    6.3,
    marginL,
    qrY - 19,
    'Quý khách có nhu cầu xuất Hóa đơn GTGT vui lòng gửi yêu cầu trong vòng 24h.',
    '#5C4B3B',
  );

  // Right Signatures (3 columns: Người mua hàng | Người lập phiếu | Đại diện TryVibe + Vector Red Stamp)
  const sigTopY = qrY + qrSize - 9;
  const col1CenterX = 318;
  const col2CenterX = 412;
  const col3CenterX = 508;

  drawTextCenter('F2', 7.8, col1CenterX, sigTopY, 'Người mua hàng', '#1C1410');
  drawTextCenter('F1', 6.8, col1CenterX, sigTopY - 10, 'Customer', '#5C4B3B');
  ops.push(`${rgbStroke('#D8C7A8')} 0.5 w`);
  ops.push(`${col1CenterX - 36} ${(qrY + 14).toFixed(2)} m ${col1CenterX + 36} ${(qrY + 14).toFixed(2)} l S`);
  drawTextCenter(
    'F1',
    6.5,
    col1CenterX,
    qrY + 3,
    isOnlineOrder ? 'Xác nhận giao dịch điện tử' : '(Ký, ghi rõ họ tên)',
    '#5C4B3B',
  );

  drawTextCenter('F2', 7.8, col2CenterX, sigTopY, 'Người lập phiếu', '#1C1410');
  drawTextCenter('F1', 6.8, col2CenterX, sigTopY - 10, 'Cashier / System', '#5C4B3B');
  ops.push(`${col2CenterX - 38} ${(qrY + 14).toFixed(2)} m ${col2CenterX + 38} ${(qrY + 14).toFixed(2)} l S`);
  const fittedCashier = bold.wrapText(cashierDisplayName, 7.0, 92, 1)[0] ?? cashierDisplayName;
  drawTextCenter('F2', 7.0, col2CenterX, qrY + 3, fittedCashier, '#1C1410');

  drawTextCenter('F2', 7.8, col3CenterX, sigTopY, 'Đại diện đơn vị', '#1C1410');
  drawTextCenter('F1', 6.8, col3CenterX, sigTopY - 10, 'TryVibe Fashion Store', '#5C4B3B');

  // Vector Red Circular Electronic Stamp (ĐÃ THU TIỀN / ĐÃ HOÀN TIỀN)
  const stampCx = col3CenterX;
  const stampCy = qrY + 30;
  const stampR = 23.5;
  const stampColor = '#B4232A';
  ops.push(rgbFill('#FDF3F2'));
  ops.push(`${buildCirclePath(stampCx, stampCy, stampR)} f`);
  ops.push(`${rgbStroke(stampColor)} 1.35 w`);
  ops.push(`${buildCirclePath(stampCx, stampCy, stampR)} S`);
  ops.push(`${rgbStroke(stampColor)} 0.65 w`);
  ops.push(`${buildCirclePath(stampCx, stampCy, stampR - 3.2)} S`);
  // Inner horizontal banner lines inside circular stamp
  ops.push(`${rgbStroke(stampColor)} 0.60 w`);
  ops.push(`${(stampCx - 17.5).toFixed(2)} ${(stampCy + 6.5).toFixed(2)} m ${(stampCx + 17.5).toFixed(2)} ${(stampCy + 6.5).toFixed(2)} l S`);
  ops.push(`${(stampCx - 17.5).toFixed(2)} ${(stampCy - 7.0).toFixed(2)} m ${(stampCx + 17.5).toFixed(2)} ${(stampCy - 7.0).toFixed(2)} l S`);

  drawTextCenter('F2', 4.6, stampCx, stampCy + 11.2, 'TRYVIBE FASHION', stampColor);
  drawTextCenter(
    'F2',
    5.8,
    stampCx,
    stampCy - 2.0,
    isRefund ? 'ĐÃ HOÀN TIỀN' : 'ĐÃ THU TIỀN',
    stampColor,
  );
  drawTextCenter('F2', 4.5, stampCx, stampCy - 13.5, `MST ${sellerTaxCode}`, stampColor);

  drawTextCenter('F1', 6.4, col3CenterX, qrY + 3, '(Ký, đóng dấu điện tử)', '#5C4B3B');

  // 9. Bottom Footer Divider & Brand Line
  ops.push(`${rgbStroke('#D8C7A8')} 0.6 w`);
  ops.push(`${marginL} 41 m ${marginR} 41 l S`);
  drawTextCenter(
    'F1',
    6.7,
    pageW / 2,
    30,
    `Cảm ơn Quý khách đã mua sắm tại TryVibe Fashion Store · Chăm sóc khách hàng: ${hotline} | ${supportEmail}`,
    '#5C4B3B',
  );

  // XMP UTF-8 Metadata Packet (strictly ZERO 1C26TTR / 1/001!)
  const xmpXml = [
    '<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>',
    '<x:xmpmeta xmlns:x="adobe:ns:meta/">',
    '  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">',
    '    <rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:tv="https://tryvibe.vn/ns/receipt/1.0/">',
    `      <dc:title>${escapeXml(`${mainTitleVi} - ${input.receiptNumber}`)}</dc:title>`,
    '      <dc:creator>TRYVIBE FASHION STORE</dc:creator>',
    `      <tv:brand>TRYVIBE FASHION STORE</tv:brand>`,
    `      <tv:receiptNumber>${escapeXml(input.receiptNumber)}</tv:receiptNumber>`,
    `      <tv:receiptType>${escapeXml(input.receiptType)}</tv:receiptType>`,
    `      <tv:orderCode>${escapeXml(input.orderCode)}</tv:orderCode>`,
    `      <tv:verificationShortCode>${escapeXml(verificationShortCode)}</tv:verificationShortCode>`,
    `      <tv:cashierDisplayName>${escapeXml(cashierDisplayName)}</tv:cashierDisplayName>`,
    `      <tv:paidAmountVnd>${authoritativePaidVnd}</tv:paidAmountVnd>`,
    `      <tv:amountInWordsVi>${escapeXml(amountInWordsVi)}</tv:amountInWordsVi>`,
    `      <tv:stamp>${isRefund ? 'ĐÃ HOÀN TIỀN' : 'ĐÃ THU TIỀN'}</tv:stamp>`,
    `      <tv:qrStandard>ISO/IEC 18004</tv:qrStandard>`,
    '    </rdf:Description>',
    '  </rdf:RDF>',
    '</x:xmpmeta>',
    '<?xpacket end="w"?>',
  ].join('\n');

  return assembleUnicodePdf14({
    pageW,
    pageH,
    streamOps: ops,
    regTracker: reg,
    boldTracker: bold,
    xmpXml,
  });
}
