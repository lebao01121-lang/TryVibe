import { randomUUID } from 'node:crypto';
import {
  HttpStatus,
  Inject,
  Injectable,
  Optional,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { z } from 'zod';
import {
  AdminPaymentTransactionsQuerySchema,
  AdminPaymentWebhooksQuerySchema,
  ErrorCode,
  EVENT_NAMES,
  OrderCancelledPaidPayloadSchema,
  OrderCodCollectedPayloadSchema,
  OrderItemCancelledPaidPayloadSchema,
  PaymentProvider,
  PaymentTransactionStatus,
  PnlWaterfallQuerySchema,
  ReceiptType,
  RmaRefundApprovedPayloadSchema,
  SePayWebhookPayloadSchema,
  type PagePagination,
  type PaymentBankInfoDTO,
  type PaymentIntentResponseDTO,
  type PaymentRefundRecordDTO,
  type PaymentTransactionAdminDTO,
  type PaymentWebhookLogDTO,
  type PnlWaterfallDailyPointDto,
  type PnlWaterfallResponse,
  type RefundResponseDTO,
  type SePayConfigStatusDTO,
  type SePayOrderStatusDTO,
  type SePaySyncResultDTO,
  type SePayWebhookPayloadDTO,
} from '@atelier/contracts';
import {
  consumeEventIdempotently,
  insertOutboxEvent,
} from '@atelier/db-client';
import {
  createChildTraceparent,
  createLogger,
  TRACEPARENT_HEADER,
} from '@atelier/observability';
import { PaymentApiException } from '../common/payment-api.exception';
import {
  PAYMENT_CONFIG_TOKEN,
  SERVICE_NAME,
  type PaymentPromoConfig,
} from '../config/env';
import { PaymentDbService } from '../db/payment-db.service';
import { OrderTaxClientService } from '../documents/order-tax-client.service';
import { EInvoiceService } from '../einvoice/einvoice.service';
import { AffiliateAttributionService } from '../marketing/affiliate-attribution.service';
import { PaymentEventPublisherService } from '../messaging/payment-event-publisher.service';
import { ReceiptsService } from '../receipts/receipts.service';
import {
  normalizeClientIp,
  toSingleQueryValue,
  type PaymentProviderMode,
  type ProviderRefundResult,
} from './adapters/adapter-types';
import { MomoAdapter } from './adapters/momo.adapter';
import { PayOsAdapter } from './adapters/payos.adapter';
import {
  SePayAdapter,
  buildSePayQrImageUrl,
  buildSePayTransferContent,
  extractOrderCodeCandidatesFromSePay,
  maskAccountNumber,
  normalizeCompactOrderCode,
  resolveSePayBankMeta,
  type SePayHeaderBag,
} from './adapters/sepay.adapter';
import { VnpayAdapter } from './adapters/vnpay.adapter';
import {
  buildRawVietQrSvgDataUrl,
  buildVietQrSvgDataUrl,
  computeHmacSha256Hex,
  normalizeWebhookProviderParam,
  verifyHmacSha256Signature,
  VIETQR_STANDARD,
} from './payment-helpers';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const NormalizedPaymentProviderSchema = z.preprocess(
  (value) => {
    if (typeof value === 'string' && value.trim().toUpperCase() === 'SEPAY') {
      return PaymentProvider.VIETQR;
    }
    return value;
  },
  z.enum([
    PaymentProvider.VIETQR,
    PaymentProvider.VNPAY,
    PaymentProvider.MOMO,
    PaymentProvider.COD,
    PaymentProvider.CASH,
    PaymentProvider.POS_CARD,
  ]),
);

const ExtendedCreateIntentSchema = z.object({
  orderId: z.string().min(1),
  orderCode: z.string().min(1),
  provider: NormalizedPaymentProviderSchema,
  amountVnd: z.number().int().nonnegative(),
  expiresAt: z.string().optional(),
  returnUrl: z.string().url().optional(),
  userId: z.string().max(128).nullable().optional(),
  customerId: z.string().max(128).nullable().optional(),
  customerEmail: z.string().email().nullable().optional(),
  idempotencyKey: z.string().min(1).max(128).optional(),
  clientIp: z.string().max(64).optional(),
});

const FlexibleWebhookBodySchema = z.object({
  eventId: z.string().min(1).optional(),
  providerEventId: z.string().min(1).optional(),
  provider: z.string().optional(),
  orderId: z.string().min(1).optional(),
  orderCode: z.string().min(1).optional(),
  providerTransactionId: z.string().min(1).optional(),
  providerTxId: z.string().min(1).optional(),
  amountVnd: z.number().int().nonnegative(),
  status: z.enum(['SUCCEEDED', 'FAILED']).default('SUCCEEDED'),
  paidAt: z.string().optional(),
});

const FlexibleDevSimulateSchema = z.object({
  orderId: z.string().min(1).optional(),
  orderCode: z.string().min(1).optional(),
  provider: z.string().optional(),
  eventId: z.string().min(1).optional(),
  providerEventId: z.string().min(1).optional(),
  amountVnd: z.number().int().nonnegative().optional(),
  simulateLate: z.boolean().optional(),
});

const SimulateSePayWebhookSchema = z.object({
  orderId: z.string().min(1).optional(),
  orderCode: z.string().min(1).optional(),
  amountVnd: z.coerce.number().int().positive().optional(),
  gateway: z.string().trim().min(1).optional(),
  transferType: z.enum(['in', 'out']).optional(),
  content: z.string().trim().min(1).optional(),
  referenceCode: z.string().trim().min(1).optional(),
  id: z.union([z.number().int(), z.string().min(1)]).optional(),
});

const FlexibleRefundRequestSchema = z
  .object({
    transactionId: z.string().trim().min(1).optional(),
    orderId: z.string().trim().min(1).optional(),
    orderCode: z.string().trim().min(1).optional(),
    amountVnd: z.coerce.number().int().positive(),
    reason: z.string().trim().min(1).max(500),
    rmaId: z.string().min(1).nullable().optional(),
    idempotencyKey: z.string().min(1).optional(),
  })
  .refine((v) => Boolean(v.transactionId || v.orderId || v.orderCode), {
    message: 'Cần cung cấp transactionId, orderId hoặc orderCode để hoàn tiền.',
  });

export interface RichPaymentIntentResponseDTO extends PaymentIntentResponseDTO {
  qrPayload: string | null;
  qrImageUrl: string | null;
  qrDataUrl: string | null;
  qrSvgDataUrl: string | null;
  rawQrSvgDataUrl: string | null;
  rawQrPngDataUrl: string | null;
  qrStandard: typeof VIETQR_STANDARD | null;
  sepayQrImageUrl: string | null;
  transferContent: string | null;
  vietqrProvider?: 'SEPAY' | 'PAYOS' | 'LOCAL';
  providerMode: PaymentProviderMode;
  bankCode?: string | null;
  bankName?: string | null;
  bankBin?: string | null;
  accountNo?: string | null;
  accountName?: string | null;
  bankInfo?: PaymentBankInfoDTO | null;
}

export interface RichSePayOrderStatusDTO extends SePayOrderStatusDTO {
  bankCode: string;
  bankName: string;
  bankBin: string;
  accountNo: string;
  accountName: string;
  bankInfo: PaymentBankInfoDTO;
  transferContent: string;
  sepayQrImageUrl: string | null;
  qrDataUrl: string | null;
}

export interface RichSePayConfigStatusDTO extends SePayConfigStatusDTO {
  accountNo: string;
  webhookConfigured: boolean;
  sampleQrImageUrl: string;
}

export type SePayWebhookResponseDTO =
  | (WebhookProcessResult & {
      success: true;
      matched: true;
      overpaidVnd?: number;
    })
  | {
      success: true;
      ok: true;
      ignored?: boolean;
      matched?: boolean;
      processed: false;
      reason?: string;
      status?: string;
      orderCode?: string;
      expectedAmountVnd?: number;
      receivedAmountVnd?: number;
    };

export type SimulateSePayWebhookResult = SePayWebhookResponseDTO & {
  simulated: true;
  sepayPayload: SePayWebhookPayloadDTO;
};

export interface PaymentReturnVerificationDTO {
  verified: boolean;
  paid: boolean;
  status: string;
  orderCode: string | null;
  provider: 'VIETQR' | 'VNPAY' | 'MOMO' | null;
  amountVnd: number | null;
  message: string;
  responseCode: string | null;
  transactionId: string | null;
  orderStatus: string | null;
}

export interface VnpayIpnResponseDTO {
  RspCode: string;
  Message: string;
}

interface ProcessedWebhookRow {
  provider: PaymentProvider;
  provider_event_id: string;
  order_code: string | null;
  signature_valid: boolean | null;
  signature_header: string | null;
  status: string | null;
  payload_summary: string | null;
  raw_payload_jsonb: Record<string, unknown> | string | null;
  received_at: Date | string;
  tx_status?: string | null;
  tx_raw_payload_jsonb?: Record<string, unknown> | string | null;
}

export interface AdminPaymentTransactionsListResult {
  items: PaymentTransactionAdminDTO[];
  pagination: PagePagination;
  summary: {
    totalCount: number;
    totalChargedVnd: number;
    totalRefundedVnd: number;
    totalNetVnd: number;
  };
}

export interface AdminPaymentWebhooksListResult {
  items: PaymentWebhookLogDTO[];
  pagination: PagePagination;
}

export interface RichRefundResponseDTO extends RefundResponseDTO {
  refundTxId: string;
  refundedAmountVnd: number;
  netRefundableVnd: number;
  providerMode?: PaymentProviderMode;
  providerRefundId?: string | null;
  before: {
    status: PaymentTransactionStatus;
    refundedAmountVnd: number;
    netRefundableVnd: number;
  };
  after: {
    status: PaymentTransactionStatus;
    refundedAmountVnd: number;
    netRefundableVnd: number;
  };
}

interface PaymentTransactionRow {
  id: string;
  order_id: string;
  order_code: string;
  provider: PaymentProvider;
  tx_type: 'CHARGE' | 'REFUND';
  amount_vnd: string | number | bigint;
  gateway_fee_vnd?: string | number | bigint | null;
  net_settled_vnd?: string | number | bigint | null;
  status: PaymentTransactionStatus;
  provider_tx_id: string | null;
  idempotency_key: string;
  qr_payload: string | null;
  payment_url: string | null;
  signature_verified: boolean;
  raw_payload_jsonb: Record<string, unknown> | string | null;
  expires_at: Date | string | null;
  created_at: Date | string;
  paid_at: Date | string | null;
}

export interface PaymentTransactionView {
  id: string;
  orderId: string;
  orderCode: string;
  provider: PaymentProvider;
  txType: 'CHARGE' | 'REFUND';
  amountVnd: number;
  gatewayFeeVnd: number;
  netSettledVnd: number;
  status: PaymentTransactionStatus;
  providerTxId: string | null;
  idempotencyKey: string;
  qrPayload: string | null;
  paymentUrl: string | null;
  signatureVerified: boolean;
  expiresAt: string | null;
  createdAt: string;
  paidAt: string | null;
}

export interface PaymentPnlSourceResult {
  dateFrom?: string;
  dateTo?: string;
  totalChargedVnd: number;
  totalRefundedVnd: number;
  gatewayFeeVnd: number;
  affiliateCommissionVnd: number;
  netSettledVnd: number;
  succeededChargeCount: number;
  refundCount: number;
  byProvider: Array<{
    provider: string;
    chargeCount: number;
    chargedVnd: number;
    refundedVnd: number;
    gatewayFeeVnd: number;
    netSettledVnd: number;
  }>;
  dailySeries: Array<{
    date: string;
    chargedVnd: number;
    refundedVnd: number;
    gatewayFeeVnd: number;
    affiliateCommissionVnd: number;
    netSettledVnd: number;
  }>;
  generatedAt: string;
}

/**
 * Deterministic gateway MDR / COD collection fee schedule (VND).
 * - VIETQR (NAPAS bank transfer via SePay/PayOS): 0 VND
 * - VNPAY: 1.1% + 1,650 VND
 * - MOMO: 1.5%
 * - COD: 1.0% collection fee
 */
export function computeGatewayFeeVnd(
  provider: PaymentProvider | string,
  amountVnd: number,
): number {
  const safeAmount = Math.max(0, Math.round(Number(amountVnd) || 0));
  if (safeAmount <= 0) {
    return 0;
  }
  switch (String(provider).trim().toUpperCase()) {
    case PaymentProvider.VIETQR:
    case PaymentProvider.CASH:
      return 0;
    case PaymentProvider.POS_CARD:
      return Math.round(safeAmount * 0.012);
    case PaymentProvider.VNPAY:
      return Math.round(safeAmount * 0.011) + 1_650;
    case PaymentProvider.MOMO:
      return Math.round(safeAmount * 0.015);
    case PaymentProvider.COD:
      return Math.round(safeAmount * 0.01);
    default:
      return 0;
  }
}

export interface WebhookProcessResult {
  ok: true;
  deduplicated: boolean;
  processed: boolean;
  provider: 'VIETQR' | 'VNPAY' | 'MOMO';
  providerEventId: string;
  transactionId: string;
  orderId: string;
  orderCode: string;
  amountVnd: number;
  status: string;
  orderStatus?: string | null;
}

export interface DevSimulateWebhookResult extends WebhookProcessResult {
  simulated: true;
  signatureHeader: string;
}

export interface PaymentOpsMetrics {
  totalChargeTransactions: number;
  succeededCharges: number;
  refundedTransactions: number;
  totalPaidVnd: number;
  totalRefundedVnd: number;
  processedWebhooksCount: number;
  activePromotionsCount: number;
}

function toIso(value: Date | string | null | undefined): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === 'string' && value.length > 0) {
    return value;
  }
  return new Date().toISOString();
}

function parseJsonRecord(
  raw: Record<string, unknown> | string | null | undefined,
): Record<string, unknown> | null {
  if (!raw) {
    return null;
  }
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  return raw;
}

function maskSignature(signature: string | null | undefined): string | null {
  if (!signature || signature.trim().length === 0) {
    return null;
  }
  const s = signature.trim();
  if (s.length <= 18) {
    return `${s.slice(0, 6)}...`;
  }
  return `${s.slice(0, 12)}...${s.slice(-6)}`;
}

function describeVnpayResponseCode(code: string): string {
  switch (code) {
    case '00':
      return 'Giao dịch VNPay đã được xác thực thành công.';
    case '24':
      return 'Bạn đã hủy giao dịch thanh toán trên cổng VNPay.';
    case '11':
      return 'Phiên thanh toán VNPay đã hết hạn chờ thanh toán.';
    case '51':
      return 'Tài khoản không đủ số dư để thực hiện giao dịch VNPay.';
    case '65':
      return 'Tài khoản đã vượt quá hạn mức giao dịch trong ngày.';
    case '75':
      return 'Ngân hàng thanh toán đang bảo trì.';
    case '97':
      return 'Chữ ký xác thực VNPay (HMAC-SHA512) không hợp lệ.';
    default:
      return `Giao dịch VNPay chưa thành công (mã phản hồi ${code || 'UNKNOWN'}).`;
  }
}

function describeMomoResultCode(code: string, fallbackMsg?: string): string {
  if (code === '0') {
    return 'Giao dịch ví MoMo đã được xác thực thành công.';
  }
  if (code === '1006') {
    return 'Bạn đã từ chối hoặc hủy xác nhận thanh toán trên ví MoMo.';
  }
  if (code === '1005') {
    return 'Phiên thanh toán MoMo đã hết hạn.';
  }
  if (code === '1001') {
    return 'Tài khoản ví MoMo không đủ số dư để thanh toán.';
  }
  if (fallbackMsg && fallbackMsg.trim()) {
    return fallbackMsg.trim();
  }
  return `Giao dịch MoMo chưa thành công (mã kết quả ${code || 'UNKNOWN'}).`;
}

function parseSePayTransactionDate(raw: string | null | undefined): string {
  if (!raw || raw.trim().length === 0) {
    return new Date().toISOString();
  }
  const trimmed = raw.trim();
  const normalized = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}$/.test(trimmed)
    ? `${trimmed.replace(' ', 'T')}+07:00`
    : trimmed;
  const parsed = new Date(normalized);
  return Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();
}

function normalizeAccountForCompare(raw: string | null | undefined): string {
  return (raw ?? '').trim().replace(/[^A-Za-z0-9]/g, '').toUpperCase();
}

@Injectable()
export class PaymentsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = createLogger(SERVICE_NAME);
  private sepayPollTimer: ReturnType<typeof setInterval> | null = null;
  private sepaySyncInFlight = false;
  private lastSePayPollAt: string | null = null;
  private lastSePayPollError: string | null = null;

  constructor(
    @Inject(PAYMENT_CONFIG_TOKEN) private readonly config: PaymentPromoConfig,
    private readonly db: PaymentDbService,
    private readonly eventPublisher: PaymentEventPublisherService,
    private readonly payosAdapter: PayOsAdapter,
    private readonly vnpayAdapter: VnpayAdapter,
    private readonly momoAdapter: MomoAdapter,
    private readonly sepayAdapter: SePayAdapter,
    @Optional() private readonly receiptsService?: ReceiptsService,
    @Optional() private readonly einvoiceService?: EInvoiceService,
    @Optional() private readonly orderTaxClient?: OrderTaxClientService,
    @Optional() private readonly affiliateAttributionService?: AffiliateAttributionService,
  ) {}

  private async triggerStage7DocsAfterPayment(params: {
    orderId: string;
    orderCode: string;
    paymentTxId: string;
    receiptType: 'PAYMENT' | 'COD_COLLECTED';
    amountVnd: number;
    paymentMethod: string;
    paidAtIso: string;
    providerTxId?: string | null;
    buyerEmail?: string | null;
    correlationId: string;
  }): Promise<void> {
    if (this.receiptsService) {
      try {
        await this.receiptsService.issueReceipt(
          {
            orderId: params.orderId,
            orderCode: params.orderCode,
            paymentTxId: params.paymentTxId,
            receiptType: params.receiptType,
            amountVnd: params.amountVnd,
            paymentMethod: params.paymentMethod,
            paidAt: params.paidAtIso,
            providerTxId: params.providerTxId ?? null,
            buyerEmail: params.buyerEmail ?? null,
          },
          params.correlationId,
        );
      } catch (error: unknown) {
        this.logger.warn(
          {
            orderCode: params.orderCode,
            receiptType: params.receiptType,
            err: error instanceof Error ? error.message : String(error),
          },
          'Non-fatal error auto-issuing Purchase Receipt after payment settlement',
        );
      }
    }

    if (this.einvoiceService && this.orderTaxClient) {
      try {
        const orderPayload = await this.orderTaxClient.fetchOrderEInvoicePayload(
          params.orderCode,
          params.correlationId,
        );
        if (orderPayload && orderPayload.vatInvoiceRequested) {
          await this.einvoiceService.issueForOrder(
            {
              orderId: orderPayload.orderId,
              orderCode: orderPayload.orderCode,
              orderPayload: orderPayload as unknown as Record<string, unknown>,
              paymentMethod: params.paymentMethod,
            },
            {
              actorId: 'SYSTEM_AUTO_ISSUE',
              actorRole: 'SYSTEM',
              correlationId: params.correlationId,
            },
          );
        }
      } catch (error: unknown) {
        this.logger.warn(
          {
            orderCode: params.orderCode,
            err: error instanceof Error ? error.message : String(error),
          },
          'Non-fatal error auto-issuing VAT E-Invoice after payment settlement',
        );
      }
    }
  }

  onModuleInit(): void {
    if (
      this.sepayAdapter.apiTokenConfigured &&
      this.config.sepay.autoPollEnabled &&
      this.config.nodeEnv !== 'test'
    ) {
      const intervalMs = this.config.sepay.pollIntervalMs;
      this.logger.info(
        { intervalMs, bankCode: this.config.sepay.bankCode },
        'SePay background auto-poller enabled for pending VIETQR transactions',
      );
      this.sepayPollTimer = setInterval(() => {
        void this.runScheduledSePayPoll();
      }, intervalMs);
      this.sepayPollTimer.unref?.();
    }
  }

  onModuleDestroy(): void {
    if (this.sepayPollTimer) {
      clearInterval(this.sepayPollTimer);
      this.sepayPollTimer = null;
    }
  }

  private async runScheduledSePayPoll(): Promise<void> {
    if (this.sepaySyncInFlight || !this.sepayAdapter.apiTokenConfigured) {
      return;
    }
    try {
      const countRes = await this.db.query<{ cnt: string | number }>(
        `
        SELECT COUNT(*)::int AS cnt FROM payment_transactions
        WHERE provider = 'VIETQR' AND tx_type = 'CHARGE' AND status = 'PENDING'
          AND (expires_at IS NULL OR expires_at > NOW() - INTERVAL '2 hours')
        `,
      );
      const pendingCount = Number(countRes.rows[0]?.cnt ?? 0);
      if (pendingCount <= 0) {
        return;
      }
      await this.syncPendingSePayTransactions(`sepay-poll-${Date.now()}`);
    } catch (error: unknown) {
      this.lastSePayPollError =
        error instanceof Error ? error.message : String(error);
      this.logger.warn(
        { err: this.lastSePayPollError },
        'SePay scheduled background poll failed',
      );
    }
  }

  private resolveActiveVietQrProvider(): 'SEPAY' | 'PAYOS' {
    if (this.config.vietqrProvider === 'payos') {
      return 'PAYOS';
    }
    if (
      this.config.vietqrProvider === 'auto' &&
      this.payosAdapter.isLiveConfigured &&
      !this.sepayAdapter.isLiveConfigured
    ) {
      return 'PAYOS';
    }
    return 'SEPAY';
  }

  private resolveTransactionBankInfo(
    row: PaymentTransactionRow,
    rawMeta: Record<string, unknown> | null,
    forceDefault = false,
  ): PaymentBankInfoDTO | null {
    const bankInfoRaw =
      rawMeta?.bankInfo && typeof rawMeta.bankInfo === 'object'
        ? (rawMeta.bankInfo as Record<string, unknown>)
        : null;
    if (
      bankInfoRaw &&
      typeof bankInfoRaw.bankBin === 'string' &&
      typeof bankInfoRaw.accountNo === 'string' &&
      typeof bankInfoRaw.accountName === 'string'
    ) {
      const resolvedMeta = resolveSePayBankMeta(
        typeof bankInfoRaw.bankCode === 'string' ? bankInfoRaw.bankCode : undefined,
        bankInfoRaw.bankBin,
      );
      return {
        bankBin: bankInfoRaw.bankBin,
        bankCode:
          typeof bankInfoRaw.bankCode === 'string'
            ? bankInfoRaw.bankCode
            : resolvedMeta.bankCode,
        bankName:
          typeof bankInfoRaw.bankName === 'string'
            ? bankInfoRaw.bankName
            : resolvedMeta.bankName,
        accountNo: bankInfoRaw.accountNo,
        accountName: bankInfoRaw.accountName,
      };
    }
    if (forceDefault || row.provider === PaymentProvider.VIETQR) {
      return {
        bankBin: this.config.sepay.bankBin,
        bankCode: this.config.sepay.bankCode,
        bankName: this.config.sepay.bankName,
        accountNo: this.config.sepay.accountNo,
        accountName: this.config.sepay.accountName,
      };
    }
    return null;
  }

  private mapTransactionToIntentDto(
    row: PaymentTransactionRow,
  ): RichPaymentIntentResponseDTO {
    const qrPayload = row.qr_payload ?? null;
    const rawMeta = parseJsonRecord(row.raw_payload_jsonb);

    let qrSvgDataUrl =
      typeof rawMeta?.qrSvgDataUrl === 'string'
        ? rawMeta.qrSvgDataUrl
        : typeof rawMeta?.vietQrImageUrl === 'string'
          ? rawMeta.vietQrImageUrl
          : null;
    let rawQrSvgDataUrl =
      typeof rawMeta?.rawQrSvgDataUrl === 'string' ? rawMeta.rawQrSvgDataUrl : null;
    const rawQrPngDataUrl =
      typeof rawMeta?.rawQrPngDataUrl === 'string' ? rawMeta.rawQrPngDataUrl : null;
    const transferContent =
      typeof rawMeta?.transferContent === 'string'
        ? rawMeta.transferContent
        : row.provider === PaymentProvider.VIETQR
          ? buildSePayTransferContent(row.order_code, this.config.sepay.orderPrefix)
          : null;

    if (row.provider === PaymentProvider.VIETQR && qrPayload) {
      if (!qrSvgDataUrl) {
        qrSvgDataUrl = buildVietQrSvgDataUrl(
          row.order_code,
          Number(row.amount_vnd),
          qrPayload,
        );
      }
      if (!rawQrSvgDataUrl) {
        rawQrSvgDataUrl = buildRawVietQrSvgDataUrl(qrPayload);
      }
    }

    const providerMode: PaymentProviderMode =
      rawMeta?.providerMode === 'LIVE' ? 'LIVE' : 'SANDBOX_LOCAL';
    const storedSepayQrImageUrl =
      typeof rawMeta?.sepayQrImageUrl === 'string' ? rawMeta.sepayQrImageUrl : null;
    const vietqrProvider: 'SEPAY' | 'PAYOS' | 'LOCAL' | undefined =
      rawMeta?.vietqrProvider === 'SEPAY' ||
      rawMeta?.vietqrProvider === 'PAYOS' ||
      rawMeta?.vietqrProvider === 'LOCAL'
        ? rawMeta.vietqrProvider
        : row.provider === PaymentProvider.VIETQR
          ? storedSepayQrImageUrl
            ? 'SEPAY'
            : 'LOCAL'
          : undefined;
    const qrStandard =
      rawMeta?.qrStandard === VIETQR_STANDARD ||
      (row.provider === PaymentProvider.VIETQR && Boolean(qrPayload))
        ? VIETQR_STANDARD
        : null;

    const bankInfo = this.resolveTransactionBankInfo(row, rawMeta);
    const sepayQrImageUrl =
      storedSepayQrImageUrl ??
      (row.provider === PaymentProvider.VIETQR &&
      vietqrProvider === 'SEPAY' &&
      bankInfo &&
      transferContent
        ? buildSePayQrImageUrl({
            accountNo: bankInfo.accountNo,
            bankCode: bankInfo.bankCode ?? this.config.sepay.bankCode,
            amountVnd: Number(row.amount_vnd),
            transferContent,
            template: this.config.sepay.qrTemplate,
          })
        : null);

    return {
      transactionId: row.id,
      orderId: row.order_id,
      orderCode: row.order_code,
      provider: row.provider,
      paymentUrl: row.payment_url ?? null,
      vietQrPayload: qrPayload,
      vietQrImageUrl: qrSvgDataUrl,
      sepayQrImageUrl,
      transferContent,
      ...(vietqrProvider ? { vietqrProvider } : {}),
      qrPayload,
      qrImageUrl: qrSvgDataUrl,
      qrDataUrl: rawQrPngDataUrl ?? qrSvgDataUrl ?? null,
      qrSvgDataUrl,
      rawQrSvgDataUrl,
      rawQrPngDataUrl,
      qrStandard,
      providerMode,
      ...(bankInfo
        ? {
            bankCode: bankInfo.bankCode ?? this.config.sepay.bankCode,
            bankName: bankInfo.bankName ?? this.config.sepay.bankName,
            bankBin: bankInfo.bankBin,
            accountNo: bankInfo.accountNo,
            accountName: bankInfo.accountName,
          }
        : {}),
      bankInfo,
      amountVnd: Number(row.amount_vnd),
      expiresAt: toIso(row.expires_at ?? new Date(Date.now() + 15 * 60 * 1000)),
    };
  }

  private mapTransactionView(row: PaymentTransactionRow): PaymentTransactionView {
    const amountVnd = Number(row.amount_vnd);
    const gatewayFeeVnd = Math.max(0, Number(row.gateway_fee_vnd ?? 0));
    const netSettledVnd =
      row.net_settled_vnd !== undefined && row.net_settled_vnd !== null
        ? Number(row.net_settled_vnd)
        : row.tx_type === 'REFUND'
          ? -amountVnd
          : Math.max(0, amountVnd - gatewayFeeVnd);

    return {
      id: row.id,
      orderId: row.order_id,
      orderCode: row.order_code,
      provider: row.provider,
      txType: row.tx_type,
      amountVnd,
      gatewayFeeVnd,
      netSettledVnd,
      status: row.status,
      providerTxId: row.provider_tx_id ?? null,
      idempotencyKey: row.idempotency_key,
      qrPayload: row.qr_payload ?? null,
      paymentUrl: row.payment_url ?? null,
      signatureVerified: Boolean(row.signature_verified),
      expiresAt: row.expires_at ? toIso(row.expires_at) : null,
      createdAt: toIso(row.created_at),
      paidAt: row.paid_at ? toIso(row.paid_at) : null,
    };
  }

  async createPaymentIntent(
    rawBody: unknown,
    idempotencyHeader: string | null,
    clientIp?: string | null,
  ): Promise<RichPaymentIntentResponseDTO> {
    const parsed = ExtendedCreateIntentSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu khởi tạo phiên thanh toán không hợp lệ. / Invalid payment intent payload.',
        { issues: parsed.error.issues },
      );
    }

    const input = parsed.data;
    if (!UUID_REGEX.test(input.orderId)) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'orderId phải là UUID hợp lệ. / orderId must be a valid UUID.',
      );
    }

    const idempotencyKey =
      input.idempotencyKey?.trim() || idempotencyHeader?.trim() || `pay-intent:${input.orderId}`;

    // Idempotent replay by idempotency_key
    const existingRes = await this.db.query<PaymentTransactionRow>(
      'SELECT * FROM payment_transactions WHERE idempotency_key = $1 LIMIT 1',
      [idempotencyKey],
    );
    if (existingRes.rows[0]) {
      return this.mapTransactionToIntentDto(existingRes.rows[0]);
    }

    const txId = randomUUID();
    const expiresAt = input.expiresAt ?? new Date(Date.now() + 15 * 60 * 1000).toISOString();
    const defaultStorefrontReturnUrl = `${this.config.storefrontPublicUrl}/thanh-toan/ket-qua`;
    const resolvedIp = normalizeClientIp(input.clientIp ?? clientIp);

    let qrPayload: string | null = null;
    let qrSvgDataUrl: string | null = null;
    let rawQrSvgDataUrl: string | null = null;
    let rawQrPngDataUrl: string | null = null;
    let qrStandard: typeof VIETQR_STANDARD | null = null;
    let paymentUrl: string | null = null;
    let providerTxId: string | null = null;
    let providerMode: PaymentProviderMode = 'SANDBOX_LOCAL';
    let returnUrl = input.returnUrl ?? defaultStorefrontReturnUrl;
    const providerMeta: Record<string, unknown> = {};

    if (input.provider === PaymentProvider.VIETQR) {
      const activeVietQrProvider = this.resolveActiveVietQrProvider();
      if (activeVietQrProvider === 'SEPAY') {
        returnUrl =
          input.returnUrl ??
          `${defaultStorefrontReturnUrl}?provider=VIETQR&orderCode=${encodeURIComponent(input.orderCode)}`;
        const sepayResult = await this.sepayAdapter.createPaymentIntent({
          orderCode: input.orderCode,
          amountVnd: input.amountVnd,
          expiresAt,
        });
        qrPayload = sepayResult.qrPayload;
        qrSvgDataUrl = sepayResult.qrSvgDataUrl;
        rawQrSvgDataUrl = sepayResult.rawQrSvgDataUrl;
        rawQrPngDataUrl = sepayResult.rawQrPngDataUrl;
        qrStandard = sepayResult.qrStandard;
        paymentUrl = sepayResult.paymentUrl;
        providerTxId = sepayResult.providerTxId;
        providerMode = sepayResult.mode;
        providerMeta.vietqrProvider = 'SEPAY';
        providerMeta.sepayQrImageUrl = sepayResult.sepayQrImageUrl;
        providerMeta.transferContent = sepayResult.transferContent;
        providerMeta.compactOrderCode = sepayResult.compactOrderCode;
        providerMeta.bankInfo = sepayResult.bankInfo;
        providerMeta.qrModuleCount = sepayResult.qrModuleCount;
        providerMeta.qrQuietZoneModules = sepayResult.qrQuietZoneModules;
      } else {
        returnUrl =
          input.returnUrl ??
          `${defaultStorefrontReturnUrl}?provider=PAYOS&orderCode=${encodeURIComponent(input.orderCode)}`;
        const payosResult = await this.payosAdapter.createPaymentIntent({
          orderCode: input.orderCode,
          amountVnd: input.amountVnd,
          returnUrl,
          expiresAt,
        });
        const bankMeta = resolveSePayBankMeta(undefined, payosResult.bankInfo.bankBin);
        qrPayload = payosResult.qrPayload;
        qrSvgDataUrl = payosResult.qrSvgDataUrl;
        rawQrSvgDataUrl = payosResult.rawQrSvgDataUrl;
        rawQrPngDataUrl = payosResult.rawQrPngDataUrl;
        qrStandard = payosResult.qrStandard;
        paymentUrl = payosResult.paymentUrl;
        providerTxId = payosResult.providerTxId;
        providerMode = payosResult.mode;
        providerMeta.vietqrProvider = 'PAYOS';
        providerMeta.transferContent = buildSePayTransferContent(
          input.orderCode,
          this.config.sepay.orderPrefix,
        );
        providerMeta.compactOrderCode = normalizeCompactOrderCode(input.orderCode);
        providerMeta.payosOrderCode = payosResult.payosOrderCode;
        providerMeta.checkoutUrl = payosResult.checkoutUrl;
        providerMeta.bankInfo = {
          ...payosResult.bankInfo,
          bankCode: bankMeta.bankCode,
          bankName: bankMeta.bankName,
        };
        providerMeta.qrModuleCount = payosResult.qrModuleCount;
        providerMeta.qrQuietZoneModules = payosResult.qrQuietZoneModules;
      }
    } else if (input.provider === PaymentProvider.VNPAY) {
      returnUrl = input.returnUrl ?? this.config.vnpay.returnUrl;
      const vnpayResult = this.vnpayAdapter.createPayment({
        orderCode: input.orderCode,
        amountVnd: input.amountVnd,
        returnUrl,
        clientIp: resolvedIp,
        expiresAt,
      });
      paymentUrl = vnpayResult.paymentUrl;
      providerMode = vnpayResult.mode;
      providerMeta.vnpCreateDate = vnpayResult.createDate;
      providerMeta.vnpExpireDate = vnpayResult.expireDate;
      providerMeta.vnpTmnCode = this.config.vnpay.tmnCode;
      providerMeta.clientIp = resolvedIp;
    } else if (input.provider === PaymentProvider.MOMO) {
      returnUrl = input.returnUrl ?? this.config.momo.redirectUrl;
      const momoResult = await this.momoAdapter.createPayment({
        orderCode: input.orderCode,
        amountVnd: input.amountVnd,
        redirectUrl: returnUrl,
      });
      paymentUrl = momoResult.paymentUrl;
      qrPayload = momoResult.qrPayload;
      providerMode = momoResult.mode;
      providerMeta.momoRequestId = momoResult.requestId;
      providerMeta.momoPartnerCode = this.config.momo.partnerCode;
    } else if (
      input.provider === PaymentProvider.CASH ||
      input.provider === PaymentProvider.POS_CARD
    ) {
      returnUrl =
        input.returnUrl ??
        `${this.config.storefrontPublicUrl}/don-hang/${encodeURIComponent(input.orderCode)}`;
      providerMode = 'SANDBOX_LOCAL';
      providerTxId = `POS-${input.provider}-${txId.slice(0, 8).toUpperCase()}`;
      providerMeta.posInstantSettled = true;
    } else {
      returnUrl =
        input.returnUrl ??
        `${this.config.storefrontPublicUrl}/don-hang/${encodeURIComponent(input.orderCode)}`;
      providerMode = 'SANDBOX_LOCAL';
    }

    const isInstantPosProvider =
      input.provider === PaymentProvider.CASH || input.provider === PaymentProvider.POS_CARD;
    const initialStatus = isInstantPosProvider
      ? PaymentTransactionStatus.SUCCEEDED
      : PaymentTransactionStatus.PENDING;
    const initialGatewayFeeVnd = isInstantPosProvider
      ? computeGatewayFeeVnd(input.provider, input.amountVnd)
      : 0;
    const initialNetSettledVnd = isInstantPosProvider
      ? Math.max(0, input.amountVnd - initialGatewayFeeVnd)
      : null;

    const intentOwnerId = input.userId?.trim() || input.customerId?.trim() || null;
    const rawMeta: Record<string, unknown> = {
      returnUrl,
      ...(intentOwnerId ? { userId: intentOwnerId, customerId: intentOwnerId } : {}),
      customerEmail: input.customerEmail ?? null,
      providerMode,
      ...(isInstantPosProvider
        ? { gatewayFeeVnd: initialGatewayFeeVnd, netSettledVnd: initialNetSettledVnd }
        : {}),
      ...(qrStandard ? { qrStandard } : {}),
      ...(qrSvgDataUrl ? { vietQrImageUrl: qrSvgDataUrl, qrSvgDataUrl } : {}),
      ...(rawQrSvgDataUrl ? { rawQrSvgDataUrl } : {}),
      ...(rawQrPngDataUrl ? { rawQrPngDataUrl } : {}),
      ...providerMeta,
    };

    const insertedRow: PaymentTransactionRow | null = isInstantPosProvider
      ? await this.db.transaction(async (txDb) => {
          const posIns = await txDb.query<PaymentTransactionRow>(
            `
            INSERT INTO payment_transactions (
              id, order_id, order_code, provider, tx_type, amount_vnd,
              gateway_fee_vnd, net_settled_vnd,
              status, provider_tx_id, idempotency_key, qr_payload, payment_url,
              signature_verified, raw_payload_jsonb, expires_at, paid_at
            )
            VALUES (
              $1, $2, $3, $4, 'CHARGE', $5,
              $6, $7,
              $8, $9, $10, $11, $12,
              TRUE, $13::jsonb, $14, NOW()
            )
            ON CONFLICT (idempotency_key) DO NOTHING
            RETURNING *
            `,
            [
              txId,
              input.orderId,
              input.orderCode,
              input.provider,
              input.amountVnd,
              initialGatewayFeeVnd,
              initialNetSettledVnd,
              initialStatus,
              providerTxId,
              idempotencyKey,
              qrPayload,
              paymentUrl,
              JSON.stringify(rawMeta),
              expiresAt,
            ],
          );

          const row = posIns.rows[0];
          if (!row) {
            return null;
          }

          await txDb.query(
            `UPDATE voucher_redemptions SET status = 'REDEEMED' WHERE order_id = $1 AND status = 'LOCKED'`,
            [input.orderId],
          );
          await txDb.query(
            `UPDATE voucher_code_pools SET status = 'REDEEMED', redeemed_at = NOW() WHERE redeemed_order_id = $1 AND status = 'LOCKED'`,
            [input.orderId],
          );

          const posEventId = `pos:${row.id}`;
          const posPaidAt = toIso(row.paid_at ?? row.created_at);
          await insertOutboxEvent(txDb, {
            eventId: posEventId,
            eventType: EVENT_NAMES.PAYMENT_SUCCEEDED,
            routingKey: EVENT_NAMES.PAYMENT_SUCCEEDED,
            aggregateType: 'payment',
            aggregateId: row.order_id,
            correlationId: `pos-settle:${row.id}`,
            payload: {
              eventId: posEventId,
              paymentId: row.id,
              orderId: row.order_id,
              orderCode: row.order_code,
              provider: row.provider,
              providerTransactionId: row.provider_tx_id,
              amountVnd: Number(row.amount_vnd),
              gatewayFeeVnd: initialGatewayFeeVnd,
              netSettledVnd: initialNetSettledVnd,
              paidAt: posPaidAt,
            },
          });

          return row;
        })
      : (
          await this.db.query<PaymentTransactionRow>(
            `
            INSERT INTO payment_transactions (
              id, order_id, order_code, provider, tx_type, amount_vnd,
              status, provider_tx_id, idempotency_key, qr_payload, payment_url,
              signature_verified, raw_payload_jsonb, expires_at
            )
            VALUES (
              $1, $2, $3, $4, 'CHARGE', $5,
              'PENDING', $6, $7, $8, $9,
              FALSE, $10::jsonb, $11
            )
            ON CONFLICT (idempotency_key) DO NOTHING
            RETURNING *
            `,
            [
              txId,
              input.orderId,
              input.orderCode,
              input.provider,
              input.amountVnd,
              providerTxId,
              idempotencyKey,
              qrPayload,
              paymentUrl,
              JSON.stringify(rawMeta),
              expiresAt,
            ],
          )
        ).rows[0] ?? null;

    if (insertedRow) {
      if (isInstantPosProvider) {
        await this.triggerStage7DocsAfterPayment({
          orderId: insertedRow.order_id,
          orderCode: insertedRow.order_code,
          paymentTxId: insertedRow.id,
          receiptType: ReceiptType.PAYMENT,
          amountVnd: Number(insertedRow.amount_vnd),
          paymentMethod: insertedRow.provider,
          paidAtIso: toIso(insertedRow.paid_at ?? insertedRow.created_at),
          providerTxId: insertedRow.provider_tx_id,
          buyerEmail: input.customerEmail ?? null,
          correlationId: `pos-settle:${insertedRow.id}`,
        });
      }
      return this.mapTransactionToIntentDto(insertedRow);
    }

    // Handle race condition on idempotency_key
    const replayRes = await this.db.query<PaymentTransactionRow>(
      'SELECT * FROM payment_transactions WHERE idempotency_key = $1 LIMIT 1',
      [idempotencyKey],
    );
    if (!replayRes.rows[0]) {
      throw new PaymentApiException(
        HttpStatus.INTERNAL_SERVER_ERROR,
        ErrorCode.INTERNAL_ERROR,
        'Failed to create or reload payment intent transaction.',
      );
    }
    return this.mapTransactionToIntentDto(replayRes.rows[0]);
  }

  private async logInvalidSignatureWebhook(params: {
    provider: 'VIETQR' | 'VNPAY' | 'MOMO';
    orderCode: string | null;
    eventIdHint: string;
    signatureHeader: string | null;
    summary: string;
    rawPayload: Record<string, unknown>;
  }): Promise<void> {
    const failedEventId = `invalid:${randomUUID().slice(0, 8)}:${params.eventIdHint.slice(0, 80)}`;
    await this.db
      .query(
        `
        INSERT INTO processed_webhooks (
          provider, provider_event_id, order_code, signature_valid,
          signature_header, status, payload_summary, raw_payload_jsonb
        )
        VALUES ($1, $2, $3, FALSE, $4, 'SIGNATURE_INVALID', $5, $6::jsonb)
        ON CONFLICT (provider, provider_event_id) DO NOTHING
        `,
        [
          params.provider,
          failedEventId,
          params.orderCode ? params.orderCode.slice(0, 32) : null,
          maskSignature(params.signatureHeader),
          params.summary,
          JSON.stringify(params.rawPayload),
        ],
      )
      .catch(() => undefined);
  }

  private async findChargeTransaction(lookup: {
    orderCode?: string | null;
    compactOrderCode?: string | null;
    orderId?: string | null;
    payosOrderCode?: string | null;
    providerTxId?: string | null;
  }): Promise<PaymentTransactionRow | null> {
    if (lookup.orderCode && lookup.orderCode.trim()) {
      const res = await this.db.query<PaymentTransactionRow>(
        `
        SELECT * FROM payment_transactions
        WHERE order_code = $1 AND tx_type = 'CHARGE'
        ORDER BY created_at DESC
        LIMIT 1
        `,
        [lookup.orderCode.trim()],
      );
      if (res.rows[0]) {
        return res.rows[0];
      }
    }

    if (lookup.compactOrderCode && lookup.compactOrderCode.trim()) {
      const compact = normalizeCompactOrderCode(lookup.compactOrderCode);
      if (compact.length >= 4) {
        const res = await this.db.query<PaymentTransactionRow>(
          `
          SELECT * FROM payment_transactions
          WHERE (
            REPLACE(UPPER(order_code), '-', '') = $1
            OR UPPER(COALESCE(raw_payload_jsonb->>'compactOrderCode', '')) = $1
          )
          AND tx_type = 'CHARGE'
          ORDER BY created_at DESC
          LIMIT 1
          `,
          [compact],
        );
        if (res.rows[0]) {
          return res.rows[0];
        }
      }
    }

    if (lookup.orderId && UUID_REGEX.test(lookup.orderId.trim())) {
      const res = await this.db.query<PaymentTransactionRow>(
        `
        SELECT * FROM payment_transactions
        WHERE order_id = $1 AND tx_type = 'CHARGE'
        ORDER BY created_at DESC
        LIMIT 1
        `,
        [lookup.orderId.trim()],
      );
      if (res.rows[0]) {
        return res.rows[0];
      }
    }

    if (lookup.payosOrderCode && lookup.payosOrderCode.trim()) {
      const res = await this.db.query<PaymentTransactionRow>(
        `
        SELECT * FROM payment_transactions
        WHERE raw_payload_jsonb->>'payosOrderCode' = $1 AND tx_type = 'CHARGE'
        ORDER BY created_at DESC
        LIMIT 1
        `,
        [lookup.payosOrderCode.trim()],
      );
      if (res.rows[0]) {
        return res.rows[0];
      }
    }

    if (lookup.providerTxId && lookup.providerTxId.trim()) {
      const res = await this.db.query<PaymentTransactionRow>(
        `
        SELECT * FROM payment_transactions
        WHERE provider_tx_id = $1 AND tx_type = 'CHARGE'
        ORDER BY created_at DESC
        LIMIT 1
        `,
        [lookup.providerTxId.trim()],
      );
      if (res.rows[0]) {
        return res.rows[0];
      }
    }

    return null;
  }

  private async settleVerifiedProviderCallback(params: {
    provider: 'VIETQR' | 'VNPAY' | 'MOMO';
    providerEventId: string;
    chargeTx: PaymentTransactionRow;
    providerTxId: string;
    amountVnd: number;
    nextTxStatus: PaymentTransactionStatus;
    paidAt: string;
    signatureHeader: string | null;
    rawPayloadObj: Record<string, unknown>;
    correlationId: string;
    traceparent?: string;
  }): Promise<WebhookProcessResult> {
    const {
      provider,
      providerEventId,
      chargeTx,
      providerTxId,
      amountVnd,
      nextTxStatus,
      paidAt,
      signatureHeader,
      rawPayloadObj,
      correlationId,
      traceparent,
    } = params;

    const payloadSummary = `${provider} ${nextTxStatus} · ${chargeTx.order_code} · ${amountVnd.toLocaleString('vi-VN')}₫`;

    // ACID Webhook Idempotency + Row-Locked State Commit inside one transaction
    const txOutcome = await this.db.transaction(async (txDb) => {
      const dedupRes = await txDb.query<{ provider_event_id: string }>(
        `
        INSERT INTO processed_webhooks (
          provider, provider_event_id, order_code, signature_valid,
          signature_header, status, payload_summary, raw_payload_jsonb
        )
        VALUES ($1, $2, $3, TRUE, $4, $5, $6, $7::jsonb)
        ON CONFLICT (provider, provider_event_id) DO NOTHING
        RETURNING provider_event_id
        `,
        [
          provider,
          providerEventId,
          chargeTx.order_code,
          maskSignature(signatureHeader),
          nextTxStatus,
          payloadSummary,
          JSON.stringify(rawPayloadObj),
        ],
      );

      if (dedupRes.rows.length === 0) {
        return {
          processed: false,
          shouldNotify: false,
          currentStatus: chargeTx.status,
          gatewayFeeVnd: 0,
          netSettledVnd: 0,
        };
      }

      // Lock the CHARGE row FOR UPDATE before reading/mutating status to eliminate concurrent double-settle
      // and prevent late/racing FAILED/EXPIRED callbacks from overwriting a SUCCEEDED payment.
      const lockedRes = await txDb.query<PaymentTransactionRow>(
        `
        SELECT * FROM payment_transactions
        WHERE id = $1
        FOR UPDATE
        `,
        [chargeTx.id],
      );
      const lockedTx = lockedRes.rows[0];
      if (!lockedTx) {
        return {
          processed: false,
          shouldNotify: false,
          currentStatus: chargeTx.status,
          gatewayFeeVnd: 0,
          netSettledVnd: 0,
        };
      }

      const alreadySettled =
        lockedTx.status === PaymentTransactionStatus.SUCCEEDED ||
        lockedTx.status === PaymentTransactionStatus.LATE_SUCCEEDED ||
        lockedTx.status === PaymentTransactionStatus.REFUNDED;

      if (alreadySettled || lockedTx.status !== PaymentTransactionStatus.PENDING) {
        return {
          processed: false,
          shouldNotify: false,
          currentStatus: lockedTx.status,
          gatewayFeeVnd: 0,
          netSettledVnd: 0,
        };
      }

      const nextPaidAt =
        nextTxStatus === PaymentTransactionStatus.SUCCEEDED ? paidAt : null;

      const gatewayFeeVnd =
        nextTxStatus === PaymentTransactionStatus.SUCCEEDED
          ? computeGatewayFeeVnd(provider, amountVnd)
          : 0;
      const netSettledVnd =
        nextTxStatus === PaymentTransactionStatus.SUCCEEDED
          ? Math.max(0, amountVnd - gatewayFeeVnd)
          : 0;
      const canonicalEventId = `${provider}:${providerEventId}`;

      const updRes = await txDb.query<{ id: string }>(
        `
        UPDATE payment_transactions
        SET
          status = $2,
          signature_verified = TRUE,
          provider_tx_id = COALESCE($3, provider_tx_id),
          raw_payload_jsonb = COALESCE(raw_payload_jsonb, '{}'::jsonb) || $4::jsonb,
          paid_at = COALESCE($5::timestamptz, paid_at),
          gateway_fee_vnd = $6,
          net_settled_vnd = $7
        WHERE id = $1 AND status = 'PENDING'
        RETURNING id
        `,
        [
          lockedTx.id,
          nextTxStatus,
          providerTxId,
          JSON.stringify({
            ...rawPayloadObj,
            gatewayFeeVnd,
            netSettledVnd,
            lastCallbackReceivedAt: new Date().toISOString(),
          }),
          nextPaidAt,
          gatewayFeeVnd,
          netSettledVnd,
        ],
      );

      if (updRes.rows.length === 0) {
        return {
          processed: false,
          shouldNotify: false,
          currentStatus: lockedTx.status,
          gatewayFeeVnd: 0,
          netSettledVnd: 0,
        };
      }

      if (nextTxStatus === PaymentTransactionStatus.SUCCEEDED) {
        await txDb.query(
          `
          UPDATE voucher_redemptions
          SET status = 'REDEEMED'
          WHERE order_id = $1 AND status = 'LOCKED'
          `,
          [lockedTx.order_id],
        );

        await txDb.query(
          `
          UPDATE voucher_code_pools
          SET status = 'REDEEMED', redeemed_at = NOW()
          WHERE redeemed_order_id = $1 AND status = 'LOCKED'
          `,
          [lockedTx.order_id],
        );

        await insertOutboxEvent(txDb, {
          eventId: canonicalEventId,
          eventType: EVENT_NAMES.PAYMENT_SUCCEEDED,
          routingKey: EVENT_NAMES.PAYMENT_SUCCEEDED,
          aggregateType: 'payment',
          aggregateId: lockedTx.order_id,
          correlationId,
          traceparent: traceparent ?? null,
          payload: {
            eventId: canonicalEventId,
            paymentId: lockedTx.id,
            orderId: lockedTx.order_id,
            orderCode: lockedTx.order_code,
            provider,
            providerTransactionId: providerTxId,
            amountVnd,
            gatewayFeeVnd,
            netSettledVnd,
            paidAt,
          },
        });
      }

      return {
        processed: true,
        shouldNotify: nextTxStatus === PaymentTransactionStatus.SUCCEEDED,
        currentStatus: nextTxStatus,
        gatewayFeeVnd,
        netSettledVnd,
      };
    });

    if (!txOutcome.processed) {
      return {
        ok: true,
        deduplicated: true,
        processed: false,
        provider,
        providerEventId,
        transactionId: chargeTx.id,
        orderId: chargeTx.order_id,
        orderCode: chargeTx.order_code,
        amountVnd,
        status: txOutcome.currentStatus ?? chargeTx.status,
      };
    }

    let downstreamOrderStatus: string | null = null;
    if (txOutcome.shouldNotify) {
      const canonicalEventId = `${provider}:${providerEventId}`;
      downstreamOrderStatus = await this.notifyOrderRmaPaymentSucceeded(
        {
          eventId: canonicalEventId,
          orderId: chargeTx.order_id,
          orderCode: chargeTx.order_code,
          paymentId: chargeTx.id,
          provider,
          providerTransactionId: providerTxId,
          amountVnd,
          paidAt,
        },
        correlationId,
        traceparent,
      );

      if (downstreamOrderStatus === 'LATE_PAYMENT_NEEDS_REFUND') {
        const detectedAt = new Date().toISOString();
        await this.db.transaction(async (txDb) => {
          await txDb.query(
            `
            UPDATE payment_transactions
            SET status = 'LATE_SUCCEEDED'
            WHERE id = $1 AND status = 'SUCCEEDED'
            `,
            [chargeTx.id],
          );
          await insertOutboxEvent(txDb, {
            eventId: `payment.late_succeeded:${canonicalEventId}`,
            eventType: EVENT_NAMES.PAYMENT_LATE_SUCCEEDED,
            routingKey: EVENT_NAMES.PAYMENT_LATE_SUCCEEDED,
            aggregateType: 'payment',
            aggregateId: chargeTx.order_id,
            correlationId,
            traceparent: traceparent ?? null,
            payload: {
              paymentId: chargeTx.id,
              orderId: chargeTx.order_id,
              orderCode: chargeTx.order_code,
              provider,
              providerTransactionId: providerTxId,
              amountVnd,
              gatewayFeeVnd: txOutcome.gatewayFeeVnd,
              netSettledVnd: txOutcome.netSettledVnd,
              paidAt,
              detectedAt,
              reason: 'LATE_PAYMENT_NEEDS_REFUND',
              recommendedAction: 'AUTO_REFUND_REVIEW',
            },
          });
        });
        await this.eventPublisher.publishPaymentLateDetected(
          {
            paymentId: chargeTx.id,
            orderId: chargeTx.order_id,
            provider,
            providerTransactionId: providerTxId,
            amountVnd,
            detectedAt,
            recommendedAction: 'AUTO_REFUND_REVIEW',
          },
          correlationId,
        );
      } else {
        await this.eventPublisher.publishPaymentSucceeded(
          {
            paymentId: chargeTx.id,
            orderId: chargeTx.order_id,
            provider,
            providerTransactionId: providerTxId,
            amountVnd,
            paidAt,
          },
          correlationId,
          canonicalEventId,
        );

        // Fallback realtime broadcast to BFF Socket.io when order-rma did not confirm inline
        if (downstreamOrderStatus === null) {
          await this.emitRealtimePaymentUpdateFallback(
            {
              event: 'order:paid',
              orderId: chargeTx.order_id,
              orderCode: chargeTx.order_code,
              status: PaymentTransactionStatus.SUCCEEDED,
              provider,
              providerTransactionId: providerTxId,
              amountVnd,
              paidAt,
            },
            correlationId,
            traceparent,
          );
        }

        const chargeMeta = parseJsonRecord(chargeTx.raw_payload_jsonb);
        await this.triggerStage7DocsAfterPayment({
          orderId: chargeTx.order_id,
          orderCode: chargeTx.order_code,
          paymentTxId: chargeTx.id,
          receiptType: ReceiptType.PAYMENT,
          amountVnd,
          paymentMethod: provider,
          paidAtIso: paidAt,
          providerTxId,
          buyerEmail:
            typeof chargeMeta?.customerEmail === 'string' ? chargeMeta.customerEmail : null,
          correlationId,
        });
      }
    }

    return {
      ok: true,
      deduplicated: false,
      processed: true,
      provider,
      providerEventId,
      transactionId: chargeTx.id,
      orderId: chargeTx.order_id,
      orderCode: chargeTx.order_code,
      amountVnd,
      status:
        downstreamOrderStatus === 'LATE_PAYMENT_NEEDS_REFUND'
          ? PaymentTransactionStatus.LATE_SUCCEEDED
          : nextTxStatus,
      orderStatus: downstreamOrderStatus,
    };
  }

  private async notifyOrderRmaPaymentSucceeded(
    payload: {
      eventId: string;
      orderId: string;
      orderCode: string;
      paymentId: string;
      provider: 'VIETQR' | 'VNPAY' | 'MOMO';
      providerTransactionId: string;
      amountVnd: number;
      paidAt: string;
    },
    correlationId: string,
    traceparent?: string,
  ): Promise<string | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetch(
        `${this.config.upstreams.orderRmaServiceUrl}/internal/events/payment-succeeded`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-internal-secret': this.config.internalServiceSecret,
            'X-Correlation-Id': correlationId,
            [TRACEPARENT_HEADER]: createChildTraceparent(traceparent),
          },
          body: JSON.stringify(payload),
          signal: controller.signal,
        },
      );

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        this.logger.warn(
          {
            status: response.status,
            orderCode: payload.orderCode,
            body: text.slice(0, 300),
            correlationId,
          },
          'order-rma payment-succeeded internal callback returned non-OK',
        );
        return null;
      }

      const json = (await response.json()) as {
        data?: { status?: string; orderStatus?: string };
        status?: string;
      };
      return json.data?.status ?? json.data?.orderStatus ?? json.status ?? null;
    } catch (error: unknown) {
      this.logger.warn(
        {
          orderCode: payload.orderCode,
          err: error instanceof Error ? error.message : String(error),
          correlationId,
        },
        'Non-fatal failure notifying order-rma of payment.succeeded',
      );
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private async emitRealtimePaymentUpdateFallback(
    payload: {
      event: 'order:paid' | 'payment:late-alert';
      orderId: string;
      orderCode: string;
      status: string;
      provider: 'VIETQR' | 'VNPAY' | 'MOMO';
      providerTransactionId: string;
      amountVnd: number;
      paidAt: string;
    },
    correlationId: string,
    traceparent?: string,
  ): Promise<void> {
    const bffBaseUrl = (
      process.env.BFF_INTERNAL_URL?.trim() ||
      process.env.BFF_URL?.trim() ||
      this.config.bffPublicUrl
    ).replace(/\/+$/, '');
    if (!bffBaseUrl) {
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
      const response = await fetch(`${bffBaseUrl}/internal/realtime/order-event`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-secret': this.config.internalServiceSecret,
          'X-Correlation-Id': correlationId,
          [TRACEPARENT_HEADER]: createChildTraceparent(traceparent),
        },
        body: JSON.stringify({
          event: payload.event,
          orderId: payload.orderId,
          orderCode: payload.orderCode,
          status: payload.status,
          payload: {
            orderId: payload.orderId,
            orderCode: payload.orderCode,
            status: payload.status,
            provider: payload.provider,
            providerTransactionId: payload.providerTransactionId,
            amountVnd: payload.amountVnd,
            paidAt: payload.paidAt,
          },
        }),
        signal: controller.signal,
      });
      if (!response.ok) {
        this.logger.warn(
          { status: response.status, orderCode: payload.orderCode, correlationId },
          'Non-fatal BFF realtime payment update fallback returned non-OK',
        );
      }
    } catch (error: unknown) {
      this.logger.warn(
        {
          orderCode: payload.orderCode,
          err: error instanceof Error ? error.message : String(error),
          correlationId,
        },
        'Non-fatal failure emitting realtime payment update fallback to BFF',
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async processPaymentWebhook(
    providerParam: string,
    rawBodyString: string,
    signatureHeader: string | null | undefined,
    bodyObj: unknown,
    correlationId: string,
    traceparent?: string,
  ): Promise<WebhookProcessResult> {
    const provider = normalizeWebhookProviderParam(providerParam);
    if (!provider) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        `Cổng thanh toán "${providerParam}" không được hỗ trợ cho webhook. / Unsupported webhook provider.`,
      );
    }

    // (a) Strict HMAC-SHA256 verification using crypto.timingSafeEqual
    const secret = this.config.webhookSecrets[provider];
    const signatureValid = verifyHmacSha256Signature(rawBodyString, signatureHeader, secret);

    if (!signatureValid) {
      const rawObj =
        bodyObj && typeof bodyObj === 'object' && !Array.isArray(bodyObj)
          ? (bodyObj as Record<string, unknown>)
          : {};
      const failedOrderCode =
        typeof rawObj.orderCode === 'string' && rawObj.orderCode.trim()
          ? rawObj.orderCode.trim()
          : null;
      await this.logInvalidSignatureWebhook({
        provider,
        orderCode: failedOrderCode,
        eventIdHint: String(rawObj.providerEventId ?? rawObj.eventId ?? 'unknown'),
        signatureHeader: signatureHeader ?? null,
        summary: `HMAC-SHA256 verification failed for ${provider}${failedOrderCode ? ` (${failedOrderCode})` : ''}`,
        rawPayload: rawObj,
      });

      throw new PaymentApiException(
        HttpStatus.UNAUTHORIZED,
        ErrorCode.PAYMENT_SIGNATURE_INVALID,
        'Chữ ký HMAC-SHA256 của webhook thanh toán không hợp lệ hoặc bị thiếu. / Invalid or missing webhook HMAC-SHA256 signature.',
        { provider },
      );
    }

    const parsed = FlexibleWebhookBodySchema.safeParse(bodyObj);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Nội dung webhook thanh toán không hợp lệ. / Invalid webhook payload.',
        { issues: parsed.error.issues },
      );
    }

    const input = parsed.data;
    const providerEventId = (input.providerEventId ?? input.eventId ?? '').trim();
    if (!providerEventId) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Thiếu providerEventId / eventId trong webhook thanh toán. / Missing providerEventId.',
      );
    }

    if (!input.orderCode && !input.orderId) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Thiếu orderCode hoặc orderId trong webhook thanh toán. / Missing orderCode or orderId.',
      );
    }

    const chargeTx = await this.findChargeTransaction({
      orderCode: input.orderCode,
      orderId: input.orderId,
    });
    if (!chargeTx) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy giao dịch thanh toán cho đơn hàng "${input.orderCode ?? input.orderId}". / Payment transaction not found.`,
      );
    }

    const expectedAmountVnd = Number(chargeTx.amount_vnd);
    if (input.amountVnd !== expectedAmountVnd) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.PAYMENT_AMOUNT_MISMATCH,
        `Số tiền thanh toán (${input.amountVnd.toLocaleString('vi-VN')}₫) không khớp số tiền đơn hàng (${expectedAmountVnd.toLocaleString('vi-VN')}₫). / Webhook amount mismatch.`,
        {
          orderCode: chargeTx.order_code,
          expectedAmountVnd,
          receivedAmountVnd: input.amountVnd,
        },
      );
    }

    const providerTxId = input.providerTransactionId ?? input.providerTxId ?? providerEventId;
    const paidAt = input.paidAt ?? new Date().toISOString();
    const nextTxStatus =
      input.status === 'FAILED'
        ? PaymentTransactionStatus.FAILED
        : PaymentTransactionStatus.SUCCEEDED;

    const rawObj =
      bodyObj && typeof bodyObj === 'object' && !Array.isArray(bodyObj)
        ? (bodyObj as Record<string, unknown>)
        : {};

    return this.settleVerifiedProviderCallback({
      provider,
      providerEventId,
      chargeTx,
      providerTxId,
      amountVnd: expectedAmountVnd,
      nextTxStatus,
      paidAt,
      signatureHeader: signatureHeader ?? null,
      rawPayloadObj: rawObj,
      correlationId,
      traceparent,
    });
  }

  /**
   * Official VNPay v2.1.0 IPN handler (GET or POST).
   * Returns VNPay canonical `{ RspCode, Message }` response codes (`00`, `01`, `02`, `04`, `97`).
   */
  async handleVnpayIpn(
    rawParams: Record<string, unknown>,
    correlationId: string,
    traceparent?: string,
  ): Promise<VnpayIpnResponseDTO> {
    const orderCode = toSingleQueryValue(rawParams.vnp_TxnRef).trim();
    const secureHash = toSingleQueryValue(rawParams.vnp_SecureHash).trim();

    if (!this.vnpayAdapter.verifySignature(rawParams)) {
      await this.logInvalidSignatureWebhook({
        provider: PaymentProvider.VNPAY,
        orderCode: orderCode || null,
        eventIdHint: toSingleQueryValue(rawParams.vnp_TransactionNo) || orderCode || 'vnpay-ipn',
        signatureHeader: secureHash || null,
        summary: `VNPay IPN HMAC-SHA512 checksum invalid${orderCode ? ` (${orderCode})` : ''}`,
        rawPayload: rawParams,
      });
      return { RspCode: '97', Message: 'Invalid Checksum' };
    }

    if (!orderCode) {
      return { RspCode: '01', Message: 'Order not Found' };
    }

    const chargeTx = await this.findChargeTransaction({ orderCode });
    if (!chargeTx) {
      return { RspCode: '01', Message: 'Order not Found' };
    }

    const rawVnpAmount = Number(toSingleQueryValue(rawParams.vnp_Amount));
    const expectedAmountVnd = Number(chargeTx.amount_vnd);
    if (
      !Number.isFinite(rawVnpAmount) ||
      Math.round(rawVnpAmount) !== expectedAmountVnd * 100
    ) {
      return { RspCode: '04', Message: 'Invalid amount' };
    }

    if (
      chargeTx.status === PaymentTransactionStatus.SUCCEEDED ||
      chargeTx.status === PaymentTransactionStatus.LATE_SUCCEEDED ||
      chargeTx.status === PaymentTransactionStatus.REFUNDED
    ) {
      return { RspCode: '02', Message: 'Order already confirmed' };
    }

    const responseCode = toSingleQueryValue(rawParams.vnp_ResponseCode).trim();
    const transactionStatus = toSingleQueryValue(rawParams.vnp_TransactionStatus).trim();
    const transactionNo = toSingleQueryValue(rawParams.vnp_TransactionNo).trim();
    const payDate = toSingleQueryValue(rawParams.vnp_PayDate).trim();

    const isPaid =
      responseCode === '00' &&
      (transactionStatus === '' || transactionStatus === '00');
    const providerEventId = transactionNo
      ? `vnpay:${transactionNo}`
      : `vnpay:${orderCode}:${payDate || responseCode || 'ipn'}`;

    const result = await this.settleVerifiedProviderCallback({
      provider: PaymentProvider.VNPAY,
      providerEventId,
      chargeTx,
      providerTxId: transactionNo || providerEventId,
      amountVnd: expectedAmountVnd,
      nextTxStatus: isPaid
        ? PaymentTransactionStatus.SUCCEEDED
        : PaymentTransactionStatus.FAILED,
      paidAt: new Date().toISOString(),
      signatureHeader: secureHash || null,
      rawPayloadObj: {
        ...rawParams,
        vnp_PayDate: payDate || undefined,
      },
      correlationId,
      traceparent,
    });

    if (result.deduplicated) {
      return { RspCode: '02', Message: 'Order already confirmed' };
    }

    return { RspCode: '00', Message: 'Confirm Success' };
  }

  /**
   * Official MoMo v2 IPN webhook handler (HMAC-SHA256 verified + deduplicated).
   */
  async handleMomoIpn(
    rawBody: unknown,
    correlationId: string,
    traceparent?: string,
  ): Promise<WebhookProcessResult & { resultCode: number; message: string }> {
    const bodyRec =
      rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : {};
    const orderCode = toSingleQueryValue(bodyRec.orderId).trim();
    const signature = toSingleQueryValue(bodyRec.signature).trim();

    if (!this.momoAdapter.verifyIpnSignature(bodyRec)) {
      await this.logInvalidSignatureWebhook({
        provider: PaymentProvider.MOMO,
        orderCode: orderCode || null,
        eventIdHint:
          toSingleQueryValue(bodyRec.transId) ||
          toSingleQueryValue(bodyRec.requestId) ||
          orderCode ||
          'momo-ipn',
        signatureHeader: signature || null,
        summary: `MoMo IPN HMAC-SHA256 signature invalid${orderCode ? ` (${orderCode})` : ''}`,
        rawPayload: bodyRec,
      });
      throw new PaymentApiException(
        HttpStatus.UNAUTHORIZED,
        ErrorCode.PAYMENT_SIGNATURE_INVALID,
        'Chữ ký HMAC-SHA256 của MoMo IPN không hợp lệ. / Invalid MoMo IPN HMAC-SHA256 signature.',
        { provider: PaymentProvider.MOMO },
      );
    }

    if (!orderCode) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Thiếu orderId trong MoMo IPN. / Missing orderId in MoMo IPN.',
      );
    }

    const chargeTx = await this.findChargeTransaction({ orderCode });
    if (!chargeTx) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy giao dịch MoMo cho đơn hàng "${orderCode}". / Payment transaction not found.`,
      );
    }

    const receivedAmountVnd = Math.round(Number(toSingleQueryValue(bodyRec.amount)));
    const expectedAmountVnd = Number(chargeTx.amount_vnd);
    if (!Number.isFinite(receivedAmountVnd) || receivedAmountVnd !== expectedAmountVnd) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.PAYMENT_AMOUNT_MISMATCH,
        `Số tiền MoMo IPN (${receivedAmountVnd.toLocaleString('vi-VN')}₫) không khớp đơn hàng (${expectedAmountVnd.toLocaleString('vi-VN')}₫). / MoMo IPN amount mismatch.`,
        {
          orderCode: chargeTx.order_code,
          expectedAmountVnd,
          receivedAmountVnd,
        },
      );
    }

    const resultCode = Number(toSingleQueryValue(bodyRec.resultCode));
    const transId = toSingleQueryValue(bodyRec.transId).trim();
    const requestId = toSingleQueryValue(bodyRec.requestId).trim();
    const isPaid = resultCode === 0;
    const providerEventId = transId
      ? `momo:${transId}`
      : `momo:${requestId || orderCode}`;

    const result = await this.settleVerifiedProviderCallback({
      provider: PaymentProvider.MOMO,
      providerEventId,
      chargeTx,
      providerTxId: transId || providerEventId,
      amountVnd: expectedAmountVnd,
      nextTxStatus: isPaid
        ? PaymentTransactionStatus.SUCCEEDED
        : PaymentTransactionStatus.FAILED,
      paidAt: new Date().toISOString(),
      signatureHeader: signature || null,
      rawPayloadObj: {
        ...bodyRec,
        momoTransId: transId || undefined,
      },
      correlationId,
      traceparent,
    });

    return {
      ...result,
      resultCode: 0,
      message: 'Success',
    };
  }

  /**
   * Official PayOS v2 Webhook handler (HMAC-SHA256 verified over sorted `data` fields).
   */
  async handlePayOsWebhook(
    rawBody: unknown,
    correlationId: string,
    traceparent?: string,
  ): Promise<WebhookProcessResult> {
    const bodyRec =
      rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : {};
    const dataRec =
      bodyRec.data && typeof bodyRec.data === 'object' && !Array.isArray(bodyRec.data)
        ? (bodyRec.data as Record<string, unknown>)
        : null;

    const rawPayosOrderCode = dataRec ? toSingleQueryValue(dataRec.orderCode).trim() : '';
    const signature = toSingleQueryValue(bodyRec.signature).trim();

    if (!dataRec || !this.payosAdapter.verifyWebhookSignature(bodyRec)) {
      await this.logInvalidSignatureWebhook({
        provider: PaymentProvider.VIETQR,
        orderCode: rawPayosOrderCode || null,
        eventIdHint:
          (dataRec && toSingleQueryValue(dataRec.reference)) ||
          rawPayosOrderCode ||
          'payos-webhook',
        signatureHeader: signature || null,
        summary: `PayOS webhook HMAC-SHA256 signature invalid${rawPayosOrderCode ? ` (${rawPayosOrderCode})` : ''}`,
        rawPayload: bodyRec,
      });
      throw new PaymentApiException(
        HttpStatus.UNAUTHORIZED,
        ErrorCode.PAYMENT_SIGNATURE_INVALID,
        'Chữ ký HMAC-SHA256 của webhook PayOS không hợp lệ. / Invalid PayOS webhook HMAC-SHA256 signature.',
        { provider: PaymentProvider.VIETQR },
      );
    }

    const description = toSingleQueryValue(dataRec.description).trim();
    const descMatch = /(?:TRYVIBE|TAMXUAN)\s+([A-Za-z0-9_-]+)/i.exec(description);
    const paymentLinkId = toSingleQueryValue(dataRec.paymentLinkId).trim();

    const chargeTx = await this.findChargeTransaction({
      orderCode: rawPayosOrderCode || descMatch?.[1] || null,
      payosOrderCode: rawPayosOrderCode || null,
      providerTxId: paymentLinkId || null,
    });

    if (!chargeTx && descMatch?.[1]) {
      // Fallback search by extracted description order code
      const descTx = await this.findChargeTransaction({ orderCode: descMatch[1] });
      if (descTx) {
        return this.finalizePayOsWebhook(
          descTx,
          bodyRec,
          dataRec,
          signature,
          correlationId,
          traceparent,
        );
      }
    }

    if (!chargeTx) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy giao dịch VietQR/PayOS cho mã "${rawPayosOrderCode || paymentLinkId}". / Payment transaction not found.`,
      );
    }

    return this.finalizePayOsWebhook(
      chargeTx,
      bodyRec,
      dataRec,
      signature,
      correlationId,
      traceparent,
    );
  }

  private async finalizePayOsWebhook(
    chargeTx: PaymentTransactionRow,
    bodyRec: Record<string, unknown>,
    dataRec: Record<string, unknown>,
    signature: string,
    correlationId: string,
    traceparent?: string,
  ): Promise<WebhookProcessResult> {
    const receivedAmountVnd = Math.round(Number(toSingleQueryValue(dataRec.amount)));
    const expectedAmountVnd = Number(chargeTx.amount_vnd);
    if (!Number.isFinite(receivedAmountVnd) || receivedAmountVnd !== expectedAmountVnd) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.PAYMENT_AMOUNT_MISMATCH,
        `Số tiền PayOS (${receivedAmountVnd.toLocaleString('vi-VN')}₫) không khớp đơn hàng (${expectedAmountVnd.toLocaleString('vi-VN')}₫). / PayOS webhook amount mismatch.`,
        {
          orderCode: chargeTx.order_code,
          expectedAmountVnd,
          receivedAmountVnd,
        },
      );
    }

    const reference = toSingleQueryValue(dataRec.reference).trim();
    const paymentLinkId = toSingleQueryValue(dataRec.paymentLinkId).trim();
    const payosCode = toSingleQueryValue(bodyRec.code || '00').trim();
    const dataCode = toSingleQueryValue(dataRec.code || '00').trim();
    const isPaid =
      payosCode === '00' && dataCode === '00' && bodyRec.success !== false;

    const providerEventId = `payos:${reference || paymentLinkId || toSingleQueryValue(dataRec.orderCode)}`;

    return this.settleVerifiedProviderCallback({
      provider: PaymentProvider.VIETQR,
      providerEventId,
      chargeTx,
      providerTxId: reference || paymentLinkId || providerEventId,
      amountVnd: expectedAmountVnd,
      nextTxStatus: isPaid
        ? PaymentTransactionStatus.SUCCEEDED
        : PaymentTransactionStatus.FAILED,
      paidAt: new Date().toISOString(),
      signatureHeader: signature || null,
      rawPayloadObj: bodyRec,
      correlationId,
      traceparent,
    });
  }

  private async logSePayAmountMismatchWebhook(params: {
    sepayTxId: string;
    orderCode: string;
    expectedAmountVnd: number;
    receivedAmountVnd: number;
    signatureHeader: string | null;
    rawPayload: Record<string, unknown>;
  }): Promise<void> {
    const providerEventId = `sepay:mismatch:${params.sepayTxId}`;
    const summary = `SePay AMOUNT_MISMATCH · ${params.orderCode} · nhận ${params.receivedAmountVnd.toLocaleString('vi-VN')}₫ / yêu cầu ${params.expectedAmountVnd.toLocaleString('vi-VN')}₫`;
    await this.db
      .query(
        `
        INSERT INTO processed_webhooks (
          provider, provider_event_id, order_code, signature_valid,
          signature_header, status, payload_summary, raw_payload_jsonb
        )
        VALUES ($1, $2, $3, TRUE, $4, $5, $6, $7::jsonb)
        ON CONFLICT (provider, provider_event_id) DO NOTHING
        `,
        [
          PaymentProvider.VIETQR,
          providerEventId,
          params.orderCode.slice(0, 32),
          maskSignature(params.signatureHeader),
          'AMOUNT_MISMATCH',
          summary,
          JSON.stringify({
            ...params.rawPayload,
            expectedAmountVnd: params.expectedAmountVnd,
            receivedAmountVnd: params.receivedAmountVnd,
          }),
        ],
      )
      .catch(() => undefined);
  }

  /**
   * Official SePay Webhook handler (`Authorization: Apikey <SEPAY_WEBHOOK_API_KEY>`).
   * Matches Vietnamese bank transfers (both hyphenated and hyphen-stripped order codes),
   * guards underpayment, deduplicates atomically, and settles orders automatically.
   */
  async handleSePayWebhook(
    rawBody: unknown,
    headers: SePayHeaderBag,
    correlationId: string,
    traceparent?: string,
  ): Promise<SePayWebhookResponseDTO> {
    const rawObj =
      rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : {};

    const auth = this.sepayAdapter.verifyWebhookAuth(headers);
    if (!auth.valid) {
      const candidateHint =
        extractOrderCodeCandidatesFromSePay(
          {
            code: typeof rawObj.code === 'string' ? rawObj.code : null,
            content: typeof rawObj.content === 'string' ? rawObj.content : null,
            description:
              typeof rawObj.description === 'string' ? rawObj.description : null,
          },
          this.config.sepay.orderPrefix,
        )[0] ?? null;

      await this.logInvalidSignatureWebhook({
        provider: PaymentProvider.VIETQR,
        orderCode: candidateHint,
        eventIdHint: String(rawObj.id ?? rawObj.referenceCode ?? 'sepay-webhook'),
        signatureHeader: auth.providedHeader,
        summary: `SePay API Key verification failed${candidateHint ? ` (${candidateHint})` : ''}`,
        rawPayload: rawObj,
      });

      throw new PaymentApiException(
        HttpStatus.UNAUTHORIZED,
        ErrorCode.PAYMENT_SIGNATURE_INVALID,
        'API Key xác thực webhook SePay không hợp lệ hoặc bị thiếu. / Invalid or missing SePay webhook API Key.',
        { provider: PaymentProvider.VIETQR },
      );
    }

    const parsed = SePayWebhookPayloadSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Nội dung webhook SePay không hợp lệ. / Invalid SePay webhook payload.',
        { issues: parsed.error.issues },
      );
    }

    const payload = parsed.data;

    if (payload.transferType !== 'in') {
      return {
        success: true,
        ok: true,
        ignored: true,
        processed: false,
        reason: 'OUTGOING_TRANSFER',
      };
    }

    if (this.sepayAdapter.isLiveConfigured) {
      const configuredAcc = normalizeAccountForCompare(this.config.sepay.accountNo);
      const payloadAcc = normalizeAccountForCompare(payload.accountNumber);
      const payloadSubAcc = normalizeAccountForCompare(payload.subAccount);
      if (
        configuredAcc &&
        payloadAcc &&
        payloadAcc !== configuredAcc &&
        payloadSubAcc !== configuredAcc
      ) {
        return {
          success: true,
          ok: true,
          ignored: true,
          processed: false,
          reason: 'ACCOUNT_MISMATCH',
        };
      }
    }

    const candidates = extractOrderCodeCandidatesFromSePay(
      payload,
      this.config.sepay.orderPrefix,
    );

    let chargeTx: PaymentTransactionRow | null = null;
    for (const candidate of candidates) {
      chargeTx = await this.findChargeTransaction({
        orderCode: candidate,
        compactOrderCode: candidate,
      });
      if (chargeTx) {
        break;
      }
    }

    if (!chargeTx) {
      return {
        success: true,
        ok: true,
        matched: false,
        processed: false,
        reason: 'ORDER_NOT_FOUND',
      };
    }

    const expectedAmountVnd = Number(chargeTx.amount_vnd);
    const receivedAmountVnd = Math.round(payload.transferAmount);

    if (receivedAmountVnd < expectedAmountVnd) {
      await this.logSePayAmountMismatchWebhook({
        sepayTxId: String(payload.id),
        orderCode: chargeTx.order_code,
        expectedAmountVnd,
        receivedAmountVnd,
        signatureHeader: auth.providedHeader,
        rawPayload: payload as unknown as Record<string, unknown>,
      });

      return {
        success: true,
        ok: true,
        matched: true,
        processed: false,
        status: 'AMOUNT_MISMATCH',
        expectedAmountVnd,
        receivedAmountVnd,
        orderCode: chargeTx.order_code,
      };
    }

    const overpaidVnd = Math.max(0, receivedAmountVnd - expectedAmountVnd);
    const providerEventId = `sepay:${String(payload.id)}`;
    const providerTxId = payload.referenceCode?.trim() || `SEPAY-${String(payload.id)}`;
    const paidAt = parseSePayTransactionDate(payload.transactionDate);

    const settled = await this.settleVerifiedProviderCallback({
      provider: PaymentProvider.VIETQR,
      providerEventId,
      chargeTx,
      providerTxId,
      amountVnd: expectedAmountVnd,
      nextTxStatus: PaymentTransactionStatus.SUCCEEDED,
      paidAt,
      signatureHeader: auth.providedHeader,
      rawPayloadObj: {
        ...payload,
        sepayMatchedBy: 'webhook',
        receivedAmountVnd,
        ...(overpaidVnd > 0 ? { overpaidVnd } : {}),
      },
      correlationId,
      traceparent,
    });

    return {
      ...settled,
      success: true,
      matched: true,
      ...(overpaidVnd > 0 ? { overpaidVnd } : {}),
    };
  }

  /**
   * Synchronizes all pending VIETQR charge transactions against SePay User API
   * (`GET /transactions/list` or `/v2/transactions`). Safe to call from both
   * background auto-poller and manual admin trigger.
   */
  async syncPendingSePayTransactions(
    correlationId: string,
    traceparent?: string,
  ): Promise<SePaySyncResultDTO> {
    const mode: PaymentProviderMode = this.sepayAdapter.isLiveConfigured
      ? 'LIVE'
      : 'SANDBOX_LOCAL';

    if (this.sepaySyncInFlight) {
      return {
        ok: true,
        mode,
        checkedPendingCount: 0,
        fetchedTransactionsCount: 0,
        settledOrderCodes: [],
        skippedReason: 'SYNC_IN_PROGRESS',
        syncedAt: new Date().toISOString(),
      };
    }

    this.sepaySyncInFlight = true;
    try {
      const syncedAt = new Date().toISOString();
      const pendingRes = await this.db.query<PaymentTransactionRow>(
        `
        SELECT * FROM payment_transactions
        WHERE provider = 'VIETQR' AND tx_type = 'CHARGE' AND status = 'PENDING'
          AND (expires_at IS NULL OR expires_at > NOW() - INTERVAL '2 hours')
        ORDER BY created_at DESC
        LIMIT 100
        `,
      );
      const pendingRows = pendingRes.rows;

      if (!this.sepayAdapter.apiTokenConfigured) {
        this.lastSePayPollAt = syncedAt;
        this.lastSePayPollError = null;
        return {
          ok: true,
          mode,
          checkedPendingCount: pendingRows.length,
          fetchedTransactionsCount: 0,
          settledOrderCodes: [],
          skippedReason: 'SEPAY_API_TOKEN_NOT_CONFIGURED',
          syncedAt,
        };
      }

      if (pendingRows.length === 0) {
        this.lastSePayPollAt = syncedAt;
        this.lastSePayPollError = null;
        return {
          ok: true,
          mode,
          checkedPendingCount: 0,
          fetchedTransactionsCount: 0,
          settledOrderCodes: [],
          skippedReason: 'NO_PENDING_VIETQR_ORDERS',
          syncedAt,
        };
      }

      const fetchResult = await this.sepayAdapter.fetchRecentIncomingTransactions({
        limit: 50,
      });

      if (!fetchResult.ok) {
        this.lastSePayPollAt = syncedAt;
        this.lastSePayPollError = fetchResult.error ?? `SePay API HTTP ${fetchResult.status}`;
        return {
          ok: false,
          mode,
          checkedPendingCount: pendingRows.length,
          fetchedTransactionsCount: 0,
          settledOrderCodes: [],
          skippedReason: this.lastSePayPollError,
          syncedAt,
        };
      }

      const pendingByKey = new Map<string, PaymentTransactionRow>();
      for (const row of pendingRows) {
        const upperCode = row.order_code.trim().toUpperCase();
        const compactCode = normalizeCompactOrderCode(row.order_code);
        pendingByKey.set(upperCode, row);
        if (compactCode) {
          pendingByKey.set(compactCode, row);
        }
        const rawMeta = parseJsonRecord(row.raw_payload_jsonb);
        if (typeof rawMeta?.compactOrderCode === 'string' && rawMeta.compactOrderCode.trim()) {
          pendingByKey.set(rawMeta.compactOrderCode.trim().toUpperCase(), row);
        }
      }

      const settledOrderCodes: string[] = [];
      const settledTxIds = new Set<string>();

      for (const tx of fetchResult.transactions) {
        const candidates = extractOrderCodeCandidatesFromSePay(
          tx,
          this.config.sepay.orderPrefix,
        );
        let matchedRow: PaymentTransactionRow | null = null;
        for (const candidate of candidates) {
          const found = pendingByKey.get(candidate.toUpperCase());
          if (found && !settledTxIds.has(found.id)) {
            matchedRow = found;
            break;
          }
        }
        if (!matchedRow) {
          continue;
        }

        const expectedAmountVnd = Number(matchedRow.amount_vnd);
        const receivedAmountVnd = Math.round(tx.transferAmount);

        if (receivedAmountVnd < expectedAmountVnd) {
          await this.logSePayAmountMismatchWebhook({
            sepayTxId: tx.id,
            orderCode: matchedRow.order_code,
            expectedAmountVnd,
            receivedAmountVnd,
            signatureHeader: 'sepay-api-poll',
            rawPayload: tx.raw,
          });
          continue;
        }

        const overpaidVnd = Math.max(0, receivedAmountVnd - expectedAmountVnd);
        const providerEventId = `sepay:${tx.id}`;
        const providerTxId = tx.referenceCode?.trim() || `SEPAY-${tx.id}`;
        const paidAt = parseSePayTransactionDate(tx.transactionDate);

        const settled = await this.settleVerifiedProviderCallback({
          provider: PaymentProvider.VIETQR,
          providerEventId,
          chargeTx: matchedRow,
          providerTxId,
          amountVnd: expectedAmountVnd,
          nextTxStatus: PaymentTransactionStatus.SUCCEEDED,
          paidAt,
          signatureHeader: 'sepay-api-poll',
          rawPayloadObj: {
            ...tx.raw,
            sepayMatchedBy: 'api_poll',
            receivedAmountVnd,
            ...(overpaidVnd > 0 ? { overpaidVnd } : {}),
          },
          correlationId,
          traceparent,
        });

        settledTxIds.add(matchedRow.id);
        if (settled.processed) {
          settledOrderCodes.push(matchedRow.order_code);
        }
      }

      this.lastSePayPollAt = syncedAt;
      this.lastSePayPollError = null;

      return {
        ok: true,
        mode,
        checkedPendingCount: pendingRows.length,
        fetchedTransactionsCount: fetchResult.transactions.length,
        settledOrderCodes,
        skippedReason: null,
        syncedAt,
      };
    } finally {
      this.sepaySyncInFlight = false;
    }
  }

  private async resolveOrderOwnershipInfo(
    orderCode: string,
    correlationId: string,
    traceparent?: string,
  ): Promise<{ customerId: string | null; customerEmail: string | null } | null> {
    if (this.orderTaxClient) {
      const payload = await this.orderTaxClient.fetchOrderEInvoicePayload(
        orderCode,
        correlationId,
        traceparent,
      );
      if (!payload) {
        return null;
      }
      return {
        customerId: payload.customerId ?? null,
        customerEmail: payload.customerEmail ?? null,
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3_500);
    try {
      const url = `${this.config.upstreams.orderRmaServiceUrl}/v1/orders/internal/${encodeURIComponent(orderCode)}/einvoice-payload`;
      const response = await fetch(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'x-internal-secret': this.config.internalServiceSecret,
          'X-Correlation-Id': correlationId,
          [TRACEPARENT_HEADER]: createChildTraceparent(traceparent),
        },
        signal: controller.signal,
      });
      if (!response.ok) {
        return null;
      }
      const json = (await response.json()) as {
        data?: { customerId?: string | null; userId?: string | null; customerEmail?: string | null };
        customerId?: string | null;
        userId?: string | null;
        customerEmail?: string | null;
      };
      const payload = json.data ?? json;
      const customerId =
        typeof payload.customerId === 'string' && payload.customerId.trim()
          ? payload.customerId.trim()
          : typeof payload.userId === 'string' && payload.userId.trim()
            ? payload.userId.trim()
            : null;
      const customerEmail =
        typeof payload.customerEmail === 'string' && payload.customerEmail.trim()
          ? payload.customerEmail.trim()
          : null;
      if (!customerId && !customerEmail) {
        return null;
      }
      return { customerId, customerEmail };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Checks SePay payment status for a single order. When still PENDING and
   * `SEPAY_API_TOKEN` is configured, performs an immediate on-demand SePay sync.
   * When a non-admin customer `userId` is supplied, strictly verifies the order's
   * owner matches the caller (HTTP 403 on mismatch) BEFORE triggering any sync.
   */
  async checkSePayOrderStatus(
    orderCode: string,
    correlationId: string,
    traceparent?: string,
    callerContext?: {
      userId?: string | null;
      userEmail?: string | null;
      isAdmin?: boolean;
    },
  ): Promise<RichSePayOrderStatusDTO> {
    const trimmed = orderCode.trim();
    let chargeTx = await this.findChargeTransaction({
      orderCode: trimmed,
      compactOrderCode: trimmed,
    });

    if (!chargeTx) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy giao dịch thanh toán cho đơn hàng "${trimmed}". / Payment transaction not found.`,
      );
    }

    const callerUserId = callerContext?.userId?.trim() || null;
    if (callerUserId && !callerContext?.isAdmin) {
      const rawMeta = parseJsonRecord(chargeTx.raw_payload_jsonb);
      const metaOwnerId =
        (typeof rawMeta?.userId === 'string' && rawMeta.userId.trim()) ||
        (typeof rawMeta?.customerId === 'string' && rawMeta.customerId.trim()) ||
        null;
      const metaCustomerEmail =
        typeof rawMeta?.customerEmail === 'string' && rawMeta.customerEmail.trim()
          ? rawMeta.customerEmail.trim().toLowerCase()
          : null;

      const orderOwner = await this.resolveOrderOwnershipInfo(
        chargeTx.order_code,
        correlationId,
        traceparent,
      );
      const effectiveOwnerId = orderOwner?.customerId?.trim() || metaOwnerId;
      const effectiveOwnerEmail =
        orderOwner?.customerEmail?.trim().toLowerCase() || metaCustomerEmail;
      const callerEmail = callerContext?.userEmail?.trim().toLowerCase() || null;

      const ownerMatches = effectiveOwnerId
        ? effectiveOwnerId === callerUserId
        : Boolean(callerEmail && effectiveOwnerEmail && callerEmail === effectiveOwnerEmail);

      if (!ownerMatches) {
        throw new PaymentApiException(
          HttpStatus.FORBIDDEN,
          ErrorCode.FORBIDDEN,
          'Bạn không có quyền truy cập trạng thái thanh toán của đơn hàng này. / Forbidden: payment status belongs to another customer.',
        );
      }
    }

    const extractMetaInfo = (row: PaymentTransactionRow) => {
      const rawMeta = parseJsonRecord(row.raw_payload_jsonb);
      const providerMode: PaymentProviderMode =
        rawMeta?.providerMode === 'LIVE'
          ? 'LIVE'
          : this.sepayAdapter.isLiveConfigured
            ? 'LIVE'
            : 'SANDBOX_LOCAL';
      const vietqrProvider: 'SEPAY' | 'PAYOS' | 'LOCAL' =
        rawMeta?.vietqrProvider === 'SEPAY' ||
        rawMeta?.vietqrProvider === 'PAYOS' ||
        rawMeta?.vietqrProvider === 'LOCAL'
          ? rawMeta.vietqrProvider
          : this.resolveActiveVietQrProvider();
      return { providerMode, vietqrProvider };
    };

    const isSettledStatus = (status: PaymentTransactionStatus): boolean =>
      status === PaymentTransactionStatus.SUCCEEDED ||
      status === PaymentTransactionStatus.LATE_SUCCEEDED ||
      status === PaymentTransactionStatus.REFUNDED;

    let sepaySyncedNow = false;
    if (
      chargeTx.status === PaymentTransactionStatus.PENDING &&
      chargeTx.provider === PaymentProvider.VIETQR &&
      this.sepayAdapter.apiTokenConfigured
    ) {
      await this.syncPendingSePayTransactions(correlationId, traceparent);
      sepaySyncedNow = true;
      const refreshed = await this.findChargeTransaction({
        orderCode: chargeTx.order_code,
      });
      if (refreshed) {
        chargeTx = refreshed;
      }
    }

    const { providerMode, vietqrProvider } = extractMetaInfo(chargeTx);
    const paid = isSettledStatus(chargeTx.status);
    const chargeMeta = parseJsonRecord(chargeTx.raw_payload_jsonb);
    const resolvedBankInfo = this.resolveTransactionBankInfo(chargeTx, chargeMeta, true) ?? {
      bankBin: this.config.sepay.bankBin,
      bankCode: this.config.sepay.bankCode,
      bankName: this.config.sepay.bankName,
      accountNo: this.config.sepay.accountNo,
      accountName: this.config.sepay.accountName,
    };
    const resolvedBankCode = resolvedBankInfo.bankCode ?? this.config.sepay.bankCode;
    const resolvedBankName = resolvedBankInfo.bankName ?? this.config.sepay.bankName;
    const transferContent =
      typeof chargeMeta?.transferContent === 'string' && chargeMeta.transferContent.trim()
        ? chargeMeta.transferContent.trim()
        : buildSePayTransferContent(chargeTx.order_code, this.config.sepay.orderPrefix);
    const sepayQrImageUrl =
      typeof chargeMeta?.sepayQrImageUrl === 'string' && chargeMeta.sepayQrImageUrl.trim()
        ? chargeMeta.sepayQrImageUrl.trim()
        : vietqrProvider === 'SEPAY'
          ? buildSePayQrImageUrl({
              accountNo: resolvedBankInfo.accountNo,
              bankCode: resolvedBankCode,
              amountVnd: Number(chargeTx.amount_vnd),
              transferContent,
              template: this.config.sepay.qrTemplate,
            })
          : null;
    const qrDataUrl =
      (typeof chargeMeta?.rawQrPngDataUrl === 'string' && chargeMeta.rawQrPngDataUrl.trim()) ||
      (typeof chargeMeta?.qrSvgDataUrl === 'string' && chargeMeta.qrSvgDataUrl.trim()) ||
      (typeof chargeMeta?.vietQrImageUrl === 'string' && chargeMeta.vietQrImageUrl.trim()) ||
      (chargeTx.qr_payload
        ? buildVietQrSvgDataUrl(
            chargeTx.order_code,
            Number(chargeTx.amount_vnd),
            chargeTx.qr_payload,
          )
        : null);

    const message = paid
      ? sepaySyncedNow
        ? 'SePay đã đối soát thành công giao dịch chuyển khoản của bạn!'
        : 'Giao dịch VietQR · SePay đã được xác nhận thanh toán thành công.'
      : chargeTx.status === PaymentTransactionStatus.PENDING
        ? sepaySyncedNow
          ? 'Chưa ghi nhận giao dịch chuyển khoản khớp mã đơn trên SePay. Vui lòng đợi 5–15 giây sau khi chuyển khoản và thử lại.'
          : 'Đang chờ SePay xác nhận giao dịch chuyển khoản ngân hàng.'
        : `Trạng thái giao dịch hiện tại: ${chargeTx.status}.`;

    return {
      orderCode: chargeTx.order_code,
      paid,
      status: chargeTx.status,
      amountVnd: Number(chargeTx.amount_vnd),
      provider: chargeTx.provider,
      providerMode,
      vietqrProvider,
      sepaySyncedNow,
      providerTxId: chargeTx.provider_tx_id ?? null,
      paidAt: chargeTx.paid_at ? toIso(chargeTx.paid_at) : null,
      orderStatus: null,
      message,
      bankCode: resolvedBankCode,
      bankName: resolvedBankName,
      bankBin: resolvedBankInfo.bankBin,
      accountNo: resolvedBankInfo.accountNo,
      accountName: resolvedBankInfo.accountName,
      bankInfo: {
        ...resolvedBankInfo,
        bankCode: resolvedBankCode,
        bankName: resolvedBankName,
      },
      transferContent,
      sepayQrImageUrl,
      qrDataUrl,
    };
  }

  /**
   * Returns current SePay integration configuration and operational health
   * for the Admin Payment Ledger SePay panel.
   */
  async getSePayConfigStatus(): Promise<RichSePayConfigStatusDTO> {
    const countRes = await this.db.query<{ cnt: string | number }>(
      `
      SELECT COUNT(*)::int AS cnt FROM payment_transactions
      WHERE provider = 'VIETQR' AND tx_type = 'CHARGE' AND status = 'PENDING'
      `,
    );
    const pendingVietQrCount = Number(countRes.rows[0]?.cnt ?? 0);
    const activeVietQrProvider = this.resolveActiveVietQrProvider();
    const sampleQrImageUrl = buildSePayQrImageUrl({
      accountNo: this.config.sepay.accountNo,
      bankCode: this.config.sepay.bankCode,
      amountVnd: 10_000,
      transferContent: `${this.config.sepay.orderPrefix} TEST001`,
      template: this.config.sepay.qrTemplate,
    });

    return {
      enabled: activeVietQrProvider === 'SEPAY',
      activeVietQrProvider,
      mode: this.sepayAdapter.isLiveConfigured ? 'LIVE' : 'SANDBOX_LOCAL',
      bankCode: this.config.sepay.bankCode,
      bankBin: this.config.sepay.bankBin,
      bankName: this.config.sepay.bankName,
      accountNo: this.config.sepay.accountNo,
      accountNoMasked: maskAccountNumber(this.config.sepay.accountNo),
      accountName: this.config.sepay.accountName,
      orderPrefix: this.config.sepay.orderPrefix,
      qrTemplate: this.config.sepay.qrTemplate,
      webhookUrl: `${this.config.bffPublicUrl}/bff/v1/payments/sepay/webhook`,
      webhookAuthHeaderExample: 'Authorization: Apikey <SEPAY_WEBHOOK_API_KEY>',
      webhookConfigured: this.sepayAdapter.webhookApiKeyConfigured,
      webhookApiKeyConfigured: this.sepayAdapter.webhookApiKeyConfigured,
      apiTokenConfigured: this.sepayAdapter.apiTokenConfigured,
      autoPollEnabled: this.config.sepay.autoPollEnabled,
      pollIntervalMs: this.config.sepay.pollIntervalMs,
      lastPollAt: this.lastSePayPollAt,
      lastPollError: this.lastSePayPollError,
      pendingVietQrCount,
      sampleQrImageUrl,
    };
  }

  /**
   * Dev/Sandbox simulator that builds an authentic SePay webhook payload and
   * dispatches it through `handleSePayWebhook` with the real `Authorization: Apikey` header.
   * Disabled in production.
   */
  async simulateSePayWebhook(
    rawBody: unknown,
    correlationId: string,
    traceparent?: string,
  ): Promise<SimulateSePayWebhookResult> {
    if (this.config.nodeEnv === 'production') {
      throw new PaymentApiException(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        'Endpoint mô phỏng webhook SePay bị vô hiệu hóa ở môi trường production. / SePay simulator is disabled in production.',
      );
    }

    const parsed = SimulateSePayWebhookSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu mô phỏng webhook SePay không hợp lệ. / Invalid SePay simulate payload.',
        { issues: parsed.error.issues },
      );
    }

    const input = parsed.data;
    if (!input.orderCode && !input.orderId) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Cần cung cấp orderCode hoặc orderId để mô phỏng chuyển khoản SePay. / Either orderCode or orderId is required.',
      );
    }

    const chargeTx = await this.findChargeTransaction({
      orderCode: input.orderCode,
      compactOrderCode: input.orderCode,
      orderId: input.orderId,
    });
    if (!chargeTx) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy phiên thanh toán cho đơn "${input.orderCode ?? input.orderId}". / Payment transaction not found.`,
      );
    }

    const rawMeta = parseJsonRecord(chargeTx.raw_payload_jsonb);
    const transferContent =
      input.content ??
      (typeof rawMeta?.transferContent === 'string' && rawMeta.transferContent.trim()
        ? rawMeta.transferContent.trim()
        : buildSePayTransferContent(chargeTx.order_code, this.config.sepay.orderPrefix));
    const amountVnd = input.amountVnd ?? Number(chargeTx.amount_vnd);
    const vnTime = new Date(Date.now() + 7 * 60 * 60 * 1000);
    const transactionDate = vnTime.toISOString().slice(0, 19).replace('T', ' ');
    const simId = input.id ?? Math.floor(10_000_000 + Math.random() * 89_000_000);

    const sepayPayload: SePayWebhookPayloadDTO = {
      id: simId,
      gateway: input.gateway ?? this.config.sepay.bankCode,
      transactionDate,
      accountNumber: this.config.sepay.accountNo,
      subAccount: null,
      code: normalizeCompactOrderCode(chargeTx.order_code),
      content: transferContent,
      transferType: input.transferType ?? 'in',
      description: `BankAPINotify ${transferContent}`,
      transferAmount: amountVnd,
      accumulated: amountVnd,
      referenceCode: input.referenceCode ?? `FT${Date.now().toString().slice(-10)}`,
    };

    const result = await this.handleSePayWebhook(
      sepayPayload,
      {
        authorization: `Apikey ${this.sepayAdapter.webhookApiKey}`,
      },
      correlationId,
      traceparent,
    );

    return {
      ...result,
      simulated: true,
      sepayPayload,
    };
  }

  /**
   * Verifies Return URL query params from VNPay, MoMo, or PayOS/VietQR,
   * syncs verified payment status idempotently, and returns structured UI status.
   */
  async handlePaymentReturn(
    rawQuery: Record<string, unknown>,
    correlationId: string,
    traceparent?: string,
  ): Promise<PaymentReturnVerificationDTO> {
    const hasVnpay =
      Boolean(toSingleQueryValue(rawQuery.vnp_TxnRef)) ||
      Boolean(toSingleQueryValue(rawQuery.vnp_SecureHash)) ||
      Boolean(toSingleQueryValue(rawQuery.vnp_ResponseCode));

    const hasMomo =
      Boolean(toSingleQueryValue(rawQuery.partnerCode)) ||
      (Boolean(toSingleQueryValue(rawQuery.orderId)) &&
        toSingleQueryValue(rawQuery.resultCode) !== '');

    if (hasVnpay) {
      return this.verifyVnpayReturn(rawQuery, correlationId, traceparent);
    }
    if (hasMomo) {
      return this.verifyMomoReturn(rawQuery, correlationId, traceparent);
    }

    const payosOrderCode = toSingleQueryValue(rawQuery.orderCode).trim();
    const payosLinkId = toSingleQueryValue(rawQuery.id).trim();
    if (payosOrderCode || payosLinkId) {
      return this.verifyPayOsReturn(rawQuery, correlationId, traceparent);
    }

    return {
      verified: false,
      paid: false,
      status: 'INVALID_REQUEST',
      orderCode: null,
      provider: null,
      amountVnd: null,
      message: 'Không tìm thấy tham số xác thực kết quả thanh toán từ cổng giao dịch.',
      responseCode: 'MISSING_PARAMS',
      transactionId: null,
      orderStatus: null,
    };
  }

  private async verifyVnpayReturn(
    rawQuery: Record<string, unknown>,
    correlationId: string,
    traceparent?: string,
  ): Promise<PaymentReturnVerificationDTO> {
    const orderCode = toSingleQueryValue(rawQuery.vnp_TxnRef).trim() || null;
    const responseCode = toSingleQueryValue(rawQuery.vnp_ResponseCode).trim() || null;
    const transactionStatus = toSingleQueryValue(rawQuery.vnp_TransactionStatus).trim();
    const transactionNo = toSingleQueryValue(rawQuery.vnp_TransactionNo).trim();
    const payDate = toSingleQueryValue(rawQuery.vnp_PayDate).trim();
    const rawAmount = Number(toSingleQueryValue(rawQuery.vnp_Amount));
    const parsedAmountVnd =
      Number.isFinite(rawAmount) && rawAmount > 0 ? Math.round(rawAmount / 100) : null;

    const sigValid = this.vnpayAdapter.verifySignature(rawQuery);
    if (!sigValid) {
      return {
        verified: false,
        paid: false,
        status: 'SIGNATURE_INVALID',
        orderCode,
        provider: PaymentProvider.VNPAY,
        amountVnd: parsedAmountVnd,
        message: 'Chữ ký xác thực VNPay (HMAC-SHA512) không hợp lệ. Vui lòng không tin cậy liên kết này.',
        responseCode: responseCode ?? '97',
        transactionId: null,
        orderStatus: null,
      };
    }

    const chargeTx = orderCode
      ? await this.findChargeTransaction({ orderCode })
      : null;

    if (!chargeTx) {
      return {
        verified: true,
        paid: false,
        status: 'NOT_FOUND',
        orderCode,
        provider: PaymentProvider.VNPAY,
        amountVnd: parsedAmountVnd,
        message: `Không tìm thấy giao dịch VNPay tương ứng với đơn hàng ${orderCode ?? ''}.`,
        responseCode: responseCode ?? '01',
        transactionId: null,
        orderStatus: null,
      };
    }

    const expectedAmountVnd = Number(chargeTx.amount_vnd);
    if (parsedAmountVnd !== null && parsedAmountVnd !== expectedAmountVnd) {
      return {
        verified: false,
        paid: false,
        status: 'AMOUNT_MISMATCH',
        orderCode: chargeTx.order_code,
        provider: PaymentProvider.VNPAY,
        amountVnd: parsedAmountVnd,
        message: 'Số tiền phản hồi từ VNPay không khớp với giá trị đơn hàng.',
        responseCode: '04',
        transactionId: chargeTx.id,
        orderStatus: null,
      };
    }

    const isPaid =
      responseCode === '00' &&
      (transactionStatus === '' || transactionStatus === '00');

    const providerEventId = transactionNo
      ? `vnpay:${transactionNo}`
      : `vnpay:${chargeTx.order_code}:${payDate || responseCode || 'return'}`;

    const settled = await this.settleVerifiedProviderCallback({
      provider: PaymentProvider.VNPAY,
      providerEventId,
      chargeTx,
      providerTxId: transactionNo || providerEventId,
      amountVnd: expectedAmountVnd,
      nextTxStatus: isPaid
        ? PaymentTransactionStatus.SUCCEEDED
        : PaymentTransactionStatus.FAILED,
      paidAt: new Date().toISOString(),
      signatureHeader: toSingleQueryValue(rawQuery.vnp_SecureHash) || null,
      rawPayloadObj: rawQuery,
      correlationId,
      traceparent,
    });

    const finalPaid =
      isPaid ||
      settled.status === PaymentTransactionStatus.SUCCEEDED ||
      settled.status === PaymentTransactionStatus.LATE_SUCCEEDED;

    return {
      verified: true,
      paid: finalPaid,
      status: finalPaid
        ? settled.status
        : responseCode === '24'
          ? 'CANCELLED'
          : 'FAILED',
      orderCode: chargeTx.order_code,
      provider: PaymentProvider.VNPAY,
      amountVnd: expectedAmountVnd,
      message: describeVnpayResponseCode(responseCode ?? ''),
      responseCode,
      transactionId: chargeTx.id,
      orderStatus: settled.orderStatus ?? null,
    };
  }

  private async verifyMomoReturn(
    rawQuery: Record<string, unknown>,
    correlationId: string,
    traceparent?: string,
  ): Promise<PaymentReturnVerificationDTO> {
    const orderCode = toSingleQueryValue(rawQuery.orderId).trim() || null;
    const resultCode = toSingleQueryValue(rawQuery.resultCode).trim();
    const transId = toSingleQueryValue(rawQuery.transId).trim();
    const requestId = toSingleQueryValue(rawQuery.requestId).trim();
    const momoMsg = toSingleQueryValue(rawQuery.message).trim();
    const rawAmount = Number(toSingleQueryValue(rawQuery.amount));
    const parsedAmountVnd =
      Number.isFinite(rawAmount) && rawAmount > 0 ? Math.round(rawAmount) : null;

    const sigValid = this.momoAdapter.verifyIpnSignature(rawQuery);
    if (!sigValid) {
      return {
        verified: false,
        paid: false,
        status: 'SIGNATURE_INVALID',
        orderCode,
        provider: PaymentProvider.MOMO,
        amountVnd: parsedAmountVnd,
        message: 'Chữ ký xác thực MoMo (HMAC-SHA256) không hợp lệ. Giao dịch không được xác nhận.',
        responseCode: resultCode || 'INVALID_SIGNATURE',
        transactionId: null,
        orderStatus: null,
      };
    }

    const chargeTx = orderCode
      ? await this.findChargeTransaction({ orderCode })
      : null;

    if (!chargeTx) {
      return {
        verified: true,
        paid: false,
        status: 'NOT_FOUND',
        orderCode,
        provider: PaymentProvider.MOMO,
        amountVnd: parsedAmountVnd,
        message: `Không tìm thấy giao dịch MoMo cho đơn hàng ${orderCode ?? ''}.`,
        responseCode: resultCode || '404',
        transactionId: null,
        orderStatus: null,
      };
    }

    const expectedAmountVnd = Number(chargeTx.amount_vnd);
    if (parsedAmountVnd !== null && parsedAmountVnd !== expectedAmountVnd) {
      return {
        verified: false,
        paid: false,
        status: 'AMOUNT_MISMATCH',
        orderCode: chargeTx.order_code,
        provider: PaymentProvider.MOMO,
        amountVnd: parsedAmountVnd,
        message: 'Số tiền phản hồi từ MoMo không khớp với giá trị đơn hàng.',
        responseCode: 'AMOUNT_MISMATCH',
        transactionId: chargeTx.id,
        orderStatus: null,
      };
    }

    const isPaid = resultCode === '0';
    const providerEventId = transId
      ? `momo:${transId}`
      : `momo:${requestId || chargeTx.order_code}`;

    const settled = await this.settleVerifiedProviderCallback({
      provider: PaymentProvider.MOMO,
      providerEventId,
      chargeTx,
      providerTxId: transId || providerEventId,
      amountVnd: expectedAmountVnd,
      nextTxStatus: isPaid
        ? PaymentTransactionStatus.SUCCEEDED
        : PaymentTransactionStatus.FAILED,
      paidAt: new Date().toISOString(),
      signatureHeader: toSingleQueryValue(rawQuery.signature) || null,
      rawPayloadObj: {
        ...rawQuery,
        momoTransId: transId || undefined,
      },
      correlationId,
      traceparent,
    });

    const finalPaid =
      isPaid ||
      settled.status === PaymentTransactionStatus.SUCCEEDED ||
      settled.status === PaymentTransactionStatus.LATE_SUCCEEDED;

    return {
      verified: true,
      paid: finalPaid,
      status: finalPaid
        ? settled.status
        : resultCode === '1006'
          ? 'CANCELLED'
          : 'FAILED',
      orderCode: chargeTx.order_code,
      provider: PaymentProvider.MOMO,
      amountVnd: expectedAmountVnd,
      message: describeMomoResultCode(resultCode, momoMsg),
      responseCode: resultCode || null,
      transactionId: chargeTx.id,
      orderStatus: settled.orderStatus ?? null,
    };
  }

  private async verifyPayOsReturn(
    rawQuery: Record<string, unknown>,
    correlationId: string,
    traceparent?: string,
  ): Promise<PaymentReturnVerificationDTO> {
    const orderCodeParam = toSingleQueryValue(rawQuery.orderCode).trim();
    const linkIdParam = toSingleQueryValue(rawQuery.id).trim();
    const statusParam = toSingleQueryValue(rawQuery.status).trim().toUpperCase();
    const cancelParam = toSingleQueryValue(rawQuery.cancel).trim().toLowerCase();
    const codeParam = toSingleQueryValue(rawQuery.code).trim() || null;

    const chargeTx = await this.findChargeTransaction({
      orderCode: orderCodeParam || null,
      compactOrderCode: orderCodeParam || null,
      payosOrderCode: orderCodeParam || null,
      providerTxId: linkIdParam || null,
    });

    if (!chargeTx) {
      return {
        verified: false,
        paid: false,
        status: 'NOT_FOUND',
        orderCode: orderCodeParam || null,
        provider: PaymentProvider.VIETQR,
        amountVnd: null,
        message: 'Không tìm thấy giao dịch VietQR / PayOS tương ứng.',
        responseCode: codeParam ?? '404',
        transactionId: null,
        orderStatus: null,
      };
    }

    const amountVnd = Number(chargeTx.amount_vnd);

    if (
      chargeTx.status === PaymentTransactionStatus.SUCCEEDED ||
      chargeTx.status === PaymentTransactionStatus.LATE_SUCCEEDED
    ) {
      return {
        verified: true,
        paid: true,
        status: chargeTx.status,
        orderCode: chargeTx.order_code,
        provider: PaymentProvider.VIETQR,
        amountVnd,
        message: 'Thanh toán VietQR / PayOS đã được đối soát thành công.',
        responseCode: codeParam ?? '00',
        transactionId: chargeTx.id,
        orderStatus: null,
      };
    }

    // If PayOS live API is configured, verify server-to-server instead of trusting query params
    if (this.payosAdapter.isLiveConfigured && chargeTx.status === PaymentTransactionStatus.PENDING) {
      const rawMeta = parseJsonRecord(chargeTx.raw_payload_jsonb);
      const lookupId =
        chargeTx.provider_tx_id ||
        linkIdParam ||
        (rawMeta?.payosOrderCode ? String(rawMeta.payosOrderCode) : '');
      if (lookupId) {
        const liveStatus = await this.payosAdapter.fetchLivePaymentStatus(lookupId);
        if (liveStatus.ok && liveStatus.status === 'PAID' && liveStatus.amountPaid >= amountVnd) {
          const settled = await this.settleVerifiedProviderCallback({
            provider: PaymentProvider.VIETQR,
            providerEventId: `payos:${lookupId}`,
            chargeTx,
            providerTxId: lookupId,
            amountVnd,
            nextTxStatus: PaymentTransactionStatus.SUCCEEDED,
            paidAt: new Date().toISOString(),
            signatureHeader: null,
            rawPayloadObj: liveStatus.rawResponse ?? rawQuery,
            correlationId,
            traceparent,
          });
          return {
            verified: true,
            paid: true,
            status: settled.status,
            orderCode: chargeTx.order_code,
            provider: PaymentProvider.VIETQR,
            amountVnd,
            message: 'Thanh toán PayOS đã được xác thực trực tiếp từ máy chủ PayOS.',
            responseCode: '00',
            transactionId: chargeTx.id,
            orderStatus: settled.orderStatus ?? null,
          };
        }
      }
    }

    // If SePay User API is configured and still PENDING, sync on-demand before returning
    if (
      this.sepayAdapter.apiTokenConfigured &&
      chargeTx.status === PaymentTransactionStatus.PENDING
    ) {
      await this.syncPendingSePayTransactions(correlationId, traceparent);
      const updatedTx = await this.findChargeTransaction({
        orderCode: chargeTx.order_code,
      });
      if (
        updatedTx &&
        (updatedTx.status === PaymentTransactionStatus.SUCCEEDED ||
          updatedTx.status === PaymentTransactionStatus.LATE_SUCCEEDED)
      ) {
        return {
          verified: true,
          paid: true,
          status: updatedTx.status,
          orderCode: updatedTx.order_code,
          provider: PaymentProvider.VIETQR,
          amountVnd,
          message: 'Thanh toán VietQR · SePay đã được đối soát tự động thành công.',
          responseCode: '00',
          transactionId: updatedTx.id,
          orderStatus: null,
        };
      }
    }

    if (cancelParam === 'true' || statusParam === 'CANCELLED') {
      return {
        verified: true,
        paid: false,
        status: 'CANCELLED',
        orderCode: chargeTx.order_code,
        provider: PaymentProvider.VIETQR,
        amountVnd,
        message: 'Bạn đã hủy thao tác thanh toán VietQR / PayOS.',
        responseCode: codeParam ?? 'CANCELLED',
        transactionId: chargeTx.id,
        orderStatus: null,
      };
    }

    return {
      verified: true,
      paid: false,
      status: chargeTx.status,
      orderCode: chargeTx.order_code,
      provider: PaymentProvider.VIETQR,
      amountVnd,
      message:
        'Giao dịch đang chờ đối soát tự động từ ngân hàng. Vui lòng đợi vài giây hoặc kiểm tra lại.',
      responseCode: codeParam ?? 'PENDING',
      transactionId: chargeTx.id,
      orderStatus: null,
    };
  }

  async devSimulateWebhook(
    rawBody: unknown,
    correlationId: string,
    traceparent?: string,
  ): Promise<DevSimulateWebhookResult> {
    if (this.config.nodeEnv === 'production') {
      throw new PaymentApiException(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        'Endpoint mô phỏng webhook bị vô hiệu hóa ở môi trường production. / Dev webhook simulator is disabled in production.',
      );
    }

    const parsed = FlexibleDevSimulateSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu mô phỏng webhook thanh toán không hợp lệ. / Invalid dev-simulate-webhook payload.',
        { issues: parsed.error.issues },
      );
    }

    const input = parsed.data;
    if (!input.orderCode && !input.orderId) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Cần cung cấp orderCode hoặc orderId để mô phỏng thanh toán. / Either orderCode or orderId is required.',
      );
    }

    const chargeTx = await this.findChargeTransaction({
      orderCode: input.orderCode,
      orderId: input.orderId,
    });
    if (!chargeTx) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy phiên thanh toán cho đơn "${input.orderCode ?? input.orderId}". / Payment transaction not found.`,
      );
    }

    const resolvedProvider =
      normalizeWebhookProviderParam(input.provider ?? chargeTx.provider) ?? PaymentProvider.VIETQR;
    const providerEventId =
      input.providerEventId?.trim() ||
      input.eventId?.trim() ||
      `sim-${chargeTx.order_code}-${randomUUID().slice(0, 8)}`;

    const canonicalPayload = {
      eventId: providerEventId,
      providerEventId,
      provider: resolvedProvider,
      orderId: chargeTx.order_id,
      orderCode: chargeTx.order_code,
      providerTransactionId: `TX-${providerEventId}`,
      amountVnd: input.amountVnd ?? Number(chargeTx.amount_vnd),
      status: 'SUCCEEDED' as const,
      paidAt: new Date().toISOString(),
    };

    const rawJson = JSON.stringify(canonicalPayload);
    const secret = this.config.webhookSecrets[resolvedProvider];
    const signature = computeHmacSha256Hex(rawJson, secret);

    const result = await this.processPaymentWebhook(
      resolvedProvider,
      rawJson,
      signature,
      canonicalPayload,
      correlationId,
      traceparent,
    );

    return {
      ...result,
      simulated: true,
      signatureHeader: signature,
    };
  }

  private async executeProviderRefund(
    originalCharge: PaymentTransactionRow,
    amountVnd: number,
    isFullRefund: boolean,
    reason: string,
    clientIp?: string | null,
  ): Promise<ProviderRefundResult> {
    const rawMeta = parseJsonRecord(originalCharge.raw_payload_jsonb);

    if (originalCharge.provider === PaymentProvider.VNPAY) {
      const txDate =
        typeof rawMeta?.vnp_PayDate === 'string' && rawMeta.vnp_PayDate.trim()
          ? rawMeta.vnp_PayDate.trim()
          : typeof rawMeta?.vnpCreateDate === 'string' && rawMeta.vnpCreateDate.trim()
            ? rawMeta.vnpCreateDate.trim()
            : null;
      return this.vnpayAdapter.refundTransaction({
        orderCode: originalCharge.order_code,
        amountVnd,
        isFullRefund,
        transactionDate: txDate,
        providerTransactionNo: originalCharge.provider_tx_id,
        reason,
        clientIp,
      });
    }

    if (originalCharge.provider === PaymentProvider.MOMO) {
      const transId =
        (typeof rawMeta?.momoTransId === 'string' && rawMeta.momoTransId.trim()) ||
        originalCharge.provider_tx_id ||
        '0';
      return this.momoAdapter.refundTransaction({
        orderCode: originalCharge.order_code,
        amountVnd,
        transId,
        reason,
      });
    }

    if (originalCharge.provider === PaymentProvider.VIETQR) {
      if (rawMeta?.vietqrProvider === 'SEPAY') {
        return this.sepayAdapter.refundTransaction({
          orderCode: originalCharge.order_code,
          amountVnd,
          reason,
          chargeStatus: originalCharge.status,
          providerTxId: originalCharge.provider_tx_id,
        });
      }
      return this.payosAdapter.refundTransaction({
        orderCode: originalCharge.order_code,
        amountVnd,
        reason,
        chargeStatus: originalCharge.status,
        paymentLinkId: originalCharge.provider_tx_id,
      });
    }

    return {
      ok: true,
      mode: 'SANDBOX_LOCAL',
      providerRefundId: `COD-REF-${randomUUID().slice(0, 8).toUpperCase()}`,
      providerCode: '00',
      message: 'Hoàn tiền COD nội bộ đã được ghi nhận.',
      rawResponse: { provider: 'COD', orderCode: originalCharge.order_code, amountVnd },
    };
  }

  async createRefund(
    rawBody: unknown,
    idempotencyHeader: string | null,
    clientIp?: string | null,
  ): Promise<RichRefundResponseDTO> {
    const parsed = FlexibleRefundRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu yêu cầu hoàn tiền không hợp lệ. / Invalid refund request payload.',
        { issues: parsed.error.issues },
      );
    }

    const input = parsed.data;
    if (input.orderId && !UUID_REGEX.test(input.orderId)) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'orderId phải là UUID hợp lệ. / orderId must be a valid UUID.',
      );
    }
    if (input.transactionId && !UUID_REGEX.test(input.transactionId)) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'transactionId phải là UUID hợp lệ. / transactionId must be a valid UUID.',
      );
    }

    let chargeRes: { rows: PaymentTransactionRow[] };
    if (input.transactionId) {
      chargeRes = await this.db.query<PaymentTransactionRow>(
        `
        SELECT * FROM payment_transactions
        WHERE id = $1::uuid AND tx_type = 'CHARGE'
        LIMIT 1
        `,
        [input.transactionId],
      );
    } else if (input.orderId && input.orderCode) {
      chargeRes = await this.db.query<PaymentTransactionRow>(
        `
        SELECT * FROM payment_transactions
        WHERE (order_id = $1::uuid OR order_code = $2) AND tx_type = 'CHARGE'
        ORDER BY created_at DESC
        LIMIT 1
        `,
        [input.orderId, input.orderCode],
      );
    } else if (input.orderId) {
      chargeRes = await this.db.query<PaymentTransactionRow>(
        `
        SELECT * FROM payment_transactions
        WHERE order_id = $1::uuid AND tx_type = 'CHARGE'
        ORDER BY created_at DESC
        LIMIT 1
        `,
        [input.orderId],
      );
    } else {
      chargeRes = await this.db.query<PaymentTransactionRow>(
        `
        SELECT * FROM payment_transactions
        WHERE order_code = $1 AND tx_type = 'CHARGE'
        ORDER BY created_at DESC
        LIMIT 1
        `,
        [input.orderCode!],
      );
    }

    const originalCharge = chargeRes.rows[0];
    if (!originalCharge) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy giao dịch gốc cho đơn "${input.orderCode ?? input.orderId ?? input.transactionId}". / Original charge transaction not found.`,
      );
    }

    const hasExplicitIdempotency = Boolean(input.idempotencyKey?.trim() || idempotencyHeader?.trim());
    const idempotencyKey =
      input.idempotencyKey?.trim() ||
      idempotencyHeader?.trim() ||
      `refund:${originalCharge.order_id}:${input.rmaId ?? 'order'}:${input.amountVnd}:${Date.now()}:${randomUUID().slice(0, 8)}`.slice(
        0,
        128,
      );

    // PHASE-1 TX: Lock the original CHARGE row FOR UPDATE, verify idempotency and remaining
    // balance (counting both PENDING and SUCCEEDED refunds), and persist a PENDING refund row
    // BEFORE invoking any external payment gateway (prevents concurrent double-refund / over-refund).
    const phase1 = await this.db.transaction(async (txDb) => {
      const lockedChargeRes = await txDb.query<PaymentTransactionRow>(
        `
        SELECT * FROM payment_transactions
        WHERE id = $1
        FOR UPDATE
        `,
        [originalCharge.id],
      );
      const lockedCharge = lockedChargeRes.rows[0];
      if (!lockedCharge) {
        throw new PaymentApiException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy giao dịch gốc cho đơn "${input.orderCode ?? input.orderId ?? input.transactionId}". / Original charge transaction not found.`,
        );
      }

      const originalAmountVnd = Number(lockedCharge.amount_vnd);

      if (hasExplicitIdempotency) {
        const existingRefundRes = await txDb.query<PaymentTransactionRow>(
          `
          SELECT * FROM payment_transactions
          WHERE idempotency_key = $1 AND tx_type = 'REFUND'
          LIMIT 1
          `,
          [idempotencyKey],
        );
        const existingRefund = existingRefundRes.rows[0];
        if (existingRefund) {
          if (existingRefund.status === PaymentTransactionStatus.SUCCEEDED) {
            const refundedSumRes = await txDb.query<{ refunded_total: string | number | bigint }>(
              `
              SELECT COALESCE(SUM(amount_vnd), 0) AS refunded_total
              FROM payment_transactions
              WHERE order_id = $1 AND tx_type = 'REFUND' AND status = 'SUCCEEDED'
              `,
              [lockedCharge.order_id],
            );
            const totalRefundedNow = Number(refundedSumRes.rows[0]?.refunded_total ?? 0);
            const netNow = Math.max(0, originalAmountVnd - totalRefundedNow);
            const rawMeta = parseJsonRecord(existingRefund.raw_payload_jsonb);
            return {
              replay: true as const,
              dto: {
                refundId: existingRefund.id,
                refundTxId: existingRefund.id,
                orderId: existingRefund.order_id,
                orderCode: existingRefund.order_code,
                rmaId: typeof rawMeta?.rmaId === 'string' ? rawMeta.rmaId : (input.rmaId ?? null),
                amountVnd: Number(existingRefund.amount_vnd),
                status: 'COMPLETED' as const,
                provider: existingRefund.provider,
                providerMode: (rawMeta?.providerMode === 'LIVE' ? 'LIVE' : 'SANDBOX_LOCAL') as PaymentProviderMode,
                providerRefundId: existingRefund.provider_tx_id,
                idempotentReplay: true,
                refundedAt: toIso(existingRefund.paid_at ?? existingRefund.created_at),
                refundedAmountVnd: totalRefundedNow,
                netRefundableVnd: netNow,
                before: {
                  status: lockedCharge.status,
                  refundedAmountVnd: totalRefundedNow,
                  netRefundableVnd: netNow,
                },
                after: {
                  status: lockedCharge.status,
                  refundedAmountVnd: totalRefundedNow,
                  netRefundableVnd: netNow,
                },
              },
            };
          }

          if (existingRefund.status === PaymentTransactionStatus.PENDING) {
            throw new PaymentApiException(
              HttpStatus.CONFLICT,
              ErrorCode.CONFLICT,
              'Yêu cầu hoàn tiền với cùng khóa idempotency đang được xử lý. / Refund with this idempotency key is already in progress.',
              {
                refundId: existingRefund.id,
                idempotencyKey,
              },
            );
          }
        }
      }

      const reservedOrRefundedRes = await txDb.query<{ refunded_total: string | number | bigint }>(
        `
        SELECT COALESCE(SUM(amount_vnd), 0) AS refunded_total
        FROM payment_transactions
        WHERE order_id = $1 AND tx_type = 'REFUND' AND status IN ('PENDING', 'SUCCEEDED')
        `,
        [lockedCharge.order_id],
      );
      const alreadyRefundedVnd = Number(reservedOrRefundedRes.rows[0]?.refunded_total ?? 0);
      const netRefundableBefore = Math.max(0, originalAmountVnd - alreadyRefundedVnd);

      if (input.amountVnd <= 0 || alreadyRefundedVnd + input.amountVnd > originalAmountVnd) {
        throw new PaymentApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.REFUND_EXCEEDS_BALANCE,
          `Số tiền hoàn (${input.amountVnd.toLocaleString('vi-VN')}₫) vượt quá số dư có thể hoàn (${netRefundableBefore.toLocaleString('vi-VN')}₫). / Refund exceeds net refundable balance.`,
          {
            originalAmountVnd,
            alreadyRefundedVnd,
            netRefundableVnd: netRefundableBefore,
            requestedRefundVnd: input.amountVnd,
          },
        );
      }

      const refundId = randomUUID();
      const isFullRefundHint = alreadyRefundedVnd + input.amountVnd >= originalAmountVnd;
      const pendingIns = await txDb.query<PaymentTransactionRow>(
        `
        INSERT INTO payment_transactions (
          id, order_id, order_code, provider, tx_type, amount_vnd,
          status, provider_tx_id, idempotency_key, signature_verified,
          raw_payload_jsonb, paid_at
        )
        VALUES ($1, $2, $3, $4, 'REFUND', $5, 'PENDING', NULL, $6, FALSE, $7::jsonb, NULL)
        ON CONFLICT (idempotency_key) DO NOTHING
        RETURNING *
        `,
        [
          refundId,
          lockedCharge.order_id,
          lockedCharge.order_code,
          lockedCharge.provider,
          input.amountVnd,
          idempotencyKey,
          JSON.stringify({
            reason: input.reason,
            rmaId: input.rmaId ?? null,
            originalChargeId: lockedCharge.id,
            fullRefund: isFullRefundHint,
            phase: 'PHASE_1_PENDING',
          }),
        ],
      );

      if (pendingIns.rows.length === 0) {
        throw new PaymentApiException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          'Yêu cầu hoàn tiền với cùng khóa idempotency đã tồn tại. / Duplicate refund idempotency key.',
          { idempotencyKey },
        );
      }

      return {
        replay: false as const,
        lockedCharge,
        originalAmountVnd,
        alreadyRefundedVnd,
        netRefundableBefore,
        refundId,
        isFullRefundHint,
      };
    });

    if (phase1.replay) {
      return phase1.dto;
    }

    const {
      lockedCharge,
      originalAmountVnd,
      alreadyRefundedVnd,
      netRefundableBefore,
      refundId,
      isFullRefundHint,
    } = phase1;
    const refundedAt = new Date().toISOString();

    // Invoke real provider adapter OUTSIDE DB lock while the PENDING row holds the balance reservation
    let providerRefund: ProviderRefundResult;
    try {
      providerRefund = await this.executeProviderRefund(
        lockedCharge,
        input.amountVnd,
        isFullRefundHint,
        input.reason,
        clientIp,
      );
    } catch (gatewayErr: unknown) {
      providerRefund = {
        ok: false,
        mode: 'LIVE',
        providerRefundId: null,
        providerCode: 'GATEWAY_EXCEPTION',
        message: gatewayErr instanceof Error ? gatewayErr.message : String(gatewayErr),
        rawResponse: null,
      };
    }

    // PHASE-2 TX: Lock CHARGE and REFUND rows FOR UPDATE (in consistent CHARGE -> REFUND order),
    // finalize PENDING -> SUCCEEDED (or FAILED on gateway error), recompute exact SUCCEEDED sum,
    // mark CHARGE -> REFUNDED if fully refunded, and write transactional outbox event in the SAME TX.
    if (!providerRefund.ok) {
      const failedIdemKey = `failed:${refundId.slice(0, 8)}:${idempotencyKey}`.slice(0, 128);
      await this.db.transaction(async (txDb) => {
        await txDb.query(
          `SELECT id FROM payment_transactions WHERE id = $1 FOR UPDATE`,
          [lockedCharge.id],
        );
        await txDb.query(
          `SELECT id FROM payment_transactions WHERE id = $1 FOR UPDATE`,
          [refundId],
        );
        await txDb.query(
          `
          UPDATE payment_transactions
          SET
            status = 'FAILED',
            idempotency_key = $2,
            signature_verified = FALSE,
            raw_payload_jsonb = $3::jsonb,
            paid_at = NULL
          WHERE id = $1 AND status = 'PENDING'
          `,
          [
            refundId,
            failedIdemKey,
            JSON.stringify({
              reason: input.reason,
              rmaId: input.rmaId ?? null,
              originalChargeId: lockedCharge.id,
              fullRefund: isFullRefundHint,
              providerMode: providerRefund.mode,
              providerCode: providerRefund.providerCode,
              providerMessage: providerRefund.message,
              rawProviderResponse: providerRefund.rawResponse ?? null,
            }),
          ],
        );
      });

      throw new PaymentApiException(
        HttpStatus.BAD_GATEWAY,
        ErrorCode.DEPENDENCY_UNAVAILABLE,
        `Cổng thanh toán ${lockedCharge.provider} từ chối hoàn tiền (${providerRefund.providerCode}): ${providerRefund.message}`,
        {
          refundId,
          provider: lockedCharge.provider,
          providerCode: providerRefund.providerCode,
          providerMessage: providerRefund.message,
        },
      );
    }

    const providerRefundTxId =
      providerRefund.providerRefundId ?? `REF-${refundId.slice(0, 8).toUpperCase()}`;

    const phase2 = await this.db.transaction(async (txDb) => {
      const chargeLockRes = await txDb.query<PaymentTransactionRow>(
        `SELECT * FROM payment_transactions WHERE id = $1 FOR UPDATE`,
        [lockedCharge.id],
      );
      const lockedChargeNow = chargeLockRes.rows[0] ?? lockedCharge;

      await txDb.query(
        `SELECT id FROM payment_transactions WHERE id = $1 FOR UPDATE`,
        [refundId],
      );

      await txDb.query(
        `
        UPDATE payment_transactions
        SET
          status = 'SUCCEEDED',
          provider_tx_id = $2,
          signature_verified = TRUE,
          raw_payload_jsonb = $3::jsonb,
          paid_at = $4
        WHERE id = $1 AND status = 'PENDING'
        `,
        [
          refundId,
          providerRefundTxId,
          JSON.stringify({
            reason: input.reason,
            rmaId: input.rmaId ?? null,
            originalChargeId: lockedChargeNow.id,
            fullRefund: isFullRefundHint,
            providerMode: providerRefund.mode,
            providerCode: providerRefund.providerCode,
            providerMessage: providerRefund.message,
            rawProviderResponse: providerRefund.rawResponse ?? null,
          }),
          refundedAt,
        ],
      );

      const succeededSumRes = await txDb.query<{ refunded_total: string | number | bigint }>(
        `
        SELECT COALESCE(SUM(amount_vnd), 0) AS refunded_total
        FROM payment_transactions
        WHERE order_id = $1 AND tx_type = 'REFUND' AND status = 'SUCCEEDED'
        `,
        [lockedChargeNow.order_id],
      );
      const totalRefundedAfter = Number(succeededSumRes.rows[0]?.refunded_total ?? 0);
      const netRefundableAfter = Math.max(0, originalAmountVnd - totalRefundedAfter);
      const isFullRefundActual = totalRefundedAfter >= originalAmountVnd;
      const nextChargeStatus = isFullRefundActual
        ? PaymentTransactionStatus.REFUNDED
        : lockedChargeNow.status;

      if (isFullRefundActual) {
        await txDb.query(
          `
          UPDATE payment_transactions
          SET status = 'REFUNDED'
          WHERE id = $1
          `,
          [lockedChargeNow.id],
        );
      }

      await insertOutboxEvent(txDb, {
        eventId: `payment.refunded:${refundId}`,
        eventType: 'payment.refunded',
        routingKey: 'payment.refunded',
        aggregateType: 'payment',
        aggregateId: lockedChargeNow.order_id,
        correlationId: `refund:${refundId}`,
        payload: {
          refundId,
          originalChargeId: lockedChargeNow.id,
          orderId: lockedChargeNow.order_id,
          orderCode: lockedChargeNow.order_code,
          rmaId: input.rmaId ?? null,
          provider: lockedChargeNow.provider,
          providerRefundId: providerRefundTxId,
          amountVnd: input.amountVnd,
          totalRefundedVnd: totalRefundedAfter,
          netRefundableVnd: netRefundableAfter,
          fullRefund: isFullRefundActual,
          reason: input.reason,
          refundedAt,
        },
      });

      return {
        beforeChargeStatus: lockedChargeNow.status,
        nextChargeStatus,
        totalRefundedAfter,
        netRefundableAfter,
      };
    });

    if (this.receiptsService) {
      await this.receiptsService
        .issueReceipt(
          {
            orderId: lockedCharge.order_id,
            orderCode: lockedCharge.order_code,
            paymentTxId: refundId,
            rmaId: input.rmaId && UUID_REGEX.test(input.rmaId) ? input.rmaId : null,
            receiptType: ReceiptType.REFUND_VOUCHER,
            amountVnd: input.amountVnd,
            paymentMethod: lockedCharge.provider,
            paidAt: refundedAt,
            providerTxId: providerRefundTxId,
            reason: input.reason,
          },
          `refund:${refundId}`,
        )
        .catch((err: unknown) => {
          this.logger.warn(
            {
              refundId,
              orderCode: lockedCharge.order_code,
              err: err instanceof Error ? err.message : String(err),
            },
            'Non-fatal error issuing REFUND_VOUCHER receipt on createRefund',
          );
        });
    }

    return {
      refundId,
      refundTxId: refundId,
      orderId: lockedCharge.order_id,
      orderCode: lockedCharge.order_code,
      rmaId: input.rmaId ?? null,
      amountVnd: input.amountVnd,
      status: 'COMPLETED',
      provider: lockedCharge.provider,
      providerMode: providerRefund.mode,
      providerRefundId: providerRefundTxId,
      idempotentReplay: false,
      refundedAt,
      refundedAmountVnd: phase2.totalRefundedAfter,
      netRefundableVnd: phase2.netRefundableAfter,
      before: {
        status: phase2.beforeChargeStatus,
        refundedAmountVnd: alreadyRefundedVnd,
        netRefundableVnd: netRefundableBefore,
      },
      after: {
        status: phase2.nextChargeStatus,
        refundedAmountVnd: phase2.totalRefundedAfter,
        netRefundableVnd: phase2.netRefundableAfter,
      },
    };
  }

  async listAdminTransactions(
    rawQuery: Record<string, unknown>,
  ): Promise<AdminPaymentTransactionsListResult> {
    const parsed = AdminPaymentTransactionsQuerySchema.safeParse(rawQuery);
    const query = parsed.success ? parsed.data : {};

    const clauses: string[] = [`tx_type = 'CHARGE'`];
    const params: unknown[] = [];

    const rawMethodFilter = (query.method ?? query.provider)?.trim().toUpperCase();
    const methodFilter = rawMethodFilter === 'SEPAY' ? PaymentProvider.VIETQR : rawMethodFilter;
    if (methodFilter && methodFilter !== 'ALL') {
      params.push(methodFilter);
      clauses.push(`provider = $${params.length}`);
    }

    const statusFilter = query.status?.trim().toUpperCase();
    if (statusFilter && statusFilter !== 'ALL') {
      params.push(statusFilter);
      clauses.push(`status = $${params.length}`);
    }

    if (query.orderCode && query.orderCode.trim().length > 0) {
      params.push(`%${query.orderCode.trim()}%`);
      clauses.push(`order_code ILIKE $${params.length}`);
    }

    if (query.q && query.q.trim().length > 0) {
      params.push(`%${query.q.trim()}%`);
      clauses.push(
        `(order_code ILIKE $${params.length} OR COALESCE(provider_tx_id, '') ILIKE $${params.length} OR idempotency_key ILIKE $${params.length})`,
      );
    }

    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(200, Math.max(1, query.limit ?? 20));
    const offset = (page - 1) * limit;
    const whereSql = `WHERE ${clauses.join(' AND ')}`;

    const [countRes, chargesRes, summaryRes] = await Promise.all([
      this.db.query<{ total: string | number }>(
        `SELECT COUNT(*)::int AS total FROM payment_transactions ${whereSql}`,
        params,
      ),
      this.db.query<PaymentTransactionRow>(
        `
        SELECT *
        FROM payment_transactions
        ${whereSql}
        ORDER BY created_at DESC
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}
        `,
        [...params, limit, offset],
      ),
      this.db.query<{
        total_count: string | number;
        total_charged_vnd: string | number | bigint;
        total_refunded_vnd: string | number | bigint;
      }>(
        `
        SELECT
          COUNT(*) FILTER (WHERE tx_type = 'CHARGE')::int AS total_count,
          COALESCE(SUM(amount_vnd) FILTER (WHERE tx_type = 'CHARGE' AND status IN ('SUCCEEDED', 'LATE_SUCCEEDED', 'REFUNDED')), 0) AS total_charged_vnd,
          COALESCE(SUM(amount_vnd) FILTER (WHERE tx_type = 'REFUND' AND status = 'SUCCEEDED'), 0) AS total_refunded_vnd
        FROM payment_transactions
        `,
      ),
    ]);

    const orderIds = Array.from(new Set(chargesRes.rows.map((r) => r.order_id)));
    const refundsByOrderId = new Map<string, PaymentRefundRecordDTO[]>();

    if (orderIds.length > 0) {
      const refundsRes = await this.db.query<PaymentTransactionRow>(
        `
        SELECT *
        FROM payment_transactions
        WHERE order_id = ANY($1::uuid[]) AND tx_type = 'REFUND'
        ORDER BY created_at DESC
        `,
        [orderIds],
      );

      for (const refundRow of refundsRes.rows) {
        const meta = parseJsonRecord(refundRow.raw_payload_jsonb);
        const record: PaymentRefundRecordDTO = {
          id: refundRow.id,
          refundId: refundRow.id,
          orderId: refundRow.order_id,
          orderCode: refundRow.order_code,
          rmaId: typeof meta?.rmaId === 'string' ? meta.rmaId : null,
          amountVnd: Number(refundRow.amount_vnd),
          status: refundRow.status,
          provider: refundRow.provider,
          providerTxId: refundRow.provider_tx_id ?? null,
          reason: typeof meta?.reason === 'string' ? meta.reason : null,
          refundedAt: refundRow.paid_at ? toIso(refundRow.paid_at) : null,
          createdAt: toIso(refundRow.created_at),
        };
        const list = refundsByOrderId.get(refundRow.order_id) ?? [];
        list.push(record);
        refundsByOrderId.set(refundRow.order_id, list);
      }
    }

    const items: PaymentTransactionAdminDTO[] = chargesRes.rows.map((row) => {
      const amountVnd = Number(row.amount_vnd);
      const refunds = refundsByOrderId.get(row.order_id) ?? [];
      const refundedAmountVnd = refunds
        .filter((r) => r.status === PaymentTransactionStatus.SUCCEEDED)
        .reduce((sum, r) => sum + r.amountVnd, 0);
      const netRefundableVnd = Math.max(0, amountVnd - refundedAmountVnd);

      return {
        id: row.id,
        orderId: row.order_id,
        orderCode: row.order_code,
        provider: row.provider,
        method: row.provider,
        txType: row.tx_type,
        amountVnd,
        refundedAmountVnd,
        netRefundableVnd,
        status: row.status,
        providerTxId: row.provider_tx_id ?? null,
        idempotencyKey: row.idempotency_key,
        qrPayload: row.qr_payload ?? null,
        paymentUrl: row.payment_url ?? null,
        signatureVerified: Boolean(row.signature_verified),
        expiresAt: row.expires_at ? toIso(row.expires_at) : null,
        paidAt: row.paid_at ? toIso(row.paid_at) : null,
        createdAt: toIso(row.created_at),
        refunds,
      };
    });

    const total = Number(countRes.rows[0]?.total ?? 0);
    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);
    const sumRow = summaryRes.rows[0];
    const totalChargedVnd = Number(sumRow?.total_charged_vnd ?? 0);
    const totalRefundedVnd = Number(sumRow?.total_refunded_vnd ?? 0);

    return {
      items,
      pagination: {
        page,
        limit,
        total,
        totalPages,
      },
      summary: {
        totalCount: Number(sumRow?.total_count ?? 0),
        totalChargedVnd,
        totalRefundedVnd,
        totalNetVnd: Math.max(0, totalChargedVnd - totalRefundedVnd),
      },
    };
  }

  async listWebhookLogs(
    rawQuery: Record<string, unknown>,
  ): Promise<AdminPaymentWebhooksListResult> {
    const parsed = AdminPaymentWebhooksQuerySchema.safeParse(rawQuery);
    const query = parsed.success ? parsed.data : {};

    const clauses: string[] = [];
    const params: unknown[] = [];

    if (
      query.provider &&
      query.provider.trim().length > 0 &&
      query.provider.trim().toUpperCase() !== 'ALL'
    ) {
      const normalizedProvider =
        query.provider.trim().toUpperCase() === 'SEPAY'
          ? PaymentProvider.VIETQR
          : query.provider.trim().toUpperCase();
      params.push(normalizedProvider);
      clauses.push(`w.provider = $${params.length}`);
    }

    if (query.orderCode && query.orderCode.trim().length > 0) {
      params.push(`%${query.orderCode.trim()}%`);
      clauses.push(`COALESCE(w.order_code, '') ILIKE $${params.length}`);
    }

    if (query.signatureValid !== undefined && query.signatureValid !== '') {
      const normalized =
        typeof query.signatureValid === 'boolean'
          ? query.signatureValid
          : String(query.signatureValid).trim().toLowerCase() === 'true'
            ? true
            : String(query.signatureValid).trim().toLowerCase() === 'false'
              ? false
              : undefined;
      if (normalized !== undefined) {
        params.push(normalized);
        clauses.push(`COALESCE(w.signature_valid, TRUE) = $${params.length}`);
      }
    }

    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(200, Math.max(1, query.limit ?? 20));
    const offset = (page - 1) * limit;
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';

    const [countRes, rowsRes] = await Promise.all([
      this.db.query<{ total: string | number }>(
        `SELECT COUNT(*)::int AS total FROM processed_webhooks w ${whereSql}`,
        params,
      ),
      this.db.query<ProcessedWebhookRow>(
        `
        SELECT
          w.provider,
          w.provider_event_id,
          w.order_code,
          w.signature_valid,
          w.signature_header,
          w.status,
          w.payload_summary,
          w.raw_payload_jsonb,
          w.received_at,
          tx.status AS tx_status,
          tx.raw_payload_jsonb AS tx_raw_payload_jsonb
        FROM processed_webhooks w
        LEFT JOIN LATERAL (
          SELECT status, raw_payload_jsonb
          FROM payment_transactions pt
          WHERE pt.order_code = w.order_code AND pt.tx_type = 'CHARGE'
          ORDER BY pt.created_at DESC
          LIMIT 1
        ) tx ON TRUE
        ${whereSql}
        ORDER BY w.received_at DESC
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}
        `,
        [...params, limit, offset],
      ),
    ]);

    const items: PaymentWebhookLogDTO[] = rowsRes.rows.map((row) => {
      const rawPayload =
        parseJsonRecord(row.raw_payload_jsonb) ?? parseJsonRecord(row.tx_raw_payload_jsonb);
      const signatureValid = row.signature_valid !== false;
      const status =
        row.status || row.tx_status || (signatureValid ? 'PROCESSED' : 'SIGNATURE_INVALID');
      const payloadSummary =
        row.payload_summary ||
        `${row.provider} ${status}${row.order_code ? ` · ${row.order_code}` : ''}`;

      return {
        id: `${row.provider}:${row.provider_event_id}`,
        provider: row.provider,
        providerEventId: row.provider_event_id,
        eventId: row.provider_event_id,
        orderCode: row.order_code ?? null,
        signatureValid,
        signatureHeader: row.signature_header ?? null,
        status,
        payloadSummary,
        rawPayload,
        receivedAt: toIso(row.received_at),
      };
    });

    const total = Number(countRes.rows[0]?.total ?? 0);
    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);

    return {
      items,
      pagination: {
        page,
        limit,
        total,
        totalPages,
      },
    };
  }

  async getTransactionsByOrderCode(orderCodeOrId: string): Promise<PaymentTransactionView[]> {
    const trimmed = orderCodeOrId.trim();
    const res = UUID_REGEX.test(trimmed)
      ? await this.db.query<PaymentTransactionRow>(
          `
          SELECT * FROM payment_transactions
          WHERE order_id = $1
          ORDER BY created_at DESC
          `,
          [trimmed],
        )
      : await this.db.query<PaymentTransactionRow>(
          `
          SELECT * FROM payment_transactions
          WHERE order_code = $1
          ORDER BY created_at DESC
          `,
          [trimmed],
        );

    return res.rows.map((row: PaymentTransactionRow) => this.mapTransactionView(row));
  }

  async getOpsMetrics(): Promise<PaymentOpsMetrics> {
    const [txSummaryRes, webhooksRes, activePromosRes] = await Promise.all([
      this.db.query<{
        total_charge_transactions: string | number;
        succeeded_charges: string | number;
        refunded_transactions: string | number;
        total_paid_vnd: string | number | bigint;
        total_refunded_vnd: string | number | bigint;
      }>(
        `
        SELECT
          COUNT(*) FILTER (WHERE tx_type = 'CHARGE')::int AS total_charge_transactions,
          COUNT(*) FILTER (
            WHERE tx_type = 'CHARGE' AND status IN ('SUCCEEDED', 'LATE_SUCCEEDED', 'REFUNDED')
          )::int AS succeeded_charges,
          COUNT(*) FILTER (
            WHERE tx_type = 'REFUND' AND status = 'SUCCEEDED'
          )::int AS refunded_transactions,
          COALESCE(
            SUM(amount_vnd) FILTER (
              WHERE tx_type = 'CHARGE' AND status IN ('SUCCEEDED', 'LATE_SUCCEEDED', 'REFUNDED')
            ),
            0
          ) AS total_paid_vnd,
          COALESCE(
            SUM(amount_vnd) FILTER (
              WHERE tx_type = 'REFUND' AND status = 'SUCCEEDED'
            ),
            0
          ) AS total_refunded_vnd
        FROM payment_transactions
        `,
      ),
      this.db.query<{ cnt: string | number }>(
        'SELECT COUNT(*)::int AS cnt FROM processed_webhooks',
      ),
      this.db.query<{ cnt: string | number }>(
        "SELECT COUNT(*)::int AS cnt FROM promotions WHERE status = 'ACTIVE'",
      ),
    ]);

    const summary = txSummaryRes.rows[0];
    return {
      totalChargeTransactions: Number(summary?.total_charge_transactions ?? 0),
      succeededCharges: Number(summary?.succeeded_charges ?? 0),
      refundedTransactions: Number(summary?.refunded_transactions ?? 0),
      totalPaidVnd: Number(summary?.total_paid_vnd ?? 0),
      totalRefundedVnd: Number(summary?.total_refunded_vnd ?? 0),
      processedWebhooksCount: Number(webhooksRes.rows[0]?.cnt ?? 0),
      activePromotionsCount: Number(activePromosRes.rows[0]?.cnt ?? 0),
    };
  }

  // ============================================================================
  // Stage 5: Idempotent Domain Event Consumers (B2 Paid-Cancel Refund, B3 COD, RMA)
  // ============================================================================

  /**
   * B2 Consumer: Receives `order.cancelled_paid` via RabbitMQ/Outbox and idempotently
   * creates a full `REFUND` record in `payment_transactions` (deduped via BOTH
   * `processed_events(consumer_group, event_id)` and `idempotency_key`).
   */
  async handleOrderCancelledPaidEvent(
    eventId: string,
    rawPayload: unknown,
    correlationId = 'outbox-consumer',
  ): Promise<{
    processed: boolean;
    duplicate: boolean;
    refunded: boolean;
    refundTxId: string | null;
    refundAmountVnd: number;
  }> {
    const parsed = OrderCancelledPaidPayloadSchema.safeParse(rawPayload);
    if (!parsed.success) {
      this.logger.warn(
        { eventId, correlationId, issues: parsed.error.issues },
        'Ignoring malformed order.cancelled_paid event payload',
      );
      return {
        processed: false,
        duplicate: false,
        refunded: false,
        refundTxId: null,
        refundAmountVnd: 0,
      };
    }

    const payload = parsed.data;
    const outcome = await consumeEventIdempotently(
      this.db,
      'payment-promo',
      eventId,
      async (tx) => {
        const refundIdempotencyKey = `cancel-refund:${payload.orderId}`;

        // Lock CHARGE row FOR UPDATE first so concurrent refunds serialize cleanly
        const chargeRes = await tx.query<PaymentTransactionRow>(
          `
          SELECT * FROM payment_transactions
          WHERE order_id = $1 AND tx_type = 'CHARGE'
          ORDER BY created_at DESC
          LIMIT 1
          FOR UPDATE
          `,
          [payload.orderId],
        );

        // Secondary guard: idempotency_key dedup even across different eventIds
        const existingRefundRes = await tx.query<PaymentTransactionRow>(
          `
          SELECT * FROM payment_transactions
          WHERE idempotency_key = $1 AND tx_type = 'REFUND'
          LIMIT 1
          `,
          [refundIdempotencyKey],
        );
        if (existingRefundRes.rows[0]) {
          return {
            refunded: false,
            refundTxId: existingRefundRes.rows[0].id,
            refundAmountVnd: Number(existingRefundRes.rows[0].amount_vnd ?? 0),
          };
        }

        const chargeTx = chargeRes.rows[0];
        if (
          !chargeTx ||
          !(
            [
              PaymentTransactionStatus.SUCCEEDED,
              PaymentTransactionStatus.LATE_SUCCEEDED,
              PaymentTransactionStatus.REFUNDED,
            ] as PaymentTransactionStatus[]
          ).includes(chargeTx.status)
        ) {
          return { refunded: false, refundTxId: null, refundAmountVnd: 0 };
        }

        const refundedRes = await tx.query<{
          reserved_total: string | number | bigint;
          succeeded_total: string | number | bigint;
        }>(
          `
          SELECT
            COALESCE(SUM(amount_vnd) FILTER (WHERE status IN ('PENDING', 'SUCCEEDED')), 0) AS reserved_total,
            COALESCE(SUM(amount_vnd) FILTER (WHERE status = 'SUCCEEDED'), 0) AS succeeded_total
          FROM payment_transactions
          WHERE order_id = $1 AND tx_type = 'REFUND'
          `,
          [payload.orderId],
        );
        const alreadyReservedOrRefunded = Number(refundedRes.rows[0]?.reserved_total ?? 0);
        const alreadySucceeded = Number(refundedRes.rows[0]?.succeeded_total ?? 0);
        const chargeAmountVnd = Number(chargeTx.amount_vnd);
        const netRefundable = Math.max(0, chargeAmountVnd - alreadyReservedOrRefunded);
        const refundAmountVnd = Math.min(netRefundable, payload.refundAmountVnd);
        if (refundAmountVnd <= 0) {
          return { refunded: false, refundTxId: null, refundAmountVnd: 0 };
        }

        const refundTxId = randomUUID();
        const providerRefundId = `AUTO-CANCEL-REF-${refundTxId.slice(0, 8).toUpperCase()}`;
        await tx.query(
          `
          INSERT INTO payment_transactions (
            id, order_id, order_code, provider, tx_type, amount_vnd,
            gateway_fee_vnd, net_settled_vnd, status,
            provider_tx_id, idempotency_key, signature_verified,
            raw_payload_jsonb, paid_at
          )
          VALUES (
            $1, $2, $3, $4, 'REFUND', $5,
            0, $6, 'SUCCEEDED',
            $7, $8, TRUE,
            $9::jsonb, NOW()
          )
          `,
          [
            refundTxId,
            chargeTx.order_id,
            chargeTx.order_code,
            chargeTx.provider,
            refundAmountVnd,
            -refundAmountVnd,
            providerRefundId,
            refundIdempotencyKey,
            JSON.stringify({
              source: EVENT_NAMES.ORDER_CANCELLED_PAID,
              eventId,
              originalChargeId: chargeTx.id,
              reason: payload.reason,
              cancelledBy: payload.cancelledBy ?? null,
              cancelledAt: payload.cancelledAt,
              correlationId,
            }),
          ],
        );

        if (alreadySucceeded + refundAmountVnd >= chargeAmountVnd) {
          await tx.query(
            `
            UPDATE payment_transactions
            SET status = 'REFUNDED'
            WHERE id = $1
            `,
            [chargeTx.id],
          );
        }

        return { refunded: true, refundTxId, refundAmountVnd };
      },
    );

    if (outcome.duplicate) {
      return {
        processed: false,
        duplicate: true,
        refunded: false,
        refundTxId: null,
        refundAmountVnd: 0,
      };
    }

    if (outcome.result?.refunded && outcome.result.refundTxId && this.receiptsService) {
      await this.receiptsService
        .issueReceipt(
          {
            orderId: payload.orderId,
            orderCode: payload.orderCode,
            paymentTxId: outcome.result.refundTxId,
            receiptType: ReceiptType.REFUND_VOUCHER,
            amountVnd: outcome.result.refundAmountVnd,
            paymentMethod: payload.provider ?? 'VIETQR',
            paidAt: payload.cancelledAt,
            reason: payload.reason,
          },
          correlationId,
        )
        .catch(() => undefined);
    }

    if (this.affiliateAttributionService) {
      await this.affiliateAttributionService
        .cancelOrderCommission({
          orderId: payload.orderId,
          orderCode: payload.orderCode,
          reason: payload.reason,
        })
        .catch(() => undefined);
    }

    return {
      processed: true,
      duplicate: false,
      refunded: outcome.result?.refunded ?? false,
      refundTxId: outcome.result?.refundTxId ?? null,
      refundAmountVnd: outcome.result?.refundAmountVnd ?? 0,
    };
  }

  /**
   * Stage 6 Partial Item Cancel Consumer: Receives `order.item_cancelled_paid` via Outbox/RabbitMQ
   * and idempotently books a partial `REFUND` transaction (deduped by BOTH `processed_events` AND
   * `idempotency_key = 'item-cancel-refund:' + orderId + ':' + orderItemId + ':' + cancelledQty`).
   */
  async handleOrderItemCancelledPaidEvent(
    eventId: string,
    rawPayload: unknown,
    correlationId = 'outbox-consumer',
  ): Promise<{
    processed: boolean;
    duplicate: boolean;
    refunded: boolean;
    refundTxId: string | null;
    refundAmountVnd: number;
  }> {
    const parsed = OrderItemCancelledPaidPayloadSchema.safeParse(rawPayload);
    if (!parsed.success) {
      this.logger.warn(
        { eventId, correlationId, issues: parsed.error.issues },
        'Ignoring malformed order.item_cancelled_paid event payload',
      );
      return {
        processed: false,
        duplicate: false,
        refunded: false,
        refundTxId: null,
        refundAmountVnd: 0,
      };
    }

    const payload = parsed.data;
    const outcome = await consumeEventIdempotently(
      this.db,
      'payment-promo',
      eventId,
      async (tx) => {
        const expectedPrefix = `order.item_cancelled_paid:${payload.orderId}:${payload.orderItemId}:`;
        const cumulativeSuffix = eventId.startsWith(expectedPrefix)
          ? eventId.slice(expectedPrefix.length) || String(payload.cancelledQty)
          : String(payload.cancelledQty);
        const refundIdempotencyKey = `item-cancel-refund:${payload.orderId}:${payload.orderItemId}:${cumulativeSuffix}`;

        // Lock CHARGE row FOR UPDATE first so concurrent partial refunds serialize cleanly
        const chargeRes = await tx.query<PaymentTransactionRow>(
          `
          SELECT * FROM payment_transactions
          WHERE order_id = $1 AND tx_type = 'CHARGE'
          ORDER BY created_at DESC
          LIMIT 1
          FOR UPDATE
          `,
          [payload.orderId],
        );

        const existingRefundRes = await tx.query<PaymentTransactionRow>(
          `
          SELECT * FROM payment_transactions
          WHERE idempotency_key = $1 AND tx_type = 'REFUND'
          LIMIT 1
          `,
          [refundIdempotencyKey],
        );
        if (existingRefundRes.rows[0]) {
          return {
            refunded: false,
            refundTxId: existingRefundRes.rows[0].id,
            refundAmountVnd: Number(existingRefundRes.rows[0].amount_vnd ?? 0),
          };
        }

        const chargeTx = chargeRes.rows[0];
        if (
          !chargeTx ||
          !(
            [
              PaymentTransactionStatus.SUCCEEDED,
              PaymentTransactionStatus.LATE_SUCCEEDED,
              PaymentTransactionStatus.REFUNDED,
            ] as PaymentTransactionStatus[]
          ).includes(chargeTx.status)
        ) {
          return { refunded: false, refundTxId: null, refundAmountVnd: 0 };
        }

        const refundedRes = await tx.query<{
          reserved_total: string | number | bigint;
          succeeded_total: string | number | bigint;
        }>(
          `
          SELECT
            COALESCE(SUM(amount_vnd) FILTER (WHERE status IN ('PENDING', 'SUCCEEDED')), 0) AS reserved_total,
            COALESCE(SUM(amount_vnd) FILTER (WHERE status = 'SUCCEEDED'), 0) AS succeeded_total
          FROM payment_transactions
          WHERE order_id = $1 AND tx_type = 'REFUND'
          `,
          [payload.orderId],
        );
        const alreadyReservedOrRefunded = Number(refundedRes.rows[0]?.reserved_total ?? 0);
        const alreadySucceeded = Number(refundedRes.rows[0]?.succeeded_total ?? 0);
        const chargeAmountVnd = Number(chargeTx.amount_vnd);
        const netRefundable = Math.max(0, chargeAmountVnd - alreadyReservedOrRefunded);
        const refundAmountVnd = Math.min(netRefundable, payload.refundAmountVnd);
        if (refundAmountVnd <= 0) {
          return { refunded: false, refundTxId: null, refundAmountVnd: 0 };
        }

        const refundTxId = randomUUID();
        const providerRefundId = `PARTIAL-CANCEL-REF-${refundTxId.slice(0, 8).toUpperCase()}`;
        await tx.query(
          `
          INSERT INTO payment_transactions (
            id, order_id, order_code, provider, tx_type, amount_vnd,
            gateway_fee_vnd, net_settled_vnd, status,
            provider_tx_id, idempotency_key, signature_verified,
            raw_payload_jsonb, paid_at
          )
          VALUES (
            $1, $2, $3, $4, 'REFUND', $5,
            0, $6, 'SUCCEEDED',
            $7, $8, TRUE,
            $9::jsonb, NOW()
          )
          `,
          [
            refundTxId,
            chargeTx.order_id,
            chargeTx.order_code,
            chargeTx.provider,
            refundAmountVnd,
            -refundAmountVnd,
            providerRefundId,
            refundIdempotencyKey,
            JSON.stringify({
              source: EVENT_NAMES.ORDER_ITEM_CANCELLED_PAID,
              eventId,
              originalChargeId: chargeTx.id,
              orderItemId: payload.orderItemId,
              skuId: payload.skuId,
              cancelledQty: payload.cancelledQty,
              reason: payload.reason,
              cancelledBy: payload.cancelledBy ?? null,
              cancelledAt: payload.cancelledAt,
              correlationId,
            }),
          ],
        );

        if (alreadySucceeded + refundAmountVnd >= chargeAmountVnd) {
          await tx.query(
            `UPDATE payment_transactions SET status = 'REFUNDED' WHERE id = $1`,
            [chargeTx.id],
          );
        }

        return { refunded: true, refundTxId, refundAmountVnd };
      },
    );

    if (outcome.duplicate) {
      return {
        processed: false,
        duplicate: true,
        refunded: false,
        refundTxId: null,
        refundAmountVnd: 0,
      };
    }

    if (outcome.result?.refunded && outcome.result.refundTxId && this.receiptsService) {
      await this.receiptsService
        .issueReceipt(
          {
            orderId: payload.orderId,
            orderCode: payload.orderCode,
            paymentTxId: outcome.result.refundTxId,
            receiptType: ReceiptType.REFUND_VOUCHER,
            amountVnd: outcome.result.refundAmountVnd,
            paymentMethod: payload.provider ?? 'VIETQR',
            paidAt: payload.cancelledAt,
            reason: payload.reason,
          },
          correlationId,
        )
        .catch(() => undefined);
    }

    if (this.affiliateAttributionService && (outcome.result?.refundAmountVnd ?? payload.refundAmountVnd) > 0) {
      await this.affiliateAttributionService
        .clawbackForRmaRefund({
          orderId: payload.orderId,
          orderCode: payload.orderCode,
          refundAmountVnd: outcome.result?.refundAmountVnd ?? payload.refundAmountVnd,
          isFullRefund: false,
          reason: payload.reason ?? 'Khấu trừ hoa hồng do hủy một phần sản phẩm trong đơn',
          eventId,
        })
        .catch(() => undefined);
    }

    return {
      processed: true,
      duplicate: false,
      refunded: outcome.result?.refunded ?? false,
      refundTxId: outcome.result?.refundTxId ?? null,
      refundAmountVnd: outcome.result?.refundAmountVnd ?? 0,
    };
  }

  /**
   * B3 Consumer: Receives `order.cod_collected` when a COD order is delivered/completed
   * and idempotently flips its COD `payment_transactions` row from `PENDING` -> `SUCCEEDED`
   * while recording `gateway_fee_vnd` & `net_settled_vnd = amount_vnd - gateway_fee_vnd`.
   */
  async handleOrderCodCollectedEvent(
    eventId: string,
    rawPayload: unknown,
    correlationId = 'outbox-consumer',
  ): Promise<{
    processed: boolean;
    duplicate: boolean;
    updated: boolean;
    transactionId: string | null;
    gatewayFeeVnd: number;
    netSettledVnd: number;
  }> {
    const parsed = OrderCodCollectedPayloadSchema.safeParse(rawPayload);
    if (!parsed.success) {
      this.logger.warn(
        { eventId, correlationId, issues: parsed.error.issues },
        'Ignoring malformed order.cod_collected event payload',
      );
      return {
        processed: false,
        duplicate: false,
        updated: false,
        transactionId: null,
        gatewayFeeVnd: 0,
        netSettledVnd: 0,
      };
    }

    const payload = parsed.data;
    const outcome = await consumeEventIdempotently(
      this.db,
      'payment-promo',
      eventId,
      async (tx) => {
        const chargeRes = await tx.query<PaymentTransactionRow>(
          `
          SELECT * FROM payment_transactions
          WHERE order_id = $1 AND tx_type = 'CHARGE' AND provider = 'COD'
          ORDER BY created_at DESC
          LIMIT 1
          `,
          [payload.orderId],
        );
        const existing = chargeRes.rows[0];
        const amountVnd = existing ? Number(existing.amount_vnd) : payload.amountVnd;
        const gatewayFeeVnd =
          payload.gatewayFeeVnd ?? computeGatewayFeeVnd(PaymentProvider.COD, amountVnd);
        const netSettledVnd =
          payload.netSettledVnd ?? Math.max(0, amountVnd - gatewayFeeVnd);
        const providerTxId = `COD-COLLECTED-${payload.orderCode}`;

        let transactionId: string;
        let updated = false;

        if (existing) {
          transactionId = existing.id;
          const isCarrierRemittanceUpdate =
            existing.status === PaymentTransactionStatus.SUCCEEDED &&
            eventId.includes(':settlement:') &&
            payload.gatewayFeeVnd !== undefined;
          if (existing.status === PaymentTransactionStatus.PENDING || isCarrierRemittanceUpdate) {
            await tx.query(
              `
              UPDATE payment_transactions
              SET
                status = 'SUCCEEDED',
                signature_verified = TRUE,
                provider_tx_id = COALESCE(provider_tx_id, $2),
                paid_at = COALESCE(paid_at, $3::timestamptz),
                gateway_fee_vnd = $4,
                net_settled_vnd = $5,
                raw_payload_jsonb = COALESCE(raw_payload_jsonb, '{}'::jsonb) || $6::jsonb
              WHERE id = $1
              `,
              [
                existing.id,
                providerTxId,
                payload.collectedAt,
                gatewayFeeVnd,
                netSettledVnd,
                JSON.stringify({
                  source: EVENT_NAMES.ORDER_COD_COLLECTED,
                  eventId,
                  carrier: payload.carrier ?? null,
                  shipmentId: payload.shipmentId ?? null,
                  collectedAt: payload.collectedAt,
                  codRemitted: eventId.includes(':settlement:'),
                  gatewayFeeVnd,
                  netSettledVnd,
                  correlationId,
                }),
              ],
            );
            updated = true;
          }
        } else {
          transactionId = randomUUID();
          await tx.query(
            `
            INSERT INTO payment_transactions (
              id, order_id, order_code, provider, tx_type, amount_vnd,
              gateway_fee_vnd, net_settled_vnd, status,
              provider_tx_id, idempotency_key, signature_verified,
              raw_payload_jsonb, paid_at
            )
            VALUES (
              $1, $2, $3, 'COD', 'CHARGE', $4,
              $5, $6, 'SUCCEEDED',
              $7, $8, TRUE,
              $9::jsonb, $10::timestamptz
            )
            ON CONFLICT (idempotency_key) DO NOTHING
            `,
            [
              transactionId,
              payload.orderId,
              payload.orderCode,
              amountVnd,
              gatewayFeeVnd,
              netSettledVnd,
              providerTxId,
              `cod-collected:${payload.orderId}`,
              JSON.stringify({
                source: EVENT_NAMES.ORDER_COD_COLLECTED,
                eventId,
                carrier: payload.carrier ?? null,
                shipmentId: payload.shipmentId ?? null,
                collectedAt: payload.collectedAt,
                correlationId,
              }),
              payload.collectedAt,
            ],
          );
          updated = true;
        }

        // Redeem any locked vouchers on COD collection
        await tx.query(
          `
          UPDATE voucher_redemptions
          SET status = 'REDEEMED'
          WHERE order_id = $1 AND status = 'LOCKED'
          `,
          [payload.orderId],
        );

        await tx.query(
          `
          UPDATE voucher_code_pools
          SET status = 'REDEEMED', redeemed_at = NOW()
          WHERE redeemed_order_id = $1 AND status = 'LOCKED'
          `,
          [payload.orderId],
        );

        return { updated, transactionId, gatewayFeeVnd, netSettledVnd };
      },
    );

    if (outcome.duplicate) {
      return {
        processed: false,
        duplicate: true,
        updated: false,
        transactionId: null,
        gatewayFeeVnd: 0,
        netSettledVnd: 0,
      };
    }

    if (outcome.result?.transactionId) {
      await this.triggerStage7DocsAfterPayment({
        orderId: payload.orderId,
        orderCode: payload.orderCode,
        paymentTxId: outcome.result.transactionId,
        receiptType: ReceiptType.COD_COLLECTED,
        amountVnd: payload.amountVnd,
        paymentMethod: PaymentProvider.COD,
        paidAtIso: payload.collectedAt,
        providerTxId: `COD-COLLECTED-${payload.orderCode}`,
        correlationId,
      });
    }

    return {
      processed: true,
      duplicate: false,
      updated: outcome.result?.updated ?? false,
      transactionId: outcome.result?.transactionId ?? null,
      gatewayFeeVnd: outcome.result?.gatewayFeeVnd ?? 0,
      netSettledVnd: outcome.result?.netSettledVnd ?? 0,
    };
  }

  /**
   * RMA Consumer: Receives `rma.refund_approved` via RabbitMQ/Outbox and idempotently
   * ensures a `REFUND` record exists for the approved RMA (deduped with direct HTTP refunds
   * via both `processed_events` and `idempotency_key = 'rma-refund:' + rmaId`).
   */
  async handleRmaRefundApprovedEvent(
    eventId: string,
    rawPayload: unknown,
    correlationId = 'outbox-consumer',
  ): Promise<{
    processed: boolean;
    duplicate: boolean;
    refunded: boolean;
    refundTxId: string | null;
    refundAmountVnd: number;
  }> {
    const parsed = RmaRefundApprovedPayloadSchema.safeParse(rawPayload);
    if (!parsed.success) {
      this.logger.warn(
        { eventId, correlationId, issues: parsed.error.issues },
        'Ignoring malformed rma.refund_approved event payload',
      );
      return {
        processed: false,
        duplicate: false,
        refunded: false,
        refundTxId: null,
        refundAmountVnd: 0,
      };
    }

    const payload = parsed.data;
    const outcome = await consumeEventIdempotently(
      this.db,
      'payment-promo',
      eventId,
      async (tx) => {
        const idempotencyKey = `rma-refund:${payload.rmaId}`;

        // Lock CHARGE row FOR UPDATE first so concurrent RMA refunds serialize cleanly
        const chargeRes = await tx.query<PaymentTransactionRow>(
          `
          SELECT * FROM payment_transactions
          WHERE order_id = $1 AND tx_type = 'CHARGE'
          ORDER BY created_at DESC
          LIMIT 1
          FOR UPDATE
          `,
          [payload.orderId],
        );

        const existingRes = await tx.query<PaymentTransactionRow>(
          `
          SELECT * FROM payment_transactions
          WHERE tx_type = 'REFUND'
            AND (idempotency_key = $1 OR raw_payload_jsonb->>'rmaId' = $2)
          LIMIT 1
          `,
          [idempotencyKey, payload.rmaId],
        );
        if (existingRes.rows[0]) {
          return {
            refunded: false,
            refundTxId: existingRes.rows[0].id,
            refundAmountVnd: Number(existingRes.rows[0].amount_vnd ?? 0),
          };
        }

        const chargeTx = chargeRes.rows[0];
        if (
          !chargeTx ||
          !(
            [
              PaymentTransactionStatus.SUCCEEDED,
              PaymentTransactionStatus.LATE_SUCCEEDED,
            ] as PaymentTransactionStatus[]
          ).includes(chargeTx.status)
        ) {
          return { refunded: false, refundTxId: null, refundAmountVnd: 0 };
        }

        const refundedRes = await tx.query<{
          reserved_total: string | number | bigint;
          succeeded_total: string | number | bigint;
        }>(
          `
          SELECT
            COALESCE(SUM(amount_vnd) FILTER (WHERE status IN ('PENDING', 'SUCCEEDED')), 0) AS reserved_total,
            COALESCE(SUM(amount_vnd) FILTER (WHERE status = 'SUCCEEDED'), 0) AS succeeded_total
          FROM payment_transactions
          WHERE order_id = $1 AND tx_type = 'REFUND'
          `,
          [payload.orderId],
        );
        const alreadyReservedOrRefunded = Number(refundedRes.rows[0]?.reserved_total ?? 0);
        const alreadySucceeded = Number(refundedRes.rows[0]?.succeeded_total ?? 0);
        const chargeAmountVnd = Number(chargeTx.amount_vnd);
        const netRefundable = Math.max(0, chargeAmountVnd - alreadyReservedOrRefunded);
        const refundAmountVnd = Math.min(netRefundable, payload.refundAmountVnd);
        if (refundAmountVnd <= 0) {
          return { refunded: false, refundTxId: null, refundAmountVnd: 0 };
        }

        const refundTxId = randomUUID();
        const providerRefundId = `RMA-REF-${refundTxId.slice(0, 8).toUpperCase()}`;
        await tx.query(
          `
          INSERT INTO payment_transactions (
            id, order_id, order_code, provider, tx_type, amount_vnd,
            gateway_fee_vnd, net_settled_vnd, status,
            provider_tx_id, idempotency_key, signature_verified,
            raw_payload_jsonb, paid_at
          )
          VALUES (
            $1, $2, $3, $4, 'REFUND', $5,
            0, $6, 'SUCCEEDED',
            $7, $8, TRUE,
            $9::jsonb, NOW()
          )
          `,
          [
            refundTxId,
            chargeTx.order_id,
            chargeTx.order_code,
            chargeTx.provider,
            refundAmountVnd,
            -refundAmountVnd,
            providerRefundId,
            idempotencyKey,
            JSON.stringify({
              source: EVENT_NAMES.RMA_REFUND_APPROVED,
              eventId,
              rmaId: payload.rmaId,
              originalChargeId: chargeTx.id,
              reason: payload.reason ?? 'RMA refund approved',
              approvedBy: payload.approvedBy ?? null,
              approvedAt: payload.approvedAt,
              correlationId,
            }),
          ],
        );

        if (alreadySucceeded + refundAmountVnd >= chargeAmountVnd) {
          await tx.query(
            `UPDATE payment_transactions SET status = 'REFUNDED' WHERE id = $1`,
            [chargeTx.id],
          );
        }

        return { refunded: true, refundTxId, refundAmountVnd };
      },
    );

    if (outcome.duplicate) {
      return {
        processed: false,
        duplicate: true,
        refunded: false,
        refundTxId: null,
        refundAmountVnd: 0,
      };
    }

    const effectiveRefundAmount =
      outcome.result?.refundAmountVnd && outcome.result.refundAmountVnd > 0
        ? outcome.result.refundAmountVnd
        : payload.refundAmountVnd;
    const effectiveOrderCode = payload.orderCode || `ORD-${payload.orderId.slice(0, 8).toUpperCase()}`;

    if (effectiveRefundAmount > 0 && this.receiptsService) {
      await this.receiptsService
        .issueReceipt(
          {
            orderId: payload.orderId,
            orderCode: effectiveOrderCode,
            paymentTxId: outcome.result?.refundTxId ?? null,
            rmaId: UUID_REGEX.test(payload.rmaId) ? payload.rmaId : null,
            receiptType: ReceiptType.REFUND_VOUCHER,
            amountVnd: effectiveRefundAmount,
            paymentMethod: 'RMA_REFUND',
            paidAt: payload.approvedAt,
            buyerEmail: payload.customerEmail ?? null,
            buyerPhone: payload.customerPhone ?? null,
            reason: payload.reason ?? 'Hoàn tiền theo yêu cầu RMA đã duyệt',
            items: (payload.rmaItems ?? []).map((it) => ({
              orderItemId: it.orderItemId,
              skuCode: it.skuCode,
              productName: it.itemName || it.productName || 'Sản phẩm trả hàng RMA',
              qty: it.qty,
              unitPriceVnd: it.netRefundableUnitVnd ?? it.unitPriceVnd ?? Math.round(effectiveRefundAmount / Math.max(1, it.qty)),
              lineTotalVnd: it.refundLineVnd ?? (it.netRefundableUnitVnd ?? it.unitPriceVnd ?? 0) * it.qty,
            })),
          },
          correlationId,
        )
        .catch((err: unknown) => {
          this.logger.warn(
            {
              rmaId: payload.rmaId,
              orderId: payload.orderId,
              err: err instanceof Error ? err.message : String(err),
            },
            'Non-fatal error issuing REFUND_VOUCHER receipt on rma.refund_approved',
          );
        });
    }

    if (effectiveRefundAmount > 0 && this.einvoiceService && UUID_REGEX.test(payload.rmaId)) {
      await this.einvoiceService
        .autoAdjustForRmaRefund(
          {
            orderId: payload.orderId,
            orderCode: payload.orderCode,
            rmaId: payload.rmaId,
            refundAmountVnd: effectiveRefundAmount,
            isPartialRefund: payload.isPartialRefund,
            reason: payload.reason,
            actorId: payload.approvedBy ?? 'SYSTEM_RMA',
            rmaItems: payload.rmaItems,
          },
          {
            actorId: payload.approvedBy ?? 'SYSTEM_RMA',
            actorRole: 'SYSTEM',
            correlationId,
          },
        )
        .catch((err: unknown) => {
          this.logger.warn(
            {
              rmaId: payload.rmaId,
              orderId: payload.orderId,
              err: err instanceof Error ? err.message : String(err),
            },
            'Non-fatal error auto-issuing ADJUSTMENT_DECREASE E-Invoice on rma.refund_approved',
          );
        });
    }

    if (effectiveRefundAmount > 0 && this.affiliateAttributionService) {
      await this.affiliateAttributionService
        .clawbackForRmaRefund({
          orderId: payload.orderId,
          orderCode: payload.orderCode,
          rmaId: payload.rmaId,
          refundAmountVnd: effectiveRefundAmount,
          isFullRefund: payload.isPartialRefund === false,
          reason: payload.reason ?? 'Khấu trừ hoa hồng theo hoàn trả RMA đã duyệt',
          eventId,
        })
        .catch((err: unknown) => {
          this.logger.warn(
            {
              rmaId: payload.rmaId,
              orderId: payload.orderId,
              err: err instanceof Error ? err.message : String(err),
            },
            'Non-fatal error processing affiliate RMA clawback on rma.refund_approved',
          );
        });
    }

    return {
      processed: true,
      duplicate: false,
      refunded: outcome.result?.refunded ?? false,
      refundTxId: outcome.result?.refundTxId ?? null,
      refundAmountVnd: outcome.result?.refundAmountVnd ?? 0,
    };
  }

  // ============================================================================
  // Stage 5 B7: Authoritative SQL P&L Source & 4-Layer P&L Waterfall (ZERO Truncation!)
  // ============================================================================

  private resolvePnlDateWindow(rawQuery: Record<string, unknown>): {
    dateFromIso?: string;
    dateToIso?: string;
    parsedQuery: {
      dateFrom?: string;
      dateTo?: string;
      range?: '7d' | '30d' | '90d';
      skuId?: string;
      categoryId?: string;
      channel?: string;
    };
  } {
    const parsed = PnlWaterfallQuerySchema.safeParse(rawQuery);
    const q = parsed.success ? parsed.data : {};

    let dateFromIso: string | undefined;
    let dateToIso: string | undefined;

    if (q.dateFrom) {
      const d = new Date(q.dateFrom);
      if (Number.isFinite(d.getTime())) {
        dateFromIso = d.toISOString();
      }
    }
    if (q.dateTo) {
      const rawTo = q.dateTo.trim();
      const d = /^\d{4}-\d{2}-\d{2}$/.test(rawTo)
        ? new Date(`${rawTo}T23:59:59.999Z`)
        : new Date(rawTo);
      if (Number.isFinite(d.getTime())) {
        dateToIso = d.toISOString();
      }
    }

    if (!dateFromIso && q.range) {
      const days = q.range === '7d' ? 7 : q.range === '90d' ? 90 : 30;
      const now = new Date();
      dateFromIso = new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
      if (!dateToIso) {
        dateToIso = now.toISOString();
      }
    }

    return { dateFromIso, dateToIso, parsedQuery: q };
  }

  /**
   * Pure SQL aggregate over `payment_transactions` (handles >10,000 rows with zero pagination truncation).
   */
  async getPaymentPnlSource(rawQuery: Record<string, unknown>): Promise<PaymentPnlSourceResult> {
    const { dateFromIso, dateToIso } = this.resolvePnlDateWindow(rawQuery);
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (dateFromIso) {
      params.push(dateFromIso);
      clauses.push(`COALESCE(paid_at, created_at) >= $${params.length}::timestamptz`);
    }
    if (dateToIso) {
      params.push(dateToIso);
      clauses.push(`COALESCE(paid_at, created_at) <= $${params.length}::timestamptz`);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';

    const [summaryRes, byProviderRes, dailyRes] = await Promise.all([
      this.db.query<{
        total_charged_vnd: string | number | bigint;
        total_refunded_vnd: string | number | bigint;
        gateway_fee_vnd: string | number | bigint;
        net_settled_vnd: string | number | bigint;
        succeeded_charge_count: string | number;
        refund_count: string | number;
      }>(
        `
        SELECT
          COALESCE(SUM(amount_vnd) FILTER (
            WHERE tx_type = 'CHARGE' AND status IN ('SUCCEEDED', 'LATE_SUCCEEDED', 'REFUNDED')
          ), 0)::bigint AS total_charged_vnd,
          COALESCE(SUM(amount_vnd) FILTER (
            WHERE tx_type = 'REFUND' AND status = 'SUCCEEDED'
          ), 0)::bigint AS total_refunded_vnd,
          COALESCE(SUM(COALESCE(gateway_fee_vnd, 0)) FILTER (
            WHERE tx_type = 'CHARGE' AND status IN ('SUCCEEDED', 'LATE_SUCCEEDED', 'REFUNDED')
          ), 0)::bigint AS gateway_fee_vnd,
          COALESCE(SUM(
            CASE
              WHEN tx_type = 'CHARGE' AND status IN ('SUCCEEDED', 'LATE_SUCCEEDED', 'REFUNDED')
                THEN COALESCE(net_settled_vnd, amount_vnd - COALESCE(gateway_fee_vnd, 0))
              WHEN tx_type = 'REFUND' AND status = 'SUCCEEDED'
                THEN -amount_vnd
              ELSE 0
            END
          ), 0)::bigint AS net_settled_vnd,
          COUNT(*) FILTER (
            WHERE tx_type = 'CHARGE' AND status IN ('SUCCEEDED', 'LATE_SUCCEEDED', 'REFUNDED')
          )::int AS succeeded_charge_count,
          COUNT(*) FILTER (
            WHERE tx_type = 'REFUND' AND status = 'SUCCEEDED'
          )::int AS refund_count
        FROM payment_transactions
        ${whereSql}
        `,
        params,
      ),
      this.db.query<{
        provider: string;
        charge_count: string | number;
        charged_vnd: string | number | bigint;
        refunded_vnd: string | number | bigint;
        gateway_fee_vnd: string | number | bigint;
        net_settled_vnd: string | number | bigint;
      }>(
        `
        SELECT
          provider,
          COUNT(*) FILTER (
            WHERE tx_type = 'CHARGE' AND status IN ('SUCCEEDED', 'LATE_SUCCEEDED', 'REFUNDED')
          )::int AS charge_count,
          COALESCE(SUM(amount_vnd) FILTER (
            WHERE tx_type = 'CHARGE' AND status IN ('SUCCEEDED', 'LATE_SUCCEEDED', 'REFUNDED')
          ), 0)::bigint AS charged_vnd,
          COALESCE(SUM(amount_vnd) FILTER (
            WHERE tx_type = 'REFUND' AND status = 'SUCCEEDED'
          ), 0)::bigint AS refunded_vnd,
          COALESCE(SUM(COALESCE(gateway_fee_vnd, 0)) FILTER (
            WHERE tx_type = 'CHARGE' AND status IN ('SUCCEEDED', 'LATE_SUCCEEDED', 'REFUNDED')
          ), 0)::bigint AS gateway_fee_vnd,
          COALESCE(SUM(
            CASE
              WHEN tx_type = 'CHARGE' AND status IN ('SUCCEEDED', 'LATE_SUCCEEDED', 'REFUNDED')
                THEN COALESCE(net_settled_vnd, amount_vnd - COALESCE(gateway_fee_vnd, 0))
              WHEN tx_type = 'REFUND' AND status = 'SUCCEEDED'
                THEN -amount_vnd
              ELSE 0
            END
          ), 0)::bigint AS net_settled_vnd
        FROM payment_transactions
        ${whereSql}
        GROUP BY provider
        ORDER BY charged_vnd DESC
        `,
        params,
      ),
      this.db.query<{
        date: string;
        charged_vnd: string | number | bigint;
        refunded_vnd: string | number | bigint;
        gateway_fee_vnd: string | number | bigint;
        net_settled_vnd: string | number | bigint;
      }>(
        `
        SELECT
          TO_CHAR(COALESCE(paid_at, created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS date,
          COALESCE(SUM(amount_vnd) FILTER (
            WHERE tx_type = 'CHARGE' AND status IN ('SUCCEEDED', 'LATE_SUCCEEDED', 'REFUNDED')
          ), 0)::bigint AS charged_vnd,
          COALESCE(SUM(amount_vnd) FILTER (
            WHERE tx_type = 'REFUND' AND status = 'SUCCEEDED'
          ), 0)::bigint AS refunded_vnd,
          COALESCE(SUM(COALESCE(gateway_fee_vnd, 0)) FILTER (
            WHERE tx_type = 'CHARGE' AND status IN ('SUCCEEDED', 'LATE_SUCCEEDED', 'REFUNDED')
          ), 0)::bigint AS gateway_fee_vnd,
          COALESCE(SUM(
            CASE
              WHEN tx_type = 'CHARGE' AND status IN ('SUCCEEDED', 'LATE_SUCCEEDED', 'REFUNDED')
                THEN COALESCE(net_settled_vnd, amount_vnd - COALESCE(gateway_fee_vnd, 0))
              WHEN tx_type = 'REFUND' AND status = 'SUCCEEDED'
                THEN -amount_vnd
              ELSE 0
            END
          ), 0)::bigint AS net_settled_vnd
        FROM payment_transactions
        ${whereSql}
        GROUP BY TO_CHAR(COALESCE(paid_at, created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD')
        ORDER BY date ASC
        `,
        params,
      ),
    ]);

    const row = summaryRes.rows[0];
    let affiliateCommissionVnd = 0;
    let affiliateDailyMap = new Map<string, number>();
    if (this.affiliateAttributionService) {
      const affSummary = await this.affiliateAttributionService
        .getAffiliatePnlSummary(rawQuery)
        .catch(() => null);
      if (affSummary) {
        affiliateCommissionVnd = affSummary.affiliateCommissionVnd;
        affiliateDailyMap = affSummary.dailyCommissionMap;
      }
    } else {
      try {
        const affClauses: string[] = [];
        const affParams: unknown[] = [];
        if (dateFromIso) {
          affParams.push(dateFromIso);
          affClauses.push(`created_at >= $${affParams.length}::timestamptz`);
        }
        if (dateToIso) {
          affParams.push(dateToIso);
          affClauses.push(`created_at <= $${affParams.length}::timestamptz`);
        }
        const affWhere = affClauses.length > 0 ? `WHERE ${affClauses.join(' AND ')}` : '';
        const [affTotRes, affDailyRes] = await Promise.all([
          this.db.query<{ total: string | number | bigint }>(
            `
            SELECT COALESCE(SUM(commission_vnd) FILTER (WHERE status IN ('PENDING', 'APPROVED', 'PAID', 'CLAWBACK_RMA')), 0)::bigint AS total
            FROM affiliate_commission_ledger
            ${affWhere}
            `,
            affParams,
          ),
          this.db.query<{ date: string; total: string | number | bigint }>(
            `
            SELECT
              TO_CHAR(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS date,
              COALESCE(SUM(commission_vnd) FILTER (WHERE status IN ('PENDING', 'APPROVED', 'PAID', 'CLAWBACK_RMA')), 0)::bigint AS total
            FROM affiliate_commission_ledger
            ${affWhere}
            GROUP BY 1
            `,
            affParams,
          ),
        ]);
        affiliateCommissionVnd = Math.max(0, Number(affTotRes.rows[0]?.total ?? 0));
        for (const d of affDailyRes.rows) {
          affiliateDailyMap.set(d.date, Math.max(0, Number(d.total ?? 0)));
        }
      } catch {
        // Non-fatal fallback if table absent in minimal test schema
      }
    }

    return {
      ...(dateFromIso ? { dateFrom: dateFromIso } : {}),
      ...(dateToIso ? { dateTo: dateToIso } : {}),
      totalChargedVnd: Math.max(0, Number(row?.total_charged_vnd ?? 0)),
      totalRefundedVnd: Math.max(0, Number(row?.total_refunded_vnd ?? 0)),
      gatewayFeeVnd: Math.max(0, Number(row?.gateway_fee_vnd ?? 0)),
      affiliateCommissionVnd,
      netSettledVnd: Number(row?.net_settled_vnd ?? 0),
      succeededChargeCount: Number(row?.succeeded_charge_count ?? 0),
      refundCount: Number(row?.refund_count ?? 0),
      byProvider: byProviderRes.rows.map((p) => ({
        provider: p.provider,
        chargeCount: Number(p.charge_count ?? 0),
        chargedVnd: Math.max(0, Number(p.charged_vnd ?? 0)),
        refundedVnd: Math.max(0, Number(p.refunded_vnd ?? 0)),
        gatewayFeeVnd: Math.max(0, Number(p.gateway_fee_vnd ?? 0)),
        netSettledVnd: Number(p.net_settled_vnd ?? 0),
      })),
      dailySeries: dailyRes.rows.map((d) => ({
        date: d.date,
        chargedVnd: Math.max(0, Number(d.charged_vnd ?? 0)),
        refundedVnd: Math.max(0, Number(d.refunded_vnd ?? 0)),
        gatewayFeeVnd: Math.max(0, Number(d.gateway_fee_vnd ?? 0)),
        affiliateCommissionVnd: affiliateDailyMap.get(d.date) ?? 0,
        netSettledVnd: Number(d.net_settled_vnd ?? 0),
      })),
      generatedAt: new Date().toISOString(),
    };
  }

  /**
   * Authoritative 4-Layer P&L Waterfall Report merging `order-rma` SQL pnl-source
   * with `payment-promo` SQL pnl-source (gateway fees, affiliate commissions & net settled).
   * Zero `limit=200/1000` truncation!
   */
  async getPnlWaterfallReport(
    rawQuery: Record<string, unknown>,
    correlationId = 'pnl-report',
    traceparent?: string,
  ): Promise<PnlWaterfallResponse> {
    const { parsedQuery, dateFromIso, dateToIso } = this.resolvePnlDateWindow(rawQuery);
    const qs = new URLSearchParams();
    if (parsedQuery.dateFrom) qs.set('dateFrom', parsedQuery.dateFrom);
    if (parsedQuery.dateTo) qs.set('dateTo', parsedQuery.dateTo);
    if (parsedQuery.range) qs.set('range', parsedQuery.range);
    if (parsedQuery.skuId) qs.set('skuId', parsedQuery.skuId);
    if (parsedQuery.categoryId) qs.set('categoryId', parsedQuery.categoryId);
    if (parsedQuery.channel) qs.set('channel', parsedQuery.channel);
    const querySuffix = qs.toString() ? `?${qs.toString()}` : '';

    const [paymentSource, orderSource] = await Promise.all([
      this.getPaymentPnlSource(rawQuery),
      this.fetchOrderPnlSource(querySuffix, correlationId, traceparent),
    ]);

    if (!orderSource) {
      const netRev = Math.max(0, paymentSource.totalChargedVnd - paymentSource.totalRefundedVnd);
      const cm = netRev - paymentSource.gatewayFeeVnd - paymentSource.affiliateCommissionVnd;
      return {
        ...(dateFromIso ? { dateFrom: dateFromIso } : {}),
        ...(dateToIso ? { dateTo: dateToIso } : {}),
        gmvVnd: paymentSource.totalChargedVnd,
        voucherComboDiscountVnd: 0,
        rmaRefundVnd: paymentSource.totalRefundedVnd,
        netRevenueVnd: netRev,
        realizedCogsVnd: 0,
        rmaRestockCogsReversalVnd: 0,
        grossProfitVnd: netRev,
        grossMarginPct: netRev > 0 ? 100 : 0,
        shippingSubsidyVnd: 0,
        gatewayFeeVnd: paymentSource.gatewayFeeVnd,
        affiliateCommissionVnd: paymentSource.affiliateCommissionVnd,
        packagingCostVnd: 0,
        rmaShrinkageLossVnd: 0,
        contributionMarginVnd: cm,
        contributionMarginPct: netRev > 0 ? Math.round((cm / netRev) * 10000) / 100 : 0,
        validOrderCount: paymentSource.succeededChargeCount,
        netSettledVnd: paymentSource.netSettledVnd,
        topSkus: [],
        dailySeries: paymentSource.dailySeries.map((d) => {
          const dNet = Math.max(0, d.chargedVnd - d.refundedVnd);
          const dCm = dNet - d.gatewayFeeVnd - d.affiliateCommissionVnd;
          return {
            date: d.date,
            validOrderCount: 0,
            gmvVnd: d.chargedVnd,
            voucherComboDiscountVnd: 0,
            rmaRefundVnd: d.refundedVnd,
            netRevenueVnd: dNet,
            realizedCogsVnd: 0,
            rmaRestockCogsReversalVnd: 0,
            grossProfitVnd: dNet,
            grossMarginPct: dNet > 0 ? 100 : 0,
            shippingSubsidyVnd: 0,
            gatewayFeeVnd: d.gatewayFeeVnd,
            affiliateCommissionVnd: d.affiliateCommissionVnd,
            packagingCostVnd: 0,
            rmaShrinkageLossVnd: 0,
            contributionMarginVnd: dCm,
            contributionMarginPct: dNet > 0 ? Math.round((dCm / dNet) * 10000) / 100 : 0,
          };
        }),
        generatedAt: new Date().toISOString(),
      };
    }

    const gatewayFeeByDate = new Map<string, number>();
    const affiliateCommByDate = new Map<string, number>();
    for (const d of paymentSource.dailySeries) {
      gatewayFeeByDate.set(d.date, d.gatewayFeeVnd);
      affiliateCommByDate.set(d.date, d.affiliateCommissionVnd);
    }

    const grossProfitVnd = orderSource.grossProfitVnd ?? 0;
    const shippingSubsidyVnd = orderSource.shippingSubsidyVnd ?? 0;
    const packagingCostVnd = orderSource.packagingCostVnd ?? 0;
    const rmaShrinkageLossVnd = orderSource.rmaShrinkageLossVnd ?? 0;
    const gatewayFeeVnd = paymentSource.gatewayFeeVnd;
    const affiliateCommissionVnd = paymentSource.affiliateCommissionVnd;
    const contributionMarginVnd =
      grossProfitVnd -
      shippingSubsidyVnd -
      gatewayFeeVnd -
      affiliateCommissionVnd -
      packagingCostVnd -
      rmaShrinkageLossVnd;
    const contributionMarginPct =
      orderSource.netRevenueVnd > 0
        ? Math.round((contributionMarginVnd / orderSource.netRevenueVnd) * 10000) / 100
        : 0;

    const mergedDailySeries: PnlWaterfallDailyPointDto[] = orderSource.dailySeries.map((day) => {
      const dayGatewayFee = gatewayFeeByDate.get(day.date) ?? day.gatewayFeeVnd ?? 0;
      const dayAffiliateComm = affiliateCommByDate.get(day.date) ?? 0;
      const dayGp = day.grossProfitVnd ?? 0;
      const dayShipSub = day.shippingSubsidyVnd ?? 0;
      const dayPack = day.packagingCostVnd ?? 0;
      const dayShrink = day.rmaShrinkageLossVnd ?? 0;
      const dayCm = dayGp - dayShipSub - dayGatewayFee - dayAffiliateComm - dayPack - dayShrink;
      const dayCmPct =
        day.netRevenueVnd > 0 ? Math.round((dayCm / day.netRevenueVnd) * 10000) / 100 : 0;
      return {
        ...day,
        gatewayFeeVnd: dayGatewayFee,
        affiliateCommissionVnd: dayAffiliateComm,
        contributionMarginVnd: dayCm,
        contributionMarginPct: dayCmPct,
      };
    });

    return {
      ...orderSource,
      gatewayFeeVnd,
      affiliateCommissionVnd,
      contributionMarginVnd,
      contributionMarginPct,
      netSettledVnd: paymentSource.netSettledVnd,
      dailySeries: mergedDailySeries,
      generatedAt: new Date().toISOString(),
    };
  }

  private async fetchOrderPnlSource(
    querySuffix: string,
    correlationId: string,
    traceparent?: string,
  ): Promise<PnlWaterfallResponse | null> {
    const baseUrl = this.config.upstreams.orderRmaServiceUrl?.trim();
    if (!baseUrl) {
      return null;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    try {
      const response = await fetch(
        `${baseUrl.replace(/\/+$/, '')}/v1/orders/reports/pnl-source${querySuffix}`,
        {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            'x-internal-secret': this.config.internalServiceSecret,
            'X-Correlation-Id': correlationId,
            [TRACEPARENT_HEADER]: createChildTraceparent(traceparent),
          },
          signal: controller.signal,
        },
      );
      if (!response.ok) {
        this.logger.warn(
          { status: response.status, correlationId },
          'order-rma pnl-source request returned non-OK',
        );
        return null;
      }
      const json = (await response.json()) as { data?: PnlWaterfallResponse } & Partial<PnlWaterfallResponse>;
      return (json.data ?? (json as PnlWaterfallResponse)) || null;
    } catch (error: unknown) {
      this.logger.warn(
        { err: error instanceof Error ? error.message : String(error), correlationId },
        'Failed to fetch order-rma pnl-source',
      );
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}
