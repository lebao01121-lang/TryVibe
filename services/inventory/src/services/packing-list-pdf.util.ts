/**
 * Deterministic zero-dependency valid `%PDF-1.4` Packing List & Carton Label generator
 * for B2B Supplier ASN shipments (`GET /v1/procurement/asns/:id/packing-list-pdf` and
 * `GET /v1/partner/asns/:id/packing-list-pdf`).
 */

export interface PackingListPdfItem {
  skuCode: string;
  shippedQty: number;
  batchCode: string;
  cartonLabelCode: string | null;
}

export interface PackingListPdfInput {
  asnNumber: string;
  poNumber: string;
  supplierCode: string;
  supplierName: string;
  warehouseCode: string;
  warehouseName?: string | null;
  status: string;
  carrierName: string | null;
  vehicleOrTracking: string | null;
  driverPhone: string | null;
  cartonCount: number;
  etaDate: string | null;
  createdAt: string;
  notes?: string | null;
  items: readonly PackingListPdfItem[];
}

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

export function generateAsnPackingListPdf(input: PackingListPdfInput): Buffer {
  const lines: string[] = [];
  const totalQty = input.items.reduce((sum, item) => sum + item.shippedQty, 0);

  // Page size: A4 (595 x 842 pt)
  const ops: string[] = [];
  const addText = (x: number, y: number, font: 'F1' | 'F2', size: number, text: string) => {
    ops.push(`BT /${font} ${size} Tf ${x} ${y} Td (${toPdfAscii(text)}) Tj ET`);
  };
  const addLine = (x1: number, y1: number, x2: number, y2: number, width = 0.75) => {
    ops.push(`${width} w ${x1} ${y1} m ${x2} ${y2} l S`);
  };
  const addRect = (x: number, y: number, w: number, h: number) => {
    ops.push(`0.8 w ${x} ${y} ${w} ${h} re S`);
  };

  // Header band
  addText(40, 800, 'F2', 16, 'FASHION ATELIER — B2B ASN PACKING LIST');
  addText(40, 782, 'F1', 9, 'Phieu Bao Giao Hang & Nhan Thung Carton (B2B Procure-to-Pay)');
  addLine(40, 772, 555, 772, 1.2);

  // Meta block
  addText(40, 752, 'F2', 10, `ASN Number: ${input.asnNumber}`);
  addText(320, 752, 'F2', 10, `PO Reference: ${input.poNumber}`);

  addText(40, 736, 'F1', 9, `Supplier: ${truncateText(`${input.supplierCode} - ${input.supplierName}`, 46)}`);
  addText(320, 736, 'F1', 9, `Destination WH: ${input.warehouseCode}${input.warehouseName ? ` (${truncateText(input.warehouseName, 22)})` : ''}`);

  addText(40, 720, 'F1', 9, `Status: ${input.status}`);
  addText(320, 720, 'F1', 9, `ETA Date: ${input.etaDate ?? 'N/A'}`);

  addText(40, 704, 'F1', 9, `Carrier: ${truncateText(input.carrierName ?? 'Self-Delivery', 38)}`);
  addText(320, 704, 'F1', 9, `Vehicle/Tracking: ${truncateText(input.vehicleOrTracking ?? 'N/A', 28)}`);

  addText(40, 688, 'F1', 9, `Driver Phone: ${input.driverPhone ?? 'N/A'}`);
  addText(320, 688, 'F1', 9, `Cartons: ${input.cartonCount} | Total Units: ${totalQty}`);

  addText(40, 672, 'F1', 8, `Generated At: ${input.createdAt}`);
  if (input.notes) {
    addText(40, 658, 'F1', 8, `Notes: ${truncateText(input.notes, 90)}`);
  }

  // Table header
  const tableTop = 640;
  addLine(40, tableTop, 555, tableTop, 1.0);
  addText(44, tableTop - 14, 'F2', 9, '#');
  addText(66, tableTop - 14, 'F2', 9, 'SKU Code');
  addText(200, tableTop - 14, 'F2', 9, 'Batch / Lot Code');
  addText(355, tableTop - 14, 'F2', 9, 'Carton Label');
  addText(495, tableTop - 14, 'F2', 9, 'Shipped Qty');
  addLine(40, tableTop - 20, 555, tableTop - 20, 0.8);

  let y = tableTop - 36;
  const maxRows = 22;
  const displayed = input.items.slice(0, maxRows);
  for (let i = 0; i < displayed.length; i += 1) {
    const it = displayed[i];
    addText(44, y, 'F1', 9, String(i + 1));
    addText(66, y, 'F1', 9, truncateText(it.skuCode, 22));
    addText(200, y, 'F1', 9, truncateText(it.batchCode, 24));
    addText(355, y, 'F1', 9, truncateText(it.cartonLabelCode ?? `CTN-${input.asnNumber}-${i + 1}`, 22));
    addText(505, y, 'F2', 9, String(it.shippedQty));
    addLine(40, y - 6, 555, y - 6, 0.3);
    y -= 20;
  }

  if (input.items.length > maxRows) {
    addText(44, y, 'F1', 8, `... +${input.items.length - maxRows} additional SKU lines omitted on page 1`);
    y -= 18;
  }

  // Carton Label Strip (Barcode-style identification boxes)
  const labelBoxTop = Math.max(120, y - 24);
  addText(40, labelBoxTop + 10, 'F2', 10, 'CARTON IDENTIFICATION LABELS');
  const boxCount = Math.min(Math.max(1, input.cartonCount), 4);
  const boxW = 122;
  const boxH = 56;
  for (let c = 0; c < boxCount; c += 1) {
    const bx = 40 + c * (boxW + 9);
    const by = labelBoxTop - boxH;
    addRect(bx, by, boxW, boxH);
    const labelCode = input.items[c]?.cartonLabelCode ?? `${input.asnNumber}-C${c + 1}`;
    addText(bx + 6, by + 40, 'F2', 8, `CTN ${c + 1}/${input.cartonCount}`);
    addText(bx + 6, by + 27, 'F1', 7, truncateText(labelCode, 20));
    addText(bx + 6, by + 15, 'F1', 7, `PO: ${truncateText(input.poNumber, 16)}`);
    addText(bx + 6, by + 5, 'F1', 7, `WH: ${input.warehouseCode}`);
  }

  // Footer signatures
  addLine(40, 56, 555, 56, 0.5);
  addText(40, 42, 'F1', 8, 'Supplier Handover Sign-off: _____________________');
  addText(320, 42, 'F1', 8, 'Warehouse Receiving QC Sign-off: _____________________');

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
  lines.push(header);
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
