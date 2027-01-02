import { encodeIsoQrCode } from './iso-qr.helper';

export interface AwbLabelPdfInput {
  shipmentId: string;
  orderCode: string;
  trackingCode: string;
  carrier: string;
  warehouseCode: string;
  warehouseName?: string;
  warehouseAddress?: string;
  warehousePhone?: string;
  recipientName: string;
  recipientPhone: string;
  recipientAddress: string;
  codCollectVnd: number;
  weightGrams: number;
  createdAtIso: string;
  items: Array<{
    skuCode: string;
    productName: string;
    sizeCode: string;
    qty: number;
  }>;
  qrPayload?: string;
}

function toPdfAscii(raw: string): string {
  const normalized = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return normalized.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function formatVndAscii(amount: number): string {
  return `${Math.max(0, Math.round(amount)).toLocaleString('en-US')} VND`;
}

/**
 * Builds deterministic Code-39-like 1D barcode bar widths for an AWB tracking code
 * rendered cleanly into the PDF content stream.
 */
function buildTrackingBarcodeOps(
  trackingCode: string,
  originX: number,
  originY: number,
  width: number,
  height: number,
): string {
  const clean = trackingCode.replace(/[^A-Z0-9-]/gi, '').toUpperCase() || 'ATELIER';
  const bits: number[] = [1, 0, 1, 1, 0, 1]; // start guard
  for (let i = 0; i < clean.length; i += 1) {
    const code = clean.charCodeAt(i);
    for (let b = 6; b >= 0; b -= 1) {
      bits.push((code >> b) & 1);
    }
    bits.push(0); // inter-char gap
  }
  bits.push(1, 1, 0, 1, 0, 1); // stop guard

  const unitW = width / bits.length;
  const ops: string[] = ['0 0 0 rg'];
  let idx = 0;
  while (idx < bits.length) {
    if (bits[idx] === 1) {
      const start = idx;
      while (idx < bits.length && bits[idx] === 1) {
        idx += 1;
      }
      const x = (originX + start * unitW).toFixed(2);
      const w = ((idx - start) * unitW).toFixed(2);
      ops.push(`${x} ${originY.toFixed(2)} ${w} ${height.toFixed(2)} re f`);
    } else {
      idx += 1;
    }
  }
  return ops.join('\n');
}

/**
 * Generates a genuine, standards-compliant `%PDF-1.4` A6 (105x148mm = 297.6x419.5pt)
 * shipping Air Waybill (AWB) PDF containing:
 * - Carrier + Atelier branding header
 * - Real vector ISO/IEC 18004 QR Code (ECC Level M, 4-module quiet zone)
 * - 1D tracking barcode
 * - Origin warehouse & recipient blocks
 * - COD collection amount, weight, and item picking table
 */
export function buildAwbLabelPdf(input: AwbLabelPdfInput): Buffer {
  const pageW = 298; // ~105mm A6 width in pt
  const pageH = 420; // ~148mm A6 height in pt

  const qrPayload =
    input.qrPayload?.trim() ||
    `TRYVIBE|AWB|${input.trackingCode}|ORD|${input.orderCode}|WH|${input.warehouseCode}|COD|${Math.round(input.codCollectVnd)}`;
  const qr = encodeIsoQrCode(qrPayload);

  const ops: string[] = [];

  // White background + outer border
  ops.push('1 1 1 rg');
  ops.push(`0 0 ${pageW} ${pageH} re f`);
  ops.push('0.11 0.08 0.06 RG 1.2 w');
  ops.push(`10 10 ${pageW - 20} ${pageH - 20} re S`);

  // Header bar (Espresso)
  ops.push('0.11 0.08 0.06 rg');
  ops.push(`10 ${pageH - 46} ${pageW - 20} 36 re f`);

  // Header text (Ivory)
  ops.push('0.98 0.97 0.94 rg');
  ops.push(`BT /F2 10 Tf 18 ${pageH - 26} Td (TRYVIBE FASHION STORE - AWB) Tj ET`);
  ops.push(
    `BT /F2 10 Tf ${pageW - 102} ${pageH - 26} Td (${toPdfAscii(input.carrier.toUpperCase()).slice(0, 14)}) Tj ET`,
  );
  ops.push(
    `BT /F1 7.5 Tf 18 ${pageH - 39} Td (ORDER: ${toPdfAscii(input.orderCode)} | WH: ${toPdfAscii(input.warehouseCode)}) Tj ET`,
  );

  // Tracking barcode + human-readable AWB code
  const barcodeY = pageH - 92;
  ops.push(buildTrackingBarcodeOps(input.trackingCode, 20, barcodeY, pageW - 40, 32));
  ops.push('0 0 0 rg');
  ops.push(`BT /F2 9.5 Tf 20 ${barcodeY - 12} Td (AWB: ${toPdfAscii(input.trackingCode)}) Tj ET`);

  // Horizontal divider
  ops.push('0.69 0.54 0.29 RG 0.8 w');
  ops.push(`16 ${barcodeY - 18} m ${pageW - 16} ${barcodeY - 18} l S`);

  // Real ISO/IEC 18004 QR Code vector block (top-right under divider)
  const qrBoxPt = 86;
  const totalMods = qr.size + qr.quietZoneModules * 2;
  const modPt = qrBoxPt / totalMods;
  const qrOriginX = pageW - 16 - qrBoxPt;
  const qrOriginY = barcodeY - 24 - qrBoxPt;

  // White quiet-zone frame around QR
  ops.push('1 1 1 rg');
  ops.push(`${qrOriginX.toFixed(2)} ${qrOriginY.toFixed(2)} ${qrBoxPt.toFixed(2)} ${qrBoxPt.toFixed(2)} re f`);
  ops.push('0.80 0.76 0.70 RG 0.5 w');
  ops.push(`${qrOriginX.toFixed(2)} ${qrOriginY.toFixed(2)} ${qrBoxPt.toFixed(2)} ${qrBoxPt.toFixed(2)} re S`);

  // Render dark QR modules directly as vector PDF rectangles
  ops.push('0 0 0 rg');
  for (let r = 0; r < qr.size; r += 1) {
    let c = 0;
    while (c < qr.size) {
      if (qr.get(r, c)) {
        const startC = c;
        while (c < qr.size && qr.get(r, c)) {
          c += 1;
        }
        const x = qrOriginX + (qr.quietZoneModules + startC) * modPt;
        // PDF Y grows upward; QR row 0 is at top of qrBoxPt
        const y = qrOriginY + qrBoxPt - (qr.quietZoneModules + r + 1) * modPt;
        const w = (c - startC) * modPt;
        ops.push(`${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${modPt.toFixed(2)} re f`);
      } else {
        c += 1;
      }
    }
  }
  ops.push(
    `BT /F1 6 Tf ${(qrOriginX + 4).toFixed(2)} ${(qrOriginY - 8).toFixed(2)} Td (ISO/IEC 18004 QR v${qr.version} M) Tj ET`,
  );

  // Left side next to QR: Origin Warehouse + COD Box
  let cursorY = barcodeY - 32;
  ops.push('0.11 0.08 0.06 rg');
  ops.push(`BT /F2 7.5 Tf 18 ${cursorY} Td (FROM / KHO XUAT:) Tj ET`);
  cursorY -= 11;
  ops.push(
    `BT /F1 7.5 Tf 18 ${cursorY} Td (${toPdfAscii(input.warehouseName || input.warehouseCode).slice(0, 34)}) Tj ET`,
  );
  cursorY -= 10;
  const whAddr = toPdfAscii(input.warehouseAddress || 'TryVibe Fashion Store Warehouse');
  ops.push(`BT /F1 7 Tf 18 ${cursorY} Td (${whAddr.slice(0, 36)}) Tj ET`);
  if (whAddr.length > 36) {
    cursorY -= 9;
    ops.push(`BT /F1 7 Tf 18 ${cursorY} Td (${whAddr.slice(36, 72)}) Tj ET`);
  }
  cursorY -= 10;
  ops.push(
    `BT /F1 7 Tf 18 ${cursorY} Td (Tel: ${toPdfAscii(input.warehousePhone || '02438882026')}) Tj ET`,
  );

  // COD & Weight highlight box
  const codBoxY = qrOriginY;
  ops.push('0.98 0.96 0.91 rg');
  ops.push(`18 ${codBoxY} 166 28 re f`);
  ops.push('0.69 0.54 0.29 RG 0.7 w');
  ops.push(`18 ${codBoxY} 166 28 re S`);
  ops.push('0.11 0.08 0.06 rg');
  ops.push(
    `BT /F2 9 Tf 24 ${codBoxY + 15} Td (COD: ${toPdfAscii(formatVndAscii(input.codCollectVnd))}) Tj ET`,
  );
  ops.push(
    `BT /F1 7 Tf 24 ${codBoxY + 5} Td (Weight: ${Math.max(100, Math.round(input.weightGrams))}g | ${toPdfAscii(input.createdAtIso.slice(0, 10))}) Tj ET`,
  );

  // Divider above Recipient block
  const recTopY = qrOriginY - 16;
  ops.push('0.69 0.54 0.29 RG 0.8 w');
  ops.push(`16 ${recTopY} m ${pageW - 16} ${recTopY} l S`);

  // Recipient block
  let ry = recTopY - 14;
  ops.push('0.11 0.08 0.06 rg');
  ops.push(`BT /F2 8 Tf 18 ${ry} Td (TO / NGUOI NHAN:) Tj ET`);
  ry -= 12;
  ops.push(
    `BT /F2 9 Tf 18 ${ry} Td (${toPdfAscii(input.recipientName).slice(0, 42)}) Tj ET`,
  );
  ry -= 11;
  ops.push(
    `BT /F1 8 Tf 18 ${ry} Td (Phone: ${toPdfAscii(input.recipientPhone).slice(0, 24)}) Tj ET`,
  );
  ry -= 11;
  const recAddr = toPdfAscii(input.recipientAddress);
  ops.push(`BT /F1 7.5 Tf 18 ${ry} Td (${recAddr.slice(0, 56)}) Tj ET`);
  if (recAddr.length > 56) {
    ry -= 10;
    ops.push(`BT /F1 7.5 Tf 18 ${ry} Td (${recAddr.slice(56, 112)}) Tj ET`);
  }

  // Divider above Item List
  const itemsTopY = ry - 10;
  ops.push('0.80 0.76 0.70 RG 0.6 w');
  ops.push(`16 ${itemsTopY} m ${pageW - 16} ${itemsTopY} l S`);

  let iy = itemsTopY - 13;
  ops.push('0.11 0.08 0.06 rg');
  ops.push(`BT /F2 7.5 Tf 18 ${iy} Td (ITEMS (${input.items.reduce((s, i) => s + i.qty, 0)} PCS):) Tj ET`);
  iy -= 11;

  const maxLines = 7;
  for (const item of input.items.slice(0, maxLines)) {
    const lineText = `- [${toPdfAscii(item.skuCode)}] ${toPdfAscii(item.productName)} (${toPdfAscii(item.sizeCode)}) x${item.qty}`;
    ops.push(`BT /F1 7 Tf 18 ${iy} Td (${lineText.slice(0, 62)}) Tj ET`);
    iy -= 10;
    if (iy < 30) break;
  }
  if (input.items.length > maxLines) {
    ops.push(`BT /F1 7 Tf 18 ${Math.max(22, iy)} Td (... +${input.items.length - maxLines} more SKU lines) Tj ET`);
  }

  // Footer
  ops.push('0.45 0.40 0.35 rg');
  ops.push(
    `BT /F1 6.5 Tf 18 16 Td (Shipment ID: ${toPdfAscii(input.shipmentId)} | TryVibe Fashion Store OMS) Tj ET`,
  );

  const streamContent = ops.join('\n');
  const streamBytes = Buffer.byteLength(streamContent, 'utf8');

  // Assemble valid %PDF-1.4 document with accurate xref byte offsets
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
