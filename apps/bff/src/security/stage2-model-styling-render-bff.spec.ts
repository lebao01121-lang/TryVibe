import 'reflect-metadata';
import { HttpException, HttpStatus, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AccessoryAnchorZone,
  AdminPrebakeBatchStatus,
  AUTH_REQUIRED_FOR_SERVICE_MESSAGE,
  computeModelComboHash,
  ErrorCode,
  GenderAffinity,
  GenderSwitchMode,
  GpuRenderValidationErrorCode,
  ModelComboRenderSource,
  ModelComboRenderStatus,
  ModelGender,
  ModelRenderTier,
  ModelStylingSocketEvents,
  OutfitSlot,
  ResolveOutfitAction,
  Role,
  ROLE_PERMISSIONS,
  VtonQueuePriority,
  type JwtAccessPayload,
} from '@atelier/contracts';
import type { Request, Response } from 'express';
import type { Server, Socket } from 'socket.io';
import { AdminModelStylingController } from '../admin/admin-model-styling.controller';
import type { CacheInvalidationService } from '../common/cache-invalidation.service';
import { HttpProxyService } from '../common/http-proxy.service';
import type { BffRedisService } from '../common/redis.service';
import { DEFAULT_CSRF_ORIGINS, type BffConfig } from '../config/env';
import { InternalRealtimeController } from '../realtime/internal-realtime.controller';
import {
  getUserRealtimeRoom,
  RealtimeGateway,
  RootRealtimeGateway,
} from '../realtime/realtime.gateway';
import { BrandLineVitrineService } from '../storefront/brand-line-vitrine.service';
import { CustomerModelStylingController } from '../storefront/customer-model-styling.controller';
import { ModelStylingInventoryService } from '../storefront/model-styling-inventory.service';
import { StorefrontModelStylingController } from '../storefront/storefront-model-styling.controller';
import type { AuditLoggerService } from './audit-logger.service';
import type { AuthenticatedRequest } from './auth-types';
import { AdminPortalGuard, CustomerAuthGuard, JwtAuthGuard } from './guards';
import type { JwtVerifierService } from './jwt-verifier.service';

const INTERNAL_SECRET = 'internal-secret-stage2';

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
  cost_price_vnd: 640_000,
  costPriceVnd: 640_000,
  weighted_avg_cost_vnd: 670_000,
  weightedAvgCostVnd: 670_000,
  unit_cost_snapshot_vnd: 665_000,
  unitCostSnapshotVnd: 665_000,
  marginPct: 59.2,
  margin_pct: 59.2,
  margin: 0.592,
  cogs: 670_000,
  cogsTotalVnd: 1_340_000,
  grossMarginPct: 59.2,
  landedCostVnd: 710_000,
  supplierId: 'sup-internal-secret-01',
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

function createMockRedis() {
  const replayWrites: Array<{ key: string; value: string }> = [];
  const redis = {
    pushReplayEventSafe: vi.fn(async (key: string, value: string) => {
      replayWrites.push({ key, value });
      return true;
    }),
    getReplayEventsSafe: vi.fn(async () => []),
    getSafe: vi.fn(async () => null),
    setSafe: vi.fn(async () => true),
    delSafe: vi.fn(async () => 1),
    ping: vi.fn(async () => true),
    isConnected: vi.fn(() => true),
  } as unknown as BffRedisService;
  return { redis, replayWrites };
}

function createMockIoServer() {
  const emitted: Array<{ rooms: string[]; event: string; data: Record<string, unknown> }> = [];
  const makeBroadcaster = (rooms: string[]) => ({
    to(nextRoom: string) {
      return makeBroadcaster([...rooms, nextRoom]);
    },
    emit(event: string, data: Record<string, unknown>) {
      emitted.push({ rooms, event, data });
    },
  });
  const server = {
    to: vi.fn((room: string) => makeBroadcaster([room])),
  } as unknown as Server;
  return { server, emitted };
}

describe('Chặng 2.4 — BFF Model Styling Tier-2 Render, Realtime & Admin Pre-bake Matrix (DoD #1, #2, #4 & #5)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ============================================================================
  // 1. DoD #1 & #5: Public Storefront resolve-slots (Tier-1 + Tier-3 + 0 ai-tryon call on miss)
  // ============================================================================
  it('DoD #1 & #5: Storefront public resolve-slots (guest) returns Tier-1/Tier-3 overlay + live inventory + 0 cost fields, and NEVER calls ai-tryon :4009 on cacheHit: false', async () => {
    const getGuards = (target: object): unknown[] =>
      (Reflect.getMetadata('__guards__', target) as unknown[] | undefined) ?? [];
    expect(getGuards(StorefrontModelStylingController)).not.toContain(CustomerAuthGuard);
    expect(getGuards(StorefrontModelStylingController)).not.toContain(JwtAuthGuard);

    const config = createMockConfig();
    const proxy = new HttpProxyService(config);
    const vitrine = new BrandLineVitrineService(config, proxy);
    const inventoryHelper = new ModelStylingInventoryService(config, proxy, vitrine);
    const controller = new StorefrontModelStylingController(config, proxy, inventoryHelper);

    const modelId = '11111111-1111-4111-8111-111111111111';
    const dressId = '22222222-2222-4222-8222-222222222222';
    const blazerId = '33333333-3333-4333-8333-333333333333';
    const clutchId = '44444444-4444-4444-8444-444444444444';
    const unbakedTopId = '55555555-5555-4555-8555-555555555555';

    const hitHash = computeModelComboHash({
      studioModelId: modelId,
      onePieceProductId: dressId,
      outerwearProductId: blazerId,
    });
    const missHash = computeModelComboHash({
      studioModelId: modelId,
      topProductId: unbakedTopId,
    });

    const accessoryOverlay = {
      productId: clutchId,
      accessoryCutoutUrl: '/studio-alpha/accessory_cutout/clutch-nappa.png',
      anchorZone: AccessoryAnchorZone.HAND_GRIP,
      anchorXPct: 31.5,
      anchorYPct: 54.0,
      renderedWidthPct: 18.75,
      renderedHeightPct: 11.63,
      rotationDeg: -4,
      dropShadowCss: 'drop-shadow(0 10px 14px rgba(28,20,16,0.22))',
      foregroundHandMaskUrl: '/studio-alpha/foreground_hand_mask/female-01-hand.png',
      handOcclusionEnabled: true,
      physicalWidthCm: 24,
    };

    const calledUrls: string[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      calledUrls.push(url);

      if (url.endsWith('/v1/model-styling/resolve-slots')) {
        const reqBody = JSON.parse(String(init?.body ?? '{}')) as {
          targetProductId?: string;
        };

        if (reqBody.targetProductId === unbakedTopId) {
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
                slots: { topProductId: unbakedTopId, accessoryProductId: clutchId },
                comboHash: missHash,
                cacheHit: false,
                renderTier: ModelRenderTier.TIER2_ONDEMAND_AI,
                requiresOnDemandRender: true,
                targetStudioModelId: modelId,
                comboRecord: null,
                accessoryOverlay,
                hotspots: [
                  {
                    slot: OutfitSlot.TOP,
                    productId: unbakedTopId,
                    pinXPct: 50,
                    pinYPct: 35,
                    labelVi: 'Áo Lụa Cổ V',
                    inStock: false,
                  },
                ],
                autoSwitchedGender: false,
                switchNoticeVi: null,
                purgedSlots: [],
                autoFilledSlots: [],
                undoSnapshot: null,
                resolvedProducts: [
                  {
                    productId: unbakedTopId,
                    slug: 'ao-lua-co-v',
                    title: 'Áo Lụa Cổ V',
                    outfitSlot: OutfitSlot.TOP,
                    genderAffinity: GenderAffinity.FEMALE,
                    minPriceVnd: 1_590_000,
                    defaultSkuId: 'sku-top-m',
                    inStock: false,
                    totalAvailableQty: 0,
                    ...POISONED_COST_FIELDS,
                    skus: [
                      {
                        skuId: 'sku-top-m',
                        variantId: 'var-top-1',
                        skuCode: 'TV-TOP-M',
                        sizeCode: 'M',
                        colorName: 'Kem',
                        colorHex: '#F3ECE1',
                        basePriceVnd: 1_590_000,
                        salePriceVnd: 1_590_000,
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
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }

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
                accessoryProductId: clutchId,
              },
              comboHash: hitHash,
              cacheHit: true,
              renderTier: ModelRenderTier.TIER1_PREBAKED_CACHE,
              requiresOnDemandRender: false,
              targetStudioModelId: modelId,
              accessoryOverlay,
              comboRecord: {
                id: 'combo-hit-01',
                comboHash: hitHash,
                studioModelId: modelId,
                topProductId: null,
                bottomProductId: null,
                onePieceProductId: dressId,
                outerwearProductId: blazerId,
                frontImageUrl: '/atelier-assets/model-combos/LEGACY_STUDIO_01/hit.webp',
                hotspots: [
                  {
                    slot: OutfitSlot.ONE_PIECE,
                    productId: dressId,
                    pinXPct: 50,
                    pinYPct: 40,
                    labelVi: 'Đầm Lụa Tiệc Tối',
                    inStock: false,
                  },
                ],
                renderSource: ModelComboRenderSource.ADMIN_PREBAKE,
                hitCount: 12,
                isVerified: true,
                ...POISONED_COST_FIELDS,
              },
              hotspots: [
                {
                  slot: OutfitSlot.ONE_PIECE,
                  productId: dressId,
                  pinXPct: 50,
                  pinYPct: 40,
                  labelVi: 'Đầm Lụa Tiệc Tối',
                  inStock: false,
                },
                {
                  slot: OutfitSlot.ACCESSORY,
                  productId: clutchId,
                  pinXPct: 31.5,
                  pinYPct: 54.0,
                  labelVi: 'Ví Cầm Tay Da Nappa',
                  inStock: false,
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
                  genderAffinity: GenderAffinity.FEMALE,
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
                { skuId: 'sku-top-m', availableQty: 4 },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      throw new Error(`Unexpected upstream call: ${url}`);
    });

    // (a) Tier-1 CACHE HIT + Tier-3 accessoryOverlay
    const hitCap = createCaptureRes();
    await controller.resolveSlots(
      {
        action: ResolveOutfitAction.SELECT_GARMENT,
        activeStudioModelId: modelId,
        genderSwitchMode: GenderSwitchMode.AUTO,
        currentSlots: { onePieceProductId: dressId, accessoryProductId: clutchId },
        targetSlot: OutfitSlot.OUTERWEAR,
        targetProductId: blazerId,
      },
      createMockReq(),
      hitCap.res,
    );
    expect(hitCap.getStatus()).toBe(200);
    expect(findForbiddenCostKeys(hitCap.getBody())).toEqual([]);
    const hitData = (hitCap.getBody() as { data: Record<string, unknown> }).data;
    expect(hitData.cacheHit).toBe(true);
    expect(hitData.renderTier).toBe(ModelRenderTier.TIER1_PREBAKED_CACHE);
    expect(hitData.requiresOnDemandRender).toBe(false);
    expect(hitData.targetStudioModelId).toBe(modelId);
    expect(hitData.accessoryOverlay).toMatchObject({
      productId: clutchId,
      anchorZone: AccessoryAnchorZone.HAND_GRIP,
      handOcclusionEnabled: true,
      renderedWidthPct: 18.75,
    });
    expect(
      (hitData.resolvedProducts as Array<{ availableQty: number; inStock: boolean }>)[0],
    ).toMatchObject({ availableQty: 9, inStock: true });
    expect(
      ((hitData.comboRecord as { hotspots: Array<{ inStock: boolean }> }).hotspots)[0]
        ?.inStock,
    ).toBe(true);

    // (b) CACHE MISS for anonymous guest -> requiresOnDemandRender: true, ZERO calls to ai-tryon :4009
    const missCap = createCaptureRes();
    await controller.resolveSlots(
      {
        action: ResolveOutfitAction.SELECT_GARMENT,
        activeStudioModelId: modelId,
        genderSwitchMode: GenderSwitchMode.AUTO,
        currentSlots: { accessoryProductId: clutchId },
        targetSlot: OutfitSlot.TOP,
        targetProductId: unbakedTopId,
      },
      createMockReq(),
      missCap.res,
    );
    expect(missCap.getStatus()).toBe(200);
    expect(findForbiddenCostKeys(missCap.getBody())).toEqual([]);
    const missData = (missCap.getBody() as { data: Record<string, unknown> }).data;
    expect(missData.cacheHit).toBe(false);
    expect(missData.renderTier).toBe(ModelRenderTier.TIER2_ONDEMAND_AI);
    expect(missData.requiresOnDemandRender).toBe(true);
    expect(missData.targetStudioModelId).toBe(modelId);
    expect(missData.accessoryOverlay).toMatchObject({
      productId: clutchId,
      anchorZone: AccessoryAnchorZone.HAND_GRIP,
    });
    expect(
      (missData.resolvedProducts as Array<{ availableQty: number; inStock: boolean }>)[0],
    ).toMatchObject({ availableQty: 4, inStock: true });
    expect(calledUrls.some((u) => u.includes(':4009'))).toBe(false);
  });

  // ============================================================================
  // 2. DoD #5: Guest hard-blocked on render-combo & render-jobs/:jobId -> 401 AUTH_REQUIRED_FOR_SERVICE
  // ============================================================================
  it('DoD #5: Guest calling POST /customers/me/model-styling/render-combo or GET /render-jobs/:jobId is hard-blocked with HTTP 401 AUTH_REQUIRED_FOR_SERVICE', async () => {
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
      '/bff/v1/customers/me/model-styling/render-combo',
      '/bff/v1/customers/me/model-styling/render-jobs/job-001',
    ]) {
      let thrown: unknown = null;
      try {
        const ctx = createHttpContext({ 'x-guest-session-id': 'guest-90s-session' });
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
    }
  });

  // ============================================================================
  // 3. DoD #2 & #4: Customer JWT render-combo (a) CACHE HIT, (b) CACHE MISS -> P2, (c) 422 Gender Mismatch
  // ============================================================================
  it('DoD #2 & #4: Customer JWT render-combo handles (a) Tier-1 CACHE HIT with 0 GPU calls, (b) CACHE MISS -> P2 ai-tryon jobId, and (c) 422 MODEL_GARMENT_GENDER_MISMATCH cleanly', async () => {
    const config = createMockConfig();
    const proxy = new HttpProxyService(config);
    const vitrine = new BrandLineVitrineService(config, proxy);
    const inventoryHelper = new ModelStylingInventoryService(config, proxy, vitrine);
    const controller = new CustomerModelStylingController(config, proxy, inventoryHelper);
    const customer = makeUser(Role.CUSTOMER);

    const femaleModelId = '11111111-1111-4111-8111-111111111111';
    const maleModelId = '11111111-1111-4111-8111-222222222222';
    const cachedDressId = '22222222-2222-4222-8222-222222222222';
    const missTopId = '33333333-3333-4333-8333-333333333333';
    const missBottomId = '44444444-4444-4444-8444-444444444444';
    const clutchId = '55555555-5555-4555-8555-555555555555';
    const mismatchDressId = '66666666-6666-4666-8666-666666666666';

    const hitHash = computeModelComboHash({
      studioModelId: femaleModelId,
      onePieceProductId: cachedDressId,
    });
    const missHash = computeModelComboHash({
      studioModelId: femaleModelId,
      topProductId: missTopId,
      bottomProductId: missBottomId,
    });

    const aiTryonCalls: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);

      if (url.endsWith('/v1/model-styling/resolve-slots')) {
        const reqBody = JSON.parse(String(init?.body ?? '{}')) as {
          activeStudioModelId?: string;
          currentSlots?: { onePieceProductId?: string | null; topProductId?: string | null };
        };

        // Scenario (a): CACHE HIT
        if (
          reqBody.activeStudioModelId === femaleModelId &&
          reqBody.currentSlots?.onePieceProductId === cachedDressId
        ) {
          return new Response(
            JSON.stringify({
              success: true,
              data: {
                applied: true,
                activeStudioModelId: femaleModelId,
                activeModelGender: ModelGender.FEMALE,
                comboHash: hitHash,
                cacheHit: true,
                comboRecord: {
                  id: 'combo-fast-hit-01',
                  comboHash: hitHash,
                  studioModelId: femaleModelId,
                  topProductId: null,
                  bottomProductId: null,
                  onePieceProductId: cachedDressId,
                  outerwearProductId: null,
                  frontImageUrl: '/atelier-assets/model-combos/LEGACY_STUDIO_01/cached.webp',
                  hotspots: [
                    {
                      slot: OutfitSlot.ONE_PIECE,
                      productId: cachedDressId,
                      pinXPct: 50,
                      pinYPct: 40,
                      labelVi: 'Đầm Lụa Kem',
                      inStock: false,
                    },
                  ],
                  renderSource: ModelComboRenderSource.ADMIN_PREBAKE,
                  hitCount: 4,
                  isVerified: true,
                  ...POISONED_COST_FIELDS,
                },
                accessoryOverlay: {
                  productId: clutchId,
                  accessoryCutoutUrl: '/studio-alpha/clutch.png',
                  anchorZone: AccessoryAnchorZone.HAND_GRIP,
                  anchorXPct: 31.5,
                  anchorYPct: 54,
                  renderedWidthPct: 18.75,
                  renderedHeightPct: 11.6,
                  rotationDeg: 0,
                  dropShadowCss: 'drop-shadow(0 10px 14px rgba(28,20,16,0.22))',
                  foregroundHandMaskUrl: '/studio-alpha/hand.png',
                  handOcclusionEnabled: true,
                },
                resolvedProducts: [
                  {
                    productId: cachedDressId,
                    slug: 'dam-lua-kem',
                    title: 'Đầm Lụa Kem',
                    outfitSlot: OutfitSlot.ONE_PIECE,
                    genderAffinity: GenderAffinity.FEMALE,
                    minPriceVnd: 2_450_000,
                    defaultSkuId: 'sku-cached-dress-m',
                    inStock: false,
                    totalAvailableQty: 0,
                    ...POISONED_COST_FIELDS,
                    skus: [
                      {
                        skuId: 'sku-cached-dress-m',
                        variantId: 'var-1',
                        skuCode: 'TV-CD-M',
                        sizeCode: 'M',
                        colorName: 'Kem',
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
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }

        // Scenario (b) & (c-upstream): CACHE MISS (without resolvedProducts gender meta so ai-tryon receives it)
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              applied: true,
              activeStudioModelId: reqBody.activeStudioModelId ?? femaleModelId,
              activeModelGender:
                reqBody.activeStudioModelId === maleModelId
                  ? ModelGender.MALE
                  : ModelGender.FEMALE,
              comboHash: missHash,
              cacheHit: false,
              comboRecord: null,
              resolvedProducts: [],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.endsWith('/v1/inventory/availability/batch')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              items: [{ skuId: 'sku-cached-dress-m', availableQty: 6 }],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.endsWith('/v1/model-styling/render-combo')) {
        const bodyObj = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        aiTryonCalls.push({ url, headers, body: bodyObj });

        // Scenario (c): ai-tryon returns FastAPI 422 MODEL_GARMENT_GENDER_MISMATCH
        if (
          bodyObj.studioModelId === maleModelId &&
          bodyObj.onePieceProductId === mismatchDressId
        ) {
          return new Response(
            JSON.stringify({
              detail: {
                code: GpuRenderValidationErrorCode.MODEL_GARMENT_GENDER_MISMATCH,
                message:
                  'Chặn kết xuất GPU: Đầm Lụa Nữ không phù hợp với Người mẫu Nam (MODEL_GARMENT_GENDER_MISMATCH).',
                offendingSlot: OutfitSlot.ONE_PIECE,
                offendingProductId: mismatchDressId,
                ...POISONED_COST_FIELDS,
              },
            }),
            { status: 422, headers: { 'content-type': 'application/json' } },
          );
        }

        // Scenario (b): CACHE MISS enqueued as P2_MODEL_COMBO_ONDEMAND -> 202 Accepted
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              jobId: 'job-p2-001',
              comboHash: missHash,
              studioModelId: femaleModelId,
              priorityClass: VtonQueuePriority.P2_MODEL_COMBO_ONDEMAND,
              status: ModelComboRenderStatus.QUEUED,
              renderTier: ModelRenderTier.TIER2_ONDEMAND_AI,
              queuePosition: 1,
              resultImageUrl: null,
              createdAt: '2026-12-19T09:00:00.000Z',
              ...POISONED_COST_FIELDS,
            },
          }),
          { status: 202, headers: { 'content-type': 'application/json' } },
        );
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    // Invalid body -> 400
    const badCap = createCaptureRes();
    await controller.renderModelCombo({}, createMockReq(), badCap.res, customer);
    expect(badCap.getStatus()).toBe(400);

    // Accessory-only -> 422 ACCESSORY_NOT_ALLOWED_ON_GPU with 0 GPU call
    const accOnlyCap = createCaptureRes();
    await controller.renderModelCombo(
      { studioModelId: femaleModelId, accessoryProductId: clutchId },
      createMockReq(),
      accOnlyCap.res,
      customer,
    );
    expect(accOnlyCap.getStatus()).toBe(422);
    expect((accOnlyCap.getBody() as Record<string, unknown>).code).toBe(
      GpuRenderValidationErrorCode.ACCESSORY_NOT_ALLOWED_ON_GPU,
    );
    expect(aiTryonCalls).toHaveLength(0);

    // (a) CACHE HIT -> 200 TIER1_PREBAKED_CACHE, live inventory enriched, 0 GPU calls to ai-tryon
    const hitCap = createCaptureRes();
    await controller.renderModelCombo(
      {
        studioModelId: femaleModelId,
        onePieceProductId: cachedDressId,
        accessoryProductId: clutchId,
      },
      createMockReq(),
      hitCap.res,
      customer,
    );
    expect(hitCap.getStatus()).toBe(200);
    expect(aiTryonCalls).toHaveLength(0);
    expect(findForbiddenCostKeys(hitCap.getBody())).toEqual([]);
    const hitData = (hitCap.getBody() as { data: Record<string, unknown> }).data;
    expect(hitData).toMatchObject({
      status: ModelComboRenderStatus.CACHE_HIT,
      renderTier: ModelRenderTier.TIER1_PREBAKED_CACHE,
      comboHash: hitHash,
      jobId: null,
      queuePosition: 0,
    });
    expect(
      (hitData.resolvedProducts as Array<{ availableQty: number; inStock: boolean }>)[0],
    ).toMatchObject({ availableQty: 6, inStock: true });
    expect(
      ((hitData.comboRecord as { hotspots: Array<{ inStock: boolean }> }).hotspots)[0]
        ?.inStock,
    ).toBe(true);
    expect(hitData.accessoryOverlay).toMatchObject({ productId: clutchId });

    // (b) CACHE MISS -> dispatches P2_MODEL_COMBO_ONDEMAND to ai-tryon :4009 with requestedByUserId = jwt.sub
    const missCap = createCaptureRes();
    await controller.renderModelCombo(
      {
        studioModelId: femaleModelId,
        topProductId: missTopId,
        bottomProductId: missBottomId,
        qualityMode: 'fast',
      },
      createMockReq(),
      missCap.res,
      customer,
    );
    expect(missCap.getStatus()).toBe(202);
    expect(findForbiddenCostKeys(missCap.getBody())).toEqual([]);
    expect(aiTryonCalls).toHaveLength(1);
    expect(aiTryonCalls[0]?.headers.get('x-internal-secret')).toBe(INTERNAL_SECRET);
    expect(aiTryonCalls[0]?.body).toMatchObject({
      studioModelId: femaleModelId,
      topProductId: missTopId,
      bottomProductId: missBottomId,
      comboHash: missHash,
      priorityClass: VtonQueuePriority.P2_MODEL_COMBO_ONDEMAND,
      requestedByUserId: customer.sub,
    });
    expect((missCap.getBody() as { data: { jobId: string } }).data.jobId).toBe(
      'job-p2-001',
    );

    // (c) ai-tryon reports gender mismatch -> clean HTTP 422 MODEL_GARMENT_GENDER_MISMATCH + 0 cost keys
    const mismatchCap = createCaptureRes();
    await controller.renderModelCombo(
      {
        studioModelId: maleModelId,
        onePieceProductId: mismatchDressId,
      },
      createMockReq(),
      mismatchCap.res,
      customer,
    );
    expect(mismatchCap.getStatus()).toBe(422);
    expect(findForbiddenCostKeys(mismatchCap.getBody())).toEqual([]);
    const mismatchBody = mismatchCap.getBody() as {
      code: string;
      error: { code: string; message: string };
    };
    expect(mismatchBody.code).toBe(
      GpuRenderValidationErrorCode.MODEL_GARMENT_GENDER_MISMATCH,
    );
    expect(mismatchBody.error.code).toBe(
      GpuRenderValidationErrorCode.MODEL_GARMENT_GENDER_MISMATCH,
    );

    // (d) Fast BFF Pre-GPU gender gate catches mismatch before GPU when slots.items carry genderAffinity
    const callsBeforeFastGate = aiTryonCalls.length;
    const fastGateCap = createCaptureRes();
    await controller.renderModelCombo(
      {
        studioModelId: maleModelId,
        slots: {
          onePieceProductId: mismatchDressId,
          items: [
            {
              slot: OutfitSlot.ONE_PIECE,
              productId: mismatchDressId,
              genderAffinity: GenderAffinity.FEMALE,
              title: 'Đầm Lụa Tiệc Tối',
            },
          ],
        },
      },
      createMockReq(),
      fastGateCap.res,
      customer,
    );
    expect(fastGateCap.getStatus()).toBe(422);
    expect((fastGateCap.getBody() as { code: string }).code).toBe(
      GpuRenderValidationErrorCode.MODEL_GARMENT_GENDER_MISMATCH,
    );
    expect(aiTryonCalls.length).toBe(callsBeforeFastGate);
  });

  // ============================================================================
  // 4. DoD #2 & #5: Customer JWT GET /render-jobs/:jobId SUCCEEDED enriches live inventory + 0 cost fields
  // ============================================================================
  it('DoD #2 & #5: Customer JWT GET /render-jobs/:jobId enriches live inventory from inventory:4004 when SUCCEEDED and strips 100% of Layer-5 cost fields', async () => {
    const config = createMockConfig();
    const proxy = new HttpProxyService(config);
    const vitrine = new BrandLineVitrineService(config, proxy);
    const inventoryHelper = new ModelStylingInventoryService(config, proxy, vitrine);
    const controller = new CustomerModelStylingController(config, proxy, inventoryHelper);
    const customer = makeUser(Role.CUSTOMER);

    const modelId = '11111111-1111-4111-8111-111111111111';
    const topId = '33333333-3333-4333-8333-333333333333';
    const bottomId = '44444444-4444-4444-8444-444444444444';
    const comboHash = computeModelComboHash({
      studioModelId: modelId,
      topProductId: topId,
      bottomProductId: bottomId,
    });

    let capturedJobUrl = '';
    let capturedInternalSecret: string | null = null;
    const inventoryRequestedSkus: string[][] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);

      if (url.includes('/v1/model-styling/render-jobs/job-done-01')) {
        capturedJobUrl = url;
        capturedInternalSecret = headers.get('x-internal-secret');
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              jobId: 'job-done-01',
              comboHash,
              studioModelId: modelId,
              priorityClass: VtonQueuePriority.P2_MODEL_COMBO_ONDEMAND,
              status: ModelComboRenderStatus.SUCCEEDED,
              renderTier: ModelRenderTier.TIER2_ONDEMAND_AI,
              queuePosition: 0,
              resultImageUrl: '/atelier-assets/model-combos/LEGACY_STUDIO_01/done.webp',
              comboRecord: {
                id: 'combo-rendered-01',
                comboHash,
                studioModelId: modelId,
                topProductId: topId,
                bottomProductId: bottomId,
                onePieceProductId: null,
                outerwearProductId: null,
                frontImageUrl: '/atelier-assets/model-combos/LEGACY_STUDIO_01/done.webp',
                hotspots: [
                  {
                    slot: OutfitSlot.TOP,
                    productId: topId,
                    pinXPct: 50,
                    pinYPct: 35,
                    labelVi: 'Áo Sơ Mi Lụa',
                    inStock: false,
                  },
                  {
                    slot: OutfitSlot.BOTTOM,
                    productId: bottomId,
                    pinXPct: 52,
                    pinYPct: 64,
                    labelVi: 'Quần Tây Ống Suông',
                    inStock: true,
                  },
                ],
                renderSource: ModelComboRenderSource.USER_ONDEMAND_CACHE,
                hitCount: 1,
                isVerified: false,
                ...POISONED_COST_FIELDS,
              },
              resolvedProducts: [
                {
                  productId: topId,
                  slug: 'ao-so-mi-lua',
                  title: 'Áo Sơ Mi Lụa',
                  outfitSlot: OutfitSlot.TOP,
                  minPriceVnd: 1_550_000,
                  defaultSkuId: 'sku-top-m',
                  inStock: false,
                  totalAvailableQty: 0,
                  ...POISONED_COST_FIELDS,
                  skus: [
                    {
                      skuId: 'sku-top-m',
                      variantId: 'var-top-1',
                      skuCode: 'TV-TOP-M',
                      sizeCode: 'M',
                      colorName: 'Trắng',
                      colorHex: '#FFFFFF',
                      basePriceVnd: 1_550_000,
                      salePriceVnd: 1_550_000,
                      availableQty: 0,
                      inStock: false,
                      ...POISONED_COST_FIELDS,
                    },
                  ],
                },
                {
                  productId: bottomId,
                  slug: 'quan-tay-ong-suong',
                  title: 'Quần Tây Ống Suông',
                  outfitSlot: OutfitSlot.BOTTOM,
                  minPriceVnd: 1_890_000,
                  defaultSkuId: 'sku-bottom-m',
                  inStock: true,
                  totalAvailableQty: 5,
                  ...POISONED_COST_FIELDS,
                  skus: [
                    {
                      skuId: 'sku-bottom-m',
                      variantId: 'var-bot-1',
                      skuCode: 'TV-BOT-M',
                      sizeCode: 'M',
                      colorName: 'Đen',
                      colorHex: '#1C1410',
                      basePriceVnd: 1_890_000,
                      salePriceVnd: 1_890_000,
                      availableQty: 5,
                      inStock: true,
                      ...POISONED_COST_FIELDS,
                    },
                  ],
                },
              ],
              createdAt: '2026-12-19T09:00:00.000Z',
              completedAt: '2026-12-19T09:00:08.000Z',
              ...POISONED_COST_FIELDS,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.endsWith('/v1/inventory/availability/batch')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { skuIds?: string[] };
        inventoryRequestedSkus.push(body.skuIds ?? []);
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              items: [
                { skuId: 'sku-top-m', availableQty: 8 },
                { skuId: 'sku-bottom-m', availableQty: 0 },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const cap = createCaptureRes();
    await controller.getModelComboRenderJob(
      'job-done-01',
      createMockReq(),
      cap.res,
      customer,
    );

    expect(cap.getStatus()).toBe(200);
    expect(capturedInternalSecret).toBe(INTERNAL_SECRET);
    expect(capturedJobUrl).toContain(
      `/v1/model-styling/render-jobs/job-done-01?requestedByUserId=${encodeURIComponent(customer.sub)}`,
    );
    expect(inventoryRequestedSkus).toHaveLength(1);
    expect(findForbiddenCostKeys(cap.getBody())).toEqual([]);

    const data = (cap.getBody() as {
      data: {
        status: string;
        comboRecord: { hotspots: Array<{ productId: string; inStock: boolean }> };
        resolvedProducts: Array<{
          productId: string;
          availableQty: number;
          inStock: boolean;
          skus: Array<{ skuId: string; availableQty: number; inStock: boolean }>;
        }>;
      };
    }).data;

    expect(data.status).toBe(ModelComboRenderStatus.SUCCEEDED);
    expect(data.resolvedProducts[0]).toMatchObject({
      productId: topId,
      availableQty: 8,
      inStock: true,
    });
    expect(data.resolvedProducts[0]?.skus[0]).toMatchObject({
      skuId: 'sku-top-m',
      availableQty: 8,
      inStock: true,
    });
    expect(data.resolvedProducts[1]).toMatchObject({
      productId: bottomId,
      availableQty: 0,
      inStock: false,
    });
    expect(data.comboRecord.hotspots[0]?.inStock).toBe(true);
    expect(data.comboRecord.hotspots[1]?.inStock).toBe(false);
  });

  // ============================================================================
  // 5. DoD #2: Internal realtime callback POST /internal/realtime/model-styling/combo-updated
  // ============================================================================
  it('DoD #2: Internal callback POST /internal/realtime/model-styling/combo-updated emits model-styling:combo-updated to authenticated user:<userId> room on both namespaces without replay writes, and rejects wrong secret with 403', async () => {
    const config = createMockConfig();
    const { redis, replayWrites } = createMockRedis();
    const proxy = { request: vi.fn() } as unknown as HttpProxyService;
    const customer = makeUser(Role.CUSTOMER);
    const jwtVerifier = {
      verifyAccessToken: vi.fn(async (token: string) => {
        if (token === 'valid-customer-jwt') {
          return customer;
        }
        throw new Error('Invalid token');
      }),
      verifyRequestOptional: vi.fn(async () => null),
    } as unknown as JwtVerifierService;

    const realtimeGateway = new RealtimeGateway(config, jwtVerifier, proxy, redis);
    const rootGateway = new RootRealtimeGateway(config, jwtVerifier, proxy, redis);
    const ioRealtime = createMockIoServer();
    const ioRoot = createMockIoServer();
    realtimeGateway.server = ioRealtime.server;
    rootGateway.server = ioRoot.server;

    // Verify authenticated socket auto-joins user:<userId>, while guest does NOT
    const authedJoinedRooms: string[] = [];
    const authedSocket = {
      id: 'sock-cust-1',
      data: {},
      handshake: {
        auth: { token: 'valid-customer-jwt' },
        headers: {},
        address: '127.0.0.1',
      },
      join: vi.fn(async (room: string) => {
        authedJoinedRooms.push(room);
      }),
    } as unknown as Socket;
    realtimeGateway.handleConnection(authedSocket);

    const guestJoinedRooms: string[] = [];
    const guestSocket = {
      id: 'sock-guest-1',
      data: {},
      handshake: {
        auth: { guestSessionId: 'guest-anon-12345' },
        headers: {},
        address: '127.0.0.1',
      },
      join: vi.fn(async (room: string) => {
        guestJoinedRooms.push(room);
      }),
    } as unknown as Socket;
    realtimeGateway.handleConnection(guestSocket);

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(authedJoinedRooms).toEqual([getUserRealtimeRoom(customer.sub)]);
    expect(guestJoinedRooms).toEqual([]);

    const ctrl = new InternalRealtimeController(
      config,
      redis,
      realtimeGateway,
      rootGateway,
    );

    const modelId = '11111111-1111-4111-8111-111111111111';
    const comboHash = computeModelComboHash({
      studioModelId: modelId,
      topProductId: '33333333-3333-4333-8333-333333333333',
    });

    const eventPayload = {
      userId: customer.sub,
      jobId: 'job-rt-01',
      comboHash,
      studioModelId: modelId,
      priorityClass: VtonQueuePriority.P2_MODEL_COMBO_ONDEMAND,
      status: ModelComboRenderStatus.SUCCEEDED,
      renderTier: ModelRenderTier.TIER2_ONDEMAND_AI,
      resultImageUrl: '/atelier-assets/model-combos/LEGACY_STUDIO_01/rt.webp',
      comboRecord: {
        id: 'combo-rt-01',
        comboHash,
        studioModelId: modelId,
        topProductId: '33333333-3333-4333-8333-333333333333',
        bottomProductId: null,
        onePieceProductId: null,
        outerwearProductId: null,
        frontImageUrl: '/atelier-assets/model-combos/LEGACY_STUDIO_01/rt.webp',
        hotspots: [],
        renderSource: ModelComboRenderSource.USER_ONDEMAND_CACHE,
        hitCount: 1,
        isVerified: false,
        ...POISONED_COST_FIELDS,
      },
      updatedAt: '2026-12-19T09:05:00.000Z',
      ...POISONED_COST_FIELDS,
    };

    // Wrong x-internal-secret -> 403 Forbidden & 0 emits
    await expect(
      ctrl.broadcastModelStylingComboUpdated(
        eventPayload,
        createMockReq({ 'x-internal-secret': 'wrong-secret' }) as unknown as Request,
      ),
    ).rejects.toThrow(HttpException);
    expect(ioRealtime.emitted).toHaveLength(0);
    expect(ioRoot.emitted).toHaveLength(0);

    // Invalid schema (bad comboHash) -> 400 Bad Request
    await expect(
      ctrl.broadcastModelStylingComboUpdated(
        { ...eventPayload, comboHash: 'not-a-sha256' },
        createMockReq({ 'x-internal-secret': INTERNAL_SECRET }) as unknown as Request,
      ),
    ).rejects.toThrow(HttpException);

    // Missing userId -> 400 Bad Request
    await expect(
      ctrl.broadcastModelStylingComboUpdated(
        { ...eventPayload, userId: '' },
        createMockReq({ 'x-internal-secret': INTERNAL_SECRET }) as unknown as Request,
      ),
    ).rejects.toThrow(HttpException);

    // Valid callback -> emits model-styling:combo-updated to user:<subId> on both /realtime and /, 0 cost keys, 0 replay writes
    const res = await ctrl.broadcastModelStylingComboUpdated(
      eventPayload,
      createMockReq({ 'x-internal-secret': INTERNAL_SECRET }) as unknown as Request,
    );

    expect(res.success).toBe(true);
    expect(res.data).toMatchObject({
      broadcasted: true,
      event: ModelStylingSocketEvents.COMBO_UPDATED,
      room: `user:${customer.sub}`,
      rooms: [`user:${customer.sub}`],
      jobId: 'job-rt-01',
      comboHash,
      status: ModelComboRenderStatus.SUCCEEDED,
    });

    for (const log of [ioRealtime.emitted, ioRoot.emitted]) {
      expect(log).toHaveLength(1);
      expect(log[0]?.event).toBe(ModelStylingSocketEvents.COMBO_UPDATED);
      expect(log[0]?.rooms).toEqual([`user:${customer.sub}`]);
      expect(findForbiddenCostKeys(log[0]?.data)).toEqual([]);
      expect(log[0]?.data).toMatchObject({
        event: ModelStylingSocketEvents.COMBO_UPDATED,
        jobId: 'job-rt-01',
        comboHash,
        status: ModelComboRenderStatus.SUCCEEDED,
        resultImageUrl: '/atelier-assets/model-combos/LEGACY_STUDIO_01/rt.webp',
      });
    }

    // Must NOT write into atelier:ws:replay:* buffers
    expect(replayWrites).toHaveLength(0);
  });

  // ============================================================================
  // 6. DoD #5: Admin Pre-bake Matrix RBAC (403 ORDER_STAFF/WAREHOUSE_MANAGER, 202 CATALOG_AI_OPERATOR + audit + Layer-5 redaction)
  // ============================================================================
  it('DoD #5: Blocks ORDER_STAFF & WAREHOUSE_MANAGER with 403 on Admin prebake-batches; permits CATALOG_AI_OPERATOR with 202, audit_logs, and 0 leaked cost fields', async () => {
    const config = createMockConfig();
    const reflector = new Reflector();
    const adminGuard = new AdminPortalGuard(reflector, config);

    // 1. AdminPortalGuard blocks ORDER_STAFF, WAREHOUSE_MANAGER & CUSTOMER on prebake routes
    for (const deniedRole of [Role.ORDER_STAFF, Role.WAREHOUSE_MANAGER, Role.CUSTOMER]) {
      const deniedUser = makeUser(deniedRole);
      for (const method of ['createPrebakeBatch', 'getPrebakeBatch'] as const) {
        let thrown: unknown = null;
        try {
          adminGuard.canActivate(
            createAdminGuardContext(
              deniedUser,
              AdminModelStylingController.prototype[method] as (
                ...args: unknown[]
              ) => unknown,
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

    // 2. AdminPortalGuard permits CATALOG_AI_OPERATOR & SUPER_ADMIN
    for (const allowedRole of [Role.CATALOG_AI_OPERATOR, Role.SUPER_ADMIN]) {
      const allowedUser = makeUser(allowedRole);
      expect(
        adminGuard.canActivate(
          createAdminGuardContext(
            allowedUser,
            AdminModelStylingController.prototype.createPrebakeBatch as (
              ...args: unknown[]
            ) => unknown,
            AdminModelStylingController as unknown as new (...args: never[]) => unknown,
          ),
        ),
      ).toBe(true);
    }

    const proxy = new HttpProxyService(config);
    const cacheInvalidation = createMockCacheInvalidation();
    const auditRecordSpy = vi.fn(async () => 'audit-prebake-001');
    const audit = { record: auditRecordSpy } as unknown as AuditLoggerService;

    const adminCtrl = new AdminModelStylingController(
      config,
      proxy,
      cacheInvalidation,
      audit,
    );

    const capturedPrebakeCalls: Array<{
      method: string;
      url: string;
      headers: Headers;
      body?: Record<string, unknown>;
    }> = [];

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = String(init?.method ?? 'GET');
      const headers = new Headers(init?.headers);
      const body =
        typeof init?.body === 'string'
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined;
      capturedPrebakeCalls.push({ method, url, headers, body });

      if (method === 'POST' && url.endsWith('/v1/model-styling/prebake-batches')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              batchId: 'batch-prebake-2026-01',
              presetId: 'preset-tiectoi-01',
              studioModelId: '11111111-1111-4111-8111-111111111111',
              totalCombos: 12,
              completedCombos: 0,
              cachedSkippedCombos: 4,
              failedCombos: 0,
              status: AdminPrebakeBatchStatus.QUEUED,
              jobIds: ['job-p3-1', 'job-p3-2'],
              createdBy: body?.createdBy,
              createdAt: '2026-12-19T09:10:00.000Z',
              updatedAt: '2026-12-19T09:10:00.000Z',
              ...POISONED_COST_FIELDS,
            },
          }),
          { status: 202, headers: { 'content-type': 'application/json' } },
        );
      }

      if (
        method === 'GET' &&
        url.endsWith('/v1/model-styling/prebake-batches/batch-prebake-2026-01')
      ) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              batchId: 'batch-prebake-2026-01',
              presetId: 'preset-tiectoi-01',
              studioModelId: '11111111-1111-4111-8111-111111111111',
              totalCombos: 12,
              completedCombos: 8,
              cachedSkippedCombos: 4,
              failedCombos: 0,
              status: AdminPrebakeBatchStatus.COMPLETED,
              createdAt: '2026-12-19T09:10:00.000Z',
              updatedAt: '2026-12-19T09:12:00.000Z',
              ...POISONED_COST_FIELDS,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      throw new Error(`Unexpected upstream call: ${method} ${url}`);
    });

    // Direct controller defense-in-depth blocks ORDER_STAFF & WAREHOUSE_MANAGER -> 403 with 0 upstream calls
    for (const deniedRole of [Role.ORDER_STAFF, Role.WAREHOUSE_MANAGER]) {
      const deniedCap = createCaptureRes();
      await adminCtrl.createPrebakeBatch(
        {
          studioModelId: '11111111-1111-4111-8111-111111111111',
          candidateTopIds: ['22222222-2222-4222-8222-222222222222'],
          maxCombos: 10,
        },
        createMockReq() as unknown as Request,
        deniedCap.res,
        makeUser(deniedRole),
      );
      expect(deniedCap.getStatus()).toBe(403);

      const deniedGetCap = createCaptureRes();
      await adminCtrl.getPrebakeBatch(
        'batch-prebake-2026-01',
        createMockReq() as unknown as Request,
        deniedGetCap.res,
        makeUser(deniedRole),
      );
      expect(deniedGetCap.getStatus()).toBe(403);
    }
    expect(fetchSpy).not.toHaveBeenCalled();

    const catalogOperator = makeUser(Role.CATALOG_AI_OPERATOR);

    // Invalid maxCombos (> 60 limit) -> 400 Bad Request
    const invalidCap = createCaptureRes();
    await adminCtrl.createPrebakeBatch(
      {
        studioModelId: '11111111-1111-4111-8111-111111111111',
        maxCombos: 99,
      },
      createMockReq() as unknown as Request,
      invalidCap.res,
      catalogOperator,
    );
    expect(invalidCap.getStatus()).toBe(400);

    // CATALOG_AI_OPERATOR POST prebake-batches -> 202 Accepted + audit_logs + 0 cost fields
    const createCap = createCaptureRes();
    await adminCtrl.createPrebakeBatch(
      {
        presetId: 'preset-tiectoi-01',
        studioModelId: '11111111-1111-4111-8111-111111111111',
        candidateOnePieceIds: ['22222222-2222-4222-8222-222222222222'],
        candidateOuterwearIds: ['33333333-3333-4333-8333-333333333333'],
        maxCombos: 20,
        qualityMode: 'hd',
      },
      createMockReq() as unknown as Request,
      createCap.res,
      catalogOperator,
    );

    expect(createCap.getStatus()).toBe(202);
    expect(findForbiddenCostKeys(createCap.getBody())).toEqual([]);
    expect(capturedPrebakeCalls[0]?.headers.get('x-internal-secret')).toBe(INTERNAL_SECRET);
    expect(capturedPrebakeCalls[0]?.body?.createdBy).toBe(catalogOperator.sub);
    expect(auditRecordSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: catalogOperator.sub,
        action: 'MODEL_STYLING_PREBAKE_BATCH_CREATE',
        resourceType: 'model_styling_prebake_batch',
        resourceId: 'batch-prebake-2026-01',
        extraMetadata: expect.objectContaining({
          actorRole: Role.CATALOG_AI_OPERATOR,
          targetId: 'batch-prebake-2026-01',
          batchId: 'batch-prebake-2026-01',
        }),
      }),
    );

    // CATALOG_AI_OPERATOR GET prebake-batches/:batchId -> 200 OK + 0 cost fields
    const getCap = createCaptureRes();
    await adminCtrl.getPrebakeBatch(
      'batch-prebake-2026-01',
      createMockReq() as unknown as Request,
      getCap.res,
      catalogOperator,
    );
    expect(getCap.getStatus()).toBe(200);
    expect(findForbiddenCostKeys(getCap.getBody())).toEqual([]);
    expect((getCap.getBody() as { data: { status: string } }).data.status).toBe(
      AdminPrebakeBatchStatus.COMPLETED,
    );
  });
});
