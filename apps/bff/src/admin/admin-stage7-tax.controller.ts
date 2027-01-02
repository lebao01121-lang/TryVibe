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
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  asRecord,
  createApiErrorResponse,
  ErrorCode,
  Permission,
  Role,
  type JwtAccessPayload,
} from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import type { Request, Response } from 'express';
import { HttpProxyService, type ProxyResponseResult } from '../common/http-proxy.service';
import { BffRedisService } from '../common/redis.service';
import {
  buildCanonicalQueryString,
  redactBffLayer5Fields,
} from '../common/sanitize';
import { BFF_CONFIG_TOKEN, type BffConfig } from '../config/env';
import { emitBffOrderUpdatedRealtimeNonFatal } from '../realtime/order-realtime-broadcaster.helper';
import { RealtimeGateway, RootRealtimeGateway } from '../realtime/realtime.gateway';
import { AuditLoggerService } from '../security/audit-logger.service';
import { CurrentUser, RequireAnyPermission, RequirePermissions } from '../security/auth-types';
import { AdminPortalGuard, JwtAuthGuard } from '../security/guards';
import { projectChatProofAndOrderByRole } from '../common/pii-projection';


function extractDataObject(body: unknown): Record<string, unknown> | null {
  const rec = asRecord(body);
  if (!rec) return null;
  const inner = asRecord(rec.data);
  return inner ?? rec;
}

function isJsonContentType(contentType: string): boolean {
  return contentType.toLowerCase().includes('application/json');
}

@Controller('api/v1/admin')
@UseGuards(JwtAuthGuard, AdminPortalGuard)
export class AdminStage7TaxController {
  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
    @Inject(AuditLoggerService) private readonly audit: AuditLoggerService,
    @Optional() @Inject(BffRedisService) private readonly redis?: BffRedisService,
    @Optional()
    @Inject(RealtimeGateway)
    private readonly realtimeGateway?: RealtimeGateway,
    @Optional()
    @Inject(RootRealtimeGateway)
    private readonly rootRealtimeGateway?: RootRealtimeGateway,
  ) {}

  private async emitTaxOrderUpdatedNonFatal(
    afterObj: Record<string, unknown> | null,
    fallbackOrderCode?: string | null,
    taxAction?: string,
  ): Promise<void> {
    const resolvedOrderCode =
      (typeof afterObj?.orderCode === 'string' && afterObj.orderCode.trim()) ||
      (typeof afterObj?.order_code === 'string' && afterObj.order_code.trim()) ||
      (typeof fallbackOrderCode === 'string' && fallbackOrderCode.trim()) ||
      null;
    const resolvedOrderId =
      (typeof afterObj?.orderId === 'string' && afterObj.orderId.trim()) ||
      (typeof afterObj?.order_id === 'string' && afterObj.order_id.trim()) ||
      null;
    await emitBffOrderUpdatedRealtimeNonFatal({
      orderCode: resolvedOrderCode,
      orderId: resolvedOrderId,
      payload: {
        source: 'einvoice',
        ...(taxAction ? { taxAction } : {}),
        ...(typeof afterObj?.status === 'string' ? { einvoiceStatus: afterObj.status } : {}),
        ...(typeof afterObj?.invoiceNumber === 'string'
          ? { einvoiceNumber: afterObj.invoiceNumber }
          : {}),
      },
      redis: this.redis,
      realtimeGateway: this.realtimeGateway,
      rootRealtimeGateway: this.rootRealtimeGateway,
    });
  }

  private buildTaxActorHeaders(user: JwtAccessPayload): Record<string, string> {
    return {
      'x-user-id': user.sub,
      'x-user-email': user.email,
      'x-actor-roles': user.roles.join(','),
      'x-internal-secret': this.config.internalServiceSecret,
    };
  }

  /**
   * Defense-in-depth RBAC + 2FA guard for E-Invoice management mutations
   * (`series POST`, `issue`, `issue-for-order`, `adjust`, `replace`, `cancel`).
   * Strictly requires `Permission.EINVOICE_MANAGE` (`SUPER_ADMIN`) + `mfaVerified === true`.
   * Rejects `ORDER_STAFF` or unverified-2FA sessions with hard `403 Forbidden`.
   */
  private assertEinvoiceManageWithMfa(
    user: JwtAccessPayload,
    correlationId: string,
  ): void {
    const canManage =
      user.roles.includes(Role.SUPER_ADMIN) ||
      (Array.isArray(user.permissions) &&
        user.permissions.includes(Permission.EINVOICE_MANAGE));

    if (!canManage) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.FORBIDDEN,
          'Chỉ SUPER_ADMIN có quyền einvoice.manage mới được thực hiện thao tác phát hành / điều chỉnh / thay thế / hủy Hóa đơn Điện tử.',
          {
            roles: user.roles,
            requiredPermission: Permission.EINVOICE_MANAGE,
          },
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.FORBIDDEN,
      );
    }

    if (user.mfaVerified !== true) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.MFA_REQUIRED,
          'Thao tác quản trị Hóa đơn Điện tử yêu cầu xác thực 2 lớp (2FA) trước khi thực thi.',
          { roles: user.roles },
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.FORBIDDEN,
      );
    }
  }

  private sanitizeTaxPayload<T>(payload: T, user: JwtAccessPayload): T {
    const layer5Clean = redactBffLayer5Fields(payload, user.roles);
    if (user.roles.includes(Role.SUPER_ADMIN)) {
      return layer5Clean;
    }
    return projectChatProofAndOrderByRole(layer5Clean, user.roles);
  }

  private sendJsonOrBinaryRedacted(
    res: Response,
    upstream: ProxyResponseResult,
    user: JwtAccessPayload,
  ): void {
    if (isJsonContentType(upstream.contentType)) {
      if (Buffer.isBuffer(upstream.body)) {
        try {
          const parsedJson = JSON.parse(upstream.body.toString('utf8')) as unknown;
          this.proxy.sendProxyResponse(
            res,
            { ...upstream, body: parsedJson },
            (payload) => this.sanitizeTaxPayload(payload, user),
          );
          return;
        } catch {
          // fall through if body is not valid JSON
        }
      } else {
        this.proxy.sendProxyResponse(res, upstream, (payload) =>
          this.sanitizeTaxPayload(payload, user),
        );
        return;
      }
    }
    this.proxy.sendProxyResponse(res, upstream);
  }

  // ============================================================================
  // 1. Admin Purchase Receipts (`payment_receipts` — payment-promo:4007)
  // ============================================================================

  @Get('receipts')
  @RequirePermissions(Permission.EINVOICE_READ)
  async listReceipts(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/receipts${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildTaxActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.sanitizeTaxPayload(payload, user),
    );
  }

  @Get('receipts/by-order/:orderCode')
  @RequirePermissions(Permission.EINVOICE_READ)
  async listReceiptsByOrder(
    @Param('orderCode') orderCode: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/receipts/by-order/${encodeURIComponent(orderCode)}`,
      req,
      extraHeaders: this.buildTaxActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.sanitizeTaxPayload(payload, user),
    );
  }

  @Get('receipts/:id/pdf')
  @RequireAnyPermission(Permission.EINVOICE_READ, Permission.ORDER_READ)
  async getReceiptPdf(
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
      extraHeaders: this.buildTaxActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.sendJsonOrBinaryRedacted(res, upstream, user);
  }

  // ============================================================================
  // 2. Admin E-Invoice Series (NĐ 123 / TT 78 — payment-promo:4007)
  // ============================================================================

  @Get('einvoices/series')
  @RequirePermissions(Permission.EINVOICE_READ)
  async listEInvoiceSeries(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/einvoices/series${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildTaxActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Post('einvoices/series')
  @RequirePermissions(Permission.EINVOICE_MANAGE)
  async createEInvoiceSeries(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertEinvoiceManageWithMfa(user, correlationId);

    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/v1/einvoices/series`,
      req,
      body: {
        ...bodyObj,
        actorId: user.sub,
        actorEmail: user.email,
        actorRole: user.roles[0] ?? Role.SUPER_ADMIN,
      },
      correlationId,
      timeoutMs: 20_000,
      extraHeaders: this.buildTaxActorHeaders(user),
    });

    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      const resourceId =
        typeof afterObj?.id === 'string'
          ? afterObj.id
          : typeof afterObj?.symbol === 'string'
            ? afterObj.symbol
            : null;
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_EINVOICE_SERIES_CREATED',
        resourceType: 'einvoice_series',
        resourceId,
        beforeJsonb: null,
        afterJsonb: afterObj,
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  // ============================================================================
  // 3. Admin E-Invoice Queries, Bulk Tax Export, Audit Logs & PDF/XML Downloads
  // ============================================================================

  @Get('einvoices/export')
  @RequirePermissions(Permission.EINVOICE_READ)
  async exportEInvoices(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/einvoices/export${qs ? `?${qs}` : ''}`,
      req,
      binary: true,
      timeoutMs: 30_000,
      extraHeaders: this.buildTaxActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.sendJsonOrBinaryRedacted(res, upstream, user);
  }

  @Get('einvoices/by-order/:orderCode')
  @RequirePermissions(Permission.EINVOICE_READ)
  async listEInvoicesByOrder(
    @Param('orderCode') orderCode: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/einvoices/by-order/${encodeURIComponent(orderCode)}`,
      req,
      extraHeaders: this.buildTaxActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.sanitizeTaxPayload(payload, user),
    );
  }

  @Get('einvoices')
  @RequirePermissions(Permission.EINVOICE_READ)
  async listEInvoices(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/einvoices${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildTaxActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.sanitizeTaxPayload(payload, user),
    );
  }

  @Get('einvoices/:id/audit-logs')
  @RequirePermissions(Permission.EINVOICE_READ)
  async getEInvoiceAuditLogs(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/einvoices/${encodeURIComponent(id)}/audit-logs`,
      req,
      extraHeaders: this.buildTaxActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.sanitizeTaxPayload(payload, user),
    );
  }

  @Get('einvoices/:id/pdf')
  @RequirePermissions(Permission.EINVOICE_READ)
  async getEInvoicePdf(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/einvoices/${encodeURIComponent(id)}/pdf`,
      req,
      binary: true,
      timeoutMs: 25_000,
      extraHeaders: this.buildTaxActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.sendJsonOrBinaryRedacted(res, upstream, user);
  }

  @Get('einvoices/:id/xml')
  @RequirePermissions(Permission.EINVOICE_READ)
  async getEInvoiceXml(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/einvoices/${encodeURIComponent(id)}/xml`,
      req,
      binary: true,
      timeoutMs: 25_000,
      extraHeaders: this.buildTaxActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.sendJsonOrBinaryRedacted(res, upstream, user);
  }

  // ============================================================================
  // 4. Admin E-Invoice Mutations (`einvoice.manage` + 2FA + Audit) & Resend
  // ============================================================================

  @Post('einvoices/issue-for-order')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.EINVOICE_MANAGE)
  async issueEInvoiceForOrder(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertEinvoiceManageWithMfa(user, correlationId);

    const bodyObj = asRecord(body) ?? {};
    const orderCode =
      typeof bodyObj.orderCode === 'string' ? bodyObj.orderCode.trim() : '';

    // Enrich with normalized order VAT payload from order-rma when caller passes only orderCode
    let orderPayload: Record<string, unknown> | null = asRecord(bodyObj.orderPayload);
    if (!orderPayload && orderCode) {
      const orderPayloadRes = await this.proxy.request({
        method: 'GET',
        url: `${this.config.orderRmaServiceUrl}/v1/orders/internal/${encodeURIComponent(orderCode)}/einvoice-payload`,
        req,
        correlationId,
        timeoutMs: 12_000,
        extraHeaders: this.buildTaxActorHeaders(user),
      });
      if (orderPayloadRes.ok) {
        orderPayload = extractDataObject(orderPayloadRes.body);
      }
    }

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/v1/einvoices/issue-for-order`,
      req,
      body: {
        ...(orderPayload ?? {}),
        ...bodyObj,
        ...(orderPayload ? { orderPayload } : {}),
        actorId: user.sub,
        actorEmail: user.email,
        actorRole: user.roles[0] ?? Role.SUPER_ADMIN,
      },
      correlationId,
      timeoutMs: 25_000,
      extraHeaders: this.buildTaxActorHeaders(user),
    });

    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      const resourceId =
        typeof afterObj?.id === 'string' ? afterObj.id : orderCode || null;
      await Promise.all([
        this.emitTaxOrderUpdatedNonFatal(afterObj, orderCode, 'EINVOICE_ISSUED'),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_EINVOICE_ISSUED_FOR_ORDER',
          resourceType: 'einvoice',
          resourceId,
          beforeJsonb: null,
          afterJsonb: afterObj,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
          extraMetadata: orderCode ? { orderCode } : undefined,
        }),
      ]);
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Post('einvoices/:id/issue')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.EINVOICE_MANAGE)
  async issueEInvoice(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertEinvoiceManageWithMfa(user, correlationId);

    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/v1/einvoices/${encodeURIComponent(id)}/issue`,
      req,
      body: {
        ...bodyObj,
        actorId: user.sub,
        actorEmail: user.email,
        actorRole: user.roles[0] ?? Role.SUPER_ADMIN,
      },
      correlationId,
      timeoutMs: 25_000,
      extraHeaders: this.buildTaxActorHeaders(user),
    });

    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      await Promise.all([
        this.emitTaxOrderUpdatedNonFatal(
          afterObj,
          typeof bodyObj.orderCode === 'string' ? bodyObj.orderCode : null,
          'EINVOICE_ISSUED',
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_EINVOICE_ISSUED',
          resourceType: 'einvoice',
          resourceId: id,
          beforeJsonb: null,
          afterJsonb: afterObj,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Post('einvoices/:id/adjust')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.EINVOICE_MANAGE)
  async adjustEInvoice(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertEinvoiceManageWithMfa(user, correlationId);

    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/v1/einvoices/${encodeURIComponent(id)}/adjust`,
      req,
      body: {
        ...bodyObj,
        actorId: user.sub,
        actorEmail: user.email,
        actorRole: user.roles[0] ?? Role.SUPER_ADMIN,
      },
      correlationId,
      timeoutMs: 25_000,
      extraHeaders: this.buildTaxActorHeaders(user),
    });

    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      await Promise.all([
        this.emitTaxOrderUpdatedNonFatal(
          afterObj,
          typeof bodyObj.orderCode === 'string' ? bodyObj.orderCode : null,
          'EINVOICE_ADJUSTED',
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_EINVOICE_ADJUSTED',
          resourceType: 'einvoice',
          resourceId: id,
          beforeJsonb: null,
          afterJsonb: afterObj,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
          extraMetadata:
            typeof bodyObj.reason === 'string' ? { reason: bodyObj.reason } : undefined,
        }),
      ]);
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Post('einvoices/:id/replace')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.EINVOICE_MANAGE)
  async replaceEInvoice(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertEinvoiceManageWithMfa(user, correlationId);

    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/v1/einvoices/${encodeURIComponent(id)}/replace`,
      req,
      body: {
        ...bodyObj,
        actorId: user.sub,
        actorEmail: user.email,
        actorRole: user.roles[0] ?? Role.SUPER_ADMIN,
      },
      correlationId,
      timeoutMs: 25_000,
      extraHeaders: this.buildTaxActorHeaders(user),
    });

    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      await Promise.all([
        this.emitTaxOrderUpdatedNonFatal(
          afterObj,
          typeof bodyObj.orderCode === 'string' ? bodyObj.orderCode : null,
          'EINVOICE_REPLACED',
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_EINVOICE_REPLACED',
          resourceType: 'einvoice',
          resourceId: id,
          beforeJsonb: null,
          afterJsonb: afterObj,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
          extraMetadata:
            typeof bodyObj.reason === 'string' ? { reason: bodyObj.reason } : undefined,
        }),
      ]);
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Post('einvoices/:id/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.EINVOICE_MANAGE)
  async cancelEInvoice(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertEinvoiceManageWithMfa(user, correlationId);

    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/v1/einvoices/${encodeURIComponent(id)}/cancel`,
      req,
      body: {
        ...bodyObj,
        actorId: user.sub,
        actorEmail: user.email,
        actorRole: user.roles[0] ?? Role.SUPER_ADMIN,
      },
      correlationId,
      timeoutMs: 25_000,
      extraHeaders: this.buildTaxActorHeaders(user),
    });

    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      await Promise.all([
        this.emitTaxOrderUpdatedNonFatal(
          afterObj,
          typeof bodyObj.orderCode === 'string' ? bodyObj.orderCode : null,
          'EINVOICE_CANCELLED',
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_EINVOICE_CANCELLED',
          resourceType: 'einvoice',
          resourceId: id,
          beforeJsonb: null,
          afterJsonb: afterObj,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
          extraMetadata: {
            ...(typeof bodyObj.reason === 'string' ? { reason: bodyObj.reason } : {}),
            ...(typeof bodyObj.form04ssRef === 'string'
              ? { form04ssRef: bodyObj.form04ssRef }
              : {}),
          },
        }),
      ]);
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Post('einvoices/:id/resend')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.EINVOICE_READ)
  async resendEInvoice(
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
      url: `${this.config.paymentPromoServiceUrl}/v1/einvoices/${encodeURIComponent(id)}/resend`,
      req,
      body: {
        ...bodyObj,
        actorId: user.sub,
        actorEmail: user.email,
        actorRole: user.roles[0] ?? Role.ORDER_STAFF,
      },
      correlationId,
      timeoutMs: 20_000,
      extraHeaders: this.buildTaxActorHeaders(user),
    });

    if (upstream.ok) {
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_EINVOICE_RESENT',
        resourceType: 'einvoice',
        resourceId: id,
        beforeJsonb: null,
        afterJsonb: extractDataObject(upstream.body),
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.sanitizeTaxPayload(payload, user),
    );
  }
}
