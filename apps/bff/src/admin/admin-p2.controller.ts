import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { canRolesReadCostFields } from '@atelier/ai-harness';
import {
  canReadCostPrice,
  createApiErrorResponse,
  createApiResponse,
  ErrorCode,
  Permission,
  Role,
  type JwtAccessPayload,
  type PnlWaterfallDailyPointDto,
  type PnlWaterfallResponse,
  type PnlWaterfallTopSkuDto,
} from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import type { Request, Response } from 'express';
import {
  CacheInvalidationService,
  type RevalidationResult,
} from '../common/cache-invalidation.service';
import { HttpProxyService } from '../common/http-proxy.service';
import { BffRedisService } from '../common/redis.service';
import {
  buildCanonicalQueryString,
  redactBffLayer5Fields,
  sanitizeMarginGuardResponse,
} from '../common/sanitize';
import { BFF_CONFIG_TOKEN, type BffConfig } from '../config/env';
import { AuditLoggerService } from '../security/audit-logger.service';
import {
  CurrentUser,
  RequireAnyPermission,
  RequirePermissions,
} from '../security/auth-types';
import { AdminPortalGuard, JwtAuthGuard } from '../security/guards';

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

function extractDataList(body: unknown): Record<string, unknown>[] {
  if (Array.isArray(body)) {
    return body.filter((item): item is Record<string, unknown> => Boolean(asRecord(item)));
  }
  const rec = asRecord(body);
  if (!rec) return [];
  const root = rec.data !== undefined ? rec.data : rec;
  if (Array.isArray(root)) {
    return root.filter((item): item is Record<string, unknown> => Boolean(asRecord(item)));
  }
  const rootObj = asRecord(root);
  if (rootObj) {
    const listCandidate =
      rootObj.items ?? rootObj.transactions ?? rootObj.webhooks ?? rootObj.reviews ?? rootObj.customers ?? rootObj.users;
    if (Array.isArray(listCandidate)) {
      return listCandidate.filter((item): item is Record<string, unknown> => Boolean(asRecord(item)));
    }
  }
  return [];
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

function sanitizeAuditUserSnapshot(
  snapshot: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (!snapshot) return null;
  const clone: Record<string, unknown> = { ...snapshot };
  delete clone.password;
  delete clone.passwordHash;
  delete clone.password_hash;
  delete clone.totpSecret;
  delete clone.totp_secret;
  delete clone.totpSecretEncrypted;
  return clone;
}

function toFiniteNumber(value: unknown, fallback = 0): number {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function toYmd(value: unknown): string | null {
  if (value instanceof Date) {
    return value.toISOString().slice(0, 10);
  }
  if (typeof value === 'string' && value.trim().length >= 10) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) {
      return new Date(parsed).toISOString().slice(0, 10);
    }
    return value.trim().slice(0, 10);
  }
  return null;
}

function formatDayLabel(ymd: string): string {
  const parts = ymd.split('-');
  if (parts.length === 3) {
    return `${parts[2]}/${parts[1]}`;
  }
  return ymd;
}

@Controller(['api/v1/admin', 'bff/v1/admin'])
@UseGuards(JwtAuthGuard, AdminPortalGuard)
export class AdminP2Controller {
  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
    @Inject(CacheInvalidationService)
    private readonly cacheInvalidation: CacheInvalidationService,
    @Inject(BffRedisService) private readonly redis: BffRedisService,
    @Inject(AuditLoggerService) private readonly audit: AuditLoggerService,
  ) {}

  // ============================================================================
  // Shared Zero-Trust Security & Snapshot Helpers
  // ============================================================================

  private assertMfaVerified(user: JwtAccessPayload, correlationId: string): void {
    if (user.mfaVerified !== true) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.MFA_REQUIRED,
          'Thao tác nhạy cảm yêu cầu xác thực 2 lớp (2FA) trước khi thực thi.',
          { roles: user.roles },
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.FORBIDDEN,
      );
    }
  }

  private assertSuperAdminWithMfa(user: JwtAccessPayload, correlationId: string): void {
    if (!user.roles.includes(Role.SUPER_ADMIN)) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.FORBIDDEN,
          'Chỉ SUPER_ADMIN mới có quyền thực hiện thao tác bảo mật này.',
          { roles: user.roles },
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.FORBIDDEN,
      );
    }
    this.assertMfaVerified(user, correlationId);
  }

  private buildActorHeaders(user: JwtAccessPayload): Record<string, string> {
    return {
      'x-user-id': user.sub,
      'x-user-email': user.email,
      'x-actor-roles': user.roles.join(','),
    };
  }

  private async findByIdFromListEndpoint(
    url: string,
    id: string,
    req: Request,
    correlationId: string,
    user: JwtAccessPayload,
    idKeys: readonly string[] = ['id', 'code', 'slug'],
  ): Promise<Record<string, unknown> | null> {
    try {
      const res = await this.proxy.request({
        method: 'GET',
        url,
        req,
        correlationId,
        timeoutMs: 3000,
        extraHeaders: this.buildActorHeaders(user),
      });
      if (!res.ok) return null;
      const items = extractDataList(res.body);
      const targetLower = id.trim().toLowerCase();
      return (
        items.find((item) =>
          idKeys.some((key) => {
            const v = item[key];
            return typeof v === 'string' && v.trim().toLowerCase() === targetLower;
          }),
        ) ?? null
      );
    } catch {
      return null;
    }
  }

  private extractBeforeAfter(
    upstreamBody: unknown,
    fallbackBefore: Record<string, unknown> | null,
  ): {
    beforeJsonb: Record<string, unknown> | null;
    afterJsonb: Record<string, unknown> | null;
  } {
    const obj = extractDataObject(upstreamBody);
    const upstreamBefore = asRecord(obj?.before);
    const upstreamAfter = asRecord(obj?.after);
    return {
      beforeJsonb: upstreamBefore ?? fallbackBefore,
      afterJsonb: upstreamAfter ?? obj,
    };
  }

  // ============================================================================
  // 1. Promotions Admin CRUD & HITL Draft Approval (payment-promo:4007)
  // ============================================================================

  @Get('promotions')
  @RequireAnyPermission(
    Permission.MARKETING_CAMPAIGN_MANAGE,
    Permission.CATALOG_PRODUCT_READ,
    Permission.ORDER_READ,
  )
  async listAdminPromotions(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/promotions/admin${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Post('promotions')
  @RequireAnyPermission(
    Permission.MARKETING_CAMPAIGN_MANAGE,
    Permission.CATALOG_PRODUCT_WRITE,
  )
  async createPromotion(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/v1/promotions`,
      req,
      body,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      const resourceId =
        typeof afterObj?.id === 'string'
          ? afterObj.id
          : typeof afterObj?.code === 'string'
            ? afterObj.code
            : null;
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidatePromotionsAndRevalidate(correlationId),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_PROMOTION_CREATED',
          resourceType: 'promotion',
          resourceId,
          beforeJsonb: null,
          afterJsonb: afterObj,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
      revalidation = revalResult;
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      attachRevalidationMeta(
        sanitizeMarginGuardResponse(payload, user.roles),
        revalidation,
      ),
    );
  }

  @Patch('promotions/:id')
  @RequireAnyPermission(
    Permission.MARKETING_CAMPAIGN_MANAGE,
    Permission.CATALOG_PRODUCT_WRITE,
  )
  async updatePromotion(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const fallbackBefore = await this.findByIdFromListEndpoint(
      `${this.config.paymentPromoServiceUrl}/v1/promotions/admin?limit=200`,
      id,
      req,
      correlationId,
      user,
      ['id', 'code'],
    );

    const upstream = await this.proxy.request({
      method: 'PATCH',
      url: `${this.config.paymentPromoServiceUrl}/v1/promotions/${encodeURIComponent(id)}`,
      req,
      body,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const { beforeJsonb, afterJsonb } = this.extractBeforeAfter(
        upstream.body,
        fallbackBefore,
      );
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidatePromotionsAndRevalidate(correlationId),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_PROMOTION_UPDATED',
          resourceType: 'promotion',
          resourceId: id,
          beforeJsonb,
          afterJsonb,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
      revalidation = revalResult;
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      attachRevalidationMeta(
        sanitizeMarginGuardResponse(payload, user.roles),
        revalidation,
      ),
    );
  }

  @Delete('promotions/:id')
  @RequireAnyPermission(
    Permission.MARKETING_CAMPAIGN_MANAGE,
    Permission.CATALOG_PRODUCT_WRITE,
  )
  async archivePromotion(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const fallbackBefore = await this.findByIdFromListEndpoint(
      `${this.config.paymentPromoServiceUrl}/v1/promotions/admin?limit=200`,
      id,
      req,
      correlationId,
      user,
      ['id', 'code'],
    );

    const upstream = await this.proxy.request({
      method: 'DELETE',
      url: `${this.config.paymentPromoServiceUrl}/v1/promotions/${encodeURIComponent(id)}`,
      req,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const { beforeJsonb, afterJsonb } = this.extractBeforeAfter(
        upstream.body,
        fallbackBefore,
      );
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidatePromotionsAndRevalidate(correlationId),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_PROMOTION_ARCHIVED',
          resourceType: 'promotion',
          resourceId: id,
          beforeJsonb,
          afterJsonb,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
      revalidation = revalResult;
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      attachRevalidationMeta(
        sanitizeMarginGuardResponse(payload, user.roles),
        revalidation,
      ),
    );
  }

  @Post('promotions/:id/approve-draft')
  @HttpCode(HttpStatus.OK)
  @RequireAnyPermission(
    Permission.MARKETING_CAMPAIGN_MANAGE,
    Permission.CATALOG_AI_APPROVE,
    Permission.CATALOG_PRODUCT_WRITE,
  )
  async approvePromotionDraft(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    if (user.roles.includes(Role.SUPER_ADMIN)) {
      this.assertMfaVerified(user, correlationId);
    }

    const fallbackBefore = await this.findByIdFromListEndpoint(
      `${this.config.paymentPromoServiceUrl}/v1/promotions/admin?limit=200`,
      id,
      req,
      correlationId,
      user,
      ['id', 'code'],
    );

    const bodyObj = asRecord(body) ?? {};
    const forwardedBody = {
      ...bodyObj,
      approvedBy: user.sub,
      approvedByEmail: user.email,
    };

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/v1/promotions/${encodeURIComponent(id)}/approve-draft`,
      req,
      body: forwardedBody,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const { beforeJsonb, afterJsonb } = this.extractBeforeAfter(
        upstream.body,
        fallbackBefore,
      );
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidatePromotionsAndRevalidate(correlationId),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_PROMOTION_DRAFT_APPROVED',
          resourceType: 'promotion',
          resourceId: id,
          beforeJsonb,
          afterJsonb,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
      revalidation = revalResult;
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      attachRevalidationMeta(
        sanitizeMarginGuardResponse(payload, user.roles),
        revalidation,
      ),
    );
  }

  // ============================================================================
  // 2. Payment Ledger & Webhooks Reconciliation (payment-promo:4007)
  // ============================================================================

  @Get('payments/transactions')
  @RequireAnyPermission(Permission.ORDER_READ, Permission.ORDER_REFUND_APPROVE)
  async listPaymentTransactions(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/payments/transactions${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Get('payments/webhooks')
  @RequireAnyPermission(Permission.ORDER_READ, Permission.ORDER_REFUND_APPROVE)
  async listPaymentWebhooks(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/payments/webhooks${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Get('payments/sepay/config')
  @RequireAnyPermission(Permission.ORDER_READ, Permission.ORDER_REFUND_APPROVE)
  async getSePayConfig(
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/payments/sepay/config`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Post('payments/sepay/sync')
  @HttpCode(HttpStatus.OK)
  @RequireAnyPermission(Permission.ORDER_READ, Permission.ORDER_REFUND_APPROVE)
  async syncSePayTransactions(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/v1/payments/sepay/sync`,
      req,
      body: body ?? {},
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
      timeoutMs: 25_000,
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  // ============================================================================
  // 3. Editorial CMS — Occasions & 6 Seasons (catalog-lookbook:4002)
  // ============================================================================

  @Get('occasions')
  @RequirePermissions(Permission.CATALOG_PRODUCT_READ)
  async listOccasions(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/occasions${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    this.proxy.sendProxyResponse(res, upstream);
  }

  @Post('occasions')
  @RequirePermissions(Permission.CATALOG_PRODUCT_WRITE)
  async createOccasion(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/occasions`,
      req,
      body,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const afterJsonb = extractDataObject(upstream.body);
      const resourceId =
        typeof afterJsonb?.id === 'string'
          ? afterJsonb.id
          : typeof afterJsonb?.slug === 'string'
            ? afterJsonb.slug
            : null;
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateAndRevalidate(
          ['storefront', 'occasions', 'bootstrap'],
          ['/', '/bo-suu-tap'],
          correlationId,
          ['storefront:*'],
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_OCCASION_CREATED',
          resourceType: 'occasion',
          resourceId,
          beforeJsonb: null,
          afterJsonb,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
      revalidation = revalResult;
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      attachRevalidationMeta(payload, revalidation),
    );
  }

  @Patch('occasions/:id')
  @RequirePermissions(Permission.CATALOG_PRODUCT_WRITE)
  async updateOccasion(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const fallbackBefore = await this.findByIdFromListEndpoint(
      `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/occasions`,
      id,
      req,
      correlationId,
      user,
      ['id', 'slug', 'key'],
    );

    const upstream = await this.proxy.request({
      method: 'PATCH',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/occasions/${encodeURIComponent(id)}`,
      req,
      body,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const { beforeJsonb, afterJsonb } = this.extractBeforeAfter(
        upstream.body,
        fallbackBefore,
      );
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateAndRevalidate(
          ['storefront', 'occasions', 'bootstrap'],
          ['/', '/bo-suu-tap'],
          correlationId,
          ['storefront:*'],
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_OCCASION_UPDATED',
          resourceType: 'occasion',
          resourceId: id,
          beforeJsonb,
          afterJsonb,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
      revalidation = revalResult;
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      attachRevalidationMeta(payload, revalidation),
    );
  }

  @Delete('occasions/:id')
  @RequirePermissions(Permission.CATALOG_PRODUCT_WRITE)
  async deleteOccasion(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const fallbackBefore = await this.findByIdFromListEndpoint(
      `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/occasions`,
      id,
      req,
      correlationId,
      user,
      ['id', 'slug', 'key'],
    );

    const upstream = await this.proxy.request({
      method: 'DELETE',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/occasions/${encodeURIComponent(id)}`,
      req,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const { beforeJsonb, afterJsonb } = this.extractBeforeAfter(
        upstream.body,
        fallbackBefore,
      );
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateAndRevalidate(
          ['storefront', 'occasions', 'bootstrap'],
          ['/', '/bo-suu-tap'],
          correlationId,
          ['storefront:*'],
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_OCCASION_DELETED',
          resourceType: 'occasion',
          resourceId: id,
          beforeJsonb,
          afterJsonb,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
      revalidation = revalResult;
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      attachRevalidationMeta(payload, revalidation),
    );
  }

  @Get('seasons')
  @RequirePermissions(Permission.CATALOG_PRODUCT_READ)
  async listSeasons(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/seasons${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    this.proxy.sendProxyResponse(res, upstream);
  }

  @Post('seasons')
  @RequirePermissions(Permission.CATALOG_PRODUCT_WRITE)
  async createSeason(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/seasons`,
      req,
      body,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const afterJsonb = extractDataObject(upstream.body);
      const resourceId =
        typeof afterJsonb?.id === 'string'
          ? afterJsonb.id
          : typeof afterJsonb?.slug === 'string'
            ? afterJsonb.slug
            : null;
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateAndRevalidate(
          ['storefront', 'seasons', 'bootstrap'],
          ['/', '/bo-suu-tap'],
          correlationId,
          ['storefront:*', 'season:restyle:*'],
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_SEASON_CREATED',
          resourceType: 'season',
          resourceId,
          beforeJsonb: null,
          afterJsonb,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
      revalidation = revalResult;
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      attachRevalidationMeta(payload, revalidation),
    );
  }

  @Patch('seasons/:id')
  @RequirePermissions(Permission.CATALOG_PRODUCT_WRITE)
  async updateSeason(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const fallbackBefore = await this.findByIdFromListEndpoint(
      `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/seasons`,
      id,
      req,
      correlationId,
      user,
      ['id', 'slug', 'code'],
    );

    const upstream = await this.proxy.request({
      method: 'PATCH',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/seasons/${encodeURIComponent(id)}`,
      req,
      body,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const { beforeJsonb, afterJsonb } = this.extractBeforeAfter(
        upstream.body,
        fallbackBefore,
      );
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateAndRevalidate(
          ['storefront', 'seasons', 'bootstrap'],
          ['/', '/bo-suu-tap'],
          correlationId,
          ['storefront:*', 'season:restyle:*'],
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_SEASON_UPDATED',
          resourceType: 'season',
          resourceId: id,
          beforeJsonb,
          afterJsonb,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
      revalidation = revalResult;
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      attachRevalidationMeta(payload, revalidation),
    );
  }

  @Delete('seasons/:id')
  @RequirePermissions(Permission.CATALOG_PRODUCT_WRITE)
  async deleteSeason(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const fallbackBefore = await this.findByIdFromListEndpoint(
      `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/seasons`,
      id,
      req,
      correlationId,
      user,
      ['id', 'slug', 'code'],
    );

    const upstream = await this.proxy.request({
      method: 'DELETE',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/seasons/${encodeURIComponent(id)}`,
      req,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const { beforeJsonb, afterJsonb } = this.extractBeforeAfter(
        upstream.body,
        fallbackBefore,
      );
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateAndRevalidate(
          ['storefront', 'seasons', 'bootstrap'],
          ['/', '/bo-suu-tap'],
          correlationId,
          ['storefront:*', 'season:restyle:*'],
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_SEASON_DELETED',
          resourceType: 'season',
          resourceId: id,
          beforeJsonb,
          afterJsonb,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
      revalidation = revalResult;
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      attachRevalidationMeta(payload, revalidation),
    );
  }

  // ============================================================================
  // 4. Catalog Advanced — Categories, Size Charts, Variants, Archive, Media
  //    (Note: GET /api/v1/admin/categories lives in AdminBffController)
  // ============================================================================

  @Post('categories')
  @RequirePermissions(Permission.CATALOG_PRODUCT_WRITE)
  async createCategory(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/categories`,
      req,
      body,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const afterJsonb = extractDataObject(upstream.body);
      const resourceId =
        typeof afterJsonb?.id === 'string'
          ? afterJsonb.id
          : typeof afterJsonb?.slug === 'string'
            ? afterJsonb.slug
            : null;
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateAndRevalidate(
          ['storefront', 'categories', 'products', 'bootstrap'],
          ['/', '/bo-suu-tap'],
          correlationId,
          ['storefront:*'],
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_CATEGORY_CREATED',
          resourceType: 'category',
          resourceId,
          beforeJsonb: null,
          afterJsonb,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
      revalidation = revalResult;
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      attachRevalidationMeta(payload, revalidation),
    );
  }

  @Patch('categories/:id')
  @RequirePermissions(Permission.CATALOG_PRODUCT_WRITE)
  async updateCategory(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const fallbackBefore = await this.findByIdFromListEndpoint(
      `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/categories`,
      id,
      req,
      correlationId,
      user,
      ['id', 'slug'],
    );

    const upstream = await this.proxy.request({
      method: 'PATCH',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/categories/${encodeURIComponent(id)}`,
      req,
      body,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const { beforeJsonb, afterJsonb } = this.extractBeforeAfter(
        upstream.body,
        fallbackBefore,
      );
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateAndRevalidate(
          ['storefront', 'categories', 'products', 'bootstrap'],
          ['/', '/bo-suu-tap'],
          correlationId,
          ['storefront:*'],
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_CATEGORY_UPDATED',
          resourceType: 'category',
          resourceId: id,
          beforeJsonb,
          afterJsonb,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
      revalidation = revalResult;
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      attachRevalidationMeta(payload, revalidation),
    );
  }

  @Delete('categories/:id')
  @RequirePermissions(Permission.CATALOG_PRODUCT_WRITE)
  async deleteCategory(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const fallbackBefore = await this.findByIdFromListEndpoint(
      `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/categories`,
      id,
      req,
      correlationId,
      user,
      ['id', 'slug'],
    );

    const upstream = await this.proxy.request({
      method: 'DELETE',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/categories/${encodeURIComponent(id)}`,
      req,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const { beforeJsonb, afterJsonb } = this.extractBeforeAfter(
        upstream.body,
        fallbackBefore,
      );
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateAndRevalidate(
          ['storefront', 'categories', 'products', 'bootstrap'],
          ['/', '/bo-suu-tap'],
          correlationId,
          ['storefront:*'],
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_CATEGORY_DELETED',
          resourceType: 'category',
          resourceId: id,
          beforeJsonb,
          afterJsonb,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
      revalidation = revalResult;
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      attachRevalidationMeta(payload, revalidation),
    );
  }

  @Get('size-charts')
  @RequirePermissions(Permission.CATALOG_PRODUCT_READ)
  async listSizeCharts(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/size-charts${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    this.proxy.sendProxyResponse(res, upstream);
  }

  @Post('size-charts')
  @RequirePermissions(Permission.CATALOG_PRODUCT_WRITE)
  async createSizeChart(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/size-charts`,
      req,
      body,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const afterJsonb = extractDataObject(upstream.body);
      const resourceId = typeof afterJsonb?.id === 'string' ? afterJsonb.id : null;
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateAndRevalidate(
          ['storefront', 'products', 'size-charts'],
          ['/', '/bo-suu-tap'],
          correlationId,
          ['storefront:*'],
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_SIZE_CHART_CREATED',
          resourceType: 'size_chart',
          resourceId,
          beforeJsonb: null,
          afterJsonb,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
      revalidation = revalResult;
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      attachRevalidationMeta(payload, revalidation),
    );
  }

  @Patch('size-charts/:id')
  @RequirePermissions(Permission.CATALOG_PRODUCT_WRITE)
  async updateSizeChart(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const fallbackBefore = await this.findByIdFromListEndpoint(
      `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/size-charts`,
      id,
      req,
      correlationId,
      user,
      ['id'],
    );

    const upstream = await this.proxy.request({
      method: 'PATCH',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/size-charts/${encodeURIComponent(id)}`,
      req,
      body,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const { beforeJsonb, afterJsonb } = this.extractBeforeAfter(
        upstream.body,
        fallbackBefore,
      );
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateAndRevalidate(
          ['storefront', 'products', 'size-charts'],
          ['/', '/bo-suu-tap'],
          correlationId,
          ['storefront:*'],
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_SIZE_CHART_UPDATED',
          resourceType: 'size_chart',
          resourceId: id,
          beforeJsonb,
          afterJsonb,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
      revalidation = revalResult;
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      attachRevalidationMeta(payload, revalidation),
    );
  }

  @Delete('size-charts/:id')
  @RequirePermissions(Permission.CATALOG_PRODUCT_WRITE)
  async deleteSizeChart(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const fallbackBefore = await this.findByIdFromListEndpoint(
      `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/size-charts`,
      id,
      req,
      correlationId,
      user,
      ['id'],
    );

    const upstream = await this.proxy.request({
      method: 'DELETE',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/size-charts/${encodeURIComponent(id)}`,
      req,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const { beforeJsonb, afterJsonb } = this.extractBeforeAfter(
        upstream.body,
        fallbackBefore,
      );
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateAndRevalidate(
          ['storefront', 'products', 'size-charts'],
          ['/', '/bo-suu-tap'],
          correlationId,
          ['storefront:*'],
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_SIZE_CHART_DELETED',
          resourceType: 'size_chart',
          resourceId: id,
          beforeJsonb,
          afterJsonb,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
      revalidation = revalResult;
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      attachRevalidationMeta(payload, revalidation),
    );
  }

  @Post('products/:id/variants')
  @RequirePermissions(Permission.CATALOG_PRODUCT_WRITE)
  async addProductVariant(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const beforeRes = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/admin/products/${encodeURIComponent(id)}`,
      req,
      correlationId,
      timeoutMs: 3000,
      extraHeaders: this.buildActorHeaders(user),
    });
    const beforeObj = beforeRes.ok ? extractDataObject(beforeRes.body) : null;

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/products/${encodeURIComponent(id)}/variants`,
      req,
      body,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      const slug =
        typeof afterObj?.slug === 'string'
          ? afterObj.slug
          : typeof beforeObj?.slug === 'string'
            ? beforeObj.slug
            : null;
      const tags = ['storefront', 'products', 'rack', ...(slug ? [`product:${slug}`] : [])];
      const paths = ['/', '/bo-suu-tap', ...(slug ? [`/san-pham/${slug}`] : [])];

      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateAndRevalidate(tags, paths, correlationId, [
          'storefront:*',
        ]),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_PRODUCT_VARIANT_ADDED',
          resourceType: 'product',
          resourceId: id,
          beforeJsonb: redactBffLayer5Fields(beforeObj, user.roles),
          afterJsonb: redactBffLayer5Fields(afterObj, user.roles),
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
      revalidation = revalResult;
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      attachRevalidationMeta(redactBffLayer5Fields(payload, user.roles), revalidation),
    );
  }

  @Delete('products/:id')
  @RequirePermissions(Permission.CATALOG_PRODUCT_WRITE)
  async archiveProduct(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await this.handleArchiveProduct(id, req, res, user);
  }

  @Post('products/:id/archive')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.CATALOG_PRODUCT_WRITE)
  async archiveProductPostAlias(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await this.handleArchiveProduct(id, req, res, user);
  }

  private async handleArchiveProduct(
    id: string,
    req: Request,
    res: Response,
    user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const beforeRes = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/admin/products/${encodeURIComponent(id)}`,
      req,
      correlationId,
      timeoutMs: 3000,
      extraHeaders: this.buildActorHeaders(user),
    });
    const beforeObj = beforeRes.ok ? extractDataObject(beforeRes.body) : null;

    const upstream = await this.proxy.request({
      method: 'DELETE',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/products/${encodeURIComponent(id)}`,
      req,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      const slug =
        typeof afterObj?.slug === 'string'
          ? afterObj.slug
          : typeof beforeObj?.slug === 'string'
            ? beforeObj.slug
            : null;
      const tags = ['storefront', 'products', 'rack', 'bootstrap', ...(slug ? [`product:${slug}`] : [])];
      const paths = ['/', '/bo-suu-tap', ...(slug ? [`/san-pham/${slug}`] : [])];

      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateAndRevalidate(tags, paths, correlationId, [
          'storefront:*',
        ]),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_PRODUCT_ARCHIVED',
          resourceType: 'product',
          resourceId: id,
          beforeJsonb: redactBffLayer5Fields(beforeObj, user.roles),
          afterJsonb: redactBffLayer5Fields(afterObj, user.roles),
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
      revalidation = revalResult;
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      attachRevalidationMeta(redactBffLayer5Fields(payload, user.roles), revalidation),
    );
  }

  @Post('media/:assetId/attach')
  @HttpCode(HttpStatus.OK)
  @RequireAnyPermission(Permission.CATALOG_MEDIA_PROCESS, Permission.CATALOG_PRODUCT_WRITE)
  async attachMediaAssetToProduct(
    @Param('assetId') assetId: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const productId =
      typeof bodyObj.productId === 'string' && bodyObj.productId.trim()
        ? bodyObj.productId.trim()
        : typeof bodyObj.spuId === 'string' && bodyObj.spuId.trim()
          ? bodyObj.spuId.trim()
          : '';
    const variantId =
      typeof bodyObj.variantId === 'string' && bodyObj.variantId.trim()
        ? bodyObj.variantId.trim()
        : undefined;

    if (!productId) {
      res.status(400).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Thiếu mã sản phẩm productId để gắn ảnh đã hiệu chuẩn.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const [mediaRes, beforeProductRes] = await Promise.all([
      this.proxy.request({
        method: 'GET',
        url: `${this.config.upstreams.mediaPipelineUrl}/v1/media/${encodeURIComponent(assetId)}`,
        req,
        correlationId,
        timeoutMs: 3000,
        extraHeaders: this.buildActorHeaders(user),
      }),
      this.proxy.request({
        method: 'GET',
        url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/admin/products/${encodeURIComponent(productId)}`,
        req,
        correlationId,
        timeoutMs: 3000,
        extraHeaders: this.buildActorHeaders(user),
      }),
    ]);

    const mediaObj = mediaRes.ok ? extractDataObject(mediaRes.body) : null;
    const beforeProduct = beforeProductRes.ok ? extractDataObject(beforeProductRes.body) : null;

    const variantsMap = asRecord(mediaObj?.variants);
    const previewCandidate =
      variantsMap?.preview_url ??
      variantsMap?.['720w'] ??
      variantsMap?.['1024w'] ??
      variantsMap?.cutout_url;
    const derivedVariantUrl =
      typeof previewCandidate === 'string'
        ? previewCandidate
        : asRecord(previewCandidate)?.url
          ? String(asRecord(previewCandidate)?.url)
          : undefined;
    const resolvedPublicUrl =
      (typeof bodyObj.publicUrl === 'string' && bodyObj.publicUrl.trim()) ||
      (typeof bodyObj.url === 'string' && bodyObj.url.trim()) ||
      (typeof mediaObj?.publicUrl === 'string' && mediaObj.publicUrl.trim()) ||
      derivedVariantUrl ||
      undefined;

    const rawAssetType =
      (typeof bodyObj.assetType === 'string' && bodyObj.assetType.trim()) ||
      (typeof bodyObj.role === 'string' && bodyObj.role.trim()) ||
      (typeof mediaObj?.assetType === 'string' && mediaObj.assetType.trim()) ||
      'LOOKBOOK';

    const spatialMetadata =
      asRecord(bodyObj.spatialMetadata) ??
      asRecord(mediaObj?.spatialMetadata) ??
      (mediaObj
        ? {
            ...(typeof mediaObj.hangerAnchorX === 'number'
              ? { hangerAnchorX: mediaObj.hangerAnchorX }
              : {}),
            ...(typeof mediaObj.hangerAnchorY === 'number'
              ? { hangerAnchorY: mediaObj.hangerAnchorY }
              : {}),
            ...(typeof mediaObj.layerZHint === 'number'
              ? { layerZHint: mediaObj.layerZHint }
              : {}),
            ...(mediaObj.boundingBoxJsonb ? { boundingBoxJsonb: mediaObj.boundingBoxJsonb } : {}),
          }
        : undefined);

    const attachPayload: Record<string, unknown> = {
      ...bodyObj,
      assetId,
      productId,
      ...(variantId ? { variantId } : {}),
      assetType: rawAssetType,
      ...(resolvedPublicUrl ? { publicUrl: resolvedPublicUrl, url: resolvedPublicUrl } : {}),
      ...(spatialMetadata && Object.keys(spatialMetadata).length > 0 ? { spatialMetadata } : {}),
    };

    // Primary endpoint in catalog-lookbook: POST /v1/catalog/products/:id/media
    let upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/products/${encodeURIComponent(productId)}/media`,
      req,
      body: attachPayload,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    // Graceful fallback to internal media-processed hook if service exposes only internal endpoint
    if (upstream.status === 404) {
      const normalizedType =
        rawAssetType === 'RACK_CUTOUT_2_3' ||
        rawAssetType === 'TRYON_FLAT_3_4' ||
        rawAssetType === 'LOOKBOOK' ||
        rawAssetType === 'STUDIO_LAYER'
          ? rawAssetType
          : rawAssetType.includes('RACK')
            ? 'RACK_CUTOUT_2_3'
            : rawAssetType.includes('TRYON') || rawAssetType.includes('FLAT')
              ? 'TRYON_FLAT_3_4'
              : 'LOOKBOOK';

      upstream = await this.proxy.request({
        method: 'POST',
        url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/internal/media-processed`,
        req,
        body: {
          assetId,
          productId,
          ...(variantId ? { variantId } : {}),
          assetType: normalizedType,
          ...(resolvedPublicUrl ? { publicUrl: resolvedPublicUrl } : {}),
          ...(normalizedType === 'TRYON_FLAT_3_4' && resolvedPublicUrl
            ? { flatAssetUrl: resolvedPublicUrl }
            : {}),
          ...(normalizedType === 'RACK_CUTOUT_2_3' && resolvedPublicUrl
            ? { rackFrontUrl: resolvedPublicUrl }
            : {}),
          ...(spatialMetadata ? { spatialMetadata } : {}),
        },
        correlationId,
        extraHeaders: {
          ...this.buildActorHeaders(user),
          'x-internal-secret': this.config.internalServiceSecret,
        },
      });
    }

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      const slug =
        typeof afterObj?.slug === 'string'
          ? afterObj.slug
          : typeof beforeProduct?.slug === 'string'
            ? beforeProduct.slug
            : null;
      const tags = [
        'storefront',
        'products',
        'rack',
        'bootstrap',
        ...(slug ? [`product:${slug}`] : []),
      ];
      const paths = ['/', '/bo-suu-tap', ...(slug ? [`/san-pham/${slug}`] : [])];

      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateAndRevalidate(tags, paths, correlationId, [
          'storefront:*',
        ]),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_MEDIA_ATTACHED',
          resourceType: 'media_asset',
          resourceId: assetId,
          beforeJsonb: redactBffLayer5Fields(beforeProduct, user.roles),
          afterJsonb: redactBffLayer5Fields(
            {
              assetId,
              productId,
              variantId: variantId ?? null,
              assetType: rawAssetType,
              publicUrl: resolvedPublicUrl ?? null,
              result: afterObj,
            },
            user.roles,
          ),
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
      revalidation = revalResult;
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      attachRevalidationMeta(redactBffLayer5Fields(payload, user.roles), revalidation),
    );
  }

  // ============================================================================
  // 5. Inventory Ops — Adjustments, Transfers, Warehouses, Safety Threshold
  // ============================================================================

  @Post('inventory/adjustments')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.INVENTORY_STOCK_WRITE)
  async createInventoryAdjustment(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertMfaVerified(user, correlationId);

    const bodyObj = asRecord(body) ?? {};
    const forwardedBody = {
      ...bodyObj,
      actorId: user.sub,
      actorEmail: user.email,
    };

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.inventoryServiceUrl}/v1/inventory/adjustments`,
      req,
      body: forwardedBody,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const { beforeJsonb, afterJsonb } = this.extractBeforeAfter(upstream.body, null);
      const resourceId =
        typeof bodyObj.sku === 'string'
          ? bodyObj.sku
          : typeof bodyObj.skuId === 'string'
            ? bodyObj.skuId
            : null;
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateAndRevalidate(
          ['storefront', 'products', 'rack'],
          ['/', '/bo-suu-tap'],
          correlationId,
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'INVENTORY_STOCK_ADJUSTED',
          resourceType: 'inventory_stock',
          resourceId,
          beforeJsonb,
          afterJsonb,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
      revalidation = revalResult;
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      attachRevalidationMeta(redactBffLayer5Fields(payload, user.roles), revalidation),
    );
  }

  @Post('inventory/transfers')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.INVENTORY_STOCK_WRITE)
  async createInventoryTransfer(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertMfaVerified(user, correlationId);

    const bodyObj = asRecord(body) ?? {};
    const forwardedBody = {
      ...bodyObj,
      actorId: user.sub,
      actorEmail: user.email,
    };

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.inventoryServiceUrl}/v1/inventory/transfers`,
      req,
      body: forwardedBody,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const afterData = extractDataObject(upstream.body);
      const beforeJsonb =
        afterData?.fromBefore || afterData?.toBefore
          ? {
              from: afterData.fromBefore ?? null,
              to: afterData.toBefore ?? null,
            }
          : asRecord(afterData?.before);
      const afterJsonb =
        afterData?.fromAfter || afterData?.toAfter
          ? {
              transferRef: afterData.transferRef ?? null,
              from: afterData.fromAfter ?? null,
              to: afterData.toAfter ?? null,
            }
          : afterData;

      const resourceId =
        typeof afterData?.transferRef === 'string'
          ? afterData.transferRef
          : typeof bodyObj.sku === 'string'
            ? bodyObj.sku
            : null;

      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateAndRevalidate(
          ['storefront', 'products', 'rack'],
          ['/', '/bo-suu-tap'],
          correlationId,
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'INVENTORY_STOCK_TRANSFERRED',
          resourceType: 'inventory_transfer',
          resourceId,
          beforeJsonb,
          afterJsonb,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
      revalidation = revalResult;
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      attachRevalidationMeta(redactBffLayer5Fields(payload, user.roles), revalidation),
    );
  }

  @Post('inventory/warehouses')
  @RequirePermissions(Permission.INVENTORY_STOCK_WRITE)
  async createWarehouse(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.inventoryServiceUrl}/v1/inventory/warehouses`,
      req,
      body,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      const afterJsonb = extractDataObject(upstream.body);
      const resourceId =
        typeof afterJsonb?.code === 'string'
          ? afterJsonb.code
          : typeof afterJsonb?.id === 'string'
            ? afterJsonb.id
            : null;
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'INVENTORY_WAREHOUSE_CREATED',
        resourceType: 'warehouse',
        resourceId,
        beforeJsonb: null,
        afterJsonb,
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream);
  }

  @Patch('inventory/warehouses/:code')
  @RequirePermissions(Permission.INVENTORY_STOCK_WRITE)
  async updateWarehouse(
    @Param('code') code: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const fallbackBefore = await this.findByIdFromListEndpoint(
      `${this.config.inventoryServiceUrl}/v1/inventory/admin/warehouses`,
      code,
      req,
      correlationId,
      user,
      ['code', 'id'],
    );

    const upstream = await this.proxy.request({
      method: 'PATCH',
      url: `${this.config.inventoryServiceUrl}/v1/inventory/warehouses/${encodeURIComponent(code)}`,
      req,
      body,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      const { beforeJsonb, afterJsonb } = this.extractBeforeAfter(
        upstream.body,
        fallbackBefore,
      );
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'INVENTORY_WAREHOUSE_UPDATED',
        resourceType: 'warehouse',
        resourceId: code,
        beforeJsonb,
        afterJsonb,
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream);
  }

  @Patch('inventory/stock/:sku/threshold')
  @RequirePermissions(Permission.INVENTORY_STOCK_WRITE)
  async updateStockSafetyThreshold(
    @Param('sku') sku: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'PATCH',
      url: `${this.config.inventoryServiceUrl}/v1/inventory/stock/${encodeURIComponent(sku)}/threshold`,
      req,
      body,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      const { beforeJsonb, afterJsonb } = this.extractBeforeAfter(upstream.body, null);
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'INVENTORY_THRESHOLD_UPDATED',
        resourceType: 'inventory_stock',
        resourceId: sku,
        beforeJsonb,
        afterJsonb,
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  // ============================================================================
  // 6. B2B Procurement — Suppliers CRUD, Cancel PO, Mark Payable Paid
  //    (Note: GET suppliers, PO CRUD, GRNs, GET payables live in AdminPhase5Controller)
  // ============================================================================

  @Post('procurement/suppliers')
  @RequirePermissions(Permission.INVENTORY_PO_CREATE)
  async createSupplier(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.inventoryServiceUrl}/v1/procurement/suppliers`,
      req,
      body,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      const afterJsonb = extractDataObject(upstream.body);
      const resourceId =
        typeof afterJsonb?.id === 'string'
          ? afterJsonb.id
          : typeof afterJsonb?.code === 'string'
            ? afterJsonb.code
            : null;
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'PROCUREMENT_SUPPLIER_CREATED',
        resourceType: 'supplier',
        resourceId,
        beforeJsonb: null,
        afterJsonb,
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Patch('procurement/suppliers/:id')
  @RequirePermissions(Permission.INVENTORY_PO_CREATE)
  async updateSupplier(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const fallbackBefore = await this.findByIdFromListEndpoint(
      `${this.config.inventoryServiceUrl}/v1/procurement/suppliers`,
      id,
      req,
      correlationId,
      user,
      ['id', 'code'],
    );

    const upstream = await this.proxy.request({
      method: 'PATCH',
      url: `${this.config.inventoryServiceUrl}/v1/procurement/suppliers/${encodeURIComponent(id)}`,
      req,
      body,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      const { beforeJsonb, afterJsonb } = this.extractBeforeAfter(
        upstream.body,
        fallbackBefore,
      );
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'PROCUREMENT_SUPPLIER_UPDATED',
        resourceType: 'supplier',
        resourceId: id,
        beforeJsonb,
        afterJsonb,
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Post('procurement/purchase-orders/:id/cancel')
  @HttpCode(HttpStatus.OK)
  @RequireAnyPermission(Permission.INVENTORY_PO_APPROVE, Permission.INVENTORY_PO_CREATE)
  async cancelPurchaseOrder(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertMfaVerified(user, correlationId);

    const beforeRes = await this.proxy.request({
      method: 'GET',
      url: `${this.config.inventoryServiceUrl}/v1/procurement/purchase-orders/${encodeURIComponent(id)}`,
      req,
      correlationId,
      timeoutMs: 3000,
      extraHeaders: this.buildActorHeaders(user),
    });
    const fallbackBefore = beforeRes.ok ? extractDataObject(beforeRes.body) : null;

    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.inventoryServiceUrl}/v1/procurement/purchase-orders/${encodeURIComponent(id)}/cancel`,
      req,
      body: {
        ...bodyObj,
        actorId: user.sub,
        actorEmail: user.email,
      },
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      const { beforeJsonb, afterJsonb } = this.extractBeforeAfter(
        upstream.body,
        fallbackBefore,
      );
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'PROCUREMENT_PO_CANCELLED',
        resourceType: 'purchase_order',
        resourceId: id,
        beforeJsonb,
        afterJsonb,
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Post('procurement/payables/:id/mark-paid')
  @HttpCode(HttpStatus.OK)
  @RequireAnyPermission(Permission.INVENTORY_PO_APPROVE, Permission.FINANCE_COST_PRICE_READ)
  async markPayablePaid(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertMfaVerified(user, correlationId);

    const fallbackBefore = await this.findByIdFromListEndpoint(
      `${this.config.inventoryServiceUrl}/v1/procurement/payables`,
      id,
      req,
      correlationId,
      user,
      ['id'],
    );

    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.inventoryServiceUrl}/v1/procurement/payables/${encodeURIComponent(id)}/mark-paid`,
      req,
      body: {
        ...bodyObj,
        actorId: user.sub,
        actorEmail: user.email,
      },
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      const { beforeJsonb, afterJsonb } = this.extractBeforeAfter(
        upstream.body,
        fallbackBefore,
      );
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'PROCUREMENT_PAYABLE_MARKED_PAID',
        resourceType: 'supplier_payable',
        resourceId: id,
        beforeJsonb,
        afterJsonb,
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  // ============================================================================
  // 7. Orders & RMA Lifecycle — Admin Cancel, Complete, RMA Reject (order-rma:4006)
  // ============================================================================

  @Post('orders/:code/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.ORDER_MANAGE)
  async cancelOrderAdmin(
    @Param('code') code: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const beforeRes = await this.proxy.request({
      method: 'GET',
      url: `${this.config.orderRmaServiceUrl}/v1/orders/${encodeURIComponent(code)}`,
      req,
      correlationId,
      timeoutMs: 3000,
      extraHeaders: {
        ...this.buildActorHeaders(user),
        'x-internal-secret': this.config.internalServiceSecret,
      },
    });
    const fallbackBefore = beforeRes.ok ? extractDataObject(beforeRes.body) : null;

    const bodyObj = asRecord(body) ?? {};
    const forwardedBody = {
      ...bodyObj,
      cancelledBy: user.sub,
      actorId: user.sub,
      actorEmail: user.email,
    };

    // Prefer /v1/admin/orders/:code/cancel if present, gracefully falling back to /v1/orders/:code/cancel
    let upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.orderRmaServiceUrl}/v1/admin/orders/${encodeURIComponent(code)}/cancel`,
      req,
      body: forwardedBody,
      correlationId,
      timeoutMs: 20_000,
      extraHeaders: {
        ...this.buildActorHeaders(user),
        'x-internal-secret': this.config.internalServiceSecret,
      },
    });

    if (upstream.status === 404) {
      upstream = await this.proxy.request({
        method: 'POST',
        url: `${this.config.orderRmaServiceUrl}/v1/orders/${encodeURIComponent(code)}/cancel`,
        req,
        body: forwardedBody,
        correlationId,
        timeoutMs: 20_000,
        extraHeaders: {
          ...this.buildActorHeaders(user),
          'x-internal-secret': this.config.internalServiceSecret,
        },
      });
    }

    if (upstream.ok) {
      const { beforeJsonb, afterJsonb } = this.extractBeforeAfter(
        upstream.body,
        fallbackBefore,
      );
      await Promise.all([
        this.cacheInvalidation.invalidateAndRevalidate(
          ['storefront', 'products', 'rack'],
          ['/', '/bo-suu-tap'],
          correlationId,
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_ORDER_CANCELLED',
          resourceType: 'order',
          resourceId: code,
          beforeJsonb,
          afterJsonb,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Post('orders/:code/complete')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.ORDER_MANAGE)
  async completeOrderAdmin(
    @Param('code') code: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const beforeRes = await this.proxy.request({
      method: 'GET',
      url: `${this.config.orderRmaServiceUrl}/v1/orders/${encodeURIComponent(code)}`,
      req,
      correlationId,
      timeoutMs: 3000,
      extraHeaders: {
        ...this.buildActorHeaders(user),
        'x-internal-secret': this.config.internalServiceSecret,
      },
    });
    const fallbackBefore = beforeRes.ok ? extractDataObject(beforeRes.body) : null;

    const bodyObj = asRecord(body) ?? {};
    const forwardedBody = {
      ...bodyObj,
      completedBy: user.sub,
      actorId: user.sub,
      actorEmail: user.email,
    };

    let upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.orderRmaServiceUrl}/v1/admin/orders/${encodeURIComponent(code)}/complete`,
      req,
      body: forwardedBody,
      correlationId,
      extraHeaders: {
        ...this.buildActorHeaders(user),
        'x-internal-secret': this.config.internalServiceSecret,
      },
    });

    if (upstream.status === 404) {
      upstream = await this.proxy.request({
        method: 'POST',
        url: `${this.config.orderRmaServiceUrl}/v1/orders/${encodeURIComponent(code)}/complete`,
        req,
        body: forwardedBody,
        correlationId,
        extraHeaders: {
          ...this.buildActorHeaders(user),
          'x-internal-secret': this.config.internalServiceSecret,
        },
      });
    }

    if (upstream.ok) {
      const { beforeJsonb, afterJsonb } = this.extractBeforeAfter(
        upstream.body,
        fallbackBefore,
      );
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_ORDER_COMPLETED',
        resourceType: 'order',
        resourceId: code,
        beforeJsonb,
        afterJsonb,
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Post('rma/:id/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.ORDER_RMA_MANAGE)
  async rejectRmaAdmin(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const fallbackBefore = await this.findByIdFromListEndpoint(
      `${this.config.orderRmaServiceUrl}/v1/admin/rma?limit=200`,
      id,
      req,
      correlationId,
      user,
      ['id'],
    );

    const bodyObj = asRecord(body) ?? {};
    const forwardedBody = {
      ...bodyObj,
      rejectedBy: user.sub,
      actorId: user.sub,
      actorEmail: user.email,
    };

    let upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.orderRmaServiceUrl}/v1/admin/rma/${encodeURIComponent(id)}/reject`,
      req,
      body: forwardedBody,
      correlationId,
      extraHeaders: {
        ...this.buildActorHeaders(user),
        'x-internal-secret': this.config.internalServiceSecret,
      },
    });

    if (upstream.status === 404) {
      upstream = await this.proxy.request({
        method: 'POST',
        url: `${this.config.orderRmaServiceUrl}/v1/rma/${encodeURIComponent(id)}/reject`,
        req,
        body: forwardedBody,
        correlationId,
        extraHeaders: {
          ...this.buildActorHeaders(user),
          'x-internal-secret': this.config.internalServiceSecret,
        },
      });
    }

    if (upstream.ok) {
      const { beforeJsonb, afterJsonb } = this.extractBeforeAfter(
        upstream.body,
        fallbackBefore,
      );
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_RMA_REJECTED',
        resourceType: 'rma_request',
        resourceId: id,
        beforeJsonb,
        afterJsonb,
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  // ============================================================================
  // 8. IAM Advanced — Create User, Soft-Delete User, Reset 2FA (auth-customer:4001)
  // ============================================================================

  @Post('users')
  @RequirePermissions(Permission.ADMIN_RBAC_MANAGE)
  async createUser(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertMfaVerified(user, correlationId);

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.authCustomerUrl}/v1/users`,
      req,
      body,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      const afterObj = sanitizeAuditUserSnapshot(extractDataObject(upstream.body));
      const resourceId = typeof afterObj?.id === 'string' ? afterObj.id : null;
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_USER_CREATED',
        resourceType: 'user',
        resourceId,
        beforeJsonb: null,
        afterJsonb: afterObj,
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream);
  }

  @Delete('users/:id')
  @RequirePermissions(Permission.ADMIN_RBAC_MANAGE)
  async deleteUser(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertMfaVerified(user, correlationId);

    const fallbackBefore = sanitizeAuditUserSnapshot(
      await this.findByIdFromListEndpoint(
        `${this.config.upstreams.authCustomerUrl}/v1/users`,
        id,
        req,
        correlationId,
        user,
        ['id'],
      ),
    );

    const upstream = await this.proxy.request({
      method: 'DELETE',
      url: `${this.config.upstreams.authCustomerUrl}/v1/users/${encodeURIComponent(id)}`,
      req,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      const { beforeJsonb, afterJsonb } = this.extractBeforeAfter(
        upstream.body,
        fallbackBefore,
      );
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_USER_DELETED',
        resourceType: 'user',
        resourceId: id,
        beforeJsonb: sanitizeAuditUserSnapshot(beforeJsonb),
        afterJsonb: sanitizeAuditUserSnapshot(afterJsonb),
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream);
  }

  @Post('users/:id/reset-2fa')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.ADMIN_RBAC_MANAGE)
  async resetUserTwoFactor(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertSuperAdminWithMfa(user, correlationId);

    const fallbackBefore = sanitizeAuditUserSnapshot(
      await this.findByIdFromListEndpoint(
        `${this.config.upstreams.authCustomerUrl}/v1/users`,
        id,
        req,
        correlationId,
        user,
        ['id'],
      ),
    );

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.authCustomerUrl}/v1/users/${encodeURIComponent(id)}/reset-2fa`,
      req,
      body: body ?? {},
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      const { beforeJsonb, afterJsonb } = this.extractBeforeAfter(
        upstream.body,
        fallbackBefore,
      );
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_USER_2FA_RESET',
        resourceType: 'user',
        resourceId: id,
        beforeJsonb: sanitizeAuditUserSnapshot(beforeJsonb),
        afterJsonb: sanitizeAuditUserSnapshot(afterJsonb),
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream);
  }

  // ============================================================================
  // 9. CRM Customers, Review Moderation, Notification Logs & BI Analytics
  // ============================================================================

  @Get('customers')
  @RequireAnyPermission(
    Permission.ORDER_READ,
    Permission.CATALOG_PRODUCT_READ,
    Permission.ADMIN_AUDIT_READ,
  )
  async listCustomersCrm(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const qs = buildCanonicalQueryString(query);
    const internalHeaders = {
      ...this.buildActorHeaders(user),
      'x-internal-secret': this.config.internalServiceSecret,
    };

    const [customersPrimary, ordersRes, rmaRes] = await Promise.all([
      this.proxy.request({
        method: 'GET',
        url: `${this.config.upstreams.authCustomerUrl}/v1/customers${qs ? `?${qs}` : ''}`,
        req,
        correlationId,
        timeoutMs: 4000,
        extraHeaders: internalHeaders,
      }),
      this.proxy.request({
        method: 'GET',
        url: `${this.config.orderRmaServiceUrl}/v1/admin/orders?limit=500`,
        correlationId,
        timeoutMs: 4000,
        extraHeaders: internalHeaders,
      }),
      this.proxy.request({
        method: 'GET',
        url: `${this.config.orderRmaServiceUrl}/v1/admin/rma?limit=500`,
        correlationId,
        timeoutMs: 4000,
        extraHeaders: internalHeaders,
      }),
    ]);

    let customersRes = customersPrimary;
    if (!customersRes.ok && (customersRes.status === 404 || customersRes.status === 403)) {
      const fallbackQs = buildCanonicalQueryString({
        ...query,
        role: Role.CUSTOMER,
      });
      customersRes = await this.proxy.request({
        method: 'GET',
        url: `${this.config.upstreams.authCustomerUrl}/v1/users${fallbackQs ? `?${fallbackQs}` : ''}`,
        req,
        correlationId,
        timeoutMs: 4000,
        extraHeaders: internalHeaders,
      });
    }

    if (!customersRes.ok) {
      this.proxy.sendProxyResponse(res, customersRes, (payload) =>
        redactBffLayer5Fields(payload, user.roles),
      );
      return;
    }

    const rawCustomers = extractDataList(customersRes.body);
    const orders = ordersRes.ok ? extractDataList(ordersRes.body) : [];
    const rmas = rmaRes.ok ? extractDataList(rmaRes.body) : [];

    type CustomerOrderAgg = {
      orderCount: number;
      completedOrderCount: number;
      cancelledOrderCount: number;
      totalSpentVnd: number;
      rmaCount: number;
      lastOrderAt: string | null;
      recentOrders: Array<Record<string, unknown>>;
      recentRmas: Array<Record<string, unknown>>;
    };

    const aggByKey = new Map<string, CustomerOrderAgg>();
    const getOrCreateAgg = (key: string): CustomerOrderAgg => {
      const existing = aggByKey.get(key);
      if (existing) return existing;
      const created: CustomerOrderAgg = {
        orderCount: 0,
        completedOrderCount: 0,
        cancelledOrderCount: 0,
        totalSpentVnd: 0,
        rmaCount: 0,
        lastOrderAt: null,
        recentOrders: [],
        recentRmas: [],
      };
      aggByKey.set(key, created);
      return created;
    };

    for (const order of orders) {
      const keys = new Set<string>();
      if (typeof order.userId === 'string' && order.userId.trim()) {
        keys.add(`id:${order.userId.trim()}`);
      }
      if (typeof order.customerId === 'string' && order.customerId.trim()) {
        keys.add(`id:${order.customerId.trim()}`);
      }
      const emailCandidate =
        (typeof order.customerEmail === 'string' && order.customerEmail) ||
        (typeof order.email === 'string' && order.email) ||
        (asRecord(order.shippingAddress)?.email as string | undefined) ||
        '';
      if (emailCandidate.trim()) {
        keys.add(`email:${emailCandidate.trim().toLowerCase()}`);
      }

      const status = String(order.status ?? '').toUpperCase();
      const totalVnd = toFiniteNumber(
        order.totalVnd ?? order.finalTotalVnd ?? order.grandTotalVnd ?? order.subtotalVnd,
        0,
      );
      const createdAt = typeof order.createdAt === 'string' ? order.createdAt : null;

      const orderSummary = {
        id: order.id ?? null,
        orderCode: order.orderCode ?? order.code ?? null,
        status,
        totalVnd,
        createdAt,
      };

      for (const k of keys) {
        const agg = getOrCreateAgg(k);
        agg.orderCount += 1;
        if (status === 'CANCELLED' || status === 'PAYMENT_FAILED' || status === 'EXPIRED') {
          agg.cancelledOrderCount += 1;
        } else {
          agg.totalSpentVnd += totalVnd;
          if (status === 'DELIVERED' || status === 'COMPLETED') {
            agg.completedOrderCount += 1;
          }
        }
        if (createdAt && (!agg.lastOrderAt || createdAt > agg.lastOrderAt)) {
          agg.lastOrderAt = createdAt;
        }
        if (agg.recentOrders.length < 5) {
          agg.recentOrders.push(orderSummary);
        }
      }
    }

    for (const rma of rmas) {
      const keys = new Set<string>();
      if (typeof rma.userId === 'string' && rma.userId.trim()) {
        keys.add(`id:${rma.userId.trim()}`);
      }
      if (typeof rma.customerId === 'string' && rma.customerId.trim()) {
        keys.add(`id:${rma.customerId.trim()}`);
      }
      if (typeof rma.customerEmail === 'string' && rma.customerEmail.trim()) {
        keys.add(`email:${rma.customerEmail.trim().toLowerCase()}`);
      }

      const rmaSummary = {
        id: rma.id ?? null,
        orderCode: rma.orderCode ?? null,
        status: rma.status ?? null,
        rmaType: rma.rmaType ?? null,
        reasonCode: rma.reasonCode ?? null,
        createdAt: rma.createdAt ?? null,
      };

      for (const k of keys) {
        const agg = getOrCreateAgg(k);
        agg.rmaCount += 1;
        if (agg.recentRmas.length < 5) {
          agg.recentRmas.push(rmaSummary);
        }
      }
    }

    const enrichedItems = rawCustomers.map((customer) => {
      const idKey = typeof customer.id === 'string' ? `id:${customer.id.trim()}` : '';
      const emailKey =
        typeof customer.email === 'string'
          ? `email:${customer.email.trim().toLowerCase()}`
          : '';
      const agg =
        (idKey ? aggByKey.get(idKey) : undefined) ??
        (emailKey ? aggByKey.get(emailKey) : undefined) ?? {
          orderCount: 0,
          completedOrderCount: 0,
          cancelledOrderCount: 0,
          totalSpentVnd: 0,
          rmaCount: 0,
          lastOrderAt: null,
          recentOrders: [],
          recentRmas: [],
        };

      return {
        ...customer,
        vipTier: customer.vipTier ?? customer.loyaltyTier ?? 'BRONZE',
        loyaltyTier: customer.loyaltyTier ?? customer.vipTier ?? 'BRONZE',
        orderCount: agg.orderCount,
        completedOrderCount: agg.completedOrderCount,
        cancelledOrderCount: agg.cancelledOrderCount,
        totalSpentVnd: agg.totalSpentVnd,
        rmaCount: agg.rmaCount,
        lastOrderAt: agg.lastOrderAt,
        recentOrders: agg.recentOrders,
        recentRmas: agg.recentRmas,
      };
    });

    const upstreamData = extractDataObject(customersRes.body);
    const upstreamPagination = asRecord(upstreamData?.pagination);
    const page = Math.max(1, toFiniteNumber(query.page ?? upstreamPagination?.page, 1));
    const limit = Math.max(1, toFiniteNumber(query.limit ?? upstreamPagination?.limit, 50));
    const total = toFiniteNumber(upstreamPagination?.total, enrichedItems.length);
    const totalPages = Math.max(
      1,
      toFiniteNumber(upstreamPagination?.totalPages, Math.ceil(total / limit)),
    );

    const responseBody = createApiResponse(
      {
        items: enrichedItems,
        customers: enrichedItems,
        total,
        pagination: {
          page,
          limit,
          total,
          totalPages,
        },
      },
      { correlationId, service: this.config.serviceName },
    );

    res.status(200).json(redactBffLayer5Fields(responseBody, user.roles));
  }

  @Get('reviews')
  @RequireAnyPermission(
    Permission.ORDER_READ,
    Permission.CATALOG_PRODUCT_READ,
    Permission.ORDER_MANAGE,
    Permission.CATALOG_PRODUCT_WRITE,
  )
  async listAdminReviews(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    let upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.notifyReviewServiceUrl}/v1/reviews/admin${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.status === 404) {
      upstream = await this.proxy.request({
        method: 'GET',
        url: `${this.config.notifyReviewServiceUrl}/v1/reviews${qs ? `?${qs}` : ''}`,
        req,
        extraHeaders: this.buildActorHeaders(user),
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Patch('reviews/:id/moderation')
  @RequireAnyPermission(Permission.ORDER_MANAGE, Permission.CATALOG_PRODUCT_WRITE)
  async moderateReview(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const forwardedBody = {
      ...bodyObj,
      moderatedBy: user.sub,
      moderatedByEmail: user.email,
    };

    const upstream = await this.proxy.request({
      method: 'PATCH',
      url: `${this.config.notifyReviewServiceUrl}/v1/reviews/${encodeURIComponent(id)}/moderation`,
      req,
      body: forwardedBody,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const { beforeJsonb, afterJsonb } = this.extractBeforeAfter(upstream.body, null);
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateAndRevalidate(
          ['storefront', 'products', 'reviews'],
          ['/', '/bo-suu-tap'],
          correlationId,
          ['bff:storefront:product:*', 'reviews:*', 'storefront:reviews:*'],
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_REVIEW_MODERATED',
          resourceType: 'product_review',
          resourceId: id,
          beforeJsonb,
          afterJsonb,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
      revalidation = revalResult;
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      attachRevalidationMeta(redactBffLayer5Fields(payload, user.roles), revalidation),
    );
  }

  @Delete('reviews/:id')
  @RequireAnyPermission(Permission.ORDER_MANAGE, Permission.CATALOG_PRODUCT_WRITE)
  async deleteReview(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'DELETE',
      url: `${this.config.notifyReviewServiceUrl}/v1/reviews/${encodeURIComponent(id)}`,
      req,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const { beforeJsonb, afterJsonb } = this.extractBeforeAfter(upstream.body, null);
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateAndRevalidate(
          ['storefront', 'products', 'reviews'],
          ['/', '/bo-suu-tap'],
          correlationId,
          ['bff:storefront:product:*', 'reviews:*', 'storefront:reviews:*'],
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_REVIEW_DELETED',
          resourceType: 'product_review',
          resourceId: id,
          beforeJsonb,
          afterJsonb,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
      revalidation = revalResult;
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      attachRevalidationMeta(redactBffLayer5Fields(payload, user.roles), revalidation),
    );
  }

  @Get('notifications/logs')
  @RequireAnyPermission(
    Permission.ORDER_READ,
    Permission.CATALOG_PRODUCT_READ,
    Permission.ADMIN_AUDIT_READ,
  )
  async listNotificationLogs(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.notifyReviewServiceUrl}/v1/notifications/logs${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  // ============================================================================
  // 10. Authoritative SQL 4-Layer P&L Waterfall & Unified BI Aggregator
  //     (ZERO limit=200/1000 truncation + STRICT Layer 5 Cost/COGS/Margin Redaction)
  // ============================================================================

  private async fetchMergedSqlPnlWaterfall(
    query: Record<string, unknown>,
    user: JwtAccessPayload,
    correlationId: string,
  ): Promise<{
    canReadCosts: boolean;
    dateFrom: string | undefined;
    dateTo: string | undefined;
    range: '7d' | '30d' | '90d';
    rangeDays: number;
    pnl: PnlWaterfallResponse;
    highRmaSkusFromSql: Array<Record<string, unknown>>;
    sources: {
      orderPnlOk: boolean;
      paymentPnlOk: boolean;
      usedPaymentWaterfallFallback: boolean;
    };
  }> {
    const now = new Date();
    const rawRange =
      typeof query.range === 'string' ? query.range.trim().toLowerCase() : '';
    const range: '7d' | '30d' | '90d' =
      rawRange === '7d' ? '7d' : rawRange === '90d' ? '90d' : '30d';
    const rangeDays = range === '7d' ? 7 : range === '90d' ? 90 : 30;

    let dateFrom =
      typeof query.dateFrom === 'string' && query.dateFrom.trim().length > 0
        ? query.dateFrom.trim()
        : undefined;
    let dateTo =
      typeof query.dateTo === 'string' && query.dateTo.trim().length > 0
        ? query.dateTo.trim()
        : undefined;

    if (!dateFrom && (rawRange === '7d' || rawRange === '30d' || rawRange === '90d')) {
      dateFrom = new Date(now.getTime() - rangeDays * 86_400_000).toISOString();
      dateTo = dateTo ?? now.toISOString();
    }

    const resolvedOrderChannel =
      typeof query.orderChannel === 'string' && query.orderChannel.trim()
        ? query.orderChannel.trim().toUpperCase()
        : typeof query.channel === 'string' && query.channel.trim()
          ? query.channel.trim().toUpperCase()
          : undefined;

    const filterQuery: Record<string, unknown> = {
      ...(dateFrom ? { dateFrom } : {}),
      ...(dateTo ? { dateTo } : {}),
      ...(rawRange === '7d' || rawRange === '30d' || rawRange === '90d'
        ? { range }
        : {}),
      ...(typeof query.skuId === 'string' && query.skuId.trim()
        ? { skuId: query.skuId.trim() }
        : {}),
      ...(typeof query.categoryId === 'string' && query.categoryId.trim()
        ? { categoryId: query.categoryId.trim() }
        : {}),
      ...(typeof query.seasonalCollectionId === 'string' &&
      query.seasonalCollectionId.trim()
        ? { seasonalCollectionId: query.seasonalCollectionId.trim() }
        : {}),
      ...(typeof query.supplierId === 'string' && query.supplierId.trim()
        ? { supplierId: query.supplierId.trim() }
        : {}),
      ...(resolvedOrderChannel
        ? { channel: resolvedOrderChannel, orderChannel: resolvedOrderChannel }
        : {}),
    };
    const qs = buildCanonicalQueryString(filterQuery);

    const canReadCosts =
      canReadCostPrice(user.roles) && canRolesReadCostFields(user.roles);

    const internalHeaders = {
      ...this.buildActorHeaders(user),
      'x-internal-secret': this.config.internalServiceSecret,
    };

    const hasPnlMetrics = (obj: Record<string, unknown> | null): boolean =>
      Boolean(
        obj &&
          (obj.gmvVnd !== undefined ||
            obj.gmv_vnd !== undefined ||
            obj.netRevenueVnd !== undefined ||
            obj.net_revenue_vnd !== undefined ||
            obj.totalValidOrders !== undefined ||
            obj.validOrderCount !== undefined),
      );

    const hasPaymentBiMetrics = (obj: Record<string, unknown> | null): boolean =>
      Boolean(
        obj &&
          (obj.gatewayFeeVnd !== undefined ||
            obj.gateway_fee_vnd !== undefined ||
            obj.netSettledVnd !== undefined ||
            obj.net_settled_vnd !== undefined ||
            obj.einvoiceNetTotalVnd !== undefined ||
            obj.einvoice_net_total_vnd !== undefined ||
            obj.affiliateCommissionVnd !== undefined ||
            obj.affiliate_commission_vnd !== undefined),
      );

    // Stage 9B Canonical SQL BI Engine (ZERO limit=200/1000 truncation)
    const [orderBiRes, paymentBiRes] = await Promise.all([
      this.proxy.request({
        method: 'GET',
        url: `${this.config.orderRmaServiceUrl}/v1/internal/bi/pnl-waterfall${qs ? `?${qs}` : ''}`,
        correlationId,
        timeoutMs: 10_000,
        extraHeaders: internalHeaders,
      }),
      this.proxy.request({
        method: 'GET',
        url: `${this.config.paymentPromoServiceUrl}/v1/internal/bi/payment-einvoice-summary${qs ? `?${qs}` : ''}`,
        correlationId,
        timeoutMs: 10_000,
        extraHeaders: internalHeaders,
      }),
    ]);

    let orderData = orderBiRes.ok ? extractDataObject(orderBiRes.body) : null;
    let paymentData = paymentBiRes.ok ? extractDataObject(paymentBiRes.body) : null;
    let orderPnlOk = hasPnlMetrics(orderData);
    let paymentPnlOk = hasPaymentBiMetrics(paymentData);
    let usedPaymentWaterfallFallback = false;

    if (!orderPnlOk) {
      orderData = null;
    }
    if (!paymentPnlOk) {
      paymentData = null;
    }

    // Graceful fallback to Stage 5-8 SQL pnl-source endpoints if canonical BI endpoint is unavailable
    if (!orderData || !paymentData) {
      const [legacyOrderRes, legacyPayRes] = await Promise.all([
        !orderData
          ? this.proxy.request({
              method: 'GET',
              url: `${this.config.orderRmaServiceUrl}/v1/orders/reports/pnl-source${qs ? `?${qs}` : ''}`,
              correlationId,
              timeoutMs: 8000,
              extraHeaders: internalHeaders,
            })
          : Promise.resolve(null),
        !paymentData
          ? this.proxy.request({
              method: 'GET',
              url: `${this.config.paymentPromoServiceUrl}/v1/payments/reports/pnl-source${qs ? `?${qs}` : ''}`,
              correlationId,
              timeoutMs: 8000,
              extraHeaders: internalHeaders,
            })
          : Promise.resolve(null),
      ]);

      if (legacyOrderRes?.ok) {
        const candidate = extractDataObject(legacyOrderRes.body);
        if (hasPnlMetrics(candidate)) {
          orderData = candidate;
          orderPnlOk = true;
        }
      }
      if (legacyPayRes?.ok) {
        const candidate = extractDataObject(legacyPayRes.body);
        if (hasPaymentBiMetrics(candidate)) {
          paymentData = candidate;
          paymentPnlOk = true;
        }
      }
    }

    if (!orderData && !paymentData) {
      const waterfallRes = await this.proxy.request({
        method: 'GET',
        url: `${this.config.paymentPromoServiceUrl}/v1/payments/reports/pnl-waterfall${qs ? `?${qs}` : ''}`,
        correlationId,
        timeoutMs: 8000,
        extraHeaders: internalHeaders,
      });
      if (waterfallRes.ok) {
        const merged = extractDataObject(waterfallRes.body);
        orderData = merged;
        paymentData = merged;
        usedPaymentWaterfallFallback = true;
      }
    }

    const gmvVnd = Math.max(
      0,
      Math.round(
        toFiniteNumber(orderData?.gmvVnd, toFiniteNumber(paymentData?.gmvVnd, 0)),
      ),
    );
    const stage9bCombinedDiscountVnd =
      toFiniteNumber(orderData?.voucherDiscountVnd, 0) +
      toFiniteNumber(orderData?.comboDiscountVnd, 0) +
      toFiniteNumber(orderData?.loyaltyDiscountVnd, 0);
    const voucherComboDiscountVnd = Math.max(
      0,
      Math.round(
        toFiniteNumber(
          orderData?.voucherComboDiscountVnd,
          stage9bCombinedDiscountVnd > 0
            ? stage9bCombinedDiscountVnd
            : toFiniteNumber(paymentData?.voucherComboDiscountVnd, 0),
        ),
      ),
    );
    const rmaRefundVnd = Math.max(
      0,
      Math.round(
        toFiniteNumber(
          orderData?.rmaRefundVnd,
          toFiniteNumber(
            paymentData?.rmaRefundVnd ?? paymentData?.refundTotalVnd,
            0,
          ),
        ),
      ),
    );
    const netRevenueVnd =
      orderData?.netRevenueVnd !== undefined
        ? Math.round(toFiniteNumber(orderData.netRevenueVnd, 0))
        : Math.max(0, gmvVnd - voucherComboDiscountVnd - rmaRefundVnd);

    const realizedCogsVnd = Math.max(
      0,
      Math.round(
        toFiniteNumber(
          orderData?.realizedCogsVnd ?? orderData?.cogsTotalVnd,
          toFiniteNumber(paymentData?.realizedCogsVnd, 0),
        ),
      ),
    );
    const rmaRestockCogsReversalVnd = Math.max(
      0,
      Math.round(
        toFiniteNumber(
          orderData?.rmaRestockCogsReversalVnd,
          toFiniteNumber(paymentData?.rmaRestockCogsReversalVnd, 0),
        ),
      ),
    );
    const grossProfitVnd = netRevenueVnd - realizedCogsVnd;
    const grossMarginPct =
      netRevenueVnd > 0
        ? Number(((grossProfitVnd / netRevenueVnd) * 100).toFixed(2))
        : 0;

    const shippingSubsidyVnd = Math.max(
      0,
      Math.round(
        toFiniteNumber(
          orderData?.shippingSubsidyVnd,
          toFiniteNumber(paymentData?.shippingSubsidyVnd, 0),
        ),
      ),
    );
    const gatewayFeeVnd = Math.max(
      0,
      Math.round(
        toFiniteNumber(
          paymentData?.gatewayFeeVnd,
          toFiniteNumber(orderData?.gatewayFeeVnd, 0),
        ),
      ),
    );
    const netSettledVnd =
      paymentData?.netSettledVnd !== undefined
        ? Math.round(toFiniteNumber(paymentData.netSettledVnd, 0))
        : Math.max(0, netRevenueVnd - gatewayFeeVnd);
    const packagingCostVnd = Math.max(
      0,
      Math.round(
        toFiniteNumber(
          orderData?.packagingCostTotalVnd ?? orderData?.packagingCostVnd,
          toFiniteNumber(paymentData?.packagingCostVnd, 0),
        ),
      ),
    );
    const rmaShrinkageLossVnd = Math.max(
      0,
      Math.round(
        toFiniteNumber(
          orderData?.rmaShrinkageLossVnd,
          toFiniteNumber(paymentData?.rmaShrinkageLossVnd, 0),
        ),
      ),
    );
    const affiliateCommissionVnd = Math.max(
      0,
      Math.round(
        toFiniteNumber(
          paymentData?.affiliateCommissionVnd ??
            paymentData?.affiliateMarketingCostVnd,
          toFiniteNumber(
            orderData?.affiliateMarketingCostVnd ??
              orderData?.affiliateCommissionVnd,
            0,
          ),
        ),
      ),
    );
    const contributionMarginVnd =
      grossProfitVnd -
      shippingSubsidyVnd -
      gatewayFeeVnd -
      packagingCostVnd -
      rmaShrinkageLossVnd -
      affiliateCommissionVnd;
    const contributionMarginPct =
      netRevenueVnd > 0
        ? Number(((contributionMarginVnd / netRevenueVnd) * 100).toFixed(2))
        : 0;

    const validOrderCount = Math.max(
      0,
      Math.round(
        toFiniteNumber(
          orderData?.totalValidOrders ?? orderData?.validOrderCount,
          toFiniteNumber(paymentData?.validOrderCount, 0),
        ),
      ),
    );
    const totalOrderCount = Math.max(
      validOrderCount,
      Math.round(
        toFiniteNumber(
          orderData?.totalOrderCount,
          validOrderCount +
            toFiniteNumber(orderData?.excludedNonRevenueOrders, 0),
        ),
      ),
    );
    const completedOrderCount = Math.max(
      0,
      Math.round(
        toFiniteNumber(
          orderData?.completedOrderCount,
          toFiniteNumber(paymentData?.completedOrderCount, 0),
        ),
      ),
    );
    const cancelledOrderCount = Math.max(
      0,
      Math.round(
        toFiniteNumber(
          orderData?.cancelledOrderCount ?? orderData?.excludedNonRevenueOrders,
          toFiniteNumber(paymentData?.cancelledOrderCount, 0),
        ),
      ),
    );
    const rmaCount = Math.max(
      0,
      Math.round(
        toFiniteNumber(
          orderData?.rmaCount,
          toFiniteNumber(paymentData?.rmaCount, 0),
        ),
      ),
    );

    // Index payment daily gateway fees & affiliate commissions by YYYY-MM-DD
    const paymentDailyByDate = new Map<
      string,
      { gatewayFeeVnd: number; affiliateCommissionVnd: number }
    >();
    const rawPaymentDaily = Array.isArray(paymentData?.dailySeries)
      ? paymentData.dailySeries
      : Array.isArray(paymentData?.dailyBreakdown)
        ? paymentData.dailyBreakdown
        : [];
    for (const rawPt of rawPaymentDaily) {
      const pt = asRecord(rawPt);
      if (!pt) continue;
      const ymd = toYmd(pt.date ?? pt.reportDate ?? pt.report_date);
      if (!ymd) continue;
      paymentDailyByDate.set(ymd, {
        gatewayFeeVnd: Math.max(0, Math.round(toFiniteNumber(pt.gatewayFeeVnd, 0))),
        affiliateCommissionVnd: Math.max(
          0,
          Math.round(
            toFiniteNumber(
              pt.affiliateCommissionVnd ?? pt.affiliateMarketingCostVnd,
              0,
            ),
          ),
        ),
      });
    }

    const rawOrderDaily = Array.isArray(orderData?.dailySeries)
      ? orderData.dailySeries
      : [];
    const dailyByDate = new Map<string, PnlWaterfallDailyPointDto>();

    for (const rawPt of rawOrderDaily) {
      const pt = asRecord(rawPt);
      if (!pt) continue;
      const ymd = toYmd(pt.date ?? pt.reportDate ?? pt.report_date);
      if (!ymd) continue;
      const dGmv = Math.max(0, Math.round(toFiniteNumber(pt.gmvVnd, 0)));
      const dCombinedDisc =
        toFiniteNumber(pt.voucherDiscountVnd, 0) +
        toFiniteNumber(pt.comboDiscountVnd, 0) +
        toFiniteNumber(pt.loyaltyDiscountVnd, 0);
      const dDiscount = Math.max(
        0,
        Math.round(
          toFiniteNumber(
            pt.voucherComboDiscountVnd,
            dCombinedDisc > 0 ? dCombinedDisc : 0,
          ),
        ),
      );
      const dRmaRefund = Math.max(0, Math.round(toFiniteNumber(pt.rmaRefundVnd, 0)));
      const dNetRev =
        pt.netRevenueVnd !== undefined
          ? Math.round(toFiniteNumber(pt.netRevenueVnd, 0))
          : Math.max(0, dGmv - dDiscount - dRmaRefund);
      const dOrders = Math.max(
        0,
        Math.round(toFiniteNumber(pt.validOrderCount ?? pt.orderCount, 0)),
      );

      const point: PnlWaterfallDailyPointDto = {
        date: ymd,
        validOrderCount: dOrders,
        gmvVnd: dGmv,
        voucherComboDiscountVnd: dDiscount,
        rmaRefundVnd: dRmaRefund,
        netRevenueVnd: dNetRev,
      };

      if (canReadCosts) {
        const dCogs = Math.max(
          0,
          Math.round(toFiniteNumber(pt.realizedCogsVnd ?? pt.cogsTotalVnd, 0)),
        );
        const dReversal = Math.max(
          0,
          Math.round(toFiniteNumber(pt.rmaRestockCogsReversalVnd, 0)),
        );
        const dGrossProfit = dNetRev - dCogs;
        const dGrossMarginPct =
          dNetRev > 0
            ? Number(((dGrossProfit / dNetRev) * 100).toFixed(2))
            : 0;
        const dShipSub = Math.max(
          0,
          Math.round(toFiniteNumber(pt.shippingSubsidyVnd, 0)),
        );
        const paymentDay = paymentDailyByDate.get(ymd);
        const dGwFee =
          paymentDay?.gatewayFeeVnd ??
          Math.max(0, Math.round(toFiniteNumber(pt.gatewayFeeVnd, 0)));
        const dAffComm =
          paymentDay?.affiliateCommissionVnd ??
          Math.max(
            0,
            Math.round(
              toFiniteNumber(
                pt.affiliateCommissionVnd ?? pt.affiliateMarketingCostVnd,
                0,
              ),
            ),
          );
        const dPkg = Math.max(
          0,
          Math.round(
            toFiniteNumber(pt.packagingCostTotalVnd ?? pt.packagingCostVnd, 0),
          ),
        );
        const dShrink = Math.max(
          0,
          Math.round(toFiniteNumber(pt.rmaShrinkageLossVnd, 0)),
        );
        const dCm = dGrossProfit - dShipSub - dGwFee - dPkg - dShrink - dAffComm;
        const dCmPct =
          dNetRev > 0 ? Number(((dCm / dNetRev) * 100).toFixed(2)) : 0;

        point.realizedCogsVnd = dCogs;
        point.rmaRestockCogsReversalVnd = dReversal;
        point.grossProfitVnd = dGrossProfit;
        point.grossMarginPct = dGrossMarginPct;
        point.shippingSubsidyVnd = dShipSub;
        point.gatewayFeeVnd = dGwFee;
        point.packagingCostVnd = dPkg;
        point.rmaShrinkageLossVnd = dShrink;
        point.affiliateCommissionVnd = dAffComm;
        point.contributionMarginVnd = dCm;
        point.contributionMarginPct = dCmPct;
      }

      dailyByDate.set(ymd, point);
    }

    // Include any payment-only dates if order series did not have them
    for (const [ymd, payDay] of paymentDailyByDate.entries()) {
      if (dailyByDate.has(ymd)) continue;
      const point: PnlWaterfallDailyPointDto = {
        date: ymd,
        validOrderCount: 0,
        gmvVnd: 0,
        voucherComboDiscountVnd: 0,
        rmaRefundVnd: 0,
        netRevenueVnd: 0,
      };
      if (canReadCosts) {
        point.realizedCogsVnd = 0;
        point.rmaRestockCogsReversalVnd = 0;
        point.grossProfitVnd = 0;
        point.grossMarginPct = 0;
        point.shippingSubsidyVnd = 0;
        point.gatewayFeeVnd = payDay.gatewayFeeVnd;
        point.packagingCostVnd = 0;
        point.rmaShrinkageLossVnd = 0;
        point.affiliateCommissionVnd = payDay.affiliateCommissionVnd;
        point.contributionMarginVnd =
          -(payDay.gatewayFeeVnd + payDay.affiliateCommissionVnd);
        point.contributionMarginPct = 0;
      }
      dailyByDate.set(ymd, point);
    }

    const dailySeries = Array.from(dailyByDate.values()).sort((a, b) =>
      a.date.localeCompare(b.date),
    );

    const rawTopSkus = Array.isArray(orderData?.topSkus)
      ? orderData.topSkus
      : Array.isArray(paymentData?.topSkus)
        ? paymentData.topSkus
        : [];
    const topSkus: PnlWaterfallTopSkuDto[] = [];

    for (const rawSku of rawTopSkus) {
      const s = asRecord(rawSku);
      if (!s) continue;
      const skuId =
        typeof s.skuId === 'string' && s.skuId.trim()
          ? s.skuId.trim()
          : typeof s.skuCode === 'string' && s.skuCode.trim()
            ? s.skuCode.trim()
            : 'UNKNOWN-SKU';
      const skuCode =
        typeof s.skuCode === 'string' && s.skuCode.trim()
          ? s.skuCode.trim()
          : skuId;
      const productId =
        typeof s.productId === 'string' && s.productId.trim()
          ? s.productId.trim()
          : skuId;
      const productName =
        typeof s.productName === 'string' && s.productName.trim()
          ? s.productName.trim()
          : skuCode;
      const unitsSold = Math.max(0, Math.round(toFiniteNumber(s.unitsSold, 0)));
      const sGmv = Math.max(0, Math.round(toFiniteNumber(s.gmvVnd, 0)));
      const sDiscount = Math.max(
        0,
        Math.round(toFiniteNumber(s.voucherComboDiscountVnd, 0)),
      );
      const sRmaRefund = Math.max(0, Math.round(toFiniteNumber(s.rmaRefundVnd, 0)));
      const sNetRev = Math.round(
        toFiniteNumber(s.netRevenueVnd, Math.max(0, sGmv - sDiscount - sRmaRefund)),
      );

      const entry: PnlWaterfallTopSkuDto = {
        skuId,
        skuCode,
        productId,
        productName,
        categoryId: typeof s.categoryId === 'string' ? s.categoryId : null,
        unitsSold,
        gmvVnd: sGmv,
        voucherComboDiscountVnd: sDiscount,
        rmaRefundVnd: sRmaRefund,
        netRevenueVnd: sNetRev,
      };

      if (canReadCosts) {
        const sCogs = Math.max(0, Math.round(toFiniteNumber(s.realizedCogsVnd, 0)));
        const sReversal = Math.max(
          0,
          Math.round(toFiniteNumber(s.rmaRestockCogsReversalVnd, 0)),
        );
        const sGrossProfit =
          s.grossProfitVnd !== undefined
            ? Math.round(toFiniteNumber(s.grossProfitVnd, sNetRev - sCogs))
            : sNetRev - sCogs;
        const sGrossMarginPct =
          sNetRev > 0
            ? Number(((sGrossProfit / sNetRev) * 100).toFixed(2))
            : 0;
        entry.realizedCogsVnd = sCogs;
        entry.rmaRestockCogsReversalVnd = sReversal;
        entry.grossProfitVnd = sGrossProfit;
        entry.grossMarginPct = sGrossMarginPct;
        if (s.contributionMarginVnd !== undefined) {
          entry.contributionMarginVnd = Math.round(
            toFiniteNumber(s.contributionMarginVnd, sGrossProfit),
          );
          entry.contributionMarginPct =
            sNetRev > 0
              ? Number(((entry.contributionMarginVnd / sNetRev) * 100).toFixed(2))
              : 0;
        }
      }

      topSkus.push(entry);
    }

    const pnl: PnlWaterfallResponse = {
      ...(dateFrom ? { dateFrom } : {}),
      ...(dateTo ? { dateTo } : {}),
      gmvVnd,
      voucherComboDiscountVnd,
      rmaRefundVnd,
      netRevenueVnd,
      validOrderCount,
      totalOrderCount,
      completedOrderCount,
      cancelledOrderCount,
      rmaCount,
      topSkus,
      dailySeries,
      generatedAt: now.toISOString(),
    };

    if (canReadCosts) {
      pnl.realizedCogsVnd = realizedCogsVnd;
      pnl.rmaRestockCogsReversalVnd = rmaRestockCogsReversalVnd;
      pnl.grossProfitVnd = grossProfitVnd;
      pnl.grossMarginPct = grossMarginPct;
      pnl.shippingSubsidyVnd = shippingSubsidyVnd;
      pnl.gatewayFeeVnd = gatewayFeeVnd;
      pnl.packagingCostVnd = packagingCostVnd;
      pnl.rmaShrinkageLossVnd = rmaShrinkageLossVnd;
      pnl.affiliateCommissionVnd = affiliateCommissionVnd;
      pnl.contributionMarginVnd = contributionMarginVnd;
      pnl.contributionMarginPct = contributionMarginPct;
      pnl.netSettledVnd = netSettledVnd;
    }

    const highRmaSkusFromSql = Array.isArray(orderData?.highRmaSkus)
      ? orderData.highRmaSkus.filter((x): x is Record<string, unknown> => Boolean(asRecord(x)))
      : [];

    return {
      canReadCosts,
      dateFrom,
      dateTo,
      range,
      rangeDays,
      pnl,
      highRmaSkusFromSql,
      sources: {
        orderPnlOk,
        paymentPnlOk,
        usedPaymentWaterfallFallback,
      },
    };
  }

  @Get('reports/pnl-waterfall')
  @RequireAnyPermission(
    Permission.ORDER_READ,
    Permission.CATALOG_PRODUCT_READ,
    Permission.INVENTORY_STOCK_READ,
    Permission.ADMIN_AUDIT_READ,
  )
  async getPnlWaterfallReport(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const merged = await this.fetchMergedSqlPnlWaterfall(query, user, correlationId);
    const envelope = createApiResponse(merged.pnl, {
      correlationId,
      service: this.config.serviceName,
    });
    res.status(200).json(redactBffLayer5Fields(envelope, user.roles));
  }

  @Get('analytics/bi')
  @RequireAnyPermission(
    Permission.ORDER_READ,
    Permission.CATALOG_PRODUCT_READ,
    Permission.INVENTORY_STOCK_READ,
    Permission.ADMIN_AUDIT_READ,
  )
  async getBiAnalytics(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const rangeParam =
      typeof query.range === 'string' && query.range.trim().length > 0
        ? query.range.trim().toLowerCase()
        : '30d';

    const merged = await this.fetchMergedSqlPnlWaterfall(
      { ...query, range: rangeParam },
      user,
      correlationId,
    );

    const { canReadCosts, pnl, range, rangeDays } = merged;
    const now = new Date();
    const fromIso =
      merged.dateFrom ?? new Date(now.getTime() - rangeDays * 86_400_000).toISOString();
    const toIso = merged.dateTo ?? now.toISOString();

    // High-RMA SKUs: prefer SQL output from order-rma pnl-source, fallback to lightweight RMA query
    let highRmaSkus: Array<Record<string, unknown>> = merged.highRmaSkusFromSql;
    let rmaOk = merged.sources.orderPnlOk;
    if (highRmaSkus.length === 0) {
      const internalHeaders = {
        ...this.buildActorHeaders(user),
        'x-internal-secret': this.config.internalServiceSecret,
      };
      const rmaRes = await this.proxy.request({
        method: 'GET',
        url: `${this.config.orderRmaServiceUrl}/v1/admin/rma`,
        correlationId,
        timeoutMs: 4500,
        extraHeaders: internalHeaders,
      });
      rmaOk = rmaRes.ok;
      const rmasAll = rmaRes.ok ? extractDataList(rmaRes.body) : [];
      const cutoffMs = Date.parse(fromIso);
      const soldBySku = new Map<string, number>();
      for (const s of pnl.topSkus) {
        soldBySku.set(s.skuCode.toUpperCase(), s.unitsSold);
      }

      interface RmaSkuAgg {
        skuId: string | null;
        skuCode: string;
        productId: string | null;
        productName: string;
        rmaCount: number;
        reasons: Record<string, number>;
      }
      const rmaSkuMap = new Map<string, RmaSkuAgg>();
      for (const rma of rmasAll) {
        const createdMs =
          typeof rma.createdAt === 'string' ? Date.parse(rma.createdAt) : Number.NaN;
        if (Number.isFinite(cutoffMs) && Number.isFinite(createdMs) && createdMs < cutoffMs) {
          continue;
        }
        const skuId =
          typeof rma.originalSkuId === 'string'
            ? rma.originalSkuId
            : typeof rma.skuId === 'string'
              ? rma.skuId
              : null;
        const skuCode =
          (typeof rma.originalSkuCode === 'string' && rma.originalSkuCode.trim()) ||
          (typeof rma.skuCode === 'string' && rma.skuCode.trim()) ||
          skuId ||
          'UNKNOWN-SKU';
        const productId = typeof rma.productId === 'string' ? rma.productId : null;
        const productName =
          (typeof rma.productName === 'string' && rma.productName.trim()) || skuCode;
        const reason =
          (typeof rma.reasonCode === 'string' && rma.reasonCode.trim()) || 'OTHER';

        const key = skuCode.toUpperCase();
        const existing = rmaSkuMap.get(key);
        if (existing) {
          existing.rmaCount += 1;
          existing.reasons[reason] = (existing.reasons[reason] ?? 0) + 1;
        } else {
          rmaSkuMap.set(key, {
            skuId,
            skuCode,
            productId,
            productName,
            rmaCount: 1,
            reasons: { [reason]: 1 },
          });
        }
      }

      highRmaSkus = Array.from(rmaSkuMap.values())
        .map((entry) => {
          const sold = soldBySku.get(entry.skuCode.toUpperCase()) ?? 0;
          const denom = Math.max(sold, entry.rmaCount);
          const ratePct =
            denom > 0 ? Number(((entry.rmaCount / denom) * 100).toFixed(2)) : 0;
          const dominantReasonCode =
            Object.entries(entry.reasons).sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'OTHER';
          return {
            skuId: entry.skuId ?? entry.skuCode,
            skuCode: entry.skuCode,
            productId: entry.productId ?? entry.skuCode,
            productName: entry.productName,
            rmaCount: entry.rmaCount,
            unitsSold: sold,
            rmaRatePct: ratePct,
            dominantReasonCode,
            topReason: dominantReasonCode,
            reasons: entry.reasons,
          };
        })
        .sort((a, b) => b.rmaCount - a.rmaCount || b.rmaRatePct - a.rmaRatePct)
        .slice(0, 10);
    }

    const rmaCount = pnl.rmaCount ?? 0;
    const validOrderCount = pnl.validOrderCount;
    const averageOrderValueVnd =
      validOrderCount > 0 ? Math.round(pnl.netRevenueVnd / validOrderCount) : 0;
    const rmaRatePct =
      validOrderCount > 0
        ? Number(((rmaCount / validOrderCount) * 100).toFixed(2))
        : 0;
    const totalUnitsSold = pnl.topSkus.reduce((s, item) => s + item.unitsSold, 0);

    const series = pnl.dailySeries.map((pt) => {
      const point: Record<string, unknown> = {
        date: pt.date,
        label: formatDayLabel(pt.date),
        orders: pt.validOrderCount,
        orderCount: pt.validOrderCount,
        rmaCount: 0,
        gmvVnd: pt.gmvVnd,
        netRevenueVnd: Math.max(0, pt.netRevenueVnd),
        refundedVnd: pt.rmaRefundVnd,
      };
      if (canReadCosts) {
        point.cogsVnd = pt.realizedCogsVnd ?? 0;
        point.grossMarginVnd = pt.grossProfitVnd ?? 0;
        point.grossMarginPct = pt.grossMarginPct ?? 0;
        point.contributionMarginVnd = pt.contributionMarginVnd ?? 0;
        point.contributionMarginPct = pt.contributionMarginPct ?? 0;
      }
      return point;
    });

    const topSkus = pnl.topSkus.map((sku) => {
      const entry: Record<string, unknown> = {
        skuId: sku.skuId,
        skuCode: sku.skuCode,
        productId: sku.productId,
        productName: sku.productName,
        unitsSold: sku.unitsSold,
        quantitySold: sku.unitsSold,
        gmvVnd: sku.gmvVnd ?? sku.netRevenueVnd,
        netRevenueVnd: Math.max(0, sku.netRevenueVnd),
        revenueVnd: Math.max(0, sku.netRevenueVnd),
      };
      if (canReadCosts) {
        entry.cogsVnd = sku.realizedCogsVnd ?? 0;
        entry.grossMarginVnd = sku.grossProfitVnd ?? 0;
        entry.grossMarginPct = sku.grossMarginPct ?? 0;
      }
      return entry;
    });

    const summary: Record<string, unknown> = {
      gmvVnd: pnl.gmvVnd,
      grossRevenueVnd: pnl.gmvVnd,
      voucherComboDiscountVnd: pnl.voucherComboDiscountVnd,
      netRevenueVnd: Math.max(0, pnl.netRevenueVnd),
      refundedVnd: pnl.rmaRefundVnd,
      orderCount: validOrderCount,
      validOrderCount,
      totalOrderCount: pnl.totalOrderCount ?? validOrderCount,
      completedOrderCount: pnl.completedOrderCount ?? 0,
      cancelledOrderCount: pnl.cancelledOrderCount ?? 0,
      rmaCount,
      rmaRatePct,
      averageOrderValueVnd,
      totalUnitsSold,
    };

    const biPayload: Record<string, unknown> = {
      range,
      rangeDays,
      from: fromIso,
      to: toIso,
      generatedAt: pnl.generatedAt ?? now.toISOString(),
      costDataRedacted: !canReadCosts,
      ...(!canReadCosts
        ? {
            redactionNotice:
              'Dữ liệu Giá vốn & Biên lợi nhuận được bảo vệ bởi Layer 5 Redaction.',
          }
        : {}),
      gmvVnd: pnl.gmvVnd,
      grossRevenueVnd: pnl.gmvVnd,
      voucherComboDiscountVnd: pnl.voucherComboDiscountVnd,
      netRevenueVnd: Math.max(0, pnl.netRevenueVnd),
      refundedVnd: pnl.rmaRefundVnd,
      orderCount: validOrderCount,
      validOrderCount,
      totalOrderCount: pnl.totalOrderCount ?? validOrderCount,
      completedOrderCount: pnl.completedOrderCount ?? 0,
      cancelledOrderCount: pnl.cancelledOrderCount ?? 0,
      rmaCount,
      rmaRatePct,
      averageOrderValueVnd,
      totalUnitsSold,
      summary,
      series,
      topSkus,
      highRmaSkus,
      pnlWaterfall: pnl,
      dataSources: {
        ordersOk: merged.sources.orderPnlOk,
        rmaOk,
        paymentsOk: merged.sources.paymentPnlOk,
        sqlUnified: true,
      },
    };

    if (canReadCosts) {
      summary.cogsVnd = pnl.realizedCogsVnd ?? 0;
      summary.totalCogsVnd = pnl.realizedCogsVnd ?? 0;
      summary.grossMarginVnd = pnl.grossProfitVnd ?? 0;
      summary.grossMarginPct = pnl.grossMarginPct ?? 0;
      summary.affiliateCommissionVnd = pnl.affiliateCommissionVnd ?? 0;
      summary.contributionMarginVnd = pnl.contributionMarginVnd ?? 0;
      summary.contributionMarginPct = pnl.contributionMarginPct ?? 0;

      biPayload.cogsVnd = pnl.realizedCogsVnd ?? 0;
      biPayload.totalCogsVnd = pnl.realizedCogsVnd ?? 0;
      biPayload.grossMarginVnd = pnl.grossProfitVnd ?? 0;
      biPayload.grossMarginPct = pnl.grossMarginPct ?? 0;
      biPayload.affiliateCommissionVnd = pnl.affiliateCommissionVnd ?? 0;
      biPayload.contributionMarginVnd = pnl.contributionMarginVnd ?? 0;
      biPayload.contributionMarginPct = pnl.contributionMarginPct ?? 0;
    }

    const envelope = createApiResponse(biPayload, {
      correlationId,
      service: this.config.serviceName,
    });

    // Double defense-in-depth: apply Stage 5 Layer 5 recursive redaction over final response
    res.status(200).json(redactBffLayer5Fields(envelope, user.roles));
  }
}
