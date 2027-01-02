import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ErrorCode,
  EVENT_NAMES,
  OrderStatus,
  PaymentMethod,
  RmaReasonCode,
  RmaStatus,
  RmaType,
  ShippingMethod,
} from '@atelier/contracts';
import {
  createIsolatedPgClient,
  ensureOutboxAndProcessedEventsSchema,
  type AtelierDbClient,
  type AtelierDbExecutor,
  type OutboxPublishMessage,
} from '@atelier/db-client';
import type { OrderRmaConfig } from '../config/env';
import type { OrderDbService } from '../db/order-db.service';
import type { OrderRabbitMqService } from '../infra/rabbitmq.service';
import { OrderMessagingLifecycleService } from '../infra/order-messaging.service';
import { ShippingProviderRegistry } from '../shipping/shipping-provider.registry';
import type {
  CatalogSkuSnapshot,
  UpstreamServicesClient,
} from '../clients/upstream-services.client';
import { OrderRmaService, type OrderActorContext } from './order-rma.service';

const USER_1 = '11111111-1111-4111-8111-111111111111';
const SKU_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const SKU_2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const PROD_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const PROD_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
const VAR_1 = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
const VAR_2 = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2';

const SHIPPING_ADDRESS = {
  recipientName: 'Nguyễn Minh Anh',
  phone: '0901234567',
  provinceName: 'Thành phố Hà Nội',
  districtName: 'Quận Ba Đình',
  wardName: 'Phường Quán Thánh',
  streetLine: '18 Phan Đình Phùng',
  provinceCode: '01',
  districtCode: '001',
  wardCode: '00013',
};

function createTestConfig(): OrderRmaConfig {
  return {
    serviceName: '@atelier/order-rma',
    boundedContext: 'order-rma',
    port: 4006,
    nodeEnv: 'test',
    internalServiceSecret: 'test-internal',
    corsAllowedOrigins: [],
    reservationTtlSeconds: 900,
    sweeperIntervalMs: 60_000,
    database: {
      envVar: 'ORDER_DATABASE_URL',
      configured: false,
      url: 'postgresql://localhost/order_db',
      targetDatabase: 'order_db',
      host: '127.0.0.1',
      port: 5432,
    },
    rabbitmq: { configured: false, url: 'amqp://localhost:5672' },
    upstreams: {
      authCustomerServiceUrl: 'http://127.0.0.1:4001',
      catalogLookbookServiceUrl: 'http://127.0.0.1:4002',
      inventoryServiceUrl: 'http://127.0.0.1:4004',
      cartOutfitServiceUrl: 'http://127.0.0.1:4005',
      paymentPromoServiceUrl: 'http://127.0.0.1:4007',
      notifyReviewServiceUrl: 'http://127.0.0.1:4008',
      bffUrl: 'http://127.0.0.1:4000',
    },
    infra: { rabbitmqConfigured: false },
    shipping: {
      originProvinceCode: '01',
      originProvinceName: 'Thành phố Hà Nội',
      originDistrictCode: '001',
      originDistrictName: 'Quận Ba Đình',
      originWardCode: '00013',
      originWardName: 'Phường Quán Thánh',
      originAddress: '18 Phan Đình Phùng',
      originPhone: '02438882026',
      originName: 'TryVibe Atelier',
      ghn: {
        token: null,
        shopId: null,
        apiUrl: 'https://ghn.test',
        webhookSecret: 'ghn-sec',
        fromDistrictId: 1482,
        fromWardCode: '1A0107',
      },
      ghtk: { token: null, apiUrl: 'https://ghtk.test', webhookSecret: 'ghtk-sec' },
      ahamove: { token: null, apiUrl: 'https://aha.test', webhookSecret: 'aha-sec' },
    },
  };
}

function wrapDbService(client: AtelierDbClient): OrderDbService {
  return {
    isReady: () => true,
    query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) =>
      client.query<T>(sql, params),
    exec: (sql: string) => client.exec(sql),
    transaction: <T>(fn: (tx: AtelierDbExecutor) => Promise<T>) => client.transaction(fn),
  } as unknown as OrderDbService;
}

describe('Stage 5 Order-RMA Integration (Real PGlite: B2, B3, B4, B7, B11, B12)', () => {
  let pgClient: AtelierDbClient;
  let tempRoot: string;
  let service: OrderRmaService;
  let messaging: OrderMessagingLifecycleService;
  let upstreamMocks: Record<string, ReturnType<typeof vi.fn>>;

  const adminActor: OrderActorContext = {
    userId: '22222222-2222-4222-8222-222222222222',
    actorEmail: 'inspector-linh@atelier.vn',
    guestSessionId: null,
    loyaltyTier: 'GOLD',
    actorRoles: ['ADMIN'],
    isInternal: false,
    correlationId: 'stage5-corr',
    traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
  };

  const customerActor: OrderActorContext = {
    userId: USER_1,
    actorEmail: 'khach@atelier.vn',
    guestSessionId: null,
    loyaltyTier: 'GOLD',
    actorRoles: ['CUSTOMER'],
    isInternal: false,
    correlationId: 'stage5-cust',
    traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b8-01',
  };

  beforeAll(async () => {
    tempRoot = path.resolve(
      __dirname,
      `../../../../.project-data/tmp/pglite-order-s5-${randomUUID().slice(0, 8)}`,
    );
    pgClient = await createIsolatedPgClient({
      databaseUrl: 'postgresql://localhost/order_db_s5',
      dbName: 'order_db_s5',
      dataDirRoot: tempRoot,
      forcePglite: true,
    });

    const schemaSql = fs.readFileSync(path.resolve(__dirname, '../db/schema.sql'), 'utf8');
    // Execute TWICE to prove 100% idempotency on existing DBs
    await pgClient.exec(schemaSql);
    await ensureOutboxAndProcessedEventsSchema(pgClient);
    await pgClient.exec(schemaSql);
    await ensureOutboxAndProcessedEventsSchema(pgClient);

    const skuCatalog = new Map<string, CatalogSkuSnapshot>([
      [
        SKU_1,
        {
          skuId: SKU_1,
          skuCode: 'AT-BLZ-M',
          productId: PROD_1,
          productSlug: 'ao-blazer-linen',
          productName: 'Áo Blazer Linen Hữu Cơ',
          variantId: VAR_1,
          colorName: 'Ngà',
          colorHex: '#F5F0E6',
          sizeCode: 'M',
          imageUrl: null,
          basePriceVnd: 1_500_000,
          salePriceVnd: 1_500_000,
          effectivePriceVnd: 1_500_000,
          weightGrams: 550,
          isReturnable: true,
          inStock: true,
        },
      ],
      [
        SKU_2,
        {
          skuId: SKU_2,
          skuCode: 'AT-SLK-S',
          productId: PROD_2,
          productSlug: 'ao-lua-co-tau',
          productName: 'Áo Lụa Cổ Tàu',
          variantId: VAR_2,
          colorName: 'Kem',
          colorHex: '#EFE8DC',
          sizeCode: 'S',
          imageUrl: null,
          basePriceVnd: 1_000_000,
          salePriceVnd: 1_000_000,
          effectivePriceVnd: 1_000_000,
          weightGrams: 280,
          isReturnable: true,
          inStock: true,
        },
      ],
    ]);

    upstreamMocks = {
      fetchCart: vi.fn(async () => ({ items: [], packagingOptionId: null, giftNote: null })),
      fetchSkusSnapshot: vi.fn(async () => skuCatalog),
      evaluatePromotions: vi.fn(async () => ({
        valid: true,
        reason: null,
        promotionId: null,
        promoType: null,
        comboDiscountVnd: 0,
        voucherDiscountVnd: 0,
        discountVnd: 0,
        shippingFeeVnd: null,
        shippingDiscountVnd: 0,
        allocatedItems: [],
      })),
      resolvePackagingOption: vi.fn(async () => null),
      fetchCustomerCheckoutProfile: vi.fn(async () => ({
        email: 'khach@atelier.vn',
        codTrustScore: 90,
        loyaltyTier: 'GOLD',
      })),
      reserveStock: vi.fn(async () => ({
        reservationId: `res-${randomUUID().slice(0, 6)}`,
        expiresAt: new Date(Date.now() + 900_000).toISOString(),
        items: [{ skuId: SKU_1, warehouseCode: 'SG_ATELIER', qty: 2 }],
      })),
      commitReservation: vi.fn(async () => undefined),
      outboundShip: vi.fn(
        async (req: {
          orderId: string;
          shipmentId?: string;
          warehouseCode?: string;
          items: Array<{ skuId: string; qty: number }>;
        }) => ({
          orderId: req.orderId,
          shipmentId: req.shipmentId,
          warehouseCode: 'SG_ATELIER',
          idempotencyKey: `outbound-ship:${req.orderId}:${req.shipmentId ?? 'default'}`,
          alreadyProcessed: false,
          items: req.items.map((item) => ({
            skuId: item.skuId,
            qty: item.qty,
            warehouseCode: 'SG_ATELIER',
            unitCostSnapshotVnd: 720_000,
            cogsTotalVnd: 720_000 * item.qty,
            supplierBatchCode: 'LOT-SG-2026-09',
          })),
        }),
      ),
      releaseReservationNonFatal: vi.fn(async () => true),
      lockPromotion: vi.fn(async () => undefined),
      releasePromotionNonFatal: vi.fn(async () => undefined),
      createPaymentIntent: vi.fn(
        async (req: { orderId: string; orderCode: string; provider: string; amountVnd: number }) => ({
          transactionId: `tx-${randomUUID().slice(0, 6)}`,
          orderId: req.orderId,
          orderCode: req.orderCode,
          provider: req.provider,
          paymentUrl: null,
          vietQrPayload: '000201...',
          vietQrImageUrl: null,
          amountVnd: req.amountVnd,
          expiresAt: new Date(Date.now() + 900_000).toISOString(),
        }),
      ),
      createRefund: vi.fn(
        async (req: { orderId: string; orderCode: string; amountVnd: number; rmaId?: string | null }) => ({
          refundId: `ref-${randomUUID().slice(0, 6)}`,
          orderId: req.orderId,
          orderCode: req.orderCode,
          rmaId: req.rmaId ?? null,
          amountVnd: req.amountVnd,
          status: 'COMPLETED',
          provider: 'VIETQR',
          idempotentReplay: false,
          refundedAt: new Date().toISOString(),
        }),
      ),
      rmaRestock: vi.fn(async () => ({
        ok: true,
        skuId: SKU_1,
        qty: 1,
        restockable: true,
        warehouseCode: 'SG_ATELIER',
        unitCostSnapshotVnd: 720_000,
      })),
      clearCartNonFatal: vi.fn(async () => undefined),
      emitRealtimeOrderEventNonFatal: vi.fn(async () => undefined),
      notifyOrderConfirmedNonFatal: vi.fn(async () => undefined),
      notifyOrderPackedNonFatal: vi.fn(async () => undefined),
      notifyRmaRejectedNonFatal: vi.fn(async () => true),
      grantTryOnBonusNonFatal: vi.fn(async () => undefined),
    };

    const config = createTestConfig();
    const dbService = wrapDbService(pgClient);
    const rabbitmq = {
      publishDomainEvent: vi.fn(async () => true),
    } as unknown as OrderRabbitMqService;

    service = new OrderRmaService(
      config,
      dbService,
      rabbitmq,
      upstreamMocks as unknown as UpstreamServicesClient,
      new ShippingProviderRegistry(config),
    );
    messaging = new OrderMessagingLifecycleService(config, dbService, service);
  });

  afterAll(async () => {
    await messaging.shutdown();
    await pgClient.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('DoD #3 (B2 & B3): emits order.cancelled_paid for paid cancellation, blocks CONFIRMED/PACKING completeOrder jump, and emits order.cod_collected on COD delivery', async () => {
    // 1. Paid online order -> cancelOrderByCustomer -> emits order.cancelled_paid atomically
    const paidOrder = await service.createOrder(
      {
        items: [{ skuId: SKU_1, qty: 1 }],
        paymentMethod: PaymentMethod.VIETQR,
        shippingMethod: ShippingMethod.GHN,
        shippingAddress: SHIPPING_ADDRESS,
      },
      `idem-paid-cancel-${randomUUID()}`,
      customerActor,
    );
    expect(paidOrder.status).toBe(OrderStatus.AWAITING_PAYMENT);

    const payEvtId = `VIETQR:EVT-${randomUUID().slice(0, 8)}`;
    await messaging.consumeDomainEvent(
      EVENT_NAMES.PAYMENT_SUCCEEDED,
      payEvtId,
      {
        eventId: payEvtId,
        orderId: paidOrder.id,
        orderCode: paidOrder.orderCode,
        paymentId: randomUUID(),
        provider: 'VIETQR',
        providerTransactionId: 'FT-PAID-1',
        amountVnd: paidOrder.grandTotalVnd,
        paidAt: new Date().toISOString(),
      },
      customerActor,
    );

    const cancelled = await service.cancelOrderByCustomer(
      paidOrder.id,
      { reason: 'Khách đổi ý trước khi giao' },
      customerActor,
    );
    expect(cancelled.status).toBe(OrderStatus.CANCELLED);

    const outboxCancelRes = await pgClient.query<{ event_name: string; payload_jsonb: Record<string, unknown> }>(
      `SELECT event_name, payload_jsonb FROM outbox_events WHERE aggregate_id = $1 ORDER BY created_at ASC`,
      [paidOrder.id],
    );
    const eventNames = outboxCancelRes.rows.map((r) => r.event_name);
    expect(eventNames).toContain(EVENT_NAMES.ORDER_CANCELLED);
    expect(eventNames).toContain(EVENT_NAMES.ORDER_CANCELLED_PAID);
    const cancelPaidRow = outboxCancelRes.rows.find(
      (r) => r.event_name === EVENT_NAMES.ORDER_CANCELLED_PAID,
    );
    expect(cancelPaidRow?.payload_jsonb).toMatchObject({
      orderId: paidOrder.id,
      orderCode: paidOrder.orderCode,
      refundAmountVnd: paidOrder.grandTotalVnd,
    });

    const itemCancelledRes = await pgClient.query<{ cancelled_qty: number }>(
      `SELECT cancelled_qty FROM order_items WHERE order_id = $1`,
      [paidOrder.id],
    );
    expect(Number(itemCancelledRes.rows[0]?.cancelled_qty)).toBe(1);

    // 2. Unpaid order cancellation MUST NOT emit order.cancelled_paid
    const unpaidOrder = await service.createOrder(
      {
        items: [{ skuId: SKU_1, qty: 1 }],
        paymentMethod: PaymentMethod.VIETQR,
        shippingMethod: ShippingMethod.GHN,
        shippingAddress: SHIPPING_ADDRESS,
      },
      `idem-unpaid-cancel-${randomUUID()}`,
      customerActor,
    );
    await service.cancelOrderByCustomer(unpaidOrder.id, { reason: 'Hủy chưa trả' }, customerActor);
    const unpaidOutbox = await pgClient.query<{ event_name: string }>(
      `SELECT event_name FROM outbox_events WHERE aggregate_id = $1`,
      [unpaidOrder.id],
    );
    expect(unpaidOutbox.rows.map((r) => r.event_name)).not.toContain(
      EVENT_NAMES.ORDER_CANCELLED_PAID,
    );

    // 3. COD order: completeOrder MUST reject CONFIRMED & PACKING with 409 Conflict!
    const codOrder = await service.createOrder(
      {
        items: [{ skuId: SKU_1, qty: 1 }],
        paymentMethod: PaymentMethod.COD,
        shippingMethod: ShippingMethod.GHN,
        shippingAddress: SHIPPING_ADDRESS,
      },
      `idem-cod-${randomUUID()}`,
      customerActor,
    );
    expect(codOrder.status).toBe(OrderStatus.CONFIRMED);

    await expect(service.completeOrder(codOrder.id, {}, adminActor)).rejects.toMatchObject({
      code: ErrorCode.CONFLICT,
    });

    await service.packOrder(
      codOrder.id,
      { packPhotoUrl: 'https://cdn.atelier.test/pack-cod.jpg' },
      adminActor,
    );
    await expect(service.completeOrder(codOrder.id, {}, adminActor)).rejects.toMatchObject({
      code: ErrorCode.CONFLICT,
    });

    // Ship -> Deliver -> emits order.cod_collected and sets paid_at!
    await service.shipOrder(codOrder.id, adminActor);
    const deliveredCod = await service.deliverOrder(codOrder.id, adminActor);
    expect(deliveredCod.status).toBe(OrderStatus.DELIVERED);
    expect(deliveredCod.paidAt).toBeTruthy();

    const codOutbox = await pgClient.query<{ event_name: string; payload_jsonb: Record<string, unknown> }>(
      `SELECT event_name, payload_jsonb FROM outbox_events WHERE aggregate_id = $1`,
      [codOrder.id],
    );
    const codEvt = codOutbox.rows.find((r) => r.event_name === EVENT_NAMES.ORDER_COD_COLLECTED);
    expect(codEvt).toBeTruthy();
    expect(codEvt?.payload_jsonb).toMatchObject({
      orderId: codOrder.id,
      orderCode: codOrder.orderCode,
      amountVnd: codOrder.grandTotalVnd,
    });

    // Complete from DELIVERED succeeds cleanly
    const completedCod = await service.completeOrder(codOrder.id, {}, adminActor);
    expect(completedCod.status).toBe(OrderStatus.COMPLETED);
  });

  it('B11 & B12: shipOrder freezes unit_cost_snapshot_vnd, cogs_total_vnd & supplier_batch_code; RMA QC records dynamic warehouse/inspector + COGS reversal vs shrinkage', async () => {
    const order = await service.createOrder(
      {
        items: [{ skuId: SKU_1, qty: 2 }],
        paymentMethod: PaymentMethod.COD,
        shippingMethod: ShippingMethod.GHN,
        shippingAddress: SHIPPING_ADDRESS,
      },
      `idem-b11-${randomUUID()}`,
      customerActor,
    );

    await service.packOrder(
      order.id,
      { packPhotoUrl: 'https://cdn.atelier.test/pack-b11.jpg' },
      adminActor,
    );
    const shipped = await service.shipOrder(order.id, adminActor);
    expect(shipped.status).toBe(OrderStatus.SHIPPED);
    expect(upstreamMocks.outboundShip).toHaveBeenCalled();

    const itemRowRes = await pgClient.query<{
      id: string;
      unit_cost_snapshot_vnd: string;
      cogs_total_vnd: string;
      supplier_batch_code: string | null;
      assigned_warehouse_code: string | null;
    }>(
      `SELECT id, unit_cost_snapshot_vnd, cogs_total_vnd, supplier_batch_code, assigned_warehouse_code
       FROM order_items WHERE order_id = $1`,
      [order.id],
    );
    const frozenItem = itemRowRes.rows[0];
    expect(Number(frozenItem.unit_cost_snapshot_vnd)).toBe(720_000);
    expect(Number(frozenItem.cogs_total_vnd)).toBe(1_440_000);
    expect(frozenItem.supplier_batch_code).toBe('LOT-SG-2026-09');
    expect(frozenItem.assigned_warehouse_code).toBe('SG_ATELIER');

    await service.deliverOrder(order.id, adminActor);

    // RMA #1: Restockable return -> COGS reversal = 720,000, dynamic warehouse & inspector
    const rma1 = await service.createRmaRequest(
      order.orderCode,
      {
        orderItemId: frozenItem.id,
        qty: 1,
        type: RmaType.RETURN_REFUND,
        reasonCode: RmaReasonCode.SAI_KICH_CO_CHAT,
        customerNote: 'Mặc hơi chật vai',
      },
      customerActor,
    );
    await service.approveRma(rma1.id, {}, adminActor);
    upstreamMocks.rmaRestock.mockClear();

    const rma1Completed = await service.completeRmaQc(
      rma1.id,
      {
        tagsIntact: true,
        unwashed: true,
        noStainsOrOdor: true,
        passed: true,
        restockable: true,
      },
      adminActor,
    );
    expect(rma1Completed.status).toBe(RmaStatus.RMA_COMPLETED);
    expect(upstreamMocks.rmaRestock).toHaveBeenCalledWith(
      expect.objectContaining({
        warehouseCode: 'SG_ATELIER',
        unitCostSnapshotVnd: 720_000,
        supplierBatchCode: 'LOT-SG-2026-09',
        restockable: true,
        actorId: 'inspector-linh@atelier.vn',
      }),
      expect.anything(),
    );

    const rma1Db = await pgClient.query<{
      restock_cogs_reversal_vnd: string;
      rma_shrinkage_loss_vnd: string;
      qc_warehouse_code: string;
      qc_inspector_id: string;
    }>(
      `SELECT restock_cogs_reversal_vnd, rma_shrinkage_loss_vnd, qc_warehouse_code, qc_inspector_id
       FROM rma_requests WHERE id = $1`,
      [rma1.id],
    );
    expect(Number(rma1Db.rows[0].restock_cogs_reversal_vnd)).toBe(720_000);
    expect(Number(rma1Db.rows[0].rma_shrinkage_loss_vnd)).toBe(0);
    expect(rma1Db.rows[0].qc_warehouse_code).toBe('SG_ATELIER');
    expect(rma1Db.rows[0].qc_inspector_id).toBe('inspector-linh@atelier.vn');

    const rmaOutbox = await pgClient.query<{ event_name: string }>(
      `SELECT event_name FROM outbox_events WHERE aggregate_id = $1`,
      [rma1.id],
    );
    expect(rmaOutbox.rows.map((r) => r.event_name)).toEqual(
      expect.arrayContaining([EVENT_NAMES.RMA_QC_COMPLETED, EVENT_NAMES.RMA_REFUND_APPROVED]),
    );

    // RMA #2: Defective non-restockable return -> shrinkage loss = 720,000, reversal = 0
    const rma2 = await service.createRmaRequest(
      order.orderCode,
      {
        orderItemId: frozenItem.id,
        qty: 1,
        type: RmaType.RETURN_REFUND,
        reasonCode: RmaReasonCode.LOI_SAN_XUAT,
        customerNote: 'Lỗi đường chỉ tay áo',
      },
      customerActor,
    );
    await service.approveRma(rma2.id, {}, adminActor);
    await service.completeRmaQc(
      rma2.id,
      {
        tagsIntact: true,
        unwashed: true,
        noStainsOrOdor: true,
        passed: true,
        restockable: false,
      },
      adminActor,
    );

    const rma2Db = await pgClient.query<{
      restock_cogs_reversal_vnd: string;
      rma_shrinkage_loss_vnd: string;
    }>(
      `SELECT restock_cogs_reversal_vnd, rma_shrinkage_loss_vnd FROM rma_requests WHERE id = $1`,
      [rma2.id],
    );
    expect(Number(rma2Db.rows[0].restock_cogs_reversal_vnd)).toBe(0);
    expect(Number(rma2Db.rows[0].rma_shrinkage_loss_vnd)).toBe(720_000);
  });

  it('DoD #4: suppresses duplicate payment.succeeded event_id cleanly via processed_events and flushes outbox', async () => {
    const order = await service.createOrder(
      {
        items: [{ skuId: SKU_1, qty: 1 }],
        paymentMethod: PaymentMethod.VNPAY,
        shippingMethod: ShippingMethod.GHN,
        shippingAddress: SHIPPING_ADDRESS,
      },
      `idem-dod4-${randomUUID()}`,
      customerActor,
    );

    upstreamMocks.commitReservation.mockClear();
    const dupEventId = `VNPAY:DEDUP-${randomUUID().slice(0, 8)}`;
    const evtPayload = {
      eventId: dupEventId,
      orderId: order.id,
      orderCode: order.orderCode,
      paymentId: randomUUID(),
      provider: 'VNPAY',
      providerTransactionId: 'VNP-999',
      amountVnd: order.grandTotalVnd,
      paidAt: new Date().toISOString(),
    };

    const first = await messaging.consumeDomainEvent(
      EVENT_NAMES.PAYMENT_SUCCEEDED,
      dupEventId,
      evtPayload,
      customerActor,
    );
    expect(first.deduplicated).toBe(false);
    expect(first.status).toBe(OrderStatus.CONFIRMED);
    expect(upstreamMocks.commitReservation).toHaveBeenCalledTimes(1);

    // Re-deliver exact same event_id -> MUST be suppressed with 0 duplicate side effects!
    const second = await messaging.consumeDomainEvent(
      EVENT_NAMES.PAYMENT_SUCCEEDED,
      dupEventId,
      evtPayload,
      customerActor,
    );
    expect(second.deduplicated).toBe(true);
    expect(upstreamMocks.commitReservation).toHaveBeenCalledTimes(1);

    // Outbox relay flushes pending rows cleanly
    const published: OutboxPublishMessage[] = [];
    const flushRes = await messaging.flushOutboxOnce(async (msg) => {
      published.push(msg);
    });
    expect(flushRes.published).toBeGreaterThan(0);
    expect(published.length).toBe(flushRes.published);
  });

  it('B7 SQL 4-Layer P&L Waterfall: handles >250 orders without limit=200 truncation, excludes invalid statuses, and computes exact Top SKU netRevenueVnd & COGS reversal', async () => {
    // Isolate P&L math by resetting tables for deterministic assertion across 250 valid + 5 excluded orders
    await pgClient.exec('DELETE FROM rma_items; DELETE FROM rma_requests; DELETE FROM shipments; DELETE FROM order_items; DELETE FROM orders;');

    const nowIso = '2026-11-15T10:00:00.000Z';
    const validCount = 250;

    // 250 valid COMPLETED orders: each 1,000,000 GMV, 100,000 discount, 400,000 frozen COGS,
    // charged shipping 20,000 vs actual shipping 35,000 (15,000 subsidy), packaging 10,000
    for (let i = 0; i < validCount; i += 1) {
      const orderId = randomUUID();
      const itemId = randomUUID();
      await pgClient.query(
        `INSERT INTO orders (
           id, order_code, idempotency_key, status, subtotal_vnd, combo_discount_vnd,
           voucher_discount_vnd, packaging_fee_vnd, packaging_cost_vnd,
           shipping_fee_vnd, shipping_actual_fee_vnd, deposit_required_vnd, grand_total_vnd,
           payment_method, shipping_method, shipping_address_jsonb, order_channel, created_at
         ) VALUES (
           $1, $2, $3, 'COMPLETED', 1000000, 0,
           100000, 10000, 10000,
           20000, 35000, 0, 930000,
           'VIETQR', 'GHN', '{}'::jsonb, 'STOREFRONT', $4::timestamptz
         )`,
        [orderId, `PNL-${i}`, `idem-pnl-${i}`, nowIso],
      );
      await pgClient.query(
        `INSERT INTO order_items (
           id, order_id, product_id, variant_id, sku_id, sku_code, product_name,
           color_name, size_code, category_id,
           qty, cancelled_qty, unit_price_vnd, allocated_discount_vnd, net_refundable_unit_vnd,
           unit_cost_snapshot_vnd, cogs_total_vnd
         ) VALUES (
           $1, $2, $3, $4, $5, 'AT-BLZ-M', 'Áo Blazer Linen',
           'Ngà', 'M', 'cat-blazer',
           1, 0, 1000000, 100000, 900000,
           400000, 400000
         )`,
        [itemId, orderId, PROD_1, VAR_1, SKU_1],
      );

      // Attach 1 completed RMA (refund 900,000, restock COGS reversal 400,000) on order #0
      if (i === 0) {
        const rmaId = randomUUID();
        await pgClient.query(
          `INSERT INTO rma_requests (
             id, rma_code, order_id, rma_type, exchange_mode, status,
             reason_code, customer_note, refund_amount_vnd,
             restock_cogs_reversal_vnd, rma_shrinkage_loss_vnd, created_at
           ) VALUES (
             $1, 'RMA-PNL-1', $2, 'RETURN_REFUND', 'STANDARD_AFTER_QC', 'RMA_COMPLETED',
             'TOO_SMALL', 'Return 1', 900000, 400000, 0, $3::timestamptz
           )`,
          [rmaId, orderId, nowIso],
        );
        await pgClient.query(
          `INSERT INTO rma_items (id, rma_id, order_item_id, sku_id, product_id, size_purchased, qty)
           VALUES ($1, $2, $3, $4, $5, 'M', 1)`,
          [randomUUID(), rmaId, itemId, SKU_1, PROD_1],
        );
      }

      // Attach 1 defective RMA (refund 900,000, shrinkage 400,000) on order #1
      if (i === 1) {
        const rmaId = randomUUID();
        await pgClient.query(
          `INSERT INTO rma_requests (
             id, rma_code, order_id, rma_type, exchange_mode, status,
             reason_code, customer_note, refund_amount_vnd,
             restock_cogs_reversal_vnd, rma_shrinkage_loss_vnd, created_at
           ) VALUES (
             $1, 'RMA-PNL-2', $2, 'RETURN_REFUND', 'STANDARD_AFTER_QC', 'RMA_COMPLETED',
             'DEFECTIVE', 'Defective', 900000, 0, 400000, $3::timestamptz
           )`,
          [rmaId, orderId, nowIso],
        );
        await pgClient.query(
          `INSERT INTO rma_items (id, rma_id, order_item_id, sku_id, product_id, size_purchased, qty)
           VALUES ($1, $2, $3, $4, $5, 'M', 1)`,
          [randomUUID(), rmaId, itemId, SKU_1, PROD_1],
        );
      }
    }

    // Insert 5 EXCLUDED status orders (MUST NOT pollute GMV, COGS, or validOrderCount!)
    const excludedStatuses = [
      OrderStatus.PENDING_RESERVATION,
      OrderStatus.FAILED_OUT_OF_STOCK,
      OrderStatus.AWAITING_PAYMENT,
      OrderStatus.CANCELLED,
      OrderStatus.LATE_PAYMENT_NEEDS_REFUND,
    ];
    for (let j = 0; j < excludedStatuses.length; j += 1) {
      const exId = randomUUID();
      await pgClient.query(
        `INSERT INTO orders (
           id, order_code, idempotency_key, status, subtotal_vnd, combo_discount_vnd,
           voucher_discount_vnd, packaging_fee_vnd, packaging_cost_vnd,
           shipping_fee_vnd, shipping_actual_fee_vnd, deposit_required_vnd, grand_total_vnd,
           payment_method, shipping_method, shipping_address_jsonb, created_at
         ) VALUES (
           $1, $2, $3, $4, 9999999, 0, 0, 50000, 50000, 0, 90000, 0, 9999999,
           'VIETQR', 'GHN', '{}'::jsonb, $5::timestamptz
         )`,
        [exId, `EXCL-${j}`, `idem-excl-${j}`, excludedStatuses[j], nowIso],
      );
      await pgClient.query(
        `INSERT INTO order_items (
           id, order_id, product_id, variant_id, sku_id, sku_code, product_name,
           color_name, size_code,
           qty, unit_price_vnd, allocated_discount_vnd, net_refundable_unit_vnd,
           unit_cost_snapshot_vnd, cogs_total_vnd
         ) VALUES ($1, $2, $3, $4, $5, 'AT-SLK-S', 'Excluded Item', 'Kem', 'S', 1, 9999999, 0, 9999999, 5000000, 5000000)`,
        [randomUUID(), exId, PROD_2, VAR_2, SKU_2],
      );
    }

    const report = await service.getPnlSourceReport({
      dateFrom: '2026-11-01',
      dateTo: '2026-11-30',
    });

    // Zero limit=200 truncation & zero excluded-status contamination!
    expect(report.validOrderCount).toBe(250);
    expect(report.totalOrderCount).toBe(255);

    // Layer 1 — GMV = 250 * 1,000,000 = 250,000,000
    expect(report.gmvVnd).toBe(250_000_000);
    // Layer 2 — Net Revenue = 250M - 25M discount - 1.8M RMA refunds = 223,200,000
    expect(report.voucherComboDiscountVnd).toBe(25_000_000);
    expect(report.rmaRefundVnd).toBe(1_800_000);
    expect(report.netRevenueVnd).toBe(223_200_000);
    // Layer 3 — Realized COGS = 250 * 400k (100M) - 400k restock reversal = 99,600,000
    expect(report.rmaRestockCogsReversalVnd).toBe(400_000);
    expect(report.realizedCogsVnd).toBe(99_600_000);
    expect(report.grossProfitVnd).toBe(123_600_000);
    // Layer 4 — Operating deductions: shipping subsidy = 250 * 15k = 3,750,000; packaging = 2,500,000; shrinkage = 400,000
    expect(report.shippingSubsidyVnd).toBe(3_750_000);
    expect(report.packagingCostVnd).toBe(2_500_000);
    expect(report.rmaShrinkageLossVnd).toBe(400_000);
    expect(report.contributionMarginVnd).toBe(123_600_000 - 3_750_000 - 2_500_000 - 400_000);

    // Top SKU MUST subtract apportioned discount & RMA refund (NOT gross!) and exclude invalid SKU_2
    expect(report.topSkus).toHaveLength(1);
    expect(report.topSkus[0]).toMatchObject({
      skuId: SKU_1,
      unitsSold: 250,
      gmvVnd: 250_000_000,
      voucherComboDiscountVnd: 25_000_000,
      rmaRefundVnd: 1_800_000,
      netRevenueVnd: 223_200_000,
      realizedCogsVnd: 99_600_000,
      grossProfitVnd: 123_600_000,
    });
  });

  it('P0/P1 Regression: prevents cancelled-order resurrection on late payment race and blocks concurrent double RMA QC', async () => {
    // 1. Order cancelled concurrently BEFORE payment confirmation TX commits -> MUST NOT resurrect to CONFIRMED!
    const racingOrder = await service.createOrder(
      {
        items: [{ skuId: SKU_1, qty: 1 }],
        paymentMethod: PaymentMethod.VIETQR,
        shippingMethod: ShippingMethod.GHN,
        shippingAddress: SHIPPING_ADDRESS,
      },
      `idem-race-resurrect-${randomUUID()}`,
      customerActor,
    );

    // Simulate cancel finishing right during commitReservation (between pre-TX read & TX lock)
    const origCommit = upstreamMocks.commitReservation.getMockImplementation();
    upstreamMocks.commitReservation.mockImplementationOnce(async () => {
      await pgClient.query(`UPDATE orders SET status = $2 WHERE id = $1`, [
        racingOrder.id,
        OrderStatus.CANCELLED,
      ]);
    });

    const raceEvtId = `VIETQR:RACE-${randomUUID().slice(0, 8)}`;
    const raceResult = await service.handlePaymentSucceededEvent(
      {
        eventId: raceEvtId,
        orderId: racingOrder.id,
        orderCode: racingOrder.orderCode,
        paymentId: randomUUID(),
        provider: 'VIETQR',
        providerTransactionId: 'FT-RACE-1',
        amountVnd: racingOrder.grandTotalVnd,
        paidAt: new Date().toISOString(),
      },
      customerActor,
    );
    if (origCommit) {
      upstreamMocks.commitReservation.mockImplementation(origCommit);
    }

    expect(raceResult.status).toBe(OrderStatus.LATE_PAYMENT_NEEDS_REFUND);
    expect(raceResult.latePayment).toBe(true);
    const dbOrderRes = await pgClient.query<{ status: string }>(
      `SELECT status FROM orders WHERE id = $1`,
      [racingOrder.id],
    );
    expect(dbOrderRes.rows[0]?.status).toBe(OrderStatus.LATE_PAYMENT_NEEDS_REFUND);

    const raceOutbox = await pgClient.query<{ event_name: string }>(
      `SELECT event_name FROM outbox_events WHERE aggregate_id = $1`,
      [racingOrder.id],
    );
    expect(raceOutbox.rows.map((r) => r.event_name)).toContain(EVENT_NAMES.PAYMENT_LATE_DETECTED);
    expect(raceOutbox.rows.map((r) => r.event_name)).not.toContain('order.confirmed');

    // 2. A return stuck in REFUND_PROCESSING can be finished; two people doing it at once still refund it once
    const rmaOrder = await service.createOrder(
      {
        items: [{ skuId: SKU_1, qty: 1 }],
        paymentMethod: PaymentMethod.COD,
        shippingMethod: ShippingMethod.GHN,
        shippingAddress: SHIPPING_ADDRESS,
      },
      `idem-rma-lock-${randomUUID()}`,
      customerActor,
    );
    await service.packOrder(rmaOrder.id, { packPhotoUrl: 'https://cdn.atelier.test/p.jpg' }, adminActor);
    await service.shipOrder(rmaOrder.id, adminActor);
    await service.deliverOrder(rmaOrder.id, adminActor);

    const oiRes = await pgClient.query<{ id: string }>(
      `SELECT id FROM order_items WHERE order_id = $1 LIMIT 1`,
      [rmaOrder.id],
    );
    const rma = await service.createRmaRequest(
      rmaOrder.orderCode,
      {
        orderItemId: oiRes.rows[0]!.id,
        qty: 1,
        type: RmaType.RETURN_REFUND,
        reasonCode: RmaReasonCode.SAI_KICH_CO_CHAT,
        customerNote: 'Test lock guard',
      },
      customerActor,
    );
    await service.approveRma(rma.id, {}, adminActor);
    await pgClient.query(`UPDATE rma_requests SET status = $2 WHERE id = $1`, [
      rma.id,
      RmaStatus.REFUND_PROCESSING,
    ]);

    upstreamMocks.rmaRestock.mockClear();
    upstreamMocks.createRefund.mockClear();
    const finish = () =>
      service.completeRmaQc(
        rma.id,
        { tagsIntact: true, unwashed: true, noStainsOrOdor: true, passed: true },
        adminActor,
      );
    const outcomes = await Promise.allSettled([finish(), finish()]);
    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.find((o) => o.status === 'rejected')).toMatchObject({
      reason: { code: ErrorCode.CONFLICT },
    });
    expect(upstreamMocks.createRefund).toHaveBeenCalledTimes(1);
    // Inventory restocks a return once per rmaId, so both calls must carry it.
    for (const [request] of upstreamMocks.rmaRestock.mock.calls) {
      expect(request).toMatchObject({ rmaId: rma.id });
    }
  });
});
