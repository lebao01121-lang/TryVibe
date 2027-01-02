import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  AffiliateChannelType,
  AffiliateCommissionStatus,
  CampaignStatus,
  CampaignType,
  PromoBannerPlacement,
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
import {
  seedDefaultFallbackHeroSlot,
  seedDefaultHeroCarouselSlides,
} from '../../test/fixtures/seed';
import { verifyVietQrEmvCoCrc16 } from '../payments/payment-helpers';
import { PromotionsService } from '../promotions/promotions.service';
import { AffiliateAttributionService } from './affiliate-attribution.service';
import { CampaignsFlashSaleService } from './campaigns-flash-sale.service';
import { DEFAULT_FALLBACK_HERO_SLOT_ID, HeroStageService } from './hero-stage.service';
import {
  computeKolPitWithholding,
  KolEcosystemService,
} from './kol-ecosystem.service';

function createTestConfig(tmpDir: string): PaymentPromoConfig {
  return {
    serviceName: '@atelier/payment-promo',
    boundedContext: 'payment-promo',
    port: 4007,
    nodeEnv: 'test',
    corsAllowedOrigins: ['http://localhost:3000'],
    internalServiceSecret: 'test-internal-secret-mkt8',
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
      previewHmacSecret: 'Mkt8_Preview_Hmac_Secret_2026!',
      socialWebhookSecret: 'Mkt8_Social_Webhook_Secret_2026!',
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
    tryReserveFlashSaleItemLua: vi.fn(
      async (params: { baselineSold: number; baselineUserBought: number }) => ({
        available: false,
        allowed: true,
        reason: 'REDIS_UNAVAILABLE' as const,
        soldCount: params.baselineSold,
        userBoughtCount: params.baselineUserBought,
      }),
    ),
    releaseFlashSaleItemLua: vi.fn(async () => undefined),
    clearFlashSaleCounters: vi.fn(async () => 0),
  } as unknown as PaymentRedisService;
}

describe('MKT-8 Marketing Platform Backend (Hero Stage, HITL Margin Guard, Social Posts, 4-Tier KOL & True Net ROAS)', () => {
  let dbClient: AtelierDbClient;
  let dbService: PaymentDbService;
  let redisStub: PaymentRedisService;
  let tmpRoot: string;
  let config: PaymentPromoConfig;
  let heroStageService: HeroStageService;
  let campaignsService: CampaignsFlashSaleService;
  let promotionsService: PromotionsService;
  let affiliatesService: AffiliateAttributionService;
  let kolEcosystemService: KolEcosystemService;

  beforeAll(async () => {
    const projectTmp = path.resolve(process.cwd(), '../../.project-data/tmp');
    fs.mkdirSync(projectTmp, { recursive: true });
    tmpRoot = fs.mkdtempSync(path.join(projectTmp, 'payment-mkt8-'));
    config = createTestConfig(tmpRoot);

    dbClient = await createIsolatedPgClient({
      databaseUrl: 'postgresql://127.0.0.1:59999/payment_db_mkt8_test',
      dbName: `payment_db_mkt8_${Date.now()}`,
      dataDirRoot: path.join(tmpRoot, 'pgdata'),
      forcePglite: true,
    });

    const schemaSql = fs.readFileSync(path.resolve(__dirname, '../db/schema.sql'), 'utf8');
    // Execute schema.sql TWICE to guarantee 100% DDL idempotency
    await dbClient.exec(schemaSql);
    await dbClient.exec(schemaSql);
    await ensureOutboxAndProcessedEventsSchema(dbClient);
    await seedDefaultFallbackHeroSlot(dbClient);

    dbService = {
      isReady: () => true,
      query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) =>
        dbClient.query<T>(sql, params),
      exec: (sql: string) => dbClient.exec(sql),
      transaction: <T>(fn: (tx: AtelierDbExecutor) => Promise<T>) => dbClient.transaction(fn),
    } as unknown as PaymentDbService;

    redisStub = createOfflineRedisStub();
    heroStageService = new HeroStageService(dbService, config);
    campaignsService = new CampaignsFlashSaleService(dbService, redisStub, config);
    promotionsService = new PromotionsService(dbService, redisStub, config);
    affiliatesService = new AffiliateAttributionService(dbService, config);
    kolEcosystemService = new KolEcosystemService(
      dbService,
      affiliatesService,
      promotionsService,
      campaignsService,
      heroStageService,
      config,
    );
  }, 90_000);

  afterAll(async () => {
    await dbClient?.close();
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 90_000);

  // ==========================================================================
  // 1. Dynamic Hero Stage: Priority, 0s Expiry, Fallback Lock, Preview HMAC, Asset Reference Lock
  // ==========================================================================
  it('1. Dynamic Hero Stage: enforces priority, 0s expiry, immutable DEFAULT_FALLBACK lock, Time-Travel Preview HMAC & Asset Reference Lock policies', async () => {
    // Seeded DEFAULT_FALLBACK must exist and cannot be deleted (409 CANNOT_DELETE_LAST_DEFAULT_HERO)
    await expect(
      heroStageService.deleteHeroSlot(DEFAULT_FALLBACK_HERO_SLOT_ID),
    ).rejects.toMatchObject({
      status: 409,
    });

    const nowMs = Date.now();
    const t0 = new Date(nowMs - 60_000).toISOString();
    const tEndHalloween = new Date(nowMs + 120_000).toISOString();
    const tFutureTetStart = new Date(nowMs + 10 * 24 * 3600 * 1000).toISOString();
    const tFutureTetEnd = new Date(nowMs + 25 * 24 * 3600 * 1000).toISOString();

    const halloweenCamp = await campaignsService.createCampaign({
      slug: 'halloween-noir-2026',
      name: 'Halloween Noir Drop 2026',
      campaignType: CampaignType.SEASONAL_DROP,
      status: CampaignStatus.ACTIVE,
      startsAt: t0,
      endsAt: tEndHalloween,
    });

    const tetCamp = await campaignsService.createCampaign({
      slug: 'tet-doan-vien-2027',
      name: 'Tết Đoàn Viên 2027',
      campaignType: CampaignType.SEASONAL_DROP,
      status: CampaignStatus.DRAFT,
      startsAt: tFutureTetStart,
      endsAt: tFutureTetEnd,
    });

    // Lower priority slot (priority = 20, FALLBACK_TO_POSTER)
    const lowPriorityAssetId = 'asset-video-low-01';
    const lowSlot = await heroStageService.createHeroSlot({
      campaignId: halloweenCamp.id,
      priority: 20,
      headlineVi: 'Sân khấu phụ Thu Đông',
      videoDesktopAssetId: lowPriorityAssetId,
      videoDesktopUrl: 'https://cdn.tryvibe.vn/low.mp4',
      posterImageUrl: 'https://cdn.tryvibe.vn/low-poster.webp',
      onVideoMissingPolicy: 'FALLBACK_TO_POSTER',
      status: 'ACTIVE',
    });

    // Higher priority slot (priority = 90, AUTO_UNPUBLISH_HERO)
    const highPriorityAssetId = 'asset-video-halloween-90';
    const highSlot = await heroStageService.createHeroSlot({
      campaignId: halloweenCamp.id,
      priority: 90,
      headlineVi: 'Halloween Noir — Dạ Tiệc Lụa Đen',
      videoDesktopAssetId: highPriorityAssetId,
      videoDesktopUrl: 'https://cdn.tryvibe.vn/halloween.mp4',
      posterImageUrl: 'https://cdn.tryvibe.vn/halloween-poster.webp',
      showCountdown: true,
      onVideoMissingPolicy: 'AUTO_UNPUBLISH_HERO',
      status: 'ACTIVE',
    });

    // Future DRAFT slot for Time-Travel Preview
    const tetSlot = await heroStageService.createHeroSlot({
      campaignId: tetCamp.id,
      priority: 100,
      headlineVi: 'BST Non Branded Nam Tết 2027',
      posterImageUrl: 'https://cdn.tryvibe.vn/tet-poster.webp',
      onVideoMissingPolicy: 'FALLBACK_TO_POSTER',
      status: 'DRAFT',
    });

    // Live resolve at now -> priority 90 wins + nearestTransitionAt equals tEndHalloween!
    const liveStage = await heroStageService.resolveHomeStage({
      nowIso: new Date(nowMs).toISOString(),
    });
    expect(liveStage.isPreview).toBe(false);
    expect(liveStage.activeSlot.id).toBe(highSlot.id);
    expect(liveStage.nearestTransitionAt).toBe(tEndHalloween);

    // 0s Expiry check: at EXACT tEndHalloween -> drops immediately to DEFAULT_FALLBACK!
    const expiredStage = await heroStageService.resolveHomeStage({
      nowIso: tEndHalloween,
    });
    expect(expiredStage.activeSlot.slotKind).toBe('DEFAULT_FALLBACK');
    expect(expiredStage.activeSlot.id).toBe(DEFAULT_FALLBACK_HERO_SLOT_ID);

    // Time-Travel Preview HMAC: valid token previews future DRAFT Tet slot; 1-char tamper fails 401!
    const previewAt = new Date(new Date(tFutureTetStart).getTime() + 3600_000).toISOString();
    const signed = heroStageService.signPreviewToken({
      campaignId: tetCamp.id,
      at: previewAt,
    });
    const previewStage = await heroStageService.resolveHomeStage({
      previewCampaignId: tetCamp.id,
      at: previewAt,
      token: signed.token,
    });
    expect(previewStage.isPreview).toBe(true);
    expect(previewStage.activeSlot.id).toBe(tetSlot.id);

    const tamperedToken = `${signed.token.slice(0, -1)}${signed.token.endsWith('a') ? 'b' : 'a'}`;
    await expect(
      heroStageService.resolveHomeStage({
        previewCampaignId: tetCamp.id,
        at: previewAt,
        token: tamperedToken,
      }),
    ).rejects.toMatchObject({ status: 401 });

    // Asset Reference Lock: getAssetUsage reports active slot + campaign info
    const usage = await heroStageService.getAssetUsage(highPriorityAssetId);
    expect(usage.inUse).toBe(true);
    expect(usage.activeOrScheduledCount).toBe(1);
    expect(usage.campaignId).toBe(halloweenCamp.id);
    expect(usage.campaignName).toBe('Halloween Noir Drop 2026');
    expect(usage.slotIds).toEqual([highSlot.id]);

    // Force-delete callback on AUTO_UNPUBLISH_HERO -> pauses highSlot, lowSlot takes over!
    const delHigh = await heroStageService.handleAssetDeleted(highPriorityAssetId, 'super@tryvibe.vn');
    expect(delHigh.pausedSlotIds).toContain(highSlot.id);

    const afterHighDel = await heroStageService.resolveHomeStage({
      nowIso: new Date(nowMs).toISOString(),
    });
    expect(afterHighDel.activeSlot.id).toBe(lowSlot.id);

    // Force-delete callback on FALLBACK_TO_POSTER -> keeps lowSlot ACTIVE on poster!
    const delLow = await heroStageService.handleAssetDeleted(lowPriorityAssetId, 'super@tryvibe.vn');
    expect(delLow.fallbackPosterSlotIds).toContain(lowSlot.id);
    expect(delLow.pausedSlotIds).not.toContain(lowSlot.id);

    const afterLowDel = await heroStageService.resolveHomeStage({
      nowIso: new Date(nowMs).toISOString(),
    });
    expect(afterLowDel.activeSlot.id).toBe(lowSlot.id);
    expect(afterLowDel.activeSlot.effectiveMediaMode).toBe('POSTER');
    expect(afterLowDel.activeSlot.posterImageUrl).toBe('https://cdn.tryvibe.vn/low-poster.webp');

    // Clean up campaign via Kill-Switch so later tests start with clean home stage
    const killRes = await campaignsService.killSwitchCampaign(
      halloweenCamp.id,
      { reason: 'End test campaign' },
      'admin@tryvibe.vn',
    );
    expect(killRes.status).toBe('ENDED');
    expect(killRes.heroSlotsExpired).toBeGreaterThanOrEqual(1);

    // Ended public campaign returns 200 with status=ENDED, empty flashSales/banners (NOT 404!)
    const publicEnded = await campaignsService.getPublicCampaignBySlug('halloween-noir-2026');
    expect(publicEnded.status).toBe('ENDED');
    expect(publicEnded.flashSales).toEqual([]);
    expect(publicEnded.banners).toEqual([]);
  });

  // ==========================================================================
  // 2. Flash Sale 100 Concurrent Requests (quota=15 -> sold=15) + HITL Margin Guard (0 WAC leak)
  // ==========================================================================
  it('2. Flash Sale 100 concurrent -> exact 15/15 sold + HITL Margin Guard transitions to PENDING_HITL_APPROVAL with 0 WAC leakage and SUPER_ADMIN-only approval', async () => {
    const now = Date.now();
    const startsAt = new Date(now - 60_000).toISOString();
    const endsAt = new Date(now + 4 * 3600 * 1000).toISOString();

    const campaign = await campaignsService.createCampaign({
      slug: 'mega-hitl-flash-2026',
      name: 'Mega HITL & Flash Sale 2026',
      campaignType: CampaignType.FLASH_SALE,
      status: CampaignStatus.ACTIVE,
      startsAt,
      endsAt,
    });

    const skuId = 'sku-mkt8-concurrent-15';
    const fsEvt = await campaignsService.createFlashSale({
      campaignId: campaign.id,
      code: 'MKT8_FS_15',
      name: 'Flash Sale Đầm Lụa 15 Suất',
      startsAt,
      endsAt,
      items: [
        {
          productId: 'prod-mkt8-silk',
          skuId,
          skuCode: 'TV-MKT8-S',
          productName: 'Đầm Lụa Ngọc Trai',
          regularPriceVnd: 2_000_000,
          flashPriceVnd: 1_400_000,
          flashQuota: 15,
          perUserLimit: 1,
        },
      ],
    });

    // 100 concurrent requests into quota=15 -> EXACT 15 sold, 0% oversell!
    const settled = await Promise.allSettled(
      Array.from({ length: 100 }, (_, i) =>
        campaignsService.reserveFlashSale({
          flashSaleId: fsEvt.id,
          skuId,
          qty: 1,
          userId: `mkt8-buyer-${i + 1}`,
          orderId: randomUUID(),
        }),
      ),
    );
    expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(15);
    expect(settled.filter((r) => r.status === 'rejected')).toHaveLength(85);

    const fsCheck = await dbClient.query<{ flash_sold: number }>(
      `SELECT flash_sold FROM flash_sale_items WHERE flash_sale_id = $1::uuid AND sku_id = $2`,
      [fsEvt.id, skuId],
    );
    expect(Number(fsCheck.rows[0]?.flash_sold)).toBe(15);

    // HITL Margin Guard: Promotion stacked with campaign Flash Sale breaches 15% margin -> PENDING_HITL_APPROVAL!
    const hitlPromo = await promotionsService.createPromotion({
      code: 'HITL_DEEP_30',
      name: 'Voucher Giảm Sâu 30% Cần Duyệt HITL',
      promoType: PromoType.PERCENT,
      discountValue: 30,
      minMarginGuardPct: 15,
      campaignId: campaign.id,
      sampleUnitPriceVnd: 2_000_000,
      sampleUnitCostVnd: 920_000, // After 600k flash + 30% of 1.4M (420k) => net 980k -> margin 6.1% < 15%!
      status: PromoStatus.ACTIVE,
    });

    expect(hitlPromo.status).toBe(PromoStatus.PENDING_HITL_APPROVAL);
    expect(hitlPromo.marginGuardPassed).toBe(false);
    expect(hitlPromo.marginGuard?.code).toBe('MARGIN_GUARD_HITL_REQUIRED');

    // ZERO WAC/COGS leakage check! (strip ISO timestamps so `:x6.1xxZ` never false-matches '6.1')
    const serialized = JSON.stringify(hitlPromo);
    const serializedNoTimestamps = serialized.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g, '');
    expect(serialized).not.toContain('920000');
    expect(serialized).not.toContain('unitCost');
    expect(serializedNoTimestamps).not.toContain('6.1');

    // Non-SUPER_ADMIN cannot approve HITL (403 FORBIDDEN)
    await expect(
      promotionsService.approveHitlPromotion(
        hitlPromo.id,
        { auditLogId: 'audit-denied' },
        'operator@tryvibe.vn',
        'CATALOG_AI_OPERATOR',
      ),
    ).rejects.toMatchObject({ status: 403 });

    // SUPER_ADMIN approves HITL -> ACTIVE with approvalAuditLogId
    const approved = await promotionsService.approveHitlPromotion(
      hitlPromo.id,
      { approvalAuditLogId: 'audit-hitl-001' },
      'founder@tryvibe.vn',
      'SUPER_ADMIN',
    );
    expect(approved.approved).toBe(true);
    expect(approved.status).toBe(PromoStatus.ACTIVE);
    expect(approved.approvalAuditLogId).toBe('audit-hitl-001');
    expect(approved.approvedBy).toBe('founder@tryvibe.vn');

    // Extend campaign cascades endsAt to Flash Sale & Promo & Banner
    await campaignsService.createPromoBanner({
      campaignId: campaign.id,
      placement: PromoBannerPlacement.TOPBAR_ANNOUNCEMENT,
      title: 'Banner Test Extend',
      startsAt,
      endsAt,
    });
    const extended = await campaignsService.extendCampaign(
      campaign.id,
      { extendHours: 24, cascade: true },
      'admin@tryvibe.vn',
    );
    expect(extended.flashSalesUpdated).toBe(1);
    expect(extended.promotionsUpdated).toBe(1);
    expect(extended.bannersUpdated).toBe(1);
    expect(new Date(extended.newEndsAt).getTime()).toBeGreaterThan(new Date(endsAt).getTime());
  });

  // ==========================================================================
  // 4. 4-Tier KOL Compensation Ecosystem + True Net ROAS (Layer-5 Redaction)
  // ==========================================================================
  it('4. 4-Tier KOL Ecosystem: dual voucher attribution, Seeding 0₫ (redacted), progressive tiers + KPI + RMA clawback, 10% PIT tax + VietQR + UNC, and True Net ROAS Layer-5 redaction', async () => {
    const camp = await campaignsService.createCampaign({
      slug: 'kol-ambassador-autumn-2026',
      name: 'Chiến dịch KOL Ambassador Thu 2026',
      campaignType: CampaignType.KOL_COLLAB,
      status: CampaignStatus.ACTIVE,
      startsAt: new Date(Date.now() - 3600_000).toISOString(),
      endsAt: new Date(Date.now() + 30 * 24 * 3600_000).toISOString(),
    });

    // Create 4-tier KOL with progressive tiers & KPI bonus & bank details
    const kol = await affiliatesService.createAffiliate({
      code: 'MINHANH_KOL',
      displayName: 'Minh Anh Fashionista',
      userId: 'user-kol-minhanh',
      email: 'minhanh@kol.tryvibe.vn',
      channelType: AffiliateChannelType.TIKTOK,
      tierLevel: 'MACRO',
      fixedCastingFeeVnd: 1_500_000,
      commissionRateBps: 800, // base 8%
      commissionTiersJsonb: [
        { minRevenueVnd: 0, rateBps: 800, kpiBonusVnd: 0, label: 'Bậc 1 (8%)' },
        { minRevenueVnd: 10_000_000, rateBps: 1200, kpiBonusVnd: 500_000, label: 'Bậc 2 (12% + Thưởng 500K)' },
      ],
      bankBin: '970422',
      bankName: 'MB Bank',
      bankAccountNo: '0988776655',
      bankAccountHolder: 'NGUYEN MINH ANH',
      taxCodeOrCccd: '001199008877',
      pitWithholdingEnabled: true,
    });
    expect(kol.tierLevel).toBe('MACRO');
    expect(kol.fixedCastingFeeVnd).toBe(1_500_000);

    // Tier 1: Assign KOL to campaign -> generates ?ref= link AND personal Voucher
    const assigned = await kolEcosystemService.assignKolToCampaign(kol.id, {
      campaignId: camp.id,
      voucherCode: 'MINHANH10',
      discountType: 'PERCENT',
      discountValue: 10,
      castingFeeVnd: 1_500_000,
    });
    expect(assigned.assignment.trackingUrl).toContain('ref=MINHANH_KOL');
    expect(assigned.voucher?.code).toBe('MINHANH10');
    expect(assigned.voucher?.linkedAffiliateId).toBe(kol.id);

    // Order-RMA lookup by voucher code resolves KOL even without ?ref= cookie!
    const resolvedByVoucher = await promotionsService.resolveAffiliateByVoucherCode('MINHANH10');
    expect(resolvedByVoucher.found).toBe(true);
    expect(resolvedByVoucher.linkedAffiliateId).toBe(kol.id);
    expect(resolvedByVoucher.affiliateCode).toBe('MINHANH_KOL');
    expect(resolvedByVoucher.affiliateUserId).toBe('user-kol-minhanh');

    // Evaluate promotion also returns KOL dual attribution fields!
    const evalRes = await promotionsService.evaluatePromotion({
      voucherCode: 'MINHANH10',
      items: [{ skuId: 'sku-1', unitPriceVnd: 2_000_000, qty: 1 }],
    });
    expect(evalRes.valid).toBe(true);
    expect(evalRes.linkedAffiliateId).toBe(kol.id);
    expect(evalRes.affiliateCode).toBe('MINHANH_KOL');
    expect(evalRes.linkedAffiliateUserId).toBe('user-kol-minhanh');

    // Tier 2: Seeding 0₫ Shipment + Deliverable URL + VIP DIAMOND Perk + Layer-5 Redaction
    const seedingAdmin = await kolEcosystemService.createSeedingShipment(
      {
        affiliateId: kol.id,
        campaignId: camp.id,
        items: [{ skuId: 'sku-sample-1', productName: 'Đầm Lụa Mẫu', qty: 2, unitCostVnd: 450_000 }],
        recipientPhone: '0912345678',
        shippingAddress: '123 Đồng Khởi, Quận 1, TP.HCM',
        seedingCogsVnd: 900_000,
        skipOrderRmaCall: true,
      },
      'mkt@tryvibe.vn',
      'SUPER_ADMIN',
      true,
    );
    expect(seedingAdmin.orderChannel).toBe('KOL_SEEDING');
    expect(seedingAdmin.seedingCogsVnd).toBe(900_000);
    expect(seedingAdmin.costRedacted).toBe(false);

    // Non-SUPER_ADMIN listing seedings MUST have seedingCogsVnd redacted!
    const seedingRedactedList = await kolEcosystemService.listSeedingShipments(
      { campaignId: camp.id },
      'CATALOG_AI_OPERATOR',
      true, // even if requested, non-SUPER_ADMIN is strictly redacted!
    );
    expect(seedingRedactedList.items[0]?.costRedacted).toBe(true);
    expect(seedingRedactedList.items[0]?.seedingCogsVnd).toBeNull();
    expect(JSON.stringify(seedingRedactedList)).not.toContain('900000');

    // Update deliverable clip URL -> CONTENT_POSTED
    const postedSeeding = await kolEcosystemService.updateSeedingDeliverable(
      seedingAdmin.id,
      { contentDeliverableUrl: 'https://tiktok.com/@minhanh/video/7890123' },
      'CATALOG_AI_OPERATOR',
      false,
    );
    expect(postedSeeding.deliverableStatus).toBe('CONTENT_POSTED');
    expect(postedSeeding.contentDeliverableUrl).toBe('https://tiktok.com/@minhanh/video/7890123');

    // VIP DIAMOND perk
    const vipPerk = await kolEcosystemService.grantKolVipDiamondPerk(kol.id, 'admin@tryvibe.vn');
    expect(vipPerk.diamondPerkGranted).toBe(true);
    expect(vipPerk.loyaltyTier).toBe('DIAMOND');

    // Tier 3: Progressive Commission Tiers + 14-day maturity + RMA clawback
    const ord1 = randomUUID();
    const rec1 = await affiliatesService.recordOrderCommission({
      orderId: ord1,
      orderCode: 'TV-TIER-01',
      affiliateCode: 'MINHANH_KOL',
      campaignId: camp.id,
      attributionSource: 'VOUCHER',
      customerId: 'cust-1',
      netOrderBasisVnd: 6_000_000, // cumulative 6M -> Tier 1 (8%) = 480,000
    });
    expect(rec1.commission?.commissionRateBps).toBe(800);
    expect(rec1.commission?.commissionVnd).toBe(480_000);

    const ord2 = randomUUID();
    const rec2 = await affiliatesService.recordOrderCommission({
      orderId: ord2,
      orderCode: 'TV-TIER-02',
      affiliateCode: 'MINHANH_KOL',
      campaignId: camp.id,
      attributionSource: 'REF_LINK',
      customerId: 'cust-2',
      netOrderBasisVnd: 6_000_000, // cumulative 12M >= 10M -> Tier 2 (12%) = 720,000!
    });
    expect(rec2.commission?.commissionRateBps).toBe(1200);
    expect(rec2.commission?.commissionVnd).toBe(720_000);

    const ord3Rma = randomUUID();
    await affiliatesService.recordOrderCommission({
      orderId: ord3Rma,
      orderCode: 'TV-TIER-03-RMA',
      affiliateCode: 'MINHANH_KOL',
      campaignId: camp.id,
      customerId: 'cust-3',
      netOrderBasisVnd: 2_000_000,
    });
    const clawback = await affiliatesService.clawbackForRmaRefund({
      orderId: ord3Rma,
      refundAmountVnd: 2_000_000,
      isFullRefund: true,
      reason: 'Khách hoàn hàng RMA toàn phần',
    });
    expect(clawback.commission?.status).toBe(AffiliateCommissionStatus.CLAWBACK_RMA);
    expect(clawback.commission?.commissionVnd).toBe(0);

    // Deliver ord1 & ord2 -> mature 14 days -> APPROVED
    const delivIso = '2026-09-01T10:00:00.000Z';
    await affiliatesService.markOrderDelivered({ orderId: ord1, deliveredAt: delivIso });
    await affiliatesService.markOrderDelivered({ orderId: ord2, deliveredAt: delivIso });
    const unlocked = await affiliatesService.unlockMaturedCommissions('2026-09-16T10:00:00.000Z');
    expect(unlocked.unlockedCount).toBe(2);

    // Tier 4: Payout Settlement + 10% PIT Tax (>= 2M) + VietQR EMVCo + UNC Paid
    // Pure PIT check: < 2M -> 0 tax; >= 2M -> 10% tax
    expect(computeKolPitWithholding({ grossPayoutVnd: 1_999_999, pitWithholdingEnabled: true }).pitTaxWithheldVnd).toBe(0);
    expect(computeKolPitWithholding({ grossPayoutVnd: 3_200_000, pitWithholdingEnabled: true }).pitTaxWithheldVnd).toBe(320_000);

    const settlement = await kolEcosystemService.createSettlement(
      {
        affiliateId: kol.id,
        campaignId: camp.id,
        autoCalculateKpiBonus: true,
      },
      'finance@tryvibe.vn',
    );
    // commission = 480k + 720k = 1,200,000; casting = 1,500,000; kpiBonus = 500,000 -> gross = 3,200,000
    expect(settlement.commissionApprovedVnd).toBe(1_200_000);
    expect(settlement.castingFeeVnd).toBe(1_500_000);
    expect(settlement.kpiBonusVnd).toBe(500_000);
    expect(settlement.grossPayoutVnd).toBe(3_200_000);
    expect(settlement.pitWithholdingApplied).toBe(true);
    expect(settlement.pitTaxWithheldVnd).toBe(320_000);
    expect(settlement.netPayoutVnd).toBe(2_880_000);
    expect(settlement.vietQrPayload).toBeTruthy();
    expect(verifyVietQrEmvCoCrc16(settlement.vietQrPayload!)).toBe(true);
    expect(settlement.vietQrImageUrl).toContain('https://img.vietqr.io/image/970422-0988776655-compact2.png');
    expect(settlement.vietQrImageUrl).toContain('amount=2880000');

    // Approve & Mark Paid with UNC -> commissions become PAID
    const approvedSt = await kolEcosystemService.approveSettlement(settlement.id, 'cfo@tryvibe.vn');
    expect(approvedSt.status).toBe('APPROVED');

    const paidSt = await kolEcosystemService.markSettlementPaid(
      settlement.id,
      {
        bankRefCode: 'FT26260999881',
        paymentAdviceUrl: 'https://minio.tryvibe.vn/atelier-assets/unc/ft26260999881.jpg',
      },
      'cfo@tryvibe.vn',
    );
    expect(paidSt.status).toBe('PAID');
    expect(paidSt.bankRefCode).toBe('FT26260999881');
    expect(paidSt.paymentAdviceUrl).toContain('ft26260999881.jpg');

    const paidComms = await affiliatesService.listCommissions({
      affiliateId: kol.id,
      status: AffiliateCommissionStatus.PAID,
    });
    expect(paidComms.items).toHaveLength(2);

    // True Net Campaign ROAS: SUPER_ADMIN vs Redacted CATALOG_AI_OPERATOR
    const superRoas = await kolEcosystemService.getCampaignTrueNetRoas(camp.id, {
      actorRole: 'SUPER_ADMIN',
      includeCostDetails: true,
      overrideCogsWacVnd: 4_800_000,
    });
    expect(superRoas.costRedacted).toBe(false);
    expect(superRoas.netCollectedRevenueVnd).toBe(12_000_000);
    expect(superRoas.cogsWacVnd).toBe(4_800_000);
    expect(superRoas.seedingCogsVnd).toBe(900_000);
    expect(superRoas.kolCommissionVnd).toBe(1_200_000);
    expect(superRoas.kolCastingFeeVnd).toBe(1_500_000);
    expect(superRoas.kolKpiBonusVnd).toBe(500_000);
    // True Net Profit = 12,000,000 - 4,800,000 - 1,200,000 - 1,500,000 - 500,000 - 900,000 = 3,100,000
    expect(superRoas.trueNetProfitVnd).toBe(3_100_000);
    expect(superRoas.trueNetRoas).toBeGreaterThan(0);

    // Layer-5 Redaction check for non-SUPER_ADMIN (even if includeCostDetails=true is attempted!)
    const redactedRoas = await kolEcosystemService.getCampaignTrueNetRoas(camp.id, {
      actorRole: 'CATALOG_AI_OPERATOR',
      includeCostDetails: true,
      overrideCogsWacVnd: 4_800_000,
    });
    expect(redactedRoas.costRedacted).toBe(true);
    expect(redactedRoas.cogsWacVnd).toBeNull();
    expect(redactedRoas.seedingCogsVnd).toBeNull();
    expect(redactedRoas.trueNetProfitVnd).toBeNull();
    expect(redactedRoas.trueNetRoas).toBeNull();
    const redactedJson = JSON.stringify(redactedRoas);
    expect(redactedJson).not.toContain('4800000');
    expect(redactedJson).not.toContain('900000');
    expect(redactedJson).not.toContain('3100000');

    // Master Campaign Workspace aggregates everything cleanly with Layer-5 redaction
    const workspace = await kolEcosystemService.getCampaignWorkspace(camp.id, {
      actorRole: 'CATALOG_AI_OPERATOR',
      includeCostDetails: true,
    });
    expect(workspace.campaign.id).toBe(camp.id);
    expect(workspace.kolAssignments).toHaveLength(1);
    expect(workspace.kolSeedings).toHaveLength(1);
    expect(workspace.kolSeedings[0]?.seedingCogsVnd).toBeNull();
    expect(workspace.kolSettlements).toHaveLength(1);
    expect(workspace.roas.costRedacted).toBe(true);
  });

  // ==========================================================================
  // 5. YaMe Stage-2 Security [F-04, F-05, F-06], VIP 5-15% & Offer Wallet
  // ==========================================================================
  it('5. YaMe Stage-2 Security & Offer Wallet: [F-04] expired LOCKED reaper, [F-05] safe CTA URLs, [F-06] HMAC preview scope binding, VIP 5-15% non-deep-promo rule & Offer Wallet mint/revoke', async () => {
    const tStart = new Date(Date.now() - 3600_000).toISOString();
    const tEnd = new Date(Date.now() + 7 * 86_400_000).toISOString();

    // [F-05] Unsafe javascript: & external phishing CTA URLs blocked across Campaign, Banner & HeroSlot
    await expect(
      campaignsService.createCampaign({
        slug: 'xss-camp-2026',
        name: 'XSS Campaign',
        campaignType: CampaignType.FLASH_SALE,
        startsAt: tStart,
        endsAt: tEnd,
        heroCtaUrl: 'javascript:alert(1)',
      }),
    ).rejects.toMatchObject({ status: 400 });

    const safeCamp = await campaignsService.createCampaign({
      slug: 'yame-safe-camp-2026',
      name: 'YaMe Safe Men Drop',
      campaignType: CampaignType.SEASONAL_DROP,
      status: CampaignStatus.ACTIVE,
      startsAt: tStart,
      endsAt: tEnd,
      heroCtaUrl: '/khuyen-mai',
    });
    expect(safeCamp.slug).toBe('yame-safe-camp-2026');

    await expect(
      campaignsService.createPromoBanner({
        campaignId: safeCamp.id,
        placement: PromoBannerPlacement.TOPBAR_ANNOUNCEMENT,
        title: 'Phish Banner',
        ctaUrl: 'https://evil.example/phish',
        startsAt: tStart,
        endsAt: tEnd,
      }),
    ).rejects.toMatchObject({ status: 400 });

    await expect(
      heroStageService.createHeroSlot({
        campaignId: safeCamp.id,
        headlineVi: 'Bad Hero CTA',
        primaryCtaUrl: 'javascript:confirm(1)',
        onVideoMissingPolicy: 'FALLBACK_TO_POSTER',
        status: 'DRAFT',
      }),
    ).rejects.toMatchObject({ status: 400 });

    // [F-06] Preview HMAC strictly binds campaignId & at (ignores unsigned query overrides)
    const futureStart = new Date(Date.now() + 10 * 86_400_000).toISOString();
    const futureEnd = new Date(Date.now() + 15 * 86_400_000).toISOString();
    const futureCamp = await campaignsService.createCampaign({
      slug: 'yame-future-preview-2026',
      name: 'YaMe Future Drop',
      campaignType: CampaignType.SEASONAL_DROP,
      status: CampaignStatus.DRAFT,
      startsAt: futureStart,
      endsAt: futureEnd,
    });
    const futureSlot = await heroStageService.createHeroSlot({
      campaignId: futureCamp.id,
      priority: 99,
      headlineVi: 'BST Non Branded Future',
      posterImageUrl: 'https://cdn.tryvibe.vn/non-branded.webp',
      startsAt: futureStart,
      endsAt: futureEnd,
      onVideoMissingPolicy: 'FALLBACK_TO_POSTER',
      status: 'DRAFT',
    });
    const signedAt = new Date(new Date(futureStart).getTime() + 3600_000).toISOString();
    const signedPreview = heroStageService.signPreviewToken({
      campaignId: futureCamp.id,
      at: signedAt,
    });
    const boundStage = await heroStageService.resolveHomeStage({
      token: signedPreview.token,
      // Attacker attempts to override signed campaignId & at via query params:
      previewCampaignId: safeCamp.id,
      at: '2020-01-01T00:00:00.000Z',
    });
    expect(boundStage.isPreview).toBe(true);
    expect(boundStage.activeSlot.id).toBe(futureSlot.id);

    // Offer Wallet Birthday idempotency + [F-04] expired LOCKED voucher reaper + Cashback revoke
    const vipUserId = '50000000-0000-4000-8000-000000000999';
    const bday1 = await promotionsService.mintOfferWalletVoucher({
      userId: vipUserId,
      offerKind: 'BIRTHDAY',
      cycleYear: 2026,
      discountPercent: 15,
    });
    expect(bday1.idempotentReplay).toBe(false);
    expect(bday1.voucher.offerKind).toBe('BIRTHDAY');

    const bday2 = await promotionsService.mintOfferWalletVoucher({
      userId: vipUserId,
      offerKind: 'BIRTHDAY',
      cycleYear: 2026,
      discountPercent: 15,
    });
    expect(bday2.idempotentReplay).toBe(true);
    expect(bday2.voucher.code).toBe(bday1.voucher.code);

    // Lock single-use birthday voucher -> backdate lock expiry -> reaper frees it back to AVAILABLE
    const abandonedOrderId = randomUUID();
    await promotionsService.lockPromotion({
      orderId: abandonedOrderId,
      userId: vipUserId,
      loyaltyTier: 'GOLD',
      voucherCode: bday1.voucher.code,
      items: [{ skuId: randomUUID(), unitPriceVnd: 297_000, qty: 1 }],
    });
    await dbClient.query(
      `UPDATE voucher_redemptions SET expires_at = NOW() - INTERVAL '10 minutes' WHERE order_id = $1::uuid`,
      [abandonedOrderId],
    );
    const reaped = await promotionsService.reapExpiredLockedRedemptions();
    expect(reaped).toBeGreaterThanOrEqual(1);

    const walletAfterReap = await promotionsService.listUserOfferWallet(vipUserId);
    expect(walletAfterReap.find((v) => v.code === bday1.voucher.code)?.status).toBe('AVAILABLE');

    // Mint Cashback voucher tied to sourceOrderId and revoke on RMA/cancel
    const sourceOrderId = randomUUID();
    const cashback = await promotionsService.mintOfferWalletVoucher({
      userId: vipUserId,
      offerKind: 'CASHBACK',
      sourceOrderId,
      discountAmountVnd: 50_000,
    });
    expect(cashback.voucher.status).toBe('AVAILABLE');
    const revoked = await promotionsService.revokeOrderCashbackVouchers(sourceOrderId);
    expect(revoked.revokedCount).toBe(1);
    const walletAfterRevoke = await promotionsService.listUserOfferWallet(vipUserId);
    expect(walletAfterRevoke.find((v) => v.code === cashback.voucher.code)?.status).toBe('REVOKED');

    // Dual-Axis VIP 5-15% applies ONLY to regular / -5% baseline items, skipping -20% Launch items
    const vipEval = await promotionsService.evaluatePromotion({
      userId: vipUserId,
      loyaltyTier: 'GOLD',
      vipDiscountPct: 10,
      items: [
        // Regular -5% baseline (197k -> 187k): eligible for 10% VIP = 18.700đ
        { skuId: randomUUID(), basePriceVnd: 197_000, unitPriceVnd: 187_000, qty: 1 },
        // -20% Launch Trial (197k -> 158k, 19.8% markdown): skipped by VIP discount!
        { skuId: randomUUID(), basePriceVnd: 197_000, unitPriceVnd: 158_000, qty: 1 },
      ],
    });
    expect(vipEval.vipDiscountPct).toBe(10);
    expect(vipEval.vipDiscountVnd).toBe(18_700);
    expect(vipEval.discountVnd).toBe(18_700);
  });

  // ==========================================================================
  // 6. Dual-Zone Multi-Slide Home-Stage (Chặng 1: CAROUSEL_SLIDE vs EXCLUSIVE_TAKEOVER)
  // ==========================================================================
  it('6. Dual-Zone Multi-Slide Home-Stage: returns 3+ ordered CAROUSEL_SLIDE activeSlides with voucher/Flash highlights, EXCLUSIVE_TAKEOVER override, nearestTransitionAt, and 0s ends_at exclusion', async () => {
    const baseMs = Date.parse('2028-05-01T10:00:00.000Z');
    const tStart = new Date(baseMs - 3600_000).toISOString();
    const tEndsSoon = new Date(baseMs + 25_000).toISOString(); // +25s -> bounds nearestTransitionAt!
    const tEndsMid = new Date(baseMs + 3600_000).toISOString();
    const tEndsLate = new Date(baseMs + 7200_000).toISOString();

    const flashCamp = await campaignsService.createCampaign({
      slug: 'carousel-flash-2028',
      name: 'Flash Sale Giờ Vàng 2028',
      campaignType: CampaignType.FLASH_SALE,
      status: CampaignStatus.ACTIVE,
      displayMode: 'CAROUSEL_SLIDE',
      autoSlideIntervalMs: 5000,
      categoryPillLabel: '⚡ Flash Sale',
      startsAt: tStart,
      endsAt: tEndsSoon,
      ctaUrl: '/khuyen-mai',
    });
    const dropCamp = await campaignsService.createCampaign({
      slug: 'carousel-drop-2028',
      name: 'BST Nam Mới 2028',
      campaignType: CampaignType.SEASONAL_DROP,
      status: CampaignStatus.ACTIVE,
      displayMode: 'CAROUSEL_SLIDE',
      categoryPillLabel: 'Bộ Sưu Tập Mới',
      startsAt: tStart,
      endsAt: tEndsMid,
      ctaUrl: '/bo-suu-tap',
    });
    const vipCamp = await campaignsService.createCampaign({
      slug: 'carousel-vip-2028',
      name: 'Đặc Quyền VIP 2028',
      campaignType: CampaignType.VIP_PRIVATE,
      status: CampaignStatus.ACTIVE,
      displayMode: 'CAROUSEL_SLIDE',
      categoryPillLabel: 'Ưu Đãi VIP',
      startsAt: tStart,
      endsAt: tEndsLate,
      ctaUrl: '/vip',
    });

    // Attach an ACTIVE public voucher + Flash Sale to flashCamp so liveHighlights populates both!
    await promotionsService.createPromotion({
      code: 'FLASH28',
      name: 'Voucher Flash 25%',
      promoType: PromoType.PERCENT,
      discountValue: 25,
      status: PromoStatus.ACTIVE,
      campaignId: flashCamp.id,
      startsAt: tStart,
      endsAt: tEndsSoon,
    });
    await campaignsService.createFlashSale({
      campaignId: flashCamp.id,
      code: 'FS_CAROUSEL_28',
      name: 'Flash Sale Áo Polo 2028',
      status: 'ACTIVE',
      startsAt: tStart,
      endsAt: tEndsSoon,
      items: [
        {
          productId: randomUUID(),
          skuId: randomUUID(),
          skuCode: 'YM-POLO-28-L',
          productName: 'Áo Polo Bông Ai Cập',
          regularPriceVnd: 297_000,
          flashPriceVnd: 178_000, // -40%
          flashQuota: 20,
          perUserLimit: 2,
        },
      ],
    });

    const slide1 = await heroStageService.createHeroSlot({
      campaignId: flashCamp.id,
      displayMode: 'CAROUSEL_SLIDE',
      autoSlideIntervalMs: 5000,
      categoryPillLabel: '⚡ Flash Sale',
      priority: 95,
      targetScope: 'FLASH_SALE_CAMPAIGN',
      headlineVi: 'Slide 1 — Flash Sale -40%',
      posterImageUrl: '/campaigns/promo-flash-sale.webp',
      primaryCtaUrl: '/khuyen-mai',
      startsAt: tStart,
      endsAt: tEndsSoon,
      status: 'ACTIVE',
    });
    const slide2 = await heroStageService.createHeroSlot({
      campaignId: dropCamp.id,
      displayMode: 'CAROUSEL_SLIDE',
      categoryPillLabel: 'Bộ Sưu Tập Mới',
      priority: 85,
      targetScope: 'SEASONAL_COLLECTION',
      headlineVi: 'Slide 2 — Bộ Sưu Tập Mới',
      posterImageUrl: '/campaigns/hero-left-mo-ban.webp',
      primaryCtaUrl: '/bo-suu-tap',
      startsAt: tStart,
      endsAt: tEndsMid,
      status: 'ACTIVE',
    });
    const slide3 = await heroStageService.createHeroSlot({
      campaignId: vipCamp.id,
      displayMode: 'CAROUSEL_SLIDE',
      includeFallbackInCarousel: true,
      categoryPillLabel: 'Ưu Đãi VIP',
      priority: 75,
      targetScope: 'CUSTOM_URL',
      headlineVi: 'Slide 3 — Đặc Quyền VIP',
      posterImageUrl: '/campaigns/hero-right-phoi-do-vip.webp',
      primaryCtaUrl: '/vip',
      startsAt: tStart,
      endsAt: tEndsLate,
      status: 'ACTIVE',
    });

    const stageAtNow = await heroStageService.resolveHomeStage({
      nowIso: new Date(baseMs).toISOString(),
    });
    expect(stageAtNow.activeSlot.id).toBe(slide1.id);
    expect(stageAtNow.autoSlideIntervalMs).toBe(5000);
    // 3 CAROUSEL_SLIDE slots + 1 DEFAULT_FALLBACK (because includeFallbackInCarousel = true)
    expect(stageAtNow.activeSlides.map((s) => s.slotId)).toEqual([
      slide1.id,
      slide2.id,
      slide3.id,
      DEFAULT_FALLBACK_HERO_SLOT_ID,
    ]);
    expect(stageAtNow.activeSlides[0]?.liveHighlights?.voucherCode).toBe('FLASH28');
    expect(stageAtNow.activeSlides[0]?.liveHighlights?.remainingQuota).toBe(20);
    expect(stageAtNow.activeSlides[0]?.liveHighlights?.maxDiscountPct).toBe(40);
    expect(stageAtNow.nearestTransitionAt).toBe(tEndsSoon);
    expect(stageAtNow.recommendedTtlSeconds).toBe(25);

    // Immediate 0s exclusion at exact tEndsSoon -> slide1 drops out, slide2 becomes activeSlides[0]!
    const stageAfterSlide1Ends = await heroStageService.resolveHomeStage({
      nowIso: tEndsSoon,
    });
    expect(stageAfterSlide1Ends.activeSlides.map((s) => s.slotId)).toEqual([
      slide2.id,
      slide3.id,
      DEFAULT_FALLBACK_HERO_SLOT_ID,
    ]);
    expect(stageAfterSlide1Ends.activeSlot.id).toBe(slide2.id);

    // EXCLUSIVE_TAKEOVER with higher priority overrides carousel rotation to a single takeover slide
    const takeoverSlot = await heroStageService.createHeroSlot({
      campaignId: dropCamp.id,
      displayMode: 'EXCLUSIVE_TAKEOVER',
      priority: 120,
      headlineVi: 'Độc Chiếm Sân Khấu Đơn',
      posterImageUrl: '/campaigns/promo-mo-ban-20.webp',
      primaryCtaUrl: '/khuyen-mai',
      startsAt: tStart,
      endsAt: tEndsMid,
      status: 'ACTIVE',
    });
    const takeoverStage = await heroStageService.resolveHomeStage({
      nowIso: tEndsSoon,
    });
    expect(takeoverStage.activeSlides).toHaveLength(1);
    expect(takeoverStage.activeSlides[0]?.slotId).toBe(takeoverSlot.id);
    expect(takeoverStage.activeSlides[0]?.displayMode).toBe('EXCLUSIVE_TAKEOVER');

    // Also verify seedDefaultHeroCarouselSlides seeds 4 concurrent CAROUSEL_SLIDE Men's slides cleanly
    await heroStageService.deleteHeroSlot(takeoverSlot.id);
    await seedDefaultHeroCarouselSlides(dbClient);
    const seededLiveStage = await heroStageService.resolveHomeStage();
    expect(seededLiveStage.activeSlides.length).toBeGreaterThanOrEqual(4);
  });
});
