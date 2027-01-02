import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import {
  createApiResponse,
  ErrorCode,
  parseOptionalBoolean,
  parseOptionalInt,
  readSingleHeader,
  UpsertLookbookHotspotsSchema,
  type ApiResponse,
  type EditorialArticle,
} from '@atelier/contracts';
import {
  assertValidInternalSecret,
  getOrCreateCorrelationId,
  type HeaderBag,
} from '@atelier/observability';
import {
  CATALOG_CONFIG_TOKEN,
  SERVICE_NAME,
  type CatalogLookbookConfig,
} from '../config/env';
import {
  EditorialArticlesService,
  type ExpireEditorialByCampaignResult,
  type ListEditorialArticlesResult,
} from './editorial-articles.service';

export function assertCatalogInternalSecret(headers: HeaderBag, expected: string): void {
  assertValidInternalSecret(headers, expected, {
    createError: () =>
      new ForbiddenException({
        code: ErrorCode.FORBIDDEN,
        message: 'Thiếu hoặc sai header x-internal-secret.',
      }),
  });
}

@Controller(['v1/catalog/editorial-articles', 'internal/catalog/editorial-articles'])
export class EditorialArticlesController {
  constructor(
    @Inject(CATALOG_CONFIG_TOKEN) private readonly config: CatalogLookbookConfig,
    private readonly editorialService: EditorialArticlesService,
  ) {}

  private requireInternalSecret(headers: HeaderBag): void {
    assertCatalogInternalSecret(headers, this.config.infra.internalServiceSecret);
  }

  @Get()
  async listArticles(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<ListEditorialArticlesResult>> {
    const publicOnly = parseOptionalBoolean(query.publicOnly ?? query.publishedOnly);
    if (publicOnly !== true) {
      this.requireInternalSecret(headers);
    }
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.editorialService.listArticles({
      status: typeof query.status === 'string' ? query.status : undefined,
      campaignId: typeof query.campaignId === 'string' ? query.campaignId : undefined,
      q: typeof query.q === 'string' ? query.q : undefined,
      publicOnly,
      page: parseOptionalInt(query.page) ?? 1,
      pageSize: parseOptionalInt(query.pageSize ?? query.limit) ?? 20,
    });
    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName || SERVICE_NAME,
    });
  }

  @Post('expire-by-campaign/:campaignId')
  @HttpCode(HttpStatus.OK)
  async expireByCampaign(
    @Param('campaignId') campaignId: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<ExpireEditorialByCampaignResult>> {
    this.requireInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.editorialService.expireByCampaign(campaignId);
    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName || SERVICE_NAME,
    });
  }

  @Get(':slugOrId')
  async getArticle(
    @Param('slugOrId') slugOrId: string,
    @Query('publicOnly') publicOnlyRaw: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<EditorialArticle>> {
    const publicOnly = parseOptionalBoolean(publicOnlyRaw);
    if (publicOnly !== true) {
      this.requireInternalSecret(headers);
    }
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.editorialService.getArticleBySlugOrId(slugOrId, {
      publicOnly,
    });
    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName || SERVICE_NAME,
    });
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  async createArticle(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<EditorialArticle>> {
    this.requireInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const createdBy = readSingleHeader(headers, 'x-user-id');
    const data = await this.editorialService.createArticle(body, createdBy);
    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName || SERVICE_NAME,
    });
  }

  @Patch(':id')
  async patchArticle(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<EditorialArticle>> {
    this.requireInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.editorialService.updateArticle(id, body);
    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName || SERVICE_NAME,
    });
  }

  @Put(':id')
  async putArticle(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<EditorialArticle>> {
    return this.patchArticle(id, body, headers);
  }

  @Put(':id/hotspots')
  async upsertHotspots(
    @Param('id') id: string,
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<EditorialArticle>> {
    this.requireInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const normalizedBody = Array.isArray(rawBody) ? { hotspots: rawBody } : (rawBody ?? {});
    const parsed = UpsertLookbookHotspotsSchema.safeParse(normalizedBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Dữ liệu hotspots cho bài Editorial không hợp lệ.',
        details: { issues: parsed.error.issues },
      });
    }
    const data = await this.editorialService.upsertArticleHotspots(id, parsed.data.hotspots);
    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName || SERVICE_NAME,
    });
  }

  @Delete(':id')
  async deleteArticle(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ deleted: true; id: string }>> {
    this.requireInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.editorialService.deleteArticle(id);
    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName || SERVICE_NAME,
    });
  }
}
