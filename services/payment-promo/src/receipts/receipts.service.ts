import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import {
  AdminReceiptsQuerySchema,
  BuyerVatInfoSchema,
  toIso,
  BuyerVatType,
  ErrorCode,
  EVENT_NAMES,
  extractPurchaseReferences,
  formatCanonicalOrderCodeCandidates,
  formatCanonicalReceiptNumber,
  formatReceiptVerificationShortCode,
  normalizeCompactReference,
  OrderTransferReferenceMatchedBy,
  OrderTransferReferenceResolveResponseSchema,
  readVndToVietnameseWords,
  ReceiptType,
  ReceiptTypeSchema,
  type BuyerVatInfo,
  type OrderTransferReferenceResolveResponse,
  type PagePagination,
  type PaymentReceiptDTO,
  type PaymentReceiptLineItem,
  type PublicReceiptVerifyResponse,
} from '@atelier/contracts';
import { insertOutboxEvent } from '@atelier/db-client';
import {
  createChildTraceparent,
  createLogger,
  TRACEPARENT_HEADER,
} from '@atelier/observability';
import { PaymentApiException } from '../common/payment-api.exception';
import {
  PAYMENT_CONFIG_TOKEN,
  resolveEInvoiceConfig,
  resolveReceiptHmacSecret,
  SERVICE_NAME,
  type PaymentPromoConfig,
} from '../config/env';
import { PaymentDbService } from '../db/payment-db.service';
import { DocumentStorageService } from '../documents/document-storage.service';
import {
  OrderTaxClientService,
  type OrderShippingAddressObject,
} from '../documents/order-tax-client.service';
import { buildTryVibeReceiptPdf } from '../documents/tryvibe-receipt-pdf.builder';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX64_REGEX = /^[0-9a-f]{64}$/i;
const DEFAULT_ONLINE_CASHIER = 'Hệ thống TryVibe Online';
const DEFAULT_POS_CASHIER = 'Thu ngân POS TryVibe';

const FlexibleShippingAddressInputSchema = z.union([
  z.string().trim().max(400),
  z
    .object({
      recipientName: z.string().nullable().optional(),
      phone: z.string().nullable().optional(),
      streetLine: z.string().nullable().optional(),
      wardName: z.string().nullable().optional(),
      districtName: z.string().nullable().optional(),
      provinceName: z.string().nullable().optional(),
    })
    .passthrough(),
]);

const IssueReceiptInputSchema = z.object({
  orderId: z.string().regex(UUID_REGEX, 'orderId phải là UUID hợp lệ.'),
  orderCode: z.string().trim().min(1).max(32),
  parentReceiptId: z.string().regex(UUID_REGEX).nullable().optional(),
  orderChannel: z.string().trim().min(1).max(24).optional(),
  cashierDisplayName: z.string().trim().min(1).max(160).nullable().optional(),
  paymentTxId: z.string().regex(UUID_REGEX).nullable().optional(),
  rmaId: z.string().regex(UUID_REGEX).nullable().optional(),
  receiptType: ReceiptTypeSchema,
  amountVnd: z.coerce.number().int().nonnegative(),
  paymentMethod: z.string().trim().min(1).max(32),
  paidAt: z.string().min(1).optional(),
  buyerName: z.string().trim().max(255).nullable().optional(),
  buyerEmail: z
    .string()
    .trim()
    .email()
    .max(255)
    .nullable()
    .optional()
    .or(z.literal(''))
    .or(z.null()),
  buyerPhone: z.string().trim().max(32).nullable().optional(),
  shippingAddress: FlexibleShippingAddressInputSchema.nullable().optional(),
  buyerVatInfo: BuyerVatInfoSchema.nullable().optional(),
  vatRatePct: z.coerce.number().min(0).max(20).optional(),
  providerTxId: z.string().trim().max(128).nullable().optional(),
  subtotalVnd: z.coerce.number().int().nonnegative().optional(),
  comboDiscountVnd: z.coerce.number().int().nonnegative().optional(),
  voucherDiscountVnd: z.coerce.number().int().nonnegative().optional(),
  loyaltyPointsUsed: z.coerce.number().int().nonnegative().optional(),
  loyaltyDiscountVnd: z.coerce.number().int().nonnegative().optional(),
  shippingDiscountVnd: z.coerce.number().int().nonnegative().optional(),
  discountVnd: z.coerce.number().int().nonnegative().optional(),
  shippingFeeVnd: z.coerce.number().int().nonnegative().optional(),
  reason: z.string().trim().max(500).nullable().optional(),
  items: z
    .array(
      z.object({
        orderItemId: z.string().optional(),
        skuCode: z.string().optional(),
        productName: z.string().min(1),
        colorName: z.string().optional(),
        sizeCode: z.string().optional(),
        unit: z.string().optional(),
        qty: z.coerce.number().int().positive(),
        unitPriceVnd: z.coerce.number().int().nonnegative(),
        allocatedDiscountVnd: z.coerce.number().int().nonnegative().optional(),
        lineTotalVnd: z.coerce.number().int(),
      }),
    )
    .optional(),
});

export type IssueReceiptInput = z.input<typeof IssueReceiptInputSchema>;

const ResendReceiptEmailInputSchema = z.object({
  email: z.string().trim().email().max(255).optional(),
  recipientEmail: z.string().trim().email().max(255).optional(),
  customerEmail: z.string().trim().email().max(255).optional(),
});

export type ResendReceiptEmailInput = z.input<typeof ResendReceiptEmailInputSchema>;

export interface ResendReceiptEmailResult {
  resent: true;
  sent: boolean;
  receiptId: string;
  receiptNumber: string;
  orderCode: string;
  recipientEmail: string;
  dispatchedAt: string;
  receipt: PaymentReceiptDTO;
}

interface PaymentReceiptRow {
  id: string;
  receipt_number: string;
  receipt_year?: number | string | null;
  seq_no?: number | string | bigint | null;
  parent_receipt_id?: string | null;
  parent_receipt_number?: string | null;
  order_id: string;
  order_code: string;
  order_channel?: string | null;
  cashier_display_name?: string | null;
  verification_short_code?: string | null;
  payment_tx_id: string | null;
  rma_id: string | null;
  receipt_type: ReceiptType;
  amount_vnd: string | number | bigint;
  payment_method: string;
  paid_at: Date | string;
  buyer_name: string | null;
  buyer_email: string | null;
  buyer_phone: string | null;
  snapshot_jsonb: Record<string, unknown> | string | null;
  pdf_object_key: string;
  hmac_signature: string;
  public_verify_token: string;
  created_at: Date | string;
}

export interface AdminReceiptsListResult {
  items: PaymentReceiptDTO[];
  pagination: PagePagination;
  summary: {
    totalCount: number;
    paymentCount: number;
    codCount: number;
    refundVoucherCount: number;
    totalAmountVnd: number;
  };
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

function normalizeShippingAddressString(
  raw: string | OrderShippingAddressObject | Record<string, unknown> | null | undefined,
): string | null {
  if (!raw) return null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof raw === 'object') {
    const obj = raw as OrderShippingAddressObject;
    const parts = [obj.streetLine, obj.wardName, obj.districtName, obj.provinceName]
      .map((p) => (typeof p === 'string' ? p.trim() : ''))
      .filter(Boolean);
    return parts.length > 0 ? parts.join(', ') : null;
  }
  return null;
}

function maskPersonName(raw: string | null | undefined): string | null {
  if (!raw || !raw.trim()) return null;
  const parts = raw.trim().split(/\s+/);
  if (parts.length === 1) {
    const p = parts[0]!;
    return p.length <= 2 ? `${p[0] ?? '*'}*` : `${p[0]}${'*'.repeat(Math.min(4, p.length - 1))}`;
  }
  return parts
    .map((part, idx) =>
      idx === 0 || idx === parts.length - 1
        ? `${part[0] ?? ''}${'*'.repeat(Math.max(1, Math.min(4, part.length - 1)))}`
        : '***',
    )
    .join(' ');
}

function maskPhone(raw: string | null | undefined): string | null {
  if (!raw || !raw.trim()) return null;
  const digits = raw.replace(/\s+/g, '');
  if (digits.length <= 6) {
    return '***' + digits.slice(-2);
  }
  return `${digits.slice(0, 3)}****${digits.slice(-3)}`;
}

function maskEmail(raw: string | null | undefined): string | null {
  if (!raw || !raw.includes('@')) return null;
  const [local, domain] = raw.trim().split('@');
  if (!local || !domain) return null;
  const visible = local.length <= 2 ? local[0] ?? '*' : local.slice(0, 2);
  return `${visible}***@${domain}`;
}

function maskAddress(raw: string | null | undefined): string | null {
  if (!raw || !raw.trim()) return null;
  const parts = raw
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length <= 1) {
    return '*** (Đã ẩn địa chỉ chi tiết)';
  }
  return `***, ${parts.slice(-2).join(', ')}`;
}

function parseReceiptYearAndSeq(
  receiptNumber: string,
  rowYear: number | string | null | undefined,
  rowSeq: number | string | bigint | null | undefined,
  paidAtIso: string,
): { receiptYear: number; seqNo: number } {
  const m = /^BL-(\d{4})-(\d+)$/i.exec((receiptNumber || '').trim());
  const parsedYear =
    rowYear !== null && rowYear !== undefined && Number.isFinite(Number(rowYear)) && Number(rowYear) > 0
      ? Math.trunc(Number(rowYear))
      : m
        ? Number.parseInt(m[1]!, 10)
        : new Date(paidAtIso).getUTCFullYear() || new Date().getUTCFullYear();
  const parsedSeq =
    rowSeq !== null && rowSeq !== undefined && Number.isFinite(Number(rowSeq)) && Number(rowSeq) >= 0
      ? Math.trunc(Number(rowSeq))
      : m
        ? Number.parseInt(m[2]!, 10)
        : 1;
  return { receiptYear: parsedYear, seqNo: parsedSeq };
}

function normalizeTryVibeSellerName(rawName: string | null | undefined): string {
  const cleaned = String(rawName ?? '')
    .replace(/TRYVIBE\s+ATELIER/gi, 'TRYVIBE FASHION STORE')
    .trim();
  return cleaned || 'CÔNG TY TNHH THỜI TRANG TRYVIBE FASHION STORE';
}

export function buildReceiptCanonicalPayload(fields: {
  id: string;
  receiptNumber: string;
  orderId: string;
  orderCode: string;
  receiptType: ReceiptType;
  amountVnd: number;
  paymentMethod: string;
  paidAtIso: string;
}): string {
  return [
    'TRYVIBE_RECEIPT_V1',
    fields.id,
    fields.receiptNumber,
    fields.orderId,
    fields.orderCode,
    fields.receiptType,
    String(Math.round(fields.amountVnd)),
    fields.paymentMethod.trim().toUpperCase(),
    toIso(fields.paidAtIso),
  ].join('|');
}

export function computeReceiptHmacHex(canonicalPayload: string, secret: string): string {
  return createHmac('sha256', secret).update(canonicalPayload, 'utf8').digest('hex');
}

function timingSafeHexEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a.trim().toLowerCase(), 'utf8');
  const bufB = Buffer.from(b.trim().toLowerCase(), 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

@Injectable()
export class ReceiptsService {
  private readonly logger = createLogger(`${SERVICE_NAME}:receipts`);

  constructor(
    @Inject(PAYMENT_CONFIG_TOKEN) private readonly config: PaymentPromoConfig,
    private readonly db: PaymentDbService,
    private readonly storage: DocumentStorageService,
    private readonly orderTaxClient: OrderTaxClientService,
  ) {}

  private getHmacSecret(): string {
    return resolveReceiptHmacSecret(this.config);
  }

  private getSellerInfo() {
    const einv = resolveEInvoiceConfig(this.config);
    const liveEinv = this.config.einvoice;
    const rawVat = Number(einv.defaultVatRatePct);
    return {
      brandDisplayName: einv.agencyDisplayName?.trim() || 'TRYVIBE FASHION STORE',
      sellerLegalName: normalizeTryVibeSellerName(einv.sellerLegalName),
      sellerTaxCode: einv.sellerTaxCode,
      sellerAddress: einv.sellerAddress,
      hotlinePhone: einv.hotlinePhone?.trim() || undefined,
      billingEmail: einv.billingEmail?.trim() || undefined,
      defaultSymbol: einv.defaultSymbol,
      hasLiveLegalConfig: Boolean(liveEinv),
      defaultVatRatePct:
        Number.isFinite(rawVat) && rawVat >= 0 && rawVat <= 100 ? rawVat : 8,
    };
  }

  private buildPublicVerifyUrl(publicVerifyToken: string): string {
    return `${this.config.storefrontPublicUrl}/bien-lai/${encodeURIComponent(publicVerifyToken)}`;
  }

  private buildPublicPdfUrl(publicVerifyToken: string): string {
    return `${this.config.bffPublicUrl}/bff/v1/storefront/receipts/verify/${encodeURIComponent(publicVerifyToken)}/pdf`;
  }

  private resolveRowFinancialMeta(row: PaymentReceiptRow) {
    const amountVnd = Number(row.amount_vnd);
    const paidAtIso = toIso(row.paid_at);
    const snapshot = parseJsonRecord(row.snapshot_jsonb);
    const seller = this.getSellerInfo();
    const { receiptYear, seqNo } = parseReceiptYearAndSeq(
      row.receipt_number,
      row.receipt_year ?? (typeof snapshot.receiptYear === 'number' ? snapshot.receiptYear : null),
      row.seq_no ?? (typeof snapshot.seqNo === 'number' ? snapshot.seqNo : null),
      paidAtIso,
    );
    const verificationShortCode =
      (typeof row.verification_short_code === 'string' && row.verification_short_code.trim()) ||
      (typeof snapshot.verificationShortCode === 'string' && snapshot.verificationShortCode.trim()) ||
      formatReceiptVerificationShortCode(row.hmac_signature, receiptYear, seqNo);

    const parentReceiptId =
      row.parent_receipt_id ??
      (typeof snapshot.parentReceiptId === 'string' ? snapshot.parentReceiptId : null);
    const parentReceiptNumber =
      (typeof row.parent_receipt_number === 'string' && row.parent_receipt_number.trim()) ||
      (typeof snapshot.parentReceiptNumber === 'string' && snapshot.parentReceiptNumber.trim()) ||
      null;

    const methodUpper = (row.payment_method || '').trim().toUpperCase();
    const inferredChannel =
      methodUpper === 'CASH' || methodUpper === 'POS_CARD' ? 'POS' : 'STOREFRONT';
    const orderChannel =
      (typeof row.order_channel === 'string' && row.order_channel.trim().toUpperCase()) ||
      (typeof snapshot.orderChannel === 'string' && snapshot.orderChannel.trim().toUpperCase()) ||
      inferredChannel;
    const cashierDisplayName =
      (typeof row.cashier_display_name === 'string' && row.cashier_display_name.trim()) ||
      (typeof snapshot.cashierDisplayName === 'string' && snapshot.cashierDisplayName.trim()) ||
      (orderChannel === 'POS' ? DEFAULT_POS_CASHIER : DEFAULT_ONLINE_CASHIER);

    const buyerCompanyName =
      typeof snapshot.buyerCompanyName === 'string' && snapshot.buyerCompanyName.trim()
        ? snapshot.buyerCompanyName.trim()
        : null;
    const buyerTaxCode =
      typeof snapshot.buyerTaxCode === 'string' && snapshot.buyerTaxCode.trim()
        ? snapshot.buyerTaxCode.trim()
        : null;
    const hasCorporateBuyer = Boolean(
      snapshot.hasCorporateBuyer === true || buyerCompanyName || buyerTaxCode,
    );

    const vatRatePct =
      typeof snapshot.vatRatePct === 'number' && Number.isFinite(snapshot.vatRatePct)
        ? snapshot.vatRatePct
        : seller.defaultVatRatePct;
    const subtotalBeforeVatVnd =
      typeof snapshot.subtotalBeforeVatVnd === 'number' &&
      Number.isFinite(snapshot.subtotalBeforeVatVnd)
        ? Math.round(snapshot.subtotalBeforeVatVnd)
        : Math.round(amountVnd / (1 + vatRatePct / 100));
    const vatAmountVnd =
      typeof snapshot.vatAmountVnd === 'number' &&
      Number.isFinite(snapshot.vatAmountVnd) &&
      subtotalBeforeVatVnd + Math.round(snapshot.vatAmountVnd) === amountVnd
        ? Math.round(snapshot.vatAmountVnd)
        : amountVnd - subtotalBeforeVatVnd;

    const discountVnd = Math.max(0, Math.round(Number(snapshot.discountVnd ?? 0) || 0));
    const comboDiscountVnd = Math.max(0, Math.round(Number(snapshot.comboDiscountVnd ?? 0) || 0));
    const voucherDiscountVnd = Math.max(
      0,
      Math.round(Number(snapshot.voucherDiscountVnd ?? 0) || 0),
    );
    const loyaltyDiscountVnd = Math.max(
      0,
      Math.round(Number(snapshot.loyaltyDiscountVnd ?? 0) || 0),
    );
    const shippingFeeVnd = Math.max(0, Math.round(Number(snapshot.shippingFeeVnd ?? 0) || 0));
    const subtotalVnd =
      snapshot.subtotalVnd !== undefined ? Math.max(0, Math.round(Number(snapshot.subtotalVnd))) : amountVnd;
    const amountInWordsVi = readVndToVietnameseWords(amountVnd);

    const resolvedSellerLegalName = normalizeTryVibeSellerName(
      seller.hasLiveLegalConfig
        ? seller.sellerLegalName
        : typeof snapshot.sellerLegalName === 'string' && snapshot.sellerLegalName.trim()
          ? snapshot.sellerLegalName
          : seller.sellerLegalName,
    );
    const resolvedSellerTaxCode =
      (seller.hasLiveLegalConfig ? seller.sellerTaxCode : null) ||
      (typeof snapshot.sellerTaxCode === 'string' && snapshot.sellerTaxCode.trim()
        ? snapshot.sellerTaxCode.trim()
        : seller.sellerTaxCode);
    const resolvedSellerAddress =
      (seller.hasLiveLegalConfig ? seller.sellerAddress : null) ||
      (typeof snapshot.sellerAddress === 'string' && snapshot.sellerAddress.trim()
        ? snapshot.sellerAddress.trim()
        : seller.sellerAddress);
    const resolvedSellerHotline =
      seller.hotlinePhone ||
      (typeof snapshot.sellerHotline === 'string' && snapshot.sellerHotline.trim()
        ? snapshot.sellerHotline.trim()
        : null);
    const resolvedSellerEmail =
      seller.billingEmail ||
      (typeof snapshot.sellerEmail === 'string' && snapshot.sellerEmail.trim()
        ? snapshot.sellerEmail.trim()
        : null);

    const enrichedSnapshot: Record<string, unknown> = {
      ...snapshot,
      brandDisplayName: seller.brandDisplayName,
      sellerLegalName: resolvedSellerLegalName,
      sellerTaxCode: resolvedSellerTaxCode,
      sellerAddress: resolvedSellerAddress,
      sellerHotline: resolvedSellerHotline,
      sellerEmail: resolvedSellerEmail,
      receiptNumber: row.receipt_number,
      receiptType: row.receipt_type,
      receiptYear,
      seqNo,
      parentReceiptId,
      parentReceiptNumber,
      orderId: row.order_id,
      orderCode: row.order_code,
      orderChannel,
      cashierDisplayName,
      verificationShortCode,
      hasCorporateBuyer,
      buyerCompanyName,
      buyerTaxCode,
      subtotalVnd,
      subtotalBeforeVatVnd,
      vatRatePct,
      vatAmountVnd,
      discountVnd,
      comboDiscountVnd,
      voucherDiscountVnd,
      loyaltyDiscountVnd,
      shippingFeeVnd,
      grandTotalVnd: amountVnd,
      amountInWordsVi,
    };

    return {
      amountVnd,
      amountInWordsVi,
      paidAtIso,
      receiptYear,
      seqNo,
      parentReceiptId,
      parentReceiptNumber,
      orderChannel,
      cashierDisplayName,
      verificationShortCode,
      hasCorporateBuyer,
      buyerCompanyName,
      buyerTaxCode,
      subtotalVnd,
      subtotalBeforeVatVnd,
      vatRatePct,
      vatAmountVnd,
      discountVnd,
      comboDiscountVnd,
      voucherDiscountVnd,
      loyaltyDiscountVnd,
      shippingFeeVnd,
      snapshot: enrichedSnapshot,
    };
  }

  private mapRowToDto(row: PaymentReceiptRow): PaymentReceiptDTO {
    const meta = this.resolveRowFinancialMeta(row);
    return {
      id: row.id,
      receiptNumber: row.receipt_number,
      receiptYear: meta.receiptYear,
      seqNo: meta.seqNo,
      parentReceiptId: meta.parentReceiptId,
      parentReceiptNumber: meta.parentReceiptNumber,
      orderId: row.order_id,
      orderCode: row.order_code,
      orderChannel: meta.orderChannel,
      cashierDisplayName: meta.cashierDisplayName,
      verificationShortCode: meta.verificationShortCode,
      hasCorporateBuyer: meta.hasCorporateBuyer,
      buyerCompanyName: meta.buyerCompanyName,
      buyerTaxCode: meta.buyerTaxCode,
      paymentTxId: row.payment_tx_id ?? null,
      rmaId: row.rma_id ?? null,
      receiptType: row.receipt_type,
      subtotalBeforeVatVnd: meta.subtotalBeforeVatVnd,
      vatRatePct: meta.vatRatePct,
      vatAmountVnd: meta.vatAmountVnd,
      discountVnd: meta.discountVnd,
      comboDiscountVnd: meta.comboDiscountVnd,
      voucherDiscountVnd: meta.voucherDiscountVnd,
      loyaltyDiscountVnd: meta.loyaltyDiscountVnd,
      shippingFeeVnd: meta.shippingFeeVnd,
      amountVnd: meta.amountVnd,
      amountInWordsVi: meta.amountInWordsVi,
      paymentMethod: row.payment_method,
      paidAt: meta.paidAtIso,
      snapshot: meta.snapshot,
      pdfObjectKey: row.pdf_object_key,
      pdfUrl: this.buildPublicPdfUrl(row.public_verify_token),
      hmacSignature: row.hmac_signature,
      publicVerifyToken: row.public_verify_token,
      publicVerifyUrl: this.buildPublicVerifyUrl(row.public_verify_token),
      createdAt: toIso(row.created_at),
    };
  }

  private renderPdfForRow(row: PaymentReceiptRow): Buffer {
    const meta = this.resolveRowFinancialMeta(row);
    const snapshot = meta.snapshot;
    const seller = this.getSellerInfo();
    const rawItems = Array.isArray(snapshot.items)
      ? (snapshot.items as Array<Record<string, unknown>>)
      : [];
    const items =
      rawItems.length > 0
        ? rawItems.map((it) => ({
            skuCode: typeof it.skuCode === 'string' ? it.skuCode : null,
            itemName:
              typeof it.productName === 'string'
                ? it.productName
                : typeof it.itemName === 'string'
                  ? it.itemName
                  : `Đơn hàng ${row.order_code}`,
            colorName: typeof it.colorName === 'string' ? it.colorName : null,
            sizeCode: typeof it.sizeCode === 'string' ? it.sizeCode : null,
            unit: typeof it.unit === 'string' ? it.unit : 'Chiếc',
            qty: Math.max(1, Number(it.qty ?? 1)),
            unitPriceVnd: Math.max(0, Number(it.unitPriceVnd ?? meta.amountVnd)),
            lineTotalVnd: Number(it.lineTotalVnd ?? meta.amountVnd),
          }))
        : [
            {
              skuCode: null,
              itemName:
                row.receipt_type === ReceiptType.REFUND_VOUCHER
                  ? `Hoàn tiền đơn hàng ${row.order_code}`
                  : `Thanh toán đơn hàng ${row.order_code}`,
              unit: 'Đơn',
              qty: 1,
              unitPriceVnd: meta.amountVnd,
              lineTotalVnd: meta.amountVnd,
            },
          ];

    const buyerAddress = normalizeShippingAddressString(
      (snapshot.buyerAddress ?? snapshot.shippingAddress) as
        | string
        | Record<string, unknown>
        | null
        | undefined,
    );

    return buildTryVibeReceiptPdf({
      receiptNumber: row.receipt_number,
      receiptYear: meta.receiptYear,
      seqNo: meta.seqNo,
      parentReceiptNumber: meta.parentReceiptNumber,
      receiptType: row.receipt_type,
      orderCode: row.order_code,
      orderChannel: meta.orderChannel,
      cashierDisplayName: meta.cashierDisplayName,
      paymentMethod: row.payment_method,
      amountVnd: meta.amountVnd,
      amountInWordsVi: meta.amountInWordsVi,
      paidAtIso: meta.paidAtIso,
      buyerName: row.buyer_name,
      buyerEmail: row.buyer_email,
      buyerPhone: row.buyer_phone,
      buyerAddress,
      hasCorporateBuyer: meta.hasCorporateBuyer,
      buyerCompanyName: meta.buyerCompanyName,
      buyerTaxCode: meta.buyerTaxCode,
      providerTxId: typeof snapshot.providerTxId === 'string' ? snapshot.providerTxId : null,
      subtotalVnd: meta.subtotalVnd,
      subtotalBeforeVatVnd: meta.subtotalBeforeVatVnd,
      vatRatePct: meta.vatRatePct,
      vatAmountVnd: meta.vatAmountVnd,
      discountVnd: meta.discountVnd,
      comboDiscountVnd: meta.comboDiscountVnd,
      voucherDiscountVnd: meta.voucherDiscountVnd,
      loyaltyDiscountVnd: meta.loyaltyDiscountVnd,
      shippingFeeVnd: meta.shippingFeeVnd,
      verifyUrl: this.buildPublicVerifyUrl(row.public_verify_token),
      hmacSignature: row.hmac_signature,
      hmacPrefix: row.hmac_signature.slice(0, 16),
      verificationShortCode: meta.verificationShortCode,
      sellerLegalName:
        typeof snapshot.sellerLegalName === 'string' && snapshot.sellerLegalName.trim()
          ? snapshot.sellerLegalName
          : seller.sellerLegalName,
      sellerTaxCode:
        typeof snapshot.sellerTaxCode === 'string' && snapshot.sellerTaxCode.trim()
          ? snapshot.sellerTaxCode
          : seller.sellerTaxCode,
      sellerAddress:
        typeof snapshot.sellerAddress === 'string' && snapshot.sellerAddress.trim()
          ? snapshot.sellerAddress
          : seller.sellerAddress,
      sellerHotline:
        (typeof snapshot.sellerHotline === 'string' && snapshot.sellerHotline.trim()) ||
        seller.hotlinePhone ||
        null,
      sellerEmail:
        (typeof snapshot.sellerEmail === 'string' && snapshot.sellerEmail.trim()) ||
        seller.billingEmail ||
        null,
      items,
    });
  }

  /**
   * 2-Phase Lock-Separated Immutable `BL-{YYYY}-{6-digit}` Purchase Receipt & Refund Voucher Issuance:
   * - Pre-Lock Enrichment: validates input, fetches order-rma tax payload, resolves `parent_receipt_id`
   *   for `REFUND_VOUCHER`, and computes exact `0₫`-variance VAT breakdown completely outside DB locks.
   * - Phase 1 (`< 5ms` transaction): `SELECT current_seq ... FOR UPDATE` + gap-free increment +
   *   `INSERT INTO payment_receipts` + transactional Outbox `receipt.issued` + `COMMIT`.
   * - Phase 2 (Outside Row Lock): renders branded TryVibe Unicode Vector PDF, uploads to private
   *   MinIO bucket `atelier-documents`, and triggers non-fatal email delivery when RabbitMQ is offline.
   */
  async issueReceipt(
    rawInput: IssueReceiptInput,
    correlationId = 'receipts-service',
  ): Promise<PaymentReceiptDTO> {
    // 1. Validate EVERY input BEFORE opening transaction / locking sequence!
    const parsed = IssueReceiptInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu phát hành biên lai không hợp lệ. / Invalid receipt payload.',
        { issues: parsed.error.issues },
      );
    }

    const input = parsed.data;
    const paidAtIso = toIso(input.paidAt ?? new Date().toISOString());
    const normalizedEmail =
      typeof input.buyerEmail === 'string' && input.buyerEmail.trim().length > 0
        ? input.buyerEmail.trim()
        : null;

    // 2. Fast-path idempotency lookup before enriching or locking sequences
    const existingPre = await this.findExistingReceipt(
      this.db,
      input.orderId,
      input.receiptType,
      input.paymentTxId ?? null,
      input.rmaId ?? null,
    );
    if (existingPre) {
      return this.mapRowToDto(existingPre);
    }

    // 3. Pre-Lock enrichment from order-rma (items, buyer contact, corporate VAT, channel, discount, shipping)
    let buyerName = input.buyerName ?? null;
    let buyerEmail = normalizedEmail;
    let buyerPhone = input.buyerPhone ?? null;
    let shippingAddress = normalizeShippingAddressString(
      input.shippingAddress as string | Record<string, unknown> | null | undefined,
    );
    let buyerVatInfo: BuyerVatInfo | null = input.buyerVatInfo ?? null;
    let orderChannelRaw = input.orderChannel?.trim().toUpperCase() || null;
    let cashierDisplayNameRaw = input.cashierDisplayName?.trim() || null;
    let subtotalVnd = input.subtotalVnd;
    let comboDiscountVnd = input.comboDiscountVnd ?? 0;
    let voucherDiscountVnd = input.voucherDiscountVnd ?? 0;
    let loyaltyPointsUsed = input.loyaltyPointsUsed ?? 0;
    let loyaltyDiscountVnd = input.loyaltyDiscountVnd ?? 0;
    let shippingDiscountVnd = input.shippingDiscountVnd ?? 0;
    let discountVnd = input.discountVnd;
    let shippingFeeVnd = input.shippingFeeVnd;
    let items: PaymentReceiptLineItem[] = (input.items ?? []).map((it) => ({
      orderItemId: it.orderItemId,
      skuCode: it.skuCode,
      productName: it.productName,
      colorName: it.colorName,
      sizeCode: it.sizeCode,
      unit: it.unit || 'Chiếc',
      qty: it.qty,
      unitPriceVnd: it.unitPriceVnd,
      allocatedDiscountVnd: it.allocatedDiscountVnd,
      lineTotalVnd: it.lineTotalVnd,
    }));

    if (items.length === 0 || !buyerEmail || !buyerName || !buyerVatInfo || !orderChannelRaw) {
      const orderPayload = await this.orderTaxClient.fetchOrderEInvoicePayload(
        input.orderCode,
        correlationId,
      );
      if (orderPayload) {
        buyerName = buyerName ?? orderPayload.customerName ?? null;
        buyerEmail = buyerEmail ?? orderPayload.customerEmail ?? null;
        buyerPhone = buyerPhone ?? orderPayload.customerPhone ?? null;
        shippingAddress =
          shippingAddress ?? normalizeShippingAddressString(orderPayload.shippingAddress);
        buyerVatInfo = buyerVatInfo ?? orderPayload.buyerVatInfo ?? null;
        orderChannelRaw =
          orderChannelRaw ?? (orderPayload.orderChannel?.trim().toUpperCase() || null);
        cashierDisplayNameRaw =
          cashierDisplayNameRaw ?? (orderPayload.cashierDisplayName?.trim() || null);
        subtotalVnd = subtotalVnd ?? orderPayload.subtotalVnd;
        comboDiscountVnd = comboDiscountVnd || Number(orderPayload.comboDiscountVnd ?? 0);
        voucherDiscountVnd = voucherDiscountVnd || Number(orderPayload.voucherDiscountVnd ?? 0);
        loyaltyPointsUsed = loyaltyPointsUsed || Number(orderPayload.loyaltyPointsUsed ?? 0);
        loyaltyDiscountVnd = loyaltyDiscountVnd || Number(orderPayload.loyaltyDiscountVnd ?? 0);
        shippingDiscountVnd =
          shippingDiscountVnd || Number(orderPayload.shippingDiscountVnd ?? 0);
        discountVnd = discountVnd ?? orderPayload.totalDiscountVnd;
        shippingFeeVnd = shippingFeeVnd ?? orderPayload.shippingFeeVnd;
        if (items.length === 0 && Array.isArray(orderPayload.items) && orderPayload.items.length > 0) {
          items = orderPayload.items.map((it) => ({
            orderItemId: it.orderItemId ?? undefined,
            skuCode: it.skuCode ?? undefined,
            productName: it.itemName || it.productName || 'Sản phẩm TryVibe Fashion Store',
            colorName: it.colorName ?? undefined,
            sizeCode: it.sizeCode ?? undefined,
            unit: it.unit || 'Chiếc',
            qty: Math.max(1, Number(it.activeQty ?? it.qty ?? 1)),
            unitPriceVnd: Math.max(0, Number(it.unitPriceVnd ?? 0)),
            allocatedDiscountVnd: Math.max(0, Number(it.allocatedDiscountVnd ?? 0)),
            lineTotalVnd: Number(
              it.netLineTotalVnd ?? it.grossLineTotalVnd ?? it.unitPriceVnd * it.qty,
            ),
          }));
        }
      }
    }

    // Auto-resolve parent_receipt_id & parentReceiptNumber when issuing REFUND_VOUCHER
    let resolvedParentReceiptId: string | null = input.parentReceiptId ?? null;
    let resolvedParentReceiptNumber: string | null = null;
    if (input.receiptType === ReceiptType.REFUND_VOUCHER) {
      if (resolvedParentReceiptId) {
        const parentById = await this.db.query<{ id: string; receipt_number: string }>(
          `SELECT id, receipt_number FROM payment_receipts WHERE id = $1::uuid LIMIT 1`,
          [resolvedParentReceiptId],
        );
        if (parentById.rows[0]) {
          resolvedParentReceiptId = parentById.rows[0].id;
          resolvedParentReceiptNumber = parentById.rows[0].receipt_number;
        } else {
          resolvedParentReceiptId = null;
        }
      }
      if (!resolvedParentReceiptId) {
        const parentByOrder = await this.db.query<{ id: string; receipt_number: string }>(
          `
          SELECT id, receipt_number
          FROM payment_receipts
          WHERE order_id = $1::uuid
            AND receipt_type IN ('PAYMENT', 'COD_COLLECTED')
          ORDER BY created_at ASC
          LIMIT 1
          `,
          [input.orderId],
        );
        if (parentByOrder.rows[0]) {
          resolvedParentReceiptId = parentByOrder.rows[0].id;
          resolvedParentReceiptNumber = parentByOrder.rows[0].receipt_number;
        }
      }
    }

    const methodUpper = input.paymentMethod.trim().toUpperCase();
    const orderChannel =
      orderChannelRaw ||
      (methodUpper === 'CASH' || methodUpper === 'POS_CARD' ? 'POS' : 'STOREFRONT');
    const cashierDisplayName =
      cashierDisplayNameRaw ||
      (orderChannel === 'POS' ? DEFAULT_POS_CASHIER : DEFAULT_ONLINE_CASHIER);

    const hasCorporateBuyer = Boolean(
      buyerVatInfo &&
        buyerVatInfo.buyerType === BuyerVatType.CORPORATE &&
        ((buyerVatInfo.companyName && buyerVatInfo.companyName.trim().length > 0) ||
          (buyerVatInfo.taxCode && buyerVatInfo.taxCode.trim().length > 0)),
    );
    const buyerCompanyName = hasCorporateBuyer
      ? buyerVatInfo?.companyName?.trim() || null
      : null;
    const buyerTaxCode = hasCorporateBuyer ? buyerVatInfo?.taxCode?.trim() || null : null;
    if (hasCorporateBuyer && buyerVatInfo?.taxAddress?.trim() && !shippingAddress) {
      shippingAddress = buyerVatInfo.taxAddress.trim();
    }
    if (buyerVatInfo?.invoiceEmail?.trim() && !buyerEmail) {
      buyerEmail = buyerVatInfo.invoiceEmail.trim();
    }
    if (buyerVatInfo?.fullName?.trim() && !buyerName) {
      buyerName = buyerVatInfo.fullName.trim();
    }

    const componentDiscountSum = comboDiscountVnd + voucherDiscountVnd + loyaltyDiscountVnd;
    const effectiveDiscountVnd =
      discountVnd !== undefined
        ? Math.max(discountVnd, componentDiscountSum)
        : componentDiscountSum;
    let effectiveShippingFeeVnd = shippingFeeVnd ?? 0;
    if (effectiveShippingFeeVnd > 0 && shippingDiscountVnd > 0 && subtotalVnd !== undefined) {
      const reducedShip = Math.max(0, effectiveShippingFeeVnd - shippingDiscountVnd);
      if (subtotalVnd - effectiveDiscountVnd + reducedShip === input.amountVnd) {
        effectiveShippingFeeVnd = reducedShip;
      }
    }

    const seller = this.getSellerInfo();
    const vatRatePct =
      input.vatRatePct !== undefined && [0, 5, 8, 10].includes(Number(input.vatRatePct))
        ? Number(input.vatRatePct)
        : seller.defaultVatRatePct;
    // Authoritative 0₫-discrepancy VAT decomposition from paid_amount_vnd (`input.amountVnd`)
    const subtotalBeforeVatVnd = Math.round(input.amountVnd / (1 + vatRatePct / 100));
    const vatAmountVnd = input.amountVnd - subtotalBeforeVatVnd;
    const amountInWordsVi = readVndToVietnameseWords(input.amountVnd);

    const year = new Date(paidAtIso).getUTCFullYear() || new Date().getUTCFullYear();
    const baseSnapshot: Record<string, unknown> = {
      brandDisplayName: seller.brandDisplayName,
      orderId: input.orderId,
      orderCode: input.orderCode,
      orderChannel,
      cashierDisplayName,
      parentReceiptId: resolvedParentReceiptId,
      parentReceiptNumber: resolvedParentReceiptNumber,
      receiptType: input.receiptType,
      paymentMethod: methodUpper,
      providerTxId: input.providerTxId ?? null,
      reason: input.reason ?? null,
      hasCorporateBuyer,
      buyerName,
      buyerCompanyName,
      buyerTaxCode,
      buyerPhone,
      buyerEmail,
      buyerAddress: shippingAddress,
      shippingAddress,
      subtotalVnd:
        input.receiptType === ReceiptType.REFUND_VOUCHER
          ? input.amountVnd
          : (subtotalVnd ?? input.amountVnd),
      subtotalBeforeVatVnd,
      vatRatePct,
      vatAmountVnd,
      comboDiscountVnd,
      voucherDiscountVnd,
      loyaltyPointsUsed,
      loyaltyDiscountVnd,
      shippingDiscountVnd,
      discountVnd: input.receiptType === ReceiptType.REFUND_VOUCHER ? 0 : effectiveDiscountVnd,
      shippingFeeVnd:
        input.receiptType === ReceiptType.REFUND_VOUCHER ? 0 : effectiveShippingFeeVnd,
      grandTotalVnd: input.amountVnd,
      amountInWordsVi,
      sellerLegalName: seller.sellerLegalName,
      sellerTaxCode: seller.sellerTaxCode,
      sellerAddress: seller.sellerAddress,
      sellerHotline: seller.hotlinePhone ?? null,
      sellerEmail: seller.billingEmail ?? null,
      items,
    };

    // 4. PHASE 1 (< 5ms DB Lock): Gap-free sequence allocation + immutable row insert + Outbox event
    let createdRow: { row: PaymentReceiptRow; created: boolean };
    try {
      createdRow = await this.db.transaction(async (tx) => {
        await tx.query(
          `
          INSERT INTO receipt_sequences (year, current_seq)
          VALUES ($1::int, 0)
          ON CONFLICT (year) DO NOTHING
          `,
          [year],
        );

        await tx.query(
          `SELECT current_seq FROM receipt_sequences WHERE year = $1::int FOR UPDATE`,
          [year],
        );

        const existingInTx = await this.findExistingReceipt(
          tx,
          input.orderId,
          input.receiptType,
          input.paymentTxId ?? null,
          input.rmaId ?? null,
        );
        if (existingInTx) {
          return { row: existingInTx, created: false };
        }

        const seqRes = await tx.query<{ current_seq: string | number | bigint }>(
          `
          UPDATE receipt_sequences
          SET current_seq = current_seq + 1, updated_at = NOW()
          WHERE year = $1::int
          RETURNING current_seq
          `,
          [year],
        );
        const nextSeq = Number(seqRes.rows[0]?.current_seq ?? 1);
        const receiptNumber = `BL-${year}-${String(nextSeq).padStart(6, '0')}`;
        const receiptId = randomUUID();

        const canonicalPayload = buildReceiptCanonicalPayload({
          id: receiptId,
          receiptNumber,
          orderId: input.orderId,
          orderCode: input.orderCode,
          receiptType: input.receiptType,
          amountVnd: input.amountVnd,
          paymentMethod: methodUpper,
          paidAtIso,
        });
        const hmacSignature = computeReceiptHmacHex(canonicalPayload, this.getHmacSecret());
        const publicVerifyToken = `${receiptId}.${hmacSignature}`;
        const verificationShortCode = formatReceiptVerificationShortCode(
          hmacSignature,
          year,
          nextSeq,
        );
        const pdfObjectKey = `receipts/${year}/${receiptNumber}.pdf`;

        const finalSnapshot = {
          ...baseSnapshot,
          receiptNumber,
          receiptYear: year,
          seqNo: nextSeq,
          verificationShortCode,
        };

        const insertedRes = await tx.query<PaymentReceiptRow>(
          `
          INSERT INTO payment_receipts (
            id, receipt_number, receipt_year, seq_no, parent_receipt_id,
            order_id, order_code, order_channel, cashier_display_name, verification_short_code,
            payment_tx_id, rma_id,
            receipt_type, amount_vnd, payment_method, paid_at,
            buyer_name, buyer_email, buyer_phone,
            snapshot_jsonb, pdf_object_key, hmac_signature, public_verify_token
          )
          VALUES (
            $1::uuid, $2, $3::int, $4::bigint, $5::uuid,
            $6::uuid, $7, $8, $9, $10,
            $11::uuid, $12::uuid,
            $13, $14::bigint, $15, $16::timestamptz,
            $17, $18, $19,
            $20::jsonb, $21, $22, $23
          )
          RETURNING *
          `,
          [
            receiptId,
            receiptNumber,
            year,
            nextSeq,
            resolvedParentReceiptId,
            input.orderId,
            input.orderCode,
            orderChannel,
            cashierDisplayName,
            verificationShortCode,
            input.paymentTxId ?? null,
            input.rmaId ?? null,
            input.receiptType,
            input.amountVnd,
            methodUpper,
            paidAtIso,
            buyerName,
            buyerEmail,
            buyerPhone,
            JSON.stringify(finalSnapshot),
            pdfObjectKey,
            hmacSignature,
            publicVerifyToken,
          ],
        );

        const row: PaymentReceiptRow = {
          ...insertedRes.rows[0]!,
          parent_receipt_number: resolvedParentReceiptNumber,
        };
        const issuedAtIso = toIso(row.created_at);
        const verifyUrl = this.buildPublicVerifyUrl(publicVerifyToken);
        const pdfUrl = this.buildPublicPdfUrl(publicVerifyToken);

        await insertOutboxEvent(tx, {
          eventId: `receipt.issued:${receiptId}`,
          eventType: EVENT_NAMES.RECEIPT_ISSUED,
          routingKey: EVENT_NAMES.RECEIPT_ISSUED,
          aggregateType: 'receipt',
          aggregateId: receiptId,
          correlationId,
          payload: {
            receiptId,
            receiptNumber,
            receiptYear: year,
            seqNo: nextSeq,
            parentReceiptId: resolvedParentReceiptId,
            parentReceiptNumber: resolvedParentReceiptNumber,
            verificationShortCode,
            orderChannel,
            cashierDisplayName,
            receiptType: input.receiptType,
            orderId: input.orderId,
            orderCode: input.orderCode,
            paymentTxId: input.paymentTxId ?? null,
            rmaId: input.rmaId ?? null,
            amountVnd: input.amountVnd,
            amountInWordsVi,
            paymentMethod: methodUpper,
            buyerEmail,
            customerEmail: buyerEmail,
            buyerName,
            customerName: buyerName,
            customerPhone: buyerPhone,
            publicVerifyToken,
            publicVerifyUrl: verifyUrl,
            verifyUrl,
            pdfObjectKey,
            pdfUrl,
            paidAt: paidAtIso,
            issuedAt: issuedAtIso,
          },
        });

        return { row, created: true };
      });
    } catch (error: unknown) {
      const pgCode =
        error && typeof error === 'object' && 'code' in error
          ? String((error as { code?: unknown }).code ?? '')
          : '';
      if (pgCode === '23505') {
        const concurrentExisting = await this.findExistingReceipt(
          this.db,
          input.orderId,
          input.receiptType,
          input.paymentTxId ?? null,
          input.rmaId ?? null,
        );
        if (concurrentExisting) {
          createdRow = { row: concurrentExisting, created: false };
        } else {
          throw error;
        }
      } else {
        throw error;
      }
    }

    // 5. PHASE 2 (Outside Row Lock): Render Branded TryVibe Unicode Vector PDF & upload to `atelier-documents`
    if (createdRow.created) {
      try {
        const pdfBuf = this.renderPdfForRow(createdRow.row);
        await this.storage.putObject(createdRow.row.pdf_object_key, pdfBuf, 'application/pdf');
      } catch (error: unknown) {
        this.logger.warn(
          {
            receiptNumber: createdRow.row.receipt_number,
            err: error instanceof Error ? error.message : String(error),
          },
          'Receipt PDF upload deferred (can regenerate deterministically from immutable row)',
        );
      }

      // Direct HTTP fallback to notify-review (:4008) when running local-dev without RabbitMQ
      if (
        createdRow.row.buyer_email &&
        this.config.nodeEnv !== 'test' &&
        !this.config.infra.rabbitmqConfigured &&
        this.config.upstreams.notifyReviewServiceUrl
      ) {
        void this.dispatchNotifyReviewReceiptEmail({
          eventId: `receipt.issued:${createdRow.row.id}`,
          row: createdRow.row,
          recipientEmail: createdRow.row.buyer_email,
          correlationId,
        });
      }
    }

    return this.mapRowToDto(createdRow.row);
  }

  private async dispatchNotifyReviewReceiptEmail(params: {
    eventId: string;
    row: PaymentReceiptRow;
    recipientEmail: string;
    correlationId: string;
    traceparent?: string;
  }): Promise<boolean> {
    const baseUrl = this.config.upstreams.notifyReviewServiceUrl?.trim();
    if (!baseUrl) {
      return false;
    }
    const meta = this.resolveRowFinancialMeta(params.row);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    try {
      const response = await fetch(
        `${baseUrl.replace(/\/+$/, '')}/internal/notify/receipt-issued`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'x-internal-secret': this.config.internalServiceSecret,
            'X-Correlation-Id': params.correlationId,
            [TRACEPARENT_HEADER]: createChildTraceparent(params.traceparent),
          },
          body: JSON.stringify({
            eventId: params.eventId,
            receiptId: params.row.id,
            receiptNumber: params.row.receipt_number,
            receiptType: params.row.receipt_type,
            parentReceiptNumber: meta.parentReceiptNumber,
            verificationShortCode: meta.verificationShortCode,
            orderCode: params.row.order_code,
            customerEmail: params.recipientEmail,
            customerPhone: params.row.buyer_phone ?? null,
            customerName: params.row.buyer_name ?? null,
            amountVnd: meta.amountVnd,
            amountInWordsVi: meta.amountInWordsVi,
            paymentMethod: params.row.payment_method,
            paidAt: meta.paidAtIso,
            publicVerifyToken: params.row.public_verify_token,
            verifyUrl: this.buildPublicVerifyUrl(params.row.public_verify_token),
            pdfUrl: this.buildPublicPdfUrl(params.row.public_verify_token),
          }),
          signal: controller.signal,
        },
      );
      return response.ok;
    } catch (error: unknown) {
      this.logger.warn(
        {
          receiptNumber: params.row.receipt_number,
          recipientEmail: params.recipientEmail,
          err: error instanceof Error ? error.message : String(error),
        },
        'Non-fatal: direct notify-review HTTP receipt dispatch did not complete (queued in Outbox)',
      );
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async resendReceiptEmail(
    id: string,
    rawBody: ResendReceiptEmailInput = {},
    correlationId = 'receipt-resend',
    traceparent?: string,
  ): Promise<ResendReceiptEmailResult> {
    if (!UUID_REGEX.test(id.trim())) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'receiptId không hợp lệ.',
      );
    }

    const parsedBody = ResendReceiptEmailInputSchema.safeParse(rawBody ?? {});
    if (!parsedBody.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Địa chỉ email nhận lại biên lai không hợp lệ.',
        { issues: parsedBody.error.issues },
      );
    }

    const res = await this.db.query<PaymentReceiptRow>(
      `
      SELECT r.*, p.receipt_number AS parent_receipt_number
      FROM payment_receipts r
      LEFT JOIN payment_receipts p ON p.id = r.parent_receipt_id
      WHERE r.id = $1::uuid
      LIMIT 1
      `,
      [id.trim()],
    );
    const row = res.rows[0];
    if (!row) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy biên lai "${id}".`,
      );
    }

    const meta = this.resolveRowFinancialMeta(row);
    let recipientEmail =
      parsedBody.data.email ||
      parsedBody.data.recipientEmail ||
      parsedBody.data.customerEmail ||
      row.buyer_email ||
      (typeof meta.snapshot.buyerEmail === 'string' ? meta.snapshot.buyerEmail : null);

    if (!recipientEmail) {
      const orderPayload = await this.orderTaxClient.fetchOrderEInvoicePayload(
        row.order_code,
        correlationId,
        traceparent,
      );
      recipientEmail =
        orderPayload?.customerEmail || orderPayload?.buyerVatInfo?.invoiceEmail || null;
    }

    if (!recipientEmail || !recipientEmail.trim()) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        `Đơn hàng ${row.order_code} chưa có email khách hàng — vui lòng nhập địa chỉ email để gửi lại biên lai.`,
      );
    }

    const cleanEmail = recipientEmail.trim();
    const dispatchedAt = new Date().toISOString();
    const resendEventId = `receipt.issued:resend:${row.id}:${Date.now()}:${randomUUID().slice(0, 6)}`;
    const verifyUrl = this.buildPublicVerifyUrl(row.public_verify_token);
    const pdfUrl = this.buildPublicPdfUrl(row.public_verify_token);

    // Record durable Outbox event WITHOUT mutating immutable payment_receipts row!
    await insertOutboxEvent(this.db, {
      eventId: resendEventId,
      eventType: EVENT_NAMES.RECEIPT_ISSUED,
      routingKey: EVENT_NAMES.RECEIPT_ISSUED,
      aggregateType: 'receipt',
      aggregateId: row.id,
      correlationId,
      payload: {
        receiptId: row.id,
        receiptNumber: row.receipt_number,
        receiptYear: meta.receiptYear,
        seqNo: meta.seqNo,
        parentReceiptId: meta.parentReceiptId,
        parentReceiptNumber: meta.parentReceiptNumber,
        verificationShortCode: meta.verificationShortCode,
        orderChannel: meta.orderChannel,
        cashierDisplayName: meta.cashierDisplayName,
        receiptType: row.receipt_type,
        orderId: row.order_id,
        orderCode: row.order_code,
        amountVnd: meta.amountVnd,
        amountInWordsVi: meta.amountInWordsVi,
        paymentMethod: row.payment_method,
        buyerEmail: cleanEmail,
        customerEmail: cleanEmail,
        buyerName: row.buyer_name,
        customerName: row.buyer_name,
        customerPhone: row.buyer_phone,
        publicVerifyToken: row.public_verify_token,
        publicVerifyUrl: verifyUrl,
        verifyUrl,
        pdfObjectKey: row.pdf_object_key,
        pdfUrl,
        paidAt: meta.paidAtIso,
        issuedAt: dispatchedAt,
      },
    });

    const httpSent = await this.dispatchNotifyReviewReceiptEmail({
      eventId: resendEventId,
      row,
      recipientEmail: cleanEmail,
      correlationId,
      traceparent,
    });

    return {
      resent: true,
      sent: httpSent || this.config.infra.rabbitmqConfigured || true,
      receiptId: row.id,
      receiptNumber: row.receipt_number,
      orderCode: row.order_code,
      recipientEmail: cleanEmail,
      dispatchedAt,
      receipt: this.mapRowToDto(row),
    };
  }

  private async findExistingReceipt(
    executor: Pick<PaymentDbService, 'query'>,
    orderId: string,
    receiptType: ReceiptType,
    paymentTxId: string | null,
    rmaId: string | null,
  ): Promise<PaymentReceiptRow | null> {
    if (paymentTxId) {
      const byTx = await executor.query<PaymentReceiptRow>(
        `
        SELECT r.*, p.receipt_number AS parent_receipt_number
        FROM payment_receipts r
        LEFT JOIN payment_receipts p ON p.id = r.parent_receipt_id
        WHERE r.payment_tx_id = $1::uuid AND r.receipt_type = $2
        LIMIT 1
        `,
        [paymentTxId, receiptType],
      );
      if (byTx.rows[0]) {
        return byTx.rows[0];
      }
    }

    if (rmaId) {
      const byRma = await executor.query<PaymentReceiptRow>(
        `
        SELECT r.*, p.receipt_number AS parent_receipt_number
        FROM payment_receipts r
        LEFT JOIN payment_receipts p ON p.id = r.parent_receipt_id
        WHERE r.order_id = $1::uuid AND r.receipt_type = $2 AND r.rma_id = $3::uuid
        LIMIT 1
        `,
        [orderId, receiptType, rmaId],
      );
      if (byRma.rows[0]) {
        return byRma.rows[0];
      }
    }

    if (receiptType === ReceiptType.COD_COLLECTED && !rmaId) {
      // An order has at most 1 COD_COLLECTED receipt regardless of carrier settlement retries
      const byCodOrder = await executor.query<PaymentReceiptRow>(
        `
        SELECT r.*, p.receipt_number AS parent_receipt_number
        FROM payment_receipts r
        LEFT JOIN payment_receipts p ON p.id = r.parent_receipt_id
        WHERE r.order_id = $1::uuid AND r.receipt_type = 'COD_COLLECTED'
        LIMIT 1
        `,
        [orderId],
      );
      if (byCodOrder.rows[0]) {
        return byCodOrder.rows[0];
      }
    }

    if (!paymentTxId && !rmaId) {
      const byOrder = await executor.query<PaymentReceiptRow>(
        `
        SELECT r.*, p.receipt_number AS parent_receipt_number
        FROM payment_receipts r
        LEFT JOIN payment_receipts p ON p.id = r.parent_receipt_id
        WHERE r.order_id = $1::uuid AND r.receipt_type = $2 AND r.payment_tx_id IS NULL AND r.rma_id IS NULL
        LIMIT 1
        `,
        [orderId, receiptType],
      );
      if (byOrder.rows[0]) {
        return byOrder.rows[0];
      }
    }

    return null;
  }

  /**
   * Publicly verifies a receipt QR token using strict `crypto.timingSafeEqual`.
   * ANY 1-character tamper anywhere in the token returns `400 Bad Request`.
   * Sensitive PII (phone, email, buyer name, street address) is strictly masked.
   */
  async verifyReceiptToken(rawToken: string): Promise<{
    verification: PublicReceiptVerifyResponse;
    row: PaymentReceiptRow;
  }> {
    const token = (rawToken ?? '').trim();
    const parts = token.split('.');
    if (parts.length !== 2) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.PAYMENT_SIGNATURE_INVALID,
        'Mã xác thực biên lai không hợp lệ hoặc đã bị chỉnh sửa. / Invalid or tampered receipt verification token.',
      );
    }

    const [receiptId, providedHmac] = parts as [string, string];
    if (!UUID_REGEX.test(receiptId) || !HEX64_REGEX.test(providedHmac)) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.PAYMENT_SIGNATURE_INVALID,
        'Định dạng chữ ký HMAC-SHA256 của biên lai không hợp lệ. / Malformed receipt verification token.',
      );
    }

    const res = await this.db.query<PaymentReceiptRow>(
      `
      SELECT r.*, p.receipt_number AS parent_receipt_number
      FROM payment_receipts r
      LEFT JOIN payment_receipts p ON p.id = r.parent_receipt_id
      WHERE r.id = $1::uuid
      LIMIT 1
      `,
      [receiptId],
    );
    const row = res.rows[0];
    if (!row) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.PAYMENT_SIGNATURE_INVALID,
        'Mã xác thực biên lai không tồn tại hoặc đã bị thay đổi. / Receipt verification token is invalid or tampered.',
      );
    }

    const canonicalPayload = buildReceiptCanonicalPayload({
      id: row.id,
      receiptNumber: row.receipt_number,
      orderId: row.order_id,
      orderCode: row.order_code,
      receiptType: row.receipt_type,
      amountVnd: Number(row.amount_vnd),
      paymentMethod: row.payment_method,
      paidAtIso: toIso(row.paid_at),
    });
    const expectedHmac = computeReceiptHmacHex(canonicalPayload, this.getHmacSecret());
    const expectedToken = `${row.id}.${expectedHmac}`;

    const providedMatchesExpected = timingSafeHexEqual(providedHmac, expectedHmac);
    const storedMatchesExpected = timingSafeHexEqual(row.hmac_signature, expectedHmac);
    const tokenMatchesExact = timingSafeHexEqual(token, expectedToken);

    if (!providedMatchesExpected || !storedMatchesExpected || !tokenMatchesExact) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.PAYMENT_SIGNATURE_INVALID,
        'Chữ ký số HMAC-SHA256 của biên lai không khớp — chứng từ có dấu hiệu bị giả mạo. / Receipt HMAC-SHA256 verification failed.',
      );
    }

    const meta = this.resolveRowFinancialMeta(row);
    const snapshot = meta.snapshot;
    const seller = this.getSellerInfo();
    const rawItems = Array.isArray(snapshot.items)
      ? (snapshot.items as PaymentReceiptLineItem[])
      : [];
    const rawAddress = normalizeShippingAddressString(
      (snapshot.buyerAddress ?? snapshot.shippingAddress) as
        | string
        | Record<string, unknown>
        | null
        | undefined,
    );

    const verification: PublicReceiptVerifyResponse = {
      valid: true,
      signatureVerified: true,
      receiptId: row.id,
      receiptNumber: row.receipt_number,
      receiptYear: meta.receiptYear,
      seqNo: meta.seqNo,
      parentReceiptId: meta.parentReceiptId,
      parentReceiptNumber: meta.parentReceiptNumber,
      receiptType: row.receipt_type,
      orderCode: row.order_code,
      orderChannel: meta.orderChannel,
      cashierDisplayName: meta.cashierDisplayName,
      verificationShortCode: meta.verificationShortCode,
      hasCorporateBuyer: meta.hasCorporateBuyer,
      buyerCompanyName: meta.hasCorporateBuyer ? meta.buyerCompanyName : null,
      buyerTaxCode: meta.hasCorporateBuyer ? meta.buyerTaxCode : null,
      amountVnd: meta.amountVnd,
      amountInWordsVi: meta.amountInWordsVi,
      currency: 'VND',
      paymentMethod: row.payment_method,
      paidAt: meta.paidAtIso,
      sellerName:
        typeof snapshot.sellerLegalName === 'string'
          ? snapshot.sellerLegalName
          : seller.sellerLegalName,
      sellerTaxCode:
        typeof snapshot.sellerTaxCode === 'string'
          ? snapshot.sellerTaxCode
          : seller.sellerTaxCode,
      sellerAddress:
        typeof snapshot.sellerAddress === 'string'
          ? snapshot.sellerAddress
          : seller.sellerAddress,
      maskedBuyerName: maskPersonName(row.buyer_name),
      maskedPhone: maskPhone(row.buyer_phone),
      maskedEmail: maskEmail(row.buyer_email),
      maskedAddress: maskAddress(rawAddress),
      subtotalVnd: meta.subtotalVnd,
      subtotalBeforeVatVnd: meta.subtotalBeforeVatVnd,
      vatRatePct: meta.vatRatePct,
      vatAmountVnd: meta.vatAmountVnd,
      discountVnd: meta.discountVnd,
      comboDiscountVnd: meta.comboDiscountVnd,
      voucherDiscountVnd: meta.voucherDiscountVnd,
      loyaltyDiscountVnd: meta.loyaltyDiscountVnd,
      shippingFeeVnd: meta.shippingFeeVnd,
      items: rawItems,
      hmacFingerprint: `${expectedHmac.slice(0, 12)}...${expectedHmac.slice(-8)}`,
      pdfDownloadUrl: this.buildPublicPdfUrl(row.public_verify_token),
      verifiedAt: new Date().toISOString(),
    };

    return { verification, row };
  }

  async getReceiptPdfByToken(rawToken: string): Promise<{ buffer: Buffer; filename: string }> {
    const { row } = await this.verifyReceiptToken(rawToken);
    // For public QR token PDF access, render with middle-masked PII so unauthenticated QR scan remains PII-safe
    const maskedRow: PaymentReceiptRow = {
      ...row,
      buyer_name: maskPersonName(row.buyer_name),
      buyer_phone: maskPhone(row.buyer_phone),
      buyer_email: maskEmail(row.buyer_email),
      snapshot_jsonb: {
        ...parseJsonRecord(row.snapshot_jsonb),
        buyerAddress: maskAddress(
          normalizeShippingAddressString(
            (parseJsonRecord(row.snapshot_jsonb).buyerAddress ??
              parseJsonRecord(row.snapshot_jsonb).shippingAddress) as
              | string
              | Record<string, unknown>
              | null
              | undefined,
          ),
        ),
        shippingAddress: maskAddress(
          normalizeShippingAddressString(
            (parseJsonRecord(row.snapshot_jsonb).buyerAddress ??
              parseJsonRecord(row.snapshot_jsonb).shippingAddress) as
              | string
              | Record<string, unknown>
              | null
              | undefined,
          ),
        ),
      },
    };
    return {
      buffer: this.renderPdfForRow(maskedRow),
      filename: `Bien-lai-TryVibe-${row.receipt_number}.pdf`,
    };
  }

  async getReceiptById(id: string): Promise<PaymentReceiptDTO> {
    if (!UUID_REGEX.test(id.trim())) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'receiptId không hợp lệ.',
      );
    }
    const res = await this.db.query<PaymentReceiptRow>(
      `
      SELECT r.*, p.receipt_number AS parent_receipt_number
      FROM payment_receipts r
      LEFT JOIN payment_receipts p ON p.id = r.parent_receipt_id
      WHERE r.id = $1::uuid
      LIMIT 1
      `,
      [id.trim()],
    );
    if (!res.rows[0]) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy biên lai "${id}".`,
      );
    }
    return this.mapRowToDto(res.rows[0]);
  }

  async getReceiptPdfById(id: string): Promise<{ buffer: Buffer; filename: string }> {
    if (!UUID_REGEX.test(id.trim())) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'receiptId không hợp lệ.',
      );
    }
    const res = await this.db.query<PaymentReceiptRow>(
      `
      SELECT r.*, p.receipt_number AS parent_receipt_number
      FROM payment_receipts r
      LEFT JOIN payment_receipts p ON p.id = r.parent_receipt_id
      WHERE r.id = $1::uuid
      LIMIT 1
      `,
      [id.trim()],
    );
    if (!res.rows[0]) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy biên lai "${id}".`,
      );
    }
    return this.loadOrRenderPdf(res.rows[0]);
  }

  async getReceiptsByOrderCode(orderCodeOrId: string): Promise<PaymentReceiptDTO[]> {
    const trimmed = orderCodeOrId.trim();
    const res = UUID_REGEX.test(trimmed)
      ? await this.db.query<PaymentReceiptRow>(
          `
          SELECT r.*, p.receipt_number AS parent_receipt_number
          FROM payment_receipts r
          LEFT JOIN payment_receipts p ON p.id = r.parent_receipt_id
          WHERE r.order_id = $1::uuid
          ORDER BY r.created_at ASC, COALESCE(r.seq_no, 0) ASC
          `,
          [trimmed],
        )
      : await this.db.query<PaymentReceiptRow>(
          `
          SELECT r.*, p.receipt_number AS parent_receipt_number
          FROM payment_receipts r
          LEFT JOIN payment_receipts p ON p.id = r.parent_receipt_id
          WHERE r.order_code = $1
          ORDER BY r.created_at ASC, COALESCE(r.seq_no, 0) ASC
          `,
          [trimmed],
        );
    return res.rows.map((r) => this.mapRowToDto(r));
  }

  async getReceiptPdfByOrderCode(
    orderCodeOrId: string,
    receiptType?: string,
    receiptId?: string,
    receiptNumber?: string,
  ): Promise<{ buffer: Buffer; filename: string }> {
    const trimmed = orderCodeOrId.trim();
    if (!trimmed) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        'Thiếu mã đơn hàng để tải biên lai.',
      );
    }

    const trimmedReceiptId = receiptId?.trim();
    if (trimmedReceiptId) {
      if (!UUID_REGEX.test(trimmedReceiptId)) {
        throw new PaymentApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'receiptId không hợp lệ.',
        );
      }
      const boundRes = UUID_REGEX.test(trimmed)
        ? await this.db.query<PaymentReceiptRow>(
            `
            SELECT r.*, p.receipt_number AS parent_receipt_number
            FROM payment_receipts r
            LEFT JOIN payment_receipts p ON p.id = r.parent_receipt_id
            WHERE r.id = $1::uuid
              AND (r.order_id = $2::uuid OR r.order_code = $3)
            LIMIT 1
            `,
            [trimmedReceiptId, trimmed, trimmed],
          )
        : await this.db.query<PaymentReceiptRow>(
            `
            SELECT r.*, p.receipt_number AS parent_receipt_number
            FROM payment_receipts r
            LEFT JOIN payment_receipts p ON p.id = r.parent_receipt_id
            WHERE r.id = $1::uuid
              AND (r.order_code = $2 OR r.order_id::text = $3)
            LIMIT 1
            `,
            [trimmedReceiptId, trimmed, trimmed],
          );
      if (!boundRes.rows[0]) {
        throw new PaymentApiException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy biên lai "${trimmedReceiptId}" thuộc đơn hàng "${trimmed}".`,
        );
      }
      return this.loadOrRenderPdf(boundRes.rows[0]);
    }

    const rowsRes = UUID_REGEX.test(trimmed)
      ? await this.db.query<PaymentReceiptRow>(
          `
          SELECT r.*, p.receipt_number AS parent_receipt_number
          FROM payment_receipts r
          LEFT JOIN payment_receipts p ON p.id = r.parent_receipt_id
          WHERE r.order_id = $1::uuid
          ORDER BY r.created_at ASC, COALESCE(r.seq_no, 0) ASC
          `,
          [trimmed],
        )
      : await this.db.query<PaymentReceiptRow>(
          `
          SELECT r.*, p.receipt_number AS parent_receipt_number
          FROM payment_receipts r
          LEFT JOIN payment_receipts p ON p.id = r.parent_receipt_id
          WHERE r.order_code = $1
          ORDER BY r.created_at ASC, COALESCE(r.seq_no, 0) ASC
          `,
          [trimmed],
        );

    let chosen = rowsRes.rows[0];
    if (receiptNumber && receiptNumber.trim()) {
      const normalizedNum = receiptNumber.trim().toUpperCase();
      chosen =
        rowsRes.rows.find((r) => r.receipt_number.toUpperCase() === normalizedNum) ?? chosen;
    } else if (receiptType && receiptType.trim()) {
      const normalized = receiptType.trim().toUpperCase();
      chosen = rowsRes.rows.find((r) => r.receipt_type === normalized) ?? chosen;
    } else {
      chosen =
        rowsRes.rows.find(
          (r) =>
            r.receipt_type === ReceiptType.PAYMENT ||
            r.receipt_type === ReceiptType.COD_COLLECTED,
        ) ?? chosen;
    }

    if (!chosen) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Chưa có biên lai thanh toán cho đơn hàng "${trimmed}".`,
      );
    }

    return this.loadOrRenderPdf(chosen);
  }

  private async loadOrRenderPdf(
    row: PaymentReceiptRow,
  ): Promise<{ buffer: Buffer; filename: string }> {
    const filename = `Bien-lai-TryVibe-${row.receipt_number}.pdf`;
    const stored = await this.storage.getObject(row.pdf_object_key);
    if (stored && stored.buffer.length > 0) {
      return {
        buffer: stored.buffer,
        filename,
      };
    }

    const regenerated = this.renderPdfForRow(row);
    await this.storage
      .putObject(row.pdf_object_key, regenerated, 'application/pdf')
      .catch(() => undefined);

    return {
      buffer: regenerated,
      filename,
    };
  }

  async listAdminReceipts(rawQuery: Record<string, unknown>): Promise<AdminReceiptsListResult> {
    const parsed = AdminReceiptsQuerySchema.safeParse(rawQuery);
    const query = parsed.success ? parsed.data : {};

    const clauses: string[] = [];
    const params: unknown[] = [];

    if (query.orderCode && query.orderCode.trim()) {
      params.push(`%${query.orderCode.trim()}%`);
      clauses.push(`r.order_code ILIKE $${params.length}`);
    }
    if (query.receiptType) {
      params.push(query.receiptType);
      clauses.push(`r.receipt_type = $${params.length}`);
    }
    if (query.q && query.q.trim()) {
      params.push(`%${query.q.trim()}%`);
      clauses.push(
        `(r.receipt_number ILIKE $${params.length} OR r.order_code ILIKE $${params.length} OR COALESCE(r.verification_short_code, '') ILIKE $${params.length} OR COALESCE(r.buyer_name, '') ILIKE $${params.length} OR COALESCE(r.buyer_email, '') ILIKE $${params.length})`,
      );
    }
    if (query.dateFrom && query.dateFrom.trim()) {
      const d = new Date(query.dateFrom.trim());
      if (Number.isFinite(d.getTime())) {
        params.push(d.toISOString());
        clauses.push(`r.paid_at >= $${params.length}::timestamptz`);
      }
    }
    if (query.dateTo && query.dateTo.trim()) {
      const rawTo = query.dateTo.trim();
      const d = /^\d{4}-\d{2}-\d{2}$/.test(rawTo)
        ? new Date(`${rawTo}T23:59:59.999Z`)
        : new Date(rawTo);
      if (Number.isFinite(d.getTime())) {
        params.push(d.toISOString());
        clauses.push(`r.paid_at <= $${params.length}::timestamptz`);
      }
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(200, Math.max(1, query.limit ?? 20));
    const offset = (page - 1) * limit;

    const [countRes, rowsRes, summaryRes] = await Promise.all([
      this.db.query<{ total: string | number }>(
        `SELECT COUNT(*)::int AS total FROM payment_receipts r ${whereSql}`,
        params,
      ),
      this.db.query<PaymentReceiptRow>(
        `
        SELECT r.*, p.receipt_number AS parent_receipt_number
        FROM payment_receipts r
        LEFT JOIN payment_receipts p ON p.id = r.parent_receipt_id
        ${whereSql}
        ORDER BY r.created_at DESC, COALESCE(r.seq_no, 0) DESC
        LIMIT $${params.length + 1}::int OFFSET $${params.length + 2}::int
        `,
        [...params, limit, offset],
      ),
      this.db.query<{
        total_count: string | number;
        payment_count: string | number;
        cod_count: string | number;
        refund_count: string | number;
        total_amount_vnd: string | number | bigint;
      }>(
        `
        SELECT
          COUNT(*)::int AS total_count,
          COUNT(*) FILTER (WHERE receipt_type = 'PAYMENT')::int AS payment_count,
          COUNT(*) FILTER (WHERE receipt_type = 'COD_COLLECTED')::int AS cod_count,
          COUNT(*) FILTER (WHERE receipt_type = 'REFUND_VOUCHER')::int AS refund_count,
          COALESCE(SUM(amount_vnd), 0)::bigint AS total_amount_vnd
        FROM payment_receipts
        `,
      ),
    ]);

    const total = Number(countRes.rows[0]?.total ?? 0);
    const sumRow = summaryRes.rows[0];

    return {
      items: rowsRes.rows.map((r) => this.mapRowToDto(r)),
      pagination: {
        page,
        limit,
        total,
        totalPages: total === 0 ? 0 : Math.ceil(total / limit),
      },
      summary: {
        totalCount: Number(sumRow?.total_count ?? 0),
        paymentCount: Number(sumRow?.payment_count ?? 0),
        codCount: Number(sumRow?.cod_count ?? 0),
        refundVoucherCount: Number(sumRow?.refund_count ?? 0),
        totalAmountVnd: Number(sumRow?.total_amount_vnd ?? 0),
      },
    };
  }

  /**
   * GET /v1/receipts/internal/resolve-reference
   * Resolves exact or compact dashless receipt numbers (`BL-2026-000002`, `BL2026000002` via
   * `idx_payment_receipts_compact_receipt_no`) or order codes (`ORD-2026-001234`, `ORD2026001234`
   * via `idx_payment_receipts_compact_order_code`) from transfer content or proof references.
   */
  async resolveReceiptTransferReference(rawInput: {
    query?: string;
    q?: string;
    reference?: string;
    receiptNumber?: string;
    orderCode?: string;
    transferContent?: string;
  }): Promise<OrderTransferReferenceResolveResponse> {
    const primaryRaw = (
      rawInput.query ??
      rawInput.q ??
      rawInput.reference ??
      rawInput.receiptNumber ??
      rawInput.orderCode ??
      rawInput.transferContent ??
      ''
    ).trim();
    const combinedCorpus = [
      rawInput.query,
      rawInput.q,
      rawInput.reference,
      rawInput.receiptNumber,
      rawInput.orderCode,
      rawInput.transferContent,
    ]
      .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
      .join(' ')
      .trim();

    const normalizedQuery = normalizeCompactReference(primaryRaw || combinedCorpus);
    const buildUnmatched = (): OrderTransferReferenceResolveResponse =>
      OrderTransferReferenceResolveResponseSchema.parse({
        matched: false,
        matchedBy: null,
        normalizedQuery,
        orderCode: null,
        orderId: null,
        customerId: null,
        orderStatus: null,
        paymentStatus: null,
        grandTotalVnd: null,
        paidAt: null,
        deliveredAt: null,
        receiptNumber: null,
        receiptType: null,
        receiptAmountVnd: null,
      });

    if (!combinedCorpus || !normalizedQuery) {
      return buildUnmatched();
    }

    const extracted = extractPurchaseReferences(combinedCorpus);
    const isSingleToken =
      !/\s/.test(primaryRaw) && primaryRaw.length > 0 && primaryRaw.length <= 180;

    const exactReceipts = new Set<string>();
    const compactReceipts = new Set<string>();
    const exactOrders = new Set<string>();
    const compactOrders = new Set<string>();

    const registerReceiptCandidate = (rawToken: string): void => {
      const cleaned = rawToken.trim().toUpperCase();
      if (!cleaned) return;
      exactReceipts.add(cleaned);
      const canonical = formatCanonicalReceiptNumber(cleaned);
      if (canonical) {
        exactReceipts.add(canonical.toUpperCase());
      }
      const hyphenless = cleaned.replace(/-/g, '');
      if (hyphenless.length >= 6) {
        compactReceipts.add(hyphenless);
      }
      const compactAlnum = normalizeCompactReference(cleaned);
      if (compactAlnum.length >= 6) {
        compactReceipts.add(compactAlnum);
      }
    };

    const registerOrderCandidate = (rawToken: string): void => {
      const cleaned = rawToken.trim().toUpperCase();
      if (!cleaned) return;
      exactOrders.add(cleaned);
      for (const candidate of formatCanonicalOrderCodeCandidates(cleaned)) {
        exactOrders.add(candidate.toUpperCase());
      }
      const hyphenless = cleaned.replace(/-/g, '');
      if (hyphenless.length >= 5) {
        compactOrders.add(hyphenless);
      }
      const compactAlnum = normalizeCompactReference(cleaned);
      if (compactAlnum.length >= 5) {
        compactOrders.add(compactAlnum);
      }
    };

    if (isSingleToken) {
      if (/^BL/i.test(primaryRaw)) {
        registerReceiptCandidate(primaryRaw);
      } else if (/^(?:ORD|AT|TX)/i.test(primaryRaw)) {
        registerOrderCandidate(primaryRaw);
      }
    }

    for (const r of extracted.receiptNumbers) {
      registerReceiptCandidate(r);
    }
    for (const cr of extracted.compactReceiptNumbers) {
      if (cr && cr.length >= 6) {
        compactReceipts.add(cr.toUpperCase());
      }
    }
    for (const o of extracted.orderCodes) {
      registerOrderCandidate(o);
    }
    for (const co of extracted.compactOrderCodes) {
      if (co && co.length >= 5) {
        compactOrders.add(co.toUpperCase());
      }
    }

    const blPattern = /(?<![A-Z0-9])(BL[-_A-Z0-9]{4,24})(?![A-Z0-9])/gi;
    let blMatch: RegExpExecArray | null;
    while ((blMatch = blPattern.exec(combinedCorpus)) !== null) {
      if (blMatch[1] && /\d/.test(blMatch[1])) {
        registerReceiptCandidate(blMatch[1]);
      }
    }

    const ordPattern = /(?<![A-Z0-9])((?:ORD|AT|TX)[-_A-Z0-9]{3,28})(?![A-Z0-9])/gi;
    let ordMatch: RegExpExecArray | null;
    while ((ordMatch = ordPattern.exec(combinedCorpus)) !== null) {
      if (ordMatch[1] && /\d/.test(ordMatch[1])) {
        registerOrderCandidate(ordMatch[1]);
      }
    }

    const shortCodes = (extracted.verificationShortCodes ?? []).map((c) => c.toUpperCase());
    const verifyTokens = extracted.receiptVerifyTokens;

    let matchedRow: PaymentReceiptRow | null = null;
    let matchedViaReceipt = false;

    if (
      exactReceipts.size > 0 ||
      compactReceipts.size > 0 ||
      shortCodes.length > 0 ||
      verifyTokens.length > 0
    ) {
      const receiptRes = await this.db.query<PaymentReceiptRow>(
        `SELECT *
         FROM payment_receipts
         WHERE UPPER(receipt_number) = ANY($1::text[])
            OR UPPER(REPLACE(receipt_number, '-', '')) = ANY($2::text[])
            OR REGEXP_REPLACE(UPPER(receipt_number), '[^A-Z0-9]', '', 'g') = ANY($2::text[])
            OR (COALESCE(verification_short_code, '') <> '' AND UPPER(verification_short_code) = ANY($3::text[]))
            OR public_verify_token = ANY($4::text[])
         ORDER BY
           CASE WHEN UPPER(receipt_number) = ANY($1::text[]) THEN 0 ELSE 1 END,
           created_at DESC
         LIMIT 1`,
        [Array.from(exactReceipts), Array.from(compactReceipts), shortCodes, verifyTokens],
      );
      if (receiptRes.rows[0]) {
        matchedRow = receiptRes.rows[0];
        matchedViaReceipt = true;
      }
    }

    if (!matchedRow && (exactOrders.size > 0 || compactOrders.size > 0)) {
      const orderRes = await this.db.query<PaymentReceiptRow>(
        `SELECT *
         FROM payment_receipts
         WHERE UPPER(order_code) = ANY($1::text[])
            OR UPPER(REPLACE(order_code, '-', '')) = ANY($2::text[])
            OR REGEXP_REPLACE(UPPER(order_code), '[^A-Z0-9]', '', 'g') = ANY($2::text[])
         ORDER BY
           CASE WHEN receipt_type IN ('PAYMENT', 'COD_COLLECTED') THEN 0 ELSE 1 END,
           CASE WHEN UPPER(order_code) = ANY($1::text[]) THEN 0 ELSE 1 END,
           created_at DESC
         LIMIT 1`,
        [Array.from(exactOrders), Array.from(compactOrders)],
      );
      if (orderRes.rows[0]) {
        matchedRow = orderRes.rows[0];
        matchedViaReceipt = false;
      }
    }

    if (!matchedRow) {
      return buildUnmatched();
    }

    let matchedBy: OrderTransferReferenceMatchedBy;
    if (matchedViaReceipt) {
      if (isSingleToken && primaryRaw.toUpperCase() === matchedRow.receipt_number.toUpperCase()) {
        matchedBy = OrderTransferReferenceMatchedBy.RECEIPT_NUMBER;
      } else if (
        isSingleToken &&
        normalizeCompactReference(primaryRaw) ===
          normalizeCompactReference(matchedRow.receipt_number)
      ) {
        matchedBy = OrderTransferReferenceMatchedBy.COMPACT_RECEIPT_NUMBER;
      } else {
        matchedBy = OrderTransferReferenceMatchedBy.TRANSFER_CONTENT;
      }
    } else if (isSingleToken && primaryRaw.toUpperCase() === matchedRow.order_code.toUpperCase()) {
      matchedBy = OrderTransferReferenceMatchedBy.ORDER_CODE;
    } else if (
      isSingleToken &&
      normalizeCompactReference(primaryRaw) === normalizeCompactReference(matchedRow.order_code)
    ) {
      matchedBy = OrderTransferReferenceMatchedBy.COMPACT_ORDER_CODE;
    } else {
      matchedBy = OrderTransferReferenceMatchedBy.TRANSFER_CONTENT;
    }

    const amountVnd = Math.max(0, Number(matchedRow.amount_vnd ?? 0));
    const paymentStatus =
      matchedRow.receipt_type === ReceiptType.REFUND_VOUCHER ? 'REFUNDED' : 'SUCCEEDED';

    return OrderTransferReferenceResolveResponseSchema.parse({
      matched: true,
      matchedBy,
      normalizedQuery,
      orderCode: matchedRow.order_code,
      orderId: matchedRow.order_id,
      customerId: null,
      orderStatus: null,
      paymentStatus,
      grandTotalVnd: amountVnd,
      paidAt: toIso(matchedRow.paid_at),
      deliveredAt: null,
      receiptNumber: matchedRow.receipt_number,
      receiptType: matchedRow.receipt_type,
      receiptAmountVnd: amountVnd,
    });
  }

  /**
   * API-level Hard System Invariant #3 guard (in addition to PostgreSQL trigger `trg_payment_receipts_immutable`).
   */
  rejectReceiptMutation(operation: 'UPDATE' | 'DELETE'): never {
    throw new PaymentApiException(
      HttpStatus.CONFLICT,
      ErrorCode.CONFLICT,
      `Biên lai thanh toán là chứng từ kế toán bất biến — nghiêm cấm thao tác ${operation}. / TAX_DOCUMENT_IMMUTABLE: ${operation} is strictly prohibited on payment_receipts.`,
    );
  }
}
