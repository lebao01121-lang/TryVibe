import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  CodReconciliationStatus,
  CodSettlementBatchStatus,
  CodSettlementMatchStatus,
  ErrorCode,
  EVENT_NAMES,
  OrderChannel,
  OrderStatus,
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
  type OutboxPublishMessage,
} from '@atelier/db-client';
import type { OrderRmaConfig } from '../config/env';
import type { OrderDbService } from '../db/order-db.service';
import type { OrderRabbitMqService } from '../infra/rabbitmq.service';
import { ShippingProviderRegistry } from '../shipping/shipping-provider.registry';
import type {
  CatalogSkuSnapshot,
  UpstreamServicesClient,
  WarehouseDirectoryItem,
} from '../clients/upstream-services.client';
import { OrderRmaService, type OrderActorContext } from './order-rma.service';

const CUSTOMER_ID = '11111111-1111-4111-8111-111111111111';
const STAFF_ID = '22222222-2222-4222-8222-222222222222';
const SKU_HN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const SKU_HCM = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const SKU_EXCHANGE_L = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';
const PROD_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const PROD_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
const VAR_1 = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
const VAR_2 = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2';
const WH_HN_ID = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';
const WH_HCM_ID = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2';

const SAMPLE_ADDRESS = {
  recipientName: 'Nguyễn Thanh Trúc',
  phone: '0901234567',
  provinceName: 'Thành phố Hà Nội',
  districtName: 'Quận Ba Đình',
  wardName: 'Phường Quán Thánh',
  streetLine: '88 Hoàng Diệu, Tòa B',
  provinceCode: '01',
  districtCode: '001',
  wardCode: '00013',
};

const WAREHOUSE_DIRECTORY: WarehouseDirectoryItem[] = [
  {
    id: WH_HN_ID,
    code: 'HN_ATELIER',
    name: 'Kho Trung Tâm TryVibe Hà Nội',
    city: 'Thành phố Hà Nội',
    address: '18 Phan Đình Phùng, Ba Đình, Hà Nội',
    provinceCode: '01',
    isActive: true,
    supports2hDelivery: true,
  },
  {
    id: WH_HCM_ID,
    code: 'HCM_SHOWROOM',
    name: 'Showroom TryVibe Quận 1 TP.HCM',
    city: 'Thành phố Hồ Chí Minh',
    address: '42 Đồng Khởi, Quận 1, TP. Hồ Chí Minh',
    provinceCode: '79',
    isActive: true,
    supports2hDelivery: true,
  },
];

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
      viettelpost: {
        token: null,
        apiUrl: 'https://partner.viettelpost.vn/v2',
        webhookSecret: 'vtp-sec',
        groupAddressId: 0,
      },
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

describe('Stage 6 OMS/POS Backend Integration (Real PGlite: DoD #1, DoD #2, DoD #3 & Public Lookup)', () => {
  let pgClient: AtelierDbClient;
  let tempRoot: string;
  let service: OrderRmaService;
  let upstreamMocks: Record<string, ReturnType<typeof vi.fn>>;

  const adminActor: OrderActorContext = {
    userId: STAFF_ID,
    actorEmail: 'qc-manager-hcm@atelier.vn',
    guestSessionId: null,
    loyaltyTier: 'GOLD',
    actorRoles: ['SUPER_ADMIN'],
    isInternal: false,
    correlationId: 'stage6-admin-corr',
    traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
  };

  const customerActor: OrderActorContext = {
    userId: CUSTOMER_ID,
    actorEmail: 'truc.nguyen@atelier.vn',
    guestSessionId: null,
    loyaltyTier: 'GOLD',
    actorRoles: ['CUSTOMER'],
    isInternal: false,
    correlationId: 'stage6-cust-corr',
    traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b8-01',
  };

  beforeAll(async () => {
    tempRoot = path.resolve(
      __dirname,
      `../../../../.project-data/tmp/pglite-order-s6-${randomUUID().slice(0, 8)}`,
    );
    pgClient = await createIsolatedPgClient({
      databaseUrl: 'postgresql://localhost/order_db_s6',
      dbName: 'order_db_s6',
      dataDirRoot: tempRoot,
      forcePglite: true,
    });

    const schemaSql = fs.readFileSync(path.resolve(__dirname, '../db/schema.sql'), 'utf8');
    // Execute once, then simulate a legacy 1:1 UNIQUE(order_id) constraint on shipments,
    // and re-execute schema.sql to prove idempotent drop & safe re-run on existing .local-pgdata!
    await pgClient.exec(schemaSql);
    await pgClient.exec(
      `ALTER TABLE shipments ADD CONSTRAINT shipments_legacy_unique_order_id UNIQUE (order_id);`,
    );
    await pgClient.exec(schemaSql);
    await ensureOutboxAndProcessedEventsSchema(pgClient);
    await pgClient.exec(schemaSql);

    // Verify legacy 1:1 constraint on shipments(order_id) was cleanly dropped
    const remainingUnique = await pgClient.query<{ conname: string }>(
      `SELECT conname FROM pg_constraint WHERE conrelid = 'shipments'::regclass AND contype = 'u' AND conname = 'shipments_legacy_unique_order_id'`,
    );
    expect(remainingUnique.rows).toHaveLength(0);

    const skuCatalog = new Map<string, CatalogSkuSnapshot>([
      [
        SKU_HN,
        {
          skuId: SKU_HN,
          skuCode: 'TV-BLZ-HN-M',
          productId: PROD_1,
          productSlug: 'ao-blazer-linen-hn',
          productName: 'Áo Blazer Linen Hà Nội',
          variantId: VAR_1,
          colorName: 'Ngà',
          colorHex: '#F5F0E6',
          sizeCode: 'M',
          basePriceVnd: 1_500_000,
          salePriceVnd: 1_500_000,
          effectivePriceVnd: 1_500_000,
          weightGrams: 550,
          inStock: true,
          imageUrl: null,
          isReturnable: true,
        },
      ],
      [
        SKU_HCM,
        {
          skuId: SKU_HCM,
          skuCode: 'TV-DRESS-HCM-S',
          productId: PROD_2,
          productSlug: 'dam-lua-hcm',
          productName: 'Đầm Lụa Tơ Tằm HCM',
          variantId: VAR_2,
          colorName: 'Đỏ Đô',
          colorHex: '#7A1C24',
          sizeCode: 'S',
          basePriceVnd: 1_200_000,
          salePriceVnd: 1_200_000,
          effectivePriceVnd: 1_200_000,
          weightGrams: 350,
          inStock: true,
          imageUrl: null,
          isReturnable: true,
        },
      ],
      [
        SKU_EXCHANGE_L,
        {
          skuId: SKU_EXCHANGE_L,
          skuCode: 'TV-BLZ-HN-L',
          productId: PROD_1,
          productSlug: 'ao-blazer-linen-hn',
          productName: 'Áo Blazer Linen Hà Nội',
          variantId: VAR_1,
          colorName: 'Ngà',
          colorHex: '#F5F0E6',
          sizeCode: 'L',
          basePriceVnd: 1_650_000,
          salePriceVnd: 1_650_000,
          effectivePriceVnd: 1_650_000,
          weightGrams: 580,
          inStock: true,
          imageUrl: null,
          isReturnable: true,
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
        voucherCode: null,
        promoType: null,
        comboDiscountVnd: 0,
        voucherDiscountVnd: 0,
        discountVnd: 0,
        shippingFeeVnd: null,
        shippingDiscountVnd: 0,
        totalDiscountVnd: 0,
        allocatedItems: [],
      })),
      resolvePackagingOption: vi.fn(async () => null),
      fetchCustomerCheckoutProfile: vi.fn(async () => ({
        userId: CUSTOMER_ID,
        email: 'truc.nguyen@atelier.vn',
        fullName: 'Nguyễn Thanh Trúc',
        codTrustScore: 95,
        loyaltyTier: 'GOLD',
      })),
      lockPromotion: vi.fn(async () => undefined),
      releasePromotionNonFatal: vi.fn(async () => undefined),
      reserveStock: vi.fn(
        async (input: {
          referenceId?: string;
          orderId?: string;
          items: Array<{ skuId: string; qty: number; warehouseCode?: string }>;
          preferredWarehouseCode?: string;
        }) => {
          const refKey = (input.referenceId ?? input.orderId ?? randomUUID()).slice(0, 8);
          return {
            reservationId: `resv-${refKey}`,
            expiresAt: new Date(Date.now() + 900_000).toISOString(),
            items: input.items.map((it) => ({
              skuId: it.skuId,
              qty: it.qty,
              warehouseCode:
                it.warehouseCode ?? (it.skuId === SKU_HCM ? 'HCM_SHOWROOM' : 'HN_ATELIER'),
              supplierBatchCode: it.skuId === SKU_HCM ? 'BATCH-HCM-2601' : 'BATCH-HN-2601',
            })),
          };
        },
      ),
      commitReservation: vi.fn(async () => undefined),
      releaseReservationNonFatal: vi.fn(async () => true),
      outboundShip: vi.fn(
        async (input: {
          orderId: string;
          shipmentId?: string;
          warehouseCode?: string;
          items: Array<{ skuId: string; qty: number; warehouseCode?: string }>;
        }) => ({
          orderId: input.orderId,
          shipmentId: input.shipmentId,
          warehouseCode: input.warehouseCode ?? 'HN_ATELIER',
          idempotencyKey: `outbound-ship:${input.orderId}:${input.shipmentId ?? 'default'}`,
          alreadyProcessed: false,
          items: input.items.map((it) => {
            const unitCost = it.skuId === SKU_HCM ? 480_000 : 620_000;
            return {
              skuId: it.skuId,
              qty: it.qty,
              unitCostSnapshotVnd: unitCost,
              cogsTotalVnd: unitCost * it.qty,
              warehouseCode:
                it.warehouseCode ??
                input.warehouseCode ??
                (it.skuId === SKU_HCM ? 'HCM_SHOWROOM' : 'HN_ATELIER'),
              supplierBatchCode: it.skuId === SKU_HCM ? 'BATCH-HCM-2601' : 'BATCH-HN-2601',
            };
          }),
        }),
      ),
      rmaRestock: vi.fn(async (req: { skuId: string; qty: number; warehouseCode?: string; restockable: boolean }) => ({
        ok: true,
        skuId: req.skuId,
        qty: req.qty,
        restockable: req.restockable,
        warehouseCode: req.warehouseCode ?? 'HN_ATELIER',
        unitCostSnapshotVnd: 620_000,
      })),
      fetchWarehouses: vi.fn(async () => WAREHOUSE_DIRECTORY),
      resolveWarehouseOrigin: vi.fn(async (warehouseCode?: string | null) => {
        const code = (warehouseCode ?? 'HN_ATELIER').trim().toUpperCase();
        const isHcm = code.includes('HCM');
        const found = WAREHOUSE_DIRECTORY.find((w) => w.code === code) ?? WAREHOUSE_DIRECTORY[0]!;
        return {
          warehouseCode: found.code,
          warehouseName: found.name,
          phone: isHcm ? '02838882222' : '02438881111',
          provinceName: found.city,
          districtName: isHcm ? 'Quận 1' : 'Quận Ba Đình',
          wardName: isHcm ? 'Phường Bến Nghé' : 'Phường Quán Thánh',
          address: found.address ?? '18 Phan Đình Phùng',
          provinceCode: found.provinceCode ?? (isHcm ? '79' : '01'),
          districtCode: isHcm ? '760' : '001',
        };
      }),
      createPaymentIntent: vi.fn(
        async (input: {
          orderId: string;
          orderCode: string;
          provider: string;
          amountVnd: number;
        }) => ({
          transactionId: randomUUID(),
          orderId: input.orderId,
          orderCode: input.orderCode,
          provider: input.provider,
          amountVnd: input.amountVnd,
          paymentUrl:
            input.provider === PaymentMethod.VIETQR
              ? `https://pay.tryvibe.local/qr/${input.orderCode}`
              : null,
          vietQrPayload: input.provider === PaymentMethod.VIETQR ? `VIETQR:${input.orderCode}` : null,
          vietQrImageUrl: null,
          expiresAt: new Date(Date.now() + 900_000).toISOString(),
        }),
      ),
      createRefund: vi.fn(async (req: { orderId: string; orderCode: string; amountVnd: number; rmaId?: string | null }) => ({
        refundId: randomUUID(),
        orderId: req.orderId,
        orderCode: req.orderCode,
        rmaId: req.rmaId ?? null,
        amountVnd: req.amountVnd,
        status: 'COMPLETED',
        provider: 'VIETQR',
        idempotentReplay: false,
        refundedAt: new Date().toISOString(),
      })),
      clearCartNonFatal: vi.fn(async () => undefined),
      emitRealtimeOrderEventNonFatal: vi.fn(async () => undefined),
      notifyOrderConfirmedNonFatal: vi.fn(async () => undefined),
      notifyOrderPackedNonFatal: vi.fn(async () => undefined),
      notifyRmaRejectedNonFatal: vi.fn(async () => true),
      grantTryOnBonusNonFatal: vi.fn(async () => undefined),
    };

    const config = createTestConfig();
    const db = wrapDbService(pgClient);
    const rabbit = {
      isConnected: () => false,
      publishEvent: vi.fn(async () => true),
      publishDomainEvent: vi.fn(async (_msg: OutboxPublishMessage) => true),
      registerConsumer: vi.fn(async () => undefined),
    } as unknown as OrderRabbitMqService;

    service = new OrderRmaService(
      config,
      db,
      rabbit,
      upstreamMocks as unknown as UpstreamServicesClient,
      new ShippingProviderRegistry(config),
    );
  }, 90_000);

  afterAll(async () => {
    await pgClient.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('DoD #1: supports SHOWROOM_POS CASH instant handover, TELESALE Payment Link, pre-pack edit audit trail, and partial item cancel refund', async () => {
    // 1A. SHOWROOM_POS with CASH + immediateCounterHandover -> COMPLETED + paidAt + payment-promo CASH settled
    const posRes = await service.createAdminOrder(
      {
        orderChannel: OrderChannel.SHOWROOM_POS,
        customerName: 'Khách Tại Quầy Minh Thư',
        customerPhone: '0912345678',
        customerEmail: 'minhthu.pos@atelier.vn',
        shippingMethod: ShippingMethod.PICKUP,
        paymentMethod: PaymentMethod.CASH,
        immediateCounterHandover: true,
        preferredWarehouseCode: 'HCM_SHOWROOM',
        items: [{ skuId: SKU_HCM, qty: 1, warehouseCode: 'HCM_SHOWROOM' }],
      },
      'idem-s6-pos-cash-1',
      adminActor,
    );

    expect(posRes.order.orderChannel).toBe(OrderChannel.SHOWROOM_POS);
    expect(posRes.order.status).toBe(OrderStatus.COMPLETED);
    expect(posRes.order.paymentMethod).toBe(PaymentMethod.CASH);
    expect(posRes.order.paidAt).not.toBeNull();
    expect(posRes.order.createdByStaffId).toBe(STAFF_ID);
    expect(upstreamMocks.createPaymentIntent).toHaveBeenCalledWith(
      expect.objectContaining({
        orderCode: posRes.order.orderCode,
        provider: PaymentMethod.CASH,
        amountVnd: posRes.order.grandTotalVnd,
      }),
      expect.anything(),
    );

    // 1B. TELESALE order with VIETQR -> AWAITING_PAYMENT returning Payment Link
    const teleRes = await service.createAdminOrder(
      {
        orderChannel: OrderChannel.TELESALE,
        customerId: CUSTOMER_ID,
        customerName: SAMPLE_ADDRESS.recipientName,
        customerPhone: SAMPLE_ADDRESS.phone,
        customerEmail: 'truc.nguyen@atelier.vn',
        shippingAddress: SAMPLE_ADDRESS,
        shippingMethod: ShippingMethod.GHN,
        paymentMethod: PaymentMethod.VIETQR,
        items: [
          { skuId: SKU_HN, qty: 1, warehouseCode: 'HN_ATELIER' },
          { skuId: SKU_HCM, qty: 1, warehouseCode: 'HCM_SHOWROOM' },
        ],
      },
      'idem-s6-telesale-1',
      adminActor,
    );

    expect(teleRes.order.orderChannel).toBe(OrderChannel.TELESALE);
    expect(teleRes.order.status).toBe(OrderStatus.AWAITING_PAYMENT);
    expect(teleRes.paymentIntent?.paymentUrl).toContain(teleRes.order.orderCode);

    // Mark Telesale order paid via payment.succeeded event
    await service.handlePaymentSucceededEvent(
      {
        eventId: `pay-s6-tele:${teleRes.order.id}`,
        orderId: teleRes.order.id,
        amountVnd: teleRes.order.grandTotalVnd,
      },
      adminActor.correlationId,
    );

    // 1C. Pre-pack edit -> edit_version 1 -> 2, immutable order_edit_history audit
    const edited = await service.editOrderByAdmin(
      teleRes.order.orderCode,
      {
        shippingAddress: {
          streetLine: '99 Lý Thường Kiệt, Hoàn Kiếm',
          phone: '0909998888',
        },
        giftNote: 'Gói hộp lụa quà tặng',
        reason: 'Khách gọi Telesale đổi địa chỉ nhận hàng',
      },
      adminActor,
    );
    expect(edited.after.editVersion).toBe(2);
    expect(edited.after.shippingAddress.streetLine).toBe('99 Lý Thường Kiệt, Hoàn Kiếm');
    expect(edited.after.giftNote).toBe('Gói hộp lụa quà tặng');

    const history = await service.getOrderEditHistory(teleRes.order.orderCode);
    expect(history).toHaveLength(1);
    expect(history[0]!.versionNo).toBe(2);
    expect(history[0]!.reason).toBe('Khách gọi Telesale đổi địa chỉ nhận hàng');
    expect(history[0]!.beforeSnapshot).toBeTruthy();
    expect(history[0]!.afterSnapshot).toBeTruthy();

    // 1D. Partial item cancel on paid 2-item order -> cancelled_qty++, totals reduced, outbox order.item_cancelled_paid emitted!
    const hcmLine = edited.after.items.find((it) => it.skuId === SKU_HCM)!;
    const prevGrandTotal = edited.after.grandTotalVnd;

    const partialCancelled = await service.cancelOrderItemByAdmin(
      teleRes.order.orderCode,
      hcmLine.id,
      { qty: 1, reason: 'Khách bỏ bớt mẫu đầm HCM trước khi đóng gói' },
      adminActor,
    );
    expect(partialCancelled.cancelledOrderItemId).toBe(hcmLine.id);
    expect(partialCancelled.cancelledQty).toBe(1);
    expect(partialCancelled.refundAmountVnd).toBeGreaterThan(0);
    expect(partialCancelled.after.grandTotalVnd).toBeLessThan(prevGrandTotal);
    expect(partialCancelled.after.status).toBe(OrderStatus.CONFIRMED);
    expect(
      partialCancelled.after.items.find((it) => it.id === hcmLine.id)?.cancelledQty,
    ).toBe(1);

    const partialOutbox = await pgClient.query<{
      event_name: string;
      payload_jsonb: Record<string, unknown>;
    }>(
      `SELECT event_name, payload_jsonb FROM outbox_events WHERE aggregate_id = $1 AND event_name = $2`,
      [teleRes.order.id, EVENT_NAMES.ORDER_ITEM_CANCELLED_PAID],
    );
    expect(partialOutbox.rows).toHaveLength(1);
    expect(Number(partialOutbox.rows[0]!.payload_jsonb.refundAmountVnd)).toBe(
      partialCancelled.refundAmountVnd,
    );
    expect(partialOutbox.rows[0]!.payload_jsonb.orderItemId).toBe(hcmLine.id);
  });

  it('DoD #2 (B8 + B10 + COD Settlement): auto-splits 2-warehouse order, ships via ViettelPost with dynamic origins, generates real ISO/IEC 18004 QR & %PDF-1.4 AWB, and settles COD batch', async () => {
    // Create COD order with items across 2 warehouses (HN_ATELIER + HCM_SHOWROOM)
    const multiWhRes = await service.createAdminOrder(
      {
        orderChannel: OrderChannel.TELESALE,
        customerId: CUSTOMER_ID,
        customerName: SAMPLE_ADDRESS.recipientName,
        customerPhone: SAMPLE_ADDRESS.phone,
        customerEmail: 'truc.nguyen@atelier.vn',
        shippingAddress: SAMPLE_ADDRESS,
        shippingMethod: ShippingMethod.VIETTEL_POST,
        paymentMethod: PaymentMethod.COD,
        items: [
          { skuId: SKU_HN, qty: 1, warehouseCode: 'HN_ATELIER' },
          { skuId: SKU_HCM, qty: 1, warehouseCode: 'HCM_SHOWROOM' },
        ],
      },
      'idem-s6-multi-wh-cod-1',
      adminActor,
    );
    expect(multiWhRes.order.status).toBe(OrderStatus.CONFIRMED);

    // Split into 2 independent warehouse shipments (HN_ATELIER + HCM_SHOWROOM)
    const splitOrder = await service.splitOrderShipments(
      multiWhRes.order.orderCode,
      { autoSplitByWarehouse: true, carrier: ShippingMethod.VIETTEL_POST },
      adminActor,
    );
    expect(splitOrder.shipments).toHaveLength(2);
    const whCodes = splitOrder.shipments.map((s) => s.warehouseCode).sort();
    expect(whCodes).toEqual(['HCM_SHOWROOM', 'HN_ATELIER']);
    expect(splitOrder.shipments.every((s) => (s.items ?? []).length === 1)).toBe(true);

    // Picking List grouped by warehouseCode + bin/SKU
    const pickingList = await service.getPickingList(multiWhRes.order.orderCode, adminActor);
    expect(pickingList.warehouses).toHaveLength(2);
    expect(pickingList.totalItemsQty).toBe(2);
    const hnPick = pickingList.warehouses.find((w) => w.warehouseCode === 'HN_ATELIER')!;
    const hcmPick = pickingList.warehouses.find((w) => w.warehouseCode === 'HCM_SHOWROOM')!;
    expect(hnPick.warehouseAddress).toContain('Phan Đình Phùng');
    expect(hcmPick.warehouseAddress).toContain('Đồng Khởi');
    expect(hnPick.items[0]!.binLocation).toMatch(/^BIN-HN_/);

    // Pack and Ship with ViettelPost -> 2 distinct tracking codes, dynamic origin per warehouse
    await service.packOrder(
      multiWhRes.order.orderCode,
      { packPhotoUrl: 'https://cdn.atelier.vn/pack-split.jpg' },
      adminActor.correlationId,
    );
    const shipped = await service.shipOrder(
      multiWhRes.order.orderCode,
      adminActor,
      { carrier: ShippingMethod.VIETTEL_POST },
    );
    expect(shipped.status).toBe(OrderStatus.SHIPPED);
    expect(shipped.shipments).toHaveLength(2);
    const [ship1, ship2] = shipped.shipments;
    expect(ship1!.trackingCode).toMatch(/^VTP\d{6}/);
    expect(ship2!.trackingCode).toMatch(/^VTP\d{6}/);
    expect(ship1!.trackingCode).not.toBe(ship2!.trackingCode);
    expect(ship1!.labelPdfUrl).toContain(`/v1/orders/admin/shipments/${ship1!.id}/label-pdf`);

    // Editing AFTER SHIPPED is strictly blocked (409 Conflict)
    await expect(
      service.editOrderByAdmin(
        multiWhRes.order.orderCode,
        { giftNote: 'Should fail', reason: 'Attempt edit after shipped' },
        adminActor,
      ),
    ).rejects.toMatchObject({ status: 409, code: ErrorCode.CONFLICT });

    // Real ISO/IEC 18004 QR SVG & valid %PDF-1.4 AWB label
    const qrRes = await service.getShipmentQrSvg(ship1!.id);
    expect(qrRes.svg).toContain('data-qr-standard="ISO_IEC_18004"');
    expect(qrRes.moduleCount).toBeGreaterThanOrEqual(21);
    expect(qrRes.version).toBeGreaterThanOrEqual(1);

    const pdfRes = await service.getShipmentLabelPdf(ship1!.id, adminActor);
    const pdfStr = pdfRes.buffer.toString('latin1');
    expect(pdfStr.startsWith('%PDF-1.4\n')).toBe(true);
    expect(pdfStr).toContain('%%EOF');
    expect(pdfStr).toContain(ship1!.trackingCode);
    expect(pdfStr).toContain(ship1!.warehouseCode);

    // Partial delivery: deliver ONLY ship1 -> parent order stays SHIPPED!
    const afterFirstDeliver = await service.deliverOrder(
      multiWhRes.order.orderCode,
      adminActor.correlationId,
      { shipmentId: ship1!.id },
    );
    expect(afterFirstDeliver.status).toBe(OrderStatus.SHIPPED);

    // Deliver ship2 -> parent order rolls up cleanly to DELIVERED!
    const afterAllDelivered = await service.deliverOrder(
      multiWhRes.order.orderCode,
      adminActor.correlationId,
      { shipmentId: ship2!.id },
    );
    expect(afterAllDelivered.status).toBe(OrderStatus.DELIVERED);
    expect(afterAllDelivered.deliveredAt).not.toBeNull();

    // COD Carrier Settlement Import via CSV:
    // - ship1: exact MATCHED
    // - ship2: AMOUNT_MISMATCH (short 50,000 VND)
    // - unknown tracking: NOT_FOUND
    const csvContent = [
      'tracking_code,actual_cod_vnd,actual_fee_vnd,note',
      `${ship1!.trackingCode},${ship1!.codCollectVnd},28000,Đối soát khớp 100%`,
      `${ship2!.trackingCode},${Math.max(0, ship2!.codCollectVnd - 50_000)},30000,Chênh lệch COD`,
      `VTP-UNKNOWN-99999,500000,25000,Mã lạ`,
    ].join('\n');

    const batch = await service.importCodSettlement(
      {
        carrier: ShippingMethod.VIETTEL_POST,
        statementRef: 'VTP-STM-2026-12-01',
        csvContent,
      },
      adminActor,
    );
    expect(batch.status).toBe(CodSettlementBatchStatus.PARTIAL_MISMATCH);
    expect(batch.matchedCount).toBe(1);
    expect(batch.mismatchCount).toBe(1);
    expect(batch.notFoundCount).toBe(1);

    const matchedLine = batch.lines!.find((l) => l.trackingCode === ship1!.trackingCode)!;
    expect(matchedLine.matchStatus).toBe(CodSettlementMatchStatus.MATCHED);
    expect(matchedLine.actualCodVnd).toBe(ship1!.codCollectVnd);

    // Verify ship1 flipped to COD_REMITTED in DB and emitted settlement order.cod_collected event
    const reloadedOrder = await service.getOrderByCode(multiWhRes.order.orderCode, adminActor);
    const reloadedShip1 = reloadedOrder.shipments.find((s) => s.id === ship1!.id)!;
    expect(reloadedShip1.codReconciliationStatus).toBe(CodReconciliationStatus.COD_REMITTED);
    expect(reloadedShip1.codRemittedVnd).toBe(ship1!.codCollectVnd);

    const codOutbox = await pgClient.query<{ event_id: string; event_name: string }>(
      `SELECT event_id, event_name FROM outbox_events WHERE aggregate_id = $1 AND event_name = $2 AND event_id LIKE '%:settlement:%'`,
      [multiWhRes.order.id, EVENT_NAMES.ORDER_COD_COLLECTED],
    );
    expect(codOutbox.rows.length).toBeGreaterThanOrEqual(1);

    // Re-importing ship1 tracking code flags ALREADY_SETTLED
    const secondBatch = await service.importCodSettlement(
      {
        carrier: ShippingMethod.VIETTEL_POST,
        lines: [{ trackingCode: ship1!.trackingCode, actualCodVnd: ship1!.codCollectVnd, actualFeeVnd: 28_000 }],
      },
      adminActor,
    );
    expect(secondBatch.alreadySettledCount).toBe(1);
    expect(secondBatch.lines![0]!.matchStatus).toBe(CodSettlementMatchStatus.ALREADY_SETTLED);

    const batches = await service.listCodSettlementBatches({ carrier: 'VIETTEL_POST' });
    expect(batches.length).toBeGreaterThanOrEqual(2);
    const loadedBatch = await service.getCodSettlementBatchById(batch.id);
    expect(loadedBatch.lines).toHaveLength(3);
  });

  it('DoD #3 (B5 + B11) & Public Lookup: enforces anti-duplicate RMA 409 Conflict, dynamic QC warehouse/inspector, linked ORD-EX replacement order, and masked PII public lookup', async () => {
    // Create & deliver an order with 2 units of SKU_HN and 1 unit of SKU_HCM
    const baseOrder = await service.createAdminOrder(
      {
        orderChannel: OrderChannel.STOREFRONT,
        customerId: CUSTOMER_ID,
        customerName: 'Nguyễn Thanh Trúc',
        customerPhone: '0901234567',
        customerEmail: 'truc.nguyen@atelier.vn',
        shippingAddress: SAMPLE_ADDRESS,
        shippingMethod: ShippingMethod.GHN,
        paymentMethod: PaymentMethod.COD,
        items: [
          { skuId: SKU_HN, qty: 2, warehouseCode: 'HN_ATELIER' },
          { skuId: SKU_HCM, qty: 1, warehouseCode: 'HCM_SHOWROOM' },
        ],
      },
      'idem-s6-rma-base-1',
      adminActor,
    );
    await service.packOrder(
      baseOrder.order.orderCode,
      { packPhotoUrl: 'https://cdn.atelier.vn/pack-rma-base.jpg' },
      adminActor.correlationId,
    );
    await service.shipOrder(baseOrder.order.orderCode, adminActor);
    await service.deliverOrder(baseOrder.order.orderCode, adminActor.correlationId);

    const hnItem = baseOrder.order.items.find((i) => i.skuId === SKU_HN)!;
    const hcmItem = baseOrder.order.items.find((i) => i.skuId === SKU_HCM)!;

    // 3A. Multi-line RMA request (1x SKU_HN + 1x SKU_HCM)
    const rma = await service.createRmaRequest(
      baseOrder.order.orderCode,
      {
        type: RmaType.SIZE_EXCHANGE,
        exchangeMode: RmaExchangeMode.STANDARD_QC,
        reasonCode: RmaReasonCode.SAI_KICH_CO_CHAT,
        targetSkuId: SKU_EXCHANGE_L,
        customerNote: 'Đổi áo blazer từ size M sang size L',
        items: [
          {
            orderItemId: hnItem.id,
            qty: 1,
            targetSkuId: SKU_EXCHANGE_L,
            reason: 'Áo hơi chật vai',
            evidencePhotoUrls: ['https://cdn.atelier.vn/rma-1.jpg'],
          },
          {
            orderItemId: hcmItem.id,
            qty: 1,
            reason: 'Đổi kèm cùng kiện',
          },
        ],
      },
      customerActor,
    );
    expect(rma.items).toHaveLength(2);
    expect(rma.qty).toBe(2);

    // 3B. Anti-Duplicate RMA Guard: hcmItem has qty=1 and already claimed=1 -> 2nd RMA MUST throw 409 Conflict!
    await expect(
      service.createRmaRequest(
        baseOrder.order.orderCode,
        {
          orderItemId: hcmItem.id,
          qty: 1,
          type: RmaType.RETURN_REFUND,
          reasonCode: RmaReasonCode.KHAC,
          customerNote: 'Thử gửi trùng RMA',
        },
        customerActor,
      ),
    ).rejects.toMatchObject({ status: 409, code: ErrorCode.CONFLICT });

    // hnItem has qty=2, claimed=1 -> claiming 2 more exceeds available=1 -> 409 Conflict!
    await expect(
      service.createRmaRequest(
        baseOrder.order.orderCode,
        {
          orderItemId: hnItem.id,
          qty: 2,
          type: RmaType.RETURN_REFUND,
          reasonCode: RmaReasonCode.KHAC,
          customerNote: 'Vượt quá số lượng còn lại',
        },
        customerActor,
      ),
    ).rejects.toMatchObject({ status: 409, code: ErrorCode.CONFLICT });

    // 3C. Approve & Complete QC with dynamic warehouseId (WH_HCM_ID) & inspector from adminActor (ZERO hardcoded CENTRAL_HN / admin-qc!)
    await service.approveRma(rma.id, {}, adminActor.correlationId);
    upstreamMocks.rmaRestock.mockClear();
    const qcResult = await service.completeRmaQc(
      rma.id,
      {
        tagsIntact: true,
        unwashed: true,
        noStainsOrOdor: true,
        passed: true,
        warehouseId: WH_HCM_ID,
      },
      adminActor,
    );
    expect(qcResult.status).toBe(RmaStatus.RMA_COMPLETED);
    expect(upstreamMocks.rmaRestock).toHaveBeenCalledWith(
      expect.objectContaining({
        warehouseCode: 'HCM_SHOWROOM',
        actorId: 'qc-manager-hcm@atelier.vn',
      }),
      expect.anything(),
    );

    // 3D. Create real linked replacement order ORD-EX-...
    const repResult = await service.createReplacementOrderForRma(
      rma.id,
      {
        items: [{ skuId: SKU_EXCHANGE_L, qty: 1, warehouseCode: 'HN_ATELIER' }],
        carrier: ShippingMethod.GHN,
        note: 'Đơn đổi size L cho khách VIP',
      },
      adminActor,
    );
    expect(repResult.idempotentReplay).toBe(false);
    expect(repResult.replacementOrder.orderCode).toMatch(/^ORD-EX-/);
    expect(repResult.replacementOrder.parentOrderId).toBe(baseOrder.order.id);
    expect(repResult.replacementOrder.parentOrderCode).toBe(baseOrder.order.orderCode);
    expect(repResult.replacementOrder.sourceRmaId).toBe(rma.id);
    expect(repResult.rma.replacementOrderId).toBe(repResult.replacementOrder.id);
    expect(repResult.rma.replacementOrderCode).toBe(repResult.replacementOrder.orderCode);
    expect(repResult.replacementOrder.shipments.length).toBeGreaterThanOrEqual(1);

    // Repeat call is idempotent
    const repReplay = await service.createReplacementOrderForRma(rma.id, {}, adminActor);
    expect(repReplay.idempotentReplay).toBe(true);
    expect(repReplay.replacementOrder.id).toBe(repResult.replacementOrder.id);

    // 3E. Cancel unshipped replacement shipment via carrier adapter
    const repShipId = repResult.replacementOrder.shipments[0]!.id;
    const cancelShipRes = await service.cancelShipmentById(
      repShipId,
      { reason: 'Đổi sang ViettelPost cho đơn đổi size' },
      adminActor,
    );
    expect(cancelShipRes.shipment.cancelledAt).not.toBeNull();
    expect(cancelShipRes.carrierResult.cancelled).toBe(true);

    // 3F. Public Order Lookup: verifies contact ownership, masks PII, includes shipments & replacementOrderCode
    const publicOk = await service.lookupPublicOrder({
      orderCode: baseOrder.order.orderCode,
      phone: '0901234567',
    });
    expect(publicOk.orderCode).toBe(baseOrder.order.orderCode);
    expect(publicOk.maskedPhone).toContain('***');
    expect(publicOk.maskedPhone).not.toBe('0901234567');
    expect(publicOk.maskedEmail).toContain('***@atelier.vn');
    expect(publicOk.maskedEmail).not.toBe('truc.nguyen@atelier.vn');
    expect(publicOk.maskedRecipientName).not.toBe('Nguyễn Thanh Trúc');
    expect(publicOk.maskedAddress).not.toContain('88 Hoàng Diệu');
    expect(publicOk.replacementOrderCode).toBe(repResult.replacementOrder.orderCode);
    expect(publicOk.shipments.length).toBeGreaterThanOrEqual(1);

    // Email lookup also succeeds
    const publicByEmail = await service.lookupPublicOrder({
      orderCode: baseOrder.order.orderCode,
      email: 'TRUC.NGUYEN@ATELIER.VN',
    });
    expect(publicByEmail.orderCode).toBe(baseOrder.order.orderCode);

    // Wrong phone/email returns 404 Not Found (no information leak!)
    await expect(
      service.lookupPublicOrder({
        orderCode: baseOrder.order.orderCode,
        phone: '0999888777',
      }),
    ).rejects.toMatchObject({ status: 404, code: ErrorCode.NOT_FOUND });
  });

  it('Audit Regression (INV-4, ORD-1, ORD-2, ORD-4, ORD-5): partial cancel releases reservation (no rmaRestock), edit preserves loyalty discount, picking splits single item across 2 WH, partial delivery webhook does not fire order:delivered, completeOrder preserves cancelled shipment', async () => {
    // 1. Create 2-unit single-SKU order with Loyalty discount, split 1+1 across HN_ATELIER & HCM_SHOWROOM
    const splitSingle = await service.createAdminOrder(
      {
        orderChannel: OrderChannel.TELESALE,
        customerId: CUSTOMER_ID,
        customerName: SAMPLE_ADDRESS.recipientName,
        customerPhone: SAMPLE_ADDRESS.phone,
        customerEmail: 'truc.nguyen@atelier.vn',
        shippingAddress: SAMPLE_ADDRESS,
        shippingMethod: ShippingMethod.VIETTEL_POST,
        paymentMethod: PaymentMethod.COD,
        items: [{ skuId: SKU_HN, qty: 2, warehouseCode: 'HN_ATELIER' }],
      },
      'idem-audit-ord-reg-1',
      adminActor,
    );
    const singleItem = splitSingle.order.items[0]!;

    // Inject loyalty_discount_vnd directly to simulate a Stage 8 loyalty-redeemed order
    await pgClient.query(
      `UPDATE orders SET loyalty_points_used = 100, loyalty_discount_vnd = 100000, grand_total_vnd = grand_total_vnd - 100000 WHERE id = $1`,
      [splitSingle.order.id],
    );
    const beforeEdit = await service.getOrderByCode(splitSingle.order.orderCode, adminActor);

    // ORD-4: editOrderByAdmin MUST preserve loyalty_discount_vnd in recalculated grand_total_vnd
    const editedOrder = await service.editOrderByAdmin(
      splitSingle.order.orderCode,
      { giftNote: 'Giữ nguyên ưu đãi Loyalty', reason: 'Kiểm tra bảo toàn Loyalty' },
      adminActor,
    );
    expect(editedOrder.after.grandTotalVnd).toBe(beforeEdit.grandTotalVnd);

    // ORD-4b: lookupPublicOrder discountVnd includes loyaltyDiscountVnd
    const pubWithLoyalty = await service.lookupPublicOrder({
      orderCode: splitSingle.order.orderCode,
      phone: SAMPLE_ADDRESS.phone,
    });
    expect(pubWithLoyalty.discountVnd).toBe(100_000);

    // ORD-5: Split 1 orderItem (qty=2) across 2 warehouses (1 in HN_ATELIER + 1 in HCM_SHOWROOM)
    const splitRes = await service.splitOrderShipments(
      splitSingle.order.orderCode,
      {
        carrier: ShippingMethod.VIETTEL_POST,
        groups: [
          { warehouseCode: 'HN_ATELIER', items: [{ orderItemId: singleItem.id, qty: 1 }] },
          { warehouseCode: 'HCM_SHOWROOM', items: [{ orderItemId: singleItem.id, qty: 1 }] },
        ],
      },
      adminActor,
    );
    expect(splitRes.shipments).toHaveLength(2);
    const pick = await service.getPickingList(splitSingle.order.orderCode, adminActor);
    expect(pick.warehouses).toHaveLength(2);
    expect(pick.totalItemsQty).toBe(2);
    expect(pick.warehouses.map((w) => w.totalQty)).toEqual([1, 1]);

    // Ship both parcels -> simulate carrier webhook delivering ONLY parcel 1
    await service.packOrder(
      splitSingle.order.orderCode,
      { packPhotoUrl: 'https://cdn.atelier.vn/pack-audit.jpg' },
      adminActor.correlationId,
    );
    const shipped = await service.shipOrder(splitSingle.order.orderCode, adminActor, {
      carrier: ShippingMethod.VIETTEL_POST,
    });
    const [p1, p2] = shipped.shipments;

    // ORD-1: Parcel 1 delivered webhook -> order stays SHIPPED and emits order:shipped (NOT order:delivered!)
    upstreamMocks.emitRealtimeOrderEventNonFatal.mockClear();
    const webhookBody = {
      DATA: {
        ORDER_NUMBER: p1!.trackingCode,
        ORDER_REFERENCE: splitSingle.order.orderCode,
        ORDER_STATUS: 501,
        NOTE: 'Đã giao kiện 1/2',
        ORDER_STATUSDATE: '2026-12-01T10:00:00Z',
      },
    };
    const rawWebhook = JSON.stringify(webhookBody);
    await service.handleShippingWebhook(
      'viettelpost',
      webhookBody,
      rawWebhook,
      { 'x-webhook-token': 'vtp-sec' },
      adminActor.correlationId,
    );
    const afterP1 = await service.getOrderByCode(splitSingle.order.orderCode, adminActor);
    expect(afterP1.status).toBe(OrderStatus.SHIPPED);
    expect(upstreamMocks.emitRealtimeOrderEventNonFatal).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: 'order:delivered' }),
      expect.anything(),
    );

    // ORD-2: Cancel an extra dummy shipment before deliver/complete -> completeOrder MUST NOT flip cancelled shipment to DELIVERED!
    const cancelledShipId = randomUUID();
    await pgClient.query(
      `INSERT INTO shipments (id, order_id, warehouse_code, carrier, tracking_code, status, cod_collect_vnd, cancelled_at, cancel_reason)
       VALUES ($1, $2, 'HN_ATELIER', 'VIETTEL_POST', $3, 'DELIVERY_FAILED', 0, NOW(), 'Vận đơn cũ đã hủy')`,
      [cancelledShipId, splitSingle.order.id, `VTP-CANC-${cancelledShipId.slice(0, 6)}`],
    );
    await service.deliverOrder(splitSingle.order.orderCode, adminActor.correlationId, {
      shipmentId: p2!.id,
    });
    await service.completeOrder(splitSingle.order.orderCode, {}, adminActor);
    const cancelledShipRow = await pgClient.query<{ status: string; cancelled_at: string | null }>(
      'SELECT status, cancelled_at FROM shipments WHERE id = $1',
      [cancelledShipId],
    );
    expect(cancelledShipRow.rows[0]!.status).toBe('DELIVERY_FAILED');
    expect(cancelledShipRow.rows[0]!.cancelled_at).not.toBeNull();

    // INV-4 & ORD-3: Partial item cancel calls releaseReservationNonFatal(items) instead of rmaRestock,
    // and subsequent full cancel emits only remaining active qty!
    const cancelTestOrd = await service.createAdminOrder(
      {
        orderChannel: OrderChannel.TELESALE,
        customerId: CUSTOMER_ID,
        customerName: SAMPLE_ADDRESS.recipientName,
        customerPhone: SAMPLE_ADDRESS.phone,
        customerEmail: 'truc.nguyen@atelier.vn',
        shippingAddress: SAMPLE_ADDRESS,
        shippingMethod: ShippingMethod.GHN,
        paymentMethod: PaymentMethod.COD,
        items: [{ skuId: SKU_HN, qty: 3, warehouseCode: 'HN_ATELIER' }],
      },
      'idem-audit-partial-cancel-resv',
      adminActor,
    );
    const cancelLine = cancelTestOrd.order.items[0]!;
    upstreamMocks.rmaRestock.mockClear();
    upstreamMocks.releaseReservationNonFatal.mockClear();

    await service.cancelOrderItemByAdmin(
      cancelTestOrd.order.orderCode,
      cancelLine.id,
      { qty: 1, reason: 'Giảm 1 chiếc trước khi đóng gói' },
      adminActor,
    );
    expect(upstreamMocks.rmaRestock).not.toHaveBeenCalled();
    expect(upstreamMocks.releaseReservationNonFatal).toHaveBeenCalledWith(
      cancelTestOrd.order.id,
      'CANCEL_RELEASE',
      cancelTestOrd.order.reservationId,
      adminActor,
      expect.objectContaining({
        items: [{ skuId: SKU_HN, qty: 1, warehouseCode: 'HN_ATELIER' }],
      }),
    );

    // Subsequent full cancel MUST emit remaining qty=2 (not original qty=3) in order.cancelled outbox!
    await service.cancelOrderByAdmin(
      cancelTestOrd.order.orderCode,
      { reason: 'Hủy phần còn lại' },
      adminActor,
    );
    const cancelOutbox = await pgClient.query<{ payload_jsonb: { items: Array<{ qty: number }> } }>(
      `SELECT payload_jsonb FROM outbox_events WHERE aggregate_id = $1 AND event_name = $2`,
      [cancelTestOrd.order.id, EVENT_NAMES.ORDER_CANCELLED],
    );
    expect(cancelOutbox.rows[0]!.payload_jsonb.items).toEqual([
      expect.objectContaining({ skuId: SKU_HN, qty: 2 }),
    ]);
  });
});
