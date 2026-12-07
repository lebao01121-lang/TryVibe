import * as crypto from 'node:crypto';
import { HttpStatus, Injectable } from '@nestjs/common';
import {
  ErrorCode,
  InventoryLedgerReason,
  normalizeVietnamTaxCode,
  parseTT78Xml,
  PurchaseOrderStatus,
  RtvStatus,
  SupplierDebitNoteStatus,
  SupplierInvoiceDocType,
  SupplierInvoiceMatchStatus,
  SupplierPayableStatus,
  SupplierPaymentType,
  SupplierSlaTier,
  SupplierStatementStatus,
  SupplierTaxType,
  validateTT78Xml,
  validateVietnamTaxCode,
  type GenerateInternalStatementInput,
  type PayableVietQrDto,
  type ReturnToVendorDto,
  type RtvItemDto,
  type RtvStatus as RtvStatusValue,
  type SupplierDebitNoteDto,
  type SupplierDebitNoteStatus as SupplierDebitNoteStatusValue,
  type SupplierInvoiceDocType as SupplierInvoiceDocTypeValue,
  type SupplierInvoiceDto,
  type SupplierInvoiceLine,
  type SupplierInvoiceMatchStatus as SupplierInvoiceMatchStatusValue,
  type SupplierPaymentInstallmentDto,
  type SupplierPaymentType as SupplierPaymentTypeValue,
  type SupplierSlaSnapshotDto,
  type SupplierSlaTier as SupplierSlaTierValue,
  type SupplierStatementDto,
  type SupplierStatementStatus as SupplierStatementStatusValue,
  type SupplierTaxType as SupplierTaxTypeValue,
  type ThreeWayMatchResult,
  type ThreeWayMatchVarianceLine,
  type TT78ParsedInvoice,
} from '@atelier/contracts';
import type { AtelierDbExecutor } from '@atelier/db-client';
import { ApiDomainException } from '../common/api-exception';
import { InventoryDatabaseService } from '../infra/database.service';
import {
  buildVietQrPayload,
  encodeIsoQrSvg,
  generateInternalStatementPdf,
  generateRtvSlipPdf,
} from './inbound-documents.util';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const THREE_WAY_MATCH_TOLERANCE_VND = 1000;

const WAREHOUSE_CODE_ALIASES: Record<string, string> = {
  WH_HN_CENTRAL: 'CENTRAL_WH',
  HN_CENTRAL: 'CENTRAL_WH',
  CENTRAL: 'CENTRAL_WH',
  CENTRAL_WH: 'CENTRAL_WH',
  WH_HN: 'HN_ATELIER',
  HN: 'HN_ATELIER',
  HN_ATELIER: 'HN_ATELIER',
  WH_HCM: 'HCM_SHOWROOM',
  HCM: 'HCM_SHOWROOM',
  HCM_SHOWROOM: 'HCM_SHOWROOM',
};

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function generateDocCode(prefix: 'RTV' | 'DN' | 'STMT'): string {
  const ymd = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const suffix = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `${prefix}-${ymd}-${suffix}`;
}

export interface SubmitInvoiceInput {
  poId: string;
  grnId?: string | null;
  docType?: SupplierInvoiceDocTypeValue;
  invoiceNumber: string;
  invoiceSymbol?: string | null;
  invoiceDate: string;
  dueDate?: string | null;
  taxCode?: string | null;
  subtotalVnd: number;
  vatRatePct?: number;
  vatAmountVnd?: number;
  totalAmountVnd?: number;
  xmlFileUrl?: string | null;
  pdfFileUrl?: string | null;
  xmlContent?: string | null;
  note?: string | null;
  lines?: Array<{
    poItemId?: string;
    grnItemId?: string;
    skuId: string;
    skuCode?: string;
    invoicedQty: number;
    unitPriceVnd: number;
    lineSubtotalVnd?: number;
  }>;
}

export interface CreateRtvOrderInput {
  supplierId: string;
  poId?: string | null;
  grnId?: string | null;
  warehouseCode?: string;
  reason: string;
  reasonCode?: string;
  sourceRmaId?: string | null;
  items: Array<{
    skuId: string;
    skuCode?: string;
    grnItemId?: string | null;
    batchCode?: string | null;
    qty: number;
    unitCostVnd?: number;
    defectReasonCode?: string;
    note?: string | null;
    evidencePhotoUrls?: string[];
  }>;
}

export interface RecordInstallmentInput {
  amountVnd: number;
  paymentType?: SupplierPaymentTypeValue;
  bankReference: string;
  paymentMethod?: 'BANK_TRANSFER' | 'CASH' | 'OFFSET_DEBIT_NOTE';
  paidAt?: string;
  paymentAdviceUrl?: string | null;
  note?: string;
  actorId?: string | null;
}

export interface PayableSummaryDto {
  id: string;
  supplierId: string;
  poId: string;
  grnId: string;
  invoiceId: string | null;
  amountPayableVnd: number;
  depositDeductedVnd?: number;
  debitOffsetVnd: number;
  paidAmountVnd: number;
  balanceDueVnd: number;
  status: string;
  dueDate: string;
  bankReference: string | null;
  paidAt: string | null;
  paidBy: string | null;
}

export interface SupplierSlaScorecardResponseDto {
  supplierId: string;
  supplierCode: string;
  supplierName: string;
  otifTargetPct: number;
  currentTier: SupplierSlaTierValue;
  currentSnapshot: SupplierSlaSnapshotDto;
  history: SupplierSlaSnapshotDto[];
}

interface InvoiceJoinedRow {
  id: string;
  doc_type?: string | null;
  invoice_number: string;
  invoice_symbol: string | null;
  supplier_id: string;
  supplier_name: string;
  supplier_tax_type?: string | null;
  po_id: string;
  po_number: string;
  grn_id: string | null;
  grn_number: string | null;
  invoice_date: string;
  due_date: string | null;
  tax_code: string | null;
  subtotal_vnd: number | string;
  vat_rate_pct: number | string;
  vat_amount_vnd: number | string;
  total_amount_vnd: number | string;
  xml_url: string | null;
  pdf_url: string | null;
  xml_validation_status?: string | null;
  xml_validation_jsonb?: unknown;
  items_jsonb: unknown;
  match_status: string;
  match_variance_jsonb: unknown;
  matched_by: string | null;
  matched_at: Date | string | null;
  approved_by: string | null;
  approved_at: Date | string | null;
  notes: string | null;
  submitted_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface RtvJoinedRow {
  id: string;
  rtv_number: string;
  supplier_id: string;
  supplier_name: string;
  po_id: string | null;
  po_number: string | null;
  grn_id: string | null;
  grn_number: string | null;
  warehouse_id: string;
  warehouse_code: string;
  status: string;
  reason_code: string;
  notes: string | null;
  total_return_qty: number | string;
  total_return_value_vnd: number | string;
  carrier_name: string | null;
  tracking_code: string | null;
  shipped_at: Date | string | null;
  acknowledged_by: string | null;
  acknowledged_at: Date | string | null;
  supplier_ack_note: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface DebitNoteJoinedRow {
  id: string;
  debit_note_number: string;
  supplier_id: string;
  supplier_name: string;
  rtv_id: string | null;
  payable_id: string | null;
  po_id: string | null;
  amount_vnd: number | string;
  status: string;
  reason: string | null;
  applied_at: Date | string | null;
  acknowledged_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface StatementJoinedRow {
  id: string;
  statement_number: string;
  supplier_id: string;
  supplier_name: string;
  period_ym: string;
  status: SupplierStatementStatusValue;
  opening_balance_vnd: number | string;
  total_invoiced_vnd: number | string;
  total_debit_notes_vnd: number | string;
  total_paid_vnd: number | string;
  closing_balance_vnd: number | string;
  summary_jsonb: unknown;
  dispute_reason: string | null;
  supplier_note: string | null;
  confirmed_by: string | null;
  confirmed_at: Date | string | null;
  disputed_by: string | null;
  disputed_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface SlaSnapshotRow {
  id: string;
  supplier_id: string;
  period_ym: string;
  total_pos_evaluated: number | string;
  on_time_pos: number | string;
  in_full_pos: number | string;
  otif_pos: number | string;
  on_time_in_full_pct: number | string;
  fill_rate_pct: number | string;
  defect_rate_pct: number | string;
  post_sale_rma_defect_pct: number | string;
  avg_lead_time_days: number | string;
  lead_time_variance_days: number | string;
  computed_tier: SupplierSlaTierValue;
  metrics_jsonb: unknown;
  computed_at: Date | string;
}

interface PayableDbRow {
  id: string;
  supplier_id: string;
  po_id: string;
  grn_id: string;
  invoice_id: string | null;
  amount_payable_vnd: number | string;
  debit_offset_vnd: number | string;
  paid_amount_vnd: number | string;
  balance_due_vnd: number | string;
  status: string;
  due_date: string;
  bank_reference: string | null;
  paid_at: Date | string | null;
  paid_by: string | null;
}

@Injectable()
export class B2bFinanceService {
  constructor(private readonly db: InventoryDatabaseService) {}

  // ============================================================================
  // 1. Supplier Invoices & Automatic 3-Way Match (PO <-> GRN <-> Invoice)
  // ============================================================================

  async listInvoices(filters?: {
    supplierId?: string;
    poId?: string;
    matchStatus?: string;
  }): Promise<SupplierInvoiceDto[]> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filters?.supplierId && UUID_REGEX.test(filters.supplierId.trim())) {
      params.push(filters.supplierId.trim());
      conditions.push(`inv.supplier_id = $${params.length}`);
    }
    if (filters?.poId && filters.poId.trim()) {
      params.push(filters.poId.trim());
      conditions.push(`(inv.po_id::text = $${params.length} OR po.po_number = $${params.length})`);
    }
    if (filters?.matchStatus && filters.matchStatus.trim()) {
      params.push(filters.matchStatus.trim().toUpperCase());
      conditions.push(`inv.match_status = $${params.length}`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const res = await this.db.query<InvoiceJoinedRow>(
      `SELECT inv.*, s.name AS supplier_name, s.supplier_tax_type, po.po_number, gr.grn_number
       FROM supplier_invoices inv
       INNER JOIN suppliers s ON s.id = inv.supplier_id
       INNER JOIN purchase_orders po ON po.id = inv.po_id
       LEFT JOIN goods_receipts gr ON gr.id = inv.grn_id
       ${whereClause}
       ORDER BY inv.created_at DESC
       LIMIT 200`,
      params,
    );

    return res.rows.map((r) => this.mapInvoiceRow(r));
  }

  async resolvePoSupplierId(poIdOrNumber: string): Promise<string> {
    const trimmed = poIdOrNumber.trim();
    const res = await this.db.query<{ supplier_id: string }>(
      UUID_REGEX.test(trimmed)
        ? 'SELECT supplier_id FROM purchase_orders WHERE id = $1 LIMIT 1'
        : 'SELECT supplier_id FROM purchase_orders WHERE UPPER(po_number) = UPPER($1) LIMIT 1',
      [trimmed],
    );
    if (res.rows.length === 0) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy PO "${poIdOrNumber}".`,
      );
    }
    return res.rows[0].supplier_id;
  }

  async getInvoiceById(id: string, partnerSupplierId?: string): Promise<SupplierInvoiceDto> {
    const row = await this.fetchInvoiceRow(id);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy hóa đơn nhà cung cấp "${id}".`,
      );
    }
    if (partnerSupplierId && row.supplier_id !== partnerSupplierId) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        'Bạn không có quyền xem hóa đơn của nhà cung cấp khác.',
      );
    }
    return this.mapInvoiceRow(row);
  }

  async submitPartnerInvoice(
    supplierId: string,
    input: SubmitInvoiceInput,
    opts?: { actorId?: string | null },
  ): Promise<{ invoice: SupplierInvoiceDto; matchResult: ThreeWayMatchResult }> {
    // Stage 7: Validate Vietnamese Tax Code (MST) strictly when provided
    const rawTaxCode = input.taxCode?.trim() ?? '';
    let normalizedTaxCode: string | null = null;
    if (rawTaxCode.length > 0) {
      const mstCheck = validateVietnamTaxCode(rawTaxCode);
      if (!mstCheck.valid) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          mstCheck.error ?? 'Mã số thuế nhà cung cấp không hợp lệ.',
          { field: 'taxCode', taxCode: rawTaxCode },
        );
      }
      normalizedTaxCode = mstCheck.normalized;
    }

    const subtotalVnd = Math.max(0, Math.round(input.subtotalVnd));
    const vatRatePct = Math.max(0, Number(input.vatRatePct ?? 8));
    const vatAmountVnd =
      input.vatAmountVnd !== undefined
        ? Math.max(0, Math.round(input.vatAmountVnd))
        : Math.round((subtotalVnd * vatRatePct) / 100);
    const totalAmountVnd =
      input.totalAmountVnd !== undefined && input.totalAmountVnd > 0
        ? Math.max(0, Math.round(input.totalAmountVnd))
        : subtotalVnd + vatAmountVnd;

    // Stage 7: Validate optional TT 78/2021/TT-BTC XML and cross-check extracted tax & amounts
    const rawXmlContent = input.xmlContent?.trim() ?? '';
    let xmlValidationStatus: 'NOT_PROVIDED' | 'VALID' | 'MISMATCH' | 'INVALID' = 'NOT_PROVIDED';
    let xmlValidationDetails: Record<string, unknown> = {};

    if (rawXmlContent.length > 0) {
      const validation = validateTT78Xml(rawXmlContent);
      const parsed: TT78ParsedInvoice = validation.parsed ?? parseTT78Xml(rawXmlContent);
      const extractedSellerTaxCode = parsed.sellerTaxCode
        ? normalizeVietnamTaxCode(parsed.sellerTaxCode)
        : null;

      if (!validation.valid) {
        xmlValidationStatus = 'INVALID';
        xmlValidationDetails = {
          status: xmlValidationStatus,
          valid: false,
          errors: validation.errors,
          warnings: validation.warnings,
          mismatches: [],
          extracted: {
            formCode: parsed.formCode,
            symbol: parsed.symbol,
            invoiceNumber: parsed.invoiceNumber,
            issuedDate: parsed.issuedDate,
            sellerTaxCode: extractedSellerTaxCode,
            buyerTaxCode: parsed.buyerTaxCode,
            cqtCode: parsed.cqtCode,
            subtotalBeforeVatVnd: parsed.subtotalBeforeVatVnd,
            vatAmountVnd: parsed.vatAmountVnd,
            grandTotalVnd: parsed.grandTotalVnd,
          },
          submitted: {
            taxCode: normalizedTaxCode,
            subtotalVnd,
            vatAmountVnd,
            totalAmountVnd,
          },
        };
      } else {
        const mismatches: Array<{
          field: string;
          expected: string | number | null;
          actual: string | number | null;
          message: string;
        }> = [];

        if (normalizedTaxCode && extractedSellerTaxCode !== normalizedTaxCode) {
          mismatches.push({
            field: 'sellerTaxCode',
            expected: normalizedTaxCode,
            actual: extractedSellerTaxCode,
            message: `MST người bán trong XML (${extractedSellerTaxCode ?? 'trống'}) không khớp MST khai báo (${normalizedTaxCode}).`,
          });
        }

        if (
          parsed.subtotalBeforeVatVnd === null ||
          Math.round(parsed.subtotalBeforeVatVnd) !== subtotalVnd
        ) {
          mismatches.push({
            field: 'subtotalBeforeVatVnd',
            expected: subtotalVnd,
            actual: parsed.subtotalBeforeVatVnd,
            message: `Tiền hàng trước thuế trong XML (${parsed.subtotalBeforeVatVnd ?? 'trống'}) không khớp giá trị khai báo (${subtotalVnd}).`,
          });
        }

        if (
          parsed.vatAmountVnd === null ||
          Math.round(parsed.vatAmountVnd) !== vatAmountVnd
        ) {
          mismatches.push({
            field: 'vatAmountVnd',
            expected: vatAmountVnd,
            actual: parsed.vatAmountVnd,
            message: `Tiền thuế GTGT trong XML (${parsed.vatAmountVnd ?? 'trống'}) không khớp giá trị khai báo (${vatAmountVnd}).`,
          });
        }

        if (
          parsed.grandTotalVnd === null ||
          Math.round(parsed.grandTotalVnd) !== totalAmountVnd
        ) {
          mismatches.push({
            field: 'grandTotalVnd',
            expected: totalAmountVnd,
            actual: parsed.grandTotalVnd,
            message: `Tổng tiền thanh toán trong XML (${parsed.grandTotalVnd ?? 'trống'}) không khớp giá trị khai báo (${totalAmountVnd}).`,
          });
        }

        xmlValidationStatus = mismatches.length === 0 ? 'VALID' : 'MISMATCH';
        xmlValidationDetails = {
          status: xmlValidationStatus,
          valid: true,
          errors: [],
          warnings: validation.warnings,
          mismatches,
          extracted: {
            formCode: parsed.formCode,
            symbol: parsed.symbol,
            invoiceNumber: parsed.invoiceNumber,
            issuedDate: parsed.issuedDate,
            sellerTaxCode: extractedSellerTaxCode,
            buyerTaxCode: parsed.buyerTaxCode,
            cqtCode: parsed.cqtCode,
            subtotalBeforeVatVnd: parsed.subtotalBeforeVatVnd,
            vatAmountVnd: parsed.vatAmountVnd,
            grandTotalVnd: parsed.grandTotalVnd,
          },
          submitted: {
            taxCode: normalizedTaxCode,
            subtotalVnd,
            vatAmountVnd,
            totalAmountVnd,
          },
        };
      }
    }

    return this.db.transaction(async (tx) => {
      const poRes = await tx.query<{
        id: string;
        po_number: string;
        supplier_id: string;
        status: string;
      }>(
        `SELECT id, po_number, supplier_id, status
         FROM purchase_orders
         WHERE ${UUID_REGEX.test(input.poId.trim()) ? 'id = $1' : 'po_number = $1'}
         LIMIT 1
         FOR UPDATE`,
        [input.poId.trim()],
      );
      const po = poRes.rows[0];
      if (!po) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy PO "${input.poId}".`,
        );
      }
      if (po.supplier_id !== supplierId) {
        throw new ApiDomainException(
          HttpStatus.FORBIDDEN,
          ErrorCode.FORBIDDEN,
          'Bạn không có quyền nộp hóa đơn cho PO thuộc nhà cung cấp khác.',
        );
      }
      if (po.status === PurchaseOrderStatus.NHAP_AI) {
        throw new ApiDomainException(
          HttpStatus.FORBIDDEN,
          ErrorCode.PO_DRAFT_FORBIDDEN_FOR_SUPPLIER,
          'Không thể nộp hóa đơn cho bản nháp nội bộ (NHAP_AI).',
        );
      }

      let resolvedGrnId: string | null = null;
      if (input.grnId && input.grnId.trim()) {
        const grnRes = await tx.query<{ id: string; po_id: string }>(
          `SELECT id, po_id FROM goods_receipts
           WHERE ${UUID_REGEX.test(input.grnId.trim()) ? 'id = $1' : 'grn_number = $1'}
           LIMIT 1`,
          [input.grnId.trim()],
        );
        if (grnRes.rows.length === 0 || grnRes.rows[0].po_id !== po.id) {
          throw new ApiDomainException(
            HttpStatus.BAD_REQUEST,
            ErrorCode.VALIDATION_ERROR,
            `Phiếu nhập kho GRN "${input.grnId}" không tồn tại hoặc không thuộc PO ${po.po_number}.`,
          );
        }
        resolvedGrnId = grnRes.rows[0].id;
      } else {
        const latestGrn = await tx.query<{ id: string }>(
          'SELECT id FROM goods_receipts WHERE po_id = $1 ORDER BY created_at DESC LIMIT 1',
          [po.id],
        );
        resolvedGrnId = latestGrn.rows[0]?.id ?? null;
      }

      const dupRes = await tx.query<{ id: string }>(
        'SELECT id FROM supplier_invoices WHERE supplier_id = $1 AND UPPER(invoice_number) = UPPER($2) LIMIT 1',
        [supplierId, input.invoiceNumber.trim()],
      );
      if (dupRes.rows.length > 0) {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `Số hóa đơn "${input.invoiceNumber}" đã tồn tại cho nhà cung cấp này.`,
        );
      }

      const invId = crypto.randomUUID();
      await tx.query(
        `INSERT INTO supplier_invoices (
          id, doc_type, invoice_number, invoice_symbol, supplier_id, po_id, grn_id,
          invoice_date, due_date, tax_code, subtotal_vnd, vat_rate_pct, vat_amount_vnd,
          total_amount_vnd, xml_url, pdf_url, xml_validation_status, xml_validation_jsonb,
          items_jsonb, match_status, match_variance_jsonb, notes, submitted_by, created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7,
          $8, $9, $10, $11::bigint, $12::numeric, $13::bigint,
          $14::bigint, $15, $16, $17, $18::jsonb,
          $19::jsonb, 'PENDING_MATCH', '{}'::jsonb, $20, $21, NOW(), NOW()
        )`,
        [
          invId,
          input.docType ?? SupplierInvoiceDocType.VAT_INVOICE,
          input.invoiceNumber.trim(),
          input.invoiceSymbol?.trim() || null,
          supplierId,
          po.id,
          resolvedGrnId,
          input.invoiceDate.trim(),
          input.dueDate?.trim() || null,
          normalizedTaxCode,
          subtotalVnd,
          vatRatePct,
          vatAmountVnd,
          totalAmountVnd,
          input.xmlFileUrl?.trim() || null,
          input.pdfFileUrl?.trim() || null,
          xmlValidationStatus,
          JSON.stringify(xmlValidationDetails),
          JSON.stringify(input.lines ?? []),
          input.note?.trim() || null,
          opts?.actorId ?? supplierId,
        ],
      );

      // Move PO into MATCHING_3WAY before executing automatic 3-Way Match evaluation
      if (
        po.status === PurchaseOrderStatus.HOAN_TAT ||
        po.status === PurchaseOrderStatus.HOAN_TAT_MOT_PHAN ||
        po.status === PurchaseOrderStatus.COMPLETED ||
        po.status === PurchaseOrderStatus.PARTIAL_GRN
      ) {
        await tx.query(
          `UPDATE purchase_orders SET status = 'MATCHING_3WAY', updated_at = NOW() WHERE id = $1`,
          [po.id],
        );
      }

      const matchResult = await this.executeThreeWayMatchTx(tx, invId, {
        actorId: opts?.actorId ?? supplierId,
      });
      const reloaded = await this.fetchInvoiceRow(invId, tx);
      return {
        invoice: this.mapInvoiceRow(reloaded!),
        matchResult,
      };
    });
  }

  async runThreeWayMatch(
    invoiceId: string,
    input?: { overrideApprove?: boolean; overrideReason?: string; toleranceVnd?: number },
    opts?: { actorId?: string | null },
  ): Promise<{ invoice: SupplierInvoiceDto; matchResult: ThreeWayMatchResult }> {
    return this.db.transaction(async (tx) => {
      const matchResult = await this.executeThreeWayMatchTx(tx, invoiceId, {
        actorId: opts?.actorId ?? null,
        overrideApprove: input?.overrideApprove === true,
        overrideReason: input?.overrideReason,
        toleranceVnd: input?.toleranceVnd,
      });
      const reloaded = await this.fetchInvoiceRow(invoiceId, tx);
      return {
        invoice: this.mapInvoiceRow(reloaded!),
        matchResult,
      };
    });
  }

  private async executeThreeWayMatchTx(
    tx: AtelierDbExecutor,
    invoiceId: string,
    opts: {
      actorId?: string | null;
      overrideApprove?: boolean;
      overrideReason?: string;
      toleranceVnd?: number;
    },
  ): Promise<ThreeWayMatchResult> {
    const invRow = await this.fetchInvoiceRow(invoiceId, tx, true);
    if (!invRow) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy hóa đơn NCC "${invoiceId}".`,
      );
    }

    const toleranceVnd = Math.max(
      0,
      Math.round(opts.toleranceVnd ?? THREE_WAY_MATCH_TOLERANCE_VND),
    );

    // Load PO items
    const poItemsRes = await tx.query<{
      id: string;
      sku_id: string;
      sku_code: string;
      ordered_qty: number | string;
      unit_cost_vnd: number | string;
    }>('SELECT id, sku_id, sku_code, ordered_qty, unit_cost_vnd FROM purchase_order_items WHERE po_id = $1', [
      invRow.po_id,
    ]);
    const poItemById = new Map(poItemsRes.rows.map((r) => [r.id, r]));
    const poItemBySkuId = new Map(poItemsRes.rows.map((r) => [r.sku_id, r]));
    const poTotalVnd = poItemsRes.rows.reduce(
      (sum, it) => sum + Number(it.ordered_qty) * Number(it.unit_cost_vnd),
      0,
    );

    // Load GRN accepted quantities (either for specific grn_id or all GRNs on po_id)
    const grnItemsRes = await tx.query<{
      po_item_id: string;
      sku_id: string;
      accepted_qty: number | string;
    }>(
      invRow.grn_id
        ? `SELECT gri.po_item_id, gri.sku_id, COALESCE(SUM(gri.accepted_qty), 0)::int AS accepted_qty
           FROM goods_receipt_items gri
           WHERE gri.grn_id = $1
           GROUP BY gri.po_item_id, gri.sku_id`
        : `SELECT gri.po_item_id, gri.sku_id, COALESCE(SUM(gri.accepted_qty), 0)::int AS accepted_qty
           FROM goods_receipt_items gri
           INNER JOIN goods_receipts gr ON gr.id = gri.grn_id
           WHERE gr.po_id = $1
           GROUP BY gri.po_item_id, gri.sku_id`,
      [invRow.grn_id ?? invRow.po_id],
    );

    const grnAcceptedBySku = new Map<string, number>();
    let grnAcceptedTotalQty = 0;
    let grnAcceptedValueVnd = 0;
    for (const g of grnItemsRes.rows) {
      const acc = Number(g.accepted_qty);
      const poItem = poItemById.get(g.po_item_id) ?? poItemBySkuId.get(g.sku_id);
      const unitCost = poItem ? Number(poItem.unit_cost_vnd) : 0;
      grnAcceptedBySku.set(g.sku_id, (grnAcceptedBySku.get(g.sku_id) ?? 0) + acc);
      grnAcceptedTotalQty += acc;
      grnAcceptedValueVnd += acc * unitCost;
    }

    const invLines = parseInvoiceLines(invRow.items_jsonb);
    const invBySku = new Map<string, { qty: number; unitPriceVnd: number; lineSub: number }>();
    for (const ln of invLines) {
      const prev = invBySku.get(ln.skuId);
      const sub = ln.lineSubtotalVnd ?? ln.invoicedQty * ln.unitPriceVnd;
      if (prev) {
        prev.qty += ln.invoicedQty;
        prev.lineSub += sub;
      } else {
        invBySku.set(ln.skuId, { qty: ln.invoicedQty, unitPriceVnd: ln.unitPriceVnd, lineSub: sub });
      }
    }

    const invoicedSubtotalVnd = Number(invRow.subtotal_vnd);
    const lineVariances: ThreeWayMatchVarianceLine[] = [];
    let invoicedTotalQty = 0;

    if (invLines.length > 0) {
      const allSkuIds = new Set<string>([
        ...poItemsRes.rows.map((r) => r.sku_id),
        ...invLines.map((l) => l.skuId),
      ]);
      for (const skuId of allSkuIds) {
        const poItem = poItemBySkuId.get(skuId);
        const poQty = poItem ? Number(poItem.ordered_qty) : 0;
        const poUnitCostVnd = poItem ? Number(poItem.unit_cost_vnd) : 0;
        const grnAccQty = grnAcceptedBySku.get(skuId) ?? 0;
        const invAgg = invBySku.get(skuId);
        const invQty = invAgg?.qty ?? 0;
        const invUnitPrice = invAgg?.unitPriceVnd ?? 0;
        invoicedTotalQty += invQty;

        const qtyVar = invQty - grnAccQty;
        const priceVar = invQty > 0 ? invUnitPrice - poUnitCostVnd : 0;
        const lineVar = (invAgg?.lineSub ?? 0) - grnAccQty * poUnitCostVnd;

        lineVariances.push({
          skuId,
          skuCode: poItem?.sku_code,
          poQty,
          grnAcceptedQty: grnAccQty,
          invoicedQty: invQty,
          qtyVariance: qtyVar,
          poUnitCostVnd,
          invoicedUnitPriceVnd: invUnitPrice,
          priceVarianceVnd: priceVar,
          lineVarianceVnd: lineVar,
        });
      }
    } else {
      invoicedTotalQty = grnAcceptedTotalQty;
      for (const poItem of poItemsRes.rows) {
        const grnAccQty = grnAcceptedBySku.get(poItem.sku_id) ?? 0;
        const poUnitCostVnd = Number(poItem.unit_cost_vnd);
        lineVariances.push({
          skuId: poItem.sku_id,
          skuCode: poItem.sku_code,
          poQty: Number(poItem.ordered_qty),
          grnAcceptedQty: grnAccQty,
          invoicedQty: grnAccQty,
          qtyVariance: 0,
          poUnitCostVnd,
          invoicedUnitPriceVnd: poUnitCostVnd,
          priceVarianceVnd: 0,
          lineVarianceVnd: 0,
        });
      }
    }

    const qtyVariance = invoicedTotalQty - grnAcceptedTotalQty;
    const varianceVnd = invoicedSubtotalVnd - grnAcceptedValueVnd;
    const mismatchedQtyLines = lineVariances.filter((ln) => ln.qtyVariance !== 0);
    const hasLineQtyMismatch = mismatchedQtyLines.length > 0;
    const reasons: string[] = [];

    if (grnAcceptedTotalQty <= 0) {
      reasons.push('Chưa có phiếu nghiệm thu nhập kho (GRN) đạt chuẩn cho PO này.');
    }
    if (qtyVariance !== 0) {
      reasons.push(
        `Chênh lệch số lượng hóa đơn (${invoicedTotalQty}) so với GRN đạt QC (${grnAcceptedTotalQty}): ${qtyVariance > 0 ? '+' : ''}${qtyVariance}.`,
      );
    } else if (hasLineQtyMismatch) {
      const detail = mismatchedQtyLines
        .map(
          (ln) =>
            `${ln.skuCode || ln.skuId.slice(0, 8)} (${ln.qtyVariance > 0 ? '+' : ''}${ln.qtyVariance})`,
        )
        .join(', ');
      reasons.push(
        `Lệch số lượng chi tiết theo SKU giữa hóa đơn và GRN (bù trừ chéo không hợp lệ): ${detail}.`,
      );
    }
    if (Math.abs(varianceVnd) > toleranceVnd) {
      reasons.push(
        `Chênh lệch giá trị trước thuế (${varianceVnd.toLocaleString('vi-VN')}₫) vượt ngưỡng dung sai ${toleranceVnd.toLocaleString('vi-VN')}₫.`,
      );
    }

    const exactMatched =
      grnAcceptedTotalQty > 0 &&
      Math.abs(varianceVnd) <= toleranceVnd &&
      qtyVariance === 0 &&
      !hasLineQtyMismatch;
    const isApproved = exactMatched || opts.overrideApprove === true;
    const nextMatchStatus: SupplierInvoiceMatchStatusValue = exactMatched
      ? SupplierInvoiceMatchStatus.MATCHED
      : opts.overrideApprove
        ? SupplierInvoiceMatchStatus.AP_APPROVED
        : SupplierInvoiceMatchStatus.VARIANCE_HOLD;

    if (!exactMatched && opts.overrideApprove && opts.overrideReason) {
      reasons.push(`Admin duyệt ngoại lệ: ${opts.overrideReason.trim()}`);
    }

    // Locate linked supplier_payable (by grn_id or latest on po_id)
    const payableRes = await tx.query<{ id: string; status: string }>(
      invRow.grn_id
        ? 'SELECT id, status FROM supplier_payables WHERE grn_id = $1 LIMIT 1 FOR UPDATE'
        : 'SELECT id, status FROM supplier_payables WHERE po_id = $1 ORDER BY created_at DESC LIMIT 1 FOR UPDATE',
      [invRow.grn_id ?? invRow.po_id],
    );
    const payable = payableRes.rows[0] ?? null;
    let nextPayableStatus: string | null = payable?.status ?? null;

    if (payable) {
      if (
        payable.status !== SupplierPayableStatus.PAID &&
        payable.status !== SupplierPayableStatus.PARTIALLY_PAID
      ) {
        nextPayableStatus = isApproved
          ? SupplierPayableStatus.AP_APPROVED
          : SupplierPayableStatus.VARIANCE_HOLD;
      }
      await tx.query(
        `UPDATE supplier_payables
         SET invoice_id = $1,
             status = $2,
             updated_at = NOW()
         WHERE id = $3`,
        [invRow.id, nextPayableStatus, payable.id],
      );
    }

    // Update PO status cleanly (AP_APPROVED vs VARIANCE_HOLD)
    await tx.query(
      `UPDATE purchase_orders
       SET status = CASE
         WHEN status IN ('HOAN_TAT', 'HOAN_TAT_MOT_PHAN', 'COMPLETED', 'PARTIAL_GRN', 'MATCHING_3WAY', 'VARIANCE_HOLD', 'AP_APPROVED')
           THEN $1
         ELSE status
       END,
       updated_at = NOW()
       WHERE id = $2`,
      [isApproved ? PurchaseOrderStatus.AP_APPROVED : PurchaseOrderStatus.VARIANCE_HOLD, invRow.po_id],
    );

    const matchedAt = new Date().toISOString();
    const matchResult: ThreeWayMatchResult = {
      invoiceId: invRow.id,
      poId: invRow.po_id,
      grnId: invRow.grn_id ?? null,
      matchStatus: nextMatchStatus,
      matched: isApproved,
      poTotalVnd,
      grnAcceptedValueVnd,
      invoiceSubtotalVnd: invoicedSubtotalVnd,
      varianceVnd,
      qtyVariance,
      toleranceVnd,
      reasons,
      lineVariances,
      payableId: payable?.id ?? null,
      payableStatus: nextPayableStatus,
      matchedAt,
    };

    await tx.query(
      `UPDATE supplier_invoices
       SET match_status = $1,
           match_variance_jsonb = $2::jsonb,
           matched_by = $3,
           matched_at = $4,
           approved_by = CASE WHEN $5::boolean THEN $3 ELSE approved_by END,
           approved_at = CASE WHEN $5::boolean THEN NOW() ELSE approved_at END,
           updated_at = NOW()
       WHERE id = $6`,
      [
        nextMatchStatus,
        JSON.stringify(matchResult),
        opts.actorId ?? null,
        matchedAt,
        isApproved,
        invRow.id,
      ],
    );

    return matchResult;
  }

  /**
   * Architecture v9.0 (Stage 6.3 — 2-Mode Legal Reconciliation):
   * Auto-generates an `INTERNAL_STATEMENT` (Bảng kê đối soát tiền hàng, 0% VAT, NO XML required)
   * for `HOUSEHOLD_WORKSHOP` suppliers from accepted GRN quantities x PO unit costs, runs matching,
   * and approves `AP_APPROVED` so the accountant can send the PDF via Zalo and pay via VietQR.
   */
  async generateInternalStatement(
    input: GenerateInternalStatementInput,
    opts?: { actorId?: string | null },
  ): Promise<{ invoice: SupplierInvoiceDto; matchResult: ThreeWayMatchResult }> {
    return this.db.transaction(async (tx) => {
      const poRef = input.poId.trim();
      const poRes = await tx.query<{
        id: string;
        po_number: string;
        supplier_id: string;
        status: string;
        supplier_tax_type: string | null;
        tax_code: string | null;
      }>(
        `SELECT po.id, po.po_number, po.supplier_id, po.status, s.supplier_tax_type, s.tax_code
         FROM purchase_orders po
         INNER JOIN suppliers s ON s.id = po.supplier_id
         WHERE ${UUID_REGEX.test(poRef) ? 'po.id = $1' : 'UPPER(po.po_number) = UPPER($1)'}
         LIMIT 1`,
        [poRef],
      );
      if (poRes.rows.length === 0) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy PO "${input.poId}" để lập Bảng kê đối soát.`,
        );
      }
      const po = poRes.rows[0];

      let resolvedGrnId: string | null = null;
      if (input.grnId && input.grnId.trim()) {
        const grnRef = input.grnId.trim();
        const gRes = await tx.query<{ id: string }>(
          UUID_REGEX.test(grnRef)
            ? 'SELECT id FROM goods_receipts WHERE id = $1 AND po_id = $2 LIMIT 1'
            : 'SELECT id FROM goods_receipts WHERE UPPER(grn_number) = UPPER($1) AND po_id = $2 LIMIT 1',
          [grnRef, po.id],
        );
        resolvedGrnId = gRes.rows[0]?.id ?? null;
      } else {
        const gRes = await tx.query<{ id: string }>(
          'SELECT id FROM goods_receipts WHERE po_id = $1 ORDER BY created_at DESC LIMIT 1',
          [po.id],
        );
        resolvedGrnId = gRes.rows[0]?.id ?? null;
      }

      if (!resolvedGrnId) {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `PO ${po.po_number} chưa có phiếu nhập kho (GRN) đạt chuẩn để lập Bảng kê đối soát.`,
        );
      }

      const grnLinesRes = await tx.query<{
        po_item_id: string;
        sku_id: string;
        sku_code: string;
        unit_cost_vnd: string | number;
        accepted_qty: string | number;
      }>(
        `SELECT gri.po_item_id, gri.sku_id, poi.sku_code, poi.unit_cost_vnd,
                COALESCE(SUM(gri.accepted_qty), 0)::int AS accepted_qty
         FROM goods_receipt_items gri
         INNER JOIN purchase_order_items poi ON poi.id = gri.po_item_id
         WHERE gri.grn_id = $1
         GROUP BY gri.po_item_id, gri.sku_id, poi.sku_code, poi.unit_cost_vnd`,
        [resolvedGrnId],
      );

      const lines = grnLinesRes.rows
        .filter((r) => Number(r.accepted_qty) > 0)
        .map((r) => {
          const qty = Number(r.accepted_qty);
          const unitPrice = Number(r.unit_cost_vnd);
          return {
            poItemId: r.po_item_id,
            skuId: r.sku_id,
            skuCode: r.sku_code,
            invoicedQty: qty,
            unitPriceVnd: unitPrice,
            lineSubtotalVnd: qty * unitPrice,
          };
        });

      const subtotalVnd = lines.reduce((sum, l) => sum + l.lineSubtotalVnd, 0);
      if (lines.length === 0 || subtotalVnd <= 0) {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `Phiếu GRN của PO ${po.po_number} chưa có số lượng đạt chuẩn (> 0) để đối soát.`,
        );
      }

      const invId = crypto.randomUUID();
      const stmtNo = `BK-${po.po_number.replace(/^PO-/, '')}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
      const todayYmd = new Date().toISOString().slice(0, 10);

      await tx.query(
        `INSERT INTO supplier_invoices (
          id, doc_type, invoice_number, invoice_symbol, supplier_id, po_id, grn_id,
          invoice_date, tax_code, subtotal_vnd, vat_rate_pct, vat_amount_vnd,
          total_amount_vnd, xml_validation_status, xml_validation_jsonb,
          items_jsonb, match_status, match_variance_jsonb, notes, submitted_by, created_at, updated_at
        ) VALUES (
          $1, 'INTERNAL_STATEMENT', $2, 'BK-01/TNDN', $3, $4, $5,
          $6, $7, $8::bigint, 0, 0,
          $8::bigint, 'NOT_PROVIDED', '{}'::jsonb,
          $9::jsonb, 'PENDING_MATCH', '{}'::jsonb, $10, $11, NOW(), NOW()
        )`,
        [
          invId,
          stmtNo,
          po.supplier_id,
          po.id,
          resolvedGrnId,
          todayYmd,
          po.tax_code ?? null,
          subtotalVnd,
          JSON.stringify(lines),
          input.note?.trim() || 'Bảng kê đối soát tiền hàng nội bộ (Xưởng / Hộ KD không xuất VAT XML)',
          opts?.actorId ?? 'admin-accounting',
        ],
      );

      const matchResult = await this.executeThreeWayMatchTx(tx, invId, {
        actorId: opts?.actorId ?? 'admin-accounting',
        overrideApprove: input.autoApprove === true,
        overrideReason: input.autoApprove ? 'Duyệt nhanh Bảng kê Hộ KD / Xưởng gia công' : undefined,
      });

      const reloaded = await this.fetchInvoiceRow(invId, tx);
      return {
        invoice: this.mapInvoiceRow(reloaded!),
        matchResult,
      };
    });
  }

  /**
   * Builds a printable A4 `%PDF-1.4` Bảng Kê Đối Soát Tiền Hàng (`INTERNAL_STATEMENT`)
   * for sending via Zalo to Household Workshop owners.
   */
  async buildInternalStatementPdf(invoiceId: string): Promise<{ filename: string; pdfBuffer: Buffer }> {
    const invRow = await this.fetchInvoiceRow(invoiceId);
    if (!invRow) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy chứng từ / bảng kê "${invoiceId}".`,
      );
    }

    const supRes = await this.db.query<{
      zalo_phone: string | null;
      contact_phone: string | null;
      bank_name: string | null;
      bank_account_no: string | null;
      bank_account_holder: string | null;
    }>(
      'SELECT zalo_phone, contact_phone, bank_name, bank_account_no, bank_account_holder FROM suppliers WHERE id = $1 LIMIT 1',
      [invRow.supplier_id],
    );
    const sup = supRes.rows[0];

    const payRes = await this.db.query<{
      amount_payable_vnd: string | number;
      deposit_deducted_vnd: string | number;
      debit_offset_vnd: string | number;
      paid_amount_vnd: string | number;
      balance_due_vnd: string | number;
    }>(
      invRow.grn_id
        ? 'SELECT amount_payable_vnd, deposit_deducted_vnd, debit_offset_vnd, paid_amount_vnd, balance_due_vnd FROM supplier_payables WHERE grn_id = $1 LIMIT 1'
        : 'SELECT amount_payable_vnd, deposit_deducted_vnd, debit_offset_vnd, paid_amount_vnd, balance_due_vnd FROM supplier_payables WHERE po_id = $1 ORDER BY created_at DESC LIMIT 1',
      [invRow.grn_id ?? invRow.po_id],
    );
    const pay = payRes.rows[0];

    const grossAmountVnd = Number(invRow.total_amount_vnd);
    const depositDeductedVnd = Number(pay?.deposit_deducted_vnd ?? 0);
    const debitOffsetVnd = Number(pay?.debit_offset_vnd ?? 0);
    const paidAmountVnd = Number(pay?.paid_amount_vnd ?? 0);
    const balanceDueVnd = Math.max(
      0,
      grossAmountVnd - depositDeductedVnd - debitOffsetVnd - paidAmountVnd,
    );

    const parsedLines = parseInvoiceLines(invRow.items_jsonb);
    const pdfBuffer = generateInternalStatementPdf({
      statementNumber: invRow.invoice_number,
      poNumber: invRow.po_number,
      grnNumber: invRow.grn_number ?? null,
      supplierName: invRow.supplier_name,
      supplierZaloPhone: sup?.zalo_phone ?? sup?.contact_phone ?? null,
      bankName: sup?.bank_name ?? null,
      bankAccountNo: sup?.bank_account_no ?? null,
      bankAccountHolder: sup?.bank_account_holder ?? null,
      invoiceDate: invRow.invoice_date,
      matchStatus: invRow.match_status,
      grossAmountVnd,
      depositDeductedVnd,
      debitOffsetVnd,
      paidAmountVnd,
      balanceDueVnd,
      lines: parsedLines.map((l) => ({
        skuCode: l.skuCode ?? l.skuId,
        invoicedQty: l.invoicedQty,
        unitPriceVnd: l.unitPriceVnd,
        lineSubtotalVnd: l.lineSubtotalVnd ?? l.invoicedQty * l.unitPriceVnd,
      })),
    });

    return {
      filename: `${invRow.invoice_number}-bang-ke-doi-soat.pdf`,
      pdfBuffer,
    };
  }

  /**
   * Builds a printable A4 `%PDF-1.4` RTV Return Slip for clipping onto defect bags returned to workshops.
   */
  async buildRtvSlipPdf(rtvIdOrNumber: string): Promise<{ filename: string; pdfBuffer: Buffer }> {
    const row = await this.fetchRtvRow(rtvIdOrNumber);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy phiếu xuất trả hàng lỗi RTV "${rtvIdOrNumber}".`,
      );
    }
    const rtv = await this.hydrateRtv(row);
    const supRes = await this.db.query<{ zalo_phone: string | null; contact_phone: string | null }>(
      'SELECT zalo_phone, contact_phone FROM suppliers WHERE id = $1 LIMIT 1',
      [row.supplier_id],
    );
    const sup = supRes.rows[0];

    const pdfBuffer = generateRtvSlipPdf({
      rtvNumber: rtv.rtvNumber,
      poNumber: rtv.poNumber ?? null,
      grnNumber: rtv.grnNumber ?? null,
      supplierName: rtv.supplierName ?? row.supplier_name,
      supplierZaloPhone: sup?.zalo_phone ?? sup?.contact_phone ?? null,
      warehouseCode: rtv.warehouseCode,
      status: rtv.status,
      reason: rtv.reason,
      carrierName: row.carrier_name ?? null,
      trackingCode: row.tracking_code ?? null,
      totalReturnQty: rtv.totalReturnQty,
      totalReturnValueVnd: rtv.totalReturnValueVnd ?? 0,
      debitNoteNumber: rtv.debitNote?.debitNoteNumber ?? null,
      createdAt: rtv.createdAt,
      items: rtv.items.map((it) => ({
        skuCode: it.skuCode ?? it.skuId,
        batchCode: it.batchCode ?? null,
        qty: it.qty,
        unitCostVnd: it.unitCostVnd ?? 0,
        defectReasonCode: it.defectReasonCode,
      })),
    });

    return {
      filename: `${rtv.rtvNumber}-phieu-tra-hang.pdf`,
      pdfBuffer,
    };
  }

  /**
   * Architecture v9.0 (Stage 6.3 — Dynamic VietQR Payout to Workshop/Supplier):
   * Generates EMVCo/Napas247 dynamic VietQR + ISO/IEC 18004 QR SVG for the exact `balance_due_vnd`
   * using formula: `(accepted_qty * po_unit_cost + vat_if_any) - deposit_deducted_vnd - debit_offset_vnd - paid_amount_vnd`.
   */
  async getPayableVietQr(payableId: string): Promise<PayableVietQrDto> {
    if (!UUID_REGEX.test(payableId.trim())) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy phiếu công nợ "${payableId}".`,
      );
    }

    const res = await this.db.query<{
      id: string;
      po_id: string;
      po_number: string;
      grn_number: string | null;
      supplier_id: string;
      supplier_name: string;
      supplier_tax_type: string | null;
      bank_bin: string | null;
      bank_name: string | null;
      bank_account_no: string | null;
      bank_account_holder: string | null;
      amount_payable_vnd: string | number;
      deposit_deducted_vnd: string | number | null;
      debit_offset_vnd: string | number | null;
      paid_amount_vnd: string | number | null;
      invoice_vat_vnd: string | number | null;
    }>(
      `SELECT sp.id, sp.po_id, po.po_number, gr.grn_number,
              sp.supplier_id, s.name AS supplier_name, s.supplier_tax_type,
              s.bank_bin, s.bank_name, s.bank_account_no, s.bank_account_holder,
              sp.amount_payable_vnd, sp.deposit_deducted_vnd, sp.debit_offset_vnd, sp.paid_amount_vnd,
              COALESCE(inv.vat_amount_vnd, 0)::bigint AS invoice_vat_vnd
       FROM supplier_payables sp
       INNER JOIN purchase_orders po ON po.id = sp.po_id
       LEFT JOIN goods_receipts gr ON gr.id = sp.grn_id
       INNER JOIN suppliers s ON s.id = sp.supplier_id
       LEFT JOIN supplier_invoices inv ON inv.id = sp.invoice_id
       WHERE sp.id = $1
       LIMIT 1`,
      [payableId.trim()],
    );

    if (res.rows.length === 0) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy phiếu công nợ "${payableId}".`,
      );
    }

    const row = res.rows[0];
    const bankAccountNo = row.bank_account_no?.trim();
    if (!bankAccountNo) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        `Xưởng / NCC "${row.supplier_name}" chưa cập nhật số tài khoản ngân hàng (bank_account_no) để tạo mã VietQR.`,
      );
    }

    const bankBin = row.bank_bin?.trim() || '970436';
    const bankName = row.bank_name?.trim() || 'Vietcombank';
    const bankAccountHolder = row.bank_account_holder?.trim() || row.supplier_name.toUpperCase();
    const supplierTaxType: SupplierTaxTypeValue =
      row.supplier_tax_type === SupplierTaxType.VAT_ENTERPRISE
        ? SupplierTaxType.VAT_ENTERPRISE
        : SupplierTaxType.HOUSEHOLD_WORKSHOP;

    const grossAmountVnd = Number(row.amount_payable_vnd);
    const vatAmountVnd =
      supplierTaxType === SupplierTaxType.VAT_ENTERPRISE ? Number(row.invoice_vat_vnd ?? 0) : 0;
    const depositDeductedVnd = Number(row.deposit_deducted_vnd ?? 0);
    const debitOffsetVnd = Number(row.debit_offset_vnd ?? 0);
    const paidAmountVnd = Number(row.paid_amount_vnd ?? 0);
    const balanceDueVnd = Math.max(
      0,
      grossAmountVnd + vatAmountVnd - depositDeductedVnd - debitOffsetVnd - paidAmountVnd,
    );

    const transferContent = `TT ${row.po_number}`;
    const { emvQrPayload, vietQrImageUrl } = buildVietQrPayload({
      bankBin,
      bankAccountNo,
      amountVnd: balanceDueVnd,
      transferContent,
    });
    const qrSvg = encodeIsoQrSvg(emvQrPayload, 5);

    return {
      payableId: row.id,
      poId: row.po_id,
      poNumber: row.po_number,
      grnNumber: row.grn_number ?? null,
      supplierId: row.supplier_id,
      supplierName: row.supplier_name,
      supplierTaxType,
      bankBin,
      bankName,
      bankAccountNo,
      bankAccountHolder,
      amountVnd: balanceDueVnd,
      transferContent,
      emvQrPayload,
      qrSvg,
      vietQrImageUrl,
      balanceFormula: {
        grossAmountVnd,
        vatAmountVnd,
        depositDeductedVnd,
        debitOffsetVnd,
        paidAmountVnd,
        balanceDueVnd,
      },
    };
  }

  // ============================================================================
  // 2. Return-to-Vendor (RTV) & Auto-Issued Supplier Debit Notes (OUTBOUND_RTV)
  // ============================================================================

  async listRtvs(filters?: {
    supplierId?: string;
    grnId?: string;
    status?: string;
  }): Promise<ReturnToVendorDto[]> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filters?.supplierId && UUID_REGEX.test(filters.supplierId.trim())) {
      params.push(filters.supplierId.trim());
      conditions.push(`r.supplier_id = $${params.length}`);
    }
    if (filters?.grnId && filters.grnId.trim()) {
      params.push(filters.grnId.trim());
      conditions.push(`r.grn_id::text = $${params.length}`);
    }
    if (filters?.status && filters.status.trim()) {
      params.push(filters.status.trim().toUpperCase());
      conditions.push(`r.status = $${params.length}`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const res = await this.db.query<RtvJoinedRow>(
      `SELECT r.*, s.name AS supplier_name, po.po_number, gr.grn_number, w.code AS warehouse_code
       FROM return_to_vendor_orders r
       INNER JOIN suppliers s ON s.id = r.supplier_id
       LEFT JOIN purchase_orders po ON po.id = r.po_id
       LEFT JOIN goods_receipts gr ON gr.id = r.grn_id
       INNER JOIN warehouses w ON w.id = r.warehouse_id
       ${whereClause}
       ORDER BY r.created_at DESC
       LIMIT 200`,
      params,
    );

    const out: ReturnToVendorDto[] = [];
    for (const row of res.rows) {
      out.push(await this.hydrateRtv(row));
    }
    return out;
  }

  async getRtvById(idOrNumber: string, partnerSupplierId?: string): Promise<ReturnToVendorDto> {
    const row = await this.fetchRtvRow(idOrNumber);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy phiếu xuất trả NCC (RTV) "${idOrNumber}".`,
      );
    }
    if (partnerSupplierId && row.supplier_id !== partnerSupplierId) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        'Bạn không có quyền truy cập phiếu xuất trả (RTV) thuộc nhà cung cấp khác.',
      );
    }
    return this.hydrateRtv(row);
  }

  async createRtv(
    input: CreateRtvOrderInput,
    opts?: { actorId?: string | null },
  ): Promise<ReturnToVendorDto> {
    if (!input.items || input.items.length === 0) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Phiếu xuất trả NCC (RTV) cần ít nhất 1 dòng sản phẩm.',
      );
    }

    return this.db.transaction(async (tx) => {
      const supRes = await tx.query<{ id: string }>(
        UUID_REGEX.test(input.supplierId.trim())
          ? 'SELECT id FROM suppliers WHERE id = $1 LIMIT 1'
          : 'SELECT id FROM suppliers WHERE UPPER(code) = UPPER($1) LIMIT 1',
        [input.supplierId.trim()],
      );
      if (supRes.rows.length === 0) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy nhà cung cấp "${input.supplierId}".`,
        );
      }
      const supplierId = supRes.rows[0].id;
      const wh = await this.resolveWarehouse(tx, input.warehouseCode);

      let resolvedPoId: string | null = input.poId?.trim() || null;
      let resolvedGrnId: string | null = input.grnId?.trim() || null;

      if (resolvedGrnId) {
        const grnRes = await tx.query<{ id: string; po_id: string }>(
          UUID_REGEX.test(resolvedGrnId)
            ? 'SELECT id, po_id FROM goods_receipts WHERE id = $1 LIMIT 1'
            : 'SELECT id, po_id FROM goods_receipts WHERE grn_number = $1 LIMIT 1',
          [resolvedGrnId],
        );
        if (grnRes.rows.length === 0) {
          throw new ApiDomainException(HttpStatus.NOT_FOUND, ErrorCode.NOT_FOUND, `Không tìm thấy GRN "${resolvedGrnId}".`);
        }
        resolvedGrnId = grnRes.rows[0].id;
        resolvedPoId = resolvedPoId ?? grnRes.rows[0].po_id;
      }

      let totalReturnQty = 0;
      let totalReturnValueVnd = 0;
      const preparedItems: Array<{
        id: string;
        grnItemId: string | null;
        skuId: string;
        skuCode: string;
        batchCode: string | null;
        returnQty: number;
        unitCostVnd: number;
        lineValueVnd: number;
        defectReasonCode: string;
        note: string | null;
        evidencePhotoUrls: string[];
      }> = [];

      for (const raw of input.items) {
        const sku = await this.resolveSku(tx, raw.skuId, raw.skuCode);
        const returnQty = Math.trunc(raw.qty);
        if (!Number.isInteger(returnQty) || returnQty <= 0) {
          throw new ApiDomainException(
            HttpStatus.BAD_REQUEST,
            ErrorCode.VALIDATION_ERROR,
            `Số lượng xuất trả RTV cho SKU ${sku.skuCode} phải > 0.`,
          );
        }

        // Check damaged_qty at warehouse
        const stockRes = await tx.query<{ damaged_qty: number | string }>(
          'SELECT damaged_qty FROM stock_levels WHERE sku_id = $1 AND warehouse_id = $2 LIMIT 1',
          [sku.skuId, wh.id],
        );
        const damagedQty = Number(stockRes.rows[0]?.damaged_qty ?? 0);
        if (damagedQty < returnQty) {
          throw new ApiDomainException(
            HttpStatus.CONFLICT,
            ErrorCode.INSUFFICIENT_STOCK,
            `Tồn kho hàng lỗi (damaged_qty=${damagedQty}) tại kho ${wh.code} không đủ để lập RTV trả ${returnQty} sản phẩm SKU ${sku.skuCode}.`,
          );
        }

        // Resolve unitCostVnd: explicit > PO item > catalog > valuation
        let unitCostVnd =
          raw.unitCostVnd !== undefined ? Math.max(0, Math.round(raw.unitCostVnd)) : -1;
        if (unitCostVnd < 0 && resolvedPoId) {
          const poItemRes = await tx.query<{ unit_cost_vnd: number | string }>(
            'SELECT unit_cost_vnd FROM purchase_order_items WHERE po_id = $1 AND sku_id = $2 LIMIT 1',
            [resolvedPoId, sku.skuId],
          );
          if (poItemRes.rows.length > 0) {
            unitCostVnd = Math.max(0, Number(poItemRes.rows[0].unit_cost_vnd));
          }
        }
        if (unitCostVnd < 0) {
          const valRes = await tx.query<{ weighted_avg_cost_vnd: number | string }>(
            'SELECT weighted_avg_cost_vnd FROM sku_valuations WHERE sku_id = $1 AND warehouse_id = $2 LIMIT 1',
            [sku.skuId, wh.id],
          );
          unitCostVnd = Math.max(0, Number(valRes.rows[0]?.weighted_avg_cost_vnd ?? 0));
        }

        const lineValueVnd = returnQty * unitCostVnd;
        totalReturnQty += returnQty;
        totalReturnValueVnd += lineValueVnd;

        preparedItems.push({
          id: crypto.randomUUID(),
          grnItemId: raw.grnItemId?.trim() || null,
          skuId: sku.skuId,
          skuCode: sku.skuCode,
          batchCode: raw.batchCode?.trim() || null,
          returnQty,
          unitCostVnd,
          lineValueVnd,
          defectReasonCode: raw.defectReasonCode?.trim() || input.reasonCode?.trim() || 'GRN_DEFECT',
          note: raw.note?.trim() || null,
          evidencePhotoUrls: Array.isArray(raw.evidencePhotoUrls) ? raw.evidencePhotoUrls : [],
        });
      }

      const rtvId = crypto.randomUUID();
      const rtvNumber = generateDocCode('RTV');
      await tx.query(
        `INSERT INTO return_to_vendor_orders (
          id, rtv_number, supplier_id, po_id, grn_id, warehouse_id, status,
          reason_code, notes, total_return_qty, total_return_value_vnd,
          created_by, created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6, 'DRAFT',
          $7, $8, $9::int, $10::bigint,
          $11, NOW(), NOW()
        )`,
        [
          rtvId,
          rtvNumber,
          supplierId,
          resolvedPoId,
          resolvedGrnId,
          wh.id,
          input.reasonCode?.trim() || 'GRN_DEFECT',
          input.reason.trim(),
          totalReturnQty,
          totalReturnValueVnd,
          opts?.actorId ?? null,
        ],
      );

      for (const item of preparedItems) {
        await tx.query(
          `INSERT INTO rtv_items (
            id, rtv_id, grn_item_id, sku_id, sku_code, batch_code,
            return_qty, unit_cost_vnd, line_value_vnd, defect_reason_code,
            note, evidence_photo_urls_jsonb, source_rma_id
          ) VALUES (
            $1, $2, $3, $4, $5, $6,
            $7::int, $8::bigint, $9::bigint, $10,
            $11, $12::jsonb, $13
          )`,
          [
            item.id,
            rtvId,
            item.grnItemId,
            item.skuId,
            item.skuCode,
            item.batchCode,
            item.returnQty,
            item.unitCostVnd,
            item.lineValueVnd,
            item.defectReasonCode,
            item.note,
            JSON.stringify(item.evidencePhotoUrls),
            input.sourceRmaId?.trim() || null,
          ],
        );
      }

      const reloaded = await this.fetchRtvRow(rtvId, tx);
      return this.hydrateRtv(reloaded!, tx);
    });
  }

  async approveRtv(
    idOrNumber: string,
    opts?: { actorId?: string | null },
  ): Promise<ReturnToVendorDto> {
    return this.db.transaction(async (tx) => {
      const rtv = await this.fetchRtvRow(idOrNumber, tx, true);
      if (!rtv) {
        throw new ApiDomainException(HttpStatus.NOT_FOUND, ErrorCode.NOT_FOUND, `Không tìm thấy RTV "${idOrNumber}".`);
      }
      if (rtv.status === RtvStatus.APPROVED) {
        return this.hydrateRtv(rtv, tx);
      }
      if (rtv.status !== RtvStatus.DRAFT) {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `Chỉ có thể duyệt RTV ở trạng thái DRAFT (hiện tại: ${rtv.status}).`,
        );
      }

      await tx.query(
        `UPDATE return_to_vendor_orders
         SET status = 'APPROVED', approved_by = $1, approved_at = NOW(), updated_at = NOW()
         WHERE id = $2`,
        [opts?.actorId ?? null, rtv.id],
      );
      const reloaded = await this.fetchRtvRow(rtv.id, tx);
      return this.hydrateRtv(reloaded!, tx);
    });
  }

  /**
   * Ships RTV: deducts `stock_levels.damaged_qty` (strict `sku_id ASC` lock + Zero Negative Stock),
   * writes `OUTBOUND_RTV` balanced ledger row, auto-issues `supplier_debit_notes` (`APPLIED_TO_AP`),
   * and offsets `supplier_payables.debit_offset_vnd` & `balance_due_vnd = GREATEST(0, total - debit_offset - paid)`!
   */
  async shipRtv(
    idOrNumber: string,
    input?: { carrierName?: string; trackingCode?: string; payableId?: string; note?: string },
    opts?: { actorId?: string | null; actorEmail?: string | null },
  ): Promise<{
    rtv: ReturnToVendorDto;
    debitNote: SupplierDebitNoteDto;
    updatedPayable: PayableSummaryDto | null;
  }> {
    return this.db.transaction(async (tx) => {
      const rtv = await this.fetchRtvRow(idOrNumber, tx, true);
      if (!rtv) {
        throw new ApiDomainException(HttpStatus.NOT_FOUND, ErrorCode.NOT_FOUND, `Không tìm thấy RTV "${idOrNumber}".`);
      }
      if (rtv.status !== RtvStatus.DRAFT && rtv.status !== RtvStatus.APPROVED) {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `Chỉ có thể xuất kho RTV ở trạng thái DRAFT hoặc APPROVED (hiện tại: ${rtv.status}).`,
        );
      }

      const itemsRes = await tx.query<{
        id: string;
        sku_id: string;
        sku_code: string;
        batch_code: string | null;
        return_qty: number | string;
        unit_cost_vnd: number | string;
        line_value_vnd: number | string;
        defect_reason_code: string | null;
      }>('SELECT * FROM rtv_items WHERE rtv_id = $1 ORDER BY sku_id ASC', [rtv.id]);

      for (const item of itemsRes.rows) {
        const returnQty = Number(item.return_qty);
        const unitCostVnd = Number(item.unit_cost_vnd);
        const lineValueVnd = Number(item.line_value_vnd);

        // Lock stock_levels in sku_id ASC order and deduct damaged_qty atomically
        const stockLock = await tx.query<{
          available_qty: number | string;
          damaged_qty: number | string;
        }>(
          `SELECT available_qty, damaged_qty
           FROM stock_levels
           WHERE sku_id = $1 AND warehouse_id = $2
           FOR UPDATE`,
          [item.sku_id, rtv.warehouse_id],
        );
        const stock = stockLock.rows[0];
        if (!stock || Number(stock.damaged_qty) < returnQty) {
          throw new ApiDomainException(
            HttpStatus.CONFLICT,
            ErrorCode.INSUFFICIENT_STOCK,
            `Tồn kho hàng lỗi (damaged_qty=${stock ? Number(stock.damaged_qty) : 0}) không đủ để xuất trả ${returnQty} sản phẩm SKU ${item.sku_code}.`,
          );
        }

        const updatedStock = await tx.query<{ available_qty: number; damaged_qty: number }>(
          `UPDATE stock_levels
           SET damaged_qty = damaged_qty - $1::int,
               version = version + 1,
               updated_at = NOW()
           WHERE sku_id = $2 AND warehouse_id = $3 AND damaged_qty >= $1::int
           RETURNING available_qty, damaged_qty`,
          [returnQty, item.sku_id, rtv.warehouse_id],
        );
        if (updatedStock.rows.length === 0) {
          throw new ApiDomainException(
            HttpStatus.CONFLICT,
            ErrorCode.INSUFFICIENT_STOCK,
            `Không thể trừ damaged_qty cho SKU ${item.sku_code}.`,
          );
        }

        const valRes = await tx.query<{ weighted_avg_cost_vnd: number | string }>(
          'SELECT weighted_avg_cost_vnd FROM sku_valuations WHERE sku_id = $1 AND warehouse_id = $2 LIMIT 1',
          [item.sku_id, rtv.warehouse_id],
        );
        const currentWac = Math.max(0, Number(valRes.rows[0]?.weighted_avg_cost_vnd ?? unitCostVnd));
        const availAfter = Number(updatedStock.rows[0].available_qty);

        // Append-only OUTBOUND_RTV ledger row (delta_available=0, delta_damaged=-returnQty -> balanced sellable Stock Card!)
        await tx.query(
          `INSERT INTO inventory_ledger (
            id, sku_id, warehouse_id,
            delta_available, delta_reserved, delta_committed, delta_damaged, delta_in_transit,
            balance_available_after, before_qty, after_qty,
            unit_cost_vnd, total_value_vnd, wac_after_vnd, batch_code,
            reason, reason_code, reference_type, reference_id,
            actor_id, actor_email, note, created_at
          ) VALUES (
            $1, $2, $3,
            0, 0, 0, $4::int, 0,
            $5::int, $5::int, $5::int,
            $6::bigint, $7::bigint, $8::bigint, $9,
            $10, $11, 'RTV', $12,
            $13, $14, $15, NOW()
          )`,
          [
            crypto.randomUUID(),
            item.sku_id,
            rtv.warehouse_id,
            -returnQty,
            availAfter,
            unitCostVnd,
            -lineValueVnd,
            currentWac,
            item.batch_code ?? rtv.rtv_number,
            InventoryLedgerReason.OUTBOUND_RTV,
            item.defect_reason_code ?? rtv.reason_code,
            rtv.rtv_number,
            opts?.actorId ?? null,
            opts?.actorEmail ?? null,
            `Xuất trả hàng lỗi NCC ${rtv.rtv_number} (-${returnQty} damaged_qty, giá trị ${lineValueVnd.toLocaleString('vi-VN')}₫)`,
          ],
        );
      }

      await tx.query(
        `UPDATE return_to_vendor_orders
         SET status = 'SHIPPED',
             carrier_name = COALESCE($1, carrier_name),
             tracking_code = COALESCE($2, tracking_code),
             shipped_by = $3,
             shipped_at = NOW(),
             updated_at = NOW()
         WHERE id = $4`,
        [input?.carrierName?.trim() || null, input?.trackingCode?.trim() || null, opts?.actorId ?? null, rtv.id],
      );

      // Locate target payable to offset with Debit Note
      let targetPayable: PayableDbRow | null = null;

      if (input?.payableId && UUID_REGEX.test(input.payableId.trim())) {
        const res = await tx.query<PayableDbRow>(
          'SELECT * FROM supplier_payables WHERE id = $1 AND supplier_id = $2 LIMIT 1 FOR UPDATE',
          [input.payableId.trim(), rtv.supplier_id],
        );
        targetPayable = res.rows[0] ?? null;
      } else if (rtv.grn_id) {
        const res = await tx.query<PayableDbRow>(
          'SELECT * FROM supplier_payables WHERE grn_id = $1 LIMIT 1 FOR UPDATE',
          [rtv.grn_id],
        );
        targetPayable = res.rows[0] ?? null;
      } else if (rtv.po_id) {
        const res = await tx.query<PayableDbRow>(
          `SELECT * FROM supplier_payables
           WHERE po_id = $1 AND status <> 'PAID'
           ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
          [rtv.po_id],
        );
        targetPayable = res.rows[0] ?? null;
      } else {
        const res = await tx.query<PayableDbRow>(
          `SELECT * FROM supplier_payables
           WHERE supplier_id = $1 AND status <> 'PAID'
           ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
          [rtv.supplier_id],
        );
        targetPayable = res.rows[0] ?? null;
      }

      const returnAmountVnd = Math.max(0, Number(rtv.total_return_value_vnd));
      const debitNoteId = crypto.randomUUID();
      const debitNoteNumber = generateDocCode('DN');
      const dnStatus: SupplierDebitNoteStatusValue = targetPayable
        ? SupplierDebitNoteStatus.APPLIED_TO_AP
        : SupplierDebitNoteStatus.ISSUED;

      await tx.query(
        `INSERT INTO supplier_debit_notes (
          id, debit_note_number, supplier_id, rtv_id, payable_id, po_id,
          amount_vnd, status, reason, issued_by, applied_at, created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6,
          $7::bigint, $8, $9, $10, $11, NOW(), NOW()
        )`,
        [
          debitNoteId,
          debitNoteNumber,
          rtv.supplier_id,
          rtv.id,
          targetPayable?.id ?? null,
          rtv.po_id,
          returnAmountVnd,
          dnStatus,
          `Cấn trừ công nợ từ phiếu xuất trả hàng lỗi ${rtv.rtv_number}: ${rtv.notes ?? rtv.reason_code}`,
          opts?.actorId ?? null,
          targetPayable ? new Date().toISOString() : null,
        ],
      );

      let updatedPayable: PayableSummaryDto | null = null;
      if (targetPayable) {
        const totalAmt = Number(targetPayable.amount_payable_vnd);
        const depositDeducted = Number(
          (targetPayable as unknown as { deposit_deducted_vnd?: number | string }).deposit_deducted_vnd ?? 0,
        );
        const newDebitOffset = Number(targetPayable.debit_offset_vnd ?? 0) + returnAmountVnd;
        const paidAmt = Number(targetPayable.paid_amount_vnd ?? 0);
        const newBalanceDue = Math.max(0, totalAmt - depositDeducted - newDebitOffset - paidAmt);
        const nextPayableStatus =
          newBalanceDue === 0 ? SupplierPayableStatus.PAID : targetPayable.status;

        const upPay = await tx.query<PayableDbRow>(
          `UPDATE supplier_payables
           SET debit_offset_vnd = $1::bigint,
               balance_due_vnd = $2::bigint,
               status = $3,
               paid_at = CASE WHEN $2::bigint = 0 AND paid_at IS NULL THEN NOW() ELSE paid_at END,
               updated_at = NOW()
           WHERE id = $4
           RETURNING *`,
          [newDebitOffset, newBalanceDue, nextPayableStatus, targetPayable.id],
        );
        const p = upPay.rows[0];
        updatedPayable = {
          id: p.id,
          supplierId: p.supplier_id,
          poId: p.po_id,
          grnId: p.grn_id,
          invoiceId: p.invoice_id ?? null,
          amountPayableVnd: Number(p.amount_payable_vnd),
          debitOffsetVnd: Number(p.debit_offset_vnd),
          paidAmountVnd: Number(p.paid_amount_vnd),
          balanceDueVnd: Number(p.balance_due_vnd),
          status: p.status,
          dueDate: p.due_date,
          bankReference: p.bank_reference ?? null,
          paidAt: p.paid_at ? toIso(p.paid_at) : null,
          paidBy: p.paid_by ?? null,
        };
      }

      const reloadedRtv = await this.fetchRtvRow(rtv.id, tx);
      const hydratedRtv = await this.hydrateRtv(reloadedRtv!, tx);
      const dnRow = await this.fetchDebitNoteById(debitNoteId, tx);

      return {
        rtv: hydratedRtv,
        debitNote: this.mapDebitNoteRow(dnRow!),
        updatedPayable,
      };
    });
  }

  async acknowledgePartnerRtv(
    supplierId: string,
    idOrNumber: string,
    input?: { note?: string },
    opts?: { actorId?: string | null },
  ): Promise<ReturnToVendorDto> {
    return this.db.transaction(async (tx) => {
      const rtv = await this.fetchRtvRow(idOrNumber, tx, true);
      if (!rtv) {
        throw new ApiDomainException(HttpStatus.NOT_FOUND, ErrorCode.NOT_FOUND, `Không tìm thấy RTV "${idOrNumber}".`);
      }
      if (rtv.supplier_id !== supplierId) {
        throw new ApiDomainException(
          HttpStatus.FORBIDDEN,
          ErrorCode.FORBIDDEN,
          'Bạn không có quyền xác nhận phiếu RTV thuộc nhà cung cấp khác.',
        );
      }
      if (rtv.status === RtvStatus.SUPPLIER_ACKNOWLEDGED) {
        return this.hydrateRtv(rtv, tx);
      }
      if (rtv.status !== RtvStatus.SHIPPED) {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `Chỉ có thể xác nhận nhận lại hàng khi RTV ở trạng thái SHIPPED (hiện tại: ${rtv.status}).`,
        );
      }

      await tx.query(
        `UPDATE return_to_vendor_orders
         SET status = 'SUPPLIER_ACKNOWLEDGED',
             acknowledged_by = $1,
             acknowledged_at = NOW(),
             supplier_ack_note = $2,
             updated_at = NOW()
         WHERE id = $3`,
        [opts?.actorId ?? supplierId, input?.note?.trim() || null, rtv.id],
      );
      await tx.query(
        `UPDATE supplier_debit_notes
         SET acknowledged_at = NOW(), updated_at = NOW()
         WHERE rtv_id = $1`,
        [rtv.id],
      );

      const reloaded = await this.fetchRtvRow(rtv.id, tx);
      return this.hydrateRtv(reloaded!, tx);
    });
  }

  async listDebitNotes(filters?: {
    supplierId?: string;
    status?: string;
  }): Promise<SupplierDebitNoteDto[]> {
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (filters?.supplierId && UUID_REGEX.test(filters.supplierId.trim())) {
      params.push(filters.supplierId.trim());
      conditions.push(`dn.supplier_id = $${params.length}`);
    }
    if (filters?.status && filters.status.trim()) {
      params.push(filters.status.trim().toUpperCase());
      conditions.push(`dn.status = $${params.length}`);
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const res = await this.db.query<DebitNoteJoinedRow>(
      `SELECT dn.*, s.name AS supplier_name
       FROM supplier_debit_notes dn
       INNER JOIN suppliers s ON s.id = dn.supplier_id
       ${whereClause}
       ORDER BY dn.created_at DESC
       LIMIT 200`,
      params,
    );
    return res.rows.map((r) => this.mapDebitNoteRow(r));
  }

  // ============================================================================
  // 3. AP Multi-Installment Payments (`supplier_payment_installments`)
  // ============================================================================

  async listPayableInstallments(
    payableId: string,
    partnerSupplierId?: string,
  ): Promise<SupplierPaymentInstallmentDto[]> {
    const pRes = await this.db.query<{ id: string; supplier_id: string }>(
      'SELECT id, supplier_id FROM supplier_payables WHERE id = $1 LIMIT 1',
      [payableId.trim()],
    );
    if (pRes.rows.length === 0) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy phiếu công nợ "${payableId}".`,
      );
    }
    if (partnerSupplierId && pRes.rows[0].supplier_id !== partnerSupplierId) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        'Bạn không có quyền xem lịch sử thanh toán công nợ của nhà cung cấp khác.',
      );
    }

    const res = await this.db.query<{
      id: string;
      payable_id: string;
      supplier_id: string;
      installment_no: number | string;
      payment_type?: SupplierPaymentTypeValue;
      amount_vnd: number | string;
      payment_method: 'BANK_TRANSFER' | 'CASH' | 'OFFSET_DEBIT_NOTE';
      bank_reference: string;
      payment_advice_url: string | null;
      paid_at: Date | string;
      paid_by: string | null;
      note: string | null;
      created_at: Date | string;
    }>(
      `SELECT * FROM supplier_payment_installments
       WHERE payable_id = $1
       ORDER BY installment_no ASC`,
      [pRes.rows[0].id],
    );

    return res.rows.map((row) => ({
      id: row.id,
      payableId: row.payable_id,
      supplierId: row.supplier_id,
      installmentNo: Number(row.installment_no),
      paymentType: row.payment_type ?? SupplierPaymentType.INSTALLMENT,
      amountVnd: Number(row.amount_vnd),
      paymentMethod: row.payment_method,
      bankReference: row.bank_reference,
      paymentAdviceUrl: row.payment_advice_url ?? null,
      paidAt: toIso(row.paid_at),
      paidBy: row.paid_by ?? null,
      note: row.note ?? null,
      createdAt: toIso(row.created_at),
    }));
  }

  async recordPayableInstallment(
    payableId: string,
    input: RecordInstallmentInput,
  ): Promise<{
    installment: SupplierPaymentInstallmentDto;
    payable: PayableSummaryDto;
  }> {
    if (!UUID_REGEX.test(payableId.trim())) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy phiếu công nợ "${payableId}".`,
      );
    }

    const amountVnd = Math.round(input.amountVnd);
    if (!Number.isFinite(amountVnd) || amountVnd <= 0) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Số tiền thanh toán đợt (amountVnd) phải > 0.',
      );
    }

    const paidAtIso = input.paidAt?.trim() ? new Date(input.paidAt.trim()).toISOString() : new Date().toISOString();

    const outcome = await this.db.transaction(async (tx) => {
      const pRes = await tx.query<{
        id: string;
        supplier_id: string;
        po_id: string;
        grn_id: string;
        invoice_id: string | null;
        amount_payable_vnd: number | string;
        deposit_deducted_vnd: number | string | null;
        debit_offset_vnd: number | string;
        paid_amount_vnd: number | string;
        balance_due_vnd: number | string;
        status: string;
        due_date: string;
        bank_reference: string | null;
        paid_at: Date | string | null;
        paid_by: string | null;
      }>('SELECT * FROM supplier_payables WHERE id = $1 LIMIT 1 FOR UPDATE', [payableId.trim()]);

      if (pRes.rows.length === 0) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy phiếu công nợ "${payableId}".`,
        );
      }

      const payable = pRes.rows[0];
      const totalAmt = Number(payable.amount_payable_vnd);
      const depositDeducted = Number(payable.deposit_deducted_vnd ?? 0);
      const debitOffset = Number(payable.debit_offset_vnd ?? 0);
      const paidBefore = Number(payable.paid_amount_vnd ?? 0);
      const balanceBefore = Math.max(0, totalAmt - depositDeducted - debitOffset - paidBefore);

      if (payable.status === SupplierPayableStatus.PAID || balanceBefore <= 0) {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `Phiếu công nợ "${payable.id}" đã được tất toán đủ (PAID).`,
        );
      }

      if (amountVnd > balanceBefore) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          `Số tiền thanh toán (${amountVnd.toLocaleString('vi-VN')}₫) vượt quá dư nợ còn lại (${balanceBefore.toLocaleString('vi-VN')}₫).`,
        );
      }

      const maxNoRes = await tx.query<{ max_no: number | string }>(
        'SELECT COALESCE(MAX(installment_no), 0)::int AS max_no FROM supplier_payment_installments WHERE payable_id = $1',
        [payable.id],
      );
      const nextNo = Number(maxNoRes.rows[0]?.max_no ?? 0) + 1;
      const instId = crypto.randomUUID();
      const method = input.paymentMethod ?? 'BANK_TRANSFER';
      const newPaidAmount = paidBefore + amountVnd;
      const newBalanceDue = Math.max(0, totalAmt - depositDeducted - debitOffset - newPaidAmount);
      const paymentType: SupplierPaymentTypeValue =
        input.paymentType ??
        (newBalanceDue === 0
          ? SupplierPaymentType.FINAL_SETTLEMENT
          : SupplierPaymentType.INSTALLMENT);

      const instRes = await tx.query<{
        id: string;
        payable_id: string;
        supplier_id: string;
        installment_no: number | string;
        payment_type: SupplierPaymentTypeValue;
        amount_vnd: number | string;
        payment_method: 'BANK_TRANSFER' | 'CASH' | 'OFFSET_DEBIT_NOTE';
        bank_reference: string;
        payment_advice_url: string | null;
        paid_at: Date | string;
        paid_by: string | null;
        note: string | null;
        created_at: Date | string;
      }>(
        `INSERT INTO supplier_payment_installments (
          id, payable_id, supplier_id, installment_no, payment_type, amount_vnd,
          payment_method, bank_reference, payment_advice_url, paid_at, paid_by, note, created_at
        ) VALUES (
          $1, $2, $3, $4::int, $5, $6::bigint,
          $7, $8, $9, $10, $11, $12, NOW()
        )
        RETURNING *`,
        [
          instId,
          payable.id,
          payable.supplier_id,
          nextNo,
          paymentType,
          amountVnd,
          method,
          input.bankReference.trim(),
          input.paymentAdviceUrl?.trim() || null,
          paidAtIso,
          input.actorId ?? null,
          input.note?.trim() || null,
        ],
      );

      const nextStatus =
        newBalanceDue === 0
          ? SupplierPayableStatus.PAID
          : SupplierPayableStatus.PARTIALLY_PAID;

      const updatedPay = await tx.query<typeof payable>(
        `UPDATE supplier_payables
         SET paid_amount_vnd = $1::bigint,
             balance_due_vnd = $2::bigint,
             status = $3,
             bank_reference = $4,
             paid_at = CASE WHEN $2::bigint = 0 THEN $5::timestamptz ELSE paid_at END,
             paid_by = COALESCE($6, paid_by),
             settlement_note = COALESCE($7, settlement_note),
             updated_at = NOW()
         WHERE id = $8
         RETURNING *`,
        [
          newPaidAmount,
          newBalanceDue,
          nextStatus,
          input.bankReference.trim(),
          paidAtIso,
          input.actorId ?? null,
          input.note?.trim() || null,
          payable.id,
        ],
      );

      const p = updatedPay.rows[0];
      const inst = instRes.rows[0];

      return {
        installment: {
          id: inst.id,
          payableId: inst.payable_id,
          supplierId: inst.supplier_id,
          installmentNo: Number(inst.installment_no),
          paymentType: inst.payment_type ?? paymentType,
          amountVnd: Number(inst.amount_vnd),
          paymentMethod: inst.payment_method,
          bankReference: inst.bank_reference,
          paymentAdviceUrl: inst.payment_advice_url ?? null,
          paidAt: toIso(inst.paid_at),
          paidBy: inst.paid_by ?? null,
          note: inst.note ?? null,
          createdAt: toIso(inst.created_at),
        },
        payable: {
          id: p.id,
          supplierId: p.supplier_id,
          poId: p.po_id,
          grnId: p.grn_id,
          invoiceId: p.invoice_id ?? null,
          amountPayableVnd: Number(p.amount_payable_vnd),
          depositDeductedVnd: Number(p.deposit_deducted_vnd ?? 0),
          debitOffsetVnd: Number(p.debit_offset_vnd),
          paidAmountVnd: Number(p.paid_amount_vnd),
          balanceDueVnd: Number(p.balance_due_vnd),
          status: p.status,
          dueDate: p.due_date,
          bankReference: p.bank_reference ?? null,
          paidAt: p.paid_at ? toIso(p.paid_at) : null,
          paidBy: p.paid_by ?? null,
        },
      };
    });

    try {
      await this.getSupplierSlaScorecard(outcome.payable.supplierId);
    } catch {
      // Non-fatal SLA refresh
    }

    return outcome;
  }

  // ============================================================================
  // 4. Monthly Supplier Statements (`supplier_statements`)
  // ============================================================================

  async listStatements(filters?: {
    supplierId?: string;
    periodMonth?: string;
    status?: string;
  }): Promise<SupplierStatementDto[]> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filters?.supplierId && UUID_REGEX.test(filters.supplierId.trim())) {
      params.push(filters.supplierId.trim());
      conditions.push(`st.supplier_id = $${params.length}`);
    }
    if (filters?.periodMonth && filters.periodMonth.trim()) {
      params.push(filters.periodMonth.trim());
      conditions.push(`st.period_ym = $${params.length}`);
    }
    if (filters?.status && filters.status.trim()) {
      params.push(filters.status.trim().toUpperCase());
      conditions.push(`st.status = $${params.length}`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const res = await this.db.query<StatementJoinedRow>(
      `SELECT st.*, s.name AS supplier_name
       FROM supplier_statements st
       INNER JOIN suppliers s ON s.id = st.supplier_id
       ${whereClause}
       ORDER BY st.period_ym DESC, st.created_at DESC
       LIMIT 150`,
      params,
    );

    return res.rows.map((r) => this.mapStatementRow(r));
  }

  async getStatementById(idOrNumber: string, partnerSupplierId?: string): Promise<SupplierStatementDto> {
    const row = await this.fetchStatementRow(idOrNumber);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy biên bản đối chiếu công nợ "${idOrNumber}".`,
      );
    }
    if (partnerSupplierId && row.supplier_id !== partnerSupplierId) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        'Bạn không có quyền truy cập biên bản công nợ thuộc nhà cung cấp khác.',
      );
    }
    return this.mapStatementRow(row);
  }

  async generateMonthlyStatement(
    input: { supplierId: string; periodMonth: string; note?: string },
    opts?: { actorId?: string | null },
  ): Promise<SupplierStatementDto> {
    const periodYm = input.periodMonth.trim();
    if (!/^\d{4}-\d{2}$/.test(periodYm)) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Kỳ đối chiếu (periodMonth / periodYm) phải đúng định dạng YYYY-MM.',
      );
    }

    return this.db.transaction(async (tx) => {
      const supRes = await tx.query<{ id: string; name: string }>(
        UUID_REGEX.test(input.supplierId.trim())
          ? 'SELECT id, name FROM suppliers WHERE id = $1 LIMIT 1'
          : 'SELECT id, name FROM suppliers WHERE UPPER(code) = UPPER($1) LIMIT 1',
        [input.supplierId.trim()],
      );
      if (supRes.rows.length === 0) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy nhà cung cấp "${input.supplierId}".`,
        );
      }
      const supplierId = supRes.rows[0].id;

      const [yearStr, monthStr] = periodYm.split('-');
      const year = Number(yearStr);
      const month = Number(monthStr);
      const startIso = new Date(Date.UTC(year, month - 1, 1)).toISOString();
      const endIso = new Date(Date.UTC(year, month, 1)).toISOString();

      // Opening balance: payables created BEFORE period start
      const openRes = await tx.query<{ opening: number | string }>(
        `SELECT COALESCE(SUM(balance_due_vnd), 0)::bigint AS opening
         FROM supplier_payables
         WHERE supplier_id = $1 AND created_at < $2::timestamptz`,
        [supplierId, startIso],
      );
      const openingBalanceVnd = Number(openRes.rows[0]?.opening ?? 0);

      // Period payables
      const periodPayablesRes = await tx.query<{
        id: string;
        amount_payable_vnd: number | string;
        debit_offset_vnd: number | string;
        paid_amount_vnd: number | string;
        balance_due_vnd: number | string;
      }>(
        `SELECT id, amount_payable_vnd, debit_offset_vnd, paid_amount_vnd, balance_due_vnd
         FROM supplier_payables
         WHERE supplier_id = $1
           AND created_at >= $2::timestamptz
           AND created_at < $3::timestamptz`,
        [supplierId, startIso, endIso],
      );

      const payableIds = periodPayablesRes.rows.map((p) => p.id);
      const totalInvoicedVnd = periodPayablesRes.rows.reduce(
        (sum, p) => sum + Number(p.amount_payable_vnd),
        0,
      );

      // Period debit notes
      const dnRes = await tx.query<{ total_dn: number | string }>(
        `SELECT COALESCE(SUM(amount_vnd), 0)::bigint AS total_dn
         FROM supplier_debit_notes
         WHERE supplier_id = $1
           AND status IN ('ISSUED', 'APPLIED_TO_AP')
           AND created_at >= $2::timestamptz
           AND created_at < $3::timestamptz`,
        [supplierId, startIso, endIso],
      );
      const totalDebitNotesVnd = Number(dnRes.rows[0]?.total_dn ?? 0);

      // Period payments from installments + legacy direct mark-paid
      const instPaidRes = await tx.query<{ total_paid: number | string }>(
        `SELECT COALESCE(SUM(amount_vnd), 0)::bigint AS total_paid
         FROM supplier_payment_installments
         WHERE supplier_id = $1
           AND paid_at >= $2::timestamptz
           AND paid_at < $3::timestamptz`,
        [supplierId, startIso, endIso],
      );
      const legacyPaidRes = await tx.query<{ total_paid: number | string }>(
        `SELECT COALESCE(SUM(sp.paid_amount_vnd), 0)::bigint AS total_paid
         FROM supplier_payables sp
         WHERE sp.supplier_id = $1
           AND sp.status = 'PAID'
           AND sp.paid_at >= $2::timestamptz
           AND sp.paid_at < $3::timestamptz
           AND NOT EXISTS (
             SELECT 1 FROM supplier_payment_installments spi WHERE spi.payable_id = sp.id
           )`,
        [supplierId, startIso, endIso],
      );
      const totalPaidVnd =
        Number(instPaidRes.rows[0]?.total_paid ?? 0) +
        Number(legacyPaidRes.rows[0]?.total_paid ?? 0);

      const closingBalanceVnd = Math.max(
        0,
        openingBalanceVnd + totalInvoicedVnd - totalDebitNotesVnd - totalPaidVnd,
      );

      const statementId = crypto.randomUUID();
      const statementNumber = generateDocCode('STMT');
      const summaryJson = JSON.stringify({
        payableIds,
        payableCount: payableIds.length,
        generatedNote: input.note?.trim() || null,
      });

      const upserted = await tx.query<{ id: string }>(
        `INSERT INTO supplier_statements (
          id, statement_number, supplier_id, period_ym, status,
          opening_balance_vnd, total_invoiced_vnd, total_debit_notes_vnd,
          total_paid_vnd, closing_balance_vnd, summary_jsonb,
          generated_by, created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, 'ISSUED',
          $5::bigint, $6::bigint, $7::bigint,
          $8::bigint, $9::bigint, $10::jsonb,
          $11, NOW(), NOW()
        )
        ON CONFLICT (supplier_id, period_ym) DO UPDATE SET
          opening_balance_vnd = EXCLUDED.opening_balance_vnd,
          total_invoiced_vnd = EXCLUDED.total_invoiced_vnd,
          total_debit_notes_vnd = EXCLUDED.total_debit_notes_vnd,
          total_paid_vnd = EXCLUDED.total_paid_vnd,
          closing_balance_vnd = EXCLUDED.closing_balance_vnd,
          summary_jsonb = EXCLUDED.summary_jsonb,
          status = CASE
            WHEN supplier_statements.status = 'SUPPLIER_CONFIRMED' THEN 'SUPPLIER_CONFIRMED'
            ELSE 'ISSUED'
          END,
          updated_at = NOW()
        RETURNING id`,
        [
          statementId,
          statementNumber,
          supplierId,
          periodYm,
          openingBalanceVnd,
          totalInvoicedVnd,
          totalDebitNotesVnd,
          totalPaidVnd,
          closingBalanceVnd,
          summaryJson,
          opts?.actorId ?? null,
        ],
      );

      const reloaded = await this.fetchStatementRow(upserted.rows[0].id, tx);
      return this.mapStatementRow(reloaded!);
    });
  }

  async confirmPartnerStatement(
    supplierId: string,
    idOrNumber: string,
    input?: { note?: string },
    opts?: { actorId?: string | null },
  ): Promise<SupplierStatementDto> {
    return this.db.transaction(async (tx) => {
      const st = await this.fetchStatementRow(idOrNumber, tx, true);
      if (!st) {
        throw new ApiDomainException(HttpStatus.NOT_FOUND, ErrorCode.NOT_FOUND, `Không tìm thấy biên bản công nợ "${idOrNumber}".`);
      }
      if (st.supplier_id !== supplierId) {
        throw new ApiDomainException(
          HttpStatus.FORBIDDEN,
          ErrorCode.FORBIDDEN,
          'Bạn không có quyền xác nhận biên bản công nợ của nhà cung cấp khác.',
        );
      }

      await tx.query(
        `UPDATE supplier_statements
         SET status = 'SUPPLIER_CONFIRMED',
             supplier_note = COALESCE($1, supplier_note),
             confirmed_by = $2,
             confirmed_at = NOW(),
             updated_at = NOW()
         WHERE id = $3`,
        [input?.note?.trim() || null, opts?.actorId ?? supplierId, st.id],
      );

      const reloaded = await this.fetchStatementRow(st.id, tx);
      return this.mapStatementRow(reloaded!);
    });
  }

  async disputePartnerStatement(
    supplierId: string,
    idOrNumber: string,
    input: { reason: string; note?: string },
    opts?: { actorId?: string | null },
  ): Promise<SupplierStatementDto> {
    return this.db.transaction(async (tx) => {
      const st = await this.fetchStatementRow(idOrNumber, tx, true);
      if (!st) {
        throw new ApiDomainException(HttpStatus.NOT_FOUND, ErrorCode.NOT_FOUND, `Không tìm thấy biên bản công nợ "${idOrNumber}".`);
      }
      if (st.supplier_id !== supplierId) {
        throw new ApiDomainException(
          HttpStatus.FORBIDDEN,
          ErrorCode.FORBIDDEN,
          'Bạn không có quyền khiếu nại biên bản công nợ của nhà cung cấp khác.',
        );
      }

      await tx.query(
        `UPDATE supplier_statements
         SET status = 'DISPUTED',
             dispute_reason = $1,
             supplier_note = COALESCE($2, supplier_note),
             disputed_by = $3,
             disputed_at = NOW(),
             updated_at = NOW()
         WHERE id = $4`,
        [input.reason.trim(), input.note?.trim() || null, opts?.actorId ?? supplierId, st.id],
      );

      const reloaded = await this.fetchStatementRow(st.id, tx);
      return this.mapStatementRow(reloaded!);
    });
  }

  // ============================================================================
  // 5. Supplier SLA Scorecard (`supplier_sla_snapshots`)
  // ============================================================================

  async getSupplierSlaScorecard(
    supplierIdOrCode: string,
    opts?: { periodMonth?: string },
  ): Promise<SupplierSlaScorecardResponseDto> {
    return this.db.transaction(async (tx) => {
      const supRes = await tx.query<{
        id: string;
        code: string;
        name: string;
        lead_time_days: number;
        defect_rate_pct: number | string;
        otif_target_pct: number | string;
        sla_tier: SupplierSlaTierValue;
      }>(
        UUID_REGEX.test(supplierIdOrCode.trim())
          ? 'SELECT id, code, name, lead_time_days, defect_rate_pct, otif_target_pct, sla_tier FROM suppliers WHERE id = $1 LIMIT 1 FOR UPDATE'
          : 'SELECT id, code, name, lead_time_days, defect_rate_pct, otif_target_pct, sla_tier FROM suppliers WHERE UPPER(code) = UPPER($1) LIMIT 1 FOR UPDATE',
        [supplierIdOrCode.trim()],
      );

      if (supRes.rows.length === 0) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy nhà cung cấp "${supplierIdOrCode}".`,
        );
      }

      const sup = supRes.rows[0];
      const periodYm = opts?.periodMonth?.trim() || new Date().toISOString().slice(0, 7);

      // Evaluate POs for this supplier (excluding NHAP_AI & CANCELLED)
      const poStatsRes = await tx.query<{
        po_id: string;
        expected_delivery_date: string;
        confirmed_delivery_date: string | null;
        po_created_at: Date | string;
        ordered_qty: number | string;
        accepted_qty: number | string;
        first_grn_at: Date | string | null;
        last_grn_at: Date | string | null;
      }>(
        `SELECT po.id AS po_id,
                po.expected_delivery_date,
                po.confirmed_delivery_date,
                po.created_at AS po_created_at,
                COALESCE(poi.ordered_qty, 0)::int AS ordered_qty,
                COALESCE(poi.accepted_qty, 0)::int AS accepted_qty,
                grn.first_grn_at,
                grn.last_grn_at
         FROM purchase_orders po
         LEFT JOIN (
           SELECT po_id,
                  SUM(ordered_qty)::int AS ordered_qty,
                  SUM(received_accepted_qty)::int AS accepted_qty
           FROM purchase_order_items
           GROUP BY po_id
         ) poi ON poi.po_id = po.id
         LEFT JOIN (
           SELECT po_id,
                  MIN(created_at) AS first_grn_at,
                  MAX(created_at) AS last_grn_at
           FROM goods_receipts
           GROUP BY po_id
         ) grn ON grn.po_id = po.id
         WHERE po.supplier_id = $1
           AND po.status NOT IN ('NHAP_AI', 'CANCELLED')`,
        [sup.id],
      );

      const todayYmd = new Date().toISOString().slice(0, 10);
      let totalPosEvaluated = 0;
      let completedPos = 0;
      let onTimePos = 0;
      let inFullPos = 0;
      let otifPos = 0;
      let sumOrdered = 0;
      let sumAccepted = 0;
      let leadTimeSumDays = 0;
      let leadTimeCount = 0;

      for (const row of poStatsRes.rows) {
        const deadlineYmd = (row.confirmed_delivery_date || row.expected_delivery_date || '').slice(0, 10);
        const hasGrn = Boolean(row.first_grn_at);
        const isPastDue = Boolean(deadlineYmd && deadlineYmd < todayYmd);
        if (!hasGrn && !isPastDue) {
          continue;
        }

        totalPosEvaluated += 1;
        const ordered = Number(row.ordered_qty);
        const accepted = Number(row.accepted_qty);
        sumOrdered += ordered;
        sumAccepted += accepted;

        const inFull = ordered > 0 && accepted >= ordered;
        if (inFull) {
          inFullPos += 1;
          completedPos += 1;
        }

        let onTime = false;
        if (hasGrn && row.last_grn_at) {
          const deliveredYmd = toIso(row.last_grn_at).slice(0, 10);
          onTime = !deadlineYmd || deliveredYmd <= deadlineYmd;
          const poCreatedMs = new Date(toIso(row.po_created_at)).getTime();
          const grnMs = new Date(toIso(row.first_grn_at!)).getTime();
          const diffDays = Math.max(0.1, (grnMs - poCreatedMs) / 86_400_000);
          leadTimeSumDays += diffDays;
          leadTimeCount += 1;
        }

        if (onTime) onTimePos += 1;
        if (onTime && inFull) otifPos += 1;
      }

      // Cumulative GRN defect rate
      const grnDefRes = await tx.query<{
        total_received: number | string;
        total_accepted: number | string;
        total_rejected: number | string;
      }>(
        `SELECT COALESCE(SUM(gri.received_qty), 0)::bigint AS total_received,
                COALESCE(SUM(gri.accepted_qty), 0)::bigint AS total_accepted,
                COALESCE(SUM(gri.rejected_defect_qty), 0)::bigint AS total_rejected
         FROM goods_receipt_items gri
         INNER JOIN goods_receipts gr ON gr.id = gri.grn_id
         INNER JOIN purchase_orders po ON po.id = gr.po_id
         WHERE po.supplier_id = $1`,
        [sup.id],
      );
      const cumReceived = Number(grnDefRes.rows[0]?.total_received ?? 0);
      const cumAccepted = Number(grnDefRes.rows[0]?.total_accepted ?? 0);
      const cumRejected = Number(grnDefRes.rows[0]?.total_rejected ?? 0);

      // Post-sale RMA-linked RTV defects
      const rmaRtvRes = await tx.query<{ total_rma_rtv: number | string }>(
        `SELECT COALESCE(SUM(ri.return_qty), 0)::bigint AS total_rma_rtv
         FROM rtv_items ri
         INNER JOIN return_to_vendor_orders r ON r.id = ri.rtv_id
         WHERE r.supplier_id = $1 AND ri.source_rma_id IS NOT NULL`,
        [sup.id],
      );
      const totalRmaRtv = Number(rmaRtvRes.rows[0]?.total_rma_rtv ?? 0);

      const defectRatePct =
        cumReceived > 0
          ? Math.round((cumRejected / cumReceived) * 10_000) / 100
          : Number(sup.defect_rate_pct ?? 0);
      const postSaleRmaDefectPct =
        cumAccepted > 0 ? Math.round((totalRmaRtv / cumAccepted) * 10_000) / 100 : 0;

      const onTimeInFullPct =
        totalPosEvaluated > 0
          ? Math.round((otifPos / totalPosEvaluated) * 10_000) / 100
          : 100;
      const fillRatePct =
        sumOrdered > 0
          ? Math.min(100, Math.round((sumAccepted / sumOrdered) * 10_000) / 100)
          : 100;
      const avgLeadTimeDays =
        leadTimeCount > 0
          ? Math.round((leadTimeSumDays / leadTimeCount) * 100) / 100
          : Number(sup.lead_time_days ?? 7);
      const leadTimeVarianceDays =
        Math.round((avgLeadTimeDays - Number(sup.lead_time_days ?? 7)) * 100) / 100;

      let computedTier: SupplierSlaTierValue = SupplierSlaTier.D;
      if (onTimeInFullPct >= 95 && defectRatePct <= 2) {
        computedTier = SupplierSlaTier.A;
      } else if (onTimeInFullPct >= 85 && defectRatePct <= 5) {
        computedTier = SupplierSlaTier.B;
      } else if (onTimeInFullPct >= 70 && defectRatePct <= 10) {
        computedTier = SupplierSlaTier.C;
      }

      const snapId = crypto.randomUUID();
      const metricsJson = JSON.stringify({
        completedPos,
        cumReceived,
        cumAccepted,
        cumRejected,
        totalRmaRtv,
        otifTargetPct: Number(sup.otif_target_pct ?? 95),
      });

      const snapRes = await tx.query<SlaSnapshotRow>(
        `INSERT INTO supplier_sla_snapshots (
          id, supplier_id, period_ym,
          total_pos_evaluated, on_time_pos, in_full_pos, otif_pos,
          on_time_in_full_pct, fill_rate_pct, defect_rate_pct, post_sale_rma_defect_pct,
          avg_lead_time_days, lead_time_variance_days, computed_tier, metrics_jsonb,
          computed_at, created_at
        ) VALUES (
          $1, $2, $3,
          $4::int, $5::int, $6::int, $7::int,
          $8::numeric, $9::numeric, $10::numeric, $11::numeric,
          $12::numeric, $13::numeric, $14, $15::jsonb,
          NOW(), NOW()
        )
        ON CONFLICT (supplier_id, period_ym) DO UPDATE SET
          total_pos_evaluated = EXCLUDED.total_pos_evaluated,
          on_time_pos = EXCLUDED.on_time_pos,
          in_full_pos = EXCLUDED.in_full_pos,
          otif_pos = EXCLUDED.otif_pos,
          on_time_in_full_pct = EXCLUDED.on_time_in_full_pct,
          fill_rate_pct = EXCLUDED.fill_rate_pct,
          defect_rate_pct = EXCLUDED.defect_rate_pct,
          post_sale_rma_defect_pct = EXCLUDED.post_sale_rma_defect_pct,
          avg_lead_time_days = EXCLUDED.avg_lead_time_days,
          lead_time_variance_days = EXCLUDED.lead_time_variance_days,
          computed_tier = EXCLUDED.computed_tier,
          metrics_jsonb = EXCLUDED.metrics_jsonb,
          computed_at = NOW()
        RETURNING *`,
        [
          snapId,
          sup.id,
          periodYm,
          totalPosEvaluated,
          onTimePos,
          inFullPos,
          otifPos,
          onTimeInFullPct,
          fillRatePct,
          defectRatePct,
          postSaleRmaDefectPct,
          avgLeadTimeDays,
          leadTimeVarianceDays,
          computedTier,
          metricsJson,
        ],
      );

      // Update suppliers.sla_tier & suppliers.defect_rate_pct atomically
      await tx.query(
        `UPDATE suppliers
         SET sla_tier = $1,
             defect_rate_pct = CASE WHEN $2::bigint > 0 THEN $3::numeric ELSE defect_rate_pct END,
             updated_at = NOW()
         WHERE id = $4`,
        [computedTier, cumReceived, defectRatePct, sup.id],
      );

      const historyRes = await tx.query<SlaSnapshotRow>(
        `SELECT * FROM supplier_sla_snapshots
         WHERE supplier_id = $1
         ORDER BY period_ym DESC
         LIMIT 12`,
        [sup.id],
      );

      const currentSnapshot = this.mapSlaSnapshotRow(snapRes.rows[0], sup);
      const history = historyRes.rows.map((r) => this.mapSlaSnapshotRow(r, sup));

      return {
        supplierId: sup.id,
        supplierCode: sup.code,
        supplierName: sup.name,
        otifTargetPct: Number(sup.otif_target_pct ?? 95),
        currentTier: computedTier,
        currentSnapshot,
        history,
      };
    });
  }

  // ============================================================================
  // Private Helpers
  // ============================================================================

  private async fetchInvoiceRow(
    id: string,
    executor?: AtelierDbExecutor,
    forUpdate = false,
  ): Promise<InvoiceJoinedRow | null> {
    const runner = executor ?? this.db;
    const trimmed = id.trim();
    const isUuid = UUID_REGEX.test(trimmed);
    const lockClause = forUpdate ? 'FOR UPDATE OF inv' : '';
    const res = await runner.query<InvoiceJoinedRow>(
      `SELECT inv.*, s.name AS supplier_name, s.supplier_tax_type, po.po_number, gr.grn_number
       FROM supplier_invoices inv
       INNER JOIN suppliers s ON s.id = inv.supplier_id
       INNER JOIN purchase_orders po ON po.id = inv.po_id
       LEFT JOIN goods_receipts gr ON gr.id = inv.grn_id
       WHERE ${isUuid ? 'inv.id = $1' : 'UPPER(inv.invoice_number) = UPPER($1)'}
       LIMIT 1
       ${lockClause}`,
      [trimmed],
    );
    return res.rows[0] ?? null;
  }

  private mapInvoiceRow(row: InvoiceJoinedRow): SupplierInvoiceDto {
    const normalizedMatchStatus: SupplierInvoiceMatchStatusValue =
      row.match_status === 'APPROVED'
        ? SupplierInvoiceMatchStatus.AP_APPROVED
        : (row.match_status as SupplierInvoiceMatchStatusValue);
    const matchVariance =
      row.match_variance_jsonb && typeof row.match_variance_jsonb === 'object'
        ? (row.match_variance_jsonb as Record<string, unknown>)
        : null;
    const rawXmlStatus = (row.xml_validation_status ?? 'NOT_PROVIDED').toUpperCase();
    const xmlValidationStatus: 'NOT_PROVIDED' | 'VALID' | 'MISMATCH' | 'INVALID' =
      rawXmlStatus === 'VALID' ||
      rawXmlStatus === 'MISMATCH' ||
      rawXmlStatus === 'INVALID'
        ? rawXmlStatus
        : 'NOT_PROVIDED';
    const xmlValidation =
      row.xml_validation_jsonb && typeof row.xml_validation_jsonb === 'object'
        ? (row.xml_validation_jsonb as Record<string, unknown>)
        : null;

    return {
      id: row.id,
      poId: row.po_id,
      poNumber: row.po_number,
      grnId: row.grn_id ?? null,
      grnNumber: row.grn_number ?? null,
      supplierId: row.supplier_id,
      supplierName: row.supplier_name,
      supplierTaxType:
        row.supplier_tax_type === SupplierTaxType.VAT_ENTERPRISE
          ? SupplierTaxType.VAT_ENTERPRISE
          : SupplierTaxType.HOUSEHOLD_WORKSHOP,
      docType:
        row.doc_type === SupplierInvoiceDocType.INTERNAL_STATEMENT
          ? SupplierInvoiceDocType.INTERNAL_STATEMENT
          : SupplierInvoiceDocType.VAT_INVOICE,
      invoiceNumber: row.invoice_number,
      invoiceSymbol: row.invoice_symbol ?? null,
      invoiceDate: row.invoice_date,
      taxCode: row.tax_code ?? null,
      subtotalVnd: Number(row.subtotal_vnd),
      vatRatePct: Number(row.vat_rate_pct),
      vatAmountVnd: Number(row.vat_amount_vnd),
      totalAmountVnd: Number(row.total_amount_vnd),
      xmlFileUrl: row.xml_url ?? null,
      pdfFileUrl: row.pdf_url ?? null,
      xmlValidationStatus,
      xmlValidation,
      matchStatus: normalizedMatchStatus,
      matchVariance,
      matchedAt: row.matched_at ? toIso(row.matched_at) : null,
      approvedBy: row.approved_by ?? null,
      approvedAt: row.approved_at ? toIso(row.approved_at) : null,
      note: row.notes ?? null,
      lines: parseInvoiceLines(row.items_jsonb),
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  private async fetchRtvRow(
    idOrNumber: string,
    executor?: AtelierDbExecutor,
    forUpdate = false,
  ): Promise<RtvJoinedRow | null> {
    const runner = executor ?? this.db;
    const trimmed = idOrNumber.trim();
    const isUuid = UUID_REGEX.test(trimmed);
    const lockClause = forUpdate ? 'FOR UPDATE OF r' : '';
    const res = await runner.query<RtvJoinedRow>(
      `SELECT r.*, s.name AS supplier_name, po.po_number, gr.grn_number, w.code AS warehouse_code
       FROM return_to_vendor_orders r
       INNER JOIN suppliers s ON s.id = r.supplier_id
       LEFT JOIN purchase_orders po ON po.id = r.po_id
       LEFT JOIN goods_receipts gr ON gr.id = r.grn_id
       INNER JOIN warehouses w ON w.id = r.warehouse_id
       WHERE ${isUuid ? 'r.id = $1' : 'UPPER(r.rtv_number) = UPPER($1)'}
       LIMIT 1
       ${lockClause}`,
      [trimmed],
    );
    return res.rows[0] ?? null;
  }

  private async hydrateRtv(
    row: RtvJoinedRow,
    executor?: AtelierDbExecutor,
  ): Promise<ReturnToVendorDto> {
    const runner = executor ?? this.db;
    const itemsRes = await runner.query<{
      id: string;
      rtv_id: string;
      grn_item_id: string | null;
      sku_id: string;
      sku_code: string;
      batch_code: string | null;
      return_qty: number | string;
      unit_cost_vnd: number | string;
      line_value_vnd: number | string;
      defect_reason_code: string | null;
      note: string | null;
      evidence_photo_urls_jsonb: unknown;
    }>('SELECT * FROM rtv_items WHERE rtv_id = $1 ORDER BY sku_code ASC', [row.id]);

    const dnRes = await runner.query<DebitNoteJoinedRow>(
      `SELECT dn.*, s.name AS supplier_name
       FROM supplier_debit_notes dn
       INNER JOIN suppliers s ON s.id = dn.supplier_id
       WHERE dn.rtv_id = $1
       ORDER BY dn.created_at DESC
       LIMIT 1`,
      [row.id],
    );
    const debitNote = dnRes.rows[0] ? this.mapDebitNoteRow(dnRes.rows[0]) : null;

    const normalizedStatus: RtvStatusValue =
      row.status === 'CLOSED' ? RtvStatus.SETTLED : (row.status as RtvStatusValue);

    const items: RtvItemDto[] = itemsRes.rows.map((it) => ({
      id: it.id,
      rtvId: it.rtv_id,
      grnItemId: it.grn_item_id ?? null,
      skuId: it.sku_id,
      skuCode: it.sku_code,
      batchCode: it.batch_code ?? null,
      qty: Number(it.return_qty),
      unitCostVnd: Number(it.unit_cost_vnd),
      lineReturnValueVnd: Number(it.line_value_vnd),
      defectReasonCode: it.defect_reason_code ?? row.reason_code ?? 'GRN_DEFECT',
      note: it.note ?? null,
      evidencePhotoUrls: Array.isArray(it.evidence_photo_urls_jsonb)
        ? it.evidence_photo_urls_jsonb.filter((u): u is string => typeof u === 'string')
        : [],
    }));

    return {
      id: row.id,
      rtvNumber: row.rtv_number,
      supplierId: row.supplier_id,
      supplierName: row.supplier_name,
      poId: row.po_id ?? null,
      poNumber: row.po_number ?? null,
      grnId: row.grn_id ?? null,
      grnNumber: row.grn_number ?? null,
      warehouseCode: row.warehouse_code,
      status: normalizedStatus,
      reason: row.notes || row.reason_code,
      totalReturnQty: Number(row.total_return_qty),
      totalReturnValueVnd: Number(row.total_return_value_vnd),
      debitNoteId: debitNote?.id ?? null,
      debitNote,
      shippedAt: row.shipped_at ? toIso(row.shipped_at) : null,
      acknowledgedAt: row.acknowledged_at ? toIso(row.acknowledged_at) : null,
      acknowledgedBy: row.acknowledged_by ?? null,
      acknowledgeNote: row.supplier_ack_note ?? null,
      items,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  private async fetchDebitNoteById(
    id: string,
    executor?: AtelierDbExecutor,
  ): Promise<DebitNoteJoinedRow | null> {
    const runner = executor ?? this.db;
    const res = await runner.query<DebitNoteJoinedRow>(
      `SELECT dn.*, s.name AS supplier_name
       FROM supplier_debit_notes dn
       INNER JOIN suppliers s ON s.id = dn.supplier_id
       WHERE dn.id = $1
       LIMIT 1`,
      [id],
    );
    return res.rows[0] ?? null;
  }

  private mapDebitNoteRow(row: DebitNoteJoinedRow): SupplierDebitNoteDto {
    const normalizedStatus: SupplierDebitNoteStatusValue =
      row.status === 'VOID'
        ? SupplierDebitNoteStatus.CANCELLED
        : (row.status as SupplierDebitNoteStatusValue);
    return {
      id: row.id,
      debitNoteNumber: row.debit_note_number,
      supplierId: row.supplier_id,
      supplierName: row.supplier_name,
      rtvId: row.rtv_id ?? null,
      poId: row.po_id ?? null,
      payableId: row.payable_id ?? null,
      amountVnd: Number(row.amount_vnd),
      status: normalizedStatus,
      reason: row.reason ?? '',
      appliedAt: row.applied_at ? toIso(row.applied_at) : null,
      acknowledgedAt: row.acknowledged_at ? toIso(row.acknowledged_at) : null,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  private async fetchStatementRow(
    idOrNumber: string,
    executor?: AtelierDbExecutor,
    forUpdate = false,
  ): Promise<StatementJoinedRow | null> {
    const runner = executor ?? this.db;
    const trimmed = idOrNumber.trim();
    const isUuid = UUID_REGEX.test(trimmed);
    const lockClause = forUpdate ? 'FOR UPDATE OF st' : '';
    const res = await runner.query<StatementJoinedRow>(
      `SELECT st.*, s.name AS supplier_name
       FROM supplier_statements st
       INNER JOIN suppliers s ON s.id = st.supplier_id
       WHERE ${isUuid ? 'st.id = $1' : 'UPPER(st.statement_number) = UPPER($1)'}
       LIMIT 1
       ${lockClause}`,
      [trimmed],
    );
    return res.rows[0] ?? null;
  }

  private mapStatementRow(row: StatementJoinedRow): SupplierStatementDto {
    const summary =
      row.summary_jsonb && typeof row.summary_jsonb === 'object'
        ? (row.summary_jsonb as Record<string, unknown>)
        : {};
    const payableIds = Array.isArray(summary.payableIds)
      ? summary.payableIds.filter((v): v is string => typeof v === 'string')
      : [];
    const closingBalanceVnd = Number(row.closing_balance_vnd);

    return {
      id: row.id,
      statementNumber: row.statement_number,
      supplierId: row.supplier_id,
      supplierName: row.supplier_name,
      periodMonth: row.period_ym,
      status: row.status as SupplierStatementStatus,
      openingBalanceVnd: Number(row.opening_balance_vnd),
      invoicedTotalVnd: Number(row.total_invoiced_vnd),
      debitNotesTotalVnd: Number(row.total_debit_notes_vnd),
      paidTotalVnd: Number(row.total_paid_vnd),
      closingBalanceVnd,
      balanceDueVnd: Math.max(0, closingBalanceVnd),
      payableIds,
      confirmedAt: row.confirmed_at ? toIso(row.confirmed_at) : null,
      confirmedBy: row.confirmed_by ?? null,
      disputedAt: row.disputed_at ? toIso(row.disputed_at) : null,
      disputeReason: row.dispute_reason ?? null,
      note: row.supplier_note ?? (typeof summary.generatedNote === 'string' ? summary.generatedNote : null),
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  private mapSlaSnapshotRow(
    row: SlaSnapshotRow,
    sup: { id: string; code: string; name: string; otif_target_pct: number | string },
  ): SupplierSlaSnapshotDto {
    const metrics =
      row.metrics_jsonb && typeof row.metrics_jsonb === 'object'
        ? (row.metrics_jsonb as Record<string, unknown>)
        : {};
    const defectRatePct = Number(row.defect_rate_pct);
    return {
      id: row.id,
      supplierId: row.supplier_id,
      supplierCode: sup.code,
      supplierName: sup.name,
      periodLabel: row.period_ym,
      periodDays: 30,
      totalPos: Number(row.total_pos_evaluated),
      completedPos: Number(metrics.completedPos ?? row.in_full_pos),
      onTimeDeliveries: Number(row.on_time_pos),
      inFullDeliveries: Number(row.in_full_pos),
      onTimeInFullPct: Number(row.on_time_in_full_pct),
      fillRatePct: Number(row.fill_rate_pct),
      grnDefectRatePct: defectRatePct,
      rmaDefectRatePct: Number(row.post_sale_rma_defect_pct),
      defectRatePct,
      avgLeadTimeDays: Number(row.avg_lead_time_days),
      leadTimeVarianceDays: Number(row.lead_time_variance_days),
      otifTargetPct: Number(sup.otif_target_pct ?? 95),
      computedTier: row.computed_tier,
      computedAt: toIso(row.computed_at),
    };
  }

  private async resolveWarehouse(
    tx: AtelierDbExecutor,
    rawCode?: string,
  ): Promise<{ id: string; code: string }> {
    const upper = (rawCode?.trim() || 'CENTRAL_WH').toUpperCase();
    const mapped = WAREHOUSE_CODE_ALIASES[upper] ?? upper;
    const exact = await tx.query<{ id: string; code: string }>(
      'SELECT id, code FROM warehouses WHERE UPPER(code) = $1 LIMIT 1',
      [mapped],
    );
    if (exact.rows.length > 0) return exact.rows[0];
    const fallback = await tx.query<{ id: string; code: string }>(
      'SELECT id, code FROM warehouses WHERE is_active = TRUE ORDER BY priority ASC LIMIT 1',
    );
    if (fallback.rows.length === 0) {
      throw new ApiDomainException(HttpStatus.NOT_FOUND, ErrorCode.NOT_FOUND, 'Không tìm thấy kho hợp lệ.');
    }
    return fallback.rows[0];
  }

  private async resolveSku(
    tx: AtelierDbExecutor,
    rawSku: string,
    rawSkuCode?: string,
  ): Promise<{ skuId: string; skuCode: string; productId: string }> {
    const trimmed = rawSku.trim();
    if (UUID_REGEX.test(trimmed)) {
      const byId = await tx.query<{ sku_id: string; sku_code: string | null; product_id: string }>(
        'SELECT sku_id, sku_code, product_id FROM stock_levels WHERE sku_id = $1 LIMIT 1',
        [trimmed],
      );
      if (byId.rows.length > 0) {
        return {
          skuId: byId.rows[0].sku_id,
          skuCode: rawSkuCode?.trim() || byId.rows[0].sku_code || trimmed.slice(0, 12).toUpperCase(),
          productId: byId.rows[0].product_id,
        };
      }
      return {
        skuId: trimmed,
        skuCode: rawSkuCode?.trim() || trimmed.slice(0, 12).toUpperCase(),
        productId: trimmed,
      };
    }

    const codeLookup = rawSkuCode?.trim() || trimmed;
    const byCode = await tx.query<{ sku_id: string; sku_code: string | null; product_id: string }>(
      'SELECT sku_id, sku_code, product_id FROM stock_levels WHERE UPPER(sku_code) = UPPER($1) LIMIT 1',
      [codeLookup],
    );
    if (byCode.rows.length > 0) {
      return {
        skuId: byCode.rows[0].sku_id,
        skuCode: byCode.rows[0].sku_code || codeLookup.toUpperCase(),
        productId: byCode.rows[0].product_id,
      };
    }
    throw new ApiDomainException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      `Không tìm thấy SKU "${rawSku}" trong danh mục tồn kho.`,
    );
  }
}

function parseInvoiceLines(raw: unknown): SupplierInvoiceLine[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((v): v is Record<string, unknown> => Boolean(v && typeof v === 'object'))
    .map((v) => {
      const qty = Math.max(1, Math.trunc(Number(v.invoicedQty ?? v.qty ?? 1)));
      const unitPriceVnd = Math.max(0, Math.round(Number(v.unitPriceVnd ?? v.unitCostVnd ?? 0)));
      return {
        ...(typeof v.poItemId === 'string' ? { poItemId: v.poItemId } : {}),
        ...(typeof v.grnItemId === 'string' ? { grnItemId: v.grnItemId } : {}),
        skuId: String(v.skuId ?? ''),
        ...(typeof v.skuCode === 'string' ? { skuCode: v.skuCode } : {}),
        invoicedQty: qty,
        unitPriceVnd,
        lineSubtotalVnd: Math.max(0, Math.round(Number(v.lineSubtotalVnd ?? qty * unitPriceVnd))),
      };
    });
}
