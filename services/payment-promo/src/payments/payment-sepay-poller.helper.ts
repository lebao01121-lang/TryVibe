import { randomUUID } from 'node:crypto';
import { HttpStatus } from '@nestjs/common';
import { z } from 'zod';
import {
  ErrorCode,
  PaymentProvider,
  PaymentTransactionStatus,
  SePayWebhookPayloadSchema,
  toIso,
  type PagePagination,
  type PaymentBankInfoDTO,
  type PaymentIntentResponseDTO,
  type PaymentTransactionAdminDTO,
  type PaymentWebhookLogDTO,
  type RefundResponseDTO,
  type SePayConfigStatusDTO,
  type SePayOrderStatusDTO,
  type SePaySyncResultDTO,
  type SePayWebhookPayloadDTO,
} from '@atelier/contracts';
import type { AtelierDbExecutor } from '@atelier/db-client';
import { createChildTraceparent, TRACEPARENT_HEADER } from '@atelier/observability';
import { PaymentApiException } from '../common/payment-api.exception';
import { isProductionRuntime, type PaymentPromoConfig } from '../config/env';
import type { OrderTaxClientService } from '../documents/order-tax-client.service';
import { toSingleQueryValue, type PaymentProviderMode } from './adapters/adapter-types';
import type { MomoAdapter } from './adapters/momo.adapter';
import type { PayOsAdapter } from './adapters/payos.adapter';
import {
  buildSePayQrImageUrl,
  buildSePayTransferContent,
  extractOrderCodeCandidatesFromSePay,
  maskAccountNumber,
  normalizeCompactOrderCode,
  resolveSePayBankMeta,
  type SePayAdapter,
  type SePayHeaderBag,
} from './adapters/sepay.adapter';
import type { VnpayAdapter } from './adapters/vnpay.adapter';
import {
  buildRawVietQrSvgDataUrl,
  buildVietQrSvgDataUrl,
  computeHmacSha256Hex,
  normalizeWebhookProviderParam,
  verifyHmacSha256Signature,
  VIETQR_STANDARD,
} from './payment-helpers';

export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const NormalizedPaymentProviderSchema = z.preprocess(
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

export const ExtendedCreateIntentSchema = z.object({
  orderId: z.string().min(1),
  orderCode: z.string().min(1),
  provider: NormalizedPaymentProviderSchema,
  amountVnd: z.number().int().nonnegative(),
  expiresAt: z.string().optional(),
  returnUrl: z.string().url().optional(),
  userId: z.string().max(128).nullable().optional(),
  customerId: z.string().max(128).nullable().optional(),
  guestSessionId: z.string().max(128).nullable().optional(),
  customerEmail: z.string().email().nullable().optional(),
  idempotencyKey: z.string().min(1).max(128).optional(),
  clientIp: z.string().max(64).optional(),
});

export const FlexibleWebhookBodySchema = z.object({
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

export const FlexibleDevSimulateSchema = z.object({
  orderId: z.string().min(1).optional(),
  orderCode: z.string().min(1).optional(),
  provider: z.string().optional(),
  eventId: z.string().min(1).optional(),
  providerEventId: z.string().min(1).optional(),
  amountVnd: z.number().int().nonnegative().optional(),
  simulateLate: z.boolean().optional(),
});

export const SimulateSePayWebhookSchema = z.object({
  orderId: z.string().min(1).optional(),
  orderCode: z.string().min(1).optional(),
  amountVnd: z.coerce.number().int().positive().optional(),
  gateway: z.string().trim().min(1).optional(),
  transferType: z.enum(['in', 'out']).optional(),
  content: z.string().trim().min(1).optional(),
  referenceCode: z.string().trim().min(1).optional(),
  id: z.union([z.number().int(), z.string().min(1)]).optional(),
});

export const FlexibleRefundRequestSchema = z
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

export interface ProcessedWebhookRow {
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

export interface PaymentTransactionRow {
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

export interface PaymentOpsMetrics {
  totalChargeTransactions: number;
  succeededCharges: number;
  refundedTransactions: number;
  totalPaidVnd: number;
  totalRefundedVnd: number;
  processedWebhooksCount: number;
  activePromotionsCount: number;
}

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

export function parseJsonRecord(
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

export function maskSignature(signature: string | null | undefined): string | null {
  if (!signature || signature.trim().length === 0) {
    return null;
  }
  const s = signature.trim();
  if (s.length <= 18) {
    return `${s.slice(0, 6)}...`;
  }
  return `${s.slice(0, 12)}...${s.slice(-6)}`;
}

export function describeVnpayResponseCode(code: string): string {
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

export function describeMomoResultCode(code: string, fallbackMsg?: string): string {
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

export function parseSePayTransactionDate(raw: string | null | undefined): string {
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

export function normalizeAccountForCompare(raw: string | null | undefined): string {
  return (raw ?? '').trim().replace(/[^A-Za-z0-9]/g, '').toUpperCase();
}

export function resolveTransactionBankInfo(
  config: PaymentPromoConfig,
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
        typeof bankInfoRaw.bankCode === 'string' ? bankInfoRaw.bankCode : resolvedMeta.bankCode,
      bankName:
        typeof bankInfoRaw.bankName === 'string' ? bankInfoRaw.bankName : resolvedMeta.bankName,
      accountNo: bankInfoRaw.accountNo,
      accountName: bankInfoRaw.accountName,
    };
  }
  if (forceDefault || row.provider === PaymentProvider.VIETQR) {
    return {
      bankBin: config.sepay.bankBin,
      bankCode: config.sepay.bankCode,
      bankName: config.sepay.bankName,
      accountNo: config.sepay.accountNo,
      accountName: config.sepay.accountName,
    };
  }
  return null;
}

export function mapTransactionToIntentDto(
  config: PaymentPromoConfig,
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
        ? buildSePayTransferContent(row.order_code, config.sepay.orderPrefix)
        : null;

  if (row.provider === PaymentProvider.VIETQR && qrPayload) {
    if (!qrSvgDataUrl) {
      qrSvgDataUrl = buildVietQrSvgDataUrl(row.order_code, Number(row.amount_vnd), qrPayload);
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

  const bankInfo = resolveTransactionBankInfo(config, row, rawMeta);
  const sepayQrImageUrl =
    storedSepayQrImageUrl ??
    (row.provider === PaymentProvider.VIETQR &&
    vietqrProvider === 'SEPAY' &&
    bankInfo &&
    transferContent
      ? buildSePayQrImageUrl({
          accountNo: bankInfo.accountNo,
          bankCode: bankInfo.bankCode ?? config.sepay.bankCode,
          amountVnd: Number(row.amount_vnd),
          transferContent,
          template: config.sepay.qrTemplate,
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
          bankCode: bankInfo.bankCode ?? config.sepay.bankCode,
          bankName: bankInfo.bankName ?? config.sepay.bankName,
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

export function mapTransactionView(row: PaymentTransactionRow): PaymentTransactionView {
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

export interface SePayAndReturnHelperContext {
  db: AtelierDbExecutor;
  config: PaymentPromoConfig;
  sepayAdapter: SePayAdapter;
  payosAdapter: PayOsAdapter;
  vnpayAdapter: VnpayAdapter;
  momoAdapter: MomoAdapter;
  orderTaxClient?: OrderTaxClientService;
  resolveActiveVietQrProvider: () => 'SEPAY' | 'PAYOS';
  findChargeTransaction: (lookup: {
    orderCode?: string | null;
    compactOrderCode?: string | null;
    orderId?: string | null;
    providerTxId?: string | null;
    payosOrderCode?: string | null;
  }) => Promise<PaymentTransactionRow | null>;
  logInvalidSignatureWebhook: (params: {
    provider: 'VIETQR' | 'VNPAY' | 'MOMO';
    orderCode: string | null;
    eventIdHint: string;
    signatureHeader: string | null;
    summary: string;
    rawPayload: Record<string, unknown>;
  }) => Promise<void>;
  settleVerifiedProviderCallback: (params: {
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
  }) => Promise<WebhookProcessResult>;
  syncPendingSePayTransactions: (
    correlationId: string,
    traceparent?: string,
  ) => Promise<SePaySyncResultDTO>;
  processPaymentWebhook: (
    rawProvider: string,
    rawBodyText: string,
    signatureHeader: string | undefined,
    parsedBody: unknown,
    correlationId: string,
    traceparent?: string,
  ) => Promise<WebhookProcessResult>;
}

export async function logSePayAmountMismatchWebhook(
  db: AtelierDbExecutor,
  params: {
    sepayTxId: string;
    orderCode: string;
    expectedAmountVnd: number;
    receivedAmountVnd: number;
    signatureHeader: string | null;
    rawPayload: Record<string, unknown>;
  },
): Promise<void> {
  const providerEventId = `sepay:mismatch:${params.sepayTxId}`;
  const summary = `SePay AMOUNT_MISMATCH · ${params.orderCode} · nhận ${params.receivedAmountVnd.toLocaleString('vi-VN')}₫ / yêu cầu ${params.expectedAmountVnd.toLocaleString('vi-VN')}₫`;
  await db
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

export async function executeSePayWebhook(
  ctx: SePayAndReturnHelperContext,
  rawBody: unknown,
  headers: SePayHeaderBag,
  correlationId: string,
  traceparent?: string,
): Promise<SePayWebhookResponseDTO> {
  const rawObj =
    rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
      ? (rawBody as Record<string, unknown>)
      : {};

  const auth = ctx.sepayAdapter.verifyWebhookAuth(headers);
  if (!auth.valid) {
    const candidateHint =
      extractOrderCodeCandidatesFromSePay(
        {
          code: typeof rawObj.code === 'string' ? rawObj.code : null,
          content: typeof rawObj.content === 'string' ? rawObj.content : null,
          description: typeof rawObj.description === 'string' ? rawObj.description : null,
        },
        ctx.config.sepay.orderPrefix,
      )[0] ?? null;

    await ctx.logInvalidSignatureWebhook({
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

  if (ctx.sepayAdapter.isLiveConfigured) {
    const configuredAcc = normalizeAccountForCompare(ctx.config.sepay.accountNo);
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

  const candidates = extractOrderCodeCandidatesFromSePay(payload, ctx.config.sepay.orderPrefix);

  let chargeTx: PaymentTransactionRow | null = null;
  for (const candidate of candidates) {
    chargeTx = await ctx.findChargeTransaction({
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
    await logSePayAmountMismatchWebhook(ctx.db, {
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

  const settled = await ctx.settleVerifiedProviderCallback({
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

export async function executeSyncPendingSePayTransactions(
  ctx: SePayAndReturnHelperContext,
  pollerState: {
    inFlight: boolean;
    lastPollAt: string | null;
    lastPollError: string | null;
  },
  correlationId: string,
  traceparent?: string,
): Promise<SePaySyncResultDTO> {
  const mode: PaymentProviderMode = ctx.sepayAdapter.isLiveConfigured ? 'LIVE' : 'SANDBOX_LOCAL';

  if (pollerState.inFlight) {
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

  pollerState.inFlight = true;
  try {
    const syncedAt = new Date().toISOString();
    const pendingRes = await ctx.db.query<PaymentTransactionRow>(
      `
      SELECT * FROM payment_transactions
      WHERE provider = 'VIETQR' AND tx_type = 'CHARGE' AND status = 'PENDING'
        AND (expires_at IS NULL OR expires_at > NOW() - INTERVAL '2 hours')
      ORDER BY created_at DESC
      LIMIT 100
      `,
    );
    const pendingRows = pendingRes.rows;

    if (!ctx.sepayAdapter.apiTokenConfigured) {
      pollerState.lastPollAt = syncedAt;
      pollerState.lastPollError = null;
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
      pollerState.lastPollAt = syncedAt;
      pollerState.lastPollError = null;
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

    const fetchResult = await ctx.sepayAdapter.fetchRecentIncomingTransactions({
      limit: 50,
    });

    if (!fetchResult.ok) {
      pollerState.lastPollAt = syncedAt;
      pollerState.lastPollError = fetchResult.error ?? `SePay API HTTP ${fetchResult.status}`;
      return {
        ok: false,
        mode,
        checkedPendingCount: pendingRows.length,
        fetchedTransactionsCount: 0,
        settledOrderCodes: [],
        skippedReason: pollerState.lastPollError,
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
      const candidates = extractOrderCodeCandidatesFromSePay(tx, ctx.config.sepay.orderPrefix);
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
        await logSePayAmountMismatchWebhook(ctx.db, {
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

      const settled = await ctx.settleVerifiedProviderCallback({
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

    pollerState.lastPollAt = syncedAt;
    pollerState.lastPollError = null;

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
    pollerState.inFlight = false;
  }
}

export async function resolveOrderOwnershipInfo(
  ctx: Pick<SePayAndReturnHelperContext, 'config' | 'orderTaxClient'>,
  orderCode: string,
  correlationId: string,
  traceparent?: string,
): Promise<{ customerId: string | null; customerEmail: string | null } | null> {
  if (ctx.orderTaxClient) {
    const payload = await ctx.orderTaxClient.fetchOrderEInvoicePayload(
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
    const url = `${ctx.config.upstreams.orderRmaServiceUrl}/v1/orders/internal/${encodeURIComponent(orderCode)}/einvoice-payload`;
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'x-internal-secret': ctx.config.internalServiceSecret,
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

export async function executeCheckSePayOrderStatus(
  ctx: SePayAndReturnHelperContext,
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
  let chargeTx = await ctx.findChargeTransaction({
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

    const orderOwner = await resolveOrderOwnershipInfo(
      ctx,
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
        : ctx.sepayAdapter.isLiveConfigured
          ? 'LIVE'
          : 'SANDBOX_LOCAL';
    const vietqrProvider: 'SEPAY' | 'PAYOS' | 'LOCAL' =
      rawMeta?.vietqrProvider === 'SEPAY' ||
      rawMeta?.vietqrProvider === 'PAYOS' ||
      rawMeta?.vietqrProvider === 'LOCAL'
        ? rawMeta.vietqrProvider
        : ctx.resolveActiveVietQrProvider();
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
    ctx.sepayAdapter.apiTokenConfigured
  ) {
    await ctx.syncPendingSePayTransactions(correlationId, traceparent);
    sepaySyncedNow = true;
    const refreshed = await ctx.findChargeTransaction({
      orderCode: chargeTx.order_code,
    });
    if (refreshed) {
      chargeTx = refreshed;
    }
  }

  const { providerMode, vietqrProvider } = extractMetaInfo(chargeTx);
  const paid = isSettledStatus(chargeTx.status);
  const chargeMeta = parseJsonRecord(chargeTx.raw_payload_jsonb);
  const resolvedBankInfo = resolveTransactionBankInfo(ctx.config, chargeTx, chargeMeta, true) ?? {
    bankBin: ctx.config.sepay.bankBin,
    bankCode: ctx.config.sepay.bankCode,
    bankName: ctx.config.sepay.bankName,
    accountNo: ctx.config.sepay.accountNo,
    accountName: ctx.config.sepay.accountName,
  };
  const resolvedBankCode = resolvedBankInfo.bankCode ?? ctx.config.sepay.bankCode;
  const resolvedBankName = resolvedBankInfo.bankName ?? ctx.config.sepay.bankName;
  const transferContent =
    typeof chargeMeta?.transferContent === 'string' && chargeMeta.transferContent.trim()
      ? chargeMeta.transferContent.trim()
      : buildSePayTransferContent(chargeTx.order_code, ctx.config.sepay.orderPrefix);
  const sepayQrImageUrl =
    typeof chargeMeta?.sepayQrImageUrl === 'string' && chargeMeta.sepayQrImageUrl.trim()
      ? chargeMeta.sepayQrImageUrl.trim()
      : vietqrProvider === 'SEPAY'
        ? buildSePayQrImageUrl({
            accountNo: resolvedBankInfo.accountNo,
            bankCode: resolvedBankCode,
            amountVnd: Number(chargeTx.amount_vnd),
            transferContent,
            template: ctx.config.sepay.qrTemplate,
          })
        : null;
  const qrDataUrl =
    (typeof chargeMeta?.rawQrPngDataUrl === 'string' && chargeMeta.rawQrPngDataUrl.trim()) ||
    (typeof chargeMeta?.qrSvgDataUrl === 'string' && chargeMeta.qrSvgDataUrl.trim()) ||
    (typeof chargeMeta?.vietQrImageUrl === 'string' && chargeMeta.vietQrImageUrl.trim()) ||
    (chargeTx.qr_payload
      ? buildVietQrSvgDataUrl(chargeTx.order_code, Number(chargeTx.amount_vnd), chargeTx.qr_payload)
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

export async function executeGetSePayConfigStatus(
  ctx: Pick<
    SePayAndReturnHelperContext,
    'db' | 'config' | 'sepayAdapter' | 'resolveActiveVietQrProvider'
  >,
  pollerState: { lastPollAt: string | null; lastPollError: string | null },
): Promise<RichSePayConfigStatusDTO> {
  const countRes = await ctx.db.query<{ cnt: string | number }>(
    `
    SELECT COUNT(*)::int AS cnt FROM payment_transactions
    WHERE provider = 'VIETQR' AND tx_type = 'CHARGE' AND status = 'PENDING'
    `,
  );
  const pendingVietQrCount = Number(countRes.rows[0]?.cnt ?? 0);
  const activeVietQrProvider = ctx.resolveActiveVietQrProvider();
  const sampleQrImageUrl = buildSePayQrImageUrl({
    accountNo: ctx.config.sepay.accountNo,
    bankCode: ctx.config.sepay.bankCode,
    amountVnd: 10_000,
    transferContent: `${ctx.config.sepay.orderPrefix} TEST001`,
    template: ctx.config.sepay.qrTemplate,
  });

  return {
    enabled: activeVietQrProvider === 'SEPAY',
    activeVietQrProvider,
    mode: ctx.sepayAdapter.isLiveConfigured ? 'LIVE' : 'SANDBOX_LOCAL',
    bankCode: ctx.config.sepay.bankCode,
    bankBin: ctx.config.sepay.bankBin,
    bankName: ctx.config.sepay.bankName,
    accountNo: ctx.config.sepay.accountNo,
    accountNoMasked: maskAccountNumber(ctx.config.sepay.accountNo),
    accountName: ctx.config.sepay.accountName,
    orderPrefix: ctx.config.sepay.orderPrefix,
    qrTemplate: ctx.config.sepay.qrTemplate,
    webhookUrl: `${ctx.config.bffPublicUrl}/bff/v1/payments/sepay/webhook`,
    webhookAuthHeaderExample: 'Authorization: Apikey <SEPAY_WEBHOOK_API_KEY>',
    webhookConfigured: ctx.sepayAdapter.webhookApiKeyConfigured,
    webhookApiKeyConfigured: ctx.sepayAdapter.webhookApiKeyConfigured,
    apiTokenConfigured: ctx.sepayAdapter.apiTokenConfigured,
    autoPollEnabled: ctx.config.sepay.autoPollEnabled,
    pollIntervalMs: ctx.config.sepay.pollIntervalMs,
    lastPollAt: pollerState.lastPollAt,
    lastPollError: pollerState.lastPollError,
    pendingVietQrCount,
    sampleQrImageUrl,
  };
}

export async function executeSimulateSePayWebhook(
  ctx: SePayAndReturnHelperContext,
  handleSePayWebhookFn: (
    rawBody: unknown,
    headers: SePayHeaderBag,
    correlationId: string,
    traceparent?: string,
  ) => Promise<SePayWebhookResponseDTO>,
  rawBody: unknown,
  correlationId: string,
  traceparent?: string,
): Promise<SimulateSePayWebhookResult> {
  if (isProductionRuntime(ctx.config.nodeEnv)) {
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

  const chargeTx = await ctx.findChargeTransaction({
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
      : buildSePayTransferContent(chargeTx.order_code, ctx.config.sepay.orderPrefix));
  const amountVnd = input.amountVnd ?? Number(chargeTx.amount_vnd);
  const vnTime = new Date(Date.now() + 7 * 60 * 60 * 1000);
  const transactionDate = vnTime.toISOString().slice(0, 19).replace('T', ' ');
  const simId = input.id ?? Math.floor(10_000_000 + Math.random() * 89_000_000);

  const sepayPayload: SePayWebhookPayloadDTO = {
    id: simId,
    gateway: input.gateway ?? ctx.config.sepay.bankCode,
    transactionDate,
    accountNumber: ctx.config.sepay.accountNo,
    subAccount: null,
    code: normalizeCompactOrderCode(chargeTx.order_code),
    content: transferContent,
    transferType: input.transferType ?? 'in',
    description: `BankAPINotify ${transferContent}`,
    transferAmount: amountVnd,
    accumulated: amountVnd,
    referenceCode: input.referenceCode ?? `FT${Date.now().toString().slice(-10)}`,
  };

  const result = await handleSePayWebhookFn(
    sepayPayload,
    {
      authorization: `Apikey ${ctx.sepayAdapter.webhookApiKey}`,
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

export async function executePaymentReturnVerification(
  ctx: SePayAndReturnHelperContext,
  rawQuery: Record<string, unknown>,
  correlationId: string,
  traceparent?: string,
  caller?: { userId?: string | null; guestSessionId?: string | null },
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
    return verifyVnpayReturnQuery(ctx, rawQuery, correlationId, traceparent);
  }
  if (hasMomo) {
    return verifyMomoReturnQuery(ctx, rawQuery, correlationId, traceparent);
  }

  const payosOrderCode = toSingleQueryValue(rawQuery.orderCode).trim();
  const payosLinkId = toSingleQueryValue(rawQuery.id).trim();
  if (payosOrderCode || payosLinkId) {
    return verifyPayOsReturnQuery(ctx, rawQuery, correlationId, traceparent, caller);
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

async function verifyVnpayReturnQuery(
  ctx: SePayAndReturnHelperContext,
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

  const sigValid = ctx.vnpayAdapter.verifySignature(rawQuery);
  if (!sigValid) {
    return {
      verified: false,
      paid: false,
      status: 'SIGNATURE_INVALID',
      orderCode,
      provider: PaymentProvider.VNPAY,
      amountVnd: parsedAmountVnd,
      message:
        'Chữ ký xác thực VNPay (HMAC-SHA512) không hợp lệ. Vui lòng không tin cậy liên kết này.',
      responseCode: responseCode ?? '97',
      transactionId: null,
      orderStatus: null,
    };
  }

  const chargeTx = orderCode ? await ctx.findChargeTransaction({ orderCode }) : null;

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
    responseCode === '00' && (transactionStatus === '' || transactionStatus === '00');

  const providerEventId = transactionNo
    ? `vnpay:${transactionNo}`
    : `vnpay:${chargeTx.order_code}:${payDate || responseCode || 'return'}`;

  const settled = await ctx.settleVerifiedProviderCallback({
    provider: PaymentProvider.VNPAY,
    providerEventId,
    chargeTx,
    providerTxId: transactionNo || providerEventId,
    amountVnd: expectedAmountVnd,
    nextTxStatus: isPaid ? PaymentTransactionStatus.SUCCEEDED : PaymentTransactionStatus.FAILED,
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
    status: finalPaid ? settled.status : responseCode === '24' ? 'CANCELLED' : 'FAILED',
    orderCode: chargeTx.order_code,
    provider: PaymentProvider.VNPAY,
    amountVnd: expectedAmountVnd,
    message: describeVnpayResponseCode(responseCode ?? ''),
    responseCode,
    transactionId: chargeTx.id,
    orderStatus: settled.orderStatus ?? null,
  };
}

async function verifyMomoReturnQuery(
  ctx: SePayAndReturnHelperContext,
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

  const sigValid = ctx.momoAdapter.verifyIpnSignature(rawQuery);
  if (!sigValid) {
    return {
      verified: false,
      paid: false,
      status: 'SIGNATURE_INVALID',
      orderCode,
      provider: PaymentProvider.MOMO,
      amountVnd: parsedAmountVnd,
      message:
        'Chữ ký xác thực MoMo (HMAC-SHA256) không hợp lệ. Giao dịch không được xác nhận.',
      responseCode: resultCode || 'INVALID_SIGNATURE',
      transactionId: null,
      orderStatus: null,
    };
  }

  const chargeTx = orderCode ? await ctx.findChargeTransaction({ orderCode }) : null;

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

  const settled = await ctx.settleVerifiedProviderCallback({
    provider: PaymentProvider.MOMO,
    providerEventId,
    chargeTx,
    providerTxId: transId || providerEventId,
    amountVnd: expectedAmountVnd,
    nextTxStatus: isPaid ? PaymentTransactionStatus.SUCCEEDED : PaymentTransactionStatus.FAILED,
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
    status: finalPaid ? settled.status : resultCode === '1006' ? 'CANCELLED' : 'FAILED',
    orderCode: chargeTx.order_code,
    provider: PaymentProvider.MOMO,
    amountVnd: expectedAmountVnd,
    message: describeMomoResultCode(resultCode, momoMsg),
    responseCode: resultCode || null,
    transactionId: chargeTx.id,
    orderStatus: settled.orderStatus ?? null,
  };
}

async function verifyPayOsReturnQuery(
  ctx: SePayAndReturnHelperContext,
  rawQuery: Record<string, unknown>,
  correlationId: string,
  traceparent?: string,
  caller?: { userId?: string | null; guestSessionId?: string | null },
): Promise<PaymentReturnVerificationDTO> {
  const orderCodeParam = toSingleQueryValue(rawQuery.orderCode).trim();
  const linkIdParam = toSingleQueryValue(rawQuery.id).trim();
  const statusParam = toSingleQueryValue(rawQuery.status).trim().toUpperCase();
  const cancelParam = toSingleQueryValue(rawQuery.cancel).trim().toLowerCase();
  const codeParam = toSingleQueryValue(rawQuery.code).trim() || null;

  const chargeTx = await ctx.findChargeTransaction({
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

  const rawMetaForAuth = parseJsonRecord(chargeTx.raw_payload_jsonb);
  const ownerUserId =
    typeof rawMetaForAuth?.userId === 'string' && rawMetaForAuth.userId.trim()
      ? rawMetaForAuth.userId.trim()
      : typeof rawMetaForAuth?.customerId === 'string' && rawMetaForAuth.customerId.trim()
        ? rawMetaForAuth.customerId.trim()
        : null;
  const ownerGuestId =
    typeof rawMetaForAuth?.guestSessionId === 'string' && rawMetaForAuth.guestSessionId.trim()
      ? rawMetaForAuth.guestSessionId.trim()
      : null;
  const signatureParam = toSingleQueryValue(rawQuery.signature ?? rawQuery.returnToken).trim();
  const signatureData: Record<string, unknown> = { ...rawQuery };
  delete signatureData.signature;
  delete signatureData.returnToken;
  const hasValidReturnSignature =
    Boolean(signatureParam) &&
    (ctx.payosAdapter.verifyWebhookSignature({
      data: signatureData,
      signature: signatureParam,
    }) ||
      verifyHmacSha256Signature(
        chargeTx.order_code,
        signatureParam,
        ctx.config.webhookSecrets.VIETQR,
      ));
  const hasMatchedProviderLinkId =
    Boolean(linkIdParam) &&
    Boolean(chargeTx.provider_tx_id) &&
    linkIdParam === chargeTx.provider_tx_id;
  const callerUserId = caller?.userId?.trim() || null;
  const callerGuestId = caller?.guestSessionId?.trim() || null;
  const hasOwnerRecord = Boolean(ownerUserId || ownerGuestId);
  const callerMatchesOwner = Boolean(
    (ownerUserId && callerUserId && ownerUserId === callerUserId) ||
      (ownerGuestId && callerGuestId && ownerGuestId === callerGuestId),
  );
  const callerAuthorized =
    hasValidReturnSignature ||
    hasMatchedProviderLinkId ||
    (hasOwnerRecord ? callerMatchesOwner : caller === undefined);

  if (!callerAuthorized) {
    return {
      verified: false,
      paid: false,
      status: 'UNAUTHORIZED',
      orderCode: orderCodeParam || null,
      provider: PaymentProvider.VIETQR,
      amountVnd: null,
      message: 'Không có quyền truy cập thông tin giao dịch thanh toán này.',
      responseCode: '403',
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

  if (ctx.payosAdapter.isLiveConfigured && chargeTx.status === PaymentTransactionStatus.PENDING) {
    const rawMeta = parseJsonRecord(chargeTx.raw_payload_jsonb);
    const lookupId =
      chargeTx.provider_tx_id ||
      linkIdParam ||
      (rawMeta?.payosOrderCode ? String(rawMeta.payosOrderCode) : '');
    if (lookupId) {
      const liveStatus = await ctx.payosAdapter.fetchLivePaymentStatus(lookupId);
      if (liveStatus.ok && liveStatus.status === 'PAID' && liveStatus.amountPaid >= amountVnd) {
        const settled = await ctx.settleVerifiedProviderCallback({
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

  if (
    ctx.sepayAdapter.apiTokenConfigured &&
    chargeTx.status === PaymentTransactionStatus.PENDING
  ) {
    await ctx.syncPendingSePayTransactions(correlationId, traceparent);
    const updatedTx = await ctx.findChargeTransaction({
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

export async function executeDevSimulateWebhook(
  ctx: SePayAndReturnHelperContext,
  rawBody: unknown,
  correlationId: string,
  traceparent?: string,
): Promise<DevSimulateWebhookResult> {
  if (isProductionRuntime(ctx.config.nodeEnv)) {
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

  const chargeTx = await ctx.findChargeTransaction({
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
  const secret = ctx.config.webhookSecrets[resolvedProvider];
  const signature = computeHmacSha256Hex(rawJson, secret);

  const result = await ctx.processPaymentWebhook(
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
