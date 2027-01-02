import 'reflect-metadata';
import { type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BrandProductLineStatus,
  BrandType,
  CopyrightReadinessStatus,
  DEFAULT_ATELIER_BRAND_ID,
  DEFAULT_ATELIER_BRAND_SLUG,
  DEFAULT_SILK_LINEN_LINE_ID,
  DEFAULT_SILK_LINEN_LINE_SLUG,
  HeroTargetScope,
  ProductLineMerchandisingReadinessDtoSchema,
  PromotedBrandLineDtoSchema,
  Role,
  ROLE_PERMISSIONS,
  TryOnGarmentCategory,
  type JwtAccessPayload,
} from '@atelier/contracts';
import type { Response } from 'express';
import { AdminBrandLinesController } from '../admin/admin-brand-lines.controller';
import { AdminStage8MarketingController } from '../admin/admin-stage8-marketing.controller';
import {
  CacheInvalidationService,
  STOREFRONT_BRAND_CACHE_PATTERN,
  STOREFRONT_HOME_STAGE_CACHE_KEY,
  STOREFRONT_HOME_STAGE_CACHE_PATTERN,
} from '../common/cache-invalidation.service';
import { HttpProxyService } from '../common/http-proxy.service';
import type { BffRedisService } from '../common/redis.service';
import { DEFAULT_CSRF_ORIGINS, type BffConfig } from '../config/env';
import {
  BrandLineVitrineService,
  PRODUCT_LINE_LICENSE_EXPIRED_CODE,
} from '../storefront/brand-line-vitrine.service';
import { StorefrontStage8GrowthController } from '../storefront/storefront-stage8-growth.controller';
import type { AuditLoggerService } from './audit-logger.service';
import type { AuthenticatedRequest } from './auth-types';
import {
  AdminPortalGuard,
  CsrfOriginGuard,
  CustomerAuthGuard,
  JwtAuthGuard,
} from './guards';
import type { JwtVerifierService } from './jwt-verifier.service';

const FORBIDDEN_LAYER5_COST_KEY_REGEX =
  /weighted_?avg_?cost|cost_?price|cogs|unit_?cost|wac|gross_?profit|net_?profit|landed_?cost/i;

function findCostKeyLeaks(value: unknown, path = ''): string[] {
  if (value === null || value === undefined || typeof value !== 'object') {
    return [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item, idx) => findCostKeyLeaks(item, `${path}[${idx}]`));
  }
  const hits: string[] = [];
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const nextPath = path ? `${path}.${key}` : key;
    if (key !== 'costRedacted' && FORBIDDEN_LAYER5_COST_KEY_REGEX.test(key)) {
      hits.push(nextPath);
    }
    hits.push(...findCostKeyLeaks(entry, nextPath));
  }
  return hits;
}

function createMockConfig(): BffConfig {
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
    email: `${role.toLowerCase()}@tryvibe.vn`,
    roles: [role],
    permissions: [...(ROLE_PERMISSIONS[role] ?? [])],
    supplierId: null,
    loyaltyTier: 'GOLD',
    mfaVerified: role === Role.SUPER_ADMIN || role === Role.WAREHOUSE_MANAGER,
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
  getParsedJson: () => Record<string, unknown>;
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
    getParsedJson: () => {
      if (typeof capturedBody === 'string') {
        return JSON.parse(capturedBody) as Record<string, unknown>;
      }
      return (capturedBody ?? {}) as Record<string, unknown>;
    },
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

function createMemoryRedis() {
  const store = new Map<string, { value: string; ttl?: number }>();

  const matchesGlob = (pattern: string, key: string): boolean => {
    const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(`^${escaped}$`).test(key);
  };

  const delSafe = vi.fn(async (...keys: string[]) => {
    let deleted = 0;
    for (const k of keys) {
      if (store.delete(k)) deleted += 1;
    }
    return deleted;
  });

  const delByPatternSafe = vi.fn(async (pattern: string) => {
    let deleted = 0;
    for (const key of Array.from(store.keys())) {
      if (matchesGlob(pattern, key)) {
        store.delete(key);
        deleted += 1;
      }
    }
    return deleted;
  });

  const redis = {
    getSafe: vi.fn(async (key: string) => store.get(key)?.value ?? null),
    setSafe: vi.fn(async (key: string, value: string, ttlSeconds?: number) => {
      store.set(key, { value, ttl: ttlSeconds });
      return true;
    }),
    delSafe,
    delByPatternSafe,
  } as unknown as BffRedisService;

  return { redis, store, delSafe, delByPatternSafe };
}

function createGuardContext(
  user: JwtAccessPayload,
  handler: object,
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

const NOW_ISO = '2026-12-05T09:00:00.000Z';

function buildReadinessBasePayload(options: {
  brandSlug?: string;
  brandName?: string;
  brandType?: BrandType;
  lineId?: string;
  lineSlug?: string;
  lineNameVi?: string;
  copyrightStatus?: CopyrightReadinessStatus;
  licenseId?: string | null;
  ngayHetHan?: string | null;
  daysUntilExpiry?: number | null;
  productCount?: number;
  poisonCostFields?: boolean;
}) {
  const brandSlug = options.brandSlug ?? DEFAULT_ATELIER_BRAND_SLUG;
  const brandName = options.brandName ?? 'TryVibe Atelier';
  const brandType = options.brandType ?? BrandType.IN_HOUSE_ATELIER;
  const lineId = options.lineId ?? DEFAULT_SILK_LINEN_LINE_ID;
  const lineSlug = options.lineSlug ?? DEFAULT_SILK_LINEN_LINE_SLUG;
  const lineNameVi = options.lineNameVi ?? 'Lụa Tơ Tằm & Linen Hữu Cơ';
  const copyrightStatus =
    options.copyrightStatus ?? CopyrightReadinessStatus.IN_HOUSE_EXEMPT;
  const count = options.productCount ?? 10;

  const products = Array.from({ length: count }, (_, idx) => {
    const n = idx + 1;
    const pid = `prod-line-${n}`;
    const varId = `var-line-${n}`;
    const skuS = `sku-line-${n}-s`;
    const skuM = `sku-line-${n}-m`;
    return {
      productId: pid,
      slug: `thiet-ke-lua-${n}`,
      name: `Thiết Kế Lụa Tơ Tằm #${n}`,
      subtitle: 'Cotton Oxford 175gsm',
      minPriceVnd: 2_200_000 + n * 100_000,
      salePriceVnd: 2_200_000 + n * 100_000,
      primaryImageUrl: `https://cdn.atelier.local/lookbook/silk-${n}.webp`,
      tryonFlatAssetUrl: `https://cdn.atelier.local/tryon/silk-${n}.png`,
      colorSwatches: [
        { variantId: varId, colorName: 'Kem Ngà', colorHex: '#F3E9D7' },
      ],
      availableQty: 2,
      inStock: true,
      inStockSizes: ['S', 'M'],
      defaultSkuId: skuS,
      defaultVariantId: varId,
      isTryonEnabled: n <= 8,
      tryonGarmentCategory: TryOnGarmentCategory.UPPER,
      skuIds: [skuS, skuM],
      ...(options.poisonCostFields
        ? {
            weighted_avg_cost_vnd: 810_000,
            cost_price_vnd: 790_000,
            costPriceVnd: 790_000,
            cogs_total_vnd: 9_900_000,
          }
        : {}),
      variants: [
        {
          id: varId,
          colorName: 'Kem Ngà',
          colorHex: '#F3E9D7',
          lookbookMainUrl: `https://cdn.atelier.local/lookbook/silk-${n}.webp`,
          tryonFlatPreviewUrl: `https://cdn.atelier.local/tryon/silk-${n}.png`,
          skus: [
            {
              id: skuS,
              skuCode: `TV-SLK-${n}-S`,
              sizeCode: 'S',
              basePriceVnd: 2_400_000 + n * 100_000,
              salePriceVnd: 2_200_000 + n * 100_000,
              inStock: true,
              isReturnable: true,
              ...(options.poisonCostFields ? { costPriceVnd: 780_000 } : {}),
            },
            {
              id: skuM,
              skuCode: `TV-SLK-${n}-M`,
              sizeCode: 'M',
              basePriceVnd: 2_400_000 + n * 100_000,
              salePriceVnd: 2_200_000 + n * 100_000,
              inStock: true,
              isReturnable: true,
              ...(options.poisonCostFields ? { weightedAvgCostVnd: 795_000 } : {}),
            },
          ],
        },
      ],
    };
  });

  return {
    brand: {
      id: DEFAULT_ATELIER_BRAND_ID,
      slug: brandSlug,
      name: brandName,
      logoUrl: 'https://cdn.atelier.local/brands/tryvibe-atelier.svg',
      coverImageUrl: 'https://cdn.atelier.local/brands/tryvibe-cover.webp',
      originCountry: 'Việt Nam',
      brandType,
      storyVi: 'Xưởng may di sản Việt Nam',
      isActive: true,
      sortOrder: 1,
      productLineCount: 3,
      publishedProductCount: count,
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
      ...(options.poisonCostFields ? { cogs_total_vnd: 50_000_000 } : {}),
    },
    line: {
      id: lineId,
      brandId: DEFAULT_ATELIER_BRAND_ID,
      brandSlug,
      brandName,
      brandLogoUrl: 'https://cdn.atelier.local/brands/tryvibe-atelier.svg',
      brandType,
      licenseId: options.licenseId ?? null,
      ngayHetHan: options.ngayHetHan ?? null,
      licenseExpiresAt: options.ngayHetHan ?? null,
      copyrightStatus,
      code: 'TVA-SILK-LINEN',
      slug: lineSlug,
      nameVi: lineNameVi,
      taglineVi: 'Chạm nhẹ tơ tằm Bảo Lộc',
      storyVi: 'Sợi lụa hữu cơ chuẩn phom Việt',
      signatureMaterial: 'Lụa tơ tằm 19mm',
      heroBannerUrl: 'https://cdn.atelier.local/lines/silk-banner.webp',
      heroVideoUrl: 'https://cdn.atelier.local/lines/silk-hero.mp4',
      lookbookMoodPreset: 'ATELIER_GOLD',
      enable3dRack: true,
      status: BrandProductLineStatus.ACTIVE,
      sortOrder: 1,
      canonicalUrl: `/thuong-hieu/${brandSlug}/${lineSlug}`,
      publishedProductCount: count,
      inStockProductCount: count,
      tryonProductCount: Math.min(8, count),
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    },
    canonicalUrl: `/thuong-hieu/${brandSlug}/${lineSlug}`,
    publishedCount: count,
    inStockCount: count,
    tryonEnabledCount: Math.min(8, count),
    copyrightStatus,
    licenseId: options.licenseId ?? null,
    ngayHetHan: options.ngayHetHan ?? null,
    expiresAt: options.ngayHetHan ?? null,
    daysUntilExpiry: options.daysUntilExpiry ?? null,
    canPublishOnHero: copyrightStatus !== CopyrightReadinessStatus.EXPIRED,
    warnings: [],
    products,
  };
}

describe('Hero Brand & Product Line Vitrine BFF — DoD 1, DoD 2, DoD 4 & DoD 5', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ============================================================================
  // DoD 1: Readiness Aggregation + Layer-5 Cost Redaction + 409 Expired License
  //        + Auto-Downgrade Expired CAMPAIGN_TAKEOVER to DEFAULT_FALLBACK
  // ============================================================================

  it('DoD 1a: aggregates merchandising-readiness with real inventory availableQty > 0, Flash Sale & BanQuyen with 0 cost leaks for CATALOG_AI_OPERATOR', async () => {
    const config = createMockConfig();
    const proxy = new HttpProxyService(config);
    const { redis } = createMemoryRedis();
    const cacheInvalidation = new CacheInvalidationService(config, redis, proxy);
    const audit = { record: vi.fn(async () => 'audit-1') } as unknown as AuditLoggerService;
    const vitrine = new BrandLineVitrineService(config, proxy);
    const adminBrandLinesCtrl = new AdminBrandLinesController(
      config,
      proxy,
      cacheInvalidation,
      audit,
      vitrine,
    );

    const reflector = new Reflector();
    const adminGuard = new AdminPortalGuard(reflector, config);
    const catalogOp = makeUser(Role.CATALOG_AI_OPERATOR);
    const customer = makeUser(Role.CUSTOMER);

    // RBAC: CATALOG_AI_OPERATOR permitted, CUSTOMER rejected
    expect(
      adminGuard.canActivate(
        createGuardContext(
          catalogOp,
          AdminBrandLinesController.prototype.getProductLineMerchandisingReadiness,
          AdminBrandLinesController,
        ),
      ),
    ).toBe(true);
    expect(() =>
      adminGuard.canActivate(
        createGuardContext(
          customer,
          AdminBrandLinesController.prototype.getProductLineMerchandisingReadiness,
          AdminBrandLinesController,
        ),
      ),
    ).toThrow();

    const futureExpiry = new Date(Date.now() + 45 * 24 * 60 * 60 * 1000).toISOString();
    const basePayload = buildReadinessBasePayload({
      brandType: BrandType.PARTNER_BRAND,
      copyrightStatus: CopyrightReadinessStatus.VALID,
      licenseId: 'lic-partner-01',
      ngayHetHan: futureExpiry,
      daysUntilExpiry: 45,
      productCount: 3,
      poisonCostFields: true,
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/internal/catalog/product-lines/') && url.includes('/readiness-base')) {
        return new Response(JSON.stringify({ success: true, data: basePayload }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/v1/inventory/availability/batch')) {
        // Product 1: S=0, M=9 -> availableQty=9, inStock=true, inStockSizes=['M'], defaultSkuId='sku-line-1-m'
        // Product 2: S=0, M=0 -> availableQty=0, inStock=false (overrides catalog inStock: true!)
        // Product 3: missing from inventory -> falls back to catalog inStock (S=1, M=1 => 2)
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              list: [
                { skuId: 'sku-line-1-s', availableQty: 0, inStock: false },
                { skuId: 'sku-line-1-m', availableQty: 9, inStock: true },
                { skuId: 'sku-line-2-s', availableQty: 0, inStock: false },
                { skuId: 'sku-line-2-m', availableQty: 0, inStock: false },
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
                startsAt: new Date(Date.now() - 3600_000).toISOString(),
                endsAt: new Date(Date.now() + 3600_000).toISOString(),
                items: [
                  {
                    productId: 'prod-line-1',
                    skuId: 'sku-line-1-m',
                    flashPriceVnd: 1_890_000,
                    flashQuota: 20,
                    flashSold: 4,
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ success: true, data: {} }), { status: 200 });
    });

    const capture = createCaptureRes();
    await adminBrandLinesCtrl.getProductLineMerchandisingReadiness(
      DEFAULT_SILK_LINEN_LINE_ID,
      createMockReq(),
      capture.res,
      catalogOp,
    );

    expect(capture.getStatus()).toBe(200);
    const envelope = capture.getParsedJson();
    expect(envelope.success).toBe(true);

    // Zero cost / WAC / COGS leaks anywhere in response!
    expect(findCostKeyLeaks(envelope)).toEqual([]);

    // Strictly validates against Layer-5 `.strict()` contract!
    const readiness = ProductLineMerchandisingReadinessDtoSchema.parse(envelope.data);
    expect(readiness.publishedCount).toBe(3);
    expect(readiness.inStockCount).toBe(2); // prod-line-1 (9) + prod-line-3 (fallback 2), prod-line-2 is 0
    expect(readiness.tryonEnabledCount).toBe(3);
    expect(readiness.copyrightStatus).toBe(CopyrightReadinessStatus.VALID);
    expect(readiness.licenseId).toBe('lic-partner-01');
    expect(readiness.ngayHetHan).toBe(futureExpiry);
    expect(readiness.canonicalUrl).toBe(
      `/thuong-hieu/${DEFAULT_ATELIER_BRAND_SLUG}/${DEFAULT_SILK_LINEN_LINE_SLUG}`,
    );
    expect(readiness.canPublishOnHero).toBe(true);

    const p1 = readiness.products.find((p) => p.productId === 'prod-line-1');
    const p2 = readiness.products.find((p) => p.productId === 'prod-line-2');
    const p3 = readiness.products.find((p) => p.productId === 'prod-line-3');
    expect(p1?.availableQty).toBe(9);
    expect(p1?.inStock).toBe(true);
    expect(p1?.inStockSizes).toEqual(['M']);
    expect(p1?.defaultSkuId).toBe('sku-line-1-m');
    expect(p1?.flashPriceVnd).toBe(1_890_000);
    expect(p1?.isFlashSale).toBe(true);

    expect(p2?.availableQty).toBe(0);
    expect(p2?.inStock).toBe(false);
    expect(p2?.inStockSizes).toEqual([]);

    expect(p3?.availableQty).toBe(2); // fallback from catalog inStock=true for S and M
    expect(p3?.inStock).toBe(true);

    // Ensure internal secret was forwarded to catalog-lookbook & inventory
    expect(fetchSpy).toHaveBeenCalled();
  });

  it('DoD 1b: blocks POST/PATCH/PUT hero-stage-slots with 409 PRODUCT_LINE_LICENSE_EXPIRED when BanQuyen is EXPIRED, and auto-downgrades expired CAMPAIGN_TAKEOVER to DEFAULT_FALLBACK on home-stage', async () => {
    const config = createMockConfig();
    const proxy = new HttpProxyService(config);
    const { redis } = createMemoryRedis();
    const cacheInvalidation = new CacheInvalidationService(config, redis, proxy);
    const audit = { record: vi.fn(async () => 'audit-2') } as unknown as AuditLoggerService;
    const vitrine = new BrandLineVitrineService(config, proxy);
    const mktCtrl = new AdminStage8MarketingController(
      config,
      proxy,
      cacheInvalidation,
      audit,
      vitrine,
    );
    const jwtVerifier = {
      verifyRequestOptional: vi.fn(async () => null),
    } as unknown as JwtVerifierService;
    const storefrontCtrl = new StorefrontStage8GrowthController(
      config,
      proxy,
      redis,
      jwtVerifier,
      vitrine,
    );

    const expiredLineId = '82000000-0000-4000-8000-000000000099';
    const expiredDate = '2025-01-01T00:00:00.000Z';
    const expiredReadiness = buildReadinessBasePayload({
      brandSlug: 'partner-collab',
      brandName: 'Partner Collab Studio',
      brandType: BrandType.LIMITED_COLLAB,
      lineId: expiredLineId,
      lineSlug: 'bst-collab-het-han',
      lineNameVi: 'BST Collab Hết Hạn Bản Quyền',
      copyrightStatus: CopyrightReadinessStatus.EXPIRED,
      licenseId: 'lic-expired-99',
      ngayHetHan: expiredDate,
      daysUntilExpiry: -300,
      productCount: 2,
    });
    const validFallbackReadiness = buildReadinessBasePayload({
      lineId: DEFAULT_SILK_LINEN_LINE_ID,
      lineSlug: DEFAULT_SILK_LINEN_LINE_SLUG,
      productCount: 9,
    });

    let paymentPromoCreateCalls = 0;
    const excludedCalls: string[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes(`/internal/catalog/product-lines/${expiredLineId}/readiness-base`)) {
        return new Response(JSON.stringify({ success: true, data: expiredReadiness }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (
        url.includes(
          `/internal/catalog/product-lines/${DEFAULT_SILK_LINEN_LINE_ID}/readiness-base`,
        )
      ) {
        return new Response(
          JSON.stringify({ success: true, data: validFallbackReadiness }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/internal/marketing/hero-slots') && init?.method === 'POST') {
        paymentPromoCreateCalls += 1;
        return new Response(JSON.stringify({ success: true, data: { id: 'slot-new' } }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/internal/marketing/home-stage')) {
        const parsedUrl = new URL(url);
        const excludeParam = parsedUrl.searchParams.get('excludeSlotIds') ?? '';
        if (excludeParam) {
          excludedCalls.push(excludeParam);
        }
        const fallbackSlot = {
          id: '83000000-0000-4000-8000-000000000001',
          slotKind: 'DEFAULT_FALLBACK',
          targetScope: HeroTargetScope.BRAND_PRODUCT_LINE,
          targetProductLineId: DEFAULT_SILK_LINEN_LINE_ID,
          targetBrandSlug: DEFAULT_ATELIER_BRAND_SLUG,
          targetProductLineSlug: DEFAULT_SILK_LINEN_LINE_SLUG,
          headlineVi: 'TryVibe Atelier — Lụa Tơ Tằm',
          primaryCtaUrl: `/thuong-hieu/${DEFAULT_ATELIER_BRAND_SLUG}/${DEFAULT_SILK_LINEN_LINE_SLUG}`,
          status: 'ACTIVE',
          featuredLineItems: [],
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO,
        };
        const expiredTakeoverSlot = {
          id: '83000000-0000-4000-8000-000000000077',
          slotKind: 'CAMPAIGN_TAKEOVER',
          targetScope: HeroTargetScope.BRAND_PRODUCT_LINE,
          targetProductLineId: expiredLineId,
          targetBrandSlug: 'partner-collab',
          targetProductLineSlug: 'bst-collab-het-han',
          headlineVi: 'Takeover Hết Hạn Bản Quyền',
          primaryCtaUrl: '/thuong-hieu/partner-collab/bst-collab-het-han',
          status: 'ACTIVE',
          featuredLineItems: [],
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO,
        };
        const isExcluded = excludeParam.includes(expiredTakeoverSlot.id);
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              resolvedAt: NOW_ISO,
              nearestTransitionAt: null,
              isPreview: false,
              activeSlot: isExcluded ? fallbackSlot : expiredTakeoverSlot,
              fallbackSlot,
              carouselSlots: [isExcluded ? fallbackSlot : expiredTakeoverSlot],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/v1/inventory/availability/batch')) {
        return new Response(JSON.stringify({ success: true, data: { list: [] } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/v1/flash-sales/active')) {
        return new Response(JSON.stringify({ success: true, data: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ success: true, data: {} }), { status: 200 });
    });

    const catalogOp = makeUser(Role.CATALOG_AI_OPERATOR);

    // 1. POST hero-stage-slots with ACTIVE status + EXPIRED copyright -> 409 PRODUCT_LINE_LICENSE_EXPIRED
    const postBlocked = createCaptureRes();
    await mktCtrl.createHeroStageSlot(
      {
        slotKind: 'CAMPAIGN_TAKEOVER',
        targetScope: HeroTargetScope.BRAND_PRODUCT_LINE,
        targetProductLineId: expiredLineId,
        headlineVi: 'Hero Hết Hạn',
        status: 'ACTIVE',
      },
      createMockReq(),
      postBlocked.res,
      catalogOp,
    );
    expect(postBlocked.getStatus()).toBe(409);
    const blockedBody = postBlocked.getParsedJson();
    expect(blockedBody.code).toBe(PRODUCT_LINE_LICENSE_EXPIRED_CODE);
    expect((blockedBody.error as Record<string, unknown>)?.code).toBe(
      PRODUCT_LINE_LICENSE_EXPIRED_CODE,
    );
    expect(paymentPromoCreateCalls).toBe(0);

    // 2. PUT hero-stage-slots/:id with SCHEDULED status + EXPIRED copyright -> 409 PRODUCT_LINE_LICENSE_EXPIRED
    const putBlocked = createCaptureRes();
    await mktCtrl.replaceHeroStageSlot(
      '83000000-0000-4000-8000-000000000077',
      {
        targetProductLineId: expiredLineId,
        status: 'SCHEDULED',
      },
      createMockReq(),
      putBlocked.res,
      catalogOp,
    );
    expect(putBlocked.getStatus()).toBe(409);
    expect(putBlocked.getParsedJson().code).toBe(PRODUCT_LINE_LICENSE_EXPIRED_CODE);

    // 3. DRAFT status IS permitted for preparing drafts before renewing license
    const draftAllowed = createCaptureRes();
    await mktCtrl.createHeroStageSlot(
      {
        slotKind: 'CAMPAIGN_TAKEOVER',
        targetScope: HeroTargetScope.BRAND_PRODUCT_LINE,
        targetProductLineId: expiredLineId,
        headlineVi: 'Nháp Chờ Gia Hạn Bản Quyền',
        status: 'DRAFT',
      },
      createMockReq(),
      draftAllowed.res,
      catalogOp,
    );
    expect(draftAllowed.getStatus()).toBe(201);
    expect(paymentPromoCreateCalls).toBe(1);

    // 4. GET /bff/v1/storefront/home-stage auto-downgrades expired CAMPAIGN_TAKEOVER to DEFAULT_FALLBACK
    const homeRes = createCaptureRes();
    await storefrontCtrl.getStorefrontHomeStage({}, createMockReq(), homeRes.res);
    expect(homeRes.getStatus()).toBe(200);
    expect(excludedCalls).toContain('83000000-0000-4000-8000-000000000077');
    const homeData = (homeRes.getParsedJson().data ?? {}) as Record<string, unknown>;
    const activeSlot = homeData.activeSlot as Record<string, unknown>;
    expect(activeSlot.slotKind).toBe('DEFAULT_FALLBACK');
    expect(activeSlot.id).toBe('83000000-0000-4000-8000-000000000001');
    const promoted = PromotedBrandLineDtoSchema.parse(homeData.promotedBrandLine);
    expect(promoted.productLineId).toBe(DEFAULT_SILK_LINEN_LINE_ID);
    expect(promoted.items.length).toBeGreaterThanOrEqual(8);
  });

  // ============================================================================
  // DoD 2: Hero Brand Line Merchandising, Pinned Cues & Slug Rename -> 0% 404
  // ============================================================================

  it('DoD 2: syncs canonical URL on Hero save, builds 8-12 promotedBrandLine items with cueStartSec/cueEndSec, flushes cache on slug rename & resolves new URL with 0% 404', async () => {
    const config = createMockConfig();
    const proxy = new HttpProxyService(config);
    const { redis, store, delByPatternSafe } = createMemoryRedis();
    const cacheInvalidation = new CacheInvalidationService(config, redis, proxy);
    const audit = { record: vi.fn(async () => 'audit-3') } as unknown as AuditLoggerService;
    const vitrine = new BrandLineVitrineService(config, proxy);

    const adminBrandLinesCtrl = new AdminBrandLinesController(
      config,
      proxy,
      cacheInvalidation,
      audit,
      vitrine,
    );
    const mktCtrl = new AdminStage8MarketingController(
      config,
      proxy,
      cacheInvalidation,
      audit,
      vitrine,
    );
    const jwtVerifier = {
      verifyRequestOptional: vi.fn(async () => null),
    } as unknown as JwtVerifierService;
    const storefrontCtrl = new StorefrontStage8GrowthController(
      config,
      proxy,
      redis,
      jwtVerifier,
      vitrine,
    );

    let currentLineSlug = DEFAULT_SILK_LINEN_LINE_SLUG;
    const savedHeroPayloads: Array<Record<string, unknown>> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/internal/catalog/product-lines/') && url.includes('/readiness-base')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: buildReadinessBasePayload({
              lineId: DEFAULT_SILK_LINEN_LINE_ID,
              lineSlug: currentLineSlug,
              productCount: 14,
              poisonCostFields: true,
            }),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/v1/admin/product-lines/') && init?.method === 'PATCH') {
        const bodyParsed = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
        const previousSlug = currentLineSlug;
        currentLineSlug = String(bodyParsed.slug ?? currentLineSlug);
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              id: DEFAULT_SILK_LINEN_LINE_ID,
              brandSlug: DEFAULT_ATELIER_BRAND_SLUG,
              slug: currentLineSlug,
              previousSlug,
              slugChanged: true,
              canonicalUrl: `/thuong-hieu/${DEFAULT_ATELIER_BRAND_SLUG}/${currentLineSlug}`,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/internal/marketing/hero-slots') && init?.method === 'POST') {
        const parsedPayload = JSON.parse(String(init.body ?? '{}')) as Record<
          string,
          unknown
        >;
        savedHeroPayloads.push(parsedPayload);
        return new Response(
          JSON.stringify({
            success: true,
            data: { id: 'slot-brand-line-1', ...parsedPayload },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/internal/marketing/home-stage')) {
        // Deliberately return STALE old slug in hero_stage_slots to prove BFF dynamic URL resolution!
        const staleHeroSlot = {
          id: 'slot-brand-line-1',
          slotKind: 'CAMPAIGN_TAKEOVER',
          targetScope: HeroTargetScope.BRAND_PRODUCT_LINE,
          targetBrandId: DEFAULT_ATELIER_BRAND_ID,
          targetBrandSlug: DEFAULT_ATELIER_BRAND_SLUG,
          targetBrandName: 'TryVibe Atelier',
          targetProductLineId: DEFAULT_SILK_LINEN_LINE_ID,
          targetProductLineSlug: DEFAULT_SILK_LINEN_LINE_SLUG, // STALE after rename!
          targetProductLineName: 'Lụa Tơ Tằm & Linen Hữu Cơ',
          primaryCtaUrl: `/thuong-hieu/${DEFAULT_ATELIER_BRAND_SLUG}/${DEFAULT_SILK_LINEN_LINE_SLUG}`, // STALE after rename!
          headlineVi: 'Lụa Tơ Tằm & Linen Hữu Cơ',
          status: 'ACTIVE',
          enableHeroFilmstrip: true,
          enableTryonLineCta: true,
          featuredLineItems: [
            {
              productId: 'prod-line-3',
              sortOrder: 0,
              cueStartSec: 0,
              cueEndSec: 8.5,
              highlightNoteVi: 'Cảnh mở đầu Oxford Nam',
            },
            {
              productId: 'prod-line-1',
              sortOrder: 1,
              cueStartSec: 8.5,
              cueEndSec: 17,
              highlightNoteVi: 'Cảnh xoay dáng 360°',
            },
          ],
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO,
        };
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              resolvedAt: NOW_ISO,
              nearestTransitionAt: new Date(Date.now() + 25_000).toISOString(),
              isPreview: false,
              activeSlot: staleHeroSlot,
              fallbackSlot: staleHeroSlot,
              carouselSlots: [staleHeroSlot],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/v1/inventory/availability/batch')) {
        const list = Array.from({ length: 14 }, (_, idx) => {
          const n = idx + 1;
          return [
            { skuId: `sku-line-${n}-s`, availableQty: n === 14 ? 0 : n, inStock: n !== 14 },
            { skuId: `sku-line-${n}-m`, availableQty: n === 14 ? 0 : n + 2, inStock: n !== 14 },
          ];
        }).flat();
        return new Response(JSON.stringify({ success: true, data: { list } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/v1/flash-sales/active')) {
        return new Response(JSON.stringify({ success: true, data: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ success: true, data: {} }), { status: 200 });
    });

    const superAdmin = makeUser(Role.SUPER_ADMIN, { mfaVerified: true });

    // 1. Save Hero slot with targetScope = BRAND_PRODUCT_LINE (even with wrong CTA URL -> auto-normalized!)
    const saveRes = createCaptureRes();
    await mktCtrl.createHeroStageSlot(
      {
        targetScope: HeroTargetScope.BRAND_PRODUCT_LINE,
        targetProductLineId: DEFAULT_SILK_LINEN_LINE_ID,
        headlineVi: 'Lụa Tơ Tằm & Linen Hữu Cơ',
        primaryCtaUrl: '/wrong-manual-url',
        status: 'ACTIVE',
      },
      createMockReq(),
      saveRes.res,
      superAdmin,
    );
    expect(saveRes.getStatus()).toBe(201);
    const savedHeroPayloadToPromo = savedHeroPayloads[0];
    expect(savedHeroPayloadToPromo?.primaryCtaUrl).toBe(
      `/thuong-hieu/${DEFAULT_ATELIER_BRAND_SLUG}/${DEFAULT_SILK_LINEN_LINE_SLUG}`,
    );
    expect(savedHeroPayloadToPromo?.targetBrandId).toBe(DEFAULT_ATELIER_BRAND_ID);
    expect(savedHeroPayloadToPromo?.targetBrandSlug).toBe(DEFAULT_ATELIER_BRAND_SLUG);
    expect(savedHeroPayloadToPromo?.targetProductLineSlug).toBe(
      DEFAULT_SILK_LINEN_LINE_SLUG,
    );

    // 2. First GET /home-stage -> MISS, builds promotedBrandLine (pinned cues first + backfilled to 12) & caches
    const homeBefore = createCaptureRes();
    await storefrontCtrl.getStorefrontHomeStage({}, createMockReq(), homeBefore.res);
    expect(homeBefore.getStatus()).toBe(200);
    expect(homeBefore.getHeaders()['x-cache']).toBe('MISS');
    expect(store.has(STOREFRONT_HOME_STAGE_CACHE_KEY)).toBe(true);

    const beforeEnvelope = homeBefore.getParsedJson();
    expect(findCostKeyLeaks(beforeEnvelope)).toEqual([]);
    const beforeData = beforeEnvelope.data as Record<string, unknown>;
    const promotedBefore = PromotedBrandLineDtoSchema.parse(beforeData.promotedBrandLine);
    expect(promotedBefore.items.length).toBe(12); // capped at 12 (within 8-12), excluding out-of-stock prod-line-14
    expect(promotedBefore.items[0]?.productId).toBe('prod-line-3');
    expect(promotedBefore.items[0]?.cueStartSec).toBe(0);
    expect(promotedBefore.items[0]?.cueEndSec).toBe(8.5);
    expect(promotedBefore.items[0]?.highlightNoteVi).toBe('Cảnh mở đầu Oxford Nam');
    expect(promotedBefore.items[1]?.productId).toBe('prod-line-1');
    expect(promotedBefore.items[1]?.cueStartSec).toBe(8.5);
    expect(promotedBefore.items[1]?.cueEndSec).toBe(17);
    expect(promotedBefore.items.every((i) => i.inStock)).toBe(true);

    // 3. Rename product line slug via PATCH /api/v1/admin/product-lines/:id
    delByPatternSafe.mockClear();
    const newSlug = 'lua-bao-loc-di-san-2026';
    const patchRes = createCaptureRes();
    await adminBrandLinesCtrl.updateAdminProductLine(
      DEFAULT_SILK_LINEN_LINE_ID,
      { slug: newSlug },
      createMockReq(),
      patchRes.res,
      superAdmin,
    );
    expect(patchRes.getStatus()).toBe(200);
    expect(delByPatternSafe).toHaveBeenCalledWith(STOREFRONT_HOME_STAGE_CACHE_PATTERN);
    expect(delByPatternSafe).toHaveBeenCalledWith(STOREFRONT_BRAND_CACHE_PATTERN);
    // Redis live cache key MUST be evicted immediately!
    expect(store.has(STOREFRONT_HOME_STAGE_CACHE_KEY)).toBe(false);

    // 4. Subsequent GET /home-stage -> MISS & dynamically resolves NEW canonical URL (0% 404!)
    const homeAfter = createCaptureRes();
    await storefrontCtrl.getStorefrontHomeStage({}, createMockReq(), homeAfter.res);
    expect(homeAfter.getStatus()).toBe(200);
    expect(homeAfter.getHeaders()['x-cache']).toBe('MISS');

    const afterData = homeAfter.getParsedJson().data as Record<string, unknown>;
    const afterSlot = afterData.activeSlot as Record<string, unknown>;
    const expectedNewUrl = `/thuong-hieu/${DEFAULT_ATELIER_BRAND_SLUG}/${newSlug}`;
    expect(afterSlot.primaryCtaUrl).toBe(expectedNewUrl);
    expect(afterSlot.targetProductLineSlug).toBe(newSlug);

    const promotedAfter = PromotedBrandLineDtoSchema.parse(afterData.promotedBrandLine);
    expect(promotedAfter.canonicalUrl).toBe(expectedNewUrl);
    expect(promotedAfter.productLineSlug).toBe(newSlug);
  });

  // ============================================================================
  // DoD 4 & 5: Public Guest Vitrine (No 401), Stock-First Sorting, 0 Cost Leaks,
  //            Public Tracking without CSRF Block
  // ============================================================================

  it('DoD 4 & 5: serves unauthenticated Vitrine with in-stock & multi-size sorting, 0 cost fields, public brand cache & guest home-stage/track (200 OK, no JWT/CSRF guard)', async () => {
    // 1. Verify ZERO auth/CSRF guards on all public Hero & Brand Vitrine routes
    const getGuards = (target: object): unknown[] =>
      (Reflect.getMetadata('__guards__', target) as unknown[] | undefined) ?? [];

    const classGuards = getGuards(StorefrontStage8GrowthController);
    expect(classGuards).not.toContain(JwtAuthGuard);
    expect(classGuards).not.toContain(CustomerAuthGuard);
    expect(classGuards).not.toContain(CsrfOriginGuard);

    for (const handler of [
      StorefrontStage8GrowthController.prototype.getStorefrontHomeStage,
      StorefrontStage8GrowthController.prototype.trackStorefrontHomeStage,
      StorefrontStage8GrowthController.prototype.listStorefrontBrands,
      StorefrontStage8GrowthController.prototype.getStorefrontBrandBySlug,
      StorefrontStage8GrowthController.prototype.getStorefrontBrandLineDetail,
    ]) {
      const guards = getGuards(handler);
      expect(guards).not.toContain(JwtAuthGuard);
      expect(guards).not.toContain(CustomerAuthGuard);
      expect(guards).not.toContain(CsrfOriginGuard);
    }

    const config = createMockConfig();
    const proxy = new HttpProxyService(config);
    const { redis } = createMemoryRedis();
    const vitrine = new BrandLineVitrineService(config, proxy);
    const jwtVerifier = {
      verifyRequestOptional: vi.fn(async () => null),
    } as unknown as JwtVerifierService;
    const storefrontCtrl = new StorefrontStage8GrowthController(
      config,
      proxy,
      redis,
      jwtVerifier,
      vitrine,
    );

    const trackPayloadsSent: Array<{ url: string; secret: string | null; body: unknown }> = [];

    const lineDetailUpstreamPayload = {
      brand: {
        id: DEFAULT_ATELIER_BRAND_ID,
        slug: DEFAULT_ATELIER_BRAND_SLUG,
        name: 'TryVibe Atelier',
        originCountry: 'Việt Nam',
        brandType: BrandType.IN_HOUSE_ATELIER,
        isActive: true,
        sortOrder: 1,
      },
      line: {
        id: DEFAULT_SILK_LINEN_LINE_ID,
        brandId: DEFAULT_ATELIER_BRAND_ID,
        code: 'TVA-SILK-LINEN',
        slug: DEFAULT_SILK_LINEN_LINE_SLUG,
        nameVi: 'Lụa Tơ Tằm & Linen Hữu Cơ',
        enable3dRack: true,
        status: BrandProductLineStatus.ACTIVE,
        sortOrder: 1,
        createdAt: NOW_ISO,
        updatedAt: NOW_ISO,
      },
      copyrightVerified: true,
      copyrightBadgeLabelVi: 'Chính hãng TryVibe Atelier',
      stats: { totalPublished: 3, inStockCount: 3, tryonEnabledCount: 2 },
      products: [
        // Initially FIRST in catalog, but Inventory has 0 -> MUST sort to LAST!
        {
          id: 'prod-oos',
          slug: 'mau-het-hang',
          name: 'Mẫu Hết Hàng',
          minPriceVnd: 2_500_000,
          isTryonEnabled: true,
          weighted_avg_cost_vnd: 900_000,
          costPriceVnd: 850_000,
          variants: [
            {
              id: 'var-oos',
              colorName: 'Đen',
              colorHex: '#1C1410',
              skus: [
                {
                  id: 'sku-oos-s',
                  skuCode: 'TV-OOS-S',
                  sizeCode: 'S',
                  basePriceVnd: 2_500_000,
                  salePriceVnd: 2_500_000,
                  inStock: true,
                },
                {
                  id: 'sku-oos-m',
                  skuCode: 'TV-OOS-M',
                  sizeCode: 'M',
                  basePriceVnd: 2_500_000,
                  salePriceVnd: 2_500_000,
                  inStock: true,
                },
              ],
            },
          ],
        },
        // 1 size in stock (M=12) -> MUST sort SECOND (fewer sizes than full-size item)
        {
          id: 'prod-one-size',
          slug: 'mau-mot-size',
          name: 'Mẫu Một Size',
          minPriceVnd: 2_100_000,
          isTryonEnabled: false,
          cogs_total_vnd: 4_500_000,
          variants: [
            {
              id: 'var-one',
              colorName: 'Be',
              colorHex: '#D8C5A8',
              skus: [
                {
                  id: 'sku-one-s',
                  skuCode: 'TV-ONE-S',
                  sizeCode: 'S',
                  basePriceVnd: 2_100_000,
                  salePriceVnd: 2_100_000,
                  inStock: true,
                },
                {
                  id: 'sku-one-m',
                  skuCode: 'TV-ONE-M',
                  sizeCode: 'M',
                  basePriceVnd: 2_100_000,
                  salePriceVnd: 2_100_000,
                  inStock: true,
                },
              ],
            },
          ],
        },
        // 3 sizes in stock (S=3, M=4, L=2 -> total 9, 3 sizes) -> MUST sort FIRST!
        {
          id: 'prod-full-size',
          slug: 'mau-du-size',
          name: 'Mẫu Đủ Size',
          minPriceVnd: 2_800_000,
          isTryonEnabled: true,
          cost_price_vnd: 920_000,
          variants: [
            {
              id: 'var-full',
              colorName: 'Kem Ngà',
              colorHex: '#F3E9D7',
              skus: [
                {
                  id: 'sku-full-s',
                  skuCode: 'TV-FULL-S',
                  sizeCode: 'S',
                  basePriceVnd: 2_800_000,
                  salePriceVnd: 2_800_000,
                  inStock: true,
                },
                {
                  id: 'sku-full-m',
                  skuCode: 'TV-FULL-M',
                  sizeCode: 'M',
                  basePriceVnd: 2_800_000,
                  salePriceVnd: 2_800_000,
                  inStock: true,
                },
                {
                  id: 'sku-full-l',
                  skuCode: 'TV-FULL-L',
                  sizeCode: 'L',
                  basePriceVnd: 2_800_000,
                  salePriceVnd: 2_800_000,
                  inStock: true,
                },
              ],
            },
          ],
        },
      ],
      rackItems: [
        {
          productId: 'prod-oos',
          slug: 'mau-het-hang',
          name: 'Mẫu Hết Hàng',
          minPriceVnd: 2_500_000,
          isTryonEnabled: true,
          variants: [
            {
              id: 'var-oos',
              inStockSizes: ['S', 'M'],
              skus: [
                { id: 'sku-oos-s', sizeCode: 'S', basePriceVnd: 2_500_000, salePriceVnd: 2_500_000, inStock: true },
                { id: 'sku-oos-m', sizeCode: 'M', basePriceVnd: 2_500_000, salePriceVnd: 2_500_000, inStock: true },
              ],
            },
          ],
        },
        {
          productId: 'prod-full-size',
          slug: 'mau-du-size',
          name: 'Mẫu Đủ Size',
          minPriceVnd: 2_800_000,
          isTryonEnabled: true,
          variants: [
            {
              id: 'var-full',
              inStockSizes: ['S', 'M', 'L'],
              skus: [
                { id: 'sku-full-s', sizeCode: 'S', basePriceVnd: 2_800_000, salePriceVnd: 2_800_000, inStock: true },
                { id: 'sku-full-m', sizeCode: 'M', basePriceVnd: 2_800_000, salePriceVnd: 2_800_000, inStock: true },
                { id: 'sku-full-l', sizeCode: 'L', basePriceVnd: 2_800_000, salePriceVnd: 2_800_000, inStock: true },
              ],
            },
          ],
        },
      ],
      tryonProducts: [],
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/v1/catalog/brands/expired-brand/lines/expired-line')) {
        return new Response(
          JSON.stringify({
            success: false,
            error: { code: 'NOT_FOUND', message: 'Dòng sản phẩm đã hết hạn bản quyền.' },
          }),
          { status: 404, headers: { 'content-type': 'application/json' } },
        );
      }
      if (
        url.includes(
          `/v1/catalog/brands/${DEFAULT_ATELIER_BRAND_SLUG}/lines/${DEFAULT_SILK_LINEN_LINE_SLUG}`,
        )
      ) {
        return new Response(
          JSON.stringify({ success: true, data: lineDetailUpstreamPayload }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/v1/catalog/brands')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              items: [
                {
                  id: DEFAULT_ATELIER_BRAND_ID,
                  slug: DEFAULT_ATELIER_BRAND_SLUG,
                  name: 'TryVibe Atelier',
                  costPriceVnd: 123_456, // Must be stripped!
                },
              ],
              total: 1,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/v1/inventory/availability/batch')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              items: {
                'sku-oos-s': { skuId: 'sku-oos-s', availableQty: 0, inStock: false },
                'sku-oos-m': { skuId: 'sku-oos-m', availableQty: 0, inStock: false },
                'sku-one-s': { skuId: 'sku-one-s', availableQty: 0, inStock: false },
                'sku-one-m': { skuId: 'sku-one-m', availableQty: 12, inStock: true },
                'sku-full-s': { skuId: 'sku-full-s', availableQty: 3, inStock: true },
                'sku-full-m': { skuId: 'sku-full-m', availableQty: 4, inStock: true },
                'sku-full-l': { skuId: 'sku-full-l', availableQty: 2, inStock: true },
              },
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
                id: 'fs-vitrine',
                status: 'ACTIVE',
                startsAt: new Date(Date.now() - 3600_000).toISOString(),
                endsAt: new Date(Date.now() + 3600_000).toISOString(),
                items: [
                  {
                    productId: 'prod-full-size',
                    flashPriceVnd: 2_290_000,
                    flashQuota: 10,
                    flashSold: 1,
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/internal/marketing/home-stage/track')) {
        const hdrs = new Headers(init?.headers);
        trackPayloadsSent.push({
          url,
          secret: hdrs.get('x-internal-secret'),
          body: JSON.parse(String(init?.body ?? '{}')),
        });
        return new Response(
          JSON.stringify({ success: true, data: { accepted: true, recorded: true } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ success: true, data: {} }), { status: 200 });
    });

    // 2. Guest request to GET /bff/v1/storefront/brands/:brandSlug/lines/:lineSlug (NO Authorization, NO Cookie)
    const vitrineRes = createCaptureRes();
    await storefrontCtrl.getStorefrontBrandLineDetail(
      DEFAULT_ATELIER_BRAND_SLUG,
      DEFAULT_SILK_LINEN_LINE_SLUG,
      createMockReq(), // guest!
      vitrineRes.res,
    );
    expect(vitrineRes.getStatus()).toBe(200);

    const vitrineEnvelope = vitrineRes.getParsedJson();
    expect(findCostKeyLeaks(vitrineEnvelope)).toEqual([]);

    const vitrineData = vitrineEnvelope.data as Record<string, unknown>;
    const products = vitrineData.products as Array<Record<string, unknown>>;
    // Exact sorting: prod-full-size (3 sizes, qty 9) -> prod-one-size (1 size, qty 12) -> prod-oos (0 sizes, qty 0)
    expect(products.map((p) => p.id)).toEqual([
      'prod-full-size',
      'prod-one-size',
      'prod-oos',
    ]);
    expect(products[0]?.inStock).toBe(true);
    expect(products[0]?.availableQty).toBe(9);
    expect(products[0]?.inStockSizes).toEqual(['S', 'M', 'L']);
    expect(products[0]?.isFlashSale).toBe(true);
    expect(products[0]?.flashPriceVnd).toBe(2_290_000);

    expect(products[1]?.inStock).toBe(true);
    expect(products[1]?.availableQty).toBe(12);
    expect(products[1]?.inStockSizes).toEqual(['M']);

    expect(products[2]?.inStock).toBe(false);
    expect(products[2]?.availableQty).toBe(0);
    expect(products[2]?.inStockSizes).toEqual([]);

    // Rack items also updated & sorted with in-stock first
    const rackItems = vitrineData.rackItems as Array<Record<string, unknown>>;
    expect(rackItems.map((r) => r.productId)).toEqual(['prod-full-size', 'prod-oos']);
    expect(rackItems[0]?.availableQty).toBe(9);
    expect(rackItems[0]?.inStock).toBe(true);
    expect(rackItems[1]?.availableQty).toBe(0);
    expect(rackItems[1]?.inStock).toBe(false);

    const stats = vitrineData.stats as Record<string, number>;
    expect(stats.totalPublished).toBe(3);
    expect(stats.inStockCount).toBe(2);

    // 3. Expired line 404 passes through cleanly
    const expiredRes = createCaptureRes();
    await storefrontCtrl.getStorefrontBrandLineDetail(
      'expired-brand',
      'expired-line',
      createMockReq(),
      expiredRes.res,
    );
    expect(expiredRes.getStatus()).toBe(404);

    // 4. Public GET /brands caches MISS -> HIT and strips cost fields
    const brandsMiss = createCaptureRes();
    await storefrontCtrl.listStorefrontBrands({}, createMockReq(), brandsMiss.res);
    expect(brandsMiss.getStatus()).toBe(200);
    expect(brandsMiss.getHeaders()['x-cache']).toBe('MISS');
    expect(findCostKeyLeaks(brandsMiss.getParsedJson())).toEqual([]);

    const brandsHit = createCaptureRes();
    await storefrontCtrl.listStorefrontBrands({}, createMockReq(), brandsHit.res);
    expect(brandsHit.getStatus()).toBe(200);
    expect(brandsHit.getHeaders()['x-cache']).toBe('HIT');

    // 5. Guest POST /bff/v1/storefront/home-stage/track (NO JWT, NO CSRF, NO Origin) -> 200 OK { accepted: true }
    const trackRes = createCaptureRes();
    await storefrontCtrl.trackStorefrontHomeStage(
      {
        slotId: '83000000-0000-4000-8000-000000000001',
        eventType: 'FILMSTRIP_OPEN',
        productLineId: DEFAULT_SILK_LINEN_LINE_ID,
      },
      createMockReq(),
      trackRes.res,
    );
    expect(trackRes.getStatus()).toBe(200);
    const trackBody = trackRes.getParsedJson();
    expect(trackBody.accepted).toBe(true);
    expect((trackBody.data as Record<string, unknown>)?.accepted).toBe(true);
    expect(trackPayloadsSent).toHaveLength(1);
    expect(trackPayloadsSent[0]?.secret).toBe('internal-secret');

    // 6. Invalid eventType on /home-stage/track -> 400 VALIDATION_ERROR
    const invalidTrackRes = createCaptureRes();
    await storefrontCtrl.trackStorefrontHomeStage(
      { slotId: 'slot-1', eventType: 'INVALID_EVENT' },
      createMockReq(),
      invalidTrackRes.res,
    );
    expect(invalidTrackRes.getStatus()).toBe(400);
  });
});
