import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import {
  createApiResponse,
  type ApiResponse,
} from '@atelier/contracts';
import { getCorrelationIdFromRequest } from '../common/api-exception';
import { assertInternalSecret } from '../common/internal-secret';
import { INVENTORY_CONFIG_TOKEN, SERVICE_NAME, type InventoryConfig } from '../config/env';
import {
  BiInventoryHealthService,
  type BiInventoryHealthResponse,
  type BiInventoryRefreshResult,
  type BiSupplierProfitabilityResponse,
  type NhapAiInputsResponse,
} from './bi-inventory-health.service';

@Controller('v1/internal')
export class BiInventoryHealthController {
  constructor(
    @Inject(INVENTORY_CONFIG_TOKEN) private readonly config: InventoryConfig,
    private readonly biService: BiInventoryHealthService,
  ) {}

  private assertInternalSecret(req: Request): void {
    assertInternalSecret(req, this.config.internalServiceSecret);
  }

  @Get('bi/inventory-health')
  async getInventoryHealth(
    @Query('warehouseCode') warehouseCode: string | undefined,
    @Query('supplierId') supplierId: string | undefined,
    @Query('skuId') skuId: string | undefined,
    @Query('belowRopOnly') belowRopOnly: string | undefined,
    @Query('deadStockOnly') deadStockOnly: string | undefined,
    @Query('capitalPriorityOnly') capitalPriorityOnly: string | undefined,
    @Query('refresh') refresh: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<BiInventoryHealthResponse>> {
    this.assertInternalSecret(req);
    const data = await this.biService.getInventoryHealth({
      warehouseCode,
      supplierId,
      skuId,
      belowRopOnly,
      deadStockOnly,
      capitalPriorityOnly,
      refresh,
    });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('bi/supplier-profitability')
  async getSupplierProfitability(
    @Query('supplierId') supplierId: string | undefined,
    @Query('slaTier') slaTier: string | undefined,
    @Query('refresh') refresh: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<BiSupplierProfitabilityResponse>> {
    this.assertInternalSecret(req);
    const data = await this.biService.getSupplierProfitability({
      supplierId,
      slaTier,
      refresh,
    });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('bi/nhap-ai-inputs')
  async getNhapAiInputs(
    @Query('skuId') skuId: string | undefined,
    @Query('warehouseCode') warehouseCode: string | undefined,
    @Query('supplierId') supplierId: string | undefined,
    @Query('belowRopOnly') belowRopOnly: string | undefined,
    @Query('refresh') refresh: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<NhapAiInputsResponse>> {
    this.assertInternalSecret(req);
    const data = await this.biService.getNhapAiInputs({
      skuId,
      warehouseCode,
      supplierId,
      belowRopOnly,
      refresh,
    });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('bi/refresh')
  @HttpCode(HttpStatus.OK)
  async refreshBiFacts(@Req() req: Request): Promise<ApiResponse<BiInventoryRefreshResult>> {
    this.assertInternalSecret(req);
    const data = await this.biService.refreshBiInventoryFacts();
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }
}
