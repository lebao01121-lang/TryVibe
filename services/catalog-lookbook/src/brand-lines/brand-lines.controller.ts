import * as crypto from 'node:crypto';
import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import {
  createApiResponse,
  CreateBrandCopyrightInputSchema,
  CreateBrandInputSchema,
  CreateBrandProductLineInputSchema,
  ErrorCode,
  UpdateBrandCopyrightInputSchema,
  UpdateBrandInputSchema,
  UpdateBrandProductLineInputSchema,
  type ApiResponse,
} from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import { z } from 'zod';
import {
  CATALOG_CONFIG_TOKEN,
  SERVICE_NAME,
  type CatalogLookbookConfig,
} from '../config/env';
import {
  BrandLinesService,
  slugifyVietnamese,
} from './brand-lines.service';

const AssignProductsBodySchema = z.object({
  productIds: z.array(z.string().min(1)),
  mode: z.enum(['SET', 'ADD', 'REMOVE']).default('SET'),
});

function extractHeader(headers: HeaderBag, name: string): string | undefined {
  const raw = headers[name] ?? headers[name.toLowerCase()];
  if (Array.isArray(raw)) {
    return raw[0]?.trim() || undefined;
  }
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

function timingSafeSecretEquals(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function parseOptionalBoolean(val: unknown): boolean | undefined {
  if (val === undefined || val === null || val === '') return undefined;
  const s = String(val).trim().toLowerCase();
  if (s === 'true' || s === '1') return true;
  if (s === 'false' || s === '0') return false;
  return undefined;
}

function parseOptionalInt(val: unknown): number | undefined {
  if (val === undefined || val === null || val === '') return undefined;
  const n = Number.parseInt(String(val), 10);
  return Number.isFinite(n) ? n : undefined;
}

function extractOptionalString(...values: unknown[]): string | undefined {
  for (const val of values) {
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

@Controller()
export class BrandLinesController {
  constructor(
    @Inject(CATALOG_CONFIG_TOKEN)
    private readonly config: CatalogLookbookConfig,
    @Inject(BrandLinesService)
    private readonly brandLines: BrandLinesService,
  ) {}

  private verifyInternalSecretIfProvided(headers: HeaderBag): void {
    const provided = extractHeader(headers, 'x-internal-secret');
    if (!provided) {
      return;
    }
    const expected = this.config.infra.internalServiceSecret;
    if (!expected || !timingSafeSecretEquals(provided, expected)) {
      throw new ForbiddenException({
        code: ErrorCode.FORBIDDEN,
        message: 'Sai header x-internal-secret.',
      });
    }
  }

  // ==========================================================================
  // Admin Brands Endpoints
  // ==========================================================================

  @Get('v1/admin/brands')
  async listAdminBrands(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<Awaited<ReturnType<BrandLinesService['listAdminBrands']>>>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.brandLines.listAdminBrands({
      q: extractOptionalString(query.q),
      brandType: extractOptionalString(query.brandType),
      isActive: parseOptionalBoolean(query.isActive),
      page: parseOptionalInt(query.page) ?? 1,
      pageSize: parseOptionalInt(query.pageSize ?? query.limit) ?? 50,
    });
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('v1/admin/brands')
  @HttpCode(HttpStatus.CREATED)
  async createBrand(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<Awaited<ReturnType<BrandLinesService['createBrand']>>>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const raw =
      body && typeof body === 'object' ? { ...(body as Record<string, unknown>) } : {};
    if (
      (!raw.slug || typeof raw.slug !== 'string' || !raw.slug.trim()) &&
      typeof raw.name === 'string' &&
      raw.name.trim()
    ) {
      raw.slug = slugifyVietnamese(raw.name);
    }

    const parsed = CreateBrandInputSchema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Dữ liệu tạo thương hiệu không hợp lệ.',
        details: { issues: parsed.error.issues },
      });
    }
    const created = await this.brandLines.createBrand(parsed.data);
    return createApiResponse(created, { correlationId, service: SERVICE_NAME });
  }

  @Patch('v1/admin/brands/:id')
  async updateBrand(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<Awaited<ReturnType<BrandLinesService['updateBrand']>>>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const parsed = UpdateBrandInputSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Dữ liệu cập nhật thương hiệu không hợp lệ.',
        details: { issues: parsed.error.issues },
      });
    }
    const updated = await this.brandLines.updateBrand(id, parsed.data);
    return createApiResponse(updated, { correlationId, service: SERVICE_NAME });
  }

  // ==========================================================================
  // Admin Copyrights (BanQuyen) Endpoints
  // ==========================================================================

  @Get('v1/admin/copyrights')
  async listAdminCopyrights(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<Awaited<ReturnType<BrandLinesService['listAdminCopyrights']>>>
  > {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.brandLines.listAdminCopyrights({
      brandId: extractOptionalString(query.brandId),
      status: extractOptionalString(query.status),
      q: extractOptionalString(query.q),
      page: parseOptionalInt(query.page) ?? 1,
      pageSize: parseOptionalInt(query.pageSize ?? query.limit) ?? 50,
    });
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('v1/admin/copyrights')
  @HttpCode(HttpStatus.CREATED)
  async createCopyright(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<Awaited<ReturnType<BrandLinesService['createCopyright']>>>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const parsed = CreateBrandCopyrightInputSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Dữ liệu tạo bản quyền không hợp lệ.',
        details: { issues: parsed.error.issues },
      });
    }
    const created = await this.brandLines.createCopyright(parsed.data);
    return createApiResponse(created, { correlationId, service: SERVICE_NAME });
  }

  @Patch('v1/admin/copyrights/:id')
  async updateCopyright(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<Awaited<ReturnType<BrandLinesService['updateCopyright']>>>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const parsed = UpdateBrandCopyrightInputSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Dữ liệu cập nhật bản quyền không hợp lệ.',
        details: { issues: parsed.error.issues },
      });
    }
    const updated = await this.brandLines.updateCopyright(id, parsed.data);
    return createApiResponse(updated, { correlationId, service: SERVICE_NAME });
  }

  // ==========================================================================
  // Admin Product Lines Endpoints
  // ==========================================================================

  @Get('v1/admin/product-lines')
  async listAdminProductLines(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<Awaited<ReturnType<BrandLinesService['listAdminProductLines']>>>
  > {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.brandLines.listAdminProductLines({
      brandId: extractOptionalString(query.brandId),
      brandSlug: extractOptionalString(query.brandSlug, query.thuongHieu),
      status: extractOptionalString(query.status),
      copyrightStatus: extractOptionalString(query.copyrightStatus),
      q: extractOptionalString(query.q),
      page: parseOptionalInt(query.page) ?? 1,
      pageSize: parseOptionalInt(query.pageSize ?? query.limit) ?? 50,
    });
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Get('v1/admin/product-lines/:id')
  async getAdminProductLine(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<Awaited<ReturnType<BrandLinesService['getAdminProductLine']>>>
  > {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.brandLines.getAdminProductLine(id);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('v1/admin/product-lines')
  @HttpCode(HttpStatus.CREATED)
  async createProductLine(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<Awaited<ReturnType<BrandLinesService['createProductLine']>>>
  > {
    const correlationId = getOrCreateCorrelationId(headers);
    const raw =
      body && typeof body === 'object' ? { ...(body as Record<string, unknown>) } : {};
    if (
      (!raw.slug || typeof raw.slug !== 'string' || !raw.slug.trim()) &&
      typeof raw.nameVi === 'string' &&
      raw.nameVi.trim()
    ) {
      raw.slug = slugifyVietnamese(raw.nameVi);
    }

    const parsed = CreateBrandProductLineInputSchema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Dữ liệu tạo dòng sản phẩm không hợp lệ.',
        details: { issues: parsed.error.issues },
      });
    }
    const created = await this.brandLines.createProductLine(parsed.data);
    return createApiResponse(created, { correlationId, service: SERVICE_NAME });
  }

  @Patch('v1/admin/product-lines/:id')
  async updateProductLine(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<Awaited<ReturnType<BrandLinesService['updateProductLine']>>>
  > {
    const correlationId = getOrCreateCorrelationId(headers);
    const parsed = UpdateBrandProductLineInputSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Dữ liệu cập nhật dòng sản phẩm không hợp lệ.',
        details: { issues: parsed.error.issues },
      });
    }
    const updated = await this.brandLines.updateProductLine(id, parsed.data);
    return createApiResponse(updated, { correlationId, service: SERVICE_NAME });
  }

  @Post('v1/admin/product-lines/:id/assign-products')
  @HttpCode(HttpStatus.OK)
  async assignProductsToLine(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<Awaited<ReturnType<BrandLinesService['assignProductsToLine']>>>
  > {
    const correlationId = getOrCreateCorrelationId(headers);
    const parsed = AssignProductsBodySchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Dữ liệu gán sản phẩm vào dòng không hợp lệ.',
        details: { issues: parsed.error.issues },
      });
    }
    const data = await this.brandLines.assignProductsToLine(id, parsed.data);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  // ==========================================================================
  // Internal Readiness Base Endpoint (Layer-5 Safe, ZERO cost fields)
  // ==========================================================================

  @Get('internal/catalog/product-lines/:id/readiness-base')
  async getProductLineReadinessBase(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<Awaited<ReturnType<BrandLinesService['getProductLineReadinessBase']>>>
  > {
    this.verifyInternalSecretIfProvided(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.brandLines.getProductLineReadinessBase(id);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  // ==========================================================================
  // Public Storefront Endpoints (:4002)
  // ==========================================================================

  @Get('v1/catalog/brands')
  async listStorefrontBrands(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<Awaited<ReturnType<BrandLinesService['listStorefrontBrands']>>>
  > {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.brandLines.listStorefrontBrands({
      page: parseOptionalInt(query.page) ?? 1,
      pageSize: parseOptionalInt(query.pageSize ?? query.limit) ?? 20,
    });
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Get('v1/catalog/brands/:brandSlug')
  async getStorefrontBrand(
    @Param('brandSlug') brandSlug: string,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<Awaited<ReturnType<BrandLinesService['getStorefrontBrandBySlug']>>>
  > {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.brandLines.getStorefrontBrandBySlug(brandSlug);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Get('v1/catalog/brands/:brandSlug/lines/:lineSlug')
  async getStorefrontBrandLineDetail(
    @Param('brandSlug') brandSlug: string,
    @Param('lineSlug') lineSlug: string,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<
      Awaited<ReturnType<BrandLinesService['getStorefrontBrandLineDetail']>>
    >
  > {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.brandLines.getStorefrontBrandLineDetail(
      brandSlug,
      lineSlug,
    );
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }
}
