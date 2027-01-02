import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  AffiliateChannelType,
  AffiliateCommissionStatus,
  BuyerVatType,
  CampaignStatus,
  CampaignType,
  EVENT_NAMES,
  parseTT78Xml,
  PaymentProvider,
  PromoBannerPlacement,
  PromoStatus,
  PromoType,
  PromotionStackingGroup,
  ReceiptType,
  validateTT78Xml,
} from '@atelier/contracts';
import {
  createIsolatedPgClient,
  ensureOutboxAndProcessedEventsSchema,
  type AtelierDbClient,
  type AtelierDbExecutor,
} from '@atelier/db-client';
import type { PaymentRedisService } from '../cache/payment-redis.service';
import type { PaymentPromoConfig } from '../config/env';
import type { PaymentDbService } from '../db/payment-db.service';
import { DocumentStorageService } from '../documents/document-storage.service';
import { OrderTaxClientService } from '../documents/order-tax-client.service';
import { SandboxLocalEInvoiceAdapter } from '../einvoice/adapters/sandbox-local.adapter';
import {
  EInvoiceProviderRegistry,
  MisaMeInvoiceAdapter,
  ViettelSInvoiceAdapter,
  VnptInvoiceAdapter,
} from '../einvoice/adapters/tvan-production.adapters';
import { EInvoiceService } from '../einvoice/einvoice.service';
import type { PaymentEventPublisherService } from '../messaging/payment-event-publisher.service';
import { PaymentMessagingLifecycleService } from '../messaging/payment-messaging.service';
import { MomoAdapter } from '../payments/adapters/momo.adapter';
import { PayOsAdapter } from '../payments/adapters/payos.adapter';
import { SePayAdapter } from '../payments/adapters/sepay.adapter';
import { VnpayAdapter } from '../payments/adapters/vnpay.adapter';
import { PaymentsService } from '../payments/payments.service';
import { PromotionsController } from '../promotions/promotions.controller';
import { PromotionsService } from '../promotions/promotions.service';
import { ReceiptsService } from '../receipts/receipts.service';
import { AffiliateAttributionService } from './affiliate-attribution.service';
import { CampaignsFlashSaleService } from './campaigns-flash-sale.service';

function createStage8Config(tmpDir: string): PaymentPromoConfig {
  return {
    serviceName: '@atelier/payment-promo',
    boundedContext: 'payment-promo',
    port: 4007,
    nodeEnv: 'test',
    corsAllowedOrigins: ['http://localhost:3000'],
    internalServiceSecret: 'test-internal',
    storefrontPublicUrl: 'http://localhost:3000',
    bffPublicUrl: 'http://localhost:4000',
    database: {
      envVar: 'PAYMENT_DATABASE_URL',
      url: 'postgresql://localhost/payment_db',
      configured: false,
      targetDatabase: 'payment_db',
      host: '127.0.0.1',
      port: 5432,
    },
    infra: {
      redisUrl: 'redis://localhost:6379',
      redisConfigured: false,
      rabbitmqUrl: 'amqp://localhost:5672',
      rabbitmqConfigured: false,
    },
    upstreams: {
      orderRmaServiceUrl: 'http://127.0.0.1:4006',
    },
    webhookSecrets: {
      VIETQR: 'vietqr-secret',
      VNPAY: 'vnpay-secret',
      MOMO: 'momo-secret',
    },
    vietqrProvider: 'sepay',
    vietqr: {
      bankBin: '970422',
      accountNo: '0000000000',
      accountName: 'TRYVIBE FASHION STORE',
    },
    sepay: {
      bankCode: 'MB',
      bankBin: '970422',
      bankName: 'MB Bank',
      accountNo: '0000000000',
      accountName: 'TRYVIBE FASHION STORE',
      orderPrefix: 'TRYVIBE',
      qrTemplate: 'compact2',
      webhookApiKey: 'sepay-test-key',
      webhookApiKeyConfigured: true,
      apiToken: '',
      apiTokenConfigured: false,
      apiBaseUrl: 'https://my.sepay.vn/userapi',
      autoPollEnabled: false,
      pollIntervalMs: 15_000,
      isLiveConfigured: false,
    },
    payos: {
      clientId: '',
      apiKey: '',
      checksumKey: 'payos-check',
      baseUrl: 'https://api-merchant.payos.vn',
      isLiveConfigured: false,
    },
    vnpay: {
      tmnCode: 'ATELIER01',
      hashSecret: 'VNPAY_TEST_SECRET',
      paymentUrl: 'https://sandbox.vnpayment.vn/paymentv2/vpcpay.html',
      apiUrl: 'https://sandbox.vnpayment.vn/merchant_webapi/api/transaction',
      returnUrl: 'http://localhost:3000/thanh-toan/ket-qua',
      isLiveConfigured: false,
      liveApiEnabled: false,
    },
    momo: {
      partnerCode: 'MOMO_TEST',
      accessKey: 'MOMO_ACCESS',
      secretKey: 'MOMO_SECRET',
      apiUrl: 'https://test-payment.momo.vn/v2/gateway/api',
      redirectUrl: 'http://localhost:3000/thanh-toan/ket-qua',
      ipnUrl: 'http://localhost:4000/bff/v1/payments/momo/ipn',
      isLiveConfigured: false,
    },
    minio: {
      endpointUrl: 'http://127.0.0.1:19999',
      accessKey: 'test',
      secretKey: 'test',
      documentsBucket: 'atelier-documents',
      localFallbackDir: path.join(tmpDir, 'docs'),
    },
    receipts: {
      hmacSecret: 'Stage8_Receipt_Hmac_Secret_2026!',
    },
    einvoice: {
      provider: 'SANDBOX_LOCAL',
      defaultVatRatePct: 8,
      defaultSymbol: '1C26TTR',
      sellerTaxCode: '0109998888',
      sellerLegalName: 'CÔNG TY TNHH THỜI TRANG TRYVIBE FASHION STORE',
      sellerAddress: 'Số 88 Phố Tràng Tiền, Hoàn Kiếm, Hà Nội',
      sellerBankAccount: '0000000000 (TRYVIBE FASHION STORE) - MB Bank',
      misa: { apiUrl: '', appId: '', taxCode: '', username: '', password: '' },
      vnpt: { apiUrl: '', account: '', acPass: '', username: '', password: '' },
      viettel: { apiUrl: '', username: '', password: '', supplierTaxCode: '' },
    },
  };
}

function createOfflineRedisStub(): PaymentRedisService {
  return {
    tryAcquireFlashCounter: vi.fn(async (_code: string, _limit: number, baseline: number) => ({
      available: false,
      allowed: true,
      count: baseline,
    })),
    releaseFlashCounter: vi.fn(async () => undefined),
    clearPromotionCaches: vi.fn(async () => 0),
    tryReserveFlashSaleItemLua: vi.fn(async (params: { baselineSold: number; baselineUserBought: number }) => ({
      available: false,
      allowed: true,
      reason: 'REDIS_UNAVAILABLE' as const,
      soldCount: params.baselineSold,
      userBoughtCount: params.baselineUserBought,
    })),
    releaseFlashSaleItemLua: vi.fn(async () => undefined),
    clearFlashSaleCounters: vi.fn(async () => 0),
  } as unknown as PaymentRedisService;
}

describe('Stage 8 (P1): Atomic Flash Sale, Voucher Engine v2, Margin Guard, Affiliate/KOL Ledger & 0₫ E-Invoice Harmony', () => {
  let dbClient: AtelierDbClient;
  let dbService: PaymentDbService;
  let redisStub: PaymentRedisService;
  let tmpRoot: string;
  let config: PaymentPromoConfig;
  let campaignsService: CampaignsFlashSaleService;
  let promotionsService: PromotionsService;
  let affiliateService: AffiliateAttributionService;
  let receiptsService: ReceiptsService;
  let einvoiceService: EInvoiceService;
  let paymentsService: PaymentsService;
  let storageService: DocumentStorageService;
  let orderTaxClient: OrderTaxClientService;

  beforeAll(async () => {
    const projectTmp = path.resolve(process.cwd(), '../../.project-data/tmp');
    fs.mkdirSync(projectTmp, { recursive: true });
    tmpRoot = fs.mkdtempSync(path.join(projectTmp, 'payment-stage8-'));
    config = createStage8Config(tmpRoot);

    dbClient = await createIsolatedPgClient({
      databaseUrl: 'postgresql://127.0.0.1:59999/payment_db_stage8_test',
      dbName: `payment_db_stage8_${Date.now()}`,
      dataDirRoot: path.join(tmpRoot, 'pgdata'),
      forcePglite: true,
    });

    const schemaSql = fs.readFileSync(path.resolve(__dirname, '../db/schema.sql'), 'utf8');
    // Execute schema.sql TWICE to prove 100% DDL idempotency
    await dbClient.exec(schemaSql);
    await dbClient.exec(schemaSql);
    await ensureOutboxAndProcessedEventsSchema(dbClient);

    dbService = {
      isReady: () => true,
      query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) =>
        dbClient.query<T>(sql, params),
      exec: (sql: string) => dbClient.exec(sql),
      transaction: <T>(fn: (tx: AtelierDbExecutor) => Promise<T>) => dbClient.transaction(fn),
    } as unknown as PaymentDbService;

    redisStub = createOfflineRedisStub();
    storageService = new DocumentStorageService(config);
    orderTaxClient = new OrderTaxClientService(config);
    receiptsService = new ReceiptsService(config, dbService, storageService, orderTaxClient);

    const sandboxAdapter = new SandboxLocalEInvoiceAdapter();
    const providerRegistry = new EInvoiceProviderRegistry(
      sandboxAdapter,
      new MisaMeInvoiceAdapter(config),
      new VnptInvoiceAdapter(config),
      new ViettelSInvoiceAdapter(config),
    );
    einvoiceService = new EInvoiceService(
      config,
      dbService,
      storageService,
      providerRegistry,
      orderTaxClient,
    );

    campaignsService = new CampaignsFlashSaleService(dbService, redisStub, config);
    promotionsService = new PromotionsService(dbService, redisStub, config);
    affiliateService = new AffiliateAttributionService(dbService, config);

    const publisherStub = {
      publishPaymentSucceeded: vi.fn(async () => false),
      publishPaymentLateDetected: vi.fn(async () => false),
    } as unknown as PaymentEventPublisherService;

    paymentsService = new PaymentsService(
      config,
      dbService,
      publisherStub,
      new PayOsAdapter(config),
      new VnpayAdapter(config),
      new MomoAdapter(config),
      new SePayAdapter(config),
      receiptsService,
      einvoiceService,
      orderTaxClient,
      affiliateService,
    );
  }, 90_000);

  afterAll(async () => {
    await dbClient?.close();
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 90_000);

  // ==========================================================================
  // DoD #1: 100 concurrent Flash Sale requests vs quota=15 -> exact 15 sold
  //         + per_user_limit + release + auto-cutoff after ends_at
  // ==========================================================================
  it('DoD #1: enforces exact 15/15 Flash Sale quota under 100 concurrent Promise.all requests (0% oversell) and cuts off after ends_at', async () => {
    const now = Date.now();
    const startsAt = new Date(now - 60_000).toISOString();
    const endsAt = new Date(now + 60 * 60 * 1000).toISOString();

    const campaign = await campaignsService.createCampaign({
      slug: 'mega-drop-autumn-2026',
      name: 'Mega Drop Thu Đông 2026',
      campaignType: CampaignType.FLASH_SALE,
      status: CampaignStatus.ACTIVE,
      targetCategorySlugs: ['dam-da-hoi', 'ao-khoac-len'],
      budgetVnd: 250_000_000,
      expectedDemandUpliftPct: 50,
      demandNotes: 'Ưu tiên chuẩn bị vải len cashmere & lụa tơ tằm trước 14 ngày.',
      startsAt,
      endsAt,
    });

    // Promo banner CRUD + active listing
    const banner = await campaignsService.createPromoBanner({
      campaignId: campaign.id,
      placement: PromoBannerPlacement.TOPBAR_ANNOUNCEMENT,
      title: 'Flash Sale Độc Quyền — Giảm Đến 40%',
      ctaLabel: 'Săn ngay',
      ctaUrl: '/khuyen-mai/mega-drop-autumn-2026',
      startsAt,
      endsAt,
    });
    const activeBanners = await campaignsService.listActivePromoBanners('TOPBAR_ANNOUNCEMENT');
    expect(activeBanners.some((b) => b.id === banner.id)).toBe(true);

    // Create Flash Sale with exact quota = 15
    const skuId = 'sku-flash-silk-dress-m';
    const flashSale = await campaignsService.createFlashSale({
      campaignId: campaign.id,
      code: 'FS_DOD1_15',
      name: 'Flash Sale Đầm Lụa Atelier',
      startsAt,
      endsAt,
      items: [
        {
          productId: 'prod-silk-dress',
          skuId,
          skuCode: 'TV-SILK-M',
          productName: 'Đầm Lụa Tơ Tằm Cao Cấp',
          regularPriceVnd: 2_500_000,
          flashPriceVnd: 1_490_000,
          flashQuota: 15,
          perUserLimit: 1,
        },
        {
          productId: 'prod-cashmere-coat',
          skuId: 'sku-flash-coat-l',
          skuCode: 'TV-COAT-L',
          productName: 'Áo Khoác Cashmere',
          regularPriceVnd: 4_200_000,
          flashPriceVnd: 2_990_000,
          flashQuota: 10,
          perUserLimit: 2,
        },
      ],
    });

    // Verify flash_sale.activated Outbox event emitted
    const outboxRes = await dbClient.query<{ event_type: string; aggregate_id: string }>(
      `SELECT event_type, aggregate_id FROM outbox_events WHERE aggregate_id = $1`,
      [flashSale.id],
    );
    expect(outboxRes.rows.some((r) => r.event_type === EVENT_NAMES.FLASH_SALE_ACTIVATED)).toBe(true);

    // Fire 100 concurrent Promise.all reservation requests against flash_quota = 15
    const attempts = Array.from({ length: 100 }, (_, idx) =>
      campaignsService.reserveFlashSale({
        flashSaleId: flashSale.id,
        skuId,
        qty: 1,
        userId: `buyer-concurrent-${idx + 1}`,
        orderId: randomUUID(),
      }),
    );

    const settled = await Promise.allSettled(attempts);
    const succeeded = settled.filter((r) => r.status === 'fulfilled');
    const failed = settled.filter((r) => r.status === 'rejected');

    expect(succeeded).toHaveLength(15);
    expect(failed).toHaveLength(85);

    // Verify DB state: exact flash_sold === 15 (0% oversell!)
    const dbItem = await dbClient.query<{ flash_sold: number; flash_quota: number }>(
      `SELECT flash_sold, flash_quota FROM flash_sale_items WHERE flash_sale_id = $1::uuid AND sku_id = $2`,
      [flashSale.id, skuId],
    );
    expect(Number(dbItem.rows[0]?.flash_sold)).toBe(15);
    expect(Number(dbItem.rows[0]?.flash_quota)).toBe(15);

    // Verify per_user_limit = 2 on second item + release restores quota
    const multiUser = 'buyer-multi-limit';
    const orderA = randomUUID();
    const orderB = randomUUID();
    const res1 = await campaignsService.reserveFlashSale({
      flashSaleId: flashSale.id,
      skuId: 'sku-flash-coat-l',
      qty: 2,
      userId: multiUser,
      orderId: orderA,
    });
    expect('reserved' in res1 && res1.reserved).toBe(true);
    await expect(
      campaignsService.reserveFlashSale({
        flashSaleId: flashSale.id,
        skuId: 'sku-flash-coat-l',
        qty: 1,
        userId: multiUser,
        orderId: orderB,
      }),
    ).rejects.toMatchObject({ status: 409 });

    const released = await campaignsService.releaseFlashSale({ orderId: orderA });
    expect(released.releasedCount).toBe(1);

    // Verify strict auto-cutoff past ends_at (returns regularPriceVnd & transitions status to ENDED)
    const afterEndsIso = new Date(new Date(endsAt).getTime() + 5_000).toISOString();
    let endedErr: unknown = null;
    try {
      await campaignsService.reserveFlashSale({
        flashSaleId: flashSale.id,
        skuId: 'sku-flash-coat-l',
        qty: 1,
        userId: 'buyer-after-end',
        orderId: randomUUID(),
        nowIso: afterEndsIso,
      });
    } catch (err) {
      endedErr = err;
    }
    expect(endedErr).toBeDefined();
    const errPayload = JSON.stringify(endedErr);
    expect(errPayload).toContain('FLASH_SALE_ENDED');
    expect(errPayload).toContain('4200000');

    const activeAfterEnd = await campaignsService.listActiveFlashSales(afterEndsIso);
    expect(activeAfterEnd.some((f) => f.id === flashSale.id)).toBe(false);

    // Explicit Stage 8.5 DoD #1 check: 30 concurrent requests against flash_quota = 5 -> exact 5 sold, 0 oversell
    const sku5 = 'sku-flash-dod1-quota5';
    const fs5 = await campaignsService.createFlashSale({
      campaignId: campaign.id,
      code: 'FS_DOD1_QUOTA5',
      name: 'Flash Sale Suất Giới Hạn 5 Chiếc',
      startsAt,
      endsAt,
      items: [
        {
          productId: 'prod-flash-5',
          skuId: sku5,
          skuCode: 'TV-FS5-S',
          productName: 'Áo Lụa Giới Hạn 5 Suất',
          regularPriceVnd: 1_900_000,
          flashPriceVnd: 1_190_000,
          flashQuota: 5,
          perUserLimit: 1,
        },
      ],
    });
    const res30 = await Promise.allSettled(
      Array.from({ length: 30 }, (_, idx) =>
        campaignsService.reserveFlashSale({
          flashSaleId: fs5.id,
          skuId: sku5,
          qty: 1,
          userId: `buyer-q5-${idx + 1}`,
          orderId: randomUUID(),
        }),
      ),
    );
    expect(res30.filter((r) => r.status === 'fulfilled')).toHaveLength(5);
    expect(res30.filter((r) => r.status === 'rejected')).toHaveLength(25);
    const dbItem5 = await dbClient.query<{ flash_sold: number; flash_quota: number }>(
      `SELECT flash_sold, flash_quota FROM flash_sale_items WHERE flash_sale_id = $1::uuid AND sku_id = $2`,
      [fs5.id, sku5],
    );
    expect(Number(dbItem5.rows[0]?.flash_sold)).toBe(5);
    expect(Number(dbItem5.rows[0]?.flash_quota)).toBe(5);
  });

  // ==========================================================================
  // Voucher Rule Engine v2: BXGY, Spend Tiers, Pools, Stacking & Margin Guard
  // ==========================================================================
  it('Voucher Engine v2: evaluates BXGY, Spend Tiers, Single-Use Pools, Loyalty Tier, Stacking & Layer-5 Margin Guard without leaking cost', async () => {
    // 1. BXGY Buy 2 Get 1 Free (cheapest eligible unit)
    await promotionsService.createPromotion({
      code: 'BXGY21',
      name: 'Mua 2 Tặng 1 Thiết Kế Thấp Nhất',
      promoType: PromoType.PERCENT,
      discountValue: 100,
      stackingGroup: PromotionStackingGroup.PRODUCT,
      ruleJsonb: {
        bxgy: { buyQty: 2, getQty: 1, getDiscountPct: 100, targetScope: 'ALL' },
      },
      status: PromoStatus.ACTIVE,
    });

    const bxgyRes = await promotionsService.evaluatePromotion({
      voucherCode: 'BXGY21',
      items: [
        { skuId: 'sku-a', unitPriceVnd: 1_500_000, qty: 1 },
        { skuId: 'sku-b', unitPriceVnd: 1_200_000, qty: 1 },
        { skuId: 'sku-c', unitPriceVnd: 800_000, qty: 1 },
      ],
    });
    expect(bxgyRes.valid).toBe(true);
    expect(bxgyRes.voucherDiscountVnd).toBe(800_000);
    expect(bxgyRes.allocatedItems.reduce((s, i) => s + i.allocatedDiscountVnd, 0)).toBe(800_000);

    // 2. Spend Tiers (2M -> -200k, 4M -> -500k)
    await promotionsService.createPromotion({
      code: 'TIER_VIP',
      name: 'Chi tiêu bậc thang',
      promoType: PromoType.FIXED,
      discountValue: 200_000,
      minLoyaltyTier: 'GOLD',
      ruleJsonb: {
        spendTiers: [
          { minSubtotalVnd: 2_000_000, discountVnd: 200_000 },
          { minSubtotalVnd: 4_000_000, discountVnd: 500_000 },
        ],
      },
      status: PromoStatus.ACTIVE,
    });

    const tierBlocked = await promotionsService.evaluatePromotion({
      voucherCode: 'TIER_VIP',
      loyaltyTier: 'SILVER',
      items: [{ skuId: 'sku-1', unitPriceVnd: 4_500_000, qty: 1 }],
    });
    expect(tierBlocked.valid).toBe(false);

    const tierGold = await promotionsService.evaluatePromotion({
      voucherCode: 'TIER_VIP',
      loyaltyTier: 'GOLD',
      items: [{ skuId: 'sku-1', unitPriceVnd: 4_500_000, qty: 1 }],
    });
    expect(tierGold.valid).toBe(true);
    expect(tierGold.voucherDiscountVnd).toBe(500_000);

    // 3. Single-use Voucher Code Pool generation, lock, duplicate block & release
    const poolPromo = await promotionsService.createPromotion({
      code: 'VIPPOOL',
      name: 'Ưu đãi VIP Dùng 1 Lần',
      promoType: PromoType.FIXED,
      discountValue: 300_000,
      budgetCapVnd: 600_000,
      isPrivate: true,
      status: PromoStatus.ACTIVE,
    });

    const publicPromos = await promotionsService.listActivePromotions();
    expect(publicPromos.some((p) => p.code === 'VIPPOOL')).toBe(false);

    const generated = await promotionsService.generateVoucherCodes(poolPromo.id, {
      count: 3,
      prefix: 'VIP26',
    });
    expect(generated.generatedCount).toBe(3);
    const oneTimeCode = generated.codes[0]!.code;

    const orderPool1 = randomUUID();
    const lock1 = await promotionsService.lockPromotion({
      voucherCode: oneTimeCode,
      orderId: orderPool1,
      userId: 'vip-user-1',
      discountVnd: 300_000,
    });
    expect(lock1.poolCode).toBe(oneTimeCode);

    // Second order attempting same single-use code MUST fail
    await expect(
      promotionsService.lockPromotion({
        voucherCode: oneTimeCode,
        orderId: randomUUID(),
        userId: 'vip-user-2',
        discountVnd: 300_000,
      }),
    ).rejects.toMatchObject({ status: 409 });

    // Release restores pool code to AVAILABLE
    const rel = await promotionsService.releasePromotion({ orderId: orderPool1 });
    expect(rel.releasedCount).toBe(1);
    const listedCodes = await promotionsService.listVoucherCodes(poolPromo.id);
    expect(listedCodes.items.find((c) => c.code === oneTimeCode)?.status).toBe('AVAILABLE');

    // 4. Controlled Stacking: EXCLUSIVE cannot stack with SHIPPING
    await promotionsService.createPromotion({
      code: 'EXCL500K',
      name: 'Mã Độc Quyền 500K',
      promoType: PromoType.FIXED,
      discountValue: 500_000,
      stackingGroup: PromotionStackingGroup.EXCLUSIVE,
      status: PromoStatus.ACTIVE,
    });
    await promotionsService.createPromotion({
      code: 'SHIPFREE',
      name: 'Freeship Tiêu Chuẩn',
      promoType: PromoType.FREESHIP,
      discountValue: 35_000,
      maxDiscountVnd: 55_000,
      stackingGroup: PromotionStackingGroup.SHIPPING,
      status: PromoStatus.ACTIVE,
    });

    const exclStack = await promotionsService.evaluatePromotion({
      voucherCode: 'EXCL500K',
      shippingPromoCode: 'SHIPFREE',
      shippingMethod: 'GHN',
      items: [{ skuId: 'sku-x', unitPriceVnd: 1_500_000, qty: 1 }],
    });
    expect(exclStack.valid).toBe(false);
    expect(exclStack.reason).toContain('EXCLUSIVE');

    // 5. Layer-5 Margin Guard blocks excessive discount WITHOUT leaking cost/WAC/profit!
    await promotionsService.createPromotion({
      code: 'DEEP40',
      name: 'Giảm sâu 40% có Margin Guard',
      promoType: PromoType.PERCENT,
      discountValue: 40,
      minMarginGuardPct: 30,
      stackingGroup: PromotionStackingGroup.PRODUCT,
      status: PromoStatus.ACTIVE,
    });

    const guardBlocked = await promotionsService.evaluatePromotion({
      voucherCode: 'DEEP40',
      items: [
        {
          skuId: 'sku-luxury-blazer',
          unitPriceVnd: 1_000_000,
          unitCostVnd: 520_000, // net=600k -> margin=13.33% < 30% -> BLOCKED!
          qty: 1,
        },
      ],
    });
    expect(guardBlocked.valid).toBe(false);
    expect(guardBlocked.marginGuardPassed).toBe(false);
    expect(guardBlocked.marginGuard.marginGuardPassed).toBe(false);
    expect(guardBlocked.marginGuard.code).toBe('MARGIN_GUARD_BLOCKED');
    expect(guardBlocked.voucherDiscountVnd).toBe(0);

    // STRICT Layer-5 check: ZERO cost/WAC/profit keys or numbers leaked!
    const guardSerialized = JSON.stringify(guardBlocked);
    expect(guardSerialized).not.toContain('520000');
    expect(guardSerialized).not.toContain('unitCost');
    expect(guardSerialized).not.toContain('wac');
    expect(guardSerialized).not.toContain('cogs');
    expect(guardSerialized).not.toContain('13.33');
  });

  // ==========================================================================
  // DoD #3: UTM + KOL01 -> PENDING -> DELIVERED+14d -> APPROVED
  //         -> Partial/Full RMA -> CLAWBACK_RMA exact VND + Self-referral block
  // ==========================================================================
  it('DoD #3: tracks UTM/KOL01 attribution, blocks self-referral, unlocks after 14 days, claws back exact VND on RMA, and feeds Layer 4 P&L', async () => {
    const kol = await affiliateService.createAffiliate({
      code: 'KOL01',
      displayName: 'Linh Chi Fashion KOL',
      userId: 'user-kol01-owner',
      email: 'linhchi@kol.vn',
      channelType: AffiliateChannelType.TIKTOK,
      socialHandle: '@linhchiatelier',
      commissionRateBps: 1000, // 10.00%
    });
    expect(kol.code).toBe('KOL01');

    // Track referral click with UTM params
    const click = await affiliateService.trackAttribution({
      utmSource: 'tiktok',
      utmMedium: 'video',
      utmCampaign: 'drop26',
      utmContent: 'reel-01',
      affiliateCode: 'KOL01',
      landingPath: '/bo-suu-tap?utm_source=tiktok&utm_campaign=drop26&ref=KOL01',
      visitorHash: 'visitor-hash-001',
    });
    expect(click.tracked).toBe(true);
    expect(click.affiliateId).toBe(kol.id);

    // Self-referral strictly blocked!
    const selfRef = await affiliateService.recordOrderCommission({
      orderId: randomUUID(),
      orderCode: 'TV-SELF-001',
      affiliateCode: 'KOL01',
      customerId: 'user-kol01-owner',
      netOrderBasisVnd: 2_000_000,
      utmSource: 'tiktok',
      utmCampaign: 'drop26',
    });
    expect(selfRef.recorded).toBe(false);
    expect(selfRef.blocked).toBe(true);
    expect(selfRef.reason).toBe('SELF_REFERRAL_BLOCKED');

    // Real customer order #1 (2,000,000 VND -> 10% = 200,000 VND PENDING)
    const orderId1 = randomUUID();
    const rec1 = await affiliateService.recordOrderCommission({
      orderId: orderId1,
      orderCode: 'TV-KOL-001',
      affiliateCode: 'KOL01',
      customerId: 'customer-real-1',
      netOrderBasisVnd: 2_000_000,
      utmSource: 'tiktok',
      utmMedium: 'video',
      utmCampaign: 'drop26',
    });
    expect(rec1.recorded).toBe(true);
    expect(rec1.commission?.status).toBe(AffiliateCommissionStatus.PENDING);
    expect(rec1.commission?.commissionVnd).toBe(200_000);

    // Verify Outbox event affiliate.commission.recorded
    const commOutbox = await dbClient.query<{ event_type: string }>(
      `SELECT event_type FROM outbox_events WHERE aggregate_id = $1`,
      [rec1.commission!.id],
    );
    expect(commOutbox.rows.some((r) => r.event_type === EVENT_NAMES.AFFILIATE_COMMISSION_RECORDED)).toBe(true);

    // Order delivered -> unlock_after_at = deliveredAt + 14 days
    const deliveredAt = new Date('2026-10-01T10:00:00.000Z');
    const deliv = await affiliateService.markOrderDelivered({
      orderId: orderId1,
      deliveredAt: deliveredAt.toISOString(),
    });
    expect(deliv.updatedCount).toBe(1);
    expect(deliv.unlockAfterAt).toBe('2026-10-15T10:00:00.000Z');

    // Day 13: MUST NOT unlock yet
    const unlockEarly = await affiliateService.unlockMaturedCommissions('2026-10-14T23:59:59.000Z');
    expect(unlockEarly.unlockedCount).toBe(0);

    // Day 14 + 1 min: unlocks to APPROVED!
    const unlockMatured = await affiliateService.unlockMaturedCommissions('2026-10-15T10:01:00.000Z');
    expect(unlockMatured.unlockedCount).toBe(1);
    expect(unlockMatured.commissionIds).toContain(rec1.commission!.id);

    // Seed a SUCCEEDED payment charge for orderId1, then fire rma.refund_approved (partial 800,000 VND)
    await dbClient.query(
      `
      INSERT INTO payment_transactions (
        id, order_id, order_code, provider, tx_type, amount_vnd,
        gateway_fee_vnd, net_settled_vnd, status, idempotency_key, signature_verified, paid_at
      )
      VALUES (
        $1::uuid, $2::uuid, 'TV-KOL-001', 'VIETQR', 'CHARGE', 2000000,
        0, 2000000, 'SUCCEEDED', $3, TRUE, NOW()
      )
      `,
      [randomUUID(), orderId1, `chg-${orderId1}`],
    );

    const rmaId1 = randomUUID();
    await paymentsService.handleRmaRefundApprovedEvent(`rma.evt:${rmaId1}`, {
      rmaId: rmaId1,
      orderId: orderId1,
      orderCode: 'TV-KOL-001',
      refundAmountVnd: 800_000,
      isPartialRefund: true,
      reason: 'Trả 1 sản phẩm không vừa size',
      approvedAt: new Date().toISOString(),
    });

    // Commission MUST transition to CLAWBACK_RMA with EXACT VND math:
    // Remaining basis = 2,000,000 - 800,000 = 1,200,000 -> 10% = 120,000 VND, clawback = 80,000 VND!
    const afterPartial = await affiliateService.listCommissions({ orderCode: 'TV-KOL-001' });
    const comm1 = afterPartial.items[0]!;
    expect(comm1.status).toBe(AffiliateCommissionStatus.CLAWBACK_RMA);
    expect(comm1.clawbackVnd).toBe(80_000);
    expect(comm1.commissionVnd).toBe(120_000);
    expect(comm1.netPayableCommissionVnd).toBe(120_000);

    // Order #2 for payout + P&L verification (1,000,000 VND -> 100,000 VND -> APPROVED -> PAID)
    const orderId2 = randomUUID();
    const rec2 = await affiliateService.recordOrderCommission({
      orderId: orderId2,
      orderCode: 'TV-KOL-002',
      affiliateCode: 'KOL01',
      customerId: 'customer-real-2',
      netOrderBasisVnd: 1_000_000,
      utmSource: 'tiktok',
      utmCampaign: 'drop26',
    });
    await affiliateService.markOrderDelivered({
      orderId: orderId2,
      deliveredAt: '2026-09-01T00:00:00.000Z',
    });
    await affiliateService.unlockMaturedCommissions('2026-09-20T00:00:00.000Z');
    const payout = await affiliateService.createPayout({
      commissionIds: [rec2.commission!.id],
      payoutBatchRef: 'BATCH-KOL-2026-10',
    });
    expect(payout.paidCount).toBe(1);
    expect(payout.totalPaidVnd).toBe(100_000);

    // Attribution Analytics ROAS/CAC
    const analytics = await affiliateService.getAttributionAnalytics({});
    expect(analytics.totalClicks).toBeGreaterThanOrEqual(1);
    expect(analytics.totalAttributedOrders).toBe(2);
    expect(analytics.totalAttributedRevenueVnd).toBe(2_200_000); // 1.2M net + 1.0M
    expect(analytics.totalCommissionVnd).toBe(220_000); // 120k + 100k
    expect(analytics.byKol.find((k) => k.key === 'KOL01')?.roas).toBe(10);

    // P&L Source & Waterfall Layer 4 includes affiliateCommissionVnd = 220,000 VND
    const pnlSource = await paymentsService.getPaymentPnlSource({});
    expect(pnlSource.affiliateCommissionVnd).toBe(220_000);
  });

  // ==========================================================================
  // DoD #4: 1 PRODUCT + 1 SHIPPING Stacking + loyaltyDiscountVnd
  //         -> EXACT 0₫ variance on Purchase Receipt & Vietnam TT 78 XML E-Invoice
  // ==========================================================================
  it('DoD #4: stacks 1 PRODUCT + 1 SHIPPING + loyaltyDiscountVnd with exact 0₫ variance on Purchase Receipt & TT 78 XML E-Invoice', async () => {
    await promotionsService.createPromotion({
      code: 'PROD10_DOD4',
      name: 'Giảm 10% Sản Phẩm Atelier',
      promoType: PromoType.PERCENT,
      discountValue: 10,
      maxDiscountVnd: 500_000,
      minOrderVnd: 500_000,
      stackingGroup: PromotionStackingGroup.PRODUCT,
      status: PromoStatus.ACTIVE,
    });

    const items = [
      {
        skuId: 'sku-dress-s',
        skuCode: 'TV-DRS-S',
        sizeCode: 'S',
        unitPriceVnd: 1_200_000,
        qty: 1,
        slot: 'DRESS',
      },
      {
        skuId: 'sku-bag-os',
        skuCode: 'TV-BAG-OS',
        sizeCode: 'OS',
        unitPriceVnd: 600_000,
        qty: 1,
        slot: 'BAG',
      },
    ];

    // Evaluate stacked 1 PRODUCT + 1 SHIPPING (SHIPFREE created earlier)
    const evalRes = await promotionsService.evaluatePromotion({
      voucherCode: 'PROD10_DOD4',
      shippingPromoCode: 'SHIPFREE',
      shippingMethod: 'GHN',
      shippingFeeVnd: 35_000,
      items,
      loyaltyPointsUsed: 150, // 150 pts = 150,000 VND (<= 20% of 1.8M)
      loyaltyDiscountVnd: 150_000,
    });

    expect(evalRes.valid).toBe(true);
    expect(evalRes.voucherCode).toBe('PROD10_DOD4');
    expect(evalRes.shippingVoucherCode).toBe('SHIPFREE');
    expect(evalRes.appliedPromotions).toHaveLength(2);
    expect(evalRes.subtotalVnd).toBe(1_800_000);
    expect(evalRes.comboDiscountVnd).toBe(90_000); // 2 slots = 5%
    expect(evalRes.voucherDiscountVnd).toBe(171_000); // 10% of 1,710,000
    expect(evalRes.shippingDiscountVnd).toBe(35_000); // GHN 35,000 -> 0
    expect(evalRes.shippingFeeVnd).toBe(0);

    const loyaltyDiscountVnd = 150_000;
    const totalItemDiscountVnd =
      evalRes.comboDiscountVnd + evalRes.voucherDiscountVnd + loyaltyDiscountVnd; // 411,000
    const customerGrandTotalVnd =
      evalRes.subtotalVnd - totalItemDiscountVnd + evalRes.shippingFeeVnd; // 1,389,000
    expect(totalItemDiscountVnd).toBe(411_000);
    expect(customerGrandTotalVnd).toBe(1_389_000);

    const orderId = randomUUID();
    const orderCode = 'TV-DOD4-2026';

    // 1. Purchase Receipt -> exact 0₫ variance
    const receipt = await receiptsService.issueReceipt({
      orderId,
      orderCode,
      receiptType: ReceiptType.PAYMENT,
      amountVnd: customerGrandTotalVnd,
      paymentMethod: PaymentProvider.VIETQR,
      buyerName: 'Nguyễn Minh Anh',
      buyerEmail: 'minhanh@tryvibe.vn',
      buyerPhone: '0909123456',
      subtotalVnd: evalRes.subtotalVnd,
      comboDiscountVnd: evalRes.comboDiscountVnd,
      voucherDiscountVnd: evalRes.voucherDiscountVnd,
      loyaltyPointsUsed: 150,
      loyaltyDiscountVnd,
      shippingDiscountVnd: evalRes.shippingDiscountVnd,
      shippingFeeVnd: evalRes.shippingFeeVnd,
      items: [
        {
          skuCode: 'TV-DRS-S',
          productName: 'Áo Sơ Mi Oxford The CEO',
          qty: 1,
          unitPriceVnd: 1_200_000,
          allocatedDiscountVnd: evalRes.allocatedItems[0]!.allocatedDiscountVnd,
          lineTotalVnd: 1_200_000 - evalRes.allocatedItems[0]!.allocatedDiscountVnd,
        },
        {
          skuCode: 'TV-BAG-OS',
          productName: 'Túi Da Mini Atelier',
          qty: 1,
          unitPriceVnd: 600_000,
          allocatedDiscountVnd: evalRes.allocatedItems[1]!.allocatedDiscountVnd,
          lineTotalVnd: 600_000 - evalRes.allocatedItems[1]!.allocatedDiscountVnd,
        },
      ],
    });
    const receiptSnap = receipt.snapshot ?? {};
    expect(receipt.amountVnd).toBe(customerGrandTotalVnd);
    expect(Number(receiptSnap.discountVnd)).toBe(totalItemDiscountVnd);
    expect(Number(receiptSnap.loyaltyDiscountVnd)).toBe(loyaltyDiscountVnd);
    expect(Number(receiptSnap.shippingDiscountVnd)).toBe(35_000);
    expect(
      Number(receiptSnap.subtotalVnd) -
        Number(receiptSnap.discountVnd) +
        Number(receiptSnap.shippingFeeVnd),
    ).toBe(customerGrandTotalVnd);

    // 2. Vietnam Circular 78 VAT E-Invoice -> exact 0₫ variance in DB AND TT 78 XML!
    const einvoice = await einvoiceService.issueForOrder({
      orderId,
      orderCode,
      paymentMethod: PaymentProvider.VIETQR,
      vatRatePct: 8,
      comboDiscountVnd: evalRes.comboDiscountVnd,
      voucherDiscountVnd: evalRes.voucherDiscountVnd,
      loyaltyDiscountVnd,
      shippingDiscountVnd: evalRes.shippingDiscountVnd,
      shippingFeeVnd: 35_000, // Even if gross shipping passed alongside shippingDiscountVnd, reconciles to 0!
      grandTotalVnd: customerGrandTotalVnd,
      buyerVatInfo: {
        buyerType: BuyerVatType.CORPORATE,
        companyName: 'CÔNG TY CỔ PHẦN THỜI TRANG SÀI GÒN',
        taxCode: '0312345678',
        fullName: 'Nguyễn Minh Anh',
        taxAddress: 'Quận 1, TP. Hồ Chí Minh',
        invoiceEmail: 'ketoan@saigonfashion.vn',
      },
      items: [
        {
          skuCode: 'TV-DRS-S',
          itemName: 'Áo Sơ Mi Oxford The CEO',
          qty: 1,
          unitPriceVnd: 1_200_000,
          allocatedDiscountVnd: evalRes.allocatedItems[0]!.allocatedDiscountVnd,
        },
        {
          skuCode: 'TV-BAG-OS',
          itemName: 'Túi Da Mini Atelier',
          qty: 1,
          unitPriceVnd: 600_000,
          allocatedDiscountVnd: evalRes.allocatedItems[1]!.allocatedDiscountVnd,
        },
      ],
    });

    expect(einvoice.grandTotalVnd).toBe(customerGrandTotalVnd);
    expect(einvoice.subtotalBeforeVatVnd + einvoice.vatAmountVnd).toBe(customerGrandTotalVnd);
    expect(einvoice.shippingFeeBeforeVatVnd).toBe(0);
    const itemsLineTotalSum = (einvoice.items ?? []).reduce((s, i) => s + i.lineTotalVnd, 0);
    const itemsDiscountSum = (einvoice.items ?? []).reduce((s, i) => s + i.discountAllocatedVnd, 0);
    expect(itemsLineTotalSum).toBe(customerGrandTotalVnd);
    expect(itemsDiscountSum).toBe(einvoice.discountTotalVnd);
    expect(einvoice.discountTotalVnd).toBeGreaterThan(0);

    // Stage 7 + Stage 8.3 bridge: verify 3-tier discount columns in einvoice_items incl. loyalty_discount_allocated_vnd
    const dbEinvItems = await dbClient.query<{
      discount_allocated_vnd: string;
      voucher_discount_allocated_vnd: string;
      combo_discount_allocated_vnd: string;
      loyalty_discount_allocated_vnd: string;
      net_amount_before_vat_vnd: string;
      vat_amount_vnd: string;
      line_total_vnd: string;
    }>(
      `SELECT discount_allocated_vnd::text, voucher_discount_allocated_vnd::text,
              combo_discount_allocated_vnd::text, loyalty_discount_allocated_vnd::text,
              net_amount_before_vat_vnd::text, vat_amount_vnd::text, line_total_vnd::text
       FROM einvoice_items WHERE einvoice_id = $1::uuid ORDER BY line_no ASC`,
      [einvoice.id],
    );
    expect(dbEinvItems.rows).toHaveLength(2);
    let totalLoyaltyAlloc = 0;
    let totalComboAlloc = 0;
    let totalVoucherAlloc = 0;
    let totalNetBeforeVat = 0;
    let totalLineVat = 0;
    for (const row of dbEinvItems.rows) {
      const v = Number(row.voucher_discount_allocated_vnd);
      const c = Number(row.combo_discount_allocated_vnd);
      const l = Number(row.loyalty_discount_allocated_vnd);
      expect(v + c + l).toBe(Number(row.discount_allocated_vnd));
      expect(Number(row.net_amount_before_vat_vnd) + Number(row.vat_amount_vnd)).toBe(
        Number(row.line_total_vnd),
      );
      totalVoucherAlloc += v;
      totalComboAlloc += c;
      totalLoyaltyAlloc += l;
      totalNetBeforeVat += Number(row.net_amount_before_vat_vnd);
      totalLineVat += Number(row.vat_amount_vnd);
    }
    expect(totalVoucherAlloc).toBeGreaterThan(0);
    expect(totalComboAlloc).toBeGreaterThan(0);
    expect(totalLoyaltyAlloc).toBeGreaterThan(0);
    expect(totalNetBeforeVat + totalLineVat).toBe(customerGrandTotalVnd);

    // Verify stored TT 78 XML parses cleanly with 0₫ variance
    const xmlDownload = await einvoiceService.getEInvoiceXml(einvoice.id);
    const xmlText = xmlDownload.xml;
    const xmlValidation = validateTT78Xml(xmlText);
    expect(xmlValidation.valid).toBe(true);
    const parsedXml = parseTT78Xml(xmlText);
    expect(parsedXml.grandTotalVnd).toBe(customerGrandTotalVnd);
    expect((parsedXml.subtotalBeforeVatVnd ?? 0) + (parsedXml.vatAmountVnd ?? 0)).toBe(
      customerGrandTotalVnd,
    );
  });

  it('audit regression: enforces Margin Guard on updateFlashSale, blocks EXCLUSIVE stacking & assigned pool theft on lockPromotion, transitions pool LOCKED->REDEEMED on settlement, and triggers affiliate delivery on shipping mappedStatus=DELIVERED', async () => {
    // 1. updateFlashSale MUST enforce Layer-5 Safe Margin Guard (0 cost/WAC leakage)
    const now = Date.now();
    const guardedFs = await campaignsService.createFlashSale({
      code: 'FS_UPD_GUARD',
      name: 'Flash Sale Guard Update Test',
      startsAt: new Date(now - 60_000).toISOString(),
      endsAt: new Date(now + 3_600_000).toISOString(),
      items: [
        {
          productId: 'prod-guard-upd',
          skuId: 'sku-guard-upd',
          regularPriceVnd: 2_000_000,
          flashPriceVnd: 1_500_000,
          unitCostVnd: 900_000, // 40% margin >= 25% -> passes
          minMarginGuardPct: 25,
          flashQuota: 5,
          perUserLimit: 1,
        },
      ],
    });
    let updateErr: unknown = null;
    try {
      await campaignsService.updateFlashSale(guardedFs.id, {
        items: [
          {
            productId: 'prod-guard-upd',
            skuId: 'sku-guard-upd',
            regularPriceVnd: 2_000_000,
            flashPriceVnd: 1_000_000,
            unitCostVnd: 900_000, // 10% margin < inherited 25% -> MUST BLOCK!
            flashQuota: 5,
            perUserLimit: 1,
          },
        ],
      });
    } catch (err) {
      updateErr = err;
    }
    expect(updateErr).toBeTruthy();
    const serializedErr = JSON.stringify(updateErr);
    expect(serializedErr).toContain('MARGIN_GUARD_BLOCKED');
    expect(serializedErr).not.toContain('900000');

    // 2. lockPromotion MUST reject EXCLUSIVE promo stacked with shippingPromoCode
    await promotionsService.createPromotion({
      code: 'EXCL_LOCK_TEST',
      name: 'Ưu đãi độc quyền test lock',
      promoType: PromoType.PERCENT,
      discountValue: 15,
      minOrderVnd: 500_000,
      stackingGroup: PromotionStackingGroup.EXCLUSIVE,
      status: PromoStatus.ACTIVE,
    });
    await expect(
      promotionsService.lockPromotion({
        voucherCode: 'EXCL_LOCK_TEST',
        shippingPromoCode: 'SHIPFREE',
        orderId: randomUUID(),
        subtotalVnd: 1_500_000,
        discountVnd: 225_000,
      }),
    ).rejects.toThrow(/EXCLUSIVE|độc quyền/i);

    // 3. Assigned personal pool code MUST block guest & other users on evaluate AND lock,
    //    and transition LOCKED -> REDEEMED upon payment settlement!
    const vipPromo = await promotionsService.createPromotion({
      code: 'VIP_POOL_PRIV',
      name: 'Pool riêng tư VIP',
      promoType: PromoType.FIXED,
      discountValue: 200_000,
      minOrderVnd: 500_000,
      isPrivate: true,
      status: PromoStatus.ACTIVE,
    });
    const genPool = await promotionsService.generateVoucherCodes(vipPromo.id, {
      count: 1,
      prefix: 'VIPONLY',
      assignedUserIds: ['user-owner-1'],
    });
    const personalCode = genPool.codes[0]!.code;

    const guestEval = await promotionsService.evaluatePromotion({
      voucherCode: personalCode,
      shippingMethod: 'GHN',
      items: [{ skuId: 's1', skuCode: 'S1', sizeCode: 'M', unitPriceVnd: 1_000_000, qty: 1 }],
    });
    expect(guestEval.valid).toBe(false);

    await expect(
      promotionsService.lockPromotion({
        voucherCode: personalCode,
        orderId: randomUUID(),
        userId: 'user-thief-2',
        subtotalVnd: 1_000_000,
        discountVnd: 200_000,
      }),
    ).rejects.toThrow(/tài khoản khác|another customer/i);

    const poolOrderId = randomUUID();
    const lockedPool = await promotionsService.lockPromotion({
      voucherCode: personalCode,
      orderId: poolOrderId,
      userId: 'user-owner-1',
      subtotalVnd: 1_000_000,
      discountVnd: 200_000,
    });
    expect(lockedPool.poolCode).toBe(personalCode);

    // Replay lock MUST still return poolCode
    const replayPool = await promotionsService.lockPromotion({
      voucherCode: personalCode,
      orderId: poolOrderId,
      userId: 'user-owner-1',
      subtotalVnd: 1_000_000,
      discountVnd: 200_000,
    });
    expect(replayPool.idempotentReplay).toBe(true);
    expect(replayPool.poolCode).toBe(personalCode);

    // Settle via COD collected -> voucher_code_pools MUST transition LOCKED -> REDEEMED!
    await paymentsService.handleOrderCodCollectedEvent(`cod-pool:${poolOrderId}`, {
      orderId: poolOrderId,
      orderCode: 'TV-POOL-001',
      amountVnd: 800_000,
      collectedAt: new Date().toISOString(),
    });
    const poolRowAfter = await dbClient.query<{ status: string }>(
      `SELECT status FROM voucher_code_pools WHERE code = $1`,
      [personalCode],
    );
    expect(poolRowAfter.rows[0]?.status).toBe('REDEEMED');

    // 4. PaymentMessagingLifecycleService MUST recognize mappedStatus='DELIVERED' on shipping.status_updated
    const msgOrderId = randomUUID();
    await affiliateService.recordOrderCommission({
      orderId: msgOrderId,
      orderCode: 'TV-KOL-MSG',
      affiliateCode: 'KOL01',
      customerId: 'customer-msg-1',
      netOrderBasisVnd: 1_500_000,
    });
    const messaging = new PaymentMessagingLifecycleService(
      config,
      dbService,
      paymentsService,
      affiliateService,
    );
    const delivRes = (await messaging.consumeDomainEvent(
      EVENT_NAMES.SHIPPING_STATUS_UPDATED,
      `ship-deliv:${msgOrderId}`,
      {
        orderId: msgOrderId,
        orderCode: 'TV-KOL-MSG',
        mappedStatus: 'DELIVERED',
        updatedAt: '2026-10-05T10:00:00.000Z',
      },
    )) as { updatedCount?: number; unlockAfterAt?: string };
    expect(delivRes.updatedCount).toBe(1);
    expect(delivRes.unlockAfterAt).toBe('2026-10-19T10:00:00.000Z');

    // 5. GET /v1/promotions/admin/:id returns single promotion DTO directly (0 ?limit=200 needed) & 404 when missing
    const promoCtrl = new PromotionsController(promotionsService, config);
    const directRes = await promoCtrl.getAdminPromotionById(vipPromo.id, {
      'x-correlation-id': 'corr-admin-promo-by-id',
      'x-internal-secret': config.internalServiceSecret,
    });
    expect(directRes.data?.id).toBe(vipPromo.id);
    expect(directRes.data?.code).toBe('VIP_POOL_PRIV');
    await expect(
      promoCtrl.getAdminPromotionById(randomUUID(), {
        'x-internal-secret': config.internalServiceSecret,
      }),
    ).rejects.toMatchObject({ status: 404 });

    // 6. Phase D (GAP-18): CSKH compensation voucher binds directly to customer's Offer Wallet & enforces user-level IDOR lock
    const cskhPromo = await promotionsService.createPromotion({
      code: 'TVCSKH-WALLET1',
      name: 'Phiếu tri ân CSKH 100K',
      description: 'Đền bù sự cố giao hàng trễ',
      discountType: 'FIXED_AMOUNT',
      discountValue: 100_000,
      minOrderVnd: 300_000,
      usageLimit: 1,
      perUserLimit: 1,
      userId: 'cskh-cust-01',
    });
    expect(cskhPromo.isPrivate).toBe(true);

    const cust1Wallet = await promotionsService.listUserOfferWallet('cskh-cust-01');
    expect(cust1Wallet.some((v) => v.code === 'TVCSKH-WALLET1' && v.status === 'AVAILABLE')).toBe(
      true,
    );

    const intruderEval = await promotionsService.evaluatePromotion({
      voucherCode: 'TVCSKH-WALLET1',
      userId: 'cskh-intruder-99',
      shippingMethod: 'GHN',
      items: [{ skuId: 's1', skuCode: 'S1', sizeCode: 'M', unitPriceVnd: 500_000, qty: 1 }],
    });
    expect(intruderEval.valid).toBe(false);
    expect(intruderEval.reason).toMatch(/tài khoản khác|another customer/i);

    const ownerEval = await promotionsService.evaluatePromotion({
      voucherCode: 'TVCSKH-WALLET1',
      userId: 'cskh-cust-01',
      shippingMethod: 'GHN',
      items: [{ skuId: 's1', skuCode: 'S1', sizeCode: 'M', unitPriceVnd: 500_000, qty: 1 }],
    });
    expect(ownerEval.valid).toBe(true);
    expect(ownerEval.voucherDiscountVnd).toBe(100_000);

    const cskhOrderId = randomUUID();
    const lockedCskh = await promotionsService.lockPromotion({
      voucherCode: 'TVCSKH-WALLET1',
      orderId: cskhOrderId,
      userId: 'cskh-cust-01',
      subtotalVnd: 500_000,
      discountVnd: 100_000,
    });
    expect(lockedCskh.poolCode).toBe('TVCSKH-WALLET1');

    // Internal /offer-wallet/mint also normalizes custom CSKH offerKind to DB-allowed CAMPAIGN cleanly
    const mintedCskh = await promotionsService.mintOfferWalletVoucher({
      userId: 'cskh-cust-02',
      offerKind: 'CSKH_COMPENSATION',
      preferredCode: 'TVCSKH-MINT02',
      name: 'Phiếu CSKH Mint Trực Tiếp 80K',
      discountAmountVnd: 80_000,
      minOrderVnd: 200_000,
      expiresInDays: 14,
    });
    expect(mintedCskh.idempotentReplay).toBe(false);
    expect(mintedCskh.voucher.code).toBe('TVCSKH-MINT02');
    expect(mintedCskh.voucher.offerKind).toBe('CAMPAIGN');

    const cust2Wallet = await promotionsService.listUserOfferWallet('cskh-cust-02');
    expect(cust2Wallet.some((v) => v.code === 'TVCSKH-MINT02' && v.status === 'AVAILABLE')).toBe(
      true,
    );
  });
});
