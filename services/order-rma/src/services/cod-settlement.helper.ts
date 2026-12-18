/**
 * Pure CSV / JSON parser for COD Carrier Remittance Settlement statements
 * (GHN, GHTK, AhaMove, ViettelPost).
 */

export interface ParsedCodRemittanceLine {
  trackingCode: string;
  orderCode?: string | null;
  carrier?: string | null;
  actualCodVnd: number;
  actualFeeVnd: number;
  remittedAt?: string | null;
  rawLine: Record<string, unknown>;
}

function parseVndNumber(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.max(0, Math.round(raw));
  }
  if (typeof raw === 'string') {
    const cleaned = raw.trim().replace(/[₫đ,\s]/gi, '').replace(/\.(?=\d{3}(\D|$))/g, '');
    const num = Number(cleaned);
    if (Number.isFinite(num)) {
      return Math.max(0, Math.round(num));
    }
  }
  return 0;
}

function splitCsvRow(line: string, delimiter: string): string[] {
  const fields: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delimiter && !inQuotes) {
      fields.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current.trim());
  return fields;
}

function normalizeHeaderKey(raw: string): string {
  return raw
    .replace(/^\uFEFF/, '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function pickString(rec: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
    if (typeof val === 'number' && Number.isFinite(val)) {
      return String(val);
    }
  }
  return null;
}

function pickVnd(rec: Record<string, unknown>, keys: readonly string[]): number {
  for (const key of keys) {
    if (rec[key] !== undefined && rec[key] !== null && String(rec[key]).trim() !== '') {
      return parseVndNumber(rec[key]);
    }
  }
  return 0;
}

export function parseCodRemittanceCsv(csvText: string): ParsedCodRemittanceLine[] {
  const rawLines = csvText
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (rawLines.length < 2) {
    return [];
  }

  const headerLine = rawLines[0]!;
  const delimiter =
    headerLine.includes(';') && !headerLine.includes(',')
      ? ';'
      : headerLine.includes('\t') && !headerLine.includes(',')
        ? '\t'
        : ',';

  const headers = splitCsvRow(headerLine, delimiter).map(normalizeHeaderKey);
  const results: ParsedCodRemittanceLine[] = [];

  for (let i = 1; i < rawLines.length; i += 1) {
    const cols = splitCsvRow(rawLines[i]!, delimiter);
    const rec: Record<string, unknown> = {};
    for (let c = 0; c < headers.length; c += 1) {
      const key = headers[c];
      if (key) {
        rec[key] = cols[c] ?? '';
      }
    }

    const trackingCode = pickString(rec, [
      'tracking_code',
      'trackingcode',
      'awb',
      'ma_van_don',
      'order_code_carrier',
      'label_id',
      'waybill',
    ]);
    if (!trackingCode) {
      continue;
    }

    const orderCode = pickString(rec, ['order_code', 'ordercode', 'ma_don_hang', 'client_order_code']);
    const carrier = pickString(rec, ['carrier', 'provider', 'don_vi_van_chuyen']);
    const actualCodVnd = pickVnd(rec, [
      'actual_cod_vnd',
      'actualcodvnd',
      'cod_remitted_vnd',
      'cod_collected_vnd',
      'cod_amount_vnd',
      'cod_vnd',
      'cod',
      'tien_thu_ho',
    ]);
    const actualFeeVnd = pickVnd(rec, [
      'actual_fee_vnd',
      'actualfeevnd',
      'carrier_fee_vnd',
      'shipping_fee_vnd',
      'fee_vnd',
      'fee',
      'phi_van_chuyen',
    ]);
    const remittedAt = pickString(rec, ['remitted_at', 'remittedat', 'settled_at', 'ngay_doi_soat']);

    results.push({
      trackingCode,
      orderCode,
      carrier,
      actualCodVnd,
      actualFeeVnd,
      remittedAt,
      rawLine: rec,
    });
  }

  return results;
}

export function normalizeCodRemittanceJsonLines(
  lines: ReadonlyArray<Record<string, unknown>>,
): ParsedCodRemittanceLine[] {
  const results: ParsedCodRemittanceLine[] = [];
  for (const raw of lines) {
    if (!raw || typeof raw !== 'object') {
      continue;
    }
    const normalized: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(raw)) {
      normalized[k] = v;
      normalized[normalizeHeaderKey(k)] = v;
    }

    const trackingCode = pickString(normalized, [
      'trackingCode',
      'tracking_code',
      'awb',
      'label_id',
      'waybill',
    ]);
    if (!trackingCode) {
      continue;
    }

    results.push({
      trackingCode,
      orderCode: pickString(normalized, ['orderCode', 'order_code', 'client_order_code']),
      carrier: pickString(normalized, ['carrier', 'provider']),
      actualCodVnd: pickVnd(normalized, [
        'actualCodVnd',
        'actual_cod_vnd',
        'codRemittedVnd',
        'cod_remitted_vnd',
        'codAmountVnd',
        'cod_amount_vnd',
        'codVnd',
        'cod',
      ]),
      actualFeeVnd: pickVnd(normalized, [
        'actualFeeVnd',
        'actual_fee_vnd',
        'carrierFeeVnd',
        'carrier_fee_vnd',
        'shippingFeeVnd',
        'feeVnd',
        'fee',
      ]),
      remittedAt: pickString(normalized, ['remittedAt', 'remitted_at', 'settledAt']),
      rawLine: raw,
    });
  }
  return results;
}
