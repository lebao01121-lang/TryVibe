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
  type ApiResponse,
  type CodSettlementBatchDTO,
  type OrderEditHistoryDTO,
  type PickingListDTO,
  type PnlWaterfallResponse,
  type PublicOrderLookupResponse,
} from '@atelier/contracts';
import {
  getOrCreateCorrelationId,
  getOrCreateTraceparent,
  type HeaderBag,
} from '@atelier/observability';
import {
  assertInternalSecret,
  extractHeader,
  timingSafeSecretEqual,
} from '../common/api-exception';
import { ORDER_CONFIG_TOKEN, SERVICE_NAME, type OrderRmaConfig } from '../config/env';
import {
  OrderRmaService,
  type CampaignRevenueSummaryDto,
  type CheckoutOrderResult,
  type ExtendedOrderDTO,
  type ExtendedShipmentDTO,
  type InternalAttributionSummaryDto,
  type InternalRfmMetricsResponseDto,
  type KolSeedingOrderResult,
  type KolSeedingSummaryDto,
  type OrderActorContext,
  type OrderEInvoicePayloadDto,
  type OrderMutationResult,
  type OrderOpsMetricsDto,
  type ReorderOrderResultDto,
} from '../services/order-rma.service';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
  const providedInternalSecret = extractHeader(headers, 'x-internal-secret');

  const actorRoles = rawRoles
    ? rawRoles
        .split(',')
        .map((role) => role.trim().toUpperCase())
        .filter((role) => role.length > 0)
    : [];

  const isInternal = Boolean(
    internalServiceSecret &&
      providedInternalSecret &&
      timingSafeSecretEqual(providedInternalSecret, internalServiceSecret),
  );

  return {
    userId: rawUserId && UUID_REGEX.test(rawUserId) ? rawUserId : null,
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
  ): Promise<ApiResponse<ExtendedOrderDTO[]>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const parsedLimit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined;
    const data = await this.orderRmaService.listAdminOrders({
      status,
      q,
      from,
      to,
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
    const actor = extractOrderActor(headers, this.config.internalServiceSecret);
    const data = await this.orderRmaService.listMyOrders(actor.userId);
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Get('v1/orders/public/lookup')
  async lookupPublicOrder(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<PublicOrderLookupResponse>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.orderRmaService.lookupPublicOrder(query);
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('v1/orders/admin/create')
  @HttpCode(HttpStatus.CREATED)
  async createAdminOrderPrimary(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<CheckoutOrderResult>> {
    const actor = extractOrderActor(headers, this.config.internalServiceSecret);
    const idempotencyKey =
      extractHeader(headers, 'idempotency-key') ?? extractHeader(headers, 'Idempotency-Key');
    const data = await this.orderRmaService.createAdminOrder(body, idempotencyKey, actor);
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('v1/orders/admin/cod-settlements/import')
  @HttpCode(HttpStatus.CREATED)
  async importCodSettlementPrimary(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<CodSettlementBatchDTO>> {
    const actor = extractOrderActor(headers, this.config.internalServiceSecret);
    const data = await this.orderRmaService.importCodSettlement(body, actor);
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Get('v1/orders/admin/cod-settlements')
  async listCodSettlementsPrimary(
    @Query('carrier') carrier: string | undefined,
    @Query('status') status: string | undefined,
    @Query('limit') limitRaw: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<CodSettlementBatchDTO[]>> {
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

  @Get('v1/orders/admin/cod-settlements/:batchId')
  async getCodSettlementByIdPrimary(
    @Param('batchId') batchId: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<CodSettlementBatchDTO>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.orderRmaService.getCodSettlementBatchById(batchId);
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Get('v1/orders/admin/shipments/:id/label-pdf')
  async getShipmentLabelPdfPrimary(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
    @Res() res: Response,
  ): Promise<void> {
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

  @Get('v1/orders/admin/shipments/:id/qr-svg')
  async getShipmentQrSvgPrimary(
    @Param('id') id: string,
    @Query('format') format: string | undefined,
    @Headers() headers: HeaderBag,
    @Res() res: Response,
  ): Promise<void> {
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

  @Post('v1/orders/admin/shipments/:id/cancel')
  @HttpCode(HttpStatus.OK)
  async cancelShipmentPrimary(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ shipment: ExtendedShipmentDTO; carrierResult: Record<string, unknown> }>> {
    const actor = extractOrderActor(headers, this.config.internalServiceSecret);
    const data = await this.orderRmaService.cancelShipmentById(id, body, actor);
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Patch('v1/orders/admin/:code')
  @HttpCode(HttpStatus.OK)
  async editAdminOrderPrimary(
    @Param('code') code: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<OrderMutationResult>> {
    const actor = extractOrderActor(headers, this.config.internalServiceSecret);
    const data = await this.orderRmaService.editOrderByAdmin(code, body, actor);
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Get('v1/orders/admin/:code/edit-history')
  async getOrderEditHistoryPrimary(
    @Param('code') code: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<OrderEditHistoryDTO[]>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.orderRmaService.getOrderEditHistory(code);
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('v1/orders/admin/:code/items/:itemId/cancel')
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
    const actor = extractOrderActor(headers, this.config.internalServiceSecret);
    const data = await this.orderRmaService.cancelOrderItemByAdmin(code, itemId, body, actor);
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('v1/orders/admin/:code/split-shipments')
  @HttpCode(HttpStatus.OK)
  async splitOrderShipmentsPrimary(
    @Param('code') code: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<ExtendedOrderDTO>> {
    const actor = extractOrderActor(headers, this.config.internalServiceSecret);
    const data = await this.orderRmaService.splitOrderShipments(code, body, actor);
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Get('v1/orders/admin/:code/picking-list')
  async getPickingListPrimary(
    @Param('code') code: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<PickingListDTO>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);
    const data = await this.orderRmaService.getPickingList(code, { correlationId, traceparent });
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('v1/orders/admin/:code/ship')
  @HttpCode(HttpStatus.OK)
  async shipOrderOrdersAdminAlias(
    @Param('code') code: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<ExtendedOrderDTO>> {
    const actor = extractOrderActor(headers, this.config.internalServiceSecret);
    const data = await this.orderRmaService.shipOrder(code, actor, body);
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Get('v1/orders/reports/pnl-source')
  async getPnlSourceReport(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<PnlWaterfallResponse>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.orderRmaService.getPnlSourceReport(query);
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Get('v1/admin/orders/reports/pnl-source')
  async getAdminPnlSourceReport(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<PnlWaterfallResponse>> {
    return this.getPnlSourceReport(query, headers);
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

  @Post('v1/orders/internal/kol-seeding')
  @HttpCode(HttpStatus.CREATED)
  async createKolSeedingOrderAlias(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<KolSeedingOrderResult>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const actor = extractOrderActor(headers, this.config.internalServiceSecret);
    const idempotencyKey =
      extractHeader(headers, 'idempotency-key') ?? extractHeader(headers, 'Idempotency-Key');
    const data = await this.orderRmaService.createKolSeedingOrder(body, idempotencyKey, actor);
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Get('v1/orders/internal/kol-seeding-summary')
  async getKolSeedingSummaryAlias(
    @Query('campaignId') campaignId: string | undefined,
    @Query('affiliateId') affiliateId: string | undefined,
    @Query('affiliateCode') affiliateCode: string | undefined,
    @Query('from') from: string | undefined,
    @Query('to') to: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<KolSeedingSummaryDto>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.orderRmaService.getKolSeedingSummary({
      campaignId,
      affiliateId,
      affiliateCode,
      from,
      to,
    });
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Get('v1/orders/internal/campaign-revenue-summary')
  async getCampaignRevenueSummaryAlias(
    @Query('campaignId') campaignId: string | undefined,
    @Query('utmCampaign') utmCampaign: string | undefined,
    @Query('from') from: string | undefined,
    @Query('to') to: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<CampaignRevenueSummaryDto>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.orderRmaService.getCampaignRevenueSummary({
      campaignId,
      utmCampaign,
      from,
      to,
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
    const actor = extractOrderActor(headers, this.config.internalServiceSecret);
    const data = isAdminOrderActor(actor)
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
    const actor = extractOrderActor(headers, this.config.internalServiceSecret);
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
    @Query('limit') limitRaw: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<ExtendedOrderDTO[]>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const parsedLimit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined;
    const data = await this.orderRmaService.listAdminOrders({
      status,
      q,
      from,
      to,
      limit: Number.isFinite(parsedLimit) ? parsedLimit : undefined,
    });
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('v1/admin/orders/:orderCode/cancel')
  @HttpCode(HttpStatus.OK)
  async cancelOrderAdmin(
    @Param('orderCode') orderCode: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<OrderMutationResult>> {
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

  @Post('v1/admin/orders/:orderCode/ship')
  @HttpCode(HttpStatus.OK)
  async shipOrder(
    @Param('orderCode') orderCode: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<ExtendedOrderDTO>> {
    const actor = extractOrderActor(headers, this.config.internalServiceSecret);
    const data = await this.orderRmaService.shipOrder(orderCode, actor, body);
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('v1/admin/orders')
  @HttpCode(HttpStatus.CREATED)
  async createAdminOrderAlias(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<CheckoutOrderResult>> {
    return this.createAdminOrderPrimary(body, headers);
  }

  @Patch('v1/admin/orders/:orderCode')
  @HttpCode(HttpStatus.OK)
  async editAdminOrderAlias(
    @Param('orderCode') orderCode: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<OrderMutationResult>> {
    return this.editAdminOrderPrimary(orderCode, body, headers);
  }

  @Get('v1/admin/orders/:orderCode/edit-history')
  async getOrderEditHistoryAlias(
    @Param('orderCode') orderCode: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<OrderEditHistoryDTO[]>> {
    return this.getOrderEditHistoryPrimary(orderCode, headers);
  }

  @Post('v1/admin/orders/:orderCode/items/:itemId/cancel')
  @HttpCode(HttpStatus.OK)
  async cancelOrderItemAlias(
    @Param('orderCode') orderCode: string,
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
    return this.cancelOrderItemPrimary(orderCode, itemId, body, headers);
  }

  @Post('v1/admin/orders/:orderCode/split-shipments')
  @HttpCode(HttpStatus.OK)
  async splitOrderShipmentsAlias(
    @Param('orderCode') orderCode: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<ExtendedOrderDTO>> {
    return this.splitOrderShipmentsPrimary(orderCode, body, headers);
  }

  @Get('v1/admin/orders/:orderCode/picking-list')
  async getPickingListAlias(
    @Param('orderCode') orderCode: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<PickingListDTO>> {
    return this.getPickingListPrimary(orderCode, headers);
  }

  @Get('v1/admin/shipments/:id/label-pdf')
  async getShipmentLabelPdfAlias(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
    @Res() res: Response,
  ): Promise<void> {
    return this.getShipmentLabelPdfPrimary(id, headers, res);
  }

  @Get('v1/admin/shipments/:id/qr-svg')
  async getShipmentQrSvgAlias(
    @Param('id') id: string,
    @Query('format') format: string | undefined,
    @Headers() headers: HeaderBag,
    @Res() res: Response,
  ): Promise<void> {
    return this.getShipmentQrSvgPrimary(id, format, headers, res);
  }

  @Post('v1/admin/shipments/:id/cancel')
  @HttpCode(HttpStatus.OK)
  async cancelShipmentAlias(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ shipment: ExtendedShipmentDTO; carrierResult: Record<string, unknown> }>> {
    return this.cancelShipmentPrimary(id, body, headers);
  }

  @Post('v1/admin/cod-settlements/import')
  @HttpCode(HttpStatus.CREATED)
  async importCodSettlementAlias(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<CodSettlementBatchDTO>> {
    return this.importCodSettlementPrimary(body, headers);
  }

  @Get('v1/admin/cod-settlements')
  async listCodSettlementsAlias(
    @Query('carrier') carrier: string | undefined,
    @Query('status') status: string | undefined,
    @Query('limit') limitRaw: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<CodSettlementBatchDTO[]>> {
    return this.listCodSettlementsPrimary(carrier, status, limitRaw, headers);
  }

  @Get('v1/admin/cod-settlements/:batchId')
  async getCodSettlementByIdAlias(
    @Param('batchId') batchId: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<CodSettlementBatchDTO>> {
    return this.getCodSettlementByIdPrimary(batchId, headers);
  }

  @Post('v1/admin/orders/:orderCode/deliver')
  @HttpCode(HttpStatus.OK)
  async deliverOrder(
    @Param('orderCode') orderCode: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<ExtendedOrderDTO>> {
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
