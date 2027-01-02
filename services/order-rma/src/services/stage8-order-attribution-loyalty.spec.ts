import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ErrorCode,
  EVENT_NAMES,
  OrderChannel,
  OrderDtoSchema,
  OrderStatus,
  PaymentMethod,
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
import { BiPnlReportingService } from '../bi/bi-pnl-reporting.service';
import { OrderRmaService, type OrderActorContext } from './order-rma.service';

const CUSTOMER_ID = '81111111-1111-4111-8111-111111111111';
const CUSTOMER_2_ID = '81111111-1111-4111-8111-222222222222';
const STAFF_ID = '82222222-2222-4222-8222-222222222222';
const SKU_SILK = '8aaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const SKU_PANT = '8aaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const SKU_OOS = '8aaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';
const PROD_1 = '8bbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const PROD_2 = '8bbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
const PROD_3 = '8bbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3';
const VAR_1 = '8ccccccc-cccc-4ccc-8ccc-ccccccccccc1';
const VAR_2 = '8ccccccc-cccc-4ccc-8ccc-ccccccccccc2';
const VAR_3 = '8ccccccc-cccc-4ccc-8ccc-ccccccccccc3';
const WH_HN_ID = '8ddddddd-dddd-4ddd-8ddd-ddddddddddd1';

const SAMPLE_ADDRESS = {
  recipientName: 'Lê Thanh Hằng',
  phone: '0908123456',
  provinceName: 'Thành phố Hà Nội',
  districtName: 'Quận Hoàn Kiếm',
  wardName: 'Phường Tràng Tiền',
  streetLine: '28 Tràng Tiền',
  provinceCode: '01',
  districtCode: '002',
  wardCode: '00070',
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

describe('Stage 8 Order-RMA: Attribution, Loyalty + Stacked Vouchers (0 VND E-Invoice Harmony), Reorder & RMA Clawback (Real PGlite)', () => {
  let pgClient: AtelierDbClient;
  let tempRoot: string;
  let service: OrderRmaService;
  let upstreamMocks: Record<string, ReturnType<typeof vi.fn>>;
  let skuCatalog: Map<string, CatalogSkuSnapshot>;

  const customerActor: OrderActorContext = {
    userId: CUSTOMER_ID,
    actorEmail: 'hang.le@atelier.vn',
    guestSessionId: null,
    loyaltyTier: 'GOLD',
    actorRoles: ['CUSTOMER'],
    isInternal: false,
    correlationId: 's8-cust-corr',
  };

  const customer2Actor: OrderActorContext = {
    userId: CUSTOMER_2_ID,
    actorEmail: 'other.s8@atelier.vn',
    guestSessionId: null,
    loyaltyTier: 'BRONZE',
    actorRoles: ['CUSTOMER'],
    isInternal: false,
    correlationId: 's8-cust2-corr',
  };

  const adminActor: OrderActorContext = {
    userId: STAFF_ID,
    actorEmail: 'lebao01121@gmail.com',
    guestSessionId: null,
    loyaltyTier: 'DIAMOND',
    actorRoles: ['SUPER_ADMIN'],
    isInternal: false,
    correlationId: 's8-admin-corr',
  };

  beforeAll(async () => {
    tempRoot = path.resolve(
      __dirname,
      `../../../../.project-data/tmp/pglite-order-s8-${randomUUID().slice(0, 8)}`,
    );
    pgClient = await createIsolatedPgClient({
      databaseUrl: 'postgresql://localhost/order_db_s8',
      dbName: 'order_db_s8',
      dataDirRoot: tempRoot,
      forcePglite: true,
    });

    const schemaSql = fs.readFileSync(path.resolve(__dirname, '../db/schema.sql'), 'utf8');
    // Execute twice to prove 100% idempotency on existing DBs
    await pgClient.exec(schemaSql);
    await ensureOutboxAndProcessedEventsSchema(pgClient);
    await pgClient.exec(schemaSql);
    await ensureOutboxAndProcessedEventsSchema(pgClient);

    skuCatalog = new Map<string, CatalogSkuSnapshot>([
      [
        SKU_SILK,
        {
          skuId: SKU_SILK,
          skuCode: 'AT-S8-SILK-M',
          variantId: VAR_1,
          productId: PROD_1,
          productName: 'Đầm Lụa Tơ Tằm Kem Ngà',
          productSlug: 'dam-lua-kem-nga',
          colorName: 'Kem Ngà',
          colorHex: '#F3E9D7',
          sizeCode: 'M',
          basePriceVnd: 1_500_000,
          salePriceVnd: 1_500_000,
          effectivePriceVnd: 1_500_000,
          weightGrams: 400,
          inStock: true,
          isReturnable: true,
          imageUrl: 'https://cdn.tryvibe.local/dam-kem.jpg',
        },
      ],
      [
        SKU_PANT,
        {
          skuId: SKU_PANT,
          skuCode: 'AT-S8-PANT-L',
          variantId: VAR_2,
          productId: PROD_2,
          productName: 'Quần Tây Lụa Obsidian',
          productSlug: 'quan-tay-lua-obsidian',
          colorName: 'Đen Obsidian',
          colorHex: '#1C1410',
          sizeCode: 'L',
          basePriceVnd: 1_000_000,
          salePriceVnd: 1_000_000,
          effectivePriceVnd: 1_000_000,
          weightGrams: 350,
          inStock: true,
          isReturnable: true,
          imageUrl: 'https://cdn.tryvibe.local/quan-obsidian.jpg',
        },
      ],
      [
        SKU_OOS,
        {
          skuId: SKU_OOS,
          skuCode: 'AT-S8-SCARF-OS',
          variantId: VAR_3,
          productId: PROD_3,
          productName: 'Khăn Lụa Họa Tiết Heritage',
          productSlug: 'khan-lua-heritage',
          colorName: 'Vàng Đồng',
          colorHex: '#B08A4A',
          sizeCode: 'OS',
          basePriceVnd: 500_000,
          salePriceVnd: 500_000,
          effectivePriceVnd: 500_000,
          weightGrams: 120,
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
      fetchActiveFlashSalesNonFatal: vi.fn(async () => []),
      reserveFlashSaleItems: vi.fn(async () => []),
      releaseFlashSaleItemsNonFatal: vi.fn(async () => undefined),
      evaluatePromotions: vi.fn(
        async (params: {
          voucherCode: string | null;
          shippingPromoCode?: string | null;
          shippingFeeVnd: number;
          subtotalVnd: number;
        }) => {
          const voucherDiscountVnd = params.voucherCode === 'VIP200K' ? 200_000 : 0;
          const shippingDiscountVnd =
            params.shippingPromoCode === 'FREESHIP35K' ? Math.min(35_000, params.shippingFeeVnd) : 0;
          const shippingFeeVnd = Math.max(0, params.shippingFeeVnd - shippingDiscountVnd);
          return {
            reachable: true,
            valid: true,
            promotionId: params.voucherCode ? 'promo-vip-200k' : null,
            voucherCode: params.voucherCode,
            shippingPromotionId: params.shippingPromoCode ? 'promo-freeship' : null,
            shippingVoucherCode: params.shippingPromoCode ?? null,
            promoType: params.voucherCode ? 'FIXED_AMOUNT' : null,
            comboDiscountVnd: 0,
            voucherDiscountVnd,
            discountVnd: voucherDiscountVnd,
            shippingFeeVnd,
            shippingDiscountVnd,
            totalDiscountVnd: voucherDiscountVnd + shippingDiscountVnd,
            marginGuardPassed: true,
            marginGuard: { marginGuardPassed: true },
            allocatedItems: [],
            reason: null,
          };
        },
      ),
      resolvePackagingOption: vi.fn(async () => null),
      fetchCustomerCheckoutProfile: vi.fn(async (userId: string) => ({
        userId,
        email: 'hang.le@atelier.vn',
        fullName: 'Lê Thanh Hằng',
        loyaltyTier: 'GOLD',
        codTrustScore: 95,
      })),
      reserveStock: vi.fn(async ({ items }: { items: Array<{ skuId: string; qty: number }> }) => ({
        reservationId: `res-${randomUUID().slice(0, 8)}`,
        expiresAt: new Date(Date.now() + 900_000).toISOString(),
        items: items.map((i) => ({ ...i, warehouseCode: 'HN_ATELIER' })),
      })),
      commitReservation: vi.fn(async () => ({ committed: true })),
      releaseReservationNonFatal: vi.fn(async () => true),
      lockPromotion: vi.fn(async () => undefined),
      releasePromotionNonFatal: vi.fn(async () => undefined),
      redeemLoyaltyPoints: vi.fn(async ({ points }: { points: number }) => ({
        idempotentReplay: false,
        pointsDelta: -points,
        discountVnd: points * 1_000,
        availablePointsAfter: 200,
      })),
      earnLoyaltyOrderNonFatal: vi.fn(async () => undefined),
      earnLoyaltyReferralNonFatal: vi.fn(async () => undefined),
      clawbackLoyaltyRmaNonFatal: vi.fn(async () => undefined),
      recordAffiliateOrderNonFatal: vi.fn(async () => undefined),
      notifyAffiliateOrderDeliveredNonFatal: vi.fn(async () => undefined),
      clawbackAffiliateRmaNonFatal: vi.fn(async () => undefined),
      cancelAffiliateOrderNonFatal: vi.fn(async () => undefined),
      notifyOrderDeliveredNonFatal: vi.fn(async () => undefined),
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
        status: 'COMPLETED',
        amountVnd,
      })),
      outboundShip: vi.fn(
        async ({ items }: { items: Array<{ skuId: string; qty: number; orderItemId?: string }> }) => ({
          items: items.map((i) => ({
            orderItemId: i.orderItemId,
            skuId: i.skuId,
            warehouseCode: 'HN_ATELIER',
            unitCostSnapshotVnd: 500_000,
            cogsTotalVnd: 500_000 * i.qty,
            supplierBatchCode: 'BATCH-S8-01',
          })),
        }),
      ),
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

  it('persists UTM/KOL attribution, stacks PRODUCT + SHIPPING vouchers + Loyalty (1pt=1000 VND) with 0 VND variance on grandTotal & E-Invoice payload', async () => {
    // Subtotal = 1,500,000 + 1,000,000 = 2,500,000 VND
    // PRODUCT voucher VIP200K = -200,000 VND -> eligible for loyalty = 2,300,000 VND (20% cap = 460 pts)
    // SHIPPING voucher FREESHIP35K = -35,000 VND -> shippingFeeVnd = 0
    // Loyalty = 300 pts = -300,000 VND
    // Expected totalDiscountVnd = 500,000 VND; grandTotalVnd = 2,000,000 VND!
    const created = await service.createOrder(
      {
        shippingAddress: SAMPLE_ADDRESS,
        shippingMethod: ShippingMethod.GHN,
        paymentMethod: PaymentMethod.COD,
        customerEmail: 'hang.le@atelier.vn',
        promoCode: 'VIP200K',
        shippingPromoCode: 'FREESHIP35K',
        loyaltyPointsUsed: 300,
        utmSource: 'tiktok',
        utmMedium: 'kol',
        utmCampaign: 'drop26',
        utmContent: 'reel_01',
        affiliateCode: 'kol01',
        referralCode: 'TV-FRIEND1',
        landingPath: '/bo-suu-tap/he-2026?ref=KOL01',
        items: [
          { skuId: SKU_SILK, qty: 1 },
          { skuId: SKU_PANT, qty: 1 },
        ],
      },
      `s8-stacked-${randomUUID()}`,
      customerActor,
    );

    expect(OrderDtoSchema.safeParse(created).success).toBe(true);
    expect(created.utmSource).toBe('tiktok');
    expect(created.utmMedium).toBe('kol');
    expect(created.utmCampaign).toBe('drop26');
    expect(created.utmContent).toBe('reel_01');
    expect(created.affiliateCode).toBe('KOL01');
    expect(created.referralCode).toBe('TV-FRIEND1');
    expect(created.landingPath).toBe('/bo-suu-tap/he-2026?ref=KOL01');

    expect(created.subtotalVnd).toBe(2_500_000);
    expect(created.voucherDiscountVnd).toBe(200_000);
    expect(created.shippingPromoCode).toBe('FREESHIP35K');
    expect(created.shippingDiscountVnd).toBe(35_000);
    expect(created.shippingFeeVnd).toBe(0);
    expect(created.loyaltyPointsUsed).toBe(300);
    expect(created.loyaltyDiscountVnd).toBe(300_000);
    expect(created.grandTotalVnd).toBe(2_000_000);

    // B6 invariant: sizeCode MUST be forwarded to evaluatePromotions
    expect(upstreamMocks.evaluatePromotions).toHaveBeenCalledWith(
      expect.objectContaining({
        voucherCode: 'VIP200K',
        shippingPromoCode: 'FREESHIP35K',
        loyaltyTier: 'GOLD',
        items: expect.arrayContaining([
          expect.objectContaining({ skuId: SKU_SILK, sizeCode: 'M' }),
          expect.objectContaining({ skuId: SKU_PANT, sizeCode: 'L' }),
        ]),
      }),
      expect.anything(),
    );

    // Loyalty REDEEM_CHECKOUT & Affiliate PENDING record-order both triggered
    expect(upstreamMocks.redeemLoyaltyPoints).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: CUSTOMER_ID,
        points: 300,
        orderEligibleVnd: 2_300_000,
        orderCode: created.orderCode,
      }),
      expect.anything(),
    );
    expect(upstreamMocks.recordAffiliateOrderNonFatal).toHaveBeenCalledWith(
      expect.objectContaining({
        orderId: created.id,
        orderCode: created.orderCode,
        affiliateCode: 'KOL01',
        netOrderBasisVnd: 2_000_000,
        utmSource: 'tiktok',
        utmCampaign: 'drop26',
      }),
      expect.anything(),
    );

    // Stage 7 E-Invoice & Receipt 0 VND variance invariant!
    const einvoicePayload = await service.getOrderEInvoicePayload(created.orderCode);
    expect(einvoicePayload.loyaltyPointsUsed).toBe(300);
    expect(einvoicePayload.loyaltyDiscountVnd).toBe(300_000);
    expect(einvoicePayload.shippingDiscountVnd).toBe(35_000);
    expect(einvoicePayload.totalDiscountVnd).toBe(500_000); // 0 combo + 200k voucher + 300k loyalty
    const sumAllocated = einvoicePayload.items.reduce((s, it) => s + it.allocatedDiscountVnd, 0);
    const sumNetLines = einvoicePayload.items.reduce((s, it) => s + it.netLineTotalVnd, 0);
    expect(sumAllocated).toBe(einvoicePayload.totalDiscountVnd);
    expect(sumNetLines + einvoicePayload.packagingFeeVnd + einvoicePayload.shippingFeeVnd).toBe(
      einvoicePayload.grandTotalVnd,
    );

    // Deliver -> syncs Affiliate DELIVERED + 14d unlock & Notify post-delivery review
    await service.deliverOrder(created.orderCode, adminActor);
    expect(upstreamMocks.notifyAffiliateOrderDeliveredNonFatal).toHaveBeenCalledWith(
      expect.objectContaining({
        orderId: created.id,
        orderCode: created.orderCode,
      }),
      expect.anything(),
    );
    expect(upstreamMocks.notifyOrderDeliveredNonFatal).toHaveBeenCalledWith(
      expect.objectContaining({
        orderId: created.id,
        orderCode: created.orderCode,
      }),
      expect.anything(),
    );

    // Complete -> earns Loyalty EARN_ORDER + EARN_REFERRAL (first completed order!)
    await service.completeOrder(created.orderCode, {}, adminActor);
    expect(upstreamMocks.earnLoyaltyOrderNonFatal).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: CUSTOMER_ID,
        orderCode: created.orderCode,
        netPaidVnd: 2_000_000,
        idempotencyKey: `earn:order:${created.orderCode}`,
      }),
      expect.anything(),
    );
    expect(upstreamMocks.earnLoyaltyReferralNonFatal).toHaveBeenCalledWith(
      expect.objectContaining({
        referralCode: 'TV-FRIEND1',
        referredUserId: CUSTOMER_ID,
        orderCode: created.orderCode,
      }),
      expect.anything(),
    );

    // Partial RMA Refund -> enriches Outbox + triggers BOTH Loyalty CLAWBACK_RMA & Affiliate CLAWBACK_RMA!
    const pantItem = created.items.find((it) => it.skuId === SKU_PANT)!;
    const rma = await service.createRmaRequest(
      created.orderCode,
      {
        orderItemId: pantItem.id,
        qty: 1,
        type: RmaType.RETURN_REFUND,
        exchangeMode: RmaExchangeMode.STANDARD_QC,
        reasonCode: RmaReasonCode.SAI_KICH_CO_RONG,
        customerNote: 'Quần hơi rộng phần eo',
      },
      customerActor,
    );
    await service.approveRma(rma.id, {}, 's8-rma-app');
    await service.completeRmaQc(
      rma.id,
      {
        tagsIntact: true,
        unwashed: true,
        noStainsOrOdor: true,
        passed: true,
        warehouseCode: 'HN_ATELIER',
      },
      adminActor,
    );

    const outboxRes = await pgClient.query<{ payload_jsonb: Record<string, unknown> }>(
      `SELECT payload_jsonb
       FROM outbox_events
       WHERE event_name = $1 AND aggregate_id = $2
       LIMIT 1`,
      [EVENT_NAMES.RMA_REFUND_APPROVED, rma.id],
    );
    expect(outboxRes.rows).toHaveLength(1);
    const outboxPayload = outboxRes.rows[0]!.payload_jsonb;
    expect(RmaRefundApprovedPayloadSchema.safeParse(outboxPayload).success).toBe(true);
    expect(outboxPayload.affiliateCode).toBe('KOL01');
    expect(outboxPayload.loyaltyPointsUsed).toBe(300);
    expect(outboxPayload.loyaltyDiscountVnd).toBe(300_000);

    expect(upstreamMocks.clawbackLoyaltyRmaNonFatal).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: CUSTOMER_ID,
        orderCode: created.orderCode,
        rmaId: rma.id,
        refundAmountVnd: pantItem.netRefundableUnitVnd,
        orderNetTotalVnd: 2_000_000,
      }),
      expect.anything(),
    );
    expect(upstreamMocks.clawbackAffiliateRmaNonFatal).toHaveBeenCalledWith(
      expect.objectContaining({
        orderId: created.id,
        orderCode: created.orderCode,
        rmaId: rma.id,
        refundAmountVnd: pantItem.netRefundableUnitVnd,
        isFullRefund: false,
      }),
      expect.anything(),
    );
  });

  it('hard-rejects loyaltyPointsUsed > 20% of order merchandise value (400) and rolls back loyalty on payment intent failure', async () => {
    // 1,500,000 VND merchandise -> 20% cap = 300,000 VND = 300 pts; 301 pts MUST reject 400!
    await expect(
      service.createOrder(
        {
          shippingAddress: SAMPLE_ADDRESS,
          shippingMethod: ShippingMethod.GHN,
          paymentMethod: PaymentMethod.VIETQR,
          loyaltyPointsUsed: 301,
          items: [{ skuId: SKU_SILK, qty: 1 }],
        },
        `s8-overcap-${randomUUID()}`,
        customerActor,
      ),
    ).rejects.toMatchObject({
      status: 400,
      code: ErrorCode.VALIDATION_ERROR,
      details: expect.objectContaining({ code: 'LOYALTY_REDEEM_CAP_EXCEEDED' }),
    });
    expect(upstreamMocks.redeemLoyaltyPoints).not.toHaveBeenCalled();

    // Rollback check: createPaymentIntent throws -> burned points MUST be returned via clawbackLoyaltyRmaNonFatal!
    upstreamMocks.createPaymentIntent.mockRejectedValueOnce(new Error('Gateway timeout'));
    await expect(
      service.createOrder(
        {
          shippingAddress: SAMPLE_ADDRESS,
          shippingMethod: ShippingMethod.GHN,
          paymentMethod: PaymentMethod.VIETQR,
          loyaltyPointsUsed: 100,
          items: [{ skuId: SKU_SILK, qty: 1 }],
        },
        `s8-rollback-${randomUUID()}`,
        customerActor,
      ),
    ).rejects.toThrow('Gateway timeout');

    expect(upstreamMocks.clawbackLoyaltyRmaNonFatal).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: CUSTOMER_ID,
        points: 100,
        returnRedeemedPoints: true,
      }),
      expect.anything(),
    );
  });

  it('supports 1-click Reorder (separating active vs OOS items), pre-delivery cancel loyalty return, RFM metrics & Attribution ROAS summary', async () => {
    const order = await service.createOrder(
      {
        shippingAddress: SAMPLE_ADDRESS,
        shippingMethod: ShippingMethod.GHN,
        paymentMethod: PaymentMethod.VIETQR,
        loyaltyPointsUsed: 200,
        shippingPromoCode: 'FREESHIP35K',
        affiliateCode: 'KOL02',
        utmSource: 'instagram',
        utmCampaign: 'summer26',
        items: [
          { skuId: SKU_SILK, qty: 1 },
          { skuId: SKU_OOS, qty: 1 },
        ],
      },
      `s8-reorder-src-${randomUUID()}`,
      customer2Actor,
    );

    // Mark SKU_OOS out of stock & update SKU_SILK price before reorder!
    skuCatalog.set(SKU_OOS, { ...skuCatalog.get(SKU_OOS)!, inStock: false });
    skuCatalog.set(SKU_SILK, { ...skuCatalog.get(SKU_SILK)!, effectivePriceVnd: 1_650_000 });

    const reorder = await service.reorderFromOrder(order.orderCode, customer2Actor);
    expect(reorder.sourceOrderCode).toBe(order.orderCode);
    expect(reorder.items).toHaveLength(1);
    expect(reorder.items[0]).toMatchObject({
      skuId: SKU_SILK,
      qty: 1,
      originalUnitPriceVnd: 1_500_000,
      currentUnitPriceVnd: 1_650_000,
      priceChanged: true,
      inStock: true,
    });
    expect(reorder.unavailableItems).toHaveLength(1);
    expect(reorder.unavailableItems[0]).toMatchObject({
      skuId: SKU_OOS,
      reason: 'OUT_OF_STOCK',
    });

    // Customer pre-delivery cancel returns loyalty points + cancels affiliate commission!
    await service.cancelOrderByCustomer(order.orderCode, { reason: 'Đổi ý' }, customer2Actor);
    expect(upstreamMocks.clawbackLoyaltyRmaNonFatal).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: CUSTOMER_2_ID,
        orderCode: order.orderCode,
        points: 200,
        returnRedeemedPoints: true,
      }),
      expect.anything(),
    );
    expect(upstreamMocks.cancelAffiliateOrderNonFatal).toHaveBeenCalledWith(
      expect.objectContaining({
        orderCode: order.orderCode,
      }),
      expect.anything(),
    );

    // Admin POS order with attribution also persists cleanly
    const adminOrder = await service.createAdminOrder(
      {
        orderChannel: OrderChannel.SHOWROOM_POS,
        customerId: CUSTOMER_ID,
        paymentMethod: PaymentMethod.CASH,
        shippingMethod: ShippingMethod.PICKUP,
        immediateCounterHandover: true,
        utmSource: 'tiktok',
        utmCampaign: 'drop26',
        affiliateCode: 'KOL01',
        items: [{ skuId: SKU_PANT, qty: 1 }],
      },
      `s8-admin-pos-${randomUUID()}`,
      adminActor,
    );
    expect(adminOrder.affiliateCode).toBe('KOL01');
    expect(adminOrder.status).toBe(OrderStatus.COMPLETED);

    // Internal RFM metrics & Attribution Summary endpoints return accurate aggregates
    const rfmMetrics = await service.getInternalRfmMetrics();
    expect(rfmMetrics.totalCustomers).toBeGreaterThanOrEqual(1);
    const custMetric = rfmMetrics.items.find((m) => m.userId === CUSTOMER_ID);
    expect(custMetric).toBeDefined();
    expect(custMetric!.orderCount).toBe(2);
    expect(custMetric!.totalSpendVnd).toBe(3_000_000); // 2,000,000 + 1,000,000

    const attrSummary = await service.getInternalAttributionSummary();
    expect(attrSummary.totals.attributedOrders).toBe(2);
    expect(attrSummary.totals.rmaRefundVnd).toBeGreaterThan(0);
    expect(attrSummary.byUtm.find((b) => b.utmSource === 'tiktok' && b.utmCampaign === 'drop26')?.orderCount).toBe(2);
    expect(attrSummary.byAffiliate.find((b) => b.affiliateCode === 'KOL01')?.orderCount).toBe(2);
  });

  it('Stage 8 Marketing 2.0: creates KOL_SEEDING 0 VND order deducting real stock (OUTBOUND_SHIP + Moving WAC) while excluding 100% from retail GMV/BI/RFM and exposing dedicated seeding summary', async () => {
    // Capture baseline retail metrics BEFORE seeding order
    const biPnlService = new BiPnlReportingService(wrapDbService(pgClient), createTestConfig());
    await biPnlService.refreshBiDailyPnlFacts();
    const opsBefore = await service.getOrderOpsMetrics();
    const pnlBefore = await service.getPnlSourceReport({});
    const biBefore = await biPnlService.getPnlWaterfall({ refresh: false });
    const rfmBefore = await service.getInternalRfmMetrics();
    const attrBefore = await service.getInternalAttributionSummary();

    const campaignId = randomUUID();
    const kolAffiliateId = randomUUID();
    upstreamMocks.outboundShip.mockClear();

    // Create 0 VND KOL_SEEDING order with 2 SKUs (3 total units)
    const seedingOrder = await service.createKolSeedingOrder(
      {
        campaignId,
        seedingAffiliateId: kolAffiliateId,
        affiliateCode: 'KOL_SEED_01',
        customerId: CUSTOMER_ID,
        recipientName: 'KOL Minh Hằng',
        phone: '0909555666',
        shippingMethod: ShippingMethod.GHN,
        items: [
          { skuId: SKU_SILK, qty: 2 },
          { skuId: SKU_PANT, qty: 1 },
        ],
        staffNote: 'Gửi mẫu BST Thu Đông cho KOL review',
      },
      `s8-seeding-${randomUUID()}`,
      adminActor,
    );

    expect(seedingOrder.orderChannel).toBe('KOL_SEEDING');
    expect(seedingOrder.grandTotalVnd).toBe(0);
    expect(seedingOrder.subtotalVnd).toBe(0);
    expect(seedingOrder.campaignId).toBe(campaignId);
    expect(seedingOrder.seedingAffiliateId).toBe(kolAffiliateId);
    // Moving WAC from outboundShip mock = 500,000 VND/unit * 3 units = 1,500,000 VND
    expect(seedingOrder.seedingCogsVnd).toBe(1_500_000);
    expect(seedingOrder.status).toBe(OrderStatus.SHIPPED);
    expect(upstreamMocks.outboundShip).toHaveBeenCalledTimes(1);

    // Also verify createAdminOrder routes orderChannel='KOL_SEEDING' identically
    const seedingViaAdmin = await service.createAdminOrder(
      {
        orderChannel: 'KOL_SEEDING',
        campaignId,
        seedingAffiliateId: kolAffiliateId,
        affiliateCode: 'KOL_SEED_01',
        items: [{ skuId: SKU_PANT, qty: 1 }],
      },
      `s8-seeding-admin-${randomUUID()}`,
      adminActor,
    );
    expect(seedingViaAdmin.orderChannel).toBe('KOL_SEEDING');
    expect(seedingViaAdmin.grandTotalVnd).toBe(0);
    expect(seedingViaAdmin.seedingCogsVnd).toBe(500_000);

    // STRICT CHECK: Retail GMV, Ops Metrics, P&L Source, BI P&L Waterfall, RFM, and Retail Attribution MUST BE 100% UNCHANGED!
    await biPnlService.refreshBiDailyPnlFacts();
    const opsAfter = await service.getOrderOpsMetrics();
    const pnlAfter = await service.getPnlSourceReport({});
    const biAfter = await biPnlService.getPnlWaterfall({ refresh: false });
    const rfmAfter = await service.getInternalRfmMetrics();
    const attrAfter = await service.getInternalAttributionSummary();

    expect(opsAfter.totalOrders).toBe(opsBefore.totalOrders);
    expect(opsAfter.totalRevenueVnd).toBe(opsBefore.totalRevenueVnd);
    expect(pnlAfter.gmvVnd).toBe(pnlBefore.gmvVnd);
    expect(pnlAfter.validOrderCount).toBe(pnlBefore.validOrderCount);
    expect(biAfter.gmvVnd).toBe(biBefore.gmvVnd);
    expect(biAfter.totalOrders).toBe(biBefore.totalOrders);
    expect(biAfter.realizedCogsVnd).toBe(biBefore.realizedCogsVnd);
    expect(biAfter.ledgerReconciliation.reconciledZeroVariance).toBe(true);
    expect(rfmAfter.items.find((m) => m.userId === CUSTOMER_ID)?.orderCount).toBe(
      rfmBefore.items.find((m) => m.userId === CUSTOMER_ID)?.orderCount,
    );
    expect(attrAfter.totals.attributedOrders).toBe(attrBefore.totals.attributedOrders);

    // Dedicated Seeding Summary returns exact aggregated COGS & units
    const seedingSummary = await service.getKolSeedingSummary({ campaignId });
    expect(seedingSummary.totals.seedingOrderCount).toBe(2);
    expect(seedingSummary.totals.totalUnitsShipped).toBe(4);
    expect(seedingSummary.totals.totalSeedingCogsVnd).toBe(2_000_000);
    expect(seedingSummary.byCampaign[0]).toMatchObject({
      campaignId,
      seedingOrderCount: 2,
      totalUnitsShipped: 4,
      seedingCogsVnd: 2_000_000,
    });
    expect(seedingSummary.byAffiliate[0]).toMatchObject({
      seedingAffiliateId: kolAffiliateId,
      affiliateCode: 'KOL_SEED_01',
      seedingCogsVnd: 2_000_000,
    });
  });

  it('Stage 8 Marketing 2.0: performs Dual KOL Attribution via Voucher code (blocking self-referral) and 3-tier Flash Sale + Stacked Vouchers + Loyalty 0 VND E-Invoice harmony', async () => {
    const campaignId = randomUUID();
    const kolOwnerUserId = randomUUID();

    // Restore SKU prices & mock active Flash Sale + KOL-linked Voucher
    skuCatalog.set(SKU_SILK, { ...skuCatalog.get(SKU_SILK)!, effectivePriceVnd: 1_500_000, inStock: true });
    skuCatalog.set(SKU_PANT, { ...skuCatalog.get(SKU_PANT)!, effectivePriceVnd: 1_000_000, inStock: true });

    upstreamMocks.fetchActiveFlashSalesNonFatal.mockResolvedValueOnce([
      {
        flashSaleId: randomUUID(),
        skuId: SKU_SILK,
        flashPriceVnd: 1_233_000, // odd price to stress-test 0 VND rounding residual!
        regularPriceVnd: 1_500_000,
        flashQuota: 15,
        flashSold: 2,
        perUserLimit: 2,
        endsAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
    ]);
    upstreamMocks.reserveFlashSaleItems.mockResolvedValueOnce([
      {
        flashSaleId: randomUUID(),
        skuId: SKU_SILK,
        qty: 1,
        flashPriceVnd: 1_233_000,
        regularPriceVnd: 1_500_000,
      },
    ]);
    upstreamMocks.evaluatePromotions.mockResolvedValueOnce({
      reachable: true,
      valid: true,
      promotionId: 'promo-kol-han',
      campaignId,
      voucherCode: 'KOLHAN15',
      linkedAffiliateId: randomUUID(),
      affiliateCode: 'KOLHAN',
      linkedAffiliateUserId: kolOwnerUserId,
      shippingPromotionId: 'promo-ship-free',
      shippingVoucherCode: 'FREESHIP35K',
      promoType: 'FIXED_AMOUNT',
      comboDiscountVnd: 0,
      voucherDiscountVnd: 177_777, // odd discount to verify 0 VND rounding harmony
      discountVnd: 177_777,
      shippingFeeVnd: 0,
      shippingDiscountVnd: 35_000,
      totalDiscountVnd: 212_777,
      marginGuardPassed: true,
      marginGuard: { marginGuardPassed: true },
      allocatedItems: [],
      reason: null,
    });
    upstreamMocks.recordAffiliateOrderNonFatal.mockClear();

    // 1) Normal buyer WITHOUT ?ref= cookie uses KOL voucher 'KOLHAN15' + FREESHIP35K + 150 Loyalty points
    const order = await service.createOrder(
      {
        shippingAddress: SAMPLE_ADDRESS,
        shippingMethod: ShippingMethod.GHN,
        paymentMethod: PaymentMethod.COD,
        promoCode: 'KOLHAN15',
        shippingPromoCode: 'FREESHIP35K',
        loyaltyPointsUsed: 150, // 150,000 VND (well within 20% cap)
        items: [
          { skuId: SKU_SILK, qty: 1 }, // Flash price 1,233,000
          { skuId: SKU_PANT, qty: 2 }, // 2 * 1,000,000 = 2,000,000
        ],
      },
      `s8-dual-kol-${randomUUID()}`,
      customerActor,
    );

    expect(order.affiliateCode).toBe('KOLHAN');
    expect(order.campaignId).toBe(campaignId);
    expect(order.subtotalVnd).toBe(3_233_000);
    expect(order.voucherDiscountVnd).toBe(177_777);
    expect(order.loyaltyDiscountVnd).toBe(150_000);
    expect(order.shippingDiscountVnd).toBe(35_000);
    expect(order.grandTotalVnd).toBe(3_233_000 - 177_777 - 150_000);

    expect(upstreamMocks.recordAffiliateOrderNonFatal).toHaveBeenCalledWith(
      expect.objectContaining({
        orderCode: order.orderCode,
        affiliateCode: 'KOLHAN',
        campaignId,
        attributionSource: 'VOUCHER',
        voucherCode: 'KOLHAN15',
        customerId: CUSTOMER_ID,
      }),
      expect.anything(),
    );

    // Exact 0 VND E-Invoice & Receipt reconciliation across 3-tier Flash Sale + Voucher + Loyalty!
    const einv = await service.getOrderEInvoicePayload(order.orderCode);
    const sumAlloc = einv.items.reduce((s, it) => s + it.allocatedDiscountVnd, 0);
    const sumNet = einv.items.reduce((s, it) => s + it.netLineTotalVnd, 0);
    expect(sumAlloc).toBe(einv.totalDiscountVnd);
    expect(sumNet + einv.packagingFeeVnd + einv.shippingFeeVnd).toBe(einv.grandTotalVnd);

    // 2) Self-referral guard: KOL buying with their own voucher MUST NOT get affiliate_code or commission!
    upstreamMocks.evaluatePromotions.mockResolvedValueOnce({
      reachable: true,
      valid: true,
      promotionId: 'promo-kol-han',
      campaignId,
      voucherCode: 'KOLHAN15',
      linkedAffiliateId: randomUUID(),
      affiliateCode: 'KOLHAN',
      linkedAffiliateUserId: kolOwnerUserId,
      shippingPromotionId: null,
      shippingVoucherCode: null,
      promoType: 'FIXED_AMOUNT',
      comboDiscountVnd: 0,
      voucherDiscountVnd: 100_000,
      discountVnd: 100_000,
      shippingFeeVnd: 35_000,
      shippingDiscountVnd: 0,
      totalDiscountVnd: 100_000,
      marginGuardPassed: true,
      marginGuard: { marginGuardPassed: true },
      allocatedItems: [],
      reason: null,
    });
    upstreamMocks.recordAffiliateOrderNonFatal.mockClear();

    const kolSelfActor: OrderActorContext = {
      ...customerActor,
      userId: kolOwnerUserId,
      actorEmail: 'kolhan@atelier.vn',
    };
    const selfOrder = await service.createOrder(
      {
        shippingAddress: SAMPLE_ADDRESS,
        shippingMethod: ShippingMethod.GHN,
        paymentMethod: PaymentMethod.COD,
        promoCode: 'KOLHAN15',
        items: [{ skuId: SKU_PANT, qty: 1 }],
      },
      `s8-kol-self-${randomUUID()}`,
      kolSelfActor,
    );
    expect(selfOrder.affiliateCode).toBeNull();
    expect(upstreamMocks.recordAffiliateOrderNonFatal).not.toHaveBeenCalled();
  });

  it('V-07: locks auto-applied promotion (autoAppliedCode) during checkout, persists orders.voucher_code, and releases it on cancellation', async () => {
    upstreamMocks.lockPromotion.mockClear();
    upstreamMocks.releasePromotionNonFatal.mockClear();
    upstreamMocks.evaluatePromotions.mockResolvedValueOnce({
      reachable: true,
      valid: true,
      promotionId: 'promo-auto-welcome',
      campaignId: null,
      voucherCode: 'AUTO_WELCOME_100K',
      autoAppliedCode: 'AUTO_WELCOME_100K',
      linkedAffiliateId: null,
      affiliateCode: null,
      linkedAffiliateUserId: null,
      shippingPromotionId: null,
      shippingVoucherCode: null,
      promoType: 'FIXED_AMOUNT',
      comboDiscountVnd: 0,
      voucherDiscountVnd: 100_000,
      discountVnd: 100_000,
      shippingFeeVnd: 35_000,
      shippingDiscountVnd: 0,
      totalDiscountVnd: 100_000,
      marginGuardPassed: true,
      marginGuard: { marginGuardPassed: true },
      allocatedItems: [],
      reason: null,
    });

    const autoOrder = await service.createOrder(
      {
        shippingAddress: SAMPLE_ADDRESS,
        shippingMethod: ShippingMethod.GHN,
        paymentMethod: PaymentMethod.COD,
        items: [{ skuId: SKU_PANT, qty: 1 }],
      },
      `s8-auto-apply-${randomUUID()}`,
      customerActor,
    );

    expect(autoOrder.voucherCode).toBe('AUTO_WELCOME_100K');
    expect(autoOrder.voucherDiscountVnd).toBe(100_000);
    expect(upstreamMocks.lockPromotion).toHaveBeenCalledWith(
      expect.objectContaining({
        promotionId: 'promo-auto-welcome',
        voucherCode: 'AUTO_WELCOME_100K',
        orderId: autoOrder.id,
        discountVnd: 100_000,
      }),
      expect.anything(),
    );

    await service.cancelOrderByCustomer(
      autoOrder.orderCode,
      { reason: 'Đổi ý' },
      customerActor,
    );
    expect(upstreamMocks.releasePromotionNonFatal).toHaveBeenCalledWith(
      expect.objectContaining({
        voucherCode: 'AUTO_WELCOME_100K',
        orderId: autoOrder.id,
      }),
      expect.anything(),
    );
  });
});
