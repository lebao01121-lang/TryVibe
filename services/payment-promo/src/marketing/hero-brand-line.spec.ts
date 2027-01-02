import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DEFAULT_ATELIER_BRAND_ID,
  DEFAULT_ATELIER_BRAND_SLUG,
  DEFAULT_EVENING_SATIN_LINE_ID,
  DEFAULT_EVENING_SATIN_LINE_SLUG,
  DEFAULT_SILK_LINEN_LINE_ID,
  DEFAULT_SILK_LINEN_LINE_SLUG,
  DEFAULT_YAME_NON_BRANDED_LINE_SLUG,
  HeroStageSlotSchema,
  HeroStageTrackEventType,
  HeroTargetScope,
} from '@atelier/contracts';
import {
  createIsolatedPgClient,
  ensureOutboxAndProcessedEventsSchema,
  type AtelierDbClient,
  type AtelierDbExecutor,
} from '@atelier/db-client';
import type { PaymentPromoConfig } from '../config/env';
import type { PaymentDbService } from '../db/payment-db.service';
import { seedDefaultFallbackHeroSlot } from '../../test/fixtures/seed';
import type { PromotionsService } from '../promotions/promotions.service';
import type { CampaignsFlashSaleService } from './campaigns-flash-sale.service';
import { DEFAULT_FALLBACK_HERO_SLOT_ID, HeroStageService } from './hero-stage.service';
import type { KolEcosystemService } from './kol-ecosystem.service';
import { MarketingInternalController } from './marketing-internal.controller';

const TEST_INTERNAL_SECRET = 'test-internal-secret-hero-brand-line';

function createTestConfig(tmpDir: string): PaymentPromoConfig {
  return {
    serviceName: '@atelier/payment-promo',
    boundedContext: 'payment-promo',
    port: 4007,
    nodeEnv: 'test',
    corsAllowedOrigins: ['http://localhost:3000'],
    internalServiceSecret: TEST_INTERNAL_SECRET,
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
      previewHmacSecret: 'Hero_Brand_Line_Preview_Hmac_2026!',
      socialWebhookSecret: 'Hero_Brand_Line_Social_Hmac_2026!',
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
      accountName: 'TRYVIBE ATELIER',
    },
    sepay: {
      bankCode: 'MB',
      bankBin: '970422',
      bankName: 'MB Bank',
      accountNo: '0000000000',
      accountName: 'TRYVIBE ATELIER',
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

describe('Hero Brand & Product Line Merchandising + Atomic Engagement Metrics (payment_db)', () => {
  let dbClient: AtelierDbClient;
  let dbService: PaymentDbService;
  let schemaSql: string;
  let tmpRoot: string;
  let config: PaymentPromoConfig;
  let heroStageService: HeroStageService;
  let controller: MarketingInternalController;

  beforeAll(async () => {
    const projectTmp = path.resolve(process.cwd(), '../../.project-data/tmp');
    fs.mkdirSync(projectTmp, { recursive: true });
    tmpRoot = fs.mkdtempSync(path.join(projectTmp, 'payment-hero-brand-line-'));
    config = createTestConfig(tmpRoot);

    dbClient = await createIsolatedPgClient({
      databaseUrl: 'postgresql://127.0.0.1:59998/payment_db_hero_line_test',
      dbName: `payment_db_hero_line_${Date.now()}`,
      dataDirRoot: path.join(tmpRoot, 'pgdata'),
      forcePglite: true,
    });

    schemaSql = fs.readFileSync(path.resolve(__dirname, '../db/schema.sql'), 'utf8');
    // Execute schema.sql TWICE to verify 100% DDL & seed idempotency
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

    heroStageService = new HeroStageService(dbService, config);
    controller = new MarketingInternalController(
      heroStageService,
      {} as CampaignsFlashSaleService,
      {} as PromotionsService,
      {} as KolEcosystemService,
      config,
    );
  }, 90_000);

  afterAll(async () => {
    await dbClient?.close();
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 90_000);

  it('1. seeds DEFAULT_FALLBACK bound to TryVibe Men / Non Branded & preserves manual Admin override on schema re-run', async () => {
    const seeded = await heroStageService.getHeroSlotById(DEFAULT_FALLBACK_HERO_SLOT_ID);
    expect(seeded.slotKind).toBe('DEFAULT_FALLBACK');
    expect(seeded.targetScope).toBe(HeroTargetScope.BRAND_PRODUCT_LINE);
    expect(seeded.targetBrandId).toBe(DEFAULT_ATELIER_BRAND_ID);
    expect(seeded.targetBrandSlug).toBe(DEFAULT_ATELIER_BRAND_SLUG);
    expect(seeded.targetBrandName).toBe('TryVibe Men');
    expect(seeded.targetProductLineId).toBe(DEFAULT_SILK_LINEN_LINE_ID);
    expect(seeded.targetProductLineSlug).toBe(DEFAULT_YAME_NON_BRANDED_LINE_SLUG);
    expect(seeded.targetProductLineName).toBe('Non Branded · Gu Đơn Giản Nam');
    expect(seeded.enableHeroFilmstrip).toBe(true);
    expect(seeded.enableTryonLineCta).toBe(true);
    expect(seeded.primaryCtaUrl).toBe(
      `/thuong-hieu/${DEFAULT_ATELIER_BRAND_SLUG}/${DEFAULT_YAME_NON_BRANDED_LINE_SLUG}`,
    );
    expect(seeded.primaryCtaLabel).toBe('Khám phá Non Branded');
    expect(seeded.metrics).toEqual({
      impressions: 0,
      filmstripOpens: 0,
      lineCtaClicks: 0,
      tryonLaunches: 0,
      ctrPct: 0,
    });
    expect(() => HeroStageSlotSchema.parse(seeded)).not.toThrow();

    // Simulate legacy pre-upgrade row (target_product_line_id IS NULL) -> re-running schema.sql upgrades it
    await dbClient.query(
      `
      UPDATE hero_stage_slots
      SET target_product_line_id = NULL,
          primary_cta_url = '/bo-suu-tap',
          primary_cta_label = 'Khám phá Bộ Sưu Tập'
      WHERE id = $1::uuid
      `,
      [DEFAULT_FALLBACK_HERO_SLOT_ID],
    );
    await seedDefaultFallbackHeroSlot(dbClient);
    const upgraded = await heroStageService.getHeroSlotById(DEFAULT_FALLBACK_HERO_SLOT_ID);
    expect(upgraded.targetProductLineId).toBe(DEFAULT_SILK_LINEN_LINE_ID);
    expect(upgraded.primaryCtaUrl).toBe(
      `/thuong-hieu/${DEFAULT_ATELIER_BRAND_SLUG}/${DEFAULT_YAME_NON_BRANDED_LINE_SLUG}`,
    );
    expect(upgraded.primaryCtaLabel).toBe('Khám phá Non Branded');

    // Manual Admin override (target_product_line_id IS NOT NULL) MUST NOT be overwritten on schema re-run
    await heroStageService.updateHeroSlot(DEFAULT_FALLBACK_HERO_SLOT_ID, {
      targetProductLineId: DEFAULT_EVENING_SATIN_LINE_ID,
      targetProductLineSlug: DEFAULT_EVENING_SATIN_LINE_SLUG,
      targetProductLineName: 'The CEO · Sơ Mi & Quần Tây Nam',
      primaryCtaLabel: 'Khám phá The CEO',
      primaryCtaUrl: `/thuong-hieu/${DEFAULT_ATELIER_BRAND_SLUG}/${DEFAULT_EVENING_SATIN_LINE_SLUG}`,
    });
    await seedDefaultFallbackHeroSlot(dbClient);
    const preserved = await heroStageService.getHeroSlotById(DEFAULT_FALLBACK_HERO_SLOT_ID);
    expect(preserved.targetProductLineId).toBe(DEFAULT_EVENING_SATIN_LINE_ID);
    expect(preserved.targetProductLineSlug).toBe(DEFAULT_EVENING_SATIN_LINE_SLUG);
    expect(preserved.primaryCtaLabel).toBe('Khám phá The CEO');

    // Restore DEFAULT_FALLBACK back to default Non Branded seed for subsequent tests
    await heroStageService.updateHeroSlot(DEFAULT_FALLBACK_HERO_SLOT_ID, {
      targetProductLineId: DEFAULT_SILK_LINEN_LINE_ID,
      targetProductLineSlug: DEFAULT_YAME_NON_BRANDED_LINE_SLUG,
      targetProductLineName: 'Non Branded · Gu Đơn Giản Nam',
      primaryCtaLabel: 'Khám phá Non Branded',
      primaryCtaUrl: `/thuong-hieu/${DEFAULT_ATELIER_BRAND_SLUG}/${DEFAULT_YAME_NON_BRANDED_LINE_SLUG}`,
    });
  });

  it('2. creates, reads, and updates hero_stage_slots with BRAND_PRODUCT_LINE & featuredLineItems cue validation', async () => {
    const prodA = randomUUID();
    const prodB = randomUUID();
    const prodC = randomUUID();
    const startsAt = new Date(Date.now() - 60_000).toISOString();
    const endsAt = new Date(Date.now() + 2 * 3600_000).toISOString();

    // Invalid cueEndSec < cueStartSec must be rejected with 400 VALIDATION_ERROR
    await expect(
      heroStageService.createHeroSlot({
        headlineVi: 'Slot Lỗi Cue Video',
        targetScope: HeroTargetScope.BRAND_PRODUCT_LINE,
        featuredLineItems: [
          {
            productId: prodA,
            sortOrder: 1,
            cueStartSec: 12,
            cueEndSec: 5,
            highlightNoteVi: 'Khoảng thời gian ngược',
          },
        ],
        startsAt,
        endsAt,
        status: 'DRAFT',
      }),
    ).rejects.toMatchObject({ status: 400 });

    const created = await heroStageService.createHeroSlot(
      {
        slotKind: 'CAMPAIGN_TAKEOVER',
        priority: 40,
        targetScope: HeroTargetScope.BRAND_PRODUCT_LINE,
        targetBrandId: DEFAULT_ATELIER_BRAND_ID,
        targetBrandSlug: DEFAULT_ATELIER_BRAND_SLUG,
        targetBrandName: 'TryVibe Atelier',
        targetProductLineId: DEFAULT_EVENING_SATIN_LINE_ID,
        targetProductLineSlug: DEFAULT_EVENING_SATIN_LINE_SLUG,
        targetProductLineName: 'Dòng Dạ Tiệc Lụa Satin & Tweed',
        targetCollectionSlug: 'mua-le-hoi-2026',
        enableHeroFilmstrip: true,
        enableTryonLineCta: true,
        featuredLineItems: [
          {
            productId: prodA,
            sortOrder: 1,
            cueStartSec: 0,
            cueEndSec: 6.5,
            highlightNoteVi: 'Đầm lụa satin ánh ngọc trai mở màn',
          },
          {
            productId: prodB,
            sortOrder: 2,
            cueStartSec: 6.5,
            cueEndSec: 14,
            highlightNoteVi: 'Áo khoác tweed dáng croptop thanh lịch',
          },
        ],
        headlineVi: 'Dạ Tiệc Lụa Satin & Tweed 2026',
        primaryCtaLabel: 'Khám phá Dòng Dạ Tiệc',
        primaryCtaUrl: `/thuong-hieu/${DEFAULT_ATELIER_BRAND_SLUG}/${DEFAULT_EVENING_SATIN_LINE_SLUG}`,
        posterImageUrl: 'https://cdn.tryvibe.vn/satin-tweed-poster.webp',
        startsAt,
        endsAt,
        status: 'DRAFT',
      },
      'merch@tryvibe.vn',
    );

    expect(created.targetScope).toBe(HeroTargetScope.BRAND_PRODUCT_LINE);
    expect(created.targetBrandId).toBe(DEFAULT_ATELIER_BRAND_ID);
    expect(created.targetBrandSlug).toBe(DEFAULT_ATELIER_BRAND_SLUG);
    expect(created.targetBrandName).toBe('TryVibe Atelier');
    expect(created.targetProductLineId).toBe(DEFAULT_EVENING_SATIN_LINE_ID);
    expect(created.targetProductLineSlug).toBe(DEFAULT_EVENING_SATIN_LINE_SLUG);
    expect(created.targetProductLineName).toBe('Dòng Dạ Tiệc Lụa Satin & Tweed');
    expect(created.targetCollectionSlug).toBe('mua-le-hoi-2026');
    expect(created.enableHeroFilmstrip).toBe(true);
    expect(created.enableTryonLineCta).toBe(true);
    expect(created.featuredLineItems).toHaveLength(2);
    expect(created.featuredLineItems[0]).toMatchObject({
      productId: prodA,
      sortOrder: 1,
      cueStartSec: 0,
      cueEndSec: 6.5,
      highlightNoteVi: 'Đầm lụa satin ánh ngọc trai mở màn',
    });
    expect(created.featuredLineItemsJsonb).toEqual(created.featuredLineItems);
    expect(() => HeroStageSlotSchema.parse(created)).not.toThrow();

    // Update using featuredLineItemsJsonb alias + toggling booleans off
    const updated = await heroStageService.updateHeroSlot(
      created.id,
      {
        enableHeroFilmstrip: false,
        enableTryonLineCta: false,
        featuredLineItemsJsonb: [
          {
            productId: prodC,
            sortOrder: 1,
            cueStartSec: 3,
            cueEndSec: 9,
            highlightNoteVi: 'Thiết kế điểm nhấn mới',
          },
        ],
      },
      'merch@tryvibe.vn',
    );
    expect(updated.enableHeroFilmstrip).toBe(false);
    expect(updated.enableTryonLineCta).toBe(false);
    expect(updated.featuredLineItems).toHaveLength(1);
    expect(updated.featuredLineItems[0]?.productId).toBe(prodC);

    // Partial update of headlineVi only MUST preserve targetScope, booleans, and featuredLineItems
    const partial = await heroStageService.updateHeroSlot(created.id, {
      headlineVi: 'Dạ Tiệc Lụa Satin — Phiên Bản Giới Hạn',
    });
    expect(partial.headlineVi).toBe('Dạ Tiệc Lụa Satin — Phiên Bản Giới Hạn');
    expect(partial.targetProductLineId).toBe(DEFAULT_EVENING_SATIN_LINE_ID);
    expect(partial.enableHeroFilmstrip).toBe(false);
    expect(partial.enableTryonLineCta).toBe(false);
    expect(partial.featuredLineItems).toHaveLength(1);
    expect(partial.featuredLineItems[0]?.productId).toBe(prodC);

    await heroStageService.deleteHeroSlot(created.id);
  });

  it('3. excludes expired-copyright slots via excludeSlotIds and fails over cleanly to next slot or DEFAULT_FALLBACK', async () => {
    const nowMs = Date.now();
    const startsAt = new Date(nowMs - 60_000).toISOString();
    const endsAtA = new Date(nowMs + 30 * 60_000).toISOString();
    const endsAtB = new Date(nowMs + 90 * 60_000).toISOString();

    const expiredLicenseSlot = await heroStageService.createHeroSlot({
      priority: 95,
      targetScope: HeroTargetScope.BRAND_PRODUCT_LINE,
      targetBrandId: randomUUID(),
      targetBrandSlug: 'partner-maison-expired',
      targetBrandName: 'Maison Expired Collab',
      targetProductLineId: randomUUID(),
      targetProductLineSlug: 'collab-het-ban-quyen',
      targetProductLineName: 'Dòng Collab Hết Bản Quyền',
      headlineVi: 'Collab Cao Nhất (Bản Quyền Hết Hạn)',
      posterImageUrl: 'https://cdn.tryvibe.vn/collab-expired.webp',
      startsAt,
      endsAt: endsAtA,
      status: 'ACTIVE',
    });

    const validSecondarySlot = await heroStageService.createHeroSlot({
      priority: 60,
      targetScope: HeroTargetScope.BRAND_PRODUCT_LINE,
      targetBrandId: DEFAULT_ATELIER_BRAND_ID,
      targetBrandSlug: DEFAULT_ATELIER_BRAND_SLUG,
      targetBrandName: 'TryVibe Atelier',
      targetProductLineId: DEFAULT_EVENING_SATIN_LINE_ID,
      targetProductLineSlug: DEFAULT_EVENING_SATIN_LINE_SLUG,
      targetProductLineName: 'Dòng Dạ Tiệc Lụa Satin & Tweed',
      headlineVi: 'Sân Khấu Hợp Lệ Kế Tiếp',
      posterImageUrl: 'https://cdn.tryvibe.vn/satin-valid.webp',
      startsAt,
      endsAt: endsAtB,
      status: 'ACTIVE',
    });

    const nowIso = new Date(nowMs).toISOString();

    // Without exclusion -> priority 95 slot wins
    const unfiltered = await heroStageService.resolveHomeStage({ nowIso });
    expect(unfiltered.activeSlot.id).toBe(expiredLicenseSlot.id);

    // Exclude priority 95 slot -> automatically selects valid priority 60 slot
    const failoverToSecond = await heroStageService.resolveHomeStage({
      nowIso,
      excludeSlotIds: expiredLicenseSlot.id,
    });
    expect(failoverToSecond.activeSlot.id).toBe(validSecondarySlot.id);
    expect(failoverToSecond.nearestTransitionAt).toBe(endsAtB);

    // Exclude BOTH takeover slots (+ invalid token + fallback UUID) -> safely falls back to DEFAULT_FALLBACK!
    const failoverToDefault = await heroStageService.resolveHomeStage({
      nowIso,
      excludeSlotIds: `${expiredLicenseSlot.id}, not-a-uuid, ${validSecondarySlot.id}, ${DEFAULT_FALLBACK_HERO_SLOT_ID}`,
    });
    expect(failoverToDefault.activeSlot.id).toBe(DEFAULT_FALLBACK_HERO_SLOT_ID);
    expect(failoverToDefault.activeSlot.slotKind).toBe('DEFAULT_FALLBACK');
    expect(failoverToDefault.activeSlot.targetBrandSlug).toBe(DEFAULT_ATELIER_BRAND_SLUG);
    expect(failoverToDefault.activeSlot.targetProductLineSlug).toBe(DEFAULT_YAME_NON_BRANDED_LINE_SLUG);

    // Controller endpoint enforces x-internal-secret and passes excludeSlotIds cleanly
    await expect(
      controller.resolveHomeStage(undefined, undefined, undefined, undefined, nowIso, undefined, {}),
    ).rejects.toMatchObject({ status: 403 });

    const ctrlRes = await controller.resolveHomeStage(
      undefined,
      undefined,
      undefined,
      undefined,
      nowIso,
      `${expiredLicenseSlot.id},${validSecondarySlot.id}`,
      { 'x-internal-secret': TEST_INTERNAL_SECRET },
    );
    expect(ctrlRes.data?.activeSlot.id).toBe(DEFAULT_FALLBACK_HERO_SLOT_ID);

    await heroStageService.deleteHeroSlot(expiredLicenseSlot.id);
    await heroStageService.deleteHeroSlot(validSecondarySlot.id);
  });

  it('4. atomically tracks hero_stage_metrics events, reflects totals & ctrPct on listHeroSlots/getHeroSlotById, and never 500s on invalid/missing slotId', async () => {
    const trackedSlot = await heroStageService.createHeroSlot({
      priority: 30,
      targetScope: HeroTargetScope.BRAND_PRODUCT_LINE,
      targetBrandId: DEFAULT_ATELIER_BRAND_ID,
      targetBrandSlug: DEFAULT_ATELIER_BRAND_SLUG,
      targetBrandName: 'TryVibe Atelier',
      targetProductLineId: DEFAULT_SILK_LINEN_LINE_ID,
      targetProductLineSlug: DEFAULT_SILK_LINEN_LINE_SLUG,
      targetProductLineName: 'Dòng Lụa Tơ Tằm & Linen Hữu Cơ',
      headlineVi: 'Slot Đo Lường Hiệu Quả Hero Metrics',
      posterImageUrl: 'https://cdn.tryvibe.vn/metrics-poster.webp',
      startsAt: new Date(Date.now() - 60_000).toISOString(),
      endsAt: new Date(Date.now() + 3600_000).toISOString(),
      status: 'DRAFT',
    });

    // Fire concurrent atomic increments: 10 IMPRESSION, 4 FILMSTRIP_OPEN, 2 LINE_CTA_CLICK, 1 TRYON_LAUNCH
    const events: Array<{ slotId: string; eventType: HeroStageTrackEventType; productLineId?: string }> = [
      ...Array.from({ length: 10 }, () => ({
        slotId: trackedSlot.id,
        eventType: HeroStageTrackEventType.IMPRESSION,
      })),
      ...Array.from({ length: 4 }, () => ({
        slotId: trackedSlot.id,
        eventType: HeroStageTrackEventType.FILMSTRIP_OPEN,
        productLineId: DEFAULT_SILK_LINEN_LINE_ID,
      })),
      ...Array.from({ length: 2 }, () => ({
        slotId: trackedSlot.id,
        eventType: HeroStageTrackEventType.LINE_CTA_CLICK,
      })),
      {
        slotId: trackedSlot.id,
        eventType: HeroStageTrackEventType.TRYON_LAUNCH,
        productLineId: DEFAULT_SILK_LINEN_LINE_ID,
      },
    ];

    const results = await Promise.all(events.map((evt) => heroStageService.trackHeroStageEvent(evt)));
    expect(results.every((r) => r.accepted && r.recorded)).toBe(true);

    // Check listHeroSlots().metrics & getHeroSlotById().metrics
    // ctrPct = ((2 + 1) * 100 / 10) = 30
    const listed = await heroStageService.listHeroSlots({
      targetProductLineId: DEFAULT_SILK_LINEN_LINE_ID,
    });
    const foundInList = listed.items.find((s) => s.id === trackedSlot.id);
    expect(foundInList).toBeDefined();
    expect(foundInList?.metrics).toEqual({
      impressions: 10,
      filmstripOpens: 4,
      lineCtaClicks: 2,
      tryonLaunches: 1,
      ctrPct: 30,
    });

    const fetched = await heroStageService.getHeroSlotById(trackedSlot.id);
    expect(fetched.metrics).toEqual({
      impressions: 10,
      filmstripOpens: 4,
      lineCtaClicks: 2,
      tryonLaunches: 1,
      ctrPct: 30,
    });

    // Verify product_line_id persisted in hero_stage_metrics
    const metricRow = await dbClient.query<{ product_line_id: string | null }>(
      `SELECT product_line_id FROM hero_stage_metrics WHERE slot_id = $1::uuid LIMIT 1`,
      [trackedSlot.id],
    );
    expect(metricRow.rows[0]?.product_line_id).toBe(DEFAULT_SILK_LINEN_LINE_ID);

    // Invalid (non-UUID) and non-existent UUID slotIds NEVER throw 500
    const badUuidRes = await heroStageService.trackHeroStageEvent({
      slotId: 'not-a-valid-uuid',
      eventType: HeroStageTrackEventType.IMPRESSION,
    });
    expect(badUuidRes).toEqual({ accepted: true, recorded: false });

    const missingSlotRes = await heroStageService.trackHeroStageEvent({
      slotId: randomUUID(),
      eventType: HeroStageTrackEventType.TRYON_LAUNCH,
    });
    expect(missingSlotRes).toEqual({ accepted: true, recorded: false });

    // Controller POST /internal/marketing/home-stage/track enforces x-internal-secret
    await expect(
      controller.trackHomeStageEvent(
        { slotId: trackedSlot.id, eventType: HeroStageTrackEventType.TRYON_LAUNCH },
        { 'x-internal-secret': 'wrong-secret' },
      ),
    ).rejects.toMatchObject({ status: 403 });

    const ctrlTrackRes = await controller.trackHomeStageEvent(
      { slotId: trackedSlot.id, eventType: HeroStageTrackEventType.TRYON_LAUNCH },
      { 'x-internal-secret': TEST_INTERNAL_SECRET },
    );
    expect(ctrlTrackRes.data).toEqual({ accepted: true, recorded: true });

    const afterCtrlTrack = await heroStageService.getHeroSlotById(trackedSlot.id);
    expect(afterCtrlTrack.metrics.tryonLaunches).toBe(2);
    expect(afterCtrlTrack.metrics.ctrPct).toBe(40); // (2 + 2) * 100 / 10 = 40

    await heroStageService.deleteHeroSlot(trackedSlot.id);
  });
});
