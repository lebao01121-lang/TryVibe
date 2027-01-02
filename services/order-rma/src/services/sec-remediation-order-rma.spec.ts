import 'reflect-metadata';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EVENT_NAMES,
  InStoreReservationStatus,
  O2O_RESERVATION_ORDER_PREFIX,
  OrderStatus,
  PaymentMethod,
  ShippingMethod,
} from '@atelier/contracts';
import { createIsolatedPgClient, type AtelierDbClient } from '@atelier/db-client';
import type { CatalogSkuSnapshot, UpstreamServicesClient } from '../clients/upstream-services.client';
import { loadOrderRmaConfig, type OrderRmaConfig } from '../config/env';
import { InternalOrderController } from '../controllers/internal.controller';
import { OrdersController, extractOrderActor } from '../controllers/orders.controller';
import { RmaController } from '../controllers/rma.controller';
import type { OrderDbService } from '../db/order-db.service';
import { OrderMessagingLifecycleService } from '../infra/order-messaging.service';
import type { OrderRabbitMqService } from '../infra/rabbitmq.service';
import { ShippingProviderRegistry } from '../shipping/shipping-provider.registry';
import {
  InStoreReservationService,
  type ReservationCatalogSkuInfo,
  type ShowroomStockClient,
} from './in-store-reservation.service';
import { OrderRmaService, isSafeRmaEvidencePhotoUrl, type OrderActorContext } from './order-rma.service';

const TEST_INTERNAL_SECRET = 'sec-remediation-order-rma-secret-2026!';
const WH_ID = '22222222-2222-4222-8222-222222222201';
const SKU_ID = '33333333-3333-4333-8333-333333333301';
const PROD_ID = '44444444-4444-4444-8444-444444444401';
const VAR_ID = '55555555-5555-4555-8555-555555555501';
const USER_A = '66666666-6666-4666-8666-666666666601';
const USER_B = '66666666-6666-4666-8666-666666666602';

const SAMPLE_ADDRESS = {
  recipientName: 'Nguyễn Minh Quân',
  phone: '0901234567',
  provinceCode: '79',
  provinceName: 'TP. Hồ Chí Minh',
  districtCode: '760',
  districtName: 'Quận 1',
  wardCode: '26734',
  wardName: 'Phường Bến Nghé',
  streetLine: '18 Đồng Khởi',
};

describe('Order-RMA Security Remediation (SEC-COM-04/07/10/11/17a + P0-02)', () => {
  let pgClient: AtelierDbClient;
  let dbService: OrderDbService;
  let config: OrderRmaConfig;
  let orderService: OrderRmaService;
  let reservationService: InStoreReservationService;
  let messagingService: OrderMessagingLifecycleService;
  let internalCtrl: InternalOrderController;
  let ordersCtrl: OrdersController;
  let rmaCtrl: RmaController;
  let grantTryOnBonusSpy: ReturnType<typeof vi.fn>;
  let fetchActiveFlashSalesStrictSpy: ReturnType<typeof vi.fn>;

  beforeAll(async () => {
    const dbName = `order_sec_rem_${crypto.randomUUID().slice(0, 8)}`;
    pgClient = await createIsolatedPgClient({
      databaseUrl: `postgresql://svc_order:test@127.0.0.1:5432/${dbName}`,
      dbName,
      forcePglite: true,
    });
    const schemaSql = fs.readFileSync(
      path.resolve(__dirname, '../db/schema.sql'),
      'utf8',
    );
    await pgClient.exec(schemaSql);

    dbService = {
      query: pgClient.query.bind(pgClient),
      exec: pgClient.exec.bind(pgClient),
      transaction: pgClient.transaction.bind(pgClient),
      isReady: () => true,
    } as unknown as OrderDbService;

    const baseConfig = loadOrderRmaConfig();
    config = {
      ...baseConfig,
      nodeEnv: 'test',
      internalServiceSecret: TEST_INTERNAL_SECRET,
      shipping: {
        ...baseConfig.shipping,
        ghn: { ...baseConfig.shipping.ghn, webhookSecret: 'ghn-test-secret-2026' },
      },
    };

    grantTryOnBonusSpy = vi.fn(async () => undefined);
    fetchActiveFlashSalesStrictSpy = vi.fn(async () => []);

    const skuSnap: CatalogSkuSnapshot = {
      skuId: SKU_ID,
      skuCode: 'TV-BLZ-BLK-M',
      productId: PROD_ID,
      productSlug: 'ao-blazer-lua-den',
      variantId: VAR_ID,
      productName: 'Áo Blazer Lụa Đen',
      colorName: 'Đen',
      colorHex: '#111111',
      sizeCode: 'M',
      imageUrl: '/studio-looks/blazer.webp',
      basePriceVnd: 1_800_000,
      salePriceVnd: 1_800_000,
      effectivePriceVnd: 1_800_000,
      inStock: true,
      isReturnable: true,
      weightGrams: 500,
    };

    const upstream = {
      fetchSkusSnapshot: vi.fn(async () => new Map([[SKU_ID, skuSnap]])),
      fetchWarehouses: vi.fn(async () => [
        { id: WH_ID, code: 'WH-HCM-01', name: 'Kho HCM', address: 'Quận 1', isActive: true },
      ]),
      fetchCustomerCheckoutProfile: vi.fn(async () => ({
        id: USER_A,
        email: 'a@tryvibe.vn',
        codTrustScore: 90,
        loyaltyTier: 'GOLD',
        availableLoyaltyPoints: 0,
      })),
      fetchActiveFlashSalesNonFatal: vi.fn(async () => []),
      fetchActiveFlashSalesStrict: fetchActiveFlashSalesStrictSpy,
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
      reserveStock: vi.fn(async () => ({
        reservationId: `rsv-${crypto.randomUUID().slice(0, 8)}`,
        expiresAt: new Date(Date.now() + 900_000).toISOString(),
        assignedWarehouseCode: 'WH-HCM-01',
        items: [{ skuId: SKU_ID, warehouseCode: 'WH-HCM-01', qty: 1 }],
      })),
      commitReservation: vi.fn(async () => undefined),
      releaseReservationNonFatal: vi.fn(async () => undefined),
      createPaymentIntent: vi.fn(async (req: { amountVnd: number; provider: string }) => ({
        id: crypto.randomUUID(),
        provider: req.provider,
        amountVnd: req.amountVnd,
        status: 'PENDING',
        checkoutUrl: 'https://pay.tryvibe.vn/sandbox',
      })),
      clearCartNonFatal: vi.fn(async () => undefined),
      rmaRestock: vi.fn(async () => undefined),
      emitRealtimeOrderEventNonFatal: vi.fn(async () => undefined),
      notifyOrderConfirmedNonFatal: vi.fn(async () => undefined),
      notifyOrderDeliveredNonFatal: vi.fn(async () => undefined),
      grantTryOnBonusNonFatal: grantTryOnBonusSpy,
    } as unknown as UpstreamServicesClient;

    const mq = {
      publish: vi.fn(async () => true),
      publishDomainEvent: vi.fn(async () => true),
      notifyOutboxNewEvent: vi.fn(),
      registerOutboxWakeup: vi.fn(),
    } as unknown as OrderRabbitMqService;

    const shippingRegistry = new ShippingProviderRegistry(config);
    orderService = new OrderRmaService(config, dbService, mq, upstream, shippingRegistry);

    const stockClient: ShowroomStockClient = {
      holdShowroomStock: vi.fn(async (req) => ({
        held: true,
        reservationRef: req.reservationRef,
        warehouseId: req.warehouseId,
        warehouseCode: 'SR-HCM-01',
        warehouseName: 'Showroom Q1',
      })),
      releaseShowroomStock: vi.fn(async (req) => ({
        released: true,
        reservationRef: req.reservationRef,
      })),
    };

    reservationService = new InStoreReservationService(config, dbService, upstream, mq, {
      showroomStockClient: stockClient,
      catalogSkuResolver: async () =>
        new Map<string, ReservationCatalogSkuInfo>([
          [
            SKU_ID,
            {
              skuId: SKU_ID,
              skuCode: 'TV-BLZ-BLK-M',
              productId: PROD_ID,
              variantId: VAR_ID,
              productName: 'Áo Blazer Lụa Đen',
              colorName: 'Đen',
              sizeCode: 'M',
              imageUrl: null,
              unitPriceVnd: 1_800_000,
            },
          ],
        ]),
    });

    messagingService = new OrderMessagingLifecycleService(config, dbService, orderService, mq);
    internalCtrl = new InternalOrderController(config, orderService, messagingService);
    ordersCtrl = new OrdersController(config, orderService);
    rmaCtrl = new RmaController(config, orderService);
  });

  afterAll(async () => {
    await pgClient?.close();
  });

  beforeEach(async () => {
    grantTryOnBonusSpy.mockClear();
    fetchActiveFlashSalesStrictSpy.mockReset();
    fetchActiveFlashSalesStrictSpy.mockResolvedValue([]);
    await pgClient.query('DELETE FROM processed_events');
    await pgClient.query('DELETE FROM outbox_events');
    await pgClient.query('DELETE FROM shipments');
    await pgClient.query('DELETE FROM order_items');
    await pgClient.query('DELETE FROM orders');
    await pgClient.query('DELETE FROM in_store_reservation_strikes');
  });

  it('SEC-COM-04 & SEC-COM-10: enforces >=12 hex entropy, fail-closed GET/cancel ownership, and serializes 5 parallel holds to <= 2 active', async () => {
    const phone = '0908887766';
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        reservationService.createInStoreReservation({
          pickupWarehouseId: WH_ID,
          customerName: 'Trần Gia Hân',
          customerPhone: phone,
          userId: USER_A,
          items: [{ skuId: SKU_ID, qty: 1 }],
        }),
      ),
    );

    const fulfilled = results.filter(
      (r): r is PromiseFulfilledResult<Awaited<ReturnType<InStoreReservationService['createInStoreReservation']>>> =>
        r.status === 'fulfilled',
    );
    const rejected = results.filter((r) => r.status === 'rejected');

    // Anti-Hoarding TOCTOU fix: at most 2 active holds allowed out of 5 concurrent requests!
    expect(fulfilled).toHaveLength(2);
    expect(rejected).toHaveLength(3);

    const created = fulfilled[0]!.value;
    // Entropy check: ORD-RSV-YYYYMMDD-<14 uppercase hex chars>
    expect(created.orderCode).toMatch(
      new RegExp(`^${O2O_RESERVATION_ORDER_PREFIX}-\\d{8}-[A-F0-9]{14}$`),
    );

    // Fail-closed GET: unauthenticated without phone -> 401; wrong phone -> 403; wrong user -> 403
    await expect(
      reservationService.getReservationByOrderCode(created.orderCode),
    ).rejects.toMatchObject({ status: 401 });
    await expect(
      reservationService.getReservationByOrderCode(created.orderCode, { phone: '0999999999' }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      reservationService.getReservationByOrderCode(created.orderCode, { actorId: USER_B }),
    ).rejects.toMatchObject({ status: 403 });

    // Owner userId, matching phone, and ADMIN_PORTAL staff succeed
    const byOwner = await reservationService.getReservationByOrderCode(created.orderCode, {
      actorId: USER_A,
    });
    expect(byOwner.orderCode).toBe(created.orderCode);
    const byPhone = await reservationService.getReservationByOrderCode(created.orderCode, {
      phone,
    });
    expect(byPhone.orderCode).toBe(created.orderCode);
    const byAdmin = await reservationService.getReservationByOrderCode(created.orderCode, {
      portalScope: 'ADMIN_PORTAL',
    });
    expect(byAdmin.orderCode).toBe(created.orderCode);

    // Fail-closed CANCEL: omitted phone/user -> 401 and reservation remains HOLDING
    await expect(
      reservationService.cancelReservation(created.orderCode, {}),
    ).rejects.toMatchObject({ status: 401 });
    const stillHolding = await reservationService.getReservationByOrderCode(created.orderCode, {
      phone,
    });
    expect(stillHolding.reservationStatus).toBe(InStoreReservationStatus.HOLDING);

    // Matching phone cancels cleanly
    const cancelled = await reservationService.cancelReservation(created.orderCode, { phone });
    expect(cancelled.reservationStatus).toBe(InStoreReservationStatus.CANCELLED_BY_CUSTOMER);
  });

  it('SEC-COM-11 & SEC-COM-17a: blocks COD Try-On bonus farming, requires deposit settlement, verifies payment amount, and enforces monotonic shipping transitions', async () => {
    const actor: OrderActorContext = {
      userId: USER_A,
      actorEmail: 'a@tryvibe.vn',
      guestSessionId: null,
      loyaltyTier: 'GOLD',
      actorRoles: ['CUSTOMER'],
      isInternal: true,
      correlationId: 'corr-sec-11',
    };

    // 1. Regular zero-deposit COD order + immediate cancel MUST grant ZERO Try-On bonus credits!
    const codOrder = await orderService.createOrder(
      {
        shippingAddress: SAMPLE_ADDRESS,
        shippingMethod: ShippingMethod.GHN,
        paymentMethod: PaymentMethod.COD,
        items: [{ skuId: SKU_ID, qty: 1 }], // 1,800,000 <= 3M
      },
      `idem-cod-farm-${crypto.randomUUID()}`,
      actor,
    );
    expect(codOrder.status).toBe(OrderStatus.CONFIRMED);
    expect(grantTryOnBonusSpy).not.toHaveBeenCalled();

    await orderService.cancelOrderByCustomer(codOrder.orderCode, { reason: 'Cancel' }, actor);
    expect(grantTryOnBonusSpy).not.toHaveBeenCalled();

    // 2. High-value COD (> 3M) with confirmCodDeposit=true stays AWAITING_PAYMENT & rejects wrong payment amount
    const highCod = await orderService.createOrder(
      {
        shippingAddress: SAMPLE_ADDRESS,
        shippingMethod: ShippingMethod.GHN,
        paymentMethod: PaymentMethod.COD,
        confirmCodDeposit: true,
        items: [{ skuId: SKU_ID, qty: 2 }], // 3,600,000 -> 20% deposit = 720,000
      },
      `idem-cod-dep-${crypto.randomUUID()}`,
      actor,
    );
    expect(highCod.status).toBe(OrderStatus.AWAITING_PAYMENT);
    expect(highCod.depositRequiredVnd).toBe(720_000);

    // SEC-COM-17a: Shipping webhook cannot jump AWAITING_PAYMENT -> DELIVERED!
    const unpaidWhBody = {
      OrderCode: highCod.orderCode,
      ClientOrderCode: highCod.orderCode,
      Status: 'delivered',
      Time: new Date().toISOString(),
    };
    const unpaidRaw = Buffer.from(JSON.stringify(unpaidWhBody), 'utf8');
    const unpaidSig = crypto
      .createHmac('sha256', config.shipping.ghn.webhookSecret)
      .update(unpaidRaw)
      .digest('hex');
    await orderService.handleShippingWebhook(
      'ghn',
      unpaidWhBody,
      unpaidRaw,
      { 'x-ghn-signature': unpaidSig },
      'corr-wh-unpaid',
    );
    const afterUnpaidWh = await orderService.getOrderByCode(highCod.orderCode, actor);
    expect(afterUnpaidWh.status).toBe(OrderStatus.AWAITING_PAYMENT);

    // SEC-COM-17a: Wrong payment amount (1 VND instead of 720,000 deposit) MUST be rejected!
    await expect(
      orderService.handlePaymentSucceededEvent(
        {
          eventId: `evt-bad-amt-${highCod.id}`,
          orderId: highCod.id,
          amountVnd: 1,
        },
        actor,
      ),
    ).rejects.toMatchObject({ status: 400 });

    // Exact deposit settles -> CONFIRMED + grants Try-On bonus ONCE
    await orderService.handlePaymentSucceededEvent(
      {
        eventId: `evt-good-dep-${highCod.id}`,
        orderId: highCod.id,
        amountVnd: 720_000,
      },
      actor,
    );
    expect(grantTryOnBonusSpy).toHaveBeenCalledTimes(1);

    // Deliver via carrier webhook -> DELIVERED, Try-On bonus NOT double-granted!
    const deliverWhBody = {
      OrderCode: highCod.orderCode,
      ClientOrderCode: highCod.orderCode,
      Status: 'delivered',
      Time: new Date(Date.now() + 1000).toISOString(),
    };
    const deliverRaw = Buffer.from(JSON.stringify(deliverWhBody), 'utf8');
    const deliverSig = crypto
      .createHmac('sha256', config.shipping.ghn.webhookSecret)
      .update(deliverRaw)
      .digest('hex');
    await orderService.handleShippingWebhook(
      'ghn',
      deliverWhBody,
      deliverRaw,
      { 'x-ghn-signature': deliverSig },
      'corr-wh-delivered',
    );
    expect((await orderService.getOrderByCode(highCod.orderCode, actor)).status).toBe(
      OrderStatus.DELIVERED,
    );
    expect(grantTryOnBonusSpy).toHaveBeenCalledTimes(1);

    // SEC-COM-17a: Regressive webhook DELIVERED -> SHIPPED (delivering) MUST NOT downgrade status!
    const regressWhBody = {
      OrderCode: highCod.orderCode,
      ClientOrderCode: highCod.orderCode,
      Status: 'delivering',
      Time: new Date(Date.now() + 2000).toISOString(),
    };
    const regressRaw = Buffer.from(JSON.stringify(regressWhBody), 'utf8');
    const regressSig = crypto
      .createHmac('sha256', config.shipping.ghn.webhookSecret)
      .update(regressRaw)
      .digest('hex');
    await orderService.handleShippingWebhook(
      'ghn',
      regressWhBody,
      regressRaw,
      { 'x-ghn-signature': regressSig },
      'corr-wh-regress',
    );
    expect((await orderService.getOrderByCode(highCod.orderCode, actor)).status).toBe(
      OrderStatus.DELIVERED,
    );
  });

  it('SEC-COM-07 & P0-02: rejects missing x-internal-secret across controllers, ignores spoofed x-actor-roles, and relays POST /internal/events/outbox idempotently', async () => {
    // Untrusted x-actor-roles stripped when x-internal-secret is missing
    const spoofedActor = extractOrderActor(
      { 'x-user-id': USER_A, 'x-actor-roles': 'SUPER_ADMIN' },
      TEST_INTERNAL_SECRET,
    );
    expect(spoofedActor.isInternal).toBe(false);
    expect(spoofedActor.actorRoles).toEqual([]);

    // Controllers reject missing x-internal-secret with 403
    await expect(ordersCtrl.getAdminKpiCounts({})).rejects.toMatchObject({ status: 403 });
    await expect(rmaCtrl.listRmas(undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, {})).rejects.toMatchObject({
      status: 403,
    });
    await expect(
      internalCtrl.handleOutboxEventRelay({ routingKey: EVENT_NAMES.PAYMENT_SUCCEEDED }, {}),
    ).rejects.toMatchObject({ status: 403 });

    // P0-02: POST /internal/events/outbox processes payment.succeeded idempotently when secret is valid
    const actor: OrderActorContext = {
      userId: USER_A,
      actorEmail: 'a@tryvibe.vn',
      guestSessionId: null,
      loyaltyTier: 'GOLD',
      actorRoles: ['CUSTOMER'],
      isInternal: true,
      correlationId: 'corr-p0-02',
    };
    const onlineOrder = await orderService.createOrder(
      {
        shippingAddress: SAMPLE_ADDRESS,
        shippingMethod: ShippingMethod.GHN,
        paymentMethod: PaymentMethod.VIETQR,
        items: [{ skuId: SKU_ID, qty: 1 }],
      },
      `idem-outbox-p0-02-${crypto.randomUUID()}`,
      actor,
    );
    expect(onlineOrder.status).toBe(OrderStatus.AWAITING_PAYMENT);

    const relayEventId = `evt-outbox-pay-${onlineOrder.id}`;
    const relayRes1 = await internalCtrl.handleOutboxEventRelay(
      {
        eventId: relayEventId,
        routingKey: EVENT_NAMES.PAYMENT_SUCCEEDED,
        payload: {
          eventId: relayEventId,
          orderId: onlineOrder.id,
          amountVnd: onlineOrder.grandTotalVnd,
          provider: PaymentMethod.VIETQR,
        },
      },
      { 'x-internal-service-secret': TEST_INTERNAL_SECRET },
    );
    expect(relayRes1.data?.handled).toBe(true);
    expect(relayRes1.data?.duplicate).toBe(false);

    // Replay same eventId -> duplicate = true
    const relayRes2 = await internalCtrl.handleOutboxEventRelay(
      {
        eventId: relayEventId,
        routingKey: EVENT_NAMES.PAYMENT_SUCCEEDED,
        payload: {
          eventId: relayEventId,
          orderId: onlineOrder.id,
          amountVnd: onlineOrder.grandTotalVnd,
          provider: PaymentMethod.VIETQR,
        },
      },
      { 'x-internal-secret': TEST_INTERNAL_SECRET },
    );
    expect(relayRes2.data?.duplicate).toBe(true);
  });

  it('Phase 2D #11: uses pg_advisory_xact_lock(hashtext($1)) on postgres mode without phoneLockChains, and cleans up PGlite fallback locks', async () => {
    const executedSql: Array<{ sql: string; params?: unknown[] }> = [];
    const pgModeDb = {
      mode: 'postgres' as const,
      query: async (sql: string, params?: unknown[]) => {
        executedSql.push({ sql, params });
        return pgClient.query(sql, params);
      },
      exec: pgClient.exec.bind(pgClient),
      transaction: async <T>(fn: (tx: { query: typeof pgClient.query }) => Promise<T>) =>
        pgClient.transaction(async (tx) =>
          fn({
            query: (async (sql: string, params?: unknown[]) => {
              executedSql.push({ sql, params });
              return tx.query(sql, params);
            }) as typeof pgClient.query,
          }),
        ),
      isReady: () => true,
    } as unknown as OrderDbService;

    const stockClient: ShowroomStockClient = {
      holdShowroomStock: vi.fn(async (req) => ({
        held: true,
        reservationRef: req.reservationRef,
        warehouseId: req.warehouseId,
        warehouseCode: 'SR-HCM-01',
        warehouseName: 'Showroom Q1',
      })),
      releaseShowroomStock: vi.fn(async (req) => ({
        released: true,
        reservationRef: req.reservationRef,
      })),
    };

    const pgRsvService = new InStoreReservationService(config, pgModeDb, undefined, undefined, {
      showroomStockClient: stockClient,
      catalogSkuResolver: async () =>
        new Map<string, ReservationCatalogSkuInfo>([
          [
            SKU_ID,
            {
              skuId: SKU_ID,
              skuCode: 'TV-BLZ-BLK-M',
              productId: PROD_ID,
              variantId: VAR_ID,
              productName: 'Áo Blazer Lụa Đen',
              colorName: 'Đen',
              sizeCode: 'M',
              imageUrl: null,
              unitPriceVnd: 1_800_000,
            },
          ],
        ]),
    });

    const phone = '0907778899';
    const expectedPhoneHash = pgRsvService.computePhoneHash(phone);
    await pgRsvService.createInStoreReservation({
      pickupWarehouseId: WH_ID,
      customerName: 'Nguyễn Advisory Lock',
      customerPhone: phone,
      userId: USER_A,
      items: [{ skuId: SKU_ID, qty: 1 }],
    });

    const lockCall = executedSql.find((q) =>
      q.sql.includes('SELECT pg_advisory_xact_lock(hashtext($1))'),
    );
    expect(lockCall).toBeDefined();
    expect(lockCall?.params).toEqual([`rsv-lock:${expectedPhoneHash}`]);
    expect(pgRsvService.getPhoneLockChainCount()).toBe(0);
    // PGlite reservationService also leaves 0 dangling entries in phoneLockChains
    expect(reservationService.getPhoneLockChainCount()).toBe(0);
  });

  it('Phase 2D #15a: validates RMA evidencePhotoUrls and rejects data:, javascript:, //, /\\, http:, and control chars', async () => {
    // Direct helper checks
    expect(isSafeRmaEvidencePhotoUrl('/storage/rma/photo-1.jpg')).toBe(true);
    expect(isSafeRmaEvidencePhotoUrl('/media/returns/photo-2.webp')).toBe(true);
    expect(isSafeRmaEvidencePhotoUrl('https://cdn.tryvibe.vn/rma/photo-3.png')).toBe(true);
    for (const bad of [
      'data:text/html,<script>alert(1)</script>',
      'javascript:alert(1)',
      '//evil.example/phish.jpg',
      '/\\evil.example/phish.jpg',
      'http://insecure.example/a.jpg',
      '/storage/../etc/passwd',
      'https://cdn.tryvibe.vn/a.jpg\r\nX-Inject: 1',
    ]) {
      expect(isSafeRmaEvidencePhotoUrl(bad)).toBe(false);
    }

    // End-to-end createRma rejection on delivered order
    const actor: OrderActorContext = {
      userId: USER_A,
      actorEmail: 'a@tryvibe.vn',
      guestSessionId: null,
      loyaltyTier: 'GOLD',
      actorRoles: ['CUSTOMER'],
      isInternal: true,
      correlationId: 'corr-rma-url',
    };
    const order = await orderService.createOrder(
      {
        shippingAddress: SAMPLE_ADDRESS,
        shippingMethod: ShippingMethod.GHN,
        paymentMethod: PaymentMethod.COD,
        items: [{ skuId: SKU_ID, qty: 1 }],
      },
      `idem-rma-url-${crypto.randomUUID()}`,
      actor,
    );
    await pgClient.query(`UPDATE orders SET status = $2, delivered_at = NOW() WHERE id = $1`, [
      order.id,
      OrderStatus.DELIVERED,
    ]);

    for (const badUrl of ['data:text/html,<svg/onload=1>', '//evil.com/x.png', 'javascript:alert(1)']) {
      await expect(
        orderService.createRmaRequest(
          order.orderCode,
          {
            type: 'RETURN_REFUND',
            reasonCode: 'DEFECTIVE',
            evidencePhotoUrls: [badUrl],
          },
          actor,
        ),
      ).rejects.toMatchObject({ status: 400 });

      await expect(
        orderService.createRmaRequest(
          order.orderCode,
          {
            type: 'RETURN_REFUND',
            reasonCode: 'DEFECTIVE',
            items: [{ skuId: SKU_ID, qty: 1, evidencePhotoUrls: [badUrl] }],
          },
          actor,
        ),
      ).rejects.toMatchObject({ status: 400 });
    }
  });
});
