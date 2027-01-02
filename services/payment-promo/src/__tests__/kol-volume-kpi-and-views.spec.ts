import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AffiliateChannelType,
  KolVideoPayoutStatus,
  KolVideoPlatform,
  PromoStatus,
  PromoType,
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
import { AffiliateAttributionService } from '../marketing/affiliate-attribution.service';
import { CampaignsFlashSaleService } from '../marketing/campaigns-flash-sale.service';
import { HeroStageService } from '../marketing/hero-stage.service';
import { KolEcosystemService } from '../marketing/kol-ecosystem.service';
import {
  ANOMALY_VIEW_BOT_REASON_VI,
  FRAUD_HOLD_VELOCITY_REASON_VI,
  hashKolPortalTokenSha256,
  KolPortalAndViewsService,
} from '../marketing/kol-portal-and-views.service';
import { MarketingInternalController } from '../marketing/marketing-internal.controller';
import { verifyVietQrEmvCoCrc16 } from '../payments/payment-helpers';
import { PromotionsService } from '../promotions/promotions.service';

function createTestConfig(): PaymentPromoConfig {
  return {
    serviceName: '@atelier/payment-promo',
    boundedContext: 'payment-promo',
    port: 4007,
    nodeEnv: 'test',
    corsAllowedOrigins: ['http://localhost:3000'],
    internalServiceSecret: 'test-internal-secret-wave2c',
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
      inventoryServiceUrl: 'http://127.0.0.1:4003',
      catalogLookbookServiceUrl: 'http://127.0.0.1:4002',
      authCustomerServiceUrl: 'http://127.0.0.1:4001',
    },
    marketing: {
      previewHmacSecret: 'Wave2c_Preview_Hmac_Secret_2026!',
      socialWebhookSecret: 'Wave2c_Social_Webhook_Secret_2026!',
      metaPageId: '',
      metaPageAccessToken: '',
      ollamaBaseUrl: 'http://127.0.0.1:11434',
      ollamaModel: 'qwen2.5:7b-instruct',
    },
    webhookSecrets: {
      VIETQR: 'vietqr-secret',
      VNPAY: 'vnpay-secret',
      MOMO: 'momo-secret',
    },
    vietqrProvider: 'sepay',
    vietqr: {
      bankBin: '970422',
      accountNo: '0901234567',
      accountName: 'TRYVIBE FASHION STORE',
    },
    sepay: {
      bankCode: 'MB',
      bankBin: '970422',
      bankName: 'MB Bank',
      accountNo: '0901234567',
      accountName: 'TRYVIBE FASHION STORE',
      orderPrefix: 'TV',
      qrTemplate: 'compact2',
      webhookApiKey: 'sepay-key',
      webhookApiKeyConfigured: true,
      apiToken: '',
      apiTokenConfigured: false,
      apiBaseUrl: 'https://my.sepay.vn',
      autoPollEnabled: false,
      pollIntervalMs: 60_000,
      isLiveConfigured: true,
    },
    payos: {
      clientId: '',
      apiKey: '',
      checksumKey: '',
      baseUrl: 'https://api-merchant.payos.vn',
      isLiveConfigured: false,
    },
    vnpay: {
      tmnCode: 'TEST',
      hashSecret: 'secret',
      paymentUrl: 'https://sandbox.vnpayment.vn/paymentv2/vpcpay.html',
      apiUrl: 'https://sandbox.vnpayment.vn/merchant_webapi/api/transaction',
      returnUrl: 'http://localhost:3000/checkout/result',
      isLiveConfigured: false,
      liveApiEnabled: false,
    },
    momo: {
      partnerCode: 'MOMO',
      accessKey: 'access',
      secretKey: 'secret',
      apiUrl: 'https://test-payment.momo.vn/v2/gateway/api/create',
      redirectUrl: 'http://localhost:3000/checkout/result',
      ipnUrl: 'http://localhost:4000/webhooks/payments/momo',
      isLiveConfigured: false,
    },
  };
}

describe('Stage 2B & Stage 3: KOL Product Volume KPIs, 14d Escrow, Anti-View-Bot & SHA-256 KOL Portal', () => {
  let pg: AtelierDbClient;
  let tmpRoot: string;
  let db: PaymentDbService;
  let affiliatesService: AffiliateAttributionService;
  let promotionsService: PromotionsService;
  let kolEcosystemService: KolEcosystemService;
  let portalViewsService: KolPortalAndViewsService;
  let internalController: MarketingInternalController;

  const PRODUCT_OXFORD_ID = '31000000-0000-4000-8000-000000000101';
  const SKU_OXFORD_L_ID = '32000000-0000-4000-8000-000000000101';

  beforeAll(async () => {
    const projectTmp = path.resolve(process.cwd(), '../../.project-data/tmp');
    fs.mkdirSync(projectTmp, { recursive: true });
    tmpRoot = fs.mkdtempSync(path.join(projectTmp, 'payment-wave2c-'));

    pg = await createIsolatedPgClient({
      databaseUrl: 'postgresql://127.0.0.1:59999/payment_db_wave2c_test',
      dbName: `payment_db_wave2c_${Date.now()}`,
      dataDirRoot: path.join(tmpRoot, 'pgdata'),
      forcePglite: true,
    });
    const schemaSql = fs.readFileSync(
      path.resolve(__dirname, '../db/schema.sql'),
      'utf8',
    );
    // Execute schema twice to prove 100% DDL idempotency
    await pg.exec(schemaSql);
    await pg.exec(schemaSql);
    await ensureOutboxAndProcessedEventsSchema(pg);

    db = {
      isReady: () => true,
      query: pg.query.bind(pg),
      exec: (sql: string) => pg.exec(sql),
      transaction: <T>(fn: (tx: AtelierDbExecutor) => Promise<T>) => pg.transaction(fn),
    } as unknown as PaymentDbService;

    const redisStub = {
      isReady: () => false,
      getJson: async () => null,
      setJson: async () => undefined,
      del: async () => undefined,
      clearPromotionCaches: async () => 0,
      clearFlashSaleCounters: async () => 0,
    } as unknown as PaymentRedisService;

    const cfg = createTestConfig();
    promotionsService = new PromotionsService(db, redisStub, cfg);
    const campaignsService = new CampaignsFlashSaleService(db, redisStub, cfg);
    const heroStageService = new HeroStageService(db, cfg);
    affiliatesService = new AffiliateAttributionService(db, cfg);
    portalViewsService = new KolPortalAndViewsService(db, cfg);
    kolEcosystemService = new KolEcosystemService(
      db,
      affiliatesService,
      promotionsService,
      campaignsService,
      heroStageService,
      cfg,
    );
    internalController = new MarketingInternalController(
      heroStageService,
      campaignsService,
      promotionsService,
      kolEcosystemService,
      cfg,
    );
  }, 90_000);

  afterAll(async () => {
    await pg?.close();
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('tracks 3-source item attribution (Shortlink, Voucher, Marketplace Creator), enforces 14d escrow + RMA deduction, and blocks/unlocks buyer-velocity fraud_hold', async () => {
    const kol = await affiliatesService.createAffiliate({
      code: 'MINHANH10',
      displayName: 'Minh Anh Menswear',
      email: 'minhanh.kol@example.com',
      phone: '0909111222',
      channelType: AffiliateChannelType.TIKTOK,
      socialHandle: '@minhanh.style',
      tierLevel: 'MACRO',
      commissionRateBps: 1000, // 10%
      bankBin: '970422',
      bankName: 'MB Bank',
      bankAccountNo: '0888999777',
      bankAccountHolder: 'NGUYEN MINH ANH',
      taxCodeOrCccd: '079099001234',
      pitWithholdingEnabled: true,
    });

    await promotionsService.createPromotion({
      code: 'VOUCHER_MINHANH',
      name: 'Ưu đãi độc quyền KOL Minh Anh 10%',
      promoType: PromoType.PERCENT,
      discountValue: 10,
      maxDiscountVnd: 200_000,
      minOrderVnd: 300_000,
      usageLimit: 500,
      perUserLimit: 2,
      status: PromoStatus.ACTIVE,
      linkedAffiliateId: kol.id,
      affiliateCode: kol.code,
    });

    const contract = await portalViewsService.createKpiContract({
      affiliateId: kol.id,
      titleVi: 'Thưởng sản lượng Áo Sơ Mi Oxford The CEO',
      scopeType: 'PRODUCT',
      targetProductIds: [PRODUCT_OXFORD_ID],
      targetProductNames: ['Áo Sơ Mi Oxford Nam The CEO'],
      returnEscrowDays: 14,
      milestones: [
        { tierOrder: 1, targetSoldQty: 10, bonusVnd: 500_000, labelVi: 'Đạt 10 áo thực giao' },
        { tierOrder: 2, targetSoldQty: 20, bonusVnd: 1_200_000, labelVi: 'Đạt 20 áo thực giao' },
      ],
    });
    expect(contract.unlockedBonusVnd).toBe(0);

    // Source 1: Shortlink UTM (8 units)
    const order1Id = randomUUID();
    const rec1 = await affiliatesService.recordOrderCommission({
      orderId: order1Id,
      orderCode: 'TX-SHORTLINK-01',
      orderChannel: 'STOREFRONT',
      affiliateCode: 'MINHANH10',
      attributionSource: 'SHORTLINK_UTM',
      buyerFingerprint: 'fp_customer_a',
      netOrderBasisVnd: 3_200_000,
      items: [
        {
          orderItemId: 'item-1',
          productId: PRODUCT_OXFORD_ID,
          skuId: SKU_OXFORD_L_ID,
          skuCode: 'OXF-WHT-L',
          productName: 'Áo Sơ Mi Oxford Nam The CEO',
          qty: 8,
          unitPriceVnd: 400_000,
        },
      ],
    });
    expect(rec1.recorded).toBe(true);

    // Source 2: Voucher Code only (no affiliateCode cookie -> 7 units)
    const order2Id = randomUUID();
    const rec2 = await affiliatesService.recordOrderCommission({
      orderId: order2Id,
      orderCode: 'TX-VOUCHER-02',
      orderChannel: 'FACEBOOK_MESSENGER',
      voucherCode: 'VOUCHER_MINHANH',
      buyerFingerprint: 'fp_customer_b',
      netOrderBasisVnd: 2_800_000,
      items: [
        {
          orderItemId: 'item-2',
          productId: PRODUCT_OXFORD_ID,
          skuId: SKU_OXFORD_L_ID,
          skuCode: 'OXF-WHT-L',
          productName: 'Áo Sơ Mi Oxford Nam The CEO',
          qty: 7,
          unitPriceVnd: 400_000,
        },
      ],
    });
    expect(rec2.recorded).toBe(true);
    expect(rec2.commission?.attributionSource).toBe('VOUCHER_CODE');

    // Source 3: TikTok Shop Creator Handle (10 units, later 3 returned via RMA = 7 net -> total 8+7+7 = 22 net!)
    const order3Id = randomUUID();
    const rec3 = await affiliatesService.recordOrderCommission({
      orderId: order3Id,
      orderCode: 'TTS-CREATOR-03',
      orderChannel: 'TIKTOK_SHOP',
      externalCreatorHandle: 'minhanh.style',
      buyerFingerprint: 'fp_customer_c',
      netOrderBasisVnd: 4_000_000,
      items: [
        {
          orderItemId: 'item-3',
          productId: PRODUCT_OXFORD_ID,
          skuId: SKU_OXFORD_L_ID,
          skuCode: 'OXF-WHT-L',
          productName: 'Áo Sơ Mi Oxford Nam The CEO',
          qty: 10,
          unitPriceVnd: 400_000,
        },
      ],
    });
    expect(rec3.recorded).toBe(true);
    expect(rec3.commission?.attributionSource).toBe('MARKETPLACE_CREATOR');

    // Order 4: Pre-delivery cancelled order (5 units -> must be 100% excluded)
    const orderCancelId = randomUUID();
    await affiliatesService.recordOrderCommission({
      orderId: orderCancelId,
      orderCode: 'TX-CANCEL-04',
      orderChannel: 'STOREFRONT',
      affiliateCode: 'MINHANH10',
      buyerFingerprint: 'fp_customer_d',
      netOrderBasisVnd: 2_000_000,
      items: [
        {
          orderItemId: 'item-4',
          productId: PRODUCT_OXFORD_ID,
          skuId: SKU_OXFORD_L_ID,
          skuCode: 'OXF-WHT-L',
          productName: 'Áo Sơ Mi Oxford Nam The CEO',
          qty: 5,
          unitPriceVnd: 400_000,
        },
      ],
    });
    await affiliatesService.cancelOrderCommission({ orderId: orderCancelId });

    // Deliver orders 1, 2, 3 today -> must sit in 14-day ESCROW_HOLD (0 unlocked bonus yet!)
    const deliveredIso = new Date().toISOString();
    await affiliatesService.markOrderDelivered({ orderId: order1Id, deliveredAt: deliveredIso });
    await affiliatesService.markOrderDelivered({ orderId: order2Id, deliveredAt: deliveredIso });
    await affiliatesService.markOrderDelivered({ orderId: order3Id, deliveredAt: deliveredIso });

    // Partial RMA return of 3 units on order 3 during 14-day window
    await affiliatesService.clawbackForRmaRefund({
      orderId: order3Id,
      rmaId: randomUUID(),
      refundAmountVnd: 1_200_000,
      isFullRefund: false,
      items: [{ orderItemId: 'item-3', productId: PRODUCT_OXFORD_ID, returnedQty: 3 }],
    });

    let kpiCheck = (await portalViewsService.listKpiContracts({ affiliateId: kol.id })).items[0]!;
    expect(kpiCheck.pendingEscrowQty).toBe(22); // 8 + 7 + (10 - 3)
    expect(kpiCheck.cancelledOrRmaQty).toBe(8); // 5 cancelled + 3 RMA
    expect(kpiCheck.qualifiedNetQty).toBe(0);
    expect(kpiCheck.unlockedBonusVnd).toBe(0);

    // Anti-Fake-Order Velocity Guard: 4 rapid orders from same buyerFingerprint triggers fraud_hold!
    for (let i = 0; i < 4; i += 1) {
      await affiliatesService.recordOrderCommission({
        orderId: randomUUID(),
        orderCode: `TX-BURST-0${i + 1}`,
        orderChannel: 'STOREFRONT',
        affiliateCode: 'MINHANH10',
        buyerFingerprint: 'fp_suspicious_bot_farm',
        netOrderBasisVnd: 400_000,
        items: [
          {
            orderItemId: `burst-item-${i}`,
            productId: PRODUCT_OXFORD_ID,
            qty: 1,
            unitPriceVnd: 400_000,
          },
        ],
      });
    }

    const future15DaysIso = new Date(Date.now() + 15 * 86_400_000).toISOString();
    await affiliatesService.unlockMaturedCommissions(future15DaysIso);

    // Even after 15 days (22 qualified units), fraud_hold MUST keep unlockedBonusVnd locked at 0!
    kpiCheck = (await portalViewsService.listKpiContracts({ affiliateId: kol.id })).items[0]!;
    expect(kpiCheck.fraudHold).toBe(true);
    expect(kpiCheck.fraudHoldReasonVi).toBe(FRAUD_HOLD_VELOCITY_REASON_VI);
    expect(kpiCheck.qualifiedNetQty).toBe(22);
    expect(kpiCheck.unlockedBonusVnd).toBe(0);

    // Admin reviews & clears fraud_hold -> milestones 1 & 2 (500k + 1.2M = 1.7M) unlock immediately!
    const cleared = await portalViewsService.updateKpiContract(contract.id, {
      fraudHold: false,
    });
    expect(cleared.fraudHold).toBe(false);
    expect(cleared.fraudHoldReasonVi).toBeNull();
    expect(cleared.unlockedTiers).toEqual([1, 2]);
    expect(cleared.unlockedBonusVnd).toBe(1_700_000);
  });

  it('enforces SHA-256 KOL portal token isolation, SSRF host allowlist, 3-Gate Anti-View-Bot, and VietQR 10% PIT settlement', async () => {
    const list = await affiliatesService.listAffiliates({ search: 'MINHANH10' });
    const kol = list.items[0]!;
    expect(kol).toBeDefined();

    // Seed 8 real referral clicks for Gate 3 traffic verification
    for (let i = 0; i < 8; i += 1) {
      await affiliatesService.trackAttribution(
        {
          affiliateCode: kol.code,
          utmSource: 'tiktok',
          utmCampaign: 'oxford-ceo',
          landingPath: '/san-pham/ao-so-mi-oxford',
        },
        'Mozilla/5.0',
        null,
      );
    }

    // Issue SHA-256 magic-link token -> rawToken never stored in DB
    const issued1 = await portalViewsService.issueKolPortalToken(kol.id, {
      labelVi: 'Link gửi Zalo Minh Anh',
      expiresInDays: 30,
    });
    const dbTokenRow = await db.query<{ token_hash: string }>(
      `SELECT token_hash FROM kol_portal_tokens WHERE id = $1::uuid`,
      [issued1.tokenId],
    );
    expect(dbTokenRow.rows[0]!.token_hash).toBe(hashKolPortalTokenSha256(issued1.rawToken));
    expect(dbTokenRow.rows[0]!.token_hash).not.toBe(issued1.rawToken);

    // Re-issuing revokes token 1 automatically
    const issued2 = await portalViewsService.issueKolPortalToken(kol.id, {
      expiresInDays: 30,
    });
    await expect(
      portalViewsService.getPublicKolPortalSnapshotByToken(issued1.rawToken),
    ).rejects.toThrow();

    // Public snapshot strictly omits bank, tax/CCCD, email, phone, and buyerFingerprint
    const snapshot = await portalViewsService.getPublicKolPortalSnapshotByToken(issued2.rawToken);
    expect(snapshot.profile.code).toBe('MINHANH10');
    expect('bankAccountNo' in snapshot.profile).toBe(false);
    expect('taxCodeOrCccd' in snapshot.profile).toBe(false);
    expect('email' in snapshot.profile).toBe(false);
    expect('phone' in snapshot.profile).toBe(false);
    expect('buyerFingerprint' in (snapshot.recentItemAttributions[0] ?? {})).toBe(false);

    // Create View/Hashtag Reward Rule
    const rule = await portalViewsService.createViewRewardRule({
      titleVi: 'Thưởng lượt xem TikTok & Reels #TryVibe',
      requiredHashtags: ['#tryvibe', '#theceo'],
      minPublicDays: 7,
      minEngagementRateBps: 120, // 1.2%
      minShortlinkClicks: 5,
      maxRewardCapPerVideoVnd: 1_500_000,
      viewTiers: [
        { minViews: 10_000, rewardVnd: 300_000, labelVi: '10K lượt xem' },
        { minViews: 50_000, rewardVnd: 900_000, labelVi: '50K lượt xem' },
        { minViews: 200_000, rewardVnd: 2_500_000, labelVi: '200K lượt xem (chạm trần 1.5tr)' },
      ],
    });
    expect(rule.requiredHashtags).toEqual(['#tryvibe', '#theceo']);

    // SSRF Guard: block HTTP & non-allowlisted / internal hosts
    await expect(
      portalViewsService.submitVideoFromPortal(issued2.rawToken, {
        platform: KolVideoPlatform.TIKTOK,
        videoUrl: 'https://127.0.0.1:8080/video/123456789',
        captionText: '#tryvibe #theceo',
      }),
    ).rejects.toThrow();

    // V-06 Security Regression: Public KOL Portal MUST ignore self-reported views/likes/caption/publishedAt
    // and force PENDING_HOLD so an unverified portal caller cannot self-approve payout rewards
    const spoofedPortalVideo = await portalViewsService.submitVideoFromPortal(issued2.rawToken, {
      platform: KolVideoPlatform.TIKTOK,
      videoUrl: 'https://www.tiktok.com/@minhanh.style/video/7400000000000000099',
      captionText: 'Tự khai hashtag để gian lận #TryVibe #TheCEO',
      publishedAt: new Date(Date.now() - 14 * 86_400_000).toISOString(),
      viewsCount: 500_000,
      likesCount: 25_000,
      commentsCount: 800,
      sharesCount: 400,
    });
    expect(spoofedPortalVideo.viewsCount).toBe(0);
    expect(spoofedPortalVideo.likesCount).toBe(0);
    expect(spoofedPortalVideo.cappedViewRewardVnd).toBe(0);
    expect(spoofedPortalVideo.payoutStatus).toBe(KolVideoPayoutStatus.PENDING_HOLD);

    // Authoritative 3-Gate Evaluation & Anti-View-Bot Detection via Admin/OAuth sync path:
    // Case A: View-botted spike (80,000 views, 0 likes, 0 comments) -> ANOMALY_REVIEW!
    const botVideo = await portalViewsService.submitVideoAsAdmin({
      affiliateId: kol.id,
      platform: KolVideoPlatform.TIKTOK,
      videoUrl: 'https://www.tiktok.com/@minhanh.style/video/7400000000000000001',
      captionText: 'Phối đồ công sở chuẩn soái ca #TryVibe #TheCEO',
      publishedAt: new Date(Date.now() - 10 * 86_400_000).toISOString(),
      viewsCount: 80_000,
      likesCount: 0,
      commentsCount: 0,
      sharesCount: 0,
    });
    expect(botVideo.anomalyFlag).toBe(true);
    expect(botVideo.anomalyReasonVi).toBe(ANOMALY_VIEW_BOT_REASON_VI);
    expect(botVideo.payoutStatus).toBe(KolVideoPayoutStatus.ANOMALY_REVIEW);

    // Case B: Missing required hashtag -> PENDING_HOLD
    const missingTagVideo = await portalViewsService.submitVideoAsAdmin({
      affiliateId: kol.id,
      platform: KolVideoPlatform.INSTAGRAM_REELS,
      videoUrl: 'https://www.instagram.com/reel/C9AbCdEf123/',
      captionText: 'Áo sơ mi mặc mát cả ngày #TryVibe', // missing #theceo
      publishedAt: new Date(Date.now() - 10 * 86_400_000).toISOString(),
      viewsCount: 60_000,
      likesCount: 1800,
      commentsCount: 95,
    });
    expect(missingTagVideo.hashtagMatched).toBe(false);
    expect(missingTagVideo.payoutStatus).toBe(KolVideoPayoutStatus.PENDING_HOLD);

    // Case C: Legitimate viral video (250,000 views, 10 days public, both hashtags, healthy engagement -> capped at 1,500,000₫)
    const legitVideo = await portalViewsService.submitVideoAsAdmin({
      affiliateId: kol.id,
      platform: KolVideoPlatform.TIKTOK,
      videoUrl: 'https://www.tiktok.com/@minhanh.style/video/7400000000000000003',
      captionText: 'Sơ mi Oxford không nhăn đỉnh cao #TryVibe #TheCEO #OOTD',
      publishedAt: new Date(Date.now() - 10 * 86_400_000).toISOString(),
      viewsCount: 250_000,
      likesCount: 9500,
      commentsCount: 420,
      sharesCount: 180,
    });
    expect(legitVideo.hashtagMatched).toBe(true);
    expect(legitVideo.anomalyFlag).toBe(false);
    expect(legitVideo.calculatedViewRewardVnd).toBe(2_500_000);
    expect(legitVideo.cappedViewRewardVnd).toBe(1_500_000);
    expect(legitVideo.payoutStatus).toBe(KolVideoPayoutStatus.APPROVED_FOR_PAYOUT);

    // Automatic VietQR Settlement:
    // Approved order commissions = (3.2M * 10% = 320k) + (2.8M * 10% = 280k) = 600,000₫
    // (Order 3 had partial RMA -> status = CLAWBACK_RMA, excluded from APPROVED auto-batch)
    // Unlocked Product KPI bonus = 1,700,000₫
    // Approved Video View bonus = 1,500,000₫ (botVideo & missingTagVideo excluded!)
    // Gross = 600,000 + 1,700,000 + 1,500,000 = 3,800,000₫ (>= 2,000,000₫ -> 10% PIT = 380,000₫ -> Net = 3,420,000₫)
    const settlement = await kolEcosystemService.createSettlement({
      affiliateId: kol.id,
    });
    expect(settlement.commissionApprovedVnd).toBe(600_000);
    expect(settlement.kpiBonusVnd).toBe(1_700_000);
    expect(settlement.viewBonusVnd).toBe(1_500_000);
    expect(settlement.grossPayoutVnd).toBe(3_800_000);
    expect(settlement.pitWithholdingApplied).toBe(true);
    expect(settlement.pitTaxWithheldVnd).toBe(380_000);
    expect(settlement.netPayoutVnd).toBe(3_420_000);
    expect(settlement.vietQrPayload).toBeTruthy();
    expect(verifyVietQrEmvCoCrc16(settlement.vietQrPayload!)).toBe(true);
    expect(settlement.videoSubmissionIds).toEqual([legitVideo.id]);
    expect(settlement.kpiContractIds).toHaveLength(1);

    // Verify atomic post-settlement lock: legitVideo is SETTLED and KPI contract settledBonusVnd === unlockedBonusVnd
    const afterVideos = await portalViewsService.listVideoSubmissions({ affiliateId: kol.id });
    const settledVid = afterVideos.items.find((v) => v.id === legitVideo.id)!;
    expect(settledVid.payoutStatus).toBe(KolVideoPayoutStatus.SETTLED);
    expect(settledVid.settlementId).toBe(settlement.id);

    const afterContracts = await portalViewsService.listKpiContracts({ affiliateId: kol.id });
    expect(afterContracts.items[0]!.settledBonusVnd).toBe(1_700_000);

    // Revoke token & verify portal access is immediately cut off
    await portalViewsService.revokeKolPortalToken(kol.id, issued2.tokenId, false);
    await expect(
      portalViewsService.getPublicKolPortalSnapshotByToken(issued2.rawToken),
    ).rejects.toThrow();
  });

  it('verifies MarketingInternalController endpoints, AES-256-GCM Creator OAuth encryption, cross-KOL duplicate video guard, and Admin video review', async () => {
    const headers = {
      'x-internal-secret': 'test-internal-secret-wave2c',
      'x-user-email': 'superadmin@tryvibe.vn',
    };

    const kol1 = (await affiliatesService.listAffiliates({ q: 'MINHANH10' })).items[0]!;
    const kol2 = await affiliatesService.createAffiliate({
      code: 'QUOCBAO20',
      displayName: 'Quốc Bảo Streetwear',
      channelType: AffiliateChannelType.TIKTOK,
      socialHandle: '@quocbao.fit',
      commissionRateBps: 800,
    });

    // AES-256-GCM Creator OAuth encryption roundtrip + tamper detection
    const enc = portalViewsService.encryptCreatorTokens(
      { accessToken: 'tok_live_secret_123', refreshToken: 'ref_live_secret_456' },
      kol1.id,
    );
    expect(enc.ciphertextB64).not.toContain('tok_live_secret_123');
    const dec = portalViewsService.decryptCreatorTokens({
      affiliate_id: kol1.id,
      encrypted_tokens_payload: enc.ciphertextB64,
      payload_iv: enc.ivB64,
      payload_auth_tag: enc.authTagB64,
    });
    expect(dec).toEqual({
      accessToken: 'tok_live_secret_123',
      refreshToken: 'ref_live_secret_456',
    });
    // Wrong affiliateId AAD must fail authentication
    expect(
      portalViewsService.decryptCreatorTokens({
        affiliate_id: kol2.id,
        encrypted_tokens_payload: enc.ciphertextB64,
        payload_iv: enc.ivB64,
        payload_auth_tag: enc.authTagB64,
      }),
    ).toBeNull();

    // Issue token via MarketingInternalController & test graceful OAuth start notice
    const tokRes = await internalController.issueKolPortalToken(
      kol2.id,
      { expiresInDays: 15 },
      headers,
    );
    expect(tokRes.data?.portalPath).toBe(`/kol-portal/${tokRes.data?.rawToken}`);

    const oauthStart = await internalController.startPublicKolCreatorOAuth(
      tokRes.data!.rawToken,
      'tiktok',
      { callbackBaseUrl: 'https://tryvibe.vn', portalOrigin: 'https://tryvibe.vn' },
      headers,
    );
    expect(oauthStart.data?.configured).toBe(false);
    expect(oauthStart.data?.messageVi).toContain('TikTok');

    // Cross-KOL duplicate video guard: kol2 submitting kol1's already-registered video must 409
    await expect(
      internalController.submitPublicKolPortalVideo(
        tokRes.data!.rawToken,
        {
          platform: KolVideoPlatform.TIKTOK,
          videoUrl: 'https://www.tiktok.com/@minhanh.style/video/7400000000000000001',
          captionText: '#tryvibe #theceo',
        },
        headers,
      ),
    ).rejects.toThrow();

    // Admin manual review of kol1's ANOMALY_REVIEW video -> REJECTED
    const vids = await internalController.listKolVideos({ affiliateId: kol1.id }, headers);
    const anomalyVid = vids.data!.items.find(
      (v) => v.payoutStatus === KolVideoPayoutStatus.ANOMALY_REVIEW,
    )!;
    expect(anomalyVid).toBeDefined();

    const reviewed = await internalController.reviewKolVideo(
      anomalyVid.id,
      {
        action: 'REJECT',
        note: 'Xác nhận lượt xem bất thường không có tương tác thật.',
      },
      headers,
    );
    expect(reviewed.data?.payoutStatus).toBe(KolVideoPayoutStatus.REJECTED);
    expect(reviewed.data?.reviewedByEmail).toBe('superadmin@tryvibe.vn');

    // V-12: KOL Vault key fails closed in production when AGENCY_VAULT_ENCRYPTION_KEY is missing or < 32 bytes
    const prevVaultKey = process.env.AGENCY_VAULT_ENCRYPTION_KEY;
    try {
      delete process.env.AGENCY_VAULT_ENCRYPTION_KEY;
      const prodPortalService = new KolPortalAndViewsService(db, {
        nodeEnv: 'production',
        internalServiceSecret: 'should-never-be-used-as-vault-secret',
      } as never);
      expect(() =>
        prodPortalService.encryptCreatorTokens({ accessToken: 'tok' }, kol1.id),
      ).toThrow(/AGENCY_VAULT_ENCRYPTION_KEY/);
    } finally {
      if (prevVaultKey !== undefined) {
        process.env.AGENCY_VAULT_ENCRYPTION_KEY = prevVaultKey;
      } else {
        delete process.env.AGENCY_VAULT_ENCRYPTION_KEY;
      }
    }

    // V-18: OAuth callback enforces platform binding (verified.platform === platform) and single-use state anti-replay
    const prevTikTokKey = process.env.TIKTOK_CREATOR_CLIENT_KEY;
    try {
      process.env.TIKTOK_CREATOR_CLIENT_KEY = 'tiktok_test_client_key';
      const oauthRes = await portalViewsService.startCreatorOAuth(
        tokRes.data!.rawToken,
        'tiktok',
        { callbackBaseUrl: 'https://tryvibe.vn', portalOrigin: 'https://tryvibe.vn' },
      );
      expect(oauthRes.configured).toBe(true);
      const authUrl = new URL(oauthRes.authorizeUrl!);
      const signedState = authUrl.searchParams.get('state')!;
      expect(signedState).toBeTruthy();

      // Cross-platform state confusion MUST fail with 403
      await expect(
        portalViewsService.completeCreatorOAuthCallback('facebook_reels', {
          state: signedState,
          error: 'access_denied',
        }),
      ).rejects.toMatchObject({ status: 403 });

      // First valid callback consumes the state nonce cleanly
      const firstCb = await portalViewsService.completeCreatorOAuthCallback('tiktok', {
        state: signedState,
        error: 'access_denied',
      });
      expect(firstCb.ok).toBe(false);

      // Replaying the same state a second time MUST fail with 403
      await expect(
        portalViewsService.completeCreatorOAuthCallback('tiktok', {
          state: signedState,
          error: 'access_denied',
        }),
      ).rejects.toMatchObject({ status: 403 });
    } finally {
      if (prevTikTokKey !== undefined) {
        process.env.TIKTOK_CREATOR_CLIENT_KEY = prevTikTokKey;
      } else {
        delete process.env.TIKTOK_CREATOR_CLIENT_KEY;
      }
    }
  });
});
