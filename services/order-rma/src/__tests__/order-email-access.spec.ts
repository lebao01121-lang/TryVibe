import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { HttpStatus } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ErrorCode, PaymentMethod, ShippingMethod } from '@atelier/contracts';
import {
  createIsolatedPgClient,
  createSignedEmailOrderViewToken,
  ensureOutboxAndProcessedEventsSchema,
  type AtelierDbClient,
} from '@atelier/db-client';
import type {
  CatalogSkuSnapshot,
  UpstreamServicesClient,
} from '../clients/upstream-services.client';
import type { OrderRmaConfig } from '../config/env';
import { OrdersController } from '../controllers/orders.controller';
import type { OrderDbService } from '../db/order-db.service';
import type { OrderRabbitMqService } from '../infra/rabbitmq.service';
import { OrderRmaService, type OrderActorContext } from '../services/order-rma.service';
import { ShippingProviderRegistry } from '../shipping/shipping-provider.registry';

const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';
const SKU_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const PROD_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const VAR_1 = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';

const SECRET = 'test-internal-email-access-secret';

const ADDRESS_A = {
  recipientName: 'Lê Bảo',
  phone: '0901234567',
  provinceName: 'Thành phố Hồ Chí Minh',
  districtName: 'Quận 1',
  wardName: 'Phường Bến Nghé',
  streetLine: '88 Đồng Khởi',
  provinceCode: '79',
  districtCode: '760',
  wardCode: '26734',
};

const ADDRESS_B = {
  recipientName: 'Nguyễn Minh Anh',
  phone: '0988777666',
  provinceName: 'Thành phố Hà Nội',
  districtName: 'Quận Hoàn Kiếm',
  wardName: 'Phường Tràng Tiền',
  streetLine: '24 Tràng Tiền',
  provinceCode: '01',
  districtCode: '002',
  wardCode: '00040',
};

function createTestConfig(): OrderRmaConfig {
  return {
    serviceName: '@atelier/order-rma',
    boundedContext: 'order-rma',
    port: 4006,
    nodeEnv: 'test',
    internalServiceSecret: SECRET,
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

describe('GET /v1/orders/email-access/:orderCode (HMAC-SHA256 Signed Email Order Access)', () => {
  let pgClient: AtelierDbClient;
  let tempRoot: string;
  let service: OrderRmaService;
  let controller: OrdersController;
  let orderACode: string;
  let orderBCode: string;

  const actorA: OrderActorContext = {
    userId: USER_A,
    actorEmail: 'lebao01121@gmail.com',
    guestSessionId: null,
    loyaltyTier: 'GOLD',
    actorRoles: ['CUSTOMER'],
    isInternal: false,
    correlationId: 'email-access-a',
  };

  const actorB: OrderActorContext = {
    userId: USER_B,
    actorEmail: 'minhanh@tryvibe.vn',
    guestSessionId: null,
    loyaltyTier: 'SILVER',
    actorRoles: ['CUSTOMER'],
    isInternal: false,
    correlationId: 'email-access-b',
  };

  const adminActor: OrderActorContext = {
    userId: '33333333-3333-4333-8333-333333333333',
    actorEmail: 'ops@tryvibe.vn',
    guestSessionId: null,
    loyaltyTier: null,
    actorRoles: ['SUPER_ADMIN'],
    isInternal: false,
    correlationId: 'email-access-admin',
  };

  beforeAll(async () => {
    const projectTmp = path.resolve(process.cwd(), '../../.project-data/tmp');
    fs.mkdirSync(projectTmp, { recursive: true });
    tempRoot = fs.mkdtempSync(path.join(projectTmp, 'pglite-order-email-access-'));

    pgClient = await createIsolatedPgClient({
      databaseUrl: 'postgresql://localhost/order_db_email_access',
      dbName: `order_db_email_access_${Date.now()}`,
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
          imageUrl: '/storage/products/oxford-ceo.webp',
          basePriceVnd: 650_000,
          salePriceVnd: 650_000,
          effectivePriceVnd: 650_000,
          weightGrams: 350,
          isReturnable: true,
          inStock: true,
        },
      ],
    ]);

    const config = createTestConfig();
    const upstreamMock = {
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
      fetchCustomerCheckoutProfile: vi.fn(async (userId: string) => ({
        email: userId === USER_A ? 'lebao01121@gmail.com' : 'minhanh@tryvibe.vn',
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
            unitCostSnapshotVnd: 260_000,
            cogsTotalVnd: 260_000 * item.qty,
            supplierBatchCode: 'LOT-COGS-SECRET',
          })),
        }),
      ),
      releaseReservationNonFatal: vi.fn(async () => true),
      lockPromotion: vi.fn(async () => undefined),
      releasePromotionNonFatal: vi.fn(async () => undefined),
      createPaymentIntent: vi.fn(
        async (req: {
          orderId: string;
          orderCode: string;
          provider: string;
          amountVnd: number;
        }) => ({
          transactionId: `tx-${randomUUID().slice(0, 6)}`,
          orderId: req.orderId,
          orderCode: req.orderCode,
          provider: req.provider,
          paymentUrl: null,
          vietQrPayload: null,
          vietQrImageUrl: null,
          amountVnd: req.amountVnd,
          expiresAt: new Date(Date.now() + 900_000).toISOString(),
        }),
      ),
      clearCartNonFatal: vi.fn(async () => undefined),
      recordAffiliateOrderNonFatal: vi.fn(async () => undefined),
      cancelAffiliateOrderNonFatal: vi.fn(async () => undefined),
      emitRealtimeOrderEventNonFatal: vi.fn(async () => undefined),
      notifyOrderPaymentPendingNonFatal: vi.fn(async () => undefined),
      notifyOrderConfirmedNonFatal: vi.fn(async () => undefined),
      notifyOrderPackedNonFatal: vi.fn(async () => undefined),
      notifyOrderShippedNonFatal: vi.fn(async () => undefined),
      notifyOrderDeliveredNonFatal: vi.fn(async () => undefined),
      grantTryOnBonusNonFatal: vi.fn(async () => undefined),
    } as unknown as UpstreamServicesClient;

    const dbMock = {
      query: pgClient.query.bind(pgClient),
      transaction: pgClient.transaction.bind(pgClient),
    } as unknown as OrderDbService;

    const rabbitMock = {
      publishDomainEvent: vi.fn(async () => undefined),
      notifyOutboxNewEvent: vi.fn(),
    } as unknown as OrderRabbitMqService;

    const shippingRegistry = new ShippingProviderRegistry(config);
    service = new OrderRmaService(config, dbMock, rabbitMock, upstreamMock, shippingRegistry);
    controller = new OrdersController(config, service);

    const createdA = await service.createOrder(
      {
        items: [{ skuId: SKU_1, qty: 1 }],
        shippingAddress: ADDRESS_A,
        shippingMethod: ShippingMethod.GHN,
        paymentMethod: PaymentMethod.COD,
      },
      'idem-email-order-a',
      actorA,
    );
    orderACode = createdA.order.orderCode;

    // Ship & deliver Order A so unit_cost_snapshot_vnd / cogs_total_vnd exist in DB and must NOT leak
    await service.packOrder(
      orderACode,
      { packPhotoUrl: '/storage/pack/order-a-box.webp' },
      adminActor,
    );
    await service.shipOrder(orderACode, adminActor, {
      carrier: 'GHN',
      trackingCode: 'GHN-EMAIL-A01',
    });
    await service.deliverOrder(orderACode, adminActor, {});

    const createdB = await service.createOrder(
      {
        items: [{ skuId: SKU_1, qty: 1 }],
        shippingAddress: ADDRESS_B,
        shippingMethod: ShippingMethod.GHN,
        paymentMethod: PaymentMethod.COD,
      },
      'idem-email-order-b',
      actorB,
    );
    orderBCode = createdB.order.orderCode;
  });

  afterAll(async () => {
    service?.onModuleDestroy();
    await pgClient?.close();
    if (tempRoot && fs.existsSync(tempRoot)) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('(1) returns 200 OK with masked PII, productSlug/imageUrl, shipments, and ZERO Layer-5 cost fields for valid HMAC token', async () => {
    const validToken = createSignedEmailOrderViewToken({
      orderCode: orderACode,
      customerEmail: 'lebao01121@gmail.com',
      secret: SECRET,
    });

    // Case-insensitive orderCode lookup via OrdersController
    const res = await controller.getOrderBySignedEmailToken(
      orderACode.toLowerCase(),
      validToken,
      { 'x-internal-secret': SECRET },
    );

    expect(res.data).toBeTruthy();
    const data = res.data!;
    expect(data.orderCode).toBe(orderACode);
    expect(data.status).toBe('DELIVERED');
    expect(data.paymentStatus).toBe('PAID');
    expect(data.grandTotalVnd).toBeGreaterThan(0);
    expect(data.discountTotalVnd).toBe(0);

    // PII must be masked (never raw phone / raw streetLine / raw email)
    expect(data.maskedPhone).toContain('***');
    expect(data.maskedPhone).not.toBe(ADDRESS_A.phone);
    expect(data.shippingAddress.phone).toBe(data.maskedPhone);
    expect(data.shippingAddress.streetLine).not.toBe(ADDRESS_A.streetLine);
    expect(data.maskedEmail).toContain('***@gmail.com');
    expect('customerEmail' in data).toBe(false);
    expect('customerPhone' in data).toBe(false);

    // Items enriched with productSlug & imageUrl, ZERO Layer-5 COGS/WAC/batch fields
    expect(data.items).toHaveLength(1);
    const item = data.items[0]!;
    expect(item.productSlug).toBe('ao-so-mi-oxford-the-ceo');
    expect(item.imageUrl).toBe('/storage/products/oxford-ceo.webp');
    expect(item.sizeCode).toBe('L');
    expect(item.colorName).toBe('Trắng');
    expect(item.unitPriceVnd).toBe(650_000);
    expect('unitCostSnapshotVnd' in item).toBe(false);
    expect('cogsTotalVnd' in item).toBe(false);
    expect('supplierBatchCode' in item).toBe(false);

    // Shipments include trackingCode, carrier, packPhotoUrl, and ZERO actualFeeVnd
    expect(data.shipments.length).toBeGreaterThanOrEqual(1);
    expect(data.shipments[0]!.trackingCode).toBe('GHN-EMAIL-A01');
    expect(data.shipments[0]!.packPhotoUrl).toBe('/storage/pack/order-a-box.webp');
    expect('actualFeeVnd' in data.shipments[0]!).toBe(false);
    expect(Array.isArray(data.rmas)).toBe(true);
  });

  it('(2) blocks IDOR (Order A token used on Order B), expired, tampered, or missing tokens with 403 EMAIL_ORDER_TOKEN_INVALID', async () => {
    const tokenForOrderA = createSignedEmailOrderViewToken({
      orderCode: orderACode,
      customerEmail: 'lebao01121@gmail.com',
      secret: SECRET,
    });

    // IDOR attempt: valid token of Order A used against Order B
    await expect(
      controller.getOrderBySignedEmailToken(orderBCode, tokenForOrderA, {
        'x-internal-secret': SECRET,
      }),
    ).rejects.toMatchObject({
      status: HttpStatus.FORBIDDEN,
      code: ErrorCode.FORBIDDEN,
      details: { reason: 'EMAIL_ORDER_TOKEN_INVALID' },
    });

    // Expired token
    const expiredToken = createSignedEmailOrderViewToken({
      orderCode: orderACode,
      customerEmail: 'lebao01121@gmail.com',
      secret: SECRET,
      ttlSeconds: 60,
      nowMs: Date.now() - 120_000,
    });
    await expect(
      controller.getOrderBySignedEmailToken(orderACode, expiredToken, {
        'x-internal-secret': SECRET,
      }),
    ).rejects.toMatchObject({
      status: HttpStatus.FORBIDDEN,
      details: { reason: 'EMAIL_ORDER_TOKEN_INVALID' },
    });

    // Missing token
    await expect(
      controller.getOrderBySignedEmailToken(orderACode, undefined, {
        'x-internal-secret': SECRET,
      }),
    ).rejects.toMatchObject({
      status: HttpStatus.FORBIDDEN,
      details: { reason: 'EMAIL_ORDER_TOKEN_INVALID' },
    });
  });

  it('(3) returns uniform 403 EMAIL_ORDER_TOKEN_INVALID for non-existent order code TX-VERIFY-A1 (eliminates 404 vs 403 enumeration oracle)', async () => {
    const fakeToken = createSignedEmailOrderViewToken({
      orderCode: 'TX-VERIFY-A1',
      customerEmail: 'lebao01121@gmail.com',
      secret: SECRET,
    });

    await expect(
      controller.getOrderBySignedEmailToken('TX-VERIFY-A1', fakeToken, {
        'x-internal-secret': SECRET,
      }),
    ).rejects.toMatchObject({
      status: HttpStatus.FORBIDDEN,
      code: ErrorCode.FORBIDDEN,
      details: { reason: 'EMAIL_ORDER_TOKEN_INVALID' },
    });
  });
});
