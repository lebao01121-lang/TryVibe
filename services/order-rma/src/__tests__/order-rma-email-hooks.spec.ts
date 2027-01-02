import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  EVENT_NAMES,
  PaymentMethod,
  RmaExchangeMode,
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
} from '@atelier/db-client';
import {
  UpstreamServicesClient,
  type CatalogSkuSnapshot,
} from '../clients/upstream-services.client';
import type { OrderRmaConfig } from '../config/env';
import type { OrderDbService } from '../db/order-db.service';
import type { OrderRabbitMqService } from '../infra/rabbitmq.service';
import { OrderRmaService, type OrderActorContext } from '../services/order-rma.service';
import { ShippingProviderRegistry } from '../shipping/shipping-provider.registry';

const USER_1 = '11111111-1111-4111-8111-111111111111';
const SKU_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const PROD_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const VAR_1 = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';

const SHIPPING_ADDRESS = {
  recipientName: 'Trần Bảo Ngọc',
  phone: '0901234567',
  provinceName: 'Thành phố Hồ Chí Minh',
  districtName: 'Quận 1',
  wardName: 'Phường Bến Nghé',
  streetLine: '88 Đồng Khởi',
  provinceCode: '79',
  districtCode: '760',
  wardCode: '26734',
};

function createTestConfig(): OrderRmaConfig {
  return {
    serviceName: '@atelier/order-rma',
    boundedContext: 'order-rma',
    port: 4006,
    nodeEnv: 'test',
    internalServiceSecret: 'test-internal-a2',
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
      originProvinceCode: '79',
      originProvinceName: 'Thành phố Hồ Chí Minh',
      originDistrictCode: '760',
      originDistrictName: 'Quận 1',
      originWardCode: '26734',
      originWardName: 'Phường Bến Nghé',
      originAddress: '18 Đồng Khởi',
      originPhone: '02838882026',
      originName: 'TryVibe Atelier',
      ghn: {
        token: null,
        shopId: null,
        apiUrl: 'https://ghn.test',
        webhookSecret: 'ghn-sec',
        fromDistrictId: 1442,
        fromWardCode: '20101',
      },
      ghtk: { token: null, apiUrl: 'https://ghtk.test', webhookSecret: 'ghtk-sec' },
      ahamove: { token: null, apiUrl: 'https://aha.test', webhookSecret: 'aha-sec' },
    },
  };
}

describe('A2 Order & RMA Lifecycle Email Notification Hooks (:4006 -> :4008)', () => {
  let pgClient: AtelierDbClient;
  let tempRoot: string;
  let service: OrderRmaService;
  let upstreamMocks: Record<string, ReturnType<typeof vi.fn>>;

  const adminActor: OrderActorContext = {
    userId: '22222222-2222-4222-8222-222222222222',
    actorEmail: 'ops@tryvibe.vn',
    guestSessionId: null,
    loyaltyTier: 'GOLD',
    actorRoles: ['ADMIN'],
    isInternal: false,
    correlationId: 'a2-admin-corr',
  };

  const customerActor: OrderActorContext = {
    userId: USER_1,
    actorEmail: 'baongoc@tryvibe.vn',
    guestSessionId: null,
    loyaltyTier: 'GOLD',
    actorRoles: ['CUSTOMER'],
    isInternal: false,
    correlationId: 'a2-cust-corr',
  };

  beforeAll(async () => {
    const projectTmp = path.resolve(process.cwd(), '../../.project-data/tmp');
    fs.mkdirSync(projectTmp, { recursive: true });
    tempRoot = fs.mkdtempSync(path.join(projectTmp, 'pglite-order-a2-'));

    pgClient = await createIsolatedPgClient({
      databaseUrl: 'postgresql://localhost/order_db_a2',
      dbName: `order_db_a2_${Date.now()}`,
      dataDirRoot: path.join(tempRoot, 'pgdata'),
      forcePglite: true,
    });

    const schemaSql = fs.readFileSync(path.resolve(__dirname, '../db/schema.sql'), 'utf8');
    await pgClient.exec(schemaSql);
    await ensureOutboxAndProcessedEventsSchema(pgClient);

    const skuCatalog = new Map<string, CatalogSkuSnapshot>([
      [
        SKU_1,
        {
          skuId: SKU_1,
          skuCode: 'TV-OXF-L',
          productId: PROD_1,
          productSlug: 'ao-so-mi-oxford-the-ceo',
          productName: 'Áo Sơ Mi Oxford Nam The CEO',
          variantId: VAR_1,
          colorName: 'Trắng',
          colorHex: '#FFFFFF',
          sizeCode: 'L',
          imageUrl: null,
          basePriceVnd: 550_000,
          salePriceVnd: 550_000,
          effectivePriceVnd: 550_000,
          weightGrams: 350,
          isReturnable: true,
          inStock: true,
        },
      ],
    ]);

    upstreamMocks = {
      fetchCart: vi.fn(async () => ({ items: [], packagingOptionId: null, giftNote: null })),
      fetchSkusSnapshot: vi.fn(async () => skuCatalog),
      evaluatePromotions: vi.fn(async () => ({
        reachable: true,
        valid: true,
        reason: null,
        promotionId: null,
        campaignId: null,
        voucherCode: null,
        linkedAffiliateId: null,
        affiliateCode: null,
        linkedAffiliateUserId: null,
        shippingPromotionId: null,
        shippingVoucherCode: null,
        promoType: null,
        comboDiscountVnd: 0,
        voucherDiscountVnd: 0,
        discountVnd: 0,
        shippingFeeVnd: null,
        shippingDiscountVnd: 0,
        totalDiscountVnd: 0,
        marginGuardPassed: true,
        marginGuard: null,
        allocatedItems: [],
      })),
      resolvePackagingOption: vi.fn(async () => null),
      fetchCustomerCheckoutProfile: vi.fn(async () => ({
        email: 'baongoc@tryvibe.vn',
        codTrustScore: 95,
        loyaltyTier: 'GOLD',
      })),
      reserveStock: vi.fn(async () => ({
        reservationId: `res-${randomUUID().slice(0, 6)}`,
        expiresAt: new Date(Date.now() + 900_000).toISOString(),
        items: [{ skuId: SKU_1, warehouseCode: 'HCM_SHOWROOM', qty: 1 }],
      })),
      commitReservation: vi.fn(async () => undefined),
      outboundShip: vi.fn(
        async (req: {
          orderId: string;
          shipmentId?: string;
          items: Array<{ skuId: string; qty: number }>;
        }) => ({
          orderId: req.orderId,
          shipmentId: req.shipmentId,
          warehouseCode: 'HCM_SHOWROOM',
          idempotencyKey: `outbound:${req.orderId}`,
          alreadyProcessed: false,
          items: req.items.map((item) => ({
            skuId: item.skuId,
            qty: item.qty,
            warehouseCode: 'HCM_SHOWROOM',
            unitCostSnapshotVnd: 240_000,
            cogsTotalVnd: 240_000 * item.qty,
            supplierBatchCode: 'LOT-2026-12',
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
        warehouseCode: 'HCM_SHOWROOM',
        unitCostSnapshotVnd: 240_000,
      })),
      clearCartNonFatal: vi.fn(async () => undefined),
      emitRealtimeOrderEventNonFatal: vi.fn(async () => undefined),
      notifyOrderPaymentPendingNonFatal: vi.fn(async () => undefined),
      notifyOrderConfirmedNonFatal: vi.fn(async () => undefined),
      notifyOrderPackedNonFatal: vi.fn(async () => undefined),
      notifyOrderShippedNonFatal: vi.fn(async () => undefined),
      notifyOrderDeliveredNonFatal: vi.fn(async () => undefined),
      notifyRmaRequestedNonFatal: vi.fn(async () => undefined),
      notifyRmaApprovedNonFatal: vi.fn(async () => undefined),
      notifyRmaRejectedNonFatal: vi.fn(async () => true),
      notifyOrderRefundNonFatal: vi.fn(async () => undefined),
      grantTryOnBonusNonFatal: vi.fn(async () => undefined),
    };

    const config = createTestConfig();
    const dbService = {
      isReady: () => true,
      query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) =>
        pgClient.query<T>(sql, params),
      exec: (sql: string) => pgClient.exec(sql),
      transaction: <T>(fn: (tx: AtelierDbExecutor) => Promise<T>) => pgClient.transaction(fn),
    } as unknown as OrderDbService;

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
  }, 60_000);

  afterAll(async () => {
    await pgClient?.close();
    if (tempRoot && fs.existsSync(tempRoot)) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('UpstreamServicesClient posts exact REST paths & headers to notify-review (:4008) non-fatally', async () => {
    const config = createTestConfig();
    const client = new UpstreamServicesClient(config);
    const calls: Array<{ url: string; secret: string | null; body: Record<string, unknown> }> = [];

    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      calls.push({
        url,
        secret: headers.get('x-internal-secret'),
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      // Simulate HTTP 500 on the 5th call to prove 100% non-fatal resilience
      if (calls.length === 5) {
        return new Response('upstream error', { status: 500 });
      }
      return new Response(JSON.stringify({ status: 'ok' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    try {
      await client.notifyOrderPaymentPendingNonFatal(
        {
          eventId: 'order-payment-pending:TX-1',
          orderCode: 'TX-1',
          customerEmail: 'baongoc@tryvibe.vn',
          customerName: 'Trần Bảo Ngọc',
          grandTotalVnd: 550_000,
          paymentMethod: 'VIETQR',
        },
        'corr-1',
      );
      await client.notifyOrderShippedNonFatal(
        {
          eventId: 'order-shipped:TX-1:sh-1',
          orderCode: 'TX-1',
          customerEmail: 'baongoc@tryvibe.vn',
          carrier: 'GHN',
          trackingCode: 'GHN123456',
        },
        'corr-1',
      );
      await client.notifyRmaRequestedNonFatal(
        {
          eventId: 'rma-requested:RMA-1',
          rmaId: randomUUID(),
          rmaCode: 'RMA-1',
          orderCode: 'TX-1',
          customerEmail: 'baongoc@tryvibe.vn',
        },
        'corr-1',
      );
      await client.notifyRmaApprovedNonFatal(
        {
          eventId: 'rma-approved:RMA-1',
          rmaId: randomUUID(),
          rmaCode: 'RMA-1',
          orderCode: 'TX-1',
          returnTrackingCode: 'GHNRET-RMA1',
          customerEmail: 'baongoc@tryvibe.vn',
        },
        'corr-1',
      );
      await client.notifyOrderRefundNonFatal(
        {
          eventId: 'order-refund:rma:1',
          orderCode: 'TX-1',
          customerEmail: 'baongoc@tryvibe.vn',
          refundAmountVnd: 550_000,
        },
        'corr-1',
      );
    } finally {
      globalThis.fetch = origFetch;
    }

    expect(calls.map((c) => c.url)).toEqual([
      'http://127.0.0.1:4008/internal/notify/order-payment-pending',
      'http://127.0.0.1:4008/internal/notify/order-shipped',
      'http://127.0.0.1:4008/internal/notify/rma-requested',
      'http://127.0.0.1:4008/internal/notify/rma-approved',
      'http://127.0.0.1:4008/internal/notify/order-refund',
    ]);
    expect(calls.every((c) => c.secret === 'test-internal-a2')).toBe(true);
  });

  it('triggers payment-pending, paid-cancel refund, shipped, delivered (with customerName), rma-requested, rma-approved & rma-refund hooks after DB commit', async () => {
    // 1. Online VietQR order -> triggers notifyOrderPaymentPendingNonFatal (NOT notifyOrderConfirmedNonFatal)
    const vietQrRes = await service.createOrder(
      {
        paymentMethod: PaymentMethod.VIETQR,
        shippingMethod: ShippingMethod.GHN,
        customerEmail: 'baongoc@tryvibe.vn',
        shippingAddress: SHIPPING_ADDRESS,
        items: [{ skuId: SKU_1, qty: 1 }],
      },
      `idem-vietqr-${randomUUID()}`,
      customerActor,
    );
    expect(upstreamMocks.notifyOrderPaymentPendingNonFatal).toHaveBeenCalledWith(
      expect.objectContaining({
        eventId: `order-payment-pending:${vietQrRes.orderCode}`,
        orderCode: vietQrRes.orderCode,
        customerEmail: 'baongoc@tryvibe.vn',
        customerName: 'Trần Bảo Ngọc',
        grandTotalVnd: vietQrRes.grandTotalVnd,
        paymentMethod: PaymentMethod.VIETQR,
      }),
      expect.anything(),
    );

    // Mark VietQR order paid, then cancel -> triggers notifyOrderRefundNonFatal
    await service.handlePaymentSucceededEvent(
      {
        eventId: `evt-paid-${randomUUID()}`,
        orderId: vietQrRes.id,
        orderCode: vietQrRes.orderCode,
        transactionId: `pay-${randomUUID().slice(0, 8)}`,
        provider: PaymentMethod.VIETQR,
        amountVnd: vietQrRes.grandTotalVnd,
        paidAt: new Date().toISOString(),
      },
      'corr-paid',
    );
    await service.cancelOrderByAdmin(
      vietQrRes.orderCode,
      { reason: 'Khách yêu cầu hủy đổi mẫu trước khi giao' },
      adminActor,
    );
    expect(upstreamMocks.notifyOrderRefundNonFatal).toHaveBeenCalledWith(
      expect.objectContaining({
        eventId: `order-refund:cancel:${vietQrRes.id}`,
        orderCode: vietQrRes.orderCode,
        customerEmail: 'baongoc@tryvibe.vn',
        customerName: 'Trần Bảo Ngọc',
        refundAmountVnd: vietQrRes.grandTotalVnd,
        sourceEvent: EVENT_NAMES.ORDER_CANCELLED_PAID,
      }),
      expect.anything(),
    );

    // 2. COD order -> shipOrder -> deliverOrder -> RMA request -> RMA approve -> RMA QC refund
    const codRes = await service.createOrder(
      {
        paymentMethod: PaymentMethod.COD,
        shippingMethod: ShippingMethod.GHN,
        customerEmail: 'baongoc@tryvibe.vn',
        shippingAddress: SHIPPING_ADDRESS,
        items: [{ skuId: SKU_1, qty: 1 }],
      },
      `idem-cod-${randomUUID()}`,
      customerActor,
    );

    const shipped = await service.shipOrder(codRes.orderCode, adminActor, {});
    expect(shipped.status).toBe('SHIPPED');
    expect(upstreamMocks.notifyOrderShippedNonFatal).toHaveBeenCalledWith(
      expect.objectContaining({
        orderCode: codRes.orderCode,
        customerEmail: 'baongoc@tryvibe.vn',
        customerName: 'Trần Bảo Ngọc',
        trackingCode: expect.any(String),
        carrier: expect.any(String),
      }),
      expect.anything(),
    );

    const delivered = await service.deliverOrder(codRes.orderCode, adminActor);
    expect(delivered.status).toBe('DELIVERED');
    expect(upstreamMocks.notifyOrderDeliveredNonFatal).toHaveBeenCalledWith(
      expect.objectContaining({
        eventId: `order.delivered:${codRes.id}`,
        orderId: codRes.id,
        orderCode: codRes.orderCode,
        customerEmail: 'baongoc@tryvibe.vn',
        customerName: 'Trần Bảo Ngọc',
      }),
      expect.anything(),
    );

    const oiRes = await pgClient.query<{ id: string }>(
      'SELECT id FROM order_items WHERE order_id = $1 LIMIT 1',
      [codRes.id],
    );
    const createdRma = await service.createRmaRequest(
      codRes.orderCode,
      {
        orderItemId: oiRes.rows[0]!.id,
        qty: 1,
        type: RmaType.RETURN_REFUND,
        exchangeMode: RmaExchangeMode.STANDARD_QC,
        reasonCode: RmaReasonCode.LOI_SAN_XUAT,
        customerNote: 'Đường chỉ cổ áo bị bung nhẹ',
      },
      customerActor,
    );
    expect(upstreamMocks.notifyRmaRequestedNonFatal).toHaveBeenCalledWith(
      expect.objectContaining({
        eventId: `rma-requested:${createdRma.rmaCode}`,
        rmaId: createdRma.id,
        rmaCode: createdRma.rmaCode,
        orderCode: codRes.orderCode,
        rmaType: RmaType.RETURN_REFUND,
        customerEmail: 'baongoc@tryvibe.vn',
        customerName: 'Trần Bảo Ngọc',
      }),
      expect.anything(),
    );

    const approvedRma = await service.approveRma(createdRma.id, {}, adminActor);
    expect(approvedRma.status).toBe(RmaStatus.RETURN_IN_TRANSIT);
    expect(upstreamMocks.notifyRmaApprovedNonFatal).toHaveBeenCalledWith(
      expect.objectContaining({
        eventId: `rma-approved:${createdRma.rmaCode}`,
        rmaId: createdRma.id,
        rmaCode: createdRma.rmaCode,
        orderCode: codRes.orderCode,
        returnTrackingCode: expect.any(String),
        customerEmail: 'baongoc@tryvibe.vn',
        customerName: 'Trần Bảo Ngọc',
      }),
      expect.anything(),
    );

    upstreamMocks.notifyOrderRefundNonFatal.mockClear();
    const completedRma = await service.completeRmaQc(
      createdRma.id,
      {
        passed: true,
        tagsIntact: true,
        unwashed: true,
        noStainsOrOdor: true,
        restockable: false,
        inspectorNote: 'Xác nhận lỗi nhà sản xuất, hoàn tiền 100%',
      },
      adminActor,
    );
    expect(completedRma.status).toBe(RmaStatus.RMA_COMPLETED);
    expect(upstreamMocks.notifyOrderRefundNonFatal).toHaveBeenCalledWith(
      expect.objectContaining({
        eventId: `order-refund:rma:${createdRma.id}`,
        orderCode: codRes.orderCode,
        orderId: codRes.id,
        rmaId: createdRma.id,
        customerEmail: 'baongoc@tryvibe.vn',
        customerName: 'Trần Bảo Ngọc',
        refundAmountVnd: expect.any(Number),
        sourceEvent: EVENT_NAMES.RMA_REFUND_APPROVED,
      }),
      expect.anything(),
    );
  });
});
