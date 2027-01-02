import {
  Body,
  Controller,
  Delete,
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
import { createApiResponse, type ApiResponse } from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import { assertInternalSecret, readActorHeader } from '../common/internal-auth.util';
import { PAYMENT_CONFIG_TOKEN, SERVICE_NAME, type PaymentPromoConfig } from '../config/env';
import {
  CashflowVouchersService,
  type CashflowVoucherItem,
  type CashflowVoucherListResult,
} from './cashflow-vouchers.service';

function wrapCashflowOk<T>(
  data: T,
  correlationId: string,
): CashflowApiEnvelope<T> {
  return {
    ...createApiResponse(data, { correlationId, service: SERVICE_NAME }),
    status: 'ok',
    data,
  };
}

export type CashflowApiEnvelope<T> = Omit<ApiResponse<T>, 'data'> & {
  status: 'ok';
  data: T;
};

@Controller('v1/payments/cashflow-vouchers')
export class CashflowVouchersController {
  constructor(
    private readonly cashflowVouchersService: CashflowVouchersService,
    @Optional()
    @Inject(PAYMENT_CONFIG_TOKEN)
    private readonly config?: PaymentPromoConfig,
  ) {}

  @Get()
  async listCashflowVouchers(
    @Query('dateFrom') dateFrom: string | undefined,
    @Query('dateTo') dateTo: string | undefined,
    @Query('direction') direction: string | undefined,
    @Query('limit') limit: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<CashflowApiEnvelope<CashflowVoucherListResult>> {
    assertInternalSecret(headers, this.config);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.cashflowVouchersService.listVouchers({
      dateFrom,
      dateTo,
      direction,
      limit,
    });
    return wrapCashflowOk(data, correlationId);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  async createCashflowVoucher(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<CashflowApiEnvelope<CashflowVoucherItem>> {
    assertInternalSecret(headers, this.config);
    const correlationId = getOrCreateCorrelationId(headers);
    const actor = readActorHeader(headers);
    const data = await this.cashflowVouchersService.createVoucher(body, actor);
    return wrapCashflowOk(data, correlationId);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.OK)
  async deleteCashflowVoucher(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<CashflowApiEnvelope<{ deleted: true; id: string }>> {
    assertInternalSecret(headers, this.config);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.cashflowVouchersService.deleteVoucher(id);
    return wrapCashflowOk(data, correlationId);
  }
}
