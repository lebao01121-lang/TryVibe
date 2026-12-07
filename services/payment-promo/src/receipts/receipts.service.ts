import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import {
  AdminReceiptsQuerySchema,
  ErrorCode,
  EVENT_NAMES,
  numberToVietnameseDongWords,
  ReceiptType,
  ReceiptTypeSchema,
  type PagePagination,
  type PaymentReceiptDTO,
  type PaymentReceiptLineItem,
  type PublicReceiptVerifyResponse,
} from '@atelier/contracts';
import { insertOutboxEvent } from '@atelier/db-client';
import { createLogger } from '@atelier/observability';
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
import { OrderTaxClientService } from '../documents/order-tax-client.service';
import { buildPurchaseReceiptPdf } from '../documents/tax-pdf.util';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX64_REGEX = /^[0-9a-f]{64}$/i;

const IssueReceiptInputSchema = z.object({
  orderId: z.string().regex(UUID_REGEX, 'orderId phải là UUID hợp lệ.'),
  orderCode: z.string().trim().min(1).max(32),
  paymentTxId: z.string().regex(UUID_REGEX).nullable().optional(),
  rmaId: z.string().regex(UUID_REGEX).nullable().optional(),
  receiptType: ReceiptTypeSchema,
  amountVnd: z.coerce.number().int().nonnegative(),
  paymentMethod: z.string().trim().min(1).max(32),
  paidAt: z.string().min(1).optional(),
  buyerName: z.string().trim().max(255).nullable().optional(),
  buyerEmail: z.string().trim().email().max(255).nullable().optional().or(z.literal('')).or(z.null()),
  buyerPhone: z.string().trim().max(32).nullable().optional(),
  shippingAddress: z.string().trim().max(400).nullable().optional(),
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
        qty: z.coerce.number().int().positive(),
        unitPriceVnd: z.coerce.number().int().nonnegative(),
        allocatedDiscountVnd: z.coerce.number().int().nonnegative().optional(),
        lineTotalVnd: z.coerce.number().int(),
      }),
    )
    .optional(),
});

export type IssueReceiptInput = z.input<typeof IssueReceiptInputSchema>;

interface PaymentReceiptRow {
  id: string;
  receipt_number: string;
  order_id: string;
  order_code: string;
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

function toIso(value: Date | string | null | undefined): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
  }
  return new Date().toISOString();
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
  // Keep only district / province tail; mask exact street number
  return `***, ${parts.slice(-2).join(', ')}`;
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
    return {
      sellerLegalName: einv.sellerLegalName,
      sellerTaxCode: einv.sellerTaxCode,
      sellerAddress: einv.sellerAddress,
    };
  }

  private buildPublicVerifyUrl(publicVerifyToken: string): string {
    return `${this.config.storefrontPublicUrl}/bien-lai/${encodeURIComponent(publicVerifyToken)}`;
  }

  private buildPublicPdfUrl(publicVerifyToken: string): string {
    return `${this.config.bffPublicUrl}/bff/v1/storefront/receipts/verify/${encodeURIComponent(publicVerifyToken)}/pdf`;
  }

  private mapRowToDto(row: PaymentReceiptRow): PaymentReceiptDTO {
    const amountVnd = Number(row.amount_vnd);
    const snapshot = parseJsonRecord(row.snapshot_jsonb);
    return {
      id: row.id,
      receiptNumber: row.receipt_number,
      orderId: row.order_id,
      orderCode: row.order_code,
      paymentTxId: row.payment_tx_id ?? null,
      rmaId: row.rma_id ?? null,
      receiptType: row.receipt_type,
      amountVnd,
      amountInWordsVi: numberToVietnameseDongWords(amountVnd),
      paymentMethod: row.payment_method,
      paidAt: toIso(row.paid_at),
      snapshot,
      pdfObjectKey: row.pdf_object_key,
      pdfUrl: this.buildPublicPdfUrl(row.public_verify_token),
      hmacSignature: row.hmac_signature,
      publicVerifyToken: row.public_verify_token,
      publicVerifyUrl: this.buildPublicVerifyUrl(row.public_verify_token),
      createdAt: toIso(row.created_at),
    };
  }

  private renderPdfForRow(row: PaymentReceiptRow): Buffer {
    const snapshot = parseJsonRecord(row.snapshot_jsonb);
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
            qty: Math.max(1, Number(it.qty ?? 1)),
            unitPriceVnd: Math.max(0, Number(it.unitPriceVnd ?? row.amount_vnd)),
            lineTotalVnd: Number(it.lineTotalVnd ?? row.amount_vnd),
          }))
        : [
            {
              skuCode: null,
              itemName:
                row.receipt_type === ReceiptType.REFUND_VOUCHER
                  ? `Hoàn tiền đơn hàng ${row.order_code}`
                  : `Thanh toán đơn hàng ${row.order_code}`,
              qty: 1,
              unitPriceVnd: Number(row.amount_vnd),
              lineTotalVnd: Number(row.amount_vnd),
            },
          ];

    return buildPurchaseReceiptPdf({
      receiptNumber: row.receipt_number,
      receiptType: row.receipt_type,
      orderCode: row.order_code,
      paymentMethod: row.payment_method,
      amountVnd: Number(row.amount_vnd),
      paidAtIso: toIso(row.paid_at),
      buyerName: row.buyer_name,
      buyerEmail: row.buyer_email,
      buyerPhoneMasked: maskPhone(row.buyer_phone),
      providerTxId: typeof snapshot.providerTxId === 'string' ? snapshot.providerTxId : null,
      discountVnd: Number(snapshot.discountVnd ?? 0) || 0,
      shippingFeeVnd: Number(snapshot.shippingFeeVnd ?? 0) || 0,
      verifyUrl: this.buildPublicVerifyUrl(row.public_verify_token),
      hmacPrefix: row.hmac_signature.slice(0, 16),
      sellerLegalName: seller.sellerLegalName,
      sellerTaxCode: seller.sellerTaxCode,
      sellerAddress: seller.sellerAddress,
      items,
    });
  }

  /**
   * Atomically issues an immutable `BL-{YYYY}-{6-digit}` Purchase Receipt or Refund Voucher.
   *
   * Hard System Invariant #3:
   * - Validates ALL inputs BEFORE acquiring `SELECT ... FOR UPDATE` on `receipt_sequences`.
   * - Idempotent per `(payment_tx_id, receipt_type)` or `(order_id, receipt_type, rma_id)` or `(order_id, receipt_type)`.
   * - Generates genuine `%PDF-1.4` with ISO/IEC 18004 QR code pointing to `${STOREFRONT_URL}/bien-lai/${token}`.
   * - Persists PDF in private bucket `atelier-documents` and emits `receipt.issued` via transactional Outbox.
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

    // 3. Optional non-fatal enrichment from order-rma (items, buyer contact, discount, shipping)
    let buyerName = input.buyerName ?? null;
    let buyerEmail = normalizedEmail;
    let buyerPhone = input.buyerPhone ?? null;
    let shippingAddress = input.shippingAddress ?? null;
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
      qty: it.qty,
      unitPriceVnd: it.unitPriceVnd,
      allocatedDiscountVnd: it.allocatedDiscountVnd,
      lineTotalVnd: it.lineTotalVnd,
    }));

    if (items.length === 0 || !buyerEmail || !buyerName) {
      const orderPayload = await this.orderTaxClient.fetchOrderEInvoicePayload(
        input.orderCode,
        correlationId,
      );
      if (orderPayload) {
        buyerName = buyerName ?? orderPayload.customerName ?? null;
        buyerEmail = buyerEmail ?? orderPayload.customerEmail ?? null;
        buyerPhone = buyerPhone ?? orderPayload.customerPhone ?? null;
        shippingAddress = shippingAddress ?? orderPayload.shippingAddress ?? null;
        subtotalVnd = subtotalVnd ?? orderPayload.subtotalVnd;
        comboDiscountVnd = comboDiscountVnd || Number(orderPayload.comboDiscountVnd ?? 0);
        voucherDiscountVnd = voucherDiscountVnd || Number(orderPayload.voucherDiscountVnd ?? 0);
        loyaltyPointsUsed = loyaltyPointsUsed || Number(orderPayload.loyaltyPointsUsed ?? 0);
        loyaltyDiscountVnd = loyaltyDiscountVnd || Number(orderPayload.loyaltyDiscountVnd ?? 0);
        shippingDiscountVnd = shippingDiscountVnd || Number(orderPayload.shippingDiscountVnd ?? 0);
        discountVnd = discountVnd ?? orderPayload.totalDiscountVnd;
        shippingFeeVnd = shippingFeeVnd ?? orderPayload.shippingFeeVnd;
        if (items.length === 0 && Array.isArray(orderPayload.items) && orderPayload.items.length > 0) {
          items = orderPayload.items.map((it) => ({
            orderItemId: it.orderItemId ?? undefined,
            skuCode: it.skuCode ?? undefined,
            productName: it.itemName || it.productName || 'Sản phẩm TryVibe Atelier',
            colorName: it.colorName ?? undefined,
            sizeCode: it.sizeCode ?? undefined,
            qty: Math.max(1, Number(it.activeQty ?? it.qty ?? 1)),
            unitPriceVnd: Math.max(0, Number(it.unitPriceVnd ?? 0)),
            allocatedDiscountVnd: Math.max(0, Number(it.allocatedDiscountVnd ?? 0)),
            lineTotalVnd: Number(it.netLineTotalVnd ?? it.grossLineTotalVnd ?? it.unitPriceVnd * it.qty),
          }));
        }
      }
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
    const year = new Date(paidAtIso).getUTCFullYear() || new Date().getUTCFullYear();
    const snapshot: Record<string, unknown> = {
      orderCode: input.orderCode,
      receiptType: input.receiptType,
      paymentMethod: input.paymentMethod.toUpperCase(),
      providerTxId: input.providerTxId ?? null,
      reason: input.reason ?? null,
      subtotalVnd: subtotalVnd ?? input.amountVnd,
      comboDiscountVnd,
      voucherDiscountVnd,
      loyaltyPointsUsed,
      loyaltyDiscountVnd,
      shippingDiscountVnd,
      discountVnd: effectiveDiscountVnd,
      shippingFeeVnd: effectiveShippingFeeVnd,
      shippingAddress,
      sellerLegalName: seller.sellerLegalName,
      sellerTaxCode: seller.sellerTaxCode,
      sellerAddress: seller.sellerAddress,
      items,
    };

    // 4. Atomic gap-free sequence allocation + immutable insert + transactional Outbox event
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

        // Re-check idempotency AFTER acquiring the FOR UPDATE sequence lock so concurrent retries
        // for the same receipt return idempotent replay cleanly instead of failing with 23505.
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
          paymentMethod: input.paymentMethod,
          paidAtIso,
        });
        const hmacSignature = computeReceiptHmacHex(canonicalPayload, this.getHmacSecret());
        const publicVerifyToken = `${receiptId}.${hmacSignature}`;
        const pdfObjectKey = `receipts/${year}/${receiptNumber}.pdf`;

        const insertedRes = await tx.query<PaymentReceiptRow>(
          `
          INSERT INTO payment_receipts (
            id, receipt_number, order_id, order_code, payment_tx_id, rma_id,
            receipt_type, amount_vnd, payment_method, paid_at,
            buyer_name, buyer_email, buyer_phone,
            snapshot_jsonb, pdf_object_key, hmac_signature, public_verify_token
          )
          VALUES (
            $1::uuid, $2, $3::uuid, $4, $5::uuid, $6::uuid,
            $7, $8::bigint, $9, $10::timestamptz,
            $11, $12, $13,
            $14::jsonb, $15, $16, $17
          )
          RETURNING *
          `,
          [
            receiptId,
            receiptNumber,
            input.orderId,
            input.orderCode,
            input.paymentTxId ?? null,
            input.rmaId ?? null,
            input.receiptType,
            input.amountVnd,
            input.paymentMethod.trim().toUpperCase(),
            paidAtIso,
            buyerName,
            buyerEmail,
            buyerPhone,
            JSON.stringify(snapshot),
            pdfObjectKey,
            hmacSignature,
            publicVerifyToken,
          ],
        );

        const row = insertedRes.rows[0]!;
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
            receiptType: input.receiptType,
            orderId: input.orderId,
            orderCode: input.orderCode,
            paymentTxId: input.paymentTxId ?? null,
            rmaId: input.rmaId ?? null,
            amountVnd: input.amountVnd,
            paymentMethod: input.paymentMethod.trim().toUpperCase(),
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

    // 5. Render %PDF-1.4 with ISO/IEC 18004 QR and store in private bucket `atelier-documents`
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
    }

    return this.mapRowToDto(createdRow.row);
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
        SELECT * FROM payment_receipts
        WHERE payment_tx_id = $1::uuid AND receipt_type = $2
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
        SELECT * FROM payment_receipts
        WHERE order_id = $1::uuid AND receipt_type = $2 AND rma_id = $3::uuid
        LIMIT 1
        `,
        [orderId, receiptType, rmaId],
      );
      if (byRma.rows[0]) {
        return byRma.rows[0];
      }
    }

    if (!paymentTxId && !rmaId) {
      const byOrder = await executor.query<PaymentReceiptRow>(
        `
        SELECT * FROM payment_receipts
        WHERE order_id = $1::uuid AND receipt_type = $2 AND payment_tx_id IS NULL AND rma_id IS NULL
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
      `SELECT * FROM payment_receipts WHERE id = $1::uuid LIMIT 1`,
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

    const snapshot = parseJsonRecord(row.snapshot_jsonb);
    const seller = this.getSellerInfo();
    const amountVnd = Number(row.amount_vnd);
    const rawItems = Array.isArray(snapshot.items)
      ? (snapshot.items as PaymentReceiptLineItem[])
      : [];

    const verification: PublicReceiptVerifyResponse = {
      valid: true,
      signatureVerified: true,
      receiptId: row.id,
      receiptNumber: row.receipt_number,
      receiptType: row.receipt_type,
      orderCode: row.order_code,
      amountVnd,
      amountInWordsVi: numberToVietnameseDongWords(amountVnd),
      currency: 'VND',
      paymentMethod: row.payment_method,
      paidAt: toIso(row.paid_at),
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
      maskedAddress: maskAddress(
        typeof snapshot.shippingAddress === 'string' ? snapshot.shippingAddress : null,
      ),
      subtotalVnd:
        snapshot.subtotalVnd !== undefined ? Number(snapshot.subtotalVnd) : amountVnd,
      discountVnd: snapshot.discountVnd !== undefined ? Number(snapshot.discountVnd) : 0,
      shippingFeeVnd:
        snapshot.shippingFeeVnd !== undefined ? Number(snapshot.shippingFeeVnd) : 0,
      items: rawItems,
      hmacFingerprint: `${expectedHmac.slice(0, 12)}...${expectedHmac.slice(-8)}`,
      pdfDownloadUrl: this.buildPublicPdfUrl(row.public_verify_token),
      verifiedAt: new Date().toISOString(),
    };

    return { verification, row };
  }

  async getReceiptPdfByToken(rawToken: string): Promise<{ buffer: Buffer; filename: string }> {
    const { row } = await this.verifyReceiptToken(rawToken);
    return this.loadOrRenderPdf(row);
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
      `SELECT * FROM payment_receipts WHERE id = $1::uuid LIMIT 1`,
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
      `SELECT * FROM payment_receipts WHERE id = $1::uuid LIMIT 1`,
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
          `SELECT * FROM payment_receipts WHERE order_id = $1::uuid ORDER BY created_at DESC`,
          [trimmed],
        )
      : await this.db.query<PaymentReceiptRow>(
          `SELECT * FROM payment_receipts WHERE order_code = $1 ORDER BY created_at DESC`,
          [trimmed],
        );
    return res.rows.map((r) => this.mapRowToDto(r));
  }

  async getReceiptPdfByOrderCode(
    orderCodeOrId: string,
    receiptType?: string,
    receiptId?: string,
  ): Promise<{ buffer: Buffer; filename: string }> {
    if (receiptId && UUID_REGEX.test(receiptId.trim())) {
      return this.getReceiptPdfById(receiptId.trim());
    }

    const trimmed = orderCodeOrId.trim();
    const rowsRes = UUID_REGEX.test(trimmed)
      ? await this.db.query<PaymentReceiptRow>(
          `SELECT * FROM payment_receipts WHERE order_id = $1::uuid ORDER BY created_at DESC`,
          [trimmed],
        )
      : await this.db.query<PaymentReceiptRow>(
          `SELECT * FROM payment_receipts WHERE order_code = $1 ORDER BY created_at DESC`,
          [trimmed],
        );

    let chosen = rowsRes.rows[0];
    if (receiptType && receiptType.trim()) {
      const normalized = receiptType.trim().toUpperCase();
      chosen = rowsRes.rows.find((r) => r.receipt_type === normalized) ?? chosen;
    } else {
      // Prefer PAYMENT or COD_COLLECTED over REFUND_VOUCHER when caller asks for order's main receipt PDF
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
    const stored = await this.storage.getObject(row.pdf_object_key);
    if (stored && stored.buffer.length > 0) {
      return {
        buffer: stored.buffer,
        filename: `${row.receipt_number}.pdf`,
      };
    }

    const regenerated = this.renderPdfForRow(row);
    await this.storage
      .putObject(row.pdf_object_key, regenerated, 'application/pdf')
      .catch(() => undefined);

    return {
      buffer: regenerated,
      filename: `${row.receipt_number}.pdf`,
    };
  }

  async listAdminReceipts(rawQuery: Record<string, unknown>): Promise<AdminReceiptsListResult> {
    const parsed = AdminReceiptsQuerySchema.safeParse(rawQuery);
    const query = parsed.success ? parsed.data : {};

    const clauses: string[] = [];
    const params: unknown[] = [];

    if (query.orderCode && query.orderCode.trim()) {
      params.push(`%${query.orderCode.trim()}%`);
      clauses.push(`order_code ILIKE $${params.length}`);
    }
    if (query.receiptType) {
      params.push(query.receiptType);
      clauses.push(`receipt_type = $${params.length}`);
    }
    if (query.q && query.q.trim()) {
      params.push(`%${query.q.trim()}%`);
      clauses.push(
        `(receipt_number ILIKE $${params.length} OR order_code ILIKE $${params.length} OR COALESCE(buyer_name, '') ILIKE $${params.length} OR COALESCE(buyer_email, '') ILIKE $${params.length})`,
      );
    }
    if (query.dateFrom && query.dateFrom.trim()) {
      const d = new Date(query.dateFrom.trim());
      if (Number.isFinite(d.getTime())) {
        params.push(d.toISOString());
        clauses.push(`paid_at >= $${params.length}::timestamptz`);
      }
    }
    if (query.dateTo && query.dateTo.trim()) {
      const rawTo = query.dateTo.trim();
      const d = /^\d{4}-\d{2}-\d{2}$/.test(rawTo)
        ? new Date(`${rawTo}T23:59:59.999Z`)
        : new Date(rawTo);
      if (Number.isFinite(d.getTime())) {
        params.push(d.toISOString());
        clauses.push(`paid_at <= $${params.length}::timestamptz`);
      }
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(200, Math.max(1, query.limit ?? 20));
    const offset = (page - 1) * limit;

    const [countRes, rowsRes, summaryRes] = await Promise.all([
      this.db.query<{ total: string | number }>(
        `SELECT COUNT(*)::int AS total FROM payment_receipts ${whereSql}`,
        params,
      ),
      this.db.query<PaymentReceiptRow>(
        `
        SELECT * FROM payment_receipts
        ${whereSql}
        ORDER BY created_at DESC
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
