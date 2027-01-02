import 'reflect-metadata';
import { HttpException, HttpStatus, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AUTH_REQUIRED_FOR_SERVICE_MESSAGE,
  computeModelComboHash,
  ErrorCode,
  GenderSwitchMode,
  LookbookPresetStatus,
  ModelComboRenderSource,
  ModelGender,
  OutfitOccasion,
  OutfitSlot,
  ResolveOutfitAction,
  Role,
  ROLE_PERMISSIONS,
  type JwtAccessPayload,
} from '@atelier/contracts';
import type { Request, Response } from 'express';
import { AdminModelStylingController } from '../admin/admin-model-styling.controller';
import type { CacheInvalidationService } from '../common/cache-invalidation.service';
import { HttpProxyService } from '../common/http-proxy.service';
import { DEFAULT_CSRF_ORIGINS, type BffConfig } from '../config/env';
import { BrandLineVitrineService } from '../storefront/brand-line-vitrine.service';
import { CustomerModelStylingController } from '../storefront/customer-model-styling.controller';
import { ModelStylingInventoryService } from '../storefront/model-styling-inventory.service';
import { StorefrontModelStylingController } from '../storefront/storefront-model-styling.controller';
import type { AuditLoggerService } from './audit-logger.service';
import type { AuthenticatedRequest } from './auth-types';
import { AdminPortalGuard, CustomerAuthGuard, JwtAuthGuard } from './guards';
import type { JwtVerifierService } from './jwt-verifier.service';

const FORBIDDEN_COST_KEY_REGEX =
  /cost_?price|weighted_?avg_?cost|unit_?cost_?snapshot|unit_?cost|wac|cogs|margin|gross_?profit|landed_?cost|supplier_?id|wholesale_?cost|gianhap|gia_nhap/i;

function findForbiddenCostKeys(value: unknown, path = ''): string[] {
  if (value === null || value === undefined || typeof value !== 'object') {
    return [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item, idx) =>
      findForbiddenCostKeys(item, `${path}[${idx}]`),
    );
  }
  const hits: string[] = [];
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const nextPath = path ? `${path}.${key}` : key;
    if (FORBIDDEN_COST_KEY_REGEX.test(key)) {
      hits.push(nextPath);
    }
    hits.push(...findForbiddenCostKeys(entry, nextPath));
  }
  return hits;
}

const POISONED_COST_FIELDS: Record<string, unknown> = {
  cost_price_vnd: 650_000,
  costPriceVnd: 650_000,
  weighted_avg_cost_vnd: 680_000,
  weightedAvgCostVnd: 680_000,
  unit_cost_snapshot_vnd: 675_000,
  unitCostSnapshotVnd: 675_000,
  marginPct: 58.4,
  margin_pct: 58.4,
  margin: 0.584,
  cogs: 680_000,
  cogsTotalVnd: 1_360_000,
  grossMarginPct: 58.4,
  supplierId: 'sup-secret-01',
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
    sub: `11111111-1111-4111-8111-${role === Role.CUSTOMER ? 'aaaaaaaaaaaa' : 'bbbbbbbbbbbb'}`,
    email: `${role.toLowerCase()}@tryvibe.vn`,
    roles: [role],
    permissions: [...(ROLE_PERMISSIONS[role] ?? [])],
    supplierId: null,
    loyaltyTier: 'GOLD',
    mfaVerified: role === Role.SUPER_ADMIN || role === Role.WAREHOUSE_MANAGER,
    permissionVersion: 1,
    jti: `jti-${role.toLowerCase()}`,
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

function createAdminGuardContext(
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
      deletedKeys: 2,
      revalidated: true,
      tags: ['storefront', 'model-styling'],
      paths: ['/'],
    })),
  } as unknown as CacheInvalidationService;
}

describe('Chặng 1.4b — BFF Model Styling Studio (DoD #3, #4 & #5 Zero-Trust)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('DoD #3 & #5: permits unauthenticated guests to call bootstrap, resolve-slots (cacheHit + live inventory), and wardrobe-candidates with 200 OK and 0 leaked cost/WAC/COGS/margin keys', async () => {
    const getGuards = (target: object): unknown[] =>
      (Reflect.getMetadata('__guards__', target) as unknown[] | undefined) ?? [];

    // Zero-Trust 90s Discovery Gate: StorefrontModelStylingController MUST NOT require CustomerAuthGuard or JwtAuthGuard
    expect(getGuards(StorefrontModelStylingController)).not.toContain(CustomerAuthGuard);
    expect(getGuards(StorefrontModelStylingController)).not.toContain(JwtAuthGuard);
    for (const method of ['getBootstrap', 'resolveSlots', 'listWardrobeCandidates'] as const) {
      expect(getGuards(StorefrontModelStylingController.prototype[method])).not.toContain(
        CustomerAuthGuard,
      );
      expect(getGuards(StorefrontModelStylingController.prototype[method])).not.toContain(
        JwtAuthGuard,
      );
    }

    const config = createMockConfig();
    const proxy = new HttpProxyService(config);
    const vitrine = new BrandLineVitrineService(config, proxy);
    const inventoryHelper = new ModelStylingInventoryService(config, proxy, vitrine);
    const controller = new StorefrontModelStylingController(config, proxy, inventoryHelper);

    const modelId = '11111111-1111-4111-8111-111111111111';
    const dressId = '22222222-2222-4222-8222-222222222222';
    const blazerId = '33333333-3333-4333-8333-333333333333';
    const clutchId = '44444444-4444-4444-8444-444444444444';
    const expectedHash = computeModelComboHash({
      studioModelId: modelId,
      onePieceProductId: dressId,
      outerwearProductId: blazerId,
    });

    const requestedUrls: string[] = [];
    const inventoryBatches: string[][] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      requestedUrls.push(url);

      if (url.includes('/v1/model-styling/bootstrap')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              ...POISONED_COST_FIELDS,
              studioModels: [
                {
                  id: modelId,
                  code: 'LEGACY_STUDIO_01',
                  displayNameVi: 'NGƯỜI MẪU NỮ · 166 CM · 49 KG',
                  gender: ModelGender.FEMALE,
                  heightCm: 166,
                  weightKg: 49,
                  statsLabelVi: '84 - 62 - 90',
                  baseFrontImageUrl: '/studio-looks/model-male-base.webp',
                  isDefault: true,
                  isActive: true,
                  sortOrder: 1,
                  createdAt: '2026-12-19T00:00:00.000Z',
                  updatedAt: '2026-12-19T00:00:00.000Z',
                },
              ],
              presets: [
                {
                  id: 'preset-tiectoi-01',
                  slug: 'dam-lua-blazer-kem',
                  titleVi: 'Đầm Lụa & Blazer Kem Ngà',
                  occasion: OutfitOccasion.TIEC_TOI,
                  studioModelId: modelId,
                  comboHash: expectedHash,
                  heroImageUrl: '/studio-looks/preset-tiectoi.jpg',
                  status: LookbookPresetStatus.PUBLISHED,
                  sortOrder: 1,
                  slots: {
                    onePieceProductId: dressId,
                    outerwearProductId: blazerId,
                    accessoryProductId: clutchId,
                    defaultSkuIds: {
                      ONE_PIECE: 'sku-dress-m',
                      OUTERWEAR: 'sku-blazer-m',
                      ACCESSORY: 'sku-clutch-os',
                    },
                  },
                  hotspots: [
                    {
                      slot: OutfitSlot.ONE_PIECE,
                      productId: dressId,
                      pinXPct: 52,
                      pinYPct: 48,
                      labelVi: 'Đầm Lụa Tiệc Tối',
                    },
                    {
                      slot: OutfitSlot.ACCESSORY,
                      productId: clutchId,
                      pinXPct: 65,
                      pinYPct: 62,
                      labelVi: 'Ví Cầm Tay Da Nappa',
                    },
                  ],
                  resolvedProducts: [
                    {
                      productId: dressId,
                      slug: 'dam-lua-tiec-toi',
                      title: 'Đầm Lụa Tiệc Tối',
                      outfitSlot: OutfitSlot.ONE_PIECE,
                      minPriceVnd: 2_450_000,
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
                          basePriceVnd: 2_450_000,
                          salePriceVnd: 2_450_000,
                          availableQty: 0,
                          inStock: false,
                          ...POISONED_COST_FIELDS,
                        },
                      ],
                    },
                    {
                      productId: clutchId,
                      slug: 'vi-cam-tay-nappa',
                      title: 'Ví Cầm Tay Da Nappa',
                      outfitSlot: OutfitSlot.ACCESSORY,
                      minPriceVnd: 1_290_000,
                      defaultSkuId: 'sku-clutch-os',
                      inStock: true,
                      totalAvailableQty: 9,
                      ...POISONED_COST_FIELDS,
                      skus: [
                        {
                          skuId: 'sku-clutch-os',
                          variantId: 'var-clutch-1',
                          skuCode: 'TV-CLT-OS',
                          sizeCode: 'OS',
                          colorName: 'Đen Tuyền',
                          colorHex: '#1C1410',
                          basePriceVnd: 1_290_000,
                          salePriceVnd: 1_290_000,
                          availableQty: 9,
                          inStock: true,
                          ...POISONED_COST_FIELDS,
                        },
                      ],
                    },
                  ],
                  ...POISONED_COST_FIELDS,
                },
              ],
              occasions: [OutfitOccasion.TIEC_TOI, OutfitOccasion.CONG_SO],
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
              slots: {
                onePieceProductId: dressId,
                outerwearProductId: blazerId,
              },
              comboHash: expectedHash,
              cacheHit: true,
              comboRecord: {
                id: 'combo-01',
                comboHash: expectedHash,
                studioModelId: modelId,
                topProductId: null,
                bottomProductId: null,
                onePieceProductId: dressId,
                outerwearProductId: blazerId,
                frontImageUrl: '/studio-looks/preset-tiectoi.jpg',
                hotspots: [],
                renderSource: ModelComboRenderSource.ADMIN_PREBAKE,
                hitCount: 7,
                isVerified: true,
              },
              hotspots: [
                {
                  slot: OutfitSlot.ONE_PIECE,
                  productId: dressId,
                  pinXPct: 52,
                  pinYPct: 48,
                  labelVi: 'Đầm Lụa Tiệc Tối',
                },
              ],
              autoSwitchedGender: false,
              switchNoticeVi: null,
              purgedSlots: [],
              autoFilledSlots: [],
              undoSnapshot: null,
              resolvedProducts: [
                {
                  productId: dressId,
                  slug: 'dam-lua-tiec-toi',
                  title: 'Đầm Lụa Tiệc Tối',
                  outfitSlot: OutfitSlot.ONE_PIECE,
                  minPriceVnd: 2_450_000,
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
                      basePriceVnd: 2_450_000,
                      salePriceVnd: 2_450_000,
                      availableQty: 0,
                      inStock: false,
                      ...POISONED_COST_FIELDS,
                    },
                  ],
                },
              ],
              ...POISONED_COST_FIELDS,
            },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.includes('/v1/model-styling/wardrobe-candidates')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              items: [
                {
                  productId: blazerId,
                  slug: 'blazer-kem-nga',
                  title: 'Blazer Kem Ngà',
                  outfitSlot: OutfitSlot.OUTERWEAR,
                  minPriceVnd: 3_150_000,
                  defaultSkuId: 'sku-blazer-m',
                  inStock: false,
                  totalAvailableQty: 0,
                  isInstantPrebaked: true,
                  triggersGenderSwitchTo: null,
                  ...POISONED_COST_FIELDS,
                  skus: [
                    {
                      skuId: 'sku-blazer-m',
                      variantId: 'var-blz-1',
                      skuCode: 'TV-BLZ-M',
                      sizeCode: 'M',
                      colorName: 'Kem Ngà',
                      colorHex: '#EFE6D8',
                      basePriceVnd: 3_150_000,
                      salePriceVnd: 3_150_000,
                      availableQty: 0,
                      inStock: false,
                      ...POISONED_COST_FIELDS,
                    },
                  ],
                },
              ],
              total: 1,
              page: 1,
              limit: 12,
              ...POISONED_COST_FIELDS,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.endsWith('/v1/inventory/availability/batch')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { skuIds?: string[] };
        inventoryBatches.push(parsed.skuIds ?? []);
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              items: [
                { skuId: 'sku-dress-m', availableQty: 7 },
                { skuId: 'sku-blazer-m', availableQty: 3 },
                { skuId: 'sku-clutch-os', availableQty: 0 },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      return new Response(JSON.stringify({ success: true, data: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    // 1. GET /bff/v1/storefront/model-styling/bootstrap (anonymous guest + allowed query forwarding)
    const bootCap = createCaptureRes();
    await controller.getBootstrap(createMockReq(), bootCap.res, {
      occasion: OutfitOccasion.TIEC_TOI,
      modelGender: ModelGender.FEMALE,
      spoofParam: 'drop-me',
    });
    expect(bootCap.getStatus()).toBe(200);
    const bootUrl = requestedUrls.find((u) => u.includes('/v1/model-styling/bootstrap'));
    expect(bootUrl).toContain('occasion=TIEC_TOI');
    expect(bootUrl).toContain('modelGender=FEMALE');
    expect(bootUrl).not.toContain('spoofParam');
    expect(findForbiddenCostKeys(bootCap.getBody())).toEqual([]);
    const bootData = (bootCap.getBody() as { data: { presets: Array<Record<string, unknown>> } }).data;
    const preset0 = bootData.presets[0] as {
      allInStock: boolean;
      resolvedProducts: Array<{
        productId: string;
        availableQty: number;
        inStock: boolean;
        skus: Array<{ skuId: string; availableQty: number; inStock: boolean }>;
      }>;
      hotspots: Array<{ productId: string; inStock: boolean }>;
    };
    expect(preset0.resolvedProducts[0]?.availableQty).toBe(7);
    expect(preset0.resolvedProducts[0]?.inStock).toBe(true);
    expect(preset0.resolvedProducts[0]?.skus[0]?.availableQty).toBe(7);
    expect(preset0.resolvedProducts[1]?.availableQty).toBe(0);
    expect(preset0.resolvedProducts[1]?.inStock).toBe(false);
    expect(preset0.allInStock).toBe(false);
    expect(preset0.hotspots[0]?.inStock).toBe(true);
    expect(preset0.hotspots[1]?.inStock).toBe(false);

    // 2. POST /bff/v1/storefront/model-styling/resolve-slots (invalid body -> 400)
    const invalidResolveCap = createCaptureRes();
    await controller.resolveSlots(
      { action: 'INVALID_ACTION' },
      createMockReq(),
      invalidResolveCap.res,
    );
    expect(invalidResolveCap.getStatus()).toBe(400);

    // 3. POST /bff/v1/storefront/model-styling/resolve-slots (valid guest -> 200 + cacheHit + live stock + 0 cost keys)
    const resolveCap = createCaptureRes();
    await controller.resolveSlots(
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
    expect(findForbiddenCostKeys(resolveCap.getBody())).toEqual([]);
    const resolveData = (resolveCap.getBody() as {
      data: {
        cacheHit: boolean;
        comboHash: string;
        resolvedProducts: Array<{
          availableQty: number;
          inStock: boolean;
          skus: Array<{ availableQty: number; inStock: boolean }>;
        }>;
      };
    }).data;
    expect(resolveData.cacheHit).toBe(true);
    expect(resolveData.comboHash).toBe(expectedHash);
    expect(resolveData.resolvedProducts[0]?.availableQty).toBe(7);
    expect(resolveData.resolvedProducts[0]?.inStock).toBe(true);
    expect(resolveData.resolvedProducts[0]?.skus[0]?.availableQty).toBe(7);

    // 4. GET /bff/v1/storefront/model-styling/wardrobe-candidates (filters query + enriches live stock + 0 cost keys)
    const candCap = createCaptureRes();
    await controller.listWardrobeCandidates(
      {
        slot: 'OUTERWEAR',
        genderAffinity: 'FEMALE',
        q: 'Blazer',
        activeStudioModelId: modelId,
        activeModelGender: 'FEMALE',
        genderSwitchMode: 'AUTO',
        onePieceProductId: dressId,
        page: '1',
        limit: '12',
        disallowedSpoofParam: 'drop-me',
      },
      createMockReq(),
      candCap.res,
    );
    expect(candCap.getStatus()).toBe(200);
    expect(findForbiddenCostKeys(candCap.getBody())).toEqual([]);
    const candUrl = requestedUrls.find((u) => u.includes('/v1/model-styling/wardrobe-candidates'));
    expect(candUrl).toBeDefined();
    expect(candUrl).toContain('slot=OUTERWEAR');
    expect(candUrl).toContain('genderAffinity=FEMALE');
    expect(candUrl).toContain(`activeStudioModelId=${modelId}`);
    expect(candUrl).not.toContain('disallowedSpoofParam');
    const candItems = (candCap.getBody() as {
      data: {
        items: Array<{
          availableQty: number;
          inStock: boolean;
          skus: Array<{ availableQty: number; inStock: boolean; lowStockWarning: boolean }>;
        }>;
      };
    }).data.items;
    expect(candItems[0]?.availableQty).toBe(3);
    expect(candItems[0]?.inStock).toBe(true);
    expect(candItems[0]?.skus[0]?.availableQty).toBe(3);
    expect(candItems[0]?.skus[0]?.lowStockWarning).toBe(true);
    expect(inventoryBatches.length).toBeGreaterThanOrEqual(3);
  });

  it('DoD #5: hard-locks /bff/v1/customers/me/saved-outfits & /cart/outfit-bundle with CustomerAuthGuard returning HTTP 401 AUTH_REQUIRED_FOR_SERVICE for unauthenticated guests', async () => {
    const getGuards = (target: object): unknown[] =>
      (Reflect.getMetadata('__guards__', target) as unknown[] | undefined) ?? [];

    expect(getGuards(CustomerModelStylingController)).toContain(CustomerAuthGuard);

    const config = createMockConfig();
    const verifier = {
      verifyRequest: vi.fn(async () => {
        throw new HttpException('Missing token', HttpStatus.UNAUTHORIZED);
      }),
    } as unknown as JwtVerifierService;

    const guard = new CustomerAuthGuard(verifier, config);

    for (const path of [
      '/bff/v1/customers/me/saved-outfits',
      '/bff/v1/customers/me/cart/outfit-bundle',
    ]) {
      let thrown: unknown = null;
      try {
        const ctx = createHttpContext({ 'x-guest-session-id': 'guest-90s-cookie' });
        (ctx.switchToHttp().getRequest() as { originalUrl?: string }).originalUrl = path;
        await guard.canActivate(ctx);
      } catch (err) {
        thrown = err;
      }

      expect(thrown).toBeInstanceOf(HttpException);
      const httpErr = thrown as HttpException;
      expect(httpErr.getStatus()).toBe(HttpStatus.UNAUTHORIZED);
      const body = httpErr.getResponse() as Record<string, unknown>;
      expect(body.statusCode).toBe(401);
      expect(body.code).toBe(ErrorCode.AUTH_REQUIRED_FOR_SERVICE);
      expect(body.message).toBe(AUTH_REQUIRED_FOR_SERVICE_MESSAGE);
      expect((body.error as Record<string, unknown>)?.code).toBe(
        ErrorCode.AUTH_REQUIRED_FOR_SERVICE,
      );
    }
  });

  it('DoD #4: splits 3-item outfit-bundle (2 in-stock + 1 accessory available_qty=0) so 2 items add to cart atomically and 1 goes to skippedUnavailableItems with in-stock replacement suggestions & 0 leaked cost keys', async () => {
    const config = createMockConfig();
    const proxy = new HttpProxyService(config);
    const vitrine = new BrandLineVitrineService(config, proxy);
    const inventoryHelper = new ModelStylingInventoryService(config, proxy, vitrine);
    const controller = new CustomerModelStylingController(config, proxy, inventoryHelper);
    const customer = makeUser(Role.CUSTOMER);

    const capturedCartBundlePayloads: Array<Record<string, unknown>> = [];
    let capturedSuggestionsUrl: string | null = null;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);

      if (url.endsWith('/v1/inventory/availability/batch')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { skuIds?: string[] };
        const stockLookup: Record<string, number> = {
          'sku-dress-m': 5,
          'sku-blazer-m': 2,
          'sku-clutch-oos': 0,
          'sku-bag-alt-instock': 4,
          'sku-bag-alt-oos': 0,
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
        capturedSuggestionsUrl = url;
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              items: [
                {
                  productId: 'prod-clutch-oos',
                  slug: 'vi-cam-tay-het-hang',
                  title: 'Ví Cầm Tay Hết Hàng',
                  outfitSlot: OutfitSlot.ACCESSORY,
                  minPriceVnd: 1_290_000,
                  skus: [{ skuId: 'sku-clutch-oos', sizeCode: 'OS', salePriceVnd: 1_290_000 }],
                  ...POISONED_COST_FIELDS,
                },
                {
                  productId: 'prod-bag-alt-oos',
                  slug: 'tui-xach-het-hang',
                  title: 'Túi Xách Cũng Hết Hàng',
                  outfitSlot: OutfitSlot.ACCESSORY,
                  minPriceVnd: 1_890_000,
                  skus: [{ skuId: 'sku-bag-alt-oos', sizeCode: 'OS', salePriceVnd: 1_890_000 }],
                  ...POISONED_COST_FIELDS,
                },
                {
                  productId: 'prod-bag-alt-instock',
                  slug: 'vi-da-kem-nga-thay-the',
                  title: 'Ví Da Kem Ngà Thay Thế',
                  outfitSlot: OutfitSlot.ACCESSORY,
                  minPriceVnd: 1_450_000,
                  imageUrl: '/media/vi-thay-the.jpg',
                  skus: [
                    {
                      skuId: 'sku-bag-alt-instock',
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
        const payloadObj = JSON.parse(String(init?.body ?? '{}')) as Record<
          string,
          unknown
        >;
        capturedCartBundlePayloads.push(payloadObj);
        const forwardedItems = (payloadObj.items as Array<Record<string, unknown>>) ?? [];
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              bundleGroupId: 'bundle-grp-001',
              addedItems: forwardedItems.map((it) => ({
                slot: it.slot,
                productId: it.productId,
                skuId: it.skuId,
                productName: it.productName ?? 'Sản phẩm Atelier',
                sizeCode: it.sizeCode,
                qty: it.qty,
                unitPriceVnd: it.unitPriceVnd ?? 2_000_000,
                lineTotalVnd: Number(it.unitPriceVnd ?? 2_000_000) * Number(it.qty ?? 1),
                ...POISONED_COST_FIELDS,
              })),
              skippedUnavailableItems: payloadObj.skippedUnavailableItems,
              cartSummary: {
                cartKey: `cart:${customer.sub}`,
                totalQty: 2,
                subtotalVnd: 5_600_000,
                comboDiscountPct: 5,
                comboDiscountVnd: 280_000,
                totalVnd: 5_320_000,
                ...POISONED_COST_FIELDS,
              },
              ...POISONED_COST_FIELDS,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      return new Response(JSON.stringify({ success: true, data: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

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
            productName: 'Đầm Lụa Kem',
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

    const capturedCartBundlePayload = capturedCartBundlePayloads[0];
    expect(cap.getStatus()).toBe(200);
    expect(capturedSuggestionsUrl).toContain(
      '/v1/model-styling/wardrobe-candidates?slot=ACCESSORY&limit=4',
    );
    expect(capturedCartBundlePayload?.userId).toBe(customer.sub);
    expect((capturedCartBundlePayload?.items as unknown[]).length).toBe(2);

    // Zero cost/WAC/COGS/margin leakage in final response
    expect(findForbiddenCostKeys(cap.getBody())).toEqual([]);

    const data = (cap.getBody() as {
      data: {
        addedItems: Array<{ skuId: string }>;
        skippedUnavailableItems: Array<{
          slot: OutfitSlot;
          skuId: string;
          reasonCode: string;
          requestedQty: number;
          availableQty: number;
          suggestions: Array<{ productId: string; skuId: string; availableQty: number }>;
        }>;
        cartSummary: { totalQty: number; totalVnd: number };
      };
    }).data;

    expect(data.addedItems.map((i) => i.skuId)).toEqual(['sku-dress-m', 'sku-blazer-m']);
    expect(data.skippedUnavailableItems).toHaveLength(1);
    expect(data.skippedUnavailableItems[0]?.slot).toBe(OutfitSlot.ACCESSORY);
    expect(data.skippedUnavailableItems[0]?.skuId).toBe('sku-clutch-oos');
    expect(data.skippedUnavailableItems[0]?.reasonCode).toBe('OUT_OF_STOCK');
    expect(data.skippedUnavailableItems[0]?.requestedQty).toBe(1);
    expect(data.skippedUnavailableItems[0]?.availableQty).toBe(0);
    // Replacement suggestions MUST include ONLY live availableQty > 0 items
    expect(data.skippedUnavailableItems[0]?.suggestions).toHaveLength(1);
    expect(data.skippedUnavailableItems[0]?.suggestions[0]).toMatchObject({
      productId: 'prod-bag-alt-instock',
      skuId: 'sku-bag-alt-instock',
      availableQty: 4,
    });
    expect(data.cartSummary.totalQty).toBe(2);

    // Also verify INSUFFICIENT_STOCK when requestedQty > availableQty > 0
    const insufficientCap = createCaptureRes();
    await controller.addOutfitBundleToCart(
      {
        items: [
          {
            slot: OutfitSlot.ONE_PIECE,
            productId: 'prod-dress',
            skuId: 'sku-dress-m',
            sizeCode: 'M',
            qty: 1,
          },
          {
            slot: OutfitSlot.OUTERWEAR,
            productId: 'prod-blazer',
            skuId: 'sku-blazer-m',
            sizeCode: 'M',
            qty: 5,
          },
        ],
      },
      createMockReq(),
      insufficientCap.res,
      customer,
    );
    expect(insufficientCap.getStatus()).toBe(200);
    const insuffData = (insufficientCap.getBody() as {
      data: {
        addedItems: Array<{ skuId: string }>;
        skippedUnavailableItems: Array<{
          skuId: string;
          reasonCode: string;
          requestedQty: number;
          availableQty: number;
        }>;
      };
    }).data;
    expect(insuffData.addedItems.map((i) => i.skuId)).toEqual(['sku-dress-m']);
    expect(insuffData.skippedUnavailableItems[0]).toMatchObject({
      skuId: 'sku-blazer-m',
      reasonCode: 'INSUFFICIENT_STOCK',
      requestedQty: 5,
      availableQty: 2,
    });
  });

  it('binds jwt.sub strictly on /bff/v1/customers/me/saved-outfits (GET/POST/DELETE) and ignores spoofed userId', async () => {
    const config = createMockConfig();
    const proxy = new HttpProxyService(config);
    const vitrine = new BrandLineVitrineService(config, proxy);
    const inventoryHelper = new ModelStylingInventoryService(config, proxy, vitrine);
    const controller = new CustomerModelStylingController(config, proxy, inventoryHelper);
    const customer = makeUser(Role.CUSTOMER);

    const capturedCalls: Array<{ method: string; url: string; body?: unknown }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = String(init?.method ?? 'GET');
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      capturedCalls.push({ method, url, body });
      return new Response(
        JSON.stringify({
          success: true,
          data: { id: 'saved-01', userId: customer.sub, ...POISONED_COST_FIELDS },
        }),
        { status: method === 'POST' ? 201 : 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const listCap = createCaptureRes();
    await controller.listSavedOutfits(createMockReq(), listCap.res, customer);
    expect(listCap.getStatus()).toBe(200);
    expect(findForbiddenCostKeys(listCap.getBody())).toEqual([]);
    expect(capturedCalls[0]?.url).toContain(`/internal/saved-outfits?userId=${customer.sub}`);

    const createCap = createCaptureRes();
    await controller.createSavedOutfit(
      {
        userId: 'spoofed-other-customer-id',
        titleVi: 'Set Công Sở Tối Giản',
        studioModelId: '11111111-1111-4111-8111-111111111111',
        slots: {
          topProductId: '22222222-2222-4222-8222-222222222222',
          bottomProductId: '33333333-3333-4333-8333-333333333333',
        },
      },
      createMockReq(),
      createCap.res,
      customer,
    );
    expect(createCap.getStatus()).toBe(201);
    expect(findForbiddenCostKeys(createCap.getBody())).toEqual([]);
    expect((capturedCalls[1]?.body as Record<string, unknown>)?.userId).toBe(customer.sub);
    expect((capturedCalls[1]?.body as Record<string, unknown>)?.comboHash).toBe(
      computeModelComboHash({
        studioModelId: '11111111-1111-4111-8111-111111111111',
        topProductId: '22222222-2222-4222-8222-222222222222',
        bottomProductId: '33333333-3333-4333-8333-333333333333',
      }),
    );

    const delCap = createCaptureRes();
    await controller.deleteSavedOutfit('saved-01', createMockReq(), delCap.res, customer);
    expect(delCap.getStatus()).toBe(200);
    const deleteCall = capturedCalls.find((call) => call.method === 'DELETE');
    expect(deleteCall?.url).toContain(
      `/internal/saved-outfits/saved-01?userId=${customer.sub}`,
    );
  });

  it('DoD #5: blocks ORDER_STAFF, WAREHOUSE_MANAGER & CUSTOMER with 403 Forbidden on Admin Model Styling; permits CATALOG_AI_OPERATOR & SUPER_ADMIN with audit_logs and Layer-5 redaction', async () => {
    const config = createMockConfig();
    const reflector = new Reflector();
    const adminGuard = new AdminPortalGuard(reflector, config);

    // 1. Verify AdminPortalGuard rejects ORDER_STAFF, WAREHOUSE_MANAGER, CUSTOMER on ALL AdminModelStylingController routes
    for (const deniedRole of [Role.ORDER_STAFF, Role.WAREHOUSE_MANAGER, Role.CUSTOMER]) {
      const deniedUser = makeUser(deniedRole);
      for (const method of [
        'listModels',
        'createModel',
        'updateModel',
        'listPresets',
        'createPreset',
        'updatePreset',
        'listCombos',
        'upsertCombo',
      ] as const) {
        let thrown: unknown = null;
        try {
          adminGuard.canActivate(
            createAdminGuardContext(
              deniedUser,
              AdminModelStylingController.prototype[method] as (...args: unknown[]) => unknown,
              AdminModelStylingController as unknown as new (...args: never[]) => unknown,
            ),
          );
        } catch (err) {
          thrown = err;
        }
        expect(thrown, `${deniedRole} must be denied on ${method}`).toBeInstanceOf(
          HttpException,
        );
        expect((thrown as HttpException).getStatus()).toBe(HttpStatus.FORBIDDEN);
      }
    }

    // 2. Verify AdminPortalGuard permits CATALOG_AI_OPERATOR and SUPER_ADMIN
    for (const allowedRole of [Role.CATALOG_AI_OPERATOR, Role.SUPER_ADMIN]) {
      const allowedUser = makeUser(allowedRole);
      const ok = adminGuard.canActivate(
        createAdminGuardContext(
          allowedUser,
          AdminModelStylingController.prototype.createPreset as (...args: unknown[]) => unknown,
          AdminModelStylingController as unknown as new (...args: never[]) => unknown,
        ),
      );
      expect(ok).toBe(true);
    }

    // 3. Defense-in-depth + Audit Log + Layer-5 Redaction verification on controller execution
    const proxy = new HttpProxyService(config);
    const cacheInvalidation = createMockCacheInvalidation();
    const auditRecordSpy = vi.fn(async () => 'audit-log-001');
    const audit = { record: auditRecordSpy } as unknown as AuditLoggerService;

    const adminCtrl = new AdminModelStylingController(
      config,
      proxy,
      cacheInvalidation,
      audit,
    );

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = String(init?.method ?? 'GET');
      if (url.includes('/internal/admin/model-styling/presets')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              preset: {
                id: 'preset-new-01',
                slug: 'tiectoi-silk-2026',
                titleVi: 'Tiệc Tối Lụa Tơ Tằm',
                status: LookbookPresetStatus.PUBLISHED,
                ...POISONED_COST_FIELDS,
              },
            },
          }),
          { status: method === 'POST' ? 201 : 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/internal/admin/model-styling/models')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              studioModel: {
                id: 'model-new-01',
                code: 'LEGACY_STUDIO_02',
                ...POISONED_COST_FIELDS,
              },
            },
          }),
          { status: method === 'POST' ? 201 : 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            combo: {
              id: 'combo-new-01',
              ...POISONED_COST_FIELDS,
            },
          },
        }),
        { status: method === 'POST' ? 201 : 200, headers: { 'content-type': 'application/json' } },
      );
    });

    // Direct controller call as ORDER_STAFF & WAREHOUSE_MANAGER -> 403 Forbidden, zero upstream calls
    for (const deniedRole of [Role.ORDER_STAFF, Role.WAREHOUSE_MANAGER]) {
      const deniedCap = createCaptureRes();
      await adminCtrl.createPreset(
        {
          slug: 'blocked-preset',
          titleVi: 'Không được phép',
          occasion: OutfitOccasion.CONG_SO,
          studioModelId: '11111111-1111-4111-8111-111111111111',
          heroImageUrl: '/studio-looks/blocked.jpg',
          slots: {},
        },
        createMockReq() as unknown as Request,
        deniedCap.res,
        makeUser(deniedRole),
      );
      expect(deniedCap.getStatus()).toBe(403);
    }
    expect(fetchSpy).not.toHaveBeenCalled();

    // CATALOG_AI_OPERATOR creates preset -> 201 Created + audit_logs + 0 cost/WAC/COGS/margin keys
    const catalogOperator = makeUser(Role.CATALOG_AI_OPERATOR);
    const createPresetCap = createCaptureRes();
    await adminCtrl.createPreset(
      {
        slug: 'tiectoi-silk-2026',
        titleVi: 'Tiệc Tối Lụa Tơ Tằm',
        occasion: OutfitOccasion.TIEC_TOI,
        studioModelId: '11111111-1111-4111-8111-111111111111',
        heroImageUrl: '/studio-looks/preset-tiectoi.jpg',
        slots: {
          onePieceProductId: '22222222-2222-4222-8222-222222222222',
        },
        status: LookbookPresetStatus.PUBLISHED,
      },
      createMockReq() as unknown as Request,
      createPresetCap.res,
      catalogOperator,
    );

    expect(createPresetCap.getStatus()).toBe(201);
    expect(findForbiddenCostKeys(createPresetCap.getBody())).toEqual([]);
    expect(auditRecordSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: catalogOperator.sub,
        action: 'MODEL_STYLING_PRESET_CREATE',
        resourceType: 'lookbook_preset',
        resourceId: 'preset-new-01',
        extraMetadata: expect.objectContaining({
          actorRole: Role.CATALOG_AI_OPERATOR,
          targetId: 'preset-new-01',
        }),
      }),
    );

    // PATCH preset -> audit MODEL_STYLING_PRESET_UPDATE
    const updatePresetCap = createCaptureRes();
    await adminCtrl.updatePreset(
      'preset-new-01',
      { titleVi: 'Tiệc Tối Lụa Tơ Tằm (Cập Nhật)' },
      createMockReq() as unknown as Request,
      updatePresetCap.res,
      catalogOperator,
    );
    expect(updatePresetCap.getStatus()).toBe(200);
    expect(findForbiddenCostKeys(updatePresetCap.getBody())).toEqual([]);
    expect(auditRecordSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'MODEL_STYLING_PRESET_UPDATE',
        resourceId: 'preset-new-01',
      }),
    );

    // POST model -> audit MODEL_STYLING_MODEL_UPSERT
    const createModelCap = createCaptureRes();
    await adminCtrl.createModel(
      {
        code: 'LEGACY_STUDIO_02',
        displayNameVi: 'Người Mẫu Nữ 02',
        gender: ModelGender.FEMALE,
        heightCm: 168,
        weightKg: 50,
        statsLabelVi: '85 - 61 - 90',
        baseFrontImageUrl: '/studio-looks/female-02.jpg',
      },
      createMockReq() as unknown as Request,
      createModelCap.res,
      catalogOperator,
    );
    expect(createModelCap.getStatus()).toBe(201);
    expect(findForbiddenCostKeys(createModelCap.getBody())).toEqual([]);
    expect(auditRecordSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'MODEL_STYLING_MODEL_UPSERT',
        resourceId: 'model-new-01',
        extraMetadata: expect.objectContaining({
          actorRole: Role.CATALOG_AI_OPERATOR,
          targetId: 'model-new-01',
        }),
      }),
    );

    // POST combo -> audit MODEL_STYLING_COMBO_UPSERT
    const createComboCap = createCaptureRes();
    await adminCtrl.upsertCombo(
      {
        studioModelId: '11111111-1111-4111-8111-111111111111',
        onePieceProductId: '22222222-2222-4222-8222-222222222222',
        frontImageUrl: '/studio-looks/combo-01.jpg',
        renderSource: ModelComboRenderSource.ADMIN_PREBAKE,
        isVerified: true,
      },
      createMockReq() as unknown as Request,
      createComboCap.res,
      catalogOperator,
    );
    expect(createComboCap.getStatus()).toBe(201);
    expect(findForbiddenCostKeys(createComboCap.getBody())).toEqual([]);
    expect(auditRecordSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'MODEL_STYLING_COMBO_UPSERT',
        resourceId: 'combo-new-01',
        extraMetadata: expect.objectContaining({
          actorRole: Role.CATALOG_AI_OPERATOR,
          targetId: 'combo-new-01',
        }),
      }),
    );
  });
});
