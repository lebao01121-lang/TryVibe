import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { createApiResponse, type ApiResponse } from '@atelier/contracts';
import {
  getOrCreateCorrelationId,
  getOrCreateTraceparent,
  type HeaderBag,
} from '@atelier/observability';
import { assertInternalSecret, extractHeader } from '../common/api-exception';
import { ORDER_CONFIG_TOKEN, SERVICE_NAME, type OrderRmaConfig } from '../config/env';
import {
  OrderRmaService,
  type CampaignRevenueSummaryDto,
  type InternalAttributionSummaryDto,
  type InternalRfmMetricsResponseDto,
  type KolSeedingOrderResult,
  type KolSeedingSummaryDto,
  type OrderEInvoicePayloadDto,
} from '../services/order-rma.service';
import { extractOrderActor } from './orders.controller';

@Controller('internal')
export class InternalOrderController {
  constructor(
    @Inject(ORDER_CONFIG_TOKEN) private readonly config: OrderRmaConfig,
    private readonly orderRmaService: OrderRmaService,
  ) {}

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

  @Get('orders/rfm-metrics')
  async getRfmMetricsAlias(
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<InternalRfmMetricsResponseDto>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.orderRmaService.getInternalRfmMetrics();
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Get('orders/attribution-summary')
  async getAttributionSummaryAlias(
    @Query('from') from: string | undefined,
    @Query('to') to: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<InternalAttributionSummaryDto>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.orderRmaService.getInternalAttributionSummary({ from, to });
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

  @Get('orders/kol-seeding-summary')
  async getKolSeedingSummary(
    @Query('campaignId') campaignId: string | undefined,
    @Query('affiliateId') affiliateId: string | undefined,
    @Query('affiliateCode') affiliateCode: string | undefined,
    @Query('from') from: string | undefined,
    @Query('to') to: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<KolSeedingSummaryDto>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.orderRmaService.getKolSeedingSummary({
      campaignId,
      affiliateId,
      affiliateCode,
      from,
      to,
    });
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Get('orders/campaign-revenue-summary')
  async getCampaignRevenueSummary(
    @Query('campaignId') campaignId: string | undefined,
    @Query('utmCampaign') utmCampaign: string | undefined,
    @Query('from') from: string | undefined,
    @Query('to') to: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<CampaignRevenueSummaryDto>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.orderRmaService.getCampaignRevenueSummary({
      campaignId,
      utmCampaign,
      from,
      to,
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
