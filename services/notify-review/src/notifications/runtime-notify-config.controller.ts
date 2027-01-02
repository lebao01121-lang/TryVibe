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
import { assertInternalSecret } from '../common/internal-secret';
import {
  NOTIFY_CONFIG_TOKEN,
  SERVICE_NAME,
  type NotifyReviewConfig,
} from '../config/env';
import {
  RuntimeNotifyConfigSyncService,
  type RuntimeNotifyConfigApplyResult,
} from './runtime-notify-config-sync.service';

@Controller('internal/runtime-config')
export class RuntimeNotifyConfigController {
  constructor(
    @Inject(NOTIFY_CONFIG_TOKEN) private readonly config: NotifyReviewConfig,
    private readonly runtimeSyncService: RuntimeNotifyConfigSyncService,
  ) {}

  @Post('apply')
  @HttpCode(HttpStatus.OK)
  async applyRuntimeConfig(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<RuntimeNotifyConfigApplyResult>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.runtimeSyncService.applySnapshot(body);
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
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.runtimeSyncService.probeIntegration(body);
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('public-origin')
  @HttpCode(HttpStatus.OK)
  applyPublicOrigin(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): ApiResponse<{
    applied: boolean;
    learnedPublicOrigin: string | null;
    effectiveStorefrontBaseUrl: string;
  }> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = this.runtimeSyncService.applyPublicOrigin(body);
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }
}
