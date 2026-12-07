import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { createApiResponse, type ApiResponse } from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import { SERVICE_NAME } from '../config/env';
import {
  CampaignsFlashSaleService,
  type FlashSaleEventDto,
  type FlashSaleReleaseResult,
  type FlashSaleReserveResult,
  type MarketingCampaignAdminDto,
  type PartnerSeasonalDemandSignalItem,
  type PromoBannerDto,
  type PublicMarketingCampaignDto,
} from './campaigns-flash-sale.service';

function readActorHeader(headers: HeaderBag): string | null {
  const raw =
    headers['x-user-email'] ??
    headers['X-User-Email'] ??
    headers['x-user-id'] ??
    headers['X-User-Id'];
  const val = Array.isArray(raw) ? raw[0] : raw;
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : null;
}

@Controller('v1')
export class CampaignsFlashSaleController {
  constructor(private readonly service: CampaignsFlashSaleService) {}

  // ==================== Marketing Campaigns ====================

  @Get('campaigns/public')
  async listPublicCampaigns(
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<PublicMarketingCampaignDto[]>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.service.listPublicCampaigns();
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Get('campaigns/public/:slug')
  async getPublicCampaignBySlug(
    @Param('slug') slug: string,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<
      PublicMarketingCampaignDto & {
        flashSales: FlashSaleEventDto[];
        banners: PromoBannerDto[];
      }
    >
  > {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.service.getPublicCampaignBySlug(slug);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Get('campaigns/partner-signals')
  async listPartnerDemandSignals(
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<{
      items: PartnerSeasonalDemandSignalItem[];
      generatedAt: string;
    }>
  > {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.service.listPartnerDemandSignals();
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Get('campaigns')
  async listCampaigns(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ items: MarketingCampaignAdminDto[]; total: number }>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.service.listCampaigns(query);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('campaigns')
  @HttpCode(HttpStatus.CREATED)
  async createCampaign(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<MarketingCampaignAdminDto>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.service.createCampaign(body, readActorHeader(headers));
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Get('campaigns/:id')
  async getCampaignById(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<MarketingCampaignAdminDto>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.service.getCampaignById(id);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Patch('campaigns/:id')
  async updateCampaign(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<MarketingCampaignAdminDto>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.service.updateCampaign(id, body);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Delete('campaigns/:id')
  async deleteCampaign(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ id: string; deleted: boolean; status: string }>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.service.deleteCampaign(id);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  // ==================== Atomic Flash Sales ====================

  @Get('flash-sales/active')
  async listActiveFlashSales(
    @Query('nowIso') nowIso: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<FlashSaleEventDto[]>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.service.listActiveFlashSales(nowIso);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('flash-sales/reserve')
  @HttpCode(HttpStatus.OK)
  async reserveFlashSale(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<FlashSaleReserveResult | { reserved: true; items: FlashSaleReserveResult[] }>
  > {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.service.reserveFlashSale(body);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('flash-sales/release')
  @HttpCode(HttpStatus.OK)
  async releaseFlashSale(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<FlashSaleReleaseResult>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.service.releaseFlashSale(body);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('flash-sales/tick')
  @HttpCode(HttpStatus.OK)
  async runLifecycleTick(
    @Body() body: { nowIso?: string } | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<{
      campaignsActivated: number;
      campaignsEnded: number;
      flashSalesActivated: number;
      flashSalesEnded: number;
      outboxEventsEmitted: number;
    }>
  > {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.service.syncScheduledTransitions(body?.nowIso);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Get('flash-sales')
  async listFlashSales(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ items: FlashSaleEventDto[]; total: number }>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.service.listFlashSales(query);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('flash-sales')
  @HttpCode(HttpStatus.CREATED)
  async createFlashSale(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<FlashSaleEventDto>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.service.createFlashSale(body, readActorHeader(headers));
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Get('flash-sales/:id')
  async getFlashSaleById(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<FlashSaleEventDto>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.service.getFlashSaleById(id);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Patch('flash-sales/:id')
  async updateFlashSale(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<FlashSaleEventDto>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.service.updateFlashSale(id, body);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  // ==================== Promo Banners ====================

  @Get('promo-banners/active')
  async listActivePromoBanners(
    @Query('placement') placement: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<PromoBannerDto[]>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.service.listActivePromoBanners(placement);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Get('promo-banners')
  async listPromoBanners(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ items: PromoBannerDto[]; total: number }>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.service.listPromoBanners(query);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('promo-banners')
  @HttpCode(HttpStatus.CREATED)
  async createPromoBanner(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<PromoBannerDto>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.service.createPromoBanner(body);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Patch('promo-banners/:id')
  async updatePromoBanner(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<PromoBannerDto>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.service.updatePromoBanner(id, body);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Delete('promo-banners/:id')
  async deletePromoBanner(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ id: string; deleted: boolean }>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.service.deletePromoBanner(id);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }
}
