import * as crypto from 'node:crypto';
import { HttpStatus } from '@nestjs/common';
import {
  CodReconciliationStatus,
  CodSettlementBatchStatus,
  CodSettlementImportSchema,
  CodSettlementMatchStatus,
  ErrorCode,
  EVENT_NAMES,
  type CodSettlementBatchDTO,
  type CodSettlementLineDTO,
} from '@atelier/contracts';
import { ApiDomainException, parseWithZod } from '../common/api-exception';
import {
  normalizeCodRemittanceJsonLines,
  parseCodRemittanceCsv,
  type ParsedCodRemittanceLine,
} from './cod-settlement.helper';
import {
  generateCodBatchCode,
  toIsoString,
  UUID_REGEX,
  type CodSettlementBatchRow,
  type CodSettlementLineRow,
  type OrderActorContext,
  type OrderRmaEngineContext,
  type OrderRow,
  type ShipmentRow,
} from './order-rma.types';

function mapCodBatchRow(
  row: CodSettlementBatchRow,
  lines?: CodSettlementLineDTO[],
): CodSettlementBatchDTO {
  return {
    id: row.id,
    batchCode: row.batch_code,
    carrier: row.carrier,
    statementRef: row.batch_code,
    fileName: row.file_name,
    status: (row.status as CodSettlementBatchStatus) ?? CodSettlementBatchStatus.RECONCILED,
    totalLines: Number(row.total_lines ?? 0),
    matchedCount: Number(row.matched_lines ?? 0),
    mismatchCount: Number(row.mismatch_lines ?? 0),
    notFoundCount: Number(row.not_found_lines ?? 0),
    alreadySettledCount: Number(row.already_settled_lines ?? 0),
    totalExpectedCodVnd: Number(row.total_expected_cod_vnd ?? 0),
    totalActualCodVnd: Number(row.total_actual_cod_vnd ?? 0),
    totalExpectedFeeVnd: Number(row.total_expected_fee_vnd ?? 0),
    totalActualFeeVnd: Number(row.total_actual_fee_vnd ?? 0),
    carrierFeeVarianceVnd: Number(row.total_carrier_fee_variance_vnd ?? 0),
    importedBy: row.imported_by,
    note: row.note,
    ...(lines ? { lines } : {}),
    createdAt: toIsoString(row.created_at) ?? new Date().toISOString(),
  };
}

function mapCodLineRow(row: CodSettlementLineRow): CodSettlementLineDTO {
  return {
    id: row.id,
    batchId: row.batch_id,
    shipmentId: row.shipment_id,
    orderId: row.order_id,
    orderCode: row.order_code,
    trackingCode: row.tracking_code,
    expectedCodVnd: Number(row.expected_cod_vnd ?? 0),
    actualCodVnd: Number(row.actual_cod_vnd ?? 0),
    codVarianceVnd: Number(row.cod_variance_vnd ?? 0),
    expectedFeeVnd: Number(row.expected_fee_vnd ?? 0),
    actualFeeVnd: Number(row.actual_fee_vnd ?? 0),
    carrierFeeVarianceVnd: Number(row.carrier_fee_variance_vnd ?? 0),
    matchStatus: row.match_status as CodSettlementMatchStatus,
    settledAt: toIsoString(row.remitted_at),
    note: null,
  };
}

export async function importCodSettlementEngine(
  ctx: Pick<OrderRmaEngineContext, 'db' | 'rabbitmq' | 'writeOutbox'> & {
    upstream?: Pick<OrderRmaEngineContext['upstream'], 'emitRealtimeOrderEventNonFatal'>;
  },
  rawBody: unknown,
  actor: OrderActorContext,
): Promise<CodSettlementBatchDTO> {
  const input = parseWithZod(CodSettlementImportSchema, rawBody);
  const carrier = String(input.carrier).trim().toUpperCase();
  const sourceFormat = input.csvContent ? 'CSV' : 'JSON';

  const parsedLines: ParsedCodRemittanceLine[] = input.csvContent
    ? parseCodRemittanceCsv(input.csvContent)
    : normalizeCodRemittanceJsonLines((input.lines ?? []) as unknown as Record<string, unknown>[]);

  if (parsedLines.length === 0) {
    throw new ApiDomainException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      'Bảng kê đối soát COD không có dòng vận đơn hợp lệ nào.',
    );
  }

  const batchId = crypto.randomUUID();
  const batchCode = input.statementRef?.trim() || generateCodBatchCode();
  const importedBy = actor.actorEmail?.trim() || actor.userId?.trim() || 'super-admin';

  let matchedCount = 0;
  let mismatchCount = 0;
  let notFoundCount = 0;
  let alreadySettledCount = 0;
  let totalExpectedCodVnd = 0;
  let totalActualCodVnd = 0;
  let totalExpectedFeeVnd = 0;
  let totalActualFeeVnd = 0;

  const lineDtos: CodSettlementLineDTO[] = [];
  const updatedOrdersForRealtime = new Map<string, OrderRow>();

  await ctx.db.transaction(async (tx) => {
    await tx.query(
      `INSERT INTO cod_settlement_batches (
         id, batch_code, carrier, source_format, file_name, imported_by,
         status, total_lines, note, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())`,
      [
        batchId,
        batchCode,
        carrier,
        sourceFormat,
        input.fileName ?? null,
        importedBy,
        CodSettlementBatchStatus.IMPORTED,
        parsedLines.length,
        input.note ?? null,
      ],
    );

    const trackingCodes = Array.from(
      new Set(parsedLines.map((l) => l.trackingCode).filter(Boolean)),
    );
    const shipmentsByTracking = new Map<string, ShipmentRow>();
    if (trackingCodes.length > 0) {
      const shipByTrackRes = await tx.query<ShipmentRow>(
        'SELECT * FROM shipments WHERE tracking_code = ANY($1::text[])',
        [trackingCodes],
      );
      for (const s of shipByTrackRes.rows) {
        if (!shipmentsByTracking.has(s.tracking_code)) {
          shipmentsByTracking.set(s.tracking_code, { ...s });
        }
      }
    }

    const fallbackOrderCodes = Array.from(
      new Set(
        parsedLines
          .filter((l) => !shipmentsByTracking.has(l.trackingCode) && l.orderCode)
          .map((l) => l.orderCode!),
      ),
    );
    const shipmentsByOrderCode = new Map<string, ShipmentRow>();
    if (fallbackOrderCodes.length > 0) {
      const shipByCodeRes = await tx.query<ShipmentRow & { _order_code: string }>(
        `SELECT s.*, o.order_code AS _order_code
         FROM shipments s
         JOIN orders o ON o.id = s.order_id
         WHERE o.order_code = ANY($1::text[]) AND s.cancelled_at IS NULL
         ORDER BY s.created_at ASC`,
        [fallbackOrderCodes],
      );
      for (const s of shipByCodeRes.rows) {
        if (!shipmentsByOrderCode.has(s._order_code)) {
          const existing = shipmentsByTracking.get(s.tracking_code);
          shipmentsByOrderCode.set(s._order_code, existing ?? { ...s });
        }
      }
    }

    const matchedOrderIds = Array.from(
      new Set([
        ...Array.from(shipmentsByTracking.values()).map((s) => s.order_id),
        ...Array.from(shipmentsByOrderCode.values()).map((s) => s.order_id),
      ]),
    );
    const ordersById = new Map<string, OrderRow>();
    if (matchedOrderIds.length > 0) {
      const ordersRes = await tx.query<OrderRow>(
        'SELECT * FROM orders WHERE id = ANY($1::uuid[])',
        [matchedOrderIds],
      );
      for (const o of ordersRes.rows) ordersById.set(o.id, o);
    }

    const lineInsertRows: Array<{
      id: string;
      shipmentId: string | null;
      orderId: string | null;
      orderCode: string | null;
      trackingCode: string;
      carrier: string;
      matchStatus: CodSettlementMatchStatus;
      expectedCodVnd: number;
      actualCodVnd: number;
      codVarianceVnd: number;
      expectedFeeVnd: number;
      actualFeeVnd: number;
      carrierFeeVarianceVnd: number;
      remittedAtIso: string;
      rawLineJson: string;
    }> = [];
    const matchedShipmentUpdates = new Map<string, number>();
    const matchedOrderPaidAtUpdates = new Map<string, string>();
    const mismatchShipmentUpdates = new Map<string, number>();
    const codCollectedOutboxEntries: Array<{
      order: OrderRow;
      shipment: ShipmentRow;
      actualCodVnd: number;
      actualFeeVnd: number;
      remittedAtIso: string;
    }> = [];

    for (const line of parsedLines) {
      const shipment =
        shipmentsByTracking.get(line.trackingCode) ??
        (line.orderCode ? shipmentsByOrderCode.get(line.orderCode) : undefined) ??
        null;
      const order = shipment ? (ordersById.get(shipment.order_id) ?? null) : null;

      const expectedCodVnd = shipment ? Number(shipment.cod_collect_vnd ?? 0) : 0;
      const actualCodVnd = line.actualCodVnd;
      const codVarianceVnd = actualCodVnd - expectedCodVnd;
      const expectedFeeVnd = shipment ? Number(shipment.actual_fee_vnd ?? 0) : 0;
      const actualFeeVnd = line.actualFeeVnd;
      const carrierFeeVarianceVnd = actualFeeVnd - expectedFeeVnd;

      let matchStatus: CodSettlementMatchStatus;
      if (!shipment || !order) {
        matchStatus = CodSettlementMatchStatus.NOT_FOUND;
        notFoundCount += 1;
      } else if (shipment.cod_reconciliation_status === CodReconciliationStatus.COD_REMITTED) {
        matchStatus = CodSettlementMatchStatus.ALREADY_SETTLED;
        alreadySettledCount += 1;
      } else if (actualCodVnd === expectedCodVnd) {
        matchStatus = CodSettlementMatchStatus.MATCHED;
        matchedCount += 1;
      } else {
        matchStatus = CodSettlementMatchStatus.AMOUNT_MISMATCH;
        mismatchCount += 1;
      }

      totalExpectedCodVnd += expectedCodVnd;
      totalActualCodVnd += actualCodVnd;
      totalExpectedFeeVnd += expectedFeeVnd;
      totalActualFeeVnd += actualFeeVnd;

      const remittedAtIso =
        line.remittedAt && !Number.isNaN(Date.parse(line.remittedAt))
          ? new Date(line.remittedAt).toISOString()
          : new Date().toISOString();

      const lineId = crypto.randomUUID();
      lineInsertRows.push({
        id: lineId,
        shipmentId: shipment?.id ?? null,
        orderId: order?.id ?? null,
        orderCode: order?.order_code ?? line.orderCode ?? null,
        trackingCode: line.trackingCode,
        carrier: line.carrier?.toUpperCase() || carrier,
        matchStatus,
        expectedCodVnd,
        actualCodVnd,
        codVarianceVnd,
        expectedFeeVnd,
        actualFeeVnd,
        carrierFeeVarianceVnd,
        remittedAtIso,
        rawLineJson: JSON.stringify(line.rawLine),
      });

      if (
        shipment &&
        order &&
        matchStatus === CodSettlementMatchStatus.MATCHED &&
        input.autoConfirmMatched
      ) {
        shipment.cod_reconciliation_status = CodReconciliationStatus.COD_REMITTED;
        matchedShipmentUpdates.set(shipment.id, actualCodVnd);
        if (!matchedOrderPaidAtUpdates.has(order.id)) {
          matchedOrderPaidAtUpdates.set(order.id, remittedAtIso);
        }
        codCollectedOutboxEntries.push({
          order,
          shipment,
          actualCodVnd,
          actualFeeVnd,
          remittedAtIso,
        });
        updatedOrdersForRealtime.set(order.id, order);
      } else if (shipment && matchStatus === CodSettlementMatchStatus.AMOUNT_MISMATCH) {
        shipment.cod_reconciliation_status = CodReconciliationStatus.AMOUNT_MISMATCH;
        mismatchShipmentUpdates.set(shipment.id, actualCodVnd);
        if (order) {
          updatedOrdersForRealtime.set(order.id, order);
        }
      }

      lineDtos.push({
        id: lineId,
        batchId,
        shipmentId: shipment?.id ?? null,
        orderId: order?.id ?? null,
        orderCode: order?.order_code ?? line.orderCode ?? null,
        trackingCode: line.trackingCode,
        expectedCodVnd,
        actualCodVnd,
        codVarianceVnd,
        expectedFeeVnd,
        actualFeeVnd,
        carrierFeeVarianceVnd,
        matchStatus,
        settledAt: matchStatus === CodSettlementMatchStatus.MATCHED ? remittedAtIso : null,
        note: null,
      });
    }

    if (lineInsertRows.length > 0) {
      await tx.query(
        `INSERT INTO cod_settlement_lines (
           id, batch_id, shipment_id, order_id, order_code,
           tracking_code, carrier, match_status,
           expected_cod_vnd, actual_cod_vnd, cod_variance_vnd,
           expected_fee_vnd, actual_fee_vnd, carrier_fee_variance_vnd,
           remitted_at, raw_line_jsonb, created_at
         )
         SELECT
           u.id, $2::uuid, u.shipment_id, u.order_id, u.order_code,
           u.tracking_code, u.carrier, u.match_status,
           u.expected_cod_vnd, u.actual_cod_vnd, u.cod_variance_vnd,
           u.expected_fee_vnd, u.actual_fee_vnd, u.carrier_fee_variance_vnd,
           u.remitted_at, u.raw_line_jsonb, NOW()
         FROM unnest(
           $1::uuid[], $3::uuid[], $4::uuid[], $5::text[],
           $6::text[], $7::text[], $8::text[],
           $9::bigint[], $10::bigint[], $11::bigint[],
           $12::bigint[], $13::bigint[], $14::bigint[],
           $15::timestamptz[], $16::jsonb[]
         ) AS u(
           id, shipment_id, order_id, order_code,
           tracking_code, carrier, match_status,
           expected_cod_vnd, actual_cod_vnd, cod_variance_vnd,
           expected_fee_vnd, actual_fee_vnd, carrier_fee_variance_vnd,
           remitted_at, raw_line_jsonb
         )`,
        [
          lineInsertRows.map((r) => r.id),
          batchId,
          lineInsertRows.map((r) => r.shipmentId),
          lineInsertRows.map((r) => r.orderId),
          lineInsertRows.map((r) => r.orderCode),
          lineInsertRows.map((r) => r.trackingCode),
          lineInsertRows.map((r) => r.carrier),
          lineInsertRows.map((r) => r.matchStatus),
          lineInsertRows.map((r) => r.expectedCodVnd),
          lineInsertRows.map((r) => r.actualCodVnd),
          lineInsertRows.map((r) => r.codVarianceVnd),
          lineInsertRows.map((r) => r.expectedFeeVnd),
          lineInsertRows.map((r) => r.actualFeeVnd),
          lineInsertRows.map((r) => r.carrierFeeVarianceVnd),
          lineInsertRows.map((r) => r.remittedAtIso),
          lineInsertRows.map((r) => r.rawLineJson),
        ],
      );
    }

    if (matchedShipmentUpdates.size > 0) {
      const entries = Array.from(matchedShipmentUpdates.entries());
      await tx.query(
        `UPDATE shipments s
         SET cod_reconciliation_status = $1,
             cod_remitted_vnd = v.actual_cod_vnd,
             status = CASE WHEN s.status <> 'DELIVERED' THEN 'DELIVERED' ELSE s.status END,
             updated_at = NOW()
         FROM unnest($2::uuid[], $3::bigint[]) AS v(id, actual_cod_vnd)
         WHERE s.id = v.id`,
        [
          CodReconciliationStatus.COD_REMITTED,
          entries.map(([id]) => id),
          entries.map(([, cod]) => cod),
        ],
      );
    }

    if (matchedOrderPaidAtUpdates.size > 0) {
      const entries = Array.from(matchedOrderPaidAtUpdates.entries());
      await tx.query(
        `UPDATE orders o
         SET paid_at = COALESCE(o.paid_at, v.remitted_at),
             updated_at = NOW()
         FROM unnest($1::uuid[], $2::timestamptz[]) AS v(id, remitted_at)
         WHERE o.id = v.id`,
        [entries.map(([id]) => id), entries.map(([, ts]) => ts)],
      );
    }

    if (mismatchShipmentUpdates.size > 0) {
      const entries = Array.from(mismatchShipmentUpdates.entries());
      await tx.query(
        `UPDATE shipments s
         SET cod_reconciliation_status = $1,
             cod_remitted_vnd = v.actual_cod_vnd,
             updated_at = NOW()
         FROM unnest($2::uuid[], $3::bigint[]) AS v(id, actual_cod_vnd)
         WHERE s.id = v.id`,
        [
          CodReconciliationStatus.AMOUNT_MISMATCH,
          entries.map(([id]) => id),
          entries.map(([, cod]) => cod),
        ],
      );
    }

    for (const entry of codCollectedOutboxEntries) {
      await ctx.writeOutbox(tx, {
        eventId: `order.cod_collected:settlement:${batchId}:${entry.shipment.id}`,
        eventName: EVENT_NAMES.ORDER_COD_COLLECTED,
        aggregateType: 'ORDER',
        aggregateId: entry.order.id,
        correlationId: actor.correlationId,
        traceparent: actor.traceparent,
        payload: {
          orderId: entry.order.id,
          orderCode: entry.order.order_code,
          shipmentId: entry.shipment.id,
          carrier: entry.shipment.carrier,
          amountVnd: entry.actualCodVnd,
          gatewayFeeVnd: entry.actualFeeVnd,
          netSettledVnd: Math.max(0, entry.actualCodVnd - entry.actualFeeVnd),
          collectedAt: entry.remittedAtIso,
        },
      });
    }

    const finalStatus =
      mismatchCount === 0 && notFoundCount === 0
        ? CodSettlementBatchStatus.RECONCILED
        : CodSettlementBatchStatus.PARTIAL_MISMATCH;

    await tx.query(
      `UPDATE cod_settlement_batches
       SET status = $2,
           matched_lines = $3,
           mismatch_lines = $4,
           not_found_lines = $5,
           already_settled_lines = $6,
           total_expected_cod_vnd = $7,
           total_actual_cod_vnd = $8,
           total_cod_variance_vnd = $9,
           total_expected_fee_vnd = $10,
           total_actual_fee_vnd = $11,
           total_carrier_fee_variance_vnd = $12
       WHERE id = $1`,
      [
        batchId,
        finalStatus,
        matchedCount,
        mismatchCount,
        notFoundCount,
        alreadySettledCount,
        totalExpectedCodVnd,
        totalActualCodVnd,
        totalActualCodVnd - totalExpectedCodVnd,
        totalExpectedFeeVnd,
        totalActualFeeVnd,
        totalActualFeeVnd - totalExpectedFeeVnd,
      ],
    );
  });
  ctx.rabbitmq.notifyOutboxNewEvent?.();

  if (ctx.upstream?.emitRealtimeOrderEventNonFatal && updatedOrdersForRealtime.size > 0) {
    await Promise.allSettled(
      Array.from(updatedOrdersForRealtime.values()).map((ord) =>
        ctx.upstream!.emitRealtimeOrderEventNonFatal(
          {
            event: 'order:updated',
            orderId: ord.id,
            orderCode: ord.order_code,
            status: ord.status as Parameters<
              OrderRmaEngineContext['upstream']['emitRealtimeOrderEventNonFatal']
            >[0]['status'],
          },
          actor,
        ),
      ),
    );
  }

  return {
    id: batchId,
    batchCode,
    carrier,
    statementRef: input.statementRef ?? batchCode,
    fileName: input.fileName ?? null,
    status:
      mismatchCount === 0 && notFoundCount === 0
        ? CodSettlementBatchStatus.RECONCILED
        : CodSettlementBatchStatus.PARTIAL_MISMATCH,
    totalLines: parsedLines.length,
    matchedCount,
    mismatchCount,
    notFoundCount,
    alreadySettledCount,
    totalExpectedCodVnd,
    totalActualCodVnd,
    totalExpectedFeeVnd,
    totalActualFeeVnd,
    carrierFeeVarianceVnd: totalActualFeeVnd - totalExpectedFeeVnd,
    importedBy,
    note: input.note ?? null,
    lines: lineDtos,
    createdAt: new Date().toISOString(),
  };
}

export async function listCodSettlementBatchesEngine(
  db: OrderRmaEngineContext['db'],
  filters: {
    carrier?: string;
    status?: string;
    limit?: number;
  },
): Promise<CodSettlementBatchDTO[]> {
  const clauses: string[] = [];
  const params: unknown[] = [];

  if (filters.carrier?.trim() && filters.carrier.trim().toUpperCase() !== 'ALL') {
    params.push(filters.carrier.trim().toUpperCase());
    clauses.push(`UPPER(carrier) = $${params.length}`);
  }
  if (filters.status?.trim() && filters.status.trim().toUpperCase() !== 'ALL') {
    params.push(filters.status.trim().toUpperCase());
    clauses.push(`UPPER(status) = $${params.length}`);
  }
  const limit = Math.min(200, Math.max(1, filters.limit ?? 50));
  params.push(limit);

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const batchRes = await db.query<CodSettlementBatchRow>(
    `SELECT * FROM cod_settlement_batches ${whereSql} ORDER BY created_at DESC LIMIT $${params.length}`,
    params,
  );
  if (batchRes.rows.length === 0) {
    return [];
  }

  const batchIds = batchRes.rows.map((b) => b.id);
  const linesRes = await db.query<CodSettlementLineRow>(
    `SELECT * FROM cod_settlement_lines WHERE batch_id = ANY($1::uuid[]) ORDER BY created_at ASC`,
    [batchIds],
  );
  const linesByBatch = new Map<string, CodSettlementLineDTO[]>();
  for (const lr of linesRes.rows) {
    const list = linesByBatch.get(lr.batch_id) ?? [];
    list.push(mapCodLineRow(lr));
    linesByBatch.set(lr.batch_id, list);
  }

  return batchRes.rows.map((b) => mapCodBatchRow(b, linesByBatch.get(b.id) ?? []));
}

export async function getCodSettlementBatchByIdEngine(
  db: OrderRmaEngineContext['db'],
  batchIdOrCode: string,
): Promise<CodSettlementBatchDTO> {
  const trimmed = batchIdOrCode.trim();
  const res = UUID_REGEX.test(trimmed)
    ? await db.query<CodSettlementBatchRow>(
        'SELECT * FROM cod_settlement_batches WHERE id = $1::uuid OR batch_code = $2 LIMIT 1',
        [trimmed, trimmed],
      )
    : await db.query<CodSettlementBatchRow>(
        'SELECT * FROM cod_settlement_batches WHERE batch_code = $1 LIMIT 1',
        [trimmed],
      );
  const batch = res.rows[0];
  if (!batch) {
    throw new ApiDomainException(
      HttpStatus.NOT_FOUND,
      ErrorCode.NOT_FOUND,
      `Không tìm thấy đợt đối soát COD "${batchIdOrCode}".`,
    );
  }
  const linesRes = await db.query<CodSettlementLineRow>(
    'SELECT * FROM cod_settlement_lines WHERE batch_id = $1 ORDER BY created_at ASC',
    [batch.id],
  );
  return mapCodBatchRow(
    batch,
    linesRes.rows.map((l) => mapCodLineRow(l)),
  );
}
