import {
  Body,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Post,
} from '@nestjs/common';
import {
  createApiResponse,
  type ApiResponse,
  type TestAgencyIntegrationResponse,
} from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import { assertInternalSecret } from '../common/internal-auth.util';
import {
  PAYMENT_CONFIG_TOKEN,
  SERVICE_NAME,
  type PaymentPromoConfig,
} from '../config/env';
import {
  RuntimePaymentConfigSyncService,
  type RuntimePaymentConfigApplyResult,
} from './runtime-payment-config-sync.service';

@Controller('internal/runtime-config')
export class RuntimePaymentConfigController {
  constructor(
    @Inject(PAYMENT_CONFIG_TOKEN) private readonly config: PaymentPromoConfig,
    private readonly runtimeSyncService: RuntimePaymentConfigSyncService,
  ) {}

  @Post('apply')
  @HttpCode(HttpStatus.OK)
  applyRuntimeConfig(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): ApiResponse<RuntimePaymentConfigApplyResult> {
    assertInternalSecret(headers, this.config);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = this.runtimeSyncService.applySnapshot(body);
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('probe')
  @HttpCode(HttpStatus.OK)
  async probeRuntimeConfig(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<TestAgencyIntegrationResponse>> {
    assertInternalSecret(headers, this.config);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.runtimeSyncService.probeIntegration(body);
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }
}
