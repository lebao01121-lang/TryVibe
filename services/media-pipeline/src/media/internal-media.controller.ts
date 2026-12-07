import {
  Body,
  Controller,
  Delete,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { createApiResponse, type ApiResponse } from '@atelier/contracts';
import type { HeaderBag } from '@atelier/observability';
import {
  MEDIA_CONFIG_TOKEN,
  SERVICE_NAME,
  type MediaPipelineConfig,
} from '../config/env';
import { assertTimingSafeInternalSecret, extractActorContext } from './media.controller';
import {
  MediaService,
  type DeleteAssetResult,
  type GeneratePromoPosterResult,
} from './media.service';

function parseForceFlag(raw: string | undefined): boolean {
  if (!raw) return false;
  const v = raw.trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'yes';
}

@Controller('internal/media')
export class InternalMediaController {
  constructor(
    @Inject(MEDIA_CONFIG_TOKEN) private readonly config: MediaPipelineConfig,
    private readonly mediaService: MediaService,
  ) {}

  @Delete('assets/:assetId')
  async deleteAssetInternal(
    @Param('assetId') assetId: string,
    @Query('force') forceRaw: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<DeleteAssetResult>> {
    assertTimingSafeInternalSecret(headers, this.config.internalServiceSecret);
    const actor = extractActorContext(headers, this.config.internalServiceSecret);
    const data = await this.mediaService.deleteAsset(assetId, actor, {
      force: parseForceFlag(forceRaw),
    });
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('promo-poster')
  @HttpCode(HttpStatus.CREATED)
  async generatePromoPosterInternal(
    @Body() body: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<GeneratePromoPosterResult>> {
    assertTimingSafeInternalSecret(headers, this.config.internalServiceSecret);
    const actor = extractActorContext(headers, this.config.internalServiceSecret);
    const data = await this.mediaService.generatePromoPoster(body, actor);
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }
}
