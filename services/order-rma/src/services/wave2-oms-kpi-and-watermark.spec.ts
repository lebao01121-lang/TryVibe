import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  AdminOrdersRmaKpiCountsDtoSchema,
  EVENT_NAMES,
  OrderChannel,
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
  OutboxRelayRunner,
  type AtelierDbClient,
  type AtelierDbExecutor,
} from '@atelier/db-client';
import { BiPnlReportingService } from '../bi/bi-pnl-reporting.service';
import type { CatalogSkuSnapshot, UpstreamServicesClient } from '../clients/upstream-services.client';
import type { OrderRmaConfig } from '../config/env';
import { InternalOrderController } from '../controllers/internal.controller';
import { OrdersController } from '../controllers/orders.controller';
import { RmaController } from '../controllers/rma.controller';
import type { OrderDbService } from '../db/order-db.service';
import { OrderRabbitMqService } from '../infra/rabbitmq.service';
import { ShippingProviderRegistry } from '../shipping/shipping-provider.registry';
import { OrderRmaService, type OrderActorContext } from './order-rma.service';

const SAMPLE_SKU = '91000000-0000-4000-8000-000000000011';
const SAMPLE_PROD = '92000000-0000-4000-8000-000000000011';
const SAMPLE_VAR = '93000000-0000-4000-8000-000000000011';
const INTERNAL_SECRET = 'test-wave2-internal-secret';

function wrapOrderDb(client: AtelierDbClient): OrderDbService {
  return {
    isReady: () => true,
    query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) =>
      client.query<T>(sql, params),
    exec: (sql: string) => client.exec(sql),
    transaction: <T>(fn: (tx: AtelierDbExecutor) => Promise<T>) => client.transaction(fn),
  } as unknown as OrderDbService;
}

describe('Wave 2 — OMS Exact SQL KPI Counts (> 200 Zero-Truncation), O(1) RMA Lookup, Paginated Totals & BI Dirty-Flag Watermark', () => {
  let pgClient: AtelierDbClient;
  let tempRoot: string;
  let rabbitSvc: OrderRabbitMqService;
  let upstreamMocks: Record<string, ReturnType<typeof vi.fn>>;
  let orderService: OrderRmaService;
  let biPnlService: BiPnlReportingService;
  let ordersCtrl: OrdersController;
  let rmaCtrl: RmaController;
  let internalCtrl: InternalOrderController;
  let deepRmaId: string;
  let deepRmaCode: string;

  beforeAll(async () => {
    const projectTmp =
      process.env.TEMP || path.resolve(__dirname, '../../../../.project-data/tmp');
    fs.mkdirSync(projectTmp, { recursive: true });
    tempRoot = path.join(projectTmp, `pglite-order-w2-${randomUUID().slice(0, 8)}`);

    pgClient = await createIsolatedPgClient({
      databaseUrl: 'postgresql://localhost/order_db_w2',
      dbName: 'order_db_w2',
      dataDirRoot: tempRoot,
      forcePglite: true,
    });

    const schemaSql = fs.readFileSync(path.resolve(__dirname, '../db/schema.sql'), 'utf8');
    await pgClient.exec(schemaSql);
    await ensureOutboxAndProcessedEventsSchema(pgClient);

    const config: OrderRmaConfig = {
      serviceName: '@atelier/order-rma',
      boundedContext: 'order-rma',
      port: 4006,
      nodeEnv: 'test',
      internalServiceSecret: INTERNAL_SECRET,
      corsAllowedOrigins: [],
      reservationTtlSeconds: 900,
      sweeperIntervalMs: 60_000,
      database: {
        envVar: 'ORDER_DATABASE_URL',
        configured: false,
        url: 'postgresql://localhost/order_db_w2',
        targetDatabase: 'order_db_w2',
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
        originAddress: '18 Phan Đình Phùng, Ba Đình, Hà Nội',
        originPhone: '02438882026',
        originName: 'TryVibe Fashion Store',
        ghn: {
          token: null,
          shopId: null,
          apiUrl: 'https://dev-online-gateway.ghn.vn/shiip/public-api',
          webhookSecret: 'ghn-sec',
          fromDistrictId: 1482,
          fromWardCode: '1A0107',
        },
        ghtk: { token: null, apiUrl: 'https://services.giaohangtietkiem.vn', webhookSecret: 'ghtk-sec' },
        ahamove: { token: null, apiUrl: 'https://apistg.ahamove.com', webhookSecret: 'aha-sec' },
        viettelpost: {
          token: null,
          apiUrl: 'https://partner.viettelpost.vn/v2',
          webhookSecret: 'vtp-sec',
          groupAddressId: 0,
        },
      },
    };

    const dbSvc = wrapOrderDb(pgClient);
    rabbitSvc = new OrderRabbitMqService(config);
    const skuCatalog = new Map<string, CatalogSkuSnapshot>([
      [
        SAMPLE_SKU,
        {
          skuId: SAMPLE_SKU,
          skuCode: 'TV-SILK-M',
          productId: SAMPLE_PROD,
          productSlug: 'dam-lua-tryvibe',
          productName: 'Đầm Lụa TryVibe',
          variantId: SAMPLE_VAR,
          colorName: 'Ivory',
          colorHex: '#FBF7EF',
          sizeCode: 'M',
          imageUrl: null,
          basePriceVnd: 2_000_000,
          salePriceVnd: 2_000_000,
          effectivePriceVnd: 2_000_000,
          weightGrams: 450,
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
        email: 'vip@tryvibe.vn',
        codTrustScore: 95,
        loyaltyTier: 'GOLD',
      })),
      reserveStock: vi.fn(async (req: { items: Array<{ skuId: string; qty: number }> }) => ({
        reservationId: `res-w2-${randomUUID().slice(0, 8)}`,
        expiresAt: new Date(Date.now() + 900_000).toISOString(),
        items: req.items.map((it) => ({
          skuId: it.skuId,
          qty: it.qty,
          warehouseCode: 'HN_ATELIER',
          supplierBatchCode: 'LOT-W2-SNAP-01',
        })),
      })),
      commitReservation: vi.fn(async () => undefined),
      releaseReservationNonFatal: vi.fn(async () => true),
      outboundShip: vi.fn(
        async (req: {
          orderId: string;
          shipmentId?: string;
          items: Array<{ skuId: string; qty: number; orderItemId?: string }>;
        }) => ({
          orderId: req.orderId,
          shipmentId: req.shipmentId ?? null,
          warehouseCode: 'HN_ATELIER',
          idempotencyKey: `outbound-ship:${req.orderId}:${req.shipmentId ?? 'default'}`,
          idempotentReplay: false,
          shippedAt: new Date().toISOString(),
          totalShippedQty: req.items.reduce((s, i) => s + i.qty, 0),
          totalCogsVnd: req.items.reduce((s, i) => s + i.qty * 520_000, 0),
          items: req.items.map((it) => ({
            skuId: it.skuId,
            ...(it.orderItemId ? { orderItemId: it.orderItemId } : {}),
            shippedQty: it.qty,
            qty: it.qty,
            warehouseCode: 'HN_ATELIER',
            unitCostSnapshotVnd: 520_000,
            cogsTotalVnd: 520_000 * it.qty,
            supplierBatchCode: 'LOT-W2-SNAP-01',
            wacAfterVnd: 520_000,
            consumedLots: [],
          })),
        }),
      ),
      rmaRestock: vi.fn(async (req: { skuId: string; qty: number; restockable: boolean; unitCostSnapshotVnd?: number }) => ({
        ok: true,
        skuId: req.skuId,
        qty: req.qty,
        restockable: req.restockable,
        warehouseCode: 'HN_ATELIER',
        unitCostSnapshotVnd: req.unitCostSnapshotVnd ?? 520_000,
      })),
      lockPromotion: vi.fn(async () => undefined),
      releasePromotionNonFatal: vi.fn(async () => undefined),
      createPaymentIntent: vi.fn(
        async (req: { orderId: string; orderCode: string; provider: string; amountVnd: number }) => ({
          transactionId: `tx-w2-${randomUUID().slice(0, 8)}`,
          orderId: req.orderId,
          orderCode: req.orderCode,
          provider: req.provider,
          paymentUrl: `https://pay.tryvibe.local/${req.orderCode}`,
          vietQrPayload: '000201010212...',
          vietQrImageUrl: null,
          amountVnd: req.amountVnd,
          expiresAt: new Date(Date.now() + 900_000).toISOString(),
        }),
      ),
      createRefund: vi.fn(
        async (req: { orderId: string; orderCode: string; amountVnd: number; rmaId?: string | null }) => ({
          refundId: `ref-w2-${randomUUID().slice(0, 8)}`,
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
      resolveWarehouseOrigin: vi.fn(async () => ({
        warehouseCode: 'HN_ATELIER',
        warehouseName: 'TryVibe Fashion Store Hà Nội',
        phone: '02438882026',
        provinceCode: '01',
        provinceName: 'Thành phố Hà Nội',
        districtCode: '001',
        districtName: 'Quận Ba Đình',
        wardCode: '00013',
        wardName: 'Phường Quán Thánh',
        address: '18 Phan Đình Phùng, Ba Đình, Hà Nội',
      })),
      clearCartNonFatal: vi.fn(async () => undefined),
      emitRealtimeOrderEventNonFatal: vi.fn(async () => undefined),
      notifyOrderConfirmedNonFatal: vi.fn(async () => undefined),
      notifyOrderPackedNonFatal: vi.fn(async () => undefined),
      notifyRmaRejectedNonFatal: vi.fn(async () => true),
      grantTryOnBonusNonFatal: vi.fn(async () => undefined),
    };
    const shippingRegistry = new ShippingProviderRegistry(config);

    orderService = new OrderRmaService(
      config,
      dbSvc,
      rabbitSvc,
      upstreamMocks as unknown as UpstreamServicesClient,
      shippingRegistry,
    );
    biPnlService = new BiPnlReportingService(dbSvc, config);
    ordersCtrl = new OrdersController(config, orderService);
    rmaCtrl = new RmaController(config, orderService);
    internalCtrl = new InternalOrderController(config, orderService);

    // Seed 260 retail orders (> 200 to prove zero ?limit=200 truncation!) + 15 KOL_SEEDING orders (must be excluded!)
    // Retail breakdown (260 total):
    //   n = 1..45   (45)  -> pendingOrders: AWAITING_PAYMENT (15), CONFIRMED (15), PACKING (10), LATE_PAYMENT_NEEDS_REFUND (5)
    //   n = 46..85  (40)  -> shippingOrders: SHIPPED
    //   n = 86..235 (150) -> completedOrders: DELIVERED (70), COMPLETED (80)
    //   n = 236..260 (25) -> cancelledOrders: CANCELLED (20), FAILED_OUT_OF_STOCK (5)
    // KOL_SEEDING orders:
    //   n = 261..275 (15) -> COMPLETED with order_channel = 'KOL_SEEDING' (must NOT inflate retail counts or revenue!)
    await pgClient.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO orders (
           id, order_code, idempotency_key, status, order_channel,
           subtotal_vnd, grand_total_vnd,
           payment_method, shipping_method, shipping_address_jsonb,
           created_at, updated_at
         )
         SELECT
           md5('w2-ord-' || n::text)::uuid AS id,
           'ORD-W2-' || LPAD(n::text, 5, '0') AS order_code,
           'idem-w2-' || n::text AS idempotency_key,
           CASE
             WHEN n <= 15 THEN 'AWAITING_PAYMENT'
             WHEN n <= 30 THEN 'CONFIRMED'
             WHEN n <= 40 THEN 'PACKING'
             WHEN n <= 45 THEN 'LATE_PAYMENT_NEEDS_REFUND'
             WHEN n <= 85 THEN 'SHIPPED'
             WHEN n <= 155 THEN 'DELIVERED'
             WHEN n <= 235 THEN 'COMPLETED'
             WHEN n <= 255 THEN 'CANCELLED'
             WHEN n <= 260 THEN 'FAILED_OUT_OF_STOCK'
             ELSE 'COMPLETED'
           END AS status,
           CASE WHEN n > 260 THEN 'KOL_SEEDING' ELSE 'STOREFRONT' END AS order_channel,
           1000000::bigint AS subtotal_vnd,
           1000000::bigint AS grand_total_vnd,
           'VIETQR' AS payment_method,
           'GHN' AS shipping_method,
           '{"recipientName":"Khach Hang","phone":"0901234567","provinceName":"Ha Noi","districtName":"Ba Dinh","wardName":"Quan Thanh","streetLine":"18 Phan Dinh Phung"}'::jsonb,
           NOW() - ((300 - n) * INTERVAL '1 minute'),
           NOW() - ((300 - n) * INTERVAL '1 minute')
         FROM generate_series(1, 275) AS n`,
      );

      await tx.query(
        `INSERT INTO order_items (
           id, order_id, product_id, variant_id, sku_id, sku_code,
           product_name, color_name, size_code,
           unit_price_vnd, allocated_discount_vnd, net_refundable_unit_vnd, qty
         )
         SELECT
           md5('w2-oi-' || n::text)::uuid,
           md5('w2-ord-' || n::text)::uuid,
           $1::uuid,
           $2::uuid,
           $3::uuid,
           'TV-SILK-M',
           'Dam Lua TryVibe',
           'Ivory',
           'M',
           1000000::bigint,
           0::bigint,
           1000000::bigint,
           1
         FROM generate_series(1, 275) AS n`,
        [SAMPLE_PROD, SAMPLE_VAR, SAMPLE_SKU],
      );

      // Seed 225 retail RMAs (> 200 to prove zero truncation & O(1) lookup beyond index 200!):
      //   k = 1..70    (70) -> RMA_REQUESTED (pendingRmas)
      //   k = 71..130  (60) -> RMA_APPROVED / QC_INSPECTING (approvedRmas)
      //   k = 131..205 (75) -> RMA_COMPLETED (completedRmas)
      //   k = 206..225 (20) -> RMA_REJECTED (rejectedRmas)
      await tx.query(
        `INSERT INTO rma_requests (
           id, rma_code, order_id, rma_type, exchange_mode, status,
           reason_code, customer_note, refund_amount_vnd, created_at, updated_at
         )
         SELECT
           md5('w2-rma-' || k::text)::uuid,
           'RMA-W2-' || LPAD(k::text, 5, '0'),
           md5('w2-ord-' || ((k % 150) + 86)::text)::uuid,
           'RETURN_REFUND',
           'STANDARD_QC',
           CASE
             WHEN k <= 70 THEN 'RMA_REQUESTED'
             WHEN k <= 100 THEN 'RMA_APPROVED'
             WHEN k <= 130 THEN 'QC_INSPECTING'
             WHEN k <= 205 THEN 'RMA_COMPLETED'
             ELSE 'RMA_REJECTED'
           END,
           'SAI_KICH_CO_CHAT',
           'Khach yeu cau doi tra dot ' || k::text,
           1000000::bigint,
           NOW() - ((300 - k) * INTERVAL '1 minute'),
           NOW() - ((300 - k) * INTERVAL '1 minute')
         FROM generate_series(1, 225) AS k`,
      );

      await tx.query(
        `INSERT INTO rma_items (
           id, rma_id, order_item_id, sku_id, product_id, size_purchased, qty
         )
         SELECT
           md5('w2-ri-' || k::text)::uuid,
           md5('w2-rma-' || k::text)::uuid,
           md5('w2-oi-' || ((k % 150) + 86)::text)::uuid,
           $1::uuid,
           $2::uuid,
           'M',
           1
         FROM generate_series(1, 225) AS k`,
        [SAMPLE_SKU, SAMPLE_PROD],
      );
    });

    // Pick the oldest RMA (k = 1 -> index 225 when sorted DESC, well beyond ?limit=200!)
    const oldestRmaRes = await pgClient.query<{ id: string; rma_code: string }>(
      `SELECT id, rma_code FROM rma_requests WHERE rma_code = 'RMA-W2-00001' LIMIT 1`,
    );
    deepRmaId = oldestRmaRes.rows[0]!.id;
    deepRmaCode = oldestRmaRes.rows[0]!.rma_code;
  }, 90_000);

  afterAll(async () => {
    orderService.onApplicationShutdown();
    biPnlService.onApplicationShutdown();
    await pgClient.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('computes exact unbounded SQL COUNT(*) KPI counts (> 200 orders & RMAs) on GET /v1/admin/kpi-counts while excluding KOL_SEEDING orders', async () => {
    const internalHeaders = { 'x-internal-secret': INTERNAL_SECRET };
    const kpiRes = await ordersCtrl.getAdminKpiCounts(internalHeaders);
    expect(kpiRes.success).toBe(true);
    const kpis = AdminOrdersRmaKpiCountsDtoSchema.parse(kpiRes.data);

    // Exact 260 retail orders (15 KOL_SEEDING orders excluded!)
    expect(kpis.totalOrders).toBe(260);
    expect(kpis.pendingOrders).toBe(45); // 15 AWAITING_PAYMENT + 15 CONFIRMED + 10 PACKING + 5 LATE_PAYMENT_NEEDS_REFUND
    expect(kpis.shippingOrders).toBe(40); // 40 SHIPPED
    expect(kpis.completedOrders).toBe(150); // 70 DELIVERED + 80 COMPLETED
    expect(kpis.cancelledOrders).toBe(25); // 20 CANCELLED + 5 FAILED_OUT_OF_STOCK
    expect(kpis.latePaymentAlerts).toBe(5);
    expect(
      kpis.pendingOrders + kpis.shippingOrders + kpis.completedOrders + kpis.cancelledOrders,
    ).toBe(kpis.totalOrders);

    // Paid/valid retail revenue: 15 CONFIRMED + 10 PACKING + 40 SHIPPED + 150 DELIVERED/COMPLETED = 215 * 1,000,000
    expect(kpis.totalRevenueVnd).toBe(215_000_000);

    // Exact 225 retail RMAs (no ?limit=200 cap!)
    expect(kpis.totalRmas).toBe(225);
    expect(kpis.pendingRmas).toBe(70);
    expect(kpis.approvedRmas).toBe(60);
    expect(kpis.completedRmas).toBe(75);
    expect(kpis.rejectedRmas).toBe(20);

    // Internal alias GET /internal/kpi-counts returns identical counts when x-internal-secret is valid
    const internalRes = await internalCtrl.getInternalKpiCounts({
      'x-internal-secret': INTERNAL_SECRET,
    });
    expect(internalRes.data).toMatchObject({
      totalOrders: 260,
      pendingOrders: 45,
      totalRmas: 225,
      pendingRmas: 70,
      approvedRmas: 60,
    });
  });

  it('fetches a single RMA beyond index 200 in O(1) via GET /v1/admin/rma/:id and returns exact total counts on GET /v1/admin/orders & GET /v1/admin/rma', async () => {
    const internalHeaders = { 'x-internal-secret': INTERNAL_SECRET };
    // 1. O(1) lookup by UUID for the oldest RMA (#225 in DESC order, unreachable via ?limit=200!)
    const byIdRes = await rmaCtrl.getAdminRmaById(deepRmaId, internalHeaders);
    expect(byIdRes.success).toBe(true);
    expect(byIdRes.data?.id).toBe(deepRmaId);
    expect(byIdRes.data?.rmaCode).toBe(deepRmaCode);
    expect(byIdRes.data?.status).toBe('RMA_REQUESTED');

    // Also supports rmaCode lookup and throws 404 on unknown RMA
    const byCodeRes = await rmaCtrl.getAdminRmaById(deepRmaCode, internalHeaders);
    expect(byCodeRes.data?.id).toBe(deepRmaId);
    await expect(
      rmaCtrl.getAdminRmaById('00000000-0000-4000-8000-999999999999', internalHeaders),
    ).rejects.toThrow();

    // 2. Paginated GET /v1/admin/orders returns items + exact total (275 all-channel orders in admin table)
    const ordersPage1 = await ordersCtrl.listAdminOrders(
      undefined,
      undefined,
      undefined,
      undefined,
      '1',
      '20',
      undefined,
      internalHeaders,
    );
    expect(ordersPage1.data?.items).toHaveLength(20);
    expect(ordersPage1.data?.total).toBe(275);
    expect(ordersPage1.data?.page).toBe(1);
    expect(ordersPage1.data?.limit).toBe(20);
    expect(ordersPage1.data?.totalPages).toBe(14);
    expect(ordersPage1.data?.pagination).toEqual({
      page: 1,
      limit: 20,
      total: 275,
      totalPages: 14,
    });

    // Filtered GET /v1/admin/orders?status=SHIPPED&page=1&limit=15 -> total = 40
    const shippedOrders = await ordersCtrl.listAdminOrders(
      'SHIPPED',
      undefined,
      undefined,
      undefined,
      '1',
      '15',
      undefined,
      internalHeaders,
    );
    expect(shippedOrders.data?.items).toHaveLength(15);
    expect(shippedOrders.data?.total).toBe(40);
    expect(shippedOrders.data?.totalPages).toBe(3);

    // 3. Paginated GET /v1/admin/rma?page=2&limit=10 -> items = 10, total = 225
    const rmasPage2 = await rmaCtrl.listAdminRmas(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      '2',
      '10',
      undefined,
      internalHeaders,
    );
    expect(rmasPage2.data?.items).toHaveLength(10);
    expect(rmasPage2.data?.total).toBe(225);
    expect(rmasPage2.data?.page).toBe(2);
    expect(rmasPage2.data?.totalPages).toBe(23);
  });

  it('skips periodic BI P&L MV refresh when orders watermark is unchanged while keeping direct refreshBiDailyPnlFacts() unconditional', async () => {
    const refreshSpy = vi.spyOn(biPnlService, 'refreshBiDailyPnlFacts');

    // First background tick -> executes refresh
    const tick1 = await biPnlService.runPeriodicRefreshSafe();
    expect(tick1.skipped).toBe(false);
    expect(tick1.watermark).toBeTruthy();
    expect(refreshSpy).toHaveBeenCalledTimes(1);

    // Second background tick with zero order mutations -> skips immediately
    const tick2 = await biPnlService.runPeriodicRefreshSafe();
    expect(tick2.skipped).toBe(true);
    expect(tick2.watermark).toBe(tick1.watermark);
    expect(refreshSpy).toHaveBeenCalledTimes(1);

    // Direct/manual call still executes unconditionally
    await biPnlService.refreshBiDailyPnlFacts();
    expect(refreshSpy).toHaveBeenCalledTimes(2);

    // Mutate an order's updated_at -> watermark advances -> next background tick executes refresh
    await pgClient.query(
      `UPDATE orders SET updated_at = NOW() + INTERVAL '5 seconds' WHERE order_code = 'ORD-W2-00001'`,
    );
    const tick3 = await biPnlService.runPeriodicRefreshSafe();
    expect(tick3.skipped).toBe(false);
    expect(tick3.watermark).not.toBe(tick1.watermark);
    expect(refreshSpy).toHaveBeenCalledTimes(3);

    refreshSpy.mockRestore();
  });

  it('proves snapshot-exact RMA COGS reversal, Pre-ship Cancel paid_at IS NOT NULL refund events (incl. deposit-paid COD), TRYVIBE FASHION STORE AWB QR & Outbox Adaptive Wakeup', async () => {
    const adminActor: OrderActorContext = {
      userId: '22222222-2222-4222-8222-222222222222',
      actorEmail: 'ops-w2@tryvibe.vn',
      guestSessionId: null,
      loyaltyTier: 'GOLD',
      actorRoles: ['SUPER_ADMIN'],
      isInternal: false,
      correlationId: 'corr-w2-cross',
    };
    const customerActor: OrderActorContext = {
      userId: '11111111-1111-4111-8111-111111111111',
      actorEmail: 'vip@tryvibe.vn',
      guestSessionId: null,
      loyaltyTier: 'GOLD',
      actorRoles: ['CUSTOMER'],
      isInternal: false,
      correlationId: 'corr-w2-cust',
    };
    const addr = {
      recipientName: 'Nguyễn Minh Khuê',
      phone: '0901234567',
      provinceCode: '01',
      provinceName: 'Thành phố Hà Nội',
      districtCode: '001',
      districtName: 'Quận Ba Đình',
      wardCode: '00013',
      wardName: 'Phường Quán Thánh',
      streetLine: '18 Phan Đình Phùng',
    };

    const relay = new OutboxRelayRunner({
      db: pgClient,
      publishFn: async () => undefined,
      pollIntervalMs: 1_000,
      maxIdlePollIntervalMs: 8_000,
    });
    rabbitSvc.registerOutboxWakeup(() => relay.notifyNewEvent());

    try {
      // 1. Pre-ship Cancel across 3 payment states:
      // (a) Unpaid COD (CONFIRMED, paid_at IS NULL) -> releases reservation, 0 order.cancelled_paid
      const unpaidCod = await orderService.createOrder(
        {
          items: [{ skuId: SAMPLE_SKU, qty: 1 }],
          paymentMethod: PaymentMethod.COD,
          shippingMethod: ShippingMethod.GHN,
          shippingAddress: addr,
        },
        `idem-w2-cod-unpaid-${randomUUID()}`,
        customerActor,
      );
      expect(unpaidCod.paidAt).toBeNull();
      await orderService.cancelOrderByAdmin(
        unpaidCod.id,
        { reason: 'Hủy COD chưa thu tiền trước khi giao' },
        adminActor,
      );
      const unpaidCodOutbox = await pgClient.query<{ event_name: string }>(
        `SELECT event_name FROM outbox_events WHERE aggregate_id = $1`,
        [unpaidCod.id],
      );
      expect(unpaidCodOutbox.rows.map((r) => r.event_name)).toContain(EVENT_NAMES.ORDER_CANCELLED);
      expect(unpaidCodOutbox.rows.map((r) => r.event_name)).not.toContain(
        EVENT_NAMES.ORDER_CANCELLED_PAID,
      );

      // (b) High-value COD (> 3,000,000₫) with 20% deposit settled (paid_at IS NOT NULL) -> emits order.cancelled_paid for exact deposit!
      const depositCod = await orderService.createOrder(
        {
          items: [{ skuId: SAMPLE_SKU, qty: 2 }], // 4,000,000₫ -> 20% deposit = 800,000₫
          paymentMethod: PaymentMethod.COD,
          shippingMethod: ShippingMethod.VIETTEL_POST,
          shippingAddress: addr,
          confirmCodDeposit: true,
        },
        `idem-w2-cod-deposit-${randomUUID()}`,
        customerActor,
      );
      expect(depositCod.depositRequiredVnd).toBe(800_000);
      await pgClient.query(`UPDATE orders SET paid_at = NOW() WHERE id = $1`, [depositCod.id]);

      await orderService.cancelOrderByCustomer(
        depositCod.id,
        { reason: 'Khách hủy đơn COD đã đặt cọc 20%' },
        customerActor,
      );
      const depositCodOutbox = await pgClient.query<{
        event_name: string;
        payload_jsonb: { refundAmountVnd?: number };
      }>(
        `SELECT event_name, payload_jsonb FROM outbox_events WHERE aggregate_id = $1`,
        [depositCod.id],
      );
      const depositRefundEvt = depositCodOutbox.rows.find(
        (r) => r.event_name === EVENT_NAMES.ORDER_CANCELLED_PAID,
      );
      expect(depositRefundEvt).toBeDefined();
      expect(depositRefundEvt?.payload_jsonb.refundAmountVnd).toBe(800_000);

      // (c) Paid TELESALE order in PACKING (paid_at IS NOT NULL) -> partial item cancel emits order.item_cancelled_paid + wakes idle OutboxRelayRunner!
      const teleOrder = await orderService.createAdminOrder(
        {
          orderChannel: OrderChannel.TELESALE,
          customerId: customerActor.userId!,
          customerName: addr.recipientName,
          customerPhone: addr.phone,
          customerEmail: 'vip@tryvibe.vn',
          shippingAddress: addr,
          shippingMethod: ShippingMethod.VIETTEL_POST,
          paymentMethod: PaymentMethod.VIETQR,
          items: [{ skuId: SAMPLE_SKU, qty: 2, warehouseCode: 'HN_ATELIER' }],
        },
        `idem-w2-tele-paid-${randomUUID()}`,
        adminActor,
      );
      await orderService.handlePaymentSucceededEvent(
        {
          eventId: `pay-w2-tele-${randomUUID()}`,
          orderId: teleOrder.order.id,
          amountVnd: teleOrder.order.grandTotalVnd,
        },
        adminActor,
      );
      await orderService.packOrder(
        teleOrder.order.orderCode,
        { packPhotoUrl: 'https://minio.local/pack-w2-tele.jpg' },
        adminActor,
      );

      // Put OutboxRelayRunner into max 8000ms idle backoff before partial item cancel
      for (let i = 0; i < 6; i += 1) {
        await relay.flushOnce();
      }
      expect(relay.getCurrentPollIntervalMs()).toBe(8_000);

      const partialRes = await orderService.cancelOrderItemByAdmin(
        teleOrder.order.orderCode,
        teleOrder.order.items[0]!.id,
        { qty: 1, reason: 'Khách giảm 1 đầm trước xuất kho' },
        adminActor,
      );
      expect(partialRes.refundAmountVnd).toBe(2_000_000);
      // Outbox Adaptive Wakeup immediately reset 8000ms -> 1000ms!
      expect(relay.getCurrentPollIntervalMs()).toBe(1_000);

      // 2. Ship remaining 1 unit via ViettelPost -> freezes unit_cost_snapshot_vnd = 520,000 & supplier_batch_code = LOT-W2-SNAP-01
      for (let i = 0; i < 5; i += 1) {
        await relay.flushOnce();
      }
      expect(relay.getCurrentPollIntervalMs()).toBe(8_000);

      const shipped = await orderService.shipOrder(teleOrder.order.orderCode, adminActor, {
        carrier: ShippingMethod.VIETTEL_POST,
      });
      expect(shipped.status).toBe(OrderStatus.SHIPPED);
      expect(relay.getCurrentPollIntervalMs()).toBe(1_000);

      const awbShip = shipped.shipments[0]!;
      const awbPdf = await orderService.getShipmentLabelPdf(awbShip.id, adminActor);
      const awbText = awbPdf.buffer.toString('latin1');
      expect(awbText).toContain('TRYVIBE FASHION STORE - AWB');
      expect(awbText).toContain('ISO/IEC 18004');
      expect(awbText).not.toContain('TRYVIBE ATELIER');
      expect(awbText).not.toContain('TryVibe Atelier');

      const qrSvg = await orderService.getShipmentQrSvg(awbShip.id);
      expect(qrSvg.standard).toBe('ISO_IEC_18004');
      expect(qrSvg.svg).toContain('data-qr-standard="ISO_IEC_18004"');

      // Deliver -> even if upstream inventory Moving WAC drifts to 680,000, restockable RMA reverses COGS at exact frozen 520,000!
      upstreamMocks.outboundShip.mockImplementationOnce(async () => {
        throw new Error('Should not re-ship');
      });
      await orderService.deliverOrder(teleOrder.order.orderCode, adminActor);

      const rma = await orderService.createRmaRequest(
        teleOrder.order.orderCode,
        {
          orderItemId: shipped.items[0]!.id,
          qty: 1,
          type: RmaType.RETURN_REFUND,
          reasonCode: RmaReasonCode.SAI_KICH_CO_CHAT,
          customerNote: 'Đầm hơi rộng eo',
        },
        customerActor,
      );
      await orderService.approveRma(rma.id, {}, adminActor);
      upstreamMocks.rmaRestock.mockClear();

      const completedRma = await orderService.completeRmaQc(
        rma.id,
        {
          tagsIntact: true,
          unwashed: true,
          noStainsOrOdor: true,
          passed: true,
          restockable: true,
        },
        adminActor,
      );
      expect(completedRma.status).toBe(RmaStatus.RMA_COMPLETED);
      expect(upstreamMocks.rmaRestock).toHaveBeenCalledWith(
        expect.objectContaining({
          skuId: SAMPLE_SKU,
          qty: 1,
          restockable: true,
          unitCostSnapshotVnd: 520_000,
          supplierBatchCode: 'LOT-W2-SNAP-01',
        }),
        expect.anything(),
      );

      const rmaRow = await pgClient.query<{
        restock_cogs_reversal_vnd: string;
        rma_shrinkage_loss_vnd: string;
      }>(
        `SELECT restock_cogs_reversal_vnd, rma_shrinkage_loss_vnd FROM rma_requests WHERE id = $1`,
        [rma.id],
      );
      expect(Number(rmaRow.rows[0]?.restock_cogs_reversal_vnd)).toBe(520_000);
      expect(Number(rmaRow.rows[0]?.rma_shrinkage_loss_vnd)).toBe(0);
    } finally {
      rabbitSvc.registerOutboxWakeup(null);
      await relay.stop();
    }
  });
});
