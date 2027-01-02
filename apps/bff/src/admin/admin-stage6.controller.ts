import {
  Body,
  Controller,
  Get,
  HttpCode,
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
import {
  AdminConfirmCodOrderDtoSchema,
  asRecord,
  createApiErrorResponse,
  ErrorCode,
  Permission,
  ZaloDocumentFormatQuerySchema,
  type JwtAccessPayload,
  type ZaloDocumentFormat,
} from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import type { Request, Response } from 'express';
import { CacheInvalidationService } from '../common/cache-invalidation.service';
import { HttpProxyService } from '../common/http-proxy.service';
import { projectAdminOrderPiiByUser } from '../common/pii-projection';
import {
  buildCanonicalQueryString,
  redactBffLayer5Fields,
} from '../common/sanitize';
import { isNestRouteMissing404 } from './admin-order-tax-enrichment.helper';
import { BFF_CONFIG_TOKEN, type BffConfig } from '../config/env';
import { AuditLoggerService } from '../security/audit-logger.service';
import {
  CurrentUser,
  RequireAnyPermission,
  RequirePermissions,
} from '../security/auth-types';
import { AdminPortalGuard, JwtAuthGuard } from '../security/guards';


function extractDataObject(body: unknown): Record<string, unknown> | null {
  const rec = asRecord(body);
  if (!rec) return null;
  const inner = asRecord(rec.data);
  return inner ?? rec;
}

@Controller('api/v1/admin')
@UseGuards(JwtAuthGuard, AdminPortalGuard)
export class AdminStage6Controller {
  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
    @Inject(CacheInvalidationService)
    private readonly cacheInvalidation: CacheInvalidationService,
    @Inject(AuditLoggerService) private readonly audit: AuditLoggerService,
  ) {}

  private buildActorHeaders(user: JwtAccessPayload): Record<string, string> {
    return {
      'x-user-id': user.sub,
      'x-user-email': user.email,
      'x-actor-roles': user.roles.join(','),
    };
  }

  private resolveZaloDocumentFormat(
    query: Record<string, unknown> | undefined,
    req: Request,
    res: Response,
    correlationId: string,
  ): ZaloDocumentFormat | null {
    const reqQuery = asRecord((req as unknown as { query?: unknown })?.query);
    let rawFormat: unknown = query?.format ?? reqQuery?.format;
    if (rawFormat === undefined && typeof req?.url === 'string') {
      const qIdx = req.url.indexOf('?');
      if (qIdx >= 0) {
        const params = new URLSearchParams(req.url.slice(qIdx + 1));
        const urlFmt = params.get('format');
        if (urlFmt !== null) {
          rawFormat = urlFmt;
        }
      }
    }
    const normalizedInput: Record<string, unknown> = {};
    if (rawFormat !== undefined && rawFormat !== null) {
      normalizedInput.format =
        typeof rawFormat === 'string' ? rawFormat.trim().toLowerCase() : rawFormat;
      if (normalizedInput.format === '') {
        delete normalizedInput.format;
      }
    }
    const parsed = ZaloDocumentFormatQuerySchema.safeParse(normalizedInput);
    if (!parsed.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Tham số format không hợp lệ (chỉ chấp nhận pdf hoặc png).',
          { issues: parsed.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return null;
    }
    return parsed.data.format;
  }

  private sendZaloBinaryOrJsonResponse(
    res: Response,
    upstream: Awaited<ReturnType<HttpProxyService['request']>>,
    format: ZaloDocumentFormat,
    fallbackFilenameStem: string,
    roles: JwtAccessPayload['roles'],
  ): void {
    res.setHeader('Cache-Control', 'no-store');
    if (upstream.ok && Buffer.isBuffer(upstream.body)) {
      const expectedMime = format === 'png' ? 'image/png' : 'application/pdf';
      const expectedExt = format === 'png' ? 'png' : 'pdf';
      const resolvedMime =
        upstream.contentType &&
        !upstream.contentType.toLowerCase().includes('application/octet-stream')
          ? upstream.contentType
          : expectedMime;
      const resolvedDisposition =
        upstream.contentDisposition && upstream.contentDisposition.trim().length > 0
          ? upstream.contentDisposition
          : `inline; filename="${fallbackFilenameStem}.${expectedExt}"`;
      res.setHeader('Content-Type', resolvedMime);
      res.setHeader('Content-Disposition', resolvedDisposition);
      this.proxy.sendProxyResponse(res, {
        ...upstream,
        contentType: resolvedMime,
        contentDisposition: resolvedDisposition,
      });
      return;
    }
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, roles),
    );
  }

  // ============================================================================
  // 1. Admin OMS/POS, Pre-Pack Edit, Split Shipments, AWB PDF/QR, COD & Exchange
  //    (order-rma:4006 — Layer-5 redacted for non-cost roles!)
  // ============================================================================

  @Post('orders')
  @RequirePermissions(Permission.ORDER_CREATE_POS)
  async createAdminOrder(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const forwardedBody = {
      ...bodyObj,
      createdByStaffId: user.sub,
      actorId: user.sub,
      actorEmail: user.email,
    };

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.orderRmaServiceUrl}/v1/orders/admin/create`,
      req,
      body: forwardedBody,
      correlationId,
      timeoutMs: 20_000,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      const resourceId =
        typeof afterObj?.orderCode === 'string'
          ? afterObj.orderCode
          : typeof afterObj?.id === 'string'
            ? afterObj.id
            : null;
      await Promise.all([
        this.cacheInvalidation.invalidateAndRevalidate(
          ['storefront', 'products', 'rack'],
          ['/', '/bo-suu-tap'],
          correlationId,
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_ORDER_CREATED_POS',
          resourceType: 'order',
          resourceId,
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

  @Post('orders/:code/confirm-cod')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.ORDER_MANAGE)
  async confirmCodOrder(
    @Param('code') code: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const trimmedCode = (code ?? '').trim();
    if (!trimmedCode) {
      res.setHeader('Cache-Control', 'no-store');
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

    const parsed = AdminConfirmCodOrderDtoSchema.safeParse(body);
    if (!parsed.success) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          parsed.error.issues[0]?.message ?? 'Dữ liệu xác nhận đơn COD không hợp lệ.',
          parsed.error.flatten(),
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const forwardedBody = {
      ...(parsed.data ?? {}),
      confirmedBy: parsed.data?.confirmedBy ?? user.email ?? user.sub,
      actorId: user.sub,
      actorEmail: user.email,
    };

    let upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.orderRmaServiceUrl}/v1/orders/admin/${encodeURIComponent(trimmedCode)}/confirm-cod`,
      req,
      body: forwardedBody,
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildActorHeaders(user),
    });
    if (isNestRouteMissing404(upstream)) {
      upstream = await this.proxy.request({
        method: 'POST',
        url: `${this.config.orderRmaServiceUrl}/v1/admin/orders/${encodeURIComponent(trimmedCode)}/confirm-cod`,
        req,
        body: forwardedBody,
        correlationId,
        timeoutMs: 15_000,
        extraHeaders: this.buildActorHeaders(user),
      });
    }

    if (upstream.ok) {
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_ORDER_COD_CONFIRMED',
        resourceType: 'order',
        resourceId: trimmedCode,
        afterJsonb: extractDataObject(upstream.body),
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      projectAdminOrderPiiByUser(payload, user),
    );
  }

  @Patch('orders/:code')
  @RequirePermissions(Permission.ORDER_EDIT)
  async editAdminOrder(
    @Param('code') code: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const forwardedBody = {
      ...bodyObj,
      editedBy: user.sub,
      editedByEmail: user.email,
      actorId: user.sub,
      actorEmail: user.email,
    };

    const upstream = await this.proxy.request({
      method: 'PATCH',
      url: `${this.config.orderRmaServiceUrl}/v1/orders/admin/${encodeURIComponent(code)}`,
      req,
      body: forwardedBody,
      correlationId,
      timeoutMs: 20_000,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_ORDER_EDITED',
        resourceType: 'order',
        resourceId: code,
        afterJsonb: extractDataObject(upstream.body),
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Get('orders/:code/edit-history')
  @RequirePermissions(Permission.ORDER_READ)
  async getOrderEditHistory(
    @Param('code') code: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.orderRmaServiceUrl}/v1/orders/admin/${encodeURIComponent(code)}/edit-history`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Post('orders/:code/items/:id/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.ORDER_EDIT)
  async cancelOrderItemAdmin(
    @Param('code') code: string,
    @Param('id') itemId: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const forwardedBody = {
      ...bodyObj,
      cancelledBy: user.sub,
      actorId: user.sub,
      actorEmail: user.email,
    };

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.orderRmaServiceUrl}/v1/orders/admin/${encodeURIComponent(code)}/items/${encodeURIComponent(itemId)}/cancel`,
      req,
      body: forwardedBody,
      correlationId,
      timeoutMs: 20_000,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      await Promise.all([
        this.cacheInvalidation.invalidateAndRevalidate(
          ['storefront', 'products', 'rack'],
          ['/', '/bo-suu-tap'],
          correlationId,
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_ORDER_ITEM_CANCELLED',
          resourceType: 'order_item',
          resourceId: `${code}:${itemId}`,
          afterJsonb: extractDataObject(upstream.body),
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Post('orders/:code/split-shipments')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.ORDER_MANAGE)
  async splitOrderShipments(
    @Param('code') code: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.orderRmaServiceUrl}/v1/orders/admin/${encodeURIComponent(code)}/split-shipments`,
      req,
      body: body ?? {},
      correlationId,
      timeoutMs: 20_000,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_ORDER_SHIPMENTS_SPLIT',
        resourceType: 'order',
        resourceId: code,
        afterJsonb: extractDataObject(upstream.body),
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Get('orders/:code/picking-list')
  @RequirePermissions(Permission.ORDER_READ)
  async getOrderPickingList(
    @Param('code') code: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.orderRmaServiceUrl}/v1/orders/admin/${encodeURIComponent(code)}/picking-list`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Get('shipments/:id/label-pdf')
  @RequirePermissions(Permission.ORDER_READ)
  async getShipmentLabelPdf(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.orderRmaServiceUrl}/v1/orders/admin/shipments/${encodeURIComponent(id)}/label-pdf`,
      req,
      binary: true,
      timeoutMs: 20_000,
      extraHeaders: this.buildActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Get('shipments/:id/qr-svg')
  @RequirePermissions(Permission.ORDER_READ)
  async getShipmentQrSvg(
    @Param('id') id: string,
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.orderRmaServiceUrl}/v1/orders/admin/shipments/${encodeURIComponent(id)}/qr-svg${qs ? `?${qs}` : ''}`,
      req,
      binary: true,
      extraHeaders: this.buildActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Post('shipments/:id/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.ORDER_MANAGE)
  async cancelShipmentAdmin(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.orderRmaServiceUrl}/v1/orders/admin/shipments/${encodeURIComponent(id)}/cancel`,
      req,
      body: body ?? {},
      correlationId,
      timeoutMs: 20_000,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_SHIPMENT_CANCELLED',
        resourceType: 'shipment',
        resourceId: id,
        afterJsonb: extractDataObject(upstream.body),
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Post('cod-settlements/import')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.ORDER_COD_RECONCILE)
  async importCodSettlement(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.orderRmaServiceUrl}/v1/orders/admin/cod-settlements/import`,
      req,
      body: {
        ...bodyObj,
        importedBy: user.sub,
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
        action: 'ADMIN_COD_SETTLEMENT_IMPORTED',
        resourceType: 'cod_settlement_batch',
        resourceId:
          typeof afterObj?.batchCode === 'string'
            ? afterObj.batchCode
            : typeof afterObj?.id === 'string'
              ? afterObj.id
              : null,
        afterJsonb: afterObj,
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Get('cod-settlements')
  @RequirePermissions(Permission.ORDER_COD_RECONCILE)
  async listCodSettlements(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.orderRmaServiceUrl}/v1/orders/admin/cod-settlements${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Get('cod-settlements/:id')
  @RequirePermissions(Permission.ORDER_COD_RECONCILE)
  async getCodSettlementById(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.orderRmaServiceUrl}/v1/orders/admin/cod-settlements/${encodeURIComponent(id)}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Post('rma/:id/create-replacement-order')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.ORDER_RMA_MANAGE)
  async createRmaReplacementOrder(
    @Param('id') rmaId: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.orderRmaServiceUrl}/v1/orders/admin/rma/${encodeURIComponent(rmaId)}/create-replacement-order`,
      req,
      body: {
        ...bodyObj,
        createdByStaffId: user.sub,
        actorId: user.sub,
        actorEmail: user.email,
      },
      correlationId,
      timeoutMs: 20_000,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      await Promise.all([
        this.cacheInvalidation.invalidateAndRevalidate(
          ['storefront', 'products', 'rack'],
          ['/', '/bo-suu-tap'],
          correlationId,
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'ADMIN_RMA_REPLACEMENT_ORDER_CREATED',
          resourceType: 'rma_request',
          resourceId: rmaId,
          afterJsonb: extractDataObject(upstream.body),
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  // ============================================================================
  // 2. 2-Step Warehouse Transfers (`IN_TRANSIT` -> `RECEIVED_PARTIAL` / `COMPLETED`)
  //    (inventory:4004 — Layer-5 redacted for non-cost roles!)
  // ============================================================================

  @Get('inventory/transfer-orders')
  @RequirePermissions(Permission.INVENTORY_STOCK_READ)
  async listWarehouseTransferOrders(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.inventoryServiceUrl}/v1/inventory/transfer-orders${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Get('inventory/transfer-orders/:id')
  @RequirePermissions(Permission.INVENTORY_STOCK_READ)
  async getWarehouseTransferOrderById(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.inventoryServiceUrl}/v1/inventory/transfer-orders/${encodeURIComponent(id)}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Post('inventory/transfer-orders')
  @RequirePermissions(Permission.INVENTORY_STOCK_WRITE)
  async createWarehouseTransferOrder(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.inventoryServiceUrl}/v1/inventory/transfer-orders`,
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
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'INVENTORY_TRANSFER_ORDER_CREATED',
        resourceType: 'warehouse_transfer_order',
        resourceId:
          typeof afterObj?.transferNumber === 'string'
            ? afterObj.transferNumber
            : typeof afterObj?.id === 'string'
              ? afterObj.id
              : null,
        afterJsonb: afterObj,
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Post('inventory/transfer-orders/:id/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.INVENTORY_STOCK_WRITE)
  async approveWarehouseTransferOrder(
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
      url: `${this.config.inventoryServiceUrl}/v1/inventory/transfer-orders/${encodeURIComponent(id)}/approve`,
      req,
      body: { ...bodyObj, actorId: user.sub, actorEmail: user.email },
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'INVENTORY_TRANSFER_ORDER_APPROVED',
        resourceType: 'warehouse_transfer_order',
        resourceId: id,
        afterJsonb: extractDataObject(upstream.body),
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Post('inventory/transfer-orders/:id/dispatch')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.INVENTORY_STOCK_WRITE)
  async dispatchWarehouseTransferOrder(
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
      url: `${this.config.inventoryServiceUrl}/v1/inventory/transfer-orders/${encodeURIComponent(id)}/dispatch`,
      req,
      body: { ...bodyObj, actorId: user.sub, actorEmail: user.email },
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: unknown = null;
    if (upstream.ok) {
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateAndRevalidate(
          ['storefront', 'products', 'rack', 'showrooms', 'bootstrap'],
          ['/', '/bo-suu-tap', '/cua-hang'],
          correlationId,
          ['storefront:showrooms*'],
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'INVENTORY_TRANSFER_ORDER_DISPATCHED',
          resourceType: 'warehouse_transfer_order',
          resourceId: id,
          afterJsonb: extractDataObject(upstream.body),
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
      revalidation = revalResult;
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) => {
      const clean = redactBffLayer5Fields(payload, user.roles);
      const rec = asRecord(clean);
      return revalidation && rec
        ? { ...rec, meta: { ...(asRecord(rec.meta) ?? {}), revalidation } }
        : clean;
    });
  }

  @Post('inventory/transfer-orders/:id/receive')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.INVENTORY_STOCK_WRITE)
  async receiveWarehouseTransferOrder(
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
      url: `${this.config.inventoryServiceUrl}/v1/inventory/transfer-orders/${encodeURIComponent(id)}/receive`,
      req,
      body: { ...bodyObj, actorId: user.sub, actorEmail: user.email },
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    let revalidation: unknown = null;
    if (upstream.ok) {
      const [revalResult] = await Promise.all([
        this.cacheInvalidation.invalidateAndRevalidate(
          ['storefront', 'products', 'rack', 'showrooms', 'bootstrap'],
          ['/', '/bo-suu-tap', '/cua-hang'],
          correlationId,
          ['storefront:showrooms*'],
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'INVENTORY_TRANSFER_ORDER_RECEIVED',
          resourceType: 'warehouse_transfer_order',
          resourceId: id,
          afterJsonb: extractDataObject(upstream.body),
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
      revalidation = revalResult;
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) => {
      const clean = redactBffLayer5Fields(payload, user.roles);
      const rec = asRecord(clean);
      return revalidation && rec
        ? { ...rec, meta: { ...(asRecord(rec.meta) ?? {}), revalidation } }
        : clean;
    });
  }

  @Post('inventory/transfer-orders/:id/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.INVENTORY_STOCK_WRITE)
  async cancelWarehouseTransferOrder(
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
      url: `${this.config.inventoryServiceUrl}/v1/inventory/transfer-orders/${encodeURIComponent(id)}/cancel`,
      req,
      body: { ...bodyObj, actorId: user.sub, actorEmail: user.email },
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      await Promise.all([
        this.cacheInvalidation.invalidateAndRevalidate(
          ['storefront', 'products', 'rack', 'showrooms'],
          ['/', '/bo-suu-tap', '/cua-hang'],
          correlationId,
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'INVENTORY_TRANSFER_ORDER_CANCELLED',
          resourceType: 'warehouse_transfer_order',
          resourceId: id,
          afterJsonb: extractDataObject(upstream.body),
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  // ============================================================================
  // 3. Admin B2B Procure-to-Pay Proxies (inventory:4004)
  //    KYC, MOQ Catalog, SLA, RFQs, PO Revisions, ASNs, 3-Way Match, RTV,
  //    Debit Notes, AP Installments, and Monthly Statements
  // ============================================================================

  @Get('procurement/suppliers/:id/profile')
  @RequireAnyPermission(Permission.INVENTORY_PO_READ, Permission.INVENTORY_STOCK_READ)
  async getSupplierKycProfile(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.inventoryServiceUrl}/v1/procurement/suppliers/${encodeURIComponent(id)}/profile`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Patch('procurement/suppliers/:id/profile')
  @RequireAnyPermission(Permission.INVENTORY_PO_CREATE, Permission.INVENTORY_PO_APPROVE)
  async updateSupplierKycProfile(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'PATCH',
      url: `${this.config.inventoryServiceUrl}/v1/procurement/suppliers/${encodeURIComponent(id)}/profile`,
      req,
      body,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'PROCUREMENT_SUPPLIER_PROFILE_UPDATED',
        resourceType: 'supplier',
        resourceId: id,
        afterJsonb: extractDataObject(upstream.body),
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Get('procurement/suppliers/:id/catalog')
  @RequireAnyPermission(Permission.INVENTORY_PO_READ, Permission.INVENTORY_STOCK_READ)
  async getSupplierSkuCatalog(
    @Param('id') id: string,
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.inventoryServiceUrl}/v1/procurement/suppliers/${encodeURIComponent(id)}/catalog${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Post('procurement/suppliers/:id/catalog')
  @RequireAnyPermission(Permission.INVENTORY_PO_CREATE, Permission.INVENTORY_PO_APPROVE)
  async upsertSupplierSkuCatalog(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.inventoryServiceUrl}/v1/procurement/suppliers/${encodeURIComponent(id)}/catalog`,
      req,
      body,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'PROCUREMENT_SUPPLIER_CATALOG_UPDATED',
        resourceType: 'supplier_sku_catalog',
        resourceId: id,
        afterJsonb: extractDataObject(upstream.body),
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Get('procurement/suppliers/:id/sla-scorecard')
  @RequireAnyPermission(Permission.INVENTORY_PO_READ, Permission.INVENTORY_STOCK_READ)
  async getSupplierSlaScorecard(
    @Param('id') id: string,
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.inventoryServiceUrl}/v1/procurement/suppliers/${encodeURIComponent(id)}/sla-scorecard${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Post('procurement/suppliers/:id/sla-scorecard/recompute')
  @HttpCode(HttpStatus.OK)
  @RequireAnyPermission(Permission.INVENTORY_PO_APPROVE, Permission.PROCUREMENT_RFQ_MANAGE)
  async recomputeSupplierSlaScorecard(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.inventoryServiceUrl}/v1/procurement/suppliers/${encodeURIComponent(id)}/sla-scorecard/recompute`,
      req,
      body: body ?? {},
      extraHeaders: this.buildActorHeaders(user),
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Get('procurement/purchase-orders/:id/revisions')
  @RequirePermissions(Permission.INVENTORY_PO_READ)
  async listPoRevisions(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.inventoryServiceUrl}/v1/procurement/purchase-orders/${encodeURIComponent(id)}/revisions`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Post('procurement/purchase-orders/:id/revise')
  @HttpCode(HttpStatus.OK)
  @RequireAnyPermission(Permission.INVENTORY_PO_APPROVE, Permission.INVENTORY_PO_CREATE)
  async revisePurchaseOrder(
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
      url: `${this.config.inventoryServiceUrl}/v1/procurement/purchase-orders/${encodeURIComponent(id)}/revise`,
      req,
      body: { ...bodyObj, actorId: user.sub, actorEmail: user.email },
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'PROCUREMENT_PO_REVISED',
        resourceType: 'purchase_order',
        resourceId: id,
        afterJsonb: extractDataObject(upstream.body),
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Post('procurement/purchase-orders/:id/revisions/:rid/decide')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.INVENTORY_PO_APPROVE)
  async decidePoRevision(
    @Param('id') id: string,
    @Param('rid') rid: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.inventoryServiceUrl}/v1/procurement/purchase-orders/${encodeURIComponent(id)}/revisions/${encodeURIComponent(rid)}/decide`,
      req,
      body: { ...bodyObj, actorId: user.sub, actorEmail: user.email },
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'PROCUREMENT_PO_REVISION_DECIDED',
        resourceType: 'po_revision',
        resourceId: `${id}:${rid}`,
        afterJsonb: extractDataObject(upstream.body),
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Get('procurement/invoices')
  @RequireAnyPermission(Permission.PROCUREMENT_3WAY_MATCH, Permission.INVENTORY_PO_READ)
  async listSupplierInvoices(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.inventoryServiceUrl}/v1/procurement/invoices${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Get('procurement/invoices/:id')
  @RequireAnyPermission(Permission.PROCUREMENT_3WAY_MATCH, Permission.INVENTORY_PO_READ)
  async getSupplierInvoiceById(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.inventoryServiceUrl}/v1/procurement/invoices/${encodeURIComponent(id)}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Post('procurement/invoices/:id/match')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.PROCUREMENT_3WAY_MATCH)
  async matchSupplierInvoice3Way(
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
      url: `${this.config.inventoryServiceUrl}/v1/procurement/invoices/${encodeURIComponent(id)}/match`,
      req,
      body: { ...bodyObj, actorId: user.sub, actorEmail: user.email },
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'PROCUREMENT_INVOICE_3WAY_MATCHED',
        resourceType: 'supplier_invoice',
        resourceId: id,
        afterJsonb: extractDataObject(upstream.body),
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Get('procurement/rtvs')
  @RequireAnyPermission(Permission.PROCUREMENT_RTV_MANAGE, Permission.INVENTORY_PO_READ)
  async listRtvs(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.inventoryServiceUrl}/v1/procurement/rtvs${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Post('procurement/rtvs')
  @RequirePermissions(Permission.PROCUREMENT_RTV_MANAGE)
  async createRtv(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.inventoryServiceUrl}/v1/procurement/rtvs`,
      req,
      body: { ...bodyObj, actorId: user.sub, actorEmail: user.email },
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'PROCUREMENT_RTV_CREATED',
        resourceType: 'return_to_vendor_order',
        resourceId: typeof afterObj?.id === 'string' ? afterObj.id : null,
        afterJsonb: afterObj,
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Get('procurement/rtvs/:id')
  @RequireAnyPermission(Permission.PROCUREMENT_RTV_MANAGE, Permission.INVENTORY_PO_READ)
  async getRtvById(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.inventoryServiceUrl}/v1/procurement/rtvs/${encodeURIComponent(id)}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Post('procurement/rtvs/:id/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.PROCUREMENT_RTV_MANAGE)
  async approveRtv(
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
      url: `${this.config.inventoryServiceUrl}/v1/procurement/rtvs/${encodeURIComponent(id)}/approve`,
      req,
      body: { ...bodyObj, actorId: user.sub, actorEmail: user.email },
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'PROCUREMENT_RTV_APPROVED',
        resourceType: 'return_to_vendor_order',
        resourceId: id,
        afterJsonb: extractDataObject(upstream.body),
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Post('procurement/rtvs/:id/ship')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.PROCUREMENT_RTV_MANAGE)
  async shipRtv(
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
      url: `${this.config.inventoryServiceUrl}/v1/procurement/rtvs/${encodeURIComponent(id)}/ship`,
      req,
      body: { ...bodyObj, actorId: user.sub, actorEmail: user.email },
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      await Promise.all([
        this.cacheInvalidation.invalidateAndRevalidate(
          ['storefront', 'products', 'rack'],
          ['/', '/bo-suu-tap'],
          correlationId,
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'PROCUREMENT_RTV_SHIPPED',
          resourceType: 'return_to_vendor_order',
          resourceId: id,
          afterJsonb: extractDataObject(upstream.body),
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
      ]);
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Get('procurement/debit-notes')
  @RequireAnyPermission(Permission.PROCUREMENT_RTV_MANAGE, Permission.INVENTORY_PO_READ)
  async listDebitNotes(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.inventoryServiceUrl}/v1/procurement/debit-notes${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Get('procurement/payables/:id/installments')
  @RequireAnyPermission(Permission.INVENTORY_PO_READ, Permission.FINANCE_COST_PRICE_READ)
  async listPayableInstallments(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.inventoryServiceUrl}/v1/procurement/payables/${encodeURIComponent(id)}/installments`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Post('procurement/payables/:id/installments')
  @RequireAnyPermission(
    Permission.INVENTORY_PO_APPROVE,
    Permission.PROCUREMENT_INBOUND_MANAGE,
  )
  async recordPayableInstallment(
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
      url: `${this.config.inventoryServiceUrl}/v1/procurement/payables/${encodeURIComponent(id)}/installments`,
      req,
      body: { ...bodyObj, actorId: user.sub, actorEmail: user.email },
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });

    if (upstream.ok) {
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'PROCUREMENT_PAYABLE_INSTALLMENT_RECORDED',
        resourceType: 'supplier_payable',
        resourceId: id,
        afterJsonb: extractDataObject(upstream.body),
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  // ============================================================================
  // 4. Architecture v9.0 Internal-Led Inbound ERP Endpoints (Admin :3001 Only)
  //    (MOQ Quote, Zalo PO Sheet PDF, Quick Direct GRN, Household Statement,
  //     RTV Slip PDF, Dynamic VietQR & Payment Advice)
  // ============================================================================

  @Get('procurement/suppliers/:id/moq-quote')
  @RequireAnyPermission(
    Permission.PROCUREMENT_INBOUND_MANAGE,
    Permission.INVENTORY_PO_CREATE,
    Permission.INVENTORY_PO_READ,
  )
  async getSupplierMoqQuote(
    @Param('id') id: string,
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.inventoryServiceUrl}/v1/procurement/suppliers/${encodeURIComponent(id)}/moq-quote${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Get('procurement/purchase-orders/:id/zalo-sheet')
  @RequireAnyPermission(Permission.PROCUREMENT_INBOUND_MANAGE, Permission.INVENTORY_PO_READ)
  async getPurchaseOrderZaloSheet(
    @Param('id') id: string,
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const format = this.resolveZaloDocumentFormat(query, req, res, correlationId);
    if (!format) {
      return;
    }
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.inventoryServiceUrl}/v1/procurement/purchase-orders/${encodeURIComponent(id)}/zalo-sheet?format=${encodeURIComponent(format)}`,
      req,
      binary: true,
      correlationId,
      timeoutMs: 20_000,
      extraHeaders: this.buildActorHeaders(user),
    });
    this.sendZaloBinaryOrJsonResponse(
      res,
      upstream,
      format,
      `${encodeURIComponent(id)}-zalo-sheet`,
      user.roles,
    );
  }

  @Post('procurement/purchase-orders/:id/mark-sent-zalo')
  @HttpCode(HttpStatus.OK)
  @RequireAnyPermission(Permission.PROCUREMENT_INBOUND_MANAGE, Permission.INVENTORY_PO_APPROVE)
  async markPoSentZalo(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.inventoryServiceUrl}/v1/procurement/purchase-orders/${encodeURIComponent(id)}/mark-sent-zalo`,
      req,
      body: { ...(asRecord(body) ?? {}), actorId: user.sub },
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });
    if (upstream.ok) {
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'PROCUREMENT_PO_MARKED_SENT_ZALO',
        resourceType: 'purchase_order',
        resourceId: id,
        afterJsonb: extractDataObject(upstream.body),
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Post('procurement/purchase-orders/:id/internal-revision')
  @HttpCode(HttpStatus.OK)
  @RequireAnyPermission(Permission.PROCUREMENT_INBOUND_MANAGE, Permission.INVENTORY_PO_APPROVE)
  async createInternalPoRevision(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.inventoryServiceUrl}/v1/procurement/purchase-orders/${encodeURIComponent(id)}/internal-revision`,
      req,
      body: { ...(asRecord(body) ?? {}), actorId: user.sub },
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });
    if (upstream.ok) {
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'PROCUREMENT_PO_INTERNAL_REVISION',
        resourceType: 'purchase_order',
        resourceId: id,
        afterJsonb: extractDataObject(upstream.body),
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Post('procurement/quick-grn')
  @RequireAnyPermission(Permission.PROCUREMENT_INBOUND_MANAGE, Permission.INVENTORY_GRN_APPROVE)
  async createQuickDirectGrn(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.inventoryServiceUrl}/v1/procurement/quick-grn`,
      req,
      body: { ...(asRecord(body) ?? {}), actorId: user.sub, actorEmail: user.email },
      correlationId,
      timeoutMs: 25_000,
      extraHeaders: this.buildActorHeaders(user),
    });
    if (upstream.ok) {
      const afterObj = extractDataObject(upstream.body);
      await Promise.all([
        this.cacheInvalidation.invalidateAndRevalidate(
          ['storefront', 'products', 'rack'],
          ['/', '/bo-suu-tap'],
          correlationId,
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'PROCUREMENT_QUICK_DIRECT_GRN_CREATED',
          resourceType: 'goods_receipt',
          resourceId:
            typeof asRecord(afterObj?.goodsReceipt)?.id === 'string'
              ? (asRecord(afterObj?.goodsReceipt)?.id as string)
              : null,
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

  @Post('procurement/invoices')
  @RequireAnyPermission(Permission.PROCUREMENT_3WAY_MATCH, Permission.PROCUREMENT_INBOUND_MANAGE)
  async submitAdminSupplierInvoice(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.inventoryServiceUrl}/v1/procurement/invoices`,
      req,
      body: { ...(asRecord(body) ?? {}), actorId: user.sub, actorEmail: user.email },
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });
    if (upstream.ok) {
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'PROCUREMENT_INVOICE_RECORDED',
        resourceType: 'supplier_invoice',
        resourceId:
          typeof asRecord(extractDataObject(upstream.body)?.invoice)?.id === 'string'
            ? (asRecord(extractDataObject(upstream.body)?.invoice)?.id as string)
            : null,
        afterJsonb: extractDataObject(upstream.body),
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Post('procurement/invoices/internal-statement')
  @RequireAnyPermission(Permission.PROCUREMENT_3WAY_MATCH, Permission.PROCUREMENT_INBOUND_MANAGE)
  async generateInternalStatement(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.inventoryServiceUrl}/v1/procurement/invoices/internal-statement`,
      req,
      body: { ...(asRecord(body) ?? {}), actorId: user.sub, actorEmail: user.email },
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });
    if (upstream.ok) {
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'PROCUREMENT_INTERNAL_STATEMENT_GENERATED',
        resourceType: 'supplier_invoice',
        resourceId:
          typeof asRecord(extractDataObject(upstream.body)?.invoice)?.id === 'string'
            ? (asRecord(extractDataObject(upstream.body)?.invoice)?.id as string)
            : null,
        afterJsonb: extractDataObject(upstream.body),
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Get(['procurement/invoices/:id/statement-pdf', 'procurement/invoices/:id/internal-statement'])
  @RequireAnyPermission(Permission.PROCUREMENT_3WAY_MATCH, Permission.INVENTORY_PO_READ)
  async getInternalStatementPdf(
    @Param('id') id: string,
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const format = this.resolveZaloDocumentFormat(query, req, res, correlationId);
    if (!format) {
      return;
    }
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.inventoryServiceUrl}/v1/procurement/invoices/${encodeURIComponent(id)}/statement-pdf?format=${encodeURIComponent(format)}`,
      req,
      binary: true,
      correlationId,
      timeoutMs: 20_000,
      extraHeaders: this.buildActorHeaders(user),
    });
    this.sendZaloBinaryOrJsonResponse(
      res,
      upstream,
      format,
      `${encodeURIComponent(id)}-bang-ke-doi-soat`,
      user.roles,
    );
  }

  @Get('procurement/rtvs/:id/slip-pdf')
  @RequireAnyPermission(Permission.PROCUREMENT_RTV_MANAGE, Permission.INVENTORY_PO_READ)
  async getRtvSlipPdf(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.inventoryServiceUrl}/v1/procurement/rtvs/${encodeURIComponent(id)}/slip-pdf`,
      req,
      binary: true,
      timeoutMs: 20_000,
      extraHeaders: this.buildActorHeaders(user),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Get('procurement/payables/:id/vietqr')
  @RequireAnyPermission(
    Permission.PROCUREMENT_INBOUND_MANAGE,
    Permission.INVENTORY_PO_APPROVE,
    Permission.FINANCE_COST_PRICE_READ,
  )
  async getPayableVietQr(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.inventoryServiceUrl}/v1/procurement/payables/${encodeURIComponent(id)}/vietqr`,
      req,
      extraHeaders: this.buildActorHeaders(user),
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Post('procurement/payables/:id/pay')
  @HttpCode(HttpStatus.OK)
  @RequireAnyPermission(
    Permission.PROCUREMENT_INBOUND_MANAGE,
    Permission.INVENTORY_PO_APPROVE,
  )
  async paySupplierPayable(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyRec = asRecord(body) ?? {};
    const forwardedBody: Record<string, unknown> = {
      ...bodyRec,
      ...(bodyRec.paymentProofImageUrl !== undefined
        ? { paymentProofImageUrl: bodyRec.paymentProofImageUrl }
        : {}),
      ...(bodyRec.paymentAdviceUrl !== undefined
        ? { paymentAdviceUrl: bodyRec.paymentAdviceUrl }
        : {}),
      ...(bodyRec.paymentProofObjectKey !== undefined
        ? { paymentProofObjectKey: bodyRec.paymentProofObjectKey }
        : {}),
      actorId: user.sub,
      actorEmail: user.email,
    };
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.inventoryServiceUrl}/v1/procurement/payables/${encodeURIComponent(id)}/pay`,
      req,
      body: forwardedBody,
      correlationId,
      extraHeaders: this.buildActorHeaders(user),
    });
    if (upstream.ok) {
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'PROCUREMENT_PAYABLE_PAID',
        resourceType: 'supplier_payable',
        resourceId: id,
        afterJsonb: extractDataObject(upstream.body),
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }
}
