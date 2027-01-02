import {
  Body,
  Controller,
  Delete,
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
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import {
  CART_CONFIG_TOKEN,
  SERVICE_NAME,
  type CartOutfitConfig,
} from '../config/env';
import { assertInternalSecret } from './cart.controller';
import {
  ModelStylingCartService,
  type CustomerSavedOutfitRecordDto,
  type InternalAddOutfitBundleResponseDto,
} from './model-styling-cart.service';

@Controller('internal')
export class ModelStylingCartController {
  constructor(
    @Inject(CART_CONFIG_TOKEN) private readonly config: CartOutfitConfig,
    private readonly modelStylingCartService: ModelStylingCartService,
  ) {}

  @Get('saved-outfits')
  async listSavedOutfits(
    @Query('userId') userId: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ items: CustomerSavedOutfitRecordDto[] }>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.modelStylingCartService.listSavedOutfits(userId);
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('saved-outfits')
  @HttpCode(HttpStatus.CREATED)
  async createSavedOutfit(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ outfit: CustomerSavedOutfitRecordDto }>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.modelStylingCartService.createSavedOutfit(body);
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Delete('saved-outfits/:id')
  @HttpCode(HttpStatus.OK)
  async deleteSavedOutfit(
    @Param('id') id: string,
    @Query('userId') userId: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ deleted: true; id: string }>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.modelStylingCartService.deleteSavedOutfit(id, userId);
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('cart/outfit-bundle')
  @HttpCode(HttpStatus.OK)
  async addOutfitBundle(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<InternalAddOutfitBundleResponseDto>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.modelStylingCartService.addOutfitBundleInternal(
      body,
      correlationId,
    );
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }
}
