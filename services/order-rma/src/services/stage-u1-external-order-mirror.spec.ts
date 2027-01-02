import 'reflect-metadata';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { Module } from '@nestjs/common';
import { APP_FILTER, NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  ExternalMarketplacePlatform,
  MirroredExternalOrderSummarySchema,
  OrderChannel,
  OrderStatus,
  PaymentMethod,
  ShippingMethod,
  type ApiResponse,
  type MirroredExternalOrderSummary,
  type OrderTransferReferenceResolveResponse,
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
import { OrderRmaService, type ExtendedOrderDTO } from './order-rma.service';

const TEST_INTERNAL_SECRET = 'test-stage-u1-order-mirror-secret-2026';
const LINKED_USER_ID = '55000000-0000-4000-8000-000000000777';
const FOREIGN_USER_ID = '55000000-0000-4000-8000-000000000888';
const BUYER_BLIND_HASH_SHP = 'a1b2c3d4e5f60718293a4b5c6d7e8f90112233445566778899aabbccddeeff00';
const BUYER_BLIND_HASH_TTS = 'f0e1d2c3b4a5968778695a4b3c2d1e0f00112233445566778899aabbccddeeff';

async function httpJson<T>(
  url: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    body?: unknown;
  } = {},
): Promise<{ status: number; body: T }> {
  const res = await fetch(url, {
    method: init.method ?? 'GET',
    headers: {
      'content-type': 'application/json',
      ...(init.headers ?? {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  const body = (await res.json()) as T;
  return { status: res.status, body };
}

describe('STAGE-U1 (CHK-03 & BN-05a) — External Marketplace Order Mirror & Cross-Channel Order Lookup', () => {
  let pgClient: AtelierDbClient;
  let app: NestExpressApplication;
  let baseUrl = '';
  let schemaSql = '';

  beforeAll(async () => {
    pgClient = await createIsolatedPgClient({
      databaseUrl: 'postgresql://localhost/order_db_stage_u1_mirror_spec',
      dbName: 'order_db_stage_u1_mirror_spec',
      forcePglite: true,
    });

    schemaSql = fs.readFileSync(
      path.resolve(__dirname, '../db/schema.sql'),
      'utf8',
    );
    // Execute twice to prove 100% idempotency of columns, CHECK constraints & partial indexes
    await pgClient.exec(schemaSql);
    await pgClient.exec(schemaSql);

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
        userId: LINKED_USER_ID,
        loyaltyTier: 'GOLD',
        trustScore: 90,
      })),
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
    class StageU1OrderMirrorTestModule {}

    app = await NestFactory.create<NestExpressApplication>(
      StageU1OrderMirrorTestModule,
      { logger: false },
    );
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

  it('verifies idempotent external mirror columns and partial unique/lookup indexes in order_db', async () => {
    const colRes = await pgClient.query<{ column_name: string }>(
      `SELECT column_name
       FROM information_schema.columns
       WHERE table_name = 'orders'
         AND column_name IN ('external_order_sn', 'external_buyer_hash', 'external_metadata_jsonb')
       ORDER BY column_name ASC`,
    );
    expect(colRes.rows.map((r) => r.column_name)).toEqual([
      'external_buyer_hash',
      'external_metadata_jsonb',
      'external_order_sn',
    ]);

    const idxRes = await pgClient.query<{ indexname: string }>(
      `SELECT indexname
       FROM pg_indexes
       WHERE tablename = 'orders'
         AND indexname IN ('idx_orders_channel_external_sn', 'idx_orders_external_order_sn_lookup')
       ORDER BY indexname ASC`,
    );
    expect(idxRes.rows.map((r) => r.indexname)).toEqual([
      'idx_orders_channel_external_sn',
      'idx_orders_external_order_sn_lookup',
    ]);
  });

  it('mirrors orders across SHOPEE_SHOP, TIKTOK_SHOP, ZALO_OA, and FACEBOOK_MESSENGER and idempotently updates status without duplicating items', async () => {
    const internalHeaders = { 'x-internal-secret': TEST_INTERNAL_SECRET };
    const nowMs = Date.now();
    const paidIso = new Date(nowMs - 3 * 86_400_000).toISOString();
    const deliveredIso = new Date(nowMs - 2 * 86_400_000).toISOString();

    // 1. Initial SHOPEE_SHOP mirror (SHIPPED, no productId/variantId/skuId -> deterministic SHA-256 UUIDs)
    const shpCreate = await httpJson<ApiResponse<MirroredExternalOrderSummary>>(
      `${baseUrl}/internal/orders/mirror-external`,
      {
        method: 'POST',
        headers: internalHeaders,
        body: {
          orderChannel: ExternalMarketplacePlatform.SHOPEE_SHOP,
          externalOrderSn: '  261222shp8899 ',
          externalBuyerHash: BUYER_BLIND_HASH_SHP,
          customerPhone: '0909123456',
          status: OrderStatus.SHIPPED,
          paymentMethod: PaymentMethod.COD,
          shippingMethod: ShippingMethod.GHN,
          subtotalVnd: 1_290_000,
          shippingFeeVnd: 30_000,
          voucherDiscountVnd: 90_000,
          grandTotalVnd: 1_230_000,
          shippingAddress: {
            recipientName: 'Nguyễn Minh Châu',
            phone: '0909123456',
            provinceName: 'TP. Hồ Chí Minh',
            districtName: 'Quận 1',
            wardName: 'Phường Bến Nghé',
            streetLine: '42 Đồng Khởi',
          },
          items: [
            {
              skuCode: 'TV-SLK-DRESS-CRM-M',
              productName: 'Đầm Lụa Satin Cổ Đổ Kem Ngọc Trai',
              colorName: 'Kem Ngọc Trai',
              sizeCode: 'M',
              imageUrl: 'https://cdn.tryvibe.vn/products/silk-dress-crm.webp',
              unitPriceVnd: 1_290_000,
              allocatedDiscountVnd: 90_000,
              netRefundableUnitVnd: 1_200_000,
              qty: 1,
            },
            {
              skuCode: 'TV-SCARF-SLK-GLD-OS',
              productName: 'Khăn Lụa Vàng Đồng TryVibe',
              colorName: 'Vàng Đồng',
              sizeCode: 'OS',
              unitPriceVnd: 350_000,
              qty: 1,
            },
          ],
          externalMetadata: { shopeeShopId: 99112233, carrierSync: 'Initial' },
        },
      },
    );

    expect(shpCreate.status).toBe(200);
    const shpSummary1 = MirroredExternalOrderSummarySchema.parse(shpCreate.body.data);
    expect(shpSummary1.wasCreated).toBe(true);
    expect(shpSummary1.orderChannel).toBe(ExternalMarketplacePlatform.SHOPEE_SHOP);
    expect(shpSummary1.externalOrderSn).toBe('261222SHP8899');
    expect(shpSummary1.orderCode).toBe('SHP-261222SHP8899');
    expect(shpSummary1.status).toBe(OrderStatus.SHIPPED);
    expect(shpSummary1.deliveredAt).toBeNull();
    expect(shpSummary1.itemCount).toBe(2);

    // Re-mirror same SHOPEE_SHOP order -> DELIVERED + paidAt + deliveredAt + linked userId (wasCreated: false, 0 duplicate items!)
    const shpUpdate = await httpJson<ApiResponse<MirroredExternalOrderSummary>>(
      `${baseUrl}/internal/orders/mirror-external`,
      {
        method: 'POST',
        headers: internalHeaders,
        body: {
          orderChannel: ExternalMarketplacePlatform.SHOPEE_SHOP,
          externalOrderSn: '261222SHP8899',
          userId: LINKED_USER_ID,
          externalBuyerHash: BUYER_BLIND_HASH_SHP,
          status: OrderStatus.DELIVERED,
          paymentMethod: PaymentMethod.COD,
          shippingMethod: ShippingMethod.GHN,
          subtotalVnd: 1_290_000,
          shippingFeeVnd: 30_000,
          voucherDiscountVnd: 90_000,
          grandTotalVnd: 1_230_000,
          paidAt: paidIso,
          deliveredAt: deliveredIso,
          items: [
            {
              skuCode: 'TV-SLK-DRESS-CRM-M',
              productName: 'Đầm Lụa Satin Cổ Đổ Kem Ngọc Trai',
              colorName: 'Kem Ngọc Trai',
              sizeCode: 'M',
              unitPriceVnd: 1_290_000,
              allocatedDiscountVnd: 90_000,
              netRefundableUnitVnd: 1_200_000,
              qty: 1,
            },
            {
              skuCode: 'TV-SCARF-SLK-GLD-OS',
              productName: 'Khăn Lụa Vàng Đồng TryVibe',
              colorName: 'Vàng Đồng',
              sizeCode: 'OS',
              unitPriceVnd: 350_000,
              qty: 1,
            },
          ],
          externalMetadata: { deliveryConfirmedByWebhook: true },
        },
      },
    );

    expect(shpUpdate.status).toBe(200);
    const shpSummary2 = MirroredExternalOrderSummarySchema.parse(shpUpdate.body.data);
    expect(shpSummary2.wasCreated).toBe(false);
    expect(shpSummary2.orderId).toBe(shpSummary1.orderId);
    expect(shpSummary2.orderCode).toBe('SHP-261222SHP8899');
    expect(shpSummary2.status).toBe(OrderStatus.DELIVERED);
    expect(shpSummary2.paidAt).toBe(paidIso);
    expect(shpSummary2.deliveredAt).toBe(deliveredIso);
    expect(shpSummary2.itemCount).toBe(2);

    const itemRowsRes = await pgClient.query<{ cnt: number }>(
      'SELECT COUNT(*)::int AS cnt FROM order_items WHERE order_id = $1::uuid',
      [shpSummary1.orderId],
    );
    expect(itemRowsRes.rows[0]?.cnt).toBe(2);

    // 2. TIKTOK_SHOP 18-digit snowflake externalOrderSn
    const ttsCreate = await httpJson<ApiResponse<MirroredExternalOrderSummary>>(
      `${baseUrl}/internal/orders/mirror-external`,
      {
        method: 'POST',
        headers: internalHeaders,
        body: {
          orderChannel: ExternalMarketplacePlatform.TIKTOK_SHOP,
          externalOrderSn: '577890123456789012',
          externalBuyerHash: BUYER_BLIND_HASH_TTS,
          status: OrderStatus.DELIVERED,
          paymentMethod: PaymentMethod.VIETQR,
          shippingMethod: ShippingMethod.GHTK,
          subtotalVnd: 1_590_000,
          shippingFeeVnd: 0,
          voucherDiscountVnd: 100_000,
          grandTotalVnd: 1_490_000,
          paidAt: paidIso,
          deliveredAt: deliveredIso,
          items: [
            {
              skuCode: 'TV-BLZ-BLK-L',
              productName: 'Áo Blazer Tuyết Nhung Đen Cổ Điển',
              colorName: 'Đen Tuyền',
              sizeCode: 'L',
              unitPriceVnd: 1_590_000,
              allocatedDiscountVnd: 100_000,
              netRefundableUnitVnd: 1_490_000,
              qty: 1,
            },
          ],
        },
      },
    );
    expect(ttsCreate.status).toBe(200);
    expect(ttsCreate.body.data).toMatchObject({
      wasCreated: true,
      orderChannel: ExternalMarketplacePlatform.TIKTOK_SHOP,
      externalOrderSn: '577890123456789012',
      orderCode: 'TTS-577890123456789012',
      status: OrderStatus.DELIVERED,
      itemCount: 1,
    });
    expect(ttsCreate.body.data?.orderCode.length).toBeLessThanOrEqual(32);

    // 3. ZALO_OA (prefixed externalOrderSn does not double prefix ZLO-ZLO-)
    const zloCreate = await httpJson<ApiResponse<MirroredExternalOrderSummary>>(
      `${baseUrl}/internal/orders/mirror-external`,
      {
        method: 'POST',
        headers: internalHeaders,
        body: {
          orderChannel: ExternalMarketplacePlatform.ZALO_OA,
          externalOrderSn: 'ZLO-20261222-081',
          status: OrderStatus.CONFIRMED,
          subtotalVnd: 790_000,
          grandTotalVnd: 790_000,
          items: [
            {
              skuCode: 'TV-SHIRT-IVR-S',
              productName: 'Áo Sơ Mi Lụa Trắng Ngà',
              colorName: 'Trắng Ngà',
              sizeCode: 'S',
              unitPriceVnd: 790_000,
              qty: 1,
            },
          ],
        },
      },
    );
    expect(zloCreate.status).toBe(200);
    expect(zloCreate.body.data?.wasCreated).toBe(true);
    expect(zloCreate.body.data?.orderChannel).toBe(ExternalMarketplacePlatform.ZALO_OA);
    expect(zloCreate.body.data?.orderCode.startsWith('ZLO-')).toBe(true);
    expect(zloCreate.body.data?.orderCode.startsWith('ZLO-ZLO-')).toBe(false);

    // 4. FACEBOOK_MESSENGER
    const fbmCreate = await httpJson<ApiResponse<MirroredExternalOrderSummary>>(
      `${baseUrl}/internal/orders/mirror-external`,
      {
        method: 'POST',
        headers: internalHeaders,
        body: {
          orderChannel: ExternalMarketplacePlatform.FACEBOOK_MESSENGER,
          externalOrderSn: 'FBM2612229901',
          userId: LINKED_USER_ID,
          status: OrderStatus.DELIVERED,
          subtotalVnd: 980_000,
          grandTotalVnd: 980_000,
          deliveredAt: deliveredIso,
          items: [
            {
              skuCode: 'TV-SKIRT-PLEAT-M',
              productName: 'Quần Tây Nam Xếp Ly Kem',
              colorName: 'Kem',
              sizeCode: 'M',
              unitPriceVnd: 980_000,
              qty: 1,
            },
          ],
        },
      },
    );
    expect(fbmCreate.status).toBe(200);
    expect(fbmCreate.body.data).toMatchObject({
      wasCreated: true,
      orderChannel: ExternalMarketplacePlatform.FACEBOOK_MESSENGER,
      externalOrderSn: 'FBM2612229901',
      status: OrderStatus.DELIVERED,
    });
  });

  it('resolves mirrored orders directly by externalOrderSn (261222SHP8899, 577890123456789012), canonical orderCode, externalBuyerHash, userId, admin search, and resolve-reference', async () => {
    const internalHeaders = { 'x-internal-secret': TEST_INTERNAL_SECRET };

    // 1. GET /internal/orders/by-external-sn for Shopee SN
    const bySnShp = await httpJson<
      ApiResponse<{
        matched: boolean;
        order: ExtendedOrderDTO | null;
        orders: ExtendedOrderDTO[];
      }>
    >(
      `${baseUrl}/internal/orders/by-external-sn?externalOrderSn=261222SHP8899`,
      { headers: internalHeaders },
    );
    expect(bySnShp.status).toBe(200);
    expect(bySnShp.body.data?.matched).toBe(true);
    expect(bySnShp.body.data?.order).toMatchObject({
      orderCode: 'SHP-261222SHP8899',
      orderChannel: OrderChannel.SHOPEE_SHOP,
      externalOrderSn: '261222SHP8899',
      status: OrderStatus.DELIVERED,
      grandTotalVnd: 1_230_000,
    });
    expect(bySnShp.body.data?.order?.items).toHaveLength(2);
    const silkDressItem = bySnShp.body.data?.order?.items.find(
      (i) => i.skuCode === 'TV-SLK-DRESS-CRM-M',
    );
    expect(silkDressItem?.imageUrl).toBe(
      'https://cdn.tryvibe.vn/products/silk-dress-crm.webp',
    );
    expect(silkDressItem?.netRefundableUnitVnd).toBe(1_200_000);

    // 2. GET /internal/orders/by-external-sn for TikTok 18-digit SN + orderChannel filter
    const bySnTts = await httpJson<
      ApiResponse<{
        matched: boolean;
        order: ExtendedOrderDTO | null;
        orders: ExtendedOrderDTO[];
      }>
    >(
      `${baseUrl}/internal/orders/by-external-sn?externalOrderSn=577890123456789012&orderChannel=TIKTOK_SHOP`,
      { headers: internalHeaders },
    );
    expect(bySnTts.status).toBe(200);
    expect(bySnTts.body.data?.matched).toBe(true);
    expect(bySnTts.body.data?.order).toMatchObject({
      orderCode: 'TTS-577890123456789012',
      orderChannel: OrderChannel.TIKTOK_SHOP,
      externalOrderSn: '577890123456789012',
      grandTotalVnd: 1_490_000,
    });

    // 3. Direct GET /v1/orders/:code works with BOTH externalOrderSn AND canonical orderCode!
    for (const lookupToken of [
      '261222SHP8899',
      'SHP-261222SHP8899',
      '577890123456789012',
      'TTS-577890123456789012',
    ]) {
      const directRes = await httpJson<ApiResponse<ExtendedOrderDTO>>(
        `${baseUrl}/v1/orders/${encodeURIComponent(lookupToken)}`,
        { headers: internalHeaders },
      );
      expect(directRes.status).toBe(200);
      expect(directRes.body.data?.externalOrderSn).toBeTruthy();
      expect(directRes.body.data?.orderChannel).toBeTruthy();
    }

    // 4. Lookup by externalBuyerHash and userId
    const byBuyerHash = await httpJson<
      ApiResponse<{ matched: boolean; orders: ExtendedOrderDTO[] }>
    >(
      `${baseUrl}/internal/orders/by-external-sn?externalBuyerHash=${BUYER_BLIND_HASH_SHP}`,
      { headers: internalHeaders },
    );
    expect(byBuyerHash.status).toBe(200);
    expect(byBuyerHash.body.data?.matched).toBe(true);
    expect(byBuyerHash.body.data?.orders[0]?.externalOrderSn).toBe('261222SHP8899');

    const myOrdersRes = await httpJson<ApiResponse<ExtendedOrderDTO[]>>(
      `${baseUrl}/v1/orders/me`,
      { headers: { ...internalHeaders, 'x-user-id': LINKED_USER_ID } },
    );
    expect(myOrdersRes.status).toBe(200);
    expect(myOrdersRes.body.data?.map((o) => o.externalOrderSn)).toEqual(
      expect.arrayContaining(['261222SHP8899', 'FBM2612229901']),
    );

    // 5. Admin order search ?q=<externalOrderSn> & resolve-reference
    const adminSearchRes = await httpJson<
      ApiResponse<{ items: ExtendedOrderDTO[]; total: number }>
    >(`${baseUrl}/v1/admin/orders?q=577890123456789012`, {
      headers: internalHeaders,
    });
    expect(adminSearchRes.status).toBe(200);
    expect(adminSearchRes.body.data?.total).toBe(1);
    expect(adminSearchRes.body.data?.items[0]?.orderCode).toBe('TTS-577890123456789012');

    const resolveRefRes = await httpJson<ApiResponse<OrderTransferReferenceResolveResponse>>(
      `${baseUrl}/internal/orders/resolve-reference?transferContent=${encodeURIComponent('Hoan tien don SHP-261222SHP8899')}`,
      { headers: internalHeaders },
    );
    expect(resolveRefRes.status).toBe(200);
    expect(resolveRefRes.body.data?.matched).toBe(true);
    expect(resolveRefRes.body.data?.orderCode).toBe('SHP-261222SHP8899');
  });

  it('enforces internal secret guard, rejects WEB_STOREFRONT on external mirror, and blocks foreign customer IDOR', async () => {
    const noSecretRes = await httpJson<Record<string, unknown>>(
      `${baseUrl}/internal/orders/mirror-external`,
      {
        method: 'POST',
        body: {
          orderChannel: 'SHOPEE_SHOP',
          externalOrderSn: '261222NOAUTH',
          subtotalVnd: 500_000,
          grandTotalVnd: 500_000,
          items: [
            {
              skuCode: 'TV-1',
              productName: 'Áo',
              colorName: 'Đen',
              sizeCode: 'M',
              unitPriceVnd: 500_000,
              qty: 1,
            },
          ],
        },
      },
    );
    expect([401, 403]).toContain(noSecretRes.status);

    const invalidChannelRes = await httpJson<Record<string, unknown>>(
      `${baseUrl}/internal/orders/mirror-external`,
      {
        method: 'POST',
        headers: { 'x-internal-secret': TEST_INTERNAL_SECRET },
        body: {
          orderChannel: 'WEB_STOREFRONT',
          externalOrderSn: '261222BADCH',
          subtotalVnd: 500_000,
          grandTotalVnd: 500_000,
          items: [
            {
              skuCode: 'TV-1',
              productName: 'Áo',
              colorName: 'Đen',
              sizeCode: 'M',
              unitPriceVnd: 500_000,
              qty: 1,
            },
          ],
        },
      },
    );
    expect(invalidChannelRes.status).toBe(400);

    // Foreign customer cannot read linked SHOPEE_SHOP order or guest TIKTOK_SHOP order via /v1/orders/:externalOrderSn
    const foreignCustomerRes = await httpJson<Record<string, unknown>>(
      `${baseUrl}/v1/orders/261222SHP8899`,
      {
        headers: {
          'x-internal-secret': TEST_INTERNAL_SECRET,
          'x-user-id': FOREIGN_USER_ID,
          'x-actor-roles': 'CUSTOMER',
        },
      },
    );
    expect(foreignCustomerRes.status).toBe(403);
  });
});
