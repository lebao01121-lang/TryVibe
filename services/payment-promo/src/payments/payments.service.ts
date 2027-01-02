import { randomUUID } from 'node:crypto';
import {
  HttpStatus,
  Inject,
  Injectable,
  Optional,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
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
  type PaymentRefundRecordDTO,
  type PaymentTransactionAdminDTO,
  type PaymentWebhookLogDTO,
  type PnlWaterfallDailyPointDto,
  toIso,
  type PnlWaterfallResponse,
  type SePaySyncResultDTO,
} from '@atelier/contracts';
import {
  consumeEventIdempotently,
  insertOutboxEvent,
  tryClaimProcessedEvent,
  type AtelierDbExecutor,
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
  buildSePayTransferContent,
  normalizeCompactOrderCode,
  resolveSePayBankMeta,
  type SePayHeaderBag,
} from './adapters/sepay.adapter';
import { VnpayAdapter } from './adapters/vnpay.adapter';
import {
  normalizeWebhookProviderParam,
  verifyHmacSha256Signature,
  VIETQR_STANDARD,
} from './payment-helpers';
import {
  computeGatewayFeeVnd,
  executeCheckSePayOrderStatus,
  executeDevSimulateWebhook,
  executeGetSePayConfigStatus,
  executePaymentReturnVerification,
  executeSePayWebhook,
  executeSimulateSePayWebhook,
  executeSyncPendingSePayTransactions,
  ExtendedCreateIntentSchema,
  FlexibleRefundRequestSchema,
  FlexibleWebhookBodySchema,
  mapTransactionToIntentDto,
  mapTransactionView,
  maskSignature,
  parseJsonRecord,
  UUID_REGEX,
  type AdminPaymentTransactionsListResult,
  type AdminPaymentWebhooksListResult,
  type DevSimulateWebhookResult,
  type PaymentOpsMetrics,
  type PaymentPnlSourceResult,
  type PaymentReturnVerificationDTO,
  type PaymentTransactionRow,
  type PaymentTransactionView,
  type ProcessedWebhookRow,
  type RichPaymentIntentResponseDTO,
  type RichRefundResponseDTO,
  type RichSePayConfigStatusDTO,
  type RichSePayOrderStatusDTO,
  type SePayAndReturnHelperContext,
  type SePayWebhookResponseDTO,
  type SimulateSePayWebhookResult,
  type VnpayIpnResponseDTO,
  type WebhookProcessResult,
} from './payment-sepay-poller.helper';

export {
  computeGatewayFeeVnd,
  type AdminPaymentTransactionsListResult,
  type AdminPaymentWebhooksListResult,
  type DevSimulateWebhookResult,
  type PaymentOpsMetrics,
  type PaymentPnlSourceResult,
  type PaymentReturnVerificationDTO,
  type PaymentTransactionView,
  type RichPaymentIntentResponseDTO,
  type RichRefundResponseDTO,
  type RichSePayConfigStatusDTO,
  type RichSePayOrderStatusDTO,
  type SePayWebhookResponseDTO,
  type SimulateSePayWebhookResult,
  type VnpayIpnResponseDTO,
  type WebhookProcessResult,
} from './payment-sepay-poller.helper';

/** A gateway call gives up after about 20 seconds, so a refund still open after this long has lost its sender. */
const REFUND_IN_FLIGHT_MS = 5 * 60_000;

@Injectable()
export class PaymentsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = createLogger(SERVICE_NAME);
  private sepayPollTimer: ReturnType<typeof setInterval> | null = null;
  private readonly sepayPollerState: {
    inFlight: boolean;
    lastPollAt: string | null;
    lastPollError: string | null;
  } = {
    inFlight: false,
    lastPollAt: null,
    lastPollError: null,
  };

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
    this.reconcileSePayAutoPoller();
  }

  reconcileSePayAutoPoller(): void {
    const shouldPoll = Boolean(
      this.sepayAdapter.apiTokenConfigured &&
        this.config.sepay.isLiveConfigured &&
        this.config.sepay.autoPollEnabled &&
        this.config.nodeEnv !== 'test' &&
        !process.env.VITEST &&
        process.env.NODE_ENV !== 'test',
    );

    if (!shouldPoll) {
      if (this.sepayPollTimer) {
        clearInterval(this.sepayPollTimer);
        this.sepayPollTimer = null;
      }
      return;
    }

    if (!this.sepayPollTimer) {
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
    if (this.sepayPollerState.inFlight || !this.sepayAdapter.apiTokenConfigured) {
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
      this.sepayPollerState.lastPollError =
        error instanceof Error ? error.message : String(error);
      this.logger.warn(
        { err: this.sepayPollerState.lastPollError },
        'SePay scheduled background poll failed',
      );
    }
  }

  private buildSePayHelperContext(): SePayAndReturnHelperContext {
    return {
      db: this.db,
      config: this.config,
      sepayAdapter: this.sepayAdapter,
      payosAdapter: this.payosAdapter,
      vnpayAdapter: this.vnpayAdapter,
      momoAdapter: this.momoAdapter,
      orderTaxClient: this.orderTaxClient,
      resolveActiveVietQrProvider: () => this.resolveActiveVietQrProvider(),
      findChargeTransaction: (lookup) => this.findChargeTransaction(lookup),
      logInvalidSignatureWebhook: (params) => this.logInvalidSignatureWebhook(params),
      settleVerifiedProviderCallback: (params) => this.settleVerifiedProviderCallback(params),
      syncPendingSePayTransactions: (corr, trace) =>
        this.syncPendingSePayTransactions(corr, trace),
      processPaymentWebhook: (prov, rawText, sig, body, corr, trace) =>
        this.processPaymentWebhook(prov, rawText, sig, body, corr, trace),
    };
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

  private mapTransactionToIntentDto(row: PaymentTransactionRow): RichPaymentIntentResponseDTO {
    return mapTransactionToIntentDto(this.config, row);
  }

  private mapTransactionView = mapTransactionView;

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
    const intentGuestSessionId = input.guestSessionId?.trim() || null;
    const rawMeta: Record<string, unknown> = {
      returnUrl,
      ...(intentOwnerId ? { userId: intentOwnerId, customerId: intentOwnerId } : {}),
      ...(intentGuestSessionId ? { guestSessionId: intentGuestSessionId } : {}),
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

          await this.redeemLockedVouchers(txDb, input.orderId);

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
      : await this.db.transaction(async (txDb) => {
          const intentIns = await txDb.query<PaymentTransactionRow>(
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
          );
          const row = intentIns.rows[0] ?? null;
          // COD has no payment step that would redeem the voucher later, so its 15-minute lock would run out.
          if (row && input.provider === PaymentProvider.COD) {
            await this.redeemLockedVouchers(txDb, input.orderId);
          }
          return row;
        });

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

  /** Marks the vouchers an order locked as used, so the 15-minute lock can no longer give them back. */
  private async redeemLockedVouchers(db: AtelierDbExecutor, orderId: string): Promise<void> {
    await db.query(
      `UPDATE voucher_redemptions SET status = 'REDEEMED' WHERE order_id = $1 AND status = 'LOCKED'`,
      [orderId],
    );
    await db.query(
      `UPDATE voucher_code_pools SET status = 'REDEEMED', redeemed_at = NOW() WHERE redeemed_order_id = $1 AND status = 'LOCKED'`,
      [orderId],
    );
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
    const isPaid = nextTxStatus === PaymentTransactionStatus.SUCCEEDED;
    // MoMo reuses one transaction id for "processing" and "paid", so a failure must not use up the id of the payment.
    const webhookLogId = isPaid ? providerEventId : `failed:${providerEventId}`.slice(0, 128);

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
          webhookLogId,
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

      // Only a bank transfer can be made twice; the gateways pay one order at most once.
      const extraTransfer =
        alreadySettled &&
        isPaid &&
        providerEventId.startsWith('sepay:') &&
        lockedTx.provider_tx_id !== providerTxId;
      if (extraTransfer) {
        await txDb.query(
          `UPDATE processed_webhooks SET status = 'DUPLICATE_PAYMENT' WHERE provider = $1 AND provider_event_id = $2`,
          [provider, webhookLogId],
        );
      }

      // Money that arrives after a "failed" or "expired" notice still counts as paid.
      if (alreadySettled || (lockedTx.status !== PaymentTransactionStatus.PENDING && !isPaid)) {
        return {
          processed: false,
          extraTransfer,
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
        WHERE id = $1 AND status = $8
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
          lockedTx.status,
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
        await this.redeemLockedVouchers(txDb, lockedTx.order_id);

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

    if (txOutcome.extraTransfer) {
      const receivedVnd = Number(rawPayloadObj.receivedAmountVnd ?? amountVnd);
      this.logger.warn(
        { orderCode: chargeTx.order_code, providerEventId, receivedVnd, correlationId },
        'Customer transferred again for an order that was already paid; the extra money has to be returned',
      );
      await this.emitRealtimePaymentUpdateFallback(
        {
          event: 'payment:late-alert',
          orderId: chargeTx.order_id,
          orderCode: chargeTx.order_code,
          status: txOutcome.currentStatus,
          provider,
          providerTransactionId: providerTxId,
          amountVnd: receivedVnd,
          paidAt,
          message: `Đơn đã được thanh toán trước đó, nên khoản chuyển thêm ${receivedVnd.toLocaleString('vi-VN')}₫ đang chờ cửa hàng hoàn lại cho bạn.`,
        },
        correlationId,
        traceparent,
      );
    }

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
      message?: string;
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
            message: payload.message,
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

  async handleSePayWebhook(
    rawBody: unknown,
    headers: SePayHeaderBag,
    correlationId: string,
    traceparent?: string,
  ): Promise<SePayWebhookResponseDTO> {
    return executeSePayWebhook(
      this.buildSePayHelperContext(),
      rawBody,
      headers,
      correlationId,
      traceparent,
    );
  }

  async syncPendingSePayTransactions(
    correlationId: string,
    traceparent?: string,
  ): Promise<SePaySyncResultDTO> {
    return executeSyncPendingSePayTransactions(
      this.buildSePayHelperContext(),
      this.sepayPollerState,
      correlationId,
      traceparent,
    );
  }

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
    return executeCheckSePayOrderStatus(
      this.buildSePayHelperContext(),
      orderCode,
      correlationId,
      traceparent,
      callerContext,
    );
  }

  async getSePayConfigStatus(): Promise<RichSePayConfigStatusDTO> {
    return executeGetSePayConfigStatus(this.buildSePayHelperContext(), this.sepayPollerState);
  }

  async simulateSePayWebhook(
    rawBody: unknown,
    correlationId: string,
    traceparent?: string,
  ): Promise<SimulateSePayWebhookResult> {
    return executeSimulateSePayWebhook(
      this.buildSePayHelperContext(),
      (body, headers, corr, trace) => this.handleSePayWebhook(body, headers, corr, trace),
      rawBody,
      correlationId,
      traceparent,
    );
  }

  async handlePaymentReturn(
    rawQuery: Record<string, unknown>,
    correlationId: string,
    traceparent?: string,
    caller?: { userId?: string | null; guestSessionId?: string | null },
  ): Promise<PaymentReturnVerificationDTO> {
    return executePaymentReturnVerification(
      this.buildSePayHelperContext(),
      rawQuery,
      correlationId,
      traceparent,
      caller,
    );
  }

  async devSimulateWebhook(
    rawBody: unknown,
    correlationId: string,
    traceparent?: string,
  ): Promise<DevSimulateWebhookResult> {
    return executeDevSimulateWebhook(
      this.buildSePayHelperContext(),
      rawBody,
      correlationId,
      traceparent,
    );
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
        // A return is refunded once: its own key also matches a refund staff already made by hand for it.
        const existingRefundRes = await txDb.query<PaymentTransactionRow>(
          `
          SELECT * FROM payment_transactions
          WHERE tx_type = 'REFUND' AND status <> 'FAILED'
            AND (idempotency_key = $1 OR 'rma-refund:' || (raw_payload_jsonb->>'rmaId') = $1)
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
            const rawPendingMeta = parseJsonRecord(existingRefund.raw_payload_jsonb);
            if (!rawPendingMeta?.pendingManualPayout) {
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
      }

      const pendingManualRes = await txDb.query<PaymentTransactionRow>(
        `
        SELECT * FROM payment_transactions
        WHERE order_id = $1 AND tx_type = 'REFUND' AND status = 'PENDING'
          AND COALESCE((raw_payload_jsonb->>'pendingManualPayout')::boolean, FALSE) = TRUE
          AND amount_vnd = $2
        ORDER BY created_at ASC
        LIMIT 1
        FOR UPDATE
        `,
        [lockedCharge.order_id, input.amountVnd],
      );
      const adoptablePendingManual = pendingManualRes.rows[0] ?? null;

      const reservedOrRefundedRes = await txDb.query<{ refunded_total: string | number | bigint }>(
        `
        SELECT COALESCE(SUM(amount_vnd), 0) AS refunded_total
        FROM payment_transactions
        WHERE order_id = $1 AND tx_type = 'REFUND'
          AND (
            status = 'SUCCEEDED'
            OR (status = 'PENDING' AND COALESCE((raw_payload_jsonb->>'pendingManualPayout')::boolean, FALSE) = FALSE)
          )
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

      const isFullRefundHint = alreadyRefundedVnd + input.amountVnd >= originalAmountVnd;
      let refundId = adoptablePendingManual?.id ?? randomUUID();
      if (adoptablePendingManual) {
        await txDb.query(
          `
          UPDATE payment_transactions
          SET raw_payload_jsonb = COALESCE(raw_payload_jsonb, '{}'::jsonb) || $2::jsonb
          WHERE id = $1 AND status = 'PENDING'
          `,
          [
            refundId,
            JSON.stringify({
              pendingManualPayout: false,
              manualCompletionReason: input.reason,
              phase: 'PHASE_1_MANUAL_SETTLE',
            }),
          ],
        );
      } else {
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
        refundId = pendingIns.rows[0]!.id;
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

    const providerRefund = await this.invokeProviderRefundSafely(
      lockedCharge,
      input.amountVnd,
      isFullRefundHint,
      input.reason,
      clientIp ?? null,
    );

    if (!providerRefund.ok) {
      const failedIdemKey = `failed:${refundId.slice(0, 8)}:${idempotencyKey}`.slice(0, 128);
      await this.db.transaction(async (txDb) => {
        await txDb.query(`SELECT id FROM payment_transactions WHERE id = $1 FOR UPDATE`, [lockedCharge.id]);
        await txDb.query(`SELECT id FROM payment_transactions WHERE id = $1 FOR UPDATE`, [refundId]);
        await txDb.query(
          `UPDATE payment_transactions
           SET status = 'FAILED', idempotency_key = $2, signature_verified = FALSE,
               raw_payload_jsonb = $3::jsonb, paid_at = NULL
           WHERE id = $1 AND status = 'PENDING'`,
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

    const phase2 = await this.finalizeSucceededRefundTx({
      fallbackCharge: lockedCharge,
      originalAmountVnd,
      refundId,
      amountVnd: input.amountVnd,
      providerRefundTxId,
      refundedAt,
      rmaId: input.rmaId ?? null,
      reason: input.reason,
      correlationId: `refund:${refundId}`,
      replaceRawPayload: {
        reason: input.reason,
        rmaId: input.rmaId ?? null,
        originalChargeId: lockedCharge.id,
        fullRefund: isFullRefundHint,
        providerMode: providerRefund.mode,
        providerCode: providerRefund.providerCode,
        providerMessage: providerRefund.message,
        rawProviderResponse: providerRefund.rawResponse ?? null,
      },
    });

    await this.issueRefundVoucherNonFatal(
      {
        orderId: lockedCharge.order_id,
        orderCode: lockedCharge.order_code,
        paymentTxId: refundId,
        rmaId: input.rmaId && UUID_REGEX.test(input.rmaId) ? input.rmaId : null,
        amountVnd: input.amountVnd,
        paymentMethod: lockedCharge.provider,
        paidAt: refundedAt,
        providerTxId: providerRefundTxId,
        reason: input.reason,
      },
      `refund:${refundId}`,
    );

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

  private async invokeProviderRefundSafely(
    chargeTx: PaymentTransactionRow,
    amountVnd: number,
    isFullRefundHint: boolean,
    reason: string,
    clientIp: string | null,
  ): Promise<ProviderRefundResult> {
    try {
      return await this.executeProviderRefund(
        chargeTx,
        amountVnd,
        isFullRefundHint,
        reason,
        clientIp,
      );
    } catch (gatewayErr: unknown) {
      return {
        ok: false,
        mode: 'LIVE',
        providerRefundId: null,
        providerCode: 'GATEWAY_EXCEPTION',
        message: gatewayErr instanceof Error ? gatewayErr.message : String(gatewayErr),
        rawResponse: null,
      };
    }
  }

  private async finalizeSucceededRefundTx(params: {
    fallbackCharge: PaymentTransactionRow;
    originalAmountVnd: number;
    refundId: string;
    amountVnd: number;
    providerRefundTxId: string;
    refundedAt: string;
    rmaId: string | null;
    reason: string;
    correlationId: string;
    setNetSettled?: boolean;
    replaceRawPayload?: Record<string, unknown>;
    mergeRawPayload?: Record<string, unknown>;
  }): Promise<{
    beforeChargeStatus: PaymentTransactionStatus;
    nextChargeStatus: PaymentTransactionStatus;
    totalRefundedAfter: number;
    netRefundableAfter: number;
  }> {
    return this.db.transaction(async (txDb) => {
      const chargeLockRes = await txDb.query<PaymentTransactionRow>(
        `SELECT * FROM payment_transactions WHERE id = $1 FOR UPDATE`,
        [params.fallbackCharge.id],
      );
      const lockedChargeNow = chargeLockRes.rows[0] ?? params.fallbackCharge;
      await txDb.query(`SELECT id FROM payment_transactions WHERE id = $1 FOR UPDATE`, [
        params.refundId,
      ]);

      if (params.replaceRawPayload) {
        await txDb.query(
          `UPDATE payment_transactions
           SET status = 'SUCCEEDED', provider_tx_id = $2, signature_verified = TRUE,
               raw_payload_jsonb = $3::jsonb, paid_at = $4
           WHERE id = $1 AND status = 'PENDING'`,
          [
            params.refundId,
            params.providerRefundTxId,
            JSON.stringify({ ...params.replaceRawPayload, originalChargeId: lockedChargeNow.id }),
            params.refundedAt,
          ],
        );
      } else {
        await txDb.query(
          `UPDATE payment_transactions
           SET status = 'SUCCEEDED', net_settled_vnd = $2, provider_tx_id = $3,
               signature_verified = TRUE,
               raw_payload_jsonb = COALESCE(raw_payload_jsonb, '{}'::jsonb) || $4::jsonb,
               paid_at = $5::timestamptz
           WHERE id = $1 AND status = 'PENDING'`,
          [
            params.refundId,
            params.setNetSettled ? -params.amountVnd : null,
            params.providerRefundTxId,
            JSON.stringify(params.mergeRawPayload ?? {}),
            params.refundedAt,
          ],
        );
      }

      const succeededSumRes = await txDb.query<{ refunded_total: string | number | bigint }>(
        `SELECT COALESCE(SUM(amount_vnd), 0) AS refunded_total
         FROM payment_transactions
         WHERE order_id = $1 AND tx_type = 'REFUND' AND status = 'SUCCEEDED'`,
        [lockedChargeNow.order_id],
      );
      const totalRefundedAfter = Number(succeededSumRes.rows[0]?.refunded_total ?? 0);
      const netRefundableAfter = Math.max(0, params.originalAmountVnd - totalRefundedAfter);
      const isFullRefundActual = totalRefundedAfter >= params.originalAmountVnd;
      const nextChargeStatus = isFullRefundActual
        ? PaymentTransactionStatus.REFUNDED
        : lockedChargeNow.status;

      if (isFullRefundActual) {
        await txDb.query(`UPDATE payment_transactions SET status = 'REFUNDED' WHERE id = $1`, [
          lockedChargeNow.id,
        ]);
      }

      await insertOutboxEvent(txDb, {
        eventId: `payment.refunded:${params.refundId}`,
        eventType: 'payment.refunded',
        routingKey: 'payment.refunded',
        aggregateType: 'payment',
        aggregateId: lockedChargeNow.order_id,
        correlationId: params.correlationId,
        payload: {
          refundId: params.refundId,
          originalChargeId: lockedChargeNow.id,
          orderId: lockedChargeNow.order_id,
          orderCode: lockedChargeNow.order_code,
          rmaId: params.rmaId,
          provider: lockedChargeNow.provider,
          providerRefundId: params.providerRefundTxId,
          amountVnd: params.amountVnd,
          totalRefundedVnd: totalRefundedAfter,
          netRefundableVnd: netRefundableAfter,
          fullRefund: isFullRefundActual,
          reason: params.reason,
          refundedAt: params.refundedAt,
        },
      });

      return {
        beforeChargeStatus: lockedChargeNow.status,
        nextChargeStatus,
        totalRefundedAfter,
        netRefundableAfter,
      };
    });
  }

  private async issueRefundVoucherNonFatal(
    params: {
      orderId: string;
      orderCode: string;
      paymentTxId: string | null;
      rmaId?: string | null;
      amountVnd: number;
      paymentMethod: string;
      paidAt: string;
      providerTxId?: string;
      buyerEmail?: string | null;
      buyerPhone?: string | null;
      reason?: string;
      items?: Array<{
        orderItemId?: string;
        skuCode?: string;
        productName: string;
        qty: number;
        unitPriceVnd: number;
        lineTotalVnd: number;
      }>;
    },
    correlationId: string,
  ): Promise<void> {
    if (!this.receiptsService) return;
    await this.receiptsService
      .issueReceipt(
        {
          ...params,
          receiptType: ReceiptType.REFUND_VOUCHER,
        },
        correlationId,
      )
      .catch((err: unknown) => {
        this.logger.warn(
          {
            orderCode: params.orderCode,
            paymentTxId: params.paymentTxId,
            err: err instanceof Error ? err.message : String(err),
          },
          'Non-fatal error issuing REFUND_VOUCHER receipt',
        );
      });
  }

  private async autoAdjustEInvoiceForRefundNonFatal(
    params: Parameters<EInvoiceService['autoAdjustForRmaRefund']>[0] & { actorId: string },
    correlationId: string,
  ): Promise<void> {
    if (!this.einvoiceService) return;
    await this.einvoiceService
      .autoAdjustForRmaRefund(params, {
        actorId: params.actorId,
        actorRole: 'SYSTEM',
        correlationId,
      })
      .catch((err: unknown) => {
        this.logger.warn(
          {
            orderId: params.orderId,
            rmaId: params.rmaId,
            err: err instanceof Error ? err.message : String(err),
          },
          'Non-fatal error auto-issuing ADJUSTMENT_DECREASE E-Invoice on refund',
        );
      });
  }

  // ============================================================================
  // Stage 5: Idempotent Domain Event Consumers (B2 Paid-Cancel Refund, B3 COD, RMA)
  // ============================================================================

  /** A refund calls the gateway outside any transaction, so its event is only marked as done afterwards. */
  private async isEventProcessed(eventId: string): Promise<boolean> {
    const res = await this.db.query(
      `SELECT 1 FROM processed_events WHERE consumer_group = 'payment-promo' AND event_id = $1`,
      [eventId],
    );
    return res.rows.length > 0;
  }

  private async executeOutboxGatewayRefund(params: {
    orderId: string;
    requestedAmountVnd: number;
    refundIdempotencyKey: string;
    reason: string;
    rmaId?: string | null;
    extraMeta: Record<string, unknown>;
    correlationId: string;
  }): Promise<{
    refunded: boolean;
    pendingManual: boolean;
    refundTxId: string | null;
    refundAmountVnd: number;
  }> {
    const phase1 = await this.db.transaction(async (tx) => {
      const chargeRes = await tx.query<PaymentTransactionRow>(
        `SELECT * FROM payment_transactions
         WHERE order_id = $1 AND tx_type = 'CHARGE'
         ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
        [params.orderId],
      );
      const existingRefundRes = await tx.query<PaymentTransactionRow>(
        `SELECT * FROM payment_transactions
         WHERE tx_type = 'REFUND' AND status <> 'FAILED'
           AND (idempotency_key = $1 OR ($2::text IS NOT NULL AND raw_payload_jsonb->>'rmaId' = $2))
         LIMIT 1`,
        [params.refundIdempotencyKey, params.rmaId ?? null],
      );
      const existingRefund = existingRefundRes.rows[0];
      if (existingRefund) {
        // No outcome saved yet: either the gateway is being called right now, or that attempt died halfway.
        const outcomeUnknown =
          existingRefund.status === PaymentTransactionStatus.PENDING &&
          !parseJsonRecord(existingRefund.raw_payload_jsonb)?.pendingManualPayout;
        if (outcomeUnknown) {
          if (Date.now() - new Date(existingRefund.created_at).getTime() < REFUND_IN_FLIGHT_MS) {
            throw new PaymentApiException(
              HttpStatus.CONFLICT,
              ErrorCode.CONFLICT,
              'Khoản hoàn tiền này đang được xử lý, hệ thống sẽ kiểm tra lại sau. / Refund is still in progress.',
              { refundId: existingRefund.id },
            );
          }
          // The money may already have left, so a person checks the gateway instead of us paying twice.
          await tx.query(
            `UPDATE payment_transactions
             SET raw_payload_jsonb = COALESCE(raw_payload_jsonb, '{}'::jsonb) || $2::jsonb
             WHERE id = $1`,
            [
              existingRefund.id,
              JSON.stringify({
                pendingManualPayout: true,
                providerMessage: 'Không rõ kết quả: kiểm tra trên cổng thanh toán trước khi hoàn lại.',
              }),
            ],
          );
        }
        return {
          action: 'EXISTING' as const,
          pendingManual: outcomeUnknown,
          refundTxId: existingRefund.id,
          refundAmountVnd: Number(existingRefund.amount_vnd ?? 0),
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
        return { action: 'NOOP' as const };
      }

      const refundedRes = await tx.query<{
        reserved_total: string | number | bigint;
        succeeded_total: string | number | bigint;
      }>(
        `SELECT
           COALESCE(SUM(amount_vnd) FILTER (WHERE status IN ('PENDING', 'SUCCEEDED')), 0) AS reserved_total,
           COALESCE(SUM(amount_vnd) FILTER (WHERE status = 'SUCCEEDED'), 0) AS succeeded_total
         FROM payment_transactions
         WHERE order_id = $1 AND tx_type = 'REFUND'`,
        [params.orderId],
      );
      const alreadyReservedOrRefunded = Number(refundedRes.rows[0]?.reserved_total ?? 0);
      const alreadySucceeded = Number(refundedRes.rows[0]?.succeeded_total ?? 0);
      const chargeAmountVnd = Number(chargeTx.amount_vnd);
      const netRefundable = Math.max(0, chargeAmountVnd - alreadyReservedOrRefunded);
      const refundAmountVnd = Math.min(netRefundable, params.requestedAmountVnd);
      if (refundAmountVnd <= 0) {
        return { action: 'NOOP' as const };
      }

      const refundTxId = randomUUID();
      const isFullRefundHint = alreadySucceeded + refundAmountVnd >= chargeAmountVnd;
      await tx.query(
        `INSERT INTO payment_transactions (
           id, order_id, order_code, provider, tx_type, amount_vnd,
           gateway_fee_vnd, net_settled_vnd, status,
           provider_tx_id, idempotency_key, signature_verified,
           raw_payload_jsonb, paid_at
         ) VALUES ($1, $2, $3, $4, 'REFUND', $5, 0, NULL, 'PENDING', NULL, $6, FALSE, $7::jsonb, NULL)`,
        [
          refundTxId,
          chargeTx.order_id,
          chargeTx.order_code,
          chargeTx.provider,
          refundAmountVnd,
          params.refundIdempotencyKey,
          JSON.stringify({
            ...params.extraMeta,
            originalChargeId: chargeTx.id,
            reason: params.reason,
            fullRefund: isFullRefundHint,
            phase: 'OUTBOX_PHASE_1_PENDING',
            correlationId: params.correlationId,
          }),
        ],
      );

      return {
        action: 'EXECUTE' as const,
        chargeTx,
        chargeAmountVnd,
        refundTxId,
        refundAmountVnd,
        isFullRefundHint,
      };
    });

    if (phase1.action === 'EXISTING') {
      return {
        refunded: false,
        pendingManual: phase1.pendingManual,
        refundTxId: phase1.refundTxId,
        refundAmountVnd: phase1.refundAmountVnd,
      };
    }
    if (phase1.action === 'NOOP') {
      return { refunded: false, pendingManual: false, refundTxId: null, refundAmountVnd: 0 };
    }

    const providerRefund = await this.invokeProviderRefundSafely(
      phase1.chargeTx,
      phase1.refundAmountVnd,
      phase1.isFullRefundHint,
      params.reason,
      null,
    );

    const requiresManualPayout = !providerRefund.ok || Boolean(providerRefund.pendingManualPayout);
    const providerRefundId =
      providerRefund.providerRefundId ??
      (requiresManualPayout
        ? `PENDING-REF-${phase1.refundTxId.slice(0, 8).toUpperCase()}`
        : `REF-${phase1.refundTxId.slice(0, 8).toUpperCase()}`);

    if (requiresManualPayout) {
      await this.db.transaction(async (tx) => {
        await tx.query(`SELECT id FROM payment_transactions WHERE id = $1 FOR UPDATE`, [
          phase1.chargeTx.id,
        ]);
        await tx.query(`SELECT id FROM payment_transactions WHERE id = $1 FOR UPDATE`, [
          phase1.refundTxId,
        ]);
        await tx.query(
          `UPDATE payment_transactions
           SET status = 'PENDING', provider_tx_id = $2, signature_verified = FALSE,
               raw_payload_jsonb = COALESCE(raw_payload_jsonb, '{}'::jsonb) || $3::jsonb,
               paid_at = NULL
           WHERE id = $1 AND status = 'PENDING'`,
          [
            phase1.refundTxId,
            providerRefundId,
            JSON.stringify({
              pendingManualPayout: true,
              providerMode: providerRefund.mode,
              providerCode: providerRefund.providerCode,
              providerMessage: providerRefund.message,
              rawProviderResponse: providerRefund.rawResponse ?? null,
            }),
          ],
        );
      });
    } else {
      await this.finalizeSucceededRefundTx({
        fallbackCharge: phase1.chargeTx,
        originalAmountVnd: phase1.chargeAmountVnd,
        refundId: phase1.refundTxId,
        amountVnd: phase1.refundAmountVnd,
        providerRefundTxId: providerRefundId,
        refundedAt: new Date().toISOString(),
        rmaId: params.rmaId ?? null,
        reason: params.reason,
        correlationId: params.correlationId,
        setNetSettled: true,
        mergeRawPayload: {
          pendingManualPayout: false,
          providerMode: providerRefund.mode,
          providerCode: providerRefund.providerCode,
          providerMessage: providerRefund.message,
          rawProviderResponse: providerRefund.rawResponse ?? null,
        },
      });
    }

    return {
      refunded: !requiresManualPayout,
      pendingManual: requiresManualPayout,
      refundTxId: phase1.refundTxId,
      refundAmountVnd: phase1.refundAmountVnd,
    };
  }

  /**
   * B2 Consumer: Receives `order.cancelled_paid` via RabbitMQ/Outbox and idempotently
   * executes a real gateway refund (or books a PENDING manual-payout refund for live SePay/bank transfer).
   */
  async handleOrderCancelledPaidEvent(
    eventId: string,
    rawPayload: unknown,
    correlationId = 'outbox-consumer',
  ): Promise<{
    processed: boolean;
    duplicate: boolean;
    refunded: boolean;
    pendingManual?: boolean;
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
    if (await this.isEventProcessed(eventId)) {
      return {
        processed: false,
        duplicate: true,
        refunded: false,
        refundTxId: null,
        refundAmountVnd: 0,
      };
    }

    const refundOutcome = await this.executeOutboxGatewayRefund({
      orderId: payload.orderId,
      requestedAmountVnd: payload.refundAmountVnd,
      refundIdempotencyKey: `cancel-refund:${payload.orderId}`,
      reason: payload.reason ?? 'Hủy đơn hàng đã thanh toán',
      extraMeta: {
        source: EVENT_NAMES.ORDER_CANCELLED_PAID,
        eventId,
        cancelledBy: payload.cancelledBy ?? null,
        cancelledAt: payload.cancelledAt,
      },
      correlationId,
    });

    if (refundOutcome.refunded && refundOutcome.refundTxId) {
      await this.issueRefundVoucherNonFatal(
        {
          orderId: payload.orderId,
          orderCode: payload.orderCode,
          paymentTxId: refundOutcome.refundTxId,
          amountVnd: refundOutcome.refundAmountVnd,
          paymentMethod: payload.provider ?? 'VIETQR',
          paidAt: payload.cancelledAt,
          reason: payload.reason,
        },
        correlationId,
      );
      await this.autoAdjustEInvoiceForRefundNonFatal(
        {
          orderId: payload.orderId,
          orderCode: payload.orderCode,
          rmaId: refundOutcome.refundTxId,
          refundAmountVnd: refundOutcome.refundAmountVnd,
          isPartialRefund: false,
          reason: payload.reason ?? 'Hủy đơn hàng đã thanh toán',
          actorId: payload.cancelledBy ?? 'SYSTEM_ORDER_CANCEL',
        },
        correlationId,
      );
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

    await tryClaimProcessedEvent(this.db, 'payment-promo', eventId);
    return {
      processed: true,
      duplicate: false,
      refunded: refundOutcome.refunded,
      pendingManual: refundOutcome.pendingManual,
      refundTxId: refundOutcome.refundTxId,
      refundAmountVnd: refundOutcome.refundAmountVnd,
    };
  }

  /**
   * Stage 6 Partial Item Cancel Consumer: Receives `order.item_cancelled_paid` via Outbox/RabbitMQ
   * and idempotently executes a partial gateway refund (or books PENDING manual payout for live SePay).
   */
  async handleOrderItemCancelledPaidEvent(
    eventId: string,
    rawPayload: unknown,
    correlationId = 'outbox-consumer',
  ): Promise<{
    processed: boolean;
    duplicate: boolean;
    refunded: boolean;
    pendingManual?: boolean;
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
    if (await this.isEventProcessed(eventId)) {
      return {
        processed: false,
        duplicate: true,
        refunded: false,
        refundTxId: null,
        refundAmountVnd: 0,
      };
    }

    const expectedPrefix = `order.item_cancelled_paid:${payload.orderId}:${payload.orderItemId}:`;
    const cumulativeSuffix = eventId.startsWith(expectedPrefix)
      ? eventId.slice(expectedPrefix.length) || String(payload.cancelledQty)
      : String(payload.cancelledQty);
    const refundIdempotencyKey = `item-cancel-refund:${payload.orderId}:${payload.orderItemId}:${cumulativeSuffix}`;

    const refundOutcome = await this.executeOutboxGatewayRefund({
      orderId: payload.orderId,
      requestedAmountVnd: payload.refundAmountVnd,
      refundIdempotencyKey,
      reason: payload.reason ?? 'Hủy một phần sản phẩm trong đơn đã thanh toán',
      extraMeta: {
        source: EVENT_NAMES.ORDER_ITEM_CANCELLED_PAID,
        eventId,
        orderItemId: payload.orderItemId,
        skuId: payload.skuId,
        cancelledQty: payload.cancelledQty,
        cancelledBy: payload.cancelledBy ?? null,
        cancelledAt: payload.cancelledAt,
      },
      correlationId,
    });

    if (refundOutcome.refunded && refundOutcome.refundTxId) {
      await this.issueRefundVoucherNonFatal(
        {
          orderId: payload.orderId,
          orderCode: payload.orderCode,
          paymentTxId: refundOutcome.refundTxId,
          amountVnd: refundOutcome.refundAmountVnd,
          paymentMethod: payload.provider ?? 'VIETQR',
          paidAt: payload.cancelledAt,
          reason: payload.reason,
        },
        correlationId,
      );
      await this.autoAdjustEInvoiceForRefundNonFatal(
        {
          orderId: payload.orderId,
          orderCode: payload.orderCode,
          rmaId: refundOutcome.refundTxId,
          refundAmountVnd: refundOutcome.refundAmountVnd,
          isPartialRefund: true,
          reason: payload.reason ?? 'Hủy một phần sản phẩm trong đơn đã thanh toán',
          actorId: payload.cancelledBy ?? 'SYSTEM_ITEM_CANCEL',
        },
        correlationId,
      );
    }

    if (this.affiliateAttributionService && (refundOutcome.refundAmountVnd || payload.refundAmountVnd) > 0) {
      await this.affiliateAttributionService
        .clawbackForRmaRefund({
          orderId: payload.orderId,
          orderCode: payload.orderCode,
          refundAmountVnd: refundOutcome.refundAmountVnd || payload.refundAmountVnd,
          isFullRefund: false,
          reason: payload.reason ?? 'Khấu trừ hoa hồng do hủy một phần sản phẩm trong đơn',
          eventId,
        })
        .catch(() => undefined);
    }

    await tryClaimProcessedEvent(this.db, 'payment-promo', eventId);
    return {
      processed: true,
      duplicate: false,
      refunded: refundOutcome.refunded,
      pendingManual: refundOutcome.pendingManual,
      refundTxId: refundOutcome.refundTxId,
      refundAmountVnd: refundOutcome.refundAmountVnd,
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
        // The order can shrink after checkout (an item cancelled), so a delivery books what was collected.
        // A settlement covers one parcel only, so it never changes the amount.
        const keepsAmount =
          existing &&
          (existing.status !== PaymentTransactionStatus.PENDING || eventId.includes(':settlement:'));
        const amountVnd = keepsAmount ? Number(existing.amount_vnd) : payload.amountVnd;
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
                raw_payload_jsonb = COALESCE(raw_payload_jsonb, '{}'::jsonb) || $6::jsonb,
                amount_vnd = $7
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
                amountVnd,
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

        await this.redeemLockedVouchers(tx, payload.orderId);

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
    pendingManual?: boolean;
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
    if (await this.isEventProcessed(eventId)) {
      return {
        processed: false,
        duplicate: true,
        refunded: false,
        refundTxId: null,
        refundAmountVnd: 0,
      };
    }

    const refundOutcome = await this.executeOutboxGatewayRefund({
      orderId: payload.orderId,
      requestedAmountVnd: payload.refundAmountVnd,
      refundIdempotencyKey: `rma-refund:${payload.rmaId}`,
      rmaId: payload.rmaId,
      reason: payload.reason ?? 'RMA refund approved',
      extraMeta: {
        source: EVENT_NAMES.RMA_REFUND_APPROVED,
        eventId,
        rmaId: payload.rmaId,
        approvedBy: payload.approvedBy ?? null,
        approvedAt: payload.approvedAt,
      },
      correlationId,
    });

    const effectiveRefundAmount =
      refundOutcome.refundAmountVnd > 0 ? refundOutcome.refundAmountVnd : payload.refundAmountVnd;
    const effectiveOrderCode = payload.orderCode || `ORD-${payload.orderId.slice(0, 8).toUpperCase()}`;

    if (!refundOutcome.pendingManual && effectiveRefundAmount > 0) {
      await this.issueRefundVoucherNonFatal(
        {
          orderId: payload.orderId,
          orderCode: effectiveOrderCode,
          paymentTxId: refundOutcome.refundTxId,
          rmaId: UUID_REGEX.test(payload.rmaId) ? payload.rmaId : null,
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
            unitPriceVnd:
              it.netRefundableUnitVnd ??
              it.unitPriceVnd ??
              Math.round(effectiveRefundAmount / Math.max(1, it.qty)),
            lineTotalVnd:
              it.refundLineVnd ?? (it.netRefundableUnitVnd ?? it.unitPriceVnd ?? 0) * it.qty,
          })),
        },
        correlationId,
      );
      if (UUID_REGEX.test(payload.rmaId)) {
        await this.autoAdjustEInvoiceForRefundNonFatal(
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
          correlationId,
        );
      }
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

    await tryClaimProcessedEvent(this.db, 'payment-promo', eventId);
    return {
      processed: true,
      duplicate: false,
      refunded: refundOutcome.refunded,
      pendingManual: refundOutcome.pendingManual,
      refundTxId: refundOutcome.refundTxId,
      refundAmountVnd: refundOutcome.refundAmountVnd,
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
