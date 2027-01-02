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
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import type { ApiResponse } from '@atelier/contracts';
import type { HeaderBag } from '@atelier/observability';
import { readActorHeader, runInternalApi } from '../common/internal-auth.util';
import { PAYMENT_CONFIG_TOKEN, type PaymentPromoConfig } from '../config/env';
import {
  CampaignsFlashSaleService,
  type FlashSaleEventDto,
  type FlashSaleReleaseResult,
  type FlashSaleReserveResult,
  type MarketingCampaignAdminDto,
  type PromoBannerDto,
  type PublicMarketingCampaignDto,
} from './campaigns-flash-sale.service';

@Controller('v1')
export class CampaignsFlashSaleController {
  constructor(
    private readonly service: CampaignsFlashSaleService,
    @Optional()
    @Inject(PAYMENT_CONFIG_TOKEN)
    private readonly config?: PaymentPromoConfig,
  ) {}

  @Get('campaigns/public')
  listPublicCampaigns(
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<PublicMarketingCampaignDto[]>> {
    return runInternalApi(headers, this.config, () => this.service.listPublicCampaigns());
  }

  @Get('campaigns/public/:slug')
  getPublicCampaignBySlug(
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
    return runInternalApi(headers, this.config, () => this.service.getPublicCampaignBySlug(slug));
  }

  @Get('campaigns')
  listCampaigns(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ items: MarketingCampaignAdminDto[]; total: number }>> {
    return runInternalApi(headers, this.config, () => this.service.listCampaigns(query));
  }

  @Post('campaigns')
  @HttpCode(HttpStatus.CREATED)
  createCampaign(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<MarketingCampaignAdminDto>> {
    return runInternalApi(headers, this.config, () =>
      this.service.createCampaign(body, readActorHeader(headers)),
    );
  }

  @Get('campaigns/:id')
  getCampaignById(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<MarketingCampaignAdminDto>> {
    return runInternalApi(headers, this.config, () => this.service.getCampaignById(id));
  }

  @Patch('campaigns/:id')
  updateCampaign(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<MarketingCampaignAdminDto>> {
    return runInternalApi(headers, this.config, () => this.service.updateCampaign(id, body));
  }

  @Delete('campaigns/:id')
  deleteCampaign(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ id: string; deleted: boolean; status: string }>> {
    return runInternalApi(headers, this.config, () => this.service.deleteCampaign(id));
  }

  @Get('flash-sales/active')
  listActiveFlashSales(
    @Query('nowIso') nowIso: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<FlashSaleEventDto[]>> {
    return runInternalApi(headers, this.config, () => this.service.listActiveFlashSales(nowIso));
  }

  @Post('flash-sales/reserve')
  @HttpCode(HttpStatus.OK)
  reserveFlashSale(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<FlashSaleReserveResult | { reserved: true; items: FlashSaleReserveResult[] }>
  > {
    return runInternalApi(headers, this.config, () => this.service.reserveFlashSale(body));
  }

  @Post('flash-sales/release')
  @HttpCode(HttpStatus.OK)
  releaseFlashSale(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<FlashSaleReleaseResult>> {
    return runInternalApi(headers, this.config, () => this.service.releaseFlashSale(body));
  }

  @Post('flash-sales/tick')
  @HttpCode(HttpStatus.OK)
  runLifecycleTick(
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
    return runInternalApi(headers, this.config, () =>
      this.service.syncScheduledTransitions(body?.nowIso),
    );
  }

  @Get('flash-sales')
  listFlashSales(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ items: FlashSaleEventDto[]; total: number }>> {
    return runInternalApi(headers, this.config, () => this.service.listFlashSales(query));
  }

  @Post('flash-sales')
  @HttpCode(HttpStatus.CREATED)
  createFlashSale(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<FlashSaleEventDto>> {
    return runInternalApi(headers, this.config, () =>
      this.service.createFlashSale(body, readActorHeader(headers)),
    );
  }

  @Get('flash-sales/:id')
  getFlashSaleById(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<FlashSaleEventDto>> {
    return runInternalApi(headers, this.config, () => this.service.getFlashSaleById(id));
  }

  @Patch('flash-sales/:id')
  updateFlashSale(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<FlashSaleEventDto>> {
    return runInternalApi(headers, this.config, () => this.service.updateFlashSale(id, body));
  }

  @Get('promo-banners/active')
  listActivePromoBanners(
    @Query('placement') placement: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<PromoBannerDto[]>> {
    return runInternalApi(headers, this.config, () =>
      this.service.listActivePromoBanners(placement),
    );
  }

  @Get('promo-banners')
  listPromoBanners(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ items: PromoBannerDto[]; total: number }>> {
    return runInternalApi(headers, this.config, () => this.service.listPromoBanners(query));
  }

  @Post('promo-banners')
  @HttpCode(HttpStatus.CREATED)
  createPromoBanner(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<PromoBannerDto>> {
    return runInternalApi(headers, this.config, () => this.service.createPromoBanner(body));
  }

  @Patch('promo-banners/:id')
  updatePromoBanner(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<PromoBannerDto>> {
    return runInternalApi(headers, this.config, () => this.service.updatePromoBanner(id, body));
  }

  @Delete('promo-banners/:id')
  deletePromoBanner(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ id: string; deleted: boolean }>> {
    return runInternalApi(headers, this.config, () => this.service.deletePromoBanner(id));
  }
}
