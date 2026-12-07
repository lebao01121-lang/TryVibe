import * as crypto from 'node:crypto';
import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import {
  createApiResponse,
  ErrorCode,
  type ApiResponse,
  type PartnerForecastCalendarResponse,
} from '@atelier/contracts';
import { ApiDomainException, getCorrelationIdFromRequest } from '../common/api-exception';
import { INVENTORY_CONFIG_TOKEN, SERVICE_NAME, type InventoryConfig } from '../config/env';
import {
  BiInventoryHealthService,
  type BiInventoryHealthResponse,
  type BiInventoryRefreshResult,
  type BiSupplierProfitabilityResponse,
  type NhapAiInputsResponse,
} from './bi-inventory-health.service';

function timingSafeSecretEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

@Controller('v1/internal')
export class BiInventoryHealthController {
  constructor(
    @Inject(INVENTORY_CONFIG_TOKEN) private readonly config: InventoryConfig,
    private readonly biService: BiInventoryHealthService,
  ) {}

  private assertInternalSecret(req: Request): void {
    const raw = req.headers['x-internal-secret'];
    const candidate = (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? '';
    const expected = this.config.internalServiceSecret;
    if (!candidate || !expected || !timingSafeSecretEquals(candidate, expected)) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        'Thiếu hoặc sai mã xác thực nội bộ (x-internal-secret).',
      );
    }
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

  @Get('partner/:supplierId/forecast-calendar')
  async getPartnerForecastCalendar(
    @Param('supplierId') supplierId: string,
    @Query('refresh') refresh: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<PartnerForecastCalendarResponse>> {
    this.assertInternalSecret(req);
    // Strict cross-tenant check when BFF forwards x-supplier-id
    const rawHeaderSup = req.headers['x-supplier-id'];
    const headerSupplierId = (Array.isArray(rawHeaderSup) ? rawHeaderSup[0] : rawHeaderSup)?.trim();
    if (headerSupplierId && headerSupplierId !== supplierId.trim()) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        'Không được phép truy vấn dự báo của nhà cung cấp khác.',
      );
    }
    const data = await this.biService.getPartnerForecastCalendar(supplierId, { refresh });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }
}
