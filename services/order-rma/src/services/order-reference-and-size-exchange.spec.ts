import 'reflect-metadata';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { Module } from '@nestjs/common';
import { APP_FILTER, NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  ErrorCode,
  OrderStatus,
  OrderTransferReferenceMatchedBy,
  PaymentMethod,
  RmaExchangeMode,
  RmaReasonCode,
  RmaStatus,
  RmaType,
  ShippingMethod,
  type OrderTransferReferenceResolveResponse,
  type RmaRequestDTO,
} from '@atelier/contracts';
import {
  createIsolatedPgClient,
  type AtelierDbClient,
} from '@atelier/db-client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { UpstreamServicesClient } from '../clients/upstream-services.client';
import { ApiExceptionFilter } from '../common/api-exception';
import {
  loadOrderRmaConfig,
  ORDER_CONFIG_TOKEN,
  type OrderRmaConfig,
} from '../config/env';
import { InternalOrderController } from '../controllers/internal.controller';
import { OrdersController } from '../controllers/orders.controller';
import { RmaController } from '../controllers/rma.controller';
import type { OrderDbService } from '../db/order-db.service';
import type { OrderRabbitMqService } from '../infra/rabbitmq.service';
import { ShippingProviderRegistry } from '../shipping/shipping-provider.registry';
import { OrderRmaService } from './order-rma.service';

const TEST_INTERNAL_SECRET = 'test-order-rma-resolve-secret-2026';
const OWNER_USER_ID = '50000000-0000-4000-8000-000000000101';
const OTHER_USER_ID = '50000000-0000-4000-8000-000000000102';
const ORDER_1_ID = '60000000-0000-4000-8000-000000000101';
const ORDER_2_ID = '60000000-0000-4000-8000-000000000102';
const ORDER_EXPIRED_ID = '60000000-0000-4000-8000-000000000103';
const ITEM_1_ID = '70000000-0000-4000-8000-000000000101';
const ITEM_EXPIRED_ID = '70000000-0000-4000-8000-000000000103';
const PROD_1_ID = '30000000-0000-4000-8000-000000000101';
const VARIANT_1_ID = '40000000-0000-4000-8000-000000000101';
const SKU_M_ID = '20000000-0000-4000-8000-000000000101';
const SKU_L_ID = '20000000-0000-4000-8000-000000000102';

describe('OrderRmaService — Dashless Transfer Reference Resolution & Atomic SIZE_EXCHANGE 409 Conflict', () => {
  let pgClient: AtelierDbClient;
  let app: NestExpressApplication;
  let baseUrl = '';

  beforeAll(async () => {
    pgClient = await createIsolatedPgClient({
      databaseUrl: 'postgresql://localhost/order_db_w2_ref_spec',
      dbName: 'order_db_w2_ref_spec',
      forcePglite: true,
    });

    const schemaSql = fs.readFileSync(
      path.resolve(__dirname, '../db/schema.sql'),
      'utf8',
    );
    await pgClient.exec(schemaSql);

    const now = Date.now();
    const recentDeliveredIso = new Date(now - 2 * 86_400_000).toISOString();
    const recentPaidIso = new Date(now - 3 * 86_400_000).toISOString();
    const expiredDeliveredIso = new Date(now - 16 * 86_400_000).toISOString();

    const shippingAddrJson = JSON.stringify({
      recipientName: 'Nguyễn Minh Anh',
      phone: '0909123456',
      provinceName: 'TP. Hồ Chí Minh',
      districtName: 'Quận 1',
      wardName: 'Phường Bến Nghé',
      streetLine: '42 Đồng Khởi',
    });

    // Seed delivered order ORD-2026-001234 (qty = 1, eligible for 7-day return window)
    await pgClient.query(
      `INSERT INTO orders (
         id, order_code, idempotency_key, user_id, status,
         subtotal_vnd, grand_total_vnd, payment_method, shipping_method,
         shipping_address_jsonb, paid_at, delivered_at, created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5,
         1490000, 1490000, $6, $7,
         $8::jsonb, $9::timestamptz, $10::timestamptz, NOW(), NOW()
       )`,
      [
        ORDER_1_ID,
        'ORD-2026-001234',
        'idem-ord-1',
        OWNER_USER_ID,
        OrderStatus.DELIVERED,
        PaymentMethod.VIETQR,
        ShippingMethod.GHN,
        shippingAddrJson,
        recentPaidIso,
        recentDeliveredIso,
      ],
    );

    await pgClient.query(
      `INSERT INTO order_items (
         id, order_id, product_id, variant_id, sku_id, sku_code,
         product_name, color_name, size_code, unit_price_vnd,
         allocated_discount_vnd, net_refundable_unit_vnd, qty, is_returnable
       ) VALUES (
         $1, $2, $3, $4, $5, 'TV-BLAZER-BLK-M',
         'Blazer Lụa Tuyết TryVibe', 'Đen Tuyền', 'M', 1490000,
         0, 1490000, 1, TRUE
       )`,
      [ITEM_1_ID, ORDER_1_ID, PROD_1_ID, VARIANT_1_ID, SKU_M_ID],
    );

    // Seed TX-2026A1B2C3 awaiting payment
    await pgClient.query(
      `INSERT INTO orders (
         id, order_code, idempotency_key, user_id, status,
         subtotal_vnd, grand_total_vnd, payment_method, shipping_method,
         shipping_address_jsonb, created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5,
         890000, 920000, $6, $7,
         $8::jsonb, NOW(), NOW()
       )`,
      [
        ORDER_2_ID,
        'TX-2026A1B2C3',
        'idem-ord-2',
        OWNER_USER_ID,
        OrderStatus.AWAITING_PAYMENT,
        PaymentMethod.VIETQR,
        ShippingMethod.GHN,
        shippingAddrJson,
      ],
    );

    // Seed expired delivered order (10 days ago for BRONZE tier -> > 7-day window)
    await pgClient.query(
      `INSERT INTO orders (
         id, order_code, idempotency_key, user_id, status,
         subtotal_vnd, grand_total_vnd, payment_method, shipping_method,
         shipping_address_jsonb, paid_at, delivered_at, created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5,
         950000, 950000, $6, $7,
         $8::jsonb, $9::timestamptz, $10::timestamptz, NOW(), NOW()
       )`,
      [
        ORDER_EXPIRED_ID,
        'ORD-2026-009999',
        'idem-ord-exp',
        OWNER_USER_ID,
        OrderStatus.DELIVERED,
        PaymentMethod.VIETQR,
        ShippingMethod.GHN,
        shippingAddrJson,
        expiredDeliveredIso,
        expiredDeliveredIso,
      ],
    );

    await pgClient.query(
      `INSERT INTO order_items (
         id, order_id, product_id, variant_id, sku_id, sku_code,
         product_name, color_name, size_code, unit_price_vnd,
         allocated_discount_vnd, net_refundable_unit_vnd, qty, is_returnable
       ) VALUES (
         $1, $2, $3, $4, $5, 'TV-SHIRT-WHT-S',
         'Áo Sơ Mi Lụa Trắng', 'Trắng Ngà', 'S', 950000,
         0, 950000, 1, TRUE
       )`,
      [ITEM_EXPIRED_ID, ORDER_EXPIRED_ID, PROD_1_ID, VARIANT_1_ID, SKU_M_ID],
    );

    const baseConfig = loadOrderRmaConfig();
    const testConfig: OrderRmaConfig = {
      ...baseConfig,
      nodeEnv: 'test',
      internalServiceSecret: TEST_INTERNAL_SECRET,
      sweeperIntervalMs: 3_600_000,
    };

    const dbStub = {
      query: pgClient.query.bind(pgClient),
      exec: pgClient.exec.bind(pgClient),
      transaction: pgClient.transaction.bind(pgClient),
    } as unknown as OrderDbService;

    const mqStub = {
      publishDomainEvent: vi.fn(async () => undefined),
      isConnected: vi.fn(() => false),
    } as unknown as OrderRabbitMqService;

    const upstreamStub = {
      fetchCustomerCheckoutProfile: vi.fn(async () => ({
        userId: OWNER_USER_ID,
        loyaltyTier: 'MEMBER',
        trustScore: 80,
      })),
      fetchSkusSnapshot: vi.fn(
        async () =>
          new Map([
            [
              SKU_L_ID,
              {
                skuId: SKU_L_ID,
                skuCode: 'TV-BLAZER-BLK-L',
                productId: PROD_1_ID,
                productSlug: 'blazer-nam-tryvibe',
                productName: 'Blazer Nam TryVibe',
                variantId: VARIANT_1_ID,
                colorName: 'Đen Tuyền',
                colorHex: '#181818',
                sizeCode: 'L',
                basePriceVnd: 1_490_000,
                salePriceVnd: 1_490_000,
                effectivePriceVnd: 1_490_000,
                weightGrams: 500,
                inStock: true,
                isReturnable: true,
                imageUrl: null,
              },
            ],
          ]),
      ),
    } as unknown as UpstreamServicesClient;

    const shippingRegistry = new ShippingProviderRegistry(testConfig);

    @Module({
      controllers: [InternalOrderController, OrdersController, RmaController],
      providers: [
        { provide: ORDER_CONFIG_TOKEN, useValue: testConfig },
        { provide: APP_FILTER, useClass: ApiExceptionFilter },
        {
          provide: OrderRmaService,
          useFactory: () =>
            new OrderRmaService(
              testConfig,
              dbStub,
              mqStub,
              upstreamStub,
              shippingRegistry,
            ),
        },
      ],
    })
    class OrderRefSpecModule {}

    app = await NestFactory.create<NestExpressApplication>(OrderRefSpecModule, {
      logger: false,
    });
    await app.listen(0, '127.0.0.1');
    const addr = (app.getHttpServer() as http.Server).address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
    if (pgClient) {
      await pgClient.close();
    }
  });

  it('rejects missing or invalid x-internal-secret with 403 on both internal resolve-reference endpoints', async () => {
    const r1 = await fetch(`${baseUrl}/internal/orders/resolve-reference?query=ORD2026001234`);
    expect(r1.status).toBe(403);

    const r2 = await fetch(`${baseUrl}/v1/orders/internal/resolve-reference?query=ORD2026001234`, {
      headers: { 'x-internal-secret': 'wrong-secret' },
    });
    expect(r2.status).toBe(403);
  });

  it('resolves hyphenated ORD-.../TX-..., compact dashless ORD2026.../TX2026..., and free-form bank transfer memos across both endpoints', async () => {
    // 1. Compact dashless ORD2026001234 on /internal/orders/resolve-reference
    const compactRes = await fetch(
      `${baseUrl}/internal/orders/resolve-reference?query=ORD2026001234`,
      {
        headers: { 'x-internal-secret': TEST_INTERNAL_SECRET },
      },
    );
    expect(compactRes.status).toBe(200);
    const compactBody = (await compactRes.json()) as {
      success: boolean;
      data: OrderTransferReferenceResolveResponse;
    };
    expect(compactBody.success).toBe(true);
    expect(compactBody.data.matched).toBe(true);
    expect(compactBody.data.matchedBy).toBe(OrderTransferReferenceMatchedBy.COMPACT_ORDER_CODE);
    expect(compactBody.data.orderCode).toBe('ORD-2026-001234');
    expect(compactBody.data.orderStatus).toBe(OrderStatus.DELIVERED);
    expect(compactBody.data.paymentStatus).toBe('SUCCEEDED');
    expect(compactBody.data.grandTotalVnd).toBe(1490000);
    expect(compactBody.data.customerId).toBe(OWNER_USER_ID);
    expect(compactBody.data.deliveredAt).toBeTruthy();

    // 2. Multi-word transfer content on alias /v1/orders/internal/resolve-reference
    const memoQuery = encodeURIComponent('MBBANK IBFT NGUYEN MINH ANH CK ORD2026001234 THANH TOAN');
    const memoRes = await fetch(
      `${baseUrl}/v1/orders/internal/resolve-reference?query=${memoQuery}`,
      {
        headers: { 'x-internal-secret': TEST_INTERNAL_SECRET },
      },
    );
    expect(memoRes.status).toBe(200);
    const memoBody = (await memoRes.json()) as {
      success: boolean;
      data: OrderTransferReferenceResolveResponse;
    };
    expect(memoBody.data.matched).toBe(true);
    expect(memoBody.data.matchedBy).toBe(OrderTransferReferenceMatchedBy.TRANSFER_CONTENT);
    expect(memoBody.data.orderCode).toBe('ORD-2026-001234');

    // 3. Compact TX2026A1B2C3 -> TX-2026A1B2C3 (PENDING payment)
    const txRes = await fetch(
      `${baseUrl}/internal/orders/resolve-reference?query=TX2026A1B2C3`,
      {
        headers: { 'x-internal-secret': TEST_INTERNAL_SECRET },
      },
    );
    expect(txRes.status).toBe(200);
    const txBody = (await txRes.json()) as {
      data: OrderTransferReferenceResolveResponse;
    };
    expect(txBody.data.matched).toBe(true);
    expect(txBody.data.matchedBy).toBe(OrderTransferReferenceMatchedBy.COMPACT_ORDER_CODE);
    expect(txBody.data.orderCode).toBe('TX-2026A1B2C3');
    expect(txBody.data.orderStatus).toBe(OrderStatus.AWAITING_PAYMENT);
    expect(txBody.data.paymentStatus).toBe('PENDING');

    // 4. Customer scoping (?customerId=...) enforces Zero-IDOR and handles non-UUID strings safely
    const ownerRes = await fetch(
      `${baseUrl}/internal/orders/resolve-reference?query=ORD2026001234&customerId=${OWNER_USER_ID}`,
      {
        headers: { 'x-internal-secret': TEST_INTERNAL_SECRET },
      },
    );
    const ownerBody = (await ownerRes.json()) as {
      data: OrderTransferReferenceResolveResponse;
    };
    expect(ownerBody.data.matched).toBe(true);

    const otherUuidRes = await fetch(
      `${baseUrl}/internal/orders/resolve-reference?query=ORD2026001234&customerId=${OTHER_USER_ID}`,
      {
        headers: { 'x-internal-secret': TEST_INTERNAL_SECRET },
      },
    );
    const otherUuidBody = (await otherUuidRes.json()) as {
      data: OrderTransferReferenceResolveResponse;
    };
    expect(otherUuidBody.data.matched).toBe(false);

    const nonUuidRes = await fetch(
      `${baseUrl}/internal/orders/resolve-reference?query=ORD2026001234&customerId=non-uuid-guest-99`,
      {
        headers: { 'x-internal-secret': TEST_INTERNAL_SECRET },
      },
    );
    expect(nonUuidRes.status).toBe(200);
    const nonUuidBody = (await nonUuidRes.json()) as {
      data: OrderTransferReferenceResolveResponse;
    };
    expect(nonUuidBody.data.matched).toBe(false);
  });

  it('rejects SIZE_EXCHANGE outside return window (RMA_WINDOW_EXPIRED) and enforces atomic 409 Conflict against duplicate/concurrent SIZE_EXCHANGE on the same orderItemId', async () => {
    // 1. Expired return window (10 days > 7 days BRONZE) -> 400 RMA_WINDOW_EXPIRED
    const expiredRes = await fetch(`${baseUrl}/v1/orders/ORD-2026-009999/rma`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-internal-secret': TEST_INTERNAL_SECRET,
        'x-user-id': OWNER_USER_ID,
      },
      body: JSON.stringify({
        orderItemId: ITEM_EXPIRED_ID,
        qty: 1,
        type: RmaType.SIZE_EXCHANGE,
        exchangeMode: RmaExchangeMode.STANDARD_QC,
        reasonCode: RmaReasonCode.SAI_KICH_CO_CHAT,
        targetSkuId: SKU_L_ID,
        customerNote: 'Mặc hơi chật vai',
      }),
    });
    expect(expiredRes.status).toBe(400);
    const expiredBody = (await expiredRes.json()) as {
      error: { code: string };
    };
    expect(expiredBody.error.code).toBe(ErrorCode.RMA_WINDOW_EXPIRED);

    // 2. Concurrent SIZE_EXCHANGE on eligible ORD-2026-001234 (qty = 1):
    // Exactly ONE must succeed (201 Created) and the duplicate MUST receive 409 Conflict!
    const buildReq = () =>
      fetch(`${baseUrl}/v1/orders/ORD-2026-001234/rma`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-internal-secret': TEST_INTERNAL_SECRET,
          'x-user-id': OWNER_USER_ID,
        },
        body: JSON.stringify({
          orderItemId: ITEM_1_ID,
          qty: 1,
          type: RmaType.SIZE_EXCHANGE,
          exchangeMode: RmaExchangeMode.STANDARD_QC,
          reasonCode: RmaReasonCode.SAI_KICH_CO_CHAT,
          targetSkuId: SKU_L_ID,
          customerNote: 'Đổi từ size M sang size L',
        }),
      });

    const [resA, resB] = await Promise.all([buildReq(), buildReq()]);
    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    expect(statuses).toEqual([201, 409]);

    const createdRes = resA.status === 201 ? resA : resB;
    const conflictRes = resA.status === 409 ? resA : resB;

    const createdBody = (await createdRes.json()) as {
      success: boolean;
      data: RmaRequestDTO;
    };
    expect(createdBody.success).toBe(true);
    expect(createdBody.data.type).toBe(RmaType.SIZE_EXCHANGE);
    expect(createdBody.data.status).toBe(RmaStatus.RMA_REQUESTED);
    expect(createdBody.data.rmaCode).toMatch(/^RMA-/);

    const conflictBody = (await conflictRes.json()) as {
      success: boolean;
      error: { code: string; details?: { activeSizeExchangeRmaCode?: string } };
    };
    expect(conflictBody.success).toBe(false);
    expect(conflictBody.error.code).toBe(ErrorCode.CONFLICT);
    expect(conflictBody.error.details?.activeSizeExchangeRmaCode).toBe(createdBody.data.rmaCode);
  });
});
