import * as crypto from 'node:crypto';
import {
  HttpStatus,
  Inject,
  Injectable,
  OnApplicationShutdown,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import {
  AdminCancelOrderDtoSchema,
  AdminEditOrderSchema,
  CancelOrderItemSchema,
  CodReconciliationStatus,
  CompleteOrderDtoSchema,
  createEventEnvelope,
  ErrorCode,
  EVENT_NAMES,
  ExternalMarketplacePlatform,
  OrderChannel,
  OrderStatus,
  PaymentMethod,
  RmaStatus,
  ShipmentStatus,
  ShippingMethod,
  ShippingStatusUpdatedPayloadSchema,
  SplitShipmentRequestSchema,
  type AdminOrdersRmaKpiCountsDto,
  type CodSettlementBatchDTO,
  type CompleteRmaQcDTO,
  type MirroredExternalOrderSummary,
  type OrderEditHistoryDTO,
  type OrderTransferReferenceResolveResponse,
  type OutboundShipItemResult,
  type PaymentIntentResponseDTO,
  type PickingListDTO,
  type PnlWaterfallResponse,
  type PublicOrderLookupResponse,
  type RefundResponseDTO,
  type RmaItemDTO,
  type RmaReasonCode,
  type RmaRequestDTO,
  type RmaStatsSummaryDTO,
  type RmaType,
  type RmaExchangeMode,
  type ShipmentDTO,
  type ShipmentItemDTO,
  type ShipmentTrackingEventDTO,
  type ShippingAddressSnapshot,
} from '@atelier/contracts';
import {
  insertOutboxEvent,
  tryClaimProcessedEvent,
  type AtelierDbExecutor,
} from '@atelier/db-client';
import { createLogger, type HeaderBag } from '@atelier/observability';
import {
  UpstreamServicesClient,
  type CatalogSkuSnapshot,
  type FlashSaleReservationResult,
  type PackagingOptionInfo,
  type TraceContext,
  type WarehouseDirectoryItem,
} from '../clients/upstream-services.client';
import { ApiDomainException, parseWithZod } from '../common/api-exception';
import { ORDER_CONFIG_TOKEN, SERVICE_NAME, type OrderRmaConfig } from '../config/env';
import { OrderDbService } from '../db/order-db.service';
import { OrderRabbitMqService } from '../infra/rabbitmq.service';
import type {
  MappedWebhookOrderStatus,
  OriginWarehouseAddress,
  ShippingTrackingEventRecord,
} from '../shipping/shipping-provider.interface';
import { ShippingProviderRegistry } from '../shipping/shipping-provider.registry';
import { buildAwbLabelPdf } from '../shipping/awb-pdf.helper';
import { renderIsoQrSvg } from '../shipping/iso-qr.helper';
import {
  assertYaMeOnlineMinOrder,
  computeYaMeVipOrderDiscount,
  freezeYaMeOrderItemPolicy,
  isYaMeDeepMarkdown,
} from './yame-order-policy.util';
import {
  getCodSettlementBatchByIdEngine,
  importCodSettlementEngine,
  listCodSettlementBatchesEngine,
} from './cod-settlement.engine';
import {
  computeOrderBuyerFingerprint,
  getOrderBySignedEmailTokenEngine,
  invokeRecordAffiliateOrderNonFatal,
  lookupInternalOrdersByExternalSnEngine,
  lookupPublicOrderEngine,
  verifyPublicLookupOrderContact,
  mirrorExternalOrderEngine,
  normalizeAdminOrderChannelFilter,
  resolveOrderTransferReferenceEngine,
} from './external-order-lookup.engine';
import {
  computeVatRequestDeadline,
  getAdminKpiCountsEngine,
  getInternalAttributionSummaryEngine,
  getInternalRfmMetricsEngine,
  getKolSeedingSummaryEngine,
  getOrderEInvoicePayloadEngine,
  getOrderOpsMetricsEngine,
  getPnlSourceReportEngine,
  requestOrderEInvoiceEngine,
  validateOrderBuyerVatInfo,
} from './order-tax-analytics.engine';
import {
  approveRmaEngine,
  checkDeliveredPurchaseEngine,
  completeRmaQcEngine,
  createReplacementOrderForRmaEngine,
  createRmaRequestEngine,
  getAdminRmaByIdEngine,
  getRmaStatsEngine,
  listAdminRmasEngine,
  listAdminRmasPaginatedEngine,
  listOrderRmasEngine,
  loadRmaByIdOrCode,
  rejectRmaEngine,
} from './rma-lifecycle.engine';
import {
  AdminConfirmCodOrderDtoSchema,
  AdminCreateOrderRequestBodySchema,
  baseShippingFeeForMethod,
  batchAssignOrderItemWarehouses,
  batchFreezeOrderItemCogs,
  batchInsertOrderItems,
  CancelOrderBodySchema,
  CheckoutRequestBodySchema,
  codDueVnd,
  COD_DEPOSIT_RATE,
  COD_DEPOSIT_THRESHOLD_VND,
  COD_TRUST_SCORE_MIN,
  computeProportionalAllocations,
  CreateKolSeedingOrderSchema,
  EXCLUDE_KOL_SEEDING_SQL,
  extractAttributionFields,
  FREE_SHIP_THRESHOLD_VND,
  generateOrderCode,
  generateTrackingCode,
  inferSlotFromSlugOrName,
  isForwardOrderShippingTransition,
  isHcmProvince,
  KOL_SEEDING_CHANNEL,
  LOYALTY_MAX_REDEEM_PCT,
  LOYALTY_POINT_VALUE_VND,
  mapOrderItemRow,
  mapOrderRow,
  mapShipmentRow,
  ORDER_CONSUMER_GROUP,
  ORDER_TRYON_BONUS_CONSUMER_GROUP,
  PackOrderBodySchema,
  parseJsonValue,
  PaymentSucceededEventSchema,
  ShipOrderBodySchema,
  ShippingQuoteBodySchema,
  splitCodByParcelValue,
  TestExpireOrderSchema,
  toIsoString,
  UUID_REGEX,
  VIP_TRYON_ORDER_BONUS,
  type CheckoutOrderResult,
  type CreateReplacementOrderResult,
  type ExtendedOrderDTO,
  type ExtendedOrderItemDTO,
  type ExtendedRmaRequestDTO,
  type ExtendedShipmentDTO,
  type InternalAttributionSummaryDto,
  type InternalRfmMetricsResponseDto,
  type KolSeedingOrderResult,
  type KolSeedingSummaryDto,
  type OrderActorContext,
  type OrderEditHistoryRow,
  type OrderEInvoicePayloadDto,
  type OrderItemBatchInsertRow,
  type OrderItemRow,
  type OrderMutationResult,
  type OrderOpsMetricsDto,
  type OrderRmaEngineContext,
  type OrderRow,
  type ReorderCartItemDto,
  type ReorderOrderResultDto,
  type RmaItemRow,
  type RmaMutationResult,
  type RmaRow,
  type ShipmentItemRow,
  type ShipmentLabelPdfResult,
  type ShipmentQrSvgResult,
  type ShipmentRow,
  type ShippingQuoteResponseDto,
  type ShippingWebhookProcessResult,
} from './order-rma.types';
import { truncateRmaCustomerNote } from '@atelier/contracts';

export {
  computeProportionalAllocations,
  isSafeRmaEvidencePhotoUrl,
  KOL_SEEDING_CHANNEL,
  type CheckoutOrderResult,
  type CreateReplacementOrderResult,
  type ExtendedOrderDTO,
  type ExtendedOrderItemDTO,
  type ExtendedRmaRequestDTO,
  type ExtendedShipmentDTO,
  type InternalAttributionBucketDto,
  type InternalAttributionSummaryDto,
  type InternalRfmMetricItemDto,
  type InternalRfmMetricsResponseDto,
  type KolSeedingOrderResult,
  type KolSeedingSummaryDto,
  type OrderActorContext,
  type OrderEInvoicePayloadDto,
  type OrderEInvoicePayloadItemDto,
  type OrderMutationResult,
  type OrderOpsMetricsDto,
  type OrderOpsMetricsProductItem,
  type ReorderCartItemDto,
  type ReorderOrderResultDto,
  type RmaMutationResult,
  type ShipmentLabelPdfResult,
  type ShipmentQrSvgResult,
  type ShippingQuoteResponseDto,
  type ShippingWebhookProcessResult,
} from './order-rma.types';

function extractRecipientNameFromAddress(
  rawAddress: OrderRow['shipping_address_jsonb'],
): string | null {
  const parsed = parseJsonValue<Partial<ShippingAddressSnapshot> | null>(
    rawAddress as string | Partial<ShippingAddressSnapshot> | null | undefined,
    null,
  );
  const name = typeof parsed?.recipientName === 'string' ? parsed.recipientName.trim() : '';
  return name.length > 0 ? name : null;
}

@Injectable()
export class OrderRmaService implements OnModuleInit, OnModuleDestroy, OnApplicationShutdown {
  private readonly logger = createLogger(`${SERVICE_NAME}:saga`);
  private sweepTimer: NodeJS.Timeout | null = null;
  private sweeping = false;

  constructor(
    @Inject(ORDER_CONFIG_TOKEN) private readonly config: OrderRmaConfig,
    private readonly db: OrderDbService,
    private readonly rabbitmq: OrderRabbitMqService,
    private readonly upstream: UpstreamServicesClient,
    private readonly shippingRegistry: ShippingProviderRegistry,
  ) {}

  onModuleInit(): void {
    this.sweepTimer = setInterval(() => {
      void this.runExpirySweep('sweeper-timer').catch((error: unknown) => {
        this.logger.warn(
          { err: error instanceof Error ? error.message : String(error) },
          'Scheduled order expiry sweep encountered an error',
        );
      });
    }, this.config.sweeperIntervalMs);
    this.sweepTimer.unref?.();
  }

  onApplicationShutdown(): void {
    this.stopSweepTimer();
  }

  onModuleDestroy(): void {
    this.stopSweepTimer();
  }

  private stopSweepTimer(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  // ==========================================================================
  // Outbox & Event Helpers
  // ==========================================================================

  private async writeOutbox(
    executor: AtelierDbExecutor,
    params: {
      eventId?: string;
      eventName: string;
      routingKey?: string;
      aggregateType: 'ORDER' | 'RMA';
      aggregateId: string;
      correlationId: string;
      traceparent?: string | null;
      payload: Record<string, unknown>;
    },
  ): Promise<string> {
    const inserted = await insertOutboxEvent(executor, {
      eventId: params.eventId,
      aggregateType: params.aggregateType,
      aggregateId: params.aggregateId,
      eventType: params.eventName,
      routingKey: params.routingKey ?? params.eventName,
      correlationId: params.correlationId,
      traceparent: params.traceparent ?? null,
      payload: params.payload,
    });
    return inserted.id;
  }

  private async publishDomainEventNonFatal(
    routingKey: string,
    payload: Record<string, unknown>,
    correlationId: string,
    idempotencyKey?: string,
  ): Promise<void> {
    this.rabbitmq.notifyOutboxNewEvent?.();
    const envelope = createEventEnvelope({
      eventName: routingKey as typeof EVENT_NAMES[keyof typeof EVENT_NAMES],
      producer: SERVICE_NAME,
      correlationId,
      idempotencyKey,
      payload,
    });
    await this.rabbitmq.publishDomainEvent(
      routingKey,
      envelope as unknown as Record<string, unknown>,
    );
  }

  // ==========================================================================
  // DTO Hydration Helpers
  // ==========================================================================

  private buildEngineContext(): OrderRmaEngineContext {
    return {
      config: this.config,
      db: this.db,
      rabbitmq: this.rabbitmq,
      upstream: this.upstream,
      writeOutbox: (executor, params) => this.writeOutbox(executor, params),
      publishDomainEventNonFatal: (routingKey, payload, correlationId, idempotencyKey) =>
        this.publishDomainEventNonFatal(routingKey, payload, correlationId, idempotencyKey),
      hydrateOrders: (rows) => this.hydrateOrders(rows),
      loadOrderRowByCodeOrId: (codeOrId) => this.loadOrderRowByCodeOrId(codeOrId),
      loadAndHydrateOrderById: (orderId) => this.loadAndHydrateOrderById(orderId),
      hydrateRmas: (rows) => this.hydrateRmas(rows),
      assertOrderOwnership: (row, actor) => this.assertOrderOwnership(row, actor),
      ensureShipmentsForOrder: (executor, order, preferredWarehouseCode) =>
        this.ensureShipmentsForOrder(executor, order, preferredWarehouseCode),
      fetchWarehousesSafe: (trace) => this.fetchWarehousesSafe(trace),
    };
  }

  private mapOrderItemRow = mapOrderItemRow;
  private mapShipmentRow = mapShipmentRow;
  private mapOrderRow = mapOrderRow;
  private extractAttributionFields = extractAttributionFields;
  private validateOrderBuyerVatInfo = validateOrderBuyerVatInfo;

  private computeVatRequestDeadline(fromDate: Date = new Date()): Date {
    return computeVatRequestDeadline(this.config, fromDate);
  }

  private loadRmaByIdOrCode(rmaIdOrCode: string): Promise<RmaRow | null> {
    return loadRmaByIdOrCode(this.db, rmaIdOrCode);
  }

  private async hydrateOrders(orderRows: OrderRow[]): Promise<ExtendedOrderDTO[]> {
    if (orderRows.length === 0) {
      return [];
    }
    const orderIds = orderRows.map((o) => o.id);
    const parentIds = Array.from(
      new Set(orderRows.map((o) => o.parent_order_id).filter((id): id is string => Boolean(id))),
    );

    const [itemsRes, shipmentsRes, childOrdersRes, parentOrdersRes] = await Promise.all([
      this.db.query<OrderItemRow>(
        'SELECT * FROM order_items WHERE order_id = ANY($1::uuid[]) ORDER BY id ASC',
        [orderIds],
      ),
      this.db.query<ShipmentRow>(
        'SELECT * FROM shipments WHERE order_id = ANY($1::uuid[]) ORDER BY created_at ASC, updated_at DESC',
        [orderIds],
      ),
      this.db
        .query<{ id: string; order_code: string; parent_order_id: string }>(
          'SELECT id, order_code, parent_order_id FROM orders WHERE parent_order_id = ANY($1::uuid[]) ORDER BY created_at DESC',
          [orderIds],
        )
        .catch(() => ({ rows: [] as Array<{ id: string; order_code: string; parent_order_id: string }> })),
      parentIds.length > 0
        ? this.db
            .query<{ id: string; order_code: string }>(
              'SELECT id, order_code FROM orders WHERE id = ANY($1::uuid[])',
              [parentIds],
            )
            .catch(() => ({ rows: [] as Array<{ id: string; order_code: string }> }))
        : Promise.resolve({ rows: [] as Array<{ id: string; order_code: string }> }),
    ]);

    const itemsByOrder = new Map<string, ExtendedOrderItemDTO[]>();
    const orderItemById = new Map<string, ExtendedOrderItemDTO>();
    for (const row of itemsRes.rows) {
      const mapped = this.mapOrderItemRow(row);
      orderItemById.set(mapped.id, mapped);
      const list = itemsByOrder.get(row.order_id) ?? [];
      list.push(mapped);
      itemsByOrder.set(row.order_id, list);
    }

    const shipmentIds = shipmentsRes.rows.map((s) => s.id);
    const shipmentItemsByShipment = new Map<string, ShipmentItemDTO[]>();
    if (shipmentIds.length > 0) {
      const shipItemsRes = await this.db
        .query<ShipmentItemRow>(
          'SELECT * FROM shipment_items WHERE shipment_id = ANY($1::uuid[]) ORDER BY created_at ASC, id ASC',
          [shipmentIds],
        )
        .catch(() => ({ rows: [] as ShipmentItemRow[] }));
      for (const si of shipItemsRes.rows) {
        const oi = orderItemById.get(si.order_item_id);
        const list = shipmentItemsByShipment.get(si.shipment_id) ?? [];
        list.push({
          id: si.id,
          shipmentId: si.shipment_id,
          orderItemId: si.order_item_id,
          skuId: si.sku_id,
          skuCode: si.sku_code ?? oi?.skuCode,
          productName: si.product_name ?? oi?.productName,
          colorName: oi?.colorName,
          sizeCode: si.size_code ?? oi?.sizeCode,
          qty: Number(si.qty),
          supplierBatchCode: oi?.supplierBatchCode ?? null,
        });
        shipmentItemsByShipment.set(si.shipment_id, list);
      }
    }

    const shipmentsByOrder = new Map<string, ExtendedShipmentDTO[]>();
    for (const row of shipmentsRes.rows) {
      const list = shipmentsByOrder.get(row.order_id) ?? [];
      list.push(this.mapShipmentRow(row, shipmentItemsByShipment.get(row.id) ?? []));
      shipmentsByOrder.set(row.order_id, list);
    }

    const parentCodeById = new Map<string, string>();
    for (const p of parentOrdersRes.rows) {
      parentCodeById.set(p.id, p.order_code);
    }

    const replacementByParentId = new Map<string, { id: string; orderCode: string }>();
    for (const c of childOrdersRes.rows) {
      if (!replacementByParentId.has(c.parent_order_id)) {
        replacementByParentId.set(c.parent_order_id, { id: c.id, orderCode: c.order_code });
      }
    }

    return orderRows.map((row) => {
      const rep = replacementByParentId.get(row.id);
      const extRow = row as OrderRow & {
        platform_fee_vnd?: string | number | null;
        external_creator_handle?: string | null;
      };
      const base = this.mapOrderRow(
        row,
        itemsByOrder.get(row.id) ?? [],
        shipmentsByOrder.get(row.id) ?? [],
        {
          parentOrderCode: row.parent_order_id ? (parentCodeById.get(row.parent_order_id) ?? null) : null,
          replacementOrderId: rep?.id ?? null,
          replacementOrderCode: rep?.orderCode ?? null,
        },
      );
      return Object.assign(base, {
        platformFeeVnd: Math.max(0, Math.round(Number(extRow.platform_fee_vnd ?? 0))),
        externalCreatorHandle:
          typeof extRow.external_creator_handle === 'string' &&
          extRow.external_creator_handle.trim().length > 0
            ? extRow.external_creator_handle.trim()
            : null,
      });
    });
  }

  private async loadOrderRowByCodeOrId(codeOrId: string): Promise<OrderRow | null> {
    const cleaned = codeOrId.trim().replace(/^#+/, '').trim();
    if (!cleaned) {
      return null;
    }
    if (UUID_REGEX.test(cleaned)) {
      const exactUuidRes = await this.db.query<OrderRow>(
        'SELECT * FROM orders WHERE id = $1::uuid OR order_code = $2 LIMIT 1',
        [cleaned, cleaned],
      );
      if (exactUuidRes.rows[0]) {
        return exactUuidRes.rows[0];
      }
      const fallbackUuidRes = await this.db.query<OrderRow>(
        `SELECT *
         FROM orders
         WHERE UPPER(order_code) = UPPER($1)
            OR UPPER(external_order_sn) = UPPER($1)
         ORDER BY
           CASE WHEN UPPER(order_code) = UPPER($1) THEN 0 ELSE 1 END,
           created_at DESC
         LIMIT 1`,
        [cleaned],
      );
      return fallbackUuidRes.rows[0] ?? null;
    }

    const exactCodeRes = await this.db.query<OrderRow>(
      'SELECT * FROM orders WHERE order_code = $1 LIMIT 1',
      [cleaned],
    );
    if (exactCodeRes.rows[0]) {
      return exactCodeRes.rows[0];
    }

    const prefixMatch = /^(SHP|TTS|ZLO|ZOA|FBM)-(.+)$/i.exec(cleaned);
    if (prefixMatch) {
      const prefixUpper = (prefixMatch[1] ?? '').toUpperCase();
      const tail = (prefixMatch[2] ?? '').trim();
      const mappedChannel =
        prefixUpper === 'SHP'
          ? ExternalMarketplacePlatform.SHOPEE_SHOP
          : prefixUpper === 'TTS'
            ? ExternalMarketplacePlatform.TIKTOK_SHOP
            : prefixUpper === 'FBM'
              ? ExternalMarketplacePlatform.FACEBOOK_MESSENGER
              : ExternalMarketplacePlatform.ZALO_OA;

      if (tail.length > 0) {
        const res = await this.db.query<OrderRow>(
          `SELECT *
           FROM orders
           WHERE UPPER(order_code) = UPPER($1)
              OR UPPER(external_order_sn) = UPPER($1)
              OR (UPPER(order_channel) = $2 AND UPPER(external_order_sn) = UPPER($3))
           ORDER BY
             CASE
               WHEN UPPER(order_code) = UPPER($1) THEN 0
               WHEN UPPER(external_order_sn) = UPPER($1) THEN 1
               ELSE 2
             END,
             created_at DESC
           LIMIT 1`,
          [cleaned, mappedChannel, tail],
        );
        return res.rows[0] ?? null;
      }
    }

    const res = await this.db.query<OrderRow>(
      `SELECT *
       FROM orders
       WHERE UPPER(order_code) = UPPER($1)
          OR UPPER(external_order_sn) = UPPER($1)
       ORDER BY
         CASE WHEN UPPER(order_code) = UPPER($1) THEN 0 ELSE 1 END,
         created_at DESC
       LIMIT 1`,
      [cleaned],
    );
    return res.rows[0] ?? null;
  }

  private async hydrateRmas(rmaRows: RmaRow[]): Promise<ExtendedRmaRequestDTO[]> {
    if (rmaRows.length === 0) {
      return [];
    }
    const rmaIds = rmaRows.map((r) => r.id);
    const orderIds = Array.from(
      new Set([
        ...rmaRows.map((r) => r.order_id),
        ...rmaRows
          .map((r) => r.replacement_order_id)
          .filter((id): id is string => Boolean(id)),
      ]),
    );

    const [itemsRes, ordersRes, orderItemsRes] = await Promise.all([
      this.db.query<RmaItemRow>(
        'SELECT * FROM rma_items WHERE rma_id = ANY($1::uuid[]) ORDER BY id ASC',
        [rmaIds],
      ),
      this.db.query<{ id: string; order_code: string }>(
        'SELECT id, order_code FROM orders WHERE id = ANY($1::uuid[])',
        [orderIds],
      ),
      this.db
        .query<{ id: string; sku_code: string; product_name: string }>(
          'SELECT id, sku_code, product_name FROM order_items WHERE order_id = ANY($1::uuid[])',
          [Array.from(new Set(rmaRows.map((r) => r.order_id)))],
        )
        .catch(() => ({ rows: [] as Array<{ id: string; sku_code: string; product_name: string }> })),
    ]);

    const orderItemMeta = new Map<string, { skuCode: string; productName: string }>();
    for (const oi of orderItemsRes.rows) {
      orderItemMeta.set(oi.id, { skuCode: oi.sku_code, productName: oi.product_name });
    }

    const itemsByRma = new Map<string, RmaItemRow[]>();
    for (const row of itemsRes.rows) {
      const list = itemsByRma.get(row.rma_id) ?? [];
      list.push(row);
      itemsByRma.set(row.rma_id, list);
    }

    const orderCodeById = new Map<string, string>();
    for (const row of ordersRes.rows) {
      orderCodeById.set(row.id, row.order_code);
    }

    return rmaRows.map((row) => {
      const rmaLines = itemsByRma.get(row.id) ?? [];
      const primaryItem = rmaLines[0];
      const evidencePhotoUrls = parseJsonValue<string[]>(row.evidence_photos_jsonb, []);
      const qcResult = parseJsonValue<CompleteRmaQcDTO | null>(row.qc_checklist_jsonb, null);
      const shippingTrackingEvents = parseJsonValue<ShippingTrackingEventRecord[]>(
        row.shipping_tracking_events_jsonb,
        [],
      );
      const refundAmount = Number(row.refund_amount_vnd ?? 0);
      const totalQty = rmaLines.reduce((sum, li) => sum + Number(li.qty || 0), 0);

      const mappedItems: RmaItemDTO[] = rmaLines.map((li) => {
        const meta = orderItemMeta.get(li.order_item_id);
        const linePhotos = parseJsonValue<string[]>(li.evidence_photo_urls_jsonb, []);
        return {
          id: li.id,
          rmaId: li.rma_id,
          orderItemId: li.order_item_id,
          skuId: li.sku_id,
          skuCode: meta?.skuCode,
          productName: meta?.productName,
          targetSkuId: li.replacement_sku_id ?? row.replacement_sku_id ?? null,
          qty: Number(li.qty),
          reason: li.reason ?? null,
          evidencePhotoUrls: Array.isArray(linePhotos) ? linePhotos : [],
          supplierBatchCode: li.supplier_batch_code ?? null,
        };
      });
      const carrierAssignedEvt = Array.isArray(shippingTrackingEvents)
        ? [...shippingTrackingEvents]
            .reverse()
            .find((ev) => ev && ev.providerStatus === 'RETURN_CARRIER_ASSIGNED')
        : undefined;
      const returnCarrierCode =
        qcResult?.returnCarrierCode ??
        (carrierAssignedEvt && typeof carrierAssignedEvt.provider === 'string'
          ? carrierAssignedEvt.provider
          : null);
      const returnTrackingNumber =
        qcResult?.returnTrackingNumber ?? row.return_tracking_code ?? null;

      return {
        id: row.id,
        rmaCode: row.rma_code,
        orderId: row.order_id,
        orderCode: row.order_code ?? orderCodeById.get(row.order_id),
        orderItemId: primaryItem?.order_item_id ?? '',
        userId: row.user_id,
        productId: primaryItem?.product_id ?? '',
        skuId: primaryItem?.sku_id ?? '',
        targetSkuId: row.replacement_sku_id,
        qty: totalQty > 0 ? totalQty : 1,
        type: row.rma_type as RmaType,
        exchangeMode: row.exchange_mode as RmaExchangeMode,
        reasonCode: row.reason_code as RmaReasonCode,
        status: row.status as RmaStatus,
        customerNote: truncateRmaCustomerNote(row.customer_note),
        evidencePhotoUrls: Array.isArray(evidencePhotoUrls) ? evidencePhotoUrls : [],
        returnTrackingNumber,
        returnCarrierCode,
        exchangeReservationId: row.exchange_reservation_id,
        refundAmountVnd: refundAmount > 0 ? refundAmount : null,
        refundTransactionId: row.refund_transaction_id,
        replacementOrderId: row.replacement_order_id ?? null,
        replacementOrderCode: row.replacement_order_id
          ? (orderCodeById.get(row.replacement_order_id) ?? null)
          : null,
        priceDifferenceVnd: Number(row.price_difference_vnd ?? 0),
        items: mappedItems,
        qcResult,
        rejectionReason: row.rejection_reason ?? null,
        rejectedBy: row.rejected_by ?? null,
        rejectedAt: toIsoString(row.rejected_at),
        supplierBatchCode: primaryItem?.supplier_batch_code ?? null,
        returnTrackingCode: row.return_tracking_code ?? null,
        exchangeTrackingCode: row.exchange_tracking_code ?? null,
        shippingTrackingEvents: Array.isArray(shippingTrackingEvents)
          ? shippingTrackingEvents
          : [],
        createdAt: toIsoString(row.created_at) ?? new Date().toISOString(),
        updatedAt: toIsoString(row.updated_at) ?? new Date().toISOString(),
      };
    });
  }

  /**
   * Stage 6 B8 Fix: Creates 1:N shipments automatically grouped by each line's
   * `assigned_warehouse_code` (eliminating the legacy single-shipment `LIMIT 1` collapse!).
   */
  private async ensureShipmentsForOrder(
    executor: AtelierDbExecutor,
    order: {
      id: string;
      order_code: string;
      shipping_method: string;
      payment_method: string;
      grand_total_vnd: string | number;
      deposit_required_vnd: string | number;
      shipping_address_jsonb: ShippingAddressSnapshot | string;
    },
    preferredWarehouseCode?: string,
  ): Promise<ExtendedShipmentDTO[]> {
    const existingRes = await executor.query<ShipmentRow>(
      'SELECT * FROM shipments WHERE order_id = $1 AND cancelled_at IS NULL ORDER BY created_at ASC, id ASC',
      [order.id],
    );

    const orderItemsRes = await executor.query<OrderItemRow>(
      'SELECT * FROM order_items WHERE order_id = $1 ORDER BY id ASC',
      [order.id],
    );
    const activeItems = orderItemsRes.rows
      .map((item) => ({
        item,
        activeQty: Math.max(0, Number(item.qty) - Number(item.cancelled_qty ?? 0)),
      }))
      .filter((entry) => entry.activeQty > 0);

    if (existingRes.rows.length > 0) {
      // Backfill shipment_items lazily on legacy single-shipment rows if empty
      const firstExisting = existingRes.rows[0]!;
      const existingItemsRes = await executor
        .query<ShipmentItemRow>(
          'SELECT * FROM shipment_items WHERE shipment_id = ANY($1::uuid[])',
          [existingRes.rows.map((s) => s.id)],
        )
        .catch(() => ({ rows: [] as ShipmentItemRow[] }));
      if (existingItemsRes.rows.length === 0 && existingRes.rows.length === 1 && activeItems.length > 0) {
        const distinctWh = new Set(
          activeItems
            .map((e) => e.item.assigned_warehouse_code?.trim())
            .filter((wh): wh is string => Boolean(wh)),
        );
        // If legacy placeholder shipment exists on a multi-WH order before shipping, auto-split cleanly!
        if (distinctWh.size >= 2 && firstExisting.status === ShipmentStatus.READY_TO_PICK) {
          await executor.query('DELETE FROM shipments WHERE id = $1', [firstExisting.id]);
        } else {
          for (const { item, activeQty } of activeItems) {
            await executor
              .query(
                `INSERT INTO shipment_items (
                   id, shipment_id, order_item_id, sku_id, sku_code, product_name, size_code, qty
                 ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                 ON CONFLICT (shipment_id, order_item_id) DO NOTHING`,
                [
                  crypto.randomUUID(),
                  firstExisting.id,
                  item.id,
                  item.sku_id,
                  item.sku_code,
                  item.product_name,
                  item.size_code,
                  activeQty,
                ],
              )
              .catch(() => undefined);
          }
          return existingRes.rows.map((r) => this.mapShipmentRow(r));
        }
      } else {
        return existingRes.rows.map((r) => this.mapShipmentRow(r));
      }
    }

    const address = parseJsonValue<ShippingAddressSnapshot>(order.shipping_address_jsonb, {
      recipientName: '',
      phone: '',
      provinceName: '',
      districtName: '',
      wardName: '',
      streetLine: '',
    });

    const shippingMethod = order.shipping_method as ShippingMethod;
    let defaultWarehouseCode = preferredWarehouseCode?.trim() || 'HN_ATELIER';
    if (shippingMethod === ShippingMethod.AHAMOVE_2H || shippingMethod === ShippingMethod.PICKUP) {
      defaultWarehouseCode =
        preferredWarehouseCode?.trim() ||
        (isHcmProvince(address.provinceName || '') ? 'HCM_SHOWROOM' : 'HN_ATELIER');
    } else if (!preferredWarehouseCode) {
      defaultWarehouseCode = isHcmProvince(address.provinceName || '') ? 'HCM_SHOWROOM' : 'HN_ATELIER';
    }

    // Group active items by warehouse_code
    const grouped = new Map<string, Array<{ item: OrderItemRow; activeQty: number }>>();
    if (activeItems.length === 0) {
      grouped.set(defaultWarehouseCode, []);
    } else {
      for (const entry of activeItems) {
        const wh = entry.item.assigned_warehouse_code?.trim() || defaultWarehouseCode;
        const list = grouped.get(wh) ?? [];
        list.push(entry);
        grouped.set(wh, list);
      }
    }

    const carrier =
      shippingMethod === ShippingMethod.PICKUP ? 'SHOWROOM_PICKUP' : shippingMethod;

    const groups = Array.from(grouped.entries());
    const codShares = splitCodByParcelValue(
      codDueVnd(order),
      groups.map(([, list]) =>
        list.reduce((sum, e) => sum + Number(e.item.net_refundable_unit_vnd) * e.activeQty, 0),
      ),
    );

    const pendingShipments: Array<{
      id: string;
      warehouseCode: string;
      trackingCode: string;
      codCollectVnd: number;
      labelPdfUrl: string;
      codReconStatus: CodReconciliationStatus;
      weightGrams: number;
      shipItems: ShipmentItemDTO[];
    }> = [];
    const pendingShipItemRows: Array<{
      id: string;
      shipmentId: string;
      orderItemId: string;
      skuId: string;
      skuCode: string;
      productName: string;
      sizeCode: string;
      qty: number;
    }> = [];

    for (let idx = 0; idx < groups.length; idx += 1) {
      const [warehouseCode, entries] = groups[idx]!;
      const shipmentCodVnd = codShares[idx]!;

      const shipmentId = crypto.randomUUID();
      const trackingCode = generateTrackingCode(carrier, order.order_code);
      const weightGrams = Math.max(
        350,
        entries.reduce((sum, e) => sum + e.activeQty * 350, 0),
      );
      const labelPdfUrl = `/v1/orders/admin/shipments/${shipmentId}/label-pdf`;
      const codReconStatus =
        shipmentCodVnd > 0
          ? CodReconciliationStatus.UNRECONCILED
          : CodReconciliationStatus.NOT_APPLICABLE;

      const shipItems: ShipmentItemDTO[] = [];
      for (const { item, activeQty } of entries) {
        const siId = crypto.randomUUID();
        pendingShipItemRows.push({
          id: siId,
          shipmentId,
          orderItemId: item.id,
          skuId: item.sku_id,
          skuCode: item.sku_code,
          productName: item.product_name,
          sizeCode: item.size_code,
          qty: activeQty,
        });
        shipItems.push({
          id: siId,
          shipmentId,
          orderItemId: item.id,
          skuId: item.sku_id,
          skuCode: item.sku_code,
          productName: item.product_name,
          colorName: item.color_name,
          sizeCode: item.size_code,
          qty: activeQty,
        });
      }

      pendingShipments.push({
        id: shipmentId,
        warehouseCode,
        trackingCode,
        codCollectVnd: shipmentCodVnd,
        labelPdfUrl,
        codReconStatus,
        weightGrams,
        shipItems,
      });
    }

    const insertedShipments = await executor.query<ShipmentRow>(
      `INSERT INTO shipments (
         id, order_id, warehouse_code, carrier, tracking_code,
         status, pack_photo_url, cod_collect_vnd, label_pdf_url,
         cod_reconciliation_status, cod_remitted_vnd, weight_grams,
         created_at, updated_at
       )
       SELECT
         u.id, $2::uuid, u.warehouse_code, $3::text, u.tracking_code,
         $4::text, NULL, u.cod_collect_vnd, u.label_pdf_url,
         u.cod_reconciliation_status, 0, u.weight_grams,
         NOW(), NOW()
       FROM unnest(
         $1::uuid[], $5::text[], $6::text[], $7::bigint[], $8::text[], $9::text[], $10::int[]
       ) AS u(id, warehouse_code, tracking_code, cod_collect_vnd, label_pdf_url, cod_reconciliation_status, weight_grams)
       RETURNING *`,
      [
        pendingShipments.map((s) => s.id),
        order.id,
        carrier,
        ShipmentStatus.READY_TO_PICK,
        pendingShipments.map((s) => s.warehouseCode),
        pendingShipments.map((s) => s.trackingCode),
        pendingShipments.map((s) => s.codCollectVnd),
        pendingShipments.map((s) => s.labelPdfUrl),
        pendingShipments.map((s) => s.codReconStatus),
        pendingShipments.map((s) => s.weightGrams),
      ],
    );

    if (pendingShipItemRows.length > 0) {
      await executor
        .query(
          `INSERT INTO shipment_items (
             id, shipment_id, order_item_id, sku_id, sku_code, product_name, size_code, qty
           )
           SELECT u.id, u.shipment_id, u.order_item_id, u.sku_id, u.sku_code, u.product_name, u.size_code, u.qty
           FROM unnest(
             $1::uuid[], $2::uuid[], $3::uuid[], $4::uuid[], $5::text[], $6::text[], $7::text[], $8::int[]
           ) AS u(id, shipment_id, order_item_id, sku_id, sku_code, product_name, size_code, qty)
           ON CONFLICT (shipment_id, order_item_id) DO NOTHING`,
          [
            pendingShipItemRows.map((r) => r.id),
            pendingShipItemRows.map((r) => r.shipmentId),
            pendingShipItemRows.map((r) => r.orderItemId),
            pendingShipItemRows.map((r) => r.skuId),
            pendingShipItemRows.map((r) => r.skuCode),
            pendingShipItemRows.map((r) => r.productName),
            pendingShipItemRows.map((r) => r.sizeCode),
            pendingShipItemRows.map((r) => r.qty),
          ],
        )
        .catch(() => undefined);
    }

    const insertedById = new Map(insertedShipments.rows.map((r) => [r.id, r]));
    const created: ExtendedShipmentDTO[] = pendingShipments.map((ps) =>
      this.mapShipmentRow(insertedById.get(ps.id)!, ps.shipItems),
    );

    return created;
  }

  private async ensureShipmentForOrder(
    executor: AtelierDbExecutor,
    order: {
      id: string;
      order_code: string;
      shipping_method: string;
      payment_method: string;
      grand_total_vnd: string | number;
      deposit_required_vnd: string | number;
      shipping_address_jsonb: ShippingAddressSnapshot | string;
    },
    preferredWarehouseCode?: string,
  ): Promise<ExtendedShipmentDTO> {
    const shipments = await this.ensureShipmentsForOrder(executor, order, preferredWarehouseCode);
    return shipments[0]!;
  }

  /**
   * Finds the order a repeated request should return. An order that failed while being created gives its key
   * back first, so pressing "order" again makes a new one instead of returning the cancelled one.
   */
  private async findOrderByIdempotencyKey(key: string): Promise<OrderRow | null> {
    // reservation_id is written by the last creation step, so without it the order was never handed to the customer.
    await this.db.query(
      `UPDATE orders
       SET idempotency_key = LEFT('failed:' || id || ':' || idempotency_key, 128)
       WHERE idempotency_key = $1 AND reservation_id IS NULL AND status = ANY($2::text[])`,
      [key, [OrderStatus.CANCELLED, OrderStatus.FAILED_OUT_OF_STOCK]],
    );
    const res = await this.db.query<OrderRow>(
      'SELECT * FROM orders WHERE idempotency_key = $1 LIMIT 1',
      [key],
    );
    return res.rows[0] ?? null;
  }

  // ==========================================================================
  // 1. Checkout Order Saga (POST /v1/orders)
  // ==========================================================================

  async createOrder(
    rawBody: unknown,
    idempotencyKey: string | undefined,
    actor: OrderActorContext,
  ): Promise<CheckoutOrderResult> {
    if (!idempotencyKey || idempotencyKey.trim().length === 0) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Header Idempotency-Key là bắt buộc cho yêu cầu tạo đơn hàng.',
      );
    }
    const cleanIdempotencyKey = idempotencyKey.trim().slice(0, 128);

    // 1. Idempotency check BEFORE executing any downstream side effects
    const existingByKey = await this.findOrderByIdempotencyKey(cleanIdempotencyKey);
    if (existingByKey) {
      const [hydrated] = await this.hydrateOrders([existingByKey]);
      return {
        ...hydrated,
        order: hydrated,
        paymentIntent: hydrated.paymentIntent ?? null,
        idempotentReplay: true,
      };
    }

    // 2. Validate payload (client price fields are automatically stripped by Zod)
    const input = parseWithZod(CheckoutRequestBodySchema, rawBody);
    const defaultAddressText = [
      input.shippingAddress.streetLine,
      input.shippingAddress.wardName,
      input.shippingAddress.districtName,
      input.shippingAddress.provinceName,
    ]
      .filter(Boolean)
      .join(', ');
    const vatRequestState = this.validateOrderBuyerVatInfo(
      input.vatInvoiceRequested,
      input.buyerVatInfo,
      {
        fullName: input.shippingAddress.recipientName,
        address: defaultAddressText,
        email: input.customerEmail ?? actor.actorEmail ?? null,
      },
    );

    // 3. Resolve line items (body.items or current cart from cart-outfit)
    const slotBySkuId = new Map<string, string | null>();
    let cartPackagingOptionId: string | null = null;
    let cartGiftNote: string | null = null;

    let rawItems: Array<{
      skuId: string;
      qty: number;
      bundleGroupId: string | null;
      fromAiTryon: boolean;
    }>;

    if (input.items && input.items.length > 0) {
      rawItems = input.items.map((item) => ({
        skuId: item.skuId.trim(),
        qty: item.qty,
        bundleGroupId: item.bundleGroupId ?? null,
        fromAiTryon: Boolean(item.fromAiTryon),
      }));
    } else {
      const cart = await this.upstream.fetchCart(
        { userId: actor.userId, guestSessionId: actor.guestSessionId },
        actor,
      );
      if (!cart.items || cart.items.length === 0) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'Giỏ hàng hiện đang trống, vui lòng thêm sản phẩm trước khi thanh toán.',
        );
      }
      cartPackagingOptionId = cart.packagingOptionId ?? null;
      cartGiftNote = cart.giftNote ?? null;
      rawItems = cart.items.map((item) => {
        slotBySkuId.set(item.skuId, item.slot ?? null);
        return {
          skuId: item.skuId,
          qty: item.qty,
          bundleGroupId: item.bundleGroupId ?? null,
          fromAiTryon: Boolean(item.fromAiTryon),
        };
      });
    }

    // Merge duplicate SKU lines cleanly
    const mergedMap = new Map<
      string,
      { skuId: string; qty: number; bundleGroupId: string | null; fromAiTryon: boolean }
    >();
    for (const item of rawItems) {
      const prev = mergedMap.get(item.skuId);
      if (prev) {
        prev.qty += item.qty;
        prev.bundleGroupId = prev.bundleGroupId ?? item.bundleGroupId;
        prev.fromAiTryon = prev.fromAiTryon || item.fromAiTryon;
      } else {
        mergedMap.set(item.skuId, { ...item });
      }
    }
    const mergedItems = Array.from(mergedMap.values());
    const skuIds = mergedItems.map((i) => i.skuId);

    // 4. Authoritative Server Pricing from catalog-lookbook (NEVER trust client prices!)
    const snapshotMap = await this.upstream.fetchSkusSnapshot({ skuIds }, actor);
    const resolvedLines: Array<{
      skuId: string;
      qty: number;
      bundleGroupId: string | null;
      slot: string;
      snap: CatalogSkuSnapshot;
    }> = [];

    for (const line of mergedItems) {
      const snap = snapshotMap.get(line.skuId);
      if (!snap) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          `SKU "${line.skuId}" không tồn tại trong hệ thống danh mục.`,
          { skuId: line.skuId },
        );
      }
      const slot =
        slotBySkuId.get(line.skuId) ?? inferSlotFromSlugOrName(snap.productSlug, snap.productName);
      resolvedLines.push({
        skuId: snap.skuId,
        qty: line.qty,
        bundleGroupId: line.bundleGroupId,
        slot,
        snap,
      });
    }

    // Resolve active Flash Sale prices authoritatively when payment-promo exposes active items
    const activeFlashMap = new Map<
      string,
      { flashSaleId: string; flashPriceVnd: number; regularPriceVnd: number }
    >();
    if (typeof this.upstream.fetchActiveFlashSalesNonFatal === 'function') {
      const activeFlashItems = await this.upstream.fetchActiveFlashSalesNonFatal(actor);
      for (const fi of activeFlashItems) {
        if (fi.flashQuota > fi.flashSold && fi.flashPriceVnd > 0) {
          activeFlashMap.set(fi.skuId, {
            flashSaleId: fi.flashSaleId,
            flashPriceVnd: fi.flashPriceVnd,
            regularPriceVnd: fi.regularPriceVnd,
          });
        }
      }
    }

    const flashSaleItemsToReserve: Array<{ flashSaleId: string; skuId: string; qty: number }> = [];
    for (const line of resolvedLines) {
      const flash = activeFlashMap.get(line.skuId);
      if (flash && flash.flashPriceVnd < line.snap.effectivePriceVnd) {
        line.snap = {
          ...line.snap,
          salePriceVnd: flash.flashPriceVnd,
          effectivePriceVnd: flash.flashPriceVnd,
        };
        flashSaleItemsToReserve.push({
          flashSaleId: flash.flashSaleId,
          skuId: line.skuId,
          qty: line.qty,
        });
      }
    }

    const subtotalVnd = resolvedLines.reduce(
      (sum, line) => sum + line.snap.effectivePriceVnd * line.qty,
      0,
    );
    assertYaMeOnlineMinOrder(OrderChannel.STOREFRONT, subtotalVnd, false);

    const distinctSlots = new Set(resolvedLines.map((l) => l.slot).filter(Boolean)).size;
    const baseShippingFeeVnd = baseShippingFeeForMethod(input.shippingMethod);
    const rawPrimaryVoucher = input.voucherCode ?? input.promoCode ?? null;
    const normalizedVoucherCode =
      rawPrimaryVoucher && rawPrimaryVoucher.trim().length > 0
        ? rawPrimaryVoucher.trim().toUpperCase()
        : null;
    const normalizedShippingPromoCode =
      input.shippingPromoCode && input.shippingPromoCode.trim().length > 0
        ? input.shippingPromoCode.trim().toUpperCase()
        : null;

    const attribution = this.extractAttributionFields(input);

    // Fetch customer checkout profile early for loyaltyTier, Dual-Axis VIP 5–15% & COD trust score
    const checkoutProfile = actor.userId
      ? await this.upstream.fetchCustomerCheckoutProfile(actor.userId, actor)
      : null;
    const effectiveLoyaltyTier = checkoutProfile?.loyaltyTier ?? actor.loyaltyTier ?? 'MEMBER';
    const vipDiscountPct = checkoutProfile?.vipDiscountPct ?? 0;

    // 5. Evaluate Promotions (including stacked PRODUCT + SHIPPING) & Combo Discounts via payment-promo
    const priorPaidOrCompletedOrdersCount = actor.userId
      ? await this.countCustomerPaidOrCompletedOrders(actor.userId)
      : 0;
    const isNewCustomer = actor.userId ? priorPaidOrCompletedOrdersCount === 0 : undefined;

    const flashSkuSet = new Set(flashSaleItemsToReserve.map((f) => f.skuId));
    const promoItems = resolvedLines.map((line) => ({
      skuId: line.skuId,
      skuCode: line.snap.skuCode,
      productId: line.snap.productId,
      sizeCode: line.snap.sizeCode,
      basePriceVnd: line.snap.basePriceVnd,
      unitPriceVnd: line.snap.effectivePriceVnd,
      isDeepPromoItem: isYaMeDeepMarkdown(
        line.snap.basePriceVnd,
        line.snap.effectivePriceVnd,
        flashSkuSet.has(line.skuId),
      ),
      qty: line.qty,
      slot: line.slot,
      bundleGroupId: line.bundleGroupId,
    }));

    const promoEval = await this.upstream.evaluatePromotions(
      {
        items: promoItems,
        voucherCode: normalizedVoucherCode,
        shippingPromoCode: normalizedShippingPromoCode,
        shippingMethod: input.shippingMethod,
        shippingFeeVnd: baseShippingFeeVnd,
        subtotalVnd,
        userId: actor.userId,
        isNewCustomer,
        loyaltyTier: effectiveLoyaltyTier,
        ...(vipDiscountPct >= 5 ? { vipDiscountPct } : {}),
        comboDistinctSlots: distinctSlots,
      },
      actor,
    );

    if (promoEval.marginGuardPassed === false) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.PROMOTION_INVALID,
        promoEval.marginGuard?.message ||
          'Khuyến mãi tạm dừng do chạm ngưỡng bảo vệ biên lợi nhuận.',
        {
          marginGuardPassed: false,
          code: 'MARGIN_GUARD_BLOCKED',
        },
      );
    }

    if ((normalizedVoucherCode || normalizedShippingPromoCode) && !promoEval.valid) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.PROMOTION_INVALID,
        promoEval.reason ||
          `Mã khuyến mãi "${normalizedVoucherCode ?? normalizedShippingPromoCode}" không hợp lệ.`,
      );
    }

    // Tier-1 KOL Dual Attribution: if no `?ref=` cookie affiliateCode, resolve from voucher code!
    let resolvedAffiliateCode = attribution.affiliateCode;
    let resolvedCampaignId: string | null =
      input.campaignId ?? (promoEval.campaignId && UUID_REGEX.test(promoEval.campaignId) ? promoEval.campaignId : null);
    let affiliateAttributionSource: 'REF_LINK' | 'VOUCHER' = 'REF_LINK';
    let affiliateOwnerUserId: string | null = promoEval.linkedAffiliateUserId ?? null;

    if (!resolvedAffiliateCode && normalizedVoucherCode) {
      let candidateCode = promoEval.affiliateCode?.trim().toUpperCase() || null;
      let candidateUserId = promoEval.linkedAffiliateUserId ?? null;
      let candidateCampaignId = promoEval.campaignId ?? null;

      if (
        !candidateCode &&
        typeof this.upstream.resolveAffiliateByVoucherCodeNonFatal === 'function'
      ) {
        const resolved = await this.upstream.resolveAffiliateByVoucherCodeNonFatal(
          normalizedVoucherCode,
          actor,
        );
        if (resolved) {
          candidateCode = resolved.affiliateCode;
          candidateUserId = resolved.userId;
          candidateCampaignId = resolved.campaignId ?? candidateCampaignId;
        }
      }

      if (candidateCode) {
        const isSelfReferral = Boolean(
          actor.userId && candidateUserId && actor.userId.toLowerCase() === candidateUserId.toLowerCase(),
        );
        if (isSelfReferral) {
          this.logger.warn(
            {
              userId: actor.userId,
              voucherCode: normalizedVoucherCode,
              affiliateCode: candidateCode,
              correlationId: actor.correlationId,
            },
            'Blocked KOL self-referral attribution via voucher code',
          );
        } else {
          resolvedAffiliateCode = candidateCode;
          affiliateAttributionSource = 'VOUCHER';
          affiliateOwnerUserId = candidateUserId;
          if (!resolvedCampaignId && candidateCampaignId && UUID_REGEX.test(candidateCampaignId)) {
            resolvedCampaignId = candidateCampaignId;
          }
        }
      }
    } else if (
      resolvedAffiliateCode &&
      actor.userId &&
      affiliateOwnerUserId &&
      promoEval.affiliateCode?.toUpperCase() === resolvedAffiliateCode.toUpperCase() &&
      actor.userId.toLowerCase() === affiliateOwnerUserId.toLowerCase()
    ) {
      // Self-referral guard even when ref cookie matched own KOL voucher
      resolvedAffiliateCode = null;
    }

    const autoAppliedVoucherCode =
      !normalizedVoucherCode && promoEval.autoAppliedCode
        ? promoEval.autoAppliedCode.trim().toUpperCase()
        : null;
    const effectiveVoucherCode = normalizedVoucherCode ?? autoAppliedVoucherCode;
    const effectiveShippingPromoCode =
      normalizedShippingPromoCode ??
      (promoEval.shippingVoucherCode &&
      promoEval.shippingVoucherCode.trim().toUpperCase() !== effectiveVoucherCode
        ? promoEval.shippingVoucherCode.trim().toUpperCase()
        : null);

    const localComboPct = distinctSlots >= 3 ? 10 : distinctSlots === 2 ? 5 : 0;
    const localComboDiscountVnd = Math.round((subtotalVnd * localComboPct) / 100);

    let comboDiscountVnd = 0;
    let voucherDiscountVnd = 0;

    if (promoEval.comboDiscountVnd !== null) {
      comboDiscountVnd = promoEval.comboDiscountVnd;
      voucherDiscountVnd = promoEval.voucherDiscountVnd ?? 0;
    } else if (promoEval.promoType === 'OUTFIT_COMBO') {
      comboDiscountVnd = promoEval.discountVnd ?? localComboDiscountVnd;
      voucherDiscountVnd = 0;
    } else if (effectiveVoucherCode) {
      comboDiscountVnd = localComboDiscountVnd;
      voucherDiscountVnd = promoEval.voucherDiscountVnd ?? promoEval.discountVnd ?? 0;
    } else {
      comboDiscountVnd =
        promoEval.discountVnd !== null && promoEval.discountVnd > 0
          ? promoEval.discountVnd
          : localComboDiscountVnd;
      voucherDiscountVnd = 0;
    }

    const vipDiscountVnd =
      promoEval.vipDiscountVnd !== undefined && promoEval.vipDiscountVnd !== null
        ? promoEval.vipDiscountVnd
        : computeYaMeVipOrderDiscount(
            resolvedLines.map((l) => ({
              basePriceVnd: l.snap.basePriceVnd,
              effectivePriceVnd: l.snap.effectivePriceVnd,
              qty: l.qty,
              isFlashSale: flashSkuSet.has(l.skuId),
            })),
            vipDiscountPct,
            localComboPct,
          );

    // Clamp promo discounts safely so merchandise never drops below 0
    if (comboDiscountVnd + vipDiscountVnd + voucherDiscountVnd > subtotalVnd) {
      voucherDiscountVnd = Math.max(0, subtotalVnd - comboDiscountVnd - vipDiscountVnd);
    }

    // Validate Loyalty Points Redemption (1 điểm = 1.000₫, strict <= 20% merchandise value!)
    const requestedLoyaltyPoints = Math.max(0, Math.trunc(Number(input.loyaltyPointsUsed ?? 0)));
    const orderEligibleForLoyaltyVnd = Math.max(
      0,
      subtotalVnd - comboDiscountVnd - vipDiscountVnd - voucherDiscountVnd,
    );
    const loyaltyDiscountVnd = this.validateLoyaltyRedemptionCap({
      requestedPoints: requestedLoyaltyPoints,
      orderEligibleVnd: orderEligibleForLoyaltyVnd,
      hasCustomer: Boolean(actor.userId),
      missingCustomerMessage: 'Vui lòng đăng nhập để sử dụng điểm thưởng Loyalty khi thanh toán.',
      includeOrderEligibleInDetails: true,
    });

    const totalMerchDiscountVnd = Math.min(
      subtotalVnd,
      comboDiscountVnd + vipDiscountVnd + voucherDiscountVnd + loyaltyDiscountVnd,
    );

    let shippingFeeVnd: number;
    let shippingDiscountVnd = 0;
    if (promoEval.shippingFeeVnd !== null) {
      shippingFeeVnd = Math.max(0, promoEval.shippingFeeVnd);
      shippingDiscountVnd = Math.min(
        baseShippingFeeVnd,
        Math.max(
          0,
          promoEval.shippingDiscountVnd ??
            (normalizedShippingPromoCode ? Math.max(0, baseShippingFeeVnd - shippingFeeVnd) : 0),
        ),
      );
    } else {
      const evalShippingDiscount = Math.max(0, promoEval.shippingDiscountVnd ?? 0);
      const netBeforeShip = Math.max(0, subtotalVnd - comboDiscountVnd);
      if (input.shippingMethod === ShippingMethod.PICKUP) {
        shippingFeeVnd = 0;
        shippingDiscountVnd = 0;
      } else if (evalShippingDiscount > 0) {
        shippingDiscountVnd = Math.min(baseShippingFeeVnd, evalShippingDiscount);
        shippingFeeVnd = Math.max(0, baseShippingFeeVnd - shippingDiscountVnd);
      } else if (netBeforeShip >= FREE_SHIP_THRESHOLD_VND) {
        shippingFeeVnd = 0;
        shippingDiscountVnd = 0;
      } else {
        shippingFeeVnd = baseShippingFeeVnd;
        shippingDiscountVnd = 0;
      }
    }

    // Resolve Packaging Fee authoritatively from catalog options
    const effectivePackagingId = input.packagingOptionId ?? cartPackagingOptionId ?? null;
    const packagingOption: PackagingOptionInfo | null = await this.upstream.resolvePackagingOption(
      effectivePackagingId,
      actor,
    );
    const packagingFeeVnd = packagingOption ? packagingOption.priceVnd : 0;
    const effectiveGiftNote = (input.giftNote ?? cartGiftNote ?? null)?.slice(0, 140) ?? null;

    // Exact per-item discount allocation invariant (0₫ Stage 7 Receipt & E-Invoice variance):
    // SUM(allocatedDiscountVnd) === comboDiscountVnd + voucherDiscountVnd + loyaltyDiscountVnd
    const promoAllocMap = new Map(promoEval.allocatedItems.map((a) => [a.skuId, a]));
    const promoAllocMatches =
      loyaltyDiscountVnd === 0 &&
      promoEval.allocatedItems.length === resolvedLines.length &&
      resolvedLines.every((l) => promoAllocMap.has(l.skuId)) &&
      resolvedLines.reduce(
        (sum, l) => sum + (promoAllocMap.get(l.skuId)?.allocatedDiscountVnd ?? 0),
        0,
      ) === totalMerchDiscountVnd;

    const computedAllocations = promoAllocMatches
      ? resolvedLines.map((l) => {
          const entry = promoAllocMap.get(l.skuId)!;
          const netRefundableUnitVnd = Math.max(
            0,
            Math.round((l.snap.effectivePriceVnd * l.qty - entry.allocatedDiscountVnd) / l.qty),
          );
          return {
            allocatedDiscountVnd: entry.allocatedDiscountVnd,
            netRefundableUnitVnd,
          };
        })
      : computeProportionalAllocations(
          resolvedLines.map((l) => ({
            skuId: l.skuId,
            unitPriceVnd: l.snap.effectivePriceVnd,
            qty: l.qty,
          })),
          totalMerchDiscountVnd,
        );

    const grandTotalVnd =
      Math.max(0, subtotalVnd - totalMerchDiscountVnd) + packagingFeeVnd + shippingFeeVnd;

    // 6. COD Risk Rule
    let depositRequiredVnd = 0;
    if (input.paymentMethod === PaymentMethod.COD) {
      const highValueCod = grandTotalVnd > COD_DEPOSIT_THRESHOLD_VND;
      const lowTrustCod =
        checkoutProfile !== null && checkoutProfile.codTrustScore < COD_TRUST_SCORE_MIN;
      if (highValueCod || lowTrustCod) {
        depositRequiredVnd = Math.round(grandTotalVnd * COD_DEPOSIT_RATE);
        if (!input.confirmCodDeposit) {
          throw new ApiDomainException(
            HttpStatus.BAD_REQUEST,
            ErrorCode.COD_RISK_DEPOSIT_REQUIRED,
            'Đơn COD giá trị trên 3.000.000₫ hoặc điểm tin cậy thấp yêu cầu đặt cọc trước 20%.',
            {
              depositRequiredVnd,
              grandTotalVnd,
              codTrustScore: checkoutProfile?.codTrustScore ?? null,
            },
          );
        }
      }
    }

    const customerEmail =
      input.customerEmail?.trim() || checkoutProfile?.email || null;
    const customerPhone = input.customerPhone?.trim() || input.shippingAddress.phone;

    // 7. Insert Order (PENDING_RESERVATION) + Order Items inside ACID tx
    const orderId = crypto.randomUUID();
    const orderCode = generateOrderCode();
    const initialExpiresAt = new Date(Date.now() + this.config.reservationTtlSeconds * 1000);
    const vatRequestDeadlineAt = this.computeVatRequestDeadline();
    const finalBuyerVatInfo = vatRequestState.buyerVatInfo
      ? {
          ...vatRequestState.buyerVatInfo,
          invoiceEmail:
            vatRequestState.buyerVatInfo.invoiceEmail ??
            customerEmail ??
            undefined,
        }
      : null;

    const frozenCheckoutItemRows = this.buildFrozenOrderItemRows(
      resolvedLines,
      computedAllocations,
      flashSkuSet,
    );
    try {
      await this.db.transaction(async (tx) => {
        await tx.query(
          `INSERT INTO orders (
             id, order_code, idempotency_key, user_id, guest_session_id,
             customer_email, customer_phone, status,
             subtotal_vnd, combo_discount_vnd, voucher_discount_vnd, voucher_code,
             shipping_voucher_code, loyalty_points_used, loyalty_discount_vnd, shipping_discount_vnd,
             packaging_fee_vnd, shipping_fee_vnd, deposit_required_vnd, grand_total_vnd,
             payment_method, shipping_method, delivery_date, delivery_slot,
             shipping_address_jsonb, packaging_option_jsonb, gift_note,
             reservation_id, reservation_expires_at, late_payment_refunded,
             vat_invoice_requested, buyer_vat_info_jsonb, vat_request_deadline_at,
             utm_source, utm_medium, utm_campaign, utm_content,
             affiliate_code, referral_code, landing_path, campaign_id,
             vip_discount_pct, vip_discount_vnd,
             created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5,
             $6, $7, $8,
             $9, $10, $11, $12,
             $13, $14, $15, $16,
             $17, $18, $19, $20,
             $21, $22, $23, $24,
             $25::jsonb, $26::jsonb, $27,
             NULL, $28::timestamptz, FALSE,
             $29::boolean, $30::jsonb, $31::timestamptz,
             $32, $33, $34, $35,
             $36, $37, $38, $39::uuid,
             $40, $41,
             NOW(), NOW()
           )`,
          [
            orderId,
            orderCode,
            cleanIdempotencyKey,
            actor.userId,
            actor.guestSessionId,
            customerEmail,
            customerPhone,
            OrderStatus.PENDING_RESERVATION,
            subtotalVnd,
            comboDiscountVnd,
            voucherDiscountVnd,
            effectiveVoucherCode,
            effectiveShippingPromoCode,
            requestedLoyaltyPoints,
            loyaltyDiscountVnd,
            shippingDiscountVnd,
            packagingFeeVnd,
            shippingFeeVnd,
            depositRequiredVnd,
            grandTotalVnd,
            input.paymentMethod,
            input.shippingMethod,
            input.deliveryDate ?? null,
            input.deliverySlot ?? null,
            JSON.stringify(input.shippingAddress),
            packagingOption ? JSON.stringify(packagingOption) : null,
            effectiveGiftNote,
            initialExpiresAt.toISOString(),
            vatRequestState.vatInvoiceRequested,
            finalBuyerVatInfo ? JSON.stringify(finalBuyerVatInfo) : null,
            vatRequestDeadlineAt.toISOString(),
            attribution.utmSource,
            attribution.utmMedium,
            attribution.utmCampaign,
            attribution.utmContent,
            resolvedAffiliateCode,
            attribution.referralCode,
            attribution.landingPath,
            resolvedCampaignId,
            vipDiscountPct,
            vipDiscountVnd,
          ],
        );

        await batchInsertOrderItems(tx, orderId, frozenCheckoutItemRows);
      });
    } catch (error: unknown) {
      // Handle race condition on identical Idempotency-Key cleanly
      const pgCode = (error as { code?: string } | null)?.code;
      if (pgCode === '23505') {
        const raced = await this.db.query<OrderRow>(
          'SELECT * FROM orders WHERE idempotency_key = $1 LIMIT 1',
          [cleanIdempotencyKey],
        );
        if (raced.rows.length > 0) {
          const [hydrated] = await this.hydrateOrders([raced.rows[0]]);
          return {
            ...hydrated,
            order: hydrated,
            paymentIntent: hydrated.paymentIntent ?? null,
            idempotentReplay: true,
          };
        }
      }
      throw error;
    }

    // 8. Reserve Stock on inventory (:4004)
    const preferredWarehouseCode =
      input.shippingMethod === ShippingMethod.AHAMOVE_2H
        ? isHcmProvince(input.shippingAddress.provinceName)
          ? 'HCM_SHOWROOM'
          : 'HN_ATELIER'
        : undefined;

    let reservation;
    try {
      reservation = await this.upstream.reserveStock(
        {
          referenceId: orderId,
          reservationType: 'CHECKOUT',
          items: resolvedLines.map((l) => ({ skuId: l.skuId, qty: l.qty })),
          preferredWarehouseCode,
          ttlSeconds: this.config.reservationTtlSeconds,
          idempotencyKey: `order-res:${orderId}`,
        },
        actor,
      );
    } catch (error: unknown) {
      if (error instanceof ApiDomainException && error.getStatus() === HttpStatus.CONFLICT) {
        await this.db.query(
          `UPDATE orders
           SET status = $2, cancelled_at = NOW(), cancel_reason = 'INSUFFICIENT_STOCK', updated_at = NOW()
           WHERE id = $1`,
          [orderId, OrderStatus.FAILED_OUT_OF_STOCK],
        );
      } else {
        await this.db.query(
          `UPDATE orders
           SET status = $2, cancelled_at = NOW(), cancel_reason = 'RESERVATION_ERROR', updated_at = NOW()
           WHERE id = $1`,
          [orderId, OrderStatus.CANCELLED],
        );
      }
      throw error;
    }

    const reservedExpiresAt = reservation.expiresAt || initialExpiresAt.toISOString();
    const reservedWarehouseCode = reservation.items?.[0]?.warehouseCode;

    // Persist assigned_warehouse_code on order_items from inventory reservation allocation
    if (Array.isArray(reservation.items) && reservation.items.length > 0) {
      const whBySku = new Map<string, string>();
      for (const rItem of reservation.items) {
        if (rItem.skuId && rItem.warehouseCode) {
          whBySku.set(rItem.skuId, rItem.warehouseCode);
        }
      }
      for (const line of resolvedLines) {
        const assignedWh = whBySku.get(line.skuId) ?? reservedWarehouseCode ?? null;
        if (assignedWh) {
          await this.db
            .query(
              `UPDATE order_items
               SET assigned_warehouse_code = COALESCE(assigned_warehouse_code, $3)
               WHERE order_id = $1 AND sku_id = $2`,
              [orderId, line.skuId, assignedWh],
            )
            .catch(() => undefined);
        }
      }
    }

    // 8b. Reserve Active Flash Sale items (if any matched)
    let flashSaleReserved: FlashSaleReservationResult[] = [];
    if (
      flashSaleItemsToReserve.length > 0 &&
      typeof this.upstream.reserveFlashSaleItems === 'function'
    ) {
      try {
        flashSaleReserved = await this.upstream.reserveFlashSaleItems(
          {
            orderId,
            userId: actor.userId ?? actor.guestSessionId ?? 'guest',
            items: flashSaleItemsToReserve,
          },
          actor,
        );
        if (flashSaleReserved.length > 0) {
          await this.db.query(
            `UPDATE orders SET flash_sale_reservation_jsonb = $2::jsonb, updated_at = NOW() WHERE id = $1`,
            [orderId, JSON.stringify(flashSaleReserved)],
          );
        }
      } catch (error: unknown) {
        await this.upstream.releaseReservationNonFatal(
          orderId,
          'CANCEL_RELEASE',
          reservation.reservationId,
          actor,
        );
        await this.db.query(
          `UPDATE orders
           SET status = $2, cancelled_at = NOW(), cancel_reason = 'FLASH_SALE_RESERVE_FAILED', updated_at = NOW()
           WHERE id = $1`,
          [orderId, OrderStatus.CANCELLED],
        );
        throw error;
      }
    }

    const releaseCheckoutSagaResources = async (reason: string, opts: {
      releaseVoucher?: boolean;
      releaseLoyalty?: boolean;
    }): Promise<void> => {
      const rollbackTasks: Promise<unknown>[] = [
        this.upstream.releaseReservationNonFatal(
          orderId,
          'CANCEL_RELEASE',
          reservation.reservationId,
          actor,
        ),
      ];
      if (
        flashSaleReserved.length > 0 &&
        typeof this.upstream.releaseFlashSaleItemsNonFatal === 'function'
      ) {
        rollbackTasks.push(
          this.upstream.releaseFlashSaleItemsNonFatal({ orderId, reason }, actor),
        );
      }
      if (opts.releaseVoucher) {
        if (effectiveVoucherCode) {
          rollbackTasks.push(
            this.upstream.releasePromotionNonFatal(
              { voucherCode: effectiveVoucherCode, orderId, reason },
              actor,
            ),
          );
        }
        if (
          effectiveShippingPromoCode &&
          effectiveShippingPromoCode !== effectiveVoucherCode
        ) {
          rollbackTasks.push(
            this.upstream.releasePromotionNonFatal(
              { voucherCode: effectiveShippingPromoCode, orderId, reason },
              actor,
            ),
          );
        }
      }
      if (
        opts.releaseLoyalty &&
        requestedLoyaltyPoints > 0 &&
        actor.userId &&
        typeof this.upstream.clawbackLoyaltyRmaNonFatal === 'function'
      ) {
        rollbackTasks.push(
          this.upstream.clawbackLoyaltyRmaNonFatal(
            {
              userId: actor.userId,
              orderId,
              orderCode,
              points: requestedLoyaltyPoints,
              returnRedeemedPoints: true,
              idempotencyKey: `clawback:rollback:${orderId}`,
              note: `Hoàn điểm do lỗi khởi tạo đơn ${orderCode} (${reason})`,
            },
            actor,
          ),
        );
      }
      await Promise.allSettled(rollbackTasks);
    };

    // 9. Lock Voucher(s) (manual or auto-applied PRODUCT and/or stacked SHIPPING)
    let voucherLocked = false;
    if (effectiveVoucherCode || effectiveShippingPromoCode) {
      const primaryLockCode = effectiveVoucherCode ?? effectiveShippingPromoCode;
      const stackedShippingCode = effectiveVoucherCode ? effectiveShippingPromoCode : null;
      const primaryLockDiscountVnd = effectiveVoucherCode
        ? voucherDiscountVnd > 0
          ? voucherDiscountVnd
          : shippingDiscountVnd
        : shippingDiscountVnd;
      try {
        await this.upstream.lockPromotion(
          {
            promotionId: promoEval.promotionId,
            voucherCode: primaryLockCode,
            shippingPromoCode: stackedShippingCode,
            shippingDiscountVnd: stackedShippingCode ? shippingDiscountVnd : 0,
            orderId,
            userId: actor.userId,
            discountVnd: primaryLockDiscountVnd,
            loyaltyTier: effectiveLoyaltyTier,
            items: promoItems,
            subtotalVnd,
            isNewCustomer,
          },
          actor,
        );
        voucherLocked = true;
      } catch (error: unknown) {
        await releaseCheckoutSagaResources('PROMOTION_LOCK_FAILED', {});
        await this.db.query(
          `UPDATE orders
           SET status = $2, cancelled_at = NOW(), cancel_reason = 'PROMOTION_LOCK_FAILED', updated_at = NOW()
           WHERE id = $1`,
          [orderId, OrderStatus.CANCELLED],
        );
        throw error;
      }
    }

    // 9b. Burn Loyalty Points via auth-customer (REDEEM_CHECKOUT)
    let loyaltyBurned = false;
    if (requestedLoyaltyPoints > 0 && actor.userId) {
      try {
        await this.upstream.redeemLoyaltyPoints(
          {
            userId: actor.userId,
            points: requestedLoyaltyPoints,
            orderEligibleVnd: orderEligibleForLoyaltyVnd,
            orderId,
            orderCode,
            idempotencyKey: `redeem:order:${orderId}`,
          },
          actor,
        );
        loyaltyBurned = true;
      } catch (error: unknown) {
        await releaseCheckoutSagaResources('LOYALTY_REDEEM_FAILED', {
          releaseVoucher: voucherLocked,
        });
        await this.db.query(
          `UPDATE orders
           SET status = $2, cancelled_at = NOW(), cancel_reason = 'LOYALTY_REDEEM_FAILED', updated_at = NOW()
           WHERE id = $1`,
          [orderId, OrderStatus.CANCELLED],
        );
        throw error;
      }
    }

    // 10. Create Payment Intent via payment-promo (:4007)
    // SEC-COM-11: High-value / low-trust COD orders with 20% deposit create a deposit payment intent
    // and MUST remain in AWAITING_PAYMENT until the 20% deposit settles via PAYMENT_SUCCEEDED.
    const codRequiresDeposit =
      input.paymentMethod === PaymentMethod.COD && depositRequiredVnd > 0;
    const codImmediateConfirm =
      input.paymentMethod === PaymentMethod.COD && depositRequiredVnd === 0;
    const paymentIntentAmountVnd = codRequiresDeposit ? depositRequiredVnd : grandTotalVnd;

    let paymentIntent: PaymentIntentResponseDTO;
    try {
      paymentIntent = await this.upstream.createPaymentIntent(
        {
          orderId,
          orderCode,
          provider: input.paymentMethod,
          amountVnd: paymentIntentAmountVnd,
          expiresAt: reservedExpiresAt,
          customerEmail,
          userId: actor.userId,
          guestSessionId: actor.guestSessionId,
          idempotencyKey: `pay-intent:${orderId}`,
        },
        actor,
      );
    } catch (error: unknown) {
      await releaseCheckoutSagaResources('PAYMENT_INTENT_FAILED', {
        releaseVoucher: voucherLocked,
        releaseLoyalty: loyaltyBurned,
      });
      await this.db.query(
        `UPDATE orders
         SET status = $2, cancelled_at = NOW(), cancel_reason = 'PAYMENT_INTENT_FAILED', updated_at = NOW()
         WHERE id = $1`,
        [orderId, OrderStatus.CANCELLED],
      );
      throw error;
    }

    // 11. Finalize Order State (zero-deposit COD commits immediately; deposit-required COD & online wait in AWAITING_PAYMENT)
    let createdShipment: ShipmentDTO | null = null;
    if (codImmediateConfirm) {
      try {
        await this.upstream.commitReservation(orderId, reservation.reservationId, actor);
      } catch (error: unknown) {
        await releaseCheckoutSagaResources('COMMIT_RESERVATION_FAILED', {
          releaseVoucher: voucherLocked,
          releaseLoyalty: loyaltyBurned,
        });
        await this.db.query(
          `UPDATE orders
           SET status = $2, cancelled_at = NOW(), cancel_reason = 'COMMIT_RESERVATION_FAILED', updated_at = NOW()
           WHERE id = $1`,
          [orderId, OrderStatus.CANCELLED],
        );
        throw error;
      }
      await this.db.transaction(async (tx) => {
        const orderUpdate = await tx.query<OrderRow>(
          `UPDATE orders
           SET status = $2,
               reservation_id = $3,
               reservation_expires_at = $4::timestamptz,
               payment_intent_jsonb = $5::jsonb,
               updated_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [
            orderId,
            OrderStatus.CONFIRMED,
            reservation.reservationId,
            reservedExpiresAt,
            JSON.stringify(paymentIntent),
          ],
        );
        createdShipment = await this.ensureShipmentForOrder(
          tx,
          orderUpdate.rows[0],
          reservedWarehouseCode,
        );
        await this.writeOutbox(tx, {
          eventName: EVENT_NAMES.ORDER_CREATED,
          aggregateType: 'ORDER',
          aggregateId: orderId,
          correlationId: actor.correlationId,
          payload: {
            orderId,
            orderCode,
            paymentMethod: input.paymentMethod,
            grandTotalVnd,
            status: OrderStatus.CONFIRMED,
            affiliateCode: resolvedAffiliateCode,
            campaignId: resolvedCampaignId,
            utmSource: attribution.utmSource,
            utmCampaign: attribution.utmCampaign,
          },
        });
        await this.writeOutbox(tx, {
          eventName: 'order.confirmed',
          aggregateType: 'ORDER',
          aggregateId: orderId,
          correlationId: actor.correlationId,
          payload: {
            orderId,
            orderCode,
            shipment: createdShipment,
          },
        });
      });
    } else {
      await this.db.transaction(async (tx) => {
        await tx.query(
          `UPDATE orders
           SET status = $2,
               reservation_id = $3,
               reservation_expires_at = $4::timestamptz,
               payment_intent_jsonb = $5::jsonb,
               updated_at = NOW()
           WHERE id = $1`,
          [
            orderId,
            OrderStatus.AWAITING_PAYMENT,
            reservation.reservationId,
            reservedExpiresAt,
            JSON.stringify(paymentIntent),
          ],
        );
        await this.writeOutbox(tx, {
          eventName: EVENT_NAMES.ORDER_CREATED,
          aggregateType: 'ORDER',
          aggregateId: orderId,
          correlationId: actor.correlationId,
          payload: {
            orderId,
            orderCode,
            paymentMethod: input.paymentMethod,
            grandTotalVnd,
            status: OrderStatus.AWAITING_PAYMENT,
            affiliateCode: resolvedAffiliateCode,
            campaignId: resolvedCampaignId,
            utmSource: attribution.utmSource,
            utmCampaign: attribution.utmCampaign,
          },
        });
      });
    }

    // 12. Publish event + clear cart + Affiliate PENDING commission non-fatally (and COD post-confirm hooks)
    const sideEffects: Promise<unknown>[] = [
      this.publishDomainEventNonFatal(
        EVENT_NAMES.ORDER_CREATED,
        {
          orderId,
          orderCode,
          customerId: actor.userId ?? actor.guestSessionId ?? 'guest',
          paymentMethod: input.paymentMethod,
          totalAmountVnd: grandTotalVnd,
          currency: 'VND',
          expiresAt: reservedExpiresAt,
          items: resolvedLines.map((l, idx) => ({
            skuCode: l.snap.skuCode,
            productId: l.snap.productId,
            variantId: l.snap.variantId,
            size: l.snap.sizeCode,
            quantity: l.qty,
            unitPriceVnd: l.snap.effectivePriceVnd,
            allocatedDiscountVnd: computedAllocations[idx].allocatedDiscountVnd,
          })),
        },
        actor.correlationId,
        `order-created:${orderId}`,
      ),
      this.upstream.clearCartNonFatal(
        { userId: actor.userId, guestSessionId: actor.guestSessionId, skuIds },
        actor,
      ),
    ];

    if (
      resolvedAffiliateCode &&
      typeof this.upstream.recordAffiliateOrderNonFatal === 'function'
    ) {
      const checkoutBuyerFingerprint = computeOrderBuyerFingerprint({
        customerPhone,
        shippingPhone: input.shippingAddress.phone,
        shippingAddress: input.shippingAddress,
        customerId: actor.userId,
      });
      sideEffects.push(
        invokeRecordAffiliateOrderNonFatal(
          this.upstream,
          {
            orderId,
            orderCode,
            orderChannel: OrderChannel.STOREFRONT,
            affiliateCode: resolvedAffiliateCode,
            externalCreatorHandle: null,
            customerId: actor.userId,
            buyerFingerprint: checkoutBuyerFingerprint,
            netOrderBasisVnd: Math.max(0, subtotalVnd - totalMerchDiscountVnd),
            items: frozenCheckoutItemRows.map((it) => ({
              orderItemId: it.id,
              productId: it.productId,
              skuId: it.skuId,
              skuCode: it.skuCode,
              productName: it.productName,
              qty: it.qty,
              unitPriceVnd: it.unitPriceVnd,
            })),
            ...(resolvedCampaignId ? { campaignId: resolvedCampaignId } : {}),
            ...(affiliateAttributionSource === 'VOUCHER'
              ? { attributionSource: 'VOUCHER' as const, voucherCode: normalizedVoucherCode }
              : {}),
            utmSource: attribution.utmSource,
            utmMedium: attribution.utmMedium,
            utmCampaign: attribution.utmCampaign,
            utmContent: attribution.utmContent,
          },
          actor,
        ),
      );
    }

    if (codImmediateConfirm) {
      sideEffects.push(
        this.upstream.emitRealtimeOrderEventNonFatal(
          {
            event: 'order:updated',
            orderId,
            orderCode,
            status: OrderStatus.CONFIRMED,
            shipment: createdShipment,
          },
          actor,
        ),
        ...(customerEmail
          ? [
              this.upstream.notifyOrderConfirmedNonFatal(
                {
                  eventId: `order-confirmed:${orderCode}`,
                  orderCode,
                  customerEmail,
                  customerPhone,
                  customerName: input.shippingAddress.recipientName,
                  grandTotalVnd,
                  trackingCode: (createdShipment as ShipmentDTO | null)?.trackingCode ?? null,
                  items: resolvedLines.map((l) => ({
                    productName: l.snap.productName,
                    colorName: l.snap.colorName,
                    sizeCode: l.snap.sizeCode,
                    qty: l.qty,
                    unitPriceVnd: l.snap.effectivePriceVnd,
                  })),
                },
                actor,
              ),
            ]
          : []),
      );
      // SEC-COM-11: Do NOT grant VIP_TRYON_ORDER_BONUS on unpaid COD order creation!
      // Try-On quota bonus is granted idempotently ONLY on PAYMENT_SUCCEEDED or DELIVERED.
    } else if (
      customerEmail &&
      typeof this.upstream.notifyOrderPaymentPendingNonFatal === 'function'
    ) {
      sideEffects.push(
        this.upstream.notifyOrderPaymentPendingNonFatal(
          {
            eventId: `order-payment-pending:${orderCode}`,
            orderCode,
            customerEmail,
            customerName: input.shippingAddress.recipientName,
            grandTotalVnd,
            paymentMethod: input.paymentMethod,
            items: resolvedLines.map((l) => ({
              productName: l.snap.productName,
              colorName: l.snap.colorName,
              sizeCode: l.snap.sizeCode,
              qty: l.qty,
              unitPriceVnd: l.snap.effectivePriceVnd,
            })),
          },
          actor,
        ),
      );
    }

    await Promise.allSettled(sideEffects);

    const finalRow = await this.loadOrderRowByCodeOrId(orderId);
    const [hydrated] = await this.hydrateOrders([finalRow!]);

    return {
      ...hydrated,
      order: hydrated,
      paymentIntent,
      idempotentReplay: false,
    };
  }

  // ==========================================================================
  // 2. Payment Succeeded Consumer (POST /internal/events/payment-succeeded)
  // ==========================================================================

  async handlePaymentSucceededEvent(
    rawBody: unknown,
    trace: string | TraceContext,
  ): Promise<Record<string, unknown>> {
    const correlationId = typeof trace === 'string' ? trace : trace.correlationId;
    const traceparent = typeof trace === 'string' ? undefined : trace.traceparent;
    const input = parseWithZod(PaymentSucceededEventSchema, rawBody);
    const lookupKey = input.orderId ?? input.orderCode;
    if (!lookupKey) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Thiếu orderId hoặc orderCode trong sự kiện payment-succeeded.',
      );
    }

    const eventId =
      input.eventId ||
      input.providerEventId ||
      input.paymentId ||
      `payment-succeeded:${lookupKey}`;

    const orderRow = await this.loadOrderRowByCodeOrId(lookupKey);
    if (!orderRow) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn hàng "${lookupKey}".`,
      );
    }

    // SEC-COM-17a: Defense-in-depth exact amount re-verification against order_db authoritative total
    // (for deposit-required COD orders, expected payable is deposit_required_vnd; otherwise grand_total_vnd).
    const expectedPayableVnd =
      orderRow.payment_method === PaymentMethod.COD &&
      Number(orderRow.deposit_required_vnd) > 0
        ? Math.round(Number(orderRow.deposit_required_vnd))
        : Math.round(Number(orderRow.grand_total_vnd));
    if (
      input.amountVnd !== undefined &&
      Math.round(Number(input.amountVnd)) !== expectedPayableVnd
    ) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        `Số tiền thanh toán (${input.amountVnd}₫) không khớp với số tiền cần thanh toán của đơn hàng (${expectedPayableVnd}₫).`,
        {
          orderId: orderRow.id,
          orderCode: orderRow.order_code,
          expectedAmountVnd: expectedPayableVnd,
          receivedAmountVnd: input.amountVnd,
        },
      );
    }

    const alreadyProcessedRes = await this.db.query<{ event_id: string }>(
      `SELECT event_id FROM processed_events
       WHERE consumer_group = $1 AND event_id = $2
       LIMIT 1`,
      [ORDER_CONSUMER_GROUP, eventId],
    );
    if (alreadyProcessedRes.rows.length > 0) {
      return {
        deduplicated: true,
        processed: false,
        eventId,
        orderId: orderRow.id,
        orderCode: orderRow.order_code,
        status: orderRow.status,
      };
    }

    const paidAtIso = input.paidAt ?? new Date().toISOString();
    const expiresAtMs = orderRow.reservation_expires_at
      ? new Date(orderRow.reservation_expires_at).getTime()
      : null;
    const isReservationExpired = expiresAtMs !== null && Number.isFinite(expiresAtMs) && expiresAtMs <= Date.now();

    const emitLateDetectedOutboxTx = async (tx: AtelierDbExecutor, lockedOrder: OrderRow) => {
      await this.writeOutbox(tx, {
        eventName: EVENT_NAMES.PAYMENT_LATE_DETECTED,
        aggregateType: 'ORDER',
        aggregateId: orderRow.id,
        correlationId,
        traceparent,
        payload: {
          paymentId: input.paymentId ?? eventId,
          orderId: orderRow.id,
          orderCode: lockedOrder.order_code,
          provider: input.provider ?? lockedOrder.payment_method,
          providerTransactionId: input.providerTransactionId ?? eventId,
          amountVnd: input.amountVnd ?? Number(lockedOrder.grand_total_vnd),
          detectedAt: new Date().toISOString(),
          recommendedAction: 'AUTO_REFUND_REVIEW',
        },
      });
    };

    const finalizeLateDetectedResponse = async () => {
      await Promise.allSettled([
        this.publishDomainEventNonFatal(
          EVENT_NAMES.PAYMENT_LATE_DETECTED,
          {
            paymentId: input.paymentId ?? eventId,
            orderId: orderRow.id,
            provider: (input.provider ?? orderRow.payment_method) as 'VNPAY' | 'MOMO' | 'VIETQR',
            providerTransactionId: input.providerTransactionId ?? eventId,
            amountVnd: input.amountVnd ?? Number(orderRow.grand_total_vnd),
            detectedAt: new Date().toISOString(),
            recommendedAction: 'AUTO_REFUND_REVIEW',
          },
          correlationId,
          `late-pay:${orderRow.id}`,
        ),
        this.upstream.emitRealtimeOrderEventNonFatal(
          {
            event: 'order:updated',
            orderId: orderRow.id,
            orderCode: orderRow.order_code,
            status: OrderStatus.LATE_PAYMENT_NEEDS_REFUND,
          },
          trace,
        ),
      ]);
      return {
        deduplicated: false,
        processed: true,
        latePayment: true,
        eventId,
        orderId: orderRow.id,
        orderCode: orderRow.order_code,
        status: OrderStatus.LATE_PAYMENT_NEEDS_REFUND,
      };
    };

    // CRITICAL EDGE CASE: Late Payment after cancellation/expiration
    if (
      orderRow.status === OrderStatus.CANCELLED ||
      orderRow.status === OrderStatus.FAILED_OUT_OF_STOCK ||
      orderRow.status === OrderStatus.LATE_PAYMENT_NEEDS_REFUND ||
      input.simulateLate === true ||
      (orderRow.status === OrderStatus.AWAITING_PAYMENT && isReservationExpired)
    ) {
      // NEVER call CommitReservation! If it somehow still held a reservation before sweeper, release it.
      if (orderRow.status === OrderStatus.AWAITING_PAYMENT && orderRow.reservation_id) {
        await this.upstream.releaseReservationNonFatal(
          orderRow.id,
          'RELEASE_EXPIRED',
          orderRow.reservation_id,
          trace,
        );
      }

      const lateResult = await this.db.transaction(async (tx) => {
        const lockedRes = await tx.query<OrderRow>(
          'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
          [orderRow.id],
        );
        const lockedOrder = lockedRes.rows[0];
        if (!lockedOrder) {
          return { outcome: 'deduplicated' as const, status: orderRow.status };
        }
        const lockedStatus = lockedOrder.status as OrderStatus;
        if (
          lockedStatus !== OrderStatus.CANCELLED &&
          lockedStatus !== OrderStatus.FAILED_OUT_OF_STOCK &&
          lockedStatus !== OrderStatus.LATE_PAYMENT_NEEDS_REFUND &&
          lockedStatus !== OrderStatus.AWAITING_PAYMENT &&
          lockedStatus !== OrderStatus.PENDING_RESERVATION
        ) {
          await tryClaimProcessedEvent(tx, ORDER_CONSUMER_GROUP, eventId);
          return { outcome: 'deduplicated' as const, status: lockedStatus };
        }

        const claimed = await tryClaimProcessedEvent(tx, ORDER_CONSUMER_GROUP, eventId);
        if (!claimed) {
          return { outcome: 'deduplicated' as const, status: lockedStatus };
        }
        const upd = await tx.query<OrderRow>(
          `UPDATE orders
           SET status = $2,
               paid_at = COALESCE(paid_at, $3::timestamptz),
               updated_at = NOW()
           WHERE id = $1
             AND status IN ($4, $5, $6, $7, $8)
           RETURNING *`,
          [
            orderRow.id,
            OrderStatus.LATE_PAYMENT_NEEDS_REFUND,
            paidAtIso,
            OrderStatus.CANCELLED,
            OrderStatus.FAILED_OUT_OF_STOCK,
            OrderStatus.LATE_PAYMENT_NEEDS_REFUND,
            OrderStatus.AWAITING_PAYMENT,
            OrderStatus.PENDING_RESERVATION,
          ],
        );
        if (upd.rowCount === 0 || upd.rows.length === 0) {
          return { outcome: 'deduplicated' as const, status: lockedStatus };
        }
        await emitLateDetectedOutboxTx(tx, lockedOrder);
        return { outcome: 'late' as const, status: OrderStatus.LATE_PAYMENT_NEEDS_REFUND };
      });

      if (lateResult.outcome !== 'late') {
        return {
          deduplicated: true,
          processed: false,
          eventId,
          orderId: orderRow.id,
          orderCode: orderRow.order_code,
          status: lateResult.status,
        };
      }

      return finalizeLateDetectedResponse();
    }

    // Already confirmed or past confirmed -> record processed event idempotently & no-op
    if (
      orderRow.status !== OrderStatus.AWAITING_PAYMENT &&
      orderRow.status !== OrderStatus.PENDING_RESERVATION
    ) {
      await tryClaimProcessedEvent(this.db, ORDER_CONSUMER_GROUP, eventId).catch(() => false);
      return {
        deduplicated: true,
        processed: false,
        eventId,
        orderId: orderRow.id,
        orderCode: orderRow.order_code,
        status: orderRow.status,
      };
    }

    // Happy Path: Commit Inventory Reservation -> Lock Order FOR UPDATE -> CONFIRMED -> Smart Order Routing Shipment
    await this.upstream.commitReservation(orderRow.id, orderRow.reservation_id, trace);

    let shipment!: ShipmentDTO;
    const confirmOutcome = await this.db.transaction(async (tx) => {
      const lockedRes = await tx.query<OrderRow>(
        'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
        [orderRow.id],
      );
      const lockedOrder = lockedRes.rows[0];
      if (!lockedOrder) {
        return { outcome: 'deduplicated' as const, status: orderRow.status };
      }

      const lockedStatus = lockedOrder.status as OrderStatus;

      // CRITICAL: If a concurrent cancellation or expiry sweep transitioned the order while payment
      // was settling, NEVER resurrect it back to CONFIRMED — route cleanly to LATE_PAYMENT_NEEDS_REFUND!
      if (
        lockedStatus === OrderStatus.CANCELLED ||
        lockedStatus === OrderStatus.FAILED_OUT_OF_STOCK ||
        lockedStatus === OrderStatus.LATE_PAYMENT_NEEDS_REFUND
      ) {
        const claimedLate = await tryClaimProcessedEvent(tx, ORDER_CONSUMER_GROUP, eventId);
        if (!claimedLate) {
          return { outcome: 'deduplicated' as const, status: lockedStatus };
        }
        await tx.query(
          `UPDATE orders
           SET status = $2,
               paid_at = COALESCE(paid_at, $3::timestamptz),
               updated_at = NOW()
           WHERE id = $1
             AND status IN ($4, $5, $6)`,
          [
            orderRow.id,
            OrderStatus.LATE_PAYMENT_NEEDS_REFUND,
            paidAtIso,
            OrderStatus.CANCELLED,
            OrderStatus.FAILED_OUT_OF_STOCK,
            OrderStatus.LATE_PAYMENT_NEEDS_REFUND,
          ],
        );
        await emitLateDetectedOutboxTx(tx, lockedOrder);
        return { outcome: 'late_payment' as const, status: OrderStatus.LATE_PAYMENT_NEEDS_REFUND };
      }

      if (
        lockedStatus !== OrderStatus.AWAITING_PAYMENT &&
        lockedStatus !== OrderStatus.PENDING_RESERVATION
      ) {
        await tryClaimProcessedEvent(tx, ORDER_CONSUMER_GROUP, eventId);
        return { outcome: 'deduplicated' as const, status: lockedStatus };
      }

      const claimed = await tryClaimProcessedEvent(tx, ORDER_CONSUMER_GROUP, eventId);
      if (!claimed) {
        return { outcome: 'deduplicated' as const, status: lockedStatus };
      }

      const updated = await tx.query<OrderRow>(
        `UPDATE orders
         SET status = $2,
             paid_at = COALESCE(paid_at, $3::timestamptz),
             updated_at = NOW()
         WHERE id = $1
           AND status IN ($4, $5)
         RETURNING *`,
        [
          orderRow.id,
          OrderStatus.CONFIRMED,
          paidAtIso,
          OrderStatus.AWAITING_PAYMENT,
          OrderStatus.PENDING_RESERVATION,
        ],
      );
      if (updated.rowCount === 0 || updated.rows.length === 0) {
        return { outcome: 'deduplicated' as const, status: lockedStatus };
      }
      shipment = await this.ensureShipmentForOrder(tx, updated.rows[0]);
      await this.writeOutbox(tx, {
        eventId: `order.confirmed:${orderRow.id}`,
        eventName: 'order.confirmed',
        aggregateType: 'ORDER',
        aggregateId: orderRow.id,
        correlationId,
        traceparent,
        payload: {
          orderId: orderRow.id,
          orderCode: lockedOrder.order_code,
          customerEmail: lockedOrder.customer_email,
          customerPhone: lockedOrder.customer_phone,
          grandTotalVnd: Number(lockedOrder.grand_total_vnd),
          status: OrderStatus.CONFIRMED,
          shipment,
        },
      });
      return { outcome: 'confirmed' as const, status: OrderStatus.CONFIRMED };
    });

    if (confirmOutcome.outcome === 'late_payment') {
      return finalizeLateDetectedResponse();
    }

    if (confirmOutcome.outcome !== 'confirmed') {
      return {
        deduplicated: true,
        processed: false,
        eventId,
        orderId: orderRow.id,
        orderCode: orderRow.order_code,
        status: confirmOutcome.status,
      };
    }

    const itemsRes = await this.db.query<OrderItemRow>(
      'SELECT * FROM order_items WHERE order_id = $1 ORDER BY id ASC',
      [orderRow.id],
    );
    const shippingAddress = parseJsonValue<ShippingAddressSnapshot>(
      orderRow.shipping_address_jsonb,
      {
        recipientName: 'Quý khách',
        phone: orderRow.customer_phone ?? '',
        provinceName: '',
        districtName: '',
        wardName: '',
        streetLine: '',
      },
    );

    const postConfirmTasks: Promise<unknown>[] = [
      this.publishDomainEventNonFatal(
        EVENT_NAMES.PAYMENT_SUCCEEDED,
        {
          paymentId: input.paymentId ?? eventId,
          orderId: orderRow.id,
          provider: (input.provider ?? orderRow.payment_method) as
            | 'VNPAY'
            | 'MOMO'
            | 'VIETQR'
            | 'COD',
          providerTransactionId: input.providerTransactionId ?? eventId,
          amountVnd: input.amountVnd ?? Number(orderRow.grand_total_vnd),
          paidAt: paidAtIso,
        },
        correlationId,
        `order-confirmed:${orderRow.id}`,
      ),
      this.upstream.emitRealtimeOrderEventNonFatal(
        {
          event: 'order:paid',
          orderId: orderRow.id,
          orderCode: orderRow.order_code,
          status: OrderStatus.CONFIRMED,
          shipment,
        },
        trace,
      ),
      ...(orderRow.customer_email
        ? [
            this.upstream.notifyOrderConfirmedNonFatal(
              {
                eventId: `order-confirmed:${orderRow.order_code}`,
                orderCode: orderRow.order_code,
                customerEmail: orderRow.customer_email,
                customerPhone: orderRow.customer_phone,
                customerName: shippingAddress.recipientName,
                grandTotalVnd: Number(orderRow.grand_total_vnd),
                trackingCode: shipment.trackingCode,
                items: itemsRes.rows.map((i) => ({
                  productName: i.product_name,
                  colorName: i.color_name,
                  sizeCode: i.size_code,
                  qty: Number(i.qty),
                  unitPriceVnd: Number(i.unit_price_vnd),
                })),
              },
              trace,
            ),
          ]
        : []),
    ];

    if (orderRow.user_id) {
      postConfirmTasks.push(
        this.grantOrderTryOnBonusIdempotently(
          {
            orderId: orderRow.id,
            orderCode: orderRow.order_code,
            userId: orderRow.user_id,
            orderChannel: orderRow.order_channel,
            reason: `ORDER_PAID:${orderRow.order_code}`,
          },
          trace,
        ),
      );
    }

    await Promise.allSettled(postConfirmTasks);

    return {
      deduplicated: false,
      processed: true,
      eventId,
      orderId: orderRow.id,
      orderCode: orderRow.order_code,
      status: OrderStatus.CONFIRMED,
      shipment,
    };
  }

  /**
   * SEC-COM-11: Grants `VIP_TRYON_ORDER_BONUS` idempotently AT MOST ONCE per `orderId`
   * strictly after actual payment settlement (`PAYMENT_SUCCEEDED`) or COD delivery (`DELIVERED`).
   */
  private async grantOrderTryOnBonusIdempotently(
    params: {
      orderId: string;
      orderCode: string;
      userId: string | null | undefined;
      orderChannel?: string | null;
      reason: string;
    },
    trace: string | TraceContext,
  ): Promise<void> {
    if (!params.userId) {
      return;
    }
    if ((params.orderChannel ?? '').trim().toUpperCase() === KOL_SEEDING_CHANNEL) {
      return;
    }
    const claimKey = `tryon-bonus:${params.orderId}`;
    let claimed = false;
    try {
      claimed = await tryClaimProcessedEvent(
        this.db,
        ORDER_TRYON_BONUS_CONSUMER_GROUP,
        claimKey,
      );
    } catch {
      return;
    }
    if (!claimed) {
      return;
    }
    await this.upstream.grantTryOnBonusNonFatal(
      {
        userId: params.userId,
        bonusCredits: VIP_TRYON_ORDER_BONUS,
        reason: params.reason,
      },
      trace,
    );
  }

  // ==========================================================================
  // 3. Expiry Sweeper & Internal Test Hooks
  // ==========================================================================

  async testExpireOrder(
    rawBody: unknown,
  ): Promise<{ orderId: string; orderCode: string; reservationExpiresAt: string }> {
    const input = parseWithZod(TestExpireOrderSchema, rawBody);
    const lookupKey = input.orderId ?? input.orderCode!;
    const row = await this.loadOrderRowByCodeOrId(lookupKey);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn hàng "${lookupKey}".`,
      );
    }

    const updated = await this.db.query<{
      id: string;
      order_code: string;
      reservation_expires_at: string | Date;
    }>(
      `UPDATE orders
       SET reservation_expires_at = NOW() - INTERVAL '1 minute',
           updated_at = NOW()
       WHERE id = $1
       RETURNING id, order_code, reservation_expires_at`,
      [row.id],
    );

    return {
      orderId: updated.rows[0].id,
      orderCode: updated.rows[0].order_code,
      reservationExpiresAt:
        toIsoString(updated.rows[0].reservation_expires_at) ?? new Date().toISOString(),
    };
  }

  async runExpirySweep(
    trace: string | TraceContext,
  ): Promise<{ expiredCount: number; expiredOrderCodes: string[] }> {
    const correlationId = typeof trace === 'string' ? trace : trace.correlationId;
    if (this.sweeping || !this.db.isReady()) {
      return { expiredCount: 0, expiredOrderCodes: [] };
    }

    this.sweeping = true;
    const expiredOrderCodes: string[] = [];

    try {
      const candidates = await this.db.query<OrderRow>(
        `SELECT * FROM orders
         WHERE status = $1
           AND reservation_expires_at IS NOT NULL
           AND reservation_expires_at <= NOW()
         ORDER BY reservation_expires_at ASC
         LIMIT 50`,
        [OrderStatus.AWAITING_PAYMENT],
      );

      for (const order of candidates.rows) {
        const claimed = await this.db.transaction(async (tx) => {
          const upd = await tx.query<{ id: string; order_code: string }>(
            `UPDATE orders
             SET status = $2,
                 cancelled_at = NOW(),
                 cancel_reason = 'PAYMENT_TIMEOUT_EXPIRED',
                 updated_at = NOW()
             WHERE id = $1 AND status = $3
             RETURNING id, order_code`,
            [order.id, OrderStatus.CANCELLED, OrderStatus.AWAITING_PAYMENT],
          );
          if (upd.rowCount === 0) {
            return null;
          }
          await this.writeOutbox(tx, {
            eventName: 'order.cancelled',
            aggregateType: 'ORDER',
            aggregateId: order.id,
            correlationId,
            payload: {
              orderId: order.id,
              orderCode: order.order_code,
              reason: 'PAYMENT_TIMEOUT_EXPIRED',
              cancelledAt: new Date().toISOString(),
            },
          });
          return upd.rows[0];
        });

        if (!claimed) {
          continue;
        }

        expiredOrderCodes.push(claimed.order_code);

        const releaseTasks: Promise<unknown>[] = [
          this.upstream.releaseReservationNonFatal(
            order.id,
            'RELEASE_EXPIRED',
            order.reservation_id,
            trace,
          ),
          this.upstream.emitRealtimeOrderEventNonFatal(
            {
              event: 'order:updated',
              orderId: order.id,
              orderCode: order.order_code,
              status: OrderStatus.CANCELLED,
            },
            trace,
          ),
          this.publishDomainEventNonFatal(
            EVENT_NAMES.PAYMENT_EXPIRED,
            {
              paymentId: `exp:${order.id}`,
              orderId: order.id,
              provider: (order.payment_method === PaymentMethod.COD
                ? PaymentMethod.VIETQR
                : order.payment_method) as 'VNPAY' | 'MOMO' | 'VIETQR',
              expiredAt: new Date().toISOString(),
            },
            correlationId,
            `order-expired:${order.id}`,
          ),
        ];

        if (order.voucher_code) {
          releaseTasks.push(
            this.upstream.releasePromotionNonFatal(
              {
                voucherCode: order.voucher_code,
                orderId: order.id,
                reason: 'ORDER_PAYMENT_EXPIRED',
              },
              trace,
            ),
          );
        }

        releaseTasks.push(
          this.releaseStage8OrderResourcesNonFatal(order, 'ORDER_PAYMENT_EXPIRED', trace),
        );

        await Promise.allSettled(releaseTasks);
      }

      return {
        expiredCount: expiredOrderCodes.length,
        expiredOrderCodes,
      };
    } finally {
      this.sweeping = false;
    }
  }

  // ==========================================================================
  // 4. Order Queries, Fulfillment & Late-Payment Refund
  // ==========================================================================

  async listMyOrders(userId: string | null): Promise<ExtendedOrderDTO[]> {
    if (!userId || !UUID_REGEX.test(userId)) {
      throw new ApiDomainException(
        HttpStatus.UNAUTHORIZED,
        ErrorCode.UNAUTHORIZED,
        'Yêu cầu đăng nhập để xem lịch sử đơn hàng.',
      );
    }
    const res = await this.db.query<OrderRow>(
      'SELECT * FROM orders WHERE user_id = $1::uuid ORDER BY created_at DESC LIMIT 100',
      [userId],
    );
    return this.hydrateOrders(res.rows);
  }

  private assertOrderOwnership(row: OrderRow, actor: OrderActorContext): void {
    if (actor.isInternal) {
      return;
    }
    if (
      actor.actorRoles.includes('SUPER_ADMIN') ||
      actor.actorRoles.includes('ORDER_STAFF')
    ) {
      return;
    }

    if (row.user_id) {
      if (!actor.userId || actor.userId.toLowerCase() !== row.user_id.toLowerCase()) {
        throw new ApiDomainException(
          HttpStatus.FORBIDDEN,
          ErrorCode.FORBIDDEN,
          'Bạn không có quyền truy cập đơn hàng thuộc tài khoản khách hàng khác.',
        );
      }
      return;
    }

    // Guest order ownership verification via x-guest-session-id
    if (
      !actor.guestSessionId ||
      !row.guest_session_id ||
      actor.guestSessionId !== row.guest_session_id
    ) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        'Bạn không có quyền truy cập đơn hàng của phiên khách hàng khác.',
      );
    }
  }

  private async loadAndHydrateOrderById(orderId: string): Promise<ExtendedOrderDTO> {
    const row = await this.loadOrderRowByCodeOrId(orderId);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn hàng "${orderId}".`,
      );
    }
    const [hydrated] = await this.hydrateOrders([row]);
    return hydrated;
  }

  async getOrderByCode(
    orderCode: string,
    actor: OrderActorContext,
  ): Promise<ExtendedOrderDTO> {
    const row = await this.loadOrderRowByCodeOrId(orderCode);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn hàng "${orderCode}".`,
      );
    }
    this.assertOrderOwnership(row, actor);
    const [hydrated] = await this.hydrateOrders([row]);
    return hydrated;
  }

  private validateLoyaltyRedemptionCap(params: {
    requestedPoints: number;
    orderEligibleVnd: number;
    hasCustomer: boolean;
    missingCustomerMessage: string;
    includeOrderEligibleInDetails?: boolean;
  }): number {
    if (params.requestedPoints <= 0) return 0;
    if (!params.hasCustomer) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        params.missingCustomerMessage,
      );
    }
    const loyaltyDiscountVnd = params.requestedPoints * LOYALTY_POINT_VALUE_VND;
    const maxAllowedLoyaltyDiscountVnd = Math.floor(
      params.orderEligibleVnd * LOYALTY_MAX_REDEEM_PCT,
    );
    if (loyaltyDiscountVnd > maxAllowedLoyaltyDiscountVnd) {
      const maxAllowedPoints = Math.floor(maxAllowedLoyaltyDiscountVnd / LOYALTY_POINT_VALUE_VND);
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        `Điểm thưởng chỉ được áp dụng tối đa 20% giá trị hàng hóa (tối đa ${maxAllowedPoints} điểm = ${maxAllowedLoyaltyDiscountVnd.toLocaleString('vi-VN')}₫).`,
        {
          code: 'LOYALTY_REDEEM_CAP_EXCEEDED',
          requestedPoints: params.requestedPoints,
          requestedDiscountVnd: loyaltyDiscountVnd,
          maxAllowedPoints,
          maxAllowedDiscountVnd: maxAllowedLoyaltyDiscountVnd,
          ...(params.includeOrderEligibleInDetails
            ? { orderEligibleVnd: params.orderEligibleVnd }
            : {}),
        },
      );
    }
    return loyaltyDiscountVnd;
  }

  private buildFrozenOrderItemRows(
    lines: Array<{
      skuId: string;
      qty: number;
      bundleGroupId: string | null;
      warehouseCode?: string | null;
      snap: CatalogSkuSnapshot;
    }>,
    allocations: Array<{ allocatedDiscountVnd: number; netRefundableUnitVnd: number }>,
    flashSkuSet?: Set<string>,
    insertedItemIds?: string[],
  ): OrderItemBatchInsertRow[] {
    return lines.map((line, i) => {
      const oiId = crypto.randomUUID();
      insertedItemIds?.push(oiId);
      const frozen = freezeYaMeOrderItemPolicy(
        `${line.snap.productSlug} ${line.snap.productName}`,
        line.snap.basePriceVnd,
        line.snap.effectivePriceVnd,
        flashSkuSet ? flashSkuSet.has(line.skuId) : false,
        line.snap.isReturnable,
      );
      return {
        id: oiId,
        productId: line.snap.productId,
        variantId: line.snap.variantId,
        skuId: line.snap.skuId,
        skuCode: line.snap.skuCode,
        productName: line.snap.productName,
        colorName: line.snap.colorName,
        sizeCode: line.snap.sizeCode,
        imageUrl: line.snap.imageUrl,
        unitPriceVnd: line.snap.effectivePriceVnd,
        allocatedDiscountVnd: allocations[i]!.allocatedDiscountVnd,
        netRefundableUnitVnd: allocations[i]!.netRefundableUnitVnd,
        qty: line.qty,
        bundleGroupId: line.bundleGroupId,
        isReturnable: frozen.isReturnable,
        ...(line.warehouseCode !== undefined ? { assignedWarehouseCode: line.warehouseCode } : {}),
        warrantyDays: frozen.warrantyDays,
        warrantyPolicy: frozen.warrantyPolicy,
        exchangePolicy: frozen.exchangePolicy,
        appliedMarkdownPct: frozen.appliedMarkdownPct,
      };
    });
  }

  private async assignReservedWarehousesByItemIds(
    lines: Array<{ skuId: string; warehouseCode?: string | null }>,
    reservationItems: Array<{ skuId: string; warehouseCode?: string | null }> | undefined,
    fallbackWh: string | undefined,
    insertedItemIds: string[],
  ): Promise<void> {
    if (!Array.isArray(reservationItems) || reservationItems.length === 0) return;
    const whBySku = new Map<string, string>();
    for (const rItem of reservationItems) {
      if (rItem.skuId && rItem.warehouseCode) {
        whBySku.set(rItem.skuId, rItem.warehouseCode);
      }
    }
    const updates: Array<{ id: string; warehouseCode: string }> = [];
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      const resolvedWh = line.warehouseCode ?? whBySku.get(line.skuId) ?? fallbackWh;
      if (resolvedWh && insertedItemIds[i]) {
        updates.push({ id: insertedItemIds[i]!, warehouseCode: resolvedWh });
      }
    }
    await batchAssignOrderItemWarehouses(this.db, updates);
  }

  private async executeImmediateOutboundCogs(params: {
    orderId: string;
    orderCode: string;
    shipmentId?: string;
    warehouseCode: string;
    idempotencyKey: string;
    actorId: string;
    actor: OrderActorContext;
  }): Promise<{
    updates: Array<{
      id: string;
      unitCost: number;
      cogsTotal: number;
      batchCode: string | null;
      warehouseCode: string | null;
    }>;
    totalCogsVnd: number;
  }> {
    const freshItemsRes = await this.db.query<OrderItemRow>(
      'SELECT * FROM order_items WHERE order_id = $1 ORDER BY id ASC',
      [params.orderId],
    );
    const outboundRes = await this.upstream.outboundShip(
      {
        orderId: params.orderId,
        orderCode: params.orderCode,
        shipmentId: params.shipmentId,
        warehouseCode: params.warehouseCode,
        idempotencyKey: params.idempotencyKey,
        actorId: params.actorId,
        items: freshItemsRes.rows.map((oi) => ({
          skuId: oi.sku_id,
          qty: Number(oi.qty),
          orderItemId: oi.id,
          warehouseCode: oi.assigned_warehouse_code ?? params.warehouseCode,
        })),
      },
      params.actor,
    );
    const outboundByItem = new Map<string, OutboundShipItemResult>();
    const outboundBySku = new Map<string, OutboundShipItemResult>();
    for (const it of outboundRes?.items ?? []) {
      if (it.orderItemId) outboundByItem.set(it.orderItemId, it);
      if (it.skuId) outboundBySku.set(it.skuId, it);
    }
    let totalCogsVnd = 0;
    const updates: Array<{
      id: string;
      unitCost: number;
      cogsTotal: number;
      batchCode: string | null;
      warehouseCode: string | null;
    }> = [];
    for (const oi of freshItemsRes.rows) {
      const snap = outboundByItem.get(oi.id) ?? outboundBySku.get(oi.sku_id);
      if (!snap) continue;
      const unitCost = Math.max(0, Math.round(snap.unitCostSnapshotVnd));
      const cogsTotal = Math.max(0, Math.round(snap.cogsTotalVnd ?? unitCost * Number(oi.qty)));
      totalCogsVnd += cogsTotal;
      updates.push({
        id: oi.id,
        unitCost,
        cogsTotal,
        batchCode: snap.supplierBatchCode ?? null,
        warehouseCode: snap.warehouseCode ?? null,
      });
    }
    return { updates, totalCogsVnd };
  }

  private async executeOrderCancellationTx(
    orderId: string,
    opts: {
      allowedStatuses: readonly OrderStatus[];
      paidWithoutTimestampStatuses: readonly OrderStatus[];
      cancelReason: string;
      cancelledBy: string;
      outboxCancelledBy: string;
      cancelledAtIso: string;
      actor: OrderActorContext;
    },
  ): Promise<{
    updatedOrder: OrderRow;
    lockedOrder: OrderRow;
    lockedPreviousStatus: OrderStatus;
    paidRefundAmountVnd: number;
  } | null> {
    return this.db.transaction(async (tx) => {
      const lockedRes = await tx.query<OrderRow>(
        'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
        [orderId],
      );
      const lockedOrder = lockedRes.rows[0];
      if (!lockedOrder) return null;

      const lockedPreviousStatus = lockedOrder.status as OrderStatus;
      if (!opts.allowedStatuses.includes(lockedPreviousStatus)) return null;

      const hasSettledPayment = lockedOrder.paid_at !== null && lockedOrder.paid_at !== undefined;
      const wasPaidOnline =
        (hasSettledPayment ||
          (opts.paidWithoutTimestampStatuses.includes(lockedPreviousStatus) &&
            lockedOrder.payment_method !== PaymentMethod.COD)) &&
        Number(lockedOrder.grand_total_vnd) > 0;
      const refundAmountVnd =
        lockedOrder.payment_method === PaymentMethod.COD &&
        Number(lockedOrder.deposit_required_vnd) > 0
          ? Math.min(Number(lockedOrder.deposit_required_vnd), Number(lockedOrder.grand_total_vnd))
          : Number(lockedOrder.grand_total_vnd);

      const lockedItemsRes = await tx.query<OrderItemRow>(
        'SELECT * FROM order_items WHERE order_id = $1 ORDER BY id ASC',
        [orderId],
      );

      const updated = await tx.query<OrderRow>(
        `UPDATE orders
         SET status = $2,
             cancelled_at = COALESCE(cancelled_at, NOW()),
             cancel_reason = $3,
             cancelled_by = $4,
             updated_at = NOW()
         WHERE id = $1
           AND status = ANY($5::text[])
         RETURNING *`,
        [
          orderId,
          OrderStatus.CANCELLED,
          opts.cancelReason,
          opts.cancelledBy,
          [...opts.allowedStatuses],
        ],
      );
      if (updated.rowCount === 0 || updated.rows.length === 0) return null;

      await tx.query(`UPDATE order_items SET cancelled_qty = qty WHERE order_id = $1`, [orderId]);

      await this.writeOutbox(tx, {
        eventId: `order.cancelled:${orderId}`,
        eventName: EVENT_NAMES.ORDER_CANCELLED,
        aggregateType: 'ORDER',
        aggregateId: orderId,
        correlationId: opts.actor.correlationId,
        traceparent: opts.actor.traceparent,
        payload: {
          orderId,
          orderCode: lockedOrder.order_code,
          reservationId: lockedOrder.reservation_id ?? undefined,
          previousStatus: lockedPreviousStatus,
          reason: opts.cancelReason,
          cancelledBy: opts.outboxCancelledBy,
          wasPaid: wasPaidOnline,
          paidAmountVnd: wasPaidOnline ? refundAmountVnd : 0,
          items: lockedItemsRes.rows
            .map((item) => ({
              skuId: item.sku_id,
              qty: Math.max(0, Number(item.qty) - Number(item.cancelled_qty ?? 0)),
              warehouseCode: item.assigned_warehouse_code ?? undefined,
            }))
            .filter((item) => item.qty > 0),
          cancelledAt: opts.cancelledAtIso,
        },
      });

      if (wasPaidOnline && refundAmountVnd > 0) {
        await this.writeOutbox(tx, {
          eventId: `order.cancelled_paid:${orderId}`,
          eventName: EVENT_NAMES.ORDER_CANCELLED_PAID,
          aggregateType: 'ORDER',
          aggregateId: orderId,
          correlationId: opts.actor.correlationId,
          traceparent: opts.actor.traceparent,
          payload: {
            orderId,
            orderCode: lockedOrder.order_code,
            customerId: lockedOrder.user_id,
            customerEmail: lockedOrder.customer_email,
            customerPhone: lockedOrder.customer_phone,
            provider: lockedOrder.payment_method,
            refundAmountVnd,
            reason: opts.cancelReason,
            cancelledBy: opts.cancelledBy,
            cancelledAt: opts.cancelledAtIso,
          },
        });
      }

      return {
        updatedOrder: updated.rows[0]!,
        lockedOrder,
        lockedPreviousStatus,
        paidRefundAmountVnd: wasPaidOnline ? refundAmountVnd : 0,
      };
    });
  }

  private async compensateCancelledOrderResources(
    row: OrderRow,
    claimed: {
      lockedOrder: OrderRow;
      lockedPreviousStatus: OrderStatus;
      paidRefundAmountVnd: number;
    },
    opts: {
      cancelReason: string;
      domainEventCancelledBy: string;
      domainEventIdemKey: string;
      promoReleaseReason: string;
      actor: OrderActorContext;
    },
  ): Promise<void> {
    const { lockedOrder, lockedPreviousStatus: prevStatus } = claimed;
    const compensationTasks: Promise<unknown>[] = [
      this.upstream.emitRealtimeOrderEventNonFatal(
        {
          event: 'order:updated',
          orderId: row.id,
          orderCode: lockedOrder.order_code,
          status: OrderStatus.CANCELLED,
        },
        opts.actor,
      ),
      this.publishDomainEventNonFatal(
        'order.cancelled',
        {
          orderId: row.id,
          orderCode: lockedOrder.order_code,
          previousStatus: prevStatus,
          reason: opts.cancelReason,
          cancelledBy: opts.domainEventCancelledBy,
        },
        opts.actor.correlationId,
        opts.domainEventIdemKey,
      ),
      // If the answer is slow or missing, never add the stock by hand: the release may have happened already.
      // The order.cancelled event asks the stock service again until it confirms, and it releases only once.
      this.upstream.releaseReservationNonFatal(
        row.id,
        'CANCEL_RELEASE',
        lockedOrder.reservation_id,
        opts.actor,
      ),
    ];

    if (row.voucher_code) {
      compensationTasks.push(
        this.upstream.releasePromotionNonFatal(
          { voucherCode: row.voucher_code, orderId: row.id, reason: opts.promoReleaseReason },
          opts.actor,
        ),
      );
    }

    compensationTasks.push(
      this.releaseStage8OrderResourcesNonFatal(row, opts.promoReleaseReason, opts.actor),
    );

    if (
      claimed.paidRefundAmountVnd > 0 &&
      lockedOrder.customer_email &&
      typeof this.upstream.notifyOrderRefundNonFatal === 'function'
    ) {
      compensationTasks.push(
        this.upstream.notifyOrderRefundNonFatal(
          {
            eventId: `order-refund:cancel:${row.id}`,
            orderCode: lockedOrder.order_code,
            orderId: row.id,
            customerEmail: lockedOrder.customer_email,
            customerPhone: lockedOrder.customer_phone,
            customerName: extractRecipientNameFromAddress(lockedOrder.shipping_address_jsonb),
            refundAmountVnd: claimed.paidRefundAmountVnd,
            reason: opts.cancelReason,
            sourceEvent: EVENT_NAMES.ORDER_CANCELLED_PAID,
          },
          opts.actor,
        ),
      );
    }

    await Promise.allSettled(compensationTasks);
  }

  async cancelOrderByCustomer(
    idOrCode: string,
    rawBody: unknown,
    actor: OrderActorContext,
  ): Promise<ExtendedOrderDTO> {
    const input = parseWithZod(CancelOrderBodySchema, rawBody ?? undefined);
    const row = await this.loadOrderRowByCodeOrId(idOrCode);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn hàng "${idOrCode}".`,
      );
    }

    this.assertOrderOwnership(row, actor);

    const previousStatus = row.status as OrderStatus;
    if (
      previousStatus !== OrderStatus.AWAITING_PAYMENT &&
      previousStatus !== OrderStatus.CONFIRMED
    ) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `Không thể hủy đơn hàng ở trạng thái ${row.status}. Khách hàng chỉ có thể tự hủy đơn đang Chờ thanh toán hoặc Đã xác nhận.`,
        { currentStatus: row.status },
      );
    }

    const cancelReason =
      input?.reason && input.reason.trim().length > 0
        ? input.reason.trim()
        : 'CUSTOMER_SELF_CANCELLED';
    const cancelledBy = actor.actorEmail ?? actor.userId ?? actor.guestSessionId ?? 'customer';
    const customerIdOrGuest = actor.userId ?? actor.guestSessionId ?? 'customer';

    const claimed = await this.executeOrderCancellationTx(row.id, {
      allowedStatuses: [OrderStatus.AWAITING_PAYMENT, OrderStatus.CONFIRMED],
      paidWithoutTimestampStatuses: [OrderStatus.CONFIRMED],
      cancelReason,
      cancelledBy,
      outboxCancelledBy: customerIdOrGuest,
      cancelledAtIso: new Date().toISOString(),
      actor,
    });

    if (!claimed) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        'Trạng thái đơn hàng vừa thay đổi và không còn đủ điều kiện hủy.',
      );
    }

    await this.compensateCancelledOrderResources(row, claimed, {
      cancelReason,
      domainEventCancelledBy: customerIdOrGuest,
      domainEventIdemKey: `order-cancel:${row.id}`,
      promoReleaseReason: 'CUSTOMER_SELF_CANCELLED',
      actor,
    });
    return this.loadAndHydrateOrderById(row.id);
  }

  async cancelOrderByAdmin(
    idOrCode: string,
    rawBody: unknown,
    actor: OrderActorContext,
  ): Promise<OrderMutationResult> {
    const input = parseWithZod(AdminCancelOrderDtoSchema, rawBody ?? {});
    const row = await this.loadOrderRowByCodeOrId(idOrCode);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn hàng "${idOrCode}".`,
      );
    }

    const [before] = await this.hydrateOrders([row]);
    const previousStatus = row.status as OrderStatus;
    const cancellableStatuses: readonly OrderStatus[] = [
      OrderStatus.PENDING_RESERVATION,
      OrderStatus.AWAITING_PAYMENT,
      OrderStatus.CONFIRMED,
      OrderStatus.PACKING,
    ];

    if (!cancellableStatuses.includes(previousStatus)) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `Không thể hủy đơn hàng ở trạng thái ${row.status}. Chỉ có thể hủy đơn ở trạng thái PENDING_RESERVATION, AWAITING_PAYMENT, CONFIRMED hoặc PACKING.`,
        { currentStatus: row.status },
      );
    }

    const cancelReason =
      input.reason && input.reason.trim().length > 0 ? input.reason.trim() : 'ADMIN_CANCELLED';
    const cancelledBy =
      input.cancelledBy?.trim() || actor.actorEmail?.trim() || actor.userId?.trim() || 'admin';

    const claimed = await this.executeOrderCancellationTx(row.id, {
      allowedStatuses: cancellableStatuses,
      paidWithoutTimestampStatuses: [OrderStatus.CONFIRMED, OrderStatus.PACKING],
      cancelReason,
      cancelledBy,
      outboxCancelledBy: cancelledBy,
      cancelledAtIso: new Date().toISOString(),
      actor,
    });

    if (!claimed) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        'Trạng thái đơn hàng vừa thay đổi và không còn đủ điều kiện hủy.',
      );
    }

    await this.compensateCancelledOrderResources(row, claimed, {
      cancelReason,
      domainEventCancelledBy: cancelledBy,
      domainEventIdemKey: `order-admin-cancel:${row.id}`,
      promoReleaseReason: cancelReason,
      actor,
    });
    const after = await this.loadAndHydrateOrderById(row.id);
    return {
      ...after,
      before,
      after,
    };
  }

  async completeOrder(
    idOrCode: string,
    rawBody: unknown,
    actor: OrderActorContext,
  ): Promise<OrderMutationResult> {
    const input = parseWithZod(CompleteOrderDtoSchema, rawBody ?? undefined);
    const row = await this.loadOrderRowByCodeOrId(idOrCode);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn hàng "${idOrCode}".`,
      );
    }

    const [before] = await this.hydrateOrders([row]);
    if (row.status === OrderStatus.COMPLETED) {
      return {
        ...before,
        before,
        after: before,
      };
    }

    // Stage 5 B3 / B10 Hard State-Machine Lock: block jumping directly from CONFIRMED or PACKING -> COMPLETED!
    const completableStatuses: readonly OrderStatus[] = [
      OrderStatus.DELIVERED,
      OrderStatus.SHIPPED,
    ];

    if (!completableStatuses.includes(row.status as OrderStatus)) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `Không thể hoàn tất đơn hàng đang ở trạng thái ${row.status}. Đơn hàng bắt buộc phải đi qua trạng thái SHIPPED / DELIVERED trước khi COMPLETED.`,
        { currentStatus: row.status, requiredStatuses: completableStatuses },
      );
    }

    const completedBy =
      input?.completedBy?.trim() ||
      actor.actorEmail?.trim() ||
      actor.userId?.trim() ||
      'admin';

    let updatedShipment: ShipmentDTO | null = null;
    const nowIso = new Date().toISOString();
    await this.db.transaction(async (tx) => {
      const isCod = row.payment_method === PaymentMethod.COD;
      await tx.query(
        isCod
          ? `UPDATE orders
             SET status = $2,
                 paid_at = COALESCE(paid_at, NOW()),
                 delivered_at = COALESCE(delivered_at, NOW()),
                 completed_at = COALESCE(completed_at, NOW()),
                 completed_by = $3,
                 updated_at = NOW()
             WHERE id = $1`
          : `UPDATE orders
             SET status = $2,
                 delivered_at = COALESCE(delivered_at, NOW()),
                 completed_at = COALESCE(completed_at, NOW()),
                 completed_by = $3,
                 updated_at = NOW()
             WHERE id = $1`,
        [row.id, OrderStatus.COMPLETED, completedBy],
      );

      const shipRes = await tx.query<ShipmentRow>(
        `UPDATE shipments
         SET status = $2, updated_at = NOW()
         WHERE order_id = $1 AND cancelled_at IS NULL
         RETURNING *`,
        [row.id, ShipmentStatus.DELIVERED],
      );
      if (shipRes.rows[0]) {
        updatedShipment = this.mapShipmentRow(shipRes.rows[0]);
      }

      await this.writeOutbox(tx, {
        eventId: `order.completed:${row.id}`,
        eventName: 'order.completed',
        aggregateType: 'ORDER',
        aggregateId: row.id,
        correlationId: actor.correlationId,
        traceparent: actor.traceparent,
        payload: {
          orderId: row.id,
          orderCode: row.order_code,
          completedBy,
          note: input?.note ?? null,
          completedAt: nowIso,
        },
      });

      // Stage 5 B3 Fix: Emit order.cod_collected atomically in SAME tx when COD order completes!
      if (isCod) {
        await this.writeOutbox(tx, {
          eventId: `order.cod_collected:${row.id}`,
          eventName: EVENT_NAMES.ORDER_COD_COLLECTED,
          aggregateType: 'ORDER',
          aggregateId: row.id,
          correlationId: actor.correlationId,
          traceparent: actor.traceparent,
          payload: {
            orderId: row.id,
            orderCode: row.order_code,
            shipmentId: updatedShipment?.id,
            carrier: updatedShipment?.carrier ?? row.shipping_method,
            amountVnd: Number(row.grand_total_vnd),
            collectedAt: nowIso,
          },
        });
      }
    });
    this.rabbitmq.notifyOutboxNewEvent?.();

    const postCompleteTasks: Promise<unknown>[] = [
      this.upstream.emitRealtimeOrderEventNonFatal(
        {
          event: 'order:updated',
          orderId: row.id,
          orderCode: row.order_code,
          status: OrderStatus.COMPLETED,
          shipment: updatedShipment,
        },
        actor,
      ),
    ];

    const isSeedingOrder =
      (row.order_channel ?? '').trim().toUpperCase() === KOL_SEEDING_CHANNEL;

    if (row.user_id && !isSeedingOrder) {
      const netPaidVnd = Math.max(
        0,
        Number(row.subtotal_vnd) -
          Number(row.combo_discount_vnd) -
          Number(row.voucher_discount_vnd) -
          Number(row.loyalty_discount_vnd ?? 0),
      );
      if (typeof this.upstream.earnLoyaltyOrderNonFatal === 'function' && netPaidVnd > 0) {
        postCompleteTasks.push(
          this.upstream.earnLoyaltyOrderNonFatal(
            {
              userId: row.user_id,
              orderId: row.id,
              orderCode: row.order_code,
              netPaidVnd,
              idempotencyKey: `earn:order:${row.order_code}`,
            },
            actor,
          ),
        );
      }

      if (
        row.referral_code &&
        typeof this.upstream.earnLoyaltyReferralNonFatal === 'function'
      ) {
        const completedCountRes = await this.db.query<{ cnt: string | number }>(
          `SELECT COUNT(*)::int AS cnt FROM orders WHERE user_id = $1::uuid AND status = $2`,
          [row.user_id, OrderStatus.COMPLETED],
        );
        const completedCount = Number(completedCountRes.rows[0]?.cnt ?? 1);
        if (completedCount <= 1) {
          postCompleteTasks.push(
            this.upstream.earnLoyaltyReferralNonFatal(
              {
                referralCode: row.referral_code,
                referredUserId: row.user_id,
                orderId: row.id,
                orderCode: row.order_code,
                idempotencyKey: `earn:referral:${row.user_id}`,
              },
              actor,
            ),
          );
        }
      }
    }

    if (
      !isSeedingOrder &&
      (row.affiliate_code ||
        (row as OrderRow & { external_creator_handle?: string | null }).external_creator_handle) &&
      !row.delivered_at &&
      typeof this.upstream.notifyAffiliateOrderDeliveredNonFatal === 'function'
    ) {
      postCompleteTasks.push(
        this.upstream.notifyAffiliateOrderDeliveredNonFatal(
          {
            orderId: row.id,
            orderCode: row.order_code,
            deliveredAt: nowIso,
          },
          actor,
        ),
      );
    }

    if (
      !isSeedingOrder &&
      !row.delivered_at &&
      typeof this.upstream.notifyOrderDeliveredNonFatal === 'function'
    ) {
      postCompleteTasks.push(
        this.upstream.notifyOrderDeliveredNonFatal(
          {
            eventId: `order.delivered:${row.id}`,
            orderId: row.id,
            orderCode: row.order_code,
            userId: row.user_id,
            customerEmail: row.customer_email,
            customerPhone: row.customer_phone,
            customerName: extractRecipientNameFromAddress(row.shipping_address_jsonb),
            deliveredAt: nowIso,
          },
          actor,
        ),
      );
    }

    await Promise.allSettled(postCompleteTasks);

    const after = await this.loadAndHydrateOrderById(row.id);
    return {
      ...after,
      before,
      after,
    };
  }

  async getOrderOpsMetrics(): Promise<OrderOpsMetricsDto> {
    return getOrderOpsMetricsEngine(this.db);
  }

  async getAdminKpiCounts(): Promise<AdminOrdersRmaKpiCountsDto> {
    return getAdminKpiCountsEngine(this.db);
  }

  private buildAdminOrdersWhereClause(filters: {
    status?: string;
    q?: string;
    from?: string;
    to?: string;
    orderChannel?: string;
    externalOrderSn?: string;
    externalBuyerHash?: string;
    affiliateCode?: string;
    externalCreatorHandle?: string;
  }): { whereSql: string; params: unknown[] } {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (
      filters.status &&
      filters.status.trim().length > 0 &&
      filters.status.trim().toUpperCase() !== 'ALL'
    ) {
      params.push(filters.status.trim().toUpperCase());
      clauses.push(`status = $${params.length}`);
    }

    const normalizedChannels = normalizeAdminOrderChannelFilter(filters.orderChannel);
    if (normalizedChannels.length === 1) {
      params.push(normalizedChannels[0]!);
      clauses.push(
        `UPPER(COALESCE(NULLIF(BTRIM(order_channel), ''), 'STOREFRONT')) = $${params.length}`,
      );
    } else if (normalizedChannels.length > 1) {
      params.push(normalizedChannels);
      clauses.push(
        `UPPER(COALESCE(NULLIF(BTRIM(order_channel), ''), 'STOREFRONT')) = ANY($${params.length}::text[])`,
      );
    }

    if (filters.externalOrderSn && filters.externalOrderSn.trim().length > 0) {
      const extCleaned = filters.externalOrderSn.trim().replace(/^#+/, '');
      params.push(extCleaned);
      clauses.push(
        `(UPPER(external_order_sn) = UPPER($${params.length}) OR UPPER(order_code) = UPPER($${params.length}))`,
      );
    }

    if (filters.externalBuyerHash && filters.externalBuyerHash.trim().length > 0) {
      params.push(filters.externalBuyerHash.trim());
      clauses.push(`external_buyer_hash = $${params.length}`);
    }

    if (filters.affiliateCode && filters.affiliateCode.trim().length > 0) {
      params.push(filters.affiliateCode.trim().toUpperCase());
      clauses.push(`UPPER(COALESCE(affiliate_code, '')) = $${params.length}`);
    }

    if (filters.externalCreatorHandle && filters.externalCreatorHandle.trim().length > 0) {
      const cleanHandle = filters.externalCreatorHandle.trim().replace(/^@+/, '').toLowerCase();
      params.push(cleanHandle);
      clauses.push(
        `LOWER(REPLACE(COALESCE(external_creator_handle, ''), '@', '')) = $${params.length}`,
      );
    }

    if (filters.q && filters.q.trim().length > 0) {
      const cleanedQ = filters.q.trim().replace(/^#+/, '');
      params.push(`%${cleanedQ}%`);
      const pText = `$${params.length}`;
      const digitsOnly = cleanedQ.replace(/\D+/g, '');
      if (digitsOnly.length >= 4) {
        params.push(`%${digitsOnly}%`);
        const pDigits = `$${params.length}`;
        clauses.push(
          `(order_code ILIKE ${pText} OR COALESCE(external_order_sn, '') ILIKE ${pText} OR COALESCE(affiliate_code, '') ILIKE ${pText} OR COALESCE(external_creator_handle, '') ILIKE ${pText} OR COALESCE(customer_email, '') ILIKE ${pText} OR COALESCE(customer_phone, '') ILIKE ${pText} OR COALESCE(shipping_address_jsonb->>'recipientName', '') ILIKE ${pText} OR COALESCE(shipping_address_jsonb->>'phone', '') ILIKE ${pText} OR REGEXP_REPLACE(COALESCE(customer_phone, ''), '[^0-9]', '', 'g') LIKE ${pDigits} OR REGEXP_REPLACE(COALESCE(shipping_address_jsonb->>'phone', ''), '[^0-9]', '', 'g') LIKE ${pDigits})`,
        );
      } else {
        clauses.push(
          `(order_code ILIKE ${pText} OR COALESCE(external_order_sn, '') ILIKE ${pText} OR COALESCE(affiliate_code, '') ILIKE ${pText} OR COALESCE(external_creator_handle, '') ILIKE ${pText} OR COALESCE(customer_email, '') ILIKE ${pText} OR COALESCE(customer_phone, '') ILIKE ${pText} OR COALESCE(shipping_address_jsonb->>'recipientName', '') ILIKE ${pText} OR COALESCE(shipping_address_jsonb->>'phone', '') ILIKE ${pText})`,
        );
      }
    }

    if (filters.from && !Number.isNaN(Date.parse(filters.from))) {
      params.push(new Date(filters.from).toISOString());
      clauses.push(`created_at >= $${params.length}::timestamptz`);
    }

    if (filters.to && !Number.isNaN(Date.parse(filters.to))) {
      params.push(new Date(filters.to).toISOString());
      clauses.push(`created_at <= $${params.length}::timestamptz`);
    }

    return {
      whereSql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
      params,
    };
  }

  async listAdminOrders(filters: {
    status?: string;
    q?: string;
    from?: string;
    to?: string;
    limit?: number;
    orderChannel?: string;
    externalOrderSn?: string;
    externalBuyerHash?: string;
    affiliateCode?: string;
    externalCreatorHandle?: string;
  }): Promise<ExtendedOrderDTO[]> {
    const { whereSql, params } = this.buildAdminOrdersWhereClause(filters);
    const limit = Math.min(1000, Math.max(1, filters.limit ?? 100));
    const listParams = [...params, limit];
    const res = await this.db.query<OrderRow>(
      `SELECT * FROM orders ${whereSql} ORDER BY created_at DESC LIMIT $${listParams.length}`,
      listParams,
    );
    return this.hydrateOrders(res.rows);
  }

  async listAdminOrdersPaginated(filters: {
    status?: string;
    q?: string;
    from?: string;
    to?: string;
    page?: number;
    limit?: number;
    offset?: number;
    orderChannel?: string;
    externalOrderSn?: string;
    externalBuyerHash?: string;
    affiliateCode?: string;
    externalCreatorHandle?: string;
  }): Promise<{
    items: ExtendedOrderDTO[];
    total: number;
    page: number;
    limit: number;
    totalPages: number;
    pagination: { page: number; limit: number; total: number; totalPages: number };
  }> {
    const { whereSql, params } = this.buildAdminOrdersWhereClause(filters);
    const limit = Math.min(1000, Math.max(1, filters.limit ?? 100));
    const rawPage = filters.page && Number.isFinite(filters.page) ? Math.max(1, Math.trunc(filters.page)) : 1;
    const offset =
      filters.offset !== undefined && Number.isFinite(filters.offset) && filters.offset >= 0
        ? Math.trunc(filters.offset)
        : (rawPage - 1) * limit;
    const page = filters.offset !== undefined ? Math.floor(offset / limit) + 1 : rawPage;

    const [countRes, rowsRes] = await Promise.all([
      this.db.query<{ total: string | number }>(
        `SELECT COUNT(*)::int AS total FROM orders ${whereSql}`,
        params,
      ),
      this.db.query<OrderRow>(
        `SELECT * FROM orders ${whereSql} ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset],
      ),
    ]);

    const total = Math.max(0, Number(countRes.rows[0]?.total ?? 0));
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const items = await this.hydrateOrders(rowsRes.rows);
    return {
      items,
      total,
      page,
      limit,
      totalPages,
      pagination: { page, limit, total, totalPages },
    };
  }

  async packOrder(
    orderCode: string,
    rawBody: unknown,
    trace: string | TraceContext,
  ): Promise<ExtendedOrderDTO> {
    const correlationId = typeof trace === 'string' ? trace : trace.correlationId;
    const input = parseWithZod(PackOrderBodySchema, rawBody ?? {});
    const packPhotoUrl = input.packPhotoUrl?.trim() || input.pack_photo_url?.trim() || null;

    const row = await this.loadOrderRowByCodeOrId(orderCode);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn hàng "${orderCode}".`,
      );
    }

    if (Number(row.packaging_fee_vnd ?? 0) > 0 && !packPhotoUrl) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Đơn hàng có dịch vụ hộp quà trả phí (packagingFeeVnd > 0) bắt buộc chụp ảnh xác nhận đóng gói (packPhotoUrl).',
      );
    }

    if (row.status !== OrderStatus.CONFIRMED && row.status !== OrderStatus.PACKING) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `Không thể đóng gói đơn hàng đang ở trạng thái ${row.status}.`,
      );
    }

    let updatedShipment!: ShipmentDTO;
    await this.db.transaction(async (tx) => {
      await tx.query(
        `UPDATE orders SET status = $2, updated_at = NOW() WHERE id = $1`,
        [row.id, OrderStatus.PACKING],
      );
      const ensuredList = await this.ensureShipmentsForOrder(tx, row);
      const targetShipments = input.shipmentId
        ? ensuredList.filter((s) => s.id === input.shipmentId)
        : ensuredList;
      const toPack = targetShipments.length > 0 ? targetShipments : [ensuredList[0]!];
      const shipRes = await tx.query<ShipmentRow>(
        `UPDATE shipments
         SET pack_photo_url = $2,
             status = $3,
             updated_at = NOW()
         WHERE id = ANY($1::uuid[])
         RETURNING *`,
        // Packed, still in the warehouse: PICKED is for the carrier's pick-up
        [toPack.map((s) => s.id), packPhotoUrl ?? toPack[0]?.packPhotoUrl ?? null, ShipmentStatus.READY_TO_PICK],
      );
      const firstPackedRow =
        shipRes.rows.find((r) => r.id === toPack[0]!.id) ?? shipRes.rows[0];
      if (firstPackedRow) {
        updatedShipment = this.mapShipmentRow(firstPackedRow);
      }
      if (!updatedShipment) {
        updatedShipment = ensuredList[0]!;
      }
      await this.writeOutbox(tx, {
        eventName: 'order.packed',
        aggregateType: 'ORDER',
        aggregateId: row.id,
        correlationId,
        payload: {
          orderId: row.id,
          orderCode: row.order_code,
          packPhotoUrl,
          shipmentIds: toPack.map((s) => s.id),
          scannedSkuCodes: input.scannedSkuCodes ?? [],
        },
      });
    });
    this.rabbitmq.notifyOutboxNewEvent?.();

    await Promise.allSettled([
      ...(row.customer_email
        ? [
            this.upstream.notifyOrderPackedNonFatal(
              {
                eventId: `order-packed:${row.order_code}`,
                orderCode: row.order_code,
                customerEmail: row.customer_email,
                customerPhone: row.customer_phone,
                packPhotoUrl,
                trackingCode: updatedShipment.trackingCode,
              },
              trace,
            ),
          ]
        : []),
      this.upstream.emitRealtimeOrderEventNonFatal(
        {
          event: 'order:updated',
          orderId: row.id,
          orderCode: row.order_code,
          status: OrderStatus.PACKING,
          shipment: updatedShipment,
        },
        trace,
      ),
    ]);

    return this.loadAndHydrateOrderById(row.id);
  }

  async quoteShipping(rawBody: unknown): Promise<ShippingQuoteResponseDto> {
    const input = parseWithZod(ShippingQuoteBodySchema, rawBody ?? {});
    const orderValueVnd = input.orderValueVnd ?? input.subtotalVnd ?? 0;

    const quoteReq = {
      provinceCode: input.provinceCode,
      districtCode: input.districtCode,
      wardCode: input.wardCode,
      provinceName: input.provinceName,
      districtName: input.districtName,
      wardName: input.wardName,
      streetLine: input.streetLine,
      shippingMethod: input.shippingMethod,
      weightGrams: input.weightGrams,
      orderValueVnd,
      codAmountVnd: input.codAmountVnd,
    };

    const quotes = await this.shippingRegistry.quoteAll(quoteReq);
    const primary = input.shippingMethod
      ? (quotes.find((q) => q.shippingMethod === input.shippingMethod) ??
        (await this.shippingRegistry.quote(quoteReq)))
      : (quotes.find((q) => q.shippingMethod === ShippingMethod.GHN) ?? quotes[0]);

    const freeShippingEligible = orderValueVnd >= FREE_SHIP_THRESHOLD_VND;
    const effectiveFeeVnd =
      primary.shippingMethod === ShippingMethod.PICKUP || freeShippingEligible
        ? 0
        : primary.feeVnd;

    return {
      ...primary,
      freeShippingThresholdVnd: FREE_SHIP_THRESHOLD_VND,
      freeShippingEligible,
      effectiveFeeVnd,
      quotes,
    };
  }

  async shipOrder(
    orderCode: string,
    trace: string | TraceContext,
    rawBody?: unknown,
  ): Promise<ExtendedOrderDTO> {
    const correlationId = typeof trace === 'string' ? trace : trace.correlationId;
    const traceparent = typeof trace === 'string' ? undefined : trace.traceparent;
    const input = parseWithZod(ShipOrderBodySchema, rawBody ?? undefined);
    const row = await this.loadOrderRowByCodeOrId(orderCode);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn hàng "${orderCode}".`,
      );
    }

    if (
      row.status !== OrderStatus.PACKING &&
      row.status !== OrderStatus.CONFIRMED &&
      row.status !== OrderStatus.SHIPPED
    ) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `Không thể chuyển trạng thái giao vận khi đơn hàng đang ở trạng thái ${row.status}.`,
      );
    }

    const orderItemsRes = await this.db.query<OrderItemRow>(
      'SELECT * FROM order_items WHERE order_id = $1 ORDER BY id ASC',
      [row.id],
    );
    const orderItemById = new Map<string, OrderItemRow>();
    for (const item of orderItemsRes.rows) {
      orderItemById.set(item.id, item);
    }

    const address = parseJsonValue<ShippingAddressSnapshot>(row.shipping_address_jsonb, {
      recipientName: 'Quý khách',
      phone: row.customer_phone ?? '0900000000',
      provinceName: 'Thành phố Hà Nội',
      districtName: 'Quận Ba Đình',
      wardName: 'Phường Quán Thánh',
      streetLine: '18 Phan Đình Phùng',
    });

    const requestedCarrierRaw = (input?.shippingMethod ?? input?.carrier)?.trim().toUpperCase();
    const effectiveShippingMethod: ShippingMethod =
      requestedCarrierRaw &&
      Object.values(ShippingMethod).includes(requestedCarrierRaw as ShippingMethod)
        ? (requestedCarrierRaw as ShippingMethod)
        : requestedCarrierRaw === 'VIETTELPOST' || requestedCarrierRaw === 'VTP'
          ? ShippingMethod.VIETTEL_POST
          : requestedCarrierRaw === 'AHAMOVE'
            ? ShippingMethod.AHAMOVE_2H
            : requestedCarrierRaw === 'SHOWROOM_PICKUP'
              ? ShippingMethod.PICKUP
              : (row.shipping_method as ShippingMethod);

    // Stage 6 B8: Ensure 1:N shipments exist (auto-splits if order items come from >= 2 warehouses!)
    const ensuredShipments = await this.db.transaction(async (tx) =>
      this.ensureShipmentsForOrder(tx, row, input?.warehouseCode?.trim()),
    );

    const shipmentItemsRes =
      ensuredShipments.length > 0
        ? await this.db
            .query<ShipmentItemRow>(
              'SELECT * FROM shipment_items WHERE shipment_id = ANY($1::uuid[]) ORDER BY id ASC',
              [ensuredShipments.map((s) => s.id)],
            )
            .catch(() => ({ rows: [] as ShipmentItemRow[] }))
        : { rows: [] as ShipmentItemRow[] };
    const shipItemsByShipment = new Map<string, ShipmentItemRow[]>();
    for (const si of shipmentItemsRes.rows) {
      const list = shipItemsByShipment.get(si.shipment_id) ?? [];
      list.push(si);
      shipItemsByShipment.set(si.shipment_id, list);
    }

    let targetShipments: ExtendedShipmentDTO[];
    if (input?.shipmentId) {
      const found = ensuredShipments.find((s) => s.id === input.shipmentId);
      if (!found) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy vận đơn "${input.shipmentId}" thuộc đơn hàng ${row.order_code}.`,
        );
      }
      targetShipments = [found];
    } else if (input?.warehouseCode?.trim()) {
      const targetWh = input.warehouseCode.trim().toUpperCase();
      const matching = ensuredShipments.filter(
        (s) => s.warehouseCode.toUpperCase() === targetWh,
      );
      targetShipments = matching.length > 0 ? matching : [ensuredShipments[0]!];
    } else {
      const unshipped = ensuredShipments.filter(
        (s) => s.status !== ShipmentStatus.IN_TRANSIT && s.status !== ShipmentStatus.DELIVERED,
      );
      targetShipments = unshipped.length > 0 ? unshipped : [ensuredShipments[0]!];
    }

    const manualTrackingOverride =
      (input?.trackingCodeOverride ?? input?.trackingCode)?.trim() || null;
    const actorId =
      typeof trace === 'object' && 'actorEmail' in trace
        ? ((trace as OrderActorContext).actorEmail ?? (trace as OrderActorContext).userId ?? undefined)
        : undefined;
    const nowIso = new Date().toISOString();

    const existingOrderEvents = parseJsonValue<ShippingTrackingEventRecord[]>(
      row.shipping_tracking_events_jsonb,
      [],
    );
    const appendedOrderEvents: ShippingTrackingEventRecord[] = [
      ...(Array.isArray(existingOrderEvents) ? existingOrderEvents : []),
    ];

    let lastUpdatedShipment: ExtendedShipmentDTO | null = null;
    let lastProviderMode = 'SANDBOX_LOCAL';
    const shippedNotifications: Array<{
      shipmentId: string;
      carrier: string;
      trackingCode: string;
      expectedDeliveryTime: string;
      items: Array<{
        productName: string;
        colorName: string;
        sizeCode: string;
        qty: number;
        unitPriceVnd: number;
      }>;
    }> = [];

    for (let sIdx = 0; sIdx < targetShipments.length; sIdx += 1) {
      const target = targetShipments[sIdx]!;
      const resolvedWarehouseCode =
        (targetShipments.length === 1 && input?.warehouseCode?.trim()) ||
        target.warehouseCode ||
        orderItemsRes.rows.find((i) => i.assigned_warehouse_code)?.assigned_warehouse_code ||
        (isHcmProvince(address.provinceName || '') ? 'HCM_SHOWROOM' : 'HN_ATELIER');

      // Stage 6 B10: Fetch origin warehouse address dynamically from inventory!
      const origin = await this.resolveWarehouseOriginSafe(resolvedWarehouseCode, trace);

      const linkedShipItems = shipItemsByShipment.get(target.id) ?? [];
      const shippableItems: Array<{ item: OrderItemRow; shippedQty: number }> =
        linkedShipItems.length > 0
          ? linkedShipItems
              .map((si) => {
                const oi = orderItemById.get(si.order_item_id);
                return oi ? { item: oi, shippedQty: Number(si.qty) } : null;
              })
              .filter((e): e is { item: OrderItemRow; shippedQty: number } => Boolean(e && e.shippedQty > 0))
          : orderItemsRes.rows
              .map((item) => ({
                item,
                shippedQty: Math.max(0, Number(item.qty) - Number(item.cancelled_qty ?? 0)),
              }))
              .filter((entry) => entry.shippedQty > 0);

      const shipmentTotalQty = shippableItems.reduce((sum, e) => sum + e.shippedQty, 0);
      const weightGrams =
        (targetShipments.length === 1 ? input?.weightGrams : undefined) ??
        Math.max(350, shipmentTotalQty * 350);
      const shipmentOrderValueVnd = shippableItems.reduce(
        (sum, e) => sum + Number(e.item.unit_price_vnd || 0) * e.shippedQty,
        0,
      );
      const codAmountVnd =
        Number(target.codCollectVnd ?? 0) > 0
          ? Number(target.codCollectVnd)
          : ensuredShipments.length === 1
            ? codDueVnd(row)
            : 0;

      let trackingCode: string;
      let actualFeeVnd: number;
      let providerMode: string;
      let expectedDeliveryTime: string;
      let providerResponse: Record<string, unknown>;
      let carrierLabel: string;

      if (manualTrackingOverride && sIdx === 0) {
        trackingCode = manualTrackingOverride;
        const quoteRes = await this.shippingRegistry.quote({
          provinceCode: address.provinceCode,
          districtCode: address.districtCode,
          wardCode: address.wardCode,
          provinceName: address.provinceName,
          districtName: address.districtName,
          wardName: address.wardName,
          streetLine: address.streetLine,
          shippingMethod: effectiveShippingMethod,
          weightGrams,
          orderValueVnd: shipmentOrderValueVnd || Number(row.grand_total_vnd),
          codAmountVnd,
          origin,
        });
        actualFeeVnd = quoteRes.feeVnd;
        providerMode = 'MANUAL_OVERRIDE';
        expectedDeliveryTime = quoteRes.estimatedDeliveryDate;
        carrierLabel =
          input?.carrier?.trim().toUpperCase() ||
          (effectiveShippingMethod === ShippingMethod.PICKUP
            ? 'SHOWROOM_PICKUP'
            : effectiveShippingMethod);
        providerResponse = {
          manualOverride: true,
          carrier: carrierLabel,
          trackingCode,
          estimatedFeeVnd: actualFeeVnd,
          originWarehouseCode: origin.warehouseCode,
          originAddress: origin.address,
        };
      } else {
        const shipmentResult = await this.shippingRegistry.createShipment({
          orderId: row.id,
          orderCode:
            targetShipments.length > 1 ? `${row.order_code}-P${sIdx + 1}` : row.order_code,
          shippingMethod: effectiveShippingMethod,
          recipientName: address.recipientName || 'Quý khách',
          recipientPhone: address.phone || row.customer_phone || '0900000000',
          provinceCode: address.provinceCode,
          districtCode: address.districtCode,
          wardCode: address.wardCode,
          provinceName: address.provinceName || 'Thành phố Hà Nội',
          districtName: address.districtName || 'Quận Ba Đình',
          wardName: address.wardName || 'Phường Quán Thánh',
          streetLine: address.streetLine || '18 Phan Đình Phùng',
          weightGrams,
          orderValueVnd: shipmentOrderValueVnd || Number(row.grand_total_vnd),
          codAmountVnd,
          warehouseCode: resolvedWarehouseCode,
          origin,
          items: shippableItems.map(({ item, shippedQty }) => ({
            name: item.product_name,
            skuCode: item.sku_code,
            qty: shippedQty,
            priceVnd: Number(item.unit_price_vnd || 0),
            weightGrams: 350,
          })),
          note: input?.note,
        });

        trackingCode = shipmentResult.trackingCode;
        actualFeeVnd = shipmentResult.actualFeeVnd;
        providerMode = shipmentResult.mode;
        expectedDeliveryTime = shipmentResult.expectedDeliveryTime;
        carrierLabel =
          input?.carrier?.trim().toUpperCase() ||
          (effectiveShippingMethod === ShippingMethod.PICKUP
            ? 'SHOWROOM_PICKUP'
            : effectiveShippingMethod);
        providerResponse = {
          ...shipmentResult.rawProviderResponse,
          originWarehouseCode: origin.warehouseCode,
          originAddress: origin.address,
        };
      }

      lastProviderMode = providerMode;

      const outboundIdempotencyKey = `outbound-ship:${row.id}:${target.id}`;
      const alreadyShippedThisBox =
        target.status === ShipmentStatus.IN_TRANSIT || target.status === ShipmentStatus.DELIVERED;

      // Stage 5 B11: Call inventory outbound-ship per warehouse shipment to decrement committed_qty
      // and freeze Moving WAC unit_cost_snapshot_vnd + FIFO supplier_batch_code!
      const outboundShipRes =
        shippableItems.length > 0 && !alreadyShippedThisBox
          ? await this.upstream.outboundShip(
              {
                orderId: row.id,
                orderCode: row.order_code,
                shipmentId: target.id,
                warehouseCode: resolvedWarehouseCode,
                idempotencyKey: outboundIdempotencyKey,
                actorId,
                items: shippableItems.map(({ item, shippedQty }) => ({
                  skuId: item.sku_id,
                  qty: shippedQty,
                  orderItemId: item.id,
                  warehouseCode: item.assigned_warehouse_code ?? resolvedWarehouseCode,
                })),
              },
              trace,
            )
          : null;

      const outboundResultByOrderItemId = new Map<string, OutboundShipItemResult>();
      const outboundResultBySkuId = new Map<string, OutboundShipItemResult>();
      if (outboundShipRes?.items) {
        for (const shippedLine of outboundShipRes.items) {
          if (shippedLine.orderItemId) {
            outboundResultByOrderItemId.set(shippedLine.orderItemId, shippedLine);
          }
          if (shippedLine.skuId) {
            outboundResultBySkuId.set(shippedLine.skuId, shippedLine);
          }
        }
      }

      const shipEventRecord: ShippingTrackingEventRecord = {
        eventId: `ship:${row.order_code}:${trackingCode}`,
        provider: carrierLabel.toLowerCase(),
        trackingCode,
        providerStatus: 'SHIPMENT_CREATED',
        mappedOrderStatus: OrderStatus.SHIPPED,
        mappedRmaStatus: null,
        note:
          input?.note ||
          `Đã bàn giao đơn vị vận chuyển ${carrierLabel} từ kho ${resolvedWarehouseCode} (${providerMode})`,
        occurredAt: nowIso,
        recordedAt: nowIso,
      };
      appendedOrderEvents.push(shipEventRecord);

      const shipmentTrackEvent: ShipmentTrackingEventDTO = {
        id: shipEventRecord.eventId,
        shipmentId: target.id,
        status: ShipmentStatus.IN_TRANSIT,
        providerStatus: 'SHIPMENT_CREATED',
        description: shipEventRecord.note,
        location: `${origin.warehouseName} (${origin.provinceName})`,
        occurredAt: nowIso,
      };
      const nextShipmentEvents = [...(target.trackingEvents ?? []), shipmentTrackEvent];
      const labelPdfUrl = `/v1/orders/admin/shipments/${target.id}/label-pdf`;

      const frozenOutboxItems: Array<{
        orderItemId: string;
        skuId: string;
        skuCode: string;
        qty: number;
        warehouseId?: string;
        warehouseCode: string;
        unitCostSnapshotVnd?: number;
        cogsTotalVnd?: number;
        supplierBatchCode?: string;
      }> = [];

      await this.db.transaction(async (tx) => {
        const lockedOrderRes = await tx.query<OrderRow>(
          'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
          [row.id],
        );
        const lockedOrder = lockedOrderRes.rows[0];
        if (
          !lockedOrder ||
          (lockedOrder.status !== OrderStatus.PACKING &&
            lockedOrder.status !== OrderStatus.CONFIRMED &&
            lockedOrder.status !== OrderStatus.SHIPPED)
        ) {
          throw new ApiDomainException(
            HttpStatus.CONFLICT,
            ErrorCode.CONFLICT,
            `Không thể chuyển trạng thái giao vận khi đơn hàng đang ở trạng thái ${lockedOrder?.status ?? 'UNKNOWN'}.`,
          );
        }

        const shipRes = await tx.query<ShipmentRow>(
          `UPDATE shipments
           SET warehouse_code = $2,
               carrier = $3,
               tracking_code = $4,
               status = $5,
               actual_fee_vnd = $6,
               provider_mode = $7,
               expected_delivery_time = $8::timestamptz,
               provider_response_jsonb = $9::jsonb,
               label_pdf_url = COALESCE(label_pdf_url, $10),
               weight_grams = $11,
               tracking_events_jsonb = $12::jsonb,
               pack_photo_url = COALESCE($13, pack_photo_url),
               updated_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [
            target.id,
            resolvedWarehouseCode,
            carrierLabel,
            trackingCode,
            ShipmentStatus.IN_TRANSIT,
            actualFeeVnd,
            providerMode,
            expectedDeliveryTime,
            JSON.stringify(providerResponse),
            labelPdfUrl,
            weightGrams,
            JSON.stringify(nextShipmentEvents),
            input?.packPhotoUrl ?? null,
          ],
        );
        if (shipRes.rows[0]) {
          lastUpdatedShipment = this.mapShipmentRow(shipRes.rows[0]);
        }

        // Atomically freeze unit_cost_snapshot_vnd, cogs_total_vnd, supplier_batch_code, assigned_warehouse_code
        const cogsUpdates: Array<{
          id: string;
          unitCost: number | null;
          cogsTotal: number | null;
          batchCode: string | null;
          warehouseCode: string | null;
        }> = [];
        for (const { item, shippedQty } of shippableItems) {
          const snap =
            outboundResultByOrderItemId.get(item.id) ?? outboundResultBySkuId.get(item.sku_id);
          const itemWarehouseCode =
            snap?.warehouseCode ?? item.assigned_warehouse_code ?? resolvedWarehouseCode;
          const unitCostSnapshot =
            snap !== undefined
              ? Math.max(0, Math.round(snap.unitCostSnapshotVnd))
              : item.unit_cost_snapshot_vnd !== null && item.unit_cost_snapshot_vnd !== undefined
                ? Math.max(0, Math.round(Number(item.unit_cost_snapshot_vnd)))
                : null;
          const cogsTotal =
            snap !== undefined
              ? Math.max(0, Math.round(snap.cogsTotalVnd ?? unitCostSnapshot! * shippedQty))
              : unitCostSnapshot !== null
                ? unitCostSnapshot * shippedQty
                : null;
          const batchCode = snap?.supplierBatchCode || item.supplier_batch_code || null;

          cogsUpdates.push({
            id: item.id,
            unitCost: unitCostSnapshot,
            cogsTotal,
            batchCode,
            warehouseCode: itemWarehouseCode,
          });

          frozenOutboxItems.push({
            orderItemId: item.id,
            skuId: item.sku_id,
            skuCode: item.sku_code,
            qty: shippedQty,
            ...(snap?.warehouseId ? { warehouseId: snap.warehouseId } : {}),
            warehouseCode: itemWarehouseCode,
            ...(unitCostSnapshot !== null ? { unitCostSnapshotVnd: unitCostSnapshot } : {}),
            ...(cogsTotal !== null ? { cogsTotalVnd: cogsTotal } : {}),
            ...(batchCode ? { supplierBatchCode: batchCode } : {}),
          });
        }
        await batchFreezeOrderItemCogs(tx, cogsUpdates);

        // Roll up total actual shipping fee across active shipments & mark parent order SHIPPED atomically
        const feeAggRes = await tx.query<{ total_fee: string | number }>(
          `SELECT COALESCE(SUM(COALESCE(actual_fee_vnd, 0)), 0)::bigint AS total_fee
           FROM shipments WHERE order_id = $1 AND cancelled_at IS NULL`,
          [row.id],
        );
        const totalActualFeeVnd = Number(feeAggRes.rows[0]?.total_fee ?? 0);

        const orderUpdRes = await tx.query(
          `UPDATE orders
           SET status = $2,
               shipping_actual_fee_vnd = $3,
               shipping_provider_mode = $4,
               shipping_tracking_events_jsonb = $5::jsonb,
               updated_at = NOW()
           WHERE id = $1
             AND status IN ($6, $7, $8)`,
          [
            row.id,
            OrderStatus.SHIPPED,
            totalActualFeeVnd,
            lastProviderMode,
            JSON.stringify(appendedOrderEvents),
            OrderStatus.PACKING,
            OrderStatus.CONFIRMED,
            OrderStatus.SHIPPED,
          ],
        );
        if (orderUpdRes.rowCount === 0) {
          throw new ApiDomainException(
            HttpStatus.CONFLICT,
            ErrorCode.CONFLICT,
            'Trạng thái đơn hàng vừa thay đổi và không còn đủ điều kiện chuyển giao vận.',
          );
        }

        await this.writeOutbox(tx, {
          eventId: `order.shipped:${row.id}:${target.id}`,
          eventName: EVENT_NAMES.ORDER_SHIPPED,
          aggregateType: 'ORDER',
          aggregateId: row.id,
          correlationId,
          traceparent,
          payload: {
            orderId: row.id,
            orderCode: row.order_code,
            shipmentId: target.id,
            warehouseCode: resolvedWarehouseCode,
            carrier: carrierLabel,
            trackingCode,
            idempotencyKey: outboundIdempotencyKey,
            actorId,
            actualFeeVnd,
            providerMode,
            expectedDeliveryTime,
            items: frozenOutboxItems,
            shippedAt: nowIso,
          },
        });
      });
      this.rabbitmq.notifyOutboxNewEvent?.();
      shippedNotifications.push({
        shipmentId: target.id,
        carrier: carrierLabel,
        trackingCode,
        expectedDeliveryTime,
        items: shippableItems.map(({ item, shippedQty }) => ({
          productName: item.product_name,
          colorName: item.color_name,
          sizeCode: item.size_code,
          qty: shippedQty,
          unitPriceVnd: Number(item.unit_price_vnd || 0),
        })),
      });
    }

    const shipPostCommitTasks: Promise<unknown>[] = [
      this.upstream.emitRealtimeOrderEventNonFatal(
        {
          event: 'order:updated',
          orderId: row.id,
          orderCode: row.order_code,
          status: OrderStatus.SHIPPED,
          shipment: lastUpdatedShipment,
        },
        trace,
      ),
    ];
    if (row.customer_email && typeof this.upstream.notifyOrderShippedNonFatal === 'function') {
      const customerName = address.recipientName?.trim() || null;
      for (const shipped of shippedNotifications) {
        shipPostCommitTasks.push(
          this.upstream.notifyOrderShippedNonFatal(
            {
              eventId: `order-shipped:${row.order_code}:${shipped.shipmentId}`,
              orderCode: row.order_code,
              customerEmail: row.customer_email,
              customerPhone: row.customer_phone,
              customerName,
              carrier: shipped.carrier,
              trackingCode: shipped.trackingCode,
              expectedDeliveryTime: shipped.expectedDeliveryTime,
              items: shipped.items,
            },
            trace,
          ),
        );
      }
    }
    await Promise.allSettled(shipPostCommitTasks);

    return this.loadAndHydrateOrderById(row.id);
  }

  async handleShippingWebhook(
    providerSlug: string,
    rawBody: unknown,
    rawBodyBuffer: Buffer | string,
    headers: HeaderBag,
    trace: string | TraceContext,
  ): Promise<ShippingWebhookProcessResult> {
    const correlationId = typeof trace === 'string' ? trace : trace.correlationId;
    const adapter = this.shippingRegistry.getAdapterBySlug(providerSlug);
    if (!adapter) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        `Đơn vị vận chuyển "${providerSlug}" không được hỗ trợ webhook (chỉ hỗ trợ: ghn, ghtk, ahamove, viettelpost).`,
      );
    }

    const verified = adapter.verifyWebhook(headers, rawBodyBuffer);
    if (!verified) {
      throw new ApiDomainException(
        HttpStatus.UNAUTHORIZED,
        ErrorCode.UNAUTHORIZED,
        `Chữ ký webhook vận chuyển (${adapter.slug}) không hợp lệ hoặc bị thiếu.`,
      );
    }

    const payloadObj: Record<string, unknown> =
      rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : {};

    const parsed = adapter.parseWebhook(payloadObj, headers);

    // Claimed inside the transaction that does the work: if that fails, the courier's next try counts again.
    const claimWebhook = async (db: Pick<AtelierDbExecutor, 'query'>): Promise<boolean> => {
      const claimed = await db.query<{ event_id: string }>(
        `INSERT INTO processed_shipping_webhooks (
           event_id, provider, tracking_code, order_code, provider_status, payload_jsonb
         ) VALUES ($1, $2, $3, $4, $5, $6::jsonb)
         ON CONFLICT (event_id) DO NOTHING
         RETURNING event_id`,
        [
          parsed.eventId,
          parsed.provider,
          parsed.trackingCode,
          parsed.orderCode,
          parsed.providerStatus,
          JSON.stringify(payloadObj),
        ],
      );
      return claimed.rows.length > 0;
    };
    const duplicateResult: ShippingWebhookProcessResult = {
      deduplicated: true,
      processed: false,
      eventId: parsed.eventId,
      provider: parsed.provider,
      trackingCode: parsed.trackingCode,
      orderCode: parsed.orderCode,
      providerStatus: parsed.providerStatus,
      mappedOrderStatus: parsed.mappedOrderStatus,
      mappedShipmentStatus: parsed.mappedShipmentStatus,
      mappedRmaStatus: parsed.mappedRmaStatus,
      orderUpdated: false,
      rmaUpdated: false,
      matchedOrderCode: null,
      matchedRmaCode: null,
      occurredAt: parsed.occurredAt,
    };

    const trackingEvent: ShippingTrackingEventRecord = {
      eventId: parsed.eventId,
      provider: parsed.provider,
      trackingCode: parsed.trackingCode,
      providerStatus: parsed.providerStatus,
      mappedOrderStatus: parsed.mappedOrderStatus,
      mappedRmaStatus: parsed.mappedRmaStatus,
      note: parsed.note,
      occurredAt: parsed.occurredAt,
      recordedAt: new Date().toISOString(),
    };

    // 1. Check if trackingCode or orderCode matches a 2-way RMA shipment first
    let matchedRma: RmaRow | null = null;
    let isExchangeLeg = false;
    if (parsed.trackingCode) {
      const rmaByTrack = await this.db.query<RmaRow>(
        `SELECT * FROM rma_requests
         WHERE return_tracking_code = $1 OR exchange_tracking_code = $1
         LIMIT 1`,
        [parsed.trackingCode],
      );
      if (rmaByTrack.rows[0]) {
        matchedRma = rmaByTrack.rows[0];
        isExchangeLeg = matchedRma.exchange_tracking_code === parsed.trackingCode;
      }
    }
    if (!matchedRma && parsed.orderCode && parsed.orderCode.toUpperCase().startsWith('RMA-')) {
      matchedRma = await this.loadRmaByIdOrCode(parsed.orderCode);
    }

    let rmaUpdated = false;
    let effectiveRmaStatus: RmaStatus | null = parsed.mappedRmaStatus;
    let rmaParentOrder: OrderRow | null = null;

    if (matchedRma) {
      if (isExchangeLeg) {
        if (parsed.mappedOrderStatus === OrderStatus.SHIPPED) {
          effectiveRmaStatus = RmaStatus.EXCHANGE_SHIPPED;
        } else if (parsed.mappedOrderStatus === OrderStatus.DELIVERED) {
          effectiveRmaStatus =
            matchedRma.status === RmaStatus.EXCHANGE_SHIPPED ||
            matchedRma.status === RmaStatus.QC_PASSED
              ? RmaStatus.RMA_COMPLETED
              : RmaStatus.EXCHANGE_SHIPPED;
        } else {
          effectiveRmaStatus = null;
        }
      } else {
        // Customer return leg arriving back to Atelier warehouse
        if (parsed.mappedOrderStatus === OrderStatus.SHIPPED) {
          effectiveRmaStatus = RmaStatus.RETURN_IN_TRANSIT;
        } else if (parsed.mappedOrderStatus === OrderStatus.DELIVERED) {
          effectiveRmaStatus = RmaStatus.QC_INSPECTING;
        } else {
          effectiveRmaStatus = null;
        }
      }

      const prevRmaEvents = parseJsonValue<ShippingTrackingEventRecord[]>(
        matchedRma.shipping_tracking_events_jsonb,
        [],
      );
      const nextRmaEvents = [
        ...(Array.isArray(prevRmaEvents) ? prevRmaEvents : []),
        { ...trackingEvent, mappedRmaStatus: effectiveRmaStatus },
      ];

      const claimed = await this.db.transaction(async (tx) => {
        if (!(await claimWebhook(tx))) return false;
        if (
          effectiveRmaStatus &&
          matchedRma!.status !== RmaStatus.RMA_COMPLETED &&
          matchedRma!.status !== RmaStatus.RMA_REJECTED
        ) {
          await tx.query(
            `UPDATE rma_requests
             SET status = $2,
                 shipping_tracking_events_jsonb = $3::jsonb,
                 updated_at = NOW()
             WHERE id = $1`,
            [matchedRma!.id, effectiveRmaStatus, JSON.stringify(nextRmaEvents)],
          );
          rmaUpdated = true;
        } else {
          await tx.query(
            `UPDATE rma_requests
             SET shipping_tracking_events_jsonb = $2::jsonb,
                 updated_at = NOW()
             WHERE id = $1`,
            [matchedRma!.id, JSON.stringify(nextRmaEvents)],
          );
        }

        await this.writeOutbox(tx, {
          eventName: 'rma.shipping.updated',
          aggregateType: 'RMA',
          aggregateId: matchedRma!.id,
          correlationId,
          payload: {
            rmaId: matchedRma!.id,
            rmaCode: matchedRma!.rma_code,
            provider: parsed.provider,
            trackingCode: parsed.trackingCode,
            providerStatus: parsed.providerStatus,
            mappedRmaStatus: effectiveRmaStatus,
            leg: isExchangeLeg ? 'EXCHANGE' : 'RETURN',
          },
        });
        return true;
      });
      if (!claimed) return duplicateResult;

      const parentRes = await this.db.query<OrderRow>(
        'SELECT * FROM orders WHERE id = $1 LIMIT 1',
        [matchedRma.order_id],
      );
      rmaParentOrder = parentRes.rows[0] ?? null;
    }

    // 2. Match standard Order shipment (skip mutating order status if webhook was exclusively for an RMA tracking code)
    let matchedOrder: OrderRow | null = null;
    let matchedShipment: ShipmentRow | null = null;
    let orderUpdated = false;
    let updatedShipmentDto: ExtendedShipmentDTO | null = null;

    if (!matchedRma) {
      if (parsed.trackingCode) {
        const shipRes = await this.db.query<ShipmentRow>(
          'SELECT * FROM shipments WHERE tracking_code = $1 LIMIT 1',
          [parsed.trackingCode],
        );
        if (shipRes.rows[0]) {
          matchedShipment = shipRes.rows[0];
          const ordRes = await this.db.query<OrderRow>(
            'SELECT * FROM orders WHERE id = $1 LIMIT 1',
            [matchedShipment.order_id],
          );
          matchedOrder = ordRes.rows[0] ?? null;
        }
      }
      if (!matchedOrder && parsed.orderCode) {
        matchedOrder = await this.loadOrderRowByCodeOrId(parsed.orderCode);
        if (matchedOrder) {
          const shipRes = await this.db.query<ShipmentRow>(
            'SELECT * FROM shipments WHERE order_id = $1 AND cancelled_at IS NULL ORDER BY updated_at DESC LIMIT 1',
            [matchedOrder.id],
          );
          matchedShipment = shipRes.rows[0] ?? null;
        }
      }
    }

    if (matchedOrder) {
      const prevOrderEvents = parseJsonValue<ShippingTrackingEventRecord[]>(
        matchedOrder.shipping_tracking_events_jsonb,
        [],
      );
      const nextOrderEvents = [
        ...(Array.isArray(prevOrderEvents) ? prevOrderEvents : []),
        trackingEvent,
      ];
      let rolledUpStatus: MappedWebhookOrderStatus = parsed.mappedOrderStatus;

      const claimed = await this.db.transaction(async (tx) => {
        if (!(await claimWebhook(tx))) return false;
        if (matchedShipment && parsed.mappedShipmentStatus) {
          const prevShipEvents = parseJsonValue<ShipmentTrackingEventDTO[]>(
            matchedShipment.tracking_events_jsonb,
            [],
          );
          const nextShipEvents: ShipmentTrackingEventDTO[] = [
            ...(Array.isArray(prevShipEvents) ? prevShipEvents : []),
            {
              id: parsed.eventId,
              shipmentId: matchedShipment.id,
              status: parsed.mappedShipmentStatus,
              providerStatus: parsed.providerStatus,
              description: parsed.note,
              occurredAt: parsed.occurredAt,
            },
          ];
          const shipUpd = await tx.query<ShipmentRow>(
            `UPDATE shipments
             SET status = $2,
                 tracking_events_jsonb = $3::jsonb,
                 updated_at = NOW()
             WHERE id = $1
             RETURNING *`,
            [matchedShipment.id, parsed.mappedShipmentStatus, JSON.stringify(nextShipEvents)],
          );
          if (shipUpd.rows[0]) {
            updatedShipmentDto = this.mapShipmentRow(shipUpd.rows[0]);
          }
        }

        // Roll up multi-warehouse shipment statuses accurately:
        // Parent order reaches DELIVERED only when ALL active shipments are DELIVERED!
        rolledUpStatus = parsed.mappedOrderStatus;
        if (parsed.mappedOrderStatus === OrderStatus.DELIVERED) {
          const allShipsRes = await tx.query<ShipmentRow>(
            'SELECT * FROM shipments WHERE order_id = $1 AND cancelled_at IS NULL',
            [matchedOrder!.id],
          );
          if (allShipsRes.rows.length > 1) {
            const allDelivered = allShipsRes.rows.every(
              (s) => s.status === ShipmentStatus.DELIVERED,
            );
            if (!allDelivered) {
              rolledUpStatus = OrderStatus.SHIPPED;
            }
          }
        }

        const isDelivered = rolledUpStatus === OrderStatus.DELIVERED;
        const isCodDelivered =
          isDelivered && matchedOrder!.payment_method === PaymentMethod.COD;

        // SEC-COM-17a: Strictly monotonic forward-only shipping state transition
        // (CONFIRMED -> PACKING -> SHIPPED -> DELIVERED; blocks AWAITING_PAYMENT -> DELIVERED & DELIVERED -> SHIPPED).
        const canTransitionForward = isForwardOrderShippingTransition(
          matchedOrder!.status,
          rolledUpStatus,
        );

        if (canTransitionForward && rolledUpStatus) {
          await tx.query(
            isCodDelivered
              ? `UPDATE orders
                 SET status = $2,
                     paid_at = COALESCE(paid_at, $4::timestamptz),
                     delivered_at = CASE WHEN $3::boolean THEN COALESCE(delivered_at, $4::timestamptz) ELSE delivered_at END,
                     shipping_tracking_events_jsonb = $5::jsonb,
                     updated_at = NOW()
                 WHERE id = $1`
              : `UPDATE orders
                 SET status = $2,
                     delivered_at = CASE WHEN $3::boolean THEN COALESCE(delivered_at, $4::timestamptz) ELSE delivered_at END,
                     shipping_tracking_events_jsonb = $5::jsonb,
                     updated_at = NOW()
                 WHERE id = $1`,
            [
              matchedOrder!.id,
              rolledUpStatus,
              isDelivered,
              parsed.occurredAt,
              JSON.stringify(nextOrderEvents),
            ],
          );
          orderUpdated = true;
        } else {
          await tx.query(
            `UPDATE orders
             SET shipping_tracking_events_jsonb = $2::jsonb,
                 updated_at = NOW()
             WHERE id = $1`,
            [matchedOrder!.id, JSON.stringify(nextOrderEvents)],
          );
        }

        await this.writeOutbox(tx, {
          eventName: 'shipping.webhook.processed',
          aggregateType: 'ORDER',
          aggregateId: matchedOrder!.id,
          correlationId,
          payload: {
            eventId: parsed.eventId,
            provider: parsed.provider,
            orderId: matchedOrder!.id,
            orderCode: matchedOrder!.order_code,
            trackingCode: parsed.trackingCode,
            providerStatus: parsed.providerStatus,
            mappedOrderStatus: rolledUpStatus,
            mappedShipmentStatus: parsed.mappedShipmentStatus,
          },
        });

        // Stage 5 B3 Fix: Carrier webhook delivering a COD order emits order.cod_collected atomically
        if (isCodDelivered && orderUpdated) {
          await this.writeOutbox(tx, {
            eventId: `order.cod_collected:${matchedOrder!.id}`,
            eventName: EVENT_NAMES.ORDER_COD_COLLECTED,
            aggregateType: 'ORDER',
            aggregateId: matchedOrder!.id,
            correlationId,
            payload: {
              orderId: matchedOrder!.id,
              orderCode: matchedOrder!.order_code,
              shipmentId: updatedShipmentDto?.id ?? matchedShipment?.id,
              carrier: updatedShipmentDto?.carrier ?? matchedOrder!.shipping_method,
              amountVnd: Number(matchedOrder!.grand_total_vnd),
              collectedAt: parsed.occurredAt,
            },
          });
        }
        return true;
      });
      if (!claimed) return duplicateResult;

      const realtimeEvent: 'order:updated' | 'order:shipped' | 'order:delivered' =
        orderUpdated && rolledUpStatus === OrderStatus.DELIVERED
          ? 'order:delivered'
          : orderUpdated && rolledUpStatus === OrderStatus.SHIPPED
            ? 'order:shipped'
            : 'order:updated';
      const realtimeStatus = orderUpdated && rolledUpStatus ? rolledUpStatus : matchedOrder.status;

      await Promise.allSettled([
        this.upstream.emitRealtimeOrderEventNonFatal(
          {
            event: realtimeEvent,
            orderId: matchedOrder.id,
            orderCode: matchedOrder.order_code,
            status: realtimeStatus,
            shipment: updatedShipmentDto,
            trackingEvent: trackingEvent as unknown as Record<string, unknown>,
          },
          trace,
        ),
        ...(realtimeEvent !== 'order:updated'
          ? [
              this.upstream.emitRealtimeOrderEventNonFatal(
                {
                  event: 'order:updated',
                  orderId: matchedOrder.id,
                  orderCode: matchedOrder.order_code,
                  status: realtimeStatus,
                  shipment: updatedShipmentDto,
                  trackingEvent: trackingEvent as unknown as Record<string, unknown>,
                },
                trace,
              ),
            ]
          : []),
        ...(realtimeEvent === 'order:delivered' &&
        orderUpdated &&
        (matchedOrder.affiliate_code ||
          (matchedOrder as OrderRow & { external_creator_handle?: string | null })
            .external_creator_handle) &&
        typeof this.upstream.notifyAffiliateOrderDeliveredNonFatal === 'function'
          ? [
              this.upstream.notifyAffiliateOrderDeliveredNonFatal(
                {
                  orderId: matchedOrder.id,
                  orderCode: matchedOrder.order_code,
                  deliveredAt: parsed.occurredAt,
                },
                trace,
              ),
            ]
          : []),
        ...(realtimeEvent === 'order:delivered' &&
        orderUpdated &&
        matchedOrder.user_id
          ? [
              this.grantOrderTryOnBonusIdempotently(
                {
                  orderId: matchedOrder.id,
                  orderCode: matchedOrder.order_code,
                  userId: matchedOrder.user_id,
                  orderChannel: matchedOrder.order_channel,
                  reason: `ORDER_DELIVERED:${matchedOrder.order_code}`,
                },
                trace,
              ),
            ]
          : []),
        ...(realtimeEvent === 'order:delivered' &&
        orderUpdated &&
        typeof this.upstream.notifyOrderDeliveredNonFatal === 'function'
          ? [
              this.upstream.notifyOrderDeliveredNonFatal(
                {
                  eventId: `order.delivered:${matchedOrder.id}`,
                  orderId: matchedOrder.id,
                  orderCode: matchedOrder.order_code,
                  userId: matchedOrder.user_id,
                  customerEmail: matchedOrder.customer_email,
                  customerPhone: matchedOrder.customer_phone,
                  customerName: extractRecipientNameFromAddress(
                    matchedOrder.shipping_address_jsonb,
                  ),
                  deliveredAt: parsed.occurredAt,
                },
                trace,
              ),
            ]
          : []),
      ]);
    } else if (matchedRma && rmaParentOrder) {
      await this.upstream.emitRealtimeOrderEventNonFatal(
        {
          event: 'order:updated',
          orderId: rmaParentOrder.id,
          orderCode: rmaParentOrder.order_code,
          status: rmaParentOrder.status,
          trackingEvent: {
            ...trackingEvent,
            rmaCode: matchedRma.rma_code,
            rmaStatus: effectiveRmaStatus ?? matchedRma.status,
          },
        },
        trace,
      );
    } else if (!matchedRma && !(await claimWebhook(this.db))) {
      return duplicateResult;
    }

    return {
      deduplicated: false,
      processed: true,
      eventId: parsed.eventId,
      provider: parsed.provider,
      trackingCode: parsed.trackingCode,
      orderCode: parsed.orderCode,
      providerStatus: parsed.providerStatus,
      mappedOrderStatus: parsed.mappedOrderStatus,
      mappedShipmentStatus: parsed.mappedShipmentStatus,
      mappedRmaStatus: effectiveRmaStatus,
      orderUpdated,
      rmaUpdated,
      matchedOrderCode: matchedOrder?.order_code ?? rmaParentOrder?.order_code ?? null,
      matchedRmaCode: matchedRma?.rma_code ?? null,
      occurredAt: parsed.occurredAt,
    };
  }

  async deliverOrder(
    orderCode: string,
    trace: string | TraceContext,
    rawBody?: unknown,
  ): Promise<ExtendedOrderDTO> {
    const correlationId = typeof trace === 'string' ? trace : trace.correlationId;
    const bodyObj =
      rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : {};
    const targetShipmentId =
      typeof rawBody === 'string' && rawBody.trim().length > 0
        ? rawBody.trim()
        : typeof bodyObj.shipmentId === 'string' && bodyObj.shipmentId.trim().length > 0
          ? bodyObj.shipmentId.trim()
          : null;
    const row = await this.loadOrderRowByCodeOrId(orderCode);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn hàng "${orderCode}".`,
      );
    }

    if (
      row.status !== OrderStatus.SHIPPED &&
      row.status !== OrderStatus.PACKING &&
      row.status !== OrderStatus.CONFIRMED &&
      row.status !== OrderStatus.DELIVERED
    ) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `Không thể xác nhận đã giao khi đơn hàng đang ở trạng thái ${row.status}.`,
      );
    }

    let updatedShipment!: ShipmentDTO;
    let rolledUpOrderStatus: OrderStatus = OrderStatus.DELIVERED;
    const deliveredAtIso = new Date().toISOString();
    const traceparent = typeof trace === 'string' ? undefined : trace.traceparent;
    const isCod = row.payment_method === PaymentMethod.COD;

    await this.db.transaction(async (tx) => {
      const ensuredList = await this.ensureShipmentsForOrder(tx, row);
      const toDeliver = targetShipmentId
        ? ensuredList.filter((s) => s.id === targetShipmentId)
        : ensuredList;
      if (targetShipmentId && toDeliver.length === 0) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy vận đơn "${targetShipmentId}" thuộc đơn hàng ${row.order_code}.`,
        );
      }

      const deliverNow = Date.now();
      const deliverEventPayloads = toDeliver.map((sh) =>
        JSON.stringify([
          ...(sh.trackingEvents ?? []),
          {
            id: `deliver:${sh.id}:${deliverNow}`,
            shipmentId: sh.id,
            status: ShipmentStatus.DELIVERED,
            providerStatus: 'DELIVERED',
            description: 'Đã giao hàng thành công',
            occurredAt: deliveredAtIso,
          } satisfies ShipmentTrackingEventDTO,
        ]),
      );
      const deliverRes = await tx.query<ShipmentRow>(
        `UPDATE shipments s
         SET status = $1,
             tracking_events_jsonb = v.events,
             updated_at = NOW()
         FROM unnest($2::uuid[], $3::jsonb[]) AS v(id, events)
         WHERE s.id = v.id
         RETURNING s.*`,
        [ShipmentStatus.DELIVERED, toDeliver.map((s) => s.id), deliverEventPayloads],
      );
      const firstDeliveredRow =
        deliverRes.rows.find((r) => r.id === toDeliver[0]?.id) ?? deliverRes.rows[0];
      if (firstDeliveredRow) {
        updatedShipment = this.mapShipmentRow(firstDeliveredRow);
      }
      if (!updatedShipment) {
        updatedShipment = ensuredList[0]!;
      }

      // Check if all active shipments are now DELIVERED
      const deliveredIds = new Set(toDeliver.map((s) => s.id));
      const allDelivered = ensuredList.every(
        (s) => deliveredIds.has(s.id) || s.status === ShipmentStatus.DELIVERED,
      );
      rolledUpOrderStatus = allDelivered ? OrderStatus.DELIVERED : OrderStatus.SHIPPED;

      if (allDelivered) {
        await tx.query(
          isCod
            ? `UPDATE orders
               SET status = $2,
                   paid_at = COALESCE(paid_at, NOW()),
                   delivered_at = COALESCE(delivered_at, NOW()),
                   updated_at = NOW()
               WHERE id = $1`
            : `UPDATE orders
               SET status = $2,
                   delivered_at = COALESCE(delivered_at, NOW()),
                   updated_at = NOW()
               WHERE id = $1`,
          [row.id, OrderStatus.DELIVERED],
        );

        await this.writeOutbox(tx, {
          eventId: `order.delivered:${row.id}`,
          eventName: 'order.delivered',
          aggregateType: 'ORDER',
          aggregateId: row.id,
          correlationId,
          traceparent,
          payload: {
            orderId: row.id,
            orderCode: row.order_code,
            deliveredAt: deliveredAtIso,
          },
        });

        // Stage 5 B3 Fix: Delivering a COD order emits order.cod_collected in SAME tx!
        if (isCod) {
          await this.writeOutbox(tx, {
            eventId: `order.cod_collected:${row.id}`,
            eventName: EVENT_NAMES.ORDER_COD_COLLECTED,
            aggregateType: 'ORDER',
            aggregateId: row.id,
            correlationId,
            traceparent,
            payload: {
              orderId: row.id,
              orderCode: row.order_code,
              shipmentId: updatedShipment.id,
              carrier: updatedShipment.carrier,
              amountVnd: Number(row.grand_total_vnd),
              collectedAt: deliveredAtIso,
            },
          });
        }
      }
    });
    this.rabbitmq.notifyOutboxNewEvent?.();

    const deliverSideEffects: Promise<unknown>[] = [
      this.upstream.emitRealtimeOrderEventNonFatal(
        {
          event: 'order:updated',
          orderId: row.id,
          orderCode: row.order_code,
          status: rolledUpOrderStatus,
          shipment: updatedShipment,
        },
        trace,
      ),
    ];

    if (rolledUpOrderStatus === OrderStatus.DELIVERED) {
      if (
        (row.affiliate_code ||
          (row as OrderRow & { external_creator_handle?: string | null }).external_creator_handle) &&
        typeof this.upstream.notifyAffiliateOrderDeliveredNonFatal === 'function'
      ) {
        deliverSideEffects.push(
          this.upstream.notifyAffiliateOrderDeliveredNonFatal(
            {
              orderId: row.id,
              orderCode: row.order_code,
              deliveredAt: deliveredAtIso,
            },
            trace,
          ),
        );
      }
      if (typeof this.upstream.notifyOrderDeliveredNonFatal === 'function') {
        deliverSideEffects.push(
          this.upstream.notifyOrderDeliveredNonFatal(
            {
              eventId: `order.delivered:${row.id}`,
              orderId: row.id,
              orderCode: row.order_code,
              userId: row.user_id,
              customerEmail: row.customer_email,
              customerPhone: row.customer_phone,
              customerName: extractRecipientNameFromAddress(row.shipping_address_jsonb),
              deliveredAt: deliveredAtIso,
            },
            trace,
          ),
        );
      }
      if (row.user_id) {
        deliverSideEffects.push(
          this.grantOrderTryOnBonusIdempotently(
            {
              orderId: row.id,
              orderCode: row.order_code,
              userId: row.user_id,
              orderChannel: row.order_channel,
              reason: `ORDER_DELIVERED:${row.order_code}`,
            },
            trace,
          ),
        );
      }
    }

    await Promise.allSettled(deliverSideEffects);

    return this.loadAndHydrateOrderById(row.id);
  }

  async refundLatePayment(
    orderCode: string,
    trace: string | TraceContext,
  ): Promise<
    ExtendedOrderDTO & {
      order: ExtendedOrderDTO;
      refund: RefundResponseDTO | null;
      idempotentReplay: boolean;
    }
  > {
    const correlationId = typeof trace === 'string' ? trace : trace.correlationId;
    const row = await this.loadOrderRowByCodeOrId(orderCode);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn hàng "${orderCode}".`,
      );
    }

    if (row.late_payment_refunded && row.status === OrderStatus.CANCELLED) {
      const existingOrder = await this.loadAndHydrateOrderById(row.id);
      return {
        ...existingOrder,
        order: existingOrder,
        refund: null,
        idempotentReplay: true,
      };
    }

    if (row.status !== OrderStatus.LATE_PAYMENT_NEEDS_REFUND) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `Chỉ được hoàn tiền thanh toán muộn cho đơn hàng trạng thái LATE_PAYMENT_NEEDS_REFUND (hiện tại: ${row.status}).`,
      );
    }

    const refundAmountVnd = Math.max(1, Number(row.grand_total_vnd));
    const refund = await this.upstream.createRefund(
      {
        orderId: row.id,
        orderCode: row.order_code,
        amountVnd: refundAmountVnd,
        reason: 'LATE_PAYMENT_AUTO_REFUND',
        idempotencyKey: `late-refund:${row.id}`,
      },
      trace,
    );

    await this.db.transaction(async (tx) => {
      await tx.query(
        `UPDATE orders
         SET status = $2,
             late_payment_refunded = TRUE,
             cancelled_at = COALESCE(cancelled_at, NOW()),
             cancel_reason = 'LATE_PAYMENT_AUTO_REFUND',
             updated_at = NOW()
         WHERE id = $1`,
        [row.id, OrderStatus.CANCELLED],
      );
      await this.writeOutbox(tx, {
        eventName: 'order.late_payment_refunded',
        aggregateType: 'ORDER',
        aggregateId: row.id,
        correlationId,
        payload: {
          orderId: row.id,
          orderCode: row.order_code,
          refundId: refund.refundId,
          amountVnd: refund.amountVnd,
        },
      });
    });

    await Promise.allSettled([
      this.upstream.emitRealtimeOrderEventNonFatal(
        {
          event: 'order:updated',
          orderId: row.id,
          orderCode: row.order_code,
          status: OrderStatus.CANCELLED,
        },
        trace,
      ),
      ...(row.customer_email && typeof this.upstream.notifyOrderRefundNonFatal === 'function'
        ? [
            this.upstream.notifyOrderRefundNonFatal(
              {
                eventId: `order-refund:late:${row.id}`,
                orderCode: row.order_code,
                orderId: row.id,
                customerEmail: row.customer_email,
                customerPhone: row.customer_phone,
                customerName: extractRecipientNameFromAddress(row.shipping_address_jsonb),
                refundAmountVnd,
                reason: 'LATE_PAYMENT_AUTO_REFUND',
                sourceEvent: 'order.late_payment_refunded',
              },
              trace,
            ),
          ]
        : []),
    ]);

    const updatedOrder = await this.loadAndHydrateOrderById(row.id);
    return {
      ...updatedOrder,
      order: updatedOrder,
      refund,
      idempotentReplay: false,
    };
  }

  async checkDeliveredPurchase(
    userId: string | undefined,
    productId: string | undefined,
  ): Promise<{ eligible: boolean; orderCode?: string; orderId?: string }> {
    return checkDeliveredPurchaseEngine(this.db, userId, productId);
  }

  async createRmaRequest(
    orderCode: string,
    rawBody: unknown,
    actor: OrderActorContext,
  ): Promise<RmaRequestDTO> {
    return createRmaRequestEngine(this.buildEngineContext(), orderCode, rawBody, actor);
  }

  async listOrderRmas(
    orderCode: string,
    actor: OrderActorContext,
  ): Promise<RmaRequestDTO[]> {
    return listOrderRmasEngine(this.buildEngineContext(), orderCode, actor);
  }

  async listAdminRmas(filters: {
    status?: string;
    rmaType?: string;
    reasonCode?: string;
    orderCode?: string;
    productId?: string;
    from?: string;
    to?: string;
    limit?: number;
  }): Promise<RmaRequestDTO[]> {
    return listAdminRmasEngine(this.buildEngineContext(), filters);
  }

  async listAdminRmasPaginated(filters: {
    status?: string;
    rmaType?: string;
    reasonCode?: string;
    orderCode?: string;
    productId?: string;
    from?: string;
    to?: string;
    page?: number;
    limit?: number;
    offset?: number;
  }): Promise<{
    items: RmaRequestDTO[];
    total: number;
    page: number;
    limit: number;
    totalPages: number;
    pagination: { page: number; limit: number; total: number; totalPages: number };
  }> {
    return listAdminRmasPaginatedEngine(this.buildEngineContext(), filters);
  }

  async getAdminRmaById(rmaIdOrCode: string): Promise<RmaRequestDTO> {
    return getAdminRmaByIdEngine(this.buildEngineContext(), rmaIdOrCode);
  }

  async approveRma(
    rmaIdOrCode: string,
    rawBody: unknown,
    trace: string | TraceContext,
  ): Promise<RmaRequestDTO> {
    return approveRmaEngine(this.buildEngineContext(), rmaIdOrCode, rawBody, trace);
  }

  async rejectRma(
    rmaIdOrCode: string,
    rawBody: unknown,
    actor: OrderActorContext,
  ): Promise<RmaMutationResult> {
    return rejectRmaEngine(this.buildEngineContext(), rmaIdOrCode, rawBody, actor);
  }

  async completeRmaQc(
    rmaIdOrCode: string,
    rawBody: unknown,
    trace: string | TraceContext | OrderActorContext,
  ): Promise<RmaRequestDTO> {
    return completeRmaQcEngine(this.buildEngineContext(), rmaIdOrCode, rawBody, trace);
  }

  async getRmaStats(params: {
    productId?: string;
    periodDays?: number;
  }): Promise<RmaStatsSummaryDTO> {
    return getRmaStatsEngine(this.db, params);
  }

  // ==========================================================================
  // 7. Stage 5 Helpers: New-Customer Guard, Shipping Event Consumer & SQL P&L
  // ==========================================================================

  async countCustomerPaidOrCompletedOrders(userId: string | null | undefined): Promise<number> {
    if (!userId || !UUID_REGEX.test(userId.trim())) {
      return 0;
    }
    const res = await this.db.query<{ cnt: string | number }>(
      `SELECT COUNT(*)::int AS cnt
       FROM orders
       WHERE user_id = $1::uuid
         AND ${EXCLUDE_KOL_SEEDING_SQL}
         AND (
           paid_at IS NOT NULL
           OR status IN ('CONFIRMED', 'PACKING', 'SHIPPED', 'DELIVERED', 'COMPLETED')
         )
         AND status NOT IN ('CANCELLED', 'FAILED_OUT_OF_STOCK', 'LATE_PAYMENT_NEEDS_REFUND')`,
      [userId.trim()],
    );
    return Number(res.rows[0]?.cnt ?? 0);
  }

  async handleShippingStatusUpdatedEvent(
    rawEventId: string,
    rawPayload: unknown,
    trace: string | TraceContext,
  ): Promise<{ deduplicated: boolean; processed: boolean; orderId?: string; status?: string }> {
    const correlationId = typeof trace === 'string' ? trace : trace.correlationId;
    const traceparent = typeof trace === 'string' ? undefined : trace.traceparent;
    const payload = parseWithZod(ShippingStatusUpdatedPayloadSchema, rawPayload);
    const eventId = rawEventId?.trim() || `shipping.status_updated:${payload.orderId}:${payload.mappedStatus}`;

    const orderRow = await this.loadOrderRowByCodeOrId(payload.orderId || payload.orderCode || '');
    if (!orderRow) {
      return { deduplicated: false, processed: false };
    }

    const mappedOrderStatus: OrderStatus | null =
      payload.mappedStatus === 'DELIVERED'
        ? OrderStatus.DELIVERED
        : payload.mappedStatus === 'IN_TRANSIT' || payload.mappedStatus === 'PICKED'
          ? OrderStatus.SHIPPED
          : null;

    let finalStatus = orderRow.status;
    let processed = false;
    await this.db.transaction(async (tx) => {
      const claimed = await tryClaimProcessedEvent(tx, ORDER_CONSUMER_GROUP, eventId);
      if (!claimed) {
        return;
      }
      processed = true;

      if (payload.shipmentId && UUID_REGEX.test(payload.shipmentId)) {
        await tx.query(
          `UPDATE shipments
           SET status = $2, updated_at = NOW()
           WHERE id = $3::uuid AND order_id = $1 AND cancelled_at IS NULL`,
          [orderRow.id, payload.mappedStatus, payload.shipmentId],
        );
      } else {
        await tx.query(
          `UPDATE shipments
           SET status = $2, updated_at = NOW()
           WHERE order_id = $1 AND cancelled_at IS NULL`,
          [orderRow.id, payload.mappedStatus],
        );
      }

      let effectiveOrderStatus = mappedOrderStatus;
      if (effectiveOrderStatus === OrderStatus.DELIVERED) {
        const activeShipsRes = await tx.query<{ status: string }>(
          'SELECT status FROM shipments WHERE order_id = $1 AND cancelled_at IS NULL',
          [orderRow.id],
        );
        if (
          activeShipsRes.rows.length > 1 &&
          !activeShipsRes.rows.every((s) => s.status === ShipmentStatus.DELIVERED)
        ) {
          effectiveOrderStatus = OrderStatus.SHIPPED;
        }
      }

      const isDelivered = effectiveOrderStatus === OrderStatus.DELIVERED;
      const isCodDelivered = isDelivered && orderRow.payment_method === PaymentMethod.COD;
      const canTransitionForward = isForwardOrderShippingTransition(
        orderRow.status,
        effectiveOrderStatus,
      );

      if (canTransitionForward && effectiveOrderStatus) {
        await tx.query(
          isCodDelivered
            ? `UPDATE orders
               SET status = $2,
                   paid_at = COALESCE(paid_at, $3::timestamptz),
                   delivered_at = COALESCE(delivered_at, $3::timestamptz),
                   updated_at = NOW()
               WHERE id = $1`
            : `UPDATE orders
               SET status = $2,
                   delivered_at = CASE WHEN $4::boolean THEN COALESCE(delivered_at, $3::timestamptz) ELSE delivered_at END,
                   updated_at = NOW()
               WHERE id = $1`,
          isCodDelivered
            ? [orderRow.id, effectiveOrderStatus, payload.occurredAt]
            : [orderRow.id, effectiveOrderStatus, payload.occurredAt, isDelivered],
        );
        finalStatus = effectiveOrderStatus;
      }

      if (canTransitionForward && isCodDelivered) {
        await this.writeOutbox(tx, {
          eventId: `order.cod_collected:${orderRow.id}`,
          eventName: EVENT_NAMES.ORDER_COD_COLLECTED,
          aggregateType: 'ORDER',
          aggregateId: orderRow.id,
          correlationId,
          traceparent,
          payload: {
            orderId: orderRow.id,
            orderCode: orderRow.order_code,
            shipmentId: payload.shipmentId,
            carrier: payload.provider,
            amountVnd: payload.codCollectedVnd ?? Number(orderRow.grand_total_vnd),
            collectedAt: payload.occurredAt,
          },
        });
      }
    });

    if (!processed) {
      return { deduplicated: true, processed: false, orderId: orderRow.id, status: orderRow.status };
    }

    if (finalStatus === OrderStatus.DELIVERED && orderRow.user_id) {
      await this.grantOrderTryOnBonusIdempotently(
        {
          orderId: orderRow.id,
          orderCode: orderRow.order_code,
          userId: orderRow.user_id,
          orderChannel: orderRow.order_channel,
          reason: `ORDER_DELIVERED:${orderRow.order_code}`,
        },
        trace,
      );
    }

    return { deduplicated: false, processed: true, orderId: orderRow.id, status: finalStatus };
  }

  async getPnlSourceReport(rawQuery: Record<string, unknown>): Promise<PnlWaterfallResponse> {
    return getPnlSourceReportEngine(this.db, rawQuery);
  }

  // ==========================================================================
  // 8. Stage 6: Admin Assisted OMS/POS, Pre-Pack Edit, Partial Cancel,
  //    Multi-Warehouse Split Shipments, Picking List, AWB PDF/QR,
  //    Replacement Orders (ORD-EX-...), COD Settlement & Public Order Lookup
  // ==========================================================================

  async createAdminOrder(
    rawBody: unknown,
    idempotencyKey: string | undefined,
    actor: OrderActorContext,
  ): Promise<CheckoutOrderResult> {
    if (
      rawBody &&
      typeof rawBody === 'object' &&
      !Array.isArray(rawBody) &&
      String((rawBody as Record<string, unknown>).orderChannel ?? '')
        .trim()
        .toUpperCase() === KOL_SEEDING_CHANNEL
    ) {
      return this.createKolSeedingOrder(rawBody, idempotencyKey, actor);
    }
    const rawAdminRec =
      rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : {};
    const adminExternalCreatorHandle =
      typeof rawAdminRec.externalCreatorHandle === 'string' &&
      rawAdminRec.externalCreatorHandle.trim().length > 0
        ? rawAdminRec.externalCreatorHandle.trim().slice(0, 120)
        : null;
    const adminExternalOrderSn =
      typeof rawAdminRec.externalOrderSn === 'string' &&
      rawAdminRec.externalOrderSn.trim().length >= 3
        ? rawAdminRec.externalOrderSn.trim().replace(/^#+/, '').toUpperCase().slice(0, 64)
        : null;
    const adminExternalBuyerHash =
      typeof rawAdminRec.externalBuyerHash === 'string' &&
      rawAdminRec.externalBuyerHash.trim().length >= 8
        ? rawAdminRec.externalBuyerHash.trim().slice(0, 64)
        : null;
    const adminPlatformFeeVnd = Number.isFinite(Number(rawAdminRec.platformFeeVnd))
      ? Math.max(0, Math.round(Number(rawAdminRec.platformFeeVnd)))
      : 0;
    const input = parseWithZod(AdminCreateOrderRequestBodySchema, rawBody);
    const adminVatRequestState = this.validateOrderBuyerVatInfo(
      input.vatInvoiceRequested,
      input.buyerVatInfo,
      {
        fullName: input.customerName ?? input.shippingAddress?.recipientName ?? null,
        address: input.shippingAddress
          ? [
              input.shippingAddress.streetLine,
              input.shippingAddress.wardName,
              input.shippingAddress.districtName,
              input.shippingAddress.provinceName,
            ]
              .filter(Boolean)
              .join(', ')
          : null,
        email: input.customerEmail ?? null,
      },
    );
    const cleanIdempotencyKey =
      (idempotencyKey?.trim() || `admin-ord:${crypto.randomUUID()}`).slice(0, 128);

    const existingByKey = await this.findOrderByIdempotencyKey(cleanIdempotencyKey);
    if (existingByKey) {
      const [hydrated] = await this.hydrateOrders([existingByKey]);
      return {
        ...hydrated,
        order: hydrated,
        paymentIntent: hydrated.paymentIntent ?? null,
        idempotentReplay: true,
      };
    }

    const staffId =
      (input.createdByStaffId && UUID_REGEX.test(input.createdByStaffId)
        ? input.createdByStaffId
        : null) ??
      (actor.userId && UUID_REGEX.test(actor.userId) ? actor.userId : null);
    const staffActorLabel = actor.actorEmail ?? actor.userId ?? 'admin-pos';

    const targetCustomerId =
      (input.customerId && UUID_REGEX.test(input.customerId) ? input.customerId : null) ??
      (input.userId && UUID_REGEX.test(input.userId) ? input.userId : null);
    const checkoutProfile = targetCustomerId
      ? await this.upstream.fetchCustomerCheckoutProfile(targetCustomerId, actor)
      : null;

    // Resolve SKU snapshots authoritatively from catalog-lookbook (NEVER trust client prices)
    const mergedMap = new Map<
      string,
      {
        skuId: string;
        qty: number;
        warehouseCode: string | null;
        bundleGroupId: string | null;
      }
    >();
    for (const item of input.items) {
      const key = `${item.skuId.trim()}::${item.warehouseCode?.trim().toUpperCase() ?? ''}`;
      const prev = mergedMap.get(key);
      if (prev) {
        prev.qty += item.qty;
      } else {
        mergedMap.set(key, {
          skuId: item.skuId.trim(),
          qty: item.qty,
          warehouseCode: item.warehouseCode?.trim().toUpperCase() ?? null,
          bundleGroupId: item.bundleGroupId ?? null,
        });
      }
    }
    const mergedItems = Array.from(mergedMap.values());
    const skuIds = Array.from(new Set(mergedItems.map((i) => i.skuId)));
    const snapshotMap = await this.upstream.fetchSkusSnapshot({ skuIds }, actor);

    const resolvedLines: Array<{
      skuId: string;
      qty: number;
      warehouseCode: string | null;
      bundleGroupId: string | null;
      slot: string;
      snap: CatalogSkuSnapshot;
    }> = [];

    for (const line of mergedItems) {
      const snap = snapshotMap.get(line.skuId);
      if (!snap) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          `SKU "${line.skuId}" không tồn tại trong hệ thống danh mục.`,
          { skuId: line.skuId },
        );
      }
      resolvedLines.push({
        skuId: snap.skuId,
        qty: line.qty,
        warehouseCode:
          line.warehouseCode ?? input.preferredWarehouseCode?.trim().toUpperCase() ?? null,
        bundleGroupId: line.bundleGroupId,
        slot: inferSlotFromSlugOrName(snap.productSlug, snap.productName),
        snap,
      });
    }

    const subtotalVnd = resolvedLines.reduce(
      (sum, line) => sum + line.snap.effectivePriceVnd * line.qty,
      0,
    );
    assertYaMeOnlineMinOrder(
      input.orderChannel ?? OrderChannel.SHOWROOM_POS,
      subtotalVnd,
      Boolean((input as { sourceRmaId?: string | null }).sourceRmaId),
    );
    const distinctSlots = new Set(resolvedLines.map((l) => l.slot).filter(Boolean)).size;
    const isPosChannel = input.orderChannel === OrderChannel.SHOWROOM_POS;
    const shippingMethod = input.shippingMethod;
    const baseShippingFeeVnd =
      isPosChannel && shippingMethod === ShippingMethod.PICKUP
        ? 0
        : baseShippingFeeForMethod(shippingMethod);

    const rawAdminPrimaryVoucher = input.voucherCode ?? input.promoCode ?? null;
    const normalizedVoucherCode =
      rawAdminPrimaryVoucher && rawAdminPrimaryVoucher.trim().length > 0
        ? rawAdminPrimaryVoucher.trim().toUpperCase()
        : null;
    const normalizedShippingPromoCode =
      input.shippingPromoCode && input.shippingPromoCode.trim().length > 0
        ? input.shippingPromoCode.trim().toUpperCase()
        : null;
    const adminAttribution = this.extractAttributionFields(input);
    const effectiveLoyaltyTier = checkoutProfile?.loyaltyTier ?? actor.loyaltyTier ?? 'MEMBER';
    const adminVipDiscountPct = checkoutProfile?.vipDiscountPct ?? 0;

    const promoItems = resolvedLines.map((line) => ({
      skuId: line.skuId,
      skuCode: line.snap.skuCode,
      productId: line.snap.productId,
      sizeCode: line.snap.sizeCode,
      basePriceVnd: line.snap.basePriceVnd,
      unitPriceVnd: line.snap.effectivePriceVnd,
      isDeepPromoItem: isYaMeDeepMarkdown(line.snap.basePriceVnd, line.snap.effectivePriceVnd, false),
      qty: line.qty,
      slot: line.slot,
      bundleGroupId: line.bundleGroupId,
    }));

    let comboDiscountVnd = 0;
    let voucherDiscountVnd = 0;
    let shippingDiscountVnd = 0;
    let promoId: string | null = null;
    let shippingFeeVnd =
      shippingMethod === ShippingMethod.PICKUP || subtotalVnd >= FREE_SHIP_THRESHOLD_VND
        ? 0
        : baseShippingFeeVnd;

    const promoEval = await this.upstream.evaluatePromotions(
      {
        items: promoItems,
        voucherCode: normalizedVoucherCode,
        shippingPromoCode: normalizedShippingPromoCode,
        shippingMethod,
        shippingFeeVnd: baseShippingFeeVnd,
        subtotalVnd,
        userId: targetCustomerId,
        loyaltyTier: effectiveLoyaltyTier,
        ...(adminVipDiscountPct >= 5 ? { vipDiscountPct: adminVipDiscountPct } : {}),
        comboDistinctSlots: distinctSlots,
      },
      actor,
    );

    if (promoEval.marginGuardPassed === false) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.PROMOTION_INVALID,
        promoEval.marginGuard?.message ||
          'Khuyến mãi tạm dừng do chạm ngưỡng bảo vệ biên lợi nhuận.',
        {
          marginGuardPassed: false,
          code: 'MARGIN_GUARD_BLOCKED',
        },
      );
    }

    if ((normalizedVoucherCode || normalizedShippingPromoCode) && !promoEval.valid) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.PROMOTION_INVALID,
        promoEval.reason ||
          `Mã khuyến mãi "${normalizedVoucherCode ?? normalizedShippingPromoCode}" không hợp lệ.`,
      );
    }

    // Tier-1 KOL Dual Attribution on Admin/POS order too
    let resolvedAdminAffiliateCode = adminAttribution.affiliateCode;
    let resolvedAdminCampaignId: string | null =
      input.campaignId ??
      (promoEval.campaignId && UUID_REGEX.test(promoEval.campaignId) ? promoEval.campaignId : null);
    let adminAffiliateSource: 'REF_LINK' | 'VOUCHER' = 'REF_LINK';
    if (!resolvedAdminAffiliateCode && normalizedVoucherCode) {
      let candidateCode = promoEval.affiliateCode?.trim().toUpperCase() || null;
      let candidateUserId = promoEval.linkedAffiliateUserId ?? null;
      let candidateCampaignId = promoEval.campaignId ?? null;
      if (
        !candidateCode &&
        typeof this.upstream.resolveAffiliateByVoucherCodeNonFatal === 'function'
      ) {
        const resolved = await this.upstream.resolveAffiliateByVoucherCodeNonFatal(
          normalizedVoucherCode,
          actor,
        );
        if (resolved) {
          candidateCode = resolved.affiliateCode;
          candidateUserId = resolved.userId;
          candidateCampaignId = resolved.campaignId ?? candidateCampaignId;
        }
      }
      if (candidateCode) {
        const isSelfReferral = Boolean(
          targetCustomerId &&
            candidateUserId &&
            targetCustomerId.toLowerCase() === candidateUserId.toLowerCase(),
        );
        if (!isSelfReferral) {
          resolvedAdminAffiliateCode = candidateCode;
          adminAffiliateSource = 'VOUCHER';
          if (
            !resolvedAdminCampaignId &&
            candidateCampaignId &&
            UUID_REGEX.test(candidateCampaignId)
          ) {
            resolvedAdminCampaignId = candidateCampaignId;
          }
        }
      }
    }

    const effectiveAdminVoucherCode =
      normalizedVoucherCode ??
      (promoEval.autoAppliedCode ? promoEval.autoAppliedCode.trim().toUpperCase() : null);
    const effectiveAdminShippingPromoCode =
      normalizedShippingPromoCode ??
      (promoEval.shippingVoucherCode &&
      promoEval.shippingVoucherCode.trim().toUpperCase() !== effectiveAdminVoucherCode
        ? promoEval.shippingVoucherCode.trim().toUpperCase()
        : null);

    promoId = promoEval.promotionId;
    comboDiscountVnd = promoEval.comboDiscountVnd ?? 0;
    voucherDiscountVnd = effectiveAdminVoucherCode
      ? (promoEval.voucherDiscountVnd ?? promoEval.discountVnd ?? 0)
      : 0;
    const adminComboPct = distinctSlots >= 3 ? 10 : distinctSlots === 2 ? 5 : 0;
    const adminVipDiscountVnd =
      promoEval.vipDiscountVnd !== undefined && promoEval.vipDiscountVnd !== null
        ? promoEval.vipDiscountVnd
        : computeYaMeVipOrderDiscount(
            resolvedLines.map((l) => ({
              basePriceVnd: l.snap.basePriceVnd,
              effectivePriceVnd: l.snap.effectivePriceVnd,
              qty: l.qty,
              isFlashSale: false,
            })),
            adminVipDiscountPct,
            adminComboPct,
          );
    if (comboDiscountVnd + adminVipDiscountVnd + voucherDiscountVnd > subtotalVnd) {
      voucherDiscountVnd = Math.max(0, subtotalVnd - comboDiscountVnd - adminVipDiscountVnd);
    }

    if (promoEval.shippingFeeVnd !== null) {
      shippingFeeVnd = Math.max(0, promoEval.shippingFeeVnd);
      shippingDiscountVnd = Math.min(
        baseShippingFeeVnd,
        Math.max(
          0,
          promoEval.shippingDiscountVnd ??
            (normalizedShippingPromoCode ? Math.max(0, baseShippingFeeVnd - shippingFeeVnd) : 0),
        ),
      );
    } else if (promoEval.shippingDiscountVnd && promoEval.shippingDiscountVnd > 0) {
      shippingDiscountVnd = Math.min(baseShippingFeeVnd, promoEval.shippingDiscountVnd);
      shippingFeeVnd = Math.max(0, baseShippingFeeVnd - shippingDiscountVnd);
    }

    // Validate Admin Order Loyalty Redemption (1 điểm = 1.000₫, strict <= 20% merchandise value)
    const requestedLoyaltyPoints = Math.max(0, Math.trunc(Number(input.loyaltyPointsUsed ?? 0)));
    const orderEligibleForLoyaltyVnd = Math.max(
      0,
      subtotalVnd - comboDiscountVnd - adminVipDiscountVnd - voucherDiscountVnd,
    );
    const loyaltyDiscountVnd = this.validateLoyaltyRedemptionCap({
      requestedPoints: requestedLoyaltyPoints,
      orderEligibleVnd: orderEligibleForLoyaltyVnd,
      hasCustomer: Boolean(targetCustomerId),
      missingCustomerMessage: 'Cần chọn khách hàng (customerId) để đổi điểm thưởng Loyalty.',
    });

    const totalMerchDiscountVnd = Math.min(
      subtotalVnd,
      comboDiscountVnd + adminVipDiscountVnd + voucherDiscountVnd + loyaltyDiscountVnd,
    );
    const packagingOption = await this.upstream.resolvePackagingOption(
      input.packagingOptionId,
      actor,
    );
    const packagingFeeVnd = packagingOption ? packagingOption.priceVnd : 0;
    const computedAllocations = computeProportionalAllocations(
      resolvedLines.map((line) => ({
        skuId: line.skuId,
        unitPriceVnd: line.snap.effectivePriceVnd,
        qty: line.qty,
      })),
      totalMerchDiscountVnd,
    );
    const grandTotalVnd =
      Math.max(0, subtotalVnd - totalMerchDiscountVnd) + packagingFeeVnd + shippingFeeVnd;

    const customerPhone =
      input.customerPhone?.trim() || input.shippingAddress?.phone?.trim() || '0900000000';
    const customerName =
      input.customerName?.trim() ||
      input.shippingAddress?.recipientName?.trim() ||
      checkoutProfile?.fullName ||
      'Khách lẻ Showroom Atelier';
    const customerEmail =
      input.customerEmail?.trim() || checkoutProfile?.email || null;

    const shippingAddress: ShippingAddressSnapshot = input.shippingAddress ?? {
      recipientName: customerName,
      phone: customerPhone,
      provinceCode: '01',
      provinceName: 'Thành phố Hà Nội',
      districtCode: '001',
      districtName: 'Quận Ba Đình',
      wardCode: '00013',
      wardName: 'Phường Quán Thánh',
      streetLine: isPosChannel
        ? 'Nhận trực tiếp tại Showroom TryVibe Fashion Store'
        : '18 Phan Đình Phùng',
    };

    const orderId = crypto.randomUUID();
    const orderCode = generateOrderCode(isPosChannel ? 'POS' : 'TX');
    const initialExpiresAt = new Date(Date.now() + this.config.reservationTtlSeconds * 1000);
    const vatRequestDeadlineAt = this.computeVatRequestDeadline();
    const finalAdminBuyerVatInfo = adminVatRequestState.buyerVatInfo
      ? {
          ...adminVatRequestState.buyerVatInfo,
          invoiceEmail:
            adminVatRequestState.buyerVatInfo.invoiceEmail ??
            customerEmail ??
            undefined,
          taxAddress:
            adminVatRequestState.buyerVatInfo.taxAddress ??
            [
              shippingAddress.streetLine,
              shippingAddress.wardName,
              shippingAddress.districtName,
              shippingAddress.provinceName,
            ]
              .filter(Boolean)
              .join(', '),
        }
      : null;
    const insertedItemIds: string[] = [];
    const adminFrozenItemRows = this.buildFrozenOrderItemRows(
      resolvedLines,
      computedAllocations,
      undefined,
      insertedItemIds,
    );

    await this.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO orders (
           id, order_code, idempotency_key, user_id, guest_session_id,
           customer_email, customer_phone, status,
           order_channel, created_by_staff_id, edit_version, internal_note,
           subtotal_vnd, combo_discount_vnd, voucher_discount_vnd, voucher_code,
           shipping_voucher_code, loyalty_points_used, loyalty_discount_vnd, shipping_discount_vnd,
           packaging_fee_vnd, shipping_fee_vnd, platform_fee_vnd, deposit_required_vnd, grand_total_vnd,
           payment_method, shipping_method, delivery_date, delivery_slot,
           shipping_address_jsonb, packaging_option_jsonb, gift_note,
           reservation_id, reservation_expires_at, late_payment_refunded,
           vat_invoice_requested, buyer_vat_info_jsonb, vat_request_deadline_at,
           utm_source, utm_medium, utm_campaign, utm_content,
           affiliate_code, referral_code, landing_path, campaign_id,
           vip_discount_pct, vip_discount_vnd,
           external_order_sn, external_buyer_hash, external_creator_handle,
           created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, NULL,
           $5, $6, $7,
           $8, $9, 1, $10,
           $11, $12, $13, $14,
           $15, $16, $17, $18,
           $19, $20, $43, 0, $21,
           $22, $23, $24, $25,
           $26::jsonb, $27::jsonb, $28,
           NULL, $29::timestamptz, FALSE,
           $30::boolean, $31::jsonb, $32::timestamptz,
           $33, $34, $35, $36,
           $37, $38, $39, $40::uuid,
           $41, $42,
           $44, $45, $46,
           NOW(), NOW()
         )`,
        [
          orderId,
          orderCode,
          cleanIdempotencyKey,
          targetCustomerId,
          customerEmail,
          customerPhone,
          OrderStatus.PENDING_RESERVATION,
          input.orderChannel,
          staffId,
          input.staffNote ?? null,
          subtotalVnd,
          comboDiscountVnd,
          voucherDiscountVnd,
          effectiveAdminVoucherCode,
          effectiveAdminShippingPromoCode,
          requestedLoyaltyPoints,
          loyaltyDiscountVnd,
          shippingDiscountVnd,
          packagingFeeVnd,
          shippingFeeVnd,
          grandTotalVnd,
          input.paymentMethod,
          shippingMethod,
          input.deliveryDate ?? null,
          input.deliverySlot ?? null,
          JSON.stringify(shippingAddress),
          packagingOption ? JSON.stringify(packagingOption) : null,
          input.giftNote?.trim() || null,
          initialExpiresAt.toISOString(),
          adminVatRequestState.vatInvoiceRequested,
          finalAdminBuyerVatInfo ? JSON.stringify(finalAdminBuyerVatInfo) : null,
          vatRequestDeadlineAt.toISOString(),
          adminAttribution.utmSource,
          adminAttribution.utmMedium,
          adminAttribution.utmCampaign,
          adminAttribution.utmContent,
          resolvedAdminAffiliateCode,
          adminAttribution.referralCode,
          adminAttribution.landingPath,
          resolvedAdminCampaignId,
          adminVipDiscountPct,
          adminVipDiscountVnd,
          adminPlatformFeeVnd,
          adminExternalOrderSn,
          adminExternalBuyerHash,
          adminExternalCreatorHandle,
        ],
      );

      await batchInsertOrderItems(tx, orderId, adminFrozenItemRows);
    });

    // Reserve stock via inventory (:4004)
    const defaultPrefWh =
      input.preferredWarehouseCode?.trim().toUpperCase() ??
      resolvedLines.find((l) => l.warehouseCode)?.warehouseCode ??
      (isHcmProvince(shippingAddress.provinceName || '') ? 'HCM_SHOWROOM' : 'HN_ATELIER');

    let reservation;
    try {
      reservation = await this.upstream.reserveStock(
        {
          referenceId: orderId,
          reservationType: 'CHECKOUT',
          items: resolvedLines.map((l) => ({ skuId: l.skuId, qty: l.qty })),
          preferredWarehouseCode: defaultPrefWh,
          ttlSeconds: this.config.reservationTtlSeconds,
          idempotencyKey: `order-res:${orderId}`,
        },
        actor,
      );
    } catch (error: unknown) {
      const nextFailStatus =
        error instanceof ApiDomainException && error.getStatus() === HttpStatus.CONFLICT
          ? OrderStatus.FAILED_OUT_OF_STOCK
          : OrderStatus.CANCELLED;
      await this.db.query(
        `UPDATE orders
         SET status = $2, cancelled_at = NOW(), cancel_reason = 'RESERVATION_FAILED', updated_at = NOW()
         WHERE id = $1`,
        [orderId, nextFailStatus],
      );
      throw error;
    }

    const reservedExpiresAt = reservation.expiresAt || initialExpiresAt.toISOString();
    await this.assignReservedWarehousesByItemIds(
      resolvedLines,
      reservation.items,
      defaultPrefWh,
      insertedItemIds,
    );

    // Lock voucher(s) if supplied or auto-applied
    let adminVoucherLocked = false;
    if (effectiveAdminVoucherCode || effectiveAdminShippingPromoCode) {
      const primaryAdminLockCode = effectiveAdminVoucherCode ?? effectiveAdminShippingPromoCode;
      const stackedAdminShippingCode = effectiveAdminVoucherCode
        ? effectiveAdminShippingPromoCode
        : null;
      const primaryAdminDiscountVnd = effectiveAdminVoucherCode
        ? voucherDiscountVnd > 0
          ? voucherDiscountVnd
          : shippingDiscountVnd
        : shippingDiscountVnd;
      try {
        await this.upstream.lockPromotion(
          {
            promotionId: promoId,
            voucherCode: primaryAdminLockCode,
            shippingPromoCode: stackedAdminShippingCode,
            shippingDiscountVnd: stackedAdminShippingCode ? shippingDiscountVnd : 0,
            orderId,
            userId: targetCustomerId,
            discountVnd: primaryAdminDiscountVnd,
            loyaltyTier: effectiveLoyaltyTier,
            items: promoItems,
            subtotalVnd,
          },
          actor,
        );
        adminVoucherLocked = true;
      } catch (error: unknown) {
        await this.upstream.releaseReservationNonFatal(
          orderId,
          'CANCEL_RELEASE',
          reservation.reservationId,
          actor,
        );
        await this.db.query(
          `UPDATE orders SET status = $2, cancelled_at = NOW(), cancel_reason = 'PROMOTION_LOCK_FAILED', updated_at = NOW() WHERE id = $1`,
          [orderId, OrderStatus.CANCELLED],
        );
        throw error;
      }
    }

    // Burn Loyalty Points if supplied
    let adminLoyaltyBurned = false;
    if (requestedLoyaltyPoints > 0 && targetCustomerId) {
      try {
        await this.upstream.redeemLoyaltyPoints(
          {
            userId: targetCustomerId,
            points: requestedLoyaltyPoints,
            orderEligibleVnd: orderEligibleForLoyaltyVnd,
            orderId,
            orderCode,
            idempotencyKey: `redeem:order:${orderId}`,
          },
          actor,
        );
        adminLoyaltyBurned = true;
      } catch (error: unknown) {
        await this.upstream.releaseReservationNonFatal(
          orderId,
          'CANCEL_RELEASE',
          reservation.reservationId,
          actor,
        );
        if (adminVoucherLocked) {
          if (effectiveAdminVoucherCode) {
            await this.upstream.releasePromotionNonFatal(
              { voucherCode: effectiveAdminVoucherCode, orderId, reason: 'LOYALTY_REDEEM_FAILED' },
              actor,
            );
          }
          if (
            effectiveAdminShippingPromoCode &&
            effectiveAdminShippingPromoCode !== effectiveAdminVoucherCode
          ) {
            await this.upstream.releasePromotionNonFatal(
              { voucherCode: effectiveAdminShippingPromoCode, orderId, reason: 'LOYALTY_REDEEM_FAILED' },
              actor,
            );
          }
        }
        await this.db.query(
          `UPDATE orders SET status = $2, cancelled_at = NOW(), cancel_reason = 'LOYALTY_REDEEM_FAILED', updated_at = NOW() WHERE id = $1`,
          [orderId, OrderStatus.CANCELLED],
        );
        throw error;
      }
    }

    // Create Payment Intent via payment-promo (:4007) — CASH / POS_CARD books SUCCEEDED immediately!
    let paymentIntent: PaymentIntentResponseDTO;
    try {
      paymentIntent = await this.upstream.createPaymentIntent(
        {
          orderId,
          orderCode,
          provider: input.paymentMethod,
          amountVnd: grandTotalVnd,
          expiresAt: reservedExpiresAt,
          customerEmail,
          userId: targetCustomerId,
          idempotencyKey: `pay-intent:${orderId}`,
        },
        actor,
      );
    } catch (error: unknown) {
      await this.upstream.releaseReservationNonFatal(
        orderId,
        'CANCEL_RELEASE',
        reservation.reservationId,
        actor,
      );
      if (adminVoucherLocked) {
        if (effectiveAdminVoucherCode) {
          await this.upstream.releasePromotionNonFatal(
            { voucherCode: effectiveAdminVoucherCode, orderId, reason: 'PAYMENT_INTENT_FAILED' },
            actor,
          );
        }
        if (
          effectiveAdminShippingPromoCode &&
          effectiveAdminShippingPromoCode !== effectiveAdminVoucherCode
        ) {
          await this.upstream.releasePromotionNonFatal(
            { voucherCode: effectiveAdminShippingPromoCode, orderId, reason: 'PAYMENT_INTENT_FAILED' },
            actor,
          );
        }
      }
      if (
        adminLoyaltyBurned &&
        targetCustomerId &&
        typeof this.upstream.clawbackLoyaltyRmaNonFatal === 'function'
      ) {
        await this.upstream.clawbackLoyaltyRmaNonFatal(
          {
            userId: targetCustomerId,
            orderId,
            orderCode,
            points: requestedLoyaltyPoints,
            returnRedeemedPoints: true,
            idempotencyKey: `clawback:rollback:${orderId}`,
          },
          actor,
        );
      }
      await this.db.query(
        `UPDATE orders SET status = $2, cancelled_at = NOW(), cancel_reason = 'PAYMENT_INTENT_FAILED', updated_at = NOW() WHERE id = $1`,
        [orderId, OrderStatus.CANCELLED],
      );
      throw error;
    }

    const isInstantPosPayment =
      input.paymentMethod === PaymentMethod.CASH ||
      input.paymentMethod === PaymentMethod.POS_CARD ||
      Boolean(input.markPaidImmediately);
    const isCodPayment = input.paymentMethod === PaymentMethod.COD;

    if (isInstantPosPayment || isCodPayment) {
      await this.upstream.commitReservation(orderId, reservation.reservationId, actor);

      const createdShipments = await this.db.transaction(async (tx) => {
        const orderUpd = await tx.query<OrderRow>(
          `UPDATE orders
           SET status = $2,
               reservation_id = $3,
               reservation_expires_at = $4::timestamptz,
               payment_intent_jsonb = $5::jsonb,
               paid_at = CASE WHEN $6::boolean THEN COALESCE(paid_at, NOW()) ELSE paid_at END,
               updated_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [
            orderId,
            OrderStatus.CONFIRMED,
            reservation.reservationId,
            reservedExpiresAt,
            JSON.stringify(paymentIntent),
            isInstantPosPayment,
          ],
        );

        const ships = await this.ensureShipmentsForOrder(tx, orderUpd.rows[0]!, defaultPrefWh);
        await this.writeOutbox(tx, {
          eventName: EVENT_NAMES.ORDER_CREATED,
          aggregateType: 'ORDER',
          aggregateId: orderId,
          correlationId: actor.correlationId,
          traceparent: actor.traceparent,
          payload: {
            orderId,
            orderCode,
            orderChannel: input.orderChannel,
            paymentMethod: input.paymentMethod,
            grandTotalVnd,
            status: OrderStatus.CONFIRMED,
            createdByStaffId: staffId,
          },
        });
        return ships;
      });

      // Immediate POS counter handover -> outboundShip (freeze WAC/COGS!) -> DELIVERED/COMPLETED!
      if (isInstantPosPayment && input.immediateCounterHandover) {
        const primaryShip = createdShipments[0];
        const { updates: posCogsUpdates } = await this.executeImmediateOutboundCogs({
          orderId,
          orderCode,
          shipmentId: primaryShip?.id,
          warehouseCode: primaryShip?.warehouseCode ?? defaultPrefWh,
          idempotencyKey: `outbound-ship:${orderId}:${primaryShip?.id ?? 'pos'}`,
          actorId: staffActorLabel,
          actor,
        });

        await this.db.transaction(async (tx) => {
          await batchFreezeOrderItemCogs(tx, posCogsUpdates);

          await tx.query(
            `UPDATE shipments SET status = $2, updated_at = NOW() WHERE order_id = $1 AND cancelled_at IS NULL`,
            [orderId, ShipmentStatus.DELIVERED],
          );
          await tx.query(
            `UPDATE orders
             SET status = $2,
                 paid_at = COALESCE(paid_at, NOW()),
                 delivered_at = COALESCE(delivered_at, NOW()),
                 completed_at = COALESCE(completed_at, NOW()),
                 completed_by = $3,
                 updated_at = NOW()
             WHERE id = $1`,
            [orderId, OrderStatus.COMPLETED, staffActorLabel],
          );
          await this.writeOutbox(tx, {
            eventId: `order.completed:${orderId}`,
            eventName: 'order.completed',
            aggregateType: 'ORDER',
            aggregateId: orderId,
            correlationId: actor.correlationId,
            traceparent: actor.traceparent,
            payload: {
              orderId,
              orderCode,
              completedBy: staffActorLabel,
              channel: input.orderChannel,
              immediateCounterHandover: true,
              completedAt: new Date().toISOString(),
            },
          });
        });
      }
    } else {
      // Telesale / Zalo OA online payment link -> waits in AWAITING_PAYMENT
      await this.db.transaction(async (tx) => {
        await tx.query(
          `UPDATE orders
           SET status = $2,
               reservation_id = $3,
               reservation_expires_at = $4::timestamptz,
               payment_intent_jsonb = $5::jsonb,
               updated_at = NOW()
           WHERE id = $1`,
          [
            orderId,
            OrderStatus.AWAITING_PAYMENT,
            reservation.reservationId,
            reservedExpiresAt,
            JSON.stringify(paymentIntent),
          ],
        );
        await this.writeOutbox(tx, {
          eventName: EVENT_NAMES.ORDER_CREATED,
          aggregateType: 'ORDER',
          aggregateId: orderId,
          correlationId: actor.correlationId,
          traceparent: actor.traceparent,
          payload: {
            orderId,
            orderCode,
            orderChannel: input.orderChannel,
            paymentMethod: input.paymentMethod,
            grandTotalVnd,
            status: OrderStatus.AWAITING_PAYMENT,
            createdByStaffId: staffId,
          },
        });
      });
    }

    const adminPostHooks: Promise<unknown>[] = [];
    const adminNetMerchVnd = Math.max(0, subtotalVnd - totalMerchDiscountVnd);
    if (
      (resolvedAdminAffiliateCode || adminExternalCreatorHandle) &&
      typeof this.upstream.recordAffiliateOrderNonFatal === 'function'
    ) {
      const adminBuyerFingerprint = computeOrderBuyerFingerprint({
        customerPhone,
        shippingPhone: shippingAddress.phone,
        externalBuyerHash: adminExternalBuyerHash,
        shippingAddress,
        customerId: targetCustomerId,
      });
      await invokeRecordAffiliateOrderNonFatal(
        this.upstream,
        {
          orderId,
          orderCode,
          orderChannel: input.orderChannel,
          ...(resolvedAdminAffiliateCode ? { affiliateCode: resolvedAdminAffiliateCode } : {}),
          externalCreatorHandle: adminExternalCreatorHandle,
          customerId: targetCustomerId,
          buyerFingerprint: adminBuyerFingerprint,
          netOrderBasisVnd: adminNetMerchVnd,
          items: adminFrozenItemRows.map((it) => ({
            orderItemId: it.id,
            productId: it.productId,
            skuId: it.skuId,
            skuCode: it.skuCode,
            productName: it.productName,
            qty: it.qty,
            unitPriceVnd: it.unitPriceVnd,
          })),
          ...(resolvedAdminCampaignId ? { campaignId: resolvedAdminCampaignId } : {}),
          ...(adminAffiliateSource === 'VOUCHER'
            ? { attributionSource: 'VOUCHER' as const, voucherCode: normalizedVoucherCode }
            : !resolvedAdminAffiliateCode && adminExternalCreatorHandle
              ? { attributionSource: 'MARKETPLACE_CREATOR' as const }
              : {}),
          utmSource: adminAttribution.utmSource,
          utmMedium: adminAttribution.utmMedium,
          utmCampaign: adminAttribution.utmCampaign,
          utmContent: adminAttribution.utmContent,
        },
        actor,
      );
    }
    if (isInstantPosPayment && input.immediateCounterHandover) {
      if (
        targetCustomerId &&
        adminNetMerchVnd > 0 &&
        typeof this.upstream.earnLoyaltyOrderNonFatal === 'function'
      ) {
        adminPostHooks.push(
          this.upstream.earnLoyaltyOrderNonFatal(
            {
              userId: targetCustomerId,
              orderId,
              orderCode,
              netPaidVnd: adminNetMerchVnd,
              idempotencyKey: `earn:order:${orderCode}`,
            },
            actor,
          ),
        );
      }
      if (
        (resolvedAdminAffiliateCode || adminExternalCreatorHandle) &&
        typeof this.upstream.notifyAffiliateOrderDeliveredNonFatal === 'function'
      ) {
        adminPostHooks.push(
          this.upstream.notifyAffiliateOrderDeliveredNonFatal(
            {
              orderId,
              orderCode,
              deliveredAt: new Date().toISOString(),
            },
            actor,
          ),
        );
      }
    }
    if (adminPostHooks.length > 0) {
      await Promise.allSettled(adminPostHooks);
    }

    const hydrated = await this.loadAndHydrateOrderById(orderId);
    return {
      ...hydrated,
      order: hydrated,
      paymentIntent,
      idempotentReplay: false,
    };
  }

  async editOrderByAdmin(
    codeOrId: string,
    rawBody: unknown,
    actor: OrderActorContext,
  ): Promise<OrderMutationResult> {
    const input = parseWithZod(AdminEditOrderSchema, rawBody);
    const row = await this.loadOrderRowByCodeOrId(codeOrId);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn hàng "${codeOrId}".`,
      );
    }

    const editableStatuses: readonly OrderStatus[] = [
      OrderStatus.PENDING_RESERVATION,
      OrderStatus.AWAITING_PAYMENT,
      OrderStatus.CONFIRMED,
      OrderStatus.PACKING,
    ];
    if (!editableStatuses.includes(row.status as OrderStatus)) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `Chỉ được chỉnh sửa đơn hàng trước khi xuất giao (trạng thái hiện tại: ${row.status}).`,
        { currentStatus: row.status, editableStatuses },
      );
    }

    const [before] = await this.hydrateOrders([row]);
    const currentAddress = parseJsonValue<ShippingAddressSnapshot>(row.shipping_address_jsonb, {
      recipientName: '',
      phone: row.customer_phone ?? '',
      provinceName: '',
      districtName: '',
      wardName: '',
      streetLine: '',
    });
    const nextAddress: ShippingAddressSnapshot = {
      ...currentAddress,
      ...(input.shippingAddress ?? {}),
    };

    const nextCustomerPhone = input.customerPhone?.trim() ?? row.customer_phone;
    const nextCustomerEmail =
      input.customerEmail !== undefined ? input.customerEmail : row.customer_email;
    const nextShippingMethod = input.shippingMethod ?? (row.shipping_method as ShippingMethod);
    const nextGiftNote = input.giftNote !== undefined ? input.giftNote : row.gift_note;
    const nextDeliveryDate =
      input.deliveryDate !== undefined ? input.deliveryDate : row.delivery_date;
    const nextDeliverySlot =
      input.deliverySlot !== undefined ? input.deliverySlot : row.delivery_slot;

    const editedBy =
      input.editedBy?.trim() || actor.actorEmail?.trim() || actor.userId?.trim() || 'admin';
    const editedByStaffId =
      actor.userId && UUID_REGEX.test(actor.userId) ? actor.userId : null;

    const beforeSnapshot: Record<string, unknown> = {
      editVersion: before.editVersion ?? 1,
      shippingAddress: before.shippingAddress,
      customerPhone: before.customerPhone,
      customerEmail: before.customerEmail,
      shippingMethod: before.shippingMethod,
      giftNote: before.giftNote,
      deliveryDate: before.deliveryDate,
      deliverySlot: before.deliverySlot,
      subtotalVnd: before.subtotalVnd,
      grandTotalVnd: before.grandTotalVnd,
      items: before.items.map((it) => ({
        id: it.id,
        skuId: it.skuId,
        skuCode: it.skuCode,
        sizeCode: it.sizeCode,
        qty: it.qty,
        assignedWarehouseCode: it.assignedWarehouseCode ?? null,
      })),
    };

    await this.db.transaction(async (tx) => {
      if (input.assignedWarehouseCode?.trim()) {
        const nextWh = input.assignedWarehouseCode.trim().toUpperCase();
        await tx.query(
          `UPDATE order_items SET assigned_warehouse_code = $2 WHERE order_id = $1`,
          [row.id, nextWh],
        );
        await tx.query(
          `UPDATE shipments
           SET warehouse_code = $2, updated_at = NOW()
           WHERE order_id = $1 AND status IN ('READY_TO_PICK', 'PICKED') AND cancelled_at IS NULL`,
          [row.id, nextWh],
        );
      }

      const warehouseByItemId = new Map(
        (input.items ?? []).map((patch) => [
          patch.orderItemId,
          patch.assignedWarehouseCode.toUpperCase(),
        ]),
      );
      if (warehouseByItemId.size > 0) {
        const movedRes = await tx.query<{ id: string }>(
          `UPDATE order_items oi
           SET assigned_warehouse_code = v.assigned_warehouse_code
           FROM unnest($2::uuid[], $3::text[]) AS v(id, assigned_warehouse_code)
           WHERE oi.order_id = $1 AND oi.id = v.id
           RETURNING oi.id`,
          [row.id, [...warehouseByItemId.keys()], [...warehouseByItemId.values()]],
        );
        if (movedRes.rows.length < warehouseByItemId.size) {
          throw new ApiDomainException(
            HttpStatus.NOT_FOUND,
            ErrorCode.NOT_FOUND,
            `Có dòng hàng không thuộc đơn ${row.order_code}.`,
          );
        }
      }

      const updatedItemsRes = await tx.query<OrderItemRow>(
        'SELECT * FROM order_items WHERE order_id = $1 ORDER BY id ASC',
        [row.id],
      );
      const nextVersionNo = Math.max(1, Number(row.edit_version ?? 1)) + 1;

      await tx.query(
        `UPDATE orders
         SET shipping_address_jsonb = $2::jsonb,
             customer_phone = $3,
             customer_email = $4,
             shipping_method = $5,
             gift_note = $6,
             delivery_date = $7,
             delivery_slot = $8,
             edit_version = $9,
             updated_at = NOW()
         WHERE id = $1`,
        [
          row.id,
          JSON.stringify(nextAddress),
          nextCustomerPhone,
          nextCustomerEmail,
          nextShippingMethod,
          nextGiftNote,
          nextDeliveryDate,
          nextDeliverySlot,
          nextVersionNo,
        ],
      );

      const afterSnapshot: Record<string, unknown> = {
        editVersion: nextVersionNo,
        shippingAddress: nextAddress,
        customerPhone: nextCustomerPhone,
        customerEmail: nextCustomerEmail,
        shippingMethod: nextShippingMethod,
        giftNote: nextGiftNote,
        deliveryDate: nextDeliveryDate,
        deliverySlot: nextDeliverySlot,
        subtotalVnd: before.subtotalVnd,
        grandTotalVnd: before.grandTotalVnd,
        items: updatedItemsRes.rows.map((it) => ({
          id: it.id,
          skuId: it.sku_id,
          skuCode: it.sku_code,
          sizeCode: it.size_code,
          qty: Number(it.qty),
          assignedWarehouseCode: it.assigned_warehouse_code ?? null,
        })),
      };

      await tx.query(
        `INSERT INTO order_edit_history (
           id, order_id, version_no, edited_by, edited_by_staff_id,
           reason, before_jsonb, after_jsonb, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, NOW())`,
        [
          crypto.randomUUID(),
          row.id,
          nextVersionNo,
          editedBy,
          editedByStaffId,
          input.reason.trim(),
          JSON.stringify(beforeSnapshot),
          JSON.stringify(afterSnapshot),
        ],
      );

      await this.writeOutbox(tx, {
        eventId: `order.edited:${row.id}:v${nextVersionNo}`,
        eventName: 'order.edited',
        aggregateType: 'ORDER',
        aggregateId: row.id,
        correlationId: actor.correlationId,
        traceparent: actor.traceparent,
        payload: {
          orderId: row.id,
          orderCode: row.order_code,
          versionNo: nextVersionNo,
          editedBy,
          reason: input.reason.trim(),
        },
      });
    });
    this.rabbitmq.notifyOutboxNewEvent?.();

    const after = await this.loadAndHydrateOrderById(row.id);
    await this.upstream.emitRealtimeOrderEventNonFatal(
      {
        event: 'order:updated',
        orderId: row.id,
        orderCode: row.order_code,
        status: after.status,
      },
      actor,
    );
    return {
      ...after,
      before,
      after,
    };
  }

  async confirmCodOrder(
    codeOrId: string,
    rawBody: unknown,
    actor: OrderActorContext,
  ): Promise<ExtendedOrderDTO> {
    const input = parseWithZod(AdminConfirmCodOrderDtoSchema, rawBody ?? undefined);
    const row = await this.loadOrderRowByCodeOrId(codeOrId);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn hàng "${codeOrId}".`,
      );
    }

    if (row.payment_method !== PaymentMethod.COD) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        `Chỉ đơn hàng thanh toán COD mới cần xác nhận điện thoại COD (phương thức hiện tại: ${row.payment_method}).`,
      );
    }

    if (
      row.status === OrderStatus.CANCELLED ||
      row.status === OrderStatus.FAILED_OUT_OF_STOCK
    ) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `Không thể xác nhận COD cho đơn hàng đã hủy (${row.status}).`,
      );
    }

    const existingMeta = parseJsonValue<Record<string, unknown>>(row.external_metadata_jsonb, {});
    if (typeof existingMeta.codConfirmedAt === 'string' && existingMeta.codConfirmedAt.trim()) {
      return this.loadAndHydrateOrderById(row.id);
    }

    const nowIso = new Date().toISOString();
    const confirmedBy =
      input?.confirmedBy?.trim() ||
      actor.actorEmail?.trim() ||
      actor.userId?.trim() ||
      'ORDER_STAFF';
    const staffUuid = actor.userId && UUID_REGEX.test(actor.userId) ? actor.userId : null;
    const reason = input?.note?.trim() || 'Xác nhận đơn COD qua điện thoại';

    await this.db.transaction(async (tx) => {
      const lockedRes = await tx.query<OrderRow>(
        'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
        [row.id],
      );
      const locked = lockedRes.rows[0] ?? row;
      const lockedMeta = parseJsonValue<Record<string, unknown>>(
        locked.external_metadata_jsonb,
        {},
      );
      if (typeof lockedMeta.codConfirmedAt === 'string' && lockedMeta.codConfirmedAt.trim()) {
        return;
      }

      const nextStatus =
        locked.status === OrderStatus.AWAITING_PAYMENT
          ? OrderStatus.CONFIRMED
          : (locked.status as OrderStatus);
      const nextVersionNo = Math.max(1, Number(locked.edit_version ?? 1)) + 1;
      const nextMeta = {
        ...lockedMeta,
        codConfirmedAt: nowIso,
        codConfirmedBy: confirmedBy,
        ...(input?.note?.trim() ? { codConfirmNote: input.note.trim() } : {}),
      };

      await tx.query(
        `UPDATE orders
         SET status = $2,
             edit_version = $3,
             external_metadata_jsonb = $4::jsonb,
             updated_at = NOW()
         WHERE id = $1`,
        [row.id, nextStatus, nextVersionNo, JSON.stringify(nextMeta)],
      );

      await tx.query(
        `INSERT INTO order_edit_history (
           id, order_id, version_no, edited_by, edited_by_staff_id,
           reason, before_jsonb, after_jsonb, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, NOW())`,
        [
          crypto.randomUUID(),
          row.id,
          nextVersionNo,
          confirmedBy,
          staffUuid,
          reason,
          JSON.stringify({ status: locked.status, codConfirmedAt: null }),
          JSON.stringify({
            status: nextStatus,
            codConfirmedAt: nowIso,
            codConfirmedBy: confirmedBy,
          }),
        ],
      );

      await this.writeOutbox(tx, {
        eventId: `order.cod_confirmed:${row.id}`,
        eventName: 'order.cod_confirmed',
        aggregateType: 'ORDER',
        aggregateId: row.id,
        correlationId: actor.correlationId,
        traceparent: actor.traceparent,
        payload: {
          orderId: row.id,
          orderCode: row.order_code,
          codConfirmedAt: nowIso,
          codConfirmedBy: confirmedBy,
          note: input?.note?.trim() || null,
        },
      });
    });
    this.rabbitmq.notifyOutboxNewEvent?.();

    const updated = await this.loadAndHydrateOrderById(row.id);
    await this.upstream.emitRealtimeOrderEventNonFatal(
      {
        event: 'order:updated',
        orderId: row.id,
        orderCode: row.order_code,
        status: updated.status,
      },
      actor,
    );
    return updated;
  }

  async getOrderEditHistory(codeOrId: string): Promise<OrderEditHistoryDTO[]> {
    const row = await this.loadOrderRowByCodeOrId(codeOrId);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn hàng "${codeOrId}".`,
      );
    }
    const res = await this.db.query<OrderEditHistoryRow>(
      `SELECT * FROM order_edit_history
       WHERE order_id = $1
       ORDER BY version_no DESC, created_at DESC`,
      [row.id],
    );
    return res.rows.map((h) => ({
      id: h.id,
      orderId: h.order_id,
      orderCode: row.order_code,
      versionNo: Number(h.version_no),
      editedBy: h.edited_by_staff_id ?? h.edited_by,
      editedByEmail: h.edited_by,
      reason: h.reason,
      beforeSnapshot: parseJsonValue<Record<string, unknown>>(h.before_jsonb, {}),
      afterSnapshot: parseJsonValue<Record<string, unknown>>(h.after_jsonb, {}),
      createdAt: toIsoString(h.created_at) ?? new Date().toISOString(),
    }));
  }

  async cancelOrderItemByAdmin(
    codeOrId: string,
    itemId: string,
    rawBody: unknown,
    actor: OrderActorContext,
  ): Promise<
    OrderMutationResult & {
      cancelledOrderItemId: string;
      cancelledQty: number;
      refundAmountVnd: number;
    }
  > {
    const input = parseWithZod(CancelOrderItemSchema, rawBody);
    const row = await this.loadOrderRowByCodeOrId(codeOrId);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn hàng "${codeOrId}".`,
      );
    }

    const cancellableStatuses: readonly OrderStatus[] = [
      OrderStatus.PENDING_RESERVATION,
      OrderStatus.AWAITING_PAYMENT,
      OrderStatus.CONFIRMED,
      OrderStatus.PACKING,
    ];
    if (!cancellableStatuses.includes(row.status as OrderStatus)) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `Chỉ được hủy từng sản phẩm trước khi giao vận (trạng thái hiện tại: ${row.status}).`,
        { currentStatus: row.status },
      );
    }

    const [before] = await this.hydrateOrders([row]);
    const targetItem = before.items.find((i) => i.id === itemId);
    if (!targetItem) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy dòng sản phẩm "${itemId}" trong đơn ${row.order_code}.`,
      );
    }

    const prevCancelledQty = Number(targetItem.cancelledQty ?? 0);
    const remainingQty = Math.max(0, targetItem.qty - prevCancelledQty);
    if (remainingQty <= 0) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `Dòng sản phẩm "${targetItem.skuCode}" đã được hủy toàn bộ trước đó.`,
      );
    }

    const cancelQty = input.qty ?? remainingQty;
    if (cancelQty > remainingQty) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        `Số lượng hủy (${cancelQty}) vượt quá số lượng còn lại (${remainingQty}).`,
      );
    }

    const newCancelledQty = prevCancelledQty + cancelQty;
    const cancelledBy =
      input.cancelledBy?.trim() || actor.actorEmail?.trim() || actor.userId?.trim() || 'admin';
    const cancelledByStaffId =
      actor.userId && UUID_REGEX.test(actor.userId) ? actor.userId : null;
    const cancelledAtIso = new Date().toISOString();

    let wasPaid = row.paid_at !== null && row.paid_at !== undefined;
    let lineRefundVnd = Math.min(
      Number(row.grand_total_vnd),
      Math.max(0, Math.round(targetItem.netRefundableUnitVnd * cancelQty)),
    );

    const shipmentsToCancelExternally: Array<{ id: string; carrier: string; trackingCode: string }> =
      [];
    let orderFullyCancelled = false;

    await this.db.transaction(async (tx) => {
      const lockedOrderRes = await tx.query<OrderRow>(
        'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
        [row.id],
      );
      const lockedOrder = lockedOrderRes.rows[0] ?? row;
      wasPaid = lockedOrder.paid_at !== null && lockedOrder.paid_at !== undefined;
      lineRefundVnd = Math.min(
        Number(lockedOrder.grand_total_vnd),
        Math.max(0, Math.round(targetItem.netRefundableUnitVnd * cancelQty)),
      );

      await tx.query(
        `UPDATE order_items
         SET cancelled_qty = $2
         WHERE id = $1`,
        [itemId, newCancelledQty],
      );

      const allItemsRes = await tx.query<OrderItemRow>(
        'SELECT * FROM order_items WHERE order_id = $1 ORDER BY id ASC',
        [row.id],
      );
      const allCancelled = allItemsRes.rows.every(
        (oi) => Number(oi.cancelled_qty ?? 0) >= Number(oi.qty),
      );
      orderFullyCancelled = allCancelled;
      const nextSubtotalVnd = allItemsRes.rows.reduce(
        (sum, oi) =>
          sum +
          Number(oi.unit_price_vnd) * Math.max(0, Number(oi.qty) - Number(oi.cancelled_qty ?? 0)),
        0,
      );
      const nextGrandTotalVnd = allCancelled
        ? 0
        : Math.max(0, Number(row.grand_total_vnd) - lineRefundVnd);
      const nextCodDueVnd = codDueVnd({ ...row, grand_total_vnd: nextGrandTotalVnd });
      // COD: the courier collects less first; only what the deposit then overpays is refunded.
      lineRefundVnd = Math.max(0, lineRefundVnd - (codDueVnd(row) - nextCodDueVnd));
      const nextStatus = allCancelled ? OrderStatus.CANCELLED : (row.status as OrderStatus);
      const nextVersionNo = Math.max(1, Number(row.edit_version ?? 1)) + 1;

      await tx.query(
        `UPDATE orders
         SET subtotal_vnd = $2,
             grand_total_vnd = $3,
             status = $4,
             cancelled_at = CASE WHEN $5::boolean THEN COALESCE(cancelled_at, NOW()) ELSE cancelled_at END,
             cancel_reason = CASE WHEN $5::boolean THEN $6 ELSE cancel_reason END,
             cancelled_by = CASE WHEN $5::boolean THEN $7 ELSE cancelled_by END,
             edit_version = $8,
             updated_at = NOW()
         WHERE id = $1`,
        [
          row.id,
          nextSubtotalVnd,
          nextGrandTotalVnd,
          nextStatus,
          allCancelled,
          input.reason.trim(),
          cancelledBy,
          nextVersionNo,
        ],
      );

      // Update or clean up unpicked shipment_items & mark emptied shipments for cancellation
      const affectedShipItemsRes = await tx
        .query<{ id: string; shipment_id: string; qty: string | number }>(
          `SELECT si.id, si.shipment_id, si.qty
           FROM shipment_items si
           JOIN shipments s ON s.id = si.shipment_id
           WHERE si.order_item_id = $1
             AND s.status IN ('READY_TO_PICK', 'PICKED')
             AND s.cancelled_at IS NULL`,
          [itemId],
        )
        .catch(() => ({ rows: [] as Array<{ id: string; shipment_id: string; qty: string | number }> }));

      let qtyLeftToDeduct = cancelQty;
      const touchedShipmentIds = new Set<string>();
      const deleteShipItemIds: string[] = [];
      let partialShipItemUpdate: { id: string; qty: number } | null = null;
      for (const si of affectedShipItemsRes.rows) {
        if (qtyLeftToDeduct <= 0) break;
        const siQty = Number(si.qty);
        touchedShipmentIds.add(si.shipment_id);
        if (siQty <= qtyLeftToDeduct) {
          deleteShipItemIds.push(si.id);
          qtyLeftToDeduct -= siQty;
        } else {
          partialShipItemUpdate = { id: si.id, qty: siQty - qtyLeftToDeduct };
          qtyLeftToDeduct = 0;
        }
      }

      if (deleteShipItemIds.length > 0) {
        await tx.query('DELETE FROM shipment_items WHERE id = ANY($1::uuid[])', [
          deleteShipItemIds,
        ]);
      }
      if (partialShipItemUpdate) {
        await tx.query('UPDATE shipment_items SET qty = $2 WHERE id = $1', [
          partialShipItemUpdate.id,
          partialShipItemUpdate.qty,
        ]);
      }

      if (touchedShipmentIds.size > 0) {
        const shUpd = await tx.query<ShipmentRow>(
          `UPDATE shipments s
           SET status = $2, cancelled_at = NOW(), cancel_reason = $3, updated_at = NOW()
           WHERE s.id = ANY($1::uuid[])
             AND NOT EXISTS (SELECT 1 FROM shipment_items si WHERE si.shipment_id = s.id)
           RETURNING *`,
          [
            Array.from(touchedShipmentIds),
            ShipmentStatus.DELIVERY_FAILED,
            `PARTIAL_CANCEL: ${input.reason.trim()}`,
          ],
        );
        for (const shRow of shUpd.rows) {
          shipmentsToCancelExternally.push({
            id: shRow.id,
            carrier: shRow.carrier,
            trackingCode: shRow.tracking_code,
          });
        }
      }

      if (lockedOrder.payment_method === PaymentMethod.COD) {
        const parcelsRes = await tx.query<{ id: string; goods_value_vnd: string | number }>(
          `SELECT s.id, COALESCE(SUM(oi.net_refundable_unit_vnd * si.qty), 0) AS goods_value_vnd
           FROM shipments s
           LEFT JOIN shipment_items si ON si.shipment_id = s.id
           LEFT JOIN order_items oi ON oi.id = si.order_item_id
           WHERE s.order_id = $1 AND s.cancelled_at IS NULL
           GROUP BY s.id
           ORDER BY s.created_at ASC, s.id ASC`,
          [row.id],
        );
        await tx.query(
          `UPDATE shipments s
           SET cod_collect_vnd = v.cod_vnd,
               cod_reconciliation_status = CASE WHEN v.cod_vnd > 0 THEN $3 ELSE $4 END,
               updated_at = NOW()
           FROM unnest($1::uuid[], $2::bigint[]) AS v(id, cod_vnd)
           WHERE s.id = v.id`,
          [
            parcelsRes.rows.map((parcel) => parcel.id),
            splitCodByParcelValue(
              nextCodDueVnd,
              parcelsRes.rows.map((parcel) => Number(parcel.goods_value_vnd)),
            ),
            CodReconciliationStatus.UNRECONCILED,
            CodReconciliationStatus.NOT_APPLICABLE,
          ],
        );
      }

      await tx.query(
        `INSERT INTO order_edit_history (
           id, order_id, version_no, edited_by, edited_by_staff_id,
           reason, before_jsonb, after_jsonb, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, NOW())`,
        [
          crypto.randomUUID(),
          row.id,
          nextVersionNo,
          cancelledBy,
          cancelledByStaffId,
          `PARTIAL_ITEM_CANCEL (${targetItem.skuCode} x${cancelQty}): ${input.reason.trim()}`,
          JSON.stringify({
            orderItemId: itemId,
            skuCode: targetItem.skuCode,
            cancelledQty: prevCancelledQty,
            grandTotalVnd: Number(row.grand_total_vnd),
            status: row.status,
          }),
          JSON.stringify({
            orderItemId: itemId,
            skuCode: targetItem.skuCode,
            cancelledQty: newCancelledQty,
            grandTotalVnd: nextGrandTotalVnd,
            status: nextStatus,
            refundAmountVnd: wasPaid ? lineRefundVnd : 0,
          }),
        ],
      );

      if (wasPaid && lineRefundVnd > 0) {
        await this.writeOutbox(tx, {
          eventId: `order.item_cancelled_paid:${row.id}:${itemId}:${newCancelledQty}`,
          eventName: EVENT_NAMES.ORDER_ITEM_CANCELLED_PAID,
          aggregateType: 'ORDER',
          aggregateId: row.id,
          correlationId: actor.correlationId,
          traceparent: actor.traceparent,
          payload: {
            orderId: row.id,
            orderCode: row.order_code,
            orderItemId: itemId,
            skuId: targetItem.skuId,
            cancelledQty: cancelQty,
            customerId: row.user_id,
            provider: row.payment_method,
            refundAmountVnd: lineRefundVnd,
            reason: input.reason.trim(),
            cancelledBy,
            cancelledAt: cancelledAtIso,
          },
        });
      }
    });
    this.rabbitmq.notifyOutboxNewEvent?.();

    // Post-commit compensations: atomically release reserved/committed stock for the cancelled item
    // (avoiding rmaRestock phantom available_qty + leaked committed_qty!), cancel emptied unpicked
    // shipments, release voucher/Stage8 resources when all lines are cancelled, & trigger partial refund.
    const compensations: Promise<unknown>[] = [
      this.upstream
        .releaseReservationNonFatal(
          row.id,
          'CANCEL_RELEASE',
          row.reservation_id,
          actor,
          orderFullyCancelled
            ? undefined
            : {
                idempotencyKey: `partial-cancel:${row.id}:${itemId}:${newCancelledQty}`,
                items: [
                  {
                    skuId: targetItem.skuId,
                    qty: cancelQty,
                    warehouseCode: targetItem.assignedWarehouseCode ?? undefined,
                  },
                ],
              },
        )
        .catch((err: unknown) => {
          this.logger.warn(
            { err: err instanceof Error ? err.message : String(err), orderCode: row.order_code, itemId },
            'Non-fatal stock reservation release on partial item cancel failed',
          );
        }),
    ];

    if (orderFullyCancelled) {
      if (row.voucher_code) {
        compensations.push(
          this.upstream.releasePromotionNonFatal(
            {
              voucherCode: row.voucher_code,
              orderId: row.id,
              reason: `PARTIAL_CANCEL_ALL:${input.reason.trim()}`,
            },
            actor,
          ),
        );
      }
      compensations.push(
        this.releaseStage8OrderResourcesNonFatal(
          row,
          `PARTIAL_CANCEL_ALL:${input.reason.trim()}`,
          actor,
        ),
      );
    }

    for (const sh of shipmentsToCancelExternally) {
      compensations.push(
        this.shippingRegistry
          .cancelShipment(sh.carrier, {
            trackingCode: sh.trackingCode,
            orderCode: row.order_code,
            reason: input.reason.trim(),
          })
          .catch(() => undefined),
      );
    }

    if (wasPaid && lineRefundVnd > 0) {
      compensations.push(
        this.upstream
          .createRefund(
            {
              orderId: row.id,
              orderCode: row.order_code,
              amountVnd: lineRefundVnd,
              reason: `PARTIAL_ITEM_CANCEL:${targetItem.skuCode}:${input.reason.trim()}`,
              idempotencyKey: `item-cancel-refund:${row.id}:${itemId}:${newCancelledQty}`,
            },
            actor,
          )
          .catch((err: unknown) => {
            this.logger.warn(
              { err: err instanceof Error ? err.message : String(err), orderCode: row.order_code },
              'Non-fatal HTTP partial refund failed; order.item_cancelled_paid outbox event will reconcile',
            );
          }),
      );
      if (row.customer_email && typeof this.upstream.notifyOrderRefundNonFatal === 'function') {
        compensations.push(
          this.upstream.notifyOrderRefundNonFatal(
            {
              eventId: `order-refund:item-cancel:${row.id}:${itemId}:${newCancelledQty}`,
              orderCode: row.order_code,
              orderId: row.id,
              customerEmail: row.customer_email,
              customerPhone: row.customer_phone,
              customerName: extractRecipientNameFromAddress(row.shipping_address_jsonb),
              refundAmountVnd: lineRefundVnd,
              reason: input.reason.trim(),
              sourceEvent: 'order.item_cancelled_paid',
            },
            actor,
          ),
        );
      }
    }

    await Promise.allSettled(compensations);

    const after = await this.loadAndHydrateOrderById(row.id);
    await this.upstream.emitRealtimeOrderEventNonFatal(
      {
        event: 'order:updated',
        orderId: row.id,
        orderCode: row.order_code,
        status: after.status,
      },
      actor,
    );
    return {
      ...after,
      before,
      after,
      cancelledOrderItemId: itemId,
      cancelledQty: cancelQty,
      refundAmountVnd: wasPaid ? lineRefundVnd : 0,
    };
  }

  async splitOrderShipments(
    codeOrId: string,
    rawBody: unknown,
    actor: OrderActorContext,
  ): Promise<ExtendedOrderDTO> {
    const input = parseWithZod(SplitShipmentRequestSchema, rawBody ?? {});
    const row = await this.loadOrderRowByCodeOrId(codeOrId);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn hàng "${codeOrId}".`,
      );
    }

    if (
      row.status === OrderStatus.CANCELLED ||
      row.status === OrderStatus.DELIVERED ||
      row.status === OrderStatus.COMPLETED
    ) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `Không thể tách vận đơn cho đơn hàng ở trạng thái ${row.status}.`,
      );
    }

    const orderItemsRes = await this.db.query<OrderItemRow>(
      'SELECT * FROM order_items WHERE order_id = $1 ORDER BY id ASC',
      [row.id],
    );
    const orderItemById = new Map<string, OrderItemRow>();
    for (const oi of orderItemsRes.rows) {
      orderItemById.set(oi.id, oi);
    }

    // Build shipment groups either explicitly from `input.groups` or auto-grouped by warehouseCode
    interface GroupSpec {
      warehouseCode: string;
      carrier: string;
      weightGrams?: number;
      items: Array<{ orderItem: OrderItemRow; qty: number }>;
    }
    const groups: GroupSpec[] = [];

    if (input.groups && input.groups.length > 0) {
      const assignedQtyByItem = new Map<string, number>();
      for (const grp of input.groups) {
        const grpItems: Array<{ orderItem: OrderItemRow; qty: number }> = [];
        for (const gi of grp.items) {
          const oi = orderItemById.get(gi.orderItemId);
          if (!oi) {
            throw new ApiDomainException(
              HttpStatus.NOT_FOUND,
              ErrorCode.NOT_FOUND,
              `Không tìm thấy dòng sản phẩm "${gi.orderItemId}" trong đơn ${row.order_code}.`,
            );
          }
          const maxQty = Math.max(0, Number(oi.qty) - Number(oi.cancelled_qty ?? 0));
          const prevAssigned = assignedQtyByItem.get(oi.id) ?? 0;
          if (prevAssigned + gi.qty > maxQty) {
            throw new ApiDomainException(
              HttpStatus.BAD_REQUEST,
              ErrorCode.VALIDATION_ERROR,
              `Tổng số lượng tách vận đơn cho SKU ${oi.sku_code} (${prevAssigned + gi.qty}) vượt quá số lượng khả dụng (${maxQty}).`,
            );
          }
          assignedQtyByItem.set(oi.id, prevAssigned + gi.qty);
          grpItems.push({ orderItem: oi, qty: gi.qty });
        }
        const effCarrier =
          grp.carrier ?? input.carrier ?? (row.shipping_method as ShippingMethod);
        groups.push({
          warehouseCode: grp.warehouseCode.trim().toUpperCase(),
          carrier: effCarrier === ShippingMethod.PICKUP ? 'SHOWROOM_PICKUP' : effCarrier,
          weightGrams: grp.weightGrams,
          items: grpItems,
        });
      }
    } else {
      const byWh = new Map<string, Array<{ orderItem: OrderItemRow; qty: number }>>();
      for (const oi of orderItemsRes.rows) {
        const activeQty = Math.max(0, Number(oi.qty) - Number(oi.cancelled_qty ?? 0));
        if (activeQty <= 0) continue;
        const wh = (oi.assigned_warehouse_code?.trim() || 'HN_ATELIER').toUpperCase();
        const list = byWh.get(wh) ?? [];
        list.push({ orderItem: oi, qty: activeQty });
        byWh.set(wh, list);
      }
      const effCarrier = input.carrier ?? (row.shipping_method as ShippingMethod);
      const carrierLabel =
        effCarrier === ShippingMethod.PICKUP ? 'SHOWROOM_PICKUP' : effCarrier;
      for (const [wh, items] of byWh.entries()) {
        groups.push({ warehouseCode: wh, carrier: carrierLabel, items });
      }
    }

    if (groups.length === 0) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Không có dòng sản phẩm hợp lệ để tách vận đơn.',
      );
    }

    const codShares = splitCodByParcelValue(
      codDueVnd(row),
      groups.map((g) =>
        g.items.reduce((sum, it) => sum + Number(it.orderItem.net_refundable_unit_vnd) * it.qty, 0),
      ),
    );

    await this.db.transaction(async (tx) => {
      // Remove unshipped placeholder shipments cleanly before recreating split boxes
      await tx.query(
        `DELETE FROM shipments
         WHERE order_id = $1
           AND status IN ('READY_TO_PICK', 'PICKED')
           AND cancelled_at IS NULL`,
        [row.id],
      );

      const splitShipmentRows: Array<{
        id: string;
        warehouseCode: string;
        carrier: string;
        trackingCode: string;
        codCollectVnd: number;
        labelPdfUrl: string;
        codReconStatus: CodReconciliationStatus;
        weightGrams: number;
      }> = [];
      const splitShipItemRows: Array<{
        id: string;
        shipmentId: string;
        orderItemId: string;
        skuId: string;
        skuCode: string;
        productName: string;
        sizeCode: string;
        qty: number;
      }> = [];
      const oiWarehouseMap = new Map<string, string>();

      for (let idx = 0; idx < groups.length; idx += 1) {
        const grp = groups[idx]!;
        const shipCod = codShares[idx]!;

        const shipmentId = crypto.randomUUID();
        const trackingCode = generateTrackingCode(grp.carrier, `${row.order_code}S${idx + 1}`);
        const weightGrams =
          grp.weightGrams ??
          Math.max(350, grp.items.reduce((s, it) => s + it.qty * 350, 0));

        splitShipmentRows.push({
          id: shipmentId,
          warehouseCode: grp.warehouseCode,
          carrier: grp.carrier,
          trackingCode,
          codCollectVnd: shipCod,
          labelPdfUrl: `/v1/orders/admin/shipments/${shipmentId}/label-pdf`,
          codReconStatus:
            shipCod > 0
              ? CodReconciliationStatus.UNRECONCILED
              : CodReconciliationStatus.NOT_APPLICABLE,
          weightGrams,
        });

        for (const it of grp.items) {
          splitShipItemRows.push({
            id: crypto.randomUUID(),
            shipmentId,
            orderItemId: it.orderItem.id,
            skuId: it.orderItem.sku_id,
            skuCode: it.orderItem.sku_code,
            productName: it.orderItem.product_name,
            sizeCode: it.orderItem.size_code,
            qty: it.qty,
          });
          oiWarehouseMap.set(it.orderItem.id, grp.warehouseCode);
        }
      }

      if (splitShipmentRows.length > 0) {
        await tx.query(
          `INSERT INTO shipments (
             id, order_id, warehouse_code, carrier, tracking_code,
             status, pack_photo_url, cod_collect_vnd, label_pdf_url,
             cod_reconciliation_status, cod_remitted_vnd, weight_grams,
             created_at, updated_at
           )
           SELECT
             u.id, $2::uuid, u.warehouse_code, u.carrier, u.tracking_code,
             $3::text, NULL, u.cod_collect_vnd, u.label_pdf_url,
             u.cod_reconciliation_status, 0, u.weight_grams,
             NOW(), NOW()
           FROM unnest(
             $1::uuid[], $4::text[], $5::text[], $6::text[], $7::bigint[], $8::text[], $9::text[], $10::int[]
           ) AS u(id, warehouse_code, carrier, tracking_code, cod_collect_vnd, label_pdf_url, cod_reconciliation_status, weight_grams)`,
          [
            splitShipmentRows.map((s) => s.id),
            row.id,
            ShipmentStatus.READY_TO_PICK,
            splitShipmentRows.map((s) => s.warehouseCode),
            splitShipmentRows.map((s) => s.carrier),
            splitShipmentRows.map((s) => s.trackingCode),
            splitShipmentRows.map((s) => s.codCollectVnd),
            splitShipmentRows.map((s) => s.labelPdfUrl),
            splitShipmentRows.map((s) => s.codReconStatus),
            splitShipmentRows.map((s) => s.weightGrams),
          ],
        );
      }

      if (splitShipItemRows.length > 0) {
        // Deduplicate (shipmentId, orderItemId) keeping the last qty to avoid ON CONFLICT affecting row twice
        const dedupShipItems = new Map(
          splitShipItemRows.map((r) => [`${r.shipmentId}:${r.orderItemId}`, r]),
        );
        const shipItemsList = Array.from(dedupShipItems.values());
        await tx.query(
          `INSERT INTO shipment_items (
             id, shipment_id, order_item_id, sku_id, sku_code, product_name, size_code, qty
           )
           SELECT u.id, u.shipment_id, u.order_item_id, u.sku_id, u.sku_code, u.product_name, u.size_code, u.qty
           FROM unnest(
             $1::uuid[], $2::uuid[], $3::uuid[], $4::uuid[], $5::text[], $6::text[], $7::text[], $8::int[]
           ) AS u(id, shipment_id, order_item_id, sku_id, sku_code, product_name, size_code, qty)
           ON CONFLICT (shipment_id, order_item_id) DO UPDATE SET qty = EXCLUDED.qty`,
          [
            shipItemsList.map((r) => r.id),
            shipItemsList.map((r) => r.shipmentId),
            shipItemsList.map((r) => r.orderItemId),
            shipItemsList.map((r) => r.skuId),
            shipItemsList.map((r) => r.skuCode),
            shipItemsList.map((r) => r.productName),
            shipItemsList.map((r) => r.sizeCode),
            shipItemsList.map((r) => r.qty),
          ],
        );
      }

      if (oiWarehouseMap.size > 0) {
        const whEntries = Array.from(oiWarehouseMap.entries());
        await tx.query(
          `UPDATE order_items oi
           SET assigned_warehouse_code = v.wh_code
           FROM unnest($1::uuid[], $2::text[]) AS v(id, wh_code)
           WHERE oi.id = v.id`,
          [whEntries.map(([id]) => id), whEntries.map(([, wh]) => wh)],
        );
      }

      await this.writeOutbox(tx, {
        eventId: `order.shipments_split:${row.id}:${Date.now()}`,
        eventName: 'order.shipments_split',
        aggregateType: 'ORDER',
        aggregateId: row.id,
        correlationId: actor.correlationId,
        traceparent: actor.traceparent,
        payload: {
          orderId: row.id,
          orderCode: row.order_code,
          shipmentCount: groups.length,
          warehouses: groups.map((g) => g.warehouseCode),
          note: input.note ?? null,
        },
      });
    });
    this.rabbitmq.notifyOutboxNewEvent?.();

    const updated = await this.loadAndHydrateOrderById(row.id);
    await this.upstream.emitRealtimeOrderEventNonFatal(
      {
        event: 'order:updated',
        orderId: row.id,
        orderCode: row.order_code,
        status: updated.status,
        shipment: updated.shipment,
      },
      actor,
    );
    return updated;
  }

  async getPickingList(codeOrId: string, trace: string | TraceContext): Promise<PickingListDTO> {
    const row = await this.loadOrderRowByCodeOrId(codeOrId);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn hàng "${codeOrId}".`,
      );
    }

    const [hydrated] = await this.hydrateOrders([row]);
    const warehousesDir = await this.fetchWarehousesSafe(trace);
    const whDirByCode = new Map(warehousesDir.map((w) => [w.code.toUpperCase(), w]));

    const grouped = new Map<
      string,
      {
        warehouseCode: string;
        shipmentId: string | null;
        trackingCode: string | null;
        items: PickingListDTO['warehouses'][number]['items'];
      }
    >();

    const activeShipments = hydrated.shipments.filter((s) => !s.cancelledAt);
    const orderItemById = new Map(hydrated.items.map((it) => [it.id, it]));
    const assignedQtyByOrderItem = new Map<string, number>();

    const pushPickLine = (
      whCode: string,
      shipmentId: string | null,
      trackingCode: string | null,
      item: ExtendedOrderItemDTO,
      qty: number,
    ): void => {
      if (qty <= 0) return;
      const bucket = grouped.get(whCode) ?? {
        warehouseCode: whCode,
        shipmentId,
        trackingCode,
        items: [],
      };
      if (!bucket.shipmentId && shipmentId) {
        bucket.shipmentId = shipmentId;
      }
      if (!bucket.trackingCode && trackingCode) {
        bucket.trackingCode = trackingCode;
      }
      const cleanSkuTag = item.skuCode.replace(/[^A-Z0-9]/gi, '').slice(-4).toUpperCase() || 'A01';
      bucket.items.push({
        orderItemId: item.id,
        skuId: item.skuId,
        skuCode: item.skuCode,
        productName: item.productName,
        colorName: item.colorName,
        sizeCode: item.sizeCode,
        qty,
        binLocation: `BIN-${whCode.slice(0, 3)}-${cleanSkuTag}-${item.sizeCode.toUpperCase()}`,
        supplierBatchCode: item.supplierBatchCode ?? null,
      });
      grouped.set(whCode, bucket);
    };

    for (const ship of activeShipments) {
      const whCode = (ship.warehouseCode || 'HN_ATELIER').toUpperCase();
      for (const si of ship.items ?? []) {
        const oi = orderItemById.get(si.orderItemId);
        if (!oi) continue;
        const activeQty = Math.max(0, oi.qty - Number(oi.cancelledQty ?? 0));
        const alreadyAssigned = assignedQtyByOrderItem.get(oi.id) ?? 0;
        const takeQty = Math.min(Math.max(0, activeQty - alreadyAssigned), Math.max(0, si.qty));
        if (takeQty <= 0) continue;
        assignedQtyByOrderItem.set(oi.id, alreadyAssigned + takeQty);
        pushPickLine(whCode, ship.id, ship.trackingCode, oi, takeQty);
      }
    }

    for (const item of hydrated.items) {
      const activeQty = Math.max(0, item.qty - Number(item.cancelledQty ?? 0));
      const remainingQty = Math.max(0, activeQty - (assignedQtyByOrderItem.get(item.id) ?? 0));
      if (remainingQty <= 0) continue;

      const matchingShipment = activeShipments.find(
        (s) =>
          item.assignedWarehouseCode &&
          s.warehouseCode.toUpperCase() === item.assignedWarehouseCode.toUpperCase(),
      );
      const whCode = (
        matchingShipment?.warehouseCode ??
        item.assignedWarehouseCode ??
        'HN_ATELIER'
      ).toUpperCase();
      pushPickLine(
        whCode,
        matchingShipment?.id ?? null,
        matchingShipment?.trackingCode ?? null,
        item,
        remainingQty,
      );
    }

    const warehouses: PickingListDTO['warehouses'] = [];
    for (const bucket of grouped.values()) {
      const meta = whDirByCode.get(bucket.warehouseCode);
      const origin = meta
        ? { warehouseName: meta.name, address: meta.address }
        : await this.resolveWarehouseOriginSafe(bucket.warehouseCode, trace);
      warehouses.push({
        warehouseCode: bucket.warehouseCode,
        warehouseName: origin.warehouseName,
        warehouseAddress: origin.address ?? null,
        shipmentId: bucket.shipmentId,
        trackingCode: bucket.trackingCode,
        totalQty: bucket.items.reduce((sum, it) => sum + it.qty, 0),
        items: bucket.items,
      });
    }

    const addr = hydrated.shippingAddress;
    return {
      orderId: hydrated.id,
      orderCode: hydrated.orderCode,
      orderStatus: hydrated.status,
      orderChannel: hydrated.orderChannel,
      recipientName: addr.recipientName,
      shippingAddressSummary: [
        addr.streetLine,
        addr.wardName,
        addr.districtName,
        addr.provinceName,
      ]
        .filter(Boolean)
        .join(', '),
      totalItemsQty: warehouses.reduce((sum, w) => sum + w.totalQty, 0),
      warehouses,
      generatedAt: new Date().toISOString(),
    };
  }

  private async loadShipmentAndOrder(shipmentIdOrTracking: string): Promise<{
    shipment: ShipmentRow;
    order: OrderRow;
    items: Array<{ skuCode: string; productName: string; sizeCode: string; qty: number }>;
  }> {
    const trimmed = shipmentIdOrTracking.trim();
    const shipRes = UUID_REGEX.test(trimmed)
      ? await this.db.query<ShipmentRow>(
          'SELECT * FROM shipments WHERE id = $1::uuid OR tracking_code = $2 LIMIT 1',
          [trimmed, trimmed],
        )
      : await this.db.query<ShipmentRow>(
          'SELECT * FROM shipments WHERE tracking_code = $1 LIMIT 1',
          [trimmed],
        );

    const shipment = shipRes.rows[0];
    if (!shipment) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy vận đơn "${shipmentIdOrTracking}".`,
      );
    }

    const [orderRes, shipItemsRes, orderItemsRes] = await Promise.all([
      this.db.query<OrderRow>('SELECT * FROM orders WHERE id = $1 LIMIT 1', [shipment.order_id]),
      this.db
        .query<ShipmentItemRow>(
          'SELECT * FROM shipment_items WHERE shipment_id = $1 ORDER BY id ASC',
          [shipment.id],
        )
        .catch(() => ({ rows: [] as ShipmentItemRow[] })),
      this.db.query<OrderItemRow>(
        'SELECT * FROM order_items WHERE order_id = $1 ORDER BY id ASC',
        [shipment.order_id],
      ),
    ]);

    const order = orderRes.rows[0];
    if (!order) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn hàng gốc của vận đơn "${shipment.tracking_code}".`,
      );
    }

    const oiMap = new Map(orderItemsRes.rows.map((oi) => [oi.id, oi]));
    const items =
      shipItemsRes.rows.length > 0
        ? shipItemsRes.rows.map((si) => {
            const oi = oiMap.get(si.order_item_id);
            return {
              skuCode: si.sku_code ?? oi?.sku_code ?? 'SKU',
              productName: si.product_name ?? oi?.product_name ?? 'TryVibe Fashion Store',
              sizeCode: si.size_code ?? oi?.size_code ?? 'M',
              qty: Number(si.qty),
            };
          })
        : orderItemsRes.rows
            .filter((oi) => Number(oi.qty) - Number(oi.cancelled_qty ?? 0) > 0)
            .map((oi) => ({
              skuCode: oi.sku_code,
              productName: oi.product_name,
              sizeCode: oi.size_code,
              qty: Number(oi.qty) - Number(oi.cancelled_qty ?? 0),
            }));

    return { shipment, order, items };
  }

  async getShipmentQrSvg(shipmentIdOrTracking: string): Promise<ShipmentQrSvgResult> {
    const { shipment, order } = await this.loadShipmentAndOrder(shipmentIdOrTracking);
    const qrPayload = `TRYVIBE|AWB|${shipment.tracking_code}|ORD|${order.order_code}|WH|${shipment.warehouse_code}|COD|${Math.round(Number(shipment.cod_collect_vnd ?? 0))}`;
    const { svg, matrix } = renderIsoQrSvg(qrPayload, {
      cellSize: 6,
      label: `${shipment.carrier} ${shipment.tracking_code}`,
    });
    return {
      shipmentId: shipment.id,
      orderCode: order.order_code,
      trackingCode: shipment.tracking_code,
      qrPayload,
      standard: 'ISO_IEC_18004',
      version: matrix.version,
      moduleCount: matrix.size,
      svg,
      svgDataUrl: `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`,
    };
  }

  async getShipmentLabelPdf(
    shipmentIdOrTracking: string,
    trace: string | TraceContext,
  ): Promise<ShipmentLabelPdfResult> {
    const { shipment, order, items } = await this.loadShipmentAndOrder(shipmentIdOrTracking);
    const origin = await this.resolveWarehouseOriginSafe(shipment.warehouse_code, trace);
    const address = parseJsonValue<ShippingAddressSnapshot>(order.shipping_address_jsonb, {
      recipientName: 'Khách hàng TryVibe Fashion Store',
      phone: order.customer_phone ?? '0900000000',
      provinceName: 'Thành phố Hà Nội',
      districtName: 'Quận Ba Đình',
      wardName: 'Phường Quán Thánh',
      streetLine: '18 Phan Đình Phùng',
    });

    const qrPayload = `TRYVIBE|AWB|${shipment.tracking_code}|ORD|${order.order_code}|WH|${shipment.warehouse_code}|COD|${Math.round(Number(shipment.cod_collect_vnd ?? 0))}`;
    const buffer = buildAwbLabelPdf({
      shipmentId: shipment.id,
      orderCode: order.order_code,
      trackingCode: shipment.tracking_code,
      carrier: shipment.carrier,
      warehouseCode: shipment.warehouse_code,
      warehouseName: origin.warehouseName,
      warehouseAddress: origin.address,
      warehousePhone: origin.phone,
      recipientName: address.recipientName || 'Khách hàng Atelier',
      recipientPhone: address.phone || order.customer_phone || '0900000000',
      recipientAddress: [
        address.streetLine,
        address.wardName,
        address.districtName,
        address.provinceName,
      ]
        .filter(Boolean)
        .join(', '),
      codCollectVnd: Number(shipment.cod_collect_vnd ?? 0),
      weightGrams: Number(shipment.weight_grams ?? 500),
      createdAtIso: toIsoString(shipment.created_at) ?? new Date().toISOString(),
      items,
      qrPayload,
    });

    const safeFileTag = shipment.tracking_code.replace(/[^A-Za-z0-9._-]/g, '_');
    return {
      shipmentId: shipment.id,
      orderCode: order.order_code,
      trackingCode: shipment.tracking_code,
      fileName: `AWB-${safeFileTag}.pdf`,
      buffer,
    };
  }

  async cancelShipmentById(
    shipmentIdOrTracking: string,
    rawBody: unknown,
    actor: OrderActorContext,
  ): Promise<{ shipment: ExtendedShipmentDTO; carrierResult: Record<string, unknown> }> {
    const bodyObj =
      rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : {};
    const reason =
      typeof bodyObj.reason === 'string' && bodyObj.reason.trim().length > 0
        ? bodyObj.reason.trim().slice(0, 300)
        : 'ADMIN_CANCELLED_SHIPMENT';

    const { shipment, order } = await this.loadShipmentAndOrder(shipmentIdOrTracking);
    if (shipment.status === ShipmentStatus.DELIVERED) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `Không thể hủy vận đơn "${shipment.tracking_code}" đã giao thành công.`,
      );
    }

    const carrierResult = await this.shippingRegistry.cancelShipment(shipment.carrier, {
      trackingCode: shipment.tracking_code,
      orderCode: order.order_code,
      reason,
    });

    const prevEvents = parseJsonValue<ShipmentTrackingEventDTO[]>(
      shipment.tracking_events_jsonb,
      [],
    );
    const nowIso = new Date().toISOString();
    const nextEvents: ShipmentTrackingEventDTO[] = [
      ...(Array.isArray(prevEvents) ? prevEvents : []),
      {
        id: `cancel-ship:${shipment.id}:${Date.now()}`,
        shipmentId: shipment.id,
        status: ShipmentStatus.DELIVERY_FAILED,
        providerStatus: 'CANCELLED',
        description: `Hủy vận đơn: ${reason}`,
        occurredAt: nowIso,
      },
    ];

    let updated!: ExtendedShipmentDTO;
    await this.db.transaction(async (tx) => {
      const upd = await tx.query<ShipmentRow>(
        `UPDATE shipments
         SET status = $2,
             cancelled_at = COALESCE(cancelled_at, NOW()),
             cancel_reason = $3,
             tracking_events_jsonb = $4::jsonb,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [shipment.id, ShipmentStatus.DELIVERY_FAILED, reason, JSON.stringify(nextEvents)],
      );
      updated = this.mapShipmentRow(upd.rows[0]!);
      await this.writeOutbox(tx, {
        eventId: `shipment.cancelled:${shipment.id}`,
        eventName: 'shipment.cancelled',
        aggregateType: 'ORDER',
        aggregateId: order.id,
        correlationId: actor.correlationId,
        traceparent: actor.traceparent,
        payload: {
          orderId: order.id,
          orderCode: order.order_code,
          shipmentId: shipment.id,
          trackingCode: shipment.tracking_code,
          carrier: shipment.carrier,
          reason,
          cancelledAt: nowIso,
        },
      });
    });
    this.rabbitmq.notifyOutboxNewEvent?.();

    await this.upstream.emitRealtimeOrderEventNonFatal(
      {
        event: 'order:updated',
        orderId: order.id,
        orderCode: order.order_code,
        status: order.status as OrderStatus,
        shipment: updated,
      },
      actor,
    );

    return {
      shipment: updated,
      carrierResult: carrierResult as unknown as Record<string, unknown>,
    };
  }

  async createReplacementOrderForRma(
    rmaIdOrCode: string,
    rawBody: unknown,
    actor: OrderActorContext,
  ): Promise<CreateReplacementOrderResult> {
    return createReplacementOrderForRmaEngine(
      this.buildEngineContext(),
      rmaIdOrCode,
      rawBody,
      actor,
    );
  }

  async importCodSettlement(
    rawBody: unknown,
    actor: OrderActorContext,
  ): Promise<CodSettlementBatchDTO> {
    return importCodSettlementEngine(this.buildEngineContext(), rawBody, actor);
  }

  async listCodSettlementBatches(filters: {
    carrier?: string;
    status?: string;
    limit?: number;
  }): Promise<CodSettlementBatchDTO[]> {
    return listCodSettlementBatchesEngine(this.db, filters);
  }

  async getCodSettlementBatchById(batchIdOrCode: string): Promise<CodSettlementBatchDTO> {
    return getCodSettlementBatchByIdEngine(this.db, batchIdOrCode);
  }

  async lookupPublicOrder(rawQuery: Record<string, unknown>): Promise<PublicOrderLookupResponse> {
    return lookupPublicOrderEngine(this.buildEngineContext(), rawQuery);
  }

  async getOrderBySignedEmailToken(
    orderCode: string,
    token: string | undefined,
    correlationId?: string,
  ) {
    return getOrderBySignedEmailTokenEngine(this.buildEngineContext(), {
      orderCode,
      token,
      secret: this.config.internalServiceSecret,
      correlationId,
    });
  }

  async createPublicLookupRmaRequest(
    rawBody: unknown,
    actor: Pick<OrderActorContext, 'correlationId' | 'traceparent'>,
  ): Promise<RmaRequestDTO> {
    const bodyObj =
      rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : {};
    const ctx = this.buildEngineContext();
    const { row } = await verifyPublicLookupOrderContact(ctx, {
      orderCode: bodyObj.orderCode,
      contact: bodyObj.contact,
      phone: bodyObj.phone,
      email: bodyObj.email,
    });
    const verifiedActor: OrderActorContext = {
      userId: row.user_id ?? null,
      actorEmail: row.customer_email ?? null,
      guestSessionId: row.guest_session_id ?? null,
      loyaltyTier: null,
      actorRoles: row.user_id ? ['CUSTOMER'] : [],
      isInternal: !row.user_id && !row.guest_session_id,
      correlationId: actor.correlationId,
      traceparent: actor.traceparent,
    };
    return this.createRmaRequest(row.order_code, bodyObj, verifiedActor);
  }

  async getOrderEInvoicePayload(codeOrId: string): Promise<OrderEInvoicePayloadDto> {
    return getOrderEInvoicePayloadEngine(this.buildEngineContext(), codeOrId);
  }

  async requestOrderEInvoice(
    codeOrId: string,
    rawBody: unknown,
    actor: OrderActorContext,
  ): Promise<OrderEInvoicePayloadDto> {
    return requestOrderEInvoiceEngine(this.buildEngineContext(), codeOrId, rawBody, actor);
  }

  private async releaseStage8OrderResourcesNonFatal(
    order: OrderRow,
    reason: string,
    trace: string | TraceContext,
  ): Promise<void> {
    const tasks: Promise<unknown>[] = [];

    if (
      order.shipping_voucher_code &&
      order.shipping_voucher_code !== order.voucher_code &&
      typeof this.upstream.releasePromotionNonFatal === 'function'
    ) {
      tasks.push(
        this.upstream.releasePromotionNonFatal(
          {
            voucherCode: order.shipping_voucher_code,
            orderId: order.id,
            reason,
          },
          trace,
        ),
      );
    }

    const flashReservations = parseJsonValue<FlashSaleReservationResult[]>(
      order.flash_sale_reservation_jsonb,
      [],
    );
    if (
      Array.isArray(flashReservations) &&
      flashReservations.length > 0 &&
      typeof this.upstream.releaseFlashSaleItemsNonFatal === 'function'
    ) {
      tasks.push(
        this.upstream.releaseFlashSaleItemsNonFatal(
          { orderId: order.id, reason },
          trace,
        ),
      );
    }

    const loyaltyPointsUsed = Math.max(0, Math.trunc(Number(order.loyalty_points_used ?? 0)));
    if (
      loyaltyPointsUsed > 0 &&
      order.user_id &&
      typeof this.upstream.clawbackLoyaltyRmaNonFatal === 'function'
    ) {
      tasks.push(
        this.upstream.clawbackLoyaltyRmaNonFatal(
          {
            userId: order.user_id,
            orderId: order.id,
            orderCode: order.order_code,
            points: loyaltyPointsUsed,
            returnRedeemedPoints: true,
            idempotencyKey: `clawback:cancel-return:${order.id}`,
            note: `Hoàn lại ${loyaltyPointsUsed} điểm đã đổi do hủy đơn ${order.order_code} (${reason})`,
          },
          trace,
        ),
      );
    }

    if (
      (order.affiliate_code ||
        (order as OrderRow & { external_creator_handle?: string | null })
          .external_creator_handle) &&
      typeof this.upstream.cancelAffiliateOrderNonFatal === 'function'
    ) {
      tasks.push(
        this.upstream.cancelAffiliateOrderNonFatal(
          {
            orderId: order.id,
            orderCode: order.order_code,
            reason,
          },
          trace,
        ),
      );
    }

    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
  }

  async reorderFromOrder(
    codeOrId: string,
    actor: OrderActorContext,
  ): Promise<ReorderOrderResultDto> {
    const row = await this.loadOrderRowByCodeOrId(codeOrId);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn hàng "${codeOrId}".`,
      );
    }
    this.assertOrderOwnership(row, actor);

    const itemsRes = await this.db.query<OrderItemRow>(
      'SELECT * FROM order_items WHERE order_id = $1 ORDER BY id ASC',
      [row.id],
    );
    const skuIds = Array.from(new Set(itemsRes.rows.map((i) => i.sku_id)));
    const snapshotMap =
      skuIds.length > 0 ? await this.upstream.fetchSkusSnapshot({ skuIds }, actor) : new Map();

    const items: ReorderCartItemDto[] = [];
    const unavailableItems: ReorderOrderResultDto['unavailableItems'] = [];

    for (const oi of itemsRes.rows) {
      const requestedQty = Math.max(1, Number(oi.qty));
      const snap = snapshotMap.get(oi.sku_id) ?? snapshotMap.get(oi.sku_code);
      if (!snap) {
        unavailableItems.push({
          skuId: oi.sku_id,
          skuCode: oi.sku_code,
          productName: oi.product_name,
          sizeCode: oi.size_code,
          requestedQty,
          reason: 'NOT_FOUND',
        });
        continue;
      }
      if (!snap.inStock) {
        unavailableItems.push({
          skuId: snap.skuId,
          skuCode: snap.skuCode,
          productName: snap.productName,
          sizeCode: snap.sizeCode,
          requestedQty,
          reason: 'OUT_OF_STOCK',
        });
        continue;
      }

      const originalPrice = Math.max(0, Math.round(Number(oi.unit_price_vnd)));
      items.push({
        skuId: snap.skuId,
        skuCode: snap.skuCode,
        productId: snap.productId,
        variantId: snap.variantId,
        productName: snap.productName,
        productSlug: snap.productSlug,
        colorName: snap.colorName,
        sizeCode: snap.sizeCode,
        imageUrl: snap.imageUrl ?? oi.image_url,
        qty: requestedQty,
        originalUnitPriceVnd: originalPrice,
        currentUnitPriceVnd: snap.effectivePriceVnd,
        priceChanged: snap.effectivePriceVnd !== originalPrice,
        inStock: true,
      });
    }

    const totalItemsCount = items.reduce((sum, it) => sum + it.qty, 0);
    const estimatedSubtotalVnd = items.reduce(
      (sum, it) => sum + it.currentUnitPriceVnd * it.qty,
      0,
    );

    return {
      sourceOrderId: row.id,
      sourceOrderCode: row.order_code,
      items,
      unavailableItems,
      totalItemsCount,
      estimatedSubtotalVnd,
    };
  }

  async getInternalRfmMetrics(now: Date = new Date()): Promise<InternalRfmMetricsResponseDto> {
    return getInternalRfmMetricsEngine(this.db, now);
  }

  async getInternalAttributionSummary(query: {
    from?: string;
    to?: string;
  } = {}): Promise<InternalAttributionSummaryDto> {
    return getInternalAttributionSummaryEngine(this.db, query);
  }

  // ==========================================================================
  // Stage 8 (Marketing 2.0): KOL Seeding 0 VND Orders & Separate Seeding COGS
  // ==========================================================================

  /**
   * Creates a 0 VND KOL Seeding sample shipment order (`order_channel = 'KOL_SEEDING'`).
   * - Customer charge `grand_total_vnd = 0` & `unit_price_vnd = 0`
   * - Excluded from ALL retail GMV, Net Revenue, BI P&L, RFM, and Retail Attribution queries
   * - Deducts real physical stock via `inventory-warehouse` (`reserveStock` -> `commitReservation` -> `outboundShip`)
   * - Captures authoritative Moving WAC (`unit_cost_snapshot_vnd`) & computes `seedingCogsVnd`
   */
  async createKolSeedingOrder(
    rawBody: unknown,
    idempotencyKey: string | undefined,
    actor: OrderActorContext,
  ): Promise<KolSeedingOrderResult> {
    const input = parseWithZod(CreateKolSeedingOrderSchema, rawBody);
    const cleanIdempotencyKey = (
      idempotencyKey?.trim() || `kol-seeding:${crypto.randomUUID()}`
    ).slice(0, 128);

    const existingByKey = await this.findOrderByIdempotencyKey(cleanIdempotencyKey);
    if (existingByKey) {
      const [hydrated] = await this.hydrateOrders([existingByKey]);
      const seedingCogsVnd = Math.max(0, Math.round(Number(existingByKey.seeding_cogs_vnd ?? 0)));
      return {
        ...hydrated,
        order: hydrated,
        orderId: hydrated.id,
        campaignId: hydrated.campaignId ?? null,
        seedingAffiliateId: hydrated.seedingAffiliateId ?? null,
        seedingCogsVnd,
        paymentIntent: null,
        idempotentReplay: true,
      };
    }

    const staffId = actor.userId && UUID_REGEX.test(actor.userId) ? actor.userId : null;
    const staffActorLabel = actor.actorEmail ?? actor.userId ?? 'marketing-seeding';
    const campaignId =
      input.campaignId && UUID_REGEX.test(input.campaignId) ? input.campaignId : null;
    const seedingAffiliateId =
      (input.seedingAffiliateId && UUID_REGEX.test(input.seedingAffiliateId)
        ? input.seedingAffiliateId
        : null) ??
      (input.affiliateId && UUID_REGEX.test(input.affiliateId) ? input.affiliateId : null);
    const normalizedAffiliateCode = input.affiliateCode?.trim()
      ? input.affiliateCode.trim().toUpperCase().slice(0, 40)
      : null;
    const targetUserId =
      (input.customerId && UUID_REGEX.test(input.customerId) ? input.customerId : null) ??
      (input.userId && UUID_REGEX.test(input.userId) ? input.userId : null);

    // Merge duplicate SKU lines cleanly
    const mergedMap = new Map<string, { skuId: string; qty: number; warehouseCode: string | null }>();
    for (const item of input.items) {
      const wh = item.warehouseCode?.trim().toUpperCase() || null;
      const key = `${item.skuId.trim()}::${wh ?? ''}`;
      const prev = mergedMap.get(key);
      if (prev) {
        prev.qty += item.qty;
      } else {
        mergedMap.set(key, { skuId: item.skuId.trim(), qty: item.qty, warehouseCode: wh });
      }
    }
    const mergedItems = Array.from(mergedMap.values());
    const skuIds = Array.from(new Set(mergedItems.map((i) => i.skuId)));
    const snapshotMap = await this.upstream.fetchSkusSnapshot({ skuIds }, actor);

    const resolvedLines: Array<{
      skuId: string;
      qty: number;
      warehouseCode: string | null;
      snap: CatalogSkuSnapshot;
    }> = [];

    for (const line of mergedItems) {
      const snap = snapshotMap.get(line.skuId);
      if (!snap) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          `SKU "${line.skuId}" không tồn tại trong hệ thống danh mục.`,
          { skuId: line.skuId },
        );
      }
      resolvedLines.push({
        skuId: snap.skuId,
        qty: line.qty,
        warehouseCode:
          line.warehouseCode ?? input.preferredWarehouseCode?.trim().toUpperCase() ?? null,
        snap,
      });
    }

    const recipientName =
      input.shippingAddress?.recipientName?.trim() ||
      input.recipientName?.trim() ||
      input.customerName?.trim() ||
      (normalizedAffiliateCode ? `KOL ${normalizedAffiliateCode}` : 'KOL Seeding TryVibe');
    const recipientPhone =
      input.shippingAddress?.phone?.trim() ||
      input.phone?.trim() ||
      input.customerPhone?.trim() ||
      '0900000000';
    const shippingAddress: ShippingAddressSnapshot = input.shippingAddress
      ? {
          recipientName: input.shippingAddress.recipientName,
          phone: input.shippingAddress.phone,
          provinceCode: input.shippingAddress.provinceCode ?? '01',
          provinceName: input.shippingAddress.provinceName,
          districtCode: input.shippingAddress.districtCode ?? '001',
          districtName: input.shippingAddress.districtName,
          wardCode: input.shippingAddress.wardCode ?? '00013',
          wardName: input.shippingAddress.wardName,
          streetLine: input.shippingAddress.streetLine,
        }
      : {
          recipientName,
          phone: recipientPhone,
          provinceCode: '01',
          provinceName: 'Thành phố Hà Nội',
          districtCode: '001',
          districtName: 'Quận Ba Đình',
          wardCode: '00013',
          wardName: 'Phường Quán Thánh',
          streetLine: 'Xuất mẫu tặng KOL · TryVibe Fashion Store',
        };

    const orderId = crypto.randomUUID();
    const orderCode = generateOrderCode('SEED');
    const initialExpiresAt = new Date(Date.now() + this.config.reservationTtlSeconds * 1000);
    const insertedItemIds: string[] = [];

    await this.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO orders (
           id, order_code, idempotency_key, user_id, guest_session_id,
           customer_email, customer_phone, status,
           order_channel, campaign_id, seeding_affiliate_id, seeding_cogs_vnd,
           created_by_staff_id, edit_version, internal_note,
           subtotal_vnd, combo_discount_vnd, voucher_discount_vnd, voucher_code,
           shipping_voucher_code, loyalty_points_used, loyalty_discount_vnd, shipping_discount_vnd,
           packaging_fee_vnd, shipping_fee_vnd, deposit_required_vnd, grand_total_vnd,
           payment_method, shipping_method,
           shipping_address_jsonb,
           reservation_id, reservation_expires_at, late_payment_refunded,
           affiliate_code,
           created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, NULL,
           $5, $6, $7,
           'KOL_SEEDING', $8::uuid, $9::uuid, 0,
           $10, 1, $11,
           0, 0, 0, NULL,
           NULL, 0, 0, 0,
           0, 0, 0, 0,
           $12, $13,
           $14::jsonb,
           NULL, $15::timestamptz, FALSE,
           $16,
           NOW(), NOW()
         )`,
        [
          orderId,
          orderCode,
          cleanIdempotencyKey,
          targetUserId,
          input.customerEmail?.trim() || null,
          recipientPhone,
          OrderStatus.PENDING_RESERVATION,
          campaignId,
          seedingAffiliateId,
          staffId,
          input.staffNote?.trim() || 'Đơn tặng mẫu KOL Seeding 0₫',
          PaymentMethod.CASH,
          input.shippingMethod,
          JSON.stringify(shippingAddress),
          initialExpiresAt.toISOString(),
          normalizedAffiliateCode,
        ],
      );

      const seedingItemRows: OrderItemBatchInsertRow[] = resolvedLines.map((line) => {
        const oiId = crypto.randomUUID();
        insertedItemIds.push(oiId);
        return {
          id: oiId,
          productId: line.snap.productId,
          variantId: line.snap.variantId,
          skuId: line.snap.skuId,
          skuCode: line.snap.skuCode,
          productName: line.snap.productName,
          colorName: line.snap.colorName,
          sizeCode: line.snap.sizeCode,
          imageUrl: line.snap.imageUrl,
          unitPriceVnd: 0,
          allocatedDiscountVnd: 0,
          netRefundableUnitVnd: 0,
          qty: line.qty,
          bundleGroupId: null,
          isReturnable: false,
          assignedWarehouseCode: line.warehouseCode,
        };
      });
      await batchInsertOrderItems(tx, orderId, seedingItemRows);
    });

    const defaultPrefWh =
      input.preferredWarehouseCode?.trim().toUpperCase() ??
      resolvedLines.find((l) => l.warehouseCode)?.warehouseCode ??
      (isHcmProvince(shippingAddress.provinceName || '') ? 'HCM_SHOWROOM' : 'HN_ATELIER');

    // Reserve + Commit real stock via inventory-warehouse
    let reservation;
    try {
      reservation = await this.upstream.reserveStock(
        {
          referenceId: orderId,
          reservationType: 'CHECKOUT',
          items: resolvedLines.map((l) => ({ skuId: l.skuId, qty: l.qty })),
          preferredWarehouseCode: defaultPrefWh,
          ttlSeconds: this.config.reservationTtlSeconds,
          idempotencyKey: `kol-seeding-res:${orderId}`,
        },
        actor,
      );
    } catch (error: unknown) {
      const nextFailStatus =
        error instanceof ApiDomainException && error.getStatus() === HttpStatus.CONFLICT
          ? OrderStatus.FAILED_OUT_OF_STOCK
          : OrderStatus.CANCELLED;
      await this.db.query(
        `UPDATE orders SET status = $2, cancelled_at = NOW(), cancel_reason = 'KOL_SEEDING_RESERVATION_FAILED', updated_at = NOW() WHERE id = $1`,
        [orderId, nextFailStatus],
      );
      throw error;
    }

    await this.assignReservedWarehousesByItemIds(
      resolvedLines,
      reservation.items,
      defaultPrefWh,
      insertedItemIds,
    );

    try {
      await this.upstream.commitReservation(orderId, reservation.reservationId, actor);
    } catch (error: unknown) {
      await this.upstream.releaseReservationNonFatal(
        orderId,
        'CANCEL_RELEASE',
        reservation.reservationId,
        actor,
      );
      await this.db.query(
        `UPDATE orders SET status = $2, cancelled_at = NOW(), cancel_reason = 'KOL_SEEDING_COMMIT_FAILED', updated_at = NOW() WHERE id = $1`,
        [orderId, OrderStatus.CANCELLED],
      );
      throw error;
    }

    const createdShipments = await this.db.transaction(async (tx) => {
      const orderUpd = await tx.query<OrderRow>(
        `UPDATE orders
         SET status = $2,
             reservation_id = $3,
             reservation_expires_at = $4::timestamptz,
             paid_at = COALESCE(paid_at, NOW()),
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [
          orderId,
          OrderStatus.CONFIRMED,
          reservation.reservationId,
          reservation.expiresAt || initialExpiresAt.toISOString(),
        ],
      );
      return this.ensureShipmentsForOrder(tx, orderUpd.rows[0]!, defaultPrefWh);
    });

    // Deduct physical stock (OUTBOUND_SHIP) and freeze authoritative Moving WAC snapshot!
    const primaryShip = createdShipments[0];
    const { updates: seedingCogsUpdates, totalCogsVnd: seedingCogsVnd } =
      await this.executeImmediateOutboundCogs({
        orderId,
        orderCode,
        shipmentId: primaryShip?.id,
        warehouseCode: primaryShip?.warehouseCode ?? defaultPrefWh,
        idempotencyKey: `outbound-ship:seeding:${orderId}:${primaryShip?.id ?? 'default'}`,
        actorId: staffActorLabel,
        actor,
      });
    const finalStatus = input.markShippedImmediately ? OrderStatus.SHIPPED : OrderStatus.CONFIRMED;

    await this.db.transaction(async (tx) => {
      await batchFreezeOrderItemCogs(tx, seedingCogsUpdates);

      if (input.markShippedImmediately) {
        await tx.query(
          `UPDATE shipments SET status = $2, updated_at = NOW() WHERE order_id = $1 AND cancelled_at IS NULL`,
          [orderId, ShipmentStatus.IN_TRANSIT],
        );
      }

      await tx.query(
        `UPDATE orders
         SET status = $2,
             seeding_cogs_vnd = $3,
             updated_at = NOW()
         WHERE id = $1`,
        [orderId, finalStatus, seedingCogsVnd],
      );

      await this.writeOutbox(tx, {
        eventId: `order.kol_seeding_created:${orderId}`,
        eventName: 'order.kol_seeding_created',
        aggregateType: 'ORDER',
        aggregateId: orderId,
        correlationId: actor.correlationId,
        traceparent: actor.traceparent,
        payload: {
          orderId,
          orderCode,
          orderChannel: KOL_SEEDING_CHANNEL,
          campaignId,
          seedingAffiliateId,
          affiliateCode: normalizedAffiliateCode,
          grandTotalVnd: 0,
          seedingCogsVnd,
          createdByStaffId: staffId,
        },
      });
    });

    const hydrated = await this.loadAndHydrateOrderById(orderId);
    return {
      ...hydrated,
      order: hydrated,
      orderId: hydrated.id,
      campaignId: hydrated.campaignId ?? campaignId,
      seedingAffiliateId: hydrated.seedingAffiliateId ?? seedingAffiliateId,
      seedingCogsVnd,
      paymentIntent: null,
      idempotentReplay: false,
    };
  }

  async getKolSeedingSummary(query: {
    campaignId?: string;
    affiliateId?: string;
    affiliateCode?: string;
    from?: string;
    to?: string;
  } = {}): Promise<KolSeedingSummaryDto> {
    return getKolSeedingSummaryEngine(this.db, query);
  }

  private async fetchWarehousesSafe(trace: string | TraceContext): Promise<WarehouseDirectoryItem[]> {
    if (typeof this.upstream.fetchWarehouses === 'function') {
      return this.upstream.fetchWarehouses(trace);
    }
    return [];
  }

  private async resolveWarehouseOriginSafe(
    warehouseCode: string | null | undefined,
    trace: string | TraceContext,
  ): Promise<OriginWarehouseAddress> {
    if (typeof this.upstream.resolveWarehouseOrigin === 'function') {
      return this.upstream.resolveWarehouseOrigin(warehouseCode, trace);
    }
    const normalized = (warehouseCode ?? 'HN_ATELIER').trim().toUpperCase();
    const isHcm =
      normalized.includes('HCM') || normalized.includes('SG') || normalized.includes('SOUTH');
    if (isHcm) {
      return {
        warehouseCode: normalized,
        warehouseName: 'TryVibe Fashion Store Showroom HCM',
        phone: '0901888688',
        provinceName: 'Thành phố Hồ Chí Minh',
        districtName: 'Quận 1',
        wardName: 'Phường Bến Nghé',
        address: '42 Đồng Khởi, Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
        provinceCode: '79',
        districtCode: '760',
      };
    }
    return {
      warehouseCode: normalized || 'HN_ATELIER',
      warehouseName: 'TryVibe Fashion Store Hà Nội',
      phone: '0901666888',
      provinceName: 'Thành phố Hà Nội',
      districtName: 'Quận Ba Đình',
      wardName: 'Phường Quán Thánh',
      address: '18 Phan Đình Phùng, Phường Quán Thánh, Quận Ba Đình, Hà Nội',
      provinceCode: '01',
      districtCode: '001',
    };
  }

  async resolveOrderTransferReference(rawInput: {
    query?: string;
    q?: string;
    reference?: string;
    orderCode?: string;
    receiptNumber?: string;
    transferContent?: string;
    customerId?: string;
  }): Promise<OrderTransferReferenceResolveResponse> {
    return resolveOrderTransferReferenceEngine(this.db, rawInput);
  }

  async mirrorExternalOrder(rawBody: unknown): Promise<MirroredExternalOrderSummary> {
    return mirrorExternalOrderEngine(this.buildEngineContext(), rawBody);
  }

  async lookupInternalOrdersByExternalSn(rawQuery: {
    externalOrderSn?: string;
    orderChannel?: string;
    externalBuyerHash?: string;
    userId?: string;
    limit?: number;
  }): Promise<{
    matched: boolean;
    order: ExtendedOrderDTO | null;
    orders: ExtendedOrderDTO[];
  }> {
    return lookupInternalOrdersByExternalSnEngine(this.buildEngineContext(), rawQuery);
  }
}
