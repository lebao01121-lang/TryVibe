import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';
import type { CacheInvalidationService } from '../common/cache-invalidation.service';
import { HttpProxyService } from '../common/http-proxy.service';
import type { BffRedisService } from '../common/redis.service';
import { DEFAULT_CSRF_ORIGINS, type BffConfig } from '../config/env';
import type { AuthenticatedRequest } from '../security/auth-types';
import type { JwtVerifierService } from '../security/jwt-verifier.service';
import { StorefrontBffService } from './storefront-bff.controller';
import {
  escapeCsvField,
  StorefrontStage8FeedsAliasController,
  StorefrontStage8GrowthController,
} from './storefront-stage8-growth.controller';

function createMockConfig(): BffConfig {
  return {
    serviceName: '@atelier/bff',
    port: 4000,
    nodeEnv: 'test',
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
    ollamaMainModel: 'qwen3.5:4b',
    ollamaFastModel: 'qwen3.5:4b',
    ollamaEmbedModel: 'nomic-embed-text',
    ollamaEmbedDim: 768,
    inventoryServiceUrl: 'http://127.0.0.1:4004',
    cartOutfitServiceUrl: 'http://127.0.0.1:4005',
    orderRmaServiceUrl: 'http://127.0.0.1:4006',
    paymentPromoServiceUrl: 'http://127.0.0.1:4007',
    notifyReviewServiceUrl: 'http://127.0.0.1:4008',
    aiTryonServiceUrl: 'http://127.0.0.1:4009',
    mcpCopilotUrl: 'http://127.0.0.1:4010',
    storefrontUrl: 'https://tryvibe.vn',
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

function createCaptureRes(): { res: Response; getStatus: () => number; getBody: () => unknown } {
  let statusCode = 200;
  let capturedBody: unknown;
  const res = {
    setHeader: vi.fn(),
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
  return { res, getStatus: () => statusCode, getBody: () => capturedBody };
}

describe('StorefrontStage8GrowthController — SEC-COM-14 CSV Formula Injection Remediation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('neutralizes leading =, +, -, @, \\t, and \\r in escapeCsvField before RFC 4180 quoting', () => {
    expect(escapeCsvField('=HYPERLINK("http://evil.example","Click")')).toBe(
      `"'=HYPERLINK(""http://evil.example"",""Click"")"`,
    );
    expect(escapeCsvField('+1+2')).toBe("'+1+2");
    expect(escapeCsvField('-2+3')).toBe("'-2+3");
    expect(escapeCsvField('@SUM(A1:A10)')).toBe("'@SUM(A1:A10)");
    expect(escapeCsvField('\t=1+1')).toBe("'\t=1+1");
    expect(escapeCsvField('\r=1+1')).toBe(`"'\r=1+1"`);
    expect(escapeCsvField('  =cmd')).toBe("'  =cmd");
    expect(escapeCsvField('Áo Sơ Mi Oxford, The CEO')).toBe('"Áo Sơ Mi Oxford, The CEO"');
    expect(escapeCsvField('1850000 VND')).toBe('1850000 VND');
  });

  it('emits formula-neutralized CSV cells on GET /bff/v1/storefront/feeds/meta-catalog.csv and /bff/v1/feeds/meta-catalog.csv', async () => {
    const config = createMockConfig();
    const proxy = new HttpProxyService(config);
    const redis = {
      getSafe: vi.fn(async () => null),
      setSafe: vi.fn(async () => true),
      delSafe: vi.fn(async () => 0),
    } as unknown as BffRedisService;
    const jwtVerifier = {
      verifyRequestOptional: vi.fn(async () => null),
    } as unknown as JwtVerifierService;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/v1/catalog/feeds/products') || url.includes('/v1/catalog/products')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              items: [
                {
                  id: 'prod-1',
                  slug: 'ao-lua-test',
                  name: '=HYPERLINK("http://evil.example","Free")',
                  description: '+cmd|\' /C calc\'!A0',
                  brand: '@AttackerBrand',
                  status: 'PUBLISHED',
                  isActive: true,
                  variants: [
                    {
                      id: 'var-1',
                      colorName: '-Black',
                      lookbookMainUrl: '/images/test.webp',
                      skus: [
                        {
                          id: 'sku-1',
                          skuCode: 'TV-CSV-SEC-1',
                          sizeCode: 'M',
                          basePriceVnd: 1_500_000,
                          inStock: true,
                        },
                      ],
                    },
                  ],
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

    const req = {
      headers: {},
      ip: '127.0.0.1',
      socket: { remoteAddress: '127.0.0.1' },
    } as unknown as AuthenticatedRequest;

    const ctrl = new StorefrontStage8GrowthController(config, proxy, redis, jwtVerifier);
    const cap1 = createCaptureRes();
    await ctrl.getMetaCatalogCsvFeed(req, cap1.res);
    expect(cap1.getStatus()).toBe(200);
    const csv1 = String(cap1.getBody());
    expect(csv1).toContain(`"'=HYPERLINK(""http://evil.example"",""Free"")`);
    expect(csv1).toContain("'+cmd|' /C calc'!A0");
    expect(csv1).toContain("'@AttackerBrand");

    const aliasCtrl = new StorefrontStage8FeedsAliasController(config, proxy, redis, jwtVerifier);
    const cap2 = createCaptureRes();
    await aliasCtrl.getMetaCatalogCsvFeedAlias(req, cap2.res);
    expect(cap2.getStatus()).toBe(200);
    expect(String(cap2.getBody())).toContain("'@AttackerBrand");
  });

  it('forwards & distinctly cache-keys ?dong=the-ceo, ?category=ao-thun, ?kieu=ao-thun-det-kim, ?category=phu-kien, pageSize<=200, and preserves ProductSpuDto hierarchy/line fields while stripping Layer-5 cost keys', async () => {
    const config = createMockConfig();
    const proxy = new HttpProxyService(config);
    const cacheStore = new Map<string, string>();
    const redis = {
      getSafe: vi.fn(async (k: string) => cacheStore.get(k) ?? null),
      setSafe: vi.fn(async (k: string, v: string) => {
        cacheStore.set(k, v);
        return true;
      }),
      delSafe: vi.fn(async () => 0),
    } as unknown as BffRedisService;
    const cacheInvalidation = {
      registerLocalInvalidator: vi.fn(),
    } as unknown as CacheInvalidationService;
    const jwtVerifier = {
      verifyRequestOptional: vi.fn(async () => null),
    } as unknown as JwtVerifierService;

    const svc = new StorefrontBffService(config, redis, proxy, cacheInvalidation, jwtVerifier);
    const growthCtrl = new StorefrontStage8GrowthController(config, proxy, redis, jwtVerifier);

    const upstreamUrls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      upstreamUrls.push(url);

      if (url.includes('/v1/catalog/brands/tryvibe-fashion-store/lines/the-ceo-lich-lam')) {
        return new Response(JSON.stringify({ success: false, message: 'Not Found' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/v1/catalog/brands/tryvibe-fashion-store/lines/the-ceo')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              brand: { id: 'b-1', slug: 'tryvibe-fashion-store', name: 'TryVibe Men' },
              line: { id: 'l-ceo', slug: 'the-ceo', nameVi: 'The CEO · Công Sở Nam' },
              products: [
                {
                  id: 'prod-ceo-1',
                  slug: 'ao-so-mi-nam-oxford-tay-dai',
                  name: 'Áo Sơ Mi Nam Oxford Tay Dài',
                  productLineSlug: 'the-ceo',
                  categorySlug: 'ao-so-mi-tay-dai',
                  parentCategorySlug: 'ao-so-mi',
                  categorySlugs: ['ao-so-mi-tay-dai', 'ao-so-mi'],
                  fitType: 'F2_REGULAR',
                  variants: [],
                },
              ],
              rackItems: [],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/v1/catalog/categories')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: [
              { id: 'c-parent', slug: 'ao-thun', name: 'Áo Thun Nam', parentSlug: null, productCount: 14 },
              {
                id: 'c-child',
                slug: 'ao-thun-det-kim',
                name: 'Áo Thun Dệt Kim',
                parentId: 'c-parent',
                parentSlug: 'ao-thun',
                productCount: 3,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      const u = new URL(url);
      const tag =
        u.searchParams.get('dong') ||
        u.searchParams.get('kieu') ||
        u.searchParams.get('category') ||
        'all';
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            items: [
              {
                id: `spu-${tag}`,
                slug: `spu-${tag}-slug`,
                name: `Thiết kế ${tag}`,
                categoryId: 'cat-child-1',
                categorySlug: u.searchParams.get('kieu') ?? 'ao-so-mi-tay-dai',
                categoryName: 'Áo Sơ Mi Tay Dài',
                parentCategoryId: 'cat-parent-1',
                parentCategorySlug: u.searchParams.get('category') ?? 'ao-so-mi',
                parentCategoryName: 'Áo Sơ Mi Nam',
                categorySlugs: ['ao-so-mi-tay-dai', 'ao-so-mi'],
                productLineId: 'line-ceo-id',
                productLineSlug: u.searchParams.get('dong') ?? 'the-ceo',
                productLineName: 'The CEO · Công Sở Nam',
                fitType: 'F2_REGULAR',
                minPriceVnd: 297_000,
                weightedAvgCostVnd: 110_000, // MUST BE STRIPPED!
                costPriceVnd: 105_000, // MUST BE STRIPPED!
                supplierId: 'sup-hidden', // MUST BE STRIPPED!
                variants: [],
              },
            ],
            total: 18,
            page: 1,
            pageSize: Number(u.searchParams.get('pageSize') ?? 20),
            totalPages: 1,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const mockReq = { headers: {}, ip: '127.0.0.1' } as unknown as Request;

    // 1. ?dong=the-ceo&pageSize=500 -> clamps pageSize=200, forwards dong=the-ceo, preserves hierarchy & line fields, strips Layer-5 cost
    const ceoRes = createCaptureRes();
    await svc.handleListProducts({ dong: 'the-ceo', pageSize: '500' }, mockReq, ceoRes.res);
    expect(ceoRes.getStatus()).toBe(200);
    const ceoParsed = JSON.parse(String(ceoRes.getBody())) as {
      data: { pageSize: number; items: Array<Record<string, unknown>> };
    };
    expect(ceoParsed.data.pageSize).toBe(200);
    expect(ceoParsed.data.items[0]).toMatchObject({
      id: 'spu-the-ceo',
      parentCategoryId: 'cat-parent-1',
      parentCategorySlug: 'ao-so-mi',
      parentCategoryName: 'Áo Sơ Mi Nam',
      categorySlugs: ['ao-so-mi-tay-dai', 'ao-so-mi'],
      productLineId: 'line-ceo-id',
      productLineSlug: 'the-ceo',
      productLineName: 'The CEO · Công Sở Nam',
      fitType: 'F2_REGULAR',
    });
    expect(ceoParsed.data.items[0]?.weightedAvgCostVnd).toBeUndefined();
    expect(ceoParsed.data.items[0]?.costPriceVnd).toBeUndefined();
    expect(ceoParsed.data.items[0]?.supplierId).toBeUndefined();

    // 2. ?category=ao-thun, ?kieu=ao-thun-det-kim, ?category=phu-kien & ?dong=seventy-seven each hit upstream with distinct cache keys!
    const aoThunRes = createCaptureRes();
    await svc.handleListProducts({ category: 'ao-thun', pageSize: '120' }, mockReq, aoThunRes.res);
    const detKimRes = createCaptureRes();
    await svc.handleListProducts(
      { kieu: 'ao-thun-det-kim', fit: 'F2', priceBucket: '100k_200k' },
      mockReq,
      detKimRes.res,
    );
    const phuKienRes = createCaptureRes();
    await svc.handleListProducts({ category: 'phu-kien', sale: '1' }, mockReq, phuKienRes.res);
    const s77Res = createCaptureRes();
    await svc.handleListProducts({ dong: 'seventy-seven' }, mockReq, s77Res.res);

    expect(JSON.parse(String(aoThunRes.getBody())).data.items[0].id).toBe('spu-ao-thun');
    expect(JSON.parse(String(detKimRes.getBody())).data.items[0].id).toBe('spu-ao-thun-det-kim');
    expect(JSON.parse(String(phuKienRes.getBody())).data.items[0].id).toBe('spu-phu-kien');
    expect(JSON.parse(String(s77Res.getBody())).data.items[0].id).toBe('spu-seventy-seven');

    expect(cacheStore.has('bff:storefront:products:dong=the-ceo&pageSize=200')).toBe(true);
    expect(cacheStore.has('bff:storefront:products:category=ao-thun&pageSize=120')).toBe(true);
    expect(
      cacheStore.has('bff:storefront:products:fit=F2&kieu=ao-thun-det-kim&priceBucket=100k_200k'),
    ).toBe(true);
    expect(cacheStore.has('bff:storefront:products:category=phu-kien&sale=1')).toBe(true);
    expect(cacheStore.has('bff:storefront:products:dong=seventy-seven')).toBe(true);

    // 3. Categories preserve parentSlug & rolled-up productCount
    const catRes = createCaptureRes();
    await svc.handleListCategories(mockReq, catRes.res);
    const catParsed = JSON.parse(String(catRes.getBody())) as {
      data: Array<Record<string, unknown>>;
    };
    expect(catParsed.data[1]).toMatchObject({
      slug: 'ao-thun-det-kim',
      parentSlug: 'ao-thun',
      productCount: 3,
    });

    // 4. Brand-line detail falls back cleanly from legacy alias `the-ceo-lich-lam` -> canonical `the-ceo`
    const lineRes = createCaptureRes();
    await growthCtrl.getStorefrontBrandLineDetail(
      'tryvibe-fashion-store',
      'the-ceo-lich-lam',
      mockReq as unknown as AuthenticatedRequest,
      lineRes.res,
    );
    expect(lineRes.getStatus()).toBe(200);
    expect(
      upstreamUrls.some((u) => u.endsWith('/v1/catalog/brands/tryvibe-fashion-store/lines/the-ceo')),
    ).toBe(true);
  });
});
