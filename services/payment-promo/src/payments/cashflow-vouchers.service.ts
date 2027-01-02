import { randomBytes, randomUUID } from 'node:crypto';
import { HttpStatus, Injectable } from '@nestjs/common';
import { ErrorCode } from '@atelier/contracts';
import { PaymentApiException } from '../common/payment-api.exception';
import { PaymentDbService } from '../db/payment-db.service';

export type CashflowDirection = 'IN' | 'OUT';

export interface CashflowVoucherItem {
  id: string;
  voucherCode: string;
  direction: CashflowDirection;
  category: string;
  amountVnd: number;
  paymentMethod: string;
  title: string;
  note: string | null;
  referenceCode: string | null;
  occurredAt: string;
  createdBy: string;
  createdAt: string;
}

export interface CashflowVoucherListQuery {
  dateFrom?: string;
  dateTo?: string;
  direction?: string;
  limit?: string | number;
}

export interface CashflowVoucherListResult {
  items: CashflowVoucherItem[];
  totalInVnd: number;
  totalOutVnd: number;
}

interface CashflowVoucherRow {
  id: string;
  voucher_code: string;
  direction: string;
  category: string;
  amount_vnd: string | number;
  payment_method: string;
  title: string;
  note: string | null;
  reference_code: string | null;
  occurred_at: Date | string;
  created_by: string;
  created_at: Date | string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_VOUCHER_AMOUNT_VND = 50_000_000_000;
const VN_OFFSET_MS = 7 * 3600_000;

function toIsoString(val: Date | string): string {
  if (val instanceof Date) return val.toISOString();
  const parsed = Date.parse(String(val));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : String(val);
}

function formatVnYyyyMmDd(date: Date): string {
  const vnDate = new Date(date.getTime() + VN_OFFSET_MS);
  const y = vnDate.getUTCFullYear();
  const m = String(vnDate.getUTCMonth() + 1).padStart(2, '0');
  const d = String(vnDate.getUTCDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}

function parseVnBoundaryIso(raw: string, boundary: 'start' | 'end', fieldName: string): string {
  const trimmed = raw.trim();
  const candidate = YMD_RE.test(trimmed)
    ? `${trimmed}T${boundary === 'start' ? '00:00:00.000' : '23:59:59.999'}+07:00`
    : trimmed;
  const ms = Date.parse(candidate);
  if (!Number.isFinite(ms)) {
    throw new PaymentApiException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      `Tham số ${fieldName} không đúng định dạng ngày (YYYY-MM-DD hoặc ISO 8601).`,
    );
  }
  return new Date(ms).toISOString();
}

function mapVoucherRow(row: CashflowVoucherRow): CashflowVoucherItem {
  return {
    id: row.id,
    voucherCode: row.voucher_code,
    direction: row.direction === 'IN' ? 'IN' : 'OUT',
    category: row.category,
    amountVnd: Number(row.amount_vnd),
    paymentMethod: row.payment_method,
    title: row.title,
    note: row.note ?? null,
    referenceCode: row.reference_code ?? null,
    occurredAt: toIsoString(row.occurred_at),
    createdBy: row.created_by,
    createdAt: toIsoString(row.created_at),
  };
}

@Injectable()
export class CashflowVouchersService {
  constructor(private readonly db: PaymentDbService) {}

  async listVouchers(query: CashflowVoucherListQuery = {}): Promise<CashflowVoucherListResult> {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (query.dateFrom && query.dateFrom.trim()) {
      params.push(parseVnBoundaryIso(query.dateFrom, 'start', 'dateFrom'));
      clauses.push(`occurred_at >= $${params.length}::timestamptz`);
    }
    if (query.dateTo && query.dateTo.trim()) {
      params.push(parseVnBoundaryIso(query.dateTo, 'end', 'dateTo'));
      clauses.push(`occurred_at <= $${params.length}::timestamptz`);
    }
    if (query.direction && query.direction.trim()) {
      const dir = query.direction.trim().toUpperCase();
      if (dir !== 'IN' && dir !== 'OUT') {
        throw new PaymentApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'Tham số direction chỉ nhận IN hoặc OUT.',
        );
      }
      params.push(dir);
      clauses.push(`direction = $${params.length}`);
    }

    const rawLimit =
      query.limit === undefined || query.limit === '' ? 500 : Number(query.limit);
    const effectiveLimit = Number.isFinite(rawLimit)
      ? Math.min(1000, Math.max(1, Math.trunc(rawLimit)))
      : 500;

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const listParams = [...params, effectiveLimit];
    const listRes = await this.db.query<CashflowVoucherRow>(
      `SELECT id, voucher_code, direction, category, amount_vnd, payment_method,
              title, note, reference_code, occurred_at, created_by, created_at
       FROM cashflow_vouchers
       ${whereSql}
       ORDER BY occurred_at DESC, created_at DESC
       LIMIT $${listParams.length}`,
      listParams,
    );

    const items = listRes.rows.map(mapVoucherRow);

    if (items.length < effectiveLimit) {
      let totalInVnd = 0;
      let totalOutVnd = 0;
      for (const item of items) {
        if (item.direction === 'IN') totalInVnd += item.amountVnd;
        else totalOutVnd += item.amountVnd;
      }
      return { items, totalInVnd, totalOutVnd };
    }

    const sumRes = await this.db.query<{
      total_in_vnd: string | number;
      total_out_vnd: string | number;
    }>(
      `SELECT
         COALESCE(SUM(CASE WHEN direction = 'IN' THEN amount_vnd ELSE 0 END), 0) AS total_in_vnd,
         COALESCE(SUM(CASE WHEN direction = 'OUT' THEN amount_vnd ELSE 0 END), 0) AS total_out_vnd
       FROM cashflow_vouchers
       ${whereSql}`,
      params,
    );
    const totals = sumRes.rows[0];
    return {
      items,
      totalInVnd: Number(totals?.total_in_vnd ?? 0),
      totalOutVnd: Number(totals?.total_out_vnd ?? 0),
    };
  }

  async createVoucher(
    rawBody: unknown,
    defaultActor?: string | null,
  ): Promise<CashflowVoucherItem> {
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu lập phiếu thu/chi không hợp lệ.',
      );
    }
    const body = rawBody as Record<string, unknown>;

    const rawDir = typeof body.direction === 'string' ? body.direction.trim().toUpperCase() : '';
    if (rawDir !== 'IN' && rawDir !== 'OUT') {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Loại chứng từ (direction) phải là IN hoặc OUT.',
      );
    }
    const direction: CashflowDirection = rawDir;

    const amountNum =
      typeof body.amountVnd === 'number'
        ? body.amountVnd
        : typeof body.amountVnd === 'string' && body.amountVnd.trim() !== ''
          ? Number(body.amountVnd)
          : Number.NaN;
    if (
      !Number.isInteger(amountNum) ||
      amountNum <= 0 ||
      amountNum > MAX_VOUCHER_AMOUNT_VND
    ) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Số tiền (amountVnd) phải là số nguyên dương và không vượt quá 50.000.000.000 VND.',
      );
    }

    const category = typeof body.category === 'string' ? body.category.trim() : '';
    if (!category || category.length > 80) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Hạng mục thu/chi (category) bắt buộc và tối đa 80 ký tự.',
      );
    }

    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (!title || title.length > 280) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Nội dung diễn giải (title) bắt buộc và tối đa 280 ký tự.',
      );
    }

    const paymentMethod =
      typeof body.paymentMethod === 'string' && body.paymentMethod.trim()
        ? body.paymentMethod.trim().toUpperCase()
        : 'VIETQR';
    if (paymentMethod.length > 48) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Phương thức thanh toán tối đa 48 ký tự.',
      );
    }

    const note =
      body.note === null || body.note === undefined
        ? null
        : typeof body.note === 'string'
          ? body.note.trim() || null
          : null;
    if (note && note.length > 4000) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Ghi chú bổ sung tối đa 4000 ký tự.',
      );
    }

    const referenceCode =
      body.referenceCode === null || body.referenceCode === undefined
        ? null
        : typeof body.referenceCode === 'string'
          ? body.referenceCode.trim() || null
          : null;
    if (referenceCode && referenceCode.length > 80) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Mã tham chiếu tối đa 80 ký tự.',
      );
    }

    let occurredDate = new Date();
    if (typeof body.occurredAt === 'string' && body.occurredAt.trim()) {
      const rawOcc = body.occurredAt.trim();
      const occCandidate = YMD_RE.test(rawOcc) ? `${rawOcc}T09:00:00.000+07:00` : rawOcc;
      const occMs = Date.parse(occCandidate);
      if (!Number.isFinite(occMs)) {
        throw new PaymentApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'Ngày hạch toán (occurredAt) không hợp lệ.',
        );
      }
      occurredDate = new Date(occMs);
    }

    const createdByRaw =
      (typeof body.createdBy === 'string' && body.createdBy.trim()) ||
      (defaultActor && defaultActor.trim()) ||
      'admin';
    const createdBy = createdByRaw.slice(0, 180);

    const prefix = direction === 'IN' ? 'PT-' : 'PC-';
    const vnYmd = formatVnYyyyMmDd(occurredDate);

    for (let attempt = 0; attempt < 4; attempt += 1) {
      const id = randomUUID();
      const randomHex6Upper = randomBytes(3).toString('hex').toUpperCase();
      const voucherCode = `${prefix}${vnYmd}-${randomHex6Upper}`;
      try {
        const res = await this.db.query<CashflowVoucherRow>(
          `INSERT INTO cashflow_vouchers (
             id, voucher_code, direction, category, amount_vnd, payment_method,
             title, note, reference_code, occurred_at, created_by
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::timestamptz, $11)
           RETURNING id, voucher_code, direction, category, amount_vnd, payment_method,
                     title, note, reference_code, occurred_at, created_by, created_at`,
          [
            id,
            voucherCode,
            direction,
            category,
            amountNum,
            paymentMethod,
            title,
            note,
            referenceCode,
            occurredDate.toISOString(),
            createdBy,
          ],
        );
        return mapVoucherRow(res.rows[0]!);
      } catch (err: unknown) {
        const pgCode =
          err && typeof err === 'object' && 'code' in err ? String(err.code) : '';
        if (pgCode === '23505' && attempt < 3) {
          continue;
        }
        throw err;
      }
    }

    throw new PaymentApiException(
      HttpStatus.CONFLICT,
      ErrorCode.CONFLICT,
      'Không thể cấp mã phiếu thu/chi duy nhất, vui lòng thử lại.',
    );
  }

  async deleteVoucher(rawId: string): Promise<{ deleted: true; id: string }> {
    const id = (rawId ?? '').trim();
    if (!UUID_RE.test(id)) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Mã định danh phiếu thu/chi không phải UUID hợp lệ.',
      );
    }

    const res = await this.db.query<{ id: string }>(
      'DELETE FROM cashflow_vouchers WHERE id = $1 RETURNING id',
      [id],
    );
    if (!res.rows[0]) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        'Không tìm thấy phiếu thu/chi cần xóa.',
      );
    }
    return { deleted: true, id: res.rows[0].id };
  }
}
