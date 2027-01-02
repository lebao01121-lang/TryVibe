import {
  BadRequestException,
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
  Put,
  Query,
} from '@nestjs/common';
import {
  asRecord,
  createApiResponse,
  ErrorCode,
  parseOptionalBoolean,
  parseOptionalInt,
  readSingleHeader,
  type ApiResponse,
  type CatalogChannelListing,
  type ChannelListingLookupResponse,
} from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import { z } from 'zod';
import {
  CATALOG_CONFIG_TOKEN,
  SERVICE_NAME,
  type CatalogLookbookConfig,
} from '../config/env';
import { assertCatalogInternalSecret } from '../editorial/editorial-articles.controller';
import {
  ChannelListingsService,
  type ChannelShortlinkStatsResponse,
  type PaginatedChannelListingsResult,
  type ResolvedChannelShortlink,
  type MarketplaceListingLookupResponse,
} from './channel-listings.service';

const MarketplaceLookupItemQuerySchema = z.object({
  shopeeItemId: z.string().trim().max(128).nullable().optional(),
  shopeeModelId: z.string().trim().max(128).nullable().optional(),
  tiktokShopProductId: z.string().trim().max(128).nullable().optional(),
  tiktokShopSkuId: z.string().trim().max(128).nullable().optional(),
  skuCode: z.string().trim().max(64).nullable().optional(),
  productUrl: z.string().trim().max(2048).nullable().optional(),
});

const LookupChannelLinksBodySchema = MarketplaceLookupItemQuerySchema.extend({
  items: z.array(MarketplaceLookupItemQuerySchema).max(100).optional(),
  productIds: z.array(z.string().trim().min(1).max(128)).max(100).optional(),
  skuIds: z.array(z.string().trim().min(1).max(128)).max(200).optional(),
  stockBySkuId: z.record(z.string(), z.coerce.number().finite()).optional(),
  sourceChannel: z.string().trim().max(64).optional(),
  sourceSessionId: z.string().trim().max(64).nullable().optional(),
  publicBaseUrl: z.string().trim().max(256).nullable().optional(),
});

function extractOptionalString(...values: unknown[]): string | undefined {
  for (const val of values) {
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

function normalizeEmptyNullableFields(rawBody: unknown): unknown {
  const obj = asRecord(rawBody);
  if (!obj) {
    return rawBody;
  }
  const copy: Record<string, unknown> = { ...obj };
  const nullableFields = [
    'variantId',
    'skuId',
    'storefrontUrl',
    'shopeeUrl',
    'shopeeItemId',
    'shopeeModelId',
    'lazadaUrl',
    'tiktokShopProductId',
    'tiktokShopSkuId',
    'updatedBy',
  ] as const;
  for (const field of nullableFields) {
    if (typeof copy[field] === 'string' && copy[field].trim() === '') {
      copy[field] = null;
    }
  }
  return copy;
}

@Controller('internal/channel-listings')
export class ChannelListingsController {
  constructor(
    @Inject(CATALOG_CONFIG_TOKEN)
    private readonly config: CatalogLookbookConfig,
    @Inject(ChannelListingsService)
    private readonly channelListings: ChannelListingsService,
  ) {}

  private requireInternalSecret(headers: HeaderBag): void {
    assertCatalogInternalSecret(headers, this.config.infra.internalServiceSecret);
  }

  @Get()
  async listChannelListings(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<PaginatedChannelListingsResult>> {
    this.requireInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.channelListings.listChannelListings({
      page: parseOptionalInt(query.page) ?? 1,
      limit: parseOptionalInt(query.limit ?? query.pageSize) ?? 20,
      search: extractOptionalString(query.search, query.q),
      productId: extractOptionalString(query.productId),
      skuId: extractOptionalString(query.skuId),
      shopeeItemId: extractOptionalString(query.shopeeItemId),
      shopeeModelId: extractOptionalString(query.shopeeModelId),
      tiktokShopProductId: extractOptionalString(query.tiktokShopProductId),
      tiktokShopSkuId: extractOptionalString(query.tiktokShopSkuId),
      activeOnly: parseOptionalBoolean(query.activeOnly),
      isActive: parseOptionalBoolean(query.isActive),
    });
    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName || SERVICE_NAME,
    });
  }

  @Put()
  async upsertChannelListing(
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<CatalogChannelListing>> {
    this.requireInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const actor =
      readSingleHeader(headers, 'x-user-email') ??
      readSingleHeader(headers, 'x-user-id') ??
      readSingleHeader(headers, 'x-actor-id');
    const normalizedBody = normalizeEmptyNullableFields(rawBody);
    const data = await this.channelListings.upsertChannelListing(
      normalizedBody,
      actor,
    );
    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName || SERVICE_NAME,
    });
  }

  @Delete(':id')
  async deleteChannelListing(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ deleted: true; id: string }>> {
    this.requireInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.channelListings.deleteChannelListing(id);
    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName || SERVICE_NAME,
    });
  }

  @Post('lookup')
  @HttpCode(HttpStatus.OK)
  async lookupAvailableChannelLinks(
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<ChannelListingLookupResponse | MarketplaceListingLookupResponse>
  > {
    this.requireInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const parsed = LookupChannelLinksBodySchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Dữ liệu tra cứu đường dẫn đa kênh không hợp lệ.',
        details: { issues: parsed.error.issues },
      });
    }
    const body = parsed.data;
    const isMarketplaceSkuLookup = Boolean(
      (body.items && body.items.length > 0) ||
        body.shopeeItemId?.trim() ||
        body.shopeeModelId?.trim() ||
        body.tiktokShopProductId?.trim() ||
        body.tiktokShopSkuId?.trim() ||
        body.skuCode?.trim() ||
        body.productUrl?.trim(),
    );
    const data = isMarketplaceSkuLookup
      ? await this.channelListings.resolveMarketplaceListingLookup(body)
      : await this.channelListings.lookupAvailableChannelLinks(body);
    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName || SERVICE_NAME,
    });
  }

  @Get('shortlinks/stats')
  async getShortlinkStats(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<ChannelShortlinkStatsResponse>> {
    this.requireInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.channelListings.getShortlinkStats({
      page: parseOptionalInt(query.page) ?? 1,
      limit: parseOptionalInt(query.limit ?? query.pageSize) ?? 20,
      sourceChannel: extractOptionalString(query.sourceChannel),
      targetChannel: extractOptionalString(query.targetChannel),
      productId: extractOptionalString(query.productId),
    });
    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName || SERVICE_NAME,
    });
  }

  @Get('shortlinks/:code/resolve')
  async resolveShortlink(
    @Param('code') code: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<ResolvedChannelShortlink>> {
    this.requireInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.channelListings.resolveShortlink(code);
    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName || SERVICE_NAME,
    });
  }
}
