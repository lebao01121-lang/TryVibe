import * as zlib from 'node:zlib';
import { encodeIsoQrMatrix } from '@atelier/contracts';

/**
 * Architecture v9.0 (Stage 6.3 & Wave 2) — Zero-dependency Internal-Led Inbound ERP Document & VietQR Generator:
 * 1. `generatePoZaloSheetPdf` / `generatePoZaloSheetPng`: Printable A4 `%PDF-1.4` & crisp `960x1280` `%PNG`
 *    Purchase Order Sheet (Color x Size Matrix, quantities, unit costs, delivery date, warehouse address)
 *    ready to send inline via Zalo to workshops (`0 MB GPU VRAM`).
 * 2. `generateRtvSlipPdf`: Printable A4 `%PDF-1.4` Return-to-Vendor defect slip to clip onto parcels.
 * 3. `generateInternalStatementPdf` / `generateInternalStatementPng`: Printable A4 `%PDF-1.4` & crisp `960x1280` `%PNG`
 *    Bảng Kê Đối Soát Tiền Hàng (`INTERNAL_STATEMENT`) for `HOUSEHOLD_WORKSHOP` suppliers without VAT XML.
 * 4. `buildVietQrPayload` & `encodeIsoQrSvg`: Genuine EMVCo / Napas 247 VietQR payload (CRC16-CCITT)
 *    + real ISO/IEC 18004 QR Code SVG (ECC Level M, 4-module quiet zone).
 */

function toCleanAscii(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .replace(/[^\x20-\x7E]/g, ' ');
}

function toPdfAscii(input: string): string {
  const ascii = toCleanAscii(input);
  return ascii.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function truncateText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(0, maxLen - 3))}...`;
}

function formatVndAscii(amount: number): string {
  return `${Math.max(0, Math.round(amount)).toLocaleString('en-US')} VND`;
}

function wrapA4Pdf(ops: string[]): Buffer {
  const stream = ops.join('\n');
  const streamBytes = Buffer.byteLength(stream, 'utf8');

  const objects: string[] = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n',
    `6 0 obj\n<< /Length ${streamBytes} >>\nstream\n${stream}\nendstream\nendobj\n`,
  ];

  const header = '%PDF-1.4\n';
  const lines: string[] = [header];
  const offsets: number[] = [0];
  let cursor = Buffer.byteLength(header, 'utf8');

  for (const obj of objects) {
    offsets.push(cursor);
    lines.push(obj);
    cursor += Buffer.byteLength(obj, 'utf8');
  }

  const xrefOffset = cursor;
  lines.push(`xref\n0 ${objects.length + 1}\n`);
  lines.push('0000000000 65535 f \n');
  for (let i = 1; i <= objects.length; i += 1) {
    lines.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  lines.push(
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`,
  );

  return Buffer.from(lines.join(''), 'utf8');
}

const CANONICAL_SIZE_ORDER: readonly string[] = [
  'XXS',
  'XS',
  'S',
  'M',
  'L',
  'XL',
  'XXL',
  '2XL',
  '3XL',
  'XXXL',
  '26',
  '27',
  '28',
  '29',
  '30',
  '31',
  '32',
  '33',
  '34',
  'FREE',
  'FREESIZE',
] as const;

const RECOGNIZED_SIZE_REGEX =
  /^(.*?)[-_](XXXL|3XL|2XL|XXL|XXS|XS|XL|FREESIZE|FREE|S|M|L|2[6-9]|3[0-4])$/;

export function parseColorAndSize(skuCode: string): { styleKey: string; size: string } {
  const clean = skuCode.trim().toUpperCase();
  const sizeMatch = clean.match(RECOGNIZED_SIZE_REGEX);
  if (sizeMatch) {
    return { styleKey: sizeMatch[1] || clean, size: sizeMatch[2]! };
  }
  return { styleKey: clean, size: 'M' };
}

function resolveMatrixSizeColumns(sizesPresent: readonly string[]): string[] {
  const defaultStandard = ['XS', 'S', 'M', 'L', 'XL'];
  const uniqueSizes = Array.from(new Set(sizesPresent));
  const hasExtended = uniqueSizes.some((s) => !defaultStandard.includes(s));
  if (!hasExtended) {
    return [...defaultStandard, 'OTHER'];
  }
  const ordered = CANONICAL_SIZE_ORDER.filter((s) => uniqueSizes.includes(s));
  for (const fallback of ['S', 'M', 'L', 'XL']) {
    if (ordered.length >= 5) break;
    if (!ordered.includes(fallback)) {
      ordered.push(fallback);
    }
  }
  ordered.sort(
    (a, b) => CANONICAL_SIZE_ORDER.indexOf(a) - CANONICAL_SIZE_ORDER.indexOf(b),
  );
  return [...ordered.slice(0, 6), 'OTHER'];
}

// ============================================================================
// 1. PO Zalo Sheet PDF (Phiếu Đặt Hàng gửi nhóm Zalo Xưởng)
// ============================================================================

export interface PoZaloSheetPdfInput {
  poNumber: string;
  status: string;
  inboundMode: string;
  supplierCode: string;
  supplierName: string;
  supplierTaxType: string;
  supplierZaloPhone: string | null;
  supplierAddress: string | null;
  warehouseCode: string;
  warehouseName: string;
  warehouseAddress: string | null;
  expectedDeliveryDate: string;
  paymentTermCode: string | null;
  depositPaidVnd: number;
  totalAmountVnd: number;
  notes: string | null;
  createdAt: string;
  items: ReadonlyArray<{
    skuCode: string;
    productName: string | null;
    orderedQty: number;
    unitCostVnd: number;
  }>;
}

export function generatePoZaloSheetPdf(input: PoZaloSheetPdfInput): Buffer {
  const ops: string[] = [];
  const addText = (x: number, y: number, font: 'F1' | 'F2', size: number, text: string) => {
    ops.push(`BT /${font} ${size} Tf ${x} ${y} Td (${toPdfAscii(text)}) Tj ET`);
  };
  const addLine = (x1: number, y1: number, x2: number, y2: number, width = 0.75) => {
    ops.push(`${width} w ${x1} ${y1} m ${x2} ${y2} l S`);
  };
  const addRect = (x: number, y: number, w: number, h: number) => {
    ops.push(`0.6 w ${x} ${y} ${w} ${h} re S`);
  };

  // Header
  ops.push('0.11 0.08 0.06 rg 36 774 523 44 re f');
  ops.push('0.98 0.96 0.90 rg');
  addText(48, 798, 'F2', 13.5, 'TRYVIBE FASHION STORE - PHIEU DAT HANG XUONG (ZALO SHEET)');
  addText(
    48,
    782,
    'F1',
    8.5,
    `PO: ${input.poNumber}  |  Trang thai: ${input.status}  |  Mode: ${input.inboundMode}`,
  );
  ops.push('0 0 0 rg');

  // Supplier & Warehouse info boxes
  addRect(36, 682, 256, 82);
  addRect(303, 682, 256, 82);

  addText(44, 750, 'F2', 9, 'XUONG / NHA CUNG CAP (SUPPLIER):');
  addText(44, 736, 'F2', 8.5, truncateText(`${input.supplierCode} - ${input.supplierName}`, 44));
  addText(44, 722, 'F1', 8, `Loai hinh: ${input.supplierTaxType}`);
  addText(44, 708, 'F1', 8, `Zalo / SDT: ${input.supplierZaloPhone ?? 'N/A'}`);
  addText(44, 694, 'F1', 7.5, truncateText(`Dia chi: ${input.supplierAddress ?? 'N/A'}`, 46));

  addText(311, 750, 'F2', 9, 'KHO NHAN HANG (TRYVIBE WAREHOUSE):');
  addText(311, 736, 'F2', 8.5, truncateText(`${input.warehouseCode} - ${input.warehouseName}`, 42));
  addText(
    311,
    722,
    'F1',
    7.5,
    truncateText(`Dia chi giao: ${input.warehouseAddress ?? 'Kho Trung Tam TryVibe'}`, 46),
  );
  addText(311, 708, 'F2', 8.5, `Ngay hen giao: ${input.expectedDeliveryDate}`);
  addText(311, 694, 'F1', 8, `Dieu khoan TT: ${input.paymentTermCode ?? 'COD_B2B'}`);

  // Color x Size Matrix Table
  const parsedItems = input.items.map((it) => ({
    item: it,
    parsed: parseColorAndSize(it.skuCode),
  }));
  const sizeCols = resolveMatrixSizeColumns(parsedItems.map((p) => p.parsed.size));
  const matrixMap = new Map<
    string,
    { label: string; counts: Record<string, number>; total: number }
  >();
  for (const { item: it, parsed } of parsedItems) {
    const { styleKey, size } = parsed;
    const colKey = sizeCols.includes(size) ? size : 'OTHER';
    const existing = matrixMap.get(styleKey) ?? {
      label: it.productName ? `${styleKey} (${it.productName})` : styleKey,
      counts: Object.fromEntries(sizeCols.map((c) => [c, 0])),
      total: 0,
    };
    existing.counts[colKey] = (existing.counts[colKey] ?? 0) + it.orderedQty;
    existing.total += it.orderedQty;
    matrixMap.set(styleKey, existing);
  }

  let y = 662;
  addText(36, y, 'F2', 10, '1. BANG MA TRAN MAU x SIZE (COLOR x SIZE MATRIX)');
  y -= 14;
  addLine(36, y, 559, y, 1.0);
  addText(40, y - 12, 'F2', 8, 'Mau / Style (Color)');
  const colStartX = 250;
  const colStepX = Math.floor(250 / Math.max(1, sizeCols.length));
  sizeCols.forEach((col, idx) => {
    const headerLabel = col === 'OTHER' ? 'Khac' : col === 'FREESIZE' ? 'FREE' : col;
    addText(colStartX + idx * colStepX, y - 12, 'F2', 7.5, headerLabel);
  });
  addText(508, y - 12, 'F2', 8, 'Tong SL');
  y -= 18;
  addLine(36, y, 559, y, 0.7);

  const matrixRows = Array.from(matrixMap.values()).slice(0, 8);
  for (const row of matrixRows) {
    y -= 16;
    addText(40, y, 'F1', 8, truncateText(row.label, 38));
    sizeCols.forEach((col, idx) => {
      addText(colStartX + idx * colStepX, y, 'F1', 8, String(row.counts[col] || '-'));
    });
    addText(508, y, 'F2', 8, String(row.total));
    addLine(36, y - 4, 559, y - 4, 0.25);
  }

  // Detailed SKU Pricing Table
  y -= 24;
  addText(36, y, 'F2', 10, '2. CHI TIET DON GIA & THANH TIEN THEO SKU');
  y -= 14;
  addLine(36, y, 559, y, 1.0);
  addText(40, y - 12, 'F2', 8, '#');
  addText(58, y - 12, 'F2', 8, 'SKU Code');
  addText(185, y - 12, 'F2', 8, 'Ten san pham / Mau');
  addText(365, y - 12, 'F2', 8, 'SL Dat');
  addText(415, y - 12, 'F2', 8, 'Don gia (VND)');
  addText(492, y - 12, 'F2', 8, 'Thanh tien');
  y -= 18;
  addLine(36, y, 559, y, 0.7);

  let totalUnits = 0;
  const maxLines = 14;
  for (let i = 0; i < Math.min(input.items.length, maxLines); i += 1) {
    const it = input.items[i];
    totalUnits += it.orderedQty;
    y -= 16;
    addText(40, y, 'F1', 8, String(i + 1));
    addText(58, y, 'F1', 8, truncateText(it.skuCode, 22));
    addText(185, y, 'F1', 8, truncateText(it.productName ?? it.skuCode, 32));
    addText(370, y, 'F2', 8, String(it.orderedQty));
    addText(415, y, 'F1', 8, formatVndAscii(it.unitCostVnd));
    addText(492, y, 'F2', 8, formatVndAscii(it.orderedQty * it.unitCostVnd));
    addLine(36, y - 4, 559, y - 4, 0.25);
  }
  for (let i = maxLines; i < input.items.length; i += 1) {
    totalUnits += input.items[i].orderedQty;
  }

  // Summary box
  const summaryY = Math.max(120, y - 74);
  addRect(303, summaryY, 256, 62);
  addText(312, summaryY + 46, 'F1', 8.5, `Tong so luong dat: ${totalUnits} san pham`);
  addText(312, summaryY + 32, 'F2', 9, `Tong tien hang: ${formatVndAscii(input.totalAmountVnd)}`);
  addText(312, summaryY + 18, 'F1', 8.5, `Da dat coc: ${formatVndAscii(input.depositPaidVnd)}`);
  addText(
    312,
    summaryY + 5,
    'F2',
    9,
    `Con phai thanh toan: ${formatVndAscii(Math.max(0, input.totalAmountVnd - input.depositPaidVnd))}`,
  );

  if (input.notes) {
    addText(36, summaryY + 40, 'F2', 8, 'Ghi chu gui xuong:');
    addText(36, summaryY + 26, 'F1', 8, truncateText(input.notes, 48));
  }
  addText(36, summaryY + 8, 'F1', 7.5, `Ngay lap phieu: ${input.createdAt.slice(0, 19)}`);

  // Footer
  addLine(36, 66, 559, 66, 0.6);
  addText(36, 50, 'F1', 8, 'Thu mua TryVibe ky ten: ___________________');
  addText(310, 50, 'F1', 8, 'Chu xuong xac nhan qua Zalo: ___________________');
  addText(
    36,
    34,
    'F1',
    7,
    'Huong dan: Gui file PDF / anh chup phieu nay vao nhom Zalo xuong de xac nhan don hang & ngay giao.',
  );

  return wrapA4Pdf(ops);
}

// ============================================================================
// 2. RTV Return Slip PDF (Phiếu Xuất Trả Hàng Lỗi kẹp bao hàng gửi Xưởng)
// ============================================================================

export interface RtvSlipPdfInput {
  rtvNumber: string;
  poNumber: string | null;
  grnNumber: string | null;
  supplierName: string;
  supplierZaloPhone: string | null;
  warehouseCode: string;
  status: string;
  reason: string;
  carrierName: string | null;
  trackingCode: string | null;
  totalReturnQty: number;
  totalReturnValueVnd: number;
  debitNoteNumber: string | null;
  createdAt: string;
  items: ReadonlyArray<{
    skuCode: string;
    batchCode: string | null;
    qty: number;
    unitCostVnd: number;
    defectReasonCode: string;
  }>;
}

export function generateRtvSlipPdf(input: RtvSlipPdfInput): Buffer {
  const ops: string[] = [];
  const addText = (x: number, y: number, font: 'F1' | 'F2', size: number, text: string) => {
    ops.push(`BT /${font} ${size} Tf ${x} ${y} Td (${toPdfAscii(text)}) Tj ET`);
  };
  const addLine = (x1: number, y1: number, x2: number, y2: number, width = 0.75) => {
    ops.push(`${width} w ${x1} ${y1} m ${x2} ${y2} l S`);
  };

  ops.push('0.55 0.18 0.18 rg 36 774 523 44 re f');
  ops.push('1 1 1 rg');
  addText(48, 798, 'F2', 13.5, 'TRYVIBE FASHION STORE - PHIEU XUAT TRA HANG LOI (RTV SLIP)');
  addText(
    48,
    782,
    'F1',
    8.5,
    `Ma RTV: ${input.rtvNumber}  |  Trang thai: ${input.status}  |  Debit Note: ${input.debitNoteNumber ?? 'AUTO'}`,
  );
  ops.push('0 0 0 rg');

  addText(36, 750, 'F2', 9, `Xuong / NCC nhan lai: ${truncateText(input.supplierName, 52)}`);
  addText(36, 735, 'F1', 8.5, `Zalo/SDT: ${input.supplierZaloPhone ?? 'N/A'}  |  Kho xuat tra: ${input.warehouseCode}`);
  addText(36, 720, 'F1', 8.5, `PO: ${input.poNumber ?? 'N/A'}  |  GRN: ${input.grnNumber ?? 'N/A'}`);
  addText(
    36,
    705,
    'F1',
    8.5,
    `Don vi gui tra / Chanh xe: ${input.carrierName ?? 'N/A'}  |  Ma van don: ${input.trackingCode ?? 'N/A'}`,
  );
  addText(36, 690, 'F1', 8.5, `Ly do xuat tra: ${truncateText(input.reason, 82)}`);

  let y = 664;
  addLine(36, y, 559, y, 1.0);
  addText(40, y - 12, 'F2', 8, '#');
  addText(58, y - 12, 'F2', 8, 'SKU Code');
  addText(175, y - 12, 'F2', 8, 'Lo (Batch)');
  addText(275, y - 12, 'F2', 8, 'Ma loi QC');
  addText(380, y - 12, 'F2', 8, 'SL Tra');
  addText(425, y - 12, 'F2', 8, 'Don gia');
  addText(492, y - 12, 'F2', 8, 'Gia tri can tru');
  y -= 18;
  addLine(36, y, 559, y, 0.7);

  for (let i = 0; i < Math.min(input.items.length, 20); i += 1) {
    const it = input.items[i];
    y -= 17;
    addText(40, y, 'F1', 8, String(i + 1));
    addText(58, y, 'F1', 8, truncateText(it.skuCode, 20));
    addText(175, y, 'F1', 8, truncateText(it.batchCode ?? 'N/A', 16));
    addText(275, y, 'F1', 8, truncateText(it.defectReasonCode, 18));
    addText(384, y, 'F2', 8, String(it.qty));
    addText(425, y, 'F1', 8, formatVndAscii(it.unitCostVnd));
    addText(492, y, 'F2', 8, formatVndAscii(it.qty * it.unitCostVnd));
    addLine(36, y - 4, 559, y - 4, 0.25);
  }

  y -= 30;
  addText(36, y, 'F2', 10, `TONG SL TRA LAI: ${input.totalReturnQty} sp`);
  addText(
    300,
    y,
    'F2',
    10,
    `TONG GIA TRI CAN TRU CONG NO: ${formatVndAscii(input.totalReturnValueVnd)}`,
  );

  addLine(36, 70, 559, 70, 0.6);
  addText(36, 54, 'F1', 8, 'Thu kho xuat hang ky: ___________________');
  addText(310, 54, 'F1', 8, 'Tai xe / Dai dien xuong nhan hang ky: ___________________');
  addText(36, 38, 'F1', 7, `Ngay tao: ${input.createdAt.slice(0, 19)} - Kep phieu nay vao bao hang loi gui tra xuong.`);

  return wrapA4Pdf(ops);
}

// ============================================================================
// 3. Household Workshop Internal Statement PDF (Bảng Kê Đối Soát Tiền Hàng)
// ============================================================================

export interface InternalStatementPdfInput {
  statementNumber: string;
  poNumber: string;
  grnNumber: string | null;
  supplierName: string;
  supplierZaloPhone: string | null;
  bankName: string | null;
  bankAccountNo: string | null;
  bankAccountHolder: string | null;
  invoiceDate: string;
  matchStatus: string;
  grossAmountVnd: number;
  depositDeductedVnd: number;
  debitOffsetVnd: number;
  paidAmountVnd: number;
  balanceDueVnd: number;
  lines: ReadonlyArray<{
    skuCode: string;
    invoicedQty: number;
    unitPriceVnd: number;
    lineSubtotalVnd: number;
  }>;
}

export function generateInternalStatementPdf(input: InternalStatementPdfInput): Buffer {
  const ops: string[] = [];
  const addText = (x: number, y: number, font: 'F1' | 'F2', size: number, text: string) => {
    ops.push(`BT /${font} ${size} Tf ${x} ${y} Td (${toPdfAscii(text)}) Tj ET`);
  };
  const addLine = (x1: number, y1: number, x2: number, y2: number, width = 0.75) => {
    ops.push(`${width} w ${x1} ${y1} m ${x2} ${y2} l S`);
  };

  ops.push('0.11 0.08 0.06 rg 36 774 523 44 re f');
  ops.push('0.98 0.96 0.90 rg');
  addText(48, 798, 'F2', 12.5, 'TRYVIBE FASHION STORE - BANG KE DOI SOAT TIEN HANG (HO KD / XUONG)');
  addText(
    48,
    782,
    'F1',
    8.5,
    `So Bang Ke: ${input.statementNumber}  |  PO: ${input.poNumber}  |  Trang thai: ${input.matchStatus}`,
  );
  ops.push('0 0 0 rg');

  addText(36, 750, 'F2', 9, `Don vi cung cap (Khong VAT): ${truncateText(input.supplierName, 54)}`);
  addText(36, 735, 'F1', 8.5, `Zalo xac nhan: ${input.supplierZaloPhone ?? 'N/A'}  |  Ngay lap: ${input.invoiceDate}`);
  addText(
    36,
    720,
    'F1',
    8.5,
    `Tai khoan nhan tien: ${input.bankName ?? 'N/A'} - ${input.bankAccountNo ?? 'N/A'} (${input.bankAccountHolder ?? 'N/A'})`,
  );

  let y = 696;
  addLine(36, y, 559, y, 1.0);
  addText(40, y - 12, 'F2', 8, '#');
  addText(60, y - 12, 'F2', 8, 'Ma SKU');
  addText(310, y - 12, 'F2', 8, 'SL Dat Chuan');
  addText(395, y - 12, 'F2', 8, 'Don gia');
  addText(480, y - 12, 'F2', 8, 'Thanh tien');
  y -= 18;
  addLine(36, y, 559, y, 0.7);

  for (let i = 0; i < Math.min(input.lines.length, 20); i += 1) {
    const ln = input.lines[i];
    y -= 17;
    addText(40, y, 'F1', 8, String(i + 1));
    addText(60, y, 'F1', 8, truncateText(ln.skuCode, 40));
    addText(325, y, 'F2', 8, String(ln.invoicedQty));
    addText(395, y, 'F1', 8, formatVndAscii(ln.unitPriceVnd));
    addText(480, y, 'F2', 8, formatVndAscii(ln.lineSubtotalVnd));
    addLine(36, y - 4, 559, y - 4, 0.25);
  }

  y -= 24;
  addText(290, y, 'F1', 9, `1. Tong tien hang dat chuan (0% VAT):  ${formatVndAscii(input.grossAmountVnd)}`);
  y -= 16;
  addText(290, y, 'F1', 9, `2. Tru tien dat coc da chuyen:        -${formatVndAscii(input.depositDeductedVnd)}`);
  y -= 16;
  addText(290, y, 'F1', 9, `3. Tru hang loi RTV (Debit Note):     -${formatVndAscii(input.debitOffsetVnd)}`);
  y -= 16;
  addText(290, y, 'F1', 9, `4. Tru da thanh toan cac dot truoc:   -${formatVndAscii(input.paidAmountVnd)}`);
  y -= 20;
  addText(290, y, 'F2', 11, `CON PHAI CHUYEN KHOAN:  ${formatVndAscii(input.balanceDueVnd)}`);

  addLine(36, 70, 559, 70, 0.6);
  addText(36, 54, 'F1', 8, 'Ke toan TryVibe lap bang ke: ___________________');
  addText(310, 54, 'F1', 8, 'Chu xuong xac nhan qua Zalo: ___________________');

  return wrapA4Pdf(ops);
}

// ============================================================================
// 4. EMVCo / Napas 247 VietQR Payload + Real ISO/IEC 18004 QR SVG Encoder
// ============================================================================

function emvField(id: string, value: string): string {
  const len = String(value.length).padStart(2, '0');
  return `${id}${len}${value}`;
}

function crc16Ccitt(data: string): string {
  let crc = 0xffff;
  for (let i = 0; i < data.length; i += 1) {
    crc ^= data.charCodeAt(i) << 8;
    for (let j = 0; j < 8; j += 1) {
      if ((crc & 0x8000) !== 0) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

export function buildVietQrPayload(params: {
  bankBin: string;
  bankAccountNo: string;
  amountVnd: number;
  transferContent: string;
}): { emvQrPayload: string; vietQrImageUrl: string } {
  const cleanBin = params.bankBin.replace(/\D/g, '').slice(0, 6) || '970436';
  const cleanAccount = params.bankAccountNo.replace(/\s+/g, '');
  const cleanAmount = Math.max(0, Math.round(params.amountVnd));
  const cleanContent = toPdfAscii(params.transferContent).replace(/[\\()]/g, '').slice(0, 50);

  // Napas 247 IBFT to Account (QRIBFTTA)
  const beneficiaryInfo = emvField('00', cleanBin) + emvField('01', cleanAccount);
  const napasField38 =
    emvField('00', 'A000000727') + emvField('01', beneficiaryInfo) + emvField('02', 'QRIBFTTA');

  const basePayload =
    emvField('00', '01') +
    emvField('01', '12') +
    emvField('38', napasField38) +
    emvField('53', '704') +
    (cleanAmount > 0 ? emvField('54', String(cleanAmount)) : '') +
    emvField('58', 'VN') +
    emvField('62', emvField('08', cleanContent)) +
    '6304';

  const emvQrPayload = `${basePayload}${crc16Ccitt(basePayload)}`;
  const vietQrImageUrl = `https://img.vietqr.io/image/${encodeURIComponent(cleanBin)}-${encodeURIComponent(cleanAccount)}-compact2.png?amount=${cleanAmount}&addInfo=${encodeURIComponent(cleanContent)}`;
  return { emvQrPayload, vietQrImageUrl };
}

export function encodeIsoQrSvg(payload: string, moduleSize = 5): string {
  const { size, modules } = encodeIsoQrMatrix(payload);
  const quiet = 4;
  const dim = (size + quiet * 2) * moduleSize;
  const rects: string[] = [];
  for (let r = 0; r < size; r += 1) {
    const row = modules[r]!;
    for (let c = 0; c < size; c += 1) {
      if (row[c]) {
        rects.push(
          `<rect x="${(c + quiet) * moduleSize}" y="${(r + quiet) * moduleSize}" width="${moduleSize}" height="${moduleSize}"/>`,
        );
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" width="${dim}" height="${dim}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#FFFFFF"/><g fill="#111111">${rects.join('')}</g></svg>`;
}

// ============================================================================
// 5. Pure-CPU (0 MB VRAM) High-Resolution %PNG Renderers for Inline Zalo View
//    (`generatePoZaloSheetPng` & `generateInternalStatementPng`, 960 x 1280 px)
// ============================================================================

export const ZALO_DOCUMENT_PNG_WIDTH = 960 as const;
export const ZALO_DOCUMENT_PNG_HEIGHT = 1280 as const;

type RgbColor = readonly [number, number, number];

const PALETTE = {
  creamBg: [251, 247, 239] as RgbColor, // #FBF7EF
  white: [255, 255, 255] as RgbColor, // #FFFFFF
  rowAlt: [247, 241, 229] as RgbColor, // #F7F1E5
  espresso: [28, 20, 16] as RgbColor, // #1C1410
  espressoMid: [46, 34, 27] as RgbColor, // #2E221B
  inkMuted: [104, 88, 74] as RgbColor, // #68584A
  gold: [176, 138, 74] as RgbColor, // #B08A4A
  goldLight: [232, 202, 145] as RgbColor, // #E8CA91
  goldTintBg: [248, 240, 222] as RgbColor, // #F8F0DE
  border: [215, 203, 184] as RgbColor, // #D7CBB8
  gridLine: [226, 217, 202] as RgbColor, // #E2D9CA
} as const;

const PNG_CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function pngCrc32(typeBytes: Buffer, dataBytes: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < typeBytes.length; i += 1) {
    c = (PNG_CRC32_TABLE[(c ^ typeBytes[i]!) & 0xff]! ^ (c >>> 8)) >>> 0;
  }
  for (let i = 0; i < dataBytes.length; i += 1) {
    c = (PNG_CRC32_TABLE[(c ^ dataBytes[i]!) & 0xff]! ^ (c >>> 8)) >>> 0;
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(typeAscii: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(typeAscii, 'ascii');
  const lenBuf = Buffer.allocUnsafe(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.allocUnsafe(4);
  crcBuf.writeUInt32BE(pngCrc32(typeBuf, data), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

// Complete 5x7 printable ASCII bitmap font (each row is a 5-bit mask, MSB = left column)
const FONT_5X7: Readonly<Record<string, readonly [number, number, number, number, number, number, number]>> = {
  ' ': [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
  '!': [0x04, 0x04, 0x04, 0x04, 0x04, 0x00, 0x04],
  '"': [0x0a, 0x0a, 0x0a, 0x00, 0x00, 0x00, 0x00],
  '#': [0x0a, 0x1f, 0x0a, 0x0a, 0x1f, 0x0a, 0x00],
  '$': [0x04, 0x0f, 0x14, 0x0e, 0x05, 0x1e, 0x04],
  '%': [0x18, 0x19, 0x02, 0x04, 0x08, 0x13, 0x03],
  '&': [0x0c, 0x12, 0x14, 0x08, 0x15, 0x12, 0x0d],
  "'": [0x04, 0x04, 0x08, 0x00, 0x00, 0x00, 0x00],
  '(': [0x02, 0x04, 0x08, 0x08, 0x08, 0x04, 0x02],
  ')': [0x08, 0x04, 0x02, 0x02, 0x02, 0x04, 0x08],
  '*': [0x00, 0x04, 0x15, 0x0e, 0x15, 0x04, 0x00],
  '+': [0x00, 0x04, 0x04, 0x1f, 0x04, 0x04, 0x00],
  ',': [0x00, 0x00, 0x00, 0x00, 0x06, 0x04, 0x08],
  '-': [0x00, 0x00, 0x00, 0x1f, 0x00, 0x00, 0x00],
  '.': [0x00, 0x00, 0x00, 0x00, 0x00, 0x06, 0x06],
  '/': [0x01, 0x02, 0x02, 0x04, 0x08, 0x08, 0x10],
  '0': [0x0e, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0e],
  '1': [0x04, 0x0c, 0x04, 0x04, 0x04, 0x04, 0x0e],
  '2': [0x0e, 0x11, 0x01, 0x06, 0x08, 0x10, 0x1f],
  '3': [0x1f, 0x02, 0x04, 0x06, 0x01, 0x11, 0x0e],
  '4': [0x02, 0x06, 0x0a, 0x12, 0x1f, 0x02, 0x02],
  '5': [0x1f, 0x10, 0x1e, 0x01, 0x01, 0x11, 0x0e],
  '6': [0x06, 0x08, 0x10, 0x1e, 0x11, 0x11, 0x0e],
  '7': [0x1f, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
  '8': [0x0e, 0x11, 0x11, 0x0e, 0x11, 0x11, 0x0e],
  '9': [0x0e, 0x11, 0x11, 0x0f, 0x01, 0x02, 0x0c],
  ':': [0x00, 0x06, 0x06, 0x00, 0x06, 0x06, 0x00],
  ';': [0x00, 0x06, 0x06, 0x00, 0x06, 0x04, 0x08],
  '<': [0x02, 0x04, 0x08, 0x10, 0x08, 0x04, 0x02],
  '=': [0x00, 0x00, 0x1f, 0x00, 0x1f, 0x00, 0x00],
  '>': [0x08, 0x04, 0x02, 0x01, 0x02, 0x04, 0x08],
  '?': [0x0e, 0x11, 0x01, 0x06, 0x04, 0x00, 0x04],
  '@': [0x0e, 0x11, 0x17, 0x15, 0x17, 0x10, 0x0e],
  A: [0x0e, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  B: [0x1e, 0x11, 0x11, 0x1e, 0x11, 0x11, 0x1e],
  C: [0x0e, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0e],
  D: [0x1c, 0x12, 0x11, 0x11, 0x11, 0x12, 0x1c],
  E: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x1f],
  F: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x10],
  G: [0x0e, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0f],
  H: [0x11, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  I: [0x0e, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0e],
  J: [0x07, 0x02, 0x02, 0x02, 0x02, 0x12, 0x0c],
  K: [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11],
  L: [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1f],
  M: [0x11, 0x1b, 0x15, 0x15, 0x11, 0x11, 0x11],
  N: [0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11],
  O: [0x0e, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
  P: [0x1e, 0x11, 0x11, 0x1e, 0x10, 0x10, 0x10],
  Q: [0x0e, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0d],
  R: [0x1e, 0x11, 0x11, 0x1e, 0x14, 0x12, 0x11],
  S: [0x0f, 0x10, 0x10, 0x0e, 0x01, 0x01, 0x1e],
  T: [0x1f, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
  U: [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
  V: [0x11, 0x11, 0x11, 0x11, 0x11, 0x0a, 0x04],
  W: [0x11, 0x11, 0x11, 0x15, 0x15, 0x1b, 0x11],
  X: [0x11, 0x11, 0x0a, 0x04, 0x0a, 0x11, 0x11],
  Y: [0x11, 0x11, 0x0a, 0x04, 0x04, 0x04, 0x04],
  Z: [0x1f, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1f],
  '[': [0x0e, 0x08, 0x08, 0x08, 0x08, 0x08, 0x0e],
  '\\': [0x10, 0x08, 0x08, 0x04, 0x02, 0x02, 0x01],
  ']': [0x0e, 0x02, 0x02, 0x02, 0x02, 0x02, 0x0e],
  '^': [0x04, 0x0a, 0x11, 0x00, 0x00, 0x00, 0x00],
  '_': [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x1f],
  '`': [0x08, 0x04, 0x02, 0x00, 0x00, 0x00, 0x00],
  a: [0x00, 0x00, 0x0e, 0x01, 0x0f, 0x11, 0x0f],
  b: [0x10, 0x10, 0x1e, 0x11, 0x11, 0x11, 0x1e],
  c: [0x00, 0x00, 0x0e, 0x10, 0x10, 0x11, 0x0e],
  d: [0x01, 0x01, 0x0f, 0x11, 0x11, 0x11, 0x0f],
  e: [0x00, 0x00, 0x0e, 0x11, 0x1f, 0x10, 0x0e],
  f: [0x06, 0x08, 0x1e, 0x08, 0x08, 0x08, 0x08],
  g: [0x00, 0x0f, 0x11, 0x11, 0x0f, 0x01, 0x0e],
  h: [0x10, 0x10, 0x1e, 0x11, 0x11, 0x11, 0x11],
  i: [0x04, 0x00, 0x0c, 0x04, 0x04, 0x04, 0x0e],
  j: [0x02, 0x00, 0x06, 0x02, 0x02, 0x12, 0x0c],
  k: [0x10, 0x10, 0x12, 0x14, 0x18, 0x14, 0x12],
  l: [0x0c, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0e],
  m: [0x00, 0x00, 0x1a, 0x15, 0x15, 0x15, 0x15],
  n: [0x00, 0x00, 0x1e, 0x11, 0x11, 0x11, 0x11],
  o: [0x00, 0x00, 0x0e, 0x11, 0x11, 0x11, 0x0e],
  p: [0x00, 0x1e, 0x11, 0x11, 0x1e, 0x10, 0x10],
  q: [0x00, 0x0f, 0x11, 0x11, 0x0f, 0x01, 0x01],
  r: [0x00, 0x00, 0x16, 0x19, 0x10, 0x10, 0x10],
  s: [0x00, 0x00, 0x0f, 0x10, 0x0e, 0x01, 0x1e],
  t: [0x08, 0x08, 0x1e, 0x08, 0x08, 0x09, 0x06],
  u: [0x00, 0x00, 0x11, 0x11, 0x11, 0x11, 0x0f],
  v: [0x00, 0x00, 0x11, 0x11, 0x11, 0x0a, 0x04],
  w: [0x00, 0x00, 0x11, 0x11, 0x15, 0x15, 0x0a],
  x: [0x00, 0x00, 0x11, 0x0a, 0x04, 0x0a, 0x11],
  y: [0x00, 0x11, 0x11, 0x11, 0x0f, 0x01, 0x0e],
  z: [0x00, 0x00, 0x1f, 0x02, 0x04, 0x08, 0x1f],
  '{': [0x02, 0x04, 0x04, 0x08, 0x04, 0x04, 0x02],
  '|': [0x04, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
  '}': [0x08, 0x04, 0x04, 0x02, 0x04, 0x04, 0x08],
  '~': [0x00, 0x00, 0x08, 0x15, 0x02, 0x00, 0x00],
};

class PureCpuPngCanvas {
  readonly width: number;
  readonly height: number;
  private readonly stride: number;
  private readonly raw: Buffer;

  constructor(width: number, height: number, bg: RgbColor = PALETTE.creamBg) {
    this.width = width;
    this.height = height;
    this.stride = 1 + width * 3; // filter byte (0x00) + RGB pixels
    this.raw = Buffer.allocUnsafe(height * this.stride);

    // Build one scanline template and copy across all rows in O(height) native memcpy
    const firstRow = this.raw.subarray(0, this.stride);
    firstRow[0] = 0x00;
    for (let x = 0; x < width; x += 1) {
      const off = 1 + x * 3;
      firstRow[off] = bg[0];
      firstRow[off + 1] = bg[1];
      firstRow[off + 2] = bg[2];
    }
    for (let y = 1; y < height; y += 1) {
      firstRow.copy(this.raw, y * this.stride);
    }
  }

  fillRect(x: number, y: number, w: number, h: number, color: RgbColor): void {
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(this.width, Math.floor(x + w));
    const y1 = Math.min(this.height, Math.floor(y + h));
    if (x1 <= x0 || y1 <= y0) return;

    const r = color[0];
    const g = color[1];
    const b = color[2];
    for (let py = y0; py < y1; py += 1) {
      const rowBase = py * this.stride + 1;
      for (let px = x0; px < x1; px += 1) {
        const off = rowBase + px * 3;
        this.raw[off] = r;
        this.raw[off + 1] = g;
        this.raw[off + 2] = b;
      }
    }
  }

  strokeRect(x: number, y: number, w: number, h: number, color: RgbColor, thickness = 1): void {
    this.fillRect(x, y, w, thickness, color);
    this.fillRect(x, y + h - thickness, w, thickness, color);
    this.fillRect(x, y, thickness, h, color);
    this.fillRect(x + w - thickness, y, thickness, h, color);
  }

  drawHLine(x1: number, x2: number, y: number, color: RgbColor, thickness = 1): void {
    const left = Math.min(x1, x2);
    const right = Math.max(x1, x2);
    this.fillRect(left, y, right - left, thickness, color);
  }

  drawVLine(x: number, y1: number, y2: number, color: RgbColor, thickness = 1): void {
    const top = Math.min(y1, y2);
    const bottom = Math.max(y1, y2);
    this.fillRect(x, top, thickness, bottom - top, color);
  }

  drawText(
    x: number,
    y: number,
    text: string,
    opts?: { scale?: number; color?: RgbColor; bold?: boolean; maxChars?: number },
  ): void {
    const scale = Math.max(1, Math.floor(opts?.scale ?? 2));
    const color = opts?.color ?? PALETTE.espresso;
    const bold = opts?.bold ?? false;
    const ascii = toCleanAscii(text);
    const clipped = opts?.maxChars ? truncateText(ascii, opts.maxChars) : ascii;
    const stepX = 6 * scale + (bold ? 1 : 0);

    let cursorX = Math.floor(x);
    const baseY = Math.floor(y);
    for (let idx = 0; idx < clipped.length; idx += 1) {
      if (cursorX >= this.width - 4) break;
      const ch = clipped[idx]!;
      const glyph = FONT_5X7[ch] ?? FONT_5X7[ch.toUpperCase()] ?? FONT_5X7['?']!;
      for (let gr = 0; gr < 7; gr += 1) {
        const rowBits = glyph[gr]!;
        if (rowBits === 0) continue;
        for (let gc = 0; gc < 5; gc += 1) {
          if (((rowBits >> (4 - gc)) & 1) === 1) {
            const px = cursorX + gc * scale;
            const py = baseY + gr * scale;
            this.fillRect(px, py, scale + (bold ? 1 : 0), scale, color);
          }
        }
      }
      cursorX += stepX;
    }
  }

  encodePng(): Buffer {
    const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const ihdr = Buffer.allocUnsafe(13);
    ihdr.writeUInt32BE(this.width, 0);
    ihdr.writeUInt32BE(this.height, 4);
    ihdr[8] = 8; // 8-bit channel depth
    ihdr[9] = 2; // Truecolor RGB
    ihdr[10] = 0; // Deflate compression
    ihdr[11] = 0; // Adaptive filtering
    ihdr[12] = 0; // Non-interlaced

    const compressed = zlib.deflateSync(this.raw, { level: 6 });
    return Buffer.concat([
      signature,
      makePngChunk('IHDR', ihdr),
      makePngChunk('IDAT', compressed),
      makePngChunk('IEND', Buffer.alloc(0)),
    ]);
  }
}

export function generatePoZaloSheetPng(input: PoZaloSheetPdfInput): Buffer {
  const canvas = new PureCpuPngCanvas(
    ZALO_DOCUMENT_PNG_WIDTH,
    ZALO_DOCUMENT_PNG_HEIGHT,
    PALETTE.creamBg,
  );

  // Outer card frame
  canvas.strokeRect(12, 12, 936, 1256, PALETTE.border, 2);

  // Dark Espresso Header + Gold Accent Stripe
  canvas.fillRect(28, 24, 904, 100, PALETTE.espresso);
  canvas.fillRect(28, 120, 904, 4, PALETTE.gold);
  canvas.drawText(48, 38, 'TRYVIBE FASHION STORE', {
    scale: 3,
    bold: true,
    color: PALETTE.goldLight,
  });
  canvas.drawText(48, 68, 'PHIEU DAT HANG XUONG (ZALO SHEET)', {
    scale: 2,
    bold: true,
    color: PALETTE.white,
  });
  canvas.drawText(
    48,
    94,
    `PO: ${input.poNumber}  |  Trang thai: ${input.status}  |  Mode: ${input.inboundMode}`,
    { scale: 2, color: PALETTE.creamBg, maxChars: 68 },
  );

  // Supplier & Warehouse Info Cards
  canvas.fillRect(28, 140, 442, 146, PALETTE.white);
  canvas.strokeRect(28, 140, 442, 146, PALETTE.border, 1);
  canvas.fillRect(28, 140, 442, 4, PALETTE.gold);

  canvas.drawText(42, 154, 'XUONG / NHA CUNG CAP:', {
    scale: 2,
    bold: true,
    color: PALETTE.espresso,
  });
  canvas.drawText(42, 178, `${input.supplierCode} - ${input.supplierName}`, {
    scale: 2,
    bold: true,
    color: PALETTE.espressoMid,
    maxChars: 33,
  });
  canvas.drawText(42, 202, `Loai hinh: ${input.supplierTaxType}`, {
    scale: 2,
    color: PALETTE.inkMuted,
    maxChars: 34,
  });
  canvas.drawText(42, 226, `Zalo/SDT: ${input.supplierZaloPhone ?? 'N/A'}`, {
    scale: 2,
    color: PALETTE.inkMuted,
    maxChars: 34,
  });
  canvas.drawText(42, 250, `DC: ${input.supplierAddress ?? 'N/A'}`, {
    scale: 2,
    color: PALETTE.inkMuted,
    maxChars: 34,
  });

  canvas.fillRect(490, 140, 442, 146, PALETTE.white);
  canvas.strokeRect(490, 140, 442, 146, PALETTE.border, 1);
  canvas.fillRect(490, 140, 442, 4, PALETTE.gold);

  canvas.drawText(504, 154, 'KHO NHAN HANG TRYVIBE:', {
    scale: 2,
    bold: true,
    color: PALETTE.espresso,
  });
  canvas.drawText(504, 178, `${input.warehouseCode} - ${input.warehouseName}`, {
    scale: 2,
    bold: true,
    color: PALETTE.espressoMid,
    maxChars: 33,
  });
  canvas.drawText(504, 202, `DC: ${input.warehouseAddress ?? 'Kho Trung Tam TryVibe'}`, {
    scale: 2,
    color: PALETTE.inkMuted,
    maxChars: 34,
  });
  canvas.drawText(504, 226, `Hen giao: ${input.expectedDeliveryDate}`, {
    scale: 2,
    bold: true,
    color: PALETTE.espresso,
    maxChars: 34,
  });
  canvas.drawText(504, 250, `Dieu khoan: ${input.paymentTermCode ?? 'COD_B2B'}`, {
    scale: 2,
    color: PALETTE.inkMuted,
    maxChars: 34,
  });

  // 1. Color x Size Matrix Table
  const parsedItems = input.items.map((it) => ({
    item: it,
    parsed: parseColorAndSize(it.skuCode),
  }));
  const sizeCols = resolveMatrixSizeColumns(parsedItems.map((p) => p.parsed.size));
  const matrixMap = new Map<
    string,
    { label: string; counts: Record<string, number>; total: number }
  >();
  for (const { item: it, parsed } of parsedItems) {
    const colKey = sizeCols.includes(parsed.size) ? parsed.size : 'OTHER';
    const existing = matrixMap.get(parsed.styleKey) ?? {
      label: it.productName ? `${parsed.styleKey} (${it.productName})` : parsed.styleKey,
      counts: Object.fromEntries(sizeCols.map((c) => [c, 0])),
      total: 0,
    };
    existing.counts[colKey] = (existing.counts[colKey] ?? 0) + it.orderedQty;
    existing.total += it.orderedQty;
    matrixMap.set(parsed.styleKey, existing);
  }

  let y = 304;
  canvas.drawText(28, y, '1. BANG MA TRAN MAU x SIZE (COLOR x SIZE MATRIX)', {
    scale: 2,
    bold: true,
    color: PALETTE.espresso,
  });
  y += 24;

  const tableX = 28;
  const tableW = 904;
  const styleColW = 364;
  const totalColW = 108;
  const sizeAreaW = tableW - styleColW - totalColW;
  const sizeColW = Math.floor(sizeAreaW / Math.max(1, sizeCols.length));

  // Matrix Header Bar
  canvas.fillRect(tableX, y, tableW, 34, PALETTE.espressoMid);
  canvas.drawText(tableX + 12, y + 10, 'Mau / Style', {
    scale: 2,
    bold: true,
    color: PALETTE.goldLight,
  });
  sizeCols.forEach((col, idx) => {
    const cx = tableX + styleColW + idx * sizeColW;
    canvas.drawVLine(cx, y, y + 34, PALETTE.gold, 1);
    const hdr = col === 'OTHER' ? 'Khac' : col === 'FREESIZE' ? 'FREE' : col;
    canvas.drawText(cx + 10, y + 10, hdr, {
      scale: 2,
      bold: true,
      color: PALETTE.white,
    });
  });
  const totalColX = tableX + tableW - totalColW;
  canvas.drawVLine(totalColX, y, y + 34, PALETTE.gold, 1);
  canvas.drawText(totalColX + 12, y + 10, 'Tong SL', {
    scale: 2,
    bold: true,
    color: PALETTE.goldLight,
  });
  y += 34;

  const matrixRows = Array.from(matrixMap.values()).slice(0, 7);
  matrixRows.forEach((row, rIdx) => {
    const rowH = 30;
    const rowBg = rIdx % 2 === 0 ? PALETTE.white : PALETTE.rowAlt;
    canvas.fillRect(tableX, y, tableW, rowH, rowBg);
    canvas.strokeRect(tableX, y, tableW, rowH, PALETTE.gridLine, 1);
    canvas.drawText(tableX + 12, y + 8, row.label, {
      scale: 2,
      color: PALETTE.espresso,
      maxChars: 27,
    });
    sizeCols.forEach((col, idx) => {
      const cx = tableX + styleColW + idx * sizeColW;
      canvas.drawVLine(cx, y, y + rowH, PALETTE.gridLine, 1);
      const val = row.counts[col] ?? 0;
      canvas.drawText(cx + 10, y + 8, val > 0 ? String(val) : '-', {
        scale: 2,
        bold: val > 0,
        color: val > 0 ? PALETTE.espresso : PALETTE.inkMuted,
      });
    });
    canvas.drawVLine(totalColX, y, y + rowH, PALETTE.gridLine, 1);
    canvas.drawText(totalColX + 14, y + 8, String(row.total), {
      scale: 2,
      bold: true,
      color: PALETTE.espresso,
    });
    y += rowH;
  });

  // 2. Detailed SKU Pricing Table
  y += 22;
  canvas.drawText(28, y, '2. CHI TIET DON GIA & THANH TIEN THEO SKU', {
    scale: 2,
    bold: true,
    color: PALETTE.espresso,
  });
  y += 24;

  const skuCols = [
    { x: 28, w: 48, label: '#' },
    { x: 76, w: 204, label: 'SKU Code' },
    { x: 280, w: 262, label: 'Ten san pham / Mau' },
    { x: 542, w: 80, label: 'SL' },
    { x: 622, w: 150, label: 'Don gia' },
    { x: 772, w: 160, label: 'Thanh tien' },
  ] as const;

  canvas.fillRect(tableX, y, tableW, 34, PALETTE.espressoMid);
  skuCols.forEach((c, idx) => {
    if (idx > 0) canvas.drawVLine(c.x, y, y + 34, PALETTE.gold, 1);
    canvas.drawText(c.x + 8, y + 10, c.label, {
      scale: 2,
      bold: true,
      color: idx === 0 || idx === 5 ? PALETTE.goldLight : PALETTE.white,
    });
  });
  y += 34;

  let totalUnits = 0;
  const maxLines = 11;
  for (let i = 0; i < input.items.length; i += 1) {
    totalUnits += input.items[i]!.orderedQty;
  }

  const shownItems = input.items.slice(0, maxLines);
  shownItems.forEach((it, idx) => {
    const rowH = 28;
    const rowBg = idx % 2 === 0 ? PALETTE.white : PALETTE.rowAlt;
    canvas.fillRect(tableX, y, tableW, rowH, rowBg);
    canvas.strokeRect(tableX, y, tableW, rowH, PALETTE.gridLine, 1);
    skuCols.forEach((c, cIdx) => {
      if (cIdx > 0) canvas.drawVLine(c.x, y, y + rowH, PALETTE.gridLine, 1);
    });

    canvas.drawText(skuCols[0].x + 10, y + 7, String(idx + 1), {
      scale: 2,
      color: PALETTE.inkMuted,
    });
    canvas.drawText(skuCols[1].x + 8, y + 7, it.skuCode, {
      scale: 2,
      bold: true,
      color: PALETTE.espresso,
      maxChars: 15,
    });
    canvas.drawText(skuCols[2].x + 8, y + 7, it.productName ?? it.skuCode, {
      scale: 2,
      color: PALETTE.espressoMid,
      maxChars: 20,
    });
    canvas.drawText(skuCols[3].x + 10, y + 7, String(it.orderedQty), {
      scale: 2,
      bold: true,
      color: PALETTE.espresso,
    });
    canvas.drawText(skuCols[4].x + 8, y + 7, formatVndAscii(it.unitCostVnd), {
      scale: 2,
      color: PALETTE.espressoMid,
      maxChars: 12,
    });
    canvas.drawText(skuCols[5].x + 8, y + 7, formatVndAscii(it.orderedQty * it.unitCostVnd), {
      scale: 2,
      bold: true,
      color: PALETTE.espresso,
      maxChars: 13,
    });
    y += rowH;
  });

  // Summary & Notes Block
  const summaryTop = Math.min(1036, Math.max(y + 18, 980));
  if (input.notes) {
    canvas.drawText(28, summaryTop + 8, 'Ghi chu gui xuong:', {
      scale: 2,
      bold: true,
      color: PALETTE.espresso,
    });
    canvas.drawText(28, summaryTop + 34, input.notes, {
      scale: 2,
      color: PALETTE.inkMuted,
      maxChars: 34,
    });
  }
  canvas.drawText(28, summaryTop + 74, `Ngay lap: ${input.createdAt.slice(0, 19)}`, {
    scale: 2,
    color: PALETTE.inkMuted,
  });

  canvas.fillRect(468, summaryTop, 464, 134, PALETTE.goldTintBg);
  canvas.strokeRect(468, summaryTop, 464, 134, PALETTE.gold, 2);
  canvas.drawText(484, summaryTop + 14, `Tong SL dat: ${totalUnits} san pham`, {
    scale: 2,
    color: PALETTE.espressoMid,
  });
  canvas.drawText(484, summaryTop + 40, `Tong tien: ${formatVndAscii(input.totalAmountVnd)}`, {
    scale: 2,
    bold: true,
    color: PALETTE.espresso,
    maxChars: 35,
  });
  canvas.drawText(484, summaryTop + 66, `Da dat coc: ${formatVndAscii(input.depositPaidVnd)}`, {
    scale: 2,
    color: PALETTE.inkMuted,
    maxChars: 35,
  });
  canvas.fillRect(468, summaryTop + 94, 464, 40, PALETTE.espresso);
  canvas.drawText(
    484,
    summaryTop + 107,
    `CON TT: ${formatVndAscii(Math.max(0, input.totalAmountVnd - input.depositPaidVnd))}`,
    { scale: 2, bold: true, color: PALETTE.goldLight, maxChars: 35 },
  );

  // Footer Signature Bar
  canvas.drawHLine(28, 932, 1192, PALETTE.border, 1);
  canvas.drawText(28, 1208, 'Thu mua TryVibe: _______________', {
    scale: 2,
    color: PALETTE.espressoMid,
  });
  canvas.drawText(490, 1208, 'Chu xuong xac nhan Zalo: ___________', {
    scale: 2,
    color: PALETTE.espressoMid,
  });
  canvas.drawText(
    28,
    1238,
    'TRYVIBE FASHION STORE - Anh PNG chuan HD xem truc tiep tren Zalo Mobile & Desktop',
    { scale: 2, color: PALETTE.inkMuted, maxChars: 74 },
  );

  return canvas.encodePng();
}

export function generateInternalStatementPng(input: InternalStatementPdfInput): Buffer {
  const canvas = new PureCpuPngCanvas(
    ZALO_DOCUMENT_PNG_WIDTH,
    ZALO_DOCUMENT_PNG_HEIGHT,
    PALETTE.creamBg,
  );

  canvas.strokeRect(12, 12, 936, 1256, PALETTE.border, 2);

  // Dark Espresso Header + Gold Accent Stripe
  canvas.fillRect(28, 24, 904, 100, PALETTE.espresso);
  canvas.fillRect(28, 120, 904, 4, PALETTE.gold);
  canvas.drawText(48, 38, 'TRYVIBE FASHION STORE', {
    scale: 3,
    bold: true,
    color: PALETTE.goldLight,
  });
  canvas.drawText(48, 68, 'BANG KE DOI SOAT TIEN HANG (HO KD / XUONG)', {
    scale: 2,
    bold: true,
    color: PALETTE.white,
  });
  canvas.drawText(
    48,
    94,
    `Bang Ke: ${input.statementNumber}  |  PO: ${input.poNumber}  |  TT: ${input.matchStatus}`,
    { scale: 2, color: PALETTE.creamBg, maxChars: 68 },
  );

  // Supplier & Beneficiary Bank Info Card
  canvas.fillRect(28, 140, 904, 118, PALETTE.white);
  canvas.strokeRect(28, 140, 904, 118, PALETTE.border, 1);
  canvas.fillRect(28, 140, 904, 4, PALETTE.gold);

  canvas.drawText(44, 158, `Don vi cung cap (0% VAT): ${input.supplierName}`, {
    scale: 2,
    bold: true,
    color: PALETTE.espresso,
    maxChars: 68,
  });
  canvas.drawText(
    44,
    186,
    `Zalo xac nhan: ${input.supplierZaloPhone ?? 'N/A'}  |  Ngay lap: ${input.invoiceDate}  |  GRN: ${input.grnNumber ?? 'N/A'}`,
    { scale: 2, color: PALETTE.inkMuted, maxChars: 70 },
  );
  canvas.drawText(
    44,
    216,
    `Tai khoan nhan: ${input.bankName ?? 'N/A'} - ${input.bankAccountNo ?? 'N/A'} (${input.bankAccountHolder ?? 'N/A'})`,
    { scale: 2, bold: true, color: PALETTE.espressoMid, maxChars: 70 },
  );

  // Line Items Table
  let y = 278;
  canvas.drawText(28, y, 'CHI TIET SO LUONG NHAP KHO DAT CHUAN QC & THANH TIEN', {
    scale: 2,
    bold: true,
    color: PALETTE.espresso,
  });
  y += 24;

  const tableX = 28;
  const tableW = 904;
  const cols = [
    { x: 28, w: 56, label: '#' },
    { x: 84, w: 396, label: 'Ma SKU' },
    { x: 480, w: 120, label: 'SL Dat' },
    { x: 600, w: 160, label: 'Don gia' },
    { x: 760, w: 172, label: 'Thanh tien' },
  ] as const;

  canvas.fillRect(tableX, y, tableW, 34, PALETTE.espressoMid);
  cols.forEach((c, idx) => {
    if (idx > 0) canvas.drawVLine(c.x, y, y + 34, PALETTE.gold, 1);
    canvas.drawText(c.x + 10, y + 10, c.label, {
      scale: 2,
      bold: true,
      color: idx === 0 || idx === 4 ? PALETTE.goldLight : PALETTE.white,
    });
  });
  y += 34;

  const shownLines = input.lines.slice(0, 16);
  shownLines.forEach((ln, idx) => {
    const rowH = 30;
    const rowBg = idx % 2 === 0 ? PALETTE.white : PALETTE.rowAlt;
    canvas.fillRect(tableX, y, tableW, rowH, rowBg);
    canvas.strokeRect(tableX, y, tableW, rowH, PALETTE.gridLine, 1);
    cols.forEach((c, cIdx) => {
      if (cIdx > 0) canvas.drawVLine(c.x, y, y + rowH, PALETTE.gridLine, 1);
    });

    canvas.drawText(cols[0].x + 12, y + 8, String(idx + 1), {
      scale: 2,
      color: PALETTE.inkMuted,
    });
    canvas.drawText(cols[1].x + 10, y + 8, ln.skuCode, {
      scale: 2,
      bold: true,
      color: PALETTE.espresso,
      maxChars: 30,
    });
    canvas.drawText(cols[2].x + 14, y + 8, String(ln.invoicedQty), {
      scale: 2,
      bold: true,
      color: PALETTE.espresso,
    });
    canvas.drawText(cols[3].x + 10, y + 8, formatVndAscii(ln.unitPriceVnd), {
      scale: 2,
      color: PALETTE.espressoMid,
      maxChars: 13,
    });
    canvas.drawText(cols[4].x + 10, y + 8, formatVndAscii(ln.lineSubtotalVnd), {
      scale: 2,
      bold: true,
      color: PALETTE.espresso,
      maxChars: 14,
    });
    y += rowH;
  });

  // Reconciliation Summary Box
  const reconTop = Math.min(968, Math.max(y + 24, 860));
  canvas.fillRect(300, reconTop, 632, 198, PALETTE.goldTintBg);
  canvas.strokeRect(300, reconTop, 632, 198, PALETTE.gold, 2);

  canvas.drawText(
    318,
    reconTop + 16,
    `1. Tong tien hang dat chuan (0% VAT): ${formatVndAscii(input.grossAmountVnd)}`,
    { scale: 2, bold: true, color: PALETTE.espresso, maxChars: 49 },
  );
  canvas.drawText(
    318,
    reconTop + 48,
    `2. Tru tien dat coc da chuyen:       -${formatVndAscii(input.depositDeductedVnd)}`,
    { scale: 2, color: PALETTE.inkMuted, maxChars: 49 },
  );
  canvas.drawText(
    318,
    reconTop + 80,
    `3. Tru hang loi RTV (Debit Note):    -${formatVndAscii(input.debitOffsetVnd)}`,
    { scale: 2, color: PALETTE.inkMuted, maxChars: 49 },
  );
  canvas.drawText(
    318,
    reconTop + 112,
    `4. Tru da thanh toan cac dot truoc:  -${formatVndAscii(input.paidAmountVnd)}`,
    { scale: 2, color: PALETTE.inkMuted, maxChars: 49 },
  );

  canvas.fillRect(300, reconTop + 150, 632, 48, PALETTE.espresso);
  canvas.drawText(
    318,
    reconTop + 167,
    `CON PHAI CHUYEN KHOAN: ${formatVndAscii(input.balanceDueVnd)}`,
    { scale: 2, bold: true, color: PALETTE.goldLight, maxChars: 48 },
  );

  // Footer Signature Bar
  canvas.drawHLine(28, 932, 1192, PALETTE.border, 1);
  canvas.drawText(28, 1208, 'Ke toan TryVibe: _______________', {
    scale: 2,
    color: PALETTE.espressoMid,
  });
  canvas.drawText(490, 1208, 'Chu xuong xac nhan Zalo: ___________', {
    scale: 2,
    color: PALETTE.espressoMid,
  });
  canvas.drawText(
    28,
    1238,
    'TRYVIBE FASHION STORE - Bang Ke Doi Soat PNG HD xem truc tiep tren Zalo',
    { scale: 2, color: PALETTE.inkMuted, maxChars: 74 },
  );

  return canvas.encodePng();
}
