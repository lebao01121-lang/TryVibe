/**
 * Architecture v9.0 (Stage 6.3) — Zero-dependency Internal-Led Inbound ERP Document & VietQR Generator:
 * 1. `generatePoZaloSheetPdf`: Printable A4 `%PDF-1.4` Purchase Order Sheet (Color x Size Matrix,
 *    quantities, unit costs, delivery date, warehouse address) ready to send via Zalo to workshops.
 * 2. `generateRtvSlipPdf`: Printable A4 `%PDF-1.4` Return-to-Vendor defect slip to clip onto parcels.
 * 3. `generateInternalStatementPdf`: Printable A4 `%PDF-1.4` Bảng Kê Đối Soát Tiền Hàng
 *    (`INTERNAL_STATEMENT`) for `HOUSEHOLD_WORKSHOP` suppliers without VAT XML.
 * 4. `buildVietQrPayload` & `encodeIsoQrSvg`: Genuine EMVCo / Napas 247 VietQR payload (CRC16-CCITT)
 *    + real ISO/IEC 18004 QR Code SVG (ECC Level M, 4-module quiet zone).
 */

function toPdfAscii(input: string): string {
  const ascii = input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .replace(/[^\x20-\x7E]/g, ' ');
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

function parseColorAndSize(skuCode: string): { styleKey: string; size: string } {
  const clean = skuCode.trim().toUpperCase();
  const sizeMatch = clean.match(/^(.*?)[-_](XS|S|M|L|XL|XXL|FREESIZE)$/);
  if (sizeMatch) {
    return { styleKey: sizeMatch[1] || clean, size: sizeMatch[2] };
  }
  return { styleKey: clean, size: 'M' };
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
  addText(48, 798, 'F2', 14, 'TRYVIBE ATELIER - PHIEU DAT HANG XUONG (ZALO SHEET)');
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
  const sizeCols = ['XS', 'S', 'M', 'L', 'XL', 'OTHER'] as const;
  const matrixMap = new Map<
    string,
    { label: string; counts: Record<string, number>; total: number }
  >();
  for (const it of input.items) {
    const { styleKey, size } = parseColorAndSize(it.skuCode);
    const colKey = (sizeCols as readonly string[]).includes(size) ? size : 'OTHER';
    const existing = matrixMap.get(styleKey) ?? {
      label: it.productName ? `${styleKey} (${it.productName})` : styleKey,
      counts: { XS: 0, S: 0, M: 0, L: 0, XL: 0, OTHER: 0 },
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
  addText(265, y - 12, 'F2', 8, 'XS');
  addText(302, y - 12, 'F2', 8, 'S');
  addText(339, y - 12, 'F2', 8, 'M');
  addText(376, y - 12, 'F2', 8, 'L');
  addText(413, y - 12, 'F2', 8, 'XL');
  addText(450, y - 12, 'F2', 8, 'Khac');
  addText(505, y - 12, 'F2', 8, 'Tong SL');
  y -= 18;
  addLine(36, y, 559, y, 0.7);

  const matrixRows = Array.from(matrixMap.values()).slice(0, 8);
  for (const row of matrixRows) {
    y -= 16;
    addText(40, y, 'F1', 8, truncateText(row.label, 40));
    addText(265, y, 'F1', 8, String(row.counts.XS || '-'));
    addText(302, y, 'F1', 8, String(row.counts.S || '-'));
    addText(339, y, 'F1', 8, String(row.counts.M || '-'));
    addText(376, y, 'F1', 8, String(row.counts.L || '-'));
    addText(413, y, 'F1', 8, String(row.counts.XL || '-'));
    addText(450, y, 'F1', 8, String(row.counts.OTHER || '-'));
    addText(505, y, 'F2', 8, String(row.total));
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
  addText(48, 798, 'F2', 14, 'TRYVIBE ATELIER - PHIEU XUAT TRA HANG LOI (RTV SLIP)');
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
  addText(48, 798, 'F2', 13.5, 'BANG KE DOI SOAT TIEN HANG (HO KINH DOANH / XUONG GIA CONG)');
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

// Compact ISO/IEC 18004 QR Code (ECC Level M, Byte mode, V1-V10) for genuine scannable VietQR SVG
interface QrVersionSpec {
  version: number;
  size: number;
  totalDataCodewords: number;
  ecPerBlock: number;
  blocks: ReadonlyArray<{ count: number; dataCodewords: number }>;
  alignmentCenters: readonly number[];
}

const QR_VERSIONS_M: readonly QrVersionSpec[] = [
  { version: 1, size: 21, totalDataCodewords: 16, ecPerBlock: 10, blocks: [{ count: 1, dataCodewords: 16 }], alignmentCenters: [] },
  { version: 2, size: 25, totalDataCodewords: 28, ecPerBlock: 16, blocks: [{ count: 1, dataCodewords: 28 }], alignmentCenters: [6, 18] },
  { version: 3, size: 29, totalDataCodewords: 44, ecPerBlock: 26, blocks: [{ count: 1, dataCodewords: 44 }], alignmentCenters: [6, 22] },
  { version: 4, size: 33, totalDataCodewords: 64, ecPerBlock: 18, blocks: [{ count: 2, dataCodewords: 32 }], alignmentCenters: [6, 26] },
  { version: 5, size: 37, totalDataCodewords: 86, ecPerBlock: 24, blocks: [{ count: 2, dataCodewords: 43 }], alignmentCenters: [6, 30] },
  { version: 6, size: 41, totalDataCodewords: 108, ecPerBlock: 16, blocks: [{ count: 4, dataCodewords: 27 }], alignmentCenters: [6, 34] },
  { version: 7, size: 45, totalDataCodewords: 124, ecPerBlock: 18, blocks: [{ count: 4, dataCodewords: 31 }], alignmentCenters: [6, 22, 38] },
  { version: 8, size: 49, totalDataCodewords: 154, ecPerBlock: 22, blocks: [{ count: 2, dataCodewords: 38 }, { count: 2, dataCodewords: 39 }], alignmentCenters: [6, 24, 42] },
  { version: 9, size: 53, totalDataCodewords: 182, ecPerBlock: 22, blocks: [{ count: 3, dataCodewords: 36 }, { count: 2, dataCodewords: 37 }], alignmentCenters: [6, 26, 46] },
  { version: 10, size: 57, totalDataCodewords: 216, ecPerBlock: 26, blocks: [{ count: 4, dataCodewords: 43 }, { count: 1, dataCodewords: 44 }], alignmentCenters: [6, 28, 50] },
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) GF_EXP[i] = GF_EXP[i - 255]!;
})();

function gfMul(a: number, b: number): number {
  return a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function rsEcc(data: Uint8Array, ecCount: number): Uint8Array {
  let gen = new Uint8Array([1]);
  for (let i = 0; i < ecCount; i += 1) {
    const next = new Uint8Array(gen.length + 1);
    const root = GF_EXP[i]!;
    for (let j = 0; j < gen.length; j += 1) {
      next[j] ^= gen[j]!;
      next[j + 1] ^= gfMul(gen[j]!, root);
    }
    gen = next;
  }
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i]! ^ rem[0]!;
    for (let j = 0; j < ecCount - 1; j += 1) {
      rem[j] = rem[j + 1]! ^ gfMul(gen[j + 1]!, factor);
    }
    rem[ecCount - 1] = gfMul(gen[ecCount]!, factor);
  }
  return rem;
}

export function encodeIsoQrSvg(payload: string, moduleSize = 5): string {
  const bytes = Buffer.from(payload, 'utf8');
  const spec =
    QR_VERSIONS_M.find((v) => {
      const countBits = v.version <= 9 ? 8 : 16;
      return 4 + countBits + bytes.length * 8 <= v.totalDataCodewords * 8;
    }) ?? QR_VERSIONS_M[QR_VERSIONS_M.length - 1]!;

  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i -= 1) bits.push((val >> i) & 1);
  };
  pushBits(0b0100, 4);
  pushBits(bytes.length, spec.version <= 9 ? 8 : 16);
  for (let i = 0; i < bytes.length; i += 1) pushBits(bytes[i]!, 8);
  const maxBits = spec.totalDataCodewords * 8;
  for (let i = 0; i < Math.min(4, maxBits - bits.length); i += 1) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataCodewords = new Uint8Array(spec.totalDataCodewords);
  const dataLen = bits.length / 8;
  for (let i = 0; i < dataLen; i += 1) {
    let b = 0;
    for (let k = 0; k < 8; k += 1) b = (b << 1) | bits[i * 8 + k]!;
    dataCodewords[i] = b;
  }
  for (let i = dataLen; i < spec.totalDataCodewords; i += 1) {
    dataCodewords[i] = (i - dataLen) % 2 === 0 ? 0xec : 0x11;
  }

  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;
  for (const grp of spec.blocks) {
    for (let i = 0; i < grp.count; i += 1) {
      const slice = dataCodewords.subarray(offset, offset + grp.dataCodewords);
      offset += grp.dataCodewords;
      dataBlocks.push(slice);
      ecBlocks.push(rsEcc(slice, spec.ecPerBlock));
    }
  }
  const interleaved: number[] = [];
  const maxBlockLen = Math.max(...dataBlocks.map((b) => b.length));
  for (let i = 0; i < maxBlockLen; i += 1) {
    for (const blk of dataBlocks) if (i < blk.length) interleaved.push(blk[i]!);
  }
  for (let i = 0; i < spec.ecPerBlock; i += 1) {
    for (const ec of ecBlocks) interleaved.push(ec[i]!);
  }

  const size = spec.size;
  const mods = new Uint8Array(size * size);
  const isFunc = new Uint8Array(size * size);
  const setFn = (r: number, c: number, dark: boolean) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    mods[r * size + c] = dark ? 1 : 0;
    isFunc[r * size + c] = 1;
  };

  // Finder patterns + separators
  const drawFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inBox = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark =
          inBox &&
          (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setFn(r, c, dark);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    setFn(6, i, i % 2 === 0);
    setFn(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  for (const r of spec.alignmentCenters) {
    for (const c of spec.alignmentCenters) {
      if (isFunc[r * size + c]) continue;
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          setFn(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
        }
      }
    }
  }

  // Reserve format info + dark module
  for (let i = 0; i <= 8; i += 1) {
    if (i !== 6) {
      setFn(8, i, false);
      setFn(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i += 1) setFn(8, size - 1 - i, false);
  for (let i = 0; i < 7; i += 1) setFn(size - 1 - i, 8, false);
  setFn(4 * spec.version + 9, 8, true);

  // Version info for V7+
  if (spec.version >= 7) {
    let rem = spec.version << 12;
    for (let i = 5; i >= 0; i -= 1) {
      if ((rem >> (i + 12)) & 1) rem ^= 0x1f25 << i;
    }
    const verBits = (spec.version << 12) | rem;
    for (let i = 0; i < 18; i += 1) {
      const dark = ((verBits >> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setFn(a, b, dark);
      setFn(b, a, dark);
    }
  }

  // Place data bits with mask pattern 0 ((r + c) % 2 === 0)
  const mask = 0;
  let bitIdx = 0;
  const totalBits = interleaved.length * 8;
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col = 5;
    const upward = ((size - 1 - col) >> 1) % 2 === 0;
    for (let step = 0; step < size; step += 1) {
      const r = upward ? size - 1 - step : step;
      for (const dc of [0, -1]) {
        const c = col + dc;
        if (isFunc[r * size + c]) continue;
        let dark = false;
        if (bitIdx < totalBits) {
          dark = ((interleaved[bitIdx >> 3]! >> (7 - (bitIdx & 7))) & 1) === 1;
          bitIdx += 1;
        }
        if ((r + c) % 2 === 0) dark = !dark;
        mods[r * size + c] = dark ? 1 : 0;
      }
    }
  }

  // Write BCH(15,5) format info for ECC Level M (00) + mask 0
  const data5 = (0b00 << 3) | mask;
  let fmtRem = data5 << 10;
  for (let i = 4; i >= 0; i -= 1) {
    if ((fmtRem >> (i + 10)) & 1) fmtRem ^= 0x537 << i;
  }
  const fmt = ((data5 << 10) | fmtRem) ^ 0x5412;
  const fmtCoords1: Array<[number, number]> = [
    [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
    [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
  ];
  for (let i = 0; i < 15; i += 1) {
    const dark = ((fmt >> (14 - i)) & 1) === 1;
    const [r1, c1] = fmtCoords1[i]!;
    mods[r1 * size + c1] = dark ? 1 : 0;
    if (i < 8) {
      mods[8 * size + (size - 1 - i)] = dark ? 1 : 0;
    } else {
      mods[(size - 15 + i) * size + 8] = dark ? 1 : 0;
    }
  }

  const quiet = 4;
  const dim = (size + quiet * 2) * moduleSize;
  const rects: string[] = [];
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (mods[r * size + c]) {
        rects.push(
          `<rect x="${(c + quiet) * moduleSize}" y="${(r + quiet) * moduleSize}" width="${moduleSize}" height="${moduleSize}"/>`,
        );
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" width="${dim}" height="${dim}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#FFFFFF"/><g fill="#111111">${rects.join('')}</g></svg>`;
}
