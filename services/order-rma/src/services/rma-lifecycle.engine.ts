import * as crypto from 'node:crypto';
import { HttpStatus } from '@nestjs/common';
import {
  CreateReplacementOrderSchema,
  ErrorCode,
  EVENT_NAMES,
  OrderChannel,
  OrderStatus,
  PaymentMethod,
  RejectRmaDtoSchema,
  RmaExchangeMode,
  RmaReasonCode,
  RmaStatus,
  RmaType,
  truncateRmaCustomerNote,
  YAME_EXCHANGE_WINDOW_DAYS,
  type RmaRequestDTO,
  type RmaStatsSummaryDTO,
  type ShippingAddressSnapshot,
  type ShippingMethod,
} from '@atelier/contracts';
import type { AtelierDbExecutor } from '@atelier/db-client';
import type { CatalogSkuSnapshot, TraceContext } from '../clients/upstream-services.client';
import { ApiDomainException, parseWithZod } from '../common/api-exception';
import {
  ApproveRmaBodySchema,
  batchInsertOrderItems,
  CreateRmaBodySchema,
  ExtendedCompleteRmaQcDtoSchema,
  generateReplacementOrderCode,
  generateRmaCode,
  isHcmProvince,
  parseJsonValue,
  UUID_REGEX,
  validateRmaEvidencePhotoUrls,
  type CreateReplacementOrderResult,
  type OrderActorContext,
  type OrderItemRow,
  type OrderRmaEngineContext,
  type OrderRow,
  type RmaItemRow,
  type RmaMutationResult,
  type RmaRow,
  type ShipmentRow,
} from './order-rma.types';
import { assertYaMeRmaItemEligibility } from './yame-order-policy.util';

function extractRecipientNameFromOrderAddress(
  rawAddress: OrderRow['shipping_address_jsonb'],
): string | null {
  const parsed = parseJsonValue<Partial<ShippingAddressSnapshot> | null>(
    rawAddress as string | Partial<ShippingAddressSnapshot> | null | undefined,
    null,
  );
  const name = typeof parsed?.recipientName === 'string' ? parsed.recipientName.trim() : '';
  return name.length > 0 ? name : null;
}

export async function loadRmaByIdOrCode(
  db: AtelierDbExecutor,
  rmaIdOrCode: string,
): Promise<RmaRow | null> {
  const trimmed = rmaIdOrCode.trim();
  if (!trimmed) {
    return null;
  }
  if (UUID_REGEX.test(trimmed)) {
    const res = await db.query<RmaRow>(
      'SELECT * FROM rma_requests WHERE id = $1::uuid OR rma_code = $2 LIMIT 1',
      [trimmed, trimmed],
    );
    return res.rows[0] ?? null;
  }
  const res = await db.query<RmaRow>(
    'SELECT * FROM rma_requests WHERE rma_code = $1 LIMIT 1',
    [trimmed],
  );
  return res.rows[0] ?? null;
}

function buildAdminRmasWhereClause(filters: {
  status?: string;
  rmaType?: string;
  reasonCode?: string;
  orderCode?: string;
  productId?: string;
  from?: string;
  to?: string;
}): { whereSql: string; params: unknown[] } {
  const clauses: string[] = [];
  const params: unknown[] = [];

  if (filters.status?.trim() && filters.status.trim().toUpperCase() !== 'ALL') {
    const normalizedStatus = filters.status.trim().toUpperCase();
    if (normalizedStatus === 'REJECTED') {
      clauses.push(`r.status IN ('RMA_REJECTED', 'REJECTED')`);
    } else {
      params.push(normalizedStatus);
      clauses.push(`r.status = $${params.length}`);
    }
  }
  if (filters.rmaType?.trim()) {
    params.push(filters.rmaType.trim().toUpperCase());
    clauses.push(`r.rma_type = $${params.length}`);
  }
  if (filters.reasonCode?.trim()) {
    params.push(filters.reasonCode.trim().toUpperCase());
    clauses.push(`r.reason_code = $${params.length}`);
  }
  if (filters.orderCode?.trim()) {
    params.push(filters.orderCode.trim());
    clauses.push(`o.order_code = $${params.length}`);
  }
  if (filters.productId?.trim() && UUID_REGEX.test(filters.productId.trim())) {
    params.push(filters.productId.trim());
    clauses.push(
      `EXISTS (SELECT 1 FROM rma_items ri WHERE ri.rma_id = r.id AND ri.product_id = $${params.length}::uuid)`,
    );
  }
  if (filters.from && !Number.isNaN(Date.parse(filters.from))) {
    params.push(new Date(filters.from).toISOString());
    clauses.push(`r.created_at >= $${params.length}::timestamptz`);
  }
  if (filters.to && !Number.isNaN(Date.parse(filters.to))) {
    params.push(new Date(filters.to).toISOString());
    clauses.push(`r.created_at <= $${params.length}::timestamptz`);
  }

  return {
    whereSql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
    params,
  };
}

export async function checkDeliveredPurchaseEngine(
  db: OrderRmaEngineContext['db'],
  userId: string | undefined,
  productId: string | undefined,
): Promise<{ eligible: boolean; orderCode?: string; orderId?: string }> {
  const cleanUserId = userId?.trim() ?? '';
  const cleanProductId = productId?.trim() ?? '';

  if (!UUID_REGEX.test(cleanUserId) || !UUID_REGEX.test(cleanProductId)) {
    return { eligible: false };
  }

  const res = await db.query<{ order_id: string; order_code: string }>(
    `SELECT o.id AS order_id, o.order_code
     FROM orders o
     JOIN order_items oi ON oi.order_id = o.id
     WHERE o.user_id = $1::uuid
       AND oi.product_id = $2::uuid
       AND o.status IN ($3, $4)
     ORDER BY o.delivered_at DESC NULLS LAST, o.created_at DESC
     LIMIT 1`,
    [cleanUserId, cleanProductId, OrderStatus.DELIVERED, OrderStatus.COMPLETED],
  );

  if (res.rows.length === 0) {
    return { eligible: false };
  }

  return {
    eligible: true,
    orderCode: res.rows[0].order_code,
    orderId: res.rows[0].order_id,
  };
}

export async function createRmaRequestEngine(
  ctx: OrderRmaEngineContext,
  orderCode: string,
  rawBody: unknown,
  actor: OrderActorContext,
): Promise<RmaRequestDTO> {
  const input = parseWithZod(CreateRmaBodySchema, rawBody);
  const rmaType = input.type ?? input.rmaType;
  if (!rmaType) {
    throw new ApiDomainException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      'Vui lòng chọn loại yêu cầu đổi trả (SIZE_EXCHANGE, COLOR_EXCHANGE, RETURN_REFUND hoặc WARRANTY_REPAIR).',
    );
  }

  const orderRow = await ctx.loadOrderRowByCodeOrId(orderCode);
  if (!orderRow) {
    throw new ApiDomainException(
      HttpStatus.NOT_FOUND,
      ErrorCode.NOT_FOUND,
      `Không tìm thấy đơn hàng "${orderCode}".`,
    );
  }

  ctx.assertOrderOwnership(orderRow, actor);

  if (orderRow.status !== OrderStatus.DELIVERED && orderRow.status !== OrderStatus.COMPLETED) {
    throw new ApiDomainException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.ORDER_NOT_DELIVERED,
      'Chỉ được tạo yêu cầu đổi size/trả hàng/bảo hành sau khi đơn hàng đã giao thành công (DELIVERED).',
      { orderStatus: orderRow.status },
    );
  }

  const isWarrantyRepair = rmaType === RmaType.WARRANTY_REPAIR;
  const windowDays = isWarrantyRepair ? 365 : YAME_EXCHANGE_WINDOW_DAYS;
  const deliveredAt = orderRow.delivered_at
    ? new Date(orderRow.delivered_at)
    : new Date(orderRow.created_at);
  const elapsedMs = Date.now() - deliveredAt.getTime();
  if (elapsedMs > windowDays * 86_400_000) {
    throw new ApiDomainException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.RMA_WINDOW_EXPIRED,
      `Đơn hàng đã quá thời hạn ${isWarrantyRepair ? 'bảo hành' : 'đổi trả'} ${windowDays} ngày kể từ ngày nhận hàng.`,
      { windowDays, deliveredAt: deliveredAt.toISOString() },
    );
  }

  const orderItemsRes = await ctx.db.query<OrderItemRow>(
    'SELECT * FROM order_items WHERE order_id = $1 ORDER BY id ASC',
    [orderRow.id],
  );

  const rawRequestedLines: Array<{
    orderItemId?: string;
    skuId?: string;
    targetSkuId?: string | null;
    qty: number;
    reason?: string | null;
    evidencePhotoUrls: string[];
  }> =
    input.items && input.items.length > 0
      ? input.items.map((li) => ({
          orderItemId: li.orderItemId,
          skuId: li.skuId,
          targetSkuId: li.targetSkuId ?? null,
          qty: li.qty,
          reason: li.reason ?? null,
          evidencePhotoUrls: validateRmaEvidencePhotoUrls(li.evidencePhotoUrls ?? []),
        }))
      : [
          {
            orderItemId: input.orderItemId,
            skuId: input.skuId,
            targetSkuId: input.targetSkuId ?? input.replacementSkuId ?? null,
            qty: input.qty,
            reason: null,
            evidencePhotoUrls: validateRmaEvidencePhotoUrls(
              input.evidencePhotoUrls ?? input.evidencePhotos ?? [],
            ),
          },
        ];

  const resolvedRmaLines: Array<{
    orderItem: OrderItemRow;
    qty: number;
    targetSkuId: string | null;
    reason: string | null;
    evidencePhotoUrls: string[];
  }> = [];

  for (const reqLine of rawRequestedLines) {
    let targetItem: OrderItemRow | undefined;
    if (reqLine.orderItemId) {
      targetItem = orderItemsRes.rows.find((item) => item.id === reqLine.orderItemId);
    } else if (reqLine.skuId) {
      targetItem = orderItemsRes.rows.find((item) => item.sku_id === reqLine.skuId);
    } else if (orderItemsRes.rows.length === 1) {
      targetItem = orderItemsRes.rows[0];
    }

    if (!targetItem) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        'Không tìm thấy sản phẩm tương ứng trong đơn hàng để tạo yêu cầu RMA.',
      );
    }

    if (!targetItem.is_returnable) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.RMA_NOT_RETURNABLE,
        'Sản phẩm này không thuộc diện hỗ trợ đổi trả theo chính sách Atelier.',
      );
    }

    const maxItemQty = Math.max(0, Number(targetItem.qty) - Number(targetItem.cancelled_qty ?? 0));
    if (reqLine.qty > maxItemQty) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        `Số lượng đổi trả (${reqLine.qty}) vượt quá số lượng khả dụng của dòng hàng (${maxItemQty}).`,
      );
    }

    resolvedRmaLines.push({
      orderItem: targetItem,
      qty: reqLine.qty,
      targetSkuId: reqLine.targetSkuId ?? null,
      reason: reqLine.reason ?? null,
      evidencePhotoUrls: reqLine.evidencePhotoUrls,
    });
  }

  const requestedQtyByOrderItem = new Map<string, number>();
  for (const rl of resolvedRmaLines) {
    requestedQtyByOrderItem.set(
      rl.orderItem.id,
      (requestedQtyByOrderItem.get(rl.orderItem.id) ?? 0) + rl.qty,
    );
  }

  let replacementSkuId =
    input.targetSkuId ??
    input.replacementSkuId ??
    resolvedRmaLines.find((l) => l.targetSkuId)?.targetSkuId ??
    null;
  if (!replacementSkuId && input.targetSkuCode) {
    const snaps = await ctx.upstream.fetchSkusSnapshot({ skuCodes: [input.targetSkuCode] }, actor);
    replacementSkuId = snaps.get(input.targetSkuCode)?.skuId ?? null;
  }

  if (
    (rmaType === RmaType.SIZE_EXCHANGE || rmaType === RmaType.COLOR_EXCHANGE) &&
    (!replacementSkuId || !UUID_REGEX.test(replacementSkuId))
  ) {
    throw new ApiDomainException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      'Yêu cầu đổi size/màu cần cung cấp targetSkuId hợp lệ của phiên bản muốn đổi.',
    );
  }

  const isExchangeRma = rmaType === RmaType.SIZE_EXCHANGE || rmaType === RmaType.COLOR_EXCHANGE;
  const hasPerLineTargets = resolvedRmaLines.some((rl) => Boolean(rl.targetSkuId));
  const targetIdsToVerify = Array.from(
    new Set(
      [replacementSkuId, ...resolvedRmaLines.map((rl) => rl.targetSkuId)].filter(
        (id): id is string => Boolean(id && UUID_REGEX.test(id)),
      ),
    ),
  );
  const replacementSnaps =
    isExchangeRma &&
    targetIdsToVerify.length > 0 &&
    typeof ctx.upstream.fetchSkusSnapshot === 'function'
      ? await ctx.upstream.fetchSkusSnapshot({ skuIds: targetIdsToVerify }, actor)
      : new Map<string, CatalogSkuSnapshot>();

  for (const rl of resolvedRmaLines) {
    const lineTargetId = rl.targetSkuId ?? (hasPerLineTargets ? null : replacementSkuId);
    assertYaMeRmaItemEligibility({
      rmaType,
      item: rl.orderItem,
      replacementSnap: lineTargetId ? (replacementSnaps.get(lineTargetId) ?? null) : null,
      requireReplacement: Boolean(isExchangeRma && lineTargetId),
    });
  }

  const sanitizedNote = truncateRmaCustomerNote(input.customerNote);
  const evidencePhotos = Array.from(
    new Set([
      ...validateRmaEvidencePhotoUrls(input.evidencePhotoUrls ?? input.evidencePhotos ?? []),
      ...resolvedRmaLines.flatMap((l) => l.evidencePhotoUrls),
    ]),
  ).slice(0, 12);
  const rmaId = crypto.randomUUID();
  const rmaCode = generateRmaCode();
  const expectedRefundVnd =
    rmaType === RmaType.RETURN_REFUND
      ? resolvedRmaLines.reduce(
          (sum, rl) => sum + Number(rl.orderItem.net_refundable_unit_vnd) * rl.qty,
          0,
        )
      : 0;

  await ctx.db.transaction(async (tx) => {
    const sortedRequestedEntries = Array.from(requestedQtyByOrderItem.entries()).sort(
      ([a], [b]) => {
        const al = a.toLowerCase();
        const bl = b.toLowerCase();
        return al < bl ? -1 : al > bl ? 1 : a < b ? -1 : a > b ? 1 : 0;
      },
    );
    const sortedOrderItemIds = sortedRequestedEntries.map(([id]) => id);
    if (sortedOrderItemIds.length > 0) {
      await tx.query(
        'SELECT id FROM order_items WHERE id = ANY($1::uuid[]) ORDER BY id ASC FOR UPDATE',
        [sortedOrderItemIds],
      );

      const claimedRes = await tx.query<{
        order_item_id: string;
        claimed_qty: string | number;
        active_size_exchange_code: string | null;
      }>(
        `SELECT
           ri.order_item_id,
           COALESCE(SUM(ri.qty), 0)::int AS claimed_qty,
           MAX(r.rma_code) FILTER (
             WHERE r.rma_type = 'SIZE_EXCHANGE'
               AND r.status NOT IN ('RMA_REJECTED', 'QC_FAILED', 'RMA_COMPLETED')
           ) AS active_size_exchange_code
         FROM rma_items ri
         JOIN rma_requests r ON r.id = ri.rma_id
         WHERE r.order_id = $1
           AND ri.order_item_id = ANY($2::uuid[])
           AND r.status NOT IN ('RMA_REJECTED', 'QC_FAILED')
         GROUP BY ri.order_item_id`,
        [orderRow.id, sortedOrderItemIds],
      );
      const claimedByItemId = new Map(claimedRes.rows.map((r) => [r.order_item_id, r]));

      for (const [orderItemId, requestedTotalForLine] of sortedRequestedEntries) {
        const oi = resolvedRmaLines.find((l) => l.orderItem.id === orderItemId)!.orderItem;
        const claimedRow = claimedByItemId.get(orderItemId);
        const alreadyClaimedQty = Number(claimedRow?.claimed_qty ?? 0);
        const activeSizeExchangeRmaCode = claimedRow?.active_size_exchange_code ?? null;
        const eligibleMaxQty = Math.max(0, Number(oi.qty) - Number(oi.cancelled_qty ?? 0));
        if (alreadyClaimedQty + requestedTotalForLine > eligibleMaxQty) {
          throw new ApiDomainException(
            HttpStatus.CONFLICT,
            ErrorCode.CONFLICT,
            `Sản phẩm "${oi.product_name}" (${oi.sku_code}) đã có yêu cầu đổi/trả cho ${alreadyClaimedQty}/${eligibleMaxQty} sản phẩm. Không thể tạo thêm yêu cầu vượt quá số lượng đã mua.`,
            {
              orderItemId,
              skuCode: oi.sku_code,
              orderedQty: Number(oi.qty),
              cancelledQty: Number(oi.cancelled_qty ?? 0),
              alreadyClaimedQty,
              requestedQty: requestedTotalForLine,
              remainingEligibleQty: Math.max(0, eligibleMaxQty - alreadyClaimedQty),
              ...(activeSizeExchangeRmaCode ? { activeSizeExchangeRmaCode } : {}),
            },
          );
        }
      }
    }

    await tx.query(
      `INSERT INTO rma_requests (
         id, rma_code, order_id, user_id, rma_type, exchange_mode,
         status, reason_code, customer_note, evidence_photos_jsonb,
         qc_checklist_jsonb, replacement_sku_id, exchange_reservation_id,
         refund_amount_vnd, created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6,
         $7, $8, $9, $10::jsonb,
         NULL, $11, NULL,
         $12, NOW(), NOW()
       )`,
      [
        rmaId,
        rmaCode,
        orderRow.id,
        actor.userId ?? orderRow.user_id,
        rmaType,
        input.exchangeMode,
        RmaStatus.RMA_REQUESTED,
        input.reasonCode,
        sanitizedNote,
        JSON.stringify(evidencePhotos),
        replacementSkuId,
        expectedRefundVnd,
      ],
    );

    if (resolvedRmaLines.length > 0) {
      await tx.query(
        `INSERT INTO rma_items (
           id, rma_id, order_item_id, sku_id, product_id,
           size_purchased, qty, supplier_batch_code,
           reason, evidence_photo_urls_jsonb, replacement_sku_id
         )
         SELECT
           u.id, $2::uuid, u.order_item_id, u.sku_id, u.product_id,
           u.size_purchased, u.qty, u.supplier_batch_code,
           u.reason, u.evidence_photo_urls_jsonb, u.replacement_sku_id
         FROM unnest(
           $1::uuid[], $3::uuid[], $4::uuid[], $5::uuid[],
           $6::text[], $7::int[], $8::text[],
           $9::text[], $10::jsonb[], $11::uuid[]
         ) AS u(
           id, order_item_id, sku_id, product_id,
           size_purchased, qty, supplier_batch_code,
           reason, evidence_photo_urls_jsonb, replacement_sku_id
         )`,
        [
          resolvedRmaLines.map(() => crypto.randomUUID()),
          rmaId,
          resolvedRmaLines.map((rl) => rl.orderItem.id),
          resolvedRmaLines.map((rl) => rl.orderItem.sku_id),
          resolvedRmaLines.map((rl) => rl.orderItem.product_id),
          resolvedRmaLines.map((rl) => rl.orderItem.size_code),
          resolvedRmaLines.map((rl) => rl.qty),
          resolvedRmaLines.map((rl) => rl.orderItem.supplier_batch_code),
          resolvedRmaLines.map((rl) => rl.reason),
          resolvedRmaLines.map((rl) => JSON.stringify(rl.evidencePhotoUrls)),
          resolvedRmaLines.map((rl) => (isWarrantyRepair ? null : (rl.targetSkuId ?? replacementSkuId))),
        ],
      );
    }

    const createReturnTracking = input.returnTrackingNumber?.trim() || null;
    const createReturnCarrier = input.returnCarrierCode?.trim().toUpperCase() || null;
    if (createReturnTracking || createReturnCarrier) {
      const nowEvtIso = new Date().toISOString();
      const initTrackingEvents = createReturnCarrier
        ? [
            {
              eventId: `rma-ret-carrier:${rmaId}`,
              provider: createReturnCarrier,
              trackingCode: createReturnTracking,
              providerStatus: 'RETURN_CARRIER_ASSIGNED',
              mappedOrderStatus: null,
              mappedRmaStatus: RmaStatus.RMA_REQUESTED,
              note: 'Ghi nhận hãng vận chuyển chiều hoàn trả',
              occurredAt: nowEvtIso,
              recordedAt: nowEvtIso,
            },
          ]
        : [];
      await tx.query(
        `UPDATE rma_requests
         SET return_tracking_code = COALESCE($2, return_tracking_code),
             shipping_tracking_events_jsonb = CASE WHEN $3::boolean THEN $4::jsonb ELSE shipping_tracking_events_jsonb END
         WHERE id = $1`,
        [
          rmaId,
          createReturnTracking,
          initTrackingEvents.length > 0,
          JSON.stringify(initTrackingEvents),
        ],
      );
    }

    await ctx.writeOutbox(tx, {
      eventName: EVENT_NAMES.RMA_REQUESTED,
      aggregateType: 'RMA',
      aggregateId: rmaId,
      correlationId: actor.correlationId,
      payload: {
        rmaId,
        rmaCode,
        orderId: orderRow.id,
        orderCode: orderRow.order_code,
        rmaType,
        exchangeMode: input.exchangeMode,
        reasonCode: input.reasonCode,
        itemCount: resolvedRmaLines.length,
      },
    });
  });

  const primaryLine = resolvedRmaLines[0]!;
  await Promise.allSettled([
    ctx.publishDomainEventNonFatal(
      EVENT_NAMES.RMA_REQUESTED,
      {
        rmaId,
        orderId: orderRow.id,
        customerId: actor.userId ?? orderRow.user_id ?? 'guest',
        rmaType:
          rmaType === RmaType.RETURN_REFUND
            ? 'RETURN_REFUND'
            : rmaType === RmaType.WARRANTY_REPAIR
              ? 'WARRANTY_REPAIR'
              : 'SIZE_EXCHANGE',
        reasonCode:
          input.reasonCode === RmaReasonCode.SAI_KICH_CO_CHAT
            ? 'TOO_SMALL'
            : input.reasonCode === RmaReasonCode.SAI_KICH_CO_RONG
              ? 'TOO_LARGE'
              : input.reasonCode === RmaReasonCode.LOI_SAN_XUAT
                ? 'DEFECTIVE'
                : 'OTHER',
        originalSkuCode: primaryLine.orderItem.sku_code,
        quantity: resolvedRmaLines.reduce((sum, l) => sum + l.qty, 0),
      },
      actor.correlationId,
      `rma-req:${rmaId}`,
    ),
    ...(orderRow.customer_email && typeof ctx.upstream.notifyRmaRequestedNonFatal === 'function'
      ? [
          ctx.upstream.notifyRmaRequestedNonFatal(
            {
              eventId: `rma-requested:${rmaCode}`,
              rmaId,
              rmaCode,
              orderCode: orderRow.order_code,
              rmaType,
              customerEmail: orderRow.customer_email,
              customerPhone: orderRow.customer_phone,
              customerName: extractRecipientNameFromOrderAddress(orderRow.shipping_address_jsonb),
              reason: input.customerNote?.trim() || input.reasonCode,
              items: resolvedRmaLines.map((l) => ({
                productName: l.orderItem.product_name,
                skuCode: l.orderItem.sku_code,
                sizeCode: l.orderItem.size_code,
                qty: l.qty,
              })),
            },
            actor,
          ),
        ]
      : []),
  ]);

  const createdRes = await ctx.db.query<RmaRow>('SELECT * FROM rma_requests WHERE id = $1', [
    rmaId,
  ]);
  const [hydrated] = await ctx.hydrateRmas(createdRes.rows);
  return hydrated;
}

export async function listOrderRmasEngine(
  ctx: Pick<
    OrderRmaEngineContext,
    'db' | 'loadOrderRowByCodeOrId' | 'assertOrderOwnership' | 'hydrateRmas'
  >,
  orderCode: string,
  actor: OrderActorContext,
): Promise<RmaRequestDTO[]> {
  const orderRow = await ctx.loadOrderRowByCodeOrId(orderCode);
  if (!orderRow) {
    throw new ApiDomainException(
      HttpStatus.NOT_FOUND,
      ErrorCode.NOT_FOUND,
      `Không tìm thấy đơn hàng "${orderCode}".`,
    );
  }
  ctx.assertOrderOwnership(orderRow, actor);
  const res = await ctx.db.query<RmaRow>(
    'SELECT * FROM rma_requests WHERE order_id = $1 ORDER BY created_at DESC',
    [orderRow.id],
  );
  return ctx.hydrateRmas(res.rows);
}

export async function listAdminRmasEngine(
  ctx: Pick<OrderRmaEngineContext, 'db' | 'hydrateRmas'>,
  filters: {
    status?: string;
    rmaType?: string;
    reasonCode?: string;
    orderCode?: string;
    productId?: string;
    from?: string;
    to?: string;
    limit?: number;
  },
): Promise<RmaRequestDTO[]> {
  const { whereSql, params } = buildAdminRmasWhereClause(filters);
  const limit = Math.min(1000, Math.max(1, filters.limit ?? 100));
  const listParams = [...params, limit];
  const res = await ctx.db.query<RmaRow>(
    `SELECT r.*, o.order_code
     FROM rma_requests r
     JOIN orders o ON o.id = r.order_id
     ${whereSql}
     ORDER BY r.created_at DESC
     LIMIT $${listParams.length}`,
    listParams,
  );
  return ctx.hydrateRmas(res.rows);
}

export async function listAdminRmasPaginatedEngine(
  ctx: Pick<OrderRmaEngineContext, 'db' | 'hydrateRmas'>,
  filters: {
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
  },
): Promise<{
  items: RmaRequestDTO[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  pagination: { page: number; limit: number; total: number; totalPages: number };
}> {
  const { whereSql, params } = buildAdminRmasWhereClause(filters);
  const limit = Math.min(1000, Math.max(1, filters.limit ?? 100));
  const rawPage =
    filters.page && Number.isFinite(filters.page) ? Math.max(1, Math.trunc(filters.page)) : 1;
  const offset =
    filters.offset !== undefined && Number.isFinite(filters.offset) && filters.offset >= 0
      ? Math.trunc(filters.offset)
      : (rawPage - 1) * limit;
  const page = filters.offset !== undefined ? Math.floor(offset / limit) + 1 : rawPage;

  const [countRes, rowsRes] = await Promise.all([
    ctx.db.query<{ total: string | number }>(
      `SELECT COUNT(*)::int AS total
       FROM rma_requests r
       JOIN orders o ON o.id = r.order_id
       ${whereSql}`,
      params,
    ),
    ctx.db.query<RmaRow>(
      `SELECT r.*, o.order_code
       FROM rma_requests r
       JOIN orders o ON o.id = r.order_id
       ${whereSql}
       ORDER BY r.created_at DESC
       LIMIT $${params.length + 1}
       OFFSET $${params.length + 2}`,
      [...params, limit, offset],
    ),
  ]);

  const total = Math.max(0, Number(countRes.rows[0]?.total ?? 0));
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const items = await ctx.hydrateRmas(rowsRes.rows);
  return {
    items,
    total,
    page,
    limit,
    totalPages,
    pagination: { page, limit, total, totalPages },
  };
}

export async function getAdminRmaByIdEngine(
  ctx: Pick<OrderRmaEngineContext, 'db' | 'hydrateRmas'>,
  rmaIdOrCode: string,
): Promise<RmaRequestDTO> {
  const trimmed = rmaIdOrCode.trim();
  if (!trimmed) {
    throw new ApiDomainException(
      HttpStatus.NOT_FOUND,
      ErrorCode.NOT_FOUND,
      'Không tìm thấy yêu cầu RMA.',
    );
  }
  const res = UUID_REGEX.test(trimmed)
    ? await ctx.db.query<RmaRow>(
        `SELECT r.*, o.order_code
         FROM rma_requests r
         LEFT JOIN orders o ON o.id = r.order_id
         WHERE r.id = $1::uuid OR UPPER(r.rma_code) = UPPER($2)
         LIMIT 1`,
        [trimmed, trimmed],
      )
    : await ctx.db.query<RmaRow>(
        `SELECT r.*, o.order_code
         FROM rma_requests r
         LEFT JOIN orders o ON o.id = r.order_id
         WHERE UPPER(r.rma_code) = UPPER($1)
         LIMIT 1`,
        [trimmed],
      );

  const row = res.rows[0];
  if (!row) {
    throw new ApiDomainException(
      HttpStatus.NOT_FOUND,
      ErrorCode.NOT_FOUND,
      `Không tìm thấy yêu cầu RMA "${rmaIdOrCode}".`,
    );
  }
  const [hydrated] = await ctx.hydrateRmas([row]);
  return hydrated!;
}

export async function approveRmaEngine(
  ctx: OrderRmaEngineContext,
  rmaIdOrCode: string,
  rawBody: unknown,
  trace: string | TraceContext,
): Promise<RmaRequestDTO> {
  const correlationId = typeof trace === 'string' ? trace : trace.correlationId;
  const input = parseWithZod(ApproveRmaBodySchema, rawBody ?? undefined);
  const rma = await loadRmaByIdOrCode(ctx.db, rmaIdOrCode);
  if (!rma) {
    throw new ApiDomainException(
      HttpStatus.NOT_FOUND,
      ErrorCode.NOT_FOUND,
      `Không tìm thấy yêu cầu RMA "${rmaIdOrCode}".`,
    );
  }

  if (
    rma.status === RmaStatus.INSTANT_2WAY_DISPATCHED ||
    rma.status === RmaStatus.EXCHANGE_RESERVED ||
    rma.status === RmaStatus.RETURN_IN_TRANSIT
  ) {
    const [hydrated] = await ctx.hydrateRmas([rma]);
    return hydrated;
  }

  if (rma.status !== RmaStatus.RMA_REQUESTED) {
    throw new ApiDomainException(
      HttpStatus.CONFLICT,
      ErrorCode.CONFLICT,
      `Không thể duyệt RMA đang ở trạng thái ${rma.status}.`,
    );
  }

  const rmaItemsRes = await ctx.db.query<RmaItemRow>(
    'SELECT * FROM rma_items WHERE rma_id = $1 ORDER BY id ASC',
    [rma.id],
  );
  const rmaItemsList = rmaItemsRes.rows;
  const rmaItem = rmaItemsList[0];
  if (!rmaItem) {
    throw new ApiDomainException(
      HttpStatus.NOT_FOUND,
      ErrorCode.NOT_FOUND,
      'Không tìm thấy dòng sản phẩm thuộc yêu cầu RMA này.',
    );
  }

  const isWarrantyRepair = rma.rma_type === RmaType.WARRANTY_REPAIR;
  const exchangeMode = isWarrantyRepair
    ? RmaExchangeMode.STANDARD_QC
    : ((input?.exchangeMode ?? rma.exchange_mode) as RmaExchangeMode);
  const replacementSkuId = isWarrantyRepair
    ? null
    : (input?.replacementSkuId ?? input?.targetSkuId ?? rma.replacement_sku_id);
  const isExchange =
    rma.rma_type === RmaType.SIZE_EXCHANGE || rma.rma_type === RmaType.COLOR_EXCHANGE;

  const reserveQtyBySku = new Map<string, number>();
  if (!isWarrantyRepair) {
    for (const ri of rmaItemsList) {
      const lineTargetSku = ri.replacement_sku_id ?? replacementSkuId;
      if (lineTargetSku) {
        reserveQtyBySku.set(
          lineTargetSku,
          (reserveQtyBySku.get(lineTargetSku) ?? 0) + Math.max(1, Number(ri.qty)),
        );
      }
    }
  }
  const multiLineReserveItems = Array.from(reserveQtyBySku.entries()).map(([skuId, qty]) => ({
    skuId,
    qty,
  }));

  let exchangeReservationId: string | null = rma.exchange_reservation_id;
  let nextStatus: RmaStatus;

  if (isWarrantyRepair) {
    exchangeReservationId = null;
    nextStatus = RmaStatus.RETURN_IN_TRANSIT;
  } else if (exchangeMode === RmaExchangeMode.INSTANT_2WAY) {
    if (multiLineReserveItems.length === 0) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Đổi nhanh 2 chiều (INSTANT_2WAY) yêu cầu có SKU thay thế hợp lệ.',
      );
    }

    const reservation = await ctx.upstream.reserveStock(
      {
        referenceId: rma.id,
        reservationType: 'SIZE_EXCHANGE',
        items: multiLineReserveItems,
        ttlSeconds: 86_400,
        idempotencyKey: `rma-exch:${rma.id}`,
      },
      trace,
    );
    exchangeReservationId = reservation.reservationId;
    nextStatus = RmaStatus.INSTANT_2WAY_DISPATCHED;
  } else if (isExchange && multiLineReserveItems.length > 0) {
    const reservation = await ctx.upstream.reserveStock(
      {
        referenceId: rma.id,
        reservationType: 'SIZE_EXCHANGE',
        items: multiLineReserveItems,
        ttlSeconds: 86_400,
        idempotencyKey: `rma-exch:${rma.id}`,
      },
      trace,
    );
    exchangeReservationId = reservation.reservationId;
    nextStatus = RmaStatus.EXCHANGE_RESERVED;
  } else {
    nextStatus = RmaStatus.RETURN_IN_TRANSIT;
  }

  const cleanRmaTag = rma.rma_code.replace(/[^A-Z0-9]/gi, '').toUpperCase();
  const explicitApproveReturnTracking =
    input?.returnTrackingNumber?.trim() || input?.returnTrackingCode?.trim() || null;
  const approveReturnCarrier = input?.returnCarrierCode?.trim().toUpperCase() || null;
  const returnTrackingCode =
    explicitApproveReturnTracking ??
    rma.return_tracking_code ??
    (isWarrantyRepair ? `BH-${cleanRmaTag}` : `GHNRET-${cleanRmaTag}`);
  const exchangeTrackingCode =
    input?.exchangeTrackingCode ??
    rma.exchange_tracking_code ??
    (exchangeMode === RmaExchangeMode.INSTANT_2WAY ? `GHNEXC-${cleanRmaTag}` : null);

  const approveOutcome = await ctx.db.transaction(async (tx) => {
    const lockedRes = await tx.query<RmaRow>(
      'SELECT * FROM rma_requests WHERE id = $1 FOR UPDATE',
      [rma.id],
    );
    const locked = lockedRes.rows[0];
    if (!locked) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy yêu cầu RMA "${rmaIdOrCode}".`,
      );
    }
    if (
      locked.status === RmaStatus.INSTANT_2WAY_DISPATCHED ||
      locked.status === RmaStatus.EXCHANGE_RESERVED ||
      locked.status === RmaStatus.RETURN_IN_TRANSIT
    ) {
      return { kind: 'already_approved' as const, row: locked };
    }
    if (locked.status !== RmaStatus.RMA_REQUESTED) {
      return { kind: 'conflict' as const, status: locked.status };
    }

    const updRes = await tx.query<RmaRow>(
      `UPDATE rma_requests
       SET status = $2,
           exchange_mode = $3,
           replacement_sku_id = $4,
           exchange_reservation_id = $5,
           return_tracking_code = COALESCE($6, return_tracking_code),
           exchange_tracking_code = COALESCE($7, exchange_tracking_code),
           updated_at = NOW()
       WHERE id = $1
         AND status = $8
       RETURNING *`,
      [
        rma.id,
        nextStatus,
        exchangeMode,
        replacementSkuId,
        exchangeReservationId,
        returnTrackingCode,
        exchangeTrackingCode,
        RmaStatus.RMA_REQUESTED,
      ],
    );
    if (updRes.rowCount === 0 || updRes.rows.length === 0) {
      return { kind: 'conflict' as const, status: locked.status };
    }

    if (approveReturnCarrier) {
      const rawPrev = locked.shipping_tracking_events_jsonb;
      const prevEvents: Array<Record<string, unknown>> = Array.isArray(rawPrev)
        ? (rawPrev as unknown as Array<Record<string, unknown>>)
        : typeof rawPrev === 'string'
          ? parseJsonValue<Array<Record<string, unknown>>>(rawPrev, [])
          : [];
      const nowEvtIso = new Date().toISOString();
      const nextEvents = [
        ...prevEvents,
        {
          eventId: `rma-ret-carrier-app:${rma.id}`,
          provider: approveReturnCarrier,
          trackingCode: returnTrackingCode ?? null,
          providerStatus: 'RETURN_CARRIER_ASSIGNED',
          mappedOrderStatus: null,
          mappedRmaStatus: nextStatus,
          note: 'Cập nhật vận đơn chiều hoàn trả khi duyệt RMA',
          occurredAt: nowEvtIso,
          recordedAt: nowEvtIso,
        },
      ];
      await tx.query(
        `UPDATE rma_requests SET shipping_tracking_events_jsonb = $2::jsonb WHERE id = $1`,
        [rma.id, JSON.stringify(nextEvents)],
      );
      updRes.rows[0]!.shipping_tracking_events_jsonb = JSON.stringify(nextEvents);
    }

    await ctx.writeOutbox(tx, {
      eventName: 'rma.approved',
      aggregateType: 'RMA',
      aggregateId: rma.id,
      correlationId,
      payload: {
        rmaId: rma.id,
        rmaCode: rma.rma_code,
        status: nextStatus,
        exchangeMode,
        exchangeReservationId,
        returnTrackingCode,
        exchangeTrackingCode,
      },
    });
    return { kind: 'approved' as const, row: updRes.rows[0] };
  });

  if (approveOutcome.kind === 'conflict') {
    if (exchangeReservationId && exchangeReservationId !== rma.exchange_reservation_id) {
      await ctx.upstream.releaseReservationNonFatal(
        rma.id,
        'CANCEL_RELEASE',
        exchangeReservationId,
        trace,
      );
    }
    throw new ApiDomainException(
      HttpStatus.CONFLICT,
      ErrorCode.CONFLICT,
      `Không thể duyệt RMA đang ở trạng thái ${approveOutcome.status}.`,
      { currentStatus: approveOutcome.status },
    );
  }

  const [hydrated] = await ctx.hydrateRmas([approveOutcome.row]);
  const parentOrdRes = await ctx.db.query<
    Pick<
      OrderRow,
      'id' | 'order_code' | 'status' | 'customer_email' | 'customer_phone' | 'shipping_address_jsonb'
    >
  >(
    'SELECT id, order_code, status, customer_email, customer_phone, shipping_address_jsonb FROM orders WHERE id = $1 LIMIT 1',
    [rma.order_id],
  );
  const parentOrd = parentOrdRes.rows[0];
  if (parentOrd) {
    const approveSideEffects: Promise<unknown>[] = [
      ctx.upstream.emitRealtimeOrderEventNonFatal(
        {
          event: 'order:updated',
          orderId: parentOrd.id,
          orderCode: parentOrd.order_code,
          status: parentOrd.status as OrderStatus,
        },
        trace,
      ),
    ];
    if (
      approveOutcome.kind === 'approved' &&
      parentOrd.customer_email &&
      typeof ctx.upstream.notifyRmaApprovedNonFatal === 'function'
    ) {
      approveSideEffects.push(
        ctx.upstream.notifyRmaApprovedNonFatal(
          {
            eventId: `rma-approved:${rma.rma_code}`,
            rmaId: rma.id,
            rmaCode: rma.rma_code,
            orderCode: parentOrd.order_code,
            rmaType: rma.rma_type,
            exchangeMode,
            returnTrackingCode: approveOutcome.row.return_tracking_code ?? returnTrackingCode,
            exchangeTrackingCode:
              approveOutcome.row.exchange_tracking_code ?? exchangeTrackingCode,
            customerEmail: parentOrd.customer_email,
            customerPhone: parentOrd.customer_phone,
            customerName: extractRecipientNameFromOrderAddress(parentOrd.shipping_address_jsonb),
          },
          trace,
        ),
      );
    }
    await Promise.allSettled(approveSideEffects);
  }
  return hydrated;
}

export async function rejectRmaEngine(
  ctx: OrderRmaEngineContext,
  rmaIdOrCode: string,
  rawBody: unknown,
  actor: OrderActorContext,
): Promise<RmaMutationResult> {
  const input = parseWithZod(RejectRmaDtoSchema, rawBody);
  const rma = await loadRmaByIdOrCode(ctx.db, rmaIdOrCode);
  if (!rma) {
    throw new ApiDomainException(
      HttpStatus.NOT_FOUND,
      ErrorCode.NOT_FOUND,
      `Không tìm thấy yêu cầu RMA "${rmaIdOrCode}".`,
    );
  }

  const [before] = await ctx.hydrateRmas([rma]);
  if (rma.status === RmaStatus.RMA_REJECTED) {
    return {
      ...before,
      before,
      after: before,
      customerNotified: false,
    };
  }

  const rejectedBy =
    input.rejectedBy?.trim() || actor.actorEmail?.trim() || actor.userId?.trim() || 'admin';

  const rejectOutcome = await ctx.db.transaction(async (tx) => {
    const lockedRes = await tx.query<RmaRow>(
      'SELECT * FROM rma_requests WHERE id = $1 FOR UPDATE',
      [rma.id],
    );
    const locked = lockedRes.rows[0];
    if (!locked) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy yêu cầu RMA "${rmaIdOrCode}".`,
      );
    }
    if (locked.status === RmaStatus.RMA_REJECTED) {
      return { alreadyRejected: true as const, locked };
    }
    if (
      locked.status === RmaStatus.RMA_COMPLETED ||
      locked.status === RmaStatus.QC_PASSED ||
      locked.status === RmaStatus.REFUND_PROCESSING ||
      locked.status === RmaStatus.QC_FAILED ||
      locked.status === RmaStatus.EXCHANGE_SHIPPED
    ) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `Không thể từ chối yêu cầu RMA đã hoàn tất hoặc đang hoàn tiền (trạng thái hiện tại: ${locked.status}).`,
        { currentStatus: locked.status },
      );
    }

    const updatedRes = await tx.query<RmaRow>(
      `UPDATE rma_requests
       SET status = $2,
           rejection_reason = $3,
           rejected_by = $4,
           rejected_at = NOW(),
           updated_at = NOW()
       WHERE id = $1
         AND status NOT IN ($5, $6, $7, $8, $9, $10)
       RETURNING *`,
      [
        rma.id,
        RmaStatus.RMA_REJECTED,
        input.reason.trim(),
        rejectedBy,
        RmaStatus.RMA_REJECTED,
        RmaStatus.RMA_COMPLETED,
        RmaStatus.QC_PASSED,
        RmaStatus.REFUND_PROCESSING,
        RmaStatus.QC_FAILED,
        RmaStatus.EXCHANGE_SHIPPED,
      ],
    );
    if (updatedRes.rowCount === 0 || updatedRes.rows.length === 0) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        'Trạng thái yêu cầu RMA vừa thay đổi và không thể từ chối.',
      );
    }

    await ctx.writeOutbox(tx, {
      eventName: 'rma.rejected',
      aggregateType: 'RMA',
      aggregateId: rma.id,
      correlationId: actor.correlationId,
      payload: {
        rmaId: rma.id,
        rmaCode: locked.rma_code,
        orderId: locked.order_id,
        reason: input.reason.trim(),
        rejectedBy,
      },
    });
    return { alreadyRejected: false as const, locked };
  });

  if (rejectOutcome.alreadyRejected) {
    const [currentHydrated] = await ctx.hydrateRmas([rejectOutcome.locked]);
    return {
      ...currentHydrated,
      before,
      after: currentHydrated,
      customerNotified: false,
    };
  }

  if (rejectOutcome.locked.exchange_reservation_id) {
    await ctx.upstream.releaseReservationNonFatal(
      rma.id,
      'CANCEL_RELEASE',
      rejectOutcome.locked.exchange_reservation_id,
      actor,
    );
  }

  let customerNotified = false;
  const orderRes = await ctx.db.query<OrderRow>('SELECT * FROM orders WHERE id = $1 LIMIT 1', [
    rma.order_id,
  ]);
  const parentOrder = orderRes.rows[0];
  if (parentOrder?.customer_email) {
    const shippingAddr = parseJsonValue<ShippingAddressSnapshot | null>(
      parentOrder.shipping_address_jsonb,
      null,
    );
    customerNotified = await ctx.upstream.notifyRmaRejectedNonFatal(
      {
        eventId: `rma-rejected:${rma.rma_code}`,
        rmaId: rma.id,
        rmaCode: rma.rma_code,
        orderCode: parentOrder.order_code,
        customerEmail: parentOrder.customer_email,
        customerPhone: parentOrder.customer_phone,
        customerName: shippingAddr?.recipientName ?? null,
        reason: input.reason.trim(),
        rejectedBy,
      },
      actor,
    );
  }

  if (parentOrder) {
    await ctx.upstream.emitRealtimeOrderEventNonFatal(
      {
        event: 'order:updated',
        orderId: parentOrder.id,
        orderCode: parentOrder.order_code,
        status: parentOrder.status as OrderStatus,
      },
      actor,
    );
  }

  const updated = await loadRmaByIdOrCode(ctx.db, rma.id);
  const [after] = await ctx.hydrateRmas([updated!]);
  return {
    ...after,
    before,
    after,
    customerNotified,
  };
}

export async function completeRmaQcEngine(
  ctx: OrderRmaEngineContext,
  rmaIdOrCode: string,
  rawBody: unknown,
  trace: string | TraceContext | OrderActorContext,
): Promise<RmaRequestDTO> {
  const correlationId = typeof trace === 'string' ? trace : trace.correlationId;
  const traceparent = typeof trace === 'string' ? undefined : trace.traceparent;
  const actorCtx =
    typeof trace === 'object' && 'actorRoles' in trace ? (trace as OrderActorContext) : null;
  const input = parseWithZod(ExtendedCompleteRmaQcDtoSchema, rawBody);
  const rma = await loadRmaByIdOrCode(ctx.db, rmaIdOrCode);
  if (!rma) {
    throw new ApiDomainException(
      HttpStatus.NOT_FOUND,
      ErrorCode.NOT_FOUND,
      `Không tìm thấy yêu cầu RMA "${rmaIdOrCode}".`,
    );
  }

  if (rma.status === RmaStatus.RMA_COMPLETED) {
    const [hydrated] = await ctx.hydrateRmas([rma]);
    return hydrated;
  }

  const [rmaItemsRes, orderRes, shipmentRes, orderItemsAllRes] = await Promise.all([
    ctx.db.query<RmaItemRow>('SELECT * FROM rma_items WHERE rma_id = $1 ORDER BY id ASC', [
      rma.id,
    ]),
    ctx.db.query<OrderRow>('SELECT * FROM orders WHERE id = $1 LIMIT 1', [rma.order_id]),
    ctx.db.query<ShipmentRow>(
      'SELECT * FROM shipments WHERE order_id = $1 AND cancelled_at IS NULL ORDER BY updated_at DESC LIMIT 1',
      [rma.order_id],
    ),
    ctx.db.query<OrderItemRow>('SELECT * FROM order_items WHERE order_id = $1 ORDER BY id ASC', [
      rma.order_id,
    ]),
  ]);

  const rmaItemsList = rmaItemsRes.rows;
  const rmaItem = rmaItemsList[0];
  const order = orderRes.rows[0];
  const orderShipment = shipmentRes.rows[0] ?? null;
  if (!rmaItem || !order) {
    throw new ApiDomainException(
      HttpStatus.NOT_FOUND,
      ErrorCode.NOT_FOUND,
      'Dữ liệu sản phẩm hoặc đơn hàng gốc của yêu cầu RMA không tồn tại.',
    );
  }

  const orderItemById = new Map<string, OrderItemRow>();
  for (const oi of orderItemsAllRes.rows) {
    orderItemById.set(oi.id, oi);
  }
  const orderItem = orderItemById.get(rmaItem.order_item_id);
  if (!orderItem) {
    throw new ApiDomainException(
      HttpStatus.NOT_FOUND,
      ErrorCode.NOT_FOUND,
      'Không tìm thấy dòng đơn hàng gốc cho yêu cầu RMA.',
    );
  }

  let warehouseCodeFromId: string | null = null;
  if (!input.warehouseCode && input.warehouseId?.trim()) {
    const warehouses = await ctx.fetchWarehousesSafe(trace);
    const matchedWh = warehouses.find(
      (w) =>
        w.id === input.warehouseId!.trim() ||
        w.code.toUpperCase() === input.warehouseId!.trim().toUpperCase(),
    );
    warehouseCodeFromId = matchedWh?.code ?? null;
  }

  // Inspection passed but a later step (stock, refund) failed: they are all safe to repeat, so staff can finish it.
  const unfinishedStatuses: readonly string[] = [RmaStatus.QC_PASSED, RmaStatus.REFUND_PROCESSING];
  const resolvedWarehouseCode =
    (unfinishedStatuses.includes(rma.status) && rma.qc_warehouse_code) ||
    input.warehouseCode?.trim() ||
    warehouseCodeFromId ||
    orderItem.assigned_warehouse_code?.trim() ||
    orderShipment?.warehouse_code?.trim() ||
    'HN_ATELIER';
  const resolvedInspectorId =
    input.inspectorId?.trim() ||
    actorCtx?.actorEmail?.trim() ||
    actorCtx?.userId?.trim() ||
    'warehouse-qc';

  const qcReturnTracking = input.returnTrackingNumber?.trim() || null;
  const qcReturnCarrier = input.returnCarrierCode?.trim().toUpperCase() || null;
  const qcPayload = {
    tagsIntact: input.tagsIntact,
    unwashed: input.unwashed,
    noStainsOrOdor: input.noStainsOrOdor,
    passed: input.passed,
    ...(input.inspectorNote !== undefined ? { inspectorNote: input.inspectorNote } : {}),
    ...(input.evidencePhotoUrls !== undefined
      ? { evidencePhotoUrls: validateRmaEvidencePhotoUrls(input.evidencePhotoUrls) }
      : {}),
    ...(qcReturnTracking ? { returnTrackingNumber: qcReturnTracking } : {}),
    ...(qcReturnCarrier ? { returnCarrierCode: qcReturnCarrier } : {}),
    warehouseCode: resolvedWarehouseCode,
    inspectorId: resolvedInspectorId,
    inspectedAt: new Date().toISOString(),
  };

  const qcClaimableStatuses: readonly RmaStatus[] = [
    RmaStatus.RMA_REQUESTED,
    RmaStatus.RETURN_IN_TRANSIT,
    RmaStatus.EXCHANGE_RESERVED,
    RmaStatus.INSTANT_2WAY_DISPATCHED,
    RmaStatus.QC_INSPECTING,
  ];

  if (!input.passed) {
    const failOutcome = await ctx.db.transaction(async (tx) => {
      const lockedRes = await tx.query<RmaRow>(
        'SELECT * FROM rma_requests WHERE id = $1 FOR UPDATE',
        [rma.id],
      );
      const locked = lockedRes.rows[0];
      if (!locked) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy yêu cầu RMA "${rmaIdOrCode}".`,
        );
      }
      if (locked.status === RmaStatus.QC_FAILED) {
        return { alreadyFailed: true as const, row: locked };
      }
      if (!qcClaimableStatuses.includes(locked.status as RmaStatus)) {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `Không thể ghi nhận QC thất bại khi RMA đang ở trạng thái ${locked.status}.`,
          { currentStatus: locked.status },
        );
      }

      const updatedRes = await tx.query<RmaRow>(
        `UPDATE rma_requests
         SET status = $2,
             qc_checklist_jsonb = $3::jsonb,
             qc_warehouse_code = $4,
             qc_inspector_id = $5,
             updated_at = NOW()
         WHERE id = $1
           AND status IN ($6, $7, $8, $9, $10)
         RETURNING *`,
        [
          rma.id,
          RmaStatus.QC_FAILED,
          JSON.stringify(qcPayload),
          resolvedWarehouseCode,
          resolvedInspectorId,
          RmaStatus.RMA_REQUESTED,
          RmaStatus.RETURN_IN_TRANSIT,
          RmaStatus.EXCHANGE_RESERVED,
          RmaStatus.INSTANT_2WAY_DISPATCHED,
          RmaStatus.QC_INSPECTING,
        ],
      );
      if (updatedRes.rowCount === 0 || updatedRes.rows.length === 0) {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          'Yêu cầu RMA vừa thay đổi trạng thái trong lúc ghi nhận QC.',
        );
      }

      await ctx.writeOutbox(tx, {
        eventName: 'rma.qc_failed',
        aggregateType: 'RMA',
        aggregateId: rma.id,
        correlationId,
        traceparent,
        payload: {
          rmaId: rma.id,
          rmaCode: locked.rma_code,
          warehouseCode: resolvedWarehouseCode,
          inspectorId: resolvedInspectorId,
          qcResult: qcPayload,
        },
      });
      return { alreadyFailed: false as const, row: updatedRes.rows[0] };
    });

    if (!failOutcome.alreadyFailed && failOutcome.row.exchange_reservation_id) {
      await ctx.upstream.releaseReservationNonFatal(
        rma.id,
        'CANCEL_RELEASE',
        failOutcome.row.exchange_reservation_id,
        trace,
      );
    }

    if (!failOutcome.alreadyFailed) {
      await ctx.upstream.emitRealtimeOrderEventNonFatal(
        {
          event: 'order:updated',
          orderId: order.id,
          orderCode: order.order_code,
          status: order.status as OrderStatus,
        },
        trace,
      );
    }

    const [hydrated] = await ctx.hydrateRmas([failOutcome.row]);
    return hydrated;
  }

  const qcClaim = await ctx.db.transaction(async (tx) => {
    const lockedRes = await tx.query<RmaRow>(
      'SELECT * FROM rma_requests WHERE id = $1 FOR UPDATE',
      [rma.id],
    );
    const locked = lockedRes.rows[0];
    if (!locked) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy yêu cầu RMA "${rmaIdOrCode}".`,
      );
    }
    if (locked.status === RmaStatus.RMA_COMPLETED) {
      return { alreadyCompleted: true as const, row: locked };
    }
    const claimableStatuses = [...qcClaimableStatuses, ...unfinishedStatuses];
    if (!claimableStatuses.includes(locked.status)) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `Yêu cầu RMA đang ở trạng thái ${locked.status} và không thể thực hiện hoàn tất QC lúc này.`,
        { currentStatus: locked.status },
      );
    }

    const claimedRes = await tx.query<RmaRow>(
      `UPDATE rma_requests
       SET status = $2,
           qc_checklist_jsonb = $3::jsonb,
           qc_warehouse_code = $4,
           qc_inspector_id = $5,
           updated_at = NOW()
       WHERE id = $1
         AND status = ANY($6::text[])
       RETURNING *`,
      [
        rma.id,
        RmaStatus.QC_PASSED,
        JSON.stringify(qcPayload),
        resolvedWarehouseCode,
        resolvedInspectorId,
        claimableStatuses,
      ],
    );
    if (claimedRes.rowCount === 0 || claimedRes.rows.length === 0) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        'Yêu cầu RMA đang được xử lý QC bởi một yêu cầu khác.',
      );
    }
    return { alreadyCompleted: false as const, row: claimedRes.rows[0] };
  });

  if (qcClaim.alreadyCompleted) {
    const [hydrated] = await ctx.hydrateRmas([qcClaim.row]);
    return hydrated;
  }

  const claimedRma = qcClaim.row;
  const isWarrantyRepairQc = claimedRma.rma_type === RmaType.WARRANTY_REPAIR;

  const restockable = !isWarrantyRepairQc && rma.reason_code !== RmaReasonCode.LOI_SAN_XUAT;
  let totalRmaQty = 0;
  let totalRestockCogsReversalVnd = 0;
  let totalRmaShrinkageLossVnd = 0;
  let totalRefundableForLinesVnd = 0;
  let primaryUnitCostSnapshotVnd = 0;
  const rmaRefundItems: Array<{
    orderItemId: string;
    skuId: string;
    skuCode: string;
    itemName: string;
    productName: string;
    qty: number;
    unitPriceVnd: number;
    netRefundableUnitVnd: number;
    refundLineVnd: number;
  }> = [];
  const supplierBatchCode = orderItem.supplier_batch_code ?? rmaItem.supplier_batch_code ?? null;

  for (let idx = 0; idx < rmaItemsList.length; idx += 1) {
    const lineRma = rmaItemsList[idx]!;
    const lineOi = orderItemById.get(lineRma.order_item_id) ?? orderItem;
    const lineQty = Number(lineRma.qty);
    const lineUnitCost =
      lineOi.unit_cost_snapshot_vnd !== null && lineOi.unit_cost_snapshot_vnd !== undefined
        ? Math.max(0, Math.round(Number(lineOi.unit_cost_snapshot_vnd)))
        : lineOi.cogs_total_vnd !== null &&
            lineOi.cogs_total_vnd !== undefined &&
            Number(lineOi.qty) > 0
          ? Math.max(0, Math.round(Number(lineOi.cogs_total_vnd) / Number(lineOi.qty)))
          : 0;
    if (idx === 0) {
      primaryUnitCostSnapshotVnd = lineUnitCost;
    }
    totalRmaQty += lineQty;
    if (isWarrantyRepairQc) {
      continue;
    }
    totalRestockCogsReversalVnd += restockable ? lineUnitCost * lineQty : 0;
    totalRmaShrinkageLossVnd += !restockable ? lineUnitCost * lineQty : 0;
    const lineRefundVnd = Number(lineOi.net_refundable_unit_vnd) * lineQty;
    totalRefundableForLinesVnd += lineRefundVnd;
    rmaRefundItems.push({
      orderItemId: lineOi.id,
      skuId: lineRma.sku_id,
      skuCode: lineOi.sku_code,
      itemName: `${lineOi.product_name} (${lineOi.color_name} - Size ${lineOi.size_code})`,
      productName: lineOi.product_name,
      qty: lineQty,
      unitPriceVnd: Number(lineOi.unit_price_vnd),
      netRefundableUnitVnd: Number(lineOi.net_refundable_unit_vnd),
      refundLineVnd: lineRefundVnd,
    });

    await ctx.upstream.rmaRestock(
      {
        rmaId: rma.id,
        orderId: order.id,
        skuId: lineRma.sku_id,
        qty: lineQty,
        restockable,
        warehouseCode: resolvedWarehouseCode,
        unitCostSnapshotVnd: lineUnitCost,
        supplierBatchCode: lineOi.supplier_batch_code ?? lineRma.supplier_batch_code ?? null,
        referenceId: rmaItemsList.length > 1 ? `${rma.rma_code}:${idx + 1}` : rma.rma_code,
        actorId: resolvedInspectorId,
        note: input.inspectorNote,
      },
      trace,
    );
  }

  const rmaQty = totalRmaQty;
  const unitCostSnapshotVnd = primaryUnitCostSnapshotVnd;
  const restockCogsReversalVnd = totalRestockCogsReversalVnd;
  const rmaShrinkageLossVnd = totalRmaShrinkageLossVnd;

  let finalRefundAmountVnd = Number(rma.refund_amount_vnd ?? 0);
  let refundTransactionId: string | null = rma.refund_transaction_id;

  if (claimedRma.rma_type === RmaType.RETURN_REFUND) {
    finalRefundAmountVnd = totalRefundableForLinesVnd;

    const refundClaimRes = await ctx.db.query(
      `UPDATE rma_requests
       SET status = $2,
           refund_amount_vnd = $3,
           updated_at = NOW()
       WHERE id = $1
         AND status = $4`,
      [rma.id, RmaStatus.REFUND_PROCESSING, finalRefundAmountVnd, RmaStatus.QC_PASSED],
    );
    if (refundClaimRes.rowCount === 0) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        'Trạng thái yêu cầu RMA đã thay đổi trước khi kích hoạt hoàn tiền.',
      );
    }

    if (finalRefundAmountVnd > 0) {
      const refundRes = await ctx.upstream.createRefund(
        {
          orderId: order.id,
          orderCode: order.order_code,
          amountVnd: finalRefundAmountVnd,
          reason: 'RMA_PARTIAL_REFUND',
          rmaId: rma.id,
          idempotencyKey: `rma-refund:${rma.id}`,
        },
        trace,
      );
      refundTransactionId = refundRes.refundId;
      // Staff may have refunded this return by hand, with their own amount, before finishing it here.
      finalRefundAmountVnd = refundRes.amountVnd ?? finalRefundAmountVnd;
    }
  } else if (
    !isWarrantyRepairQc &&
    claimedRma.exchange_reservation_id &&
    !claimedRma.replacement_order_id
  ) {
    await ctx.upstream.commitReservation(rma.id, claimedRma.exchange_reservation_id, trace);
    await ctx.db.query(
      `UPDATE rma_requests
       SET status = $2, updated_at = NOW()
       WHERE id = $1
         AND status = $3`,
      [rma.id, RmaStatus.EXCHANGE_SHIPPED, RmaStatus.QC_PASSED],
    );
  }
  if (isWarrantyRepairQc) {
    finalRefundAmountVnd = 0;
  }

  const approvedAtIso = new Date().toISOString();
  await ctx.db.transaction(async (tx) => {
    const finalizeRes = await tx.query(
      `UPDATE rma_requests
       SET status = $2,
           refund_amount_vnd = $3,
           refund_transaction_id = $4,
           restock_cogs_reversal_vnd = $5,
           rma_shrinkage_loss_vnd = $6,
           qc_warehouse_code = $7,
           qc_inspector_id = $8,
           updated_at = NOW()
       WHERE id = $1
         AND status IN ($9, $10, $11)`,
      [
        rma.id,
        RmaStatus.RMA_COMPLETED,
        finalRefundAmountVnd,
        refundTransactionId,
        restockCogsReversalVnd,
        rmaShrinkageLossVnd,
        resolvedWarehouseCode,
        resolvedInspectorId,
        RmaStatus.QC_PASSED,
        RmaStatus.REFUND_PROCESSING,
        RmaStatus.EXCHANGE_SHIPPED,
      ],
    );
    if (finalizeRes.rowCount === 0) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        'Trạng thái yêu cầu RMA đã thay đổi trước khi hoàn tất QC.',
      );
    }
    if (qcReturnTracking) {
      await tx.query(
        `UPDATE rma_requests SET return_tracking_code = $2 WHERE id = $1`,
        [rma.id, qcReturnTracking],
      );
    }

    await ctx.writeOutbox(tx, {
      eventId: `rma.qc_completed:${rma.id}`,
      eventName: EVENT_NAMES.RMA_QC_COMPLETED,
      aggregateType: 'RMA',
      aggregateId: rma.id,
      correlationId,
      traceparent,
      payload: {
        rmaId: rma.id,
        rmaCode: rma.rma_code,
        orderId: order.id,
        orderCode: order.order_code,
        orderItemId: orderItem.id,
        warehouseCode: resolvedWarehouseCode,
        inspectorId: resolvedInspectorId,
        skuId: rmaItem.sku_id,
        skuCode: orderItem.sku_code,
        qty: rmaQty,
        restockable,
        unitCostSnapshotVnd,
        restockCogsReversalVnd,
        rmaShrinkageLossVnd,
        supplierBatchCode,
        refundAmountVnd: finalRefundAmountVnd,
        note: input.inspectorNote,
        inspectedAt: qcPayload.inspectedAt,
      },
    });

    let isPartialRefund = false;
    if (rma.rma_type === RmaType.RETURN_REFUND && finalRefundAmountVnd > 0) {
      const totalOrderActiveQty = orderItemsAllRes.rows.reduce(
        (sum, oi) => sum + Math.max(0, Number(oi.qty) - Number(oi.cancelled_qty ?? 0)),
        0,
      );
      isPartialRefund =
        finalRefundAmountVnd < Number(order.grand_total_vnd) || totalRmaQty < totalOrderActiveQty;
      await ctx.writeOutbox(tx, {
        eventId: `rma.refund_approved:${rma.id}`,
        eventName: EVENT_NAMES.RMA_REFUND_APPROVED,
        aggregateType: 'RMA',
        aggregateId: rma.id,
        correlationId,
        traceparent,
        payload: {
          rmaId: rma.id,
          rmaCode: rma.rma_code,
          orderId: order.id,
          orderCode: order.order_code,
          customerId: order.user_id,
          customerEmail: order.customer_email,
          customerPhone: order.customer_phone,
          refundAmountVnd: finalRefundAmountVnd,
          isPartialRefund,
          rmaItems: rmaRefundItems,
          affiliateCode: order.affiliate_code ?? null,
          referralCode: order.referral_code ?? null,
          loyaltyPointsUsed: Math.max(0, Math.trunc(Number(order.loyalty_points_used ?? 0))),
          loyaltyDiscountVnd: Math.max(0, Math.round(Number(order.loyalty_discount_vnd ?? 0))),
          approvedBy: resolvedInspectorId,
          reason: 'RMA_PARTIAL_REFUND',
          approvedAt: approvedAtIso,
        },
      });
    }
    return isPartialRefund;
  });

  const rmaPostCommitTasks: Promise<unknown>[] = [
    ctx.publishDomainEventNonFatal(
      EVENT_NAMES.RMA_QC_COMPLETED,
      {
        rmaId: rma.id,
        orderId: order.id,
        orderCode: order.order_code,
        orderItemId: orderItem.id,
        warehouseCode: resolvedWarehouseCode,
        inspectorId: resolvedInspectorId,
        skuId: rmaItem.sku_id,
        skuCode: orderItem.sku_code,
        qty: rmaQty,
        restockable,
        unitCostSnapshotVnd,
        restockCogsReversalVnd,
        rmaShrinkageLossVnd,
        supplierBatchCode,
        ...(finalRefundAmountVnd > 0 ? { refundAmountVnd: finalRefundAmountVnd } : {}),
        inspectedAt: qcPayload.inspectedAt,
      },
      correlationId,
      `rma-qc-completed:${rma.id}`,
    ),
  ];

  if (rma.rma_type === RmaType.RETURN_REFUND && finalRefundAmountVnd > 0) {
    const orderNetMerchVnd = Math.max(
      1,
      Number(order.subtotal_vnd) -
        Number(order.combo_discount_vnd) -
        Number(order.voucher_discount_vnd) -
        Number(order.loyalty_discount_vnd ?? 0),
    );
    const totalOrderActiveQty = orderItemsAllRes.rows.reduce(
      (sum, oi) => sum + Math.max(0, Number(oi.qty) - Number(oi.cancelled_qty ?? 0)),
      0,
    );
    const isFullRefund =
      finalRefundAmountVnd >= Number(order.grand_total_vnd) && totalRmaQty >= totalOrderActiveQty;

    if (order.user_id && typeof ctx.upstream.clawbackLoyaltyRmaNonFatal === 'function') {
      rmaPostCommitTasks.push(
        ctx.upstream.clawbackLoyaltyRmaNonFatal(
          {
            userId: order.user_id,
            orderId: order.id,
            orderCode: order.order_code,
            rmaId: rma.id,
            refundAmountVnd: finalRefundAmountVnd,
            orderNetTotalVnd: orderNetMerchVnd,
            idempotencyKey: `clawback:rma:${rma.id}`,
            note: `Thu hồi điểm do hoàn trả RMA ${rma.rma_code}`,
          },
          trace,
        ),
      );
    }

    if (
      (order.affiliate_code ||
        (order as OrderRow & { external_creator_handle?: string | null })
          .external_creator_handle) &&
      typeof ctx.upstream.clawbackAffiliateRmaNonFatal === 'function'
    ) {
      const clawbackItems = rmaItemsList
        .filter(() => !isWarrantyRepairQc)
        .map((lineRma) => {
          const matchedOi =
            orderItemsAllRes.rows.find((oi) => oi.id === lineRma.order_item_id) ?? orderItem;
          return {
            orderItemId: matchedOi.id,
            productId: matchedOi.product_id,
            skuId: lineRma.sku_id,
            skuCode: matchedOi.sku_code,
            returnedQty: Math.max(1, Number(lineRma.qty)),
          };
        });
      const clawbackFn = ctx.upstream.clawbackAffiliateRmaNonFatal.bind(
        ctx.upstream,
      ) as unknown as (
        payload: {
          orderId: string;
          orderCode: string;
          rmaId: string;
          refundAmountVnd: number;
          isFullRefund: boolean;
          reason?: string;
          eventId?: string;
          items: Array<{
            orderItemId: string;
            productId: string;
            skuId: string;
            skuCode: string;
            returnedQty: number;
          }>;
        },
        traceCtx: string | TraceContext,
      ) => Promise<void>;
      rmaPostCommitTasks.push(
        clawbackFn(
          {
            orderId: order.id,
            orderCode: order.order_code,
            rmaId: rma.id,
            refundAmountVnd: finalRefundAmountVnd,
            isFullRefund,
            reason: `RMA_REFUND_APPROVED:${rma.rma_code}`,
            eventId: `rma.refund_approved:${rma.id}`,
            items: clawbackItems,
          },
          trace,
        ),
      );
    }
    if (order.customer_email && typeof ctx.upstream.notifyOrderRefundNonFatal === 'function') {
      rmaPostCommitTasks.push(
        ctx.upstream.notifyOrderRefundNonFatal(
          {
            eventId: `order-refund:rma:${rma.id}`,
            orderCode: order.order_code,
            orderId: order.id,
            rmaId: rma.id,
            customerEmail: order.customer_email,
            customerPhone: order.customer_phone,
            customerName: extractRecipientNameFromOrderAddress(order.shipping_address_jsonb),
            refundAmountVnd: finalRefundAmountVnd,
            reason: input.inspectorNote?.trim() || `Hoàn tiền đổi trả RMA ${rma.rma_code}`,
            sourceEvent: EVENT_NAMES.RMA_REFUND_APPROVED,
          },
          trace,
        ),
      );
    }
  }

  rmaPostCommitTasks.push(
    ctx.upstream.emitRealtimeOrderEventNonFatal(
      {
        event: 'order:updated',
        orderId: order.id,
        orderCode: order.order_code,
        status: order.status as OrderStatus,
      },
      trace,
    ),
  );

  await Promise.allSettled(rmaPostCommitTasks);

  const completedRow = await loadRmaByIdOrCode(ctx.db, rma.id);
  const [hydrated] = await ctx.hydrateRmas([completedRow!]);
  return hydrated;
}

export async function createReplacementOrderForRmaEngine(
  ctx: OrderRmaEngineContext,
  rmaIdOrCode: string,
  rawBody: unknown,
  actor: OrderActorContext,
): Promise<CreateReplacementOrderResult> {
  const input = parseWithZod(CreateReplacementOrderSchema, rawBody ?? {});
  const rma = await loadRmaByIdOrCode(ctx.db, rmaIdOrCode);
  if (!rma) {
    throw new ApiDomainException(
      HttpStatus.NOT_FOUND,
      ErrorCode.NOT_FOUND,
      `Không tìm thấy yêu cầu RMA "${rmaIdOrCode}".`,
    );
  }

  if (rma.replacement_order_id) {
    const [hydratedRma] = await ctx.hydrateRmas([rma]);
    const existingReplacement = await ctx.loadAndHydrateOrderById(rma.replacement_order_id);
    return {
      rma: hydratedRma,
      replacementOrder: existingReplacement,
      priceDifferenceVnd: Number(rma.price_difference_vnd ?? 0),
      idempotentReplay: true,
    };
  }

  if (
    rma.status === RmaStatus.RMA_REJECTED ||
    rma.status === RmaStatus.QC_FAILED ||
    rma.rma_type === RmaType.WARRANTY_REPAIR
  ) {
    throw new ApiDomainException(
      HttpStatus.CONFLICT,
      ErrorCode.CONFLICT,
      `Không thể tạo đơn đổi thay thế cho RMA loại ${rma.rma_type} hoặc đang ở trạng thái ${rma.status}.`,
    );
  }

  const [parentOrderRes, rmaItemsRes, parentItemsRes] = await Promise.all([
    ctx.db.query<OrderRow>('SELECT * FROM orders WHERE id = $1 LIMIT 1', [rma.order_id]),
    ctx.db.query<RmaItemRow>('SELECT * FROM rma_items WHERE rma_id = $1 ORDER BY id ASC', [
      rma.id,
    ]),
    ctx.db.query<OrderItemRow>('SELECT * FROM order_items WHERE order_id = $1 ORDER BY id ASC', [
      rma.order_id,
    ]),
  ]);
  const parentOrder = parentOrderRes.rows[0];
  if (!parentOrder) {
    throw new ApiDomainException(
      HttpStatus.NOT_FOUND,
      ErrorCode.NOT_FOUND,
      'Không tìm thấy đơn hàng gốc của yêu cầu RMA.',
    );
  }

  const parentItemById = new Map(parentItemsRes.rows.map((oi) => [oi.id, oi]));
  const originalReturnedValueVnd = rmaItemsRes.rows.reduce((sum, ri) => {
    const oi = parentItemById.get(ri.order_item_id);
    return sum + Number(oi?.net_refundable_unit_vnd ?? 0) * Number(ri.qty || 1);
  }, 0);

  const requestedRepItems: Array<{ skuId: string; qty: number; warehouseCode?: string }> = [];
  if (input.items && input.items.length > 0) {
    for (const it of input.items) {
      requestedRepItems.push({
        skuId: it.skuId.trim(),
        qty: it.qty,
        warehouseCode: it.warehouseCode?.trim().toUpperCase(),
      });
    }
  } else if (input.targetSkuId?.trim()) {
    const totalQty = rmaItemsRes.rows.reduce((s, r) => s + Number(r.qty || 1), 0) || 1;
    requestedRepItems.push({
      skuId: input.targetSkuId.trim(),
      qty: totalQty,
      warehouseCode: input.warehouseCode?.trim().toUpperCase(),
    });
  } else {
    for (const ri of rmaItemsRes.rows) {
      const repSku = ri.replacement_sku_id ?? rma.replacement_sku_id;
      if (repSku) {
        requestedRepItems.push({
          skuId: repSku,
          qty: Number(ri.qty || 1),
          warehouseCode: input.warehouseCode?.trim().toUpperCase(),
        });
      }
    }
  }

  if (requestedRepItems.length === 0) {
    throw new ApiDomainException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      'Yêu cầu tạo đơn đổi thay thế cần có ít nhất một SKU thay thế hợp lệ (targetSkuId hoặc items[]).',
    );
  }

  const skuIds = Array.from(new Set(requestedRepItems.map((i) => i.skuId)));
  const snaps = await ctx.upstream.fetchSkusSnapshot({ skuIds }, actor);

  const resolvedLines: Array<{
    skuId: string;
    qty: number;
    warehouseCode: string | null;
    snap: CatalogSkuSnapshot;
  }> = [];
  for (const line of requestedRepItems) {
    const snap = snaps.get(line.skuId);
    if (!snap) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        `SKU thay thế "${line.skuId}" không tồn tại trong danh mục.`,
      );
    }
    resolvedLines.push({
      skuId: snap.skuId,
      qty: line.qty,
      warehouseCode: line.warehouseCode ?? input.warehouseCode?.trim().toUpperCase() ?? null,
      snap,
    });
  }

  const replacementSubtotalVnd = resolvedLines.reduce(
    (sum, l) => sum + l.snap.effectivePriceVnd * l.qty,
    0,
  );
  const priceDifferenceVnd = replacementSubtotalVnd - originalReturnedValueVnd;
  const payableGrandTotalVnd = Math.max(0, priceDifferenceVnd);

  const parentAddress = parseJsonValue<ShippingAddressSnapshot>(
    parentOrder.shipping_address_jsonb,
    {
      recipientName: 'Khách hàng Atelier',
      phone: parentOrder.customer_phone ?? '0900000000',
      provinceName: 'Thành phố Hà Nội',
      districtName: 'Quận Ba Đình',
      wardName: 'Phường Quán Thánh',
      streetLine: '18 Phan Đình Phùng',
    },
  );
  const nextAddress: ShippingAddressSnapshot = {
    ...parentAddress,
    ...(input.shippingAddress ?? {}),
  };
  const shippingMethod = input.carrier ?? (parentOrder.shipping_method as ShippingMethod);
  const preferredWh =
    input.warehouseCode?.trim().toUpperCase() ??
    resolvedLines.find((l) => l.warehouseCode)?.warehouseCode ??
    (isHcmProvince(nextAddress.provinceName || '') ? 'HCM_SHOWROOM' : 'HN_ATELIER');

  const replacementOrderId = crypto.randomUUID();
  const replacementOrderCode = generateReplacementOrderCode();
  const staffId = actor.userId && UUID_REGEX.test(actor.userId) ? actor.userId : null;

  // Release prior RMA exchange reservation atomically before reserving on replacementOrderId
  // so stock / committed_qty is deducted STRICTLY ONCE across approveRma -> completeRmaQc -> replacement order!
  if (rma.exchange_reservation_id) {
    await ctx.upstream.releaseReservationNonFatal(
      rma.id,
      'CANCEL_RELEASE',
      rma.exchange_reservation_id,
      actor,
    );
  }

  const reservation = await ctx.upstream.reserveStock(
    {
      referenceId: replacementOrderId,
      reservationType: 'SIZE_EXCHANGE',
      items: resolvedLines.map((l) => ({ skuId: l.skuId, qty: l.qty })),
      preferredWarehouseCode: preferredWh,
      ttlSeconds: 86_400,
      idempotencyKey: `rma-rep-res:${rma.id}`,
    },
    actor,
  );

  const whBySku = new Map<string, string>();
  for (const rIt of reservation.items ?? []) {
    if (rIt.skuId && rIt.warehouseCode) {
      whBySku.set(rIt.skuId, rIt.warehouseCode);
    }
  }

  try {
    await ctx.upstream.commitReservation(replacementOrderId, reservation.reservationId, actor);

    await ctx.db.transaction(async (tx) => {
      const insertedOrderRes = await tx.query<OrderRow>(
        `INSERT INTO orders (
           id, order_code, idempotency_key, user_id, guest_session_id,
           customer_email, customer_phone, status,
           order_channel, created_by_staff_id, parent_order_id, source_rma_id,
           edit_version, internal_note,
           subtotal_vnd, combo_discount_vnd, voucher_discount_vnd, voucher_code,
           packaging_fee_vnd, shipping_fee_vnd, deposit_required_vnd, grand_total_vnd,
           payment_method, shipping_method, shipping_address_jsonb,
           reservation_id, reservation_expires_at, paid_at,
           created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5,
           $6, $7, $8,
           $9, $10, $11, $12,
           1, $13,
           $14, 0, $15, NULL,
           0, 0, 0, $16::bigint,
           $17, $18, $19::jsonb,
           $20, $21::timestamptz, CASE WHEN $16::bigint = 0 THEN NOW() ELSE NULL END,
           NOW(), NOW()
         )
         RETURNING *`,
        [
          replacementOrderId,
          replacementOrderCode,
          `rma-replacement:${rma.id}`,
          parentOrder.user_id,
          parentOrder.guest_session_id,
          parentOrder.customer_email,
          parentOrder.customer_phone,
          OrderStatus.CONFIRMED,
          parentOrder.order_channel ?? OrderChannel.STOREFRONT,
          staffId,
          parentOrder.id,
          rma.id,
          input.note ?? `Đơn đổi thay thế từ ${rma.rma_code} (đơn gốc ${parentOrder.order_code})`,
          replacementSubtotalVnd,
          Math.min(replacementSubtotalVnd, originalReturnedValueVnd),
          payableGrandTotalVnd,
          payableGrandTotalVnd > 0 ? PaymentMethod.COD : parentOrder.payment_method,
          shippingMethod,
          JSON.stringify(nextAddress),
          reservation.reservationId,
          reservation.expiresAt,
        ],
      );

      await batchInsertOrderItems(
        tx,
        replacementOrderId,
        resolvedLines.map((line) => ({
          id: crypto.randomUUID(),
          productId: line.snap.productId,
          variantId: line.snap.variantId,
          skuId: line.snap.skuId,
          skuCode: line.snap.skuCode,
          productName: line.snap.productName,
          colorName: line.snap.colorName,
          sizeCode: line.snap.sizeCode,
          imageUrl: line.snap.imageUrl,
          unitPriceVnd: line.snap.effectivePriceVnd,
          allocatedDiscountVnd: 0,
          netRefundableUnitVnd: line.snap.effectivePriceVnd,
          qty: line.qty,
          bundleGroupId: null,
          isReturnable: true,
          assignedWarehouseCode: line.warehouseCode ?? whBySku.get(line.skuId) ?? preferredWh,
        })),
      );

      const repShipments = await ctx.ensureShipmentsForOrder(
        tx,
        insertedOrderRes.rows[0]!,
        preferredWh,
      );
      const firstTracking = repShipments[0]?.trackingCode ?? null;

      await tx.query(
        `UPDATE rma_requests
         SET replacement_order_id = $2,
             price_difference_vnd = $3,
             exchange_reservation_id = $4,
             exchange_tracking_code = COALESCE(exchange_tracking_code, $5),
             status = CASE WHEN status = 'RMA_REQUESTED' THEN 'EXCHANGE_RESERVED' ELSE status END,
             updated_at = NOW()
         WHERE id = $1`,
        [
          rma.id,
          replacementOrderId,
          priceDifferenceVnd,
          reservation.reservationId,
          firstTracking,
        ],
      );

      await ctx.writeOutbox(tx, {
        eventId: `rma.replacement_order_created:${rma.id}`,
        eventName: 'rma.replacement_order_created',
        aggregateType: 'RMA',
        aggregateId: rma.id,
        correlationId: actor.correlationId,
        traceparent: actor.traceparent,
        payload: {
          rmaId: rma.id,
          rmaCode: rma.rma_code,
          parentOrderId: parentOrder.id,
          parentOrderCode: parentOrder.order_code,
          replacementOrderId,
          replacementOrderCode,
          priceDifferenceVnd,
          trackingCode: firstTracking,
        },
      });
    });
    ctx.rabbitmq.notifyOutboxNewEvent?.();
  } catch (error: unknown) {
    await ctx.upstream.releaseReservationNonFatal(
      replacementOrderId,
      'CANCEL_RELEASE',
      reservation.reservationId,
      actor,
    );
    throw error;
  }

  const [updatedRmaRow, hydratedReplacement] = await Promise.all([
    loadRmaByIdOrCode(ctx.db, rma.id),
    ctx.loadAndHydrateOrderById(replacementOrderId),
  ]);
  const [hydratedRma] = await ctx.hydrateRmas([updatedRmaRow!]);

  await Promise.allSettled([
    ctx.upstream.emitRealtimeOrderEventNonFatal(
      {
        event: 'order:updated',
        orderId: parentOrder.id,
        orderCode: parentOrder.order_code,
        status: parentOrder.status as OrderStatus,
      },
      actor,
    ),
    ctx.upstream.emitRealtimeOrderEventNonFatal(
      {
        event: 'order:updated',
        orderId: hydratedReplacement.id,
        orderCode: hydratedReplacement.orderCode,
        status: hydratedReplacement.status,
      },
      actor,
    ),
  ]);

  return {
    rma: hydratedRma,
    replacementOrder: hydratedReplacement,
    priceDifferenceVnd,
    idempotentReplay: false,
  };
}

export async function getRmaStatsEngine(
  db: OrderRmaEngineContext['db'],
  params: {
    productId?: string;
    periodDays?: number;
  },
): Promise<RmaStatsSummaryDTO> {
  const periodDays = Math.min(365, Math.max(1, Math.round(params.periodDays ?? 30)));
  const cleanProductId =
    params.productId && UUID_REGEX.test(params.productId.trim()) ? params.productId.trim() : null;

  const queryParams: unknown[] = [String(periodDays)];
  let productClause = '';
  if (cleanProductId) {
    queryParams.push(cleanProductId);
    productClause = `AND ri.product_id = $${queryParams.length}::uuid`;
  }

  const rmaDataRes = await db.query<{
    rma_code: string;
    reason_code: string;
    customer_note: string;
    product_id: string;
    size_purchased: string;
    qty: string | number;
    supplier_batch_code: string | null;
    product_name: string | null;
    sku_code: string | null;
    created_at: string | Date;
  }>(
    `SELECT r.rma_code, r.reason_code, r.customer_note, r.created_at,
            ri.product_id, ri.size_purchased, ri.qty, ri.supplier_batch_code,
            oi.product_name, oi.sku_code
     FROM rma_requests r
     JOIN rma_items ri ON ri.rma_id = r.id
     LEFT JOIN order_items oi ON oi.id = ri.order_item_id
     WHERE r.created_at >= NOW() - ($1 || ' days')::interval
     ${productClause}
     ORDER BY r.created_at ASC`,
    queryParams,
  );

  const deliveredParams: unknown[] = [String(periodDays)];
  let deliveredProductJoin = '';
  let deliveredProductWhere = '';
  if (cleanProductId) {
    deliveredParams.push(cleanProductId);
    deliveredProductJoin = 'JOIN order_items oi ON oi.order_id = o.id';
    deliveredProductWhere = `AND oi.product_id = $${deliveredParams.length}::uuid`;
  }
  const deliveredRes = await db.query<{ cnt: string | number }>(
    `SELECT COUNT(DISTINCT o.id)::int AS cnt
     FROM orders o
     ${deliveredProductJoin}
     WHERE o.status IN ('DELIVERED', 'COMPLETED')
       AND COALESCE(o.delivered_at, o.created_at) >= NOW() - ($1 || ' days')::interval
       ${deliveredProductWhere}`,
    deliveredParams,
  );

  const totalDeliveredOrders = Number(deliveredRes.rows[0]?.cnt ?? 0);
  const totalRmaCount = rmaDataRes.rows.length;
  const overallReturnRatePct =
    totalRmaCount === 0
      ? 0
      : Math.min(
          100,
          Math.round((totalRmaCount / Math.max(totalDeliveredOrders, totalRmaCount)) * 10000) /
            100,
        );

  const byReason: Record<string, number> = {};
  const productAgg = new Map<
    string,
    {
      productId: string;
      productName?: string;
      skuCode?: string;
      totalRmas: number;
      byReason: Record<string, number>;
    }
  >();
  const batchAgg = new Map<
    string,
    {
      supplierBatchCode: string;
      productId: string;
      totalRmas: number;
      defectCount: number;
    }
  >();

  const sampleCustomerNotes: RmaStatsSummaryDTO['sampleCustomerNotes'] = [];

  for (const row of rmaDataRes.rows) {
    const reason = (row.reason_code || RmaReasonCode.KHAC) as RmaReasonCode;
    byReason[reason] = (byReason[reason] ?? 0) + 1;

    const prodEntry = productAgg.get(row.product_id) ?? {
      productId: row.product_id,
      productName: row.product_name ?? undefined,
      skuCode: row.sku_code ?? undefined,
      totalRmas: 0,
      byReason: {} as Record<string, number>,
    };
    prodEntry.totalRmas += 1;
    prodEntry.byReason[reason] = (prodEntry.byReason[reason] ?? 0) + 1;
    productAgg.set(row.product_id, prodEntry);

    if (row.supplier_batch_code) {
      const key = `${row.supplier_batch_code}::${row.product_id}`;
      const batchEntry = batchAgg.get(key) ?? {
        supplierBatchCode: row.supplier_batch_code,
        productId: row.product_id,
        totalRmas: 0,
        defectCount: 0,
      };
      batchEntry.totalRmas += 1;
      if (reason === RmaReasonCode.LOI_SAN_XUAT) {
        batchEntry.defectCount += 1;
      }
      batchAgg.set(key, batchEntry);
    }

    const cleanNote = truncateRmaCustomerNote(row.customer_note);
    if (cleanNote.length > 0 && sampleCustomerNotes.length < 5) {
      sampleCustomerNotes.push({
        rmaCode: row.rma_code,
        productId: row.product_id,
        sizePurchased: row.size_purchased || 'M',
        reasonCode: reason,
        customerNote: cleanNote,
      });
    }
  }

  const byProduct = Array.from(productAgg.values())
    .map((entry) => {
      const sortedReasons = Object.entries(entry.byReason).sort((a, b) => b[1] - a[1]);
      const dominantReasonCode = (sortedReasons[0]?.[0] ?? RmaReasonCode.KHAC) as RmaReasonCode;
      return {
        productId: entry.productId,
        productName: entry.productName,
        skuCode: entry.skuCode,
        totalRmas: entry.totalRmas,
        returnRatePct: Math.min(
          100,
          Math.round((entry.totalRmas / Math.max(totalDeliveredOrders, entry.totalRmas)) * 10000) /
            100,
        ),
        dominantReasonCode,
        byReason: entry.byReason,
      };
    })
    .sort((a, b) => b.totalRmas - a.totalRmas);

  const bySupplierBatch = Array.from(batchAgg.values()).sort((a, b) => b.totalRmas - a.totalRmas);

  return {
    periodDays,
    totalRmaCount,
    totalDeliveredOrders,
    overallReturnRatePct,
    byProduct,
    bySupplierBatch,
    byReason,
    sampleCustomerNotes,
  };
}
