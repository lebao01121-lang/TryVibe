import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  BuyerVatType,
  ErrorCode,
  EVENT_NAMES,
  OrderChannel,
  OrderDtoSchema,
  OrderStatus,
  PaymentMethod,
  PublicOrderLookupResponseSchema,
  RmaExchangeMode,
  RmaReasonCode,
  RmaRefundApprovedPayloadSchema,
  RmaType,
  ShippingMethod,
} from '@atelier/contracts';
import {
  createIsolatedPgClient,
  ensureOutboxAndProcessedEventsSchema,
  type AtelierDbClient,
  type AtelierDbExecutor,
} from '@atelier/db-client';
import type {
  CatalogSkuSnapshot,
  UpstreamServicesClient,
  WarehouseDirectoryItem,
} from '../clients/upstream-services.client';
import type { OrderRmaConfig } from '../config/env';
import type { OrderDbService } from '../db/order-db.service';
import type { OrderRabbitMqService } from '../infra/rabbitmq.service';
import { ShippingProviderRegistry } from '../shipping/shipping-provider.registry';
import { OrderRmaService, type OrderActorContext } from './order-rma.service';

const CUSTOMER_ID = '71111111-1111-4111-8111-111111111111';
const OTHER_CUSTOMER_ID = '71111111-1111-4111-8111-222222222222';
const STAFF_ID = '72222222-2222-4222-8222-222222222222';
const SKU_1 = '7aaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const SKU_2 = '7aaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const PROD_1 = '7bbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const PROD_2 = '7bbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
const VAR_1 = '7ccccccc-cccc-4ccc-8ccc-ccccccccccc1';
const VAR_2 = '7ccccccc-cccc-4ccc-8ccc-ccccccccccc2';
const WH_HN_ID = '7ddddddd-dddd-4ddd-8ddd-ddddddddddd1';

const SAMPLE_ADDRESS = {
  recipientName: 'Nguyễn Minh Quân',
  phone: '0909123456',
  provinceName: 'Thành phố Hà Nội',
  districtName: 'Quận Ba Đình',
  wardName: 'Phường Quán Thánh',
  streetLine: '18 Phan Đình Phùng',
  provinceCode: '01',
  districtCode: '001',
  wardCode: '00013',
};

const WAREHOUSES: WarehouseDirectoryItem[] = [
  {
    id: WH_HN_ID,
    code: 'HN_ATELIER',
    name: 'Kho TryVibe Hà Nội',
    city: 'Thành phố Hà Nội',
    address: '18 Phan Đình Phùng, Ba Đình, Hà Nội',
    provinceCode: '01',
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
    einvoiceRequestWindowHours: 24,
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

describe('Stage 7 Order-RMA VAT Columns, E-Invoice Request Flow & RMA Refund Outbox (Real PGlite)', () => {
  let pgClient: AtelierDbClient;
  let tempRoot: string;
  let service: OrderRmaService;
  let upstreamMocks: Record<string, ReturnType<typeof vi.fn>>;

  const customerActor: OrderActorContext = {
    userId: CUSTOMER_ID,
    actorEmail: 'quan.nguyen@atelier.vn',
    guestSessionId: null,
    loyaltyTier: 'GOLD',
    actorRoles: ['CUSTOMER'],
    isInternal: false,
    correlationId: 's7-cust-corr',
  };

  const otherCustomerActor: OrderActorContext = {
    userId: OTHER_CUSTOMER_ID,
    actorEmail: 'other@atelier.vn',
    guestSessionId: null,
    loyaltyTier: 'STANDARD',
    actorRoles: ['CUSTOMER'],
    isInternal: false,
    correlationId: 's7-other-corr',
  };

  const adminActor: OrderActorContext = {
    userId: STAFF_ID,
    actorEmail: 'admin@atelier.vn',
    guestSessionId: null,
    loyaltyTier: 'DIAMOND',
    actorRoles: ['SUPER_ADMIN'],
    isInternal: false,
    correlationId: 's7-admin-corr',
  };

  beforeAll(async () => {
    tempRoot = path.resolve(
      __dirname,
      `../../../../.project-data/tmp/pglite-order-s7-${randomUUID().slice(0, 8)}`,
    );
    pgClient = await createIsolatedPgClient({
      databaseUrl: 'postgresql://localhost/order_db_s7',
      dbName: 'order_db_s7',
      dataDirRoot: tempRoot,
      forcePglite: true,
    });

    const schemaSql = fs.readFileSync(path.resolve(__dirname, '../db/schema.sql'), 'utf8');
    // Execute twice to prove 100% DDL idempotency on existing DBs
    await pgClient.exec(schemaSql);
    await ensureOutboxAndProcessedEventsSchema(pgClient);
    await pgClient.exec(schemaSql);
    await ensureOutboxAndProcessedEventsSchema(pgClient);

    const skuCatalog = new Map<string, CatalogSkuSnapshot>([
      [
        SKU_1,
        {
          skuId: SKU_1,
          skuCode: 'AT-S7-SILK-M',
          variantId: VAR_1,
          productId: PROD_1,
          productName: 'Áo Sơ Mi Nam Oxford Ivory',
          productSlug: 'ao-dai-lua-ivory',
          colorName: 'Ivory',
          colorHex: '#FBF7EF',
          sizeCode: 'M',
          basePriceVnd: 2_000_000,
          salePriceVnd: 2_000_000,
          effectivePriceVnd: 2_000_000,
          weightGrams: 400,
          inStock: true,
          isReturnable: true,
          imageUrl: null,
        },
      ],
      [
        SKU_2,
        {
          skuId: SKU_2,
          skuCode: 'AT-S7-PANT-M',
          variantId: VAR_2,
          productId: PROD_2,
          productName: 'Quần Lụa Ống Suông Obsidian',
          productSlug: 'quan-lua-obsidian',
          colorName: 'Obsidian',
          colorHex: '#1C1410',
          sizeCode: 'M',
          basePriceVnd: 1_000_000,
          salePriceVnd: 1_000_000,
          effectivePriceVnd: 1_000_000,
          weightGrams: 350,
          inStock: true,
          isReturnable: true,
          imageUrl: null,
        },
      ],
    ]);

    upstreamMocks = {
      fetchSkusSnapshot: vi.fn(async ({ skuIds }: { skuIds?: string[] }) => {
        const out = new Map<string, CatalogSkuSnapshot>();
        for (const id of skuIds ?? []) {
          const hit = skuCatalog.get(id);
          if (hit) out.set(id, hit);
        }
        return out;
      }),
      evaluatePromotions: vi.fn(async () => ({
        reachable: true,
        valid: true,
        promotionId: null,
        voucherCode: null,
        promoType: null,
        comboDiscountVnd: 0,
        voucherDiscountVnd: 0,
        discountVnd: 0,
        shippingFeeVnd: 0,
        shippingDiscountVnd: 0,
        totalDiscountVnd: 0,
        allocatedItems: [],
        reason: null,
      })),
      resolvePackagingOption: vi.fn(async () => null),
      fetchCustomerCheckoutProfile: vi.fn(async () => ({
        userId: CUSTOMER_ID,
        email: 'quan.nguyen@atelier.vn',
        fullName: 'Nguyễn Minh Quân',
        loyaltyTier: 'GOLD',
        codTrustScore: 95,
      })),
      reserveStock: vi.fn(async ({ items }: { items: Array<{ skuId: string; qty: number }> }) => ({
        reservationId: `res-${randomUUID().slice(0, 8)}`,
        expiresAt: new Date(Date.now() + 900_000).toISOString(),
        items: items.map((i) => ({ ...i, warehouseCode: 'HN_ATELIER' })),
      })),
      commitReservation: vi.fn(async () => ({ committed: true })),
      releaseReservationNonFatal: vi.fn(async () => undefined),
      lockPromotion: vi.fn(async () => undefined),
      releasePromotionNonFatal: vi.fn(async () => undefined),
      createPaymentIntent: vi.fn(async ({ orderId, orderCode, provider, amountVnd }) => ({
        transactionId: `tx-${randomUUID().slice(0, 8)}`,
        orderId,
        orderCode,
        provider,
        amountVnd,
        paymentUrl:
          provider === PaymentMethod.VIETQR
            ? `https://pay.tryvibe.local/qr/${orderCode}`
            : null,
        vietQrPayload: provider === PaymentMethod.VIETQR ? `VIETQR:${orderCode}` : null,
        vietQrImageUrl: null,
        expiresAt: new Date(Date.now() + 900_000).toISOString(),
      })),
      createRefund: vi.fn(async ({ amountVnd }: { amountVnd: number }) => ({
        refundId: `rf-${randomUUID().slice(0, 8)}`,
        status: 'SUCCEEDED',
        amountVnd,
      })),
      outboundShip: vi.fn(async ({ items }: { items: Array<{ skuId: string; qty: number; orderItemId?: string }> }) => ({
        items: items.map((i) => ({
          orderItemId: i.orderItemId,
          skuId: i.skuId,
          warehouseCode: 'HN_ATELIER',
          unitCostSnapshotVnd: 500_000,
          cogsTotalVnd: 500_000 * i.qty,
          supplierBatchCode: 'BATCH-S7-01',
        })),
      })),
      rmaRestock: vi.fn(async () => ({ restocked: true })),
      clearCartNonFatal: vi.fn(async () => undefined),
      emitRealtimeOrderEventNonFatal: vi.fn(async () => undefined),
      notifyOrderConfirmedNonFatal: vi.fn(async () => undefined),
      grantTryOnBonusNonFatal: vi.fn(async () => undefined),
      fetchWarehouses: vi.fn(async () => WAREHOUSES),
      resolveWarehouseOrigin: vi.fn(async () => ({
        warehouseCode: 'HN_ATELIER',
        warehouseName: 'Kho TryVibe Hà Nội',
        phone: '02438882026',
        provinceName: 'Thành phố Hà Nội',
        districtName: 'Quận Ba Đình',
        wardName: 'Phường Quán Thánh',
        address: '18 Phan Đình Phùng',
        provinceCode: '01',
        districtCode: '001',
      })),
    };

    const config = createTestConfig();
    const dbService = wrapDbService(pgClient);
    const rabbit = {
      isConnected: () => false,
      publishEvent: vi.fn(async () => true),
      publishDomainEvent: vi.fn(async () => true),
      registerConsumer: vi.fn(async () => undefined),
    } as unknown as OrderRabbitMqService;
    const registry = new ShippingProviderRegistry(config);

    service = new OrderRmaService(
      config,
      dbService,
      rabbit,
      upstreamMocks as unknown as UpstreamServicesClient,
      registry,
    );
  }, 90_000);

  afterAll(async () => {
    await pgClient.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('rejects createOrder with invalid MST or missing corporate legal name (400 Bad Request)', async () => {
    await expect(
      service.createOrder(
        {
          shippingAddress: SAMPLE_ADDRESS,
          shippingMethod: ShippingMethod.GHN,
          paymentMethod: PaymentMethod.VIETQR,
          customerEmail: 'corp@atelier.vn',
          vatInvoiceRequested: true,
          buyerVatInfo: {
            buyerType: BuyerVatType.CORPORATE,
            taxCode: '12345',
            companyName: 'Công ty TNHH Thời Trang ABC',
          },
          items: [{ skuId: SKU_1, qty: 1 }],
        },
        `s7-bad-mst-${randomUUID()}`,
        customerActor,
      ),
    ).rejects.toMatchObject({
      status: 400,
      code: ErrorCode.VALIDATION_ERROR,
    });

    await expect(
      service.createOrder(
        {
          shippingAddress: SAMPLE_ADDRESS,
          shippingMethod: ShippingMethod.GHN,
          paymentMethod: PaymentMethod.VIETQR,
          customerEmail: 'corp@atelier.vn',
          vatInvoiceRequested: true,
          buyerVatInfo: {
            buyerType: BuyerVatType.CORPORATE,
            taxCode: '0109998888',
          },
          items: [{ skuId: SKU_1, qty: 1 }],
        },
        `s7-missing-company-${randomUUID()}`,
        customerActor,
      ),
    ).rejects.toMatchObject({
      status: 400,
      code: ErrorCode.VALIDATION_ERROR,
    });
  });

  it('persists corporate VAT info on createOrder & createAdminOrder, sets 24h deadline, and masks PII on public lookup', async () => {
    const created = await service.createOrder(
      {
        shippingAddress: SAMPLE_ADDRESS,
        shippingMethod: ShippingMethod.GHN,
        paymentMethod: PaymentMethod.VIETQR,
        customerEmail: 'finance@abc.vn',
        vatInvoiceRequested: true,
        buyerVatInfo: {
          buyerType: BuyerVatType.CORPORATE,
          taxCode: ' 0109998888 - 001 ',
          companyName: 'Công ty TNHH Thời Trang Atelier ABC',
          taxAddress: '18 Phan Đình Phùng, Ba Đình, Hà Nội',
          invoiceEmail: 'hoadon@abc.vn',
        },
        items: [{ skuId: SKU_1, qty: 1 }],
      },
      `s7-valid-corp-${randomUUID()}`,
      customerActor,
    );

    expect(OrderDtoSchema.safeParse(created).success).toBe(true);
    expect(created.vatInvoiceRequested).toBe(true);
    expect(created.buyerVatInfo?.taxCode).toBe('0109998888-001');
    expect(created.buyerVatInfo?.companyName).toBe('Công ty TNHH Thời Trang Atelier ABC');
    expect(created.vatRequestDeadlineAt).toBeTruthy();

    // Public lookup shows vatInvoiceRequested indicator and ZERO raw VAT PII
    const publicLookup = await service.lookupPublicOrder({
      orderCode: created.orderCode,
      contact: '0909123456',
    });
    expect(PublicOrderLookupResponseSchema.safeParse(publicLookup).success).toBe(true);
    expect(publicLookup.vatInvoiceRequested).toBe(true);
    expect('buyerVatInfo' in publicLookup).toBe(false);

    // createAdminOrder with valid VAT info
    const adminCreated = await service.createAdminOrder(
      {
        orderChannel: OrderChannel.SHOWROOM_POS,
        customerName: 'Trần Gia Bảo',
        customerPhone: '0912345678',
        customerEmail: 'bao.tran@corp.vn',
        shippingMethod: ShippingMethod.PICKUP,
        paymentMethod: PaymentMethod.CASH,
        vatInvoiceRequested: true,
        buyerVatInfo: {
          buyerType: BuyerVatType.CORPORATE,
          taxCode: '0108887777',
          companyName: 'Công ty Cổ phần Gia Bảo',
          invoiceEmail: 'ketoan@giabao.vn',
        },
        items: [{ skuId: SKU_1, qty: 1 }],
      },
      `s7-admin-vat-${randomUUID()}`,
      adminActor,
    );
    expect(adminCreated.vatInvoiceRequested).toBe(true);
    expect(adminCreated.buyerVatInfo?.taxCode).toBe('0108887777');
    expect(adminCreated.vatRequestDeadlineAt).toBeTruthy();
  });

  it('handles POST einvoice-request (ownership, deadline enforcement, admin override) and GET internal einvoice-payload', async () => {
    const order = await service.createOrder(
      {
        shippingAddress: SAMPLE_ADDRESS,
        shippingMethod: ShippingMethod.GHN,
        paymentMethod: PaymentMethod.COD,
        customerEmail: 'quan.nguyen@atelier.vn',
        items: [
          { skuId: SKU_1, qty: 1 },
          { skuId: SKU_2, qty: 1 },
        ],
      },
      `s7-post-req-${randomUUID()}`,
      customerActor,
    );
    expect(order.vatInvoiceRequested).toBe(false);
    expect(order.buyerVatInfo).toBeNull();

    // Another customer cannot request VAT on someone else's order (403 IDOR block)
    await expect(
      service.requestOrderEInvoice(
        order.orderCode,
        {
          buyerType: BuyerVatType.PERSONAL,
          fullName: 'Kẻ mạo danh',
        },
        otherCustomerActor,
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Owner submits valid VAT request within 24h window -> succeeds and returns full normalized payload
    const payload = await service.requestOrderEInvoice(
      order.orderCode,
      {
        buyerVatInfo: {
          buyerType: BuyerVatType.CORPORATE,
          taxCode: '0312345678',
          companyName: 'Công ty Cổ phần Thời Trang Sài Gòn',
          taxAddress: '42 Đồng Khởi, Quận 1, TP.HCM',
          invoiceEmail: 'vat@saigonfashion.vn',
        },
      },
      customerActor,
    );
    expect(payload.orderCode).toBe(order.orderCode);
    expect(payload.vatInvoiceRequested).toBe(true);
    expect(payload.buyerVatInfo?.taxCode).toBe('0312345678');
    expect(payload.items).toHaveLength(2);
    expect(payload.grandTotalVnd).toBe(order.grandTotalVnd);

    // Internal endpoint fetches identical normalized payload
    const internalPayload = await service.getOrderEInvoicePayload(order.orderCode);
    expect(internalPayload.orderId).toBe(order.id);
    expect(internalPayload.buyerVatInfo?.companyName).toBe('Công ty Cổ phần Thời Trang Sài Gòn');
    expect(internalPayload.items[0]?.skuCode).toBeTruthy();
    expect(internalPayload.items[0]?.itemName).toContain('Size M');

    // Expire deadline -> customer gets 400 Bad Request, Admin override succeeds!
    await pgClient.query(
      `UPDATE orders SET vat_request_deadline_at = NOW() - INTERVAL '2 hours' WHERE id = $1`,
      [order.id],
    );
    await expect(
      service.requestOrderEInvoice(
        order.orderCode,
        {
          buyerType: BuyerVatType.CORPORATE,
          taxCode: '0312345678',
          companyName: 'Quá hạn',
        },
        customerActor,
      ),
    ).rejects.toMatchObject({ status: 400 });

    const adminOverridePayload = await service.requestOrderEInvoice(
      order.orderCode,
      {
        buyerType: BuyerVatType.CORPORATE,
        taxCode: '0312345678',
        companyName: 'Công ty Cổ phần Thời Trang Sài Gòn (Admin Override)',
      },
      adminActor,
    );
    expect(adminOverridePayload.buyerVatInfo?.companyName).toContain('Admin Override');
  });

  it('emits enriched rma.refund_approved Outbox payload with isPartialRefund and rmaItems for ADJUSTMENT_DECREASE E-Invoice', async () => {
    const order = await service.createOrder(
      {
        shippingAddress: SAMPLE_ADDRESS,
        shippingMethod: ShippingMethod.GHN,
        paymentMethod: PaymentMethod.COD,
        customerEmail: 'quan.nguyen@atelier.vn',
        items: [
          { skuId: SKU_1, qty: 1 },
          { skuId: SKU_2, qty: 1 },
        ],
      },
      `s7-rma-partial-${randomUUID()}`,
      customerActor,
    );

    // Advance order to DELIVERED so customer can request partial RMA refund
    await pgClient.query(
      `UPDATE orders SET status = $2, paid_at = NOW(), delivered_at = NOW() WHERE id = $1`,
      [order.id, OrderStatus.DELIVERED],
    );

    const itemToReturn = order.items.find((it) => it.skuId === SKU_2)!;
    const rma = await service.createRmaRequest(
      order.orderCode,
      {
        orderItemId: itemToReturn.id,
        qty: 1,
        type: RmaType.RETURN_REFUND,
        exchangeMode: RmaExchangeMode.STANDARD_QC,
        reasonCode: RmaReasonCode.SAI_KICH_CO_RONG,
        customerNote: 'Trả lại quần do form hơi rộng',
      },
      customerActor,
    );

    await service.approveRma(rma.id, {}, 's7-rma-approve');
    await service.completeRmaQc(
      rma.id,
      {
        tagsIntact: true,
        unwashed: true,
        noStainsOrOdor: true,
        passed: true,
        warehouseCode: 'HN_ATELIER',
        inspectorNote: 'Đạt chuẩn QC hoàn tiền 1 phần',
      },
      adminActor,
    );

    const outboxRes = await pgClient.query<{ payload_jsonb: Record<string, unknown> }>(
      `SELECT payload_jsonb
       FROM outbox_events
       WHERE event_name = $1 AND aggregate_id = $2
       ORDER BY created_at DESC
       LIMIT 1`,
      [EVENT_NAMES.RMA_REFUND_APPROVED, rma.id],
    );
    expect(outboxRes.rows).toHaveLength(1);
    const payload = outboxRes.rows[0]!.payload_jsonb;
    const parsed = RmaRefundApprovedPayloadSchema.safeParse(payload);
    expect(parsed.success).toBe(true);
    expect(payload.orderCode).toBe(order.orderCode);
    expect(payload.rmaId).toBe(rma.id);
    expect(payload.isPartialRefund).toBe(true);
    expect(payload.refundAmountVnd).toBe(itemToReturn.netRefundableUnitVnd);
    expect(Array.isArray(payload.rmaItems)).toBe(true);
    const rmaItems = payload.rmaItems as Array<Record<string, unknown>>;
    expect(rmaItems).toHaveLength(1);
    expect(rmaItems[0]).toMatchObject({
      orderItemId: itemToReturn.id,
      skuCode: 'AT-S7-PANT-M',
      qty: 1,
      unitPriceVnd: 1_000_000,
      refundLineVnd: itemToReturn.netRefundableUnitVnd,
    });
    expect(String(rmaItems[0]?.itemName)).toContain('Quần Lụa Ống Suông Obsidian');
  });
});
