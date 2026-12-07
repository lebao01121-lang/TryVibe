import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Optional,
  Param,
  Post,
  Query,
  Req,
  type RawBodyRequest,
} from '@nestjs/common';
import type { Request } from 'express';
import {
  createApiResponse,
  type ApiResponse,
  type PnlWaterfallResponse,
  type SePaySyncResultDTO,
} from '@atelier/contracts';
import {
  getOrCreateCorrelationId,
  getOrCreateTraceparent,
  type HeaderBag,
} from '@atelier/observability';
import { assertInternalSecret } from '../common/internal-auth.util';
import { PAYMENT_CONFIG_TOKEN, SERVICE_NAME, type PaymentPromoConfig } from '../config/env';
import {
  PaymentsService,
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
} from './payments.service';

function readSingleHeader(headers: HeaderBag, name: string): string | null {
  const raw = headers[name] ?? headers[name.toLowerCase()];
  const candidate = Array.isArray(raw) ? raw[0] : raw;
  if (typeof candidate !== 'string') {
    return null;
  }
  const trimmed = candidate.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function extractClientIp(headers: HeaderBag, req?: Request): string | null {
  return (
    readSingleHeader(headers, 'x-client-ip') ??
    readSingleHeader(headers, 'x-forwarded-for') ??
    req?.ip ??
    req?.socket?.remoteAddress ??
    null
  );
}

const ADMIN_CALLER_ROLES = new Set([
  'SUPER_ADMIN',
  'ORDER_STAFF',
  'WAREHOUSE_MANAGER',
  'CATALOG_AI_OPERATOR',
]);

@Controller('v1')
export class PaymentsController {
  constructor(
    private readonly paymentsService: PaymentsService,
    @Optional()
    @Inject(PAYMENT_CONFIG_TOKEN)
    private readonly config?: PaymentPromoConfig,
  ) {}

  @Post('payments/intents')
  async createIntent(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
    @Req() req: Request,
  ): Promise<ApiResponse<RichPaymentIntentResponseDTO>> {
    assertInternalSecret(headers, this.config);
    const correlationId = getOrCreateCorrelationId(headers);
    const idempotencyKey = readSingleHeader(headers, 'idempotency-key');
    const clientIp = extractClientIp(headers, req);
    const data = await this.paymentsService.createPaymentIntent(
      body,
      idempotencyKey,
      clientIp,
    );
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Get('payments/return')
  @HttpCode(HttpStatus.OK)
  async verifyPaymentReturn(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<PaymentReturnVerificationDTO>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);
    const data = await this.paymentsService.handlePaymentReturn(
      query,
      correlationId,
      traceparent,
    );
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Get('payments/vnpay/ipn')
  @HttpCode(HttpStatus.OK)
  async handleVnpayIpnGet(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<VnpayIpnResponseDTO> {
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);
    return this.paymentsService.handleVnpayIpn(query, correlationId, traceparent);
  }

  @Post('payments/vnpay/ipn')
  @HttpCode(HttpStatus.OK)
  async handleVnpayIpnPost(
    @Query() query: Record<string, unknown>,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<VnpayIpnResponseDTO> {
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);
    const bodyRec =
      body && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {};
    return this.paymentsService.handleVnpayIpn(
      { ...query, ...bodyRec },
      correlationId,
      traceparent,
    );
  }

  @Post('payments/momo/ipn')
  @HttpCode(HttpStatus.OK)
  async handleMomoIpn(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<WebhookProcessResult & { resultCode: number; message: string }>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);
    const data = await this.paymentsService.handleMomoIpn(
      body,
      correlationId,
      traceparent,
    );
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('payments/payos/webhook')
  @HttpCode(HttpStatus.OK)
  async handlePayOsWebhook(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<WebhookProcessResult>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);
    const data = await this.paymentsService.handlePayOsWebhook(
      body,
      correlationId,
      traceparent,
    );
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  /**
   * SePay Automated Webhook endpoint.
   * Returns top-level `{ success: true, ... }` with HTTP 200 per SePay webhook specification.
   */
  @Post('payments/sepay/webhook')
  @HttpCode(HttpStatus.OK)
  async handleSePayWebhook(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<SePayWebhookResponseDTO> {
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);
    return this.paymentsService.handleSePayWebhook(
      body,
      headers,
      correlationId,
      traceparent,
    );
  }

  @Get('payments/sepay/status/:orderCode')
  async getSePayOrderStatus(
    @Param('orderCode') orderCode: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<RichSePayOrderStatusDTO>> {
    assertInternalSecret(headers, this.config);
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);
    const callerUserId = readSingleHeader(headers, 'x-user-id');
    const callerEmail = readSingleHeader(headers, 'x-user-email');
    const portalScope = readSingleHeader(headers, 'x-portal-scope')?.toUpperCase() ?? null;
    const rawRoles =
      readSingleHeader(headers, 'x-actor-roles') ?? readSingleHeader(headers, 'x-user-role') ?? '';
    const roles = rawRoles
      .split(',')
      .map((r) => r.trim().toUpperCase())
      .filter(Boolean);
    const isAdmin =
      portalScope !== 'STOREFRONT' && roles.some((role) => ADMIN_CALLER_ROLES.has(role));

    const data = await this.paymentsService.checkSePayOrderStatus(
      orderCode,
      correlationId,
      traceparent,
      {
        userId: callerUserId,
        userEmail: callerEmail,
        isAdmin,
      },
    );
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('payments/sepay/simulate')
  @HttpCode(HttpStatus.OK)
  async simulateSePayWebhook(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<SimulateSePayWebhookResult>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);
    const data = await this.paymentsService.simulateSePayWebhook(
      body,
      correlationId,
      traceparent,
    );
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Get('payments/sepay/config')
  async getSePayConfig(
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<RichSePayConfigStatusDTO>> {
    assertInternalSecret(headers, this.config);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.paymentsService.getSePayConfigStatus();
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('payments/sepay/sync')
  @HttpCode(HttpStatus.OK)
  async syncSePayTransactions(
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<SePaySyncResultDTO>> {
    assertInternalSecret(headers, this.config);
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);
    const data = await this.paymentsService.syncPendingSePayTransactions(
      correlationId,
      traceparent,
    );
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Get('payments/webhooks/:provider')
  @HttpCode(HttpStatus.OK)
  async handlePaymentsWebhookGetAlias(
    @Param('provider') provider: string,
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<VnpayIpnResponseDTO | ApiResponse<PaymentReturnVerificationDTO>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);
    if (provider.trim().toLowerCase() === 'vnpay') {
      return this.paymentsService.handleVnpayIpn(query, correlationId, traceparent);
    }
    const data = await this.paymentsService.handlePaymentReturn(
      query,
      correlationId,
      traceparent,
    );
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('webhooks/payments/:provider')
  @HttpCode(HttpStatus.OK)
  async handleWebhook(
    @Param('provider') provider: string,
    @Query() query: Record<string, unknown>,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
    @Req() req: RawBodyRequest<Request>,
  ): Promise<
    ApiResponse<WebhookProcessResult> | VnpayIpnResponseDTO | SePayWebhookResponseDTO
  > {
    return this.dispatchLegacyWebhook(provider, query, body, headers, req);
  }

  @Post('payments/webhooks/:provider')
  @HttpCode(HttpStatus.OK)
  async handlePaymentsWebhookAlias(
    @Param('provider') provider: string,
    @Query() query: Record<string, unknown>,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
    @Req() req: RawBodyRequest<Request>,
  ): Promise<
    ApiResponse<WebhookProcessResult> | VnpayIpnResponseDTO | SePayWebhookResponseDTO
  > {
    return this.dispatchLegacyWebhook(provider, query, body, headers, req);
  }

  private async dispatchLegacyWebhook(
    provider: string,
    query: Record<string, unknown>,
    body: unknown,
    headers: HeaderBag,
    req: RawBodyRequest<Request>,
  ): Promise<
    ApiResponse<WebhookProcessResult> | VnpayIpnResponseDTO | SePayWebhookResponseDTO
  > {
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);
    const signature =
      readSingleHeader(headers, 'x-webhook-signature') ??
      readSingleHeader(headers, 'x-hub-signature-256') ??
      readSingleHeader(headers, 'x-vnp-signature');

    const normalized = provider.trim().toLowerCase();
    const bodyRec =
      body && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {};

    // Auto-dispatch native provider webhook formats when no custom x-webhook-signature header is set
    if (!signature) {
      if (normalized === 'sepay') {
        return this.paymentsService.handleSePayWebhook(
          body,
          headers,
          correlationId,
          traceparent,
        );
      }
      if (normalized === 'vnpay' && (query.vnp_SecureHash || bodyRec.vnp_SecureHash)) {
        return this.paymentsService.handleVnpayIpn(
          { ...query, ...bodyRec },
          correlationId,
          traceparent,
        );
      }
      if (normalized === 'momo' && bodyRec.partnerCode && bodyRec.signature) {
        const data = await this.paymentsService.handleMomoIpn(
          body,
          correlationId,
          traceparent,
        );
        return createApiResponse(data, { correlationId, service: SERVICE_NAME });
      }
      if (
        (normalized === 'payos' || normalized === 'vietqr') &&
        bodyRec.data &&
        typeof bodyRec.data === 'object' &&
        typeof bodyRec.signature === 'string'
      ) {
        const data = await this.paymentsService.handlePayOsWebhook(
          body,
          correlationId,
          traceparent,
        );
        return createApiResponse(data, { correlationId, service: SERVICE_NAME });
      }
    }

    const rawBodyString = Buffer.isBuffer(req.rawBody)
      ? req.rawBody.toString('utf8')
      : typeof req.rawBody === 'string'
        ? req.rawBody
        : JSON.stringify(body ?? {});

    const data = await this.paymentsService.processPaymentWebhook(
      provider,
      rawBodyString,
      signature,
      body,
      correlationId,
      traceparent,
    );
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('payments/dev-simulate-webhook')
  @HttpCode(HttpStatus.OK)
  async devSimulateWebhook(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<DevSimulateWebhookResult>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);
    const data = await this.paymentsService.devSimulateWebhook(body, correlationId, traceparent);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('payments/refunds')
  @HttpCode(HttpStatus.OK)
  async createRefund(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
    @Req() req: Request,
  ): Promise<ApiResponse<RichRefundResponseDTO>> {
    assertInternalSecret(headers, this.config);
    const correlationId = getOrCreateCorrelationId(headers);
    const idempotencyKey = readSingleHeader(headers, 'idempotency-key');
    const clientIp = extractClientIp(headers, req);
    const data = await this.paymentsService.createRefund(body, idempotencyKey, clientIp);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Get('payments/ops/metrics')
  async getOpsMetrics(
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<PaymentOpsMetrics>> {
    assertInternalSecret(headers, this.config);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.paymentsService.getOpsMetrics();
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Get('payments/reports/pnl-source')
  async getPnlSource(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<PaymentPnlSourceResult>> {
    assertInternalSecret(headers, this.config);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.paymentsService.getPaymentPnlSource(query);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Get('payments/reports/pnl-waterfall')
  async getPnlWaterfall(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<PnlWaterfallResponse>> {
    assertInternalSecret(headers, this.config);
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);
    const data = await this.paymentsService.getPnlWaterfallReport(
      query,
      correlationId,
      traceparent,
    );
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Get('payments/transactions')
  async listTransactions(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<AdminPaymentTransactionsListResult>> {
    assertInternalSecret(headers, this.config);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.paymentsService.listAdminTransactions(query);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Get('payments/webhooks')
  async listWebhooks(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<AdminPaymentWebhooksListResult>> {
    assertInternalSecret(headers, this.config);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.paymentsService.listWebhookLogs(query);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Get('payments/transactions/:orderCode')
  async getTransactions(
    @Param('orderCode') orderCode: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<PaymentTransactionView[]>> {
    assertInternalSecret(headers, this.config);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.paymentsService.getTransactionsByOrderCode(orderCode);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }
}
