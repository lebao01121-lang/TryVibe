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
  ADMIN_PORTAL_ROLES,
  canForceDeleteActiveAsset,
  createApiErrorResponse,
  createApiResponse,
  ErrorCode,
  HERO_VIDEO_MAX_SIZE_BYTES,
  MarketingAuditAction,
  Permission,
  Portal,
  Role,
  type ApiResponse,
  type AuthPermissionsUpdatedEventPayload,
  type CatalogSkuDirectoryItemDto,
  type JwtAccessPayload,
} from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import type { Request, Response } from 'express';
import {
  CacheInvalidationService,
  type RevalidationResult,
} from '../common/cache-invalidation.service';
import {
  collectRawRequestBody,
  HttpProxyService,
  MAX_MEDIA_VIDEO_UPLOAD_BYTES,
  type ProxyResponseResult,
} from '../common/http-proxy.service';
import { BffRedisService } from '../common/redis.service';
import { enrichOrdersPayloadWithTaxBadges } from './admin-order-tax-enrichment.helper';
import {
  buildCanonicalQueryString,
  redactBffLayer5Fields,
} from '../common/sanitize';
import { BFF_CONFIG_TOKEN, type BffConfig } from '../config/env';
import {
  RealtimeGateway,
  RootRealtimeGateway,
} from '../realtime/realtime.gateway';
import { AuditLoggerService } from '../security/audit-logger.service';
import {
  CurrentUser,
  RequireAnyPermission,
  RequirePermissions,
} from '../security/auth-types';
import { AdminPortalGuard, JwtAuthGuard } from '../security/guards';
import { projectChatProofAndOrderByRole } from '../common/pii-projection';

export interface AdminLedgerModuleSkeleton {
  key: string;
  label: string;
  boundedContext: string;
  status: 'active' | 'degraded';
  pendingItems: number;
}

export interface AdminOverviewLiveMetrics {
  pendingSubmissions: number;
  lowStockSkus: number;
  outOfStockSkus: number;
  activeReservations: number;
  pendingAiDraftPos: number;
  totalOrders: number;
  pendingOrders: number;
  latePaymentAlerts: number;
  pendingRmas: number;
  totalRevenueVnd: number;
}

export interface AdminOverviewDto {
  portal: typeof Portal.ADMIN_PORTAL;
  phase: 'v3.1.0 / Production Ready';
  actor: {
    id: string;
    email: string;
    roles: readonly Role[];
    mfaVerified: boolean;
  };
  rbac: {
    allowedRoles: readonly Role[];
    blockedRoles: readonly string[];
    twoFactorRequired: boolean;
    costPricePermissionRequired: readonly string[];
  };
  aiGovernance: {
    draftStatusLock: 'NHAP_AI';
    autoAttachAsTryOnGarment: false;
    requiresHumanApproval: true;
  };
  liveMetrics: AdminOverviewLiveMetrics;
  ledger: {
    title: string;
    modules: AdminLedgerModuleSkeleton[];
  };
  generatedAt: string;
}

function extractDataArray(body: unknown): Record<string, unknown>[] {
  if (!body || typeof body !== 'object') {
    return [];
  }
  const rec = body as Record<string, unknown>;
  const root = rec.data !== undefined ? rec.data : body;
  if (Array.isArray(root)) {
    return root.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'));
  }
  if (root && typeof root === 'object') {
    const items = (root as Record<string, unknown>).items;
    if (Array.isArray(items)) {
      return items.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'));
    }
  }
  return [];
}

function toSafeInt(value: unknown): number {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.round(num) : 0;
}

function extractDataObject(body: unknown): Record<string, unknown> | null {
  if (!body || typeof body !== 'object') {
    return null;
  }
  const rec = body as Record<string, unknown>;
  if (rec.data && typeof rec.data === 'object' && !Array.isArray(rec.data)) {
    return rec.data as Record<string, unknown>;
  }
  return Array.isArray(body) ? null : rec;
}

function attachRevalidationMeta(
  body: unknown,
  revalidation: RevalidationResult | null,
): unknown {
  if (!revalidation || !body || typeof body !== 'object' || Array.isArray(body)) {
    return body;
  }
  const rec = body as Record<string, unknown>;
  const existingMeta =
    rec.meta && typeof rec.meta === 'object' && !Array.isArray(rec.meta)
      ? (rec.meta as Record<string, unknown>)
      : {};
  return {
    ...rec,
    meta: {
      ...existingMeta,
      revalidation,
    },
  };
}

const ADMIN_UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function enrichAdminReviewSentimentEnvelope(payload: unknown): unknown {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return payload;
  }
  const root = payload as Record<string, unknown>;
  const dataRec =
    root.data && typeof root.data === 'object' && !Array.isArray(root.data)
      ? (root.data as Record<string, unknown>)
      : null;
  const target = dataRec ?? root;
  if (!Array.isArray(target.reviews)) {
    return payload;
  }

  let positiveCount = 0;
  let neutralCount = 0;
  let negativeCount = 0;
  let scoreSum = 0;
  let totalScored = 0;

  const reviews = target.reviews.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return entry;
    }
    const rec = entry as Record<string, unknown>;
    const rawScore = rec.sentimentScore ?? rec.diemCamXucNlp;
    const numericScore =
      rawScore !== null && rawScore !== undefined && Number.isFinite(Number(rawScore))
        ? Number(rawScore)
        : null;

    let sentimentLabel: 'POSITIVE' | 'NEUTRAL' | 'NEGATIVE' = 'NEUTRAL';
    if (typeof rec.sentimentLabel === 'string') {
      const upper = rec.sentimentLabel.trim().toUpperCase();
      if (upper === 'POSITIVE' || upper === 'NEUTRAL' || upper === 'NEGATIVE') {
        sentimentLabel = upper;
      }
    } else if (numericScore !== null) {
      sentimentLabel =
        numericScore >= 0.2 ? 'POSITIVE' : numericScore <= -0.2 ? 'NEGATIVE' : 'NEUTRAL';
    }

    if (sentimentLabel === 'POSITIVE') positiveCount += 1;
    else if (sentimentLabel === 'NEGATIVE') negativeCount += 1;
    else neutralCount += 1;

    if (numericScore !== null) {
      scoreSum += numericScore;
      totalScored += 1;
    }

    return {
      ...rec,
      sentimentScore: numericScore,
      diemCamXucNlp: numericScore,
      sentimentLabel,
    };
  });

  const total = reviews.length;
  const positivePct = total > 0 ? Math.round((positiveCount / total) * 100) : 0;
  const negativePct = total > 0 ? Math.round((negativeCount / total) * 100) : 0;
  const neutralPct = total > 0 ? Math.max(0, 100 - positivePct - negativePct) : 0;
  const averageSentimentScore =
    totalScored > 0 ? Math.round((scoreSum / totalScored) * 1000) / 1000 : 0;

  const existingSummary =
    target.sentimentSummary &&
    typeof target.sentimentSummary === 'object' &&
    !Array.isArray(target.sentimentSummary)
      ? (target.sentimentSummary as Record<string, unknown>)
      : null;

  const sentimentSummary = {
    positiveCount,
    neutralCount,
    negativeCount,
    positivePct,
    neutralPct,
    negativePct,
    averageSentimentScore,
    totalScored,
    ...(existingSummary ?? {}),
  };

  if (dataRec) {
    return {
      ...root,
      data: {
        ...dataRec,
        reviews,
        sentimentSummary,
      },
    };
  }

  return {
    ...root,
    reviews,
    sentimentSummary,
  };
}

export interface StorefrontRevalidateWebhookParams {
  slug?: string | null;
  paths?: string[];
  tags?: string[];
  storefrontUrl?: string;
  secret?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * Non-fatal fire-and-forget Next.js On-Demand ISR webhook helper.
 * Always catches network/timeout errors silently so Admin catalog mutations never fail if Storefront is down.
 */
export async function triggerStorefrontRevalidateNonFatal(
  params: StorefrontRevalidateWebhookParams,
): Promise<boolean> {
  const baseUrl = (
    params.storefrontUrl?.trim() ||
    process.env.STOREFRONT_INTERNAL_URL?.trim() ||
    process.env.STOREFRONT_URL?.trim() ||
    'http://127.0.0.1:3000'
  ).replace(/\/+$/, '');
  const secret =
    params.secret?.trim() ||
    process.env.REVALIDATE_SECRET?.trim() ||
    process.env.INTERNAL_SERVICE_SECRET?.trim() ||
    '';

  if (!secret) {
    return false;
  }

  const cleanSlug = params.slug?.trim() || undefined;
  const paths = Array.from(
    new Set([
      '/',
      '/bo-suu-tap',
      ...(cleanSlug ? [`/san-pham/${cleanSlug}`] : []),
      ...(params.paths ?? []),
    ]),
  );
  const tags = Array.from(
    new Set([
      'storefront',
      'catalog',
      'collections',
      'products',
      'rack',
      ...(cleanSlug ? [`product:${cleanSlug}`] : []),
      ...(params.tags ?? []),
    ]),
  );

  const fetchFn = params.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    return false;
  }

  try {
    const res = await fetchFn(`${baseUrl}/api/revalidate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-revalidate-secret': secret,
      },
      body: JSON.stringify({
        ...(cleanSlug ? { slug: cleanSlug } : {}),
        paths,
        tags,
      }),
      signal: AbortSignal.timeout(params.timeoutMs ?? 2500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

@Controller(['api/v1/admin', 'bff/v1/admin'])
@UseGuards(JwtAuthGuard, AdminPortalGuard)
export class AdminBffController {
  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
    @Inject(CacheInvalidationService)
    private readonly cacheInvalidation: CacheInvalidationService,
    @Inject(BffRedisService) private readonly redis: BffRedisService,
    @Inject(AuditLoggerService) private readonly audit: AuditLoggerService,
    @Optional()
    @Inject(RealtimeGateway)
    private readonly realtimeGateway?: RealtimeGateway,
    @Optional()
    @Inject(RootRealtimeGateway)
    private readonly rootRealtimeGateway?: RootRealtimeGateway,
  ) {}

  private broadcastAuthPermissionsUpdated(
    payload: AuthPermissionsUpdatedEventPayload,
  ): void {
    this.realtimeGateway?.emitAuthPermissionsUpdated(payload);
    this.rootRealtimeGateway?.emitAuthPermissionsUpdated(payload);
  }

  @Get('overview')
  async getOverview(
    @Req() req: Request,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<ApiResponse<AdminOverviewDto>> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const overviewTimeoutMs = 2000;
    const isSuperAdmin = user.roles.includes(Role.SUPER_ADMIN);
    const actorHeaders = { 'x-user-id': user.sub };

    const safeGet = async (url: string, forwardReq = false) => {
      try {
        return await this.proxy.request({
          method: 'GET',
          url,
          req: forwardReq ? req : undefined,
          correlationId,
          timeoutMs: overviewTimeoutMs,
          extraHeaders: actorHeaders,
        });
      } catch {
        return null;
      }
    };

    const [
      inventoryOpsRes,
      orderMetricsRes,
      pnlSourceRes,
      kpiCountsRes,
      mediaListRes,
      campaignRes,
      usersRes,
    ] = await Promise.all([
      safeGet(`${this.config.inventoryServiceUrl}/v1/inventory/ops/summary`),
      safeGet(`${this.config.orderRmaServiceUrl}/v1/admin/orders/ops-metrics`),
      safeGet(`${this.config.orderRmaServiceUrl}/v1/orders/reports/pnl-source`),
      safeGet(`${this.config.orderRmaServiceUrl}/v1/admin/kpi-counts`),
      safeGet(`${this.config.upstreams.mediaPipelineUrl}/v1/media?limit=100`),
      safeGet(`${this.config.upstreams.catalogLookbookUrl}/v1/catalog/homepage-campaign`),
      isSuperAdmin
        ? safeGet(`${this.config.upstreams.authCustomerUrl}/v1/users?limit=100`, true)
        : Promise.resolve(null),
    ]);

    const catalogOk = Boolean(campaignRes?.ok);
    const pendingSubmissions = 0;

    const inventoryOk = Boolean(inventoryOpsRes?.ok);
    const invSummary = inventoryOk ? extractDataObject(inventoryOpsRes?.body) : null;
    const lowStockSkus = toSafeInt(invSummary?.lowStockCount);
    const outOfStockSkus = toSafeInt(invSummary?.outOfStockCount);
    const activeReservations = toSafeInt(invSummary?.activeReservationsCount);
    const pendingAiDraftPos = toSafeInt(invSummary?.pendingAiDraftPosCount);

    const orderMetricsOk = Boolean(orderMetricsRes?.ok);
    const orderMetrics = orderMetricsOk ? extractDataObject(orderMetricsRes?.body) : null;
    const pnlSourceOk = Boolean(pnlSourceRes?.ok);
    const pnlSource = pnlSourceOk ? extractDataObject(pnlSourceRes?.body) : null;
    const kpiCountsObj = kpiCountsRes?.ok ? extractDataObject(kpiCountsRes.body) : null;
    const kpiCountsOk = Boolean(
      kpiCountsRes?.ok &&
        kpiCountsObj &&
        (kpiCountsObj.totalOrders !== undefined ||
          kpiCountsObj.pendingOrders !== undefined ||
          kpiCountsObj.pendingRmas !== undefined),
    );

    let fallbackOrdersRes: ProxyResponseResult | null = null;
    let fallbackRmaRes: ProxyResponseResult | null = null;
    if (!kpiCountsOk) {
      [fallbackOrdersRes, fallbackRmaRes] = await Promise.all([
        safeGet(`${this.config.orderRmaServiceUrl}/v1/admin/orders?page=1&limit=20`),
        safeGet(`${this.config.orderRmaServiceUrl}/v1/admin/rma?page=1&limit=20`),
      ]);
    }

    const totalOrders = toSafeInt(
      kpiCountsObj?.totalOrders ?? pnlSource?.totalOrderCount ?? orderMetrics?.totalOrders,
    );
    const latePaymentAlerts = toSafeInt(
      kpiCountsObj?.latePaymentAlerts ?? orderMetrics?.latePaymentAlertsCount,
    );
    const totalRevenueVnd = toSafeInt(
      pnlSource?.gmvVnd ?? kpiCountsObj?.totalRevenueVnd ?? orderMetrics?.totalRevenueVnd,
    );

    const ordersListOk = Boolean(fallbackOrdersRes?.ok);
    const ordersList = ordersListOk ? extractDataArray(fallbackOrdersRes?.body) : [];
    const actionableOrderStatuses = new Set([
      'AWAITING_PAYMENT',
      'CONFIRMED',
      'PACKING',
      'LATE_PAYMENT_NEEDS_REFUND',
    ]);
    const pendingOrders = kpiCountsOk
      ? toSafeInt(kpiCountsObj?.pendingOrders)
      : ordersListOk
        ? ordersList.filter((ord) =>
            actionableOrderStatuses.has(String(ord.status ?? '').toUpperCase()),
          ).length
        : latePaymentAlerts;

    const rmaListOk = Boolean(fallbackRmaRes?.ok);
    const rmaList = rmaListOk ? extractDataArray(fallbackRmaRes?.body) : [];
    const closedRmaStatuses = new Set(['COMPLETED', 'REJECTED', 'CANCELLED', 'REFUNDED']);
    const pendingRmas = kpiCountsOk
      ? toSafeInt(kpiCountsObj?.pendingRmas)
      : rmaListOk
        ? rmaList.filter(
            (rma) => !closedRmaStatuses.has(String(rma.status ?? '').toUpperCase()),
          ).length
        : 0;

    const orderRmaOk = kpiCountsOk || orderMetricsOk || ordersListOk || rmaListOk;

    const mediaOk = Boolean(mediaListRes?.ok);
    const mediaList = mediaOk ? extractDataArray(mediaListRes?.body) : [];
    const pendingMediaAssets = mediaOk
      ? mediaList.filter((asset) => {
          const st = String(asset.status ?? '').toUpperCase();
          return st === 'PENDING' || st === 'PROCESSING' || st === 'UPLOADING';
        }).length
      : 0;

    const campaignOk = Boolean(campaignRes?.ok);
    const campaignObj = campaignOk ? extractDataObject(campaignRes?.body) : null;
    const campaignPending = campaignOk && campaignObj ? 0 : 1;

    const iamUsers = usersRes?.ok ? extractDataArray(usersRes.body) : [];
    const lockedOrPendingUsers = iamUsers.filter((u) => {
      const st = String(u.status ?? '').toUpperCase();
      return st === 'LOCKED' || st === 'PENDING';
    }).length;

    const payload: AdminOverviewDto = {
      portal: Portal.ADMIN_PORTAL,
      phase: 'v3.1.0 / Production Ready',
      actor: {
        id: user.sub,
        email: user.email,
        roles: user.roles,
        mfaVerified: user.mfaVerified,
      },
      rbac: {
        allowedRoles: [...ADMIN_PORTAL_ROLES],
        blockedRoles: ['CUSTOMER', 'SUPPLIER'],
        twoFactorRequired: true,
        costPricePermissionRequired: [
          Permission.FINANCE_COST_PRICE_READ,
          Permission.PROCUREMENT_COST_PRICE_READ,
        ],
      },
      aiGovernance: {
        draftStatusLock: 'NHAP_AI',
        autoAttachAsTryOnGarment: false,
        requiresHumanApproval: true,
      },
      liveMetrics: {
        pendingSubmissions,
        lowStockSkus,
        outOfStockSkus,
        activeReservations,
        pendingAiDraftPos,
        totalOrders,
        pendingOrders,
        latePaymentAlerts,
        pendingRmas,
        totalRevenueVnd,
      },
      ledger: {
        title: 'Sổ Cái Điều Hành — Fashion Atelier Platform v3.1.0',
        modules: [
          {
            key: 'iam-rbac-audit',
            label: 'IAM, RBAC 6 vai trò, 2FA & Nhật ký Kiểm toán',
            boundedContext: 'auth-customer',
            status: 'active',
            pendingItems: lockedOrPendingUsers,
          },
          {
            key: 'catalog-lookbook',
            label: 'Danh mục SPU / SKU & Bộ sưu tập',
            boundedContext: 'catalog-lookbook',
            status: catalogOk ? 'active' : 'degraded',
            pendingItems: pendingSubmissions,
          },
          {
            key: 'media-pipeline',
            label: 'Dual Media Studio (2:3 Alpha & 3:4 Flat-Lay) + Anchor Calibrator',
            boundedContext: 'media-pipeline',
            status: mediaOk ? 'active' : 'degraded',
            pendingItems: pendingMediaAssets,
          },
          {
            key: 'homepage-campaign',
            label: 'Chiến dịch Trang chủ & On-Demand ISR',
            boundedContext: 'catalog-lookbook',
            status: campaignOk ? 'active' : 'degraded',
            pendingItems: campaignPending,
          },
          {
            key: 'inventory-procurement',
            label: 'Tồn kho đa kho & Giữ chỗ 15 phút (Inventory Ledger)',
            boundedContext: 'inventory',
            status: inventoryOk ? 'active' : 'degraded',
            pendingItems: lowStockSkus + outOfStockSkus + pendingAiDraftPos,
          },
          {
            key: 'order-rma',
            label: 'Đơn hàng Saga & Đổi Size RMA',
            boundedContext: 'order-rma',
            status: orderRmaOk ? 'active' : 'degraded',
            pendingItems: pendingOrders + pendingRmas,
          },
          {
            key: 'mcp-copilot',
            label: 'AI Copilot (Human-in-the-Loop)',
            boundedContext: 'mcp-copilot',
            status: inventoryOk ? 'active' : 'degraded',
            pendingItems: pendingAiDraftPos,
          },
        ],
      },
      generatedAt: new Date().toISOString(),
    };

    return createApiResponse(payload, {
      correlationId,
      service: this.config.serviceName,
    });
  }

  // ============================================================================
  // IAM, RBAC & Audit Logs (proxied to auth-customer)
  // ============================================================================

  @Get('users')
  @RequirePermissions(Permission.ADMIN_RBAC_MANAGE)
  async listUsers(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.authCustomerUrl}/v1/users${qs ? `?${qs}` : ''}`,
      req,
    });
    this.proxy.sendProxyResponse(res, upstream);
  }

  @Patch('users/:id/roles')
  @RequirePermissions(Permission.ADMIN_RBAC_MANAGE)
  async updateUserRoles(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const upstream = await this.proxy.request({
      method: 'PATCH',
      url: `${this.config.upstreams.authCustomerUrl}/v1/users/${encodeURIComponent(id)}/roles`,
      req,
      body,
    });
    if (upstream.ok) {
      const dataObj = extractDataObject(upstream.body);
      const roles = Array.isArray(dataObj?.roles)
        ? dataObj.roles.filter((r): r is Role => typeof r === 'string')
        : undefined;
      const permissionVersion =
        typeof dataObj?.permissionVersion === 'number' &&
        Number.isFinite(dataObj.permissionVersion)
          ? dataObj.permissionVersion
          : undefined;
      this.broadcastAuthPermissionsUpdated({
        userId: id.trim(),
        ...(roles ? { roles } : {}),
        ...(permissionVersion !== undefined ? { permissionVersion } : {}),
        reason: 'ROLES_UPDATED',
        updatedAt: new Date().toISOString(),
      });
    }
    this.proxy.sendProxyResponse(res, upstream);
  }

  @Patch('users/:id/status')
  @RequirePermissions(Permission.ADMIN_RBAC_MANAGE)
  async updateUserStatus(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const upstream = await this.proxy.request({
      method: 'PATCH',
      url: `${this.config.upstreams.authCustomerUrl}/v1/users/${encodeURIComponent(id)}/status`,
      req,
      body,
    });
    if (upstream.ok) {
      const dataObj = extractDataObject(upstream.body);
      const rawReqStatus =
        body && typeof body === 'object' && !Array.isArray(body)
          ? (body as Record<string, unknown>).status
          : undefined;
      const status =
        typeof dataObj?.status === 'string' && dataObj.status.trim()
          ? dataObj.status.trim()
          : typeof rawReqStatus === 'string' && rawReqStatus.trim()
            ? rawReqStatus.trim()
            : undefined;
      const permissionVersion =
        typeof dataObj?.permissionVersion === 'number' &&
        Number.isFinite(dataObj.permissionVersion)
          ? dataObj.permissionVersion
          : undefined;
      this.broadcastAuthPermissionsUpdated({
        userId: id.trim(),
        ...(status ? { status } : {}),
        ...(permissionVersion !== undefined ? { permissionVersion } : {}),
        reason: 'STATUS_UPDATED',
        updatedAt: new Date().toISOString(),
      });
    }
    this.proxy.sendProxyResponse(res, upstream);
  }

  @Get('roles')
  @RequirePermissions(Permission.ADMIN_RBAC_MANAGE)
  async listRoles(@Req() req: Request, @Res() res: Response): Promise<void> {
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.authCustomerUrl}/v1/roles`,
      req,
    });
    this.proxy.sendProxyResponse(res, upstream);
  }

  @Put('roles/:id/permissions')
  @RequirePermissions(Permission.ADMIN_RBAC_MANAGE)
  async updateRolePermissions(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const upstream = await this.proxy.request({
      method: 'PUT',
      url: `${this.config.upstreams.authCustomerUrl}/v1/roles/${encodeURIComponent(id)}/permissions`,
      req,
      body,
    });
    if (upstream.ok) {
      this.broadcastAuthPermissionsUpdated({
        roleId: id.trim(),
        reason: 'ROLE_PERMISSIONS_UPDATED',
        updatedAt: new Date().toISOString(),
      });
    }
    this.proxy.sendProxyResponse(res, upstream);
  }

  @Get('audit-logs')
  @RequirePermissions(Permission.ADMIN_AUDIT_READ)
  async listAuditLogs(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.authCustomerUrl}/v1/audit-logs${qs ? `?${qs}` : ''}`,
      req,
    });
    this.proxy.sendProxyResponse(res, upstream);
  }

  @Get('audit-logs/verify-chain')
  @RequirePermissions(Permission.ADMIN_AUDIT_READ)
  async verifyAuditLogChain(
    @Query('limit') limit: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const qs = buildCanonicalQueryString({
      ...(limit !== undefined && String(limit).trim().length > 0 ? { limit } : {}),
    });
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.authCustomerUrl}/v1/audit-logs/verify-chain${qs ? `?${qs}` : ''}`,
      req,
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream);
  }

  // ============================================================================
  // Homepage Campaign CMS (SUPER_ADMIN & CATALOG_AI_OPERATOR)
  // ============================================================================

  @Get('homepage-campaign')
  @RequirePermissions(Permission.CATALOG_PRODUCT_WRITE)
  async getHomepageCampaign(
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/homepage-campaign`,
      req,
      extraHeaders: { 'x-user-id': user.sub },
    });
    this.proxy.sendProxyResponse(res, upstream);
  }

  @Put('homepage-campaign')
  @RequirePermissions(Permission.CATALOG_PRODUCT_WRITE)
  async updateHomepageCampaign(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);

    const beforeRes = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/homepage-campaign`,
      req,
      correlationId,
      timeoutMs: 3000,
      extraHeaders: { 'x-user-id': user.sub },
    });
    const beforeJsonb = beforeRes.ok ? extractDataObject(beforeRes.body) : null;

    const upstream = await this.proxy.request({
      method: 'PUT',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/homepage-campaign`,
      req,
      body,
      correlationId,
      extraHeaders: { 'x-user-id': user.sub },
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const afterJsonb = extractDataObject(upstream.body);
      const resourceId =
        typeof afterJsonb?.id === 'string'
          ? afterJsonb.id
          : typeof beforeJsonb?.id === 'string'
            ? beforeJsonb.id
            : 'homepage_campaign_active';

      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateAndRevalidate(
          ['storefront', 'bootstrap'],
          ['/'],
          correlationId,
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'HOMEPAGE_CAMPAIGN_UPDATED',
          resourceType: 'homepage_campaign',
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
      attachRevalidationMeta(payload, revalidation),
    );
  }

  // ============================================================================
  // Catalog SPU / SKU Matrix & Partner Submissions (with Layer 5 Redaction)
  // ============================================================================

  @Get('categories')
  @RequirePermissions(Permission.CATALOG_PRODUCT_READ)
  async listCategories(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/categories${qs ? `?${qs}` : ''}`,
      req,
    });
    this.proxy.sendProxyResponse(res, upstream);
  }

  @Get('catalog/sku-directory')
  @RequireAnyPermission(
    Permission.CATALOG_PRODUCT_READ,
    Permission.INVENTORY_STOCK_READ,
    Permission.INVENTORY_PO_READ,
  )
  async getCatalogSkuDirectory(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId((req.headers ?? {}) as HeaderBag);
    const rawSearch =
      typeof query?.q === 'string'
        ? query.q.trim()
        : typeof query?.search === 'string'
          ? query.search.trim()
          : '';
    const includeArchived =
      query?.includeArchived === true ||
      String(query?.includeArchived ?? '').toLowerCase() === 'true';

    const pageSize = 100;
    const fetchCatalogPage = (page: number) => {
      const qs = buildCanonicalQueryString({
        page,
        pageSize,
        includeArchived: includeArchived ? 'true' : undefined,
        ...(rawSearch ? { q: rawSearch } : {}),
      });
      return this.proxy.request({
        method: 'GET',
        url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/admin/products?${qs}`,
        req,
        correlationId,
        extraHeaders: this.buildAdminInternalActorHeaders(user, correlationId),
      });
    };

    const firstRes = await fetchCatalogPage(1);
    res.setHeader('Cache-Control', 'no-store');
    if (!firstRes.ok) {
      this.proxy.sendProxyResponse(res, firstRes, (payload) =>
        redactBffLayer5Fields(payload, user.roles, user.permissions),
      );
      return;
    }

    const firstDataObj = extractDataObject(firstRes.body);
    const allProducts: Record<string, unknown>[] = [...extractDataArray(firstRes.body)];
    const rawTotalPages = Number(
      firstDataObj?.totalPages ??
        (firstDataObj?.pagination as Record<string, unknown> | undefined)?.totalPages ??
        (typeof firstDataObj?.total === 'number'
          ? Math.ceil(firstDataObj.total / pageSize)
          : 1),
    );
    const totalPages = Math.min(25, Math.max(1, Number.isFinite(rawTotalPages) ? rawTotalPages : 1));
    if (totalPages > 1) {
      const extraPages = await Promise.all(
        Array.from({ length: totalPages - 1 }, (_, i) => fetchCatalogPage(i + 2)),
      );
      for (const pageRes of extraPages) {
        if (pageRes.ok) {
          allProducts.push(...extractDataArray(pageRes.body));
        }
      }
    }

    const seenSkuIds = new Set<string>();
    const items: CatalogSkuDirectoryItemDto[] = [];
    for (const prod of allProducts) {
      const productId = typeof prod.id === 'string' ? prod.id.trim() : '';
      const productName = typeof prod.name === 'string' ? prod.name.trim() : '';
      const productStatus = typeof prod.status === 'string' ? prod.status.trim().toUpperCase() : undefined;
      if (!productId || !productName) continue;
      if (!includeArchived && productStatus === 'ARCHIVED') continue;

      const productSlug = typeof prod.slug === 'string' && prod.slug.trim() ? prod.slug.trim() : undefined;
      const productThumb =
        (typeof prod.thumbnailUrl === 'string' && prod.thumbnailUrl.trim()) ||
        (typeof prod.coverImageUrl === 'string' && prod.coverImageUrl.trim()) ||
        null;
      const productFallbackPrice = Math.max(
        0,
        Math.round(Number(prod.salePriceVnd ?? prod.basePriceVnd ?? 0) || 0),
      );

      const variants = Array.isArray(prod.variants) ? prod.variants : [];
      for (const rawVar of variants) {
        if (!rawVar || typeof rawVar !== 'object') continue;
        const variant = rawVar as Record<string, unknown>;
        const variantId = typeof variant.id === 'string' && variant.id.trim() ? variant.id.trim() : undefined;
        const colorName =
          typeof variant.colorName === 'string' && variant.colorName.trim()
            ? variant.colorName.trim()
            : 'Mặc định';
        const colorHex =
          typeof variant.colorHex === 'string' && variant.colorHex.trim()
            ? variant.colorHex.trim()
            : null;
        const variantThumb =
          (typeof variant.lookbookMainUrl === 'string' && variant.lookbookMainUrl.trim()) ||
          (typeof variant.rackFrontUrl === 'string' && variant.rackFrontUrl.trim()) ||
          (typeof variant.tryonFlatPreviewUrl === 'string' && variant.tryonFlatPreviewUrl.trim()) ||
          productThumb;

        const skus = Array.isArray(variant.skus) ? variant.skus : [];
        for (const rawSku of skus) {
          if (!rawSku || typeof rawSku !== 'object') continue;
          const sku = rawSku as Record<string, unknown>;
          const skuId = typeof sku.id === 'string' ? sku.id.trim() : '';
          const skuCode = typeof sku.skuCode === 'string' ? sku.skuCode.trim() : '';
          const sizeCode =
            typeof sku.sizeCode === 'string' && sku.sizeCode.trim()
              ? sku.sizeCode.trim()
              : 'FREE';
          if (!skuId || !skuCode || seenSkuIds.has(skuId)) continue;
          seenSkuIds.add(skuId);

          const rawPrice = Number(sku.salePriceVnd ?? sku.basePriceVnd ?? productFallbackPrice);
          const retailPriceVnd =
            Number.isFinite(rawPrice) && rawPrice >= 0 ? Math.round(rawPrice) : productFallbackPrice;

          items.push({
            skuId,
            skuCode,
            productId,
            ...(productSlug ? { productSlug } : {}),
            productName,
            ...(variantId ? { variantId } : {}),
            colorName,
            colorHex:
              typeof sku.colorHex === 'string' && sku.colorHex.trim()
                ? sku.colorHex.trim()
                : colorHex,
            sizeCode,
            thumbnailUrl: variantThumb,
            retailPriceVnd,
            ...(productStatus ? { status: productStatus } : {}),
            ...(typeof sku.inStock === 'boolean' ? { inStock: sku.inStock } : {}),
          });
        }
      }
    }

    res.status(HttpStatus.OK).json(
      createApiResponse(
        { items, total: items.length },
        { correlationId, service: this.config.serviceName },
      ),
    );
  }

  @Get('products')
  @RequirePermissions(Permission.CATALOG_PRODUCT_READ)
  async listProducts(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/admin/products${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: { 'x-user-id': user.sub },
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles, user.permissions),
    );
  }

  @Get('products/:productId/reviews')
  @RequireAnyPermission(Permission.CATALOG_PRODUCT_READ, Permission.ORDER_READ)
  async listProductReviews(
    @Param('productId') productId: string,
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await this.proxyAdminProductReviews(productId, query, req, res, user);
  }

  @Get('catalog/products/:productId/reviews')
  @RequireAnyPermission(Permission.CATALOG_PRODUCT_READ, Permission.ORDER_READ)
  async listCatalogProductReviewsAlias(
    @Param('productId') productId: string,
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await this.proxyAdminProductReviews(productId, query, req, res, user);
  }

  private async proxyAdminProductReviews(
    productIdOrSlug: string,
    query: Record<string, unknown>,
    req: Request,
    res: Response,
    user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const trimmed = (productIdOrSlug || '').trim();
    if (!trimmed) {
      res.status(400).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Thiếu mã hoặc slug sản phẩm.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    let resolvedId = trimmed;
    if (!ADMIN_UUID_REGEX.test(trimmed)) {
      const prodRes = await this.proxy.request({
        method: 'GET',
        url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/products/${encodeURIComponent(trimmed)}`,
        req,
        correlationId,
        timeoutMs: 3000,
        extraHeaders: { 'x-user-id': user.sub },
      });
      const prodObj = prodRes.ok ? extractDataObject(prodRes.body) : null;
      if (!prodObj || typeof prodObj.id !== 'string' || !ADMIN_UUID_REGEX.test(prodObj.id)) {
        res.status(404).json(
          createApiErrorResponse(
            ErrorCode.NOT_FOUND,
            `Không tìm thấy sản phẩm "${trimmed}".`,
            undefined,
            { correlationId, service: this.config.serviceName },
          ),
        );
        return;
      }
      resolvedId = prodObj.id;
    }

    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.notifyReviewServiceUrl}/v1/reviews/products/${encodeURIComponent(resolvedId)}${qs ? `?${qs}` : ''}`,
      req,
      correlationId,
      timeoutMs: 3000,
      extraHeaders: { 'x-user-id': user.sub },
    });

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(enrichAdminReviewSentimentEnvelope(payload), user.roles, user.permissions),
    );
  }

  @Get('products/:id')
  @RequirePermissions(Permission.CATALOG_PRODUCT_READ)
  async getProductById(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/admin/products/${encodeURIComponent(id)}`,
      req,
      extraHeaders: { 'x-user-id': user.sub },
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles, user.permissions),
    );
  }

  @Post('products')
  @RequirePermissions(Permission.CATALOG_PRODUCT_WRITE)
  async createProduct(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/admin/products`,
      req,
      body,
      correlationId,
      extraHeaders: { 'x-user-id': user.sub },
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      const resourceId = typeof afterObj?.id === 'string' ? afterObj.id : null;
      const slug = typeof afterObj?.slug === 'string' ? afterObj.slug : null;
      const [revalResult] = await Promise.all([
        this.revalidateCatalogMutationNonFatal(slug, correlationId),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_PRODUCT_CREATED',
          resourceType: 'product',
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
      attachRevalidationMeta(redactBffLayer5Fields(payload, user.roles, user.permissions), revalidation),
    );
  }

  @Post('products/:id/publish')
  @RequirePermissions(Permission.CATALOG_PRODUCT_WRITE)
  async publishProduct(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/admin/products/${encodeURIComponent(id)}/publish`,
      req,
      body: {},
      correlationId,
      extraHeaders: { 'x-user-id': user.sub },
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const afterJsonb = extractDataObject(upstream.body);
      const slug = typeof afterJsonb?.slug === 'string' ? afterJsonb.slug : null;
      const [revalResult] = await Promise.all([
        this.revalidateCatalogMutationNonFatal(slug, correlationId),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_PRODUCT_PUBLISHED',
          resourceType: 'product',
          resourceId: id,
          afterJsonb,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
      revalidation = revalResult;
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      attachRevalidationMeta(redactBffLayer5Fields(payload, user.roles, user.permissions), revalidation),
    );
  }

  @Patch('products/:id')
  @RequirePermissions(Permission.CATALOG_PRODUCT_WRITE)
  async updateProduct(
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
      extraHeaders: { 'x-user-id': user.sub },
    });
    const beforeJsonb = beforeRes.ok ? extractDataObject(beforeRes.body) : null;

    const upstream = await this.proxy.request({
      method: 'PATCH',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/admin/products/${encodeURIComponent(id)}`,
      req,
      body,
      correlationId,
      extraHeaders: { 'x-user-id': user.sub },
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const afterJsonb = extractDataObject(upstream.body);
      const slug =
        typeof afterJsonb?.slug === 'string'
          ? afterJsonb.slug
          : typeof beforeJsonb?.slug === 'string'
            ? beforeJsonb.slug
            : null;

      const [revalResult] = await Promise.all([
        this.revalidateCatalogMutationNonFatal(slug, correlationId),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_PRODUCT_UPDATED',
          resourceType: 'product',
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
      attachRevalidationMeta(redactBffLayer5Fields(payload, user.roles, user.permissions), revalidation),
    );
  }

  @Patch('skus/:id')
  @RequirePermissions(Permission.CATALOG_PRODUCT_WRITE)
  async updateSku(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const { sku: beforeJsonb, productSlug } = await this.findSkuBeforeSnapshot(
      id,
      req,
      correlationId,
      user.sub,
    );

    const upstream = await this.proxy.request({
      method: 'PATCH',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/admin/skus/${encodeURIComponent(id)}`,
      req,
      body,
      correlationId,
      extraHeaders: { 'x-user-id': user.sub },
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const afterJsonb = extractDataObject(upstream.body);
      let effectiveSlug =
        (typeof afterJsonb?.productSlug === 'string' && afterJsonb.productSlug.trim()) ||
        (typeof afterJsonb?.slug === 'string' && afterJsonb.slug.trim()) ||
        productSlug;
      if (
        !effectiveSlug &&
        typeof afterJsonb?.productId === 'string' &&
        afterJsonb.productId.trim()
      ) {
        effectiveSlug = await this.resolveProductSlugById(
          afterJsonb.productId.trim(),
          req,
          correlationId,
          user.sub,
        );
      }

      const [revalResult] = await Promise.all([
        this.revalidateCatalogMutationNonFatal(effectiveSlug, correlationId),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_SKU_UPDATED',
          resourceType: 'sku',
          resourceId: id,
          beforeJsonb,
          afterJsonb,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
          extraMetadata: {
            requestedPatch:
              body && typeof body === 'object' ? (body as Record<string, unknown>) : {},
          },
        }),
      ]);
      revalidation = revalResult;
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      attachRevalidationMeta(redactBffLayer5Fields(payload, user.roles, user.permissions), revalidation),
    );
  }

  // ============================================================================
  // Multi-Warehouse Inventory Ledger (WAREHOUSE_MANAGER & SUPER_ADMIN)
  // ============================================================================

  @Get('inventory/warehouses')
  @RequirePermissions(Permission.INVENTORY_STOCK_READ)
  async listWarehouses(
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.inventoryServiceUrl}/v1/inventory/admin/warehouses`,
      req,
      extraHeaders: { 'x-user-id': user.sub },
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles, user.permissions),
    );
  }

  @Get('inventory/stock-levels')
  @RequirePermissions(Permission.INVENTORY_STOCK_READ)
  async listStockLevels(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.inventoryServiceUrl}/v1/inventory/admin/stock-levels${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: { 'x-user-id': user.sub },
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles, user.permissions),
    );
  }

  @Get('inventory/reservations')
  @RequirePermissions(Permission.INVENTORY_STOCK_READ)
  async listInventoryReservations(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.inventoryServiceUrl}/v1/inventory/admin/reservations${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: { 'x-user-id': user.sub },
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles, user.permissions),
    );
  }

  @Get('inventory/ledger')
  @RequirePermissions(Permission.INVENTORY_STOCK_READ)
  async listInventoryLedger(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.inventoryServiceUrl}/v1/inventory/admin/ledger${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: { 'x-user-id': user.sub },
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles, user.permissions),
    );
  }

  @Get('inventory/stock-card/:skuId')
  @RequirePermissions(Permission.INVENTORY_STOCK_READ)
  async getInventoryStockCard(
    @Param('skuId') skuId: string,
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.inventoryServiceUrl}/v1/inventory/stock-card/${encodeURIComponent(skuId)}${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: {
        'x-user-id': user.sub,
        'x-actor-roles': user.roles.join(','),
      },
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles, user.permissions),
    );
  }

  @Get('inventory/valuations')
  @RequirePermissions(Permission.INVENTORY_STOCK_READ)
  async listInventoryValuations(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.inventoryServiceUrl}/v1/inventory/valuations${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: {
        'x-user-id': user.sub,
        'x-actor-roles': user.roles.join(','),
      },
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles, user.permissions),
    );
  }

  // ============================================================================
  // Dual Media Studio & Visual Anchor Calibrator (proxied to media-pipeline)
  // ============================================================================

  @Get('media')
  @RequirePermissions(Permission.CATALOG_PRODUCT_READ)
  async listMedia(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.mediaPipelineUrl}/v1/media${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: { 'x-user-id': user.sub },
    });
    this.proxy.sendProxyResponse(res, upstream);
  }

  @Get('media/:assetId')
  @RequirePermissions(Permission.CATALOG_PRODUCT_READ)
  async getMediaById(
    @Param('assetId') assetId: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.mediaPipelineUrl}/v1/media/${encodeURIComponent(assetId)}`,
      req,
      extraHeaders: { 'x-user-id': user.sub },
    });
    this.proxy.sendProxyResponse(res, upstream);
  }

  @Post('media/presign')
  @RequirePermissions(Permission.CATALOG_MEDIA_PROCESS)
  async presignMedia(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.mediaPipelineUrl}/v1/media/presign`,
      req,
      body,
      extraHeaders: { 'x-user-id': user.sub },
    });
    this.proxy.sendProxyResponse(res, upstream);
  }

  @Post('media/upload')
  @RequireAnyPermission(
    Permission.CATALOG_MEDIA_PROCESS,
    Permission.MARKETING_CAMPAIGN_MANAGE,
    Permission.PROCUREMENT_INBOUND_MANAGE,
    Permission.INVENTORY_PO_APPROVE,
  )
  async uploadMedia(
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const contentType = req.headers['content-type'] ?? 'application/json';
    const isMultipart = contentType.toLowerCase().includes('multipart/form-data');
    const actorHeaders = {
      'x-user-id': user.sub,
      'x-user-email': user.email,
      'x-actor-roles': user.roles.join(','),
      'x-user-role': user.roles.includes(Role.SUPER_ADMIN)
        ? Role.SUPER_ADMIN
        : (user.roles[0] ?? ''),
      'x-mfa-verified': user.mfaVerified === true ? 'true' : 'false',
      'x-internal-secret': this.config.internalServiceSecret,
    };

    if (isMultipart) {
      let rawBody: Buffer;
      try {
        rawBody = await collectRawRequestBody(req, MAX_MEDIA_VIDEO_UPLOAD_BYTES);
      } catch (error) {
        res.status(HttpStatus.PAYLOAD_TOO_LARGE).json(
          createApiErrorResponse(
            ErrorCode.VALIDATION_ERROR,
            error instanceof Error
              ? error.message
              : 'Dung lượng tệp tải lên vượt quá giới hạn tối đa 25 MB.',
            { maxBytes: HERO_VIDEO_MAX_SIZE_BYTES },
            { correlationId, service: this.config.serviceName },
          ),
        );
        return;
      }
      const upstream = await this.proxy.request({
        method: 'POST',
        url: `${this.config.upstreams.mediaPipelineUrl}/v1/media/upload`,
        req,
        rawBody,
        contentType,
        correlationId,
        timeoutMs: 60_000,
        extraHeaders: actorHeaders,
      });
      this.proxy.sendProxyResponse(res, upstream);
      return;
    }

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.mediaPipelineUrl}/v1/media/upload`,
      req,
      body: req.body,
      contentType: 'application/json',
      correlationId,
      timeoutMs: 60_000,
      extraHeaders: actorHeaders,
    });
    this.proxy.sendProxyResponse(res, upstream);
  }

  @Delete('media/:assetId')
  @RequireAnyPermission(
    Permission.CATALOG_MEDIA_PROCESS,
    Permission.MARKETING_CAMPAIGN_MANAGE,
  )
  async deleteMediaAsset(
    @Param('assetId') assetId: string,
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await this.handleDeleteMediaAsset(assetId, query, req, res, user);
  }

  @Delete('media/assets/:assetId')
  @RequireAnyPermission(
    Permission.CATALOG_MEDIA_PROCESS,
    Permission.MARKETING_CAMPAIGN_MANAGE,
  )
  async deleteMediaAssetAlias(
    @Param('assetId') assetId: string,
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await this.handleDeleteMediaAsset(assetId, query, req, res, user);
  }

  private async handleDeleteMediaAsset(
    assetId: string,
    query: Record<string, unknown>,
    req: Request,
    res: Response,
    user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const rawForce = query.force;
    const isForce =
      rawForce === true ||
      (typeof rawForce === 'string' &&
        (rawForce.trim().toLowerCase() === 'true' || rawForce.trim() === '1'));

    if (isForce) {
      if (!canForceDeleteActiveAsset(user.roles)) {
        throw new HttpException(
          createApiErrorResponse(
            ErrorCode.FORBIDDEN,
            'Chỉ SUPER_ADMIN mới có quyền cưỡng bức xóa tài nguyên đang gắn chiến dịch (Force Delete).',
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
            'Thao tác Force Delete tài nguyên đang chạy chiến dịch yêu cầu xác thực 2 lớp (2FA).',
            { roles: user.roles },
            { correlationId, service: this.config.serviceName },
          ),
          HttpStatus.FORBIDDEN,
        );
      }
    }

    const upstream = await this.proxy.request({
      method: 'DELETE',
      url: `${this.config.upstreams.mediaPipelineUrl}/v1/media/${encodeURIComponent(assetId)}${isForce ? '?force=true' : ''}`,
      req,
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: {
        'x-user-id': user.sub,
        'x-user-email': user.email,
        'x-actor-roles': user.roles.join(','),
        'x-user-role': user.roles.includes(Role.SUPER_ADMIN)
          ? Role.SUPER_ADMIN
          : (user.roles[0] ?? ''),
        'x-mfa-verified': user.mfaVerified === true ? 'true' : 'false',
        'x-internal-secret': this.config.internalServiceSecret,
      },
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      const isForcedAudit =
        isForce ||
        afterObj?.forced === true ||
        afterObj?.auditAction === 'FORCE_DELETE_ACTIVE_ASSET';

      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateHomeStageAndRevalidate([], correlationId),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: isForcedAudit
            ? MarketingAuditAction.FORCE_DELETE_ACTIVE_ASSET
            : 'ADMIN_MEDIA_ASSET_DELETED',
          resourceType: 'media_asset',
          resourceId: assetId,
          beforeJsonb: null,
          afterJsonb: afterObj,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
          extraMetadata: {
            force: isForce,
            affectedSlotIds: afterObj?.affectedSlotIds,
            affectedCampaignId: afterObj?.affectedCampaignId,
            affectedCampaignName: afterObj?.affectedCampaignName,
            policyApplied: afterObj?.policyApplied,
          },
        }),
      ]);
      revalidation = revalResult;
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      attachRevalidationMeta(payload, revalidation),
    );
  }

  @Post('media/:assetId/finalize')
  @RequirePermissions(Permission.CATALOG_MEDIA_PROCESS)
  async finalizeMedia(
    @Param('assetId') assetId: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.mediaPipelineUrl}/v1/media/${encodeURIComponent(assetId)}/finalize`,
      req,
      body,
      timeoutMs: 30_000,
      extraHeaders: { 'x-user-id': user.sub },
    });
    this.proxy.sendProxyResponse(res, upstream);
  }

  @Patch('media/:assetId/spatial-metadata')
  @RequirePermissions(Permission.CATALOG_MEDIA_PROCESS)
  async updateSpatialMetadata(
    @Param('assetId') assetId: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);

    const beforeRes = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.mediaPipelineUrl}/v1/media/${encodeURIComponent(assetId)}`,
      req,
      correlationId,
      timeoutMs: 3000,
      extraHeaders: { 'x-user-id': user.sub },
    });
    const beforeData = beforeRes.ok ? extractDataObject(beforeRes.body) : null;
    const beforeSpatial =
      beforeData?.spatialMetadata && typeof beforeData.spatialMetadata === 'object'
        ? (beforeData.spatialMetadata as Record<string, unknown>)
        : beforeData;

    const upstream = await this.proxy.request({
      method: 'PATCH',
      url: `${this.config.upstreams.mediaPipelineUrl}/v1/media/${encodeURIComponent(assetId)}/spatial-metadata`,
      req,
      body,
      correlationId,
      extraHeaders: { 'x-user-id': user.sub },
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const afterJsonb = extractDataObject(upstream.body);
      const bodyObj =
        body && typeof body === 'object' && !Array.isArray(body)
          ? (body as Record<string, unknown>)
          : {};
      const spatialPayload: Record<string, unknown> = {
        hangerAnchorX:
          typeof afterJsonb?.hangerAnchorX === 'number'
            ? afterJsonb.hangerAnchorX
            : typeof bodyObj.hangerAnchorX === 'number'
              ? bodyObj.hangerAnchorX
              : 0.5,
        hangerAnchorY:
          typeof afterJsonb?.hangerAnchorY === 'number'
            ? afterJsonb.hangerAnchorY
            : typeof bodyObj.hangerAnchorY === 'number'
              ? bodyObj.hangerAnchorY
              : 0.06,
        ...(typeof afterJsonb?.layerZHint === 'number'
          ? { layerZHint: afterJsonb.layerZHint }
          : typeof bodyObj.layerZHint === 'number'
            ? { layerZHint: bodyObj.layerZHint }
            : {}),
      };

      // Sync spatial coordinates to catalog-lookbook:4002 layer_spec_jsonb when linked to a variant/product
      let resolvedSpatialSlug: string | null =
        (typeof bodyObj.productSlug === 'string' && bodyObj.productSlug.trim()) ||
        (typeof afterJsonb?.productSlug === 'string' && afterJsonb.productSlug.trim()) ||
        (typeof beforeData?.productSlug === 'string' && beforeData.productSlug.trim()) ||
        null;

      const syncCatalogSpatial = async (): Promise<void> => {
        try {
          let targetProductId =
            typeof bodyObj.productId === 'string' && bodyObj.productId.trim()
              ? bodyObj.productId.trim()
              : typeof afterJsonb?.productId === 'string' && afterJsonb.productId.trim()
                ? afterJsonb.productId.trim()
                : typeof beforeData?.productId === 'string' && beforeData.productId.trim()
                  ? beforeData.productId.trim()
                  : undefined;
          let targetVariantId =
            typeof bodyObj.variantId === 'string' && bodyObj.variantId.trim()
              ? bodyObj.variantId.trim()
              : undefined;

          if (!targetVariantId || !resolvedSpatialSlug) {
            const matched = await this.findVariantByRackAssetId(
              assetId,
              req,
              correlationId,
              user.sub,
            );
            targetProductId = targetProductId ?? matched.productId ?? undefined;
            targetVariantId = targetVariantId ?? matched.variantId ?? undefined;
            resolvedSpatialSlug = resolvedSpatialSlug ?? matched.productSlug;
          }

          if (!resolvedSpatialSlug && targetProductId) {
            resolvedSpatialSlug = await this.resolveProductSlugById(
              targetProductId,
              req,
              correlationId,
              user.sub,
            );
          }

          if (targetVariantId || targetProductId) {
            await this.proxy.request({
              method: 'POST',
              url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/internal/media-processed`,
              req,
              body: {
                assetId,
                ...(targetProductId ? { productId: targetProductId } : {}),
                ...(targetVariantId ? { variantId: targetVariantId } : {}),
                assetType: 'RACK_CUTOUT_2_3',
                spatialMetadata: spatialPayload,
              },
              correlationId,
              timeoutMs: 2500,
              extraHeaders: {
                'x-user-id': user.sub,
                'x-internal-secret': this.config.internalServiceSecret,
              },
            });
          }
        } catch {
          // Non-fatal: catalog-lookbook also pulls live spatial map from media-pipeline on rack-showcase
        }
      };

      await syncCatalogSpatial();

      const [revalResult, storefrontPatternFlushed] = await Promise.all([
        this.cacheInvalidation.invalidateAndRevalidate(
          [
            'storefront',
            'rack',
            'bootstrap',
            'products',
            ...(resolvedSpatialSlug ? [`product:${resolvedSpatialSlug}`] : []),
          ],
          [
            '/',
            '/bo-suu-tap',
            ...(resolvedSpatialSlug ? [`/san-pham/${resolvedSpatialSlug}`] : []),
          ],
          correlationId,
        ),
        this.redis.delByPatternSafe('storefront:*'),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'MEDIA_SPATIAL_UPDATED',
          resourceType: 'media_asset',
          resourceId: assetId,
          beforeJsonb: beforeSpatial,
          afterJsonb,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
      revalidation = {
        ...revalResult,
        deletedKeys: revalResult.deletedKeys + storefrontPatternFlushed,
      };
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      attachRevalidationMeta(payload, revalidation),
    );
  }

  private async resolveProductSlugById(
    productId: string,
    req: Request,
    correlationId: string,
    userId: string,
  ): Promise<string | null> {
    try {
      const prodRes = await this.proxy.request({
        method: 'GET',
        url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/admin/products/${encodeURIComponent(productId)}`,
        req,
        correlationId,
        timeoutMs: 2_500,
        extraHeaders: { 'x-user-id': userId },
      });
      const prodData = prodRes.ok ? extractDataObject(prodRes.body) : null;
      return typeof prodData?.slug === 'string' && prodData.slug.trim()
        ? prodData.slug.trim()
        : null;
    } catch {
      return null;
    }
  }

  private async findVariantByRackAssetId(
    assetId: string,
    req: Request,
    correlationId: string,
    userId: string,
  ): Promise<{ productId: string | null; variantId: string | null; productSlug: string | null }> {
    try {
      const pageSize = 100;
      for (let page = 1; page <= 25; page += 1) {
        const listRes = await this.proxy.request({
          method: 'GET',
          url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/admin/products?page=${page}&pageSize=${pageSize}&includeArchived=true`,
          req,
          correlationId,
          timeoutMs: 2500,
          extraHeaders: { 'x-user-id': userId },
        });
        if (!listRes.ok || !listRes.body || typeof listRes.body !== 'object') {
          break;
        }
        const dataObj = extractDataObject(listRes.body);
        const items = extractDataArray(listRes.body);
        for (const prodRec of items) {
          const productId = typeof prodRec.id === 'string' ? prodRec.id : null;
          const productSlug = typeof prodRec.slug === 'string' ? prodRec.slug : null;
          const variants = Array.isArray(prodRec?.variants)
            ? (prodRec.variants as Array<Record<string, unknown>>)
            : [];
          for (const variant of variants) {
            const matchedAsset =
              variant.rackFrontAssetId === assetId ||
              variant.rackBackAssetId === assetId ||
              variant.studioLayerAssetId === assetId ||
              variant.rackAssetId === assetId;
            if (matchedAsset && typeof variant.id === 'string') {
              return { productId, variantId: variant.id, productSlug };
            }
          }
        }
        const totalPages = Number(
          dataObj?.totalPages ??
            (dataObj?.pagination as Record<string, unknown> | undefined)?.totalPages ??
            (typeof dataObj?.total === 'number' ? Math.ceil(dataObj.total / pageSize) : 1),
        );
        if (!Number.isFinite(totalPages) || page >= totalPages || items.length === 0) {
          break;
        }
      }
    } catch {
      // Non-fatal lookup
    }
    return { productId: null, variantId: null, productSlug: null };
  }

  private async revalidateCatalogMutationNonFatal(
    slug: string | null,
    correlationId: string,
  ): Promise<RevalidationResult | null> {
    const tags = [
      'storefront',
      'catalog',
      'collections',
      'products',
      'rack',
      ...(slug ? [`product:${slug}`] : []),
    ];
    const paths = ['/', '/bo-suu-tap', ...(slug ? [`/san-pham/${slug}`] : [])];

    try {
      const result = await this.cacheInvalidation.invalidateAndRevalidate(
        tags,
        paths,
        correlationId,
      );
      const internalStorefrontUrl = process.env.STOREFRONT_INTERNAL_URL?.trim();
      if (
        result &&
        result.revalidated === false &&
        internalStorefrontUrl &&
        internalStorefrontUrl.replace(/\/+$/, '') !==
          this.config.storefrontUrl.replace(/\/+$/, '')
      ) {
        void triggerStorefrontRevalidateNonFatal({
          slug,
          paths,
          tags,
          storefrontUrl: internalStorefrontUrl,
          secret: this.config.revalidateSecret,
        });
      }
      return result ?? null;
    } catch {
      void triggerStorefrontRevalidateNonFatal({
        slug,
        paths,
        tags,
        storefrontUrl:
          process.env.STOREFRONT_INTERNAL_URL?.trim() ||
          this.config.storefrontUrl,
        secret: this.config.revalidateSecret,
      });
      return null;
    }
  }

  private async findSkuBeforeSnapshot(
    skuId: string,
    req: Request,
    correlationId: string,
    userId: string,
  ): Promise<{ sku: Record<string, unknown> | null; productSlug: string | null }> {
    try {
      const pageSize = 100;
      for (let page = 1; page <= 25; page += 1) {
        const listRes = await this.proxy.request({
          method: 'GET',
          url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/admin/products?page=${page}&pageSize=${pageSize}&includeArchived=true`,
          req,
          correlationId,
          timeoutMs: 2500,
          extraHeaders: { 'x-user-id': userId },
        });
        if (!listRes.ok || !listRes.body || typeof listRes.body !== 'object') {
          break;
        }
        const dataObj = extractDataObject(listRes.body);
        const items = extractDataArray(listRes.body);
        for (const prodRec of items) {
          const productSlug = typeof prodRec.slug === 'string' ? prodRec.slug : null;
          const variants = Array.isArray(prodRec?.variants)
            ? (prodRec.variants as Array<Record<string, unknown>>)
            : [];
          for (const variant of variants) {
            const skus = Array.isArray(variant.skus)
              ? (variant.skus as Array<Record<string, unknown>>)
              : [];
            const found = skus.find((sku) => sku.id === skuId);
            if (found) {
              return { sku: found, productSlug };
            }
          }
        }
        const totalPages = Number(
          dataObj?.totalPages ??
            (dataObj?.pagination as Record<string, unknown> | undefined)?.totalPages ??
            (typeof dataObj?.total === 'number' ? Math.ceil(dataObj.total / pageSize) : 1),
        );
        if (!Number.isFinite(totalPages) || page >= totalPages || items.length === 0) {
          break;
        }
      }
    } catch {
      // Non-fatal snapshot lookup
    }
    return { sku: null, productSlug: null };
  }

  // ============================================================================
  // Retail Purchase Receipts & Dual-Tier Order Dossier Views
  // (`SUPER_ADMIN` Full PII + Cost/Margin vs `ORDER_STAFF` Partial PII + Layer-5)
  // ============================================================================

  private buildAdminInternalActorHeaders(
    user: JwtAccessPayload,
    correlationId?: string,
  ): Record<string, string> {
    return {
      'x-user-id': user.sub,
      'x-user-email': user.email,
      'x-actor-roles': user.roles.join(','),
      'x-internal-secret': this.config.internalServiceSecret,
      ...(correlationId ? { 'x-correlation-id': correlationId } : {}),
    };
  }

  private sendAdminProjectedJsonOrBinary(
    res: Response,
    upstream: ProxyResponseResult,
    user: JwtAccessPayload,
    fallbackPdfFilenameId?: string,
  ): void {
    const ctLower = (upstream.contentType || '').toLowerCase();
    if (ctLower.includes('application/json') && !Buffer.isBuffer(upstream.body)) {
      this.proxy.sendProxyResponse(res, upstream, (payload) =>
        projectChatProofAndOrderByRole(payload, user),
      );
      return;
    }
    if (upstream.ok && fallbackPdfFilenameId && !upstream.contentDisposition) {
      const safeId = fallbackPdfFilenameId.trim().replace(/[^A-Za-z0-9._-]/g, '-') || 'Receipt';
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="Bien-lai-TryVibe-${safeId}.pdf"`,
      );
    }
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    this.proxy.sendProxyResponse(res, upstream);
  }

  @Get('orders/:code/receipts')
  @RequireAnyPermission(Permission.EINVOICE_READ, Permission.ORDER_READ)
  async getAdminOrderReceipts(
    @Param('code') code: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const trimmedCode = code.trim();
    if (!trimmedCode) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Mã đơn hàng không hợp lệ.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/receipts/by-order/${encodeURIComponent(trimmedCode)}`,
      req,
      correlationId,
      extraHeaders: this.buildAdminInternalActorHeaders(user, correlationId),
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      projectChatProofAndOrderByRole(payload, user),
    );
  }

  @Get('orders/:code')
  @RequirePermissions(Permission.ORDER_READ)
  async getAdminOrderDetail(
    @Param('code') code: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const trimmedCode = code.trim();
    if (!trimmedCode) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Mã đơn hàng không hợp lệ.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.orderRmaServiceUrl}/v1/orders/${encodeURIComponent(trimmedCode)}`,
      req,
      correlationId,
      extraHeaders: this.buildAdminInternalActorHeaders(user, correlationId),
    });

    const enrichedBody = upstream.ok
      ? await enrichOrdersPayloadWithTaxBadges(
          upstream.body,
          this.proxy,
          this.config,
          user,
          correlationId,
        )
      : upstream.body;

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(
      res,
      { ...upstream, body: enrichedBody },
      (payload) => projectChatProofAndOrderByRole(payload, user),
    );
  }

  // Note (P2-01): Canonical GET /api/v1/admin/receipts/:id/pdf route lives in AdminStage7TaxController.
  // Non-routed helper retained solely for existing direct-invocation unit tests.
  async getAdminReceiptPdf(
    @Param('id') id: string,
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
          'Mã biên lai không hợp lệ.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/receipts/${encodeURIComponent(trimmedId)}/pdf`,
      req,
      binary: true,
      timeoutMs: 25_000,
      correlationId,
      extraHeaders: this.buildAdminInternalActorHeaders(user, correlationId),
    });

    this.sendAdminProjectedJsonOrBinary(res, upstream, user, trimmedId);
  }

  @Get('receipts/:id')
  @RequireAnyPermission(Permission.EINVOICE_READ, Permission.ORDER_READ)
  async getAdminReceiptById(
    @Param('id') id: string,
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
          'Mã biên lai không hợp lệ.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/receipts/${encodeURIComponent(trimmedId)}`,
      req,
      correlationId,
      extraHeaders: this.buildAdminInternalActorHeaders(user, correlationId),
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      projectChatProofAndOrderByRole(payload, user),
    );
  }

  @Post(['receipts/:id/resend-email', 'receipts/:id/resend'])
  @HttpCode(HttpStatus.OK)
  @RequireAnyPermission(
    Permission.EINVOICE_READ,
    Permission.ORDER_READ,
    Permission.ORDER_MANAGE,
  )
  async resendAdminReceiptEmail(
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
          'Mã biên lai không hợp lệ.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const bodyObj =
      body && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/v1/receipts/${encodeURIComponent(trimmedId)}/resend-email`,
      req,
      body: {
        ...bodyObj,
        actorId: user.sub,
        actorEmail: user.email,
        actorRole: user.roles[0] ?? Role.ORDER_STAFF,
      },
      correlationId,
      timeoutMs: 20_000,
      extraHeaders: this.buildAdminInternalActorHeaders(user, correlationId),
    });

    if (upstream.ok) {
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_RECEIPT_EMAIL_RESENT',
        resourceType: 'payment_receipt',
        resourceId: trimmedId,
        beforeJsonb: null,
        afterJsonb: extractDataObject(upstream.body),
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      projectChatProofAndOrderByRole(payload, user),
    );
  }
}
