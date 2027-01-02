import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import {
  createApiResponse,
  ErrorCode,
  isValidUuid,
  type AdminOrdersRmaKpiCountsDto,
  type ApiMeta,
  type ApiResponse,
  type CodSettlementBatchDTO,
  type OrderEditHistoryDTO,
  type OrderTransferReferenceResolveResponse,
  type PickingListDTO,
  type PnlWaterfallResponse,
  type PublicOrderLookupResponse,
} from '@atelier/contracts';
import {
  getOrCreateCorrelationId,
  getOrCreateTraceparent,
  hasValidInternalSecret,
  type HeaderBag,
} from '@atelier/observability';
import {
  ApiDomainException,
  assertInternalSecret,
  extractHeader,
} from '../common/api-exception';
import { ORDER_CONFIG_TOKEN, SERVICE_NAME, type OrderRmaConfig } from '../config/env';
import {
  OrderRmaService,
  type CheckoutOrderResult,
  type ExtendedOrderDTO,
  type ExtendedShipmentDTO,
  type InternalAttributionSummaryDto,
  type InternalRfmMetricsResponseDto,
  type OrderActorContext,
  type OrderEInvoicePayloadDto,
  type OrderMutationResult,
  type OrderOpsMetricsDto,
  type ReorderOrderResultDto,
} from '../services/order-rma.service';

export function extractOrderActor(
  headers: HeaderBag,
  internalServiceSecret?: string,
): OrderActorContext {
  const correlationId = getOrCreateCorrelationId(headers);
  const traceparent = getOrCreateTraceparent(headers);
  const rawUserId = extractHeader(headers, 'x-user-id');
  const rawUserEmail = extractHeader(headers, 'x-user-email');
  const rawGuestId = extractHeader(headers, 'x-guest-session-id');
  const rawLoyaltyTier = extractHeader(headers, 'x-loyalty-tier');
  const rawRoles = extractHeader(headers, 'x-actor-roles');
  const portalScope = extractHeader(headers, 'x-portal-scope')?.toUpperCase();

  const hasVerifiedInternalSecret = hasValidInternalSecret(headers, internalServiceSecret);

  // SEC-COM-07: Never trust raw x-actor-roles unless verified by x-internal-secret!
  const actorRoles =
    hasVerifiedInternalSecret && rawRoles
      ? rawRoles
          .split(',')
          .map((role) => role.trim().toUpperCase())
          .filter((role) => role.length > 0)
      : [];

  const hasStaffRole =
    actorRoles.includes('SUPER_ADMIN') ||
    actorRoles.includes('ORDER_STAFF') ||
    actorRoles.includes('WAREHOUSE_MANAGER');
  const hasCustomerOrGuestIdentity = Boolean(
    (rawUserId && isValidUuid(rawUserId)) ||
      rawGuestId ||
      actorRoles.includes('CUSTOMER'),
  );
  // Privileged internal bypass applies ONLY to verified machine-to-machine or admin/staff calls,
  // NEVER to BFF-proxied customer/guest requests (preserving assertOrderOwnership & 24h VAT deadline).
  const isInternal =
    hasVerifiedInternalSecret &&
    portalScope !== 'STOREFRONT' &&
    (hasStaffRole || !hasCustomerOrGuestIdentity);

  return {
    userId: rawUserId && isValidUuid(rawUserId) ? rawUserId : null,
    actorEmail: rawUserEmail ? rawUserEmail.slice(0, 180) : null,
    guestSessionId: rawGuestId ? rawGuestId.slice(0, 128) : null,
    loyaltyTier: rawLoyaltyTier ? rawLoyaltyTier.toUpperCase() : null,
    actorRoles,
    isInternal,
    correlationId,
    traceparent,
  };
}

function isAdminOrderActor(actor: OrderActorContext): boolean {
  return (
    actor.isInternal ||
    actor.actorRoles.includes('SUPER_ADMIN') ||
    actor.actorRoles.includes('ORDER_STAFF')
  );
}

@Controller()
export class OrdersController {
  constructor(
    @Inject(ORDER_CONFIG_TOKEN) private readonly config: OrderRmaConfig,
    private readonly orderRmaService: OrderRmaService,
  ) {}

  @Get('v1/orders')
  async listOrders(
    @Query('status') status: string | undefined,
    @Query('q') q: string | undefined,
    @Query('from') from: string | undefined,
    @Query('to') to: string | undefined,
    @Query('limit') limitRaw: string | undefined,
    @Headers() headers: HeaderBag,
    @Query('orderChannel') orderChannel?: string,
    @Query('externalOrderSn') externalOrderSn?: string,
    @Query('externalBuyerHash') externalBuyerHash?: string,
    @Query('channel') channel?: string,
    @Query('affiliateCode') affiliateCode?: string,
    @Query('externalCreatorHandle') externalCreatorHandle?: string,
  ): Promise<ApiResponse<ExtendedOrderDTO[]>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const parsedLimit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined;
    const data = await this.orderRmaService.listAdminOrders({
      status,
      q,
      from,
      to,
      orderChannel: orderChannel ?? channel,
      externalOrderSn,
      externalBuyerHash,
      affiliateCode,
      externalCreatorHandle,
      limit: Number.isFinite(parsedLimit) ? parsedLimit : 500,
    });
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('v1/orders')
  @HttpCode(HttpStatus.CREATED)
  async createOrder(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<CheckoutOrderResult>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const actor = extractOrderActor(headers, this.config.internalServiceSecret);
    const idempotencyKey =
      extractHeader(headers, 'idempotency-key') ?? extractHeader(headers, 'Idempotency-Key');
    const data = await this.orderRmaService.createOrder(body, idempotencyKey, actor);
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Get('v1/orders/me')
  async listMyOrders(
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<ExtendedOrderDTO[]>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const actor = extractOrderActor(headers, this.config.internalServiceSecret);
    const data = await this.orderRmaService.listMyOrders(actor.userId);
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Get('v1/orders/me/resolve-reference')
  async resolveMyOrderTransferReference(
    @Query('query') query: string | undefined,
    @Query('q') q: string | undefined,
    @Query('reference') reference: string | undefined,
    @Query('orderCode') orderCode: string | undefined,
    @Query('receiptNumber') receiptNumber: string | undefined,
    @Query('transferContent') transferContent: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<OrderTransferReferenceResolveResponse>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const callerUserId = extractHeader(headers, 'x-user-id')?.trim();
    if (!callerUserId) {
      throw new ApiDomainException(
        HttpStatus.UNAUTHORIZED,
        ErrorCode.UNAUTHORIZED,
        'Yêu cầu đối soát tham chiếu đơn hàng cá nhân bắt buộc có định danh khách hàng đã xác thực.',
      );
    }
    const data = await this.orderRmaService.resolveOrderTransferReference({
      query,
      q,
      reference,
      orderCode,
      receiptNumber,
      transferContent,
      customerId: callerUserId,
    });
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Get('v1/orders/email-access/:orderCode')
  async getOrderBySignedEmailToken(
    @Param('orderCode') orderCode: string,
    @Query('t') token: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<Awaited<ReturnType<OrderRmaService['getOrderBySignedEmailToken']>>>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.orderRmaService.getOrderBySignedEmailToken(
      orderCode,
      token,
      correlationId,
    );
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Get('v1/orders/public/lookup')
  async lookupPublicOrder(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<PublicOrderLookupResponse>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.orderRmaService.lookupPublicOrder(query);
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post(['v1/orders/public-lookup/rma', 'v1/orders/public/lookup/rma'])
  @HttpCode(HttpStatus.CREATED)
  async createPublicLookupRma(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<Awaited<ReturnType<OrderRmaService['createPublicLookupRmaRequest']>>>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);
    const data = await this.orderRmaService.createPublicLookupRmaRequest(body, {
      correlationId,
      traceparent,
    });
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post(['v1/orders/admin/create', 'v1/admin/orders'])
  @HttpCode(HttpStatus.CREATED)
  async createAdminOrderPrimary(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<CheckoutOrderResult>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const actor = extractOrderActor(headers, this.config.internalServiceSecret);
    const idempotencyKey =
      extractHeader(headers, 'idempotency-key') ?? extractHeader(headers, 'Idempotency-Key');
    const data = await this.orderRmaService.createAdminOrder(body, idempotencyKey, actor);
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post(['v1/orders/admin/cod-settlements/import', 'v1/admin/cod-settlements/import'])
  @HttpCode(HttpStatus.CREATED)
  async importCodSettlementPrimary(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<CodSettlementBatchDTO>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const actor = extractOrderActor(headers, this.config.internalServiceSecret);
    const data = await this.orderRmaService.importCodSettlement(body, actor);
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Get(['v1/orders/admin/cod-settlements', 'v1/admin/cod-settlements'])
  async listCodSettlementsPrimary(
    @Query('carrier') carrier: string | undefined,
    @Query('status') status: string | undefined,
    @Query('limit') limitRaw: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<CodSettlementBatchDTO[]>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const parsedLimit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined;
    const data = await this.orderRmaService.listCodSettlementBatches({
      carrier,
      status,
      limit: Number.isFinite(parsedLimit) ? parsedLimit : undefined,
    });
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Get(['v1/orders/admin/cod-settlements/:batchId', 'v1/admin/cod-settlements/:batchId'])
  async getCodSettlementByIdPrimary(
    @Param('batchId') batchId: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<CodSettlementBatchDTO>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.orderRmaService.getCodSettlementBatchById(batchId);
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Get(['v1/orders/admin/shipments/:id/label-pdf', 'v1/admin/shipments/:id/label-pdf'])
  async getShipmentLabelPdfPrimary(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
    @Res() res: Response,
  ): Promise<void> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);
    const result = await this.orderRmaService.getShipmentLabelPdf(id, {
      correlationId,
      traceparent,
    });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${result.fileName}"`);
    res.setHeader('Content-Length', String(result.buffer.length));
    res.setHeader('X-Correlation-Id', correlationId);
    res.status(HttpStatus.OK).send(result.buffer);
  }

  @Get(['v1/orders/admin/shipments/:id/qr-svg', 'v1/admin/shipments/:id/qr-svg'])
  async getShipmentQrSvgPrimary(
    @Param('id') id: string,
    @Query('format') format: string | undefined,
    @Headers() headers: HeaderBag,
    @Res() res: Response,
  ): Promise<void> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const result = await this.orderRmaService.getShipmentQrSvg(id);
    res.setHeader('X-Correlation-Id', correlationId);
    if (format?.trim().toLowerCase() === 'json') {
      res.status(HttpStatus.OK).json(
        createApiResponse(result, {
          correlationId,
          service: SERVICE_NAME,
        }),
      );
      return;
    }
    res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.status(HttpStatus.OK).send(result.svg);
  }

  @Post(['v1/orders/admin/shipments/:id/cancel', 'v1/admin/shipments/:id/cancel'])
  @HttpCode(HttpStatus.OK)
  async cancelShipmentPrimary(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ shipment: ExtendedShipmentDTO; carrierResult: Record<string, unknown> }>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const actor = extractOrderActor(headers, this.config.internalServiceSecret);
    const data = await this.orderRmaService.cancelShipmentById(id, body, actor);
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Patch(['v1/orders/admin/:code', 'v1/admin/orders/:code'])
  @HttpCode(HttpStatus.OK)
  async editAdminOrderPrimary(
    @Param('code') code: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<OrderMutationResult>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const actor = extractOrderActor(headers, this.config.internalServiceSecret);
    const data = await this.orderRmaService.editOrderByAdmin(code, body, actor);
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post(['v1/orders/admin/:code/confirm-cod', 'v1/admin/orders/:code/confirm-cod'])
  @HttpCode(HttpStatus.OK)
  async confirmCodOrderPrimary(
    @Param('code') code: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<ExtendedOrderDTO>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const actor = extractOrderActor(headers, this.config.internalServiceSecret);
    const data = await this.orderRmaService.confirmCodOrder(code, body, actor);
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Get(['v1/orders/admin/:code/edit-history', 'v1/admin/orders/:code/edit-history'])
  async getOrderEditHistoryPrimary(
    @Param('code') code: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<OrderEditHistoryDTO[]>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.orderRmaService.getOrderEditHistory(code);
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post(['v1/orders/admin/:code/items/:itemId/cancel', 'v1/admin/orders/:code/items/:itemId/cancel'])
  @HttpCode(HttpStatus.OK)
  async cancelOrderItemPrimary(
    @Param('code') code: string,
    @Param('itemId') itemId: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<
      OrderMutationResult & {
        cancelledOrderItemId: string;
        cancelledQty: number;
        refundAmountVnd: number;
      }
    >
  > {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const actor = extractOrderActor(headers, this.config.internalServiceSecret);
    const data = await this.orderRmaService.cancelOrderItemByAdmin(code, itemId, body, actor);
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post(['v1/orders/admin/:code/split-shipments', 'v1/admin/orders/:code/split-shipments'])
  @HttpCode(HttpStatus.OK)
  async splitOrderShipmentsPrimary(
    @Param('code') code: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<ExtendedOrderDTO>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const actor = extractOrderActor(headers, this.config.internalServiceSecret);
    const data = await this.orderRmaService.splitOrderShipments(code, body, actor);
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Get(['v1/orders/admin/:code/picking-list', 'v1/admin/orders/:code/picking-list'])
  async getPickingListPrimary(
    @Param('code') code: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<PickingListDTO>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);
    const data = await this.orderRmaService.getPickingList(code, { correlationId, traceparent });
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post(['v1/orders/admin/:code/ship', 'v1/admin/orders/:code/ship'])
  @HttpCode(HttpStatus.OK)
  async shipOrder(
    @Param('code') code: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<ExtendedOrderDTO>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const actor = extractOrderActor(headers, this.config.internalServiceSecret);
    const data = await this.orderRmaService.shipOrder(code, actor, body);
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Get(['v1/orders/reports/pnl-source', 'v1/admin/orders/reports/pnl-source'])
  async getPnlSourceReport(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<PnlWaterfallResponse>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.orderRmaService.getPnlSourceReport(query);
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Get(['v1/orders/internal/kpi-counts', 'v1/admin/kpi-counts', 'v1/admin/orders/kpi-counts'])
  async getAdminKpiCounts(
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<AdminOrdersRmaKpiCountsDto>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.orderRmaService.getAdminKpiCounts();
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Get('v1/orders/internal/rfm-metrics')
  async getInternalRfmMetrics(
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<InternalRfmMetricsResponseDto>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.orderRmaService.getInternalRfmMetrics();
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Get('v1/orders/internal/attribution-summary')
  async getInternalAttributionSummary(
    @Query('from') from: string | undefined,
    @Query('to') to: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<InternalAttributionSummaryDto>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.orderRmaService.getInternalAttributionSummary({ from, to });
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Get('v1/orders/internal/resolve-reference')
  async resolveOrderTransferReferenceAlias(
    @Query('query') query: string | undefined,
    @Query('q') q: string | undefined,
    @Query('reference') reference: string | undefined,
    @Query('orderCode') orderCode: string | undefined,
    @Query('receiptNumber') receiptNumber: string | undefined,
    @Query('transferContent') transferContent: string | undefined,
    @Query('customerId') customerId: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<OrderTransferReferenceResolveResponse>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.orderRmaService.resolveOrderTransferReference({
      query,
      q,
      reference,
      orderCode,
      receiptNumber,
      transferContent,
      customerId,
    });
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Get('v1/orders/internal/:code/einvoice-payload')
  async getInternalOrderEInvoicePayload(
    @Param('code') code: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<OrderEInvoicePayloadDto>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.orderRmaService.getOrderEInvoicePayload(code);
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Get('v1/orders/:orderCode')
  async getOrderByCode(
    @Param('orderCode') orderCode: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<ExtendedOrderDTO>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const actor = extractOrderActor(headers, this.config.internalServiceSecret);
    const data = await this.orderRmaService.getOrderByCode(orderCode, actor);
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('v1/orders/:code/reorder')
  @HttpCode(HttpStatus.OK)
  async reorderOrder(
    @Param('code') code: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<ReorderOrderResultDto>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const actor = extractOrderActor(headers, this.config.internalServiceSecret);
    const data = await this.orderRmaService.reorderFromOrder(code, actor);
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('v1/orders/:orderCode/cancel')
  @HttpCode(HttpStatus.OK)
  async cancelOrder(
    @Param('orderCode') orderCode: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<ExtendedOrderDTO | OrderMutationResult>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const actor = extractOrderActor(headers, this.config.internalServiceSecret);
    const hasAdminRole =
      actor.actorRoles.includes('SUPER_ADMIN') || actor.actorRoles.includes('ORDER_STAFF');
    const data = hasAdminRole
      ? await this.orderRmaService.cancelOrderByAdmin(orderCode, body, actor)
      : await this.orderRmaService.cancelOrderByCustomer(orderCode, body, actor);
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('v1/orders/:orderCode/complete')
  @HttpCode(HttpStatus.OK)
  async completeOrderDirect(
    @Param('orderCode') orderCode: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<OrderMutationResult>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const actor = extractOrderActor(headers, this.config.internalServiceSecret);
    if (!isAdminOrderActor(actor)) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        'Không có quyền hoàn tất đơn hàng trực tiếp.',
      );
    }
    const data = await this.orderRmaService.completeOrder(orderCode, body, actor);
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('v1/orders/:code/einvoice-request')
  @HttpCode(HttpStatus.OK)
  async requestOrderEInvoice(
    @Param('code') code: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<OrderEInvoicePayloadDto>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const actor = extractOrderActor(headers, this.config.internalServiceSecret);
    const data = await this.orderRmaService.requestOrderEInvoice(code, body, actor);
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Get('v1/admin/orders/ops-metrics')
  async getOrderOpsMetrics(
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<OrderOpsMetricsDto>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.orderRmaService.getOrderOpsMetrics();
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Get('v1/admin/orders')
  async listAdminOrders(
    @Query('status') status: string | undefined,
    @Query('q') q: string | undefined,
    @Query('from') from: string | undefined,
    @Query('to') to: string | undefined,
    @Query('page') pageRaw: string | undefined,
    @Query('limit') limitRaw: string | undefined,
    @Query('offset') offsetRaw: string | undefined,
    @Headers() headers: HeaderBag,
    @Query('orderChannel') orderChannel?: string,
    @Query('externalOrderSn') externalOrderSn?: string,
    @Query('externalBuyerHash') externalBuyerHash?: string,
    @Query('channel') channel?: string,
    @Query('affiliateCode') affiliateCode?: string,
    @Query('externalCreatorHandle') externalCreatorHandle?: string,
  ): Promise<
    ApiResponse<{
      items: ExtendedOrderDTO[];
      total: number;
      page: number;
      limit: number;
      totalPages: number;
      pagination: { page: number; limit: number; total: number; totalPages: number };
    }>
  > {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const parsedPage = pageRaw ? Number.parseInt(pageRaw, 10) : undefined;
    const parsedLimit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined;
    const parsedOffset = offsetRaw ? Number.parseInt(offsetRaw, 10) : undefined;
    const data = await this.orderRmaService.listAdminOrdersPaginated({
      status,
      q,
      from,
      to,
      orderChannel: orderChannel ?? channel,
      externalOrderSn,
      externalBuyerHash,
      affiliateCode,
      externalCreatorHandle,
      page: Number.isFinite(parsedPage) ? parsedPage : undefined,
      limit: Number.isFinite(parsedLimit) ? parsedLimit : undefined,
      offset: Number.isFinite(parsedOffset) ? parsedOffset : undefined,
    });
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
      total: data.total,
      page: data.page,
      limit: data.limit,
      totalPages: data.totalPages,
    } as Partial<ApiMeta>);
  }

  @Post('v1/admin/orders/:orderCode/cancel')
  @HttpCode(HttpStatus.OK)
  async cancelOrderAdmin(
    @Param('orderCode') orderCode: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<OrderMutationResult>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const actor = extractOrderActor(headers, this.config.internalServiceSecret);
    const data = await this.orderRmaService.cancelOrderByAdmin(orderCode, body, actor);
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('v1/admin/orders/:orderCode/complete')
  @HttpCode(HttpStatus.OK)
  async completeOrderAdmin(
    @Param('orderCode') orderCode: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<OrderMutationResult>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const actor = extractOrderActor(headers, this.config.internalServiceSecret);
    const data = await this.orderRmaService.completeOrder(orderCode, body, actor);
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('v1/admin/orders/:orderCode/pack')
  @HttpCode(HttpStatus.OK)
  async packOrder(
    @Param('orderCode') orderCode: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<ExtendedOrderDTO>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);
    const data = await this.orderRmaService.packOrder(orderCode, body, {
      correlationId,
      traceparent,
    });
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('v1/admin/orders/:orderCode/deliver')
  @HttpCode(HttpStatus.OK)
  async deliverOrder(
    @Param('orderCode') orderCode: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<ExtendedOrderDTO>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);
    const data = await this.orderRmaService.deliverOrder(
      orderCode,
      {
        correlationId,
        traceparent,
      },
      body,
    );
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('v1/admin/orders/:orderCode/refund-late-payment')
  @HttpCode(HttpStatus.OK)
  async refundLatePayment(
    @Param('orderCode') orderCode: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<Awaited<ReturnType<OrderRmaService['refundLatePayment']>>>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);
    const data = await this.orderRmaService.refundLatePayment(orderCode, {
      correlationId,
      traceparent,
    });
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }
}
