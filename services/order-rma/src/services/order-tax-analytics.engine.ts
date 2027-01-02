import { HttpStatus } from '@nestjs/common';
import {
  AdminOrdersRmaKpiCountsDtoSchema,
  BuyerVatInfoSchema,
  BuyerVatType,
  CustomerRequestEInvoiceSchema,
  ErrorCode,
  OrderChannel,
  OrderStatus,
  PnlWaterfallQuerySchema,
  validateVietnamTaxCode,
  type AdminOrdersRmaKpiCountsDto,
  type BuyerVatInfo,
  type PnlWaterfallDailyPointDto,
  type PnlWaterfallResponse,
  type PnlWaterfallTopSkuDto,
  type ShippingAddressSnapshot,
} from '@atelier/contracts';
import { ApiDomainException, parseWithZod } from '../common/api-exception';
import type { OrderRmaConfig } from '../config/env';
import {
  EXCLUDE_KOL_SEEDING_O_SQL,
  EXCLUDE_KOL_SEEDING_SQL,
  parseJsonValue,
  RequestOrderEInvoiceWrapperSchema,
  toIsoString,
  UUID_REGEX,
  VALID_PNL_ORDER_STATUSES,
  type ExtendedOrderDTO,
  type InternalAttributionBucketDto,
  type InternalAttributionSummaryDto,
  type InternalRfmMetricItemDto,
  type InternalRfmMetricsResponseDto,
  type KolSeedingSummaryDto,
  type OrderActorContext,
  type OrderEInvoicePayloadDto,
  type OrderEInvoicePayloadItemDto,
  type OrderOpsMetricsDto,
  type OrderOpsMetricsProductItem,
  type OrderRmaEngineContext,
  type OrderRow,
} from './order-rma.types';

export function computeVatRequestDeadline(
  config: OrderRmaConfig,
  fromDate: Date = new Date(),
): Date {
  const hours =
    typeof config.einvoiceRequestWindowHours === 'number' &&
    Number.isFinite(config.einvoiceRequestWindowHours) &&
    config.einvoiceRequestWindowHours >= 1
      ? config.einvoiceRequestWindowHours
      : 24;
  return new Date(fromDate.getTime() + hours * 3_600_000);
}

export function validateOrderBuyerVatInfo(
  vatInvoiceRequested: boolean | undefined,
  rawBuyerVatInfo: unknown,
  defaults: {
    fullName?: string | null;
    address?: string | null;
    email?: string | null;
  },
): { vatInvoiceRequested: boolean; buyerVatInfo: BuyerVatInfo | null } {
  if (vatInvoiceRequested !== true) {
    return { vatInvoiceRequested: false, buyerVatInfo: null };
  }

  if (!rawBuyerVatInfo || typeof rawBuyerVatInfo !== 'object' || Array.isArray(rawBuyerVatInfo)) {
    throw new ApiDomainException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      'Vui lòng cung cấp đầy đủ thông tin xuất hóa đơn VAT (buyerVatInfo) khi yêu cầu xuất hóa đơn.',
    );
  }

  const parsed = parseWithZod(BuyerVatInfoSchema, rawBuyerVatInfo);
  const rawTaxCode = parsed.taxCode?.trim() ?? '';
  let normalizedTaxCode: string | null = null;

  if (parsed.buyerType === BuyerVatType.CORPORATE) {
    const mstCheck = validateVietnamTaxCode(rawTaxCode);
    if (!mstCheck.valid) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        mstCheck.error ?? 'Mã số thuế Việt Nam không hợp lệ.',
        { field: 'taxCode', taxCode: rawTaxCode },
      );
    }
    if (!parsed.companyName || parsed.companyName.trim().length < 2) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Doanh nghiệp bắt buộc nhập tên công ty trên hóa đơn VAT.',
        { field: 'companyName' },
      );
    }
    normalizedTaxCode = mstCheck.normalized;
  } else if (rawTaxCode.length > 0) {
    const mstCheck = validateVietnamTaxCode(rawTaxCode);
    if (!mstCheck.valid) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        mstCheck.error ?? 'Mã số thuế cá nhân không hợp lệ.',
        { field: 'taxCode', taxCode: rawTaxCode },
      );
    }
    normalizedTaxCode = mstCheck.normalized;
  }

  const normalized: BuyerVatInfo = {
    buyerType: parsed.buyerType,
    taxCode: normalizedTaxCode,
    companyName: parsed.companyName?.trim() || null,
    fullName: parsed.fullName?.trim() || defaults.fullName?.trim() || null,
    taxAddress: parsed.taxAddress?.trim() || defaults.address?.trim() || null,
    invoiceEmail: parsed.invoiceEmail?.trim() || defaults.email?.trim() || null,
  };

  return {
    vatInvoiceRequested: true,
    buyerVatInfo: normalized,
  };
}

export function buildOrderEInvoicePayload(order: ExtendedOrderDTO): OrderEInvoicePayloadDto {
  const loyaltyPointsUsed = Math.max(0, Math.trunc(Number(order.loyaltyPointsUsed ?? 0)));
  const loyaltyDiscountVnd = Math.max(0, Math.round(Number(order.loyaltyDiscountVnd ?? 0)));
  const shippingDiscountVnd = Math.max(0, Math.round(Number(order.shippingDiscountVnd ?? 0)));
  const totalDiscountVnd = order.comboDiscountVnd + order.voucherDiscountVnd + loyaltyDiscountVnd;

  const rawItems: OrderEInvoicePayloadItemDto[] = order.items.map((item) => {
    const cancelledQty = Math.max(0, item.cancelledQty ?? 0);
    const activeQty = Math.max(0, item.qty - cancelledQty);
    const grossLineTotalVnd = item.unitPriceVnd * activeQty;
    const allocatedDiscountVnd =
      item.qty > 0
        ? Math.min(
            grossLineTotalVnd,
            Math.round((item.allocatedDiscountVnd * activeQty) / item.qty),
          )
        : 0;
    const netLineTotalVnd = Math.max(0, grossLineTotalVnd - allocatedDiscountVnd);
    return {
      orderItemId: item.id,
      productId: item.productId,
      variantId: item.variantId,
      skuId: item.skuId,
      skuCode: item.skuCode,
      itemName: `${item.productName} (${item.colorName} - Size ${item.sizeCode})`,
      productName: item.productName,
      colorName: item.colorName,
      sizeCode: item.sizeCode,
      unit: 'Chiếc',
      qty: item.qty,
      cancelledQty,
      activeQty,
      unitPriceVnd: item.unitPriceVnd,
      grossLineTotalVnd,
      allocatedDiscountVnd,
      netLineTotalVnd,
      netRefundableUnitVnd: item.netRefundableUnitVnd,
    };
  });

  const activeGrossSum = rawItems.reduce((sum, it) => sum + it.grossLineTotalVnd, 0);
  const targetNetMerchVnd = Math.max(
    0,
    order.grandTotalVnd - order.packagingFeeVnd - order.shippingFeeVnd,
  );
  const expectedActiveDiscountVnd = Math.max(
    0,
    Math.min(activeGrossSum, activeGrossSum - targetNetMerchVnd),
  );
  let currentAllocatedSum = rawItems.reduce((sum, it) => sum + it.allocatedDiscountVnd, 0);
  let drift = expectedActiveDiscountVnd - currentAllocatedSum;

  if (drift !== 0 && rawItems.length > 0) {
    const sortedIndices = rawItems
      .map((it, idx) => ({ idx, gross: it.grossLineTotalVnd }))
      .sort((a, b) => b.gross - a.gross)
      .map((e) => e.idx);
    for (const idx of sortedIndices) {
      if (drift === 0) break;
      const it = rawItems[idx]!;
      if (drift > 0) {
        const headroom = it.grossLineTotalVnd - it.allocatedDiscountVnd;
        const add = Math.min(headroom, drift);
        if (add > 0) {
          it.allocatedDiscountVnd += add;
          it.netLineTotalVnd = Math.max(0, it.grossLineTotalVnd - it.allocatedDiscountVnd);
          drift -= add;
        }
      } else {
        const reducible = it.allocatedDiscountVnd;
        const sub = Math.min(reducible, Math.abs(drift));
        if (sub > 0) {
          it.allocatedDiscountVnd -= sub;
          it.netLineTotalVnd = Math.max(0, it.grossLineTotalVnd - it.allocatedDiscountVnd);
          drift += sub;
        }
      }
    }
    currentAllocatedSum = rawItems.reduce((sum, it) => sum + it.allocatedDiscountVnd, 0);
  }

  const effectiveTotalDiscountVnd = rawItems.every((it) => it.cancelledQty === 0)
    ? totalDiscountVnd
    : currentAllocatedSum;

  return {
    orderId: order.id,
    orderCode: order.orderCode,
    status: order.status,
    orderChannel: order.orderChannel ?? OrderChannel.STOREFRONT,
    paymentMethod: order.paymentMethod,
    shippingMethod: order.shippingMethod,
    customerId: order.userId,
    customerEmail: order.customerEmail,
    customerPhone: order.customerPhone ?? order.shippingAddress.phone ?? null,
    customerName:
      order.buyerVatInfo?.fullName || order.shippingAddress.recipientName || 'Khách lẻ',
    shippingAddress: order.shippingAddress,
    subtotalVnd: order.subtotalVnd,
    comboDiscountVnd: order.comboDiscountVnd,
    voucherDiscountVnd: order.voucherDiscountVnd,
    loyaltyPointsUsed,
    loyaltyDiscountVnd,
    shippingDiscountVnd,
    totalDiscountVnd: effectiveTotalDiscountVnd,
    packagingFeeVnd: order.packagingFeeVnd,
    shippingFeeVnd: order.shippingFeeVnd,
    grandTotalVnd: order.grandTotalVnd,
    paidAt: order.paidAt,
    deliveredAt: order.deliveredAt,
    createdAt: order.createdAt,
    vatInvoiceRequested: order.vatInvoiceRequested,
    vatRequestDeadlineAt: order.vatRequestDeadlineAt,
    buyerVatInfo: order.buyerVatInfo,
    items: rawItems,
  };
}

export async function getOrderEInvoicePayloadEngine(
  ctx: Pick<OrderRmaEngineContext, 'loadOrderRowByCodeOrId' | 'hydrateOrders'>,
  codeOrId: string,
): Promise<OrderEInvoicePayloadDto> {
  const row = await ctx.loadOrderRowByCodeOrId(codeOrId);
  if (!row) {
    throw new ApiDomainException(
      HttpStatus.NOT_FOUND,
      ErrorCode.NOT_FOUND,
      `Không tìm thấy đơn hàng "${codeOrId}".`,
    );
  }
  const [hydrated] = await ctx.hydrateOrders([row]);
  return buildOrderEInvoicePayload(hydrated!);
}

export async function requestOrderEInvoiceEngine(
  ctx: Pick<
    OrderRmaEngineContext,
    'config' | 'db' | 'loadOrderRowByCodeOrId' | 'hydrateOrders' | 'assertOrderOwnership'
  >,
  codeOrId: string,
  rawBody: unknown,
  actor: OrderActorContext,
): Promise<OrderEInvoicePayloadDto> {
  const row = await ctx.loadOrderRowByCodeOrId(codeOrId);
  if (!row) {
    throw new ApiDomainException(
      HttpStatus.NOT_FOUND,
      ErrorCode.NOT_FOUND,
      `Không tìm thấy đơn hàng "${codeOrId}".`,
    );
  }

  ctx.assertOrderOwnership(row, actor);

  if (row.status === OrderStatus.CANCELLED || row.status === OrderStatus.FAILED_OUT_OF_STOCK) {
    throw new ApiDomainException(
      HttpStatus.CONFLICT,
      ErrorCode.CONFLICT,
      `Không thể yêu cầu xuất hóa đơn VAT cho đơn hàng ở trạng thái ${row.status}.`,
      { orderCode: row.order_code, status: row.status },
    );
  }

  const isAdmin =
    actor.isInternal ||
    actor.actorRoles.includes('SUPER_ADMIN') ||
    actor.actorRoles.includes('ORDER_STAFF');

  const createdAtDate = new Date(row.created_at);
  const effectiveDeadline = row.vat_request_deadline_at
    ? new Date(row.vat_request_deadline_at)
    : computeVatRequestDeadline(
        ctx.config,
        Number.isNaN(createdAtDate.getTime()) ? new Date() : createdAtDate,
      );

  const bodyRecord =
    rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
      ? (rawBody as Record<string, unknown>)
      : {};
  const adminOverride = isAdmin && bodyRecord.adminOverride !== false;

  if (
    !adminOverride &&
    Number.isFinite(effectiveDeadline.getTime()) &&
    Date.now() > effectiveDeadline.getTime()
  ) {
    throw new ApiDomainException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      'Đã quá thời hạn yêu cầu xuất hóa đơn VAT (24 giờ kể từ lúc đặt hàng). Vui lòng liên hệ CSKH hoặc quản trị viên để được hỗ trợ.',
      {
        orderCode: row.order_code,
        vatRequestDeadlineAt: effectiveDeadline.toISOString(),
      },
    );
  }

  let rawBuyerInfo: unknown;
  if ('buyerVatInfo' in bodyRecord && bodyRecord.buyerVatInfo !== undefined) {
    const wrapped = parseWithZod(RequestOrderEInvoiceWrapperSchema, bodyRecord);
    rawBuyerInfo = wrapped.buyerVatInfo;
  } else {
    const flat = parseWithZod(CustomerRequestEInvoiceSchema, rawBody);
    rawBuyerInfo = {
      buyerType: flat.buyerType,
      taxCode: flat.taxCode ?? null,
      companyName: flat.companyName ?? null,
      fullName: flat.fullName ?? null,
      taxAddress: flat.taxAddress ?? null,
      invoiceEmail: flat.invoiceEmail ?? null,
    };
  }

  const shippingAddress = parseJsonValue<ShippingAddressSnapshot>(row.shipping_address_jsonb, {
    recipientName: '',
    phone: row.customer_phone ?? '',
    provinceName: '',
    districtName: '',
    wardName: '',
    streetLine: '',
  });
  const fallbackAddress = [
    shippingAddress.streetLine,
    shippingAddress.wardName,
    shippingAddress.districtName,
    shippingAddress.provinceName,
  ]
    .filter(Boolean)
    .join(', ');

  const validated = validateOrderBuyerVatInfo(true, rawBuyerInfo, {
    fullName: shippingAddress.recipientName,
    address: fallbackAddress,
    email: row.customer_email,
  });

  const updatedRes = await ctx.db.query<OrderRow>(
    `UPDATE orders
     SET vat_invoice_requested = TRUE,
         buyer_vat_info_jsonb = $2::jsonb,
         vat_request_deadline_at = COALESCE(vat_request_deadline_at, $3::timestamptz),
         updated_at = NOW()
     WHERE id = $1
     RETURNING *`,
    [row.id, JSON.stringify(validated.buyerVatInfo), effectiveDeadline.toISOString()],
  );

  const updatedRow = updatedRes.rows[0] ?? row;
  const [hydrated] = await ctx.hydrateOrders([updatedRow]);
  return buildOrderEInvoicePayload(hydrated!);
}

export async function getOrderOpsMetricsEngine(
  db: OrderRmaEngineContext['db'],
): Promise<OrderOpsMetricsDto> {
  const [orderAggRes, rmaAggRes, orderedTotalRes, byProductRes] = await Promise.all([
    db.query<{
      total_orders: string | number;
      confirmed_paid_orders: string | number;
      delivered_orders: string | number;
      late_payment_alerts_count: string | number;
      total_revenue_vnd: string | number;
    }>(
      `SELECT
         COUNT(*)::int AS total_orders,
         COALESCE(SUM(CASE WHEN status IN ('CONFIRMED', 'PACKING', 'SHIPPED', 'DELIVERED', 'COMPLETED') THEN 1 ELSE 0 END), 0)::int AS confirmed_paid_orders,
         COALESCE(SUM(CASE WHEN status IN ('DELIVERED', 'COMPLETED') THEN 1 ELSE 0 END), 0)::int AS delivered_orders,
         COALESCE(SUM(CASE WHEN status = 'LATE_PAYMENT_NEEDS_REFUND' OR late_payment_refunded = TRUE THEN 1 ELSE 0 END), 0)::int AS late_payment_alerts_count,
         COALESCE(SUM(CASE WHEN status IN ('CONFIRMED', 'PACKING', 'SHIPPED', 'DELIVERED', 'COMPLETED') THEN grand_total_vnd ELSE 0 END), 0)::bigint AS total_revenue_vnd
       FROM orders
       WHERE ${EXCLUDE_KOL_SEEDING_SQL}`,
    ),
    db.query<{
      total_rma_count: string | number;
      size_exchange_count: string | number;
    }>(
      `SELECT
         COUNT(*)::int AS total_rma_count,
         COALESCE(SUM(CASE WHEN rma_type = 'SIZE_EXCHANGE' THEN 1 ELSE 0 END), 0)::int AS size_exchange_count
       FROM rma_requests`,
    ),
    db.query<{ total_ordered_qty: string | number }>(
      `SELECT COALESCE(SUM(oi.qty), 0)::int AS total_ordered_qty
       FROM order_items oi
       JOIN orders o ON o.id = oi.order_id
       WHERE o.status IN ('CONFIRMED', 'PACKING', 'SHIPPED', 'DELIVERED', 'COMPLETED')
         AND ${EXCLUDE_KOL_SEEDING_O_SQL}`,
    ),
    db.query<{
      product_id: string;
      product_name: string | null;
      total_ordered: string | number;
      rma_count: string | number;
      size_exchange_count: string | number;
    }>(
      `WITH ordered_agg AS (
         SELECT
           oi.product_id,
           MAX(oi.product_name) AS product_name,
           COALESCE(SUM(oi.qty), 0)::int AS total_ordered
         FROM order_items oi
         JOIN orders o ON o.id = oi.order_id
         WHERE o.status IN ('CONFIRMED', 'PACKING', 'SHIPPED', 'DELIVERED', 'COMPLETED')
           AND ${EXCLUDE_KOL_SEEDING_O_SQL}
         GROUP BY oi.product_id
       ),
       rma_agg AS (
         SELECT
           ri.product_id,
           COUNT(DISTINCT ri.rma_id)::int AS rma_count,
           COUNT(DISTINCT CASE WHEN r.rma_type = 'SIZE_EXCHANGE' THEN ri.rma_id END)::int AS size_exchange_count
         FROM rma_items ri
         JOIN rma_requests r ON r.id = ri.rma_id
         GROUP BY ri.product_id
       )
       SELECT
         COALESCE(o.product_id, r.product_id) AS product_id,
         COALESCE(o.product_name, 'Sản phẩm TryVibe Fashion Store') AS product_name,
         COALESCE(o.total_ordered, 0)::int AS total_ordered,
         COALESCE(r.rma_count, 0)::int AS rma_count,
         COALESCE(r.size_exchange_count, 0)::int AS size_exchange_count
       FROM ordered_agg o
       FULL OUTER JOIN rma_agg r ON r.product_id = o.product_id
       ORDER BY COALESCE(r.rma_count, 0) DESC, COALESCE(o.total_ordered, 0) DESC
       LIMIT 20`,
    ),
  ]);

  const orderAgg = orderAggRes.rows[0];
  const rmaAgg = rmaAggRes.rows[0];
  const totalOrderedAll = Number(orderedTotalRes.rows[0]?.total_ordered_qty ?? 0);
  const totalRmaCount = Number(rmaAgg?.total_rma_count ?? 0);
  const sizeExchangeCount = Number(rmaAgg?.size_exchange_count ?? 0);

  const sizeExchangeRatePct =
    sizeExchangeCount === 0
      ? 0
      : Math.min(
          100,
          Math.round(
            (sizeExchangeCount / Math.max(totalOrderedAll, sizeExchangeCount, 1)) * 10000,
          ) / 100,
        );

  const rmaByProduct: OrderOpsMetricsProductItem[] = byProductRes.rows.map((row) => {
    const totalOrdered = Number(row.total_ordered ?? 0);
    const rmaCount = Number(row.rma_count ?? 0);
    const prodSizeExch = Number(row.size_exchange_count ?? 0);
    const prodRatePct =
      prodSizeExch === 0
        ? 0
        : Math.min(
            100,
            Math.round((prodSizeExch / Math.max(totalOrdered, prodSizeExch, 1)) * 10000) / 100,
          );
    return {
      productId: row.product_id,
      productName: row.product_name ?? 'Sản phẩm TryVibe Fashion Store',
      totalOrdered,
      rmaCount,
      sizeExchangeRatePct: prodRatePct,
    };
  });

  return {
    totalOrders: Number(orderAgg?.total_orders ?? 0),
    confirmedPaidOrders: Number(orderAgg?.confirmed_paid_orders ?? 0),
    deliveredOrders: Number(orderAgg?.delivered_orders ?? 0),
    latePaymentAlertsCount: Number(orderAgg?.late_payment_alerts_count ?? 0),
    totalRevenueVnd: Number(orderAgg?.total_revenue_vnd ?? 0),
    totalRmaCount,
    sizeExchangeRatePct,
    rmaByProduct,
  };
}

export async function getAdminKpiCountsEngine(
  db: OrderRmaEngineContext['db'],
): Promise<AdminOrdersRmaKpiCountsDto> {
  const res = await db.query<{
    total_orders: string | number;
    pending_orders: string | number;
    shipping_orders: string | number;
    completed_orders: string | number;
    cancelled_orders: string | number;
    late_payment_alerts: string | number;
    total_revenue_vnd: string | number;
    total_rmas: string | number;
    pending_rmas: string | number;
    approved_rmas: string | number;
    completed_rmas: string | number;
    rejected_rmas: string | number;
  }>(
    `WITH ord_kpi AS (
       SELECT
         COUNT(*)::int AS total_orders,
         COUNT(*) FILTER (
           WHERE status IN (
             'PENDING_RESERVATION',
             'AWAITING_PAYMENT',
             'CONFIRMED',
             'PACKING',
             'LATE_PAYMENT_NEEDS_REFUND'
           )
         )::int AS pending_orders,
         COUNT(*) FILTER (WHERE status = 'SHIPPED')::int AS shipping_orders,
         COUNT(*) FILTER (WHERE status IN ('DELIVERED', 'COMPLETED'))::int AS completed_orders,
         COUNT(*) FILTER (WHERE status IN ('CANCELLED', 'FAILED_OUT_OF_STOCK'))::int AS cancelled_orders,
         COUNT(*) FILTER (
           WHERE status = 'LATE_PAYMENT_NEEDS_REFUND' OR late_payment_refunded = TRUE
         )::int AS late_payment_alerts,
         COALESCE(
           SUM(grand_total_vnd) FILTER (
             WHERE status IN ('CONFIRMED', 'PACKING', 'SHIPPED', 'DELIVERED', 'COMPLETED')
           ),
           0
         )::bigint AS total_revenue_vnd
       FROM orders
       WHERE ${EXCLUDE_KOL_SEEDING_SQL}
     ),
     rma_kpi AS (
       SELECT
         COUNT(*)::int AS total_rmas,
         COUNT(*) FILTER (WHERE r.status = 'RMA_REQUESTED')::int AS pending_rmas,
         COUNT(*) FILTER (
           WHERE r.status IN (
             'RMA_APPROVED',
             'EXCHANGE_RESERVED',
             'INSTANT_2WAY_DISPATCHED',
             'RETURN_IN_TRANSIT',
             'QC_INSPECTING',
             'QC_PASSED',
             'QC_FAILED',
             'EXCHANGE_SHIPPED',
             'REFUND_PROCESSING'
           )
         )::int AS approved_rmas,
         COUNT(*) FILTER (WHERE r.status IN ('RMA_COMPLETED', 'COMPLETED'))::int AS completed_rmas,
         COUNT(*) FILTER (WHERE r.status IN ('RMA_REJECTED', 'REJECTED', 'CANCELLED'))::int AS rejected_rmas
       FROM rma_requests r
       JOIN orders o ON o.id = r.order_id
       WHERE ${EXCLUDE_KOL_SEEDING_O_SQL}
     )
     SELECT
       ord_kpi.total_orders,
       ord_kpi.pending_orders,
       ord_kpi.shipping_orders,
       ord_kpi.completed_orders,
       ord_kpi.cancelled_orders,
       ord_kpi.late_payment_alerts,
       ord_kpi.total_revenue_vnd,
       rma_kpi.total_rmas,
       rma_kpi.pending_rmas,
       rma_kpi.approved_rmas,
       rma_kpi.completed_rmas,
       rma_kpi.rejected_rmas
     FROM ord_kpi
     CROSS JOIN rma_kpi`,
  );

  const row = res.rows[0];
  return AdminOrdersRmaKpiCountsDtoSchema.parse({
    totalOrders: Math.max(0, Number(row?.total_orders ?? 0)),
    pendingOrders: Math.max(0, Number(row?.pending_orders ?? 0)),
    shippingOrders: Math.max(0, Number(row?.shipping_orders ?? 0)),
    completedOrders: Math.max(0, Number(row?.completed_orders ?? 0)),
    cancelledOrders: Math.max(0, Number(row?.cancelled_orders ?? 0)),
    totalRmas: Math.max(0, Number(row?.total_rmas ?? 0)),
    pendingRmas: Math.max(0, Number(row?.pending_rmas ?? 0)),
    approvedRmas: Math.max(0, Number(row?.approved_rmas ?? 0)),
    latePaymentAlerts: Math.max(0, Number(row?.late_payment_alerts ?? 0)),
    completedRmas: Math.max(0, Number(row?.completed_rmas ?? 0)),
    rejectedRmas: Math.max(0, Number(row?.rejected_rmas ?? 0)),
    totalRevenueVnd: Math.max(0, Number(row?.total_revenue_vnd ?? 0)),
    generatedAt: new Date().toISOString(),
  });
}

export async function getPnlSourceReportEngine(
  db: OrderRmaEngineContext['db'],
  rawQuery: Record<string, unknown>,
): Promise<PnlWaterfallResponse> {
  const parsed = PnlWaterfallQuerySchema.safeParse(rawQuery ?? {});
  const query = parsed.success ? parsed.data : {};

  let dateFromIso: string | undefined;
  let dateToIso: string | undefined;

  if (query.dateFrom) {
    const trimmed = query.dateFrom.trim();
    const isoCandidate = /^\d{4}-\d{2}-\d{2}$/.test(trimmed)
      ? `${trimmed}T00:00:00.000Z`
      : trimmed;
    if (!Number.isNaN(Date.parse(isoCandidate))) {
      dateFromIso = new Date(isoCandidate).toISOString();
    }
  } else if (query.range) {
    const days = query.range === '7d' ? 7 : query.range === '90d' ? 90 : 30;
    dateFromIso = new Date(Date.now() - days * 86_400_000).toISOString();
  }

  if (query.dateTo) {
    const trimmed = query.dateTo.trim();
    const isoCandidate = /^\d{4}-\d{2}-\d{2}$/.test(trimmed)
      ? `${trimmed}T23:59:59.999Z`
      : trimmed;
    if (!Number.isNaN(Date.parse(isoCandidate))) {
      dateToIso = new Date(isoCandidate).toISOString();
    }
  }

  const skuFilter = query.skuId?.trim() || null;
  const categoryFilter = query.categoryId?.trim() || null;
  const channelFilter = query.channel?.trim().toUpperCase() || null;

  const params: unknown[] = [];
  const orderClauses: string[] = [];
  const itemClauses: string[] = [];

  if (dateFromIso) {
    params.push(dateFromIso);
    orderClauses.push(`o.created_at >= $${params.length}::timestamptz`);
  }
  if (dateToIso) {
    params.push(dateToIso);
    orderClauses.push(`o.created_at <= $${params.length}::timestamptz`);
  }
  if (channelFilter && channelFilter !== 'ALL') {
    params.push(channelFilter);
    orderClauses.push(`UPPER(COALESCE(o.order_channel, 'STOREFRONT')) = $${params.length}`);
  } else {
    orderClauses.push(EXCLUDE_KOL_SEEDING_O_SQL);
  }

  let skuParamIdx: number | null = null;
  if (skuFilter) {
    params.push(skuFilter);
    skuParamIdx = params.length;
    itemClauses.push(
      `(oi.sku_id::text = $${skuParamIdx} OR UPPER(oi.sku_code) = UPPER($${skuParamIdx}))`,
    );
  }

  let categoryParamIdx: number | null = null;
  if (categoryFilter) {
    params.push(categoryFilter);
    categoryParamIdx = params.length;
    itemClauses.push(`COALESCE(oi.category_id, '') = $${categoryParamIdx}`);
  }

  const orderWhereSql = orderClauses.length > 0 ? orderClauses.join(' AND ') : 'TRUE';
  const itemExistsClause =
    itemClauses.length > 0
      ? `AND EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id = o.id AND ${itemClauses.join(' AND ')})`
      : '';
  const itemWhereSql = itemClauses.length > 0 ? `AND ${itemClauses.join(' AND ')}` : '';
  const rmaItemExistsClause =
    itemClauses.length > 0
      ? `AND EXISTS (
           SELECT 1
           FROM rma_items ri
           JOIN order_items oi ON oi.id = ri.order_item_id
           WHERE ri.rma_id = r.id
             AND ${itemClauses.join(' AND ')}
         )`
      : '';

  const validStatusSql = `o.status IN (${VALID_PNL_ORDER_STATUSES.map((s) => `'${s}'`).join(', ')})`;

  const [orderSummaryRes, itemSummaryRes, rmaSummaryRes, topSkusRes, dailyRes] =
    await Promise.all([
      db.query<{
        total_order_count: string | number;
        valid_order_count: string | number;
        completed_order_count: string | number;
        cancelled_order_count: string | number;
        shipping_subsidy_vnd: string | number | bigint;
        packaging_cost_vnd: string | number | bigint;
      }>(
        `WITH ship_agg AS (
           SELECT
             order_id,
             SUM(COALESCE(actual_fee_vnd, 0))::bigint AS total_actual_fee_vnd,
             BOOL_OR(actual_fee_vnd IS NOT NULL) AS has_actual_fee
           FROM shipments
           WHERE cancelled_at IS NULL
           GROUP BY order_id
         )
         SELECT
           COUNT(*)::int AS total_order_count,
           COALESCE(SUM(CASE WHEN ${validStatusSql} THEN 1 ELSE 0 END), 0)::int AS valid_order_count,
           COALESCE(SUM(CASE WHEN o.status IN ('DELIVERED', 'COMPLETED') THEN 1 ELSE 0 END), 0)::int AS completed_order_count,
           COALESCE(SUM(CASE WHEN o.status IN ('CANCELLED', 'FAILED_OUT_OF_STOCK', 'LATE_PAYMENT_NEEDS_REFUND') THEN 1 ELSE 0 END), 0)::int AS cancelled_order_count,
           COALESCE(SUM(
             CASE WHEN ${validStatusSql} THEN
               GREATEST(
                 0,
                 COALESCE(
                   CASE WHEN sa.has_actual_fee THEN sa.total_actual_fee_vnd ELSE NULL END,
                   o.shipping_actual_fee_vnd,
                   o.shipping_fee_vnd,
                   0
                 ) - COALESCE(o.shipping_fee_vnd, 0)
               )
             ELSE 0 END
           ), 0)::bigint AS shipping_subsidy_vnd,
           COALESCE(SUM(
             CASE WHEN ${validStatusSql} THEN
               CASE
                 WHEN COALESCE(o.packaging_cost_vnd, 0) > 0 THEN o.packaging_cost_vnd
                 ELSE COALESCE(o.packaging_fee_vnd, 0)
               END
             ELSE 0 END
           ), 0)::bigint AS packaging_cost_vnd
         FROM orders o
         LEFT JOIN ship_agg sa ON sa.order_id = o.id
         WHERE ${orderWhereSql} ${itemExistsClause}`,
        params,
      ),
      db.query<{
        gmv_vnd: string | number | bigint;
        voucher_combo_discount_vnd: string | number | bigint;
        gross_cogs_vnd: string | number | bigint;
      }>(
        `SELECT
           COALESCE(SUM(oi.unit_price_vnd * GREATEST(0, oi.qty - COALESCE(oi.cancelled_qty, 0))), 0)::bigint AS gmv_vnd,
           COALESCE(SUM(oi.allocated_discount_vnd), 0)::bigint AS voucher_combo_discount_vnd,
           COALESCE(SUM(
             COALESCE(
               oi.cogs_total_vnd,
               COALESCE(oi.unit_cost_snapshot_vnd, 0) * GREATEST(0, oi.qty - COALESCE(oi.cancelled_qty, 0))
             )
           ), 0)::bigint AS gross_cogs_vnd
         FROM order_items oi
         JOIN orders o ON o.id = oi.order_id
         WHERE ${validStatusSql} AND ${orderWhereSql} ${itemWhereSql}`,
        params,
      ),
      db.query<{
        rma_count: string | number;
        rma_refund_vnd: string | number | bigint;
        rma_restock_cogs_reversal_vnd: string | number | bigint;
        rma_shrinkage_loss_vnd: string | number | bigint;
      }>(
        `SELECT
           COUNT(DISTINCT r.id)::int AS rma_count,
           COALESCE(SUM(
             CASE WHEN r.status = 'RMA_COMPLETED' AND r.rma_type = 'RETURN_REFUND'
               THEN COALESCE(r.refund_amount_vnd, 0)
               ELSE 0 END
           ), 0)::bigint AS rma_refund_vnd,
           COALESCE(SUM(
             CASE WHEN r.status = 'RMA_COMPLETED'
               THEN COALESCE(r.restock_cogs_reversal_vnd, 0)
               ELSE 0 END
           ), 0)::bigint AS rma_restock_cogs_reversal_vnd,
           COALESCE(SUM(
             CASE WHEN r.status = 'RMA_COMPLETED'
               THEN COALESCE(r.rma_shrinkage_loss_vnd, 0)
               ELSE 0 END
           ), 0)::bigint AS rma_shrinkage_loss_vnd
         FROM rma_requests r
         JOIN orders o ON o.id = r.order_id
         WHERE ${validStatusSql} AND ${orderWhereSql} ${rmaItemExistsClause}`,
        params,
      ),
      db.query<{
        sku_id: string;
        sku_code: string;
        product_id: string;
        product_name: string;
        category_id: string | null;
        units_sold: string | number;
        gmv_vnd: string | number | bigint;
        voucher_combo_discount_vnd: string | number | bigint;
        gross_cogs_vnd: string | number | bigint;
        rma_refund_vnd: string | number | bigint;
        rma_restock_cogs_reversal_vnd: string | number | bigint;
        rma_shrinkage_loss_vnd: string | number | bigint;
      }>(
        `WITH sku_sales AS (
           SELECT
             oi.sku_id::text AS sku_id,
             MAX(oi.sku_code) AS sku_code,
             MAX(oi.product_id::text) AS product_id,
             MAX(oi.product_name) AS product_name,
             MAX(oi.category_id) AS category_id,
             COALESCE(SUM(GREATEST(0, oi.qty - COALESCE(oi.cancelled_qty, 0))), 0)::int AS units_sold,
             COALESCE(SUM(oi.unit_price_vnd * GREATEST(0, oi.qty - COALESCE(oi.cancelled_qty, 0))), 0)::bigint AS gmv_vnd,
             COALESCE(SUM(oi.allocated_discount_vnd), 0)::bigint AS voucher_combo_discount_vnd,
             COALESCE(SUM(
               COALESCE(
                 oi.cogs_total_vnd,
                 COALESCE(oi.unit_cost_snapshot_vnd, 0) * GREATEST(0, oi.qty - COALESCE(oi.cancelled_qty, 0))
               )
             ), 0)::bigint AS gross_cogs_vnd
           FROM order_items oi
           JOIN orders o ON o.id = oi.order_id
           WHERE ${validStatusSql} AND ${orderWhereSql} ${itemWhereSql}
           GROUP BY oi.sku_id
         ),
         sku_rma AS (
           SELECT
             ri.sku_id::text AS sku_id,
             COALESCE(SUM(
               CASE WHEN r.status = 'RMA_COMPLETED' AND r.rma_type = 'RETURN_REFUND'
                 THEN COALESCE(r.refund_amount_vnd, 0)
                 ELSE 0 END
             ), 0)::bigint AS rma_refund_vnd,
             COALESCE(SUM(
               CASE WHEN r.status = 'RMA_COMPLETED'
                 THEN COALESCE(r.restock_cogs_reversal_vnd, 0)
                 ELSE 0 END
             ), 0)::bigint AS rma_restock_cogs_reversal_vnd,
             COALESCE(SUM(
               CASE WHEN r.status = 'RMA_COMPLETED'
                 THEN COALESCE(r.rma_shrinkage_loss_vnd, 0)
                 ELSE 0 END
             ), 0)::bigint AS rma_shrinkage_loss_vnd
           FROM rma_items ri
           JOIN rma_requests r ON r.id = ri.rma_id
           JOIN order_items oi ON oi.id = ri.order_item_id
           JOIN orders o ON o.id = r.order_id
           WHERE ${validStatusSql} AND ${orderWhereSql} ${itemWhereSql}
           GROUP BY ri.sku_id
         )
         SELECT
           s.sku_id,
           s.sku_code,
           s.product_id,
           s.product_name,
           s.category_id,
           s.units_sold,
           s.gmv_vnd,
           s.voucher_combo_discount_vnd,
           s.gross_cogs_vnd,
           COALESCE(rm.rma_refund_vnd, 0)::bigint AS rma_refund_vnd,
           COALESCE(rm.rma_restock_cogs_reversal_vnd, 0)::bigint AS rma_restock_cogs_reversal_vnd,
           COALESCE(rm.rma_shrinkage_loss_vnd, 0)::bigint AS rma_shrinkage_loss_vnd
         FROM sku_sales s
         LEFT JOIN sku_rma rm ON rm.sku_id = s.sku_id
         ORDER BY (s.gmv_vnd - s.voucher_combo_discount_vnd - COALESCE(rm.rma_refund_vnd, 0)) DESC, s.units_sold DESC
         LIMIT 25`,
        params,
      ),
      db.query<{
        date: string;
        valid_order_count: string | number;
        gmv_vnd: string | number | bigint;
        voucher_combo_discount_vnd: string | number | bigint;
        rma_refund_vnd: string | number | bigint;
        gross_cogs_vnd: string | number | bigint;
        rma_restock_cogs_reversal_vnd: string | number | bigint;
        shipping_subsidy_vnd: string | number | bigint;
        packaging_cost_vnd: string | number | bigint;
        rma_shrinkage_loss_vnd: string | number | bigint;
      }>(
        `WITH ship_agg AS (
           SELECT
             order_id,
             SUM(COALESCE(actual_fee_vnd, 0))::bigint AS total_actual_fee_vnd,
             BOOL_OR(actual_fee_vnd IS NOT NULL) AS has_actual_fee
           FROM shipments
           WHERE cancelled_at IS NULL
           GROUP BY order_id
         ),
         daily_orders AS (
           SELECT
             TO_CHAR(o.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS date,
             COUNT(*)::int AS valid_order_count,
             COALESCE(SUM(
               GREATEST(
                 0,
                 COALESCE(
                   CASE WHEN sa.has_actual_fee THEN sa.total_actual_fee_vnd ELSE NULL END,
                   o.shipping_actual_fee_vnd,
                   o.shipping_fee_vnd,
                   0
                 ) - COALESCE(o.shipping_fee_vnd, 0)
               )
             ), 0)::bigint AS shipping_subsidy_vnd,
             COALESCE(SUM(
               CASE
                 WHEN COALESCE(o.packaging_cost_vnd, 0) > 0 THEN o.packaging_cost_vnd
                 ELSE COALESCE(o.packaging_fee_vnd, 0)
               END
             ), 0)::bigint AS packaging_cost_vnd
           FROM orders o
           LEFT JOIN ship_agg sa ON sa.order_id = o.id
           WHERE ${validStatusSql} AND ${orderWhereSql} ${itemExistsClause}
           GROUP BY TO_CHAR(o.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD')
         ),
         daily_items AS (
           SELECT
             TO_CHAR(o.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS date,
             COALESCE(SUM(oi.unit_price_vnd * GREATEST(0, oi.qty - COALESCE(oi.cancelled_qty, 0))), 0)::bigint AS gmv_vnd,
             COALESCE(SUM(oi.allocated_discount_vnd), 0)::bigint AS voucher_combo_discount_vnd,
             COALESCE(SUM(
               COALESCE(
                 oi.cogs_total_vnd,
                 COALESCE(oi.unit_cost_snapshot_vnd, 0) * GREATEST(0, oi.qty - COALESCE(oi.cancelled_qty, 0))
               )
             ), 0)::bigint AS gross_cogs_vnd
           FROM order_items oi
           JOIN orders o ON o.id = oi.order_id
           WHERE ${validStatusSql} AND ${orderWhereSql} ${itemWhereSql}
           GROUP BY TO_CHAR(o.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD')
         ),
         daily_rmas AS (
           SELECT
             TO_CHAR(o.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS date,
             COALESCE(SUM(
               CASE WHEN r.status = 'RMA_COMPLETED' AND r.rma_type = 'RETURN_REFUND'
                 THEN COALESCE(r.refund_amount_vnd, 0)
                 ELSE 0 END
             ), 0)::bigint AS rma_refund_vnd,
             COALESCE(SUM(
               CASE WHEN r.status = 'RMA_COMPLETED'
                 THEN COALESCE(r.restock_cogs_reversal_vnd, 0)
                 ELSE 0 END
             ), 0)::bigint AS rma_restock_cogs_reversal_vnd,
             COALESCE(SUM(
               CASE WHEN r.status = 'RMA_COMPLETED'
                 THEN COALESCE(r.rma_shrinkage_loss_vnd, 0)
                 ELSE 0 END
             ), 0)::bigint AS rma_shrinkage_loss_vnd
           FROM rma_requests r
           JOIN orders o ON o.id = r.order_id
           WHERE ${validStatusSql} AND ${orderWhereSql} ${rmaItemExistsClause}
           GROUP BY TO_CHAR(o.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD')
         )
         SELECT
           d.date,
           d.valid_order_count,
           COALESCE(di.gmv_vnd, 0)::bigint AS gmv_vnd,
           COALESCE(di.voucher_combo_discount_vnd, 0)::bigint AS voucher_combo_discount_vnd,
           COALESCE(dr.rma_refund_vnd, 0)::bigint AS rma_refund_vnd,
           COALESCE(di.gross_cogs_vnd, 0)::bigint AS gross_cogs_vnd,
           COALESCE(dr.rma_restock_cogs_reversal_vnd, 0)::bigint AS rma_restock_cogs_reversal_vnd,
           d.shipping_subsidy_vnd,
           d.packaging_cost_vnd,
           COALESCE(dr.rma_shrinkage_loss_vnd, 0)::bigint AS rma_shrinkage_loss_vnd
         FROM daily_orders d
         LEFT JOIN daily_items di ON di.date = d.date
         LEFT JOIN daily_rmas dr ON dr.date = d.date
         ORDER BY d.date ASC`,
        params,
      ),
    ]);

  const ordRow = orderSummaryRes.rows[0];
  const itemRow = itemSummaryRes.rows[0];
  const rmaRow = rmaSummaryRes.rows[0];

  const gmvVnd = Math.max(0, Number(itemRow?.gmv_vnd ?? 0));
  const voucherComboDiscountVnd = Math.max(0, Number(itemRow?.voucher_combo_discount_vnd ?? 0));
  const rmaRefundVnd = Math.max(0, Number(rmaRow?.rma_refund_vnd ?? 0));
  const netRevenueVnd = gmvVnd - voucherComboDiscountVnd - rmaRefundVnd;

  const grossCogsVnd = Math.max(0, Number(itemRow?.gross_cogs_vnd ?? 0));
  const rmaRestockCogsReversalVnd = Math.max(
    0,
    Number(rmaRow?.rma_restock_cogs_reversal_vnd ?? 0),
  );
  const realizedCogsVnd = Math.max(0, grossCogsVnd - rmaRestockCogsReversalVnd);
  const grossProfitVnd = netRevenueVnd - realizedCogsVnd;
  const grossMarginPct =
    netRevenueVnd > 0 ? Math.round((grossProfitVnd / netRevenueVnd) * 10000) / 100 : 0;

  const shippingSubsidyVnd = Math.max(0, Number(ordRow?.shipping_subsidy_vnd ?? 0));
  const packagingCostVnd = Math.max(0, Number(ordRow?.packaging_cost_vnd ?? 0));
  const rmaShrinkageLossVnd = Math.max(0, Number(rmaRow?.rma_shrinkage_loss_vnd ?? 0));
  const gatewayFeeVnd = 0;
  const contributionMarginVnd =
    grossProfitVnd -
    shippingSubsidyVnd -
    gatewayFeeVnd -
    packagingCostVnd -
    rmaShrinkageLossVnd;
  const contributionMarginPct =
    netRevenueVnd > 0 ? Math.round((contributionMarginVnd / netRevenueVnd) * 10000) / 100 : 0;

  const topSkus: PnlWaterfallTopSkuDto[] = topSkusRes.rows.map((row) => {
    const skuGmv = Math.max(0, Number(row.gmv_vnd ?? 0));
    const skuDiscount = Math.max(0, Number(row.voucher_combo_discount_vnd ?? 0));
    const skuRmaRefund = Math.max(0, Number(row.rma_refund_vnd ?? 0));
    const skuNetRevenue = skuGmv - skuDiscount - skuRmaRefund;
    const skuGrossCogs = Math.max(0, Number(row.gross_cogs_vnd ?? 0));
    const skuReversal = Math.max(0, Number(row.rma_restock_cogs_reversal_vnd ?? 0));
    const skuRealizedCogs = Math.max(0, skuGrossCogs - skuReversal);
    const skuGrossProfit = skuNetRevenue - skuRealizedCogs;
    const skuGrossMarginPct =
      skuNetRevenue > 0 ? Math.round((skuGrossProfit / skuNetRevenue) * 10000) / 100 : 0;
    const skuShrinkage = Math.max(0, Number(row.rma_shrinkage_loss_vnd ?? 0));
    const skuCm = skuGrossProfit - skuShrinkage;
    const skuCmPct = skuNetRevenue > 0 ? Math.round((skuCm / skuNetRevenue) * 10000) / 100 : 0;

    return {
      skuId: row.sku_id,
      skuCode: row.sku_code,
      productId: row.product_id,
      productName: row.product_name,
      categoryId: row.category_id ?? null,
      unitsSold: Number(row.units_sold ?? 0),
      gmvVnd: skuGmv,
      voucherComboDiscountVnd: skuDiscount,
      rmaRefundVnd: skuRmaRefund,
      netRevenueVnd: skuNetRevenue,
      realizedCogsVnd: skuRealizedCogs,
      rmaRestockCogsReversalVnd: skuReversal,
      grossProfitVnd: skuGrossProfit,
      grossMarginPct: skuGrossMarginPct,
      contributionMarginVnd: skuCm,
      contributionMarginPct: skuCmPct,
    };
  });

  const dailySeries: PnlWaterfallDailyPointDto[] = dailyRes.rows.map((row) => {
    const dGmv = Math.max(0, Number(row.gmv_vnd ?? 0));
    const dDiscount = Math.max(0, Number(row.voucher_combo_discount_vnd ?? 0));
    const dRmaRefund = Math.max(0, Number(row.rma_refund_vnd ?? 0));
    const dNetRevenue = dGmv - dDiscount - dRmaRefund;
    const dGrossCogs = Math.max(0, Number(row.gross_cogs_vnd ?? 0));
    const dReversal = Math.max(0, Number(row.rma_restock_cogs_reversal_vnd ?? 0));
    const dRealizedCogs = Math.max(0, dGrossCogs - dReversal);
    const dGrossProfit = dNetRevenue - dRealizedCogs;
    const dGrossMarginPct =
      dNetRevenue > 0 ? Math.round((dGrossProfit / dNetRevenue) * 10000) / 100 : 0;
    const dShipSubsidy = Math.max(0, Number(row.shipping_subsidy_vnd ?? 0));
    const dPackCost = Math.max(0, Number(row.packaging_cost_vnd ?? 0));
    const dShrinkage = Math.max(0, Number(row.rma_shrinkage_loss_vnd ?? 0));
    const dCm = dGrossProfit - dShipSubsidy - dPackCost - dShrinkage;
    const dCmPct = dNetRevenue > 0 ? Math.round((dCm / dNetRevenue) * 10000) / 100 : 0;

    return {
      date: row.date,
      validOrderCount: Number(row.valid_order_count ?? 0),
      gmvVnd: dGmv,
      voucherComboDiscountVnd: dDiscount,
      rmaRefundVnd: dRmaRefund,
      netRevenueVnd: dNetRevenue,
      realizedCogsVnd: dRealizedCogs,
      rmaRestockCogsReversalVnd: dReversal,
      grossProfitVnd: dGrossProfit,
      grossMarginPct: dGrossMarginPct,
      shippingSubsidyVnd: dShipSubsidy,
      gatewayFeeVnd: 0,
      packagingCostVnd: dPackCost,
      rmaShrinkageLossVnd: dShrinkage,
      contributionMarginVnd: dCm,
      contributionMarginPct: dCmPct,
    };
  });

  return {
    ...(dateFromIso ? { dateFrom: dateFromIso } : {}),
    ...(dateToIso ? { dateTo: dateToIso } : {}),
    gmvVnd,
    voucherComboDiscountVnd,
    rmaRefundVnd,
    netRevenueVnd,
    realizedCogsVnd,
    rmaRestockCogsReversalVnd,
    grossProfitVnd,
    grossMarginPct,
    shippingSubsidyVnd,
    gatewayFeeVnd,
    packagingCostVnd,
    rmaShrinkageLossVnd,
    contributionMarginVnd,
    contributionMarginPct,
    validOrderCount: Number(ordRow?.valid_order_count ?? 0),
    totalOrderCount: Number(ordRow?.total_order_count ?? 0),
    completedOrderCount: Number(ordRow?.completed_order_count ?? 0),
    cancelledOrderCount: Number(ordRow?.cancelled_order_count ?? 0),
    rmaCount: Number(rmaRow?.rma_count ?? 0),
    topSkus,
    dailySeries,
    generatedAt: new Date().toISOString(),
  };
}

export async function getInternalRfmMetricsEngine(
  db: OrderRmaEngineContext['db'],
  now: Date = new Date(),
): Promise<InternalRfmMetricsResponseDto> {
  const rolling12mCutoffIso = new Date(now.getTime() - 365 * 86_400_000).toISOString();
  const res = await db.query<{
    user_id: string;
    order_count: string | number;
    total_spend_vnd: string | number;
    rolling_12m_spend_vnd: string | number;
    last_order_at: string | Date | null;
  }>(
    `SELECT
       user_id,
       COUNT(*)::int AS order_count,
       COALESCE(SUM(grand_total_vnd), 0)::bigint AS total_spend_vnd,
       COALESCE(
         SUM(grand_total_vnd) FILTER (
           WHERE COALESCE(completed_at, delivered_at, paid_at, created_at) >= $1::timestamptz
         ),
         0
       )::bigint AS rolling_12m_spend_vnd,
       MAX(COALESCE(completed_at, delivered_at, paid_at, created_at)) AS last_order_at
     FROM orders
     WHERE user_id IS NOT NULL
       AND ${EXCLUDE_KOL_SEEDING_SQL}
       AND status IN ('CONFIRMED', 'PACKING', 'SHIPPED', 'DELIVERED', 'COMPLETED')
     GROUP BY user_id
     ORDER BY total_spend_vnd DESC`,
    [rolling12mCutoffIso],
  );

  const nowMs = now.getTime();
  const items: InternalRfmMetricItemDto[] = res.rows.map((r) => {
    const lastIso = toIsoString(r.last_order_at);
    const lastMs = lastIso ? Date.parse(lastIso) : Number.NaN;
    const recencyDays = Number.isFinite(lastMs)
      ? Math.max(0, Math.floor((nowMs - lastMs) / (24 * 60 * 60 * 1000)))
      : 999;
    return {
      userId: r.user_id,
      orderCount: Math.max(0, Math.trunc(Number(r.order_count ?? 0))),
      totalSpendVnd: Math.max(0, Math.round(Number(r.total_spend_vnd ?? 0))),
      rolling12mSpendVnd: Math.max(0, Math.round(Number(r.rolling_12m_spend_vnd ?? 0))),
      lastOrderAt: lastIso,
      recencyDays,
    };
  });

  return {
    generatedAt: now.toISOString(),
    totalCustomers: items.length,
    items,
  };
}

export async function getInternalAttributionSummaryEngine(
  db: OrderRmaEngineContext['db'],
  query: {
    from?: string;
    to?: string;
  } = {},
): Promise<InternalAttributionSummaryDto> {
  const params: unknown[] = [];
  const clauses: string[] = [
    `o.status IN ('CONFIRMED', 'PACKING', 'SHIPPED', 'DELIVERED', 'COMPLETED')`,
    EXCLUDE_KOL_SEEDING_O_SQL,
    `(o.utm_source IS NOT NULL OR o.utm_campaign IS NOT NULL OR o.affiliate_code IS NOT NULL)`,
  ];

  const dateFrom =
    query.from && !Number.isNaN(Date.parse(query.from))
      ? new Date(query.from).toISOString()
      : null;
  const dateTo =
    query.to && !Number.isNaN(Date.parse(query.to)) ? new Date(query.to).toISOString() : null;

  if (dateFrom) {
    params.push(dateFrom);
    clauses.push(`o.created_at >= $${params.length}::timestamptz`);
  }
  if (dateTo) {
    params.push(dateTo);
    clauses.push(`o.created_at <= $${params.length}::timestamptz`);
  }

  const whereSql = `WHERE ${clauses.join(' AND ')}`;

  const res = await db.query<{
    id: string;
    utm_source: string | null;
    utm_medium: string | null;
    utm_campaign: string | null;
    affiliate_code: string | null;
    subtotal_vnd: string | number;
    combo_discount_vnd: string | number;
    voucher_discount_vnd: string | number;
    loyalty_discount_vnd: string | number;
    grand_total_vnd: string | number;
    rma_refund_vnd: string | number;
  }>(
    `SELECT
       o.id,
       o.utm_source,
       o.utm_medium,
       o.utm_campaign,
       o.affiliate_code,
       o.subtotal_vnd,
       o.combo_discount_vnd,
       o.voucher_discount_vnd,
       COALESCE(o.loyalty_discount_vnd, 0) AS loyalty_discount_vnd,
       o.grand_total_vnd,
       COALESCE((
         SELECT SUM(r.refund_amount_vnd)
         FROM rma_requests r
         WHERE r.order_id = o.id AND r.status = 'RMA_COMPLETED'
       ), 0)::bigint AS rma_refund_vnd
     FROM orders o
     ${whereSql}`,
    params,
  );

  const utmMap = new Map<string, InternalAttributionBucketDto>();
  const affMap = new Map<string, InternalAttributionBucketDto>();
  const totals = {
    attributedOrders: 0,
    grossRevenueVnd: 0,
    netRevenueVnd: 0,
    totalDiscountVnd: 0,
    loyaltyDiscountVnd: 0,
    rmaRefundVnd: 0,
  };

  for (const row of res.rows) {
    const gross = Math.max(0, Math.round(Number(row.subtotal_vnd ?? 0)));
    const loyaltyDisc = Math.max(0, Math.round(Number(row.loyalty_discount_vnd ?? 0)));
    const totalDisc =
      Math.max(0, Math.round(Number(row.combo_discount_vnd ?? 0))) +
      Math.max(0, Math.round(Number(row.voucher_discount_vnd ?? 0))) +
      loyaltyDisc;
    const rmaRefund = Math.max(0, Math.round(Number(row.rma_refund_vnd ?? 0)));
    const net = Math.max(0, Math.round(Number(row.grand_total_vnd ?? 0)) - rmaRefund);

    totals.attributedOrders += 1;
    totals.grossRevenueVnd += gross;
    totals.netRevenueVnd += net;
    totals.totalDiscountVnd += totalDisc;
    totals.loyaltyDiscountVnd += loyaltyDisc;
    totals.rmaRefundVnd += rmaRefund;

    if (row.utm_source || row.utm_campaign) {
      const utmKey = `${row.utm_source ?? 'direct'}::${row.utm_campaign ?? '(none)'}`;
      const bucket = utmMap.get(utmKey) ?? {
        key: utmKey,
        utmSource: row.utm_source,
        utmMedium: row.utm_medium,
        utmCampaign: row.utm_campaign,
        orderCount: 0,
        grossRevenueVnd: 0,
        netRevenueVnd: 0,
        totalDiscountVnd: 0,
        loyaltyDiscountVnd: 0,
        rmaRefundVnd: 0,
      };
      bucket.orderCount += 1;
      bucket.grossRevenueVnd += gross;
      bucket.netRevenueVnd += net;
      bucket.totalDiscountVnd += totalDisc;
      bucket.loyaltyDiscountVnd += loyaltyDisc;
      bucket.rmaRefundVnd += rmaRefund;
      utmMap.set(utmKey, bucket);
    }

    if (row.affiliate_code) {
      const affKey = row.affiliate_code.toUpperCase();
      const bucket = affMap.get(affKey) ?? {
        key: affKey,
        affiliateCode: affKey,
        orderCount: 0,
        grossRevenueVnd: 0,
        netRevenueVnd: 0,
        totalDiscountVnd: 0,
        loyaltyDiscountVnd: 0,
        rmaRefundVnd: 0,
      };
      bucket.orderCount += 1;
      bucket.grossRevenueVnd += gross;
      bucket.netRevenueVnd += net;
      bucket.totalDiscountVnd += totalDisc;
      bucket.loyaltyDiscountVnd += loyaltyDisc;
      bucket.rmaRefundVnd += rmaRefund;
      affMap.set(affKey, bucket);
    }
  }

  return {
    dateFrom,
    dateTo,
    generatedAt: new Date().toISOString(),
    totals,
    byUtm: Array.from(utmMap.values()).sort((a, b) => b.netRevenueVnd - a.netRevenueVnd),
    byAffiliate: Array.from(affMap.values()).sort((a, b) => b.netRevenueVnd - a.netRevenueVnd),
  };
}

export async function getKolSeedingSummaryEngine(
  db: OrderRmaEngineContext['db'],
  query: {
    campaignId?: string;
    affiliateId?: string;
    affiliateCode?: string;
    from?: string;
    to?: string;
  } = {},
): Promise<KolSeedingSummaryDto> {
  const params: unknown[] = [];
  const clauses: string[] = [
    `UPPER(COALESCE(NULLIF(BTRIM(o.order_channel), ''), 'STOREFRONT')) = 'KOL_SEEDING'`,
    `o.status NOT IN ('CANCELLED', 'FAILED_OUT_OF_STOCK', 'LATE_PAYMENT_NEEDS_REFUND')`,
  ];

  if (query.campaignId && UUID_REGEX.test(query.campaignId.trim())) {
    params.push(query.campaignId.trim());
    clauses.push(`o.campaign_id = $${params.length}::uuid`);
  }
  if (query.affiliateId && UUID_REGEX.test(query.affiliateId.trim())) {
    params.push(query.affiliateId.trim());
    clauses.push(`o.seeding_affiliate_id = $${params.length}::uuid`);
  }
  if (query.affiliateCode && query.affiliateCode.trim()) {
    params.push(query.affiliateCode.trim().toUpperCase());
    clauses.push(`UPPER(COALESCE(o.affiliate_code, '')) = $${params.length}`);
  }

  const dateFrom =
    query.from && !Number.isNaN(Date.parse(query.from))
      ? new Date(query.from).toISOString()
      : null;
  const dateTo =
    query.to && !Number.isNaN(Date.parse(query.to)) ? new Date(query.to).toISOString() : null;
  if (dateFrom) {
    params.push(dateFrom);
    clauses.push(`o.created_at >= $${params.length}::timestamptz`);
  }
  if (dateTo) {
    params.push(dateTo);
    clauses.push(`o.created_at <= $${params.length}::timestamptz`);
  }

  const whereSql = `WHERE ${clauses.join(' AND ')}`;
  const rowsRes = await db.query<{
    order_id: string;
    campaign_id: string | null;
    seeding_affiliate_id: string | null;
    affiliate_code: string | null;
    seeding_cogs_vnd: string | number;
    item_cogs_vnd: string | number;
    units_shipped: string | number;
  }>(
    `SELECT
       o.id AS order_id,
       o.campaign_id,
       o.seeding_affiliate_id,
       o.affiliate_code,
       COALESCE(o.seeding_cogs_vnd, 0)::bigint AS seeding_cogs_vnd,
       COALESCE(SUM(
         COALESCE(
           oi.cogs_total_vnd,
           COALESCE(oi.unit_cost_snapshot_vnd, 0) * GREATEST(0, oi.qty - COALESCE(oi.cancelled_qty, 0))
         )
       ), 0)::bigint AS item_cogs_vnd,
       COALESCE(SUM(GREATEST(0, oi.qty - COALESCE(oi.cancelled_qty, 0))), 0)::int AS units_shipped
     FROM orders o
     LEFT JOIN order_items oi ON oi.order_id = o.id
     ${whereSql}
     GROUP BY o.id, o.campaign_id, o.seeding_affiliate_id, o.affiliate_code, o.seeding_cogs_vnd`,
    params,
  );

  const byCampaignMap = new Map<
    string,
    {
      campaignId: string;
      seedingOrderCount: number;
      totalUnitsShipped: number;
      seedingCogsVnd: number;
    }
  >();
  const byAffiliateMap = new Map<
    string,
    {
      seedingAffiliateId: string | null;
      affiliateCode: string | null;
      seedingOrderCount: number;
      totalUnitsShipped: number;
      seedingCogsVnd: number;
    }
  >();

  let seedingOrderCount = 0;
  let totalUnitsShipped = 0;
  let totalSeedingCogsVnd = 0;

  for (const row of rowsRes.rows) {
    const units = Math.max(0, Math.trunc(Number(row.units_shipped ?? 0)));
    const orderCogs = Math.max(
      0,
      Math.round(Number(row.seeding_cogs_vnd ?? 0)) || Math.round(Number(row.item_cogs_vnd ?? 0)),
    );
    seedingOrderCount += 1;
    totalUnitsShipped += units;
    totalSeedingCogsVnd += orderCogs;

    if (row.campaign_id) {
      const entry = byCampaignMap.get(row.campaign_id) ?? {
        campaignId: row.campaign_id,
        seedingOrderCount: 0,
        totalUnitsShipped: 0,
        seedingCogsVnd: 0,
      };
      entry.seedingOrderCount += 1;
      entry.totalUnitsShipped += units;
      entry.seedingCogsVnd += orderCogs;
      byCampaignMap.set(row.campaign_id, entry);
    }

    const affKey = row.seeding_affiliate_id ?? row.affiliate_code ?? 'UNASSIGNED';
    const affEntry = byAffiliateMap.get(affKey) ?? {
      seedingAffiliateId: row.seeding_affiliate_id ?? null,
      affiliateCode: row.affiliate_code ?? null,
      seedingOrderCount: 0,
      totalUnitsShipped: 0,
      seedingCogsVnd: 0,
    };
    affEntry.seedingOrderCount += 1;
    affEntry.totalUnitsShipped += units;
    affEntry.seedingCogsVnd += orderCogs;
    byAffiliateMap.set(affKey, affEntry);
  }

  return {
    dateFrom,
    dateTo,
    generatedAt: new Date().toISOString(),
    totals: {
      seedingOrderCount,
      totalUnitsShipped,
      totalSeedingCogsVnd,
    },
    byCampaign: Array.from(byCampaignMap.values()).sort(
      (a, b) => b.seedingCogsVnd - a.seedingCogsVnd,
    ),
    byAffiliate: Array.from(byAffiliateMap.values()).sort(
      (a, b) => b.seedingCogsVnd - a.seedingCogsVnd,
    ),
  };
}
