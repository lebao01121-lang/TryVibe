import { Controller, Get, Headers, Inject, Query } from '@nestjs/common';
import { createApiResponse, type ApiResponse } from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import { assertInternalSecret } from '../common/internal-auth.util';
import { PAYMENT_CONFIG_TOKEN, SERVICE_NAME, type PaymentPromoConfig } from '../config/env';
import {
  BiPaymentSummaryService,
  type BiPaymentEInvoiceSummaryResult,
} from './bi-payment-summary.service';

@Controller('v1/internal/bi')
export class BiPaymentSummaryController {
  constructor(
    @Inject(PAYMENT_CONFIG_TOKEN) private readonly config: PaymentPromoConfig,
    private readonly biPaymentSummaryService: BiPaymentSummaryService,
  ) {}

  @Get('payment-einvoice-summary')
  async getPaymentEInvoiceSummary(
    @Query('dateFrom') dateFrom: string | undefined,
    @Query('dateTo') dateTo: string | undefined,
    @Query('range') range: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<BiPaymentEInvoiceSummaryResult>> {
    assertInternalSecret(headers, this.config);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.biPaymentSummaryService.getPaymentEInvoiceSummary({
      dateFrom,
      dateTo,
      range,
    });
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }
}
