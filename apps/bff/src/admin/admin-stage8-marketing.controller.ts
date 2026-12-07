import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  Optional,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  AdminAdjustLoyaltyPointsSchema,
  canApprovePromotionHitl,
  createApiErrorResponse,
  ErrorCode,
  MarketingAuditAction,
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

@Controller(['api/v1/admin', 'bff/v1/admin'])
@UseGuards(JwtAuthGuard, AdminPortalGuard)
export class AdminStage8MarketingController {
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

  private sanitizeRoasPayload(payload: unknown, roles: readonly Role[]): unknown {
    const cleaned = sanitizeMarginGuardResponse(payload, roles);
    if (roles.includes(Role.SUPER_ADMIN)) {
      return cleaned;
    }
    const root = asRecord(cleaned);
    if (!root) return cleaned;
    const dataRec = asRecord(root.data);
    if (dataRec) {
      return {
        ...root,
        data: {
          ...dataRec,
          costRedacted: true,
        },
      };
    }
    return {
      ...root,
      costRedacted: true,
    };
  }

  /**
   * Defense-in-depth RBAC + 2FA enforcement for Affiliate Payout Settlement.
   * Strictly permits ONLY `SUPER_ADMIN` with `mfaVerified === true`.
   * Rejects `CATALOG_AI_OPERATOR`, `ORDER_STAFF`, `WAREHOUSE_MANAGER`, or unverified-2FA sessions with `403 Forbidden`.
   */
  private assertSuperAdminWithMfa(
    user: JwtAccessPayload,
    correlationId: string,
    actionLabel: string,
  ): void {
    if (!user.roles.includes(Role.SUPER_ADMIN)) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.FORBIDDEN,
          `Chỉ SUPER_ADMIN mới có quyền thực hiện thao tác ${actionLabel}.`,
          { roles: user.roles, requiredRole: Role.SUPER_ADMIN },
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.FORBIDDEN,
      );
    }

    if (user.mfaVerified !== true) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.MFA_REQUIRED,
          `Thao tác ${actionLabel} yêu cầu xác thực 2 lớp (2FA) trước khi thực thi.`,
          { roles: user.roles },
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.FORBIDDEN,
      );
    }
  }

  private assertMfaForSuperAdmin(
    user: JwtAccessPayload,
    correlationId: string,
    actionLabel: string,
  ): void {
    if (user.roles.includes(Role.SUPER_ADMIN) && user.mfaVerified !== true) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.MFA_REQUIRED,
          `Thao tác ${actionLabel} yêu cầu xác thực 2 lớp (2FA) đối với tài khoản SUPER_ADMIN.`,
          { roles: user.roles },
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.FORBIDDEN,
      );
    }
  }

  // ============================================================================
  // 1. Campaigns, Flash Sales, Promo Banners & Single-Use Voucher Code Pools
  //    (payment-promo:4007 — Permission.MARKETING_CAMPAIGN_MANAGE + Layer-5 Redaction)
  // ============================================================================

  @Get('campaigns')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async listCampaigns(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/campaigns${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  private stripBudgetFieldsIfUnauthorized(
    bodyObj: Record<string, unknown>,
    user: JwtAccessPayload,
  ): Record<string, unknown> {
    if (user.roles.includes(Role.SUPER_ADMIN)) {
      return bodyObj;
    }
    const sanitized = { ...bodyObj };
    for (const key of Object.keys(sanitized)) {
      const lower = key.toLowerCase();
      if (
        lower === 'budgetvnd' ||
        lower === 'budget_vnd' ||
        lower === 'budgetcapvnd' ||
        lower === 'budget_cap_vnd' ||
        lower === 'budgetspentvnd' ||
        lower === 'budget_spent_vnd' ||
        lower === 'marketingbudget' ||
        lower === 'marketing_budget' ||
        lower === 'marketingbudgetvnd' ||
        lower === 'marketing_budget_vnd' ||
        lower === 'campaignbudgetvnd' ||
        lower === 'campaign_budget_vnd'
      ) {
        delete sanitized[key];
      }
    }
    return sanitized;
  }

  @Post('campaigns')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async createCampaign(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = this.stripBudgetFieldsIfUnauthorized(asRecord(body) ?? {}, user);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/v1/campaigns`,
      req,
      body: {
        ...bodyObj,
        createdBy: user.sub,
        actorId: user.sub,
        actorEmail: user.email,
      },
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      const resourceId =
        typeof afterObj?.id === 'string'
          ? afterObj.id
          : typeof afterObj?.slug === 'string'
            ? afterObj.slug
            : null;
      const slug = typeof afterObj?.slug === 'string' ? afterObj.slug : null;
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateAndRevalidate(
          ['storefront', 'campaigns', 'bootstrap'],
          ['/', '/khuyen-mai', ...(slug ? [`/khuyen-mai/${slug}`] : [])],
          correlationId,
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_CAMPAIGN_CREATED',
          resourceType: 'marketing_campaign',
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

  @Patch('campaigns/:id')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async updateCampaign(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = this.stripBudgetFieldsIfUnauthorized(asRecord(body) ?? {}, user);
    const upstream = await this.proxy.request({
      method: 'PATCH',
      url: `${this.config.paymentPromoServiceUrl}/v1/campaigns/${encodeURIComponent(id)}`,
      req,
      body: {
        ...bodyObj,
        actorId: user.sub,
        actorEmail: user.email,
      },
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      const slug = typeof afterObj?.slug === 'string' ? afterObj.slug : null;
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateAndRevalidate(
          ['storefront', 'campaigns', 'bootstrap'],
          ['/', '/khuyen-mai', ...(slug ? [`/khuyen-mai/${slug}`] : [])],
          correlationId,
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_CAMPAIGN_UPDATED',
          resourceType: 'marketing_campaign',
          resourceId: id,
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

  // ============================================================================
  // 1B. Master Campaign Workspace, Sync Status, Kill-Switch, Extend & True Net ROAS
  // ============================================================================

  @Get('campaigns/:id/workspace')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async getCampaignWorkspace(
    @Param('id') id: string,
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const isSuperAdmin = user.roles.includes(Role.SUPER_ADMIN);
    const qs = buildCanonicalQueryString({
      ...query,
      includeCostDetails: isSuperAdmin ? 'true' : 'false',
    });
    const actorHeaders = this.buildActorHeaders(user);

    const [upstream, notifyStatsRes] = await Promise.all([
      this.proxy.request({
        method: 'GET',
        url: `${this.config.paymentPromoServiceUrl}/internal/marketing/campaigns/${encodeURIComponent(id)}/workspace${qs ? `?${qs}` : ''}`,
        req,
        correlationId,
        extraHeaders: actorHeaders,
      }),
      this.proxy
        .request({
          method: 'GET',
          url: `${this.config.notifyReviewServiceUrl}/internal/marketing/campaign-stats/${encodeURIComponent(id)}`,
          correlationId,
          timeoutMs: 2500,
          extraHeaders: actorHeaders,
        })
        .catch(() => null),
    ]);

    res.setHeader('Cache-Control', 'no-store');
    if (upstream.ok && notifyStatsRes?.ok) {
      const root = asRecord(upstream.body);
      const dataObj = extractDataObject(upstream.body);
      const notifyStats = extractDataObject(notifyStatsRes.body);
      if (root && dataObj && notifyStats && dataObj.remarketingStats === undefined) {
        const enriched = {
          ...dataObj,
          remarketingStats: notifyStats,
        };
        const mergedBody = root.data !== undefined ? { ...root, data: enriched } : enriched;
        res
          .status(upstream.status)
          .json(sanitizeMarginGuardResponse(mergedBody, user.roles));
        return;
      }
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Post('campaigns/:id/sync-status')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async syncCampaignStatus(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/campaigns/${encodeURIComponent(id)}/sync-status`,
      req,
      body: {
        ...bodyObj,
        actorId: user.sub,
        actorEmail: user.email,
      },
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      const slug = typeof afterObj?.slug === 'string' ? afterObj.slug : null;
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateHomeStageAndRevalidate(
          slug ? [`/khuyen-mai/${slug}`] : [],
          correlationId,
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_CAMPAIGN_STATUS_SYNCED',
          resourceType: 'marketing_campaign',
          resourceId: id,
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

  @Post('campaigns/:id/kill-switch')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async triggerCampaignKillSwitch(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/campaigns/${encodeURIComponent(id)}/kill-switch`,
      req,
      body: {
        ...bodyObj,
        actorId: user.sub,
        actorEmail: user.email,
      },
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      const slug = typeof afterObj?.slug === 'string' ? afterObj.slug : null;
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateHomeStageAndRevalidate(
          slug ? [`/khuyen-mai/${slug}`, '/tap-chi'] : ['/tap-chi'],
          correlationId,
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: MarketingAuditAction.CAMPAIGN_KILL_SWITCH,
          resourceType: 'marketing_campaign',
          resourceId: id,
          beforeJsonb: null,
          afterJsonb: afterObj,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
          extraMetadata: {
            reason: typeof bodyObj.reason === 'string' ? bodyObj.reason : undefined,
          },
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

  @Post('campaigns/:id/extend')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async extendCampaign(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/campaigns/${encodeURIComponent(id)}/extend`,
      req,
      body: {
        ...bodyObj,
        actorId: user.sub,
        actorEmail: user.email,
      },
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      const slug = typeof afterObj?.slug === 'string' ? afterObj.slug : null;
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateHomeStageAndRevalidate(
          slug ? [`/khuyen-mai/${slug}`] : [],
          correlationId,
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_CAMPAIGN_EXTENDED',
          resourceType: 'marketing_campaign',
          resourceId: id,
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

  @Get('campaigns/:id/roas')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async getCampaignTrueNetRoas(
    @Param('id') id: string,
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const isSuperAdmin = user.roles.includes(Role.SUPER_ADMIN);
    const qs = buildCanonicalQueryString({
      ...query,
      includeCostDetails: isSuperAdmin ? 'true' : 'false',
    });
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/campaigns/${encodeURIComponent(id)}/roas${qs ? `?${qs}` : ''}`,
      req,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.sanitizeRoasPayload(payload, user.roles),
    );
  }

  // ============================================================================
  // 1C. Dynamic Hero Stage Slots (CRUD, Preview HMAC Token, Schedule & 0s Cache Flush)
  // ============================================================================

  @Get('hero-stage-slots/schedule')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async getHeroStageSchedule(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString({ ...query, view: 'schedule' });
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/hero-slots${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Post('hero-stage-slots/preview-token')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async createHeroStagePreviewToken(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/hero-slots/preview-token`,
      req,
      body: {
        ...bodyObj,
        actorId: user.sub,
        actorEmail: user.email,
      },
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Get('hero-stage-slots')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async listHeroStageSlots(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/hero-slots${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Get('hero-stage-slots/:id')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async getHeroStageSlotById(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/hero-slots/${encodeURIComponent(id)}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Post('hero-stage-slots')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async createHeroStageSlot(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};

    const brandLineCheck =
      await this.vitrine.validateAndNormalizeHeroSlotBrandLine(
        bodyObj,
        correlationId,
      );
    if (brandLineCheck.blocked) {
      res.setHeader('Cache-Control', 'no-store');
      res
        .status(brandLineCheck.status)
        .json(sanitizeMarginGuardResponse(brandLineCheck.body, user.roles));
      return;
    }

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/hero-slots`,
      req,
      body: {
        ...brandLineCheck.normalizedBody,
        createdBy: user.sub,
        updatedBy: user.sub,
        actorId: user.sub,
        actorEmail: user.email,
      },
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      const resourceId = typeof afterObj?.id === 'string' ? afterObj.id : null;
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateHomeStageAndRevalidate(
          brandLineCheck.canonicalUrl ? [brandLineCheck.canonicalUrl] : [],
          correlationId,
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_HERO_STAGE_SLOT_CREATED',
          resourceType: 'hero_stage_slot',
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

  @Patch('hero-stage-slots/:id')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async updateHeroStageSlot(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await this.handleUpdateHeroStageSlot(id, body, req, res, user);
  }

  @Put('hero-stage-slots/:id')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async replaceHeroStageSlot(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await this.handleUpdateHeroStageSlot(id, body, req, res, user);
  }

  private async handleUpdateHeroStageSlot(
    id: string,
    body: unknown,
    req: Request,
    res: Response,
    user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};

    let candidatePayload: Record<string, unknown> = bodyObj;
    const requestedStatus =
      typeof bodyObj.status === 'string' ? bodyObj.status.trim().toUpperCase() : '';
    const hasExplicitLineId =
      typeof bodyObj.targetProductLineId === 'string' &&
      bodyObj.targetProductLineId.trim().length > 0;
    const explicitNonBrandScope =
      typeof bodyObj.targetScope === 'string' &&
      bodyObj.targetScope.trim().length > 0 &&
      bodyObj.targetScope.trim().toUpperCase() !== 'BRAND_PRODUCT_LINE';

    // Defense-in-depth: if activating/scheduling an existing slot without re-sending targetProductLineId,
    // load existing slot so an expired license cannot bypass the 409 server-side guard.
    if (
      !hasExplicitLineId &&
      !explicitNonBrandScope &&
      (requestedStatus === 'ACTIVE' || requestedStatus === 'SCHEDULED')
    ) {
      const existingRes = await this.proxy
        .request({
          method: 'GET',
          url: `${this.config.paymentPromoServiceUrl}/internal/marketing/hero-slots/${encodeURIComponent(id)}`,
          correlationId,
          timeoutMs: 3000,
          extraHeaders: this.buildActorHeaders(user),
        })
        .catch(() => null);
      const existingObj = existingRes?.ok ? extractDataObject(existingRes.body) : null;
      if (
        existingObj &&
        typeof existingObj.targetProductLineId === 'string' &&
        existingObj.targetProductLineId.trim().length > 0 &&
        (existingObj.targetScope === 'BRAND_PRODUCT_LINE' || !existingObj.targetScope)
      ) {
        candidatePayload = {
          targetScope: 'BRAND_PRODUCT_LINE',
          targetProductLineId: existingObj.targetProductLineId,
          ...bodyObj,
        };
      }
    }

    const brandLineCheck =
      await this.vitrine.validateAndNormalizeHeroSlotBrandLine(
        candidatePayload,
        correlationId,
      );
    if (brandLineCheck.blocked) {
      res.setHeader('Cache-Control', 'no-store');
      res
        .status(brandLineCheck.status)
        .json(sanitizeMarginGuardResponse(brandLineCheck.body, user.roles));
      return;
    }

    const upstream = await this.proxy.request({
      method: 'PATCH',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/hero-slots/${encodeURIComponent(id)}`,
      req,
      body: {
        ...brandLineCheck.normalizedBody,
        updatedBy: user.sub,
        actorId: user.sub,
        actorEmail: user.email,
      },
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateHomeStageAndRevalidate(
          brandLineCheck.canonicalUrl ? [brandLineCheck.canonicalUrl] : [],
          correlationId,
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_HERO_STAGE_SLOT_UPDATED',
          resourceType: 'hero_stage_slot',
          resourceId: id,
          beforeJsonb: null,
          afterJsonb: extractDataObject(upstream.body),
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

  @Delete('hero-stage-slots/:id')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async deleteHeroStageSlot(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'DELETE',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/hero-slots/${encodeURIComponent(id)}`,
      req,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateHomeStageAndRevalidate([], correlationId),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_HERO_STAGE_SLOT_DELETED',
          resourceType: 'hero_stage_slot',
          resourceId: id,
          beforeJsonb: null,
          afterJsonb: extractDataObject(upstream.body),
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
  // 1D. Promotion HITL Margin Guard Approval (STRICTLY SUPER_ADMIN + 2FA + Audit)
  // ============================================================================

  @Post('promotions/:id/approve-hitl')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.MARKETING_HITL_APPROVE)
  async approvePromotionHitl(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    if (!canApprovePromotionHitl(user.roles)) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.FORBIDDEN,
          'Chỉ SUPER_ADMIN mới có quyền phê duyệt khuyến mãi biên lãi thấp (HITL Margin Guard).',
          { roles: user.roles, requiredRole: Role.SUPER_ADMIN },
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.FORBIDDEN,
      );
    }
    this.assertSuperAdminWithMfa(
      user,
      correlationId,
      'phê duyệt khuyến mãi biên lãi thấp (HITL Margin Guard)',
    );

    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/internal/promotions/${encodeURIComponent(id)}/approve-hitl`,
      req,
      body: {
        ...bodyObj,
        approvedBy: user.sub,
        approvedByEmail: user.email,
        actorId: user.sub,
        actorEmail: user.email,
      },
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidatePromotionsAndRevalidate(correlationId),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: MarketingAuditAction.PROMOTION_HITL_APPROVED,
          resourceType: 'promotion',
          resourceId: id,
          beforeJsonb: null,
          afterJsonb: extractDataObject(upstream.body),
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
          extraMetadata: {
            note: typeof bodyObj.note === 'string' ? bodyObj.note : undefined,
          },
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
  // 1E. Promo Poster Generator (media-pipeline:4003), Shoppable Editorial CMS
  //     (catalog-lookbook:4002) & Social Post Kit (payment-promo:4007)
  // ============================================================================

  @Post('marketing/promo-poster')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async generatePromoPoster(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.mediaPipelineUrl}/internal/media/promo-poster`,
      req,
      body: {
        ...bodyObj,
        actorId: user.sub,
        actorEmail: user.email,
      },
      correlationId,
      timeoutMs: 30_000,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_PROMO_POSTER_GENERATED',
        resourceType: 'media_asset',
        resourceId: typeof afterObj?.assetId === 'string' ? afterObj.assetId : null,
        beforeJsonb: null,
        afterJsonb: afterObj,
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream);
  }

  @Get('editorial-articles')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async listEditorialArticles(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.catalogLookbookUrl}/internal/catalog/editorial-articles${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Get('editorial-articles/:id')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async getEditorialArticleById(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.catalogLookbookUrl}/internal/catalog/editorial-articles/${encodeURIComponent(id)}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Post('editorial-articles')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async createEditorialArticle(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.catalogLookbookUrl}/internal/catalog/editorial-articles`,
      req,
      body: {
        ...bodyObj,
        createdBy: user.sub,
        actorId: user.sub,
        actorEmail: user.email,
      },
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      const slug = typeof afterObj?.slug === 'string' ? afterObj.slug : null;
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateHomeStageAndRevalidate(
          ['/tap-chi', ...(slug ? [`/tap-chi/${slug}`] : [])],
          correlationId,
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_EDITORIAL_ARTICLE_CREATED',
          resourceType: 'editorial_article',
          resourceId: typeof afterObj?.id === 'string' ? afterObj.id : slug,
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

  @Patch('editorial-articles/:id')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async updateEditorialArticle(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await this.handleUpdateEditorialArticle(id, body, req, res, user);
  }

  @Put('editorial-articles/:id')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async replaceEditorialArticle(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await this.handleUpdateEditorialArticle(id, body, req, res, user);
  }

  private async handleUpdateEditorialArticle(
    id: string,
    body: unknown,
    req: Request,
    res: Response,
    user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'PATCH',
      url: `${this.config.upstreams.catalogLookbookUrl}/internal/catalog/editorial-articles/${encodeURIComponent(id)}`,
      req,
      body: {
        ...bodyObj,
        actorId: user.sub,
        actorEmail: user.email,
      },
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      const slug = typeof afterObj?.slug === 'string' ? afterObj.slug : null;
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateHomeStageAndRevalidate(
          ['/tap-chi', ...(slug ? [`/tap-chi/${slug}`] : [])],
          correlationId,
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_EDITORIAL_ARTICLE_UPDATED',
          resourceType: 'editorial_article',
          resourceId: id,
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

  @Delete('editorial-articles/:id')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async deleteEditorialArticle(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'DELETE',
      url: `${this.config.upstreams.catalogLookbookUrl}/internal/catalog/editorial-articles/${encodeURIComponent(id)}`,
      req,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateHomeStageAndRevalidate(['/tap-chi'], correlationId),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_EDITORIAL_ARTICLE_DELETED',
          resourceType: 'editorial_article',
          resourceId: id,
          beforeJsonb: null,
          afterJsonb: extractDataObject(upstream.body),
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

  @Put('editorial-articles/:id/hotspots')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async upsertEditorialArticleHotspots(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'PUT',
      url: `${this.config.upstreams.catalogLookbookUrl}/internal/catalog/editorial-articles/${encodeURIComponent(id)}/hotspots`,
      req,
      body: {
        ...bodyObj,
        actorId: user.sub,
        actorEmail: user.email,
      },
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateHomeStageAndRevalidate(['/tap-chi'], correlationId),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_EDITORIAL_HOTSPOTS_UPDATED',
          resourceType: 'editorial_article',
          resourceId: id,
          beforeJsonb: null,
          afterJsonb: extractDataObject(upstream.body),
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

  @Post('marketing/social-posts/generate-copy')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async generateSocialPostCopy(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/social-posts/generate-copy`,
      req,
      body: {
        ...bodyObj,
        actorId: user.sub,
        actorEmail: user.email,
      },
      correlationId,
      timeoutMs: 20_000,
      extraHeaders: this.buildActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Post('marketing/social-posts/test-webhook')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async testSocialPostWebhook(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/social-posts/test-webhook`,
      req,
      body: {
        ...bodyObj,
        actorId: user.sub,
        actorEmail: user.email,
      },
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Get('marketing/social-posts')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async listSocialPosts(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/social-posts${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Get('marketing/social-posts/:id')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async getSocialPostById(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/social-posts/${encodeURIComponent(id)}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Post('marketing/social-posts')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async createSocialPost(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/social-posts`,
      req,
      body: {
        ...bodyObj,
        createdBy: user.sub,
        actorId: user.sub,
        actorEmail: user.email,
      },
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_SOCIAL_POST_CREATED',
        resourceType: 'social_post',
        resourceId: typeof afterObj?.id === 'string' ? afterObj.id : null,
        beforeJsonb: null,
        afterJsonb: afterObj,
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Patch('marketing/social-posts/:id')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async updateSocialPost(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'PATCH',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/social-posts/${encodeURIComponent(id)}`,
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
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_SOCIAL_POST_UPDATED',
        resourceType: 'social_post',
        resourceId: id,
        beforeJsonb: null,
        afterJsonb: extractDataObject(upstream.body),
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Delete('marketing/social-posts/:id')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async deleteSocialPost(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'DELETE',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/social-posts/${encodeURIComponent(id)}`,
      req,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_SOCIAL_POST_DELETED',
        resourceType: 'social_post',
        resourceId: id,
        beforeJsonb: null,
        afterJsonb: extractDataObject(upstream.body),
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Post('marketing/social-posts/:id/publish')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async publishSocialPost(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/social-posts/${encodeURIComponent(id)}/publish`,
      req,
      body: {
        ...bodyObj,
        actorId: user.sub,
        actorEmail: user.email,
      },
      correlationId,
      timeoutMs: 25_000,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_SOCIAL_POST_PUBLISHED',
        resourceType: 'social_post',
        resourceId: id,
        beforeJsonb: null,
        afterJsonb: extractDataObject(upstream.body),
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Post('marketing/social-posts/:id/test-webhook')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async testSocialPostWebhookById(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/social-posts/${encodeURIComponent(id)}/test-webhook`,
      req,
      body: {
        ...bodyObj,
        actorId: user.sub,
        actorEmail: user.email,
      },
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Get('flash-sales')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async listFlashSales(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/flash-sales${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Post('flash-sales')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async createFlashSale(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/v1/flash-sales`,
      req,
      body: {
        ...bodyObj,
        createdBy: user.sub,
        actorId: user.sub,
        actorEmail: user.email,
      },
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      const resourceId = typeof afterObj?.id === 'string' ? afterObj.id : null;
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateAndRevalidate(
          ['storefront', 'flash-sales', 'products', 'bootstrap'],
          ['/', '/khuyen-mai', '/bo-suu-tap'],
          correlationId,
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_FLASH_SALE_CREATED',
          resourceType: 'flash_sale_event',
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

  @Patch('flash-sales/:id')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async updateFlashSale(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'PATCH',
      url: `${this.config.paymentPromoServiceUrl}/v1/flash-sales/${encodeURIComponent(id)}`,
      req,
      body: {
        ...bodyObj,
        actorId: user.sub,
        actorEmail: user.email,
      },
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateAndRevalidate(
          ['storefront', 'flash-sales', 'products', 'bootstrap'],
          ['/', '/khuyen-mai', '/bo-suu-tap'],
          correlationId,
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_FLASH_SALE_UPDATED',
          resourceType: 'flash_sale_event',
          resourceId: id,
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

  @Get('promo-banners')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async listPromoBanners(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/promo-banners${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Post('promo-banners')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async createPromoBanner(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/v1/promo-banners`,
      req,
      body: {
        ...bodyObj,
        createdBy: user.sub,
        actorId: user.sub,
        actorEmail: user.email,
      },
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      const resourceId = typeof afterObj?.id === 'string' ? afterObj.id : null;
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateAndRevalidate(
          ['storefront', 'promo-banners', 'bootstrap'],
          ['/', '/khuyen-mai'],
          correlationId,
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_PROMO_BANNER_CREATED',
          resourceType: 'promo_banner',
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

  @Patch('promo-banners/:id')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async updatePromoBanner(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'PATCH',
      url: `${this.config.paymentPromoServiceUrl}/v1/promo-banners/${encodeURIComponent(id)}`,
      req,
      body: {
        ...bodyObj,
        actorId: user.sub,
        actorEmail: user.email,
      },
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateAndRevalidate(
          ['storefront', 'promo-banners', 'bootstrap'],
          ['/', '/khuyen-mai'],
          correlationId,
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_PROMO_BANNER_UPDATED',
          resourceType: 'promo_banner',
          resourceId: id,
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

  @Delete('promo-banners/:id')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async deletePromoBanner(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'DELETE',
      url: `${this.config.paymentPromoServiceUrl}/v1/promo-banners/${encodeURIComponent(id)}`,
      req,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateAndRevalidate(
          ['storefront', 'promo-banners', 'bootstrap'],
          ['/', '/khuyen-mai'],
          correlationId,
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_PROMO_BANNER_DELETED',
          resourceType: 'promo_banner',
          resourceId: id,
          beforeJsonb: null,
          afterJsonb: extractDataObject(upstream.body),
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

  @Post('promotions/:id/generate-codes')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async generatePromotionVoucherCodes(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/v1/promotions/${encodeURIComponent(id)}/generate-codes`,
      req,
      body: {
        ...bodyObj,
        actorId: user.sub,
        actorEmail: user.email,
      },
      correlationId,
      timeoutMs: 20_000,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_PROMOTION_CODES_GENERATED',
        resourceType: 'promotion',
        resourceId: id,
        beforeJsonb: null,
        afterJsonb: extractDataObject(upstream.body),
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Get('promotions/:id/codes')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async listPromotionVoucherCodes(
    @Param('id') id: string,
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/promotions/${encodeURIComponent(id)}/codes${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  // ============================================================================
  // 2. Remarketing Automations & Broadcasts (notify-review:4008)
  // ============================================================================

  @Get('marketing/automations')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async listMarketingAutomations(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.notifyReviewServiceUrl}/v1/marketing/automations${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Get('marketing/automations/enrollments')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async listMarketingAutomationEnrollments(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.notifyReviewServiceUrl}/v1/marketing/automations/enrollments${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Post('marketing/automations/run-tick')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async runMarketingAutomationTick(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.notifyReviewServiceUrl}/v1/marketing/automations/run-tick`,
      req,
      body: {
        ...bodyObj,
        triggeredBy: user.sub,
        actorId: user.sub,
      },
      correlationId,
      timeoutMs: 25_000,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_AUTOMATION_TICK_TRIGGERED',
        resourceType: 'automation_flow',
        resourceId: 'run-tick',
        beforeJsonb: null,
        afterJsonb: extractDataObject(upstream.body),
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Patch('marketing/automations/:flowCode')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async updateMarketingAutomationFlow(
    @Param('flowCode') flowCode: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'PATCH',
      url: `${this.config.notifyReviewServiceUrl}/v1/marketing/automations/${encodeURIComponent(flowCode)}`,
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
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_AUTOMATION_FLOW_UPDATED',
        resourceType: 'automation_flow',
        resourceId: flowCode,
        beforeJsonb: null,
        afterJsonb: extractDataObject(upstream.body),
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Get('marketing/broadcasts')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async listMarketingBroadcasts(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.notifyReviewServiceUrl}/v1/marketing/broadcasts${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Post('marketing/broadcasts')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async createMarketingBroadcast(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.notifyReviewServiceUrl}/v1/marketing/broadcasts`,
      req,
      body: {
        ...bodyObj,
        createdBy: user.sub,
        actorId: user.sub,
        actorEmail: user.email,
      },
      correlationId,
      timeoutMs: 20_000,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_MARKETING_BROADCAST_CREATED',
        resourceType: 'marketing_broadcast',
        resourceId: typeof afterObj?.id === 'string' ? afterObj.id : null,
        beforeJsonb: null,
        afterJsonb: afterObj,
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Post('marketing/broadcasts/:id/send')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async sendMarketingBroadcast(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.notifyReviewServiceUrl}/v1/marketing/broadcasts/${encodeURIComponent(id)}/send`,
      req,
      body: {
        ...bodyObj,
        actorId: user.sub,
        actorEmail: user.email,
      },
      correlationId,
      timeoutMs: 30_000,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_MARKETING_BROADCAST_SENT',
        resourceType: 'marketing_broadcast',
        resourceId: id,
        beforeJsonb: null,
        afterJsonb: extractDataObject(upstream.body),
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  // ============================================================================
  // 3. Affiliate / KOL Directory, Commissions, Payouts (SUPER_ADMIN + 2FA) & ROAS
  //    (payment-promo:4007)
  // ============================================================================

  @Get('affiliates/commissions')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async listAffiliateCommissions(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/affiliates/commissions${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Post('affiliates/payouts')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.FINANCE_COST_PRICE_READ)
  async createAffiliatePayout(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertSuperAdminWithMfa(
      user,
      correlationId,
      'chi trả hoa hồng Affiliate / KOL',
    );

    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/v1/affiliates/payouts`,
      req,
      body: {
        ...bodyObj,
        settledBy: user.sub,
        actorId: user.sub,
        actorEmail: user.email,
      },
      correlationId,
      timeoutMs: 25_000,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      const batchRef =
        typeof afterObj?.payoutBatchRef === 'string'
          ? afterObj.payoutBatchRef
          : typeof bodyObj.payoutBatchRef === 'string'
            ? bodyObj.payoutBatchRef
            : null;
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_AFFILIATE_PAYOUT_SETTLED',
        resourceType: 'affiliate_commission_payout',
        resourceId: batchRef,
        beforeJsonb: null,
        afterJsonb: afterObj,
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
        extraMetadata: {
          commissionIds: Array.isArray(bodyObj.commissionIds)
            ? bodyObj.commissionIds
            : undefined,
          payoutBatchRef: batchRef,
        },
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Get('affiliates')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async listAffiliates(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/affiliates${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Post('affiliates')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async createAffiliate(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/v1/affiliates`,
      req,
      body: {
        ...bodyObj,
        createdBy: user.sub,
        actorId: user.sub,
        actorEmail: user.email,
      },
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_AFFILIATE_CREATED',
        resourceType: 'kol_affiliate',
        resourceId:
          typeof afterObj?.id === 'string'
            ? afterObj.id
            : typeof afterObj?.code === 'string'
              ? afterObj.code
              : null,
        beforeJsonb: null,
        afterJsonb: afterObj,
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  // ---- KOL 4-Tier Ecosystem: Seedings 0₫, Settlements (10% PIT + VietQR + UNC), Campaign Assign & VIP Perk ----

  @Get('affiliates/seedings')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async listKolSeedings(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/kol-seedings${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Post('affiliates/seedings')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async createKolSeeding(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await this.handleCreateKolSeeding(null, body, req, res, user);
  }

  @Patch('affiliates/seedings/:seedingId')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async updateKolSeedingDeliverable(
    @Param('seedingId') seedingId: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'PATCH',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/kol-seedings/${encodeURIComponent(seedingId)}`,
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
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_KOL_SEEDING_UPDATED',
        resourceType: 'kol_seeding_shipment',
        resourceId: seedingId,
        beforeJsonb: null,
        afterJsonb: extractDataObject(upstream.body),
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Get('affiliates/settlements')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async listKolPayoutSettlements(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/kol-settlements${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Post('affiliates/settlements')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async createKolPayoutSettlement(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/kol-settlements`,
      req,
      body: {
        ...bodyObj,
        createdBy: user.sub,
        actorId: user.sub,
        actorEmail: user.email,
      },
      correlationId,
      timeoutMs: 20_000,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_KOL_SETTLEMENT_CREATED',
        resourceType: 'kol_payout_settlement',
        resourceId:
          typeof afterObj?.id === 'string'
            ? afterObj.id
            : typeof afterObj?.settlementCode === 'string'
              ? afterObj.settlementCode
              : null,
        beforeJsonb: null,
        afterJsonb: afterObj,
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Post('affiliates/settlements/:id/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.FINANCE_COST_PRICE_READ)
  async approveKolPayoutSettlement(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertSuperAdminWithMfa(
      user,
      correlationId,
      'phê duyệt phiếu quyết toán đãi ngộ KOL',
    );

    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/kol-settlements/${encodeURIComponent(id)}/approve`,
      req,
      body: {
        ...bodyObj,
        approvedBy: user.sub,
        actorId: user.sub,
        actorEmail: user.email,
      },
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'KOL_SETTLEMENT_APPROVED',
        resourceType: 'kol_payout_settlement',
        resourceId: id,
        beforeJsonb: null,
        afterJsonb: extractDataObject(upstream.body),
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Post('affiliates/settlements/:id/mark-paid')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.FINANCE_COST_PRICE_READ)
  async markKolPayoutSettlementPaid(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await this.handleMarkKolSettlementPaid(id, body, req, res, user);
  }

  @Post('affiliates/settlements/:id/pay')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.FINANCE_COST_PRICE_READ)
  async payKolPayoutSettlementAlias(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await this.handleMarkKolSettlementPaid(id, body, req, res, user);
  }

  private async handleMarkKolSettlementPaid(
    id: string,
    body: unknown,
    req: Request,
    res: Response,
    user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertSuperAdminWithMfa(
      user,
      correlationId,
      'tất toán phiếu quyết toán KOL (UNC & thuế TNCN 10%)',
    );

    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/kol-settlements/${encodeURIComponent(id)}/mark-paid`,
      req,
      body: {
        ...bodyObj,
        paidBy: user.sub,
        settledBy: user.sub,
        actorId: user.sub,
        actorEmail: user.email,
      },
      correlationId,
      timeoutMs: 25_000,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: MarketingAuditAction.KOL_SETTLEMENT_PAID,
        resourceType: 'kol_payout_settlement',
        resourceId: id,
        beforeJsonb: null,
        afterJsonb: afterObj,
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
        extraMetadata: {
          bankRefCode:
            typeof bodyObj.bankRefCode === 'string'
              ? bodyObj.bankRefCode
              : typeof afterObj?.bankRefCode === 'string'
                ? afterObj.bankRefCode
                : undefined,
          paymentAdviceUrl:
            typeof bodyObj.paymentAdviceUrl === 'string'
              ? bodyObj.paymentAdviceUrl
              : typeof afterObj?.paymentAdviceUrl === 'string'
                ? afterObj.paymentAdviceUrl
                : undefined,
        },
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  private async handleCreateKolSeeding(
    affiliateIdParam: string | null,
    body: unknown,
    req: Request,
    res: Response,
    user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/kol-seedings`,
      req,
      body: {
        ...bodyObj,
        ...(affiliateIdParam ? { affiliateId: affiliateIdParam } : {}),
        createdBy: user.sub,
        actorId: user.sub,
        actorEmail: user.email,
      },
      correlationId,
      timeoutMs: 25_000,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_KOL_SEEDING_CREATED',
        resourceType: 'kol_seeding_shipment',
        resourceId: typeof afterObj?.id === 'string' ? afterObj.id : null,
        beforeJsonb: null,
        afterJsonb: sanitizeMarginGuardResponse(afterObj, user.roles) as Record<
          string,
          unknown
        > | null,
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Get('affiliates/:id')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async getAffiliateById(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/affiliates/${encodeURIComponent(id)}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Post('affiliates/:id/assign-campaign')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async assignAffiliateToCampaign(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/kols/${encodeURIComponent(id)}/assign-campaign`,
      req,
      body: {
        ...bodyObj,
        actorId: user.sub,
        actorEmail: user.email,
      },
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      await Promise.all([
        this.cacheInvalidation.invalidatePromotionsAndRevalidate(correlationId),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_KOL_CAMPAIGN_ASSIGNED',
          resourceType: 'kol_affiliate',
          resourceId: id,
          beforeJsonb: null,
          afterJsonb: extractDataObject(upstream.body),
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Post('affiliates/:id/seedings')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async createKolSeedingForAffiliate(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await this.handleCreateKolSeeding(id, body, req, res, user);
  }

  @Post('affiliates/:id/vip-perk')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async grantAffiliateDiamondVipPerk(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/kols/${encodeURIComponent(id)}/vip-perk`,
      req,
      body: {
        ...bodyObj,
        actorId: user.sub,
        actorEmail: user.email,
      },
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_KOL_VIP_PERK_GRANTED',
        resourceType: 'kol_affiliate',
        resourceId: id,
        beforeJsonb: null,
        afterJsonb: extractDataObject(upstream.body),
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Patch('affiliates/:id')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async updateAffiliate(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'PATCH',
      url: `${this.config.paymentPromoServiceUrl}/v1/affiliates/${encodeURIComponent(id)}`,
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
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_AFFILIATE_UPDATED',
        resourceType: 'kol_affiliate',
        resourceId: id,
        beforeJsonb: null,
        afterJsonb: extractDataObject(upstream.body),
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Get('analytics/attribution')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async getAttributionAnalytics(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const qs = buildCanonicalQueryString(query);
    const actorHeaders = this.buildActorHeaders(user);

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/analytics/attribution${qs ? `?${qs}` : ''}`,
      req,
      correlationId,
      extraHeaders: actorHeaders,
    });

    if (upstream.ok) {
      const promoData = extractDataObject(upstream.body);
      const hasOrderAttribution =
        promoData !== null &&
        (Number(promoData.totalAttributedOrders ?? 0) > 0 ||
          (Array.isArray(promoData.bySource) && promoData.bySource.length > 0));

      // Best-effort enrichment from order-rma when payment-promo has clicks/commissions but no order breakdown yet
      if (!hasOrderAttribution) {
        const orderAttrRes = await this.proxy
          .request({
            method: 'GET',
            url: `${this.config.orderRmaServiceUrl}/v1/orders/internal/attribution-summary${qs ? `?${qs}` : ''}`,
            correlationId,
            timeoutMs: 3500,
            extraHeaders: actorHeaders,
          })
          .catch(() => null);

        if (orderAttrRes?.ok) {
          const orderAttr = extractDataObject(orderAttrRes.body);
          const rootRec = asRecord(upstream.body);
          if (orderAttr && rootRec && promoData) {
            const totals = asRecord(orderAttr.totals);
            const enrichedData = {
              ...promoData,
              totalAttributedOrders:
                Number(promoData.totalAttributedOrders ?? 0) ||
                Number(totals?.attributedOrders ?? totals?.orders ?? 0),
              totalAttributedRevenueVnd:
                Number(promoData.totalAttributedRevenueVnd ?? 0) ||
                Number(totals?.attributedRevenueVnd ?? totals?.netRevenueVnd ?? 0),
              orderAttributionSummary: orderAttr,
            };
            const mergedBody =
              rootRec.data !== undefined
                ? { ...rootRec, data: enrichedData }
                : enrichedData;
            res.setHeader('Cache-Control', 'no-store');
            res
              .status(upstream.status)
              .json(sanitizeMarginGuardResponse(mergedBody, user.roles));
            return;
          }
        }
      }
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  // ============================================================================
  // 4. Lookbook Hotspots (catalog-lookbook:4002) & CRM RFM / Loyalty (auth-customer:4001)
  // ============================================================================

  @Get('lookbooks/:id/hotspots')
  @RequireAnyPermission(
    Permission.MARKETING_CAMPAIGN_MANAGE,
    Permission.CATALOG_PRODUCT_WRITE,
    Permission.CATALOG_PRODUCT_READ,
  )
  async getAdminLookbookHotspots(
    @Param('id') id: string,
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/lookbooks/${encodeURIComponent(id)}/hotspots${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Put('lookbooks/:id/hotspots')
  @RequireAnyPermission(
    Permission.MARKETING_CAMPAIGN_MANAGE,
    Permission.CATALOG_PRODUCT_WRITE,
  )
  async upsertAdminLookbookHotspots(
    @Param('id') id: string,
    @Query() query: Record<string, unknown>,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const qs = buildCanonicalQueryString(query);
    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'PUT',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/lookbooks/${encodeURIComponent(id)}/hotspots${qs ? `?${qs}` : ''}`,
      req,
      body: {
        ...bodyObj,
        actorId: user.sub,
        actorEmail: user.email,
      },
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateAndRevalidate(
          ['storefront', 'seasons', 'occasions', 'hotspots', 'bootstrap'],
          ['/', '/bo-suu-tap'],
          correlationId,
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_LOOKBOOK_HOTSPOTS_UPDATED',
          resourceType: 'lookbook_hotspots',
          resourceId: id,
          beforeJsonb: null,
          afterJsonb: extractDataObject(upstream.body),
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

  @Get('crm/rfm-segments')
  @RequireAnyPermission(
    Permission.MARKETING_CAMPAIGN_MANAGE,
    Permission.ORDER_READ,
    Permission.CATALOG_PRODUCT_READ,
  )
  async listCrmRfmSegments(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.authCustomerUrl}/v1/admin/crm/rfm-segments${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Post('crm/rfm-segments/recompute')
  @HttpCode(HttpStatus.OK)
  @RequireAnyPermission(
    Permission.MARKETING_CAMPAIGN_MANAGE,
    Permission.ORDER_MANAGE,
  )
  async recomputeCrmRfmSegments(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const actorHeaders = this.buildActorHeaders(user);

    let forwardedBody: Record<string, unknown> = {
      ...bodyObj,
      actorId: user.sub,
      actorEmail: user.email,
    };

    if (!Array.isArray(bodyObj.metrics) && !Array.isArray(bodyObj.items)) {
      const orderMetricsRes = await this.proxy
        .request({
          method: 'GET',
          url: `${this.config.orderRmaServiceUrl}/v1/orders/internal/rfm-metrics`,
          correlationId,
          timeoutMs: 8000,
          extraHeaders: actorHeaders,
        })
        .catch(() => null);

      if (orderMetricsRes?.ok) {
        const metricsData = extractDataObject(orderMetricsRes.body);
        if (Array.isArray(metricsData?.items)) {
          forwardedBody = {
            ...forwardedBody,
            metrics: metricsData.items,
          };
        }
      }
    }

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.authCustomerUrl}/v1/admin/crm/rfm-segments/recompute`,
      req,
      body: forwardedBody,
      correlationId,
      timeoutMs: 25_000,
      extraHeaders: actorHeaders,
    });

    if (upstream.ok) {
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_CRM_RFM_RECOMPUTED',
        resourceType: 'customer_rfm_snapshot',
        resourceId: 'batch',
        beforeJsonb: null,
        afterJsonb: extractDataObject(upstream.body),
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Post('crm/customers/:id/kol-vip-perk')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async grantCustomerKolDiamondVipPerk(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.authCustomerUrl}/internal/customers/${encodeURIComponent(id)}/kol-vip-perk`,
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
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_KOL_VIP_PERK_GRANTED',
        resourceType: 'customer_loyalty_tier',
        resourceId: id,
        beforeJsonb: null,
        afterJsonb: extractDataObject(upstream.body),
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Get('crm/customers/:id/loyalty')
  @RequireAnyPermission(
    Permission.MARKETING_CAMPAIGN_MANAGE,
    Permission.ORDER_READ,
    Permission.CATALOG_PRODUCT_READ,
  )
  async getAdminCustomerLoyalty(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.authCustomerUrl}/v1/admin/crm/customers/${encodeURIComponent(id)}/loyalty`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Post('crm/customers/:id/points-adjust')
  @HttpCode(HttpStatus.OK)
  @RequireAnyPermission(
    Permission.MARKETING_CAMPAIGN_MANAGE,
    Permission.ORDER_MANAGE,
  )
  async adjustAdminCustomerLoyaltyPoints(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertMfaForSuperAdmin(
      user,
      correlationId,
      'điều chỉnh điểm Loyalty khách hàng',
    );

    const parsed = AdminAdjustLoyaltyPointsSchema.safeParse(body);
    if (!parsed.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          parsed.error.issues[0]?.message ||
            'Dữ liệu điều chỉnh điểm Loyalty không hợp lệ (cần pointsDelta != 0 và lý do >= 3 ký tự).',
          { issues: parsed.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.authCustomerUrl}/v1/admin/crm/customers/${encodeURIComponent(id)}/points-adjust`,
      req,
      body: {
        ...parsed.data,
        note: parsed.data.reason,
        actorId: user.sub,
        actorEmail: user.email,
      },
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_LOYALTY_POINTS_ADJUSTED',
        resourceType: 'loyalty_wallet',
        resourceId: id,
        beforeJsonb: null,
        afterJsonb: extractDataObject(upstream.body),
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
        extraMetadata: {
          pointsDelta: parsed.data.pointsDelta,
          reason: parsed.data.reason,
        },
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }
}
