import { deflateRawSync } from 'node:zlib';
import {
  canReadCostPrice,
  type Permission,
  type Role,
} from '@atelier/contracts';
import {
  isStage5RestrictedCostKey,
  redactBffLayer5Fields,
} from '../common/sanitize';

export type BiExportFormat = 'csv' | 'xlsx' | 'pdf';
export type BiExportScope =
  | 'pnl'
  | 'inventory_health'
  | 'ap_payables'
  | 'einvoices'
  | 'orders'
  | 'inventory_ledger';

export interface BiExportColumnSpec {
  key: string;
  label: string;
  numeric?: boolean;
  /** Explicitly mark columns carrying Layer-5 cost/WAC/COGS/margin/GMROI/aging-value/AP-value metrics. */
  costRestricted?: boolean;
}

export interface BiExportDataset {
  scope: BiExportScope;
  title: string;
  subtitle: string;
  sheetName: string;
  filenamePrefix: string;
  columns: readonly BiExportColumnSpec[];
  rows: Record<string, unknown>[];
  summaryPairs?: Array<{ label: string; value: string; costRestricted?: boolean }>;
}

export interface RenderedBiExport {
  buffer: Buffer;
  contentType: string;
  filename: string;
  redacted: boolean;
  exportedColumns: string[];
  rowCount: number;
}

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

// ============================================================================
// 1. Layer-5 Redaction & Column Filtering for Accounting Exports
// ============================================================================

export function prepareRedactedExportDataset(
  dataset: BiExportDataset,
  roles: readonly Role[] | Role,
  grantedPermissions?: readonly Permission[],
): {
  canReadCosts: boolean;
  columns: BiExportColumnSpec[];
  rows: Record<string, unknown>[];
  summaryPairs: Array<{ label: string; value: string }>;
} {
  const canReadCosts = canReadCostPrice(roles, grantedPermissions);

  // Filter out ALL cost/WAC/COGS/Gross Profit/CM/GMROI/aging-value columns for non-cost roles
  const visibleColumns = dataset.columns.filter((col) => {
    if (canReadCosts) {
      return true;
    }
    if (col.costRestricted) {
      return false;
    }
    return !isStage5RestrictedCostKey(col.key);
  });

  // Defense-in-depth: run full recursive BFF Layer-5 redaction over all rows BEFORE projection
  const redactedRows = redactBffLayer5Fields(
    dataset.rows,
    roles,
    grantedPermissions,
  );

  // Project strictly to visibleColumns so zero leaked keys survive into CSV / XLSX / PDF
  const projectedRows = redactedRows.map((row) => {
    const out: Record<string, unknown> = {};
    for (const col of visibleColumns) {
      out[col.key] = row[col.key] ?? '';
    }
    return out;
  });

  const summaryPairs = (dataset.summaryPairs ?? [])
    .filter((pair) => canReadCosts || !pair.costRestricted)
    .map(({ label, value }) => ({ label, value }));

  return {
    canReadCosts,
    columns: visibleColumns,
    rows: projectedRows,
    summaryPairs,
  };
}

// ============================================================================
// 2. Genuine UTF-8 BOM CSV Renderer (`\uFEFF`)
// ============================================================================

function formatCellString(value: unknown): string {
  if (value === null || value === undefined) {
    return '';
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : '';
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  return String(value);
}

export function escapeCsvCell(value: unknown): string {
  let raw = formatCellString(value);
  // Guard against spreadsheet formula injection (including leading whitespace / bare CR)
  // while keeping numeric negative values intact.
  if (typeof value === 'string' && raw.length > 0) {
    const trimmedStart = raw.replace(/^[\s\t\r\n]+/, '');
    const first = trimmedStart[0];
    const hasLeadingControl = raw[0] === '\t' || raw[0] === '\r' || raw[0] === '\n';
    if (
      hasLeadingControl ||
      first === '=' ||
      first === '+' ||
      first === '@' ||
      first === '|' ||
      (first === '-' && !/^-\d+(\.\d+)?$/.test(trimmedStart))
    ) {
      raw = `'${raw}`;
    }
  }
  raw = raw.replace(/\r\n|\r|\n/g, ' ');
  if (/[",\r\n]/.test(raw)) {
    return `"${raw.replace(/"/g, '""')}"`;
  }
  return raw;
}

export function renderUtf8BomCsv(
  columns: readonly BiExportColumnSpec[],
  rows: readonly Record<string, unknown>[],
): Buffer {
  const headerLine = columns.map((col) => escapeCsvCell(col.label)).join(',');
  const dataLines = rows.map((row) =>
    columns.map((col) => escapeCsvCell(row[col.key])).join(','),
  );
  const csvBody = [headerLine, ...dataLines].join('\r\n') + '\r\n';
  return Buffer.concat([UTF8_BOM, Buffer.from(csvBody, 'utf8')]);
}

// ============================================================================
// 3. Genuine Minimal OOXML `.xlsx` ZIP Archive (`PK\x03\x04` via `node:zlib`)
// ============================================================================

const CRC32_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function computeCrc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function stripIllegalXml10Chars(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0d ||
      (code >= 0x20 && code <= 0xd7ff) ||
      (code >= 0xe000 && code <= 0xfffd)
    ) {
      out += input[i];
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < input.length) {
      const low = input.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        out += `${input[i]}${input[i + 1]}`;
        i += 1;
      }
    }
  }
  return out;
}

export function escapeXmlText(raw: string): string {
  return stripIllegalXml10Chars(raw)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function columnIndexToExcelRef(zeroBasedIdx: number): string {
  let n = zeroBasedIdx + 1;
  let col = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    col = String.fromCharCode(65 + rem) + col;
    n = Math.floor((n - 1) / 26);
  }
  return col;
}

function sanitizeSheetName(raw: string): string {
  const cleaned = raw.replace(/[\\/*?:[\]]/g, ' ').trim();
  return (cleaned || 'Report').slice(0, 31);
}

function buildZipArchive(entries: ReadonlyArray<{ name: string; content: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const uncompressed = entry.content;
    const compressed = deflateRawSync(uncompressed);
    const crc = computeCrc32(uncompressed);

    // Local File Header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // PK\x03\x04
    localHeader.writeUInt16LE(20, 4); // Version needed to extract (2.0)
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(8, 8); // Compression method 8 (DEFLATE)
    localHeader.writeUInt16LE(0, 10); // Mod time
    localHeader.writeUInt16LE(0, 12); // Mod date
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(uncompressed.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // Extra field length

    localParts.push(localHeader, nameBuf, compressed);

    // Central Directory Header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // PK\x01\x02
    centralHeader.writeUInt16LE(20, 4); // Version made by
    centralHeader.writeUInt16LE(20, 6); // Version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 flag
    centralHeader.writeUInt16LE(8, 10); // Compression method 8 (DEFLATE)
    centralHeader.writeUInt16LE(0, 12); // Mod time
    centralHeader.writeUInt16LE(0, 14); // Mod date
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(uncompressed.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // Extra length
    centralHeader.writeUInt16LE(0, 32); // Comment length
    centralHeader.writeUInt16LE(0, 34); // Disk number
    centralHeader.writeUInt16LE(0, 36); // Internal attrs
    centralHeader.writeUInt32LE(0, 38); // External attrs
    centralHeader.writeUInt32LE(offset, 42); // Relative offset of local header

    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralBuffer = Buffer.concat(centralParts);

  // End of Central Directory Record (22 bytes)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // PK\x05\x06
  eocd.writeUInt16LE(0, 4); // Disk number
  eocd.writeUInt16LE(0, 6); // Start disk
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // Comment length

  return Buffer.concat([...localParts, centralBuffer, eocd]);
}

export function renderMinimalOoxmlXlsx(
  sheetName: string,
  columns: readonly BiExportColumnSpec[],
  rows: readonly Record<string, unknown>[],
): Buffer {
  const safeSheetName = sanitizeSheetName(sheetName);
  const xmlRows: string[] = [];

  // Row 1: Column headers (style s="1" bold)
  const headerCells = columns
    .map((col, idx) => {
      const ref = `${columnIndexToExcelRef(idx)}1`;
      return `<c r="${ref}" t="inlineStr" s="1"><is><t>${escapeXmlText(col.label)}</t></is></c>`;
    })
    .join('');
  xmlRows.push(`<row r="1">${headerCells}</row>`);

  // Rows 2..N+1: Data rows
  rows.forEach((row, rowIdx) => {
    const excelRowNum = rowIdx + 2;
    const cells = columns
      .map((col, colIdx) => {
        const ref = `${columnIndexToExcelRef(colIdx)}${excelRowNum}`;
        const val = row[col.key];
        if (typeof val === 'number' && Number.isFinite(val)) {
          return `<c r="${ref}"><v>${val}</v></c>`;
        }
        if (col.numeric && typeof val === 'string' && /^-?\d+(\.\d+)?$/.test(val.trim())) {
          return `<c r="${ref}"><v>${val.trim()}</v></c>`;
        }
        const text = formatCellString(val);
        return `<c r="${ref}" t="inlineStr"><is><t>${escapeXmlText(text)}</t></is></c>`;
      })
      .join('');
    xmlRows.push(`<row r="${excelRowNum}">${cells}</row>`);
  });

  const contentTypesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    '</Types>';

  const rootRelsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    '</Relationships>';

  const workbookXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    '<sheets>' +
    `<sheet name="${escapeXmlText(safeSheetName)}" sheetId="1" r:id="rId1"/>` +
    '</sheets>' +
    '</workbook>';

  const workbookRelsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
    '</Relationships>';

  const stylesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<fonts count="2">' +
    '<font><sz val="11"/><name val="Calibri"/></font>' +
    '<font><b/><sz val="11"/><name val="Calibri"/></font>' +
    '</fonts>' +
    '<fills count="2">' +
    '<fill><patternFill patternType="none"/></fill>' +
    '<fill><patternFill patternType="gray125"/></fill>' +
    '</fills>' +
    '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    '<cellXfs count="2">' +
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
    '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
    '</cellXfs>' +
    '</styleSheet>';

  const sheetXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    `<sheetData>${xmlRows.join('')}</sheetData>` +
    '</worksheet>';

  return buildZipArchive([
    { name: '[Content_Types].xml', content: Buffer.from(contentTypesXml, 'utf8') },
    { name: '_rels/.rels', content: Buffer.from(rootRelsXml, 'utf8') },
    { name: 'xl/workbook.xml', content: Buffer.from(workbookXml, 'utf8') },
    { name: 'xl/_rels/workbook.xml.rels', content: Buffer.from(workbookRelsXml, 'utf8') },
    { name: 'xl/styles.xml', content: Buffer.from(stylesXml, 'utf8') },
    { name: 'xl/worksheets/sheet1.xml', content: Buffer.from(sheetXml, 'utf8') },
  ]);
}

// ============================================================================
// 4. Genuine `%PDF-1.4` Tabular Reconciliation Report Renderer
// ============================================================================

function toPdfAsciiSafe(raw: string): string {
  return raw
    .replace(/Đ/g, 'D')
    .replace(/đ/g, 'd')
    .replace(/₫/g, ' VND')
    .replace(/[–—]/g, '-')
    .replace(/×/g, 'x')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x20-\x7e]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapePdfLiteral(raw: string): string {
  return toPdfAsciiSafe(raw)
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function truncateLine(raw: string, maxLen: number): string {
  const safe = toPdfAsciiSafe(raw);
  if (safe.length <= maxLen) return safe;
  return `${safe.slice(0, Math.max(1, maxLen - 3))}...`;
}

export function renderTabularReconciliationPdf(options: {
  title: string;
  subtitle: string;
  columns: readonly BiExportColumnSpec[];
  rows: readonly Record<string, unknown>[];
  summaryPairs: ReadonlyArray<{ label: string; value: string }>;
  redacted: boolean;
  generatedAtIso: string;
}): Buffer {
  // Landscape A4 (842 x 595 pt) for clean multi-column accounting tables
  const pageWidth = 842;
  const pageHeight = 595;
  const marginX = 36;
  const topY = 555;
  const bottomY = 42;
  const lineHeight = 14;

  const lines: Array<{ text: string; bold?: boolean; size?: number }> = [];
  lines.push({ text: 'TRYVIBE FASHION STORE - CANONICAL SQL BI RECONCILIATION REPORT', bold: true, size: 13 });
  lines.push({ text: options.title, bold: true, size: 11 });
  lines.push({ text: `${options.subtitle} | Generated: ${options.generatedAtIso}`, size: 9 });
  if (options.redacted) {
    lines.push({
      text: '[LAYER-5 REDACTED] Restricted financial metrics omitted for caller role.',
      bold: true,
      size: 9,
    });
  }
  lines.push({ text: '-'.repeat(118), size: 8 });

  if (options.summaryPairs.length > 0) {
    lines.push({ text: 'SUMMARY METRICS:', bold: true, size: 9 });
    for (const pair of options.summaryPairs) {
      lines.push({
        text: `  ${toPdfAsciiSafe(pair.label)}: ${toPdfAsciiSafe(pair.value)}`,
        size: 9,
      });
    }
    lines.push({ text: '-'.repeat(118), size: 8 });
  }

  const maxCols = Math.min(options.columns.length, 10);
  const displayedColumns = options.columns.slice(0, maxCols);
  const colWidth = Math.max(10, Math.floor(114 / Math.max(1, displayedColumns.length)));

  const formatRowLine = (cells: string[]): string =>
    cells
      .map((cell) => truncateLine(cell, colWidth - 1).padEnd(colWidth, ' '))
      .join(' ')
      .trimEnd();

  lines.push({
    text: formatRowLine(displayedColumns.map((col) => col.label)),
    bold: true,
    size: 8,
  });
  lines.push({ text: '='.repeat(118), size: 8 });

  if (options.rows.length === 0) {
    lines.push({ text: '(No records matched the selected BI report filters.)', size: 9 });
  } else {
    const cappedRows = options.rows.slice(0, 250);
    for (const row of cappedRows) {
      lines.push({
        text: formatRowLine(
          displayedColumns.map((col) => formatCellString(row[col.key])),
        ),
        size: 8,
      });
    }
    if (options.rows.length > cappedRows.length) {
      lines.push({
        text: `... (${options.rows.length - cappedRows.length} additional rows truncated in PDF preview; use CSV/XLSX for full ledger)`,
        size: 8,
      });
    }
  }

  // Paginate lines across one or more landscape A4 pages
  const linesPerPage = Math.max(10, Math.floor((topY - bottomY) / lineHeight));
  const pageChunks: Array<Array<{ text: string; bold?: boolean; size?: number }>> = [];
  for (let i = 0; i < lines.length; i += linesPerPage) {
    pageChunks.push(lines.slice(i, i + linesPerPage));
  }
  if (pageChunks.length === 0) {
    pageChunks.push([{ text: options.title, bold: true, size: 11 }]);
  }

  // Build PDF objects:
  // 1: Catalog, 2: Pages, 3: Font Courier, 4: Font Courier-Bold
  // Then per page: (5 + 2*p): Page, (6 + 2*p): Content stream
  const objects: string[] = [];
  const pageObjectIds: number[] = [];

  for (let p = 0; p < pageChunks.length; p += 1) {
    pageObjectIds.push(5 + p * 2);
  }

  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  objects.push(
    `2 0 obj\n<< /Type /Pages /Kids [${pageObjectIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageObjectIds.length} >>\nendobj\n`,
  );
  objects.push('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>\nendobj\n');
  objects.push('4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Courier-Bold >>\nendobj\n');

  pageChunks.forEach((chunk, pageIdx) => {
    const pageObjId = 5 + pageIdx * 2;
    const streamObjId = pageObjId + 1;

    const cmds: string[] = ['BT'];
    let y = topY;
    for (const line of chunk) {
      const fontRef = line.bold ? '/F2' : '/F1';
      const fontSize = line.size ?? 8;
      cmds.push(`${fontRef} ${fontSize} Tf`);
      cmds.push(`1 0 0 1 ${marginX} ${y} Tm`);
      cmds.push(`(${escapePdfLiteral(line.text)}) Tj`);
      y -= lineHeight;
    }
    // Footer page counter
    cmds.push('/F1 8 Tf');
    cmds.push(`1 0 0 1 ${marginX} 20 Tm`);
    cmds.push(`(Page ${pageIdx + 1} of ${pageChunks.length} | TryVibe Stage 9B Canonical BI Engine) Tj`);
    cmds.push('ET');

    const streamContent = cmds.join('\n') + '\n';
    const streamByteLen = Buffer.byteLength(streamContent, 'latin1');

    objects.push(
      `${pageObjId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${streamObjId} 0 R >>\nendobj\n`,
    );
    objects.push(
      `${streamObjId} 0 obj\n<< /Length ${streamByteLen} >>\nstream\n${streamContent}endstream\nendobj\n`,
    );
  });

  const header = '%PDF-1.4\n%\xE2\xE3\xCF\xD3\n';
  const parts: Buffer[] = [Buffer.from(header, 'latin1')];
  const offsets: number[] = [0];
  let cursor = Buffer.byteLength(header, 'latin1');

  for (const objStr of objects) {
    offsets.push(cursor);
    const objBuf = Buffer.from(objStr, 'latin1');
    parts.push(objBuf);
    cursor += objBuf.length;
  }

  const xrefOffset = cursor;
  const xrefLines = [`xref\n0 ${objects.length + 1}\n`, '0000000000 65535 f \n'];
  for (let i = 1; i <= objects.length; i += 1) {
    xrefLines.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  const trailer =
    `${xrefLines.join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  parts.push(Buffer.from(trailer, 'latin1'));

  return Buffer.concat(parts);
}

// ============================================================================
// 5. Unified Entrypoint for `GET /api/v1/admin/bi/export`
// ============================================================================

export function renderBiAccountingExport(
  dataset: BiExportDataset,
  format: BiExportFormat,
  roles: readonly Role[] | Role,
  grantedPermissions?: readonly Permission[],
): RenderedBiExport {
  const prepared = prepareRedactedExportDataset(
    dataset,
    roles,
    grantedPermissions,
  );
  const nowIso = new Date().toISOString();
  const dateStamp = nowIso.slice(0, 10).replace(/-/g, '');
  const baseFilename = `${dataset.filenamePrefix}-${dateStamp}`;

  if (format === 'csv') {
    const buffer = renderUtf8BomCsv(prepared.columns, prepared.rows);
    return {
      buffer,
      contentType: 'text/csv; charset=utf-8',
      filename: `${baseFilename}.csv`,
      redacted: !prepared.canReadCosts,
      exportedColumns: prepared.columns.map((c) => c.key),
      rowCount: prepared.rows.length,
    };
  }

  if (format === 'xlsx') {
    const buffer = renderMinimalOoxmlXlsx(
      dataset.sheetName,
      prepared.columns,
      prepared.rows,
    );
    return {
      buffer,
      contentType:
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      filename: `${baseFilename}.xlsx`,
      redacted: !prepared.canReadCosts,
      exportedColumns: prepared.columns.map((c) => c.key),
      rowCount: prepared.rows.length,
    };
  }

  const buffer = renderTabularReconciliationPdf({
    title: dataset.title,
    subtitle: dataset.subtitle,
    columns: prepared.columns,
    rows: prepared.rows,
    summaryPairs: prepared.summaryPairs,
    redacted: !prepared.canReadCosts,
    generatedAtIso: nowIso,
  });
  return {
    buffer,
    contentType: 'application/pdf',
    filename: `${baseFilename}.pdf`,
    redacted: !prepared.canReadCosts,
    exportedColumns: prepared.columns.map((c) => c.key),
    rowCount: prepared.rows.length,
  };
}
