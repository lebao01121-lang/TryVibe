import {
  Body,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Post,
} from '@nestjs/common';
import { createApiResponse, type ApiResponse } from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import { assertInternalSecret } from '../common/api-exception';
import { ORDER_CONFIG_TOKEN, SERVICE_NAME, type OrderRmaConfig } from '../config/env';
import {
  RuntimeShippingConfigSyncService,
  type RuntimeShippingConfigApplyResult,
  type ShippingProbeResponseWithStatuses,
} from '../shipping/runtime-shipping-config-sync.service';

@Controller('internal/runtime-config')
export class RuntimeShippingConfigController {
  constructor(
    @Inject(ORDER_CONFIG_TOKEN) private readonly config: OrderRmaConfig,
    private readonly runtimeSyncService: RuntimeShippingConfigSyncService,
  ) {}

  @Post('apply')
  @HttpCode(HttpStatus.OK)
  applyRuntimeConfig(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): ApiResponse<RuntimeShippingConfigApplyResult> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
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
  ): Promise<ApiResponse<ShippingProbeResponseWithStatuses>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.runtimeSyncService.probeIntegration(body);
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }
}
