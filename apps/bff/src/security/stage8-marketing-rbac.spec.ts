import { HttpException, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CampaignStatus,
  CampaignType,
  Permission,
  Role,
  ROLE_PERMISSIONS,
  type JwtAccessPayload,
} from '@atelier/contracts';
import type { Request, Response } from 'express';
import { AdminP2Controller } from '../admin/admin-p2.controller';
import { AdminStage8MarketingController } from '../admin/admin-stage8-marketing.controller';
import {
  STOREFRONT_HOME_STAGE_CACHE_KEY,
  type CacheInvalidationService,
} from '../common/cache-invalidation.service';
import { HttpProxyService } from '../common/http-proxy.service';
import type { BffRedisService } from '../common/redis.service';
import { DEFAULT_CSRF_ORIGINS, type BffConfig } from '../config/env';
import { StorefrontBffService } from '../storefront/storefront-bff.controller';
import { StorefrontCheckoutController } from '../storefront/storefront-checkout.controller';
import {
  CustomerStage8GrowthController,
  StorefrontStage8GrowthController,
} from '../storefront/storefront-stage8-growth.controller';
import type { AuditLoggerService } from './audit-logger.service';
import type { AuthenticatedRequest } from './auth-types';
import { AdminPortalGuard } from './guards';
import type { JwtVerifierService } from './jwt-verifier.service';

const FORBIDDEN_LAYER5_COST_KEYS =
  /wac|cogs|landed_?cost|landed_?unit_?cost|allocated_?landed_?cost|gateway_?fee|net_?settled|cost_?price|unit_?cost|gross_?profit|net_?profit|profit_?vnd|profit_?pct|profit_?margin|unit_?profit|gross_?margin|contribution_?margin|actual_?margin|projected_?margin|estimated_?margin|margin_?pct|margin_?vnd|import_?duty|shrinkage_?loss|shipping_?subsidy|inventory_?value|carrier_?fee_?variance|gianhap|gia_nhap/i;

function findKeyHits(
  value: unknown,
  pattern: RegExp,
  options: { allowKeys?: ReadonlySet<string> } = {},
  path = '',
): string[] {
  if (value === null || value === undefined || typeof value !== 'object') {
    return [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item, idx) =>
      findKeyHits(item, pattern, options, `${path}[${idx}]`),
    );
  }
  const hits: string[] = [];
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const nextPath = path ? `${path}.${key}` : key;
    if (!options.allowKeys?.has(key) && pattern.test(key)) {
      hits.push(nextPath);
    }
    hits.push(...findKeyHits(entry, pattern, options, nextPath));
  }
  return hits;
}

function parseCsvRows(csvText: string): string[][] {
  const rows: string[][] = [];
  const lines = csvText.split(/\r?\n/).filter((l) => l.length > 0);
  for (const line of lines) {
    const cells: string[] = [];
    let current = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (inQuotes) {
        if (ch === '"' && line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else if (ch === '"') {
          inQuotes = false;
        } else {
          current += ch;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        cells.push(current);
        current = '';
      } else {
        current += ch;
      }
    }
    cells.push(current);
    rows.push(cells);
  }
  return rows;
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
    email: `${role.toLowerCase()}@atelier.local`,
    roles: [role],
    permissions: [...(ROLE_PERMISSIONS[role] ?? [])],
    supplierId: role === Role.SUPPLIER ? 'sup-silk-001' : null,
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
  getContentType: () => string | null;
} {
  let statusCode = 200;
  let capturedBody: unknown = undefined;
  let contentType: string | null = null;
  const headers: Record<string, unknown> = {};

  const res = {
    setHeader: vi.fn((key: string, val: unknown) => {
      headers[key.toLowerCase()] = val;
    }),
    status: vi.fn((code: number) => {
      statusCode = code;
      return res;
    }),
    type: vi.fn((ct: string) => {
      contentType = ct;
      return res;
    }),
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
    getContentType: () => contentType,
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

function createMockCacheInvalidation(): CacheInvalidationService {
  return {
    invalidateAndRevalidate: vi.fn(async () => ({
      deletedKeys: 1,
      revalidated: true,
      tags: ['storefront'],
      paths: ['/'],
    })),
    invalidatePromotionsAndRevalidate: vi.fn(async () => ({
      deletedKeys: 1,
      revalidated: true,
      tags: ['promotions'],
      paths: ['/'],
    })),
  } as unknown as CacheInvalidationService;
}

function createMockRedis(): BffRedisService {
  const store = new Map<string, string>();
  return {
    getSafe: vi.fn(async (key: string) => store.get(key) ?? null),
    setSafe: vi.fn(async (key: string, val: string) => {
      store.set(key, val);
      return true;
    }),
    delSafe: vi.fn(async () => 0),
    delByPatternSafe: vi.fn(async () => 0),
    incrWithTtlSafe: vi.fn(async () => null),
  } as unknown as BffRedisService;
}

describe('Stage 8 DoD #4 — Social Feeds, Marketing RBAC, Affiliate Payout 2FA, Layer-5 Redaction, Partner Isolation & P&L Integration', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('DoD #4 Feeds: google-shopping.xml, meta-catalog.csv, and tiktok-catalog.json parse cleanly with 100% active products (0 draft/archived), Flash Sale pricing & live stock', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const redis = createMockRedis();
    const jwtVerifier = {
      verifyRequestOptional: vi.fn(async () => null),
    } as unknown as JwtVerifierService;
    const ctrl = new StorefrontStage8GrowthController(config, proxy, redis, jwtVerifier);

    const futureIso = new Date(Date.now() + 3_600_000).toISOString();
    const pastIso = new Date(Date.now() - 3_600_000).toISOString();

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/v1/catalog/feeds/products')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              items: [
                {
                  id: 'sku-silk-s',
                  skuId: 'sku-silk-s',
                  skuCode: 'TV-SILK-KEM-S',
                  productId: 'prod-silk-01',
                  slug: 'ao-so-mi-oxford-the-ceo',
                  title: 'Áo Sơ Mi Oxford "The CEO" & Linen',
                  description: 'May đo chuẩn phom F2 Regular Fit thoáng nhẹ',
                  priceVnd: 2_800_000,
                  status: 'ACTIVE',
                  imageUrl: 'http://127.0.0.1:9000/atelier-public/seed/silk-dress.webp',
                  brand: 'TryVibe Atelier',
                  color: 'Kem Ngà',
                  colorFamily: 'kem',
                  sizeCode: 'S',
                  // Injected Layer-5 / supplier fields that MUST be stripped!
                  costPriceVnd: 950_000,
                  weightedAvgCostVnd: 920_000,
                  grossMarginPct: 67.1,
                  supplierId: 'sup-secret-1',
                },
                {
                  id: 'sku-blazer-m',
                  skuId: 'sku-blazer-m',
                  skuCode: 'TV-BLAZER-DEN-M',
                  productId: 'prod-blazer-02',
                  slug: 'blazer-linen-den-tuyen',
                  title: 'Blazer Linen Đen Tuyền',
                  description: 'Phom dáng công sở thanh lịch, thoáng nhẹ',
                  priceVnd: 3_400_000,
                  status: 'PUBLISHED',
                  imageUrl: '/atelier-public/seed/blazer.webp',
                  brand: 'TryVibe Atelier',
                  color: 'Đen Tuyền',
                  colorFamily: 'den',
                  sizeCode: 'M',
                  costPriceVnd: 1_200_000,
                },
                // MUST BE EXCLUDED (DRAFT / ARCHIVED / INACTIVE)
                {
                  id: 'sku-draft-01',
                  skuId: 'sku-draft-01',
                  skuCode: 'TV-DRAFT-01',
                  productId: 'prod-draft-01',
                  slug: 'san-pham-nhap-chua-mo-ban',
                  title: 'Draft Product Should Never Appear',
                  priceVnd: 1_500_000,
                  status: 'DRAFT',
                },
                {
                  id: 'sku-archived-02',
                  skuId: 'sku-archived-02',
                  skuCode: 'TV-ARCHIVED-02',
                  productId: 'prod-archived-02',
                  slug: 'san-pham-da-luu-tru',
                  title: 'Archived Product Should Never Appear',
                  priceVnd: 1_900_000,
                  status: 'ARCHIVED',
                },
                {
                  id: 'sku-inactive-03',
                  skuId: 'sku-inactive-03',
                  skuCode: 'TV-INACTIVE-03',
                  productId: 'prod-inactive-03',
                  slug: 'san-pham-an',
                  title: 'Inactive Product Should Never Appear',
                  priceVnd: 2_100_000,
                  status: 'ACTIVE',
                  isActive: false,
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
                id: 'fs-01',
                name: 'Flash Sale Lụa Đêm',
                status: 'ACTIVE',
                startsAt: pastIso,
                endsAt: futureIso,
                items: [
                  {
                    id: 'fsi-1',
                    flashSaleId: 'fs-01',
                    productId: 'prod-silk-01',
                    skuId: 'sku-silk-s',
                    skuCode: 'TV-SILK-KEM-S',
                    originalPriceVnd: 2_800_000,
                    flashPriceVnd: 1_990_000,
                    flashQuota: 15,
                    flashSold: 6,
                    remainingQuota: 9,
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
                { skuId: 'sku-silk-s', availableQty: 4 },
                { skuId: 'sku-blazer-m', availableQty: 0 },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      return new Response(JSON.stringify({ success: false }), { status: 404 });
    });

    // 1. Google Shopping RSS 2.0 XML feed
    const xmlCap = createCaptureRes();
    await ctrl.getGoogleShoppingXmlFeed(createMockReq(), xmlCap.res);
    expect(xmlCap.getStatus()).toBe(200);
    expect(xmlCap.getContentType()).toContain('application/xml');
    const xmlStr = String(xmlCap.getBody());
    expect(xmlStr).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(xmlStr).toContain('<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">');
    expect(xmlStr).toContain('</rss>');

    const itemMatches = xmlStr.match(/<item>[\s\S]*?<\/item>/g) ?? [];
    expect(itemMatches).toHaveLength(2);
    expect(xmlStr).toContain('<g:id>TV-SILK-KEM-S</g:id>');
    expect(xmlStr).toContain('<g:price>2800000 VND</g:price>');
    expect(xmlStr).toContain('<g:sale_price>1990000 VND</g:sale_price>');
    expect(xmlStr).toContain('<g:availability>in_stock</g:availability>');
    expect(xmlStr).toContain('<g:availability>out_of_stock</g:availability>');
    expect(xmlStr).toContain('<g:brand>TryVibe Atelier</g:brand>');
    expect(xmlStr).toContain('<g:mpn>TV-SILK-KEM-S</g:mpn>');
    expect(xmlStr).toContain('<g:condition>new</g:condition>');
    expect(xmlStr).toContain('&amp;');
    expect(xmlStr).not.toContain('TV-DRAFT-01');
    expect(xmlStr).not.toContain('TV-ARCHIVED-02');
    expect(xmlStr).not.toContain('TV-INACTIVE-03');
    expect(xmlStr).not.toMatch(/costPrice|weightedAvgCost|grossMargin|sup-secret-1/i);

    // 2. Meta Catalog CSV feed
    const csvCap = createCaptureRes();
    await ctrl.getMetaCatalogCsvFeed(createMockReq(), csvCap.res);
    expect(csvCap.getStatus()).toBe(200);
    expect(csvCap.getContentType()).toContain('text/csv');
    const csvStr = String(csvCap.getBody());
    const csvRows = parseCsvRows(csvStr);
    expect(csvRows[0]).toEqual([
      'id',
      'title',
      'description',
      'availability',
      'condition',
      'price',
      'link',
      'image_link',
      'brand',
      'sale_price',
      'item_group_id',
    ]);
    expect(csvRows).toHaveLength(3); // 1 header + 2 active rows (0 draft/archived/inactive)
    expect(csvRows[1]?.[0]).toBe('TV-SILK-KEM-S');
    expect(csvRows[1]?.[3]).toBe('in_stock');
    expect(csvRows[1]?.[5]).toBe('2800000 VND');
    expect(csvRows[1]?.[9]).toBe('1990000 VND');
    expect(csvRows[2]?.[0]).toBe('TV-BLAZER-DEN-M');
    expect(csvRows[2]?.[3]).toBe('out_of_stock');
    expect(csvStr).not.toContain('TV-DRAFT-01');
    expect(csvStr).not.toContain('TV-ARCHIVED-02');
    expect(csvStr).not.toContain('TV-INACTIVE-03');

    // 3. TikTok Catalog JSON feed
    const jsonCap = createCaptureRes();
    await ctrl.getTikTokCatalogJsonFeed(createMockReq(), jsonCap.res);
    expect(jsonCap.getStatus()).toBe(200);
    expect(jsonCap.getContentType()).toContain('application/json');
    const tiktokBody = jsonCap.getBody() as {
      generatedAt: string;
      totalActiveProducts: number;
      currency: string;
      items: Array<Record<string, unknown>>;
    };
    expect(tiktokBody.currency).toBe('VND');
    expect(tiktokBody.totalActiveProducts).toBe(2);
    expect(tiktokBody.items).toHaveLength(2);
    expect(tiktokBody.items[0]?.id).toBe('TV-SILK-KEM-S');
    expect(tiktokBody.items[0]?.salePriceVnd).toBe(1_990_000);
    expect(tiktokBody.items[0]?.flashSaleActive).toBe(true);
    expect(tiktokBody.items[0]?.availability).toBe('in_stock');
    expect(tiktokBody.items[1]?.availability).toBe('out_of_stock');
    expect(
      tiktokBody.items.some((it) =>
        ['TV-DRAFT-01', 'TV-ARCHIVED-02', 'TV-INACTIVE-03'].includes(String(it.id)),
      ),
    ).toBe(false);
    expect(findKeyHits(tiktokBody, FORBIDDEN_LAYER5_COST_KEYS)).toEqual([]);

    // 4. Products without an image MUST NOT fall back to /atelier-public/seed/atelier-hero-poster.webp
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/v1/catalog/feeds/products')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              items: [
                {
                  id: 'sku-noimg-1',
                  skuId: 'sku-noimg-1',
                  skuCode: 'TV-NOIMG-1',
                  productId: 'prod-noimg-1',
                  slug: 'real-noimg-item',
                  title: 'Real Item Without Image',
                  priceVnd: 1_500_000,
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

    const noImgJson = createCaptureRes();
    await ctrl.getTikTokCatalogJsonFeed(createMockReq(), noImgJson.res);
    const noImgBody = noImgJson.getBody() as { items: Array<Record<string, unknown>> };
    expect(noImgBody.items[0]?.imageLink).toBeNull();
    expect(JSON.stringify(noImgBody)).not.toContain('atelier-public/seed');

    const noImgXml = createCaptureRes();
    await ctrl.getGoogleShoppingXmlFeed(createMockReq(), noImgXml.res);
    expect(String(noImgXml.getBody())).not.toContain('<g:image_link>');
    expect(String(noImgXml.getBody())).not.toContain('atelier-public/seed');

    const noImgCsv = createCaptureRes();
    await ctrl.getMetaCatalogCsvFeed(createMockReq(), noImgCsv.res);
    const noImgRows = parseCsvRows(String(noImgCsv.getBody()));
    expect(noImgRows[1]?.[7]).toBe('');
    expect(String(noImgCsv.getBody())).not.toContain('atelier-public/seed');
  });

  it('DoD #4 RBAC & 2FA: allows CATALOG_AI_OPERATOR on Marketing mutations, blocks ORDER_STAFF with 403, and restricts Affiliate Payout strictly to SUPER_ADMIN + 2FA + audit_logs', async () => {
    const config = createMockBffConfig();
    const reflector = new Reflector();
    const adminGuard = new AdminPortalGuard(reflector, config);
    const proxy = new HttpProxyService(config);
    const cacheInvalidation = createMockCacheInvalidation();
    const auditRecord = vi.fn(async (_entry: { action: string }) => undefined);
    const audit = { record: auditRecord } as unknown as AuditLoggerService;
    const ctrl = new AdminStage8MarketingController(
      config,
      proxy,
      cacheInvalidation,
      audit,
    );

    const catalogOp = makeUser(Role.CATALOG_AI_OPERATOR, { mfaVerified: false });
    const orderStaff = makeUser(Role.ORDER_STAFF, { mfaVerified: false });
    const superAdminNoMfa = makeUser(Role.SUPER_ADMIN, { mfaVerified: false });
    const superAdminMfa = makeUser(Role.SUPER_ADMIN, { mfaVerified: true });

    const marketingHandlers = [
      AdminStage8MarketingController.prototype.listCampaigns,
      AdminStage8MarketingController.prototype.createCampaign,
      AdminStage8MarketingController.prototype.updateCampaign,
      AdminStage8MarketingController.prototype.listFlashSales,
      AdminStage8MarketingController.prototype.createFlashSale,
      AdminStage8MarketingController.prototype.updateFlashSale,
      AdminStage8MarketingController.prototype.createPromoBanner,
      AdminStage8MarketingController.prototype.deletePromoBanner,
      AdminStage8MarketingController.prototype.generatePromotionVoucherCodes,
      AdminStage8MarketingController.prototype.createAffiliate,
      AdminStage8MarketingController.prototype.listAffiliateCommissions,
      AdminStage8MarketingController.prototype.getAttributionAnalytics,
    ] as Array<(...args: unknown[]) => unknown>;

    // 1. CATALOG_AI_OPERATOR is allowed on ALL Marketing management handlers
    for (const handler of marketingHandlers) {
      expect(
        adminGuard.canActivate(
          createGuardContext(catalogOp, handler, AdminStage8MarketingController),
        ),
      ).toBe(true);
    }

    // 2. ORDER_STAFF receives 403 Forbidden on ALL Marketing campaign/flash/automation/affiliate endpoints
    for (const handler of marketingHandlers) {
      let caught: unknown = null;
      try {
        adminGuard.canActivate(
          createGuardContext(orderStaff, handler, AdminStage8MarketingController),
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(HttpException);
      expect((caught as HttpException).getStatus()).toBe(403);
    }

    // 3. Affiliate Payout: CATALOG_AI_OPERATOR & ORDER_STAFF get 403 in Guard AND direct controller call!
    const payoutHandler =
      AdminStage8MarketingController.prototype.createAffiliatePayout as (
        ...args: unknown[]
      ) => unknown;
    for (const deniedUser of [catalogOp, orderStaff, superAdminNoMfa]) {
      let guardErr: unknown = null;
      try {
        adminGuard.canActivate(
          createGuardContext(deniedUser, payoutHandler, AdminStage8MarketingController),
        );
      } catch (err) {
        guardErr = err;
      }
      expect(guardErr).toBeInstanceOf(HttpException);
      expect((guardErr as HttpException).getStatus()).toBe(403);

      await expect(
        ctrl.createAffiliatePayout(
          { commissionIds: ['comm-1'], payoutBatchRef: 'PAY-2026-12' },
          createMockReq(),
          createCaptureRes().res,
          deniedUser,
        ),
      ).rejects.toMatchObject({ status: 403 });
    }

    // 4. SUPER_ADMIN without 2FA also blocked 403 on Loyalty points-adjust
    await expect(
      ctrl.adjustAdminCustomerLoyaltyPoints(
        'cust-1',
        { pointsDelta: 200, reason: 'CSKH compensation' },
        createMockReq(),
        createCaptureRes().res,
        superAdminNoMfa,
      ),
    ).rejects.toMatchObject({ status: 403 });

    // 5. SUPER_ADMIN + 2FA succeeds on Affiliate Payout & records audit_logs!
    expect(
      adminGuard.canActivate(
        createGuardContext(superAdminMfa, payoutHandler, AdminStage8MarketingController),
      ),
    ).toBe(true);

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          success: true,
          data: {
            payoutBatchRef: 'PAY-2026-12-01',
            settledCount: 2,
            totalPaidVnd: 1_200_000,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    const payoutCap = createCaptureRes();
    await ctrl.createAffiliatePayout(
      { commissionIds: ['comm-1', 'comm-2'], payoutBatchRef: 'PAY-2026-12-01' },
      createMockReq(),
      payoutCap.res,
      superAdminMfa,
    );
    expect(payoutCap.getStatus()).toBe(200);
    expect(auditRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'ADMIN_AFFILIATE_PAYOUT_SETTLED',
        resourceType: 'affiliate_commission_payout',
        resourceId: 'PAY-2026-12-01',
      }),
    );

    expect(Permission.MARKETING_CAMPAIGN_MANAGE).toBe('marketing.campaign.manage');
  });

  it('DoD #4 Layer-5 Redaction & Margin Guard: CATALOG_AI_OPERATOR gets 200 with 0 cost/WAC/margin/profit keys and clean MARGIN_GUARD_BLOCKED without cost numbers', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const cacheInvalidation = createMockCacheInvalidation();
    const redis = createMockRedis();
    const audit = { record: vi.fn(async () => undefined) } as unknown as AuditLoggerService;

    const mktCtrl = new AdminStage8MarketingController(
      config,
      proxy,
      cacheInvalidation,
      audit,
    );
    const p2Ctrl = new AdminP2Controller(
      config,
      proxy,
      cacheInvalidation,
      redis,
      audit,
    );

    const catalogOp = makeUser(Role.CATALOG_AI_OPERATOR, { mfaVerified: false });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/v1/campaigns')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: [
              {
                id: 'camp-01',
                code: 'AW2026',
                slug: 'aw-2026',
                name: 'Thu Đông 2026',
                type: CampaignType.SEASONAL_DROP,
                status: CampaignStatus.ACTIVE,
                // Leaky Layer-5 cost/profit fields that BFF MUST strip for CATALOG_AI_OPERATOR!
                weightedAvgCostVnd: 850_000,
                costPriceVnd: 820_000,
                cogsTotalVnd: 12_000_000,
                grossMarginPct: 62.5,
                grossProfitVnd: 20_000_000,
                netProfitVnd: 16_000_000,
                contributionMarginVnd: 15_000_000,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.includes('/v1/promotions')) {
        return new Response(
          JSON.stringify({
            success: false,
            error: {
              code: 'MARGIN_GUARD_BLOCKED',
              message: 'Voucher giảm vượt ngưỡng bảo vệ biên lợi nhuận tối thiểu.',
              details: {
                marginGuardPassed: false,
                code: 'MARGIN_GUARD_BLOCKED',
                message: 'Voucher giảm vượt ngưỡng bảo vệ biên lợi nhuận tối thiểu.',
                // Leaky cost/WAC/actualMargin values that BFF MUST NEVER expose to CATALOG_AI_OPERATOR!
                weightedAvgCostVnd: 920_000,
                unitCostVnd: 900_000,
                actualMarginPct: 11.4,
                projectedMarginPct: 11.4,
                grossProfitVnd: 210_000,
              },
            },
          }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        );
      }

      return new Response(JSON.stringify({ success: true, data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    // 1. CATALOG_AI_OPERATOR reads Campaigns -> 200 OK with 0 Layer-5 cost/WAC/COGS/margin/profit keys
    const campCap = createCaptureRes();
    await mktCtrl.listCampaigns({}, createMockReq(), campCap.res, catalogOp);
    expect(campCap.getStatus()).toBe(200);
    expect(findKeyHits(campCap.getBody(), FORBIDDEN_LAYER5_COST_KEYS)).toEqual([]);
    const campItems = (campCap.getBody() as { data: Array<Record<string, unknown>> }).data;
    expect(campItems[0]?.slug).toBe('aw-2026');

    // 2. Margin Guard violation on POST /api/v1/admin/promotions -> returns ONLY { marginGuardPassed: false, code: 'MARGIN_GUARD_BLOCKED', message } with 0 cost numbers!
    const promoCap = createCaptureRes();
    await p2Ctrl.createPromotion(
      { code: 'DEEP80', minMarginGuardPct: 25, discountValue: 80 },
      createMockReq(),
      promoCap.res,
      catalogOp,
    );
    expect(promoCap.getStatus()).toBe(400);
    const promoBody = promoCap.getBody() as {
      marginGuardPassed: boolean;
      code: string;
      message: string;
      error: { details: Record<string, unknown> };
    };
    expect(promoBody.marginGuardPassed).toBe(false);
    expect(promoBody.code).toBe('MARGIN_GUARD_BLOCKED');
    expect(promoBody.error.details).toEqual({
      marginGuardPassed: false,
      code: 'MARGIN_GUARD_BLOCKED',
      message: 'Voucher giảm vượt ngưỡng bảo vệ biên lợi nhuận tối thiểu.',
    });
    expect(
      findKeyHits(promoBody, FORBIDDEN_LAYER5_COST_KEYS, {
        allowKeys: new Set(['marginGuardPassed', 'minMarginGuardPct']),
      }),
    ).toEqual([]);
  });

  it('wires Affiliate Commission into Layer 4 Contribution Margin of P&L Waterfall (SUPER_ADMIN only) and redacts 100% for CATALOG_AI_OPERATOR & ORDER_STAFF', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const cacheInvalidation = createMockCacheInvalidation();
    const redis = createMockRedis();
    const audit = { record: vi.fn(async () => undefined) } as unknown as AuditLoggerService;
    const p2Ctrl = new AdminP2Controller(
      config,
      proxy,
      cacheInvalidation,
      redis,
      audit,
    );

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/v1/orders/reports/pnl-source')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              gmvVnd: 240_000_000,
              voucherComboDiscountVnd: 15_000_000,
              rmaRefundVnd: 5_000_000,
              netRevenueVnd: 220_000_000,
              realizedCogsVnd: 95_000_000,
              rmaRestockCogsReversalVnd: 2_000_000,
              shippingSubsidyVnd: 4_000_000,
              packagingCostVnd: 3_000_000,
              rmaShrinkageLossVnd: 1_000_000,
              validOrderCount: 120,
              dailySeries: [
                {
                  date: '2026-12-01',
                  validOrderCount: 120,
                  gmvVnd: 240_000_000,
                  voucherComboDiscountVnd: 15_000_000,
                  rmaRefundVnd: 5_000_000,
                  netRevenueVnd: 220_000_000,
                  realizedCogsVnd: 95_000_000,
                  shippingSubsidyVnd: 4_000_000,
                  packagingCostVnd: 3_000_000,
                  rmaShrinkageLossVnd: 1_000_000,
                },
              ],
              topSkus: [],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/v1/payments/reports/pnl-source')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              gatewayFeeVnd: 2_500_000,
              netSettledVnd: 217_500_000,
              affiliateCommissionVnd: 3_500_000,
              dailySeries: [
                {
                  date: '2026-12-01',
                  gatewayFeeVnd: 2_500_000,
                  affiliateCommissionVnd: 3_500_000,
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

    // 1. SUPER_ADMIN gets exact Layer 4 Contribution Margin deducting affiliateCommissionVnd (3.5M)
    // CM = 125M - 4M - 2.5M - 3M - 1M - 3.5M = 111.0M (50.45%)
    const superCap = createCaptureRes();
    await p2Ctrl.getPnlWaterfallReport(
      { range: '30d' },
      createMockReq(),
      superCap.res,
      makeUser(Role.SUPER_ADMIN),
    );
    expect(superCap.getStatus()).toBe(200);
    const superPnl = (superCap.getBody() as { data: Record<string, unknown> }).data;
    expect(superPnl.affiliateCommissionVnd).toBe(3_500_000);
    expect(superPnl.contributionMarginVnd).toBe(111_000_000);
    expect(superPnl.contributionMarginPct).toBe(50.45);

    // 2. CATALOG_AI_OPERATOR & ORDER_STAFF receive 0 cost/margin/profit keys
    for (const role of [Role.CATALOG_AI_OPERATOR, Role.ORDER_STAFF]) {
      const cap = createCaptureRes();
      await p2Ctrl.getPnlWaterfallReport(
        { range: '30d' },
        createMockReq(),
        cap.res,
        makeUser(role),
      );
      expect(cap.getStatus()).toBe(200);
      expect(findKeyHits(cap.getBody(), FORBIDDEN_LAYER5_COST_KEYS)).toEqual([]);
      expect((cap.getBody() as { data: Record<string, unknown> }).data.affiliateCommissionVnd).toBeUndefined();
    }
  });

  it('deduplicates Server-Side Pixel CAPI events, forwards Stage 8 checkout/review params safely, and strips cost fields on Customer Growth routes', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const redis = createMockRedis();
    const cacheInvalidation = createMockCacheInvalidation();
    const customer = makeUser(Role.CUSTOMER, {
      sub: 'cust-growth-01',
      loyaltyTier: 'DIAMOND',
      mfaVerified: false,
    });
    const jwtVerifier = {
      verifyRequestOptional: vi.fn(async () => customer),
    } as unknown as JwtVerifierService;

    const growthCtrl = new StorefrontStage8GrowthController(
      config,
      proxy,
      redis,
      jwtVerifier,
    );
    const custGrowthCtrl = new CustomerStage8GrowthController(config, proxy);
    const checkoutCtrl = new StorefrontCheckoutController(config, proxy, jwtVerifier);
    const storefrontSvc = new StorefrontBffService(
      config,
      redis,
      proxy,
      cacheInvalidation,
      jwtVerifier,
    );

    // 1. Pixel CAPI normalization + event_id deduplication
    const pixelPayload = {
      eventId: 'evt-purchase-001',
      eventName: 'Purchase',
      pageUrl: 'http://127.0.0.1:3000/don-hang/TX-2026-001',
      currency: 'VND',
      valueVnd: 2_450_000,
      productIds: ['prod-silk-01'],
      orderCode: 'TX-2026-001',
      utmSource: 'tiktok',
      utmCampaign: 'drop26',
    };
    const px1 = createCaptureRes();
    await growthCtrl.ingestPixelEvent(pixelPayload, createMockReq(), px1.res);
    expect(px1.getStatus()).toBe(200);
    const px1Data = (px1.getBody() as { data: Record<string, unknown> }).data;
    expect(px1Data.accepted).toBe(true);
    expect(px1Data.deduplicated).toBe(false);
    expect(
      (px1Data.channels as { ga4: { eventName: string } }).ga4.eventName,
    ).toBe('purchase');

    const px2 = createCaptureRes();
    await growthCtrl.ingestPixelEvent(pixelPayload, createMockReq(), px2.res);
    expect(px2.getStatus()).toBe(200);
    expect((px2.getBody() as { data: { deduplicated: boolean } }).data.deduplicated).toBe(
      true,
    );

    // 2. Storefront Checkout forwards sizeCode, shippingPromoCode, loyaltyPointsUsed, UTM/affiliate, and zero-trust binds userId & loyaltyTier
    const capturedRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const parsedBody =
        typeof init?.body === 'string'
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};
      capturedRequests.push({ url, body: parsedBody });
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            ok: true,
            availablePoints: 500,
            weightedAvgCostVnd: 880_000,
            grossMarginPct: 60,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const evalCap = createCaptureRes();
    await checkoutCtrl.evaluatePromotions(
      {
        userId: 'spoofed-other-user',
        loyaltyTier: 'BRONZE',
        voucherCode: 'SILK10',
        shippingPromoCode: 'FREESHIP50',
        items: [{ skuId: 'sku-1', size: 'M', unitPriceVnd: 2_000_000, qty: 1 }],
      },
      createMockReq(),
      evalCap.res,
    );
    expect(evalCap.getStatus()).toBe(200);
    expect(findKeyHits(evalCap.getBody(), FORBIDDEN_LAYER5_COST_KEYS)).toEqual([]);
    const evalForwarded = capturedRequests.find((r) =>
      r.url.includes('/v1/promotions/evaluate'),
    )?.body;
    expect(evalForwarded?.userId).toBe('cust-growth-01');
    expect(evalForwarded?.loyaltyTier).toBe('DIAMOND');
    expect(evalForwarded?.shippingPromoCode).toBe('FREESHIP50');
    expect((evalForwarded?.items as Array<Record<string, unknown>>)[0]?.sizeCode).toBe('M');

    const orderCap = createCaptureRes();
    await checkoutCtrl.createOrder(
      {
        userId: 'spoofed-other-user',
        shipping_promo_code: 'FREESHIP50',
        loyalty_points_used: 150,
        utm_source: 'tiktok',
        utm_campaign: 'drop26',
        affiliate_code: 'KOL01',
        referral_code: 'TV-ABC123',
        landing_path: '/khuyen-mai/drop26',
        items: [{ skuId: 'sku-1', sizeCode: 'S', qty: 1 }],
      },
      createMockReq(),
      orderCap.res,
    );
    expect(orderCap.getStatus()).toBe(200);
    const orderForwarded = capturedRequests.find((r) => r.url.endsWith('/v1/orders'))?.body;
    expect(orderForwarded?.userId).toBe('cust-growth-01');
    expect(orderForwarded?.shippingPromoCode).toBe('FREESHIP50');
    expect(orderForwarded?.loyaltyPointsUsed).toBe(150);
    expect(orderForwarded?.utmSource).toBe('tiktok');
    expect(orderForwarded?.utmCampaign).toBe('drop26');
    expect(orderForwarded?.affiliateCode).toBe('KOL01');
    expect(orderForwarded?.referralCode).toBe('TV-ABC123');
    expect(orderForwarded?.landingPath).toBe('/khuyen-mai/drop26');

    // 3. Review photoUrls XSS validation (blocks javascript:, forwards https://)
    const badReviewCap = createCaptureRes();
    await storefrontSvc.handleCreateReview(
      { productId: 'prod-1', rating: 5, photoUrls: ['javascript:alert(1)'] },
      createMockReq() as unknown as Request,
      badReviewCap.res,
      customer,
    );
    expect(badReviewCap.getStatus()).toBe(400);

    const goodReviewCap = createCaptureRes();
    await storefrontSvc.handleCreateReview(
      {
        productId: 'prod-1',
        rating: 5,
        photoUrls: ['https://cdn.tryvibe.vn/reviews/fit-1.webp'],
      },
      createMockReq() as unknown as Request,
      goodReviewCap.res,
      customer,
    );
    expect(goodReviewCap.getStatus()).toBe(200);

    // 4. Customer Loyalty proxy strips all Layer-5 cost keys
    const loyaltyCap = createCaptureRes();
    await custGrowthCtrl.getMyLoyaltyWallet(
      createMockReq(),
      loyaltyCap.res,
      customer,
    );
    expect(loyaltyCap.getStatus()).toBe(200);
    expect(findKeyHits(loyaltyCap.getBody(), FORBIDDEN_LAYER5_COST_KEYS)).toEqual([]);
  });

  it('DoD #8 YaMe Stage-2 Security: [F-01] SUPER_ADMIN+MFA on VIP perk & points-adjust, [F-03] promo evaluate anti-tamper, [F-06] home-stage preview cache DoS guard & JWT Offer Wallet', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const redis = createMockRedis();
    const cacheInv = createMockCacheInvalidation();
    const audit = { record: vi.fn(async () => undefined) } as unknown as AuditLoggerService;
    const adminCtrl = new AdminStage8MarketingController(config, proxy, cacheInv, audit);

    // [F-01] Non-SUPER_ADMIN and SUPER_ADMIN without MFA are rejected 403 before any upstream call
    const operatorNoMfa: JwtAccessPayload = {
      sub: 'staff-01',
      email: 'ops@tryvibe.vn',
      roles: [Role.CATALOG_AI_OPERATOR],
      mfaVerified: true,
    } as JwtAccessPayload;
    const superNoMfa: JwtAccessPayload = {
      sub: 'founder-01',
      email: 'founder@tryvibe.vn',
      roles: [Role.SUPER_ADMIN],
      mfaVerified: false,
    } as JwtAccessPayload;
    const superWithMfa: JwtAccessPayload = {
      sub: 'founder-01',
      email: 'founder@tryvibe.vn',
      roles: [Role.SUPER_ADMIN],
      mfaVerified: true,
    } as JwtAccessPayload;

    for (const actor of [operatorNoMfa, superNoMfa]) {
      await expect(
        adminCtrl.grantAffiliateDiamondVipPerk('aff-1', {}, createMockReq() as unknown as Request, createCaptureRes().res, actor),
      ).rejects.toBeInstanceOf(HttpException);
      await expect(
        adminCtrl.grantCustomerKolDiamondVipPerk('cust-1', {}, createMockReq() as unknown as Request, createCaptureRes().res, actor),
      ).rejects.toBeInstanceOf(HttpException);
      await expect(
        adminCtrl.adjustAdminCustomerLoyaltyPoints(
          'cust-1',
          { pointsDelta: 200, reason: 'Bù điểm CSKH hợp lệ' },
          createMockReq() as unknown as Request,
          createCaptureRes().res,
          actor,
        ),
      ).rejects.toBeInstanceOf(HttpException);
    }

    const fetchCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      fetchCalls.push({ url, body });
      if (url.includes('/checkout-profile')) {
        return new Response(
          JSON.stringify({ success: true, data: { loyaltyTier: 'GOLD', vipDiscountPct: 12 } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ success: true, data: { ok: true } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const mfaOkCap = createCaptureRes();
    await adminCtrl.adjustAdminCustomerLoyaltyPoints(
      'cust-1',
      { pointsDelta: 200, reason: 'Bù điểm CSKH hợp lệ' },
      createMockReq() as unknown as Request,
      mfaOkCap.res,
      superWithMfa,
    );
    expect(mfaOkCap.getStatus()).toBe(200);

    // [F-03] Anonymous evaluatePromotions strips spoofed loyaltyTier/isFirstOrder/isNewCustomer/vipDiscountPct/unitCostVnd
    const anonJwt = { verifyRequestOptional: vi.fn(async () => null) } as unknown as JwtVerifierService;
    const anonCheckout = new StorefrontCheckoutController(config, proxy, anonJwt);
    fetchCalls.length = 0;
    await anonCheckout.evaluatePromotions(
      {
        userId: 'spoof-uid',
        loyaltyTier: 'DIAMOND',
        isFirstOrder: true,
        isNewCustomer: true,
        vipDiscountPct: 15,
        items: [{ skuId: 'sku-1', unitPriceVnd: 197_000, unitCostVnd: 10_000, qty: 1 }],
      },
      createMockReq(),
      createCaptureRes().res,
    );
    const anonEvalBody = fetchCalls.find((c) => c.url.includes('/v1/promotions/evaluate'))?.body;
    expect(anonEvalBody?.userId).toBeUndefined();
    expect(anonEvalBody?.loyaltyTier).toBeUndefined();
    expect(anonEvalBody?.isFirstOrder).toBeUndefined();
    expect(anonEvalBody?.isNewCustomer).toBeUndefined();
    expect(anonEvalBody?.vipDiscountPct).toBeUndefined();
    expect((anonEvalBody?.items as Array<Record<string, unknown>>)[0]?.unitCostVnd).toBeUndefined();

    // Authenticated evaluatePromotions binds server-fetched vipDiscountPct (12) & GOLD tier
    const authJwt = {
      verifyRequestOptional: vi.fn(async () => ({
        sub: 'cust-vip-12',
        email: 'vip@yame.vn',
        roles: [Role.CUSTOMER],
        loyaltyTier: 'MEMBER',
      })),
    } as unknown as JwtVerifierService;
    const authCheckout = new StorefrontCheckoutController(config, proxy, authJwt);
    fetchCalls.length = 0;
    await authCheckout.evaluatePromotions(
      {
        loyaltyTier: 'DIAMOND',
        vipDiscountPct: 15,
        items: [{ skuId: 'sku-1', unitPriceVnd: 197_000, qty: 1 }],
      },
      createMockReq(),
      createCaptureRes().res,
    );
    const authEvalBody = fetchCalls.find((c) => c.url.includes('/v1/promotions/evaluate'))?.body;
    expect(authEvalBody?.userId).toBe('cust-vip-12');
    expect(authEvalBody?.loyaltyTier).toBe('GOLD');
    expect(authEvalBody?.vipDiscountPct).toBe(12);

    // [F-06] Garbage ?token=bypass123 + ?at=2099-01-01 MUST NOT bypass Redis cache (0 upstream fetch calls)
    await redis.setSafe(
      STOREFRONT_HOME_STAGE_CACHE_KEY,
      JSON.stringify({ success: true, data: { isPreview: false, activeSlot: { id: 'cached-slot' } } }),
      60,
    );
    const growthAnon = new StorefrontStage8GrowthController(config, proxy, redis, anonJwt);
    fetchCalls.length = 0;
    const cachedStageCap = createCaptureRes();
    await growthAnon.getStorefrontHomeStage(
      { at: '2099-01-01T00:00:00.000Z', token: 'garbage-short-token' },
      createMockReq(),
      cachedStageCap.res,
    );
    expect(cachedStageCap.getStatus()).toBe(200);
    expect(fetchCalls).toHaveLength(0);

    // JWT-only Offer Wallet endpoint binds strictly to user.sub (never query/phone)
    fetchCalls.length = 0;
    const walletCap = createCaptureRes();
    await growthAnon.getStorefrontVipWallet(
      createMockReq(),
      walletCap.res,
      {
        sub: 'cust-vip-12',
        email: 'vip@yame.vn',
        roles: [Role.CUSTOMER],
        loyaltyTier: 'GOLD',
      } as JwtAccessPayload,
    );
    expect(walletCap.getStatus()).toBe(200);
    expect(fetchCalls.some((c) => c.url.includes('/customers/cust-vip-12/loyalty'))).toBe(true);
    expect(
      fetchCalls.some((c) => c.url.includes('/promotions/internal/offer-wallet/cust-vip-12')),
    ).toBe(true);
  });
});
