import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Put,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import {
  asRecord,
  createApiResponse,
  parseOptionalBoolean,
  type ApiResponse,
  type ShowroomAvailabilityResult,
  type ShowroomGeo,
} from '@atelier/contracts';
import { getCorrelationIdFromRequest } from '../common/api-exception';
import { assertInternalSecret } from '../common/internal-secret';
import {
  INVENTORY_CONFIG_TOKEN,
  SERVICE_NAME,
  type InventoryConfig,
} from '../config/env';
import {
  ShowroomGeoService,
  type CommitAndShipShowroomStockResult,
  type HoldShowroomStockResult,
  type PaginatedShowroomsResult,
  type ReleaseShowroomStockResult,
} from '../services/showroom-geo.service';

function normalizeHoldOrReleaseBody(body: unknown): unknown {
  const obj = asRecord(body);
  if (!obj) {
    return body;
  }
  return {
    ...obj,
    ...(obj.warehouseId === undefined && obj.pickupWarehouseId !== undefined
      ? { warehouseId: obj.pickupWarehouseId }
      : {}),
    ...(obj.reservationRef === undefined && obj.referenceId !== undefined
      ? { reservationRef: obj.referenceId }
      : obj.reservationRef === undefined && obj.orderCode !== undefined
        ? { reservationRef: obj.orderCode }
        : {}),
  };
}

@Controller('internal/showrooms')
export class ShowroomGeoController {
  constructor(
    @Inject(INVENTORY_CONFIG_TOKEN) private readonly config: InventoryConfig,
    private readonly showroomGeoService: ShowroomGeoService,
  ) {}

  private assertInternalSecret(req: Request): void {
    assertInternalSecret(req, this.config.internalServiceSecret);
  }

  @Get()
  async listShowrooms(
    @Query('page') page: string | undefined,
    @Query('limit') limit: string | undefined,
    @Query('provinceCity') provinceCity: string | undefined,
    @Query('province') province: string | undefined,
    @Query('isPublicOnly') isPublicOnly: string | undefined,
    @Query('search') search: string | undefined,
    @Query('q') q: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<PaginatedShowroomsResult>> {
    this.assertInternalSecret(req);
    const data = await this.showroomGeoService.listShowrooms({
      ...(page !== undefined && page !== '' ? { page: Number(page) } : {}),
      ...(limit !== undefined && limit !== '' ? { limit: Number(limit) } : {}),
      ...(provinceCity || province
        ? { provinceCity: (provinceCity ?? province)!.trim() }
        : {}),
      ...(parseOptionalBoolean(isPublicOnly) !== undefined
        ? { isPublicOnly: parseOptionalBoolean(isPublicOnly) }
        : {}),
      ...(search || q ? { search: (search ?? q)!.trim() } : {}),
    });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('availability')
  async getShowroomAvailability(
    @Query('productId') productId: string | undefined,
    @Query('variantId') variantId: string | undefined,
    @Query('skuId') skuId: string | undefined,
    @Query('skuIds') skuIds: string | string[] | undefined,
    @Query('skuCode') skuCode: string | undefined,
    @Query('colorName') colorName: string | undefined,
    @Query('sizeCode') sizeCode: string | undefined,
    @Query('districtQuery') districtQuery: string | undefined,
    @Query('districtName') districtName: string | undefined,
    @Query('provinceQuery') provinceQuery: string | undefined,
    @Query('provinceCity') provinceCity: string | undefined,
    @Query('latitude') latitude: string | undefined,
    @Query('longitude') longitude: string | undefined,
    @Query('channel') channel: string | undefined,
    @Query('maxFallbacks') maxFallbacks: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<ShowroomAvailabilityResult>> {
    this.assertInternalSecret(req);
    const data = await this.showroomGeoService.queryShowroomAvailability({
      ...(productId ? { productId } : {}),
      ...(variantId ? { variantId } : {}),
      ...(skuId ? { skuId } : {}),
      ...(skuIds ? { skuIds } : {}),
      ...(skuCode ? { skuCode } : {}),
      ...(colorName ? { colorName } : {}),
      ...(sizeCode ? { sizeCode } : {}),
      ...(districtQuery ? { districtQuery } : {}),
      ...(districtName ? { districtName } : {}),
      ...(provinceQuery ? { provinceQuery } : {}),
      ...(provinceCity ? { provinceCity } : {}),
      ...(latitude !== undefined && latitude !== '' ? { latitude } : {}),
      ...(longitude !== undefined && longitude !== '' ? { longitude } : {}),
      ...(channel ? { channel } : {}),
      ...(maxFallbacks !== undefined && maxFallbacks !== ''
        ? { maxFallbacks }
        : {}),
    });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('availability')
  @HttpCode(HttpStatus.OK)
  async postShowroomAvailability(
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<ShowroomAvailabilityResult>> {
    this.assertInternalSecret(req);
    const data = await this.showroomGeoService.queryShowroomAvailability(body);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('hold')
  @HttpCode(HttpStatus.OK)
  async holdShowroomStock(
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<HoldShowroomStockResult>> {
    this.assertInternalSecret(req);
    const data = await this.showroomGeoService.holdShowroomStock(
      normalizeHoldOrReleaseBody(body),
    );
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('release')
  @HttpCode(HttpStatus.OK)
  async releaseShowroomStock(
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<ReleaseShowroomStockResult>> {
    this.assertInternalSecret(req);
    const data = await this.showroomGeoService.releaseShowroomStock(
      normalizeHoldOrReleaseBody(body),
    );
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('commit-and-ship')
  @HttpCode(HttpStatus.OK)
  async commitAndShipShowroomStock(
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<CommitAndShipShowroomStockResult>> {
    this.assertInternalSecret(req);
    const correlationId = getCorrelationIdFromRequest(req);
    const data = await this.showroomGeoService.commitAndShipShowroomStock(
      normalizeHoldOrReleaseBody(body),
      { correlationId },
    );
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Put(':warehouseId/geo')
  @HttpCode(HttpStatus.OK)
  async upsertShowroomGeo(
    @Param('warehouseId') warehouseId: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<ShowroomGeo>> {
    this.assertInternalSecret(req);
    const data = await this.showroomGeoService.upsertShowroomGeo(
      warehouseId,
      body,
    );
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }
}
