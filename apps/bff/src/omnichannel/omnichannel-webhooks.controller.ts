import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  Optional,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  createApiErrorResponse,
  createApiResponse,
  ErrorCode,
  ExternalMarketplacePlatform,
  OmnichannelAttachmentHintSchema,
  Permission,
  redactRestrictedFields,
  Role,
  UpdateOmnichannelConnectorsRequestSchema,
  type ApiResponse,
  type JwtAccessPayload,
  type MirroredExternalOrderSummary,
  type OmnichannelAttachmentHint as OmnichannelAttachmentHintValue,
  type OmnichannelConnectorsStatusResponse,
  type OmnichannelOAuthCallbackResult,
  type OmnichannelOAuthStartResponse,
  type ProbeOmnichannelConnectorResponse,
  type SyncMarketplaceOrdersResponse,
} from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import type { Request, Response } from 'express';
import { collectRawRequestBody } from '../common/http-proxy.service';
import { BFF_CONFIG_TOKEN, type BffConfig } from '../config/env';
import { AuditLoggerService } from '../security/audit-logger.service';
import {
  CurrentUser,
  RequirePermissions,
  type AuthenticatedRequest,
} from '../security/auth-types';
import { AdminPortalGuard, JwtAuthGuard } from '../security/guards';
import {
  DamageProofOrchestratorService,
  type EvaluateDamageProofResult,
} from './damage-proof-orchestrator.service';
import {
  InboundCoalescerService,
  type IngestInboundAckResult,
} from './inbound-coalescer.service';
import { LivePlatformConnectorsService } from './live-platform-connectors.service';
import { ALLOWED_OMNICHANNEL_CDN_DOMAINS } from './omnichannel-media-ingestor.service';
import { OmnichannelOAuthAndOrderSyncService } from './omnichannel-oauth-order-sync.service';
import { OmnichannelSignatureService } from './omnichannel-signature.service';
import { OmnichannelTrafficFunnelService } from './omnichannel-traffic-funnel.service';
import { OutboundDeliveryService } from './outbound-delivery.service';
import { WebhookGuardService } from './webhook-guard.service';

// ============================================================================
// Stage U2 + U3 (CHK-05 .. CHK-10 & CHK-14 BFF Layer):
// 1. Public External HMAC Webhooks (`/webhooks/omnichannel/*`)
// 2. Admin Sandbox Simulator, Damage-Proof Forensics & Status (`/api/v1/admin/omnichannel/*`)
// ============================================================================

type RequestWithRawBody = Request & { rawBody?: Buffer };

const ALLOWED_OMNICHANNEL_CSKH_ADMIN_ROLES: ReadonlySet<Role> = new Set([
  Role.SUPER_ADMIN,
  Role.ORDER_STAFF,
]);

interface ParsedAdminEvaluateDamageProofInput {
  imageBase64: string | null;
  fileBase64: string | null;
  sourceUrl: string | null;
  fileName: string | null;
  mimeType: string | null;
  sessionId: string | null;
  platform: string | null;
  orderCode: string | null;
  externalOrderSn: string | null;
  skuCode: string | null;
  referenceColorName: string | null;
  referenceSkuImageBase64: string | null;
  unitPriceVnd: number | null;
  attachmentHint?: OmnichannelAttachmentHintValue;
}

function asPlainObj(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function optTrimmedStr(raw: unknown, maxLen: number): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed.slice(0, maxLen) : null;
}

function parseAdminEvaluateDamageProofInput(
  body: unknown,
):
  | { ok: true; data: ParsedAdminEvaluateDamageProofInput }
  | { ok: false; error: string } {
  const rec = asPlainObj(body);
  if (!rec) {
    return { ok: false, error: 'Request body must be a JSON object.' };
  }
  const imageBase64 =
    typeof rec.imageBase64 === 'string' && rec.imageBase64.trim().length >= 8
      ? rec.imageBase64.trim()
      : null;
  const fileBase64 =
    typeof rec.fileBase64 === 'string' && rec.fileBase64.trim().length >= 8
      ? rec.fileBase64.trim()
      : null;
  const sourceUrl =
    typeof rec.sourceUrl === 'string' && rec.sourceUrl.trim().length >= 8
      ? rec.sourceUrl.trim().slice(0, 2048)
      : null;

  if (!imageBase64 && !fileBase64 && !sourceUrl) {
    return {
      ok: false,
      error:
        'Either imageBase64 (or fileBase64) or HTTPS platform CDN sourceUrl is required.',
    };
  }

  let unitPriceVnd: number | null = null;
  if (rec.unitPriceVnd !== undefined && rec.unitPriceVnd !== null) {
    const num = Number(rec.unitPriceVnd);
    if (!Number.isFinite(num) || num < 0) {
      return { ok: false, error: 'unitPriceVnd must be a non-negative integer.' };
    }
    unitPriceVnd = Math.round(num);
  }

  let attachmentHint: OmnichannelAttachmentHintValue | undefined;
  if (rec.attachmentHint !== undefined) {
    const parsedHint = OmnichannelAttachmentHintSchema.safeParse(rec.attachmentHint);
    if (!parsedHint.success) {
      return { ok: false, error: 'Invalid attachmentHint.' };
    }
    attachmentHint = parsedHint.data;
  }

  return {
    ok: true,
    data: {
      imageBase64,
      fileBase64,
      sourceUrl,
      fileName: optTrimmedStr(rec.fileName, 255),
      mimeType: optTrimmedStr(rec.mimeType, 120),
      sessionId: optTrimmedStr(rec.sessionId, 128),
      platform: optTrimmedStr(rec.platform, 64),
      orderCode: optTrimmedStr(rec.orderCode, 64),
      externalOrderSn: optTrimmedStr(rec.externalOrderSn, 96),
      skuCode: optTrimmedStr(rec.skuCode, 64),
      referenceColorName: optTrimmedStr(rec.referenceColorName, 64),
      referenceSkuImageBase64:
        typeof rec.referenceSkuImageBase64 === 'string' &&
        rec.referenceSkuImageBase64.trim()
          ? rec.referenceSkuImageBase64.trim()
          : null,
      unitPriceVnd,
      attachmentHint,
    },
  };
}

async function extractStrictRawWebhookBuffer(
  req: RequestWithRawBody,
): Promise<Buffer | undefined> {
  if (Buffer.isBuffer(req.rawBody) && req.rawBody.length > 0) {
    return req.rawBody;
  }
  if (Buffer.isBuffer(req.body) && req.body.length > 0) {
    return req.body;
  }
  if (req.readable && !req.readableEnded && req.body === undefined) {
    try {
      const collected = await collectRawRequestBody(req, 5 * 1024 * 1024);
      if (collected.length > 0) {
        return collected;
      }
    } catch {
      return undefined;
    }
  }
  if (typeof req.body === 'string' && req.body.length > 0) {
    return Buffer.from(req.body, 'utf8');
  }
  if (req.body && typeof req.body === 'object') {
    return Buffer.from(JSON.stringify(req.body), 'utf8');
  }
  return undefined;
}

function assertOmnichannelCskhAdminRole(
  user: JwtAccessPayload | undefined,
  correlationId: string,
  serviceName: string,
): JwtAccessPayload {
  if (!user || !user.sub) {
    throw new HttpException(
      createApiErrorResponse(
        ErrorCode.UNAUTHORIZED,
        'Authentication required for Admin Omnichannel CSKH endpoints.',
        undefined,
        { correlationId, service: serviceName },
      ),
      HttpStatus.UNAUTHORIZED,
    );
  }
  const allowed = user.roles.some((r) => ALLOWED_OMNICHANNEL_CSKH_ADMIN_ROLES.has(r));
  if (!allowed) {
    throw new HttpException(
      createApiErrorResponse(
        ErrorCode.FORBIDDEN,
        'Chỉ vai trò SUPER_ADMIN và ORDER_STAFF được phép thao tác công cụ Omnichannel CSKH & Giám định lỗi sản phẩm.',
        { roles: user.roles },
        { correlationId, service: serviceName },
      ),
      HttpStatus.FORBIDDEN,
    );
  }
  return user;
}

function assertSuperAdminWithMfa(
  user: JwtAccessPayload | undefined,
  correlationId: string,
  serviceName: string,
): JwtAccessPayload {
  if (!user || !user.sub) {
    throw new HttpException(
      createApiErrorResponse(
        ErrorCode.UNAUTHORIZED,
        'Authentication required for live omnichannel API configuration.',
        undefined,
        { correlationId, service: serviceName },
      ),
      HttpStatus.UNAUTHORIZED,
    );
  }
  if (!user.roles.includes(Role.SUPER_ADMIN)) {
    throw new HttpException(
      createApiErrorResponse(
        ErrorCode.FORBIDDEN,
        'Chỉ Chủ đại lý (SUPER_ADMIN) mới được phép thay đổi khóa kết nối hoặc kiểm tra kết nối Đa Kênh thật.',
        { roles: user.roles },
        { correlationId, service: serviceName },
      ),
      HttpStatus.FORBIDDEN,
    );
  }
  if (user.mfaVerified !== true) {
    throw new HttpException(
      createApiErrorResponse(
        ErrorCode.MFA_REQUIRED,
        'Chủ đại lý bắt buộc hoàn tất xác thực bảo mật 2 lớp (2FA) trước khi thay đổi cấu hình hoặc kiểm tra kết nối Đa Kênh.',
        { roles: user.roles },
        { correlationId, service: serviceName },
      ),
      HttpStatus.FORBIDDEN,
    );
  }
  return user;
}

@Controller([
  'webhooks/omnichannel',
  'api/v1/webhooks/omnichannel',
  'bff/v1/webhooks/omnichannel',
])
export class OmnichannelWebhooksController {
  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(OmnichannelSignatureService)
    private readonly signatureService: OmnichannelSignatureService,
    @Inject(InboundCoalescerService)
    private readonly inboundCoalescer: InboundCoalescerService,
    @Optional()
    @Inject(WebhookGuardService)
    private readonly webhookGuard?: WebhookGuardService,
    @Optional()
    @Inject(OmnichannelOAuthAndOrderSyncService)
    private readonly oauthOrderSync?: OmnichannelOAuthAndOrderSyncService,
  ) {}

  /**
   * Meta Messenger Webhook Verification (`GET /webhooks/omnichannel/facebook-messenger`).
   */
  @Get('facebook-messenger')
  verifyFacebookMessengerWebhook(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
  ): void {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const challenge = this.signatureService.verifyMetaWebhookChallenge(
      query ?? {},
      correlationId,
    );
    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.OK).type('text/plain').send(challenge);
  }

  /**
   * Unified Developer Console Webhook URL Validation (`GET /webhooks/omnichannel/:platform`,
   * `/api/v1/webhooks/omnichannel/:platform`, `/bff/v1/webhooks/omnichannel/:platform`).
   */
  @Get(':platform')
  verifyPlatformWebhook(
    @Param('platform') platformSlug: string,
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
  ): void {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const verifiedPlatform =
      this.signatureService.resolveExternalPlatformSlug(platformSlug);

    if (verifiedPlatform === ExternalMarketplacePlatform.FACEBOOK_MESSENGER) {
      this.verifyFacebookMessengerWebhook(query, req, res);
      return;
    }

    res.setHeader('Cache-Control', 'no-store');
    const rawChallenge =
      query?.challenge ?? query?.['hub.challenge'] ?? query?.echostr;
    if (typeof rawChallenge === 'string' && rawChallenge.trim().length > 0) {
      res.status(HttpStatus.OK).type('text/plain').send(rawChallenge.trim());
      return;
    }
    if (typeof rawChallenge === 'number' && Number.isFinite(rawChallenge)) {
      res.status(HttpStatus.OK).type('text/plain').send(String(rawChallenge));
      return;
    }
    res.status(HttpStatus.OK).json({
      status: 'ok',
      platform: verifiedPlatform,
      correlationId,
    });
  }

  /**
   * Unified 4-Platform Cryptographic HMAC-SHA256 Inbound Webhook Endpoint
   * (`POST /webhooks/omnichannel/:platform`, `ACK-First < 50 ms`).
   */
  @Post(':platform')
  @HttpCode(HttpStatus.OK)
  async handlePlatformWebhook(
    @Param('platform') platformSlug: string,
    @Req() req: RequestWithRawBody,
  ): Promise<
    ApiResponse<{
      accepted: true;
      platform: string;
      eventCount: number;
      duplicateIgnoredCount: number;
      results: IngestInboundAckResult[];
      mirroredOrders?: MirroredExternalOrderSummary[];
    }>
  > {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const rawBody = await extractStrictRawWebhookBuffer(req);

    const protocol =
      (typeof req.headers['x-forwarded-proto'] === 'string' &&
        req.headers['x-forwarded-proto'].split(',')[0]?.trim()) ||
      req.protocol ||
      'https';
    const fwdHost =
      typeof req.headers['x-forwarded-host'] === 'string'
        ? req.headers['x-forwarded-host'].split(',')[0]?.trim()
        : undefined;
    const host = fwdHost || req.headers.host || `localhost:${this.config.port}`;
    const fullWebhookUrl = `${protocol}://${host}${req.originalUrl || req.url || ''}`;

    const verifiedPlatform = this.signatureService.verifyPlatformWebhookSignature({
      platformSlug,
      rawBody,
      headers: req.headers,
      webhookUrl: fullWebhookUrl,
      correlationId,
    });

    if (this.webhookGuard) {
      const rateLimit = await this.webhookGuard.consumeChannelToken({
        platform: verifiedPlatform,
      });
      if (!rateLimit.allowed) {
        throw new HttpException(
          createApiErrorResponse(
            ErrorCode.RATE_LIMITED,
            `Per-channel webhook rate limit exceeded for ${verifiedPlatform}. Retry after ${rateLimit.retryAfterSeconds}s.`,
            {
              platform: verifiedPlatform,
              capacity: rateLimit.capacity,
              refillPerSecond: rateLimit.refillPerSecond,
              remainingTokens: rateLimit.remainingTokens,
              retryAfterMs: rateLimit.retryAfterMs,
              retryAfterSeconds: rateLimit.retryAfterSeconds,
            },
            { correlationId, service: this.config.serviceName },
          ),
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody!.toString('utf8'));
    } catch {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Invalid JSON body in omnichannel webhook request.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.BAD_REQUEST,
      );
    }

    if (this.oauthOrderSync) {
      const orderMirror = await this.oauthOrderSync.tryHandleOrderWebhookPayload({
        platform: verifiedPlatform,
        parsedJson,
        correlationId,
      });
      if (orderMirror.handledAsOrderWebhook) {
        return createApiResponse(
          {
            accepted: true,
            platform: verifiedPlatform,
            eventCount: orderMirror.mirroredOrders.length,
            duplicateIgnoredCount: 0,
            results: [],
            mirroredOrders: orderMirror.mirroredOrders,
          },
          {
            correlationId,
            service: this.config.serviceName,
          },
        );
      }
    }

    const normalizedEvents = this.signatureService.normalizeInboundWebhookPayload(
      verifiedPlatform,
      parsedJson,
    );

    const results: IngestInboundAckResult[] = [];
    for (const event of normalizedEvents) {
      if (this.webhookGuard) {
        const commentCtx = this.webhookGuard.extractLivestreamCommentContext(event);
        if (commentCtx) {
          const startedNs = process.hrtime.bigint();
          const commentDedup =
            await this.webhookGuard.checkAndRecordLivestreamComment({
              platform: event.platform,
              postId: commentCtx.postId,
              externalSenderId: event.externalSenderId,
              commentId: commentCtx.commentId,
            });
          if (commentDedup.duplicateSuppressed) {
            results.push({
              accepted: true,
              duplicateIgnored: true,
              coalesced: false,
              pendingBubbleCount: 0,
              eventId: event.eventId,
              platform: event.platform,
              externalThreadId: event.externalThreadId,
              ackLatencyMs: Number(
                (Number(process.hrtime.bigint() - startedNs) / 1_000_000).toFixed(3),
              ),
            });
            continue;
          }
        }
      }

      const ack = await this.inboundCoalescer.ingestInboundEvent(event, {
        correlationId,
      });
      results.push(ack);
    }

    const duplicateIgnoredCount = results.filter((r) => r.duplicateIgnored).length;

    return createApiResponse(
      {
        accepted: true,
        platform: verifiedPlatform,
        eventCount: results.length,
        duplicateIgnoredCount,
        results,
      },
      {
        correlationId,
        service: this.config.serviceName,
      },
    );
  }
}

@Controller(['api/v1/admin/omnichannel', 'bff/v1/admin/omnichannel'])
@UseGuards(JwtAuthGuard, AdminPortalGuard)
export class AdminOmnichannelController {
  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(OmnichannelSignatureService)
    private readonly signatureService: OmnichannelSignatureService,
    @Inject(InboundCoalescerService)
    private readonly inboundCoalescer: InboundCoalescerService,
    @Inject(DamageProofOrchestratorService)
    private readonly damageProofOrchestrator: DamageProofOrchestratorService,
    @Inject(OmnichannelTrafficFunnelService)
    private readonly trafficFunnel: OmnichannelTrafficFunnelService,
    @Inject(OutboundDeliveryService)
    private readonly outboundDelivery: OutboundDeliveryService,
    @Optional()
    @Inject(AuditLoggerService)
    private readonly auditLogger?: AuditLoggerService,
    @Optional()
    @Inject(LivePlatformConnectorsService)
    private readonly liveConnectors?: LivePlatformConnectorsService,
    @Optional()
    @Inject(WebhookGuardService)
    private readonly webhookGuard?: WebhookGuardService,
    @Optional()
    @Inject(OmnichannelOAuthAndOrderSyncService)
    private readonly oauthOrderSync?: OmnichannelOAuthAndOrderSyncService,
  ) {}

  private requireLiveConnectors(
    correlationId: string,
  ): LivePlatformConnectorsService {
    if (!this.liveConnectors) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.DEPENDENCY_UNAVAILABLE,
          'LivePlatformConnectorsService is not wired in this BFF context.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
    return this.liveConnectors;
  }

  /**
   * Returns strictly masked live connector status across all 4 platforms (`0%` raw secrets).
   * Accessible to `SUPER_ADMIN` and `ORDER_STAFF`.
   */
  @Get('connectors')
  getOmnichannelConnectorsStatus(
    @Req() req: AuthenticatedRequest,
    @CurrentUser() currentUser?: JwtAccessPayload,
  ): ApiResponse<OmnichannelConnectorsStatusResponse> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    assertOmnichannelCskhAdminRole(
      currentUser ?? req.user,
      correlationId,
      this.config.serviceName,
    );

    const connectors = this.requireLiveConnectors(correlationId);
    const status = connectors.getConnectorsStatus(req);

    return createApiResponse(status, {
      correlationId,
      service: this.config.serviceName,
    });
  }

  /**
   * Hot-updates live Social & Marketplace API credentials in memory + `BffConfig`
   * and writes through to `auth-customer` AES-256-GCM DB Vault (`persistToEnv: false` by default).
   * Strictly requires `Role.SUPER_ADMIN` + `mfaVerified === true`.
   */
  @Put('connectors')
  async updateOmnichannelConnectors(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @CurrentUser() currentUser?: JwtAccessPayload,
  ): Promise<ApiResponse<OmnichannelConnectorsStatusResponse>> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const actor = assertSuperAdminWithMfa(
      currentUser ?? req.user,
      correlationId,
      this.config.serviceName,
    );

    const parsed = UpdateOmnichannelConnectorsRequestSchema.safeParse(body ?? {});
    if (!parsed.success) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Dữ liệu cấu hình kết nối Đa Kênh không hợp lệ.',
          { issues: parsed.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.BAD_REQUEST,
      );
    }

    const connectors = this.requireLiveConnectors(correlationId);
    const updated = await connectors.updateConnectorsConfig(parsed.data, {
      correlationId,
      req,
      actorId: actor.sub,
      actorEmail: actor.email,
    });

    await this.auditLogger
      ?.record({
        actorId: actor.sub,
        actorEmail: actor.email,
        action: 'OMNICHANNEL_CONNECTORS_CONFIG_UPDATED',
        resourceType: 'OMNICHANNEL_LIVE_CONNECTORS',
        resourceId: 'connectors',
        afterJsonb: {
          persistedToEnv: updated.persistedToEnv,
          persistedInVault: updated.persistedInVault,
          publicWebhookBaseUrl: updated.publicWebhookBaseUrl,
          updatedPlatforms: updated.updatedPlatforms,
          platformModes: Object.fromEntries(
            updated.platforms.map((p) => [p.platform, p.mode]),
          ),
        },
        correlationId,
      })
      .catch(() => undefined);

    return createApiResponse(
      {
        publicWebhookBaseUrl: updated.publicWebhookBaseUrl,
        platforms: updated.platforms,
        persistedToEnv: updated.persistedToEnv,
        persistedInVault: updated.persistedInVault,
      },
      {
        correlationId,
        service: this.config.serviceName,
      },
    );
  }

  /**
   * Starts Popup OAuth2 authorization for `facebook-messenger | zalo-oa | shopee | tiktok-shop`.
   * Returns `{ authorizationUrl, authorizeUrl, callbackUrl, redirectUri, state, platform }`
   * or redirects (`302`) when `?redirect=1`.
   */
  @Get('oauth/:platform/start')
  async startOmnichannelOAuth(
    @Param('platform') platformSlug: string,
    @Query() query: Record<string, unknown>,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() currentUser?: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const actor = assertSuperAdminWithMfa(
      currentUser ?? req.user,
      correlationId,
      this.config.serviceName,
    );
    if (!this.oauthOrderSync) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.DEPENDENCY_UNAVAILABLE,
          'Bộ điều phối ủy quyền OAuth Đa Kênh chưa sẵn sàng.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }

    const started = await this.oauthOrderSync.startPlatformOAuth({
      platformSlug,
      query: query ?? {},
      req,
      actor,
      correlationId,
    });

    res.setHeader('Cache-Control', 'no-store');
    if (query?.redirect === '1' || query?.redirect === 'true') {
      res.redirect(HttpStatus.FOUND, started.authorizationUrl);
      return;
    }
    res.status(HttpStatus.OK).json(
      createApiResponse<
        OmnichannelOAuthStartResponse & {
          authorizeUrl: string;
          callbackUrl: string;
        }
      >(started, {
        correlationId,
        service: this.config.serviceName,
      }),
    );
  }

  /**
   * Pulls recent marketplace orders from Shopee Shop / TikTok Shop live API when connected
   * (`0` fake orders when unconfigured; returns honest Vietnamese status).
   */
  @Post('connectors/:platform/sync-orders')
  @HttpCode(HttpStatus.OK)
  async syncPlatformOrders(
    @Param('platform') platformSlug: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @CurrentUser() currentUser?: JwtAccessPayload,
  ): Promise<ApiResponse<SyncMarketplaceOrdersResponse & { messageVi: string }>> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const actor = assertOmnichannelCskhAdminRole(
      currentUser ?? req.user,
      correlationId,
      this.config.serviceName,
    );
    if (!this.oauthOrderSync) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.DEPENDENCY_UNAVAILABLE,
          'Bộ đồng bộ đơn hàng sàn TMĐT chưa sẵn sàng.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }

    const synced = await this.oauthOrderSync.syncMarketplaceOrders({
      platformSlug,
      rawBody: body,
      correlationId,
    });

    await this.auditLogger
      ?.record({
        actorId: actor.sub,
        actorEmail: actor.email,
        action: 'OMNICHANNEL_MARKETPLACE_ORDERS_SYNCED',
        resourceType: 'OMNICHANNEL_LIVE_CONNECTORS',
        resourceId: platformSlug,
        afterJsonb: {
          syncedCount: synced.syncedCount,
          createdCount: synced.createdCount,
          updatedCount: synced.updatedCount,
        },
        correlationId,
      })
      .catch(() => undefined);

    return createApiResponse(synced, {
      correlationId,
      service: this.config.serviceName,
    });
  }

  @Post('orders/sync')
  @HttpCode(HttpStatus.OK)
  async syncAllMarketplaceOrders(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @CurrentUser() currentUser?: JwtAccessPayload,
  ): Promise<ApiResponse<SyncMarketplaceOrdersResponse & { messageVi: string }>> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    assertOmnichannelCskhAdminRole(
      currentUser ?? req.user,
      correlationId,
      this.config.serviceName,
    );
    if (!this.oauthOrderSync) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.DEPENDENCY_UNAVAILABLE,
          'Bộ đồng bộ đơn hàng sàn TMĐT chưa sẵn sàng.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
    const synced = await this.oauthOrderSync.syncMarketplaceOrders({
      rawBody: body,
      correlationId,
    });
    return createApiResponse(synced, {
      correlationId,
      service: this.config.serviceName,
    });
  }

  /**
   * Executes a real live HTTPS connection probe against Meta Graph `/me`, Zalo OA `/getoa`,
   * Shopee v2 `/get_shop_info`, or TikTok Shop `202309` `/shops`.
   * Strictly requires `Role.SUPER_ADMIN` + `mfaVerified === true`.
   */
  @Post('connectors/:platform/probe')
  @HttpCode(HttpStatus.OK)
  async probeOmnichannelConnector(
    @Param('platform') platformSlug: string,
    @Req() req: AuthenticatedRequest,
    @CurrentUser() currentUser?: JwtAccessPayload,
  ): Promise<ApiResponse<ProbeOmnichannelConnectorResponse>> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const actor = assertSuperAdminWithMfa(
      currentUser ?? req.user,
      correlationId,
      this.config.serviceName,
    );

    const platform =
      this.signatureService.resolveExternalPlatformSlug(platformSlug);
    const connectors = this.requireLiveConnectors(correlationId);
    const probeResult = await connectors.probePlatformConnection(platform);

    await this.auditLogger
      ?.record({
        actorId: actor.sub,
        actorEmail: actor.email,
        action: 'OMNICHANNEL_CONNECTOR_LIVE_PROBE',
        resourceType: 'OMNICHANNEL_LIVE_CONNECTORS',
        resourceId: platform,
        afterJsonb: {
          platform,
          ok: probeResult.ok,
          statusCode: probeResult.statusCode,
          accountId: probeResult.accountId,
          accountName: probeResult.accountName,
          latencyMs: probeResult.latencyMs,
        },
        correlationId,
      })
      .catch(() => undefined);

    return createApiResponse(probeResult, {
      correlationId,
      service: this.config.serviceName,
    });
  }

  /**
   * Admin / CSKH Staff Damage-Proof Forensics Evaluator
   * (`POST /api/v1/admin/omnichannel/forensics/evaluate-damage-proof`).
   * Strictly Layer-5 redacted (`0%` `WAC/COGS` leakage!).
   */
  @Post('forensics/evaluate-damage-proof')
  @HttpCode(HttpStatus.OK)
  async evaluateDamageProofEndpoint(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @CurrentUser() currentUser?: JwtAccessPayload,
  ): Promise<ApiResponse<EvaluateDamageProofResult>> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const actor = assertOmnichannelCskhAdminRole(
      currentUser ?? req.user,
      correlationId,
      this.config.serviceName,
    );

    const parsed = parseAdminEvaluateDamageProofInput(body);
    if (!parsed.ok) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          parsed.error,
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.BAD_REQUEST,
      );
    }

    const d = parsed.data;
    const resolvedPlatform = d.platform
      ? this.signatureService.resolveExternalPlatformSlug(d.platform)
      : null;

    const evaluated = await this.damageProofOrchestrator.evaluateDamageProof({
      imageBase64: d.imageBase64 ?? d.fileBase64 ?? null,
      sourceUrl: d.sourceUrl ?? null,
      fileName: d.fileName ?? null,
      mimeType: d.mimeType ?? null,
      sessionId: d.sessionId ?? null,
      platform: resolvedPlatform,
      orderCode: d.orderCode ?? null,
      externalOrderSn: d.externalOrderSn ?? null,
      skuCode: d.skuCode ?? null,
      referenceColorName: d.referenceColorName ?? null,
      referenceSkuImageBase64: d.referenceSkuImageBase64 ?? null,
      unitPriceVnd: d.unitPriceVnd ?? null,
      actorRoles: actor.roles,
      correlationId,
    });

    await this.auditLogger
      ?.record({
        actorId: actor.sub,
        actorEmail: actor.email,
        action: 'ADMIN_OMNICHANNEL_EVALUATE_DAMAGE_PROOF',
        resourceType: 'DAMAGE_PROOF_FORENSICS',
        resourceId: evaluated.orderCode ?? evaluated.externalOrderSn ?? 'ad-hoc',
        correlationId,
        extraMetadata: {
          actorRoles: actor.roles,
          skuCode: evaluated.resolvedSku.skuCode,
          skuMatchVerdict: evaluated.forensicsReport.skuMatchVerdict,
          elaAdvisoryFlag: evaluated.forensicsReport.elaAdvisoryFlag,
        },
      })
      .catch(() => undefined);

    const safePayload = redactRestrictedFields(
      evaluated,
      actor.roles,
      actor.permissions,
    );
    return createApiResponse(safePayload, {
      correlationId,
      service: this.config.serviceName,
    });
  }

  /**
   * Omnichannel Gateway Health, Funnel Cache, Coalescer & Recent Delivery Status
   * (`GET /api/v1/admin/omnichannel/status`).
   */
  @Get('status')
  @RequirePermissions(Permission.CHATBOT_SESSION_READ)
  getOmnichannelGatewayStatus(
    @Req() req: AuthenticatedRequest,
    @CurrentUser() currentUser?: JwtAccessPayload,
  ): ApiResponse<Record<string, unknown>> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const actor = assertOmnichannelCskhAdminRole(
      currentUser ?? req.user,
      correlationId,
      this.config.serviceName,
    );
    const roles = actor.roles;

    const payload = redactRestrictedFields(
      {
        enabledPlatforms: [
          'FACEBOOK_MESSENGER',
          'ZALO_OA',
          'SHOPEE_SHOP',
          'TIKTOK_SHOP',
        ],
        allowedMediaCdnDomains: ALLOWED_OMNICHANNEL_CDN_DOMAINS,
        coalescer: this.inboundCoalescer.getCoalescerMetrics(),
        trafficFunnel: this.trafficFunnel.getMetrics(),
        ...(this.webhookGuard
          ? { webhookGuard: this.webhookGuard.getMetrics() }
          : {}),
        ...(this.liveConnectors
          ? {
              publicWebhookBaseUrl:
                this.liveConnectors.detectPublicWebhookBaseUrl(req),
            }
          : {}),
        recentOutboundDeliveries: this.outboundDelivery.getRecentDeliveryJobs(20),
      },
      roles,
      actor.permissions,
    );

    return createApiResponse(payload, {
      correlationId,
      service: this.config.serviceName,
    });
  }
}

/**
 * Popup OAuth2 Browser Redirect Callback Controller (`/api/v1/admin/omnichannel/oauth/:platform/callback`).
 * Authenticates strictly via HMAC-SHA256 signed + single-use 10-min TTL CSRF `state` token
 * (since external OAuth provider browser redirects never carry an `Authorization: Bearer` header).
 */
@Controller(['api/v1/admin/omnichannel', 'bff/v1/admin/omnichannel'])
export class OmnichannelOAuthCallbackController {
  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(OmnichannelOAuthAndOrderSyncService)
    private readonly oauthOrderSync: OmnichannelOAuthAndOrderSyncService,
  ) {}

  @Get('oauth/:platform/callback')
  async handleOmnichannelOAuthCallback(
    @Param('platform') platformSlug: string,
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const { result, html } =
      await this.oauthOrderSync.handlePlatformOAuthCallback({
        platformSlug,
        query: query ?? {},
        correlationId,
      });

    res.setHeader('Cache-Control', 'no-store');
    if (query?.format === 'json') {
      res.status(result.ok ? HttpStatus.OK : HttpStatus.BAD_REQUEST).json(
        createApiResponse<OmnichannelOAuthCallbackResult>(result, {
          correlationId,
          service: this.config.serviceName,
        }),
      );
      return;
    }

    res
      .status(HttpStatus.OK)
      .setHeader('Content-Type', 'text/html; charset=utf-8')
      .send(html);
  }
}
