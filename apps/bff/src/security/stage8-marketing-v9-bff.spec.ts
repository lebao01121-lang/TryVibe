import { HttpException, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MarketingAuditAction,
  Permission,
  Role,
  ROLE_PERMISSIONS,
  type JwtAccessPayload,
} from '@atelier/contracts';
import type { Response } from 'express';
import { AdminBffController } from '../admin/admin-bff.controller';
import { AdminStage8MarketingController } from '../admin/admin-stage8-marketing.controller';
import {
  CacheInvalidationService,
  calculateHomeStageDynamicTtlSeconds,
  STOREFRONT_HOME_STAGE_CACHE_KEY,
  STOREFRONT_HOME_STAGE_CACHE_PATTERN,
} from '../common/cache-invalidation.service';
import { HttpProxyService } from '../common/http-proxy.service';
import type { BffRedisService } from '../common/redis.service';
import { sanitizeMarginGuardResponse } from '../common/sanitize';
import { DEFAULT_CSRF_ORIGINS, type BffConfig } from '../config/env';
import {
  StorefrontStage8FeedsAliasController,
  StorefrontStage8GrowthController,
} from '../storefront/storefront-stage8-growth.controller';
import type { AuditLoggerService } from './audit-logger.service';
import type { AuthenticatedRequest } from './auth-types';
import { AdminPortalGuard } from './guards';
import type { JwtVerifierService } from './jwt-verifier.service';

const FORBIDDEN_MARKETING_COST_KEYS =
  /wac|cogs|seeding_?cogs|true_?net_?profit|true_?net_?roas|unit_?cost|cost_?price|gross_?profit|net_?profit|actual_?margin|projected_?margin/i;

function findKeyHits(
  value: unknown,
  pattern: RegExp,
  allowKeys: ReadonlySet<string> = new Set(['costRedacted', 'cost_redacted', 'marginGuardPassed', 'minMarginGuardPct']),
  path = '',
): string[] {
  if (value === null || value === undefined || typeof value !== 'object') {
    return [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item, idx) =>
      findKeyHits(item, pattern, allowKeys, `${path}[${idx}]`),
    );
  }
  const hits: string[] = [];
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const nextPath = path ? `${path}.${key}` : key;
    if (!allowKeys.has(key) && pattern.test(key)) {
      hits.push(nextPath);
    }
    hits.push(...findKeyHits(entry, pattern, allowKeys, nextPath));
  }
  return hits;
}

function createMockBffConfig(): BffConfig {
  return {
    serviceName: '@atelier/bff',
    port: 4000,
    nodeEnv: 'production',
    corsAllowedOrigins: [...DEFAULT_CSRF_ORIGINS],
    csrfAllowedOrigins: [...DEFAULT_CSRF_ORIGINS],
    vtonProvider: 'mock',
    redisUrl: 'redis://127.0.0.1:6379',
    redisConfigured: false,
    socketIoRedisEnabled: false,
    rabbitmqConfigured: false,
    meilisearchHost: 'http://127.0.0.1:7700',
    minioPublicUrl: 'http://127.0.0.1:9000',
    mailpitUiUrl: 'http://127.0.0.1:8025',
    rabbitmqMgmtUrl: 'http://127.0.0.1:15672',
    rabbitmqUser: 'atelier_mq',
    rabbitmqPassword: 'secret',
    ollamaBaseUrl: 'http://127.0.0.1:11434',
    ollamaMainModel: 'qwen2.5:3b',
    ollamaFastModel: 'qwen2.5:3b',
    ollamaEmbedModel: 'nomic-embed-text',
    ollamaEmbedDim: 768,
    inventoryServiceUrl: 'http://127.0.0.1:4004',
    cartOutfitServiceUrl: 'http://127.0.0.1:4005',
    orderRmaServiceUrl: 'http://127.0.0.1:4006',
    paymentPromoServiceUrl: 'http://127.0.0.1:4007',
    notifyReviewServiceUrl: 'http://127.0.0.1:4008',
    aiTryonServiceUrl: 'http://127.0.0.1:4009',
    mcpCopilotUrl: 'http://127.0.0.1:4010',
    storefrontUrl: 'http://127.0.0.1:3000',
    revalidateSecret: 'reval-secret',
    internalServiceSecret: 'internal-secret',
    upstreams: {
      authCustomerUrl: 'http://127.0.0.1:4001',
      catalogLookbookUrl: 'http://127.0.0.1:4002',
      mediaPipelineUrl: 'http://127.0.0.1:4003',
      inventoryUrl: 'http://127.0.0.1:4004',
      cartOutfitUrl: 'http://127.0.0.1:4005',
      orderRmaUrl: 'http://127.0.0.1:4006',
      paymentPromoUrl: 'http://127.0.0.1:4007',
      notifyReviewUrl: 'http://127.0.0.1:4008',
      aiTryOnUrl: 'http://127.0.0.1:4009',
      mcpCopilotUrl: 'http://127.0.0.1:4010',
    },
  };
}

function makeUser(
  role: Role,
  overrides: Partial<JwtAccessPayload> = {},
): JwtAccessPayload {
  const now = Math.floor(Date.now() / 1000);
  return {
    sub: `user-${role.toLowerCase()}`,
    email: `${role.toLowerCase()}@tryvibe.local`,
    roles: [role],
    permissions: [...(ROLE_PERMISSIONS[role] ?? [])],
    supplierId: null,
    loyaltyTier: 'GOLD',
    mfaVerified: true,
    permissionVersion: 1,
    jti: `jti-${role}`,
    iat: now - 10,
    exp: now + 900,
    ...overrides,
  };
}

function createCaptureRes(): {
  res: Response;
  getStatus: () => number;
  getBody: () => unknown;
  getHeaders: () => Record<string, unknown>;
} {
  let statusCode = 200;
  let capturedBody: unknown = undefined;
  const headers: Record<string, unknown> = {};

  const res = {
    setHeader: vi.fn((key: string, val: unknown) => {
      headers[key.toLowerCase()] = val;
    }),
    status: vi.fn((code: number) => {
      statusCode = code;
      return res;
    }),
    type: vi.fn(() => res),
    send: vi.fn((body?: unknown) => {
      capturedBody = body;
      return res;
    }),
    json: vi.fn((body: unknown) => {
      capturedBody = body;
      return res;
    }),
  } as unknown as Response;

  return {
    res,
    getStatus: () => statusCode,
    getBody: () => capturedBody,
    getHeaders: () => headers,
  };
}

function createMockReq(headers: Record<string, string> = {}): AuthenticatedRequest {
  return {
    headers: { ...headers },
    ip: '127.0.0.1',
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as AuthenticatedRequest;
}

function createGuardContext(
  user: JwtAccessPayload,
  handler: (...args: unknown[]) => unknown,
  controllerClass: new (...args: never[]) => unknown,
): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => ({ headers: {}, user }),
      getResponse: () => ({}),
      getNext: () => undefined,
    }),
    getHandler: () => handler,
    getClass: () => controllerClass,
  } as unknown as ExecutionContext;
}

describe('Stage 8 v9.0 BFF — Dynamic Hero TTL, Instant Invalidation, Reference Lock 409/Force, HITL, KOL 4-Tier & Layer-5 Cost Redaction', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('computes exact Dynamic Redis TTL (1..60s) and bypasses cache for Admin Time-Travel Preview on GET /bff/v1/storefront/home-stage', async () => {
    const nowMs = Date.parse('2026-10-31T23:59:37.200Z');
    // 22.8s until midnight -> Math.floor(22.8) === 22s
    expect(
      calculateHomeStageDynamicTtlSeconds('2026-11-01T00:00:00.000Z', nowMs),
    ).toBe(22);
    // 5 minutes away -> capped at 60s
    expect(
      calculateHomeStageDynamicTtlSeconds('2026-11-01T00:05:00.000Z', nowMs),
    ).toBe(60);
    // 0.3s away or past -> clamped to 1s
    expect(
      calculateHomeStageDynamicTtlSeconds('2026-10-31T23:59:37.500Z', nowMs),
    ).toBe(1);
    expect(
      calculateHomeStageDynamicTtlSeconds('2026-10-31T23:59:00.000Z', nowMs),
    ).toBe(1);
    // No transition scheduled -> default 60s
    expect(calculateHomeStageDynamicTtlSeconds(null, nowMs)).toBe(60);
    expect(calculateHomeStageDynamicTtlSeconds(undefined, nowMs)).toBe(60);

    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const cacheMap = new Map<string, { value: string; ttl?: number }>();
    const redis = {
      getSafe: vi.fn(async (key: string) => cacheMap.get(key)?.value ?? null),
      setSafe: vi.fn(async (key: string, value: string, ttlSeconds?: number) => {
        cacheMap.set(key, { value, ttl: ttlSeconds });
        return true;
      }),
      delSafe: vi.fn(async () => 0),
      delByPatternSafe: vi.fn(async () => 0),
    } as unknown as BffRedisService;
    const jwtVerifier = {
      verifyRequestOptional: vi.fn(async () => null),
    } as unknown as JwtVerifierService;
    const ctrl = new StorefrontStage8GrowthController(config, proxy, redis, jwtVerifier);

    const transitionAt = new Date(Date.now() + 18_500).toISOString();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('preview_campaign_id=camp-hlw')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              isPreview: true,
              activeSlot: { id: 'slot-hlw', headlineVi: 'Halloween Preview' },
              nearestTransitionAt: transitionAt,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            isPreview: false,
            activeSlot: {
              id: 'slot-live',
              headlineVi: 'Halloween Live',
              weightedAvgCostVnd: 900_000, // Must be stripped!
            },
            nearestTransitionAt: transitionAt,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    // 1. Live customer request -> MISS, caches into storefront:home-stage:live with dynamic TTL (17..19s)
    const liveMiss = createCaptureRes();
    await ctrl.getStorefrontHomeStage({}, createMockReq(), liveMiss.res);
    expect(liveMiss.getStatus()).toBe(200);
    expect(liveMiss.getHeaders()['x-cache']).toBe('MISS');
    expect(liveMiss.getHeaders()['x-cache-key']).toBe(STOREFRONT_HOME_STAGE_CACHE_KEY);
    const cachedEntry = cacheMap.get(STOREFRONT_HOME_STAGE_CACHE_KEY);
    expect(cachedEntry).toBeDefined();
    expect(cachedEntry?.ttl).toBeGreaterThanOrEqual(16);
    expect(cachedEntry?.ttl).toBeLessThanOrEqual(19);
    expect(cachedEntry?.value).not.toContain('weightedAvgCostVnd');

    // 2. Second live request -> HIT from Redis (fetch count stays 1)
    const liveHit = createCaptureRes();
    await ctrl.getStorefrontHomeStage({}, createMockReq(), liveHit.res);
    expect(liveHit.getStatus()).toBe(200);
    expect(liveHit.getHeaders()['x-cache']).toBe('HIT');
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // 3. Admin Time-Travel Preview -> BYPASS Redis (never reads or overwrites live cache!)
    const previewRes = createCaptureRes();
    await ctrl.getStorefrontHomeStage(
      {
        preview_campaign_id: 'camp-hlw',
        at: '2026-10-31T20:00:00.000Z',
        token: 'eyJjYW1wYWlnbklkIjoiMSJ9.aG1hYy12YWxpZC1zaWduYXR1cmUtdG9rZW4',
      },
      createMockReq(),
      previewRes.res,
    );
    expect(previewRes.getStatus()).toBe(200);
    expect(previewRes.getHeaders()['x-cache']).toBe('BYPASS');
    expect(previewRes.getHeaders()['cache-control']).toBe('no-store');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(cacheMap.get(STOREFRONT_HOME_STAGE_CACHE_KEY)?.value).toContain('Halloween Live');
  });

  it('immediately invalidates Redis storefront:home-stage* on Hero Slot CRUD, Kill-Switch, Extend, Sync Status & Force Delete', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const delSafe = vi.fn(async (..._keys: string[]) => 1);
    const delByPatternSafe = vi.fn(async (_pattern: string) => 1);
    const redis = {
      getSafe: vi.fn(async () => null),
      setSafe: vi.fn(async () => true),
      delSafe,
      delByPatternSafe,
    } as unknown as BffRedisService;
    const cacheInvalidation = new CacheInvalidationService(config, redis, proxy);
    const auditRecord = vi.fn(async () => 'audit-1');
    const audit = { record: auditRecord } as unknown as AuditLoggerService;

    const mktCtrl = new AdminStage8MarketingController(
      config,
      proxy,
      cacheInvalidation,
      audit,
    );
    const adminCtrl = new AdminBffController(
      config,
      proxy,
      cacheInvalidation,
      redis,
      audit,
    );

    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      return new Response(
        JSON.stringify({
          success: true,
          data: { id: 'res-1', slug: 'halloween-2026', forced: true, affectedSlotIds: ['slot-1'] },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const superAdmin = makeUser(Role.SUPER_ADMIN, { mfaVerified: true });

    await mktCtrl.createHeroStageSlot(
      { headlineVi: 'Hero Halloween' },
      createMockReq(),
      createCaptureRes().res,
      superAdmin,
    );
    expect(delByPatternSafe).toHaveBeenCalledWith(STOREFRONT_HOME_STAGE_CACHE_PATTERN);
    expect(delSafe).toHaveBeenCalledWith(
      expect.anything(),
      STOREFRONT_HOME_STAGE_CACHE_KEY,
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );

    delByPatternSafe.mockClear();
    await mktCtrl.triggerCampaignKillSwitch(
      'camp-hlw',
      { reason: 'Emergency stop' },
      createMockReq(),
      createCaptureRes().res,
      superAdmin,
    );
    expect(delByPatternSafe).toHaveBeenCalledWith(STOREFRONT_HOME_STAGE_CACHE_PATTERN);
    expect(auditRecord).toHaveBeenCalledWith(
      expect.objectContaining({ action: MarketingAuditAction.CAMPAIGN_KILL_SWITCH }),
    );

    delByPatternSafe.mockClear();
    await mktCtrl.extendCampaign(
      'camp-hlw',
      { extendHours: 24 },
      createMockReq(),
      createCaptureRes().res,
      superAdmin,
    );
    expect(delByPatternSafe).toHaveBeenCalledWith(STOREFRONT_HOME_STAGE_CACHE_PATTERN);

    delByPatternSafe.mockClear();
    await mktCtrl.syncCampaignStatus(
      'camp-hlw',
      { status: 'PAUSED' },
      createMockReq(),
      createCaptureRes().res,
      superAdmin,
    );
    expect(delByPatternSafe).toHaveBeenCalledWith(STOREFRONT_HOME_STAGE_CACHE_PATTERN);

    delByPatternSafe.mockClear();
    await adminCtrl.deleteMediaAsset(
      'asset-video-1',
      { force: 'true' },
      createMockReq(),
      createCaptureRes().res,
      superAdmin,
    );
    expect(delByPatternSafe).toHaveBeenCalledWith(STOREFRONT_HOME_STAGE_CACHE_PATTERN);
    expect(auditRecord).toHaveBeenCalledWith(
      expect.objectContaining({ action: MarketingAuditAction.FORCE_DELETE_ACTIVE_ASSET }),
    );
  });

  it('enforces Reference Lock 409 pass-through & strictly restricts Force Delete + HITL Approve + KOL Settlement Pay to SUPER_ADMIN + 2FA', async () => {
    const config = createMockBffConfig();
    const reflector = new Reflector();
    const adminGuard = new AdminPortalGuard(reflector, config);
    const proxy = new HttpProxyService(config);
    const redis = {
      getSafe: vi.fn(async () => null),
      setSafe: vi.fn(async () => true),
      delSafe: vi.fn(async () => 0),
      delByPatternSafe: vi.fn(async () => 0),
    } as unknown as BffRedisService;
    const cacheInvalidation = new CacheInvalidationService(config, redis, proxy);
    const auditRecord = vi.fn(async () => 'audit-2');
    const audit = { record: auditRecord } as unknown as AuditLoggerService;

    const adminCtrl = new AdminBffController(
      config,
      proxy,
      cacheInvalidation,
      redis,
      audit,
    );
    const mktCtrl = new AdminStage8MarketingController(
      config,
      proxy,
      cacheInvalidation,
      audit,
    );

    const catalogOp = makeUser(Role.CATALOG_AI_OPERATOR, { mfaVerified: false });
    const orderStaff = makeUser(Role.ORDER_STAFF, { mfaVerified: false });
    const warehouseMgr = makeUser(Role.WAREHOUSE_MANAGER, { mfaVerified: true });
    const superAdminNoMfa = makeUser(Role.SUPER_ADMIN, { mfaVerified: false });
    const superAdminMfa = makeUser(Role.SUPER_ADMIN, { mfaVerified: true });

    // 1. RBAC: CATALOG_AI_OPERATOR allowed, ORDER_STAFF & WAREHOUSE_MANAGER blocked 403 on Stage 8 Marketing handlers
    const marketingHandlers = [
      AdminStage8MarketingController.prototype.listHeroStageSlots,
      AdminStage8MarketingController.prototype.createHeroStageSlot,
      AdminStage8MarketingController.prototype.getCampaignWorkspace,
      AdminStage8MarketingController.prototype.triggerCampaignKillSwitch,
      AdminStage8MarketingController.prototype.getCampaignTrueNetRoas,
      AdminStage8MarketingController.prototype.createEditorialArticle,
      AdminStage8MarketingController.prototype.createKolSeeding,
      AdminStage8MarketingController.prototype.assignAffiliateToCampaign,
      AdminStage8MarketingController.prototype.createKolPayoutSettlement,
    ] as Array<(...args: unknown[]) => unknown>;

    for (const handler of marketingHandlers) {
      expect(
        adminGuard.canActivate(
          createGuardContext(catalogOp, handler, AdminStage8MarketingController),
        ),
      ).toBe(true);
      expect(
        adminGuard.canActivate(
          createGuardContext(superAdminMfa, handler, AdminStage8MarketingController),
        ),
      ).toBe(true);

      for (const blockedUser of [orderStaff, warehouseMgr]) {
        let caught: unknown = null;
        try {
          adminGuard.canActivate(
            createGuardContext(blockedUser, handler, AdminStage8MarketingController),
          );
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(HttpException);
        expect((caught as HttpException).getStatus()).toBe(403);
      }
    }

    // 2. Force Delete asset: blocked 403 for non-SUPER_ADMIN & SUPER_ADMIN without 2FA
    for (const denied of [catalogOp, orderStaff, warehouseMgr, superAdminNoMfa]) {
      await expect(
        adminCtrl.deleteMediaAsset(
          'asset-active-1',
          { force: 'true' },
          createMockReq(),
          createCaptureRes().res,
          denied,
        ),
      ).rejects.toMatchObject({ status: 403 });
    }

    // 3. Regular delete returns 409 ASSET_IN_ACTIVE_CAMPAIGN intact to Admin UI
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          success: false,
          error: {
            code: 'ASSET_IN_ACTIVE_CAMPAIGN',
            message: 'Không thể xóa video đang gắn chiến dịch Halloween 2026',
            details: {
              campaignId: 'camp-hlw',
              campaignName: 'Halloween 2026',
              endsAt: '2026-11-01T00:00:00.000Z',
              slotIds: ['slot-1'],
            },
          },
        }),
        { status: 409, headers: { 'content-type': 'application/json' } },
      ),
    );
    const conflictCap = createCaptureRes();
    await adminCtrl.deleteMediaAsset(
      'asset-active-1',
      {},
      createMockReq(),
      conflictCap.res,
      catalogOp,
    );
    expect(conflictCap.getStatus()).toBe(409);
    const conflictBody = conflictCap.getBody() as { error: { code: string; details: { campaignName: string } } };
    expect(conflictBody.error.code).toBe('ASSET_IN_ACTIVE_CAMPAIGN');
    expect(conflictBody.error.details.campaignName).toBe('Halloween 2026');

    // 4. Approve HITL & Mark KOL Settlement Paid: strictly SUPER_ADMIN + 2FA
    for (const denied of [catalogOp, orderStaff, warehouseMgr, superAdminNoMfa]) {
      await expect(
        mktCtrl.approvePromotionHitl(
          'promo-hitl-1',
          { note: 'try bypass' },
          createMockReq(),
          createCaptureRes().res,
          denied,
        ),
      ).rejects.toMatchObject({ status: 403 });

      await expect(
        mktCtrl.markKolPayoutSettlementPaid(
          'settle-1',
          { bankRefCode: 'FT123', paymentAdviceUrl: 'https://cdn/unc.png' },
          createMockReq(),
          createCaptureRes().res,
          denied,
        ),
      ).rejects.toMatchObject({ status: 403 });

      await expect(
        mktCtrl.grantAffiliateDiamondVipPerk(
          'aff-1',
          {},
          createMockReq(),
          createCaptureRes().res,
          denied,
        ),
      ).rejects.toMatchObject({ status: 403 });
    }

    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ success: true, data: { id: 'ok-1', status: 'PAID' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const hitlCap = createCaptureRes();
    await mktCtrl.approvePromotionHitl(
      'promo-hitl-1',
      { note: 'Approved by CEO' },
      createMockReq(),
      hitlCap.res,
      superAdminMfa,
    );
    expect(hitlCap.getStatus()).toBe(200);
    expect(auditRecord).toHaveBeenCalledWith(
      expect.objectContaining({ action: MarketingAuditAction.PROMOTION_HITL_APPROVED }),
    );

    const paidCap = createCaptureRes();
    await mktCtrl.markKolPayoutSettlementPaid(
      'settle-1',
      { bankRefCode: 'FT20261201', paymentAdviceUrl: 'http://127.0.0.1:9000/atelier-assets/unc.webp' },
      createMockReq(),
      paidCap.res,
      superAdminMfa,
    );
    expect(paidCap.getStatus()).toBe(200);
    expect(auditRecord).toHaveBeenCalledWith(
      expect.objectContaining({ action: MarketingAuditAction.KOL_SETTLEMENT_PAID }),
    );

    expect(Permission.MARKETING_HITL_APPROVE).toBe('marketing.hitl.approve');
    expect(Permission.MEDIA_ASSET_FORCE_DELETE).toBe('media.asset.force_delete');
  });

  it('enforces Layer-5 Cost Redaction on True Net ROAS, KOL Seeding & HITL Margin Guard for non-SUPER_ADMIN while preserving full data for SUPER_ADMIN', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const redis = {
      getSafe: vi.fn(async () => null),
      setSafe: vi.fn(async () => true),
      delSafe: vi.fn(async () => 0),
      delByPatternSafe: vi.fn(async () => 0),
    } as unknown as BffRedisService;
    const cacheInvalidation = new CacheInvalidationService(config, redis, proxy);
    const audit = { record: vi.fn(async () => null) } as unknown as AuditLoggerService;
    const mktCtrl = new AdminStage8MarketingController(
      config,
      proxy,
      cacheInvalidation,
      audit,
    );

    const catalogOp = makeUser(Role.CATALOG_AI_OPERATOR, { mfaVerified: false });
    const superAdmin = makeUser(Role.SUPER_ADMIN, { mfaVerified: true });

    const seenUrls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      seenUrls.push(url);
      if (url.includes('/roas')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              campaignId: 'camp-hlw',
              netRevenueVnd: 120_000_000,
              discountTotalVnd: 12_000_000,
              kolTotalCostVnd: 8_000_000,
              cogsWacVnd: 45_000_000,
              seedingCogsVnd: 3_500_000,
              trueNetProfitVnd: 51_500_000,
              trueNetRoas: 4.48,
              weightedAvgCostVnd: 880_000,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          success: true,
          data: [
            {
              id: 'seed-1',
              orderChannel: 'KOL_SEEDING',
              deliverableStatus: 'SENT_SAMPLE',
              seedingCogsVnd: 1_250_000,
              unitCostSnapshotVnd: 625_000,
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    // 1. CATALOG_AI_OPERATOR on ROAS -> 0 cost/WAC/COGS/TrueNetProfit/TrueNetRoas keys + costRedacted: true + includeCostDetails=false
    const opRoasCap = createCaptureRes();
    await mktCtrl.getCampaignTrueNetRoas(
      'camp-hlw',
      { includeCostDetails: 'true' }, // Attempted escalation MUST be forced to false!
      createMockReq(),
      opRoasCap.res,
      catalogOp,
    );
    expect(opRoasCap.getStatus()).toBe(200);
    expect(seenUrls[0]).toContain('includeCostDetails=false');
    expect(findKeyHits(opRoasCap.getBody(), FORBIDDEN_MARKETING_COST_KEYS)).toEqual([]);
    const opRoasData = (opRoasCap.getBody() as { data: Record<string, unknown> }).data;
    expect(opRoasData.netRevenueVnd).toBe(120_000_000);
    expect(opRoasData.costRedacted).toBe(true);

    // 2. SUPER_ADMIN on ROAS -> full WAC/COGS/TrueNetProfit/TrueNetRoas preserved + includeCostDetails=true
    const saRoasCap = createCaptureRes();
    await mktCtrl.getCampaignTrueNetRoas(
      'camp-hlw',
      {},
      createMockReq(),
      saRoasCap.res,
      superAdmin,
    );
    expect(saRoasCap.getStatus()).toBe(200);
    expect(seenUrls[1]).toContain('includeCostDetails=true');
    const saRoasData = (saRoasCap.getBody() as { data: Record<string, unknown> }).data;
    expect(saRoasData.cogsWacVnd).toBe(45_000_000);
    expect(saRoasData.seedingCogsVnd).toBe(3_500_000);
    expect(saRoasData.trueNetProfitVnd).toBe(51_500_000);
    expect(saRoasData.trueNetRoas).toBe(4.48);

    // 3. KOL Seedings -> CATALOG_AI_OPERATOR gets 0 seedingCogsVnd / unitCostSnapshotVnd
    const opSeedCap = createCaptureRes();
    await mktCtrl.listKolSeedings({}, createMockReq(), opSeedCap.res, catalogOp);
    expect(opSeedCap.getStatus()).toBe(200);
    expect(findKeyHits(opSeedCap.getBody(), FORBIDDEN_MARKETING_COST_KEYS)).toEqual([]);

    // 4. HITL Margin Guard sanitizer preserves MARGIN_GUARD_HITL_REQUIRED with 0 WAC numbers
    const hitlSanitized = sanitizeMarginGuardResponse(
      {
        success: true,
        data: {
          id: 'promo-99',
          status: 'PENDING_HITL_APPROVAL',
          marginGuardPassed: false,
          code: 'MARGIN_GUARD_HITL_REQUIRED',
          message: 'Đã lưu nháp chờ SUPER_ADMIN duyệt HITL.',
          weightedAvgCostVnd: 910_000,
          actualMarginPct: 14.2,
        },
      },
      [Role.CATALOG_AI_OPERATOR],
    );
    expect(findKeyHits(hitlSanitized, FORBIDDEN_MARKETING_COST_KEYS)).toEqual([]);
    expect((hitlSanitized as { data: Record<string, unknown> }).data).toEqual({
      marginGuardPassed: false,
      code: 'MARGIN_GUARD_HITL_REQUIRED',
      message: 'Đã lưu nháp chờ SUPER_ADMIN duyệt HITL.',
      status: 'PENDING_HITL_APPROVAL',
      id: 'promo-99',
    });
  });

  it('returns graceful 200 ENDED payload (no 404, no stale video/sale prices) on /bff/v1/storefront/campaigns/:slug and supports /bff/v1/feeds/* aliases', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const redis = {
      getSafe: vi.fn(async () => null),
      setSafe: vi.fn(async () => true),
      delSafe: vi.fn(async () => 0),
      delByPatternSafe: vi.fn(async () => 0),
    } as unknown as BffRedisService;
    const jwtVerifier = {
      verifyRequestOptional: vi.fn(async () => null),
    } as unknown as JwtVerifierService;

    const sfCtrl = new StorefrontStage8GrowthController(config, proxy, redis, jwtVerifier);
    const feedsAlias = new StorefrontStage8FeedsAliasController(
      config,
      proxy,
      redis,
      jwtVerifier,
    );

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/v1/campaigns/public/halloween-2026')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              id: 'camp-hlw',
              slug: 'halloween-2026',
              name: 'Halloween Night 2026',
              status: 'EXPIRED',
              endsAt: '2026-11-01T00:00:00.000Z',
              heroVideoUrl: 'http://127.0.0.1:9000/atelier-assets/old-halloween.mp4',
              flashSales: [{ id: 'fs-old', flashPriceVnd: 990_000 }],
              weightedAvgCostVnd: 800_000,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/v1/catalog/feeds/products')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              items: [
                {
                  skuId: 'sku-1',
                  skuCode: 'TV-SILK-01',
                  productId: 'prod-1',
                  slug: 'ao-lua-kem-nga',
                  title: 'Áo Lụa Kem Ngà',
                  priceVnd: 1_850_000,
                  status: 'ACTIVE',
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ success: true, data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const endedCap = createCaptureRes();
    await sfCtrl.getPublicCampaignBySlug('halloween-2026', createMockReq(), endedCap.res);
    expect(endedCap.getStatus()).toBe(200);
    const endedData = (endedCap.getBody() as { data: Record<string, unknown> }).data;
    expect(endedData.status).toBe('ENDED');
    expect(endedData.heroVideoUrl).toBeNull();
    expect(endedData.videoDesktopUrl).toBeNull();
    expect(endedData.flashSales).toEqual([]);
    expect(endedData.endedMessage).toContain('Chiến dịch đã khép lại');
    expect(findKeyHits(endedCap.getBody(), FORBIDDEN_MARKETING_COST_KEYS)).toEqual([]);

    const feedCap = createCaptureRes();
    await feedsAlias.getTikTokCatalogJsonFeedAlias(createMockReq(), feedCap.res);
    expect(feedCap.getStatus()).toBe(200);
    const feedBody = feedCap.getBody() as { totalActiveProducts: number };
    expect(feedBody.totalActiveProducts).toBe(1);
  });

  it('enriches multi-slide DualZoneSlidingShowcase activeSlides (liveHighlights + promotedProducts), builds TOP 1..N trendingShowcaseItems prioritizing availableQty > 0, and bounds Dynamic Redis TTL to earliest slide endsAt', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const cacheMap = new Map<string, { value: string; ttl?: number }>();
    const redis = {
      getSafe: vi.fn(async (key: string) => cacheMap.get(key)?.value ?? null),
      setSafe: vi.fn(async (key: string, value: string, ttlSeconds?: number) => {
        cacheMap.set(key, { value, ttl: ttlSeconds });
        return true;
      }),
      delSafe: vi.fn(async () => 0),
      delByPatternSafe: vi.fn(async () => 0),
    } as unknown as BffRedisService;
    const jwtVerifier = {
      verifyRequestOptional: vi.fn(async () => null),
    } as unknown as JwtVerifierService;
    const ctrl = new StorefrontStage8GrowthController(config, proxy, redis, jwtVerifier);

    const earliestSlideEnd = new Date(Date.now() + 14_800).toISOString(); // ~14s -> Dynamic TTL 13..15s
    const laterSlideEnd = new Date(Date.now() + 3_600_000).toISOString();

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/internal/marketing/home-stage')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              resolvedAt: new Date().toISOString(),
              nearestTransitionAt: laterSlideEnd,
              isPreview: false,
              autoSlideIntervalMs: 5000,
              activeSlot: {
                id: '83000000-0000-4000-8000-000000000011',
                slotKind: 'CAMPAIGN_TAKEOVER',
                displayMode: 'CAROUSEL_SLIDE',
                priority: 100,
                headlineVi: 'Flash Sale Thiết Kế Nam -40%',
                posterImageUrl: '/campaigns/promo-flash-sale.webp',
                primaryCtaUrl: '/khuyen-mai',
              },
              fallbackSlot: {
                id: '83000000-0000-4000-8000-000000000001',
                slotKind: 'DEFAULT_FALLBACK',
                displayMode: 'CAROUSEL_SLIDE',
                priority: 0,
                headlineVi: 'Bền. Mềm. Không lỗi mốt.',
                posterImageUrl: '/campaigns/hero-left-mo-ban.webp',
                primaryCtaUrl: '/bo-suu-tap',
              },
              activeSlides: [
                {
                  slotId: '83000000-0000-4000-8000-000000000011',
                  campaignId: '81000000-0000-4000-8000-000000000011',
                  targetScope: 'FLASH_SALE_CAMPAIGN',
                  displayMode: 'CAROUSEL_SLIDE',
                  priority: 100,
                  categoryPillLabel: '⚡ Flash Sale',
                  badgeLabel: '⚡ FLASH SALE GIỜ VÀNG',
                  headlineVi: 'Flash Sale Thiết Kế Nam -40%',
                  posterImageUrl: '/campaigns/promo-flash-sale.webp',
                  primaryCtaLabel: 'Săn Sale ngay',
                  primaryCtaUrl: '/khuyen-mai',
                  endsAt: earliestSlideEnd,
                  autoSlideIntervalMs: 5000,
                  liveHighlights: {
                    discountLabel: 'Ưu đãi tới -40%',
                    maxDiscountPct: 40,
                    inStockDesignCount: 0,
                    voucherCode: 'ATELIER10',
                    remainingQuota: 12,
                    endsAt: earliestSlideEnd,
                    statusLabel: '⚡ Còn 12 suất Flash Sale',
                  },
                  promotedProducts: [],
                },
                {
                  slotId: '83000000-0000-4000-8000-000000000012',
                  campaignId: '81000000-0000-4000-8000-000000000012',
                  targetScope: 'SEASONAL_COLLECTION',
                  displayMode: 'CAROUSEL_SLIDE',
                  priority: 90,
                  categoryPillLabel: 'Bộ Sưu Tập Mới',
                  headlineVi: 'Bộ Sưu Tập Nam Mới -20%',
                  posterImageUrl: '/campaigns/hero-left-mo-ban.webp',
                  primaryCtaUrl: '/bo-suu-tap',
                  endsAt: laterSlideEnd,
                  autoSlideIntervalMs: 5000,
                  liveHighlights: null,
                  promotedProducts: [],
                },
                {
                  slotId: '83000000-0000-4000-8000-000000000013',
                  campaignId: '81000000-0000-4000-8000-000000000013',
                  targetScope: 'CUSTOM_URL',
                  displayMode: 'CAROUSEL_SLIDE',
                  priority: 80,
                  categoryPillLabel: 'Ưu Đãi VIP',
                  headlineVi: 'Chiết Khấu VIP Trọn Đời 5%–15%',
                  posterImageUrl: '/campaigns/hero-right-phoi-do-vip.webp',
                  primaryCtaUrl: '/vip',
                  endsAt: laterSlideEnd,
                  autoSlideIntervalMs: 5000,
                  liveHighlights: null,
                  promotedProducts: [],
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/v1/catalog/products')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              items: [
                {
                  id: 'prod-oos',
                  slug: 'ao-khoac-gio-nam-truot-nuoc',
                  name: 'Áo Khoác Gió Trượt Nước (Hết hàng)',
                  status: 'PUBLISHED',
                  variants: [
                    {
                      lookbookMainUrl: '/products/ao-khoac-gio-nam-truot-nuoc-1.webp',
                      rackBackUrl: '/products/ao-khoac-gio-nam-truot-nuoc-2.webp',
                      skus: [{ id: 'sku-oos', sizeCode: 'L', basePriceVnd: 497_000, salePriceVnd: 297_000 }],
                    },
                  ],
                },
                {
                  id: 'prod-polo',
                  slug: 'ao-polo-det-kim-bong-ai-cap',
                  name: 'Áo Polo Dệt Kim Bông Ai Cập',
                  status: 'PUBLISHED',
                  isTryonEnabled: true,
                  weightedAvgCostVnd: 95_000, // Layer-5 field must be stripped!
                  variants: [
                    {
                      lookbookMainUrl: '/products/ao-polo-det-kim-bong-ai-cap-1.webp',
                      rackBackUrl: '/products/ao-polo-det-kim-bong-ai-cap-2.webp',
                      skus: [{ id: 'sku-polo-l', sizeCode: 'L', basePriceVnd: 297_000, salePriceVnd: 238_000 }],
                    },
                  ],
                },
                {
                  id: 'prod-tee',
                  slug: 'ao-thun-nam-coolmax-co-tron',
                  name: 'Áo Thun Nam Coolmax Cổ Tròn',
                  status: 'PUBLISHED',
                  isTryonEnabled: true,
                  variants: [
                    {
                      lookbookMainUrl: '/products/ao-thun-nam-coolmax-co-tron-1.webp',
                      rackBackUrl: '/products/ao-thun-nam-coolmax-co-tron-2.webp',
                      skus: [{ id: 'sku-tee-m', sizeCode: 'M', basePriceVnd: 197_000, salePriceVnd: 187_000 }],
                    },
                  ],
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/v1/flash-sales/active')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: [
              {
                id: 'fs-1',
                status: 'ACTIVE',
                startsAt: new Date(Date.now() - 60_000).toISOString(),
                endsAt: earliestSlideEnd,
                items: [
                  {
                    productId: 'prod-polo',
                    skuId: 'sku-polo-l',
                    originalPriceVnd: 297_000,
                    flashPriceVnd: 178_000, // -40%
                    flashQuota: 15,
                    flashSold: 3,
                    remainingQuota: 12,
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/v1/inventory/availability/batch')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              items: [
                { skuId: 'sku-oos', availableQty: 0 },
                { skuId: 'sku-polo-l', availableQty: 9 },
                { skuId: 'sku-tee-m', availableQty: 14 },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ success: true, data: [] }), { status: 200 });
    });

    const cap = createCaptureRes();
    await ctrl.getStorefrontHomeStage({}, createMockReq(), cap.res);
    expect(cap.getStatus()).toBe(200);
    const rawCapBody = cap.getBody();
    const body = (
      typeof rawCapBody === 'string' ? JSON.parse(rawCapBody) : rawCapBody
    ) as {
      data: {
        activeSlides: Array<Record<string, unknown>>;
        trendingShowcaseItems: Array<Record<string, unknown>>;
        nearestTransitionAt: string;
        autoSlideIntervalMs: number;
      };
    };
    expect(findKeyHits(body, FORBIDDEN_MARKETING_COST_KEYS)).toEqual([]);
    expect(body.data.autoSlideIntervalMs).toBe(5000);
    expect(body.data.activeSlides).toHaveLength(3);
    const firstSlideHl = body.data.activeSlides[0]?.liveHighlights as Record<string, unknown>;
    expect(firstSlideHl.voucherCode).toBe('ATELIER10');
    expect(firstSlideHl.remainingQuota).toBe(12);
    expect(firstSlideHl.maxDiscountPct).toBe(40);
    expect(firstSlideHl.inStockDesignCount).toBeGreaterThanOrEqual(1);
    const firstPromoted = body.data.activeSlides[0]?.promotedProducts as Array<Record<string, unknown>>;
    expect(firstPromoted[0]?.productId).toBe('prod-polo');
    expect(firstPromoted[0]?.salePriceVnd).toBe(178_000);

    // Trending Showcase prioritizes availableQty > 0 (TOP 1 = prod-polo Flash Sale, TOP 2 = prod-tee, TOP 3 = prod-oos)
    expect(body.data.trendingShowcaseItems).toHaveLength(3);
    expect(body.data.trendingShowcaseItems[0]).toMatchObject({
      rankNumber: 1,
      productId: 'prod-polo',
      availableQty: 9,
      isOnSale: true,
      categoryPill: '⚡ Flash Sale',
    });
    expect(body.data.trendingShowcaseItems[1]).toMatchObject({
      rankNumber: 2,
      productId: 'prod-tee',
      availableQty: 14,
    });
    expect(body.data.trendingShowcaseItems[2]).toMatchObject({
      rankNumber: 3,
      productId: 'prod-oos',
      availableQty: 0,
    });

    // Dynamic Redis TTL bounded by earliestSlideEnd (~14s), NOT laterSlideEnd (3600s -> 60s)!
    expect(body.data.nearestTransitionAt).toBe(earliestSlideEnd);
    const cached = cacheMap.get(STOREFRONT_HOME_STAGE_CACHE_KEY);
    expect(cached?.ttl).toBeGreaterThanOrEqual(12);
    expect(cached?.ttl).toBeLessThanOrEqual(15);
  });
});
