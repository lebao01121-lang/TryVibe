import 'reflect-metadata';
import { HttpException, HttpStatus, type ExecutionContext } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AUTH_REQUIRED_FOR_SERVICE_MESSAGE,
  computeModelComboHash,
  ErrorCode,
  GenderSwitchMode,
  LookbookPresetStatus,
  ModelComboRenderSource,
  ModelComboRenderStatus,
  ModelGender,
  ModelRenderTier,
  OutfitOccasion,
  OutfitSlot,
  ResolveOutfitAction,
  Role,
  VtonQueuePriority,
  type JwtAccessPayload,
} from '@atelier/contracts';
import type { Response } from 'express';
import { HttpProxyService } from '../common/http-proxy.service';
import type { BffRedisService } from '../common/redis.service';
import { DEFAULT_CSRF_ORIGINS, type BffConfig } from '../config/env';
import { BrandLineVitrineService } from '../storefront/brand-line-vitrine.service';
import { CustomerModelStylingController } from '../storefront/customer-model-styling.controller';
import { ModelStylingInventoryService } from '../storefront/model-styling-inventory.service';
import { StorefrontModelStylingController } from '../storefront/storefront-model-styling.controller';
import { StorefrontStage8GrowthController } from '../storefront/storefront-stage8-growth.controller';
import type { AuthenticatedRequest } from './auth-types';
import { CustomerAuthGuard } from './guards';
import type { JwtVerifierService } from './jwt-verifier.service';

const INTERNAL_SECRET = 'internal-secret-stage5';

const FORBIDDEN_COST_KEY_REGEX =
  /cost_?price|weighted_?avg_?cost|unit_?cost_?snapshot|unit_?cost|wac|cogs|margin|gross_?profit|landed_?cost|supplier_?id|wholesale_?cost|gianhap|gia_nhap/i;

const FORBIDDEN_PII_OR_IMAGE_KEY_REGEX =
  /photo|selfie|person_?image|user_?image|image_?base64|preview_?image|avatar|email|phone/i;

function findMatchingKeys(
  value: unknown,
  regex: RegExp,
  path = '',
): string[] {
  if (value === null || value === undefined || typeof value !== 'object') {
    return [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item, idx) =>
      findMatchingKeys(item, regex, `${path}[${idx}]`),
    );
  }
  const hits: string[] = [];
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const nextPath = path ? `${path}.${key}` : key;
    if (regex.test(key)) {
      hits.push(nextPath);
    }
    hits.push(...findMatchingKeys(entry, regex, nextPath));
  }
  return hits;
}

const POISONED_COST_FIELDS: Record<string, unknown> = {
  cost_price_vnd: 640_000,
  costPriceVnd: 640_000,
  weighted_avg_cost_vnd: 675_000,
  weightedAvgCostVnd: 675_000,
  unit_cost_snapshot_vnd: 670_000,
  unitCostSnapshotVnd: 670_000,
  marginPct: 61.5,
  margin_pct: 61.5,
  margin: 0.615,
  cogs: 675_000,
  cogsTotalVnd: 1_350_000,
  grossMarginPct: 61.5,
  landedCostVnd: 710_000,
  supplierId: 'sup-internal-secret-stage5',
};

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
    storefrontUrl: 'http://127.0.0.1:3000',
    revalidateSecret: 'reval-secret',
    internalServiceSecret: INTERNAL_SECRET,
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

function makeCustomer(overrides: Partial<JwtAccessPayload> = {}): JwtAccessPayload {
  const now = Math.floor(Date.now() / 1000);
  return {
    sub: '11111111-1111-4111-8111-aaaaaaaaaaaa',
    email: 'khach.vip@tryvibe.vn',
    roles: [Role.CUSTOMER],
    permissions: [],
    supplierId: null,
    loyaltyTier: 'GOLD',
    mfaVerified: false,
    permissionVersion: 1,
    jti: 'jti-customer-stage5',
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

function createHttpContext(headers: Record<string, string> = {}): ExecutionContext {
  const req = createMockReq(headers);
  return {
    switchToHttp: () => ({
      getRequest: () => req,
      getResponse: () => ({}),
      getNext: () => undefined,
    }),
  } as unknown as ExecutionContext;
}

function createMockRedis(): BffRedisService {
  return {
    getSafe: vi.fn(async () => null),
    setSafe: vi.fn(async () => true),
    delSafe: vi.fn(async () => 1),
    ping: vi.fn(async () => true),
    isConnected: vi.fn(() => true),
  } as unknown as BffRedisService;
}

describe('Chặng 5.3a — BFF Model Styling Conversion, Live Flash Sale Sync, Back-in-Stock & Zero-PII Telemetry (DoD #3, #4, #5)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ============================================================================
  // 1. DoD #3 & #5: Live Flash Sale Sync on bootstrap, resolve-slots, wardrobe-candidates & render-jobs
  // ============================================================================
  it('DoD #3 & #5: applies ACTIVE Flash Sale pricing on bootstrap, resolve-slots, wardrobe-candidates & render-jobs, skips expired/sold-out flash items, and leaks 0 Layer-5 cost keys', async () => {
    const config = createMockConfig();
    const proxy = new HttpProxyService(config);
    const vitrine = new BrandLineVitrineService(config, proxy);
    const inventoryHelper = new ModelStylingInventoryService(config, proxy, vitrine);
    const storefrontCtrl = new StorefrontModelStylingController(
      config,
      proxy,
      inventoryHelper,
    );
    const customerCtrl = new CustomerModelStylingController(
      config,
      proxy,
      inventoryHelper,
    );
    const customer = makeCustomer();

    const modelId = '11111111-1111-4111-8111-111111111111';
    const dressId = '22222222-2222-4222-8222-222222222222';
    const blazerId = '33333333-3333-4333-8333-333333333333';
    const expiredTopId = '44444444-4444-4444-8444-444444444444';
    const expectedHash = computeModelComboHash({
      studioModelId: modelId,
      onePieceProductId: dressId,
      outerwearProductId: blazerId,
    });

    const nowMs = Date.now();
    const activeStartsAt = new Date(nowMs - 30 * 60_000).toISOString();
    const activeEndsAt = new Date(nowMs + 90 * 60_000).toISOString();
    const expiredStartsAt = new Date(nowMs - 4 * 3600_000).toISOString();
    const expiredEndsAt = new Date(nowMs - 10 * 60_000).toISOString();

    const dressProduct = {
      productId: dressId,
      slug: 'dam-lua-tiec-toi',
      title: 'Đầm Lụa Tiệc Tối',
      outfitSlot: OutfitSlot.ONE_PIECE,
      minPriceVnd: 2_500_000,
      basePriceVnd: 2_500_000,
      salePriceVnd: 2_500_000,
      defaultSkuId: 'sku-dress-m',
      inStock: false,
      totalAvailableQty: 0,
      ...POISONED_COST_FIELDS,
      skus: [
        {
          skuId: 'sku-dress-m',
          variantId: 'var-dress-1',
          skuCode: 'TV-DRS-M',
          sizeCode: 'M',
          colorName: 'Kem Ngà',
          colorHex: '#F3ECE1',
          basePriceVnd: 2_500_000,
          salePriceVnd: 2_500_000,
          availableQty: 0,
          inStock: false,
          ...POISONED_COST_FIELDS,
        },
        {
          skuId: 'sku-dress-l',
          variantId: 'var-dress-1',
          skuCode: 'TV-DRS-L',
          sizeCode: 'L',
          colorName: 'Kem Ngà',
          colorHex: '#F3ECE1',
          basePriceVnd: 2_500_000,
          salePriceVnd: 2_500_000,
          availableQty: 0,
          inStock: false,
          ...POISONED_COST_FIELDS,
        },
      ],
    };

    const blazerSoldOutFlashProduct = {
      productId: blazerId,
      slug: 'blazer-kem-nga',
      title: 'Blazer Kem Ngà',
      outfitSlot: OutfitSlot.OUTERWEAR,
      minPriceVnd: 3_200_000,
      basePriceVnd: 3_200_000,
      salePriceVnd: 3_200_000,
      defaultSkuId: 'sku-blazer-m',
      inStock: false,
      totalAvailableQty: 0,
      ...POISONED_COST_FIELDS,
      skus: [
        {
          skuId: 'sku-blazer-m',
          variantId: 'var-blz-1',
          skuCode: 'TV-BLZ-M',
          sizeCode: 'M',
          colorName: 'Kem',
          colorHex: '#EFE6D8',
          basePriceVnd: 3_200_000,
          salePriceVnd: 3_200_000,
          availableQty: 0,
          inStock: false,
          ...POISONED_COST_FIELDS,
        },
      ],
    };

    const expiredFlashTopProduct = {
      productId: expiredTopId,
      slug: 'ao-so-mi-lua-cu',
      title: 'Áo Sơ Mi Lụa (Flash đã hết giờ)',
      outfitSlot: OutfitSlot.TOP,
      minPriceVnd: 1_800_000,
      basePriceVnd: 1_800_000,
      salePriceVnd: 1_800_000,
      defaultSkuId: 'sku-top-expired',
      inStock: false,
      totalAvailableQty: 0,
      ...POISONED_COST_FIELDS,
      skus: [
        {
          skuId: 'sku-top-expired',
          variantId: 'var-top-exp',
          skuCode: 'TV-TOP-EXP',
          sizeCode: 'S',
          colorName: 'Trắng',
          colorHex: '#FFFFFF',
          basePriceVnd: 1_800_000,
          salePriceVnd: 1_800_000,
          availableQty: 0,
          inStock: false,
          ...POISONED_COST_FIELDS,
        },
      ],
    };

    let flashApiCallCount = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);

      if (url.endsWith('/v1/flash-sales/active')) {
        flashApiCallCount += 1;
        return new Response(
          JSON.stringify({
            success: true,
            data: [
              {
                id: 'fs-live-01',
                status: 'ACTIVE',
                startsAt: activeStartsAt,
                endsAt: activeEndsAt,
                items: [
                  // Valid ACTIVE item: 2,500,000 -> 1,750,000 (30% off), 7 remaining
                  {
                    id: 'fsi-dress-m-01',
                    flashSaleId: 'fs-live-01',
                    productId: dressId,
                    skuId: 'sku-dress-m',
                    skuCode: 'TV-DRS-M',
                    originalPriceVnd: 2_500_000,
                    flashPriceVnd: 1_750_000,
                    flashQuota: 10,
                    flashSold: 3,
                  },
                  // Sold-out Flash Sale item (flashSold >= flashQuota) -> MUST be ignored!
                  {
                    id: 'fsi-blazer-soldout',
                    flashSaleId: 'fs-live-01',
                    productId: blazerId,
                    skuId: 'sku-blazer-m',
                    skuCode: 'TV-BLZ-M',
                    originalPriceVnd: 3_200_000,
                    flashPriceVnd: 2_100_000,
                    flashQuota: 10,
                    flashSold: 10,
                  },
                ],
              },
              // Expired Flash Sale event (endsAt <= now) -> MUST be ignored!
              {
                id: 'fs-expired-02',
                status: 'ACTIVE',
                startsAt: expiredStartsAt,
                endsAt: expiredEndsAt,
                items: [
                  {
                    id: 'fsi-top-expired',
                    flashSaleId: 'fs-expired-02',
                    productId: expiredTopId,
                    skuId: 'sku-top-expired',
                    skuCode: 'TV-TOP-EXP',
                    originalPriceVnd: 1_800_000,
                    flashPriceVnd: 990_000,
                    flashQuota: 20,
                    flashSold: 1,
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.endsWith('/v1/inventory/availability/batch')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              items: [
                { skuId: 'sku-dress-m', availableQty: 9 },
                { skuId: 'sku-dress-l', availableQty: 4 },
                { skuId: 'sku-blazer-m', availableQty: 5 },
                { skuId: 'sku-top-expired', availableQty: 6 },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.includes('/v1/model-styling/bootstrap')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              ...POISONED_COST_FIELDS,
              studioModels: [],
              presets: [
                {
                  id: 'preset-flash-01',
                  slug: 'tiectoi-flash-sale',
                  titleVi: 'Tiệc Tối Giờ Vàng',
                  occasion: OutfitOccasion.TIEC_TOI,
                  studioModelId: modelId,
                  comboHash: expectedHash,
                  heroImageUrl: '/studio-looks/tiectoi.jpg',
                  status: LookbookPresetStatus.PUBLISHED,
                  sortOrder: 1,
                  slots: {
                    onePieceProductId: dressId,
                    outerwearProductId: blazerId,
                    items: [
                      {
                        slot: OutfitSlot.ONE_PIECE,
                        productId: dressId,
                        skuId: 'sku-dress-m',
                        priceVnd: 2_500_000,
                      },
                    ],
                  },
                  hotspots: [],
                  resolvedProducts: [
                    dressProduct,
                    blazerSoldOutFlashProduct,
                    expiredFlashTopProduct,
                  ],
                  ...POISONED_COST_FIELDS,
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.endsWith('/v1/model-styling/resolve-slots')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              applied: true,
              requiresGenderConfirm: false,
              suggestedGender: null,
              confirmMessageVi: null,
              activeStudioModelId: modelId,
              activeModelGender: ModelGender.FEMALE,
              genderSwitchMode: GenderSwitchMode.AUTO,
              slots: { onePieceProductId: dressId, outerwearProductId: blazerId },
              comboHash: expectedHash,
              cacheHit: true,
              comboRecord: {
                id: 'combo-flash-01',
                comboHash: expectedHash,
                studioModelId: modelId,
                topProductId: null,
                bottomProductId: null,
                onePieceProductId: dressId,
                outerwearProductId: blazerId,
                frontImageUrl: '/studio-looks/tiectoi.jpg',
                hotspots: [],
                renderSource: ModelComboRenderSource.ADMIN_PREBAKE,
                hitCount: 5,
                isVerified: true,
                ...POISONED_COST_FIELDS,
              },
              hotspots: [],
              autoSwitchedGender: false,
              switchNoticeVi: null,
              purgedSlots: [],
              autoFilledSlots: [],
              undoSnapshot: null,
              resolvedProducts: [dressProduct, blazerSoldOutFlashProduct],
              ...POISONED_COST_FIELDS,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.includes('/v1/model-styling/wardrobe-candidates')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              items: [dressProduct, blazerSoldOutFlashProduct, expiredFlashTopProduct],
              total: 3,
              page: 1,
              limit: 12,
              ...POISONED_COST_FIELDS,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.includes('/v1/model-styling/render-jobs/job-flash-01')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              jobId: 'job-flash-01',
              comboHash: expectedHash,
              studioModelId: modelId,
              priorityClass: VtonQueuePriority.P2_MODEL_COMBO_ONDEMAND,
              status: ModelComboRenderStatus.SUCCEEDED,
              renderTier: ModelRenderTier.TIER2_ONDEMAND_AI,
              queuePosition: 0,
              resultImageUrl: '/atelier-assets/model-combos/flash-done.webp',
              resolvedProducts: [dressProduct, blazerSoldOutFlashProduct],
              createdAt: activeStartsAt,
              ...POISONED_COST_FIELDS,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      throw new Error(`Unexpected upstream call: ${url}`);
    });

    type EnrichedProductShape = {
      productId: string;
      flashSaleActive: boolean;
      flashSalePriceVnd?: number;
      flashSaleItemId?: string | null;
      flashQuotaRemaining?: number;
      salePriceVnd?: number;
      effectivePriceVnd?: number;
      discountPct?: number;
      availableQty: number;
      skus: Array<{
        skuId: string;
        flashSaleActive: boolean;
        flashSalePriceVnd?: number;
        flashSaleItemId?: string | null;
        flashQuotaRemaining?: number;
        salePriceVnd: number;
        effectivePriceVnd?: number;
        discountPct?: number;
        availableQty: number;
      }>;
    };

    const assertDressFlashAndNonFlash = (products: EnrichedProductShape[]) => {
      const dress = products.find((p) => p.productId === dressId)!;
      expect(dress).toMatchObject({
        flashSaleActive: true,
        flashSalePriceVnd: 1_750_000,
        flashSaleItemId: 'fsi-dress-m-01',
        flashQuotaRemaining: 7,
        salePriceVnd: 1_750_000,
        effectivePriceVnd: 1_750_000,
        discountPct: 30,
        availableQty: 13,
      });
      // Exact SKU sku-dress-m has Flash Sale active; sibling sku-dress-l does NOT
      expect(dress.skus[0]).toMatchObject({
        skuId: 'sku-dress-m',
        flashSaleActive: true,
        flashSalePriceVnd: 1_750_000,
        flashSaleItemId: 'fsi-dress-m-01',
        flashQuotaRemaining: 7,
        salePriceVnd: 1_750_000,
        effectivePriceVnd: 1_750_000,
        discountPct: 30,
        availableQty: 9,
      });
      expect(dress.skus[1]).toMatchObject({
        skuId: 'sku-dress-l',
        flashSaleActive: false,
        salePriceVnd: 2_500_000,
        availableQty: 4,
      });

      // Sold-out flash item (flashSold === flashQuota) MUST be ignored
      const blazer = products.find((p) => p.productId === blazerId)!;
      expect(blazer.flashSaleActive).toBe(false);
      expect(blazer.salePriceVnd).toBe(3_200_000);
      expect(blazer.skus[0]?.flashSaleActive).toBe(false);
      expect(blazer.skus[0]?.salePriceVnd).toBe(3_200_000);

      // Expired flash event (endsAt <= now) MUST be ignored
      const expired = products.find((p) => p.productId === expiredTopId);
      if (expired) {
        expect(expired.flashSaleActive).toBe(false);
        expect(expired.salePriceVnd).toBe(1_800_000);
        expect(expired.skus[0]?.flashSaleActive).toBe(false);
      }
    };

    // (1) GET bootstrap
    const bootCap = createCaptureRes();
    await storefrontCtrl.getBootstrap(createMockReq(), bootCap.res, {});
    expect(bootCap.getStatus()).toBe(200);
    expect(findMatchingKeys(bootCap.getBody(), FORBIDDEN_COST_KEY_REGEX)).toEqual([]);
    const bootPresets = (
      bootCap.getBody() as {
        data: { presets: Array<{ resolvedProducts: EnrichedProductShape[] }> };
      }
    ).data.presets;
    assertDressFlashAndNonFlash(bootPresets[0]!.resolvedProducts);

    // (2) POST resolve-slots
    const resolveCap = createCaptureRes();
    await storefrontCtrl.resolveSlots(
      {
        action: ResolveOutfitAction.SELECT_GARMENT,
        activeStudioModelId: modelId,
        genderSwitchMode: GenderSwitchMode.AUTO,
        currentSlots: { onePieceProductId: dressId },
        targetSlot: OutfitSlot.OUTERWEAR,
        targetProductId: blazerId,
      },
      createMockReq(),
      resolveCap.res,
    );
    expect(resolveCap.getStatus()).toBe(200);
    expect(findMatchingKeys(resolveCap.getBody(), FORBIDDEN_COST_KEY_REGEX)).toEqual([]);
    const resolveProducts = (
      resolveCap.getBody() as { data: { resolvedProducts: EnrichedProductShape[] } }
    ).data.resolvedProducts;
    assertDressFlashAndNonFlash(resolveProducts);

    // (3) GET wardrobe-candidates
    const candCap = createCaptureRes();
    await storefrontCtrl.listWardrobeCandidates(
      { slot: 'ONE_PIECE', page: '1', limit: '12' },
      createMockReq(),
      candCap.res,
    );
    expect(candCap.getStatus()).toBe(200);
    expect(findMatchingKeys(candCap.getBody(), FORBIDDEN_COST_KEY_REGEX)).toEqual([]);
    const candItems = (
      candCap.getBody() as { data: { items: EnrichedProductShape[] } }
    ).data.items;
    assertDressFlashAndNonFlash(candItems);

    // (4) GET render-jobs/:jobId (SUCCEEDED)
    const jobCap = createCaptureRes();
    await customerCtrl.getModelComboRenderJob(
      'job-flash-01',
      createMockReq(),
      jobCap.res,
      customer,
    );
    expect(jobCap.getStatus()).toBe(200);
    expect(findMatchingKeys(jobCap.getBody(), FORBIDDEN_COST_KEY_REGEX)).toEqual([]);
    const jobProducts = (
      jobCap.getBody() as { data: { resolvedProducts: EnrichedProductShape[] } }
    ).data.resolvedProducts;
    assertDressFlashAndNonFlash(jobProducts);

    expect(flashApiCallCount).toBe(4);
  });

  // ============================================================================
  // 2. DoD #3 & #5: POST /bff/v1/customers/me/cart/outfit-bundle with Live Flash Sale + OOS split
  // ============================================================================
  it('DoD #3 & #5: POST /customers/me/cart/outfit-bundle attaches unitPriceVnd=flashSalePriceVnd & flashSaleItemId for active Flash Sale SKU, splits OOS accessory with in-stock suggestions, and leaks 0 cost keys', async () => {
    const config = createMockConfig();
    const proxy = new HttpProxyService(config);
    const vitrine = new BrandLineVitrineService(config, proxy);
    const inventoryHelper = new ModelStylingInventoryService(config, proxy, vitrine);
    const controller = new CustomerModelStylingController(config, proxy, inventoryHelper);
    const customer = makeCustomer();

    const nowMs = Date.now();
    const forwardedBundles: Array<Record<string, unknown>> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);

      if (url.endsWith('/v1/flash-sales/active')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: [
              {
                id: 'fs-bundle-01',
                status: 'ACTIVE',
                startsAt: new Date(nowMs - 60_000).toISOString(),
                endsAt: new Date(nowMs + 3600_000).toISOString(),
                items: [
                  {
                    id: 'fsi-dress-flash-01',
                    flashSaleId: 'fs-bundle-01',
                    productId: 'prod-dress',
                    skuId: 'sku-dress-m',
                    skuCode: 'TV-DRS-M',
                    originalPriceVnd: 2_450_000,
                    flashPriceVnd: 1_890_000,
                    flashQuota: 10,
                    flashSold: 8, // remainingQuota = 2
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.endsWith('/v1/inventory/availability/batch')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { skuIds?: string[] };
        const stockLookup: Record<string, number> = {
          'sku-dress-m': 6,
          'sku-blazer-m': 5,
          'sku-clutch-oos': 0,
          'sku-clutch-alt-ok': 3,
        };
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              items: (body.skuIds ?? []).map((skuId) => ({
                skuId,
                availableQty: stockLookup[skuId] ?? 0,
              })),
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.includes('/v1/model-styling/wardrobe-candidates')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              items: [
                {
                  productId: 'prod-clutch-alt-ok',
                  slug: 'vi-da-kem-nga-thay-the',
                  title: 'Ví Da Kem Ngà Thay Thế',
                  outfitSlot: OutfitSlot.ACCESSORY,
                  minPriceVnd: 1_450_000,
                  imageUrl: '/media/clutch-alt.jpg',
                  skus: [
                    {
                      skuId: 'sku-clutch-alt-ok',
                      sizeCode: 'OS',
                      salePriceVnd: 1_450_000,
                      ...POISONED_COST_FIELDS,
                    },
                  ],
                  ...POISONED_COST_FIELDS,
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.endsWith('/internal/cart/outfit-bundle')) {
        const payload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        forwardedBundles.push(payload);
        const items = (payload.items as Array<Record<string, unknown>>) ?? [];
        const subtotalVnd = items.reduce(
          (sum, it) => sum + Number(it.unitPriceVnd ?? 0) * Number(it.qty ?? 1),
          0,
        );
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              bundleGroupId: 'bundle-fs-001',
              addedItems: items.map((it) => ({
                slot: it.slot,
                productId: it.productId,
                skuId: it.skuId,
                productName: it.productName ?? 'Sản phẩm Atelier',
                sizeCode: it.sizeCode,
                qty: it.qty,
                unitPriceVnd: it.unitPriceVnd,
                lineTotalVnd: Number(it.unitPriceVnd ?? 0) * Number(it.qty ?? 1),
                ...POISONED_COST_FIELDS,
              })),
              skippedUnavailableItems: payload.skippedUnavailableItems,
              cartSummary: {
                cartKey: `cart:${customer.sub}`,
                totalQty: items.reduce((s, i) => s + Number(i.qty ?? 1), 0),
                subtotalVnd,
                comboDiscountPct: 5,
                comboDiscountVnd: Math.round(subtotalVnd * 0.05),
                totalVnd: Math.round(subtotalVnd * 0.95),
                ...POISONED_COST_FIELDS,
              },
              ...POISONED_COST_FIELDS,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      throw new Error(`Unexpected upstream call: ${url}`);
    });

    // Case A: 2 in-stock (1 Flash Sale with remainingQuota=2 >= qty=1 + 1 regular) + 1 accessory OOS
    const cap = createCaptureRes();
    await controller.addOutfitBundleToCart(
      {
        studioModelId: '11111111-1111-4111-8111-111111111111',
        items: [
          {
            slot: OutfitSlot.ONE_PIECE,
            productId: 'prod-dress',
            skuId: 'sku-dress-m',
            sizeCode: 'M',
            qty: 1,
            productName: 'Đầm Lụa Tiệc Tối',
            unitPriceVnd: 2_450_000,
          },
          {
            slot: OutfitSlot.OUTERWEAR,
            productId: 'prod-blazer',
            skuId: 'sku-blazer-m',
            sizeCode: 'M',
            qty: 1,
            productName: 'Blazer Kem Ngà',
            unitPriceVnd: 3_150_000,
          },
          {
            slot: OutfitSlot.ACCESSORY,
            productId: 'prod-clutch-oos',
            skuId: 'sku-clutch-oos',
            sizeCode: 'OS',
            qty: 1,
            productName: 'Ví Cầm Tay Hết Hàng',
            unitPriceVnd: 1_290_000,
          },
        ],
      },
      createMockReq(),
      cap.res,
      customer,
    );

    expect(cap.getStatus()).toBe(200);
    expect(findMatchingKeys(cap.getBody(), FORBIDDEN_COST_KEY_REGEX)).toEqual([]);

    // Verify exact forwarded payload to cart-outfit:4005 /internal/cart/outfit-bundle
    const forwardedItems = (forwardedBundles[0]?.items ?? []) as Array<
      Record<string, unknown>
    >;
    expect(forwardedItems).toHaveLength(2);
    expect(forwardedItems[0]).toMatchObject({
      skuId: 'sku-dress-m',
      unitPriceVnd: 1_890_000,
      flashSaleActive: true,
      flashSaleItemId: 'fsi-dress-flash-01',
      flashSalePriceVnd: 1_890_000,
      flashQuotaRemaining: 2,
    });
    expect(forwardedItems[1]).toMatchObject({
      skuId: 'sku-blazer-m',
      unitPriceVnd: 3_150_000,
    });
    expect(forwardedItems[1]?.flashSaleItemId).toBeUndefined();

    // Verify BFF response carries Flash Sale details on addedItems & OOS replacement suggestions
    const bodyData = (
      cap.getBody() as {
        data: {
          addedItems: Array<Record<string, unknown>>;
          skippedUnavailableItems: Array<{
            slot: OutfitSlot;
            skuId: string;
            reasonCode: string;
            availableQty: number;
            suggestions: Array<{ productId: string; skuId: string; availableQty: number }>;
          }>;
        };
      }
    ).data;
    expect(bodyData.addedItems).toHaveLength(2);
    expect(bodyData.addedItems[0]).toMatchObject({
      skuId: 'sku-dress-m',
      unitPriceVnd: 1_890_000,
      flashSaleActive: true,
      flashSaleItemId: 'fsi-dress-flash-01',
      flashSalePriceVnd: 1_890_000,
    });
    expect(bodyData.skippedUnavailableItems).toHaveLength(1);
    expect(bodyData.skippedUnavailableItems[0]).toMatchObject({
      slot: OutfitSlot.ACCESSORY,
      skuId: 'sku-clutch-oos',
      reasonCode: 'OUT_OF_STOCK',
      availableQty: 0,
    });
    expect(bodyData.skippedUnavailableItems[0]?.suggestions[0]).toMatchObject({
      productId: 'prod-clutch-alt-ok',
      skuId: 'sku-clutch-alt-ok',
      availableQty: 3,
    });

    // Case B: qty=3 exceeds flashQuotaRemaining=2 -> must NOT apply Flash Sale price/itemId
    const overQuotaCap = createCaptureRes();
    await controller.addOutfitBundleToCart(
      {
        items: [
          {
            slot: OutfitSlot.ONE_PIECE,
            productId: 'prod-dress',
            skuId: 'sku-dress-m',
            sizeCode: 'M',
            qty: 3,
            unitPriceVnd: 2_450_000,
          },
        ],
      },
      createMockReq(),
      overQuotaCap.res,
      customer,
    );
    expect(overQuotaCap.getStatus()).toBe(200);
    const overQuotaItems = (forwardedBundles[1]?.items ?? []) as Array<
      Record<string, unknown>
    >;
    expect(overQuotaItems[0]?.unitPriceVnd).toBe(2_450_000);
    expect(overQuotaItems[0]?.flashSaleItemId).toBeUndefined();
  });

  // ============================================================================
  // 3. DoD #3 & #5: POST /bff/v1/storefront/alerts/back-in-stock (MODEL_STYLING + JWT email fallback)
  // ============================================================================
  it('DoD #3 & #5: POST /storefront/alerts/back-in-stock accepts sourceChannel=MODEL_STYLING, falls back to customer JWT email when omitted, proxies to notify-review:4008, and redacts Layer-5 fields', async () => {
    const config = createMockConfig();
    const proxy = new HttpProxyService(config);
    const redis = createMockRedis();
    const customer = makeCustomer({ email: 'linh.stylist@tryvibe.vn' });

    let optionalAuthUser: JwtAccessPayload | null = customer;
    const jwtVerifier = {
      verifyRequestOptional: vi.fn(async () => optionalAuthUser),
    } as unknown as JwtVerifierService;

    const controller = new StorefrontStage8GrowthController(
      config,
      proxy,
      redis,
      jwtVerifier,
    );

    const forwardedNotifyPayloads: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/v1/alerts/back-in-stock')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        forwardedNotifyPayloads.push({ url, body });
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              id: 'bis-alert-001',
              skuId: body.skuId,
              email: body.email,
              sourceChannel: body.sourceChannel ?? null,
              status: 'ACTIVE',
              ...POISONED_COST_FIELDS,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected upstream call: ${url}`);
    });

    // (a) Authenticated customer omits email in body -> auto-filled from JWT + sourceChannel='MODEL_STYLING'
    const authCap = createCaptureRes();
    await controller.subscribeBackInStock(
      {
        productId: 'prod-clutch-oos',
        skuId: 'sku-clutch-oos',
        sizeCode: 'OS',
        sourceChannel: 'MODEL_STYLING',
      },
      createMockReq(),
      authCap.res,
    );
    expect(authCap.getStatus()).toBe(200);
    expect(findMatchingKeys(authCap.getBody(), FORBIDDEN_COST_KEY_REGEX)).toEqual([]);
    expect(forwardedNotifyPayloads[0]).toEqual({
      url: 'http://127.0.0.1:4008/v1/alerts/back-in-stock',
      body: expect.objectContaining({
        productId: 'prod-clutch-oos',
        skuId: 'sku-clutch-oos',
        sizeCode: 'OS',
        email: 'linh.stylist@tryvibe.vn',
        userId: customer.sub,
        sourceChannel: 'MODEL_STYLING',
      }),
    });

    // (b) Guest supplies explicit email + sourceChannel='MODEL_STYLING' -> succeeds with userId: null
    optionalAuthUser = null;
    const guestOkCap = createCaptureRes();
    await controller.subscribeBackInStock(
      {
        productId: 'prod-clutch-oos',
        skuId: 'sku-clutch-oos',
        email: 'guest.lookbook@tryvibe.vn',
        sourceChannel: 'MODEL_STYLING',
      },
      createMockReq(),
      guestOkCap.res,
    );
    expect(guestOkCap.getStatus()).toBe(200);
    expect(forwardedNotifyPayloads[1]?.body).toMatchObject({
      skuId: 'sku-clutch-oos',
      email: 'guest.lookbook@tryvibe.vn',
      userId: null,
      sourceChannel: 'MODEL_STYLING',
    });

    // (c) Guest omits email -> 400 VALIDATION_ERROR
    const guestBadCap = createCaptureRes();
    await controller.subscribeBackInStock(
      {
        skuId: 'sku-clutch-oos',
        sourceChannel: 'MODEL_STYLING',
      },
      createMockReq(),
      guestBadCap.res,
    );
    expect(guestBadCap.getStatus()).toBe(400);
  });

  // ============================================================================
  // 4. DoD #4 & #5: Zero-PII Demand Telemetry on saved-outfits & model-styling/telemetry + 401 Guest Gate
  // ============================================================================
  it('DoD #4 & #5: emits Zero-PII MODEL_STYLING demand signals to ai-tryon:4009 on saved-outfits (201) & telemetry (200), fails soft, and blocks guests with 401 AUTH_REQUIRED_FOR_SERVICE', async () => {
    // 1. Verify CustomerAuthGuard locks POST /bff/v1/customers/me/model-styling/telemetry -> 401 AUTH_REQUIRED_FOR_SERVICE
    const guards =
      (Reflect.getMetadata('__guards__', CustomerModelStylingController) as
        | unknown[]
        | undefined) ?? [];
    expect(guards).toContain(CustomerAuthGuard);

    const config = createMockConfig();
    const verifier = {
      verifyRequest: vi.fn(async () => {
        throw new HttpException('Unauthorized', HttpStatus.UNAUTHORIZED);
      }),
    } as unknown as JwtVerifierService;
    const customerGuard = new CustomerAuthGuard(verifier, config);

    let thrown: unknown = null;
    try {
      const ctx = createHttpContext({ 'x-guest-session-id': 'guest-telemetry-test' });
      (ctx.switchToHttp().getRequest() as { originalUrl?: string }).originalUrl =
        '/bff/v1/customers/me/model-styling/telemetry';
      await customerGuard.canActivate(ctx);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(HttpException);
    const httpErr = thrown as HttpException;
    expect(httpErr.getStatus()).toBe(HttpStatus.UNAUTHORIZED);
    expect(httpErr.getResponse()).toMatchObject({
      statusCode: 401,
      code: ErrorCode.AUTH_REQUIRED_FOR_SERVICE,
      message: AUTH_REQUIRED_FOR_SERVICE_MESSAGE,
    });

    // 2. Verify Zero-PII forwarding from saved-outfits (201) & model-styling/telemetry (200)
    const proxy = new HttpProxyService(config);
    const vitrine = new BrandLineVitrineService(config, proxy);
    const inventoryHelper = new ModelStylingInventoryService(config, proxy, vitrine);
    const controller = new CustomerModelStylingController(config, proxy, inventoryHelper);
    const customer = makeCustomer();

    const modelId = '11111111-1111-4111-8111-111111111111';
    const topId = '22222222-2222-4222-8222-222222222222';
    const bottomId = '33333333-3333-4333-8333-333333333333';
    const expectedHash = computeModelComboHash({
      studioModelId: modelId,
      topProductId: topId,
      bottomProductId: bottomId,
    });

    const demandCalls: Array<{
      url: string;
      headers: Headers;
      body: Record<string, unknown>;
    }> = [];
    let simulateAiTryonOutage = false;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);

      if (url.endsWith('/internal/saved-outfits')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              id: 'saved-outfit-stage5-01',
              userId: customer.sub,
              comboHash: expectedHash,
              ...POISONED_COST_FIELDS,
            },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.endsWith('/v1/tryon/demand-signals/model-styling')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        demandCalls.push({ url, headers, body });
        if (simulateAiTryonOutage) {
          throw new Error('ECONNREFUSED ai-tryon:4009');
        }
        return new Response(
          JSON.stringify({
            recorded: true,
            skippedDuplicates: 0,
            sourceChannel: 'MODEL_STYLING',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      throw new Error(`Unexpected upstream call: ${url}`);
    });

    // (a) POST /bff/v1/customers/me/saved-outfits (201) -> best-effort MODEL_STYLING_SAVED signal
    const saveCap = createCaptureRes();
    await controller.createSavedOutfit(
      {
        titleVi: 'Set Công Sở Tối Giản',
        studioModelId: modelId,
        previewImageUrl: 'https://private.local/user-selfie-must-not-forward.jpg',
        slots: {
          topProductId: topId,
          bottomProductId: bottomId,
          defaultSkuIds: {
            TOP: 'sku-top-m',
            BOTTOM: 'sku-bottom-m',
          },
        },
      },
      createMockReq(),
      saveCap.res,
      customer,
    );
    expect(saveCap.getStatus()).toBe(201);
    expect(findMatchingKeys(saveCap.getBody(), FORBIDDEN_COST_KEY_REGEX)).toEqual([]);

    // Flush microtasks for fire-and-forget dispatch
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(demandCalls).toHaveLength(1);
    expect(demandCalls[0]?.url).toBe(
      'http://127.0.0.1:4009/v1/tryon/demand-signals/model-styling',
    );
    expect(demandCalls[0]?.headers.get('x-internal-secret')).toBe(INTERNAL_SECRET);
    expect(demandCalls[0]?.headers.get('x-user-email')).toBeNull();
    expect(demandCalls[0]?.body).toEqual({
      userId: customer.sub,
      eventType: 'MODEL_STYLING_SAVED',
      sourceChannel: 'MODEL_STYLING',
      productIds: [topId, bottomId],
      skuIds: ['sku-top-m', 'sku-bottom-m'],
      studioModelId: modelId,
      comboHash: expectedHash,
    });
    expect(
      findMatchingKeys(demandCalls[0]?.body, FORBIDDEN_PII_OR_IMAGE_KEY_REGEX),
    ).toEqual([]);

    // (b) POST /bff/v1/customers/me/model-styling/telemetry -> strips hostile PII/photo fields, forwards Zero-PII
    const telCap = createCaptureRes();
    await controller.recordModelStylingTelemetry(
      {
        eventType: 'MODEL_STYLING_PERSONAL_TRYON',
        productIds: [topId, bottomId],
        skuIds: ['sku-top-m'],
        studioModelId: modelId,
        comboHash: expectedHash,
        // Hostile PII / personal photo fields MUST NEVER leave BFF!
        userId: 'spoofed-other-user',
        personImageUrl: 's3://atelier-private-tryon/secret-selfie.jpg',
        userPhotoBase64: 'data:image/jpeg;base64,SECRET',
        selfieUrl: 'https://private/selfie.png',
        email: 'leak@tryvibe.vn',
      },
      createMockReq(),
      telCap.res,
      customer,
    );
    expect(telCap.getStatus()).toBe(200);
    expect(telCap.getBody()).toMatchObject({
      success: true,
      recorded: true,
      data: {
        recorded: true,
        sourceChannel: 'MODEL_STYLING',
        eventType: 'MODEL_STYLING_PERSONAL_TRYON',
      },
    });
    expect(demandCalls).toHaveLength(2);
    expect(demandCalls[1]?.headers.get('x-internal-secret')).toBe(INTERNAL_SECRET);
    expect(demandCalls[1]?.body).toEqual({
      userId: customer.sub,
      eventType: 'MODEL_STYLING_PERSONAL_TRYON',
      sourceChannel: 'MODEL_STYLING',
      productIds: [topId, bottomId],
      skuIds: ['sku-top-m'],
      studioModelId: modelId,
      comboHash: expectedHash,
    });
    expect(
      findMatchingKeys(demandCalls[1]?.body, FORBIDDEN_PII_OR_IMAGE_KEY_REGEX),
    ).toEqual([]);

    // (c) Fail-soft resilience when ai-tryon:4009 is unavailable -> saved-outfits 201 & telemetry 200 still succeed!
    simulateAiTryonOutage = true;
    const resilientSaveCap = createCaptureRes();
    await controller.createSavedOutfit(
      {
        titleVi: 'Set Fail-Soft',
        studioModelId: modelId,
        slots: { topProductId: topId },
      },
      createMockReq(),
      resilientSaveCap.res,
      customer,
    );
    expect(resilientSaveCap.getStatus()).toBe(201);

    const resilientTelCap = createCaptureRes();
    await controller.recordModelStylingTelemetry(
      {
        eventType: 'MODEL_STYLING_PERSONAL_TRYON',
        productIds: [topId],
      },
      createMockReq(),
      resilientTelCap.res,
      customer,
    );
    expect(resilientTelCap.getStatus()).toBe(200);
    expect((resilientTelCap.getBody() as { recorded: boolean }).recorded).toBe(true);

    // (d) Invalid telemetry payload -> 400 VALIDATION_ERROR
    const invalidTelCap = createCaptureRes();
    await controller.recordModelStylingTelemetry(
      { eventType: 'INVALID_EVENT', productIds: [] },
      createMockReq(),
      invalidTelCap.res,
      customer,
    );
    expect(invalidTelCap.getStatus()).toBe(400);
  });
});
