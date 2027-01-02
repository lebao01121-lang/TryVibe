import 'reflect-metadata';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { Module } from '@nestjs/common';
import { APP_FILTER, NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  ExternalMarketplacePlatform,
  OrderChannel,
  OrderStatus,
  PaymentMethod,
  RmaExchangeMode,
  RmaReasonCode,
  RmaType,
  ShippingMethod,
  type ApiResponse,
  type MirroredExternalOrderSummary,
  type RmaRequestDTO,
} from '@atelier/contracts';
import { createIsolatedPgClient, type AtelierDbClient } from '@atelier/db-client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CatalogSkuSnapshot,
  UpstreamServicesClient,
} from '../clients/upstream-services.client';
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
import { computeOrderBuyerFingerprint } from '../services/external-order-lookup.engine';
import {
  OrderRmaService,
  type CheckoutOrderResult,
  type ExtendedOrderDTO,
} from '../services/order-rma.service';
import { ShippingProviderRegistry } from '../shipping/shipping-provider.registry';

const TEST_SECRET = 'test-wave2b-omnichannel-kol-secret-2026';
const CUSTOMER_ID = '55000000-0000-4000-8000-000000000101';
const STAFF_ID = '55000000-0000-4000-8000-000000000901';

const CAT_SHIRT_ID = '11000000-0000-4000-8000-000000000001';
const PROD_SHIRT_ID = '22000000-0000-4000-8000-000000000001';
const VAR_SHIRT_ID = '33000000-0000-4000-8000-000000000001';
const SKU_SHIRT_M_ID = '44000000-0000-4000-8000-000000000001';

const CAT_DRESS_ID = '11000000-0000-4000-8000-000000000002';
const PROD_DRESS_ID = '22000000-0000-4000-8000-000000000002';
const VAR_DRESS_ID = '33000000-0000-4000-8000-000000000002';
const SKU_DRESS_S_ID = '44000000-0000-4000-8000-000000000002';

type OrderDtoWithOmnichannel = ExtendedOrderDTO & {
  platformFeeVnd?: number;
  externalCreatorHandle?: string | null;
};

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

describe('Wave 2B — Omnichannel SKU Lookup, Idempotent Stock Sync & 3-Source Per-Item KOL Attribution', () => {
  let pgClient: AtelierDbClient;
  let catalogMockServer: http.Server;
  let catalogLookupRequests: Array<{ headers: http.IncomingHttpHeaders; body: Record<string, unknown> }> = [];
  let app: NestExpressApplication;
  let baseUrl = '';

  const skuSnapshots = new Map<string, CatalogSkuSnapshot>([
    [
      SKU_SHIRT_M_ID,
      {
        skuId: SKU_SHIRT_M_ID,
        skuCode: 'TV-LN-SHIRT-M',
        variantId: VAR_SHIRT_ID,
        productId: PROD_SHIRT_ID,
        productName: 'Áo Sơ Mi Linen Trắng Ngà TryVibe',
        productSlug: 'ao-so-mi-linen-trang-nga',
        colorName: 'Trắng Ngà',
        colorHex: '#FBF7EF',
        sizeCode: 'M',
        basePriceVnd: 890_000,
        salePriceVnd: 890_000,
        effectivePriceVnd: 890_000,
        weightGrams: 320,
        inStock: true,
        isReturnable: true,
        imageUrl: 'https://cdn.tryvibe.vn/catalog/linen-shirt-m.webp',
      },
    ],
    [
      SKU_DRESS_S_ID,
      {
        skuId: SKU_DRESS_S_ID,
        skuCode: 'TV-SLK-DRESS-S',
        variantId: VAR_DRESS_ID,
        productId: PROD_DRESS_ID,
        productName: 'Đầm Lụa Satin Vàng Champagne',
        productSlug: 'dam-lua-satin-vang-champagne',
        colorName: 'Vàng Champagne',
        colorHex: '#B08A4A',
        sizeCode: 'S',
        basePriceVnd: 1_590_000,
        salePriceVnd: 1_590_000,
        effectivePriceVnd: 1_590_000,
        weightGrams: 380,
        inStock: true,
        isReturnable: true,
        imageUrl: 'https://cdn.tryvibe.vn/catalog/silk-dress-s.webp',
      },
    ],
  ]);

  const upstreamMocks = {
    fetchCustomerCheckoutProfile: vi.fn(async (userId: string) => ({
      userId,
      email: 'minhchau@tryvibe.vn',
      fullName: 'Nguyễn Minh Châu',
      loyaltyTier: 'GOLD',
      vipDiscountPct: 0,
      codTrustScore: 95,
    })),
    fetchSkusSnapshot: vi.fn(async ({ skuIds, skuCodes }: { skuIds?: string[]; skuCodes?: string[] }) => {
      const map = new Map<string, CatalogSkuSnapshot>();
      for (const snap of skuSnapshots.values()) {
        if (
          skuIds?.includes(snap.skuId) ||
          skuCodes?.some((c) => c.toUpperCase() === snap.skuCode.toUpperCase())
        ) {
          map.set(snap.skuId, snap);
          map.set(snap.skuCode, snap);
        }
      }
      return map;
    }),
    resolvePackagingOption: vi.fn(async () => null),
    fetchActiveFlashSalesNonFatal: vi.fn(async () => []),
    evaluatePromotions: vi.fn(async (params: { voucherCode: string | null }) => ({
      reachable: true,
      valid: true,
      promotionId: params.voucherCode ? 'promo-1' : null,
      campaignId: null,
      voucherCode: params.voucherCode,
      linkedAffiliateId: null,
      affiliateCode: null,
      linkedAffiliateUserId: null,
      shippingPromotionId: null,
      shippingVoucherCode: null,
      promoType: null,
      comboDiscountVnd: 0,
      vipDiscountPct: 0,
      vipDiscountVnd: 0,
      voucherDiscountVnd: 0,
      discountVnd: 0,
      shippingFeeVnd: null,
      shippingDiscountVnd: 0,
      totalDiscountVnd: 0,
      marginGuardPassed: true,
      marginGuard: null,
      allocatedItems: [],
      reason: null,
    })),
    lockPromotion: vi.fn(async () => undefined),
    releasePromotionNonFatal: vi.fn(async () => undefined),
    resolveAffiliateByVoucherCodeNonFatal: vi.fn(async (code: string) =>
      code === 'LINHVIP10'
        ? {
            affiliateId: '66000000-0000-4000-8000-000000000001',
            affiliateCode: 'KOL_LINH',
            userId: null,
            campaignId: null,
          }
        : null,
    ),
    createPaymentIntent: vi.fn(async (params: { orderId: string; amountVnd: number; provider: PaymentMethod }) => ({
      transactionId: `tx-${params.orderId}`,
      orderId: params.orderId,
      provider: params.provider,
      amountVnd: params.amountVnd,
      status: 'PENDING' as const,
      qrCodeUrl: null,
      paymentUrl: null,
      expiresAt: new Date(Date.now() + 900_000).toISOString(),
    })),
    createRefund: vi.fn(async (params: { orderId: string; orderCode: string; amountVnd: number; rmaId?: string | null }) => ({
      refundId: `rf-${params.rmaId ?? params.orderId}`,
      orderId: params.orderId,
      orderCode: params.orderCode,
      rmaId: params.rmaId ?? null,
      amountVnd: params.amountVnd,
      status: 'COMPLETED' as const,
      provider: PaymentMethod.COD,
      idempotentReplay: false,
      refundedAt: new Date().toISOString(),
    })),
    reserveStock: vi.fn(async (req: { referenceId: string; items: Array<{ skuId: string; qty: number }> }) => ({
      reservationId: `res-${req.referenceId.slice(0, 12)}`,
      referenceId: req.referenceId,
      status: 'ACTIVE' as const,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      idempotentReplay: false,
      items: req.items.map((it) => ({
        skuId: it.skuId,
        qty: it.qty,
        warehouseId: '77000000-0000-4000-8000-000000000001',
        warehouseCode: 'HCM_SHOWROOM',
      })),
    })),
    commitReservation: vi.fn(async () => undefined),
    releaseReservationNonFatal: vi.fn(async () => true),
    outboundShip: vi.fn(
      async (req: {
        orderId: string;
        warehouseCode?: string;
        items: Array<{ skuId: string; qty: number; orderItemId?: string }>;
      }) => ({
        orderId: req.orderId,
        idempotentReplay: false,
        shippedAt: new Date().toISOString(),
        totalShippedQty: req.items.reduce((s, i) => s + i.qty, 0),
        totalCogsVnd: req.items.reduce((s, i) => s + i.qty * 360_000, 0),
        items: req.items.map((it) => ({
          skuId: it.skuId,
          orderItemId: it.orderItemId ?? null,
          warehouseId: '77000000-0000-4000-8000-000000000001',
          warehouseCode: req.warehouseCode ?? 'HCM_SHOWROOM',
          shippedQty: it.qty,
          unitCostSnapshotVnd: 360_000,
          cogsTotalVnd: 360_000 * it.qty,
          wacAfterVnd: 360_000,
          consumedLots: [{ lotId: 'lot-1', batchCode: 'LOT-2026-12', qty: it.qty, unitCostVnd: 360_000 }],
        })),
      }),
    ),
    rmaRestock: vi.fn(async () => ({ idempotentReplay: false })),
    fetchWarehouses: vi.fn(async () => [
      {
        id: '77000000-0000-4000-8000-000000000001',
        code: 'HCM_SHOWROOM',
        name: 'Showroom Đồng Khởi TP.HCM',
        city: 'TP. Hồ Chí Minh',
        address: '68 Đồng Khởi, Quận 1',
        provinceCode: '79',
        isActive: true,
      },
    ]),
    resolveWarehouseOrigin: vi.fn(async (code?: string | null) => ({
      warehouseCode: code || 'HCM_SHOWROOM',
      warehouseName: 'Showroom Đồng Khởi TP.HCM',
      address: '68 Đồng Khởi, Quận 1',
      provinceCode: '79',
      provinceName: 'TP. Hồ Chí Minh',
      districtCode: '760',
      districtName: 'Quận 1',
      wardCode: '26740',
      wardName: 'Phường Bến Nghé',
      phone: '02838882026',
    })),
    recordAffiliateOrderNonFatal: vi.fn(async () => undefined),
    notifyAffiliateOrderDeliveredNonFatal: vi.fn(async () => undefined),
    cancelAffiliateOrderNonFatal: vi.fn(async () => undefined),
    clawbackAffiliateRmaNonFatal: vi.fn(async () => undefined),
    clawbackLoyaltyRmaNonFatal: vi.fn(async () => undefined),
    earnLoyaltyOrderNonFatal: vi.fn(async () => undefined),
    earnLoyaltyReferralNonFatal: vi.fn(async () => undefined),
    clearCartNonFatal: vi.fn(async () => undefined),
    emitRealtimeOrderEventNonFatal: vi.fn(async () => undefined),
    notifyOrderConfirmedNonFatal: vi.fn(async () => undefined),
    notifyOrderDeliveredNonFatal: vi.fn(async () => undefined),
    grantTryOnBonusNonFatal: vi.fn(async () => undefined),
  };

  beforeAll(async () => {
    // 1. Start mock catalog-lookbook HTTP server for POST /internal/channel-listings/lookup
    catalogMockServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        if (req.headers['x-internal-secret'] !== TEST_SECRET) {
          res.writeHead(403, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: { code: 'FORBIDDEN' } }));
          return;
        }
        const parsedBody = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<
          string,
          unknown
        >;
        catalogLookupRequests.push({ headers: req.headers, body: parsedBody });

        if (
          parsedBody.tiktokShopProductId === '1729384001' &&
          parsedBody.tiktokShopSkuId === '8827364001'
        ) {
          const snap = skuSnapshots.get(SKU_SHIRT_M_ID)!;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              success: true,
              data: {
                matched: true,
                matchedBy: 'TIKTOK_SKU_ID',
                productId: snap.productId,
                productName: snap.productName,
                categoryId: CAT_SHIRT_ID,
                variantId: snap.variantId,
                colorName: snap.colorName,
                skuId: snap.skuId,
                skuCode: snap.skuCode,
                sizeCode: snap.sizeCode,
                salePriceVnd: snap.salePriceVnd,
                unitCostVnd: 310_000,
                imageUrl: snap.imageUrl,
              },
            }),
          );
          return;
        }

        if (
          parsedBody.shopeeItemId === '2918273' &&
          parsedBody.shopeeModelId === '99182'
        ) {
          const snap = skuSnapshots.get(SKU_DRESS_S_ID)!;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              success: true,
              data: {
                matched: true,
                matchedBy: 'SHOPEE_MODEL_ID',
                productId: snap.productId,
                productName: snap.productName,
                categoryId: CAT_DRESS_ID,
                variantId: snap.variantId,
                colorName: snap.colorName,
                skuId: snap.skuId,
                skuCode: snap.skuCode,
                sizeCode: snap.sizeCode,
                salePriceVnd: snap.salePriceVnd,
                unitCostVnd: 540_000,
                imageUrl: snap.imageUrl,
              },
            }),
          );
          return;
        }

        const rawSku = typeof parsedBody.skuCode === 'string' ? parsedBody.skuCode.trim().toUpperCase() : '';
        const byCode = Array.from(skuSnapshots.values()).find(
          (s) => s.skuCode.toUpperCase() === rawSku,
        );
        if (byCode) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              success: true,
              data: {
                matched: true,
                matchedBy: 'SKU_CODE',
                productId: byCode.productId,
                productName: byCode.productName,
                categoryId: CAT_SHIRT_ID,
                variantId: byCode.variantId,
                colorName: byCode.colorName,
                skuId: byCode.skuId,
                skuCode: byCode.skuCode,
                sizeCode: byCode.sizeCode,
                salePriceVnd: byCode.salePriceVnd,
                unitCostVnd: 310_000,
                imageUrl: byCode.imageUrl,
              },
            }),
          );
          return;
        }

        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ success: true, data: { matched: false, items: [] } }));
      });
    });

    await new Promise<void>((resolve) => {
      catalogMockServer.listen(0, '127.0.0.1', () => resolve());
    });
    const catalogPort = (catalogMockServer.address() as AddressInfo).port;

    // 2. Boot isolated PGlite order_db
    pgClient = await createIsolatedPgClient({
      databaseUrl: 'postgresql://localhost/order_db_wave2b_omnichannel_kol_spec',
      dbName: 'order_db_wave2b_omnichannel_kol_spec',
      forcePglite: true,
    });
    const schemaSql = fs.readFileSync(
      path.resolve(__dirname, '../db/schema.sql'),
      'utf8',
    );
    await pgClient.exec(schemaSql);
    await pgClient.exec(schemaSql);

    const baseConfig = loadOrderRmaConfig();
    const testConfig: OrderRmaConfig = {
      ...baseConfig,
      nodeEnv: 'test',
      internalServiceSecret: TEST_SECRET,
      sweeperIntervalMs: 3_600_000,
      upstreams: {
        ...baseConfig.upstreams,
        catalogLookbookServiceUrl: `http://127.0.0.1:${catalogPort}`,
      },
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
              upstreamMocks as unknown as UpstreamServicesClient,
              shippingRegistry,
            ),
        },
      ],
    })
    class Wave2BOmnichannelKolTestModule {}

    app = await NestFactory.create<NestExpressApplication>(
      Wave2BOmnichannelKolTestModule,
      { logger: false },
    );
    await app.listen(0, '127.0.0.1');
    const addr = (app.getHttpServer() as http.Server).address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  }, 120_000);

  afterAll(async () => {
    if (app) {
      await app.close();
    }
    if (catalogMockServer) {
      await new Promise<void>((resolve) => catalogMockServer.close(() => resolve()));
    }
    if (pgClient) {
      await pgClient.close();
    }
  });

  beforeEach(() => {
    catalogLookupRequests = [];
    vi.clearAllMocks();
  });

  it('computes deterministic 64-char SHA-256 buyerFingerprint without leaking raw PII', () => {
    const rawPhone1 = '+84 909 123 456';
    const rawPhone2 = '0909-123-456';
    const fp1 = computeOrderBuyerFingerprint({ customerPhone: rawPhone1 });
    const fp2 = computeOrderBuyerFingerprint({ shippingPhone: rawPhone2 });

    expect(fp1).toMatch(/^[0-9a-f]{64}$/);
    expect(fp1).toBe(fp2);
    expect(fp1).not.toContain('909123456');

    const fpFromBuyerHash = computeOrderBuyerFingerprint({
      customerPhone: '0900000000',
      externalBuyerHash: 'TikTok_OpenId_Buyer_8899',
    });
    expect(fpFromBuyerHash).toMatch(/^[0-9a-f]{64}$/);
    expect(fpFromBuyerHash).not.toContain('8899');
  });

  it('resolves marketplace items via catalog-lookbook /internal/channel-listings/lookup, deducts real stock idempotently across webhook replays, and restores stock once on CANCELLED', async () => {
    const headers = { 'x-internal-secret': TEST_SECRET };
    const deliveredIso = new Date().toISOString();

    // 1. TikTok Shop order arrives in PROCESSING -> resolves real SKU via catalog-lookbook & deducts stock once
    const ttsProcessing = await httpJson<ApiResponse<MirroredExternalOrderSummary>>(
      `${baseUrl}/internal/orders/mirror-external`,
      {
        method: 'POST',
        headers,
        body: {
          orderChannel: ExternalMarketplacePlatform.TIKTOK_SHOP,
          externalOrderSn: 'TT-SYNC-20261228-01',
          customerPhone: '0912345678',
          status: 'PROCESSING',
          paymentMethod: PaymentMethod.VIETQR,
          shippingMethod: ShippingMethod.GHN,
          subtotalVnd: 1_780_000,
          platformFeeVnd: 124_600,
          grandTotalVnd: 1_780_000,
          externalCreatorHandle: '@linh.stylist',
          items: [
            {
              skuCode: 'SELLER-TIKTOK-CUSTOM-CODE',
              tiktokShopProductId: '1729384001',
              tiktokShopSkuId: '8827364001',
              productName: 'Áo Sơ Mi Linen TikTok Live',
              colorName: 'Trắng Ngà',
              sizeCode: 'M',
              unitPriceVnd: 890_000,
              qty: 2,
            },
          ],
        },
      },
    );

    expect(ttsProcessing.status).toBe(200);
    expect(ttsProcessing.body.data).toMatchObject({
      wasCreated: true,
      orderChannel: 'TIKTOK_SHOP',
      externalOrderSn: 'TT-SYNC-20261228-01',
      platformFeeVnd: 124_600,
      externalCreatorHandle: '@linh.stylist',
      itemCount: 2,
    });
    const ttsOrderId = ttsProcessing.body.data!.orderId;

    // Catalog lookup was called with x-internal-secret and resolved real SKU_SHIRT_M_ID
    expect(catalogLookupRequests).toHaveLength(1);
    expect(catalogLookupRequests[0]!.body).toMatchObject({
      tiktokShopProductId: '1729384001',
      tiktokShopSkuId: '8827364001',
    });

    const dbItemsRes = await pgClient.query<{
      sku_id: string;
      product_id: string;
      image_url: string | null;
      assigned_warehouse_code: string | null;
      unit_cost_snapshot_vnd: string | number | null;
    }>('SELECT sku_id, product_id, image_url, assigned_warehouse_code, unit_cost_snapshot_vnd FROM order_items WHERE order_id = $1::uuid', [
      ttsOrderId,
    ]);
    expect(dbItemsRes.rows[0]).toMatchObject({
      sku_id: SKU_SHIRT_M_ID,
      product_id: PROD_SHIRT_ID,
      image_url: 'https://cdn.tryvibe.vn/catalog/linen-shirt-m.webp',
      assigned_warehouse_code: 'HCM_SHOWROOM',
    });
    expect(Number(dbItemsRes.rows[0]!.unit_cost_snapshot_vnd)).toBe(310_000);

    // Stock reserved & committed exactly once; external_metadata_jsonb records stockDeducted: true
    expect(upstreamMocks.reserveStock).toHaveBeenCalledTimes(1);
    expect(upstreamMocks.commitReservation).toHaveBeenCalledTimes(1);
    expect(upstreamMocks.reserveStock).toHaveBeenCalledWith(
      expect.objectContaining({
        referenceId: ttsOrderId,
        items: [{ skuId: SKU_SHIRT_M_ID, qty: 2 }],
      }),
      expect.anything(),
    );

    const metaAfterDeduct = await pgClient.query<{
      external_metadata_jsonb: Record<string, unknown>;
      platform_fee_vnd: string | number;
      external_creator_handle: string | null;
    }>(
      'SELECT external_metadata_jsonb, platform_fee_vnd, external_creator_handle FROM orders WHERE id = $1::uuid',
      [ttsOrderId],
    );
    expect(Number(metaAfterDeduct.rows[0]!.platform_fee_vnd)).toBe(124_600);
    expect(metaAfterDeduct.rows[0]!.external_creator_handle).toBe('@linh.stylist');
    expect(metaAfterDeduct.rows[0]!.external_metadata_jsonb).toMatchObject({
      stockDeducted: true,
      stockWarehouseCode: 'HCM_SHOWROOM',
    });

    // Marketplace KOL attribution recorded with SHA-256 buyerFingerprint & zero raw PII!
    expect(upstreamMocks.recordAffiliateOrderNonFatal).toHaveBeenCalledTimes(1);
    const kolCallPayload = (
      upstreamMocks.recordAffiliateOrderNonFatal.mock.calls[0] as unknown[]
    )[0] as Record<string, unknown>;
    expect(kolCallPayload).toMatchObject({
      orderId: ttsOrderId,
      orderChannel: 'TIKTOK_SHOP',
      externalCreatorHandle: '@linh.stylist',
      attributionSource: 'MARKETPLACE_CREATOR',
      netOrderBasisVnd: 1_780_000,
      items: [
        expect.objectContaining({
          productId: PROD_SHIRT_ID,
          skuId: SKU_SHIRT_M_ID,
          skuCode: 'TV-LN-SHIRT-M',
          qty: 2,
          unitPriceVnd: 890_000,
        }),
      ],
    });
    expect(String(kolCallPayload.buyerFingerprint)).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(kolCallPayload)).not.toContain('0912345678');

    // 2. Replay webhook as DELIVERED -> does NOT double-reserve/commit stock, executes outboundShip once & notifies order-delivered!
    vi.clearAllMocks();
    const ttsDelivered = await httpJson<ApiResponse<MirroredExternalOrderSummary>>(
      `${baseUrl}/internal/orders/mirror-external`,
      {
        method: 'POST',
        headers,
        body: {
          orderChannel: ExternalMarketplacePlatform.TIKTOK_SHOP,
          externalOrderSn: 'TT-SYNC-20261228-01',
          customerPhone: '0912345678',
          status: OrderStatus.DELIVERED,
          deliveredAt: deliveredIso,
          subtotalVnd: 1_780_000,
          platformFeeVnd: 124_600,
          grandTotalVnd: 1_780_000,
          externalCreatorHandle: '@linh.stylist',
          items: [
            {
              skuCode: 'SELLER-TIKTOK-CUSTOM-CODE',
              tiktokShopProductId: '1729384001',
              tiktokShopSkuId: '8827364001',
              productName: 'Áo Sơ Mi Linen TikTok Live',
              colorName: 'Trắng Ngà',
              sizeCode: 'M',
              unitPriceVnd: 890_000,
              qty: 2,
            },
          ],
        },
      },
    );
    expect(ttsDelivered.status).toBe(200);
    expect(ttsDelivered.body.data?.wasCreated).toBe(false);
    expect(upstreamMocks.reserveStock).toHaveBeenCalledTimes(0);
    expect(upstreamMocks.commitReservation).toHaveBeenCalledTimes(0);
    expect(upstreamMocks.outboundShip).toHaveBeenCalledTimes(1);
    expect(upstreamMocks.notifyAffiliateOrderDeliveredNonFatal).toHaveBeenCalledWith(
      {
        orderId: ttsOrderId,
        orderCode: ttsDelivered.body.data!.orderCode,
        deliveredAt: deliveredIso,
      },
      expect.anything(),
    );

    // 3. Shopee order mirrored as SHIPPED then transitions to CANCELLED -> restores stock via rmaRestock once & cancels KOL commission
    vi.clearAllMocks();
    const shpShipped = await httpJson<ApiResponse<MirroredExternalOrderSummary>>(
      `${baseUrl}/internal/orders/mirror-external`,
      {
        method: 'POST',
        headers,
        body: {
          orderChannel: ExternalMarketplacePlatform.SHOPEE_SHOP,
          externalOrderSn: 'SHP-20261228-901',
          externalBuyerHash: 'shopee_buyer_blind_hash_901_abcdef',
          status: OrderStatus.SHIPPED,
          subtotalVnd: 1_590_000,
          platformFeeVnd: 95_400,
          grandTotalVnd: 1_590_000,
          affiliateCode: 'KOL_CHAU',
          items: [
            {
              skuCode: 'SHOPEE-DRESS-SELLER-SKU',
              shopeeItemId: '2918273',
              shopeeModelId: '99182',
              productName: 'Đầm Lụa Satin Shopee Mall',
              colorName: 'Vàng Champagne',
              sizeCode: 'S',
              unitPriceVnd: 1_590_000,
              qty: 1,
            },
          ],
        },
      },
    );
    expect(shpShipped.status).toBe(200);
    const shpOrderId = shpShipped.body.data!.orderId;
    expect(upstreamMocks.reserveStock).toHaveBeenCalledTimes(1);
    expect(upstreamMocks.outboundShip).toHaveBeenCalledTimes(1);

    // Transition Shopee order to CANCELLED -> restocks once & sets stockRestored: true
    vi.clearAllMocks();
    const shpCancelled = await httpJson<ApiResponse<MirroredExternalOrderSummary>>(
      `${baseUrl}/internal/orders/mirror-external`,
      {
        method: 'POST',
        headers,
        body: {
          orderChannel: ExternalMarketplacePlatform.SHOPEE_SHOP,
          externalOrderSn: 'SHP-20261228-901',
          status: OrderStatus.CANCELLED,
          subtotalVnd: 1_590_000,
          platformFeeVnd: 95_400,
          grandTotalVnd: 1_590_000,
          items: [
            {
              skuCode: 'SHOPEE-DRESS-SELLER-SKU',
              shopeeItemId: '2918273',
              shopeeModelId: '99182',
              productName: 'Đầm Lụa Satin Shopee Mall',
              colorName: 'Vàng Champagne',
              sizeCode: 'S',
              unitPriceVnd: 1_590_000,
              qty: 1,
            },
          ],
        },
      },
    );
    expect(shpCancelled.status).toBe(200);
    expect(upstreamMocks.rmaRestock).toHaveBeenCalledTimes(1);
    expect(upstreamMocks.rmaRestock).toHaveBeenCalledWith(
      expect.objectContaining({
        orderId: shpOrderId,
        skuId: SKU_DRESS_S_ID,
        qty: 1,
        restockable: true,
        warehouseCode: 'HCM_SHOWROOM',
      }),
      expect.anything(),
    );
    expect(upstreamMocks.cancelAffiliateOrderNonFatal).toHaveBeenCalledTimes(1);

    const metaAfterRestore = await pgClient.query<{
      external_metadata_jsonb: Record<string, unknown>;
    }>('SELECT external_metadata_jsonb FROM orders WHERE id = $1::uuid', [shpOrderId]);
    expect(metaAfterRestore.rows[0]!.external_metadata_jsonb).toMatchObject({
      stockDeducted: true,
      stockRestored: true,
    });

    // Duplicate CANCELLED webhook replay -> 0 duplicate restock calls!
    vi.clearAllMocks();
    await httpJson<ApiResponse<MirroredExternalOrderSummary>>(
      `${baseUrl}/internal/orders/mirror-external`,
      {
        method: 'POST',
        headers,
        body: {
          orderChannel: ExternalMarketplacePlatform.SHOPEE_SHOP,
          externalOrderSn: 'SHP-20261228-901',
          status: OrderStatus.CANCELLED,
          subtotalVnd: 1_590_000,
          grandTotalVnd: 1_590_000,
          items: [
            {
              skuCode: 'SHOPEE-DRESS-SELLER-SKU',
              shopeeItemId: '2918273',
              shopeeModelId: '99182',
              productName: 'Đầm Lụa Satin Shopee Mall',
              colorName: 'Vàng Champagne',
              sizeCode: 'S',
              unitPriceVnd: 1_590_000,
              qty: 1,
            },
          ],
        },
      },
    );
    expect(upstreamMocks.rmaRestock).not.toHaveBeenCalled();
  });

  it('forwards 3-source per-item KOL attribution (Storefront, Admin POS / CSKH Messenger & Zalo), per-item RMA clawback, and filters GET /v1/admin/orders across all 6 channels', async () => {
    const adminHeaders = {
      'x-internal-secret': TEST_SECRET,
      'x-user-id': STAFF_ID,
      'x-actor-roles': 'SUPER_ADMIN,ORDER_STAFF',
    };
    const customerHeaders = {
      'x-internal-secret': TEST_SECRET,
      'x-user-id': CUSTOMER_ID,
      'x-actor-roles': 'CUSTOMER',
      'x-portal-scope': 'STOREFRONT',
    };

    // Source (b): Storefront Checkout order with KOL affiliateCode -> forwards orderChannel, SHA-256 buyerFingerprint & items
    const sfRes = await httpJson<ApiResponse<CheckoutOrderResult>>(
      `${baseUrl}/v1/orders`,
      {
        method: 'POST',
        headers: { ...customerHeaders, 'idempotency-key': `sf-kol-${crypto.randomUUID()}` },
        body: {
          shippingAddress: {
            recipientName: 'Nguyễn Minh Châu',
            phone: '0909888777',
            provinceName: 'TP. Hồ Chí Minh',
            districtName: 'Quận 1',
            wardName: 'Phường Bến Nghé',
            streetLine: '88 Đồng Khởi',
          },
          shippingMethod: ShippingMethod.GHN,
          paymentMethod: PaymentMethod.COD,
          affiliateCode: 'KOL_WEB',
          items: [{ skuId: SKU_SHIRT_M_ID, qty: 2 }],
        },
      },
    );
    expect(sfRes.status).toBe(201);
    const sfOrder = sfRes.body.data!;

    expect(upstreamMocks.recordAffiliateOrderNonFatal).toHaveBeenCalledTimes(1);
    const sfKolPayload = (
      upstreamMocks.recordAffiliateOrderNonFatal.mock.calls[0] as unknown[]
    )[0] as Record<string, unknown>;
    expect(sfKolPayload).toMatchObject({
      orderId: sfOrder.id,
      orderCode: sfOrder.orderCode,
      orderChannel: OrderChannel.STOREFRONT,
      affiliateCode: 'KOL_WEB',
      externalCreatorHandle: null,
      buyerFingerprint: computeOrderBuyerFingerprint({ customerPhone: '0909888777' }),
    });
    expect(Array.isArray(sfKolPayload.items)).toBe(true);
    expect((sfKolPayload.items as unknown[]).length).toBe(1);
    expect(JSON.stringify(sfKolPayload)).not.toContain('0909888777');
    expect(JSON.stringify(sfKolPayload)).not.toContain('88 Đồng Khởi');

    // Deliver Storefront order & execute partial RMA refund (1 of 2 shirts) -> clawback-rma includes per-item returnedQty!
    await httpJson(`${baseUrl}/v1/admin/orders/${sfOrder.orderCode}/deliver`, {
      method: 'POST',
      headers: adminHeaders,
      body: {},
    });

    const shirtOrderItem = sfOrder.items.find((i) => i.skuId === SKU_SHIRT_M_ID)!;
    const createRmaRes = await httpJson<ApiResponse<RmaRequestDTO>>(
      `${baseUrl}/v1/orders/${sfOrder.orderCode}/rma`,
      {
        method: 'POST',
        headers: customerHeaders,
        body: {
          orderItemId: shirtOrderItem.id,
          qty: 1,
          type: RmaType.RETURN_REFUND,
          exchangeMode: RmaExchangeMode.STANDARD_QC,
          reasonCode: RmaReasonCode.SAI_KICH_CO_RONG,
          customerNote: 'Áo hơi rộng vai',
        },
      },
    );
    expect(createRmaRes.status).toBe(201);
    const rmaId = createRmaRes.body.data!.id;

    await httpJson(`${baseUrl}/v1/admin/rma/${rmaId}/approve`, {
      method: 'POST',
      headers: adminHeaders,
      body: {},
    });
    const qcRes = await httpJson(`${baseUrl}/v1/admin/rma/${rmaId}/qc-complete`, {
      method: 'POST',
      headers: adminHeaders,
      body: {
        tagsIntact: true,
        unwashed: true,
        noStainsOrOdor: true,
        passed: true,
        warehouseCode: 'HCM_SHOWROOM',
      },
    });
    expect(qcRes.status).toBe(200);

    expect(upstreamMocks.clawbackAffiliateRmaNonFatal).toHaveBeenCalledWith(
      expect.objectContaining({
        orderId: sfOrder.id,
        orderCode: sfOrder.orderCode,
        rmaId,
        isFullRefund: false,
        items: [
          {
            orderItemId: shirtOrderItem.id,
            productId: PROD_SHIRT_ID,
            skuId: SKU_SHIRT_M_ID,
            skuCode: 'TV-LN-SHIRT-M',
            returnedQty: 1,
          },
        ],
      }),
      expect.anything(),
    );

    // Source (c1): Admin SHOWROOM_POS order with immediateCounterHandover + KOL voucher
    vi.clearAllMocks();
    const posRes = await httpJson<ApiResponse<CheckoutOrderResult>>(
      `${baseUrl}/v1/admin/orders`,
      {
        method: 'POST',
        headers: { ...adminHeaders, 'idempotency-key': `pos-kol-${crypto.randomUUID()}` },
        body: {
          orderChannel: OrderChannel.SHOWROOM_POS,
          customerName: 'Trần Hoàng Nam',
          customerPhone: '0933111222',
          paymentMethod: PaymentMethod.CASH,
          shippingMethod: ShippingMethod.PICKUP,
          immediateCounterHandover: true,
          voucherCode: 'LINHVIP10',
          items: [{ skuId: SKU_SHIRT_M_ID, qty: 1 }],
        },
      },
    );
    expect(posRes.status).toBe(201);
    expect(upstreamMocks.recordAffiliateOrderNonFatal).toHaveBeenCalledWith(
      expect.objectContaining({
        orderChannel: OrderChannel.SHOWROOM_POS,
        affiliateCode: 'KOL_LINH',
        attributionSource: 'VOUCHER',
        voucherCode: 'LINHVIP10',
        buyerFingerprint: computeOrderBuyerFingerprint({ customerPhone: '0933111222' }),
        items: [
          expect.objectContaining({
            skuId: SKU_SHIRT_M_ID,
            productId: PROD_SHIRT_ID,
            qty: 1,
          }),
        ],
      }),
      expect.anything(),
    );
    expect(upstreamMocks.notifyAffiliateOrderDeliveredNonFatal).toHaveBeenCalledTimes(1);

    // Source (c2): CSKH manual FACEBOOK_MESSENGER and ZALO_OA orders
    vi.clearAllMocks();
    const fbmManualRes = await httpJson<ApiResponse<CheckoutOrderResult>>(
      `${baseUrl}/v1/admin/orders`,
      {
        method: 'POST',
        headers: { ...adminHeaders, 'idempotency-key': `fbm-kol-${crypto.randomUUID()}` },
        body: {
          orderChannel: OrderChannel.FACEBOOK_MESSENGER,
          customerName: 'Lê Thu Hà',
          customerPhone: '0977555444',
          externalOrderSn: 'FBM-CSKH-7788',
          externalCreatorHandle: '@ha.fashion',
          shippingAddress: {
            recipientName: 'Lê Thu Hà',
            phone: '0977555444',
            provinceName: 'Thành phố Hà Nội',
            districtName: 'Quận Hoàn Kiếm',
            wardName: 'Phường Tràng Tiền',
            streetLine: '12 Tràng Tiền',
          },
          paymentMethod: PaymentMethod.COD,
          shippingMethod: ShippingMethod.GHN,
          items: [{ skuId: SKU_DRESS_S_ID, qty: 1 }],
        },
      },
    );
    expect(fbmManualRes.status).toBe(201);
    expect(upstreamMocks.recordAffiliateOrderNonFatal).toHaveBeenCalledWith(
      expect.objectContaining({
        orderChannel: OrderChannel.FACEBOOK_MESSENGER,
        externalCreatorHandle: '@ha.fashion',
        attributionSource: 'MARKETPLACE_CREATOR',
        buyerFingerprint: computeOrderBuyerFingerprint({ customerPhone: '0977555444' }),
        items: [
          expect.objectContaining({
            skuId: SKU_DRESS_S_ID,
            productId: PROD_DRESS_ID,
            qty: 1,
          }),
        ],
      }),
      expect.anything(),
    );

    const zaloManualRes = await httpJson<ApiResponse<CheckoutOrderResult>>(
      `${baseUrl}/v1/admin/orders`,
      {
        method: 'POST',
        headers: { ...adminHeaders, 'idempotency-key': `zalo-kol-${crypto.randomUUID()}` },
        body: {
          orderChannel: OrderChannel.ZALO_OA,
          customerName: 'Phạm Quốc Bảo',
          customerPhone: '0988666333',
          shippingAddress: {
            recipientName: 'Phạm Quốc Bảo',
            phone: '0988666333',
            provinceName: 'TP. Hồ Chí Minh',
            districtName: 'Quận 3',
            wardName: 'Phường Võ Thị Sáu',
            streetLine: '45 Nam Kỳ Khởi Nghĩa',
          },
          paymentMethod: PaymentMethod.COD,
          shippingMethod: ShippingMethod.GHN,
          affiliateCode: 'KOL_ZALO',
          items: [{ skuId: SKU_SHIRT_M_ID, qty: 1 }],
        },
      },
    );
    expect(zaloManualRes.status).toBe(201);

    // Verify GET /v1/admin/orders filters accurately across all 6 channels and returns omnichannel + KOL fields
    for (const expectedChannel of [
      'TIKTOK_SHOP',
      'SHOPEE_SHOP',
      'FACEBOOK_MESSENGER',
      'ZALO_OA',
      'SHOWROOM_POS',
      'STOREFRONT',
    ] as const) {
      const listRes = await httpJson<
        ApiResponse<{ items: OrderDtoWithOmnichannel[]; total: number }>
      >(`${baseUrl}/v1/admin/orders?orderChannel=${expectedChannel}`, {
        headers: adminHeaders,
      });
      expect(listRes.status).toBe(200);
      expect(listRes.body.data!.total).toBeGreaterThanOrEqual(1);
      expect(
        listRes.body.data!.items.every((o) => o.orderChannel === expectedChannel),
      ).toBe(true);
    }

    const tiktokAdminRes = await httpJson<
      ApiResponse<{ items: OrderDtoWithOmnichannel[]; total: number }>
    >(`${baseUrl}/v1/admin/orders?orderChannel=TIKTOK_SHOP`, {
      headers: adminHeaders,
    });
    expect(tiktokAdminRes.body.data!.items[0]).toMatchObject({
      orderChannel: 'TIKTOK_SHOP',
      externalOrderSn: 'TT-SYNC-20261228-01',
      platformFeeVnd: 124_600,
      externalCreatorHandle: '@linh.stylist',
    });

    const shopeeAdminRes = await httpJson<
      ApiResponse<{ items: OrderDtoWithOmnichannel[]; total: number }>
    >(`${baseUrl}/v1/admin/orders?orderChannel=SHOPEE_SHOP`, {
      headers: adminHeaders,
    });
    expect(shopeeAdminRes.body.data!.items[0]).toMatchObject({
      orderChannel: 'SHOPEE_SHOP',
      externalOrderSn: 'SHP-20261228-901',
      platformFeeVnd: 95_400,
      affiliateCode: 'KOL_CHAU',
    });
  });

  it('a marketplace order cancelled before shipping never adds stock by hand when the stock service is unclear', async () => {
    vi.clearAllMocks();
    const headers = { 'x-internal-secret': TEST_SECRET };
    const mirrorShopee = (status: OrderStatus) =>
      httpJson<ApiResponse<MirroredExternalOrderSummary>>(
        `${baseUrl}/internal/orders/mirror-external`,
        {
          method: 'POST',
          headers,
          body: {
            orderChannel: ExternalMarketplacePlatform.SHOPEE_SHOP,
            externalOrderSn: 'SHP-20261228-902',
            status,
            subtotalVnd: 1_590_000,
            grandTotalVnd: 1_590_000,
            items: [
              {
                skuCode: 'SHOPEE-DRESS-SELLER-SKU',
                shopeeItemId: '2918273',
                shopeeModelId: '99182',
                productName: 'Đầm Lụa Satin Shopee Mall',
                colorName: 'Vàng Champagne',
                sizeCode: 'S',
                unitPriceVnd: 1_590_000,
                qty: 1,
              },
            ],
          },
        },
      );
    const packing = await mirrorShopee(OrderStatus.PACKING);
    const stockRestored = async () =>
      (
        await pgClient.query<{ restored: string | null }>(
          `SELECT external_metadata_jsonb->>'stockRestored' AS restored FROM orders WHERE id = $1::uuid`,
          [packing.body.data!.orderId],
        )
      ).rows[0]!.restored;
    upstreamMocks.releaseReservationNonFatal.mockResolvedValueOnce(false);
    await mirrorShopee(OrderStatus.CANCELLED);
    expect(await stockRestored()).toBeNull();

    // The platform's next message about the order asks again.
    await mirrorShopee(OrderStatus.CANCELLED);
    expect(await stockRestored()).toBe('true');
    expect(upstreamMocks.rmaRestock).not.toHaveBeenCalled();
  });
});
