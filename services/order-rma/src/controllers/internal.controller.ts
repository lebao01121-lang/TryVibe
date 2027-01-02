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
} from '@nestjs/common';
import {
  createApiResponse,
  type AdminOrdersRmaKpiCountsDto,
  type ApiResponse,
  type MirroredExternalOrderSummary,
  type OrderTransferReferenceResolveResponse,
} from '@atelier/contracts';
import {
  getOrCreateCorrelationId,
  getOrCreateTraceparent,
  type HeaderBag,
} from '@atelier/observability';
import { assertInternalSecret, extractHeader } from '../common/api-exception';
import { ORDER_CONFIG_TOKEN, SERVICE_NAME, type OrderRmaConfig } from '../config/env';
import { OrderMessagingLifecycleService } from '../infra/order-messaging.service';
import {
  OrderRmaService,
  type ExtendedOrderDTO,
  type KolSeedingOrderResult,
  type OrderEInvoicePayloadDto,
} from '../services/order-rma.service';
import { extractOrderActor } from './orders.controller';

@Controller('internal')
export class InternalOrderController {
  constructor(
    @Inject(ORDER_CONFIG_TOKEN) private readonly config: OrderRmaConfig,
    private readonly orderRmaService: OrderRmaService,
    @Optional() private readonly orderMessaging?: OrderMessagingLifecycleService,
  ) {}

  @Post('events/outbox')
  @HttpCode(HttpStatus.OK)
  async handleOutboxEventRelay(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<Record<string, unknown>>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);

    const envelope =
      body && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {};
    const routingKey = String(
      envelope.routingKey ??
        envelope.eventName ??
        envelope.eventType ??
        extractHeader(headers, 'x-outbox-routing-key') ??
        '',
    ).trim();
    const eventId = String(
      envelope.eventId ??
        extractHeader(headers, 'x-outbox-event-id') ??
        correlationId,
    ).trim();
    const payload =
      envelope.payload &&
      typeof envelope.payload === 'object' &&
      !Array.isArray(envelope.payload)
        ? (envelope.payload as Record<string, unknown>)
        : envelope;

    const trace = { correlationId, traceparent };
    const result = this.orderMessaging
      ? await this.orderMessaging.consumeDomainEvent(routingKey, eventId, payload, trace)
      : await new OrderMessagingLifecycleService(
          this.config,
          undefined as never,
          this.orderRmaService,
        ).consumeDomainEvent(routingKey, eventId, payload, trace);

    return createApiResponse(
      {
        ok: true,
        routingKey,
        eventId,
        handled: result.ignored !== true,
        duplicate: Boolean(result.deduplicated),
        result,
      },
      {
        correlationId,
        service: SERVICE_NAME,
      },
    );
  }

  @Post('events/payment-succeeded')
  @HttpCode(HttpStatus.OK)
  async handlePaymentSucceeded(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<Record<string, unknown>>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);
    const data = await this.orderRmaService.handlePaymentSucceededEvent(body, {
      correlationId,
      traceparent,
    });
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('orders/test-expire')
  @HttpCode(HttpStatus.OK)
  async testExpireOrder(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<{ orderId: string; orderCode: string; reservationExpiresAt: string }>
  > {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.orderRmaService.testExpireOrder(body);
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('orders/run-expire')
  @HttpCode(HttpStatus.OK)
  async runExpireSweep(
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ expiredCount: number; expiredOrderCodes: string[] }>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);
    const data = await this.orderRmaService.runExpirySweep({
      correlationId,
      traceparent,
    });
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Get('orders/delivered-check')
  async checkDeliveredPurchase(
    @Query('userId') userId: string | undefined,
    @Query('productId') productId: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ eligible: boolean; orderCode?: string; orderId?: string }>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.orderRmaService.checkDeliveredPurchase(userId, productId);
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Get('orders/customer-order-count')
  async getCustomerOrderCount(
    @Query('userId') userId: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ userId: string | null; paidOrCompletedCount: number; isNewCustomer: boolean }>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const paidOrCompletedCount = await this.orderRmaService.countCustomerPaidOrCompletedOrders(
      userId,
    );
    return createApiResponse(
      {
        userId: userId ?? null,
        paidOrCompletedCount,
        isNewCustomer: paidOrCompletedCount === 0,
      },
      {
        correlationId,
        service: SERVICE_NAME,
      },
    );
  }

  @Get(['kpi-counts', 'orders/kpi-counts'])
  async getInternalKpiCounts(
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<AdminOrdersRmaKpiCountsDto>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.orderRmaService.getAdminKpiCounts();
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('orders/kol-seeding')
  @HttpCode(HttpStatus.CREATED)
  async createKolSeedingOrder(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<KolSeedingOrderResult>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const actor = extractOrderActor(headers, this.config.internalServiceSecret);
    const idempotencyKey =
      extractHeader(headers, 'idempotency-key') ?? extractHeader(headers, 'Idempotency-Key');
    const data = await this.orderRmaService.createKolSeedingOrder(body, idempotencyKey, actor);
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('orders/mirror-external')
  @HttpCode(HttpStatus.OK)
  async mirrorExternalOrder(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<MirroredExternalOrderSummary>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.orderRmaService.mirrorExternalOrder(body);
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Get('orders/by-external-sn')
  async lookupOrdersByExternalSn(
    @Query('externalOrderSn') externalOrderSn: string | undefined,
    @Query('orderChannel') orderChannel: string | undefined,
    @Query('externalBuyerHash') externalBuyerHash: string | undefined,
    @Query('userId') userId: string | undefined,
    @Query('limit') limitRaw: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<{
      matched: boolean;
      order: ExtendedOrderDTO | null;
      orders: ExtendedOrderDTO[];
    }>
  > {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const parsedLimit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined;
    const data = await this.orderRmaService.lookupInternalOrdersByExternalSn({
      externalOrderSn,
      orderChannel,
      externalBuyerHash,
      userId,
      limit: Number.isFinite(parsedLimit) ? parsedLimit : undefined,
    });
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Get('orders/resolve-reference')
  async resolveOrderTransferReferenceInternal(
    @Query('query') query: string | undefined,
    @Query('q') q: string | undefined,
    @Query('reference') reference: string | undefined,
    @Query('orderCode') orderCode: string | undefined,
    @Query('receiptNumber') receiptNumber: string | undefined,
    @Query('transferContent') transferContent: string | undefined,
    @Query('customerId') customerId: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<OrderTransferReferenceResolveResponse>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.orderRmaService.resolveOrderTransferReference({
      query,
      q,
      reference,
      orderCode,
      receiptNumber,
      transferContent,
      customerId,
    });
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Get('orders/:code/einvoice-payload')
  async getOrderEInvoicePayload(
    @Param('code') code: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<OrderEInvoicePayloadDto>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.orderRmaService.getOrderEInvoicePayload(code);
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }
}
