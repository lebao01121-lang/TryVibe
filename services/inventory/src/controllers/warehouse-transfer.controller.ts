import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Optional,
  Param,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import {
  createApiResponse,
  readSingleHeader,
  type ApiResponse,
} from '@atelier/contracts';
import {
  getCorrelationIdFromRequest,
  parseWithZod,
} from '../common/api-exception';
import {
  assertInternalSecret,
  resolveExpectedInternalSecret,
} from '../common/internal-secret';
import {
  INVENTORY_CONFIG_TOKEN,
  SERVICE_NAME,
  type InventoryConfig,
} from '../config/env';
import {
  WarehouseTransferService,
  type WarehouseTransferOrderDto,
} from '../services/warehouse-transfer.service';

const FlexibleCreateTransferSchema = z
  .object({
    fromWarehouseCode: z.string().trim().min(1).max(64),
    toWarehouseCode: z.string().trim().min(1).max(64),
    expectedArrivalDate: z.string().trim().max(32).nullable().optional(),
    note: z.string().max(600).nullable().optional(),
    items: z
      .array(
        z
          .object({
            skuId: z.string().trim().min(1).optional(),
            sku: z.string().trim().min(1).optional(),
            skuCode: z.string().trim().min(1).optional(),
            requestedQty: z.coerce.number().int().positive().max(100_000).optional(),
            quantity: z.coerce.number().int().positive().max(100_000).optional(),
          })
          .refine((it) => Boolean(it.skuId || it.sku || it.skuCode), {
            message: 'Mỗi dòng chuyển kho cần có skuId hoặc skuCode.',
          })
          .refine((it) => (it.requestedQty ?? it.quantity ?? 0) > 0, {
            message: 'Số lượng yêu cầu chuyển kho phải > 0.',
          }),
      )
      .min(1)
      .max(200),
  })
  .refine((v) => v.fromWarehouseCode.toUpperCase() !== v.toWarehouseCode.toUpperCase(), {
    message: 'Kho xuất và kho nhận phải khác nhau.',
  });

const OptionalActionBodySchema = z
  .object({
    note: z.string().max(600).optional(),
    reason: z.string().max(600).optional(),
  })
  .optional();

const FlexibleReceiveTransferSchema = z
  .object({
    note: z.string().max(600).nullable().optional(),
    items: z
      .array(
        z.object({
          transferItemId: z.string().trim().min(1).optional(),
          skuId: z.string().trim().min(1).optional(),
          skuCode: z.string().trim().min(1).optional(),
          acceptedQty: z.coerce.number().int().nonnegative(),
          damagedQty: z.coerce.number().int().nonnegative().default(0),
        }),
      )
      .max(200)
      .optional(),
  })
  .optional();

@Controller('v1/inventory/transfer-orders')
export class WarehouseTransferController {
  constructor(
    private readonly transferService: WarehouseTransferService,
    @Optional() @Inject(INVENTORY_CONFIG_TOKEN) private readonly config?: InventoryConfig,
  ) {}

  private assertInternalAuth(req: Request): void {
    assertInternalSecret(req, resolveExpectedInternalSecret(this.config?.internalServiceSecret));
  }

  @Get()
  async listTransferOrders(
    @Query('status') status: string | undefined,
    @Query('fromWarehouseCode') fromWarehouseCode: string | undefined,
    @Query('toWarehouseCode') toWarehouseCode: string | undefined,
    @Query('limit') limit: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<WarehouseTransferOrderDto[]>> {
    this.assertInternalAuth(req);
    const data = await this.transferService.listTransferOrders({
      status,
      fromWarehouseCode,
      toWarehouseCode,
      limit: limit ? Number.parseInt(limit, 10) : undefined,
    });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get(':id')
  async getTransferOrderById(
    @Param('id') id: string,
    @Req() req: Request,
  ): Promise<ApiResponse<WarehouseTransferOrderDto>> {
    this.assertInternalAuth(req);
    const data = await this.transferService.getTransferOrderById(id);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  async createTransferOrder(
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<WarehouseTransferOrderDto>> {
    this.assertInternalAuth(req);
    const input = parseWithZod(FlexibleCreateTransferSchema, body);
    const actorId = readSingleHeader(req.headers, 'x-user-id') ?? readSingleHeader(req.headers, 'x-actor-id');
    const data = await this.transferService.createTransferOrder(
      {
        fromWarehouseCode: input.fromWarehouseCode,
        toWarehouseCode: input.toWarehouseCode,
        expectedArrivalDate: input.expectedArrivalDate ?? null,
        note: input.note ?? null,
        items: input.items.map((it) => ({
          skuId: it.skuId,
          sku: it.sku,
          skuCode: it.skuCode,
          requestedQty: (it.requestedQty ?? it.quantity)!,
        })),
      },
      { actorId },
    );
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post(':id/approve')
  @HttpCode(HttpStatus.OK)
  async approveTransferOrder(
    @Param('id') id: string,
    @Req() req: Request,
  ): Promise<ApiResponse<WarehouseTransferOrderDto>> {
    this.assertInternalAuth(req);
    const actorId = readSingleHeader(req.headers, 'x-user-id') ?? readSingleHeader(req.headers, 'x-actor-id');
    const data = await this.transferService.approveTransferOrder(id, { actorId });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post(':id/dispatch')
  @HttpCode(HttpStatus.OK)
  async dispatchTransferOrder(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<WarehouseTransferOrderDto>> {
    this.assertInternalAuth(req);
    const parsed =
      body && typeof body === 'object' && Object.keys(body as Record<string, unknown>).length > 0
        ? parseWithZod(OptionalActionBodySchema, body)
        : undefined;
    const actorId = readSingleHeader(req.headers, 'x-user-id') ?? readSingleHeader(req.headers, 'x-actor-id');
    const actorEmail = readSingleHeader(req.headers, 'x-user-email');
    const data = await this.transferService.dispatchTransferOrder(id, {
      actorId,
      actorEmail,
      note: parsed?.note,
    });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post(':id/receive')
  @HttpCode(HttpStatus.OK)
  async receiveTransferOrder(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<WarehouseTransferOrderDto>> {
    this.assertInternalAuth(req);
    const parsed =
      body && typeof body === 'object' && Object.keys(body as Record<string, unknown>).length > 0
        ? parseWithZod(FlexibleReceiveTransferSchema, body)
        : undefined;
    const actorId = readSingleHeader(req.headers, 'x-user-id') ?? readSingleHeader(req.headers, 'x-actor-id');
    const actorEmail = readSingleHeader(req.headers, 'x-user-email');
    const data = await this.transferService.receiveTransferOrder(
      id,
      {
        note: parsed?.note ?? null,
        items: parsed?.items,
      },
      { actorId, actorEmail },
    );
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post(':id/cancel')
  @HttpCode(HttpStatus.OK)
  async cancelTransferOrder(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<WarehouseTransferOrderDto>> {
    this.assertInternalAuth(req);
    const parsed =
      body && typeof body === 'object' && Object.keys(body as Record<string, unknown>).length > 0
        ? parseWithZod(OptionalActionBodySchema, body)
        : undefined;
    const actorId = readSingleHeader(req.headers, 'x-user-id') ?? readSingleHeader(req.headers, 'x-actor-id');
    const data = await this.transferService.cancelTransferOrder(
      id,
      { reason: parsed?.reason ?? parsed?.note },
      { actorId },
    );
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }
}
