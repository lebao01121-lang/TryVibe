import * as crypto from 'node:crypto';
import { Controller, Get, Headers, HttpStatus, Inject, Query } from '@nestjs/common';
import { createApiResponse, ErrorCode, type ApiResponse } from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import { PaymentApiException } from '../common/payment-api.exception';
import { PAYMENT_CONFIG_TOKEN, SERVICE_NAME, type PaymentPromoConfig } from '../config/env';
import {
  BiPaymentSummaryService,
  type BiPaymentEInvoiceSummaryResult,
} from './bi-payment-summary.service';

function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

@Controller('v1/internal/bi')
export class BiPaymentSummaryController {
  constructor(
    @Inject(PAYMENT_CONFIG_TOKEN) private readonly config: PaymentPromoConfig,
    private readonly biPaymentSummaryService: BiPaymentSummaryService,
  ) {}

  private assertInternalSecret(headers: HeaderBag): void {
    const raw = headers['x-internal-secret'] ?? headers['X-Internal-Secret'];
    const candidate = (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? '';
    const expected = this.config.internalServiceSecret;
    if (!candidate || !expected || !timingSafeEqualStr(candidate, expected)) {
      throw new PaymentApiException(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        'Thiếu hoặc sai mã xác thực nội bộ (x-internal-secret).',
      );
    }
  }

  @Get('payment-einvoice-summary')
  async getPaymentEInvoiceSummary(
    @Query('dateFrom') dateFrom: string | undefined,
    @Query('dateTo') dateTo: string | undefined,
    @Query('range') range: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<BiPaymentEInvoiceSummaryResult>> {
    this.assertInternalSecret(headers);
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
