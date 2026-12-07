import { randomUUID } from 'node:crypto';
import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import {
  AdminAdjustEInvoiceSchema,
  AdminCancelEInvoiceSchema,
  AdminEInvoicesQuerySchema,
  AdminIssueEInvoiceSchema,
  AdminReplaceEInvoiceSchema,
  BuyerVatInfoSchema,
  BuyerVatType,
  CreateEInvoiceSeriesSchema,
  EInvoiceKind,
  EInvoiceProvider,
  EInvoiceStatus,
  ErrorCode,
  EVENT_NAMES,
  normalizeVietnamTaxCode,
  numberToVietnameseDongWords,
  validateTT78Xml,
  validateVietnamTaxCode,
  type BuyerVatInfo,
  type EInvoiceAuditLogDTO,
  type EInvoiceDTO,
  type EInvoiceItemDTO,
  type EInvoiceSeriesDTO,
  type PagePagination,
} from '@atelier/contracts';
import { insertOutboxEvent, type AtelierDbExecutor } from '@atelier/db-client';
import { createLogger } from '@atelier/observability';
import { PaymentApiException } from '../common/payment-api.exception';
import {
  PAYMENT_CONFIG_TOKEN,
  resolveEInvoiceConfig,
  SERVICE_NAME,
  type PaymentPromoConfig,
} from '../config/env';
import { PaymentDbService } from '../db/payment-db.service';
import { DocumentStorageService } from '../documents/document-storage.service';
import {
  OrderTaxClientService,
  type OrderEInvoicePayload,
} from '../documents/order-tax-client.service';
import { buildVietnamEInvoicePdf } from '../documents/tax-pdf.util';
import { EInvoiceProviderRegistry } from './adapters/tvan-production.adapters';
import {
  calculateZeroVarianceVat,
  negateVatSummaryForDecreaseAdjustment,
  type ComputedVatSummary,
  type VatLineInput,
} from './vat-calculator.util';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const IssueForOrderInputSchema = z.object({
  orderId: z.string().regex(UUID_REGEX).optional(),
  orderCode: z.string().trim().min(1).max(32),
  seriesId: z.string().regex(UUID_REGEX).optional(),
  vatRatePct: z.coerce.number().min(0).max(20).optional(),
  buyerVatInfo: BuyerVatInfoSchema.optional(),
  orderPayload: z.record(z.unknown()).optional(),
  paymentMethod: z.string().trim().max(64).optional(),
  comboDiscountVnd: z.coerce.number().int().nonnegative().optional(),
  voucherDiscountVnd: z.coerce.number().int().nonnegative().optional(),
  loyaltyDiscountVnd: z.coerce.number().int().nonnegative().optional(),
  shippingDiscountVnd: z.coerce.number().int().nonnegative().optional(),
  totalDiscountVnd: z.coerce.number().int().nonnegative().optional(),
  shippingFeeVnd: z.coerce.number().int().nonnegative().optional(),
  grandTotalVnd: z.coerce.number().int().nonnegative().optional(),
  note: z.string().trim().max(500).optional(),
  actorId: z.string().trim().max(128).optional(),
  actorRole: z.string().trim().max(64).optional(),
  items: z
    .array(
      z.object({
        orderItemId: z.string().nullable().optional(),
        skuId: z.string().nullable().optional(),
        skuCode: z.string().nullable().optional(),
        itemName: z.string().trim().min(1).max(240),
        unitName: z.string().trim().max(32).optional(),
        unit: z.string().trim().max(32).optional(),
        qty: z.coerce.number().int().positive(),
        unitPriceGrossVnd: z.coerce.number().int().nonnegative().optional(),
        unitPriceVnd: z.coerce.number().int().nonnegative().optional(),
        allocatedDiscountVnd: z.coerce.number().int().nonnegative().optional(),
      }),
    )
    .optional(),
});

export type IssueForOrderInput = z.input<typeof IssueForOrderInputSchema>;

const AutoRmaAdjustmentInputSchema = z.object({
  orderId: z.string().regex(UUID_REGEX),
  orderCode: z.string().trim().min(1).max(32).optional(),
  rmaId: z.string().regex(UUID_REGEX),
  refundAmountVnd: z.coerce.number().int().positive(),
  isPartialRefund: z.boolean().optional(),
  reason: z.string().trim().max(500).optional(),
  actorId: z.string().trim().max(128).optional(),
  rmaItems: z
    .array(
      z.object({
        orderItemId: z.string().nullable().optional(),
        skuCode: z.string().nullable().optional(),
        itemName: z.string().trim().min(1).max(240).optional(),
        productName: z.string().trim().min(1).max(240).optional(),
        qty: z.coerce.number().int().positive(),
        unitPriceVnd: z.coerce.number().int().nonnegative().optional(),
        netRefundableUnitVnd: z.coerce.number().int().nonnegative().optional(),
        refundLineVnd: z.coerce.number().int().positive().optional(),
      }),
    )
    .optional(),
});

export type AutoRmaAdjustmentInput = z.input<typeof AutoRmaAdjustmentInputSchema>;

interface EInvoiceSeriesRow {
  id: string;
  form_code: string;
  symbol: string;
  invoice_year: number;
  current_seq: string | number | bigint;
  max_seq: string | number | bigint;
  default_vat_rate_pct: string | number;
  provider: EInvoiceProvider;
  seller_tax_code: string;
  seller_legal_name: string;
  seller_address: string;
  seller_bank_account: string | null;
  tax_authority_reg_no: string | null;
  is_active: boolean;
  created_at: Date | string;
  updated_at: Date | string;
}

interface EInvoiceRow {
  id: string;
  series_id: string;
  order_id: string;
  order_code: string;
  rma_id: string | null;
  parent_einvoice_id: string | null;
  invoice_kind: EInvoiceKind;
  form_code: string;
  symbol: string;
  invoice_number: string | null;
  status: EInvoiceStatus;
  buyer_type: BuyerVatType;
  buyer_tax_code: string | null;
  buyer_company_name: string | null;
  buyer_full_name: string;
  buyer_address: string;
  buyer_email: string;
  payment_method_label: string;
  currency: string;
  subtotal_before_vat_vnd: string | number | bigint;
  discount_total_vnd: string | number | bigint;
  shipping_fee_before_vat_vnd: string | number | bigint;
  vat_rate_pct: string | number;
  vat_amount_vnd: string | number | bigint;
  grand_total_vnd: string | number | bigint;
  amount_in_words_vi: string;
  cqt_code: string | null;
  lookup_code: string | null;
  provider: EInvoiceProvider;
  provider_invoice_id: string | null;
  xml_object_key: string | null;
  pdf_object_key: string | null;
  xml_sha256: string | null;
  form_04ss_ref: string | null;
  adjustment_reason: string | null;
  issued_at: Date | string | null;
  cqt_signed_at: Date | string | null;
  sent_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
  parent_symbol?: string | null;
  parent_invoice_number?: string | null;
  parent_issued_at?: Date | string | null;
}

interface EInvoiceItemRow {
  id: string;
  einvoice_id: string;
  line_no: number;
  order_item_id: string | null;
  sku_id?: string | null;
  sku_code: string | null;
  item_name: string;
  unit_name: string;
  uom?: string | null;
  qty: string | number;
  unit_price_before_vat_vnd: string | number | bigint;
  discount_allocated_vnd: string | number | bigint;
  voucher_discount_allocated_vnd?: string | number | bigint;
  combo_discount_allocated_vnd?: string | number | bigint;
  loyalty_discount_allocated_vnd?: string | number | bigint;
  line_subtotal_before_vat_vnd: string | number | bigint;
  net_amount_before_vat_vnd?: string | number | bigint;
  vat_rate_pct: string | number;
  vat_amount_vnd: string | number | bigint;
  line_total_vnd: string | number | bigint;
}

interface EInvoiceAuditLogRow {
  id: string;
  einvoice_id: string;
  action: string;
  from_status: EInvoiceStatus | null;
  to_status: EInvoiceStatus;
  actor_id: string;
  actor_role: string | null;
  xml_sha256: string | null;
  provider_response_jsonb: Record<string, unknown> | string | null;
  note: string | null;
  created_at: Date | string;
}

export interface AdminEInvoicesListResult {
  items: EInvoiceDTO[];
  pagination: PagePagination;
  summary: {
    totalCount: number;
    cqtSignedCount: number;
    sentToBuyerCount: number;
    adjustedCount: number;
    cancelledCount: number;
    totalGrandVnd: number;
    totalVatVnd: number;
  };
}

export interface EInvoiceActorContext {
  actorId?: string;
  actorRole?: string;
  correlationId?: string;
}

const FINALIZED_EINVOICE_STATUSES: readonly EInvoiceStatus[] = [
  EInvoiceStatus.CQT_SIGNED,
  EInvoiceStatus.SENT_TO_BUYER,
  EInvoiceStatus.ADJUSTED,
  EInvoiceStatus.REPLACED,
  EInvoiceStatus.CANCELLED,
];

function toIso(value: Date | string | null | undefined): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string' && value.trim().length > 0) {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
  }
  return new Date().toISOString();
}

function toIsoNullable(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return toIso(value);
}

function parseJsonRecord(
  raw: Record<string, unknown> | string | null | undefined,
): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  return raw;
}

function mapPaymentMethodToVi(method?: string | null): string {
  switch ((method ?? '').trim().toUpperCase()) {
    case 'CASH':
    case 'COD':
      return 'TM';
    case 'VIETQR':
    case 'VNPAY':
    case 'MOMO':
    case 'POS_CARD':
      return 'CK';
    default:
      return 'TM/CK';
  }
}

@Injectable()
export class EInvoiceService {
  private readonly logger = createLogger(`${SERVICE_NAME}:einvoice`);

  constructor(
    @Inject(PAYMENT_CONFIG_TOKEN) private readonly config: PaymentPromoConfig,
    private readonly db: PaymentDbService,
    private readonly storage: DocumentStorageService,
    private readonly providerRegistry: EInvoiceProviderRegistry,
    private readonly orderTaxClient: OrderTaxClientService,
  ) {}

  private buildPdfUrl(id: string): string {
    return `${this.config.bffPublicUrl}/api/v1/admin/einvoices/${encodeURIComponent(id)}/pdf`;
  }

  private buildXmlUrl(id: string): string {
    return `${this.config.bffPublicUrl}/api/v1/admin/einvoices/${encodeURIComponent(id)}/xml`;
  }

  private mapSeriesRow(row: EInvoiceSeriesRow): EInvoiceSeriesDTO {
    return {
      id: row.id,
      formCode: row.form_code,
      symbol: row.symbol,
      currentSeq: Number(row.current_seq),
      maxSeq: Number(row.max_seq),
      isActive: Boolean(row.is_active),
      provider: row.provider,
      defaultVatRatePct: Number(row.default_vat_rate_pct),
      sellerLegalName: row.seller_legal_name,
      sellerTaxCode: row.seller_tax_code,
      sellerAddress: row.seller_address,
      taxAuthorityRegNo: row.tax_authority_reg_no ?? null,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  private mapItemRow(row: EInvoiceItemRow): EInvoiceItemDTO {
    const subtotalBeforeVatVnd = Number(row.line_subtotal_before_vat_vnd);
    const netAmountBeforeVatVnd =
      row.net_amount_before_vat_vnd !== undefined
        ? Number(row.net_amount_before_vat_vnd)
        : subtotalBeforeVatVnd;
    return {
      id: row.id,
      einvoiceId: row.einvoice_id,
      lineNumber: Number(row.line_no),
      orderItemId: row.order_item_id ?? null,
      skuId: row.sku_id ?? null,
      skuCode: row.sku_code ?? null,
      itemName: row.item_name,
      unit: row.unit_name,
      uom: row.uom ?? row.unit_name,
      qty: Math.round(Number(row.qty)),
      unitPriceBeforeVatVnd: Number(row.unit_price_before_vat_vnd),
      discountAllocatedVnd: Number(row.discount_allocated_vnd),
      voucherDiscountAllocatedVnd: Number(row.voucher_discount_allocated_vnd ?? 0),
      comboDiscountAllocatedVnd: Number(row.combo_discount_allocated_vnd ?? 0),
      loyaltyDiscountAllocatedVnd: Number(row.loyalty_discount_allocated_vnd ?? 0),
      subtotalBeforeVatVnd,
      netAmountBeforeVatVnd,
      vatRatePct: Number(row.vat_rate_pct),
      vatAmountVnd: Number(row.vat_amount_vnd),
      lineTotalVnd: Number(row.line_total_vnd),
    };
  }

  private mapInvoiceRow(row: EInvoiceRow, items?: EInvoiceItemDTO[]): EInvoiceDTO {
    return {
      id: row.id,
      seriesId: row.series_id,
      orderId: row.order_id,
      orderCode: row.order_code,
      rmaId: row.rma_id ?? null,
      parentEinvoiceId: row.parent_einvoice_id ?? null,
      parentSymbol: row.parent_symbol ?? null,
      parentInvoiceNumber: row.parent_invoice_number ?? null,
      parentIssuedAt: toIsoNullable(row.parent_issued_at),
      invoiceKind: row.invoice_kind,
      formCode: row.form_code,
      symbol: row.symbol,
      invoiceNumber: row.invoice_number ?? null,
      status: row.status,
      buyerType: row.buyer_type,
      buyerTaxCode: row.buyer_tax_code ?? null,
      buyerCompanyName: row.buyer_company_name ?? null,
      buyerFullName: row.buyer_full_name,
      buyerAddress: row.buyer_address,
      buyerEmail: row.buyer_email,
      currency: 'VND',
      subtotalBeforeVatVnd: Number(row.subtotal_before_vat_vnd),
      discountTotalVnd: Number(row.discount_total_vnd),
      shippingFeeBeforeVatVnd: Number(row.shipping_fee_before_vat_vnd),
      vatRatePct: Number(row.vat_rate_pct),
      vatAmountVnd: Number(row.vat_amount_vnd),
      grandTotalVnd: Number(row.grand_total_vnd),
      grandTotalWordsVi:
        row.amount_in_words_vi || numberToVietnameseDongWords(Number(row.grand_total_vnd)),
      cqtCode: row.cqt_code ?? null,
      lookupCode: row.lookup_code ?? null,
      provider: row.provider,
      providerInvoiceId: row.provider_invoice_id ?? null,
      xmlObjectKey: row.xml_object_key ?? null,
      pdfObjectKey: row.pdf_object_key ?? null,
      xmlSha256: row.xml_sha256 ?? null,
      pdfUrl: row.pdf_object_key ? this.buildPdfUrl(row.id) : null,
      xmlUrl: row.xml_object_key ? this.buildXmlUrl(row.id) : null,
      form04ssRef: row.form_04ss_ref ?? null,
      adjustmentReason: row.adjustment_reason ?? null,
      issuedAt: toIsoNullable(row.issued_at),
      cqtSignedAt: toIsoNullable(row.cqt_signed_at),
      sentAt: toIsoNullable(row.sent_at),
      ...(items ? { items } : {}),
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  private mapAuditRow(row: EInvoiceAuditLogRow): EInvoiceAuditLogDTO {
    return {
      id: row.id,
      einvoiceId: row.einvoice_id,
      action: row.action,
      fromStatus: row.from_status ?? null,
      toStatus: row.to_status,
      actorId: row.actor_id,
      actorRole: row.actor_role ?? null,
      xmlSha256: row.xml_sha256 ?? null,
      providerPayloadSummary: parseJsonRecord(row.provider_response_jsonb),
      note: row.note ?? null,
      createdAt: toIso(row.created_at),
    };
  }

  private async fetchItemsByInvoiceIds(
    executor: Pick<AtelierDbExecutor, 'query'>,
    ids: string[],
  ): Promise<Map<string, EInvoiceItemDTO[]>> {
    const map = new Map<string, EInvoiceItemDTO[]>();
    if (ids.length === 0) return map;
    const res = await executor.query<EInvoiceItemRow>(
      `
      SELECT * FROM einvoice_items
      WHERE einvoice_id = ANY($1::uuid[])
      ORDER BY einvoice_id, line_no ASC
      `,
      [ids],
    );
    for (const row of res.rows) {
      const list = map.get(row.einvoice_id) ?? [];
      list.push(this.mapItemRow(row));
      map.set(row.einvoice_id, list);
    }
    return map;
  }

  private async appendAuditLog(
    tx: AtelierDbExecutor,
    entry: {
      einvoiceId: string;
      action: string;
      fromStatus: EInvoiceStatus | null;
      toStatus: EInvoiceStatus;
      actorId?: string;
      actorRole?: string | null;
      xmlSha256?: string | null;
      providerResponse?: Record<string, unknown>;
      note?: string | null;
    },
  ): Promise<void> {
    await tx.query(
      `
      INSERT INTO einvoice_audit_logs (
        id, einvoice_id, action, from_status, to_status,
        actor_id, actor_role, xml_sha256, provider_response_jsonb, note
      )
      VALUES (
        $1::uuid, $2::uuid, $3, $4, $5,
        $6, $7, $8, $9::jsonb, $10
      )
      `,
      [
        randomUUID(),
        entry.einvoiceId,
        entry.action,
        entry.fromStatus,
        entry.toStatus,
        entry.actorId?.trim() || 'SYSTEM',
        entry.actorRole ?? null,
        entry.xmlSha256 ?? null,
        JSON.stringify(entry.providerResponse ?? {}),
        entry.note ?? null,
      ],
    );
  }

  // ==========================================================================
  // 1. E-Invoice Series Configuration (`einvoice_series`)
  // ==========================================================================

  async listSeries(): Promise<EInvoiceSeriesDTO[]> {
    const res = await this.db.query<EInvoiceSeriesRow>(
      `SELECT * FROM einvoice_series ORDER BY is_active DESC, created_at DESC`,
    );
    return res.rows.map((r) => this.mapSeriesRow(r));
  }

  async createSeries(rawBody: unknown): Promise<EInvoiceSeriesDTO> {
    const parsed = CreateEInvoiceSeriesSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Thông tin cấu hình dải ký hiệu HĐĐT không hợp lệ. / Invalid E-Invoice series payload.',
        { issues: parsed.error.issues },
      );
    }

    const input = parsed.data;
    const normalizedSymbol = input.symbol.trim().toUpperCase();
    const mstCheck = validateVietnamTaxCode(input.sellerTaxCode);
    if (!mstCheck.valid) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        mstCheck.error ?? 'Mã số thuế người bán không hợp lệ.',
      );
    }

    const yearMatch = /^[1-6][CK](\d{2})/i.exec(normalizedSymbol);
    const invoiceYear = yearMatch ? 2000 + Number(yearMatch[1]) : new Date().getUTCFullYear();
    const validVatRate = [0, 5, 8, 10].includes(input.defaultVatRatePct)
      ? input.defaultVatRatePct
      : 8;

    const existing = await this.db.query<{ id: string }>(
      `SELECT id FROM einvoice_series WHERE symbol = $1 LIMIT 1`,
      [normalizedSymbol],
    );
    if (existing.rows[0]) {
      throw new PaymentApiException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `Ký hiệu hóa đơn "${normalizedSymbol}" đã tồn tại.`,
      );
    }

    const id = randomUUID();
    const res = await this.db.query<EInvoiceSeriesRow>(
      `
      INSERT INTO einvoice_series (
        id, form_code, symbol, invoice_year, current_seq, max_seq,
        default_vat_rate_pct, provider, seller_tax_code, seller_legal_name,
        seller_address, tax_authority_reg_no, is_active
      )
      VALUES (
        $1::uuid, $2, $3, $4::int, $5::bigint, 99999999,
        $6::numeric, $7, $8, $9,
        $10, $11, $12
      )
      RETURNING *
      `,
      [
        id,
        input.formCode.trim(),
        normalizedSymbol,
        invoiceYear,
        input.startSeq,
        validVatRate,
        input.provider,
        mstCheck.normalized,
        input.sellerLegalName.trim(),
        input.sellerAddress.trim(),
        input.taxAuthorityRegNo?.trim() || null,
        input.isActive,
      ],
    );

    return this.mapSeriesRow(res.rows[0]!);
  }

  private async resolveSeriesBeforeLock(
    seriesId?: string | null,
  ): Promise<EInvoiceSeriesRow> {
    if (seriesId && UUID_REGEX.test(seriesId.trim())) {
      const res = await this.db.query<EInvoiceSeriesRow>(
        `SELECT * FROM einvoice_series WHERE id = $1::uuid AND is_active = TRUE LIMIT 1`,
        [seriesId.trim()],
      );
      if (!res.rows[0]) {
        throw new PaymentApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          `Dải ký hiệu HĐĐT "${seriesId}" không tồn tại hoặc đang ngừng hoạt động.`,
        );
      }
      return res.rows[0];
    }

    const defaultSymbol = resolveEInvoiceConfig(this.config).defaultSymbol;
    const res = await this.db.query<EInvoiceSeriesRow>(
      `
      SELECT * FROM einvoice_series
      WHERE is_active = TRUE
      ORDER BY (symbol = $1) DESC, created_at DESC
      LIMIT 1
      `,
      [defaultSymbol],
    );
    if (!res.rows[0]) {
      throw new PaymentApiException(
        HttpStatus.SERVICE_UNAVAILABLE,
        ErrorCode.DEPENDENCY_UNAVAILABLE,
        'Chưa có dải ký hiệu HĐĐT đang hoạt động (active series) trong payment_db.',
      );
    }
    return res.rows[0];
  }

  // ==========================================================================
  // 2. Core Atomic Issuance Engine (Gap-Free SELECT ... FOR UPDATE)
  // ==========================================================================

  /**
   * Issues an `ORIGINAL` E-Invoice for an order (used on auto-issue, customer post-order VAT request,
   * and Admin manual issuance).
   *
   * Hard System Invariant #3:
   * - Validates ALL buyer VAT info (strict VN MST), line items, 0₫-variance VAT math, and provider readiness
   *   BEFORE opening the transaction or acquiring `SELECT ... FOR UPDATE` on `einvoice_series`!
   * - Guarantees contiguous 8-digit numbering (`00000001..99999999`) with ZERO duplicates and ZERO gaps
   *   even under 50+ concurrent `Promise.all` calls.
   */
  async issueForOrder(
    rawInput: IssueForOrderInput,
    ctx: EInvoiceActorContext = {},
  ): Promise<EInvoiceDTO> {
    // STEP 1: Validate inputs BEFORE touching any sequence!
    const parsed = IssueForOrderInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu yêu cầu phát hành HĐĐT không hợp lệ. / Invalid E-Invoice issue payload.',
        { issues: parsed.error.issues },
      );
    }
    const input = parsed.data;
    const correlationId = ctx.correlationId ?? 'einvoice-issue';

    // Accept embedded orderPayload from BFF/order-rma, or fetch from order-rma if fields missing
    let orderPayload: OrderEInvoicePayload | null =
      input.orderPayload && typeof input.orderPayload.orderId === 'string'
        ? (input.orderPayload as unknown as OrderEInvoicePayload)
        : null;
    if (
      !orderPayload &&
      (!input.orderId || !input.items || input.items.length === 0 || !input.buyerVatInfo)
    ) {
      orderPayload = await this.orderTaxClient.fetchOrderEInvoicePayload(
        input.orderCode,
        correlationId,
      );
    }

    const orderId = input.orderId ?? orderPayload?.orderId;
    if (!orderId || !UUID_REGEX.test(orderId)) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        `Không xác định được orderId hợp lệ cho đơn hàng "${input.orderCode}".`,
      );
    }
    const orderCode = input.orderCode.trim();

    // Fast-path idempotency check for ORIGINAL invoice on orderId
    const existingRes = await this.db.query<EInvoiceRow>(
      `
      SELECT * FROM einvoices
      WHERE order_id = $1::uuid AND invoice_kind = 'ORIGINAL' AND status <> 'CANCELLED'
      ORDER BY created_at DESC
      LIMIT 1
      `,
      [orderId],
    );
    if (existingRes.rows[0] && existingRes.rows[0].status !== EInvoiceStatus.REQUESTED && existingRes.rows[0].status !== EInvoiceStatus.DRAFT) {
      const itemsMap = await this.fetchItemsByInvoiceIds(this.db, [existingRes.rows[0].id]);
      return this.mapInvoiceRow(existingRes.rows[0], itemsMap.get(existingRes.rows[0].id) ?? []);
    }

    // Resolve and strictly validate Buyer VAT info
    const rawBuyerInfo: BuyerVatInfo = input.buyerVatInfo ??
      orderPayload?.buyerVatInfo ?? {
        buyerType: BuyerVatType.PERSONAL,
        fullName: orderPayload?.customerName || 'Khách lẻ TryVibe Atelier',
        taxAddress: orderPayload?.shippingAddress || 'Việt Nam',
        invoiceEmail: orderPayload?.customerEmail || 'billing@tryvibe.local',
      };

    const buyerCheck = BuyerVatInfoSchema.safeParse(rawBuyerInfo);
    if (!buyerCheck.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        buyerCheck.error.issues[0]?.message ||
          'Thông tin người mua / Mã số thuế (MST) không hợp lệ.',
        { issues: buyerCheck.error.issues },
      );
    }
    const buyer = buyerCheck.data;
    const normalizedBuyerMst = buyer.taxCode ? normalizeVietnamTaxCode(buyer.taxCode) : null;
    const buyerEmail =
      buyer.invoiceEmail?.trim() ||
      orderPayload?.customerEmail?.trim() ||
      'billing@tryvibe.local';
    const buyerFullName =
      buyer.fullName?.trim() ||
      buyer.companyName?.trim() ||
      orderPayload?.customerName?.trim() ||
      'Khách lẻ TryVibe Atelier';
    const buyerAddress =
      buyer.taxAddress?.trim() ||
      orderPayload?.shippingAddress?.trim() ||
      'Việt Nam';

    // Resolve series & verify provider live config BEFORE acquiring sequence lock
    const seriesPreview = await this.resolveSeriesBeforeLock(input.seriesId);
    const einvoiceCfg = resolveEInvoiceConfig(this.config);
    const provider = seriesPreview.provider || einvoiceCfg.provider;
    const adapter = this.providerRegistry.resolve(provider);
    if (!adapter.isLiveConfigured) {
      throw new PaymentApiException(
        HttpStatus.SERVICE_UNAVAILABLE,
        ErrorCode.DEPENDENCY_UNAVAILABLE,
        `Nhà cung cấp HĐĐT ${provider} chưa được cấu hình thông tin kết nối live. Không cấp số hóa đơn để bảo toàn dải số.`,
      );
    }

    const vatRatePct =
      input.vatRatePct !== undefined
        ? Number(input.vatRatePct)
        : Number(seriesPreview.default_vat_rate_pct || einvoiceCfg.defaultVatRatePct);

    // Build line inputs & compute exact 0₫-variance VAT math BEFORE locking sequence!
    const rawItems =
      input.items && input.items.length > 0
        ? input.items.map((it) => ({
            orderItemId: it.orderItemId ?? null,
            skuId: it.skuId ?? null,
            skuCode: it.skuCode ?? null,
            itemName: it.itemName,
            unitName: it.unitName || it.unit || 'Chiếc',
            qty: it.qty,
            unitPriceGrossVnd: it.unitPriceGrossVnd ?? it.unitPriceVnd ?? 0,
            lineDiscountGrossVnd: it.allocatedDiscountVnd,
          }))
        : (orderPayload?.items ?? [])
            .filter((it) => (it.activeQty ?? it.qty) > 0)
            .map((it) => ({
              orderItemId: it.orderItemId ?? null,
              skuId: it.skuId ?? null,
              skuCode: it.skuCode ?? null,
              itemName: it.itemName || it.productName || 'Sản phẩm TryVibe Atelier',
              unitName: it.unit || 'Chiếc',
              qty: Math.max(1, Number(it.activeQty ?? it.qty ?? 1)),
              unitPriceGrossVnd: Math.max(0, Number(it.unitPriceVnd ?? 0)),
              lineDiscountGrossVnd:
                it.allocatedDiscountVnd !== undefined
                  ? Math.max(0, Number(it.allocatedDiscountVnd))
                  : undefined,
            }));

    if (rawItems.length === 0) {
      // Fallback single summary line if order-rma offline and only grandTotalVnd provided
      const fallbackGrand = input.grandTotalVnd ?? orderPayload?.grandTotalVnd ?? 0;
      if (fallbackGrand <= 0) {
        throw new PaymentApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'Cần ít nhất 1 dòng hàng hóa (items) hoặc tổng tiền đơn hàng hợp lệ để phát hành HĐĐT.',
        );
      }
      rawItems.push({
        orderItemId: null,
        skuId: null,
        skuCode: null,
        itemName: `Đơn hàng thời trang TryVibe Atelier (${orderCode})`,
        unitName: 'Đơn',
        qty: 1,
        unitPriceGrossVnd: fallbackGrand,
        lineDiscountGrossVnd: 0,
      });
    }

    const vatLinesInput: VatLineInput[] = rawItems.map((it) => ({
      skuId: it.skuId,
      skuCode: it.skuCode,
      itemName: it.itemName,
      unitName: it.unitName,
      qty: it.qty,
      unitPriceGrossVnd: it.unitPriceGrossVnd,
      lineDiscountGrossVnd: it.lineDiscountGrossVnd,
    }));

    const comboDisc = Math.max(
      0,
      Number(input.comboDiscountVnd ?? orderPayload?.comboDiscountVnd ?? 0) || 0,
    );
    const voucherDisc = Math.max(
      0,
      Number(input.voucherDiscountVnd ?? orderPayload?.voucherDiscountVnd ?? 0) || 0,
    );
    const loyaltyDisc = Math.max(
      0,
      Number(input.loyaltyDiscountVnd ?? orderPayload?.loyaltyDiscountVnd ?? 0) || 0,
    );
    const componentDiscountSum = comboDisc + voucherDisc + loyaltyDisc;
    const rawExplicitTotalDiscount = input.totalDiscountVnd ?? orderPayload?.totalDiscountVnd;
    const effectiveTotalDiscountGross =
      rawExplicitTotalDiscount !== undefined
        ? Math.max(Math.round(rawExplicitTotalDiscount), componentDiscountSum)
        : componentDiscountSum > 0
          ? componentDiscountSum
          : undefined;

    const rawShippingFee = Math.max(
      0,
      Math.round(Number(input.shippingFeeVnd ?? orderPayload?.shippingFeeVnd ?? 0) || 0),
    );
    const shippingDisc = Math.max(
      0,
      Math.round(Number(input.shippingDiscountVnd ?? orderPayload?.shippingDiscountVnd ?? 0) || 0),
    );
    const targetGrandTotalVnd = input.grandTotalVnd ?? orderPayload?.grandTotalVnd;
    const sumGrossItems = vatLinesInput.reduce(
      (acc, it) => acc + Math.max(1, it.qty) * Math.max(0, it.unitPriceGrossVnd),
      0,
    );
    let effectiveShippingFeeGross = rawShippingFee;
    if (rawShippingFee > 0 && shippingDisc > 0) {
      const reducedShip = Math.max(0, rawShippingFee - shippingDisc);
      if (targetGrandTotalVnd !== undefined) {
        const expectedWithReduced =
          sumGrossItems - (effectiveTotalDiscountGross ?? 0) + reducedShip;
        if (expectedWithReduced === Math.round(targetGrandTotalVnd)) {
          effectiveShippingFeeGross = reducedShip;
        }
      } else if (input.shippingFeeVnd !== undefined && orderPayload?.shippingFeeVnd === undefined) {
        effectiveShippingFeeGross = reducedShip;
      }
    }

    const vatSummary = calculateZeroVarianceVat({
      items: vatLinesInput,
      totalDiscountGrossVnd: effectiveTotalDiscountGross,
      comboDiscountGrossVnd: comboDisc,
      voucherDiscountGrossVnd: voucherDisc,
      loyaltyDiscountGrossVnd: loyaltyDisc,
      shippingFeeGrossVnd: effectiveShippingFeeGross,
      targetGrandTotalVnd,
      vatRatePct,
    });

    const paymentMethodLabel = mapPaymentMethodToVi(
      input.paymentMethod ?? orderPayload?.paymentMethod,
    );
    const amountInWordsVi = numberToVietnameseDongWords(vatSummary.grandTotalVnd);

    return this.executeAtomicNumberedIssue({
      existingDraftId: existingRes.rows[0]?.id ?? null,
      seriesId: seriesPreview.id,
      orderId,
      orderCode,
      rmaId: null,
      parentInvoice: null,
      invoiceKind: EInvoiceKind.ORIGINAL,
      buyer: {
        buyerType: buyer.buyerType,
        taxCode: normalizedBuyerMst,
        companyName: buyer.companyName?.trim() || null,
        fullName: buyerFullName,
        address: buyerAddress,
        email: buyerEmail,
      },
      paymentMethodLabel,
      vatSummary,
      orderItemIds: rawItems.map((r) => r.orderItemId ?? null),
      amountInWordsVi,
      adjustmentReason: null,
      note: input.note ?? null,
      actorId: input.actorId ?? ctx.actorId ?? 'SYSTEM',
      actorRole: input.actorRole ?? ctx.actorRole ?? null,
      correlationId,
    });
  }

  private async executeAtomicNumberedIssue(params: {
    existingDraftId: string | null;
    seriesId: string;
    orderId: string;
    orderCode: string;
    rmaId: string | null;
    parentInvoice: EInvoiceRow | null;
    invoiceKind: EInvoiceKind;
    buyer: {
      buyerType: BuyerVatType;
      taxCode: string | null;
      companyName: string | null;
      fullName: string;
      address: string;
      email: string;
    };
    paymentMethodLabel: string;
    vatSummary: ComputedVatSummary;
    orderItemIds: Array<string | null>;
    amountInWordsVi: string;
    adjustmentReason: string | null;
    note: string | null;
    actorId: string;
    actorRole: string | null;
    correlationId: string;
  }): Promise<EInvoiceDTO> {
    // PHASE 1: Ultra-short atomic sequence allocation transaction (SELECT ... FOR UPDATE ONLY).
    // ZERO PDF rendering, ZERO MinIO uploads, and ZERO external T-VAN HTTP calls inside this lock!
    type Phase1Allocated =
      | { alreadyIssued: true; dto: EInvoiceDTO }
      | {
          alreadyIssued: false;
          series: EInvoiceSeriesRow;
          einvoiceId: string;
          invoiceNumber: string;
          issuedAtIso: string;
          xmlObjectKey: string;
          pdfObjectKey: string;
          insertedItems: EInvoiceItemDTO[];
        };

    let allocated: Phase1Allocated;
    try {
      allocated = await this.db.transaction(async (tx): Promise<Phase1Allocated> => {
        // Lock series row FIRST (`FOR UPDATE`) so concurrent duplicate retries serialize
        // before idempotency checks and gap-free 8-digit sequence allocation!
        const seriesLockRes = await tx.query<EInvoiceSeriesRow>(
          `
          SELECT * FROM einvoice_series
          WHERE id = $1::uuid AND is_active = TRUE
          FOR UPDATE
          `,
          [params.seriesId],
        );
        const series = seriesLockRes.rows[0];
        if (!series) {
          throw new PaymentApiException(
            HttpStatus.CONFLICT,
            ErrorCode.CONFLICT,
            'Dải ký hiệu HĐĐT đã bị vô hiệu hóa trước khi cấp số.',
          );
        }

        const resolveDuplicateRow = async (
          existingRow: EInvoiceRow,
        ): Promise<Phase1Allocated> => {
          const itemsMap = await this.fetchItemsByInvoiceIds(tx, [existingRow.id]);
          const existingItems = itemsMap.get(existingRow.id) ?? [];
          // If a prior Phase-2 T-VAN signing attempt failed leaving an unsigned ISSUED_XML row,
          // resume Phase-2 signing using the already-allocated invoice number without burning another seq!
          if (
            existingRow.status === EInvoiceStatus.ISSUED_XML &&
            !existingRow.cqt_code &&
            existingRow.invoice_number
          ) {
            const existingIssuedAtIso = toIso(existingRow.issued_at ?? existingRow.created_at);
            const existingYear = existingIssuedAtIso.slice(0, 4);
            return {
              alreadyIssued: false,
              series,
              einvoiceId: existingRow.id,
              invoiceNumber: existingRow.invoice_number,
              issuedAtIso: existingIssuedAtIso,
              xmlObjectKey:
                existingRow.xml_object_key ??
                `einvoices/${existingYear}/${series.symbol}/${series.symbol}-${existingRow.invoice_number}.xml`,
              pdfObjectKey:
                existingRow.pdf_object_key ??
                `einvoices/${existingYear}/${series.symbol}/${series.symbol}-${existingRow.invoice_number}.pdf`,
              insertedItems: existingItems,
            };
          }
          return {
            alreadyIssued: true,
            dto: this.mapInvoiceRow(existingRow, existingItems),
          };
        };

        // Idempotency re-check INSIDE transaction AFTER acquiring FOR UPDATE series lock
        if (params.invoiceKind === EInvoiceKind.ORIGINAL && !params.existingDraftId) {
          const dupOrig = await tx.query<EInvoiceRow>(
            `
            SELECT * FROM einvoices
            WHERE order_id = $1::uuid AND invoice_kind = 'ORIGINAL' AND status <> 'CANCELLED'
            LIMIT 1
            `,
            [params.orderId],
          );
          if (dupOrig.rows[0]) {
            return resolveDuplicateRow(dupOrig.rows[0]);
          }
        }

        if (params.rmaId) {
          const dupRma = await tx.query<EInvoiceRow>(
            `
            SELECT * FROM einvoices
            WHERE rma_id = $1::uuid AND invoice_kind = $2
            LIMIT 1
            `,
            [params.rmaId, params.invoiceKind],
          );
          if (dupRma.rows[0]) {
            return resolveDuplicateRow(dupRma.rows[0]);
          }
        }

        const currentSeq = Number(series.current_seq);
        const maxSeq = Number(series.max_seq);
        if (currentSeq >= maxSeq) {
          throw new PaymentApiException(
            HttpStatus.CONFLICT,
            ErrorCode.CONFLICT,
            `Dải số hóa đơn "${series.symbol}" đã đạt giới hạn tối đa (${maxSeq}). Vui lòng tạo dải số mới.`,
          );
        }

        const incRes = await tx.query<{ current_seq: string | number | bigint }>(
          `
          UPDATE einvoice_series
          SET current_seq = current_seq + 1, updated_at = NOW()
          WHERE id = $1::uuid
          RETURNING current_seq
          `,
          [series.id],
        );
        const assignedSeq = Number(incRes.rows[0]!.current_seq);
        const invoiceNumber = String(assignedSeq).padStart(8, '0');
        const einvoiceId = params.existingDraftId ?? randomUUID();
        const issuedAtIso = new Date().toISOString();
        const year = issuedAtIso.slice(0, 4);
        const xmlObjectKey = `einvoices/${year}/${series.symbol}/${series.symbol}-${invoiceNumber}.xml`;
        const pdfObjectKey = `einvoices/${year}/${series.symbol}/${series.symbol}-${invoiceNumber}.pdf`;

        if (params.existingDraftId) {
          await tx.query<EInvoiceRow>(
            `
            UPDATE einvoices
            SET
              series_id = $2::uuid,
              form_code = $3,
              symbol = $4,
              invoice_number = $5,
              status = 'ISSUED_XML',
              buyer_type = $6,
              buyer_tax_code = $7,
              buyer_company_name = $8,
              buyer_full_name = $9,
              buyer_address = $10,
              buyer_email = $11,
              payment_method_label = $12,
              subtotal_before_vat_vnd = $13::bigint,
              discount_total_vnd = $14::bigint,
              shipping_fee_before_vat_vnd = $15::bigint,
              vat_rate_pct = $16::numeric,
              vat_amount_vnd = $17::bigint,
              grand_total_vnd = $18::bigint,
              amount_in_words_vi = $19,
              provider = $20,
              xml_object_key = $21,
              pdf_object_key = $22,
              issued_at = $23::timestamptz,
              updated_at = NOW()
            WHERE id = $1::uuid
            `,
            [
              einvoiceId,
              series.id,
              series.form_code,
              series.symbol,
              invoiceNumber,
              params.buyer.buyerType,
              params.buyer.taxCode,
              params.buyer.companyName,
              params.buyer.fullName,
              params.buyer.address,
              params.buyer.email,
              params.paymentMethodLabel,
              params.vatSummary.subtotalBeforeVatVnd,
              params.vatSummary.discountTotalVnd,
              params.vatSummary.shippingFeeBeforeVatVnd,
              params.vatSummary.vatRatePct,
              params.vatSummary.vatAmountVnd,
              params.vatSummary.grandTotalVnd,
              params.amountInWordsVi,
              series.provider,
              xmlObjectKey,
              pdfObjectKey,
              issuedAtIso,
            ],
          );
        } else {
          await tx.query<EInvoiceRow>(
            `
            INSERT INTO einvoices (
              id, series_id, order_id, order_code, rma_id, parent_einvoice_id,
              invoice_kind, form_code, symbol, invoice_number, status,
              buyer_type, buyer_tax_code, buyer_company_name, buyer_full_name, buyer_address, buyer_email,
              payment_method_label, currency,
              subtotal_before_vat_vnd, discount_total_vnd, shipping_fee_before_vat_vnd,
              vat_rate_pct, vat_amount_vnd, grand_total_vnd, amount_in_words_vi,
              provider, xml_object_key, pdf_object_key,
              adjustment_reason, issued_at
            )
            VALUES (
              $1::uuid, $2::uuid, $3::uuid, $4, $5::uuid, $6::uuid,
              $7, $8, $9, $10, 'ISSUED_XML',
              $11, $12, $13, $14, $15, $16,
              $17, 'VND',
              $18::bigint, $19::bigint, $20::bigint,
              $21::numeric, $22::bigint, $23::bigint, $24,
              $25, $26, $27,
              $28, $29::timestamptz
            )
            `,
            [
              einvoiceId,
              series.id,
              params.orderId,
              params.orderCode,
              params.rmaId,
              params.parentInvoice?.id ?? null,
              params.invoiceKind,
              series.form_code,
              series.symbol,
              invoiceNumber,
              params.buyer.buyerType,
              params.buyer.taxCode,
              params.buyer.companyName,
              params.buyer.fullName,
              params.buyer.address,
              params.buyer.email,
              params.paymentMethodLabel,
              params.vatSummary.subtotalBeforeVatVnd,
              params.vatSummary.discountTotalVnd,
              params.vatSummary.shippingFeeBeforeVatVnd,
              params.vatSummary.vatRatePct,
              params.vatSummary.vatAmountVnd,
              params.vatSummary.grandTotalVnd,
              params.amountInWordsVi,
              series.provider,
              xmlObjectKey,
              pdfObjectKey,
              params.adjustmentReason,
              issuedAtIso,
            ],
          );
        }

        // Insert immutable einvoice_items including 3-tier discount allocation columns (skip if draft already had them)
        const existingItemsCountRes = await tx.query<{ cnt: string | number }>(
          `SELECT COUNT(*)::int AS cnt FROM einvoice_items WHERE einvoice_id = $1::uuid`,
          [einvoiceId],
        );
        const insertedItems: EInvoiceItemDTO[] = [];
        if (Number(existingItemsCountRes.rows[0]?.cnt ?? 0) === 0) {
          for (let idx = 0; idx < params.vatSummary.items.length; idx += 1) {
            const line = params.vatSummary.items[idx]!;
            const itemId = randomUUID();
            const orderItemId = params.orderItemIds[idx] ?? null;
            const itemRes = await tx.query<EInvoiceItemRow>(
              `
              INSERT INTO einvoice_items (
                id, einvoice_id, line_no, order_item_id, sku_id, sku_code, item_name, unit_name, uom,
                qty, unit_price_before_vat_vnd, discount_allocated_vnd,
                voucher_discount_allocated_vnd, combo_discount_allocated_vnd, loyalty_discount_allocated_vnd,
                line_subtotal_before_vat_vnd, net_amount_before_vat_vnd,
                vat_rate_pct, vat_amount_vnd, line_total_vnd
              )
              VALUES (
                $1::uuid, $2::uuid, $3::int, $4, $5, $6, $7, $8, $9,
                $10::numeric, $11::bigint, $12::bigint,
                $13::bigint, $14::bigint, $15::bigint,
                $16::bigint, $17::bigint,
                $18::numeric, $19::bigint, $20::bigint
              )
              RETURNING *
              `,
              [
                itemId,
                einvoiceId,
                line.lineNo,
                orderItemId,
                line.skuId,
                line.skuCode,
                line.itemName,
                line.unitName,
                line.uom,
                line.qty,
                line.unitPriceBeforeVatVnd,
                line.discountAllocatedVnd,
                line.voucherDiscountAllocatedVnd,
                line.comboDiscountAllocatedVnd,
                line.loyaltyDiscountAllocatedVnd,
                line.lineSubtotalBeforeVatVnd,
                line.netAmountBeforeVatVnd,
                line.vatRatePct,
                line.vatAmountVnd,
                line.lineTotalVnd,
              ],
            );
            insertedItems.push(this.mapItemRow(itemRes.rows[0]!));
          }
        } else {
          const itemsMap = await this.fetchItemsByInvoiceIds(tx, [einvoiceId]);
          insertedItems.push(...(itemsMap.get(einvoiceId) ?? []));
        }

        return {
          alreadyIssued: false,
          series,
          einvoiceId,
          invoiceNumber,
          issuedAtIso,
          xmlObjectKey,
          pdfObjectKey,
          insertedItems,
        };
      });
    } catch (error: unknown) {
      const pgCode =
        error && typeof error === 'object' && 'code' in error
          ? String((error as { code?: unknown }).code ?? '')
          : '';
      if (pgCode === '23505') {
        const dupRow = params.rmaId
          ? (
              await this.db.query<EInvoiceRow>(
                `SELECT * FROM einvoices WHERE rma_id = $1::uuid AND invoice_kind = $2 LIMIT 1`,
                [params.rmaId, params.invoiceKind],
              )
            ).rows[0]
          : (
              await this.db.query<EInvoiceRow>(
                `SELECT * FROM einvoices WHERE order_id = $1::uuid AND invoice_kind = 'ORIGINAL' AND status <> 'CANCELLED' LIMIT 1`,
                [params.orderId],
              )
            ).rows[0];
        if (dupRow) {
          const itemsMap = await this.fetchItemsByInvoiceIds(this.db, [dupRow.id]);
          return this.mapInvoiceRow(dupRow, itemsMap.get(dupRow.id) ?? []);
        }
      }
      throw error;
    }

    if (allocated.alreadyIssued) {
      return allocated.dto;
    }

    const {
      series,
      einvoiceId,
      invoiceNumber,
      issuedAtIso,
      xmlObjectKey,
      pdfObjectKey,
      insertedItems,
    } = allocated;

    // PHASE 2: External I/O OUTSIDE any DB lock (TT 78 XML signing, T-VAN HTTP call, PDF render, MinIO upload)
    const adapter = this.providerRegistry.resolve(series.provider);
    const relatedInvoice =
      params.parentInvoice && params.invoiceKind !== EInvoiceKind.ORIGINAL
        ? {
            formCode: params.parentInvoice.form_code,
            symbol: params.parentInvoice.symbol,
            invoiceNumber: params.parentInvoice.invoice_number ?? '00000000',
            issuedDate: toIso(params.parentInvoice.issued_at ?? params.parentInvoice.created_at).slice(
              0,
              10,
            ),
            note: params.adjustmentReason ?? params.note ?? 'Điều chỉnh/thay thế theo NĐ 123',
          }
        : null;

    let signed: Awaited<ReturnType<typeof adapter.issueAndSign>>;
    try {
      signed = await adapter.issueAndSign({
        einvoiceId,
        orderId: params.orderId,
        orderCode: params.orderCode,
        invoiceKind: params.invoiceKind,
        formCode: series.form_code,
        symbol: series.symbol,
        invoiceNumber,
        issuedAtIso,
        paymentMethodLabel: params.paymentMethodLabel,
        seller: {
          legalName: series.seller_legal_name,
          taxCode: series.seller_tax_code,
          address: series.seller_address,
          bankAccount: series.seller_bank_account,
        },
        buyer: params.buyer,
        items: params.vatSummary.items,
        subtotalBeforeVatVnd: params.vatSummary.subtotalBeforeVatVnd,
        discountTotalVnd: params.vatSummary.discountTotalVnd,
        shippingFeeBeforeVatVnd: params.vatSummary.shippingFeeBeforeVatVnd,
        vatRatePct: params.vatSummary.vatRatePct,
        vatAmountVnd: params.vatSummary.vatAmountVnd,
        grandTotalVnd: params.vatSummary.grandTotalVnd,
        amountInWordsVi: params.amountInWordsVi,
        relatedInvoice,
        storefrontPublicUrl: this.config.storefrontPublicUrl,
      });

      if (signed.xmlContent) {
        await this.storage.putObject(
          xmlObjectKey,
          Buffer.from(signed.xmlContent, 'utf8'),
          'application/xml; charset=utf-8',
        );
      }
      if (signed.pdfBuffer) {
        await this.storage.putObject(pdfObjectKey, signed.pdfBuffer, 'application/pdf');
      }
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      await this.db.transaction(async (tx) => {
        await tx.query(
          `UPDATE einvoices SET adjustment_reason = $2, updated_at = NOW() WHERE id = $1::uuid AND status = 'ISSUED_XML'`,
          [einvoiceId, reason.slice(0, 500)],
        );
        await this.appendAuditLog(tx, {
          einvoiceId,
          action: 'CQT_SIGN_FAILED',
          fromStatus: EInvoiceStatus.ISSUED_XML,
          toStatus: EInvoiceStatus.ISSUED_XML,
          actorId: params.actorId,
          actorRole: params.actorRole,
          note: reason.slice(0, 500),
        });
      });
      throw error;
    }

    // PHASE 3: Short finalization transaction (NO sequence lock) -> CQT_SIGNED (immutable via PG Trigger) + Audit + Outbox
    const finalizedRow = await this.db.transaction(async (tx) => {
      const upd = await tx.query<EInvoiceRow>(
        `
        UPDATE einvoices
        SET
          status = 'CQT_SIGNED',
          cqt_code = $2,
          lookup_code = $3,
          provider = $4,
          provider_invoice_id = $5,
          xml_object_key = $6,
          pdf_object_key = $7,
          xml_sha256 = $8,
          cqt_signed_at = $9::timestamptz,
          updated_at = NOW()
        WHERE id = $1::uuid
        RETURNING *
        `,
        [
          einvoiceId,
          signed.cqtCode,
          signed.lookupCode,
          signed.provider,
          signed.providerInvoiceId,
          xmlObjectKey,
          pdfObjectKey,
          signed.xmlSha256,
          signed.cqtSignedAtIso,
        ],
      );
      const savedRow = upd.rows[0]!;

      // Record immutable audit trail: ISSUED_XML -> CQT_SIGNED
      await this.appendAuditLog(tx, {
        einvoiceId,
        action: 'ISSUE_AND_CQT_SIGN',
        fromStatus: params.existingDraftId ? EInvoiceStatus.DRAFT : EInvoiceStatus.ISSUED_XML,
        toStatus: EInvoiceStatus.CQT_SIGNED,
        actorId: params.actorId,
        actorRole: params.actorRole,
        xmlSha256: signed.xmlSha256,
        providerResponse: signed.rawResponse,
        note:
          params.note ??
          params.adjustmentReason ??
          `Cấp số ${series.symbol}-${invoiceNumber} và ký mã CQT ${signed.cqtCode}`,
      });

      // Transition parent invoice status (ADJUSTED / REPLACED) cleanly via trigger-approved lifecycle
      if (params.parentInvoice && params.invoiceKind !== EInvoiceKind.ORIGINAL) {
        const nextParentStatus =
          params.invoiceKind === EInvoiceKind.REPLACEMENT
            ? EInvoiceStatus.REPLACED
            : EInvoiceStatus.ADJUSTED;
        const parentReason =
          params.adjustmentReason ||
          `${params.invoiceKind === EInvoiceKind.REPLACEMENT ? 'Thay thế' : 'Điều chỉnh'} bởi HĐĐT ${series.symbol}-${invoiceNumber}`;

        await tx.query(
          `
          UPDATE einvoices
          SET status = $2, adjustment_reason = $3, updated_at = NOW()
          WHERE id = $1::uuid
          `,
          [params.parentInvoice.id, nextParentStatus, parentReason],
        );

        await this.appendAuditLog(tx, {
          einvoiceId: params.parentInvoice.id,
          action:
            nextParentStatus === EInvoiceStatus.REPLACED
              ? 'MARK_REPLACED'
              : 'MARK_ADJUSTED',
          fromStatus: params.parentInvoice.status,
          toStatus: nextParentStatus,
          actorId: params.actorId,
          actorRole: params.actorRole,
          xmlSha256: params.parentInvoice.xml_sha256,
          providerResponse: {
            childEinvoiceId: einvoiceId,
            childSymbol: series.symbol,
            childInvoiceNumber: invoiceNumber,
            rmaId: params.rmaId,
          },
          note: parentReason,
        });
      }

      // Enqueue transactional Outbox domain event (`einvoice.issued` or `einvoice.adjusted`)
      const pdfUrl = this.buildPdfUrl(einvoiceId);
      const xmlUrl = this.buildXmlUrl(einvoiceId);

      if (params.invoiceKind === EInvoiceKind.ORIGINAL) {
        await insertOutboxEvent(tx, {
          eventId: `einvoice.issued:${einvoiceId}`,
          eventType: EVENT_NAMES.EINVOICE_ISSUED,
          routingKey: EVENT_NAMES.EINVOICE_ISSUED,
          aggregateType: 'einvoice',
          aggregateId: einvoiceId,
          correlationId: params.correlationId,
          payload: {
            einvoiceId,
            orderId: params.orderId,
            orderCode: params.orderCode,
            invoiceKind: params.invoiceKind,
            formCode: series.form_code,
            symbol: series.symbol,
            invoiceNumber,
            cqtCode: signed.cqtCode,
            lookupCode: signed.lookupCode,
            buyerType: params.buyer.buyerType,
            buyerCompanyName: params.buyer.companyName,
            buyerFullName: params.buyer.fullName,
            buyerTaxCode: params.buyer.taxCode,
            buyerEmail: params.buyer.email,
            customerEmail: params.buyer.email,
            subtotalBeforeVatVnd: params.vatSummary.subtotalBeforeVatVnd,
            vatRatePct: params.vatSummary.vatRatePct,
            vatAmountVnd: params.vatSummary.vatAmountVnd,
            grandTotalVnd: params.vatSummary.grandTotalVnd,
            xmlSha256: signed.xmlSha256,
            pdfObjectKey,
            xmlObjectKey,
            pdfUrl,
            xmlUrl,
            issuedAt: issuedAtIso,
          },
        });
      } else if (params.parentInvoice) {
        const parentIssuedDate = toIso(
          params.parentInvoice.issued_at ?? params.parentInvoice.created_at,
        ).slice(0, 10);
        await insertOutboxEvent(tx, {
          eventId: `einvoice.adjusted:${einvoiceId}`,
          eventType: EVENT_NAMES.EINVOICE_ADJUSTED,
          routingKey: EVENT_NAMES.EINVOICE_ADJUSTED,
          aggregateType: 'einvoice',
          aggregateId: einvoiceId,
          correlationId: params.correlationId,
          payload: {
            einvoiceId,
            parentEinvoiceId: params.parentInvoice.id,
            parentSymbol: params.parentInvoice.symbol,
            parentInvoiceNumber: params.parentInvoice.invoice_number ?? '',
            parentIssuedDate,
            orderId: params.orderId,
            orderCode: params.orderCode,
            rmaId: params.rmaId,
            invoiceKind: params.invoiceKind,
            formCode: series.form_code,
            symbol: series.symbol,
            invoiceNumber,
            cqtCode: signed.cqtCode,
            lookupCode: signed.lookupCode,
            buyerCompanyName: params.buyer.companyName,
            buyerFullName: params.buyer.fullName,
            buyerTaxCode: params.buyer.taxCode,
            buyerEmail: params.buyer.email,
            customerEmail: params.buyer.email,
            adjustmentAmountVnd: params.vatSummary.grandTotalVnd,
            subtotalBeforeVatVnd: params.vatSummary.subtotalBeforeVatVnd,
            vatAmountVnd: params.vatSummary.vatAmountVnd,
            grandTotalVnd: params.vatSummary.grandTotalVnd,
            adjustmentReason:
              params.adjustmentReason || 'Điều chỉnh hóa đơn theo NĐ 123/2020/NĐ-CP',
            pdfUrl,
            xmlUrl,
            issuedAt: issuedAtIso,
          },
        });
      }

      if (params.parentInvoice) {
        savedRow.parent_symbol = params.parentInvoice.symbol;
        savedRow.parent_invoice_number = params.parentInvoice.invoice_number;
        savedRow.parent_issued_at =
          params.parentInvoice.issued_at ?? params.parentInvoice.created_at;
      }

      return savedRow;
    });

    return this.mapInvoiceRow(finalizedRow, insertedItems);
  }

  // ==========================================================================
  // 3. Auto-RMA Adjustment (`ADJUSTMENT_DECREASE` on partial RMA refund)
  // ==========================================================================

  async autoAdjustForRmaRefund(
    rawInput: AutoRmaAdjustmentInput,
    ctx: EInvoiceActorContext = {},
  ): Promise<{
    adjusted: boolean;
    reason?: string;
    einvoice: EInvoiceDTO | null;
  }> {
    const parsed = AutoRmaAdjustmentInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      this.logger.warn(
        { issues: parsed.error.issues },
        'Skipping auto RMA E-Invoice adjustment due to invalid payload',
      );
      return { adjusted: false, reason: 'INVALID_RMA_PAYLOAD', einvoice: null };
    }

    const input = parsed.data;

    // Idempotency check by (rma_id, ADJUSTMENT_DECREASE)
    const existingRmaAdj = await this.db.query<EInvoiceRow>(
      `
      SELECT c.*, p.symbol AS parent_symbol, p.invoice_number AS parent_invoice_number, p.issued_at AS parent_issued_at
      FROM einvoices c
      LEFT JOIN einvoices p ON p.id = c.parent_einvoice_id
      WHERE c.rma_id = $1::uuid AND c.invoice_kind = 'ADJUSTMENT_DECREASE'
      LIMIT 1
      `,
      [input.rmaId],
    );
    if (existingRmaAdj.rows[0]) {
      const itemsMap = await this.fetchItemsByInvoiceIds(this.db, [existingRmaAdj.rows[0].id]);
      return {
        adjusted: true,
        reason: 'IDEMPOTENT_REPLAY',
        einvoice: this.mapInvoiceRow(
          existingRmaAdj.rows[0],
          itemsMap.get(existingRmaAdj.rows[0].id) ?? [],
        ),
      };
    }

    // Find finalized ORIGINAL or REPLACEMENT parent E-Invoice for this order
    const parentRes = await this.db.query<EInvoiceRow>(
      `
      SELECT * FROM einvoices
      WHERE order_id = $1::uuid
        AND invoice_kind IN ('ORIGINAL', 'REPLACEMENT')
        AND status IN ('CQT_SIGNED', 'SENT_TO_BUYER', 'ADJUSTED')
      ORDER BY created_at DESC
      LIMIT 1
      `,
      [input.orderId],
    );
    const parent = parentRes.rows[0];
    if (!parent) {
      return { adjusted: false, reason: 'NO_FINALIZED_ORIGINAL_EINVOICE', einvoice: null };
    }

    // Build exact negative VAT lines matching refundAmountVnd with 0₫ variance!
    const rawRmaItems = input.rmaItems ?? [];
    const positiveLineInputs: VatLineInput[] =
      rawRmaItems.length > 0
        ? rawRmaItems.map((it) => {
            const qty = Math.max(1, it.qty);
            const grossUnit =
              it.refundLineVnd !== undefined
                ? Math.round(it.refundLineVnd / qty)
                : (it.netRefundableUnitVnd ?? it.unitPriceVnd ?? Math.round(input.refundAmountVnd / qty));
            return {
              skuCode: it.skuCode ?? null,
              itemName: `Điều chỉnh giảm trả hàng RMA: ${it.itemName || it.productName || 'Sản phẩm'}`,
              unitName: 'Chiếc',
              qty,
              unitPriceGrossVnd: grossUnit,
            };
          })
        : [
            {
              skuCode: null,
              itemName: `Điều chỉnh giảm do hoàn tiền RMA đơn ${parent.order_code}`,
              unitName: 'Đơn',
              qty: 1,
              unitPriceGrossVnd: input.refundAmountVnd,
            },
          ];

    const positiveSummary = calculateZeroVarianceVat({
      items: positiveLineInputs,
      shippingFeeGrossVnd: 0,
      targetGrandTotalVnd: input.refundAmountVnd,
      vatRatePct: Number(parent.vat_rate_pct),
    });
    const decreaseSummary = negateVatSummaryForDecreaseAdjustment(positiveSummary);
    const adjustmentReason =
      input.reason?.trim() ||
      `Điều chỉnh giảm giá trị hàng trả lại theo RMA ${input.rmaId.slice(0, 8).toUpperCase()} cho HĐĐT ${parent.symbol}-${parent.invoice_number}`;

    const created = await this.executeAtomicNumberedIssue({
      existingDraftId: null,
      seriesId: parent.series_id,
      orderId: parent.order_id,
      orderCode: input.orderCode ?? parent.order_code,
      rmaId: input.rmaId,
      parentInvoice: parent,
      invoiceKind: EInvoiceKind.ADJUSTMENT_DECREASE,
      buyer: {
        buyerType: parent.buyer_type,
        taxCode: parent.buyer_tax_code,
        companyName: parent.buyer_company_name,
        fullName: parent.buyer_full_name,
        address: parent.buyer_address,
        email: parent.buyer_email,
      },
      paymentMethodLabel: parent.payment_method_label,
      vatSummary: decreaseSummary,
      orderItemIds: rawRmaItems.map((it) => it.orderItemId ?? null),
      amountInWordsVi: numberToVietnameseDongWords(decreaseSummary.grandTotalVnd),
      adjustmentReason,
      note: adjustmentReason,
      actorId: input.actorId ?? ctx.actorId ?? 'SYSTEM_RMA',
      actorRole: ctx.actorRole ?? 'SYSTEM',
      correlationId: ctx.correlationId ?? `rma-einvoice-${input.rmaId}`,
    });

    return { adjusted: true, einvoice: created };
  }

  // ==========================================================================
  // 4. Admin Lifecycle Operations: Issue Draft, Adjust, Replace, Cancel 04/SS, Resend
  // ==========================================================================

  private async getInvoiceRowOrThrow(id: string): Promise<EInvoiceRow> {
    if (!UUID_REGEX.test(id.trim())) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'einvoiceId phải là UUID hợp lệ.',
      );
    }
    const res = await this.db.query<EInvoiceRow>(
      `
      SELECT e.*, p.symbol AS parent_symbol, p.invoice_number AS parent_invoice_number, p.issued_at AS parent_issued_at
      FROM einvoices e
      LEFT JOIN einvoices p ON p.id = e.parent_einvoice_id
      WHERE e.id = $1::uuid
      LIMIT 1
      `,
      [id.trim()],
    );
    if (!res.rows[0]) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy hóa đơn điện tử "${id}".`,
      );
    }
    return res.rows[0];
  }

  async issueDraftById(
    id: string,
    rawBody: unknown,
    ctx: EInvoiceActorContext = {},
  ): Promise<EInvoiceDTO> {
    const row = await this.getInvoiceRowOrThrow(id);
    if (FINALIZED_EINVOICE_STATUSES.includes(row.status)) {
      throw new PaymentApiException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `HĐĐT ${row.symbol}-${row.invoice_number ?? ''} đã ở trạng thái ${row.status} và không thể phát hành lại (TAX_DOCUMENT_IMMUTABLE).`,
      );
    }

    const parsed = AdminIssueEInvoiceSchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Thông số phát hành HĐĐT không hợp lệ.',
        { issues: parsed.error.issues },
      );
    }

    return this.issueForOrder(
      {
        orderId: row.order_id,
        orderCode: row.order_code,
        seriesId: parsed.data.seriesId ?? row.series_id,
        vatRatePct: parsed.data.vatRatePct ?? Number(row.vat_rate_pct),
        buyerVatInfo: parsed.data.buyerVatInfo ?? {
          buyerType: row.buyer_type,
          taxCode: row.buyer_tax_code,
          companyName: row.buyer_company_name,
          fullName: row.buyer_full_name,
          taxAddress: row.buyer_address,
          invoiceEmail: row.buyer_email,
        },
        note: parsed.data.note,
      },
      ctx,
    );
  }

  async adjustEInvoice(
    parentId: string,
    rawBody: unknown,
    ctx: EInvoiceActorContext = {},
  ): Promise<EInvoiceDTO> {
    const parent = await this.getInvoiceRowOrThrow(parentId);
    if (
      parent.status !== EInvoiceStatus.CQT_SIGNED &&
      parent.status !== EInvoiceStatus.SENT_TO_BUYER &&
      parent.status !== EInvoiceStatus.ADJUSTED
    ) {
      throw new PaymentApiException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `Chỉ có thể lập HĐĐT điều chỉnh cho hóa đơn ở trạng thái CQT_SIGNED / SENT_TO_BUYER / ADJUSTED (hiện tại: ${parent.status}).`,
      );
    }

    const parsed = AdminAdjustEInvoiceSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu lập HĐĐT điều chỉnh không hợp lệ.',
        { issues: parsed.error.issues },
      );
    }

    const input = parsed.data;
    const kind: EInvoiceKind =
      input.invoiceKind ??
      (input.direction === 'INCREASE'
        ? EInvoiceKind.ADJUSTMENT_INCREASE
        : EInvoiceKind.ADJUSTMENT_DECREASE);
    const isDecrease = kind === EInvoiceKind.ADJUSTMENT_DECREASE;
    const vatRatePct = Number(parent.vat_rate_pct);

    const vatLineInputs: VatLineInput[] =
      input.items && input.items.length > 0
        ? input.items.map((it) => {
            const absQty = Math.max(1, Math.abs(it.qty));
            const grossTotal =
              it.grossAmountVnd !== undefined
                ? Math.abs(it.grossAmountVnd)
                : it.unitPriceBeforeVatVnd !== undefined
                  ? Math.round(Math.abs(it.unitPriceBeforeVatVnd) * absQty * (1 + vatRatePct / 100))
                  : 0;
            return {
              skuCode: it.skuCode ?? null,
              itemName: it.itemName,
              unitName: it.unit || 'Chiếc',
              qty: absQty,
              unitPriceGrossVnd: Math.round(grossTotal / absQty),
            };
          })
        : [
            {
              skuCode: null,
              itemName: `${isDecrease ? 'Điều chỉnh giảm' : 'Điều chỉnh tăng'}: ${input.reason}`,
              unitName: 'Đơn',
              qty: 1,
              unitPriceGrossVnd:
                input.adjustmentAmountVnd ?? Math.abs(Number(parent.grand_total_vnd)),
            },
          ];

    const targetGrandPositive =
      input.adjustmentAmountVnd ??
      vatLineInputs.reduce((acc, l) => acc + l.qty * l.unitPriceGrossVnd, 0);

    if (targetGrandPositive <= 0) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Số tiền điều chỉnh hóa đơn phải lớn hơn 0₫.',
      );
    }

    const positiveSummary = calculateZeroVarianceVat({
      items: vatLineInputs,
      shippingFeeGrossVnd: 0,
      targetGrandTotalVnd: targetGrandPositive,
      vatRatePct,
    });
    const finalSummary = isDecrease
      ? negateVatSummaryForDecreaseAdjustment(positiveSummary)
      : positiveSummary;

    return this.executeAtomicNumberedIssue({
      existingDraftId: null,
      seriesId: input.seriesId ?? parent.series_id,
      orderId: parent.order_id,
      orderCode: parent.order_code,
      rmaId: input.rmaId && UUID_REGEX.test(input.rmaId) ? input.rmaId : null,
      parentInvoice: parent,
      invoiceKind: kind,
      buyer: {
        buyerType: parent.buyer_type,
        taxCode: parent.buyer_tax_code,
        companyName: parent.buyer_company_name,
        fullName: parent.buyer_full_name,
        address: parent.buyer_address,
        email: parent.buyer_email,
      },
      paymentMethodLabel: parent.payment_method_label,
      vatSummary: finalSummary,
      orderItemIds: (input.items ?? []).map((it) => it.orderItemId ?? null),
      amountInWordsVi: numberToVietnameseDongWords(finalSummary.grandTotalVnd),
      adjustmentReason: input.reason,
      note: input.note ?? input.reason,
      actorId: ctx.actorId ?? 'SUPER_ADMIN',
      actorRole: ctx.actorRole ?? 'SUPER_ADMIN',
      correlationId: ctx.correlationId ?? `adjust-${parent.id}`,
    });
  }

  async replaceEInvoice(
    parentId: string,
    rawBody: unknown,
    ctx: EInvoiceActorContext = {},
  ): Promise<EInvoiceDTO> {
    const parent = await this.getInvoiceRowOrThrow(parentId);
    if (
      parent.status !== EInvoiceStatus.CQT_SIGNED &&
      parent.status !== EInvoiceStatus.SENT_TO_BUYER &&
      parent.status !== EInvoiceStatus.ADJUSTED
    ) {
      throw new PaymentApiException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `Không thể lập HĐĐT thay thế cho hóa đơn ở trạng thái ${parent.status}.`,
      );
    }

    const parsed = AdminReplaceEInvoiceSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu lập HĐĐT thay thế không hợp lệ.',
        { issues: parsed.error.issues },
      );
    }
    const input = parsed.data;
    const vatRatePct = input.vatRatePct ?? Number(parent.vat_rate_pct);

    const parentItemsMap = await this.fetchItemsByInvoiceIds(this.db, [parent.id]);
    const parentItems = parentItemsMap.get(parent.id) ?? [];

    const vatLineInputs: VatLineInput[] =
      input.items && input.items.length > 0
        ? input.items.map((it) => ({
            skuCode: it.skuCode ?? null,
            itemName: it.itemName,
            unitName: it.unit || 'Chiếc',
            qty: it.qty,
            unitPriceGrossVnd: Math.round(it.grossAmountVnd / Math.max(1, it.qty)),
            lineDiscountGrossVnd: it.discountVnd,
          }))
        : parentItems.length > 0
          ? parentItems.map((it) => ({
              skuCode: it.skuCode ?? null,
              itemName: it.itemName,
              unitName: it.unit,
              qty: Math.max(1, Math.abs(it.qty)),
              unitPriceGrossVnd: Math.round(Math.abs(it.lineTotalVnd) / Math.max(1, Math.abs(it.qty))),
            }))
          : [
              {
                skuCode: null,
                itemName: `Thay thế đơn hàng ${parent.order_code}`,
                unitName: 'Đơn',
                qty: 1,
                unitPriceGrossVnd: Math.abs(Number(parent.grand_total_vnd)),
              },
            ];

    const buyer = input.buyerVatInfo;
    const normalizedTaxCode =
      buyer?.taxCode !== undefined
        ? buyer.taxCode
          ? normalizeVietnamTaxCode(buyer.taxCode)
          : null
        : parent.buyer_tax_code;

    const vatSummary = calculateZeroVarianceVat({
      items: vatLineInputs,
      shippingFeeGrossVnd:
        input.items && input.items.length > 0
          ? 0
          : Math.round(
              Number(parent.shipping_fee_before_vat_vnd) * (1 + Number(parent.vat_rate_pct) / 100),
            ),
      targetGrandTotalVnd:
        input.items && input.items.length > 0
          ? undefined
          : Math.abs(Number(parent.grand_total_vnd)),
      vatRatePct,
    });

    return this.executeAtomicNumberedIssue({
      existingDraftId: null,
      seriesId: input.seriesId ?? parent.series_id,
      orderId: parent.order_id,
      orderCode: parent.order_code,
      rmaId: null,
      parentInvoice: parent,
      invoiceKind: EInvoiceKind.REPLACEMENT,
      buyer: {
        buyerType: buyer?.buyerType ?? parent.buyer_type,
        taxCode: normalizedTaxCode,
        companyName:
          buyer?.companyName !== undefined
            ? buyer.companyName?.trim() || null
            : parent.buyer_company_name,
        fullName: buyer?.fullName?.trim() || parent.buyer_full_name,
        address: buyer?.taxAddress?.trim() || parent.buyer_address,
        email: buyer?.invoiceEmail?.trim() || parent.buyer_email,
      },
      paymentMethodLabel: parent.payment_method_label,
      vatSummary,
      orderItemIds: (input.items ?? []).map((it) => it.orderItemId ?? null),
      amountInWordsVi: numberToVietnameseDongWords(vatSummary.grandTotalVnd),
      adjustmentReason: input.reason,
      note: input.note ?? input.reason,
      actorId: ctx.actorId ?? 'SUPER_ADMIN',
      actorRole: ctx.actorRole ?? 'SUPER_ADMIN',
      correlationId: ctx.correlationId ?? `replace-${parent.id}`,
    });
  }

  async cancelEInvoice(
    id: string,
    rawBody: unknown,
    ctx: EInvoiceActorContext = {},
  ): Promise<EInvoiceDTO> {
    const row = await this.getInvoiceRowOrThrow(id);
    if (
      row.status === EInvoiceStatus.CANCELLED ||
      row.status === EInvoiceStatus.REPLACED
    ) {
      throw new PaymentApiException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `HĐĐT đã ở trạng thái kết thúc (${row.status}) và không thể hủy thêm lần nữa (TAX_DOCUMENT_IMMUTABLE).`,
      );
    }

    const parsed = AdminCancelEInvoiceSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Cần cung cấp lý do hủy hợp lệ để lập Thông báo sai sót Mẫu 04/SS-HĐĐT.',
        { issues: parsed.error.issues },
      );
    }

    const input = parsed.data;
    const cancelledAtIso = new Date().toISOString();
    const form04ssRef =
      input.form04ssRef?.trim() ||
      `04SS-${cancelledAtIso.slice(0, 4)}-${randomUUID().slice(0, 8).toUpperCase()}`;

    const adapter = this.providerRegistry.resolve(row.provider);
    const providerAck = await adapter.cancelWithForm04SS({
      einvoiceId: row.id,
      providerInvoiceId: row.provider_invoice_id,
      formCode: row.form_code,
      symbol: row.symbol,
      invoiceNumber: row.invoice_number ?? '00000000',
      cqtCode: row.cqt_code,
      form04ssRef,
      reason: input.reason,
      cancelledAtIso,
    });

    const updated = await this.db.transaction(async (tx) => {
      const updRes = await tx.query<EInvoiceRow>(
        `
        UPDATE einvoices
        SET status = 'CANCELLED', form_04ss_ref = $2, adjustment_reason = $3, updated_at = NOW()
        WHERE id = $1::uuid
        RETURNING *
        `,
        [row.id, form04ssRef, input.reason],
      );

      await this.appendAuditLog(tx, {
        einvoiceId: row.id,
        action: 'CANCEL_FORM_04SS',
        fromStatus: row.status,
        toStatus: EInvoiceStatus.CANCELLED,
        actorId: ctx.actorId ?? 'SUPER_ADMIN',
        actorRole: ctx.actorRole ?? 'SUPER_ADMIN',
        xmlSha256: row.xml_sha256,
        providerResponse: providerAck.rawResponse,
        note: `Hủy HĐĐT theo Mẫu 04/SS-HĐĐT (${form04ssRef}): ${input.reason}`,
      });

      await insertOutboxEvent(tx, {
        eventId: `einvoice.cancelled:${row.id}:${form04ssRef}`,
        eventType: EVENT_NAMES.EINVOICE_CANCELLED,
        routingKey: EVENT_NAMES.EINVOICE_CANCELLED,
        aggregateType: 'einvoice',
        aggregateId: row.id,
        correlationId: ctx.correlationId ?? `cancel-${row.id}`,
        payload: {
          einvoiceId: row.id,
          orderId: row.order_id,
          orderCode: row.order_code,
          formCode: row.form_code,
          symbol: row.symbol,
          invoiceNumber: row.invoice_number ?? '00000000',
          cqtCode: row.cqt_code,
          form04ssRef,
          buyerEmail: row.buyer_email,
          reason: input.reason,
          cancelledBy: ctx.actorId ?? 'SUPER_ADMIN',
          cancelledAt: cancelledAtIso,
        },
      });

      return updRes.rows[0]!;
    });

    const itemsMap = await this.fetchItemsByInvoiceIds(this.db, [updated.id]);
    return this.mapInvoiceRow(updated, itemsMap.get(updated.id) ?? []);
  }

  async resendEInvoiceEmail(
    id: string,
    ctx: EInvoiceActorContext = {},
  ): Promise<{ resent: true; einvoice: EInvoiceDTO }> {
    const row = await this.getInvoiceRowOrThrow(id);
    if (
      row.status !== EInvoiceStatus.CQT_SIGNED &&
      row.status !== EInvoiceStatus.SENT_TO_BUYER &&
      row.status !== EInvoiceStatus.ADJUSTED
    ) {
      throw new PaymentApiException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `HĐĐT ở trạng thái ${row.status} không thể gửi lại email cho người mua.`,
      );
    }

    const nextStatus =
      row.status === EInvoiceStatus.CQT_SIGNED ? EInvoiceStatus.SENT_TO_BUYER : row.status;
    const sentAtIso = new Date().toISOString();

    const updated = await this.db.transaction(async (tx) => {
      const updRes = await tx.query<EInvoiceRow>(
        `
        UPDATE einvoices
        SET status = $2, sent_at = $3::timestamptz, updated_at = NOW()
        WHERE id = $1::uuid
        RETURNING *
        `,
        [row.id, nextStatus, sentAtIso],
      );

      await this.appendAuditLog(tx, {
        einvoiceId: row.id,
        action: 'RESEND_EMAIL_BUYER',
        fromStatus: row.status,
        toStatus: nextStatus,
        actorId: ctx.actorId ?? 'STAFF',
        actorRole: ctx.actorRole ?? null,
        xmlSha256: row.xml_sha256,
        providerResponse: { buyerEmail: row.buyer_email, sentAt: sentAtIso },
        note: `Gửi email HĐĐT tới ${row.buyer_email}`,
      });

      const pdfUrl = this.buildPdfUrl(row.id);
      const xmlUrl = this.buildXmlUrl(row.id);
      if (row.invoice_kind === EInvoiceKind.ORIGINAL || !row.parent_einvoice_id) {
        await insertOutboxEvent(tx, {
          eventId: `einvoice.issued:resend:${row.id}:${Date.now()}`,
          eventType: EVENT_NAMES.EINVOICE_ISSUED,
          routingKey: EVENT_NAMES.EINVOICE_ISSUED,
          aggregateType: 'einvoice',
          aggregateId: row.id,
          correlationId: ctx.correlationId ?? `resend-${row.id}`,
          payload: {
            einvoiceId: row.id,
            orderId: row.order_id,
            orderCode: row.order_code,
            invoiceKind: row.invoice_kind,
            formCode: row.form_code,
            symbol: row.symbol,
            invoiceNumber: row.invoice_number ?? '00000000',
            cqtCode: row.cqt_code ?? '',
            lookupCode: row.lookup_code ?? undefined,
            buyerType: row.buyer_type,
            buyerCompanyName: row.buyer_company_name,
            buyerFullName: row.buyer_full_name,
            buyerTaxCode: row.buyer_tax_code,
            buyerEmail: row.buyer_email,
            customerEmail: row.buyer_email,
            subtotalBeforeVatVnd: Number(row.subtotal_before_vat_vnd),
            vatRatePct: Number(row.vat_rate_pct),
            vatAmountVnd: Number(row.vat_amount_vnd),
            grandTotalVnd: Number(row.grand_total_vnd),
            xmlSha256: row.xml_sha256 ?? undefined,
            pdfObjectKey: row.pdf_object_key,
            xmlObjectKey: row.xml_object_key,
            pdfUrl,
            xmlUrl,
            issuedAt: toIso(row.issued_at ?? row.created_at),
          },
        });
      } else {
        await insertOutboxEvent(tx, {
          eventId: `einvoice.adjusted:resend:${row.id}:${Date.now()}`,
          eventType: EVENT_NAMES.EINVOICE_ADJUSTED,
          routingKey: EVENT_NAMES.EINVOICE_ADJUSTED,
          aggregateType: 'einvoice',
          aggregateId: row.id,
          correlationId: ctx.correlationId ?? `resend-${row.id}`,
          payload: {
            einvoiceId: row.id,
            parentEinvoiceId: row.parent_einvoice_id,
            parentSymbol: row.parent_symbol ?? row.symbol,
            parentInvoiceNumber: row.parent_invoice_number ?? '',
            parentIssuedDate: toIso(row.parent_issued_at ?? row.created_at).slice(0, 10),
            orderId: row.order_id,
            orderCode: row.order_code,
            rmaId: row.rma_id,
            invoiceKind: row.invoice_kind,
            formCode: row.form_code,
            symbol: row.symbol,
            invoiceNumber: row.invoice_number ?? '00000000',
            cqtCode: row.cqt_code ?? '',
            lookupCode: row.lookup_code ?? undefined,
            buyerCompanyName: row.buyer_company_name,
            buyerFullName: row.buyer_full_name,
            buyerTaxCode: row.buyer_tax_code,
            buyerEmail: row.buyer_email,
            customerEmail: row.buyer_email,
            adjustmentAmountVnd: Number(row.grand_total_vnd),
            subtotalBeforeVatVnd: Number(row.subtotal_before_vat_vnd),
            vatAmountVnd: Number(row.vat_amount_vnd),
            grandTotalVnd: Number(row.grand_total_vnd),
            adjustmentReason: row.adjustment_reason ?? 'Điều chỉnh HĐĐT',
            pdfUrl,
            xmlUrl,
            issuedAt: toIso(row.issued_at ?? row.created_at),
          },
        });
      }

      return updRes.rows[0]!;
    });

    const itemsMap = await this.fetchItemsByInvoiceIds(this.db, [updated.id]);
    return {
      resent: true,
      einvoice: this.mapInvoiceRow(updated, itemsMap.get(updated.id) ?? []),
    };
  }

  // ==========================================================================
  // 5. Read / Query / Binary PDF & XML / Bulk Export / Audit Logs
  // ==========================================================================

  async getById(id: string): Promise<EInvoiceDTO> {
    const row = await this.getInvoiceRowOrThrow(id);
    const itemsMap = await this.fetchItemsByInvoiceIds(this.db, [row.id]);
    return this.mapInvoiceRow(row, itemsMap.get(row.id) ?? []);
  }

  async getByOrderCode(orderCodeOrId: string): Promise<EInvoiceDTO[]> {
    const trimmed = orderCodeOrId.trim();
    const res = UUID_REGEX.test(trimmed)
      ? await this.db.query<EInvoiceRow>(
          `
          SELECT e.*, p.symbol AS parent_symbol, p.invoice_number AS parent_invoice_number, p.issued_at AS parent_issued_at
          FROM einvoices e
          LEFT JOIN einvoices p ON p.id = e.parent_einvoice_id
          WHERE e.order_id = $1::uuid
          ORDER BY e.created_at ASC
          `,
          [trimmed],
        )
      : await this.db.query<EInvoiceRow>(
          `
          SELECT e.*, p.symbol AS parent_symbol, p.invoice_number AS parent_invoice_number, p.issued_at AS parent_issued_at
          FROM einvoices e
          LEFT JOIN einvoices p ON p.id = e.parent_einvoice_id
          WHERE e.order_code = $1
          ORDER BY e.created_at ASC
          `,
          [trimmed],
        );

    const ids = res.rows.map((r) => r.id);
    const itemsMap = await this.fetchItemsByInvoiceIds(this.db, ids);
    return res.rows.map((r) => this.mapInvoiceRow(r, itemsMap.get(r.id) ?? []));
  }

  async listAdminEInvoices(
    rawQuery: Record<string, unknown>,
  ): Promise<AdminEInvoicesListResult> {
    const parsed = AdminEInvoicesQuerySchema.safeParse(rawQuery);
    const query = parsed.success ? parsed.data : {};

    const clauses: string[] = [];
    const params: unknown[] = [];

    if (query.orderCode && query.orderCode.trim()) {
      params.push(`%${query.orderCode.trim()}%`);
      clauses.push(`e.order_code ILIKE $${params.length}`);
    }
    if (query.status) {
      params.push(query.status);
      clauses.push(`e.status = $${params.length}`);
    }
    if (query.invoiceKind) {
      params.push(query.invoiceKind);
      clauses.push(`e.invoice_kind = $${params.length}`);
    }
    if (query.buyerTaxCode && query.buyerTaxCode.trim()) {
      params.push(`%${normalizeVietnamTaxCode(query.buyerTaxCode)}%`);
      clauses.push(`COALESCE(e.buyer_tax_code, '') ILIKE $${params.length}`);
    }
    if (query.symbol && query.symbol.trim()) {
      params.push(query.symbol.trim().toUpperCase());
      clauses.push(`e.symbol = $${params.length}`);
    }
    if (query.q && query.q.trim()) {
      params.push(`%${query.q.trim()}%`);
      clauses.push(
        `(e.order_code ILIKE $${params.length} OR COALESCE(e.invoice_number, '') ILIKE $${params.length} OR COALESCE(e.cqt_code, '') ILIKE $${params.length} OR COALESCE(e.buyer_tax_code, '') ILIKE $${params.length} OR COALESCE(e.buyer_company_name, '') ILIKE $${params.length} OR e.buyer_full_name ILIKE $${params.length})`,
      );
    }
    if (query.dateFrom && query.dateFrom.trim()) {
      const d = new Date(query.dateFrom.trim());
      if (Number.isFinite(d.getTime())) {
        params.push(d.toISOString());
        clauses.push(`COALESCE(e.issued_at, e.created_at) >= $${params.length}::timestamptz`);
      }
    }
    if (query.dateTo && query.dateTo.trim()) {
      const rawTo = query.dateTo.trim();
      const d = /^\d{4}-\d{2}-\d{2}$/.test(rawTo)
        ? new Date(`${rawTo}T23:59:59.999Z`)
        : new Date(rawTo);
      if (Number.isFinite(d.getTime())) {
        params.push(d.toISOString());
        clauses.push(`COALESCE(e.issued_at, e.created_at) <= $${params.length}::timestamptz`);
      }
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(200, Math.max(1, query.limit ?? 20));
    const offset = (page - 1) * limit;

    const [countRes, rowsRes, summaryRes] = await Promise.all([
      this.db.query<{ total: string | number }>(
        `SELECT COUNT(*)::int AS total FROM einvoices e ${whereSql}`,
        params,
      ),
      this.db.query<EInvoiceRow>(
        `
        SELECT e.*, p.symbol AS parent_symbol, p.invoice_number AS parent_invoice_number, p.issued_at AS parent_issued_at
        FROM einvoices e
        LEFT JOIN einvoices p ON p.id = e.parent_einvoice_id
        ${whereSql}
        ORDER BY e.created_at DESC
        LIMIT $${params.length + 1}::int OFFSET $${params.length + 2}::int
        `,
        [...params, limit, offset],
      ),
      this.db.query<{
        total_count: string | number;
        cqt_signed_count: string | number;
        sent_count: string | number;
        adjusted_count: string | number;
        cancelled_count: string | number;
        total_grand_vnd: string | number | bigint;
        total_vat_vnd: string | number | bigint;
      }>(
        `
        SELECT
          COUNT(*)::int AS total_count,
          COUNT(*) FILTER (WHERE status = 'CQT_SIGNED')::int AS cqt_signed_count,
          COUNT(*) FILTER (WHERE status = 'SENT_TO_BUYER')::int AS sent_count,
          COUNT(*) FILTER (WHERE status = 'ADJUSTED')::int AS adjusted_count,
          COUNT(*) FILTER (WHERE status = 'CANCELLED')::int AS cancelled_count,
          COALESCE(SUM(grand_total_vnd) FILTER (WHERE status NOT IN ('CANCELLED', 'REPLACED')), 0)::bigint AS total_grand_vnd,
          COALESCE(SUM(vat_amount_vnd) FILTER (WHERE status NOT IN ('CANCELLED', 'REPLACED')), 0)::bigint AS total_vat_vnd
        FROM einvoices
        `,
      ),
    ]);

    const ids = rowsRes.rows.map((r) => r.id);
    const itemsMap = await this.fetchItemsByInvoiceIds(this.db, ids);
    const total = Number(countRes.rows[0]?.total ?? 0);
    const sum = summaryRes.rows[0];

    return {
      items: rowsRes.rows.map((r) => this.mapInvoiceRow(r, itemsMap.get(r.id) ?? [])),
      pagination: {
        page,
        limit,
        total,
        totalPages: total === 0 ? 0 : Math.ceil(total / limit),
      },
      summary: {
        totalCount: Number(sum?.total_count ?? 0),
        cqtSignedCount: Number(sum?.cqt_signed_count ?? 0),
        sentToBuyerCount: Number(sum?.sent_count ?? 0),
        adjustedCount: Number(sum?.adjusted_count ?? 0),
        cancelledCount: Number(sum?.cancelled_count ?? 0),
        totalGrandVnd: Number(sum?.total_grand_vnd ?? 0),
        totalVatVnd: Number(sum?.total_vat_vnd ?? 0),
      },
    };
  }

  async getAuditLogs(einvoiceId: string): Promise<EInvoiceAuditLogDTO[]> {
    await this.getInvoiceRowOrThrow(einvoiceId);
    const res = await this.db.query<EInvoiceAuditLogRow>(
      `
      SELECT * FROM einvoice_audit_logs
      WHERE einvoice_id = $1::uuid
      ORDER BY created_at ASC
      `,
      [einvoiceId.trim()],
    );
    return res.rows.map((r) => this.mapAuditRow(r));
  }

  async getEInvoiceXml(id: string): Promise<{ xml: string; filename: string; sha256: string }> {
    const row = await this.getInvoiceRowOrThrow(id);
    if (!row.xml_object_key || !row.invoice_number) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        'HĐĐT chưa có tệp XML chuẩn TT 78 đã ký.',
      );
    }

    const stored = await this.storage.getObject(row.xml_object_key);
    if (!stored) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy tệp XML "${row.xml_object_key}" trong kho lưu trữ chứng từ.`,
      );
    }

    const xml = stored.buffer.toString('utf8');
    const validation = validateTT78Xml(xml, { invoiceKind: row.invoice_kind });
    if (!validation.valid) {
      this.logger.warn(
        { einvoiceId: row.id, errors: validation.errors },
        'Stored E-Invoice XML validation warning',
      );
    }

    return {
      xml,
      filename: `${row.symbol}-${row.invoice_number}.xml`,
      sha256: row.xml_sha256 ?? '',
    };
  }

  async getEInvoicePdf(id: string): Promise<{ buffer: Buffer; filename: string }> {
    const row = await this.getInvoiceRowOrThrow(id);
    if (!row.pdf_object_key || !row.invoice_number) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        'HĐĐT chưa có bản thể hiện PDF.',
      );
    }

    const stored = await this.storage.getObject(row.pdf_object_key);
    if (stored && stored.buffer.length > 0) {
      return {
        buffer: stored.buffer,
        filename: `${row.symbol}-${row.invoice_number}.pdf`,
      };
    }

    // Deterministic fallback regeneration from immutable DB snapshot
    const seriesRes = await this.db.query<EInvoiceSeriesRow>(
      `SELECT * FROM einvoice_series WHERE id = $1::uuid LIMIT 1`,
      [row.series_id],
    );
    const series = seriesRes.rows[0];
    const itemsMap = await this.fetchItemsByInvoiceIds(this.db, [row.id]);
    const items = itemsMap.get(row.id) ?? [];
    const lookupCode = row.lookup_code ?? 'LOOKUP';
    const cqtCode = row.cqt_code ?? 'PENDING';

    const pdf = buildVietnamEInvoicePdf({
      invoiceKind: row.invoice_kind,
      formCode: row.form_code,
      symbol: row.symbol,
      invoiceNumber: row.invoice_number,
      issuedAtIso: toIso(row.issued_at ?? row.created_at),
      orderCode: row.order_code,
      cqtCode,
      lookupCode,
      provider: row.provider,
      sellerLegalName:
        series?.seller_legal_name ?? resolveEInvoiceConfig(this.config).sellerLegalName,
      sellerTaxCode: series?.seller_tax_code ?? resolveEInvoiceConfig(this.config).sellerTaxCode,
      sellerAddress: series?.seller_address ?? resolveEInvoiceConfig(this.config).sellerAddress,
      sellerBankAccount: series?.seller_bank_account ?? null,
      buyerType: row.buyer_type,
      buyerCompanyName: row.buyer_company_name,
      buyerFullName: row.buyer_full_name,
      buyerTaxCode: row.buyer_tax_code,
      buyerAddress: row.buyer_address,
      buyerEmail: row.buyer_email,
      paymentMethodLabel: row.payment_method_label,
      subtotalBeforeVatVnd: Number(row.subtotal_before_vat_vnd),
      discountTotalVnd: Number(row.discount_total_vnd),
      shippingFeeBeforeVatVnd: Number(row.shipping_fee_before_vat_vnd),
      vatRatePct: Number(row.vat_rate_pct),
      vatAmountVnd: Number(row.vat_amount_vnd),
      grandTotalVnd: Number(row.grand_total_vnd),
      amountInWordsVi:
        row.amount_in_words_vi || numberToVietnameseDongWords(Number(row.grand_total_vnd)),
      parentRef: row.parent_symbol
        ? {
            symbol: row.parent_symbol,
            invoiceNumber: row.parent_invoice_number ?? '',
            issuedDate: toIso(row.parent_issued_at ?? row.created_at).slice(0, 10),
            reason: row.adjustment_reason,
          }
        : null,
      qrLookupUrl: `${this.config.storefrontPublicUrl}/don-hang/${encodeURIComponent(row.order_code)}?einvoiceLookup=${encodeURIComponent(lookupCode)}`,
      xmlSha256: row.xml_sha256 ?? '',
      items: items.map((it) => ({
        lineNo: it.lineNumber,
        itemName: it.itemName,
        unitName: it.unit,
        qty: it.qty,
        unitPriceBeforeVatVnd: it.unitPriceBeforeVatVnd,
        discountAllocatedVnd: it.discountAllocatedVnd,
        lineSubtotalBeforeVatVnd: it.subtotalBeforeVatVnd,
        vatRatePct: it.vatRatePct,
        vatAmountVnd: it.vatAmountVnd,
        lineTotalVnd: it.lineTotalVnd,
      })),
    });

    await this.storage.putObject(row.pdf_object_key, pdf, 'application/pdf').catch(() => undefined);
    return {
      buffer: pdf,
      filename: `${row.symbol}-${row.invoice_number}.pdf`,
    };
  }

  async exportTaxDeclarationBundle(rawQuery: Record<string, unknown>): Promise<{
    generatedAt: string;
    totalInvoices: number;
    totalSubtotalBeforeVatVnd: number;
    totalVatAmountVnd: number;
    totalGrandTotalVnd: number;
    invoices: Array<EInvoiceDTO & { xmlContent: string | null }>;
  }> {
    const list = await this.listAdminEInvoices({ ...rawQuery, page: 1, limit: 200 });
    const invoicesWithXml: Array<EInvoiceDTO & { xmlContent: string | null }> = [];

    for (const inv of list.items) {
      let xmlContent: string | null = null;
      if (inv.xmlObjectKey) {
        const stored = await this.storage.getObject(inv.xmlObjectKey);
        xmlContent = stored ? stored.buffer.toString('utf8') : null;
      }
      invoicesWithXml.push({ ...inv, xmlContent });
    }

    const activeSet = invoicesWithXml.filter(
      (i) => i.status !== EInvoiceStatus.CANCELLED && i.status !== EInvoiceStatus.REPLACED,
    );

    return {
      generatedAt: new Date().toISOString(),
      totalInvoices: invoicesWithXml.length,
      totalSubtotalBeforeVatVnd: activeSet.reduce((s, i) => s + i.subtotalBeforeVatVnd, 0),
      totalVatAmountVnd: activeSet.reduce((s, i) => s + i.vatAmountVnd, 0),
      totalGrandTotalVnd: activeSet.reduce((s, i) => s + i.grandTotalVnd, 0),
      invoices: invoicesWithXml,
    };
  }

  /**
   * API-level Hard System Invariant #3 guard (in addition to PostgreSQL `trg_einvoices_immutable`).
   */
  async rejectDirectMutation(id: string, operation: 'UPDATE' | 'DELETE'): Promise<never> {
    const row = UUID_REGEX.test(id.trim())
      ? (
          await this.db.query<{ status: string; symbol: string; invoice_number: string | null }>(
            `SELECT status, symbol, invoice_number FROM einvoices WHERE id = $1::uuid LIMIT 1`,
            [id.trim()],
          )
        ).rows[0]
      : undefined;

    throw new PaymentApiException(
      HttpStatus.CONFLICT,
      ErrorCode.CONFLICT,
      `Hóa đơn điện tử${row ? ` ${row.symbol}-${row.invoice_number ?? ''} (${row.status})` : ''} bất biến theo NĐ 123/2020/NĐ-CP — nghiêm cấm ${operation} trực tiếp. Hãy sử dụng nghiệp vụ Điều chỉnh / Thay thế / Hủy Mẫu 04/SS-HĐĐT. / TAX_DOCUMENT_IMMUTABLE: Direct ${operation} prohibited on einvoices.`,
    );
  }
}
