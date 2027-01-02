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
  asRecord,
  AdminAdjustLoyaltyPointsSchema,
  canApprovePromotionHitl,
  createApiErrorResponse,
  createApiResponse,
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
import {
  formatPromotionDiscountLabelVi,
  resolveAndDispatchCskhSupportEmailNonFatal,
} from '../common/cskh-support-email.helper';
import { HttpProxyService } from '../common/http-proxy.service';
import { BffRedisService } from '../common/redis.service';
import { flushCustomerLoyaltyCaches } from '../realtime/order-realtime-broadcaster.helper';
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
import { projectChatProofAndOrderByRole } from '../common/pii-projection';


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
    @Optional()
    @Inject(BffRedisService)
    private readonly redis?: BffRedisService,
  ) {
    this.vitrine = vitrine ?? new BrandLineVitrineService(config, proxy);
  }

  private extractFlashSaleProductSlugs(...sources: unknown[]): string[] {
    const slugs = new Set<string>();
    for (const src of sources) {
      const rec = asRecord(src);
      const items = Array.isArray(rec?.items) ? rec!.items : [];
      for (const rawItem of items) {
        const item = asRecord(rawItem);
        const slug =
          (typeof item?.productSlug === 'string' && item.productSlug.trim()) ||
          (typeof item?.slug === 'string' && item.slug.trim()) ||
          '';
        if (slug) slugs.add(slug);
      }
    }
    return Array.from(slugs);
  }

  private async resolveFlashSaleProductSlugs(
    user: JwtAccessPayload,
    correlationId: string,
    ...sources: unknown[]
  ): Promise<string[]> {
    const slugs = new Set<string>(this.extractFlashSaleProductSlugs(...sources));
    const missingProductIds = new Set<string>();
    for (const src of sources) {
      const rec = asRecord(src);
      const items = Array.isArray(rec?.items) ? rec!.items : [];
      for (const rawItem of items) {
        const item = asRecord(rawItem);
        const hasSlug =
          (typeof item?.productSlug === 'string' && item.productSlug.trim().length > 0) ||
          (typeof item?.slug === 'string' && item.slug.trim().length > 0);
        if (hasSlug) continue;
        const pid =
          (typeof item?.productId === 'string' && item.productId.trim()) ||
          (typeof item?.product_id === 'string' && item.product_id.trim()) ||
          '';
        if (pid && missingProductIds.size < 8) {
          missingProductIds.add(pid);
        }
      }
    }

    if (missingProductIds.size > 0) {
      const headers = this.buildActorHeaders(user);
      const resolved = await Promise.all(
        Array.from(missingProductIds).map(async (pid) => {
          const prodRes = await Promise.resolve(
            this.proxy.request({
              method: 'GET',
              url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/admin/products/${encodeURIComponent(pid)}`,
              correlationId,
              timeoutMs: 2_500,
              disableRetry: true,
              extraHeaders: headers,
            }),
          ).catch(() => null);
          const prodObj = prodRes?.ok ? extractDataObject(prodRes.body) : null;
          return (
            (typeof prodObj?.slug === 'string' && prodObj.slug.trim()) ||
            (typeof prodObj?.productSlug === 'string' && prodObj.productSlug.trim()) ||
            null
          );
        }),
      );
      for (const s of resolved) {
        if (s) slugs.add(s);
      }
    }

    return Array.from(slugs);
  }

  private invalidateFlashSaleCaches(
    productSlugs: readonly string[],
    correlationId: string,
  ): Promise<RevalidationResult> {
    return this.cacheInvalidation.invalidateAndRevalidate(
      [
        'storefront',
        'promotions',
        'flash-sales',
        'products',
        'bootstrap',
        'home-stage',
        ...productSlugs.map((s) => `product:${s}`),
      ],
      [
        '/',
        '/san-pham',
        '/khuyen-mai',
        '/bo-suu-tap',
        ...productSlugs.map((s) => `/san-pham/${s}`),
      ],
      correlationId,
      [
        'promotions:*',
        'promo:active*',
        'atelier:promotions:*',
        'payment:promo*',
        'storefront:promotions*',
        'bff:storefront:promotions*',
        'flash-sale*',
      ],
    );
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

  @Post('promotions/:id/notify-email')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async notifyPromotionEmailBroadcast(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const trimmedId = id.trim();
    if (!trimmedId) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Mã chương trình khuyến mãi không hợp lệ.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const bodyObj = asRecord(body) ?? {};
    const dryRunCountOnly = Boolean(bodyObj.dryRunCountOnly);
    const bypassQuietHours =
      typeof bodyObj.bypassQuietHours === 'boolean' ? bodyObj.bypassQuietHours : true;
    const actorHeaders = {
      ...this.buildActorHeaders(user),
      'x-correlation-id': correlationId,
    };

    const promoObj = await this.fetchPromotionDetailForBroadcast(
      trimmedId,
      req,
      correlationId,
      actorHeaders,
    );
    if (!promoObj) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.NOT_FOUND).json(
        createApiErrorResponse(
          ErrorCode.NOT_FOUND,
          'Không tìm thấy chương trình khuyến mãi cần gửi email thông báo.',
          { promotionId: trimmedId },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const resolvedPromoId =
      (typeof promoObj.id === 'string' && promoObj.id.trim()) || trimmedId;
    const isPrivate = promoObj.isPrivate === true || promoObj.is_private === true;
    if (isPrivate && !dryRunCountOnly) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Mã ưu đãi riêng tư (1-1) không gửi phát sóng hàng loạt.',
          { promotionId: resolvedPromoId, isPrivate: true },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const discountLabelVi = formatPromotionDiscountLabelVi(promoObj);
    const minOrderVndRaw = Number(promoObj.minOrderVnd ?? promoObj.min_order_vnd ?? 0);
    const minOrderVnd =
      Number.isFinite(minOrderVndRaw) && minOrderVndRaw > 0
        ? Math.round(minOrderVndRaw)
        : undefined;
    const minLoyaltyTier =
      typeof promoObj.minLoyaltyTier === 'string' && promoObj.minLoyaltyTier.trim()
        ? promoObj.minLoyaltyTier.trim().toUpperCase()
        : typeof promoObj.min_loyalty_tier === 'string' && promoObj.min_loyalty_tier.trim()
          ? promoObj.min_loyalty_tier.trim().toUpperCase()
          : undefined;
    const startsAt =
      typeof promoObj.startsAt === 'string' && promoObj.startsAt.trim()
        ? promoObj.startsAt.trim()
        : undefined;
    const endsAt =
      typeof promoObj.endsAt === 'string' && promoObj.endsAt.trim()
        ? promoObj.endsAt.trim()
        : undefined;
    const description =
      typeof promoObj.description === 'string' && promoObj.description.trim()
        ? promoObj.description.trim()
        : undefined;

    const notifyBaseUrl =
      this.config.notifyReviewServiceUrl || this.config.upstreams.notifyReviewUrl;
    const notifyRes = await this.proxy.request({
      method: 'POST',
      url: `${notifyBaseUrl}/internal/notify/promotion-broadcast`,
      req,
      correlationId,
      timeoutMs: 95_000,
      disableRetry: true,
      extraHeaders: actorHeaders,
      body: {
        promotionId: resolvedPromoId,
        code: String(promoObj.code ?? resolvedPromoId).trim(),
        name: String(promoObj.name ?? promoObj.code ?? 'Chương trình khuyến mãi TryVibe').trim(),
        ...(description ? { description } : {}),
        discountLabelVi,
        ...(minOrderVnd !== undefined ? { minOrderVnd } : {}),
        ...(minLoyaltyTier ? { minLoyaltyTier } : {}),
        ...(startsAt ? { startsAt } : {}),
        ...(endsAt ? { endsAt } : {}),
        bypassQuietHours,
        dryRunCountOnly,
      },
    });

    if (!notifyRes.ok) {
      res.setHeader('Cache-Control', 'no-store');
      this.proxy.sendProxyResponse(res, notifyRes, (payload) =>
        sanitizeMarginGuardResponse(payload, user.roles),
      );
      return;
    }

    const notifyData = extractDataObject(notifyRes.body) ?? {};
    const summary = {
      promotionId:
        typeof notifyData.promotionId === 'string' && notifyData.promotionId.trim()
          ? notifyData.promotionId.trim()
          : resolvedPromoId,
      totalTargeted: Math.max(0, Math.round(Number(notifyData.totalTargeted ?? 0) || 0)),
      sentCount: Math.max(0, Math.round(Number(notifyData.sentCount ?? 0) || 0)),
      suppressedCount: Math.max(0, Math.round(Number(notifyData.suppressedCount ?? 0) || 0)),
      scheduledQuietCount: Math.max(
        0,
        Math.round(Number(notifyData.scheduledQuietCount ?? 0) || 0),
      ),
    };

    if (!dryRunCountOnly) {
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_PROMOTION_EMAIL_NOTIFIED',
        resourceType: 'promotion',
        resourceId: resolvedPromoId,
        beforeJsonb: null,
        afterJsonb: {
          ...summary,
          code: String(promoObj.code ?? resolvedPromoId).trim(),
          discountLabelVi,
          bypassQuietHours,
        },
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.OK).json(
      createApiResponse(summary, {
        correlationId,
        service: this.config.serviceName,
      }),
    );
  }

  // ============================================================================
  // 1E. Shoppable Editorial CMS (catalog-lookbook:4002)
  // ============================================================================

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
      const productSlugs = await this.resolveFlashSaleProductSlugs(
        user,
        correlationId,
        afterObj,
        bodyObj,
      );
      const [revalResult] = await Promise.all([
        this.invalidateFlashSaleCaches(productSlugs, correlationId),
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
      const productSlugs = await this.resolveFlashSaleProductSlugs(
        user,
        correlationId,
        afterObj,
        bodyObj,
      );
      const [revalResult] = await Promise.all([
        this.invalidateFlashSaleCaches(productSlugs, correlationId),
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

  @Post('flash-sales/:id/notify-email')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async notifyFlashSaleEmailBroadcast(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const trimmedId = id.trim();
    if (!trimmedId) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Mã sự kiện Flash Sale không hợp lệ.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const bodyObj = asRecord(body) ?? {};
    const dryRunCountOnly = Boolean(bodyObj.dryRunCountOnly);
    const bypassQuietHours =
      typeof bodyObj.bypassQuietHours === 'boolean' ? bodyObj.bypassQuietHours : true;
    const actorHeaders = {
      ...this.buildActorHeaders(user),
      'x-correlation-id': correlationId,
    };

    const flashSaleObj = await this.fetchFlashSaleDetailForBroadcast(
      trimmedId,
      req,
      correlationId,
      actorHeaders,
    );
    if (!flashSaleObj) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.NOT_FOUND).json(
        createApiErrorResponse(
          ErrorCode.NOT_FOUND,
          'Không tìm thấy sự kiện Flash Sale cần gửi email thông báo.',
          { flashSaleId: trimmedId },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const resolvedFlashSaleId =
      (typeof flashSaleObj.id === 'string' && flashSaleObj.id.trim()) || trimmedId;
    const hydratedItems = await this.hydrateFlashSaleBroadcastItems(
      Array.isArray(flashSaleObj.items) ? flashSaleObj.items : [],
      correlationId,
      actorHeaders,
    );
    const description =
      typeof flashSaleObj.description === 'string' && flashSaleObj.description.trim()
        ? flashSaleObj.description.trim()
        : undefined;

    const notifyBaseUrl =
      this.config.notifyReviewServiceUrl || this.config.upstreams.notifyReviewUrl;
    const notifyRes = await this.proxy.request({
      method: 'POST',
      url: `${notifyBaseUrl}/internal/notify/flash-sale-broadcast`,
      req,
      correlationId,
      timeoutMs: 95_000,
      disableRetry: true,
      extraHeaders: actorHeaders,
      body: {
        flashSaleId: resolvedFlashSaleId,
        code:
          (typeof flashSaleObj.code === 'string' && flashSaleObj.code.trim()) ||
          resolvedFlashSaleId,
        name: String(flashSaleObj.name ?? 'Sự kiện Flash Sale TryVibe').trim(),
        ...(description ? { description } : {}),
        startsAt: String(flashSaleObj.startsAt ?? new Date().toISOString()),
        endsAt: String(flashSaleObj.endsAt ?? new Date().toISOString()),
        bypassQuietHours,
        dryRunCountOnly,
        items: hydratedItems,
      },
    });

    if (!notifyRes.ok) {
      res.setHeader('Cache-Control', 'no-store');
      this.proxy.sendProxyResponse(res, notifyRes, (payload) =>
        sanitizeMarginGuardResponse(payload, user.roles),
      );
      return;
    }

    const notifyData = extractDataObject(notifyRes.body) ?? {};
    const summary = {
      flashSaleId:
        typeof notifyData.flashSaleId === 'string' && notifyData.flashSaleId.trim()
          ? notifyData.flashSaleId.trim()
          : resolvedFlashSaleId,
      totalTargeted: Math.max(0, Math.round(Number(notifyData.totalTargeted ?? 0) || 0)),
      sentCount: Math.max(0, Math.round(Number(notifyData.sentCount ?? 0) || 0)),
      suppressedCount: Math.max(0, Math.round(Number(notifyData.suppressedCount ?? 0) || 0)),
      scheduledQuietCount: Math.max(
        0,
        Math.round(Number(notifyData.scheduledQuietCount ?? 0) || 0),
      ),
    };

    if (!dryRunCountOnly) {
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_FLASH_SALE_EMAIL_NOTIFIED',
        resourceType: 'flash_sale_event',
        resourceId: resolvedFlashSaleId,
        beforeJsonb: null,
        afterJsonb: {
          ...summary,
          code:
            (typeof flashSaleObj.code === 'string' && flashSaleObj.code.trim()) ||
            resolvedFlashSaleId,
          itemCount: hydratedItems.length,
          bypassQuietHours,
        },
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.OK).json(
      createApiResponse(summary, {
        correlationId,
        service: this.config.serviceName,
      }),
    );
  }

  private async fetchFlashSaleDetailForBroadcast(
    id: string,
    req: Request,
    correlationId: string,
    extraHeaders: Record<string, string>,
  ): Promise<Record<string, unknown> | null> {
    const directRes = await Promise.resolve(
      this.proxy.request({
        method: 'GET',
        url: `${this.config.paymentPromoServiceUrl}/v1/flash-sales/${encodeURIComponent(id)}`,
        req,
        correlationId,
        timeoutMs: 8_000,
        extraHeaders,
      }),
    ).catch(() => null);
    if (directRes?.ok) {
      const obj = extractDataObject(directRes.body);
      if (obj && (typeof obj.id === 'string' || typeof obj.name === 'string')) {
        return obj;
      }
    }

    const listRes = await Promise.resolve(
      this.proxy.request({
        method: 'GET',
        url: `${this.config.paymentPromoServiceUrl}/v1/flash-sales`,
        req,
        correlationId,
        timeoutMs: 8_000,
        extraHeaders,
      }),
    ).catch(() => null);
    if (!listRes?.ok) return null;

    const listData = extractDataObject(listRes.body);
    const items = Array.isArray(listData?.items)
      ? listData.items
      : Array.isArray((asRecord(listRes.body) ?? {}).data)
        ? ((asRecord(listRes.body) ?? {}).data as unknown[])
        : [];
    for (const raw of items) {
      const rec = asRecord(raw);
      if (rec && (rec.id === id || rec.code === id)) {
        return rec;
      }
    }
    return null;
  }

  private async fetchPromotionDetailForBroadcast(
    id: string,
    req: Request,
    correlationId: string,
    extraHeaders: Record<string, string>,
  ): Promise<Record<string, unknown> | null> {
    for (const path of [
      `/v1/promotions/admin/${encodeURIComponent(id)}`,
      `/v1/promotions/${encodeURIComponent(id)}`,
    ]) {
      const res = await Promise.resolve(
        this.proxy.request({
          method: 'GET',
          url: `${this.config.paymentPromoServiceUrl}${path}`,
          req,
          correlationId,
          timeoutMs: 8_000,
          extraHeaders,
        }),
      ).catch(() => null);
      if (res?.ok) {
        const obj = extractDataObject(res.body);
        if (obj && (typeof obj.id === 'string' || typeof obj.code === 'string')) {
          return obj;
        }
      }
    }

    const listRes = await Promise.resolve(
      this.proxy.request({
        method: 'GET',
        url: `${this.config.paymentPromoServiceUrl}/v1/promotions`,
        req,
        correlationId,
        timeoutMs: 8_000,
        extraHeaders,
      }),
    ).catch(() => null);
    if (!listRes?.ok) return null;

    const root = asRecord(listRes.body);
    const listData = extractDataObject(listRes.body);
    const items = Array.isArray(root?.data)
      ? root.data
      : Array.isArray(listData?.items)
        ? listData.items
        : [];
    for (const raw of items) {
      const rec = asRecord(raw);
      if (rec && (rec.id === id || rec.code === id)) {
        return rec;
      }
    }
    return null;
  }

  private async hydrateFlashSaleBroadcastItems(
    rawItems: readonly unknown[],
    correlationId: string,
    extraHeaders: Record<string, string>,
  ): Promise<
    Array<{
      productName: string;
      skuCode?: string;
      imageUrl?: string;
      regularPriceVnd: number;
      flashPriceVnd: number;
    }>
  > {
    const missingProductIds = new Set<string>();
    for (const entry of rawItems) {
      const item = asRecord(entry);
      if (!item) continue;
      const hasName =
        typeof item.productName === 'string' && item.productName.trim().length > 0;
      const hasImage =
        typeof item.imageUrl === 'string' && item.imageUrl.trim().length > 0;
      if (hasName && hasImage) continue;
      const pid =
        (typeof item.productId === 'string' && item.productId.trim()) ||
        (typeof item.product_id === 'string' && item.product_id.trim()) ||
        (typeof item.productSlug === 'string' && item.productSlug.trim()) ||
        '';
      if (pid && missingProductIds.size < 24) {
        missingProductIds.add(pid);
      }
    }

    const catalogByPid = new Map<string, Record<string, unknown>>();
    if (missingProductIds.size > 0) {
      await Promise.all(
        Array.from(missingProductIds).map(async (pid) => {
          const prodRes = await Promise.resolve(
            this.proxy.request({
              method: 'GET',
              url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/admin/products/${encodeURIComponent(pid)}`,
              correlationId,
              timeoutMs: 3_500,
              disableRetry: true,
              extraHeaders,
            }),
          ).catch(() => null);
          const prodObj = prodRes?.ok ? extractDataObject(prodRes.body) : null;
          if (prodObj) {
            catalogByPid.set(pid, prodObj);
          }
        }),
      );
    }

    const result: Array<{
      productName: string;
      skuCode?: string;
      imageUrl?: string;
      regularPriceVnd: number;
      flashPriceVnd: number;
    }> = [];

    for (const entry of rawItems) {
      const item = asRecord(entry);
      if (!item) continue;
      const pid =
        (typeof item.productId === 'string' && item.productId.trim()) ||
        (typeof item.product_id === 'string' && item.product_id.trim()) ||
        (typeof item.productSlug === 'string' && item.productSlug.trim()) ||
        '';
      const prodObj = pid ? catalogByPid.get(pid) : undefined;
      const variants = Array.isArray(prodObj?.variants)
        ? prodObj.variants
        : Array.isArray(prodObj?.skus)
          ? prodObj.skus
          : [];
      const itemSkuId = typeof item.skuId === 'string' ? item.skuId.trim() : '';
      const matchedVariant = variants
        .map((v) => asRecord(v))
        .find((v) => v && (v.id === itemSkuId || v.skuId === itemSkuId)) ?? null;

      const prodImages = Array.isArray(prodObj?.images) ? prodObj.images : [];
      const firstProdImg =
        typeof prodImages[0] === 'string'
          ? prodImages[0]
          : typeof asRecord(prodImages[0])?.url === 'string'
            ? (asRecord(prodImages[0])?.url as string)
            : typeof asRecord(prodImages[0])?.imageUrl === 'string'
              ? (asRecord(prodImages[0])?.imageUrl as string)
              : '';

      const skuCode =
        (typeof item.skuCode === 'string' && item.skuCode.trim()) ||
        (typeof matchedVariant?.skuCode === 'string' && matchedVariant.skuCode.trim()) ||
        undefined;
      const productName =
        (typeof item.productName === 'string' && item.productName.trim()) ||
        (typeof prodObj?.name === 'string' && prodObj.name.trim()) ||
        (typeof prodObj?.title === 'string' && prodObj.title.trim()) ||
        skuCode ||
        'Sản phẩm TryVibe';
      const imageUrl =
        (typeof item.imageUrl === 'string' && item.imageUrl.trim()) ||
        (typeof matchedVariant?.imageUrl === 'string' && matchedVariant.imageUrl.trim()) ||
        (typeof prodObj?.thumbnailUrl === 'string' && prodObj.thumbnailUrl.trim()) ||
        (typeof prodObj?.primaryImageUrl === 'string' && prodObj.primaryImageUrl.trim()) ||
        (typeof prodObj?.imageUrl === 'string' && prodObj.imageUrl.trim()) ||
        firstProdImg.trim() ||
        undefined;

      const flashPriceVnd = Math.max(
        0,
        Math.round(Number(item.flashPriceVnd ?? item.flash_price_vnd ?? 0) || 0),
      );
      const regularCandidate = Number(
        item.originalPriceVnd ??
          item.regularPriceVnd ??
          item.original_price_vnd ??
          matchedVariant?.priceVnd ??
          prodObj?.basePriceVnd ??
          prodObj?.priceVnd ??
          flashPriceVnd,
      );
      const regularPriceVnd = Math.max(
        flashPriceVnd,
        Math.round((Number.isFinite(regularCandidate) ? regularCandidate : flashPriceVnd) || 0),
      );

      result.push({
        productName,
        ...(skuCode ? { skuCode } : {}),
        ...(imageUrl ? { imageUrl } : {}),
        regularPriceVnd,
        flashPriceVnd,
      });
    }

    return result;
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

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidatePromotionsAndRevalidate(correlationId),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_PROMOTION_CODES_GENERATED',
          resourceType: 'promotion',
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
  // 2. Affiliate / KOL Directory, Commissions, Payouts (SUPER_ADMIN + 2FA) & ROAS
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

  @Get(['affiliates/settlements', 'kol-settlements'])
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

  @Post(['affiliates/settlements', 'kol-settlements'])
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

  @Post(['affiliates/settlements/:id/approve', 'kol-settlements/:id/approve'])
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

  @Post(['affiliates/settlements/:id/mark-paid', 'kol-settlements/:id/mark-paid'])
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

  @Post(['affiliates/settlements/:id/pay', 'kol-settlements/:id/pay'])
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
  @RequirePermissions(Permission.MARKETING_HITL_APPROVE)
  async grantAffiliateDiamondVipPerk(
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
      'cấp đặc quyền VIP DIAMOND cho KOL / Affiliate',
    );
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
      const afterObj = extractDataObject(upstream.body);
      const targetUserId = [
        afterObj?.userId,
        afterObj?.customerUserId,
        afterObj?.customerId,
        bodyObj.userId,
        bodyObj.customerUserId,
      ].find((v): v is string => typeof v === 'string' && v.trim().length > 0)?.trim() ?? null;
      const resolvedNewTier = [
        afterObj?.loyaltyTier,
        afterObj?.tier,
        afterObj?.vipTier,
        bodyObj.loyaltyTier,
        'DIAMOND',
      ].find((v): v is string => typeof v === 'string' && v.trim().length > 0) ?? 'DIAMOND';

      await Promise.all([
        flushCustomerLoyaltyCaches(this.redis, {
          userId: targetUserId,
          newTier: resolvedNewTier,
        }),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_KOL_VIP_PERK_GRANTED',
          resourceType: 'kol_affiliate',
          resourceId: id,
          beforeJsonb: null,
          afterJsonb: afterObj,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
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

  // ---- Stage 2 & Stage 3: KOL Product Volume KPI Contracts, Magic-Link Portal Tokens & Video View Anti-View-Bot ----

  @Get('kol-kpi-contracts')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async listKolKpiContracts(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/kol-kpi-contracts${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Post('kol-kpi-contracts')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async createKolKpiContract(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/kol-kpi-contracts`,
      req,
      body: bodyObj,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });
    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_KOL_KPI_CONTRACT_CREATED',
        resourceType: 'kol_product_kpi_contract',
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

  @Post('kol-kpi-contracts/reconcile')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async reconcileKolKpiContracts(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/kol-kpi-contracts/reconcile`,
      req,
      body: asRecord(body) ?? {},
      extraHeaders: this.buildActorHeaders(user),
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Patch('kol-kpi-contracts/:id')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async updateKolKpiContract(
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
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/kol-kpi-contracts/${encodeURIComponent(id)}`,
      req,
      body: bodyObj,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });
    if (upstream.ok) {
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_KOL_KPI_CONTRACT_UPDATED',
        resourceType: 'kol_product_kpi_contract',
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

  @Get(['kols/:id/portal-tokens', 'affiliates/:id/portal-tokens'])
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async listKolPortalTokens(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/kols/${encodeURIComponent(id)}/portal-tokens`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream);
  }

  @Post(['kols/:id/portal-tokens', 'affiliates/:id/portal-tokens'])
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async issueKolPortalToken(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/kols/${encodeURIComponent(id)}/portal-tokens`,
      req,
      body: asRecord(body) ?? {},
      correlationId,
      extraHeaders: {
        ...this.buildActorHeaders(user),
        'x-user-id': user.sub,
        'x-user-email': user.email,
      },
    });
    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      const { rawToken: _omitRaw, ...auditSafe } = afterObj ?? {};
      void _omitRaw;
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_KOL_PORTAL_TOKEN_ISSUED',
        resourceType: 'kol_portal_token',
        resourceId: typeof afterObj?.tokenId === 'string' ? afterObj.tokenId : id,
        beforeJsonb: null,
        afterJsonb: auditSafe,
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) => {
      const root = asRecord(payload);
      const data = asRecord(root?.data);
      if (!root || !data || typeof data.portalPath !== 'string') return payload;
      const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
      if (originHeader && /^https?:\/\//i.test(originHeader)) {
        return {
          ...root,
          data: {
            ...data,
            portalUrl: `${originHeader.replace(/\/+$/, '')}${data.portalPath}`,
          },
        };
      }
      return payload;
    });
  }

  @Delete(['kols/:id/portal-tokens/:tokenId', 'affiliates/:id/portal-tokens/:tokenId'])
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async revokeKolPortalTokenById(
    @Param('id') id: string,
    @Param('tokenId') tokenId: string,
    @Query('hardDelete') hardDelete: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const qs = hardDelete ? `?hardDelete=${encodeURIComponent(hardDelete)}` : '';
    const upstream = await this.proxy.request({
      method: 'DELETE',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/kols/${encodeURIComponent(id)}/portal-tokens/${encodeURIComponent(tokenId)}${qs}`,
      req,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });
    if (upstream.ok) {
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_KOL_PORTAL_TOKEN_REVOKED',
        resourceType: 'kol_portal_token',
        resourceId: tokenId,
        beforeJsonb: null,
        afterJsonb: extractDataObject(upstream.body),
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }
    this.proxy.sendProxyResponse(res, upstream);
  }

  @Delete(['kols/:id/portal-tokens', 'affiliates/:id/portal-tokens'])
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async revokeAllActiveKolPortalTokens(
    @Param('id') id: string,
    @Query('hardDelete') hardDelete: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const qs = hardDelete ? `?hardDelete=${encodeURIComponent(hardDelete)}` : '';
    const upstream = await this.proxy.request({
      method: 'DELETE',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/kols/${encodeURIComponent(id)}/portal-tokens${qs}`,
      req,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });
    if (upstream.ok) {
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_KOL_PORTAL_TOKEN_REVOKED',
        resourceType: 'kol_portal_token',
        resourceId: id,
        beforeJsonb: null,
        afterJsonb: extractDataObject(upstream.body),
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }
    this.proxy.sendProxyResponse(res, upstream);
  }

  @Get('kol-view-rules')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async listKolViewRules(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/kol-view-rules${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream);
  }

  @Post('kol-view-rules')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async createKolViewRule(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/kol-view-rules`,
      req,
      body: asRecord(body) ?? {},
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });
    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_KOL_VIEW_RULE_CREATED',
        resourceType: 'kol_view_reward_rule',
        resourceId: typeof afterObj?.id === 'string' ? afterObj.id : null,
        beforeJsonb: null,
        afterJsonb: afterObj,
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }
    this.proxy.sendProxyResponse(res, upstream);
  }

  @Patch('kol-view-rules/:id')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async updateKolViewRule(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'PATCH',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/kol-view-rules/${encodeURIComponent(id)}`,
      req,
      body: asRecord(body) ?? {},
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });
    if (upstream.ok) {
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_KOL_VIEW_RULE_UPDATED',
        resourceType: 'kol_view_reward_rule',
        resourceId: id,
        beforeJsonb: null,
        afterJsonb: extractDataObject(upstream.body),
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }
    this.proxy.sendProxyResponse(res, upstream);
  }

  @Get('kol-videos')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async listKolVideos(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/kol-videos${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream);
  }

  @Post('kol-videos')
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async createKolVideoAsAdmin(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/kol-videos`,
      req,
      body: asRecord(body) ?? {},
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });
    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_KOL_VIDEO_RECORDED',
        resourceType: 'kol_video_submission',
        resourceId: typeof afterObj?.id === 'string' ? afterObj.id : null,
        beforeJsonb: null,
        afterJsonb: afterObj,
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }
    this.proxy.sendProxyResponse(res, upstream);
  }

  @Post('kol-videos/:id/review')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async reviewKolVideo(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const statusOrAction = String(
      bodyObj.payoutStatus ?? bodyObj.action ?? '',
    )
      .trim()
      .toUpperCase();
    if (statusOrAction === 'APPROVED_FOR_PAYOUT' || statusOrAction === 'APPROVE' || statusOrAction === 'APPROVED') {
      this.assertSuperAdminWithMfa(
        user,
        correlationId,
        'phê duyệt mở khóa chi trả thưởng lượt xem video KOL',
      );
    }

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/kol-videos/${encodeURIComponent(id)}/review`,
      req,
      body: bodyObj,
      correlationId,
      extraHeaders: {
        ...this.buildActorHeaders(user),
        'x-user-email': user.email,
      },
    });
    if (upstream.ok) {
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_KOL_VIDEO_REVIEWED',
        resourceType: 'kol_video_submission',
        resourceId: id,
        beforeJsonb: null,
        afterJsonb: extractDataObject(upstream.body),
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }
    this.proxy.sendProxyResponse(res, upstream);
  }

  @Post('kol-videos/:id/sync-metrics')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async syncKolVideoMetrics(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/kol-videos/${encodeURIComponent(id)}/sync-metrics`,
      req,
      body: asRecord(body) ?? {},
      extraHeaders: this.buildActorHeaders(user),
    });
    this.proxy.sendProxyResponse(res, upstream);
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
  // 3. CRM RFM / Loyalty (auth-customer:4001)
  // ============================================================================

  private assertCrmCustomerReadAccess(
    user: JwtAccessPayload,
    correlationId: string,
  ): void {
    const userPermissions = Array.isArray(user.permissions) ? user.permissions : [];
    const allowed =
      user.roles.includes(Role.SUPER_ADMIN) ||
      userPermissions.includes(Permission.MARKETING_CAMPAIGN_MANAGE) ||
      userPermissions.includes(Permission.ORDER_READ);
    if (!allowed) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.FORBIDDEN,
          'Tài khoản không có quyền truy cập phân khúc CRM / hồ sơ Loyalty khách hàng (yêu cầu marketing.campaign.manage hoặc order.read).',
          {
            roles: user.roles,
            requiredAnyPermission: [
              Permission.MARKETING_CAMPAIGN_MANAGE,
              Permission.ORDER_READ,
            ],
          },
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.FORBIDDEN,
      );
    }
  }

  @Get('crm/rfm-segments')
  @RequireAnyPermission(
    Permission.MARKETING_CAMPAIGN_MANAGE,
    Permission.ORDER_READ,
  )
  async listCrmRfmSegments(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertCrmCustomerReadAccess(user, correlationId);
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.authCustomerUrl}/v1/admin/crm/rfm-segments${qs ? `?${qs}` : ''}`,
      req,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      projectChatProofAndOrderByRole(
        sanitizeMarginGuardResponse(payload, user.roles),
        user.roles,
      ),
    );
  }

  @Post('crm/rfm-segments/recompute')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.MARKETING_CAMPAIGN_MANAGE)
  async recomputeCrmRfmSegments(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const {
      metrics: _ignoredClientMetrics,
      items: _ignoredClientItems,
      ...safeBodyObj
    } = bodyObj;
    const actorHeaders = this.buildActorHeaders(user);

    let forwardedBody: Record<string, unknown> = {
      ...safeBodyObj,
      actorId: user.sub,
      actorEmail: user.email,
    };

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
      const afterObj = extractDataObject(upstream.body);
      await Promise.all([
        flushCustomerLoyaltyCaches(this.redis, { markBatchRfmRecompute: true }),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_CRM_RFM_RECOMPUTED',
          resourceType: 'customer_rfm_snapshot',
          resourceId: 'batch',
          beforeJsonb: null,
          afterJsonb: afterObj,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Post('crm/customers/:id/kol-vip-perk')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.MARKETING_HITL_APPROVE)
  async grantCustomerKolDiamondVipPerk(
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
      'nâng hạng đặc quyền VIP DIAMOND cho khách hàng',
    );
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
      const afterObj = extractDataObject(upstream.body);
      const resolvedNewTier = [
        afterObj?.loyaltyTier,
        afterObj?.tier,
        afterObj?.vipTier,
        bodyObj.loyaltyTier,
        'DIAMOND',
      ].find((v): v is string => typeof v === 'string' && v.trim().length > 0);
      await Promise.all([
        flushCustomerLoyaltyCaches(this.redis, {
          userId: id,
          newTier: resolvedNewTier ?? 'DIAMOND',
        }),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_KOL_VIP_PERK_GRANTED',
          resourceType: 'customer_loyalty_tier',
          resourceId: id,
          beforeJsonb: null,
          afterJsonb: afterObj,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Get('crm/customers/:id/loyalty')
  @RequireAnyPermission(
    Permission.MARKETING_CAMPAIGN_MANAGE,
    Permission.ORDER_READ,
  )
  async getAdminCustomerLoyalty(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertCrmCustomerReadAccess(user, correlationId);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.authCustomerUrl}/v1/admin/crm/customers/${encodeURIComponent(id)}/loyalty`,
      req,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      projectChatProofAndOrderByRole(
        sanitizeMarginGuardResponse(payload, user.roles),
        user.roles,
      ),
    );
  }

  @Get('crm/vip-lookup')
  @RequireAnyPermission(
    Permission.ORDER_MANAGE,
    Permission.ORDER_CREATE_POS,
    Permission.MARKETING_CAMPAIGN_MANAGE,
  )
  async lookupPosVipCustomer(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.authCustomerUrl}/v1/admin/crm/vip-lookup${qs ? `?${qs}` : ''}`,
      req,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }

  @Post('promotions/offer-wallet/mint')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.MARKETING_HITL_APPROVE)
  async mintAdminCustomerOfferWalletVoucher(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertSuperAdminWithMfa(
      user,
      correlationId,
      'phát hành phiếu Ví ưu đãi tiền mặt / chiến dịch cho khách hàng',
    );
    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/v1/promotions/internal/offer-wallet/mint`,
      req,
      body: bodyObj,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });
    if (upstream.ok) {
      await Promise.all([
        this.cacheInvalidation.invalidatePromotionsAndRevalidate(correlationId),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_OFFER_WALLET_VOUCHER_MINTED',
          resourceType: 'voucher_code_pool',
          resourceId: typeof bodyObj.userId === 'string' ? bodyObj.userId : null,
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

  @Post('crm/customers/:id/points-adjust')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.MARKETING_HITL_APPROVE)
  async adjustAdminCustomerLoyaltyPoints(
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
      const afterObj = extractDataObject(upstream.body);
      const rawBodyObj = asRecord(body);
      const linkedSessionId =
        typeof rawBodyObj?.sessionId === 'string' && rawBodyObj.sessionId.trim()
          ? rawBodyObj.sessionId.trim()
          : null;
      const resolvedNewTier = [
        afterObj?.loyaltyTier,
        afterObj?.tier,
        afterObj?.newTier,
        afterObj?.vipTier,
      ].find((v): v is string => typeof v === 'string' && v.trim().length > 0);
      await Promise.all([
        flushCustomerLoyaltyCaches(this.redis, {
          userId: id,
          newTier: resolvedNewTier ?? null,
        }),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_LOYALTY_POINTS_ADJUSTED',
          resourceType: 'loyalty_wallet',
          resourceId: id,
          beforeJsonb: null,
          afterJsonb: afterObj,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
          extraMetadata: {
            pointsDelta: parsed.data.pointsDelta,
            reason: parsed.data.reason,
          },
        }),
        ...(linkedSessionId && parsed.data.pointsDelta > 0
          ? [
              resolveAndDispatchCskhSupportEmailNonFatal(
                { config: this.config, proxy: this.proxy, redis: this.redis },
                {
                  sessionId: linkedSessionId,
                  correlationId,
                  eventType: 'COMPENSATION_GRANTED',
                  customerUserId: id,
                  agentName: user.email,
                  loyaltyPoints: parsed.data.pointsDelta,
                  discountLabel: `+${parsed.data.pointsDelta.toLocaleString('vi-VN')} điểm thưởng Loyalty`,
                  messagePreview: parsed.data.reason.slice(0, 280),
                },
              ).then(() => undefined),
            ]
          : []),
      ]);
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(payload, user.roles),
    );
  }
}
