import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  Inject,
  Param,
  Put,
  Query,
} from '@nestjs/common';
import { z } from 'zod';
import {
  createApiResponse,
  ErrorCode,
  LookbookCollectionTypeSchema,
  UpsertLookbookHotspotsSchema,
  type ApiResponse,
} from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import {
  CATALOG_CONFIG_TOKEN,
  SERVICE_NAME,
  type CatalogLookbookConfig,
} from '../config/env';
import {
  LookbookHotspotsService,
  type LookbookHotspotsCollectionResponse,
} from './lookbook-hotspots.service';

const ExtendedUpsertHotspotsSchema = UpsertLookbookHotspotsSchema.extend({
  collectionType: LookbookCollectionTypeSchema.optional(),
  hotspots: z
    .array(
      z.object({
        productId: z.string().min(1),
        variantId: z.string().min(1).nullable().optional(),
        skuId: z.string().min(1).nullable().optional(),
        pinXPct: z.coerce.number().min(0).max(100),
        pinYPct: z.coerce.number().min(0).max(100),
        label: z.string().trim().max(160).nullable().optional(),
        labelVi: z.string().trim().max(160).nullable().optional(),
        slotLabel: z.string().trim().max(64).nullable().optional(),
        slotKey: z.string().trim().max(32).nullable().optional(),
        sortOrder: z.coerce.number().int().default(0),
      }),
    )
    .max(30),
});

@Controller('v1/lookbooks')
export class LookbookHotspotsController {
  constructor(
    @Inject(CATALOG_CONFIG_TOKEN)
    private readonly config: CatalogLookbookConfig,
    @Inject(LookbookHotspotsService)
    private readonly hotspotsService: LookbookHotspotsService,
  ) {}

  @Get(':collectionType/:collectionId/hotspots')
  async getHotspotsByType(
    @Param('collectionType') collectionType: string,
    @Param('collectionId') collectionId: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<LookbookHotspotsCollectionResponse>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.hotspotsService.getHotspotsByTypeAndId(
      collectionType,
      collectionId,
    );
    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName || SERVICE_NAME,
    });
  }

  @Put(':collectionType/:collectionId/hotspots')
  async upsertHotspotsByType(
    @Param('collectionType') collectionType: string,
    @Param('collectionId') collectionId: string,
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<LookbookHotspotsCollectionResponse>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const normalizedBody = Array.isArray(rawBody) ? { hotspots: rawBody } : (rawBody ?? {});
    const parsed = ExtendedUpsertHotspotsSchema.safeParse(normalizedBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Invalid lookbook hotspots payload.',
        details: { issues: parsed.error.issues },
      });
    }
    const data = await this.hotspotsService.upsertHotspotsByTypeAndId(
      collectionType,
      collectionId,
      parsed.data.hotspots,
    );
    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName || SERVICE_NAME,
    });
  }

  @Get(':id/hotspots')
  async getHotspotsById(
    @Param('id') id: string,
    @Query('collectionType') collectionType: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<LookbookHotspotsCollectionResponse>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.hotspotsService.getHotspotsByIdOrSlug(id, collectionType);
    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName || SERVICE_NAME,
    });
  }

  @Put(':id/hotspots')
  async upsertHotspotsById(
    @Param('id') id: string,
    @Query('collectionType') queryCollectionType: string | undefined,
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<LookbookHotspotsCollectionResponse>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const normalizedBody = Array.isArray(rawBody) ? { hotspots: rawBody } : (rawBody ?? {});
    const parsed = ExtendedUpsertHotspotsSchema.safeParse(normalizedBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Invalid lookbook hotspots payload.',
        details: { issues: parsed.error.issues },
      });
    }
    const data = await this.hotspotsService.upsertHotspotsByIdOrSlug(
      id,
      parsed.data.hotspots,
      parsed.data.collectionType ?? queryCollectionType,
    );
    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName || SERVICE_NAME,
    });
  }
}
