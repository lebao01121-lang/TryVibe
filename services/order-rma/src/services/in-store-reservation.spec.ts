import 'reflect-metadata';
import * as fs from 'node:fs';
import type * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { Module } from '@nestjs/common';
import { APP_FILTER, NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  ErrorCode,
  InStoreReservationAntiHoardViolationCode,
  InStoreReservationResponseSchema,
  InStoreReservationStatus,
  O2O_RESERVATION_ORDER_PREFIX,
  O2OInteractionChannel,
  OrderStatus,
  V10_OUTBOX_EVENT_NAMES,
  type ApiResponse,
  type InStoreReservationResponse,
} from '@atelier/contracts';
import {
  createIsolatedPgClient,
  ensureOutboxAndProcessedEventsSchema,
  type AtelierDbClient,
} from '@atelier/db-client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiDomainException, ApiExceptionFilter } from '../common/api-exception';
import {
  loadOrderRmaConfig,
  ORDER_CONFIG_TOKEN,
  type OrderRmaConfig,
} from '../config/env';
import { InStoreReservationController } from '../controllers/in-store-reservation.controller';
import { OrderDbService } from '../db/order-db.service';
import type { OrderRabbitMqService } from '../infra/rabbitmq.service';
import {
  computeReservationPhoneHash,
  createHttpShowroomStockClient,
  IN_STORE_RESERVATION_OPTIONS_TOKEN,
  InStoreReservationAntiHoardException,
  InStoreReservationErrorCode,
  InStoreReservationService,
  type CompletePosReservationResult,
  type ListInStoreReservationsResult,
  type ReleaseExpiredReservationsResult,
  type ReservationCatalogSkuInfo,
  type ShowroomCommitAndShipRequest,
  type ShowroomCommitAndShipResult,
  type ShowroomHoldStockRequest,
  type ShowroomHoldStockResult,
  type ShowroomReleaseStockRequest,
  type ShowroomReleaseStockResult,
  type ShowroomStockClient,
} from './in-store-reservation.service';
import { ReservationExpiryWorker } from './reservation-expiry.worker';

const TEST_INTERNAL_SECRET = 'test-v10-in-store-reservation-secret-2026';
const WH_THU_DUC_ID = '11111111-1111-4111-8111-111111111101';
const WH_QUAN_1_ID = '11111111-1111-4111-8111-111111111102';

const SKU_LINEN_M = '22222222-2222-4222-8222-222222222201';
const SKU_SILK_S = '22222222-2222-4222-8222-222222222202';
const SKU_BLAZER_L = '22222222-2222-4222-8222-222222222203';
const SKU_DRESS_M = '22222222-2222-4222-8222-222222222204';
const SKU_FLASH_PROMO = '22222222-2222-4222-8222-222222222299';
const SKU_LOW_STOCK = '22222222-2222-4222-8222-222222222288';

const TEST_USER_ID = '33333333-3333-4333-8333-333333333301';

const CATALOG_FIXTURES: Record<string, ReservationCatalogSkuInfo> = {
  [SKU_LINEN_M]: {
    skuId: SKU_LINEN_M,
    skuCode: 'TV-LINEN-WHT-M',
    productId: '44444444-4444-4444-8444-444444444401',
    variantId: '55555555-5555-4555-8555-555555555501',
    productName: 'Áo Sơ Mi Linen Trắng Cổ Điển',
    colorName: 'Trắng Ngà',
    sizeCode: 'M',
    imageUrl: 'https://cdn.tryvibe.vn/linen-wht-m.webp',
    unitPriceVnd: 890_000,
  },
  [SKU_SILK_S]: {
    skuId: SKU_SILK_S,
    skuCode: 'TV-SILK-IVR-S',
    productId: '44444444-4444-4444-8444-444444444402',
    variantId: '55555555-5555-4555-8555-555555555502',
    productName: 'Đầm Lụa Satin Ivory',
    colorName: 'Kem Ivory',
    sizeCode: 'S',
    imageUrl: 'https://cdn.tryvibe.vn/silk-ivr-s.webp',
    unitPriceVnd: 1_590_000,
  },
  [SKU_BLAZER_L]: {
    skuId: SKU_BLAZER_L,
    skuCode: 'TV-BLZR-BEG-L',
    productId: '44444444-4444-4444-8444-444444444403',
    variantId: '55555555-5555-4555-8555-555555555503',
    productName: 'Áo Khoác Blazer Be Nhạt',
    colorName: 'Be Nhạt',
    sizeCode: 'L',
    imageUrl: 'https://cdn.tryvibe.vn/blazer-beg-l.webp',
    unitPriceVnd: 1_950_000,
  },
  [SKU_DRESS_M]: {
    skuId: SKU_DRESS_M,
    skuCode: 'TV-DRSS-BLK-M',
    productId: '44444444-4444-4444-8444-444444444404',
    variantId: '55555555-5555-4555-8555-555555555504',
    productName: 'Đầm Midi Đen Dạ Tiệc',
    colorName: 'Đen Tuyền',
    sizeCode: 'M',
    imageUrl: null,
    unitPriceVnd: 1_790_000,
  },
  [SKU_FLASH_PROMO]: {
    skuId: SKU_FLASH_PROMO,
    skuCode: 'TV-FLASH-GLD-M',
    productId: '44444444-4444-4444-8444-444444444499',
    variantId: '55555555-5555-4555-8555-555555555599',
    productName: 'Đầm Flash Sale Vàng Đồng',
    colorName: 'Vàng Đồng',
    sizeCode: 'M',
    imageUrl: null,
    unitPriceVnd: 499_000,
  },
  [SKU_LOW_STOCK]: {
    skuId: SKU_LOW_STOCK,
    skuCode: 'TV-LOW-NVY-S',
    productId: '44444444-4444-4444-8444-444444444488',
    variantId: '55555555-5555-4555-8555-555555555588',
    productName: 'Áo Khoác Tweed Giới Hạn',
    colorName: 'Xanh Navy',
    sizeCode: 'S',
    imageUrl: null,
    unitPriceVnd: 2_290_000,
  },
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

describe('Phase 3A (UPG-02) — In-Store 0-VND Reservation (RESERVE_IN_STORE), Anti-Hoarding & Expiry Worker', () => {
  let tempPgRoot = '';
  let pgClient: AtelierDbClient;
  let dbStub: OrderDbService;
  let mqStub: OrderRabbitMqService;
  let testConfig: OrderRmaConfig;
  let schemaSql = '';
  let app: NestExpressApplication;
  let baseUrl = '';
  let service: InStoreReservationService;
  let worker: ReservationExpiryWorker;

  let currentNowMs = Date.parse('2026-12-24T08:00:00.000Z');
  let holdCalls: ShowroomHoldStockRequest[] = [];
  let releaseCalls: ShowroomReleaseStockRequest[] = [];
  let stockByBranchSku = new Map<string, number>();
  let activeFlashSaleSkus = new Set<string>();

  const stockKey = (warehouseId: string, skuId: string): string =>
    `${warehouseId}:${skuId}`;

  const mockShowroomStockClient: ShowroomStockClient = {
    async holdShowroomStock(
      req: ShowroomHoldStockRequest,
    ): Promise<ShowroomHoldStockResult> {
      holdCalls.push(req);
      for (const item of req.items) {
        const available = stockByBranchSku.get(stockKey(req.warehouseId, item.skuId)) ?? 5;
        if (available < req.minBranchAvailableQty || available < item.quantity) {
          return {
            held: false,
            reservationRef: req.reservationRef,
            warehouseId: req.warehouseId,
            violationCode: InStoreReservationErrorCode.LOW_STOCK_HOLD_BLOCKED,
            message: `Tồn kho khả dụng (${available}) thấp hơn ngưỡng giữ mẫu tối thiểu (${req.minBranchAvailableQty}).`,
            details: {
              skuId: item.skuId,
              availableQty: available,
              minBranchAvailableQty: req.minBranchAvailableQty,
            },
          };
        }
      }

      const resultItems = req.items.map((item) => {
        const key = stockKey(req.warehouseId, item.skuId);
        const current = stockByBranchSku.get(key) ?? 5;
        const remaining = current - item.quantity;
        stockByBranchSku.set(key, remaining);
        return {
          skuId: item.skuId,
          quantity: item.quantity,
          remainingAvailableQty: remaining,
        };
      });

      const isThuDuc = req.warehouseId === WH_THU_DUC_ID;
      return {
        held: true,
        reservationRef: req.reservationRef,
        warehouseId: req.warehouseId,
        warehouseCode: isThuDuc ? 'SR-HCM-TD' : 'SR-HCM-Q1',
        warehouseName: isThuDuc
          ? 'Showroom TryVibe Thảo Điền (Thủ Đức)'
          : 'Showroom TryVibe Đồng Khởi (Quận 1)',
        streetAddress: isThuDuc
          ? '28 Xuân Thủy, Thảo Điền, TP. Thủ Đức, TP.HCM'
          : '42 Đồng Khởi, Bến Nghé, Quận 1, TP.HCM',
        googleMapsUrl: isThuDuc
          ? 'https://maps.google.com/?q=10.8038,106.7347'
          : 'https://maps.google.com/?q=10.7769,106.7034',
        items: resultItems,
      };
    },

    async releaseShowroomStock(
      req: ShowroomReleaseStockRequest,
    ): Promise<ShowroomReleaseStockResult> {
      releaseCalls.push(req);
      for (const item of req.items) {
        const key = stockKey(req.warehouseId, item.skuId);
        const current = stockByBranchSku.get(key) ?? 0;
        stockByBranchSku.set(key, current + item.quantity);
      }
      return {
        released: true,
        reservationRef: req.reservationRef,
      };
    },

    async commitAndShipShowroomStock(
      req: ShowroomCommitAndShipRequest,
    ): Promise<ShowroomCommitAndShipResult> {
      return {
        completed: true,
        idempotentReplay: false,
        warehouseId: req.warehouseId,
        warehouseCode: req.warehouseId === WH_THU_DUC_ID ? 'SR-HCM-TD' : 'SR-HCM-Q1',
        reservationRef: req.reservationRef,
        totalCogsVnd: req.items.reduce((s, it) => s + 410_000 * it.quantity, 0),
        items: req.items.map((it) => ({
          skuId: it.skuId,
          orderItemId: it.orderItemId,
          warehouseId: req.warehouseId,
          warehouseCode: req.warehouseId === WH_THU_DUC_ID ? 'SR-HCM-TD' : 'SR-HCM-Q1',
          shippedQty: it.quantity,
          unitCostSnapshotVnd: 410_000,
          cogsTotalVnd: 410_000 * it.quantity,
          supplierBatchCode: 'LOT-FIFO-TD-2026',
          consumedLots: [],
        })),
      };
    },
  };

  beforeAll(async () => {
    tempPgRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), 'atelier-order-rma-in-store-rsv-'),
    );

    pgClient = await createIsolatedPgClient({
      databaseUrl: 'postgresql://localhost/order_db_in_store_rsv_spec',
      dbName: 'order_db_in_store_rsv_spec',
      dataDirRoot: tempPgRoot,
      forcePglite: true,
    });

    schemaSql = fs.readFileSync(
      path.resolve(__dirname, '../db/schema.sql'),
      'utf8',
    );
    // Run DDL twice to verify 100% idempotency on clean DB
    await pgClient.exec(schemaSql);
    await pgClient.exec(schemaSql);
    await ensureOutboxAndProcessedEventsSchema(pgClient);

    const baseConfig = loadOrderRmaConfig();
    testConfig = {
      ...baseConfig,
      nodeEnv: 'test',
      internalServiceSecret: TEST_INTERNAL_SECRET,
      sweeperIntervalMs: 3_600_000,
    };

    dbStub = {
      query: pgClient.query.bind(pgClient),
      exec: pgClient.exec.bind(pgClient),
      transaction: pgClient.transaction.bind(pgClient),
      isReady: () => true,
      ping: async () => true,
    } as unknown as OrderDbService;

    mqStub = {
      notifyOutboxNewEvent: vi.fn(),
      publishDomainEvent: vi.fn(async () => false),
      isConnected: vi.fn(() => false),
    } as unknown as OrderRabbitMqService;

    const options = {
      showroomStockClient: mockShowroomStockClient,
      catalogSkuResolver: async (skuIds: string[]) => {
        const map = new Map<string, ReservationCatalogSkuInfo>();
        for (const id of skuIds) {
          const found = CATALOG_FIXTURES[id];
          if (found) {
            map.set(id, found);
          }
        }
        return map;
      },
      flashSaleSkuResolver: async () => new Set(activeFlashSaleSkus),
      nowFn: () => new Date(currentNowMs),
    };

    @Module({
      controllers: [InStoreReservationController],
      providers: [
        { provide: ORDER_CONFIG_TOKEN, useValue: testConfig },
        { provide: OrderDbService, useValue: dbStub },
        { provide: IN_STORE_RESERVATION_OPTIONS_TOKEN, useValue: options },
        { provide: APP_FILTER, useClass: ApiExceptionFilter },
        {
          provide: InStoreReservationService,
          useFactory: () =>
            new InStoreReservationService(
              testConfig,
              dbStub,
              undefined,
              mqStub,
              options,
            ),
        },
        ReservationExpiryWorker,
      ],
    })
    class InStoreReservationTestModule {}

    app = await NestFactory.create<NestExpressApplication>(
      InStoreReservationTestModule,
      { logger: false },
    );
    await app.listen(0, '127.0.0.1');
    const addr = (app.getHttpServer() as http.Server).address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
    service = app.get(InStoreReservationService);
    worker = app.get(ReservationExpiryWorker);
  });

  beforeEach(async () => {
    currentNowMs = Date.parse('2026-12-24T08:00:00.000Z');
    holdCalls = [];
    releaseCalls = [];
    stockByBranchSku = new Map<string, number>([
      [stockKey(WH_THU_DUC_ID, SKU_LINEN_M), 6],
      [stockKey(WH_THU_DUC_ID, SKU_SILK_S), 4],
      [stockKey(WH_THU_DUC_ID, SKU_BLAZER_L), 5],
      [stockKey(WH_THU_DUC_ID, SKU_DRESS_M), 5],
      [stockKey(WH_THU_DUC_ID, SKU_LOW_STOCK), 1],
      [stockKey(WH_QUAN_1_ID, SKU_LINEN_M), 8],
    ]);
    activeFlashSaleSkus = new Set<string>([SKU_FLASH_PROMO]);

    await pgClient.exec(`
      DELETE FROM outbox_events;
      DELETE FROM order_items;
      DELETE FROM orders;
      DELETE FROM in_store_reservation_strikes;
    `);
    vi.clearAllMocks();
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
    if (pgClient) {
      await pgClient.close();
    }
    if (tempPgRoot && fs.existsSync(tempPgRoot)) {
      fs.rmSync(tempPgRoot, { recursive: true, force: true });
    }
  });

  it('verifies idempotent v10 DDL columns, CHECK constraints, indexes, and strikes table even with existing v10 rows', async () => {
    const colRes = await pgClient.query<{ column_name: string }>(
      `SELECT column_name
       FROM information_schema.columns
       WHERE table_name = 'orders'
         AND column_name IN ('pickup_warehouse_id', 'reservation_channel', 'reservation_status', 'reservation_phone_hash')
       ORDER BY column_name ASC`,
    );
    expect(colRes.rows.map((r) => r.column_name)).toEqual([
      'pickup_warehouse_id',
      'reservation_channel',
      'reservation_phone_hash',
      'reservation_status',
    ]);

    const idxRes = await pgClient.query<{ indexname: string }>(
      `SELECT indexname
       FROM pg_indexes
       WHERE tablename = 'orders'
         AND indexname IN (
           'idx_orders_reservation_status_expires',
           'idx_orders_pickup_warehouse_reservation_status'
         )
       ORDER BY indexname ASC`,
    );
    expect(idxRes.rows.map((r) => r.indexname)).toEqual([
      'idx_orders_pickup_warehouse_reservation_status',
      'idx_orders_reservation_status_expires',
    ]);

    // Create reservations using new v10 channels (FACEBOOK_COMMENT & TIKTOK_BUSINESS_DM)
    const fbRsv = await service.createInStoreReservation({
      pickupWarehouseId: WH_THU_DUC_ID,
      reservationChannel: O2OInteractionChannel.FACEBOOK_COMMENT,
      customerName: 'Nguyễn Thảo Vy',
      customerPhone: '0909111222',
      items: [{ skuId: SKU_LINEN_M, qty: 1 }],
    });
    const ttRsv = await service.createInStoreReservation({
      pickupWarehouseId: WH_QUAN_1_ID,
      reservationChannel: O2OInteractionChannel.TIKTOK_BUSINESS_DM,
      customerName: 'Trần Gia Hân',
      customerPhone: '0909111333',
      items: [{ skuId: SKU_LINEN_M, qty: 1 }],
    });

    expect(fbRsv.reservationChannel).toBe(O2OInteractionChannel.FACEBOOK_COMMENT);
    expect(ttRsv.reservationChannel).toBe(O2OInteractionChannel.TIKTOK_BUSINESS_DM);

    // Re-running full schema.sql with live RESERVE_IN_STORE + FACEBOOK_COMMENT + TIKTOK_BUSINESS_DM rows must stay 100% idempotent
    await expect(pgClient.exec(schemaSql)).resolves.toBeUndefined();
  });

  it('happy path: creates ORD-RSV-... reservation with 0 VND deposit, server pricing, clamped holdHours, and transactional outbox event', async () => {
    const res = await service.createInStoreReservation({
      pickupWarehouseId: WH_THU_DUC_ID,
      reservationChannel: O2OInteractionChannel.ZALO_OA,
      customerName: 'Lê Minh Anh',
      customerPhone: '+84 909-888-777',
      customerEmail: 'minhanh@tryvibe.vn',
      userId: TEST_USER_ID,
      sourceSessionId: 'chat-sess-zalo-01',
      holdHours: 72, // exceeds maxHoldHours (48) -> clamped to 48
      // Attempt client price tampering — must be completely ignored!
      unitPriceVnd: 1,
      grandTotalVnd: 1,
      items: [
        { skuId: SKU_LINEN_M, qty: 1 },
        { skuId: SKU_SILK_S, qty: 1 },
      ],
    });

    const parsed = InStoreReservationResponseSchema.parse(res);
    expect(parsed.orderCode.startsWith(`${O2O_RESERVATION_ORDER_PREFIX}-`)).toBe(true);
    expect(parsed.paymentMethod).toBe('RESERVE_IN_STORE');
    expect(parsed.depositRequiredVnd).toBe(0);
    expect(parsed.estimatedTotalVnd).toBe(890_000 + 1_590_000);
    expect(parsed.reservationStatus).toBe(InStoreReservationStatus.HOLDING);
    expect(parsed.reservationChannel).toBe(O2OInteractionChannel.ZALO_OA);
    expect(parsed.pickupWarehouseId).toBe(WH_THU_DUC_ID);
    expect(parsed.pickupWarehouseCode).toBe('SR-HCM-TD');
    expect(parsed.maskedCustomerPhone).toBe('090***777');
    expect(parsed.holdHours).toBe(48);
    expect(parsed.reservationExpiresAt).toBe(
      new Date(currentNowMs + 48 * 3_600_000).toISOString(),
    );
    expect(parsed.items).toHaveLength(2);

    // Verify showroom stock was held atomically
    expect(holdCalls).toHaveLength(1);
    expect(holdCalls[0]?.minBranchAvailableQty).toBe(2);
    expect(stockByBranchSku.get(stockKey(WH_THU_DUC_ID, SKU_LINEN_M))).toBe(5);
    expect(stockByBranchSku.get(stockKey(WH_THU_DUC_ID, SKU_SILK_S))).toBe(3);

    // Verify persisted orders row
    const orderRowRes = await pgClient.query<{
      status: string;
      payment_method: string;
      shipping_method: string;
      deposit_required_vnd: string | number;
      reservation_status: string;
      pickup_warehouse_id: string;
    }>(`SELECT * FROM orders WHERE id = $1::uuid`, [parsed.orderId]);
    expect(orderRowRes.rows[0]?.status).toBe(OrderStatus.CONFIRMED);
    expect(orderRowRes.rows[0]?.payment_method).toBe('RESERVE_IN_STORE');
    expect(orderRowRes.rows[0]?.shipping_method).toBe('PICKUP');
    expect(Number(orderRowRes.rows[0]?.deposit_required_vnd)).toBe(0);
    expect(orderRowRes.rows[0]?.reservation_status).toBe('HOLDING');
    expect(orderRowRes.rows[0]?.pickup_warehouse_id).toBe(WH_THU_DUC_ID);

    // Verify transactional outbox event order.reserved_in_store
    const outboxRes = await pgClient.query<{
      event_name: string;
      routing_key: string;
      aggregate_id: string;
      payload_jsonb: Record<string, unknown>;
    }>(`SELECT * FROM outbox_events WHERE aggregate_id = $1`, [parsed.orderId]);
    expect(outboxRes.rows).toHaveLength(1);
    expect(outboxRes.rows[0]?.event_name).toBe(
      V10_OUTBOX_EVENT_NAMES.ORDER_RESERVED_IN_STORE,
    );
    expect(outboxRes.rows[0]?.routing_key).toBe(
      V10_OUTBOX_EVENT_NAMES.ORDER_RESERVED_IN_STORE,
    );
    expect(outboxRes.rows[0]?.payload_jsonb.orderCode).toBe(parsed.orderCode);
    expect(outboxRes.rows[0]?.payload_jsonb.depositRequiredVnd).toBe(0);
    expect(mqStub.notifyOutboxNewEvent).toHaveBeenCalledTimes(1);
  });

  it('Anti-Hoarding Rule 1: rejects > 3 SKUs/qty with MAX_SKUS_PER_HOLD_EXCEEDED BEFORE holding stock', async () => {
    // 4 distinct SKU lines
    await expect(
      service.createInStoreReservation({
        pickupWarehouseId: WH_THU_DUC_ID,
        customerName: 'Khách Giữ Quá Nhiều',
        customerPhone: '0909222111',
        items: [
          { skuId: SKU_LINEN_M, qty: 1 },
          { skuId: SKU_SILK_S, qty: 1 },
          { skuId: SKU_BLAZER_L, qty: 1 },
          { skuId: SKU_DRESS_M, qty: 1 },
        ],
      }),
    ).rejects.toMatchObject({
      violationCode: InStoreReservationErrorCode.MAX_SKUS_PER_HOLD_EXCEEDED,
    });

    // 2 SKU lines with total qty = 4 (> 3)
    await expect(
      service.createInStoreReservation({
        pickupWarehouseId: WH_THU_DUC_ID,
        customerName: 'Khách Giữ Quá Nhiều Qty',
        customerPhone: '0909222111',
        items: [
          { skuId: SKU_LINEN_M, qty: 2 },
          { skuId: SKU_SILK_S, qty: 2 },
        ],
      }),
    ).rejects.toMatchObject({
      violationCode: InStoreReservationErrorCode.MAX_SKUS_PER_HOLD_EXCEEDED,
    });

    expect(holdCalls).toHaveLength(0);
  });

  it('Anti-Hoarding Rule 2: rejects Flash Sale items (both explicit isFlashSale flag and active Flash Sale SKU) with FLASH_SALE_BLOCKED BEFORE holding stock', async () => {
    // Explicit isFlashSale: true flag
    await expect(
      service.createInStoreReservation({
        pickupWarehouseId: WH_THU_DUC_ID,
        customerName: 'Khách Flash Sale Flag',
        customerPhone: '0909333111',
        items: [{ skuId: SKU_LINEN_M, qty: 1, isFlashSale: true }],
      }),
    ).rejects.toMatchObject({
      violationCode: InStoreReservationErrorCode.FLASH_SALE_BLOCKED,
    });

    // Active flash sale SKU resolved via flashSaleSkuResolver
    await expect(
      service.createInStoreReservation({
        pickupWarehouseId: WH_THU_DUC_ID,
        customerName: 'Khách Flash Sale Active',
        customerPhone: '0909333111',
        items: [{ skuId: SKU_FLASH_PROMO, qty: 1 }],
      }),
    ).rejects.toMatchObject({
      violationCode: InStoreReservationErrorCode.FLASH_SALE_BLOCKED,
    });

    expect(holdCalls).toHaveLength(0);
  });

  it('Anti-Hoarding Rule 3: rejects temporarily blocked phone with NO_SHOW_TEMP_BLOCKED BEFORE holding stock', async () => {
    const blockedPhone = '0909444111';
    const phoneHash = computeReservationPhoneHash(blockedPhone, TEST_INTERNAL_SECRET);
    const blockedUntil = new Date(currentNowMs + 5 * 86_400_000).toISOString();

    await pgClient.query(
      `INSERT INTO in_store_reservation_strikes (
         phone_hash, user_id, no_show_timestamps_jsonb, no_show_count_30d, blocked_until
       )
       VALUES ($1, NULL, $2::jsonb, 2, $3::timestamptz)`,
      [
        phoneHash,
        JSON.stringify([
          new Date(currentNowMs - 3 * 86_400_000).toISOString(),
          new Date(currentNowMs - 1 * 86_400_000).toISOString(),
        ]),
        blockedUntil,
      ],
    );

    // Try with +84 formatting of the exact same phone -> must still match phoneHash and block!
    await expect(
      service.createInStoreReservation({
        pickupWarehouseId: WH_THU_DUC_ID,
        customerName: 'Khách Bị Khóa No-Show',
        customerPhone: '+84 909 444 111',
        items: [{ skuId: SKU_LINEN_M, qty: 1 }],
      }),
    ).rejects.toMatchObject({
      violationCode: InStoreReservationErrorCode.NO_SHOW_TEMP_BLOCKED,
    });

    expect(holdCalls).toHaveLength(0);
  });

  it('Anti-Hoarding Rule 4: rejects 3rd simultaneous active HOLDING reservation with MAX_ACTIVE_HOLDS_EXCEEDED BEFORE holding stock', async () => {
    const phone = '0909555111';
    await service.createInStoreReservation({
      pickupWarehouseId: WH_THU_DUC_ID,
      customerName: 'Khách Hai Phiếu',
      customerPhone: phone,
      items: [{ skuId: SKU_LINEN_M, qty: 1 }],
    });
    await service.createInStoreReservation({
      pickupWarehouseId: WH_QUAN_1_ID,
      customerName: 'Khách Hai Phiếu',
      customerPhone: '+84 909-555-111', // same normalized phoneHash
      items: [{ skuId: SKU_LINEN_M, qty: 1 }],
    });

    expect(holdCalls).toHaveLength(2);

    // 3rd open hold must be rejected BEFORE calling holdShowroomStock
    await expect(
      service.createInStoreReservation({
        pickupWarehouseId: WH_THU_DUC_ID,
        customerName: 'Khách Hai Phiếu',
        customerPhone: phone,
        items: [{ skuId: SKU_SILK_S, qty: 1 }],
      }),
    ).rejects.toMatchObject({
      violationCode: InStoreReservationErrorCode.MAX_ACTIVE_HOLDS_EXCEEDED,
    });

    expect(holdCalls).toHaveLength(2);
  });

  it('Anti-Hoarding Rule 5: rejects low-stock branch (available_qty < 2) with LOW_STOCK_HOLD_BLOCKED and writes zero DB/outbox rows', async () => {
    await expect(
      service.createInStoreReservation({
        pickupWarehouseId: WH_THU_DUC_ID,
        customerName: 'Khách Tồn Thấp',
        customerPhone: '0909666111',
        items: [{ skuId: SKU_LOW_STOCK, qty: 1 }], // available_qty = 1 < minBranchAvailableQty = 2
      }),
    ).rejects.toMatchObject({
      violationCode: InStoreReservationErrorCode.LOW_STOCK_HOLD_BLOCKED,
    });

    expect(holdCalls).toHaveLength(1);
    const orderCount = await pgClient.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM orders`);
    const outboxCount = await pgClient.query<{ c: number }>(
      `SELECT COUNT(*)::int AS c FROM outbox_events`,
    );
    expect(orderCount.rows[0]?.c).toBe(0);
    expect(outboxCount.rows[0]?.c).toBe(0);
  });

  it('check-in transitions HOLDING -> CHECKED_IN and blocks duplicate check-in / cancel', async () => {
    const created = await service.createInStoreReservation({
      pickupWarehouseId: WH_THU_DUC_ID,
      customerName: 'Phạm Hoàng Yến',
      customerPhone: '0909777111',
      items: [{ skuId: SKU_LINEN_M, qty: 1 }],
    });

    currentNowMs += 2 * 3_600_000;
    const checkedIn = await service.checkInReservation(created.orderCode, {
      staffId: 'staff-td-01',
      staffEmail: 'thu.duc.staff@tryvibe.vn',
      note: 'Khách đã đến thử size M',
    });

    expect(checkedIn.reservationStatus).toBe(InStoreReservationStatus.CHECKED_IN);
    expect(checkedIn.checkedInAt).toBe(new Date(currentNowMs).toISOString());

    // Cannot check in twice or cancel after check-in
    await expect(
      service.checkInReservation(created.orderCode, { staffId: 'staff-td-01' }),
    ).rejects.toThrow();
    await expect(
      service.cancelReservation(created.orderCode, { actorLabel: 'customer' }, 'Changed mind'),
    ).rejects.toThrow();
  });

  it('customer cancellation transitions HOLDING -> CANCELLED_BY_CUSTOMER, releases showroom stock, and frees hold quota', async () => {
    const phone = '0909888111';
    const created = await service.createInStoreReservation({
      pickupWarehouseId: WH_THU_DUC_ID,
      customerName: 'Đỗ Ngọc Hà',
      customerPhone: phone,
      items: [{ skuId: SKU_LINEN_M, qty: 2 }],
    });

    expect(stockByBranchSku.get(stockKey(WH_THU_DUC_ID, SKU_LINEN_M))).toBe(4);

    currentNowMs += 3_600_000;
    const cancelled = await service.cancelReservation(
      created.orderCode,
      { actorLabel: 'customer-self', phone },
      'Bận đột xuất không ghé showroom được',
    );

    expect(cancelled.reservationStatus).toBe(
      InStoreReservationStatus.CANCELLED_BY_CUSTOMER,
    );
    expect(cancelled.releasedAt).toBe(new Date(currentNowMs).toISOString());
    expect(releaseCalls).toHaveLength(1);
    expect(releaseCalls[0]).toMatchObject({
      warehouseId: WH_THU_DUC_ID,
      reservationRef: created.orderCode,
      reason: 'CANCELLED_BY_CUSTOMER',
      items: [{ skuId: SKU_LINEN_M, quantity: 2 }],
    });
    expect(stockByBranchSku.get(stockKey(WH_THU_DUC_ID, SKU_LINEN_M))).toBe(6);

    // Customer cancellation does NOT add a no-show strike
    const strikesRes = await pgClient.query(`SELECT * FROM in_store_reservation_strikes`);
    expect(strikesRes.rows).toHaveLength(0);
  });

  it('expiry sweep releases expired HOLDING stock, records hashed no-show strikes in 30d window, and triggers 7-day temp block on 2nd no-show', async () => {
    const phone = '0909999000';
    const expectedPhoneHash = computeReservationPhoneHash(phone, TEST_INTERNAL_SECRET);

    // First reservation (holdHours = 12)
    const rsv1 = await service.createInStoreReservation({
      pickupWarehouseId: WH_THU_DUC_ID,
      customerName: 'Khách No-Show 2 Lần',
      customerPhone: phone,
      userId: TEST_USER_ID,
      holdHours: 12,
      items: [{ skuId: SKU_LINEN_M, qty: 1 }],
    });
    expect(stockByBranchSku.get(stockKey(WH_THU_DUC_ID, SKU_LINEN_M))).toBe(5);

    // Sweep before expiry -> 0 expired
    const earlySweep = await service.releaseExpiredReservations(
      new Date(currentNowMs + 6 * 3_600_000),
    );
    expect(earlySweep.expiredCount).toBe(0);

    // Advance past 12h expiry -> 1st no-show (count = 1, NOT blocked yet)
    currentNowMs += 13 * 3_600_000;
    const sweep1 = await service.releaseExpiredReservations(new Date(currentNowMs));
    expect(sweep1.expiredCount).toBe(1);
    expect(sweep1.expiredOrderCodes).toEqual([rsv1.orderCode]);
    expect(sweep1.newlyBlockedPhoneHashes).toEqual([]);
    expect(stockByBranchSku.get(stockKey(WH_THU_DUC_ID, SKU_LINEN_M))).toBe(6);

    const strikeAfter1 = await pgClient.query<{
      phone_hash: string;
      no_show_count_30d: number;
      blocked_until: string | null;
    }>(`SELECT * FROM in_store_reservation_strikes WHERE phone_hash = $1`, [
      expectedPhoneHash,
    ]);
    expect(strikeAfter1.rows).toHaveLength(1);
    expect(strikeAfter1.rows[0]?.no_show_count_30d).toBe(1);
    expect(strikeAfter1.rows[0]?.blocked_until).toBeNull();
    // Ensure plaintext phone is NEVER stored anywhere in in_store_reservation_strikes
    expect(JSON.stringify(strikeAfter1.rows[0])).not.toContain('0909999000');

    // Re-running sweep immediately is idempotent (0 expired, still count = 1)
    const sweep1Replay = await service.releaseExpiredReservations(new Date(currentNowMs));
    expect(sweep1Replay.expiredCount).toBe(0);

    // 2nd reservation 5 days later -> also expires -> 2nd no-show within 30d -> 7-day block!
    currentNowMs += 5 * 86_400_000;
    const rsv2 = await service.createInStoreReservation({
      pickupWarehouseId: WH_THU_DUC_ID,
      customerName: 'Khách No-Show 2 Lần',
      customerPhone: phone,
      userId: TEST_USER_ID,
      holdHours: 10,
      items: [{ skuId: SKU_SILK_S, qty: 1 }],
    });

    currentNowMs += 11 * 3_600_000;
    const sweep2At = new Date(currentNowMs);
    const sweep2 = await service.releaseExpiredReservations(sweep2At);
    expect(sweep2.expiredCount).toBe(1);
    expect(sweep2.expiredOrderCodes).toEqual([rsv2.orderCode]);
    expect(sweep2.newlyBlockedPhoneHashes).toEqual([expectedPhoneHash]);
    expect(stockByBranchSku.get(stockKey(WH_THU_DUC_ID, SKU_SILK_S))).toBe(4);

    const strikeAfter2 = await pgClient.query<{
      no_show_count_30d: number;
      blocked_until: string | Date | null;
    }>(`SELECT * FROM in_store_reservation_strikes WHERE phone_hash = $1`, [
      expectedPhoneHash,
    ]);
    expect(strikeAfter2.rows[0]?.no_show_count_30d).toBe(2);
    const expectedBlockedUntilMs = sweep2At.getTime() + 7 * 86_400_000;
    const actualBlockedUntilMs = Date.parse(
      strikeAfter2.rows[0]?.blocked_until instanceof Date
        ? strikeAfter2.rows[0].blocked_until.toISOString()
        : String(strikeAfter2.rows[0]?.blocked_until),
    );
    expect(actualBlockedUntilMs).toBe(expectedBlockedUntilMs);

    // Day +3 inside 7-day block -> MUST reject with NO_SHOW_TEMP_BLOCKED
    currentNowMs += 3 * 86_400_000;
    await expect(
      service.createInStoreReservation({
        pickupWarehouseId: WH_THU_DUC_ID,
        customerName: 'Khách No-Show 2 Lần',
        customerPhone: phone,
        items: [{ skuId: SKU_LINEN_M, qty: 1 }],
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof InStoreReservationAntiHoardException &&
        err.violationCode === InStoreReservationErrorCode.NO_SHOW_TEMP_BLOCKED,
    );

    // Day +8 (past 7-day block) -> allowed again!
    currentNowMs += 5 * 86_400_000;
    const rsv3 = await service.createInStoreReservation({
      pickupWarehouseId: WH_THU_DUC_ID,
      customerName: 'Khách Hết Hạn Khóa',
      customerPhone: phone,
      items: [{ skuId: SKU_LINEN_M, qty: 1 }],
    });
    expect(rsv3.reservationStatus).toBe(InStoreReservationStatus.HOLDING);
  });

  it('compensates by calling releaseShowroomStock when DB insert fails after stock hold', async () => {
    const failingDb = {
      query: pgClient.query.bind(pgClient),
      exec: pgClient.exec.bind(pgClient),
      transaction: vi.fn(async () => {
        throw new Error('Simulated PostgreSQL serialization/write failure');
      }),
      isReady: () => true,
    } as unknown as OrderDbService;

    const failingService = new InStoreReservationService(
      testConfig,
      failingDb,
      undefined,
      mqStub,
      {
        showroomStockClient: mockShowroomStockClient,
        catalogSkuResolver: async (skuIds) => {
          const map = new Map<string, ReservationCatalogSkuInfo>();
          for (const id of skuIds) {
            if (CATALOG_FIXTURES[id]) {
              map.set(id, CATALOG_FIXTURES[id]!);
            }
          }
          return map;
        },
        flashSaleSkuResolver: async () => new Set(),
        nowFn: () => new Date(currentNowMs),
      },
    );

    const stockBefore = stockByBranchSku.get(stockKey(WH_THU_DUC_ID, SKU_LINEN_M));
    expect(stockBefore).toBe(6);

    await expect(
      failingService.createInStoreReservation({
        pickupWarehouseId: WH_THU_DUC_ID,
        customerName: 'Khách Lỗi DB',
        customerPhone: '0909123999',
        items: [{ skuId: SKU_LINEN_M, qty: 2 }],
      }),
    ).rejects.toThrow('Simulated PostgreSQL serialization/write failure');

    expect(holdCalls).toHaveLength(1);
    expect(releaseCalls).toHaveLength(1);
    expect(releaseCalls[0]).toMatchObject({
      warehouseId: WH_THU_DUC_ID,
      reservationRef: holdCalls[0]?.reservationRef,
      reason: 'COMPENSATION_DB_INSERT_FAILED',
      items: [{ skuId: SKU_LINEN_M, quantity: 2 }],
    });
    // Stock restored cleanly to original level
    expect(stockByBranchSku.get(stockKey(WH_THU_DUC_ID, SKU_LINEN_M))).toBe(6);
  });

  it('HTTP controller enforces x-internal-service-secret and serves all 6 internal endpoints with server-side pagination', async () => {
    const secretHeaders = { 'x-internal-service-secret': TEST_INTERNAL_SECRET };

    // 1. Missing internal secret -> 403 FORBIDDEN
    const forbidden = await httpJson<ApiResponse<unknown>>(
      `${baseUrl}/internal/reservations/in-store`,
      { method: 'GET' },
    );
    expect(forbidden.status).toBe(403);

    // 2. POST /internal/reservations/in-store (201)
    const createRes1 = await httpJson<ApiResponse<InStoreReservationResponse>>(
      `${baseUrl}/internal/reservations/in-store`,
      {
        method: 'POST',
        headers: {
          ...secretHeaders,
          'Idempotency-Key': 'idem-http-rsv-1',
        },
        body: {
          pickupWarehouseId: WH_THU_DUC_ID,
          reservationChannel: O2OInteractionChannel.WEB_STOREFRONT,
          customerName: 'Nguyễn Bảo Châu',
          customerPhone: '0912345678',
          holdHours: 24,
          items: [{ skuId: SKU_LINEN_M, qty: 1 }],
        },
      },
    );
    expect(createRes1.status).toBe(201);
    const created1 = InStoreReservationResponseSchema.parse(createRes1.body.data);

    // Idempotent replay with same Idempotency-Key returns exact same orderCode without extra hold
    const createRes1Replay = await httpJson<ApiResponse<InStoreReservationResponse>>(
      `${baseUrl}/internal/reservations/in-store`,
      {
        method: 'POST',
        headers: {
          ...secretHeaders,
          'Idempotency-Key': 'idem-http-rsv-1',
        },
        body: {
          pickupWarehouseId: WH_THU_DUC_ID,
          reservationChannel: O2OInteractionChannel.WEB_STOREFRONT,
          customerName: 'Nguyễn Bảo Châu',
          customerPhone: '0912345678',
          holdHours: 24,
          items: [{ skuId: SKU_LINEN_M, qty: 1 }],
        },
      },
    );
    expect(createRes1Replay.body.data?.orderCode).toBe(created1.orderCode);
    expect(holdCalls).toHaveLength(1);

    // Create 2nd reservation at Quan 1
    currentNowMs += 60_000;
    const createRes2 = await httpJson<ApiResponse<InStoreReservationResponse>>(
      `${baseUrl}/internal/reservations/in-store`,
      {
        method: 'POST',
        headers: { 'x-internal-secret': TEST_INTERNAL_SECRET }, // compat header also works
        body: {
          pickupWarehouseId: WH_QUAN_1_ID,
          reservationChannel: O2OInteractionChannel.FACEBOOK_MESSENGER,
          customerName: 'Trần Phương Linh',
          customerPhone: '0912345679',
          holdHours: 6,
          items: [{ skuId: SKU_LINEN_M, qty: 1 }],
        },
      },
    );
    expect(createRes2.status).toBe(201);
    const created2 = InStoreReservationResponseSchema.parse(createRes2.body.data);

    // 3. GET /internal/reservations/in-store with server-side pagination & filters
    const listPage1 = await httpJson<ApiResponse<ListInStoreReservationsResult>>(
      `${baseUrl}/internal/reservations/in-store?page=1&limit=1`,
      { method: 'GET', headers: secretHeaders },
    );
    expect(listPage1.status).toBe(200);
    expect(listPage1.body.data?.total).toBe(2);
    expect(listPage1.body.data?.totalPages).toBe(2);
    expect(listPage1.body.data?.items).toHaveLength(1);
    expect(listPage1.body.data?.items[0]?.orderCode).toBe(created2.orderCode);

    const listByWarehouse = await httpJson<ApiResponse<ListInStoreReservationsResult>>(
      `${baseUrl}/internal/reservations/in-store?pickupWarehouseId=${WH_THU_DUC_ID}&search=Châu`,
      { method: 'GET', headers: secretHeaders },
    );
    expect(listByWarehouse.status).toBe(200);
    expect(listByWarehouse.body.data?.total).toBe(1);
    expect(listByWarehouse.body.data?.items[0]?.orderCode).toBe(created1.orderCode);

    // 4. GET /internal/reservations/in-store/:orderCode — fail-closed without owner/phone, succeeds with matching phone
    const unauthDetail = await httpJson<ApiResponse<InStoreReservationResponse>>(
      `${baseUrl}/internal/reservations/in-store/${created1.orderCode}`,
      { method: 'GET', headers: secretHeaders },
    );
    expect([401, 403]).toContain(unauthDetail.status);

    const detail = await httpJson<ApiResponse<InStoreReservationResponse>>(
      `${baseUrl}/internal/reservations/in-store/${created1.orderCode}?customerPhone=0912345678`,
      { method: 'GET', headers: secretHeaders },
    );
    expect(detail.status).toBe(200);
    expect(detail.body.data?.orderCode).toBe(created1.orderCode);

    // 5. POST /internal/reservations/in-store/:orderCode/check-in
    const checkInRes = await httpJson<ApiResponse<InStoreReservationResponse>>(
      `${baseUrl}/internal/reservations/in-store/${created1.orderCode}/check-in`,
      {
        method: 'POST',
        headers: secretHeaders,
        body: { staffEmail: 'pos@tryvibe.vn' },
      },
    );
    expect(checkInRes.status).toBe(200);
    expect(checkInRes.body.data?.reservationStatus).toBe(
      InStoreReservationStatus.CHECKED_IN,
    );

    // 6. POST /internal/reservations/in-store/sweep-expired (after created2 expires)
    const sweepRes = await httpJson<ApiResponse<ReleaseExpiredReservationsResult>>(
      `${baseUrl}/internal/reservations/in-store/sweep-expired`,
      {
        method: 'POST',
        headers: secretHeaders,
        body: { now: new Date(currentNowMs + 7 * 3_600_000).toISOString() },
      },
    );
    expect(sweepRes.status).toBe(200);
    expect(sweepRes.body.data?.expiredCount).toBe(1);
    expect(sweepRes.body.data?.expiredOrderCodes).toEqual([created2.orderCode]);

    // 7. POST /internal/reservations/in-store/:orderCode/cancel on a fresh reservation
    const createRes3 = await httpJson<ApiResponse<InStoreReservationResponse>>(
      `${baseUrl}/internal/reservations/in-store`,
      {
        method: 'POST',
        headers: secretHeaders,
        body: {
          pickupWarehouseId: WH_THU_DUC_ID,
          customerName: 'Vũ Khánh Linh',
          customerPhone: '0912345680',
          items: [{ skuId: SKU_SILK_S, qty: 1 }],
        },
      },
    );
    const created3 = InStoreReservationResponseSchema.parse(createRes3.body.data);
    // Fail-closed cancel: omitted customerPhone MUST return 401/403 and keep HOLDING
    const unauthCancelRes = await httpJson<ApiResponse<InStoreReservationResponse>>(
      `${baseUrl}/internal/reservations/in-store/${created3.orderCode}/cancel`,
      {
        method: 'POST',
        headers: secretHeaders,
        body: { reason: 'Attempt without phone proof' },
      },
    );
    expect([401, 403]).toContain(unauthCancelRes.status);

    const cancelRes = await httpJson<ApiResponse<InStoreReservationResponse>>(
      `${baseUrl}/internal/reservations/in-store/${created3.orderCode}/cancel`,
      {
        method: 'POST',
        headers: secretHeaders,
        body: {
          customerPhone: '0912345680',
          reason: 'Đổi lịch hẹn sang tuần sau',
        },
      },
    );
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body.data?.reservationStatus).toBe(
      InStoreReservationStatus.CANCELLED_BY_CUSTOMER,
    );

    // 8. Verify ReservationExpiryWorker stays disabled in test env & cleans up properly on start/stop
    expect(worker.isRunning()).toBe(false);
    worker.start(60_000);
    expect(worker.isRunning()).toBe(true);
    worker.onModuleDestroy();
    expect(worker.isRunning()).toBe(false);
  });

  it('createHttpShowroomStockClient propagates HTTP 400 VALIDATION_ERROR (e.g. INVALID_SHOWROOM_WAREHOUSE) cleanly for both holdShowroomStock and releaseShowroomStock', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const httpClient = createHttpShowroomStockClient({
      ...testConfig,
      upstreams: {
        ...testConfig.upstreams,
        inventoryServiceUrl: 'http://inventory.test.local:4004',
      },
    });

    try {
      // 1. holdShowroomStock returns 400 VALIDATION_ERROR with INVALID_SHOWROOM_WAREHOUSE -> propagates 400 (NOT 502)
      fetchSpy.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: false,
            data: null,
            error: {
              code: ErrorCode.VALIDATION_ERROR,
              message: 'Chi nhánh không phải showroom công khai hoặc đã ngừng hoạt động.',
              details: {
                violationCode:
                  InStoreReservationAntiHoardViolationCode.INVALID_SHOWROOM_WAREHOUSE,
                warehouseId: WH_THU_DUC_ID,
              },
            },
          }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        ),
      );

      let caughtHoldErr: unknown;
      try {
        await httpClient.holdShowroomStock({
          warehouseId: WH_THU_DUC_ID,
          items: [{ skuId: SKU_LINEN_M, quantity: 1 }],
          minBranchAvailableQty: 2,
          reservationRef: 'ORD-RSV-20261224-400TST',
        });
      } catch (err: unknown) {
        caughtHoldErr = err;
      }

      expect(caughtHoldErr).toBeInstanceOf(ApiDomainException);
      const holdDomainErr = caughtHoldErr as ApiDomainException;
      expect(holdDomainErr.getStatus()).toBe(400);
      expect(holdDomainErr.code).toBe(ErrorCode.VALIDATION_ERROR);
      expect(holdDomainErr.details).toMatchObject({
        violationCode:
          InStoreReservationAntiHoardViolationCode.INVALID_SHOWROOM_WAREHOUSE,
        warehouseId: WH_THU_DUC_ID,
      });

      // 2. releaseShowroomStock returns 400 VALIDATION_ERROR -> propagates 400 (NOT 502)
      fetchSpy.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: false,
            data: null,
            error: {
              code: ErrorCode.VALIDATION_ERROR,
              message: 'Tham số giải phóng tồn kho showroom không hợp lệ.',
              details: { field: 'warehouseId' },
            },
          }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        ),
      );

      let caughtReleaseErr: unknown;
      try {
        await httpClient.releaseShowroomStock({
          warehouseId: WH_THU_DUC_ID,
          items: [{ skuId: SKU_LINEN_M, quantity: 1 }],
          reservationRef: 'ORD-RSV-20261224-400TST',
          reason: 'CANCELLED_BY_CUSTOMER',
        });
      } catch (err: unknown) {
        caughtReleaseErr = err;
      }

      expect(caughtReleaseErr).toBeInstanceOf(ApiDomainException);
      const releaseDomainErr = caughtReleaseErr as ApiDomainException;
      expect(releaseDomainErr.getStatus()).toBe(400);
      expect(releaseDomainErr.code).toBe(ErrorCode.VALIDATION_ERROR);
      expect(releaseDomainErr.details).toMatchObject({ field: 'warehouseId' });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('Phase B O2O Loop Closure: releases CHECKED_IN reservations without 409 trap and converts HOLDING/CHECKED_IN reservations to COMPLETED POS sales via /internal/showrooms/reservations/:orderCode/complete-pos', async () => {
    const secretHeaders = { 'x-internal-service-secret': TEST_INTERNAL_SECRET };

    // 1. Create -> Check-In -> Release from CHECKED_IN via /internal/showrooms/reservations/:orderCode/release
    const createCheckedInRelease = await httpJson<ApiResponse<InStoreReservationResponse>>(
      `${baseUrl}/internal/showrooms/reservations`,
      {
        method: 'POST',
        headers: secretHeaders,
        body: {
          pickupWarehouseId: WH_THU_DUC_ID,
          customerName: 'Lê Hoàng Mai',
          customerPhone: '0911222333',
          items: [{ skuId: SKU_LINEN_M, qty: 2 }],
        },
      },
    );
    expect(createCheckedInRelease.status).toBe(201);
    const code1 = createCheckedInRelease.body.data!.orderCode;
    expect(stockByBranchSku.get(stockKey(WH_THU_DUC_ID, SKU_LINEN_M))).toBe(4);

    const chk1 = await httpJson<ApiResponse<InStoreReservationResponse>>(
      `${baseUrl}/internal/showrooms/reservations/${code1}/check-in`,
      {
        method: 'POST',
        headers: secretHeaders,
        body: { staffEmail: 'showroom-td@tryvibe.vn' },
      },
    );
    expect(chk1.status).toBe(200);
    expect(chk1.body.data?.reservationStatus).toBe(InStoreReservationStatus.CHECKED_IN);

    const rel1 = await httpJson<ApiResponse<InStoreReservationResponse>>(
      `${baseUrl}/internal/showrooms/reservations/${code1}/release`,
      {
        method: 'POST',
        headers: secretHeaders,
        body: { reason: 'Khách thử đồ nhưng không vừa form', actorId: 'showroom-td@tryvibe.vn' },
      },
    );
    expect(rel1.status).toBe(200);
    expect(rel1.body.data?.reservationStatus).toBe(
      InStoreReservationStatus.CANCELLED_BY_CUSTOMER,
    );
    // Stock restored 4 -> 6 cleanly!
    expect(stockByBranchSku.get(stockKey(WH_THU_DUC_ID, SKU_LINEN_M))).toBe(6);

    // 2. Create -> Check-In -> Complete POS sale (VIETQR) -> COMPLETED with FIFO batch code, COGS snapshot, Soft Receipt flag & 0 double stock deduction
    const createPos = await httpJson<ApiResponse<InStoreReservationResponse>>(
      `${baseUrl}/internal/showrooms/reservations`,
      {
        method: 'POST',
        headers: secretHeaders,
        body: {
          pickupWarehouseId: WH_THU_DUC_ID,
          customerName: 'Trần Minh Quân',
          customerPhone: '0911444555',
          items: [{ skuId: SKU_SILK_S, qty: 1 }],
        },
      },
    );
    expect(createPos.status).toBe(201);
    const codePos = createPos.body.data!.orderCode;
    const stockAfterHold = stockByBranchSku.get(stockKey(WH_THU_DUC_ID, SKU_SILK_S));
    expect(stockAfterHold).toBe(3);

    await httpJson<ApiResponse<InStoreReservationResponse>>(
      `${baseUrl}/internal/showrooms/reservations/${codePos}/check-in`,
      {
        method: 'POST',
        headers: secretHeaders,
        body: { staffEmail: 'cashier-td@tryvibe.vn' },
      },
    );

    const posComplete = await httpJson<ApiResponse<CompletePosReservationResult>>(
      `${baseUrl}/internal/showrooms/reservations/${codePos}/complete-pos`,
      {
        method: 'POST',
        headers: secretHeaders,
        body: {
          paymentMethod: 'VIETQR',
          actorId: 'cashier-td@tryvibe.vn',
          note: 'Khách quét QR tại quầy Thảo Điền',
        },
      },
    );
    expect(posComplete.status).toBe(200);
    expect(posComplete.body.data).toMatchObject({
      orderCode: codePos,
      status: OrderStatus.COMPLETED,
      paymentMethod: 'VIETQR',
      hasSoftReceipt: true,
      totalCogsVnd: 410_000,
      idempotentReplay: false,
    });
    expect(posComplete.body.data?.items[0]).toMatchObject({
      skuId: SKU_SILK_S,
      supplierBatchCode: 'LOT-FIFO-TD-2026',
      unitCostSnapshotVnd: 410_000,
      cogsTotalVnd: 410_000,
    });
    // Zero double stock deduction (stays 3, NOT deducted again!)
    expect(stockByBranchSku.get(stockKey(WH_THU_DUC_ID, SKU_SILK_S))).toBe(3);

    // 3. Replaying /complete-pos is 100% idempotent
    const posReplay = await httpJson<ApiResponse<CompletePosReservationResult>>(
      `${baseUrl}/internal/showrooms/reservations/${codePos}/complete-pos`,
      {
        method: 'POST',
        headers: secretHeaders,
        body: { paymentMethod: 'VIETQR', actorId: 'cashier-td@tryvibe.vn' },
      },
    );
    expect(posReplay.status).toBe(200);
    expect(posReplay.body.data?.idempotentReplay).toBe(true);
    expect(stockByBranchSku.get(stockKey(WH_THU_DUC_ID, SKU_SILK_S))).toBe(3);
  });
});
