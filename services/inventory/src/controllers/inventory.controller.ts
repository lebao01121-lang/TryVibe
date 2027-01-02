import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import {
  asRecord,
  BatchAvailabilityRequestSchema,
  BatchCycleCountRequestDtoSchema,
  createApiResponse,
  ErrorCode,
  InventoryLedgerReason,
  InventoryValuationsQuerySchema,
  OutboundShipRequestSchema,
  parseOptionalBoolean,
  parseOptionalInt,
  readSingleHeader,
  ReserveStockRequestSchema,
  RmaRestockRequestSchema,
  StockCardQuerySchema,
  WarehouseTypeSchema,
  type ApiResponse,
  type BatchAvailabilityResponse,
  type BatchCycleCountResponseDto,
  type InventoryValuationsResponseDto,
  type OutboundShipResponse,
  type ReserveStockResponse,
  type StockCardResponseDto,
  type StockReservationAdminDto,
} from '@atelier/contracts';
import { isProductionRuntime } from '@atelier/observability';
import {
  ApiDomainException,
  getCorrelationIdFromRequest,
  getTraceparentFromRequest,
  parseWithZod,
} from '../common/api-exception';
import { assertInternalSecret } from '../common/internal-secret';
import { INVENTORY_CONFIG_TOKEN, SERVICE_NAME, type InventoryConfig } from '../config/env';
import {
  InventoryService,
  type ExpireSweepResult,
  type InventoryAdjustmentResult,
  type InventoryOpsSummaryDto,
  type LowStockSkusResponseDto,
  type PaginatedLedgerResult,
  type RmaRestockResult,
  type StockLevelAdminExtendedDto,
  type SyncCatalogSkusResult,
  type UpdateSafetyThresholdResult,
  type WarehouseAdminViewDto,
} from '../services/inventory.service';

const OptionalCommitBodySchema = z
  .object({
    reservationId: z.string().min(1).optional(),
    referenceId: z.string().min(1).optional(),
    orderId: z.string().min(1).optional(),
    idempotencyKey: z.string().min(1).optional(),
  })
  .optional();

const OptionalReleaseBodySchema = z
  .object({
    reservationId: z.string().min(1).optional(),
    referenceId: z.string().min(1).optional(),
    idempotencyKey: z.string().trim().min(1).max(160).optional(),
    reason: z
      .enum([InventoryLedgerReason.RELEASE_EXPIRED, InventoryLedgerReason.CANCEL_RELEASE])
      .default(InventoryLedgerReason.CANCEL_RELEASE),
    items: z
      .array(
        z.object({
          skuId: z.string().trim().min(1),
          qty: z.number().int().positive(),
          warehouseCode: z.string().trim().min(1).optional(),
        }),
      )
      .min(1)
      .optional(),
  })
  .optional();

const TestSetStockSchema = z.object({
  skuId: z.string().trim().min(1),
  availableQty: z.number().int().nonnegative(),
  reservedQty: z.number().int().nonnegative().optional(),
  committedQty: z.number().int().nonnegative().optional(),
  warehouseCode: z.string().trim().min(1).optional(),
  productId: z.string().trim().min(1).optional(),
});

const TestExpireReservationSchema = z
  .object({
    referenceId: z.string().trim().min(1).optional(),
    reservationId: z.string().trim().min(1).optional(),
  })
  .refine((v) => Boolean(v.referenceId || v.reservationId), {
    message: 'Either referenceId or reservationId is required',
  });

const SyncCatalogSkusSchema = z.object({
  skus: z
    .array(
      z.object({
        skuId: z.string().trim().min(1),
        skuCode: z.string().trim().min(1).optional(),
        productId: z.string().trim().min(1),
        sizeCode: z.string().trim().optional(),
        defaultQty: z.number().int().nonnegative().optional(),
      }),
    )
    .max(1000),
});

const AdjustmentBodySchema = z
  .object({
    sku: z.string().trim().min(1).optional(),
    skuId: z.string().trim().min(1).optional(),
    warehouseCode: z.string().trim().min(1),
    deltaAvailable: z.coerce.number().int().optional(),
    deltaQty: z.coerce.number().int().optional(),
    deltaDamaged: z.coerce.number().int().optional(),
    reasonCode: z.string().trim().min(1).max(80).optional(),
    reason: z.string().trim().min(1).max(80).optional(),
    note: z.string().max(600).optional(),
    actorId: z.string().trim().max(128).optional(),
    actorEmail: z.string().trim().max(255).optional(),
  })
  .refine((v) => Boolean(v.sku || v.skuId), {
    message: 'Cần cung cấp sku hoặc skuId.',
  })
  .refine((v) => Boolean(v.reasonCode || v.reason), {
    message: 'Cần cung cấp lý do điều chỉnh (reasonCode).',
  });

const CreateWarehouseBodySchema = z.object({
  code: z.string().trim().min(2).max(40),
  name: z.string().trim().min(2).max(160),
  city: z.string().trim().min(1).max(120),
  address: z.string().max(400).nullable().optional(),
  isActive: z.boolean().optional(),
  warehouseType: WarehouseTypeSchema.optional(),
  type: WarehouseTypeSchema.optional(),
  provinceCode: z.string().trim().max(32).optional(),
  supports2hDelivery: z.boolean().optional(),
  priority: z.coerce.number().int().optional(),
});

const UpdateWarehouseBodySchema = z.object({
  name: z.string().trim().min(2).max(160).optional(),
  city: z.string().trim().min(1).max(120).optional(),
  address: z.string().max(400).nullable().optional(),
  isActive: z.boolean().optional(),
  warehouseType: WarehouseTypeSchema.optional(),
  type: WarehouseTypeSchema.optional(),
  provinceCode: z.string().trim().max(32).optional(),
  supports2hDelivery: z.boolean().optional(),
  priority: z.coerce.number().int().optional(),
});

const UpdateThresholdBodySchema = z
  .object({
    safetyThreshold: z.coerce.number().int().nonnegative().max(100_000).optional(),
    lowStockThreshold: z.coerce.number().int().nonnegative().max(100_000).optional(),
    threshold: z.coerce.number().int().nonnegative().max(100_000).optional(),
    warehouseCode: z.string().trim().min(1).optional(),
  })
  .refine(
    (v) =>
      v.safetyThreshold !== undefined ||
      v.lowStockThreshold !== undefined ||
      v.threshold !== undefined,
    { message: 'Cần cung cấp giá trị safetyThreshold.' },
  );

@Controller('v1')
export class InventoryApiController {
  constructor(
    @Inject(INVENTORY_CONFIG_TOKEN) private readonly config: InventoryConfig,
    private readonly inventoryService: InventoryService,
  ) {}

  private assertInternalSecret(req: Request): void {
    assertInternalSecret(req, this.config.internalServiceSecret);
  }

  private assertNotProductionTestRoute(routeName: string): void {
    if (isProductionRuntime(this.config.nodeEnv, process.env.NODE_ENV)) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        `Endpoint kiểm thử nội bộ (${routeName}) bị chặn trong môi trường production.`,
      );
    }
  }

  @Post(['inventory/availability/batch', 'inventory/batch-availability'])
  @HttpCode(HttpStatus.OK)
  async getBatchAvailability(
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<BatchAvailabilityResponse>> {
    const input = parseWithZod(BatchAvailabilityRequestSchema, body);
    const data = await this.inventoryService.getBatchAvailability(input);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('inventory/reservations')
  @HttpCode(HttpStatus.CREATED)
  async reserveStock(
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<ReserveStockResponse>> {
    this.assertInternalSecret(req);
    const correlationId = getCorrelationIdFromRequest(req);
    const headerKey = readSingleHeader(req.headers, 'idempotency-key');
    const bodyObj = asRecord(body);
    const mergedBody = bodyObj
      ? {
          ...(headerKey && !('idempotencyKey' in bodyObj) ? { idempotencyKey: headerKey } : {}),
          ...bodyObj,
        }
      : body;

    const input = parseWithZod(ReserveStockRequestSchema, mergedBody);
    const data = await this.inventoryService.reserveStock(input, correlationId);
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('inventory/reservations/:referenceId/commit')
  @HttpCode(HttpStatus.OK)
  async commitReservation(
    @Param('referenceId') referenceId: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<ReserveStockResponse>> {
    this.assertInternalSecret(req);
    const bodyObj = asRecord(body);
    const parsedBody =
      bodyObj && Object.keys(bodyObj).length > 0
        ? parseWithZod(OptionalCommitBodySchema, bodyObj)
        : undefined;
    const data = await this.inventoryService.commitReservation(referenceId, parsedBody);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('inventory/reservations/:referenceId/release')
  @HttpCode(HttpStatus.OK)
  async releaseReservation(
    @Param('referenceId') referenceId: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<ReserveStockResponse>> {
    this.assertInternalSecret(req);
    const correlationId = getCorrelationIdFromRequest(req);
    const bodyObj = asRecord(body);
    const parsedBody =
      bodyObj && Object.keys(bodyObj).length > 0
        ? parseWithZod(OptionalReleaseBodySchema, bodyObj)
        : undefined;
    const data = await this.inventoryService.releaseReservation(
      referenceId,
      parsedBody,
      correlationId,
    );
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('inventory/internal/run-expire')
  @HttpCode(HttpStatus.OK)
  async runExpireSweep(@Req() req: Request): Promise<ApiResponse<ExpireSweepResult>> {
    this.assertInternalSecret(req);
    const correlationId = getCorrelationIdFromRequest(req);
    const data = await this.inventoryService.runExpireSweep(correlationId);
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('inventory/internal/test-set-stock')
  @HttpCode(HttpStatus.OK)
  async testSetStock(
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<
    ApiResponse<{
      skuId: string;
      availableQty: number;
      reservedQty: number;
      redisSyncedQty: number;
    }>
  > {
    this.assertNotProductionTestRoute('internal/test-set-stock');
    this.assertInternalSecret(req);
    const input = parseWithZod(TestSetStockSchema, body);
    const data = await this.inventoryService.testSetStock(input);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('inventory/internal/test-expire-reservation')
  @HttpCode(HttpStatus.OK)
  async testExpireReservation(
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<
    ApiResponse<{
      updatedCount: number;
      reservationId: string;
      referenceId: string;
      expiresAt: string;
    }>
  > {
    this.assertNotProductionTestRoute('internal/test-expire-reservation');
    this.assertInternalSecret(req);
    const input = parseWithZod(TestExpireReservationSchema, body);
    const data = await this.inventoryService.testExpireReservation(input);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('inventory/internal/sync-catalog-skus')
  @HttpCode(HttpStatus.OK)
  async syncCatalogSkus(
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<SyncCatalogSkusResult>> {
    this.assertInternalSecret(req);
    const input = parseWithZod(SyncCatalogSkusSchema, body);
    const data = await this.inventoryService.syncCatalogSkus(input.skus);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get(['inventory/low-stock', 'inventory/internal/low-stock'])
  async getLowStock(
    @Query('threshold') thresholdRaw: string | undefined,
    @Query('warehouseCode') warehouseCode: string | undefined,
    @Query('limit') limitRaw: string | undefined,
    @Query('includeOutOfStock') includeOutOfStockRaw: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<LowStockSkusResponseDto>> {
    this.assertInternalSecret(req);
    const hasThreshold = thresholdRaw !== undefined && thresholdRaw.trim() !== '';
    const parsedThreshold = hasThreshold ? parseOptionalInt(thresholdRaw) : undefined;
    if (hasThreshold && (parsedThreshold === undefined || parsedThreshold < 0)) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Query parameter threshold phải là số nguyên không âm.',
      );
    }
    const data = await this.inventoryService.listLowStockSkus({
      threshold: parsedThreshold,
      warehouseCode,
      limit: parseOptionalInt(limitRaw),
      includeOutOfStock: parseOptionalBoolean(includeOutOfStockRaw, true),
    });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('inventory/ops/summary')
  async getOpsSummary(@Req() req: Request): Promise<ApiResponse<InventoryOpsSummaryDto>> {
    this.assertInternalSecret(req);
    const data = await this.inventoryService.getOpsSummary();
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post(['inventory/internal/outbound-ship', 'internal/inventory/outbound-ship'])
  @HttpCode(HttpStatus.OK)
  async outboundShip(
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<OutboundShipResponse>> {
    this.assertInternalSecret(req);
    const input = parseWithZod(OutboundShipRequestSchema, body);
    const correlationId = getCorrelationIdFromRequest(req);
    const traceparent = getTraceparentFromRequest(req);
    const data = await this.inventoryService.outboundShip(input, { correlationId, traceparent });
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post(['inventory/rma-restock', 'internal/inventory/rma-restock'])
  @HttpCode(HttpStatus.OK)
  async rmaRestock(
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<RmaRestockResult>> {
    this.assertInternalSecret(req);
    const input = parseWithZod(RmaRestockRequestSchema, body);
    const correlationId = getCorrelationIdFromRequest(req);
    const traceparent = getTraceparentFromRequest(req);
    const data = await this.inventoryService.rmaRestock(input, correlationId, traceparent);
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('inventory/adjustments')
  @HttpCode(HttpStatus.CREATED)
  async createAdjustment(
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<InventoryAdjustmentResult>> {
    this.assertInternalSecret(req);
    const input = parseWithZod(AdjustmentBodySchema, body);
    const correlationId = getCorrelationIdFromRequest(req);
    const actorId =
      input.actorId ??
      readSingleHeader(req.headers, 'x-user-id') ??
      readSingleHeader(req.headers, 'x-actor-id');
    const actorEmail = input.actorEmail ?? readSingleHeader(req.headers, 'x-user-email');

    const data = await this.inventoryService.createAdjustment(
      {
        sku: (input.sku ?? input.skuId)!,
        warehouseCode: input.warehouseCode,
        deltaAvailable: input.deltaAvailable ?? input.deltaQty ?? 0,
        deltaDamaged: input.deltaDamaged ?? 0,
        reasonCode: (input.reasonCode ?? input.reason)!,
        note: input.note,
        actorId,
        actorEmail,
      },
      correlationId,
    );
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('inventory/cycle-count')
  @HttpCode(HttpStatus.OK)
  async batchCycleCount(
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<BatchCycleCountResponseDto>> {
    this.assertInternalSecret(req);
    const input = parseWithZod(BatchCycleCountRequestDtoSchema, body);
    const correlationId = getCorrelationIdFromRequest(req);
    const actorId =
      input.actorId ??
      readSingleHeader(req.headers, 'x-user-id') ??
      readSingleHeader(req.headers, 'x-actor-id');
    const actorEmail = input.actorEmail ?? readSingleHeader(req.headers, 'x-user-email');

    const data = await this.inventoryService.batchCycleCount(
      {
        ...input,
        actorId: actorId ?? undefined,
        actorEmail: actorEmail ?? undefined,
      },
      correlationId,
    );
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Get(['inventory/warehouses', 'inventory/admin/warehouses'])
  async listWarehouses(@Req() req: Request): Promise<ApiResponse<WarehouseAdminViewDto[]>> {
    this.assertInternalSecret(req);
    const data = await this.inventoryService.listAdminWarehouses();
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('inventory/warehouses')
  @HttpCode(HttpStatus.CREATED)
  async createWarehouse(
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<WarehouseAdminViewDto>> {
    this.assertInternalSecret(req);
    const input = parseWithZod(CreateWarehouseBodySchema, body);
    const data = await this.inventoryService.createWarehouse({
      code: input.code,
      name: input.name,
      city: input.city,
      address: input.address,
      isActive: input.isActive,
      warehouseType: input.warehouseType ?? input.type,
      provinceCode: input.provinceCode,
      supports2hDelivery: input.supports2hDelivery,
      priority: input.priority,
    });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Patch('inventory/warehouses/:code')
  @HttpCode(HttpStatus.OK)
  async updateWarehouse(
    @Param('code') code: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<{ before: WarehouseAdminViewDto; after: WarehouseAdminViewDto }>> {
    this.assertInternalSecret(req);
    const input = parseWithZod(UpdateWarehouseBodySchema, body);
    const data = await this.inventoryService.updateWarehouse(code, {
      name: input.name,
      city: input.city,
      address: input.address,
      isActive: input.isActive,
      warehouseType: input.warehouseType ?? input.type,
      provinceCode: input.provinceCode,
      supports2hDelivery: input.supports2hDelivery,
      priority: input.priority,
    });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Patch('inventory/stock/:sku/threshold')
  @HttpCode(HttpStatus.OK)
  async updateSafetyThreshold(
    @Param('sku') sku: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<UpdateSafetyThresholdResult>> {
    this.assertInternalSecret(req);
    const input = parseWithZod(UpdateThresholdBodySchema, body);
    const threshold = (input.safetyThreshold ?? input.lowStockThreshold ?? input.threshold)!;
    const data = await this.inventoryService.updateSafetyThreshold({
      sku,
      safetyThreshold: threshold,
      warehouseCode: input.warehouseCode,
    });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get(['inventory/ledger', 'inventory/admin/ledger'])
  async listLedger(
    @Query('sku') sku: string | undefined,
    @Query('skuId') skuId: string | undefined,
    @Query('warehouseCode') warehouseCode: string | undefined,
    @Query('movementType') movementType: string | undefined,
    @Query('reason') reason: string | undefined,
    @Query('referenceId') referenceId: string | undefined,
    @Query('page') page: string | undefined,
    @Query('limit') limit: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<PaginatedLedgerResult>> {
    this.assertInternalSecret(req);
    const data = await this.inventoryService.listAdminLedger({
      sku,
      skuId,
      warehouseCode,
      movementType,
      reason,
      referenceId,
      page: parseOptionalInt(page),
      limit: parseOptionalInt(limit),
    });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('inventory/admin/stock-levels')
  async listAdminStockLevels(
    @Query('warehouseCode') warehouseCode: string | undefined,
    @Query('lowStockOnly') lowStockOnly: string | undefined,
    @Query('outOfStockOnly') outOfStockOnly: string | undefined,
    @Query('q') q: string | undefined,
    @Query('limit') limit: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<StockLevelAdminExtendedDto[]>> {
    this.assertInternalSecret(req);
    const data = await this.inventoryService.listAdminStockLevels({
      warehouseCode,
      lowStockOnly: parseOptionalBoolean(lowStockOnly, false),
      outOfStockOnly: parseOptionalBoolean(outOfStockOnly, false),
      q,
      limit: parseOptionalInt(limit),
    });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('inventory/admin/reservations')
  async listAdminReservations(
    @Query('status') status: string | undefined,
    @Query('referenceId') referenceId: string | undefined,
    @Query('limit') limit: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<StockReservationAdminDto[]>> {
    this.assertInternalSecret(req);
    const data = await this.inventoryService.listAdminReservations({
      status,
      referenceId,
      limit: parseOptionalInt(limit),
    });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get(['inventory/stock-card/:skuId', 'inventory/admin/stock-card/:skuId'])
  async getStockCard(
    @Param('skuId') skuId: string,
    @Query('warehouseId') warehouseId: string | undefined,
    @Query('warehouseCode') warehouseCode: string | undefined,
    @Query('dateFrom') dateFrom: string | undefined,
    @Query('dateTo') dateTo: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<StockCardResponseDto>> {
    this.assertInternalSecret(req);
    const query = parseWithZod(StockCardQuerySchema, {
      ...(warehouseId ? { warehouseId } : {}),
      ...(warehouseCode ? { warehouseCode } : {}),
      ...(dateFrom ? { dateFrom } : {}),
      ...(dateTo ? { dateTo } : {}),
    });
    const data = await this.inventoryService.getStockCard(skuId, query);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get(['inventory/valuations', 'inventory/admin/valuations'])
  async getValuations(
    @Query('warehouseId') warehouseId: string | undefined,
    @Query('warehouseCode') warehouseCode: string | undefined,
    @Query('skuId') skuId: string | undefined,
    @Query('search') search: string | undefined,
    @Query('q') q: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<InventoryValuationsResponseDto>> {
    this.assertInternalSecret(req);
    const query = parseWithZod(InventoryValuationsQuerySchema, {
      ...(warehouseId ? { warehouseId } : {}),
      ...(warehouseCode ? { warehouseCode } : {}),
      ...(skuId ? { skuId } : {}),
      ...(search ? { search } : {}),
      ...(q ? { q } : {}),
    });
    const data = await this.inventoryService.getValuations(query);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }
}
