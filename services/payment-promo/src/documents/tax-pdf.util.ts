import * as QRCode from 'qrcode';

/**
 * Pure TypeScript `%PDF-1.4` builder with genuine vector ISO/IEC 18004 QR Codes (ECC M, >= 4-module quiet zone)
 * for:
 *  1. TryVibe Atelier Purchase Receipts (`BL-YYYY-XXXXXX`) with public HMAC verification QR.
 *  2. Vietnamese Circular 78/2021/TT-BTC VAT E-Invoices (`1C26TTR-XXXXXXXX`) with CQT code,
 *     line VAT breakdown, amount in Vietnamese words, Seller & CQT digital signature boxes, and lookup QR.
 */

const QR_QUIET_ZONE_MODULES = 4;

function toPdfAscii(raw: string): string {
  const normalized = String(raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return normalized.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function formatVndPdf(amount: number): string {
  const rounded = Math.round(Number(amount) || 0);
  const sign = rounded < 0 ? '-' : '';
  return `${sign}${Math.abs(rounded).toLocaleString('en-US')} VND`;
}

function wrapAsciiLines(raw: string, maxChars: number, maxLines: number): string[] {
  const clean = toPdfAscii(raw);
  if (!clean) return [''];
  const words = clean.split(' ');
  const lines: string[] = [];
  let current = '';

  for (const word of words) {
    if (!current) {
      current = word;
    } else if (current.length + 1 + word.length <= maxChars) {
      current = `${current} ${word}`;
    } else {
      lines.push(current);
      current = word;
      if (lines.length >= maxLines - 1) {
        break;
      }
    }
  }
  if (current && lines.length < maxLines) {
    lines.push(current.slice(0, maxChars));
  }
  return lines.length > 0 ? lines : [''];
}

function renderIsoQrVectorOps(
  qrPayload: string,
  originX: number,
  originY: number,
  boxPt: number,
): { ops: string[]; version: number; moduleCount: number } {
  const qr = QRCode.create(qrPayload || 'TRYVIBE-ATELIER', { errorCorrectionLevel: 'M' });
  const moduleCount = qr.modules.size;
  const totalMods = moduleCount + QR_QUIET_ZONE_MODULES * 2;
  const modPt = boxPt / totalMods;

  const ops: string[] = [];
  // White quiet zone background & subtle border
  ops.push('1 1 1 rg');
  ops.push(`${originX.toFixed(2)} ${originY.toFixed(2)} ${boxPt.toFixed(2)} ${boxPt.toFixed(2)} re f`);
  ops.push('0.76 0.67 0.50 RG 0.6 w');
  ops.push(`${originX.toFixed(2)} ${originY.toFixed(2)} ${boxPt.toFixed(2)} ${boxPt.toFixed(2)} re S`);

  // Render dark QR modules directly as vector PDF rectangles
  ops.push('0.11 0.08 0.06 rg');
  for (let r = 0; r < moduleCount; r += 1) {
    let c = 0;
    while (c < moduleCount) {
      if (qr.modules.get(r, c)) {
        const startC = c;
        while (c < moduleCount && qr.modules.get(r, c)) {
          c += 1;
        }
        const x = originX + (QR_QUIET_ZONE_MODULES + startC) * modPt;
        // PDF Y grows upward; QR row 0 is at the top of boxPt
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

function assemblePdf14(pageW: number, pageH: number, streamOps: string[]): Buffer {
  const streamContent = streamOps.join('\n');
  const streamBytes = Buffer.byteLength(streamContent, 'utf8');

  const objects: string[] = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW} ${pageH}] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>\nendobj\n`,
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n',
    `6 0 obj\n<< /Length ${streamBytes} >>\nstream\n${streamContent}\nendstream\nendobj\n`,
  ];

  const header = '%PDF-1.4\n%\xE2\xE3\xCF\xD3\n';
  const chunks: Buffer[] = [Buffer.from(header, 'binary')];
  const offsets: number[] = [0];
  let cursor = chunks[0]!.length;

  for (const obj of objects) {
    offsets.push(cursor);
    const buf = Buffer.from(obj, 'utf8');
    chunks.push(buf);
    cursor += buf.length;
  }

  const xrefOffset = cursor;
  const xrefLines = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`];
  for (let i = 1; i <= objects.length; i += 1) {
    xrefLines.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  chunks.push(Buffer.from(xrefLines.join('') + trailer, 'utf8'));
  return Buffer.concat(chunks);
}

export interface PurchaseReceiptPdfInput {
  receiptNumber: string;
  receiptType: 'PAYMENT' | 'COD_COLLECTED' | 'REFUND_VOUCHER';
  orderCode: string;
  paymentMethod: string;
  amountVnd: number;
  paidAtIso: string;
  buyerName?: string | null;
  buyerEmail?: string | null;
  buyerPhoneMasked?: string | null;
  providerTxId?: string | null;
  discountVnd?: number;
  shippingFeeVnd?: number;
  verifyUrl: string;
  hmacPrefix: string;
  sellerLegalName: string;
  sellerTaxCode: string;
  sellerAddress: string;
  items: Array<{
    skuCode?: string | null;
    itemName: string;
    qty: number;
    unitPriceVnd: number;
    lineTotalVnd: number;
  }>;
}

export function buildPurchaseReceiptPdf(input: PurchaseReceiptPdfInput): Buffer {
  const pageW = 595; // A4 width in pt
  const pageH = 842; // A4 height in pt
  const ops: string[] = [];

  // Ivory Quiet Luxury canvas + subtle frame
  ops.push('0.99 0.98 0.96 rg');
  ops.push(`0 0 ${pageW} ${pageH} re f`);
  ops.push('0.69 0.54 0.29 RG 1.2 w');
  ops.push(`24 24 ${pageW - 48} ${pageH - 48} re S`);

  // Header band (Espresso)
  ops.push('0.11 0.08 0.06 rg');
  ops.push(`24 ${pageH - 110} ${pageW - 48} 86 re f`);

  const titleLabel =
    input.receiptType === 'REFUND_VOUCHER'
      ? 'PHIEU HOAN TIEN DIEN TU / REFUND VOUCHER'
      : input.receiptType === 'COD_COLLECTED'
        ? 'BIEN LAI THU HO COD / COD PAYMENT RECEIPT'
        : 'BIEN LAI MUA HANG DIEN TU / PURCHASE RECEIPT';

  ops.push('0.98 0.97 0.94 rg');
  ops.push(`BT /F2 15 Tf 42 ${pageH - 54} Td (TRYVIBE ATELIER) Tj ET`);
  ops.push(`BT /F2 11 Tf 42 ${pageH - 74} Td (${toPdfAscii(titleLabel)}) Tj ET`);
  ops.push(
    `BT /F1 8.5 Tf 42 ${pageH - 92} Td (So bien lai / Receipt No: ${toPdfAscii(input.receiptNumber)} | Ma don / Order: ${toPdfAscii(input.orderCode)}) Tj ET`,
  );

  // QR code block (top-right inside body)
  const qrBoxPt = 112;
  const qrX = pageW - 42 - qrBoxPt;
  const qrY = pageH - 244;
  const qrRendered = renderIsoQrVectorOps(input.verifyUrl, qrX, qrY, qrBoxPt);
  ops.push(...qrRendered.ops);
  ops.push('0.35 0.29 0.24 rg');
  ops.push(
    `BT /F1 6.5 Tf ${qrX.toFixed(2)} ${(qrY - 11).toFixed(2)} Td (Quet QR xac thuc HMAC-SHA256) Tj ET`,
  );
  ops.push(
    `BT /F1 6 Tf ${qrX.toFixed(2)} ${(qrY - 21).toFixed(2)} Td (ISO/IEC 18004 v${qrRendered.version} | Sig: ${toPdfAscii(input.hmacPrefix)}) Tj ET`,
  );

  // Seller & Buyer info on left of QR
  let y = pageH - 134;
  ops.push('0.11 0.08 0.06 rg');
  ops.push(`BT /F2 9.5 Tf 42 ${y} Td (${toPdfAscii(input.sellerLegalName).slice(0, 62)}) Tj ET`);
  y -= 13;
  ops.push(`BT /F1 8.5 Tf 42 ${y} Td (MST / Tax Code: ${toPdfAscii(input.sellerTaxCode)}) Tj ET`);
  y -= 12;
  for (const addrLine of wrapAsciiLines(input.sellerAddress, 62, 2)) {
    ops.push(`BT /F1 8 Tf 42 ${y} Td (${addrLine}) Tj ET`);
    y -= 11;
  }

  y -= 8;
  ops.push('0.69 0.54 0.29 RG 0.6 w');
  ops.push(`42 ${y} m ${qrX - 18} ${y} l S`);
  y -= 15;

  ops.push('0.11 0.08 0.06 rg');
  ops.push(`BT /F2 9 Tf 42 ${y} Td (THONG TIN GIAO DICH / TRANSACTION DETAILS) Tj ET`);
  y -= 14;
  ops.push(
    `BT /F1 8.5 Tf 42 ${y} Td (Khach hang / Customer: ${toPdfAscii(input.buyerName || 'Khach hang TryVibe Atelier').slice(0, 44)}) Tj ET`,
  );
  y -= 13;
  ops.push(
    `BT /F1 8.5 Tf 42 ${y} Td (Phuong thuc / Method: ${toPdfAscii(input.paymentMethod)} | Ngay / Paid At: ${toPdfAscii(input.paidAtIso.slice(0, 19).replace('T', ' '))}) Tj ET`,
  );
  if (input.providerTxId) {
    y -= 13;
    ops.push(
      `BT /F1 8.5 Tf 42 ${y} Td (Ma giao dich / Ref: ${toPdfAscii(input.providerTxId).slice(0, 46)}) Tj ET`,
    );
  }
  if (input.buyerEmail) {
    y -= 13;
    ops.push(
      `BT /F1 8.5 Tf 42 ${y} Td (Email: ${toPdfAscii(input.buyerEmail).slice(0, 48)}) Tj ET`,
    );
  }

  // Table header
  const tableTop = Math.min(y - 26, qrY - 36);
  ops.push('0.94 0.90 0.83 rg');
  ops.push(`42 ${tableTop - 20} ${pageW - 84} 20 re f`);
  ops.push('0.11 0.08 0.06 rg');
  ops.push(`BT /F2 8.5 Tf 48 ${tableTop - 13} Td (STT) Tj ET`);
  ops.push(`BT /F2 8.5 Tf 78 ${tableTop - 13} Td (San pham / Item) Tj ET`);
  ops.push(`BT /F2 8.5 Tf 350 ${tableTop - 13} Td (SL) Tj ET`);
  ops.push(`BT /F2 8.5 Tf 395 ${tableTop - 13} Td (Don gia) Tj ET`);
  ops.push(`BT /F2 8.5 Tf 472 ${tableTop - 13} Td (Thanh tien) Tj ET`);

  let rowY = tableTop - 36;
  const displayItems = input.items.slice(0, 14);
  for (let i = 0; i < displayItems.length; i += 1) {
    const it = displayItems[i]!;
    const label = it.skuCode ? `[${it.skuCode}] ${it.itemName}` : it.itemName;
    ops.push(`BT /F1 8 Tf 48 ${rowY} Td (${i + 1}) Tj ET`);
    ops.push(`BT /F1 8 Tf 78 ${rowY} Td (${toPdfAscii(label).slice(0, 48)}) Tj ET`);
    ops.push(`BT /F1 8 Tf 352 ${rowY} Td (${it.qty}) Tj ET`);
    ops.push(`BT /F1 8 Tf 395 ${rowY} Td (${toPdfAscii(formatVndPdf(it.unitPriceVnd))}) Tj ET`);
    ops.push(`BT /F1 8 Tf 472 ${rowY} Td (${toPdfAscii(formatVndPdf(it.lineTotalVnd))}) Tj ET`);
    rowY -= 16;
  }
  if (input.items.length > displayItems.length) {
    ops.push(
      `BT /F1 7.5 Tf 78 ${rowY} Td (... +${input.items.length - displayItems.length} dong san pham khac) Tj ET`,
    );
    rowY -= 16;
  }

  // Summary box
  const summaryTop = Math.max(150, rowY - 14);
  ops.push('0.69 0.54 0.29 RG 0.8 w');
  ops.push(`42 ${summaryTop} m ${pageW - 42} ${summaryTop} l S`);

  let sy = summaryTop - 18;
  ops.push('0.11 0.08 0.06 rg');
  if (input.discountVnd && input.discountVnd > 0) {
    ops.push(
      `BT /F1 9 Tf 330 ${sy} Td (Chiet khau / Discount: -${toPdfAscii(formatVndPdf(input.discountVnd))}) Tj ET`,
    );
    sy -= 14;
  }
  if (input.shippingFeeVnd && input.shippingFeeVnd > 0) {
    ops.push(
      `BT /F1 9 Tf 330 ${sy} Td (Phi van chuyen / Shipping: ${toPdfAscii(formatVndPdf(input.shippingFeeVnd))}) Tj ET`,
    );
    sy -= 14;
  }

  // Highlight total
  ops.push('0.96 0.93 0.86 rg');
  ops.push(`310 ${sy - 16} ${pageW - 352} 28 re f`);
  ops.push('0.69 0.54 0.29 RG 0.9 w');
  ops.push(`310 ${sy - 16} ${pageW - 352} 28 re S`);
  ops.push('0.11 0.08 0.06 rg');
  const amountLabel =
    input.receiptType === 'REFUND_VOUCHER' ? 'TONG HOAN TIEN:' : 'TONG THANH TOAN:';
  ops.push(
    `BT /F2 10.5 Tf 320 ${sy - 5} Td (${amountLabel} ${toPdfAscii(formatVndPdf(input.amountVnd))}) Tj ET`,
  );

  // Footer
  ops.push('0.45 0.38 0.32 rg');
  ops.push(
    `BT /F1 7.5 Tf 42 54 Td (URL Xac thuc / Verify URL: ${toPdfAscii(input.verifyUrl).slice(0, 96)}) Tj ET`,
  );
  ops.push(
    `BT /F1 7 Tf 42 40 Td (Chung tu dien tu duoc ky xac thuc HMAC-SHA256 boi TryVibe Atelier - Khong thay the Hoa don GTGT neu khach chua yeu cau xuat VAT.) Tj ET`,
  );

  return assemblePdf14(pageW, pageH, ops);
}

export interface VietnamEInvoicePdfInput {
  invoiceKind: 'ORIGINAL' | 'ADJUSTMENT_DECREASE' | 'ADJUSTMENT_INCREASE' | 'REPLACEMENT';
  formCode: string;
  symbol: string;
  invoiceNumber: string;
  issuedAtIso: string;
  orderCode: string;
  cqtCode: string;
  lookupCode: string;
  provider: string;
  sellerLegalName: string;
  sellerTaxCode: string;
  sellerAddress: string;
  sellerBankAccount?: string | null;
  buyerType: 'PERSONAL' | 'CORPORATE';
  buyerCompanyName?: string | null;
  buyerFullName: string;
  buyerTaxCode?: string | null;
  buyerAddress: string;
  buyerEmail: string;
  paymentMethodLabel: string;
  subtotalBeforeVatVnd: number;
  discountTotalVnd: number;
  shippingFeeBeforeVatVnd: number;
  vatRatePct: number;
  vatAmountVnd: number;
  grandTotalVnd: number;
  amountInWordsVi: string;
  parentRef?: {
    symbol: string;
    invoiceNumber: string;
    issuedDate: string;
    reason?: string | null;
  } | null;
  qrLookupUrl: string;
  xmlSha256: string;
  items: Array<{
    lineNo: number;
    itemName: string;
    unitName: string;
    qty: number;
    unitPriceBeforeVatVnd: number;
    discountAllocatedVnd: number;
    lineSubtotalBeforeVatVnd: number;
    vatRatePct: number;
    vatAmountVnd: number;
    lineTotalVnd: number;
  }>;
}

/**
 * Generates a formal Circular 78/2021/TT-BTC Vietnamese VAT E-Invoice `%PDF-1.4` representation
 * with ISO/IEC 18004 QR code, 34-char CQT code, line-level VAT table, amount in Vietnamese words,
 * and Seller + CQT Digital Signature confirmation boxes.
 */
export function buildVietnamEInvoicePdf(input: VietnamEInvoicePdfInput): Buffer {
  const pageW = 595; // A4
  const pageH = 842;
  const ops: string[] = [];

  // White/ivory clean official VAT invoice canvas + double border
  ops.push('1 1 1 rg');
  ops.push(`0 0 ${pageW} ${pageH} re f`);
  ops.push('0.11 0.08 0.06 RG 1.4 w');
  ops.push(`20 20 ${pageW - 40} ${pageH - 40} re S`);
  ops.push('0.69 0.54 0.29 RG 0.6 w');
  ops.push(`25 25 ${pageW - 50} ${pageH - 50} re S`);

  // Top banner
  ops.push('0.11 0.08 0.06 rg');
  ops.push(`25 ${pageH - 98} ${pageW - 50} 73 re f`);

  const heading =
    input.invoiceKind === 'ADJUSTMENT_DECREASE'
      ? 'HOA DON GIA TRI GIA TANG (DIEU CHINH GIAM)'
      : input.invoiceKind === 'ADJUSTMENT_INCREASE'
        ? 'HOA DON GIA TRI GIA TANG (DIEU CHINH TANG)'
        : input.invoiceKind === 'REPLACEMENT'
          ? 'HOA DON GIA TRI GIA TANG (THAY THE)'
          : 'HOA DON GIA TRI GIA TANG (BAN THE HIEN HDDT)';

  ops.push('0.98 0.97 0.94 rg');
  ops.push(`BT /F2 13 Tf 38 ${pageH - 48} Td (${toPdfAscii(heading)}) Tj ET`);
  ops.push(
    `BT /F1 8.5 Tf 38 ${pageH - 65} Td (Theo Nghi dinh 123/2020/ND-CP & Thong tu 78/2021/TT-BTC) Tj ET`,
  );
  ops.push(
    `BT /F2 8.5 Tf 38 ${pageH - 83} Td (Mau so / Form: ${toPdfAscii(input.formCode)} | Ky hieu / Symbol: ${toPdfAscii(input.symbol)} | So / No: ${toPdfAscii(input.invoiceNumber)}) Tj ET`,
  );

  // Top-right QR box
  const qrBoxPt = 94;
  const qrX = pageW - 36 - qrBoxPt;
  const qrY = pageH - 208;
  const qrRendered = renderIsoQrVectorOps(input.qrLookupUrl, qrX, qrY, qrBoxPt);
  ops.push(...qrRendered.ops);
  ops.push('0.35 0.29 0.24 rg');
  ops.push(
    `BT /F1 6 Tf ${qrX.toFixed(2)} ${(qrY - 10).toFixed(2)} Td (QR Tra cuu HDDT ISO v${qrRendered.version}) Tj ET`,
  );

  // Seller + CQT Block
  let y = pageH - 118;
  ops.push('0.11 0.08 0.06 rg');
  ops.push(`BT /F2 9 Tf 38 ${y} Td (DON VI BAN HANG / SELLER: ${toPdfAscii(input.sellerLegalName).slice(0, 52)}) Tj ET`);
  y -= 13;
  ops.push(`BT /F1 8.5 Tf 38 ${y} Td (Ma so thue / Seller MST: ${toPdfAscii(input.sellerTaxCode)} | Ngay lap / Date: ${toPdfAscii(input.issuedAtIso.slice(0, 10))}) Tj ET`);
  y -= 12;
  for (const line of wrapAsciiLines(`Dia chi: ${input.sellerAddress}`, 68, 2)) {
    ops.push(`BT /F1 8 Tf 38 ${y} Td (${line}) Tj ET`);
    y -= 11;
  }
  ops.push(
    `BT /F2 8 Tf 38 ${y} Td (Ma CQT / Tax Auth Code: ${toPdfAscii(input.cqtCode)}) Tj ET`,
  );
  y -= 12;
  ops.push(
    `BT /F1 8 Tf 38 ${y} Td (Ma tra cuu / Lookup: ${toPdfAscii(input.lookupCode)} | Ma don: ${toPdfAscii(input.orderCode)} | T-VAN: ${toPdfAscii(input.provider)}) Tj ET`,
  );

  // Related parent invoice notice for Adjustment / Replacement
  if (input.parentRef) {
    y -= 16;
    ops.push('0.98 0.94 0.88 rg');
    ops.push(`38 ${y - 6} ${pageW - 76} 22 re f`);
    ops.push('0.69 0.54 0.29 RG 0.6 w');
    ops.push(`38 ${y - 6} ${pageW - 76} 22 re S`);
    ops.push('0.11 0.08 0.06 rg');
    const relPrefix =
      input.invoiceKind === 'REPLACEMENT'
        ? 'Thay the cho HDDT'
        : 'Dieu chinh cho HDDT';
    ops.push(
      `BT /F2 7.5 Tf 44 ${y + 3} Td (${relPrefix}: Ky hieu ${toPdfAscii(input.parentRef.symbol)}, So ${toPdfAscii(input.parentRef.invoiceNumber)}, Ngay ${toPdfAscii(input.parentRef.issuedDate)} | Ly do: ${toPdfAscii(input.parentRef.reason || 'Dieu chinh theo RMA').slice(0, 46)}) Tj ET`,
    );
    y -= 8;
  }

  // Buyer Block
  y -= 16;
  ops.push('0.69 0.54 0.29 RG 0.7 w');
  ops.push(`38 ${y} m ${pageW - 38} ${y} l S`);
  y -= 14;
  ops.push('0.11 0.08 0.06 rg');
  ops.push(`BT /F2 8.5 Tf 38 ${y} Td (THONG TIN NGUOI MUA / BUYER (${toPdfAscii(input.buyerType)})) Tj ET`);
  y -= 13;
  if (input.buyerCompanyName) {
    ops.push(
      `BT /F2 8.5 Tf 38 ${y} Td (Ten don vi / Company: ${toPdfAscii(input.buyerCompanyName).slice(0, 68)}) Tj ET`,
    );
    y -= 12;
  }
  ops.push(
    `BT /F1 8.5 Tf 38 ${y} Td (Ho ten nguoi mua / Buyer: ${toPdfAscii(input.buyerFullName).slice(0, 44)} | MST: ${toPdfAscii(input.buyerTaxCode || 'Khach le')}) Tj ET`,
  );
  y -= 12;
  ops.push(
    `BT /F1 8 Tf 38 ${y} Td (Dia chi / Address: ${toPdfAscii(input.buyerAddress).slice(0, 74)}) Tj ET`,
  );
  y -= 12;
  ops.push(
    `BT /F1 8 Tf 38 ${y} Td (Hinh thuc TT: ${toPdfAscii(input.paymentMethodLabel)} | Email nhan HDDT: ${toPdfAscii(input.buyerEmail).slice(0, 48)}) Tj ET`,
  );

  // Items table
  y -= 18;
  ops.push('0.94 0.90 0.83 rg');
  ops.push(`38 ${y - 20} ${pageW - 76} 20 re f`);
  ops.push('0.11 0.08 0.06 rg');
  ops.push(`BT /F2 7.5 Tf 42 ${y - 13} Td (STT) Tj ET`);
  ops.push(`BT /F2 7.5 Tf 64 ${y - 13} Td (Ten hang hoa, dich vu) Tj ET`);
  ops.push(`BT /F2 7.5 Tf 248 ${y - 13} Td (DVT) Tj ET`);
  ops.push(`BT /F2 7.5 Tf 278 ${y - 13} Td (SL) Tj ET`);
  ops.push(`BT /F2 7.5 Tf 305 ${y - 13} Td (Don gia) Tj ET`);
  ops.push(`BT /F2 7.5 Tf 372 ${y - 13} Td (Thanh tien) Tj ET`);
  ops.push(`BT /F2 7.5 Tf 438 ${y - 13} Td (VAT ${input.vatRatePct}%) Tj ET`);
  ops.push(`BT /F2 7.5 Tf 492 ${y - 13} Td (Cong) Tj ET`);

  let rowY = y - 34;
  for (const item of input.items.slice(0, 12)) {
    ops.push(`BT /F1 7.5 Tf 44 ${rowY} Td (${item.lineNo}) Tj ET`);
    ops.push(`BT /F1 7.5 Tf 64 ${rowY} Td (${toPdfAscii(item.itemName).slice(0, 34)}) Tj ET`);
    ops.push(`BT /F1 7.5 Tf 248 ${rowY} Td (${toPdfAscii(item.unitName).slice(0, 8)}) Tj ET`);
    ops.push(`BT /F1 7.5 Tf 278 ${rowY} Td (${item.qty}) Tj ET`);
    ops.push(`BT /F1 7 Tf 305 ${rowY} Td (${toPdfAscii(formatVndPdf(item.unitPriceBeforeVatVnd))}) Tj ET`);
    ops.push(`BT /F1 7 Tf 372 ${rowY} Td (${toPdfAscii(formatVndPdf(item.lineSubtotalBeforeVatVnd))}) Tj ET`);
    ops.push(`BT /F1 7 Tf 438 ${rowY} Td (${toPdfAscii(formatVndPdf(item.vatAmountVnd))}) Tj ET`);
    ops.push(`BT /F1 7 Tf 492 ${rowY} Td (${toPdfAscii(formatVndPdf(item.lineTotalVnd))}) Tj ET`);
    rowY -= 15;
  }

  if (input.shippingFeeBeforeVatVnd !== 0) {
    const shipVat =
      input.vatAmountVnd - input.items.reduce((s, l) => s + l.vatAmountVnd, 0);
    const shipTotal = input.shippingFeeBeforeVatVnd + shipVat;
    ops.push(`BT /F1 7.5 Tf 44 ${rowY} Td (${input.items.length + 1}) Tj ET`);
    ops.push(`BT /F1 7.5 Tf 64 ${rowY} Td (Phi van chuyen / Giao hang) Tj ET`);
    ops.push(`BT /F1 7.5 Tf 248 ${rowY} Td (Chuyen) Tj ET`);
    ops.push(`BT /F1 7.5 Tf 278 ${rowY} Td (1) Tj ET`);
    ops.push(`BT /F1 7 Tf 305 ${rowY} Td (${toPdfAscii(formatVndPdf(input.shippingFeeBeforeVatVnd))}) Tj ET`);
    ops.push(`BT /F1 7 Tf 372 ${rowY} Td (${toPdfAscii(formatVndPdf(input.shippingFeeBeforeVatVnd))}) Tj ET`);
    ops.push(`BT /F1 7 Tf 438 ${rowY} Td (${toPdfAscii(formatVndPdf(shipVat))}) Tj ET`);
    ops.push(`BT /F1 7 Tf 492 ${rowY} Td (${toPdfAscii(formatVndPdf(shipTotal))}) Tj ET`);
    rowY -= 15;
  }

  // VAT Totals summary
  const totY = Math.max(210, rowY - 10);
  ops.push('0.69 0.54 0.29 RG 0.8 w');
  ops.push(`38 ${totY} m ${pageW - 38} ${totY} l S`);

  let sy = totY - 16;
  ops.push('0.11 0.08 0.06 rg');
  ops.push(
    `BT /F1 8.5 Tf 310 ${sy} Td (Cong tien hang truoc thue: ${toPdfAscii(formatVndPdf(input.subtotalBeforeVatVnd))}) Tj ET`,
  );
  sy -= 14;
  ops.push(
    `BT /F1 8.5 Tf 310 ${sy} Td (Tien thue GTGT (${input.vatRatePct}%): ${toPdfAscii(formatVndPdf(input.vatAmountVnd))}) Tj ET`,
  );
  sy -= 16;
  ops.push(
    `BT /F2 10 Tf 310 ${sy} Td (TONG CONG THANH TOAN: ${toPdfAscii(formatVndPdf(input.grandTotalVnd))}) Tj ET`,
  );
  sy -= 16;
  for (const wLine of wrapAsciiLines(`So tien viet bang chu: ${input.amountInWordsVi}`, 86, 2)) {
    ops.push(`BT /F2 8 Tf 38 ${sy} Td (${wLine}) Tj ET`);
    sy -= 12;
  }

  // Seller Digital Signature Box & CQT Signature Box
  const sigBoxY = 66;
  const sigBoxW = 246;
  const sigBoxH = 68;
  // Seller box (left)
  ops.push('0.96 0.98 0.95 rg');
  ops.push(`38 ${sigBoxY} ${sigBoxW} ${sigBoxH} re f`);
  ops.push('0.18 0.49 0.31 RG 0.8 w');
  ops.push(`38 ${sigBoxY} ${sigBoxW} ${sigBoxH} re S`);
  ops.push('0.10 0.35 0.20 rg');
  ops.push(`BT /F2 7.5 Tf 46 ${sigBoxY + 52} Td (SIGNATURE VALID - CHU KY SO NGUOI BAN) Tj ET`);
  ops.push(`BT /F1 7 Tf 46 ${sigBoxY + 38} Td (Ky boi: ${toPdfAscii(input.sellerLegalName).slice(0, 38)}) Tj ET`);
  ops.push(`BT /F1 7 Tf 46 ${sigBoxY + 25} Td (MST: ${toPdfAscii(input.sellerTaxCode)} | Ngay ky: ${toPdfAscii(input.issuedAtIso.slice(0, 19))}) Tj ET`);
  ops.push(`BT /F1 6.5 Tf 46 ${sigBoxY + 12} Td (XML SHA-256: ${toPdfAscii(input.xmlSha256.slice(0, 28))}...) Tj ET`);

  // CQT box (right)
  const rightBoxX = pageW - 38 - sigBoxW;
  ops.push('0.96 0.97 0.99 rg');
  ops.push(`${rightBoxX} ${sigBoxY} ${sigBoxW} ${sigBoxH} re f`);
  ops.push('0.20 0.36 0.62 RG 0.8 w');
  ops.push(`${rightBoxX} ${sigBoxY} ${sigBoxW} ${sigBoxH} re S`);
  ops.push('0.12 0.25 0.48 rg');
  ops.push(`BT /F2 7.5 Tf ${rightBoxX + 8} ${sigBoxY + 52} Td (DA CAP MA CO QUAN THUE / CQT SIGNED) Tj ET`);
  ops.push(`BT /F1 7 Tf ${rightBoxX + 8} ${sigBoxY + 38} Td (Ma CQT: ${toPdfAscii(input.cqtCode)}) Tj ET`);
  ops.push(`BT /F1 7 Tf ${rightBoxX + 8} ${sigBoxY + 25} Td (Ky boi: TONG CUC THUE - ${toPdfAscii(input.provider)}) Tj ET`);
  ops.push(`BT /F1 6.5 Tf ${rightBoxX + 8} ${sigBoxY + 12} Td (Tra cuu tai: hoadondientu.gdt.gov.vn | ${toPdfAscii(input.lookupCode)}) Tj ET`);

  // Footer
  ops.push('0.45 0.40 0.35 rg');
  ops.push(
    `BT /F1 6.5 Tf 38 38 Td (Ban the hien cua hoa don dien tu - Co gia tri phap ly theo Nghi dinh 123/2020/ND-CP & Thong tu 78/2021/TT-BTC.) Tj ET`,
  );

  return assemblePdf14(pageW, pageH, ops);
}
