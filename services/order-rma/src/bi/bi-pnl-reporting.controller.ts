import {
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Post,
  Query,
} from '@nestjs/common';
import { createApiResponse, type ApiResponse } from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import { assertInternalSecret } from '../common/api-exception';
import { ORDER_CONFIG_TOKEN, SERVICE_NAME, type OrderRmaConfig } from '../config/env';
import {
  BiPnlReportingService,
  type BiPnlWaterfallResult,
  type BiRefreshFactsResult,
  type BiSkuSalesVelocityResponse,
} from './bi-pnl-reporting.service';

@Controller('v1/internal/bi')
export class BiPnlReportingController {
  constructor(
    @Inject(ORDER_CONFIG_TOKEN) private readonly config: OrderRmaConfig,
    private readonly biPnlService: BiPnlReportingService,
  ) {}

  @Get('pnl-waterfall')
  async getPnlWaterfall(
    @Query('dateFrom') dateFrom: string | undefined,
    @Query('dateTo') dateTo: string | undefined,
    @Query('range') range: string | undefined,
    @Query('skuId') skuId: string | undefined,
    @Query('categoryId') categoryId: string | undefined,
    @Query('seasonalCollectionId') seasonalCollectionId: string | undefined,
    @Query('supplierId') supplierId: string | undefined,
    @Query('orderChannel') orderChannel: string | undefined,
    @Query('channel') channel: string | undefined,
    @Query('refresh') refresh: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<BiPnlWaterfallResult>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.biPnlService.getPnlWaterfall({
      dateFrom,
      dateTo,
      range,
      skuId,
      categoryId,
      seasonalCollectionId,
      supplierId,
      orderChannel,
      channel,
      refresh,
    });
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  async refreshFacts(
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<BiRefreshFactsResult>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.biPnlService.refreshBiDailyPnlFacts();
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Get('sku-sales-velocity')
  async getSkuSalesVelocity(
    @Query('windowDays') windowDays: string | undefined,
    @Query('asOfDate') asOfDate: string | undefined,
    @Query('skuId') skuId: string | undefined,
    @Query('refresh') refresh: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<BiSkuSalesVelocityResponse>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.biPnlService.getSkuSalesVelocity({
      windowDays,
      asOfDate,
      skuId,
      refresh,
    });
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }
}
