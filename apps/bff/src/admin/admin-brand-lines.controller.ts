import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Optional,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  createApiErrorResponse,
  createApiResponse,
  ErrorCode,
  Permission,
  Role,
  type JwtAccessPayload,
} from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import type { Request, Response } from 'express';
import {
  CacheInvalidationService,
  type RevalidationResult,
} from '../common/cache-invalidation.service';
import { HttpProxyService } from '../common/http-proxy.service';
import {
  buildCanonicalQueryString,
  redactBffLayer5Fields,
  stripStorefrontSensitiveFields,
} from '../common/sanitize';
import { BFF_CONFIG_TOKEN, type BffConfig } from '../config/env';
import { AuditLoggerService } from '../security/audit-logger.service';
import { CurrentUser, RequireAnyPermission } from '../security/auth-types';
import { AdminPortalGuard, JwtAuthGuard } from '../security/guards';
import { BrandLineVitrineService } from '../storefront/brand-line-vitrine.service';

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractDataObject(body: unknown): Record<string, unknown> | null {
  const rec = asRecord(body);
  if (!rec) return null;
  const inner = asRecord(rec.data);
  return inner ?? rec;
}

function attachRevalidationMeta(
  body: unknown,
  revalidation: RevalidationResult | null,
): unknown {
  if (!revalidation) return body;
  const rec = asRecord(body);
  if (!rec) return body;
  const existingMeta = asRecord(rec.meta) ?? {};
  return {
    ...rec,
    meta: {
      ...existingMeta,
      revalidation,
    },
  };
}

function extractBrandLineRevalidatePaths(afterObj: Record<string, unknown> | null): string[] {
  const paths: string[] = ['/bo-suu-tap', '/thuong-hieu'];
  if (!afterObj) return paths;

  const brandSlug =
    typeof afterObj.brandSlug === 'string' && afterObj.brandSlug.trim()
      ? afterObj.brandSlug.trim()
      : null;
  const slug =
    typeof afterObj.slug === 'string' && afterObj.slug.trim() ? afterObj.slug.trim() : null;
  const previousSlug =
    typeof afterObj.previousSlug === 'string' && afterObj.previousSlug.trim()
      ? afterObj.previousSlug.trim()
      : null;
  const canonicalUrl =
    typeof afterObj.canonicalUrl === 'string' && afterObj.canonicalUrl.trim()
      ? afterObj.canonicalUrl.trim()
      : null;

  if (brandSlug) {
    paths.push(`/thuong-hieu/${brandSlug}`);
    if (slug) {
      paths.push(`/thuong-hieu/${brandSlug}/${slug}`);
    }
    if (previousSlug && previousSlug !== slug) {
      paths.push(`/thuong-hieu/${brandSlug}/${previousSlug}`);
    }
  } else if (slug) {
    paths.push(`/thuong-hieu/${slug}`);
  }

  if (canonicalUrl) {
    paths.push(canonicalUrl);
  }

  return Array.from(new Set(paths));
}

@Controller(['api/v1/admin', 'bff/v1/admin'])
@UseGuards(JwtAuthGuard, AdminPortalGuard)
export class AdminBrandLinesController {
  private readonly vitrine: BrandLineVitrineService;

  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
    @Inject(CacheInvalidationService)
    private readonly cacheInvalidation: CacheInvalidationService,
    @Inject(AuditLoggerService) private readonly audit: AuditLoggerService,
    @Optional()
    @Inject(BrandLineVitrineService)
    vitrine?: BrandLineVitrineService,
  ) {
    this.vitrine = vitrine ?? new BrandLineVitrineService(config, proxy);
  }

  private buildActorHeaders(user: JwtAccessPayload): Record<string, string> {
    const primaryRole = user.roles.includes(Role.SUPER_ADMIN)
      ? Role.SUPER_ADMIN
      : (user.roles[0] ?? '');
    return {
      'x-user-id': user.sub,
      'x-user-email': user.email,
      'x-actor-roles': user.roles.join(','),
      'x-user-role': primaryRole,
      'x-mfa-verified': user.mfaVerified === true ? 'true' : 'false',
      'x-internal-secret': this.config.internalServiceSecret,
    };
  }

  // ============================================================================
  // 1. Admin Brands CRUD (catalog-lookbook:4002)
  // ============================================================================

  @Get('brands')
  @RequireAnyPermission(
    Permission.CATALOG_PRODUCT_READ,
    Permission.MARKETING_CAMPAIGN_MANAGE,
  )
  async listAdminBrands(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/admin/brands${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(stripStorefrontSensitiveFields(payload), user.roles),
    );
  }

  @Post('brands')
  @RequireAnyPermission(
    Permission.CATALOG_PRODUCT_WRITE,
    Permission.MARKETING_CAMPAIGN_MANAGE,
  )
  async createAdminBrand(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/admin/brands`,
      req,
      body,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      const resourceId = typeof afterObj?.id === 'string' ? afterObj.id : null;
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateHomeStageAndRevalidate(
          extractBrandLineRevalidatePaths(afterObj),
          correlationId,
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_BRAND_CREATED',
          resourceType: 'brand',
          resourceId,
          beforeJsonb: null,
          afterJsonb: afterObj,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
      revalidation = revalResult;
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      attachRevalidationMeta(
        redactBffLayer5Fields(stripStorefrontSensitiveFields(payload), user.roles),
        revalidation,
      ),
    );
  }

  @Patch('brands/:id')
  @RequireAnyPermission(
    Permission.CATALOG_PRODUCT_WRITE,
    Permission.MARKETING_CAMPAIGN_MANAGE,
  )
  async updateAdminBrand(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'PATCH',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/admin/brands/${encodeURIComponent(id)}`,
      req,
      body,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateHomeStageAndRevalidate(
          extractBrandLineRevalidatePaths(afterObj),
          correlationId,
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_BRAND_UPDATED',
          resourceType: 'brand',
          resourceId: id,
          beforeJsonb: null,
          afterJsonb: afterObj,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
      revalidation = revalResult;
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      attachRevalidationMeta(
        redactBffLayer5Fields(stripStorefrontSensitiveFields(payload), user.roles),
        revalidation,
      ),
    );
  }

  // ============================================================================
  // 2. Admin Copyrights / BanQuyen CRUD (catalog-lookbook:4002)
  // ============================================================================

  @Get('copyrights')
  @RequireAnyPermission(
    Permission.CATALOG_PRODUCT_READ,
    Permission.MARKETING_CAMPAIGN_MANAGE,
  )
  async listAdminCopyrights(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/admin/copyrights${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(stripStorefrontSensitiveFields(payload), user.roles),
    );
  }

  @Post('copyrights')
  @RequireAnyPermission(
    Permission.CATALOG_PRODUCT_WRITE,
    Permission.MARKETING_CAMPAIGN_MANAGE,
  )
  async createAdminCopyright(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/admin/copyrights`,
      req,
      body,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      const resourceId = typeof afterObj?.id === 'string' ? afterObj.id : null;
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateHomeStageAndRevalidate(
          ['/bo-suu-tap', '/thuong-hieu'],
          correlationId,
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_COPYRIGHT_CREATED',
          resourceType: 'brand_copyright',
          resourceId,
          beforeJsonb: null,
          afterJsonb: afterObj,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
      revalidation = revalResult;
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      attachRevalidationMeta(
        redactBffLayer5Fields(stripStorefrontSensitiveFields(payload), user.roles),
        revalidation,
      ),
    );
  }

  @Patch('copyrights/:id')
  @RequireAnyPermission(
    Permission.CATALOG_PRODUCT_WRITE,
    Permission.MARKETING_CAMPAIGN_MANAGE,
  )
  async updateAdminCopyright(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'PATCH',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/admin/copyrights/${encodeURIComponent(id)}`,
      req,
      body,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateHomeStageAndRevalidate(
          ['/bo-suu-tap', '/thuong-hieu'],
          correlationId,
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_COPYRIGHT_UPDATED',
          resourceType: 'brand_copyright',
          resourceId: id,
          beforeJsonb: null,
          afterJsonb: afterObj,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
      revalidation = revalResult;
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      attachRevalidationMeta(
        redactBffLayer5Fields(stripStorefrontSensitiveFields(payload), user.roles),
        revalidation,
      ),
    );
  }

  // ============================================================================
  // 3. Admin Product Lines CRUD, Assign & Merchandising Readiness Aggregation
  // ============================================================================

  @Get('product-lines')
  @RequireAnyPermission(
    Permission.CATALOG_PRODUCT_READ,
    Permission.MARKETING_CAMPAIGN_MANAGE,
  )
  async listAdminProductLines(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/admin/product-lines${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(stripStorefrontSensitiveFields(payload), user.roles),
    );
  }

  @Get('product-lines/:id/merchandising-readiness')
  @RequireAnyPermission(
    Permission.CATALOG_PRODUCT_READ,
    Permission.MARKETING_CAMPAIGN_MANAGE,
  )
  async getProductLineMerchandisingReadiness(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const baseRes = await this.vitrine.fetchReadinessBase(id, correlationId);

    res.setHeader('Cache-Control', 'no-store');
    if (!baseRes.ok) {
      this.proxy.sendProxyResponse(res, baseRes.upstream, (payload) =>
        redactBffLayer5Fields(stripStorefrontSensitiveFields(payload), user.roles),
      );
      return;
    }

    if (!baseRes.data) {
      res.status(HttpStatus.BAD_GATEWAY).json(
        createApiErrorResponse(
          ErrorCode.DEPENDENCY_UNAVAILABLE,
          'Dữ liệu readiness-base từ catalog-lookbook không hợp lệ.',
          { productLineId: id },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const readiness = await this.vitrine.buildMerchandisingReadiness(
      baseRes.data,
      correlationId,
      user.roles,
    );

    const sanitizedEnvelope = redactBffLayer5Fields(
      stripStorefrontSensitiveFields(
        createApiResponse(readiness, {
          correlationId,
          service: this.config.serviceName,
        }),
      ),
      user.roles,
    );
    res.status(HttpStatus.OK).json(sanitizedEnvelope);
  }

  @Get('product-lines/:id')
  @RequireAnyPermission(
    Permission.CATALOG_PRODUCT_READ,
    Permission.MARKETING_CAMPAIGN_MANAGE,
  )
  async getAdminProductLine(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/admin/product-lines/${encodeURIComponent(id)}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(stripStorefrontSensitiveFields(payload), user.roles),
    );
  }

  @Post('product-lines')
  @RequireAnyPermission(
    Permission.CATALOG_PRODUCT_WRITE,
    Permission.MARKETING_CAMPAIGN_MANAGE,
  )
  async createAdminProductLine(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/admin/product-lines`,
      req,
      body,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      const resourceId = typeof afterObj?.id === 'string' ? afterObj.id : null;
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateHomeStageAndRevalidate(
          extractBrandLineRevalidatePaths(afterObj),
          correlationId,
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_PRODUCT_LINE_CREATED',
          resourceType: 'brand_product_line',
          resourceId,
          beforeJsonb: null,
          afterJsonb: afterObj,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
      revalidation = revalResult;
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      attachRevalidationMeta(
        redactBffLayer5Fields(stripStorefrontSensitiveFields(payload), user.roles),
        revalidation,
      ),
    );
  }

  @Patch('product-lines/:id')
  @RequireAnyPermission(
    Permission.CATALOG_PRODUCT_WRITE,
    Permission.MARKETING_CAMPAIGN_MANAGE,
  )
  async updateAdminProductLine(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'PATCH',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/admin/product-lines/${encodeURIComponent(id)}`,
      req,
      body,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateHomeStageAndRevalidate(
          extractBrandLineRevalidatePaths(afterObj),
          correlationId,
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_PRODUCT_LINE_UPDATED',
          resourceType: 'brand_product_line',
          resourceId: id,
          beforeJsonb: null,
          afterJsonb: afterObj,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
      revalidation = revalResult;
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      attachRevalidationMeta(
        redactBffLayer5Fields(stripStorefrontSensitiveFields(payload), user.roles),
        revalidation,
      ),
    );
  }

  @Post('product-lines/:id/assign-products')
  @HttpCode(HttpStatus.OK)
  @RequireAnyPermission(
    Permission.CATALOG_PRODUCT_WRITE,
    Permission.MARKETING_CAMPAIGN_MANAGE,
  )
  async assignProductsToLine(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/admin/product-lines/${encodeURIComponent(id)}/assign-products`,
      req,
      body,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      const lineObj = asRecord(afterObj?.line) ?? afterObj;
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateHomeStageAndRevalidate(
          extractBrandLineRevalidatePaths(lineObj),
          correlationId,
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_PRODUCT_LINE_PRODUCTS_ASSIGNED',
          resourceType: 'brand_product_line',
          resourceId: id,
          beforeJsonb: null,
          afterJsonb: afterObj,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
      revalidation = revalResult;
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      attachRevalidationMeta(
        redactBffLayer5Fields(stripStorefrontSensitiveFields(payload), user.roles),
        revalidation,
      ),
    );
  }
}
