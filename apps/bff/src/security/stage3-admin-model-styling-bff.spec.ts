import 'reflect-metadata';
import { HttpException, HttpStatus, type ExecutionContext } from '@nestjs/common';
import { PATH_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AccessoryAnchorZone,
  AdminPrebakeBatchStatus,
  GenderAffinity,
  GpuRenderValidationErrorCode,
  LookbookPresetStatus,
  ModelComboRenderSource,
  ModelComboRenderStatus,
  ModelGender,
  ModelRenderTier,
  OutfitOccasion,
  OutfitSlot,
  Role,
  ROLE_PERMISSIONS,
  VtonQueuePriority,
  type JwtAccessPayload,
} from '@atelier/contracts';
import type { Request, Response } from 'express';
import { AdminModelStylingController } from '../admin/admin-model-styling.controller';
import type { CacheInvalidationService } from '../common/cache-invalidation.service';
import { HttpProxyService } from '../common/http-proxy.service';
import { DEFAULT_CSRF_ORIGINS, type BffConfig } from '../config/env';
import { BrandLineVitrineService } from '../storefront/brand-line-vitrine.service';
import { ModelStylingInventoryService } from '../storefront/model-styling-inventory.service';
import type { AuditLoggerService } from './audit-logger.service';
import type { AuthenticatedRequest } from './auth-types';
import { AdminPortalGuard } from './guards';

const INTERNAL_SECRET = 'internal-secret-stage3';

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
  weighted_avg_cost_vnd: 685_000,
  weightedAvgCostVnd: 685_000,
  unit_cost_snapshot_vnd: 675_000,
  unitCostSnapshotVnd: 675_000,
  marginPct: 58.6,
  margin_pct: 58.6,
  margin: 0.586,
  cogs: 685_000,
  cogsTotalVnd: 1_370_000,
  grossMarginPct: 58.6,
  landedCostVnd: 720_000,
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

function createControllerHarness() {
  const config = createMockConfig();
  const proxy = new HttpProxyService(config);
  const vitrine = new BrandLineVitrineService(config, proxy);
  const inventoryHelper = new ModelStylingInventoryService(config, proxy, vitrine);
  const invalidateSpy = vi.fn(async () => ({
    deletedKeys: 3,
    revalidated: true,
    tags: ['storefront', 'model-styling'],
    paths: ['/'],
  }));
  const cacheInvalidation = {
    invalidateAndRevalidate: invalidateSpy,
  } as unknown as CacheInvalidationService;
  const auditRecordSpy = vi.fn(async () => 'audit-stage3-001');
  const audit = { record: auditRecordSpy } as unknown as AuditLoggerService;

  const controller = new AdminModelStylingController(
    config,
    proxy,
    cacheInvalidation,
    audit,
    inventoryHelper,
  );

  return {
    config,
    proxy,
    inventoryHelper,
    controller,
    invalidateSpy,
    auditRecordSpy,
  };
}

describe('Chặng 3.1b — BFF Admin Model Styling Studio (DoD #1, #2, #3, #4 & #5 Zero-Trust)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('exposes both /api/v1/admin/model-styling and /bff/v1/admin/model-styling route prefixes', () => {
    const controllerPaths = Reflect.getMetadata(
      PATH_METADATA,
      AdminModelStylingController,
    ) as string[];
    expect(controllerPaths).toEqual(
      expect.arrayContaining([
        'api/v1/admin/model-styling',
        'bff/v1/admin/model-styling',
      ]),
    );
  });

  // ============================================================================
  // DoD #1: PATCH products/:id/styling-meta (success + 422 gender mismatch)
  // ============================================================================
  it('DoD #1: PATCH /api/v1/admin/model-styling/products/:id/styling-meta succeeds for CATALOG_AI_OPERATOR with audit_logs, cache invalidation & 0 cost fields, and forwards 422 MODEL_GARMENT_GENDER_MISMATCH verbatim', async () => {
    const { controller, invalidateSpy, auditRecordSpy } = createControllerHarness();
    const operator = makeUser(Role.CATALOG_AI_OPERATOR);
    const dressId = '22222222-2222-4222-8222-222222222222';

    const calls: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = String(init?.method ?? 'GET');
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      calls.push({ method, url, body });

      if (body.genderAffinity === GenderAffinity.MALE) {
        return new Response(
          JSON.stringify({
            success: false,
            error: {
              code: 'MODEL_GARMENT_GENDER_MISMATCH',
              message:
                'Đầm liền thân (ONE_PIECE) không thể gắn giới tính MALE.',
              details: {
                productId: dressId,
                outfitSlot: OutfitSlot.ONE_PIECE,
                genderAffinity: GenderAffinity.MALE,
                ...POISONED_COST_FIELDS,
              },
            },
            ...POISONED_COST_FIELDS,
          }),
          { status: 422, headers: { 'content-type': 'application/json' } },
        );
      }

      return new Response(
        JSON.stringify({
          success: true,
          data: {
            product: {
              id: dressId,
              title: 'Đầm Lụa Tơ Tằm Kem Ngà',
              outfitSlot: OutfitSlot.ONE_PIECE,
              genderAffinity: GenderAffinity.FEMALE,
              fabricCloseupUrl: '/atelier-assets/studio-assets/fabric_closeup/silk-01.webp',
              fabricCompositionVi: '100% Lụa tơ tằm Bảo Lộc 19 momme',
              isTryonEnabled: true,
              ...POISONED_COST_FIELDS,
            },
            ...POISONED_COST_FIELDS,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    // (a) Valid update -> 200 + audit + cache invalidation + 0 cost keys
    const okCap = createCaptureRes();
    await controller.updateProductStylingMeta(
      dressId,
      {
        outfitSlot: OutfitSlot.ONE_PIECE,
        genderAffinity: GenderAffinity.FEMALE,
        isTryonEnabled: true,
        fabricCloseupUrl: '/atelier-assets/studio-assets/fabric_closeup/silk-01.webp',
        fabricCompositionVi: '100% Lụa tơ tằm Bảo Lộc 19 momme',
      },
      createMockReq() as unknown as Request,
      okCap.res,
      operator,
    );

    expect(okCap.getStatus()).toBe(200);
    expect(findForbiddenCostKeys(okCap.getBody())).toEqual([]);
    expect(calls[0]?.method).toBe('PATCH');
    expect(calls[0]?.url).toContain(
      `/internal/admin/model-styling/products/${dressId}/styling-meta`,
    );
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(auditRecordSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: operator.sub,
        action: 'MODEL_STYLING_PRODUCT_META_UPDATE',
        resourceType: 'product_styling_meta',
        resourceId: dressId,
      }),
    );

    // (b) 422 MODEL_GARMENT_GENDER_MISMATCH forwarded verbatim, NO extra audit log, 0 cost keys
    auditRecordSpy.mockClear();
    const err422Cap = createCaptureRes();
    await controller.updateProductStylingMeta(
      dressId,
      {
        outfitSlot: OutfitSlot.ONE_PIECE,
        genderAffinity: GenderAffinity.MALE,
      },
      createMockReq() as unknown as Request,
      err422Cap.res,
      operator,
    );

    expect(err422Cap.getStatus()).toBe(422);
    expect(findForbiddenCostKeys(err422Cap.getBody())).toEqual([]);
    expect(
      (err422Cap.getBody() as { error: { code: string } }).error.code,
    ).toBe('MODEL_GARMENT_GENDER_MISMATCH');
    expect(auditRecordSpy).not.toHaveBeenCalled();

    // (c) Empty body -> 400 Bad Request
    const badCap = createCaptureRes();
    await controller.updateProductStylingMeta(
      dressId,
      {},
      createMockReq() as unknown as Request,
      badCap.res,
      operator,
    );
    expect(badCap.getStatus()).toBe(400);
  });

  // ============================================================================
  // DoD #2: PATCH studio-models/:id & POST studio-models/:id/preview-accessory
  // ============================================================================
  it('DoD #2: PATCH studio-models/:id and POST studio-models/:id/preview-accessory (with optional fail-soft media compositePreview) work cleanly with audit_logs & 0 cost fields', async () => {
    const { controller, invalidateSpy, auditRecordSpy } = createControllerHarness();
    const operator = makeUser(Role.CATALOG_AI_OPERATOR);
    const modelId = '11111111-1111-4111-8111-111111111111';
    const clutchId = '44444444-4444-4444-8444-444444444444';

    let compositeFail = false;
    const calledUrls: string[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = String(init?.method ?? 'GET');
      calledUrls.push(`${method} ${url}`);

      if (url.endsWith(`/internal/admin/model-styling/studio-models/${modelId}`)) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              studioModel: {
                id: modelId,
                code: 'LEGACY_STUDIO_01',
                displayNameVi: 'Người Mẫu Nữ · 166 cm',
                gender: ModelGender.FEMALE,
                foregroundHandMaskUrl: '/atelier-assets/studio-assets/foreground_hand_mask/hand-01.png',
                accessoryAnchors: {
                  pxPerCm: 9.5,
                  handGrip: { xPct: 31.5, yPct: 54.0, rotationDeg: -4 },
                },
                ...POISONED_COST_FIELDS,
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (
        url.endsWith(
          `/internal/admin/model-styling/studio-models/${modelId}/preview-accessory`,
        )
      ) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              studioModel: {
                id: modelId,
                baseFrontImageUrl: '/studio-looks/model-male-base.webp',
                foregroundHandMaskUrl: '/studio-alpha/foreground_hand_mask/hand.png',
                ...POISONED_COST_FIELDS,
              },
              accessoryOverlay: {
                productId: clutchId,
                accessoryCutoutUrl: '/studio-alpha/accessory_cutout/clutch.png',
                anchorZone: AccessoryAnchorZone.HAND_GRIP,
                anchorXPct: 31.5,
                anchorYPct: 54.0,
                renderedWidthPct: 18.75,
                renderedHeightPct: 11.63,
                rotationDeg: -4,
                dropShadowCss: 'drop-shadow(0 10px 14px rgba(28,20,16,0.22))',
                foregroundHandMaskUrl: '/studio-alpha/foreground_hand_mask/hand.png',
                handOcclusionEnabled: true,
                physicalWidthCm: 24,
              },
              ...POISONED_COST_FIELDS,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.endsWith('/internal/media/composite-model-accessory')) {
        if (compositeFail) {
          return new Response(
            JSON.stringify({ success: false, error: { code: 'SERVICE_UNAVAILABLE' } }),
            { status: 503, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              contentType: 'image/webp',
              width: 1024,
              height: 1536,
              byteSize: 48_120,
              handOcclusionApplied: true,
              imageBase64: 'UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=',
              ...POISONED_COST_FIELDS,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      throw new Error(`Unexpected upstream call: ${method} ${url}`);
    });

    // 1. PATCH studio-models/:id
    const patchCap = createCaptureRes();
    await controller.updateStudioModel(
      modelId,
      {
        foregroundHandMaskUrl: '/atelier-assets/studio-assets/foreground_hand_mask/hand-01.png',
        accessoryAnchors: {
          pxPerCm: 9.5,
          handGrip: { xPct: 31.5, yPct: 54.0, rotationDeg: -4 },
        },
      },
      createMockReq() as unknown as Request,
      patchCap.res,
      operator,
    );
    expect(patchCap.getStatus()).toBe(200);
    expect(findForbiddenCostKeys(patchCap.getBody())).toEqual([]);
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(auditRecordSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'MODEL_STYLING_MODEL_UPSERT',
        resourceType: 'studio_model',
        resourceId: modelId,
      }),
    );

    // 2. POST studio-models/:id/preview-accessory with renderCompositeImage: true
    const previewCap = createCaptureRes();
    await controller.previewStudioModelAccessory(
      modelId,
      {
        accessoryProductId: clutchId,
        renderCompositeImage: true,
        format: 'webp',
      },
      createMockReq() as unknown as Request,
      previewCap.res,
      operator,
    );
    expect(previewCap.getStatus()).toBe(200);
    expect(findForbiddenCostKeys(previewCap.getBody())).toEqual([]);
    const previewData = (previewCap.getBody() as {
      data: {
        accessoryOverlay: { renderedWidthPct: number; handOcclusionEnabled: boolean };
        compositePreview: { handOcclusionApplied: boolean; contentType: string };
      };
    }).data;
    expect(previewData.accessoryOverlay).toMatchObject({
      renderedWidthPct: 18.75,
      handOcclusionEnabled: true,
    });
    expect(previewData.compositePreview).toMatchObject({
      handOcclusionApplied: true,
      contentType: 'image/webp',
    });

    // 3. Fail-soft when media-pipeline composite fails -> still 200 with overlay + compositePreview: null
    compositeFail = true;
    const failSoftCap = createCaptureRes();
    await controller.previewStudioModelAccessory(
      modelId,
      {
        accessoryProductId: clutchId,
        renderCompositeImage: true,
      },
      createMockReq() as unknown as Request,
      failSoftCap.res,
      operator,
    );
    expect(failSoftCap.getStatus()).toBe(200);
    expect(findForbiddenCostKeys(failSoftCap.getBody())).toEqual([]);
    expect(
      (failSoftCap.getBody() as { data: { compositePreview: unknown } }).data
        .compositePreview,
    ).toBeNull();
    expect(calledUrls.some((u) => u.includes('/internal/media/composite-model-accessory'))).toBe(true);
  });

  // ============================================================================
  // DoD #3: GET presets, POST presets/:id/publish (+ inventory warnings & 422 license), unpublish & delete
  // ============================================================================
  it('DoD #3: GET presets & POST presets/:id/publish enrich live inventory:4004 availableQty + lowOrZeroStockWarnings, record audit_logs, and forward 422 LICENSE_EXPIRED_IN_PRESET verbatim', async () => {
    const { controller, invalidateSpy, auditRecordSpy } = createControllerHarness();
    const operator = makeUser(Role.CATALOG_AI_OPERATOR);
    const presetOkId = 'preset-tiectoi-01';
    const presetExpiredId = 'preset-expired-license-02';
    const dressId = '22222222-2222-4222-8222-222222222222';
    const clutchId = '44444444-4444-4444-8444-444444444444';

    const makePresetFixture = (id: string, status: LookbookPresetStatus) => ({
      id,
      slug: 'dam-lua-tiec-toi',
      titleVi: 'Đầm Lụa & Ví Da Nappa',
      occasion: OutfitOccasion.TIEC_TOI,
      studioModelId: '11111111-1111-4111-8111-111111111111',
      heroImageUrl: '/atelier-assets/presets/tiectoi.webp',
      status,
      slots: {
        onePieceProductId: dressId,
        accessoryProductId: clutchId,
        defaultSkuIds: {
          ONE_PIECE: 'sku-dress-m',
          ACCESSORY: 'sku-clutch-os',
        },
      },
      resolvedProducts: [
        {
          productId: dressId,
          title: 'Đầm Lụa Tiệc Tối',
          outfitSlot: OutfitSlot.ONE_PIECE,
          defaultSkuId: 'sku-dress-m',
          inStock: false,
          totalAvailableQty: 0,
          ...POISONED_COST_FIELDS,
          skus: [
            {
              skuId: 'sku-dress-m',
              sizeCode: 'M',
              availableQty: 0,
              inStock: false,
              ...POISONED_COST_FIELDS,
            },
          ],
        },
        {
          productId: clutchId,
          title: 'Ví Cầm Tay Da Nappa',
          outfitSlot: OutfitSlot.ACCESSORY,
          defaultSkuId: 'sku-clutch-os',
          inStock: true,
          totalAvailableQty: 5,
          ...POISONED_COST_FIELDS,
          skus: [
            {
              skuId: 'sku-clutch-os',
              sizeCode: 'OS',
              availableQty: 5,
              inStock: true,
              ...POISONED_COST_FIELDS,
            },
          ],
        },
      ],
      ...POISONED_COST_FIELDS,
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = String(init?.method ?? 'GET');

      if (method === 'GET' && url.includes('/internal/admin/model-styling/presets')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              presets: [makePresetFixture(presetOkId, LookbookPresetStatus.DRAFT)],
              items: [makePresetFixture(presetOkId, LookbookPresetStatus.DRAFT)],
              total: 1,
              ...POISONED_COST_FIELDS,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (
        method === 'POST' &&
        url.endsWith(`/internal/admin/model-styling/presets/${presetOkId}/publish`)
      ) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              preset: makePresetFixture(presetOkId, LookbookPresetStatus.PUBLISHED),
              ...POISONED_COST_FIELDS,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (
        method === 'POST' &&
        url.endsWith(`/internal/admin/model-styling/presets/${presetExpiredId}/publish`)
      ) {
        return new Response(
          JSON.stringify({
            success: false,
            error: {
              code: 'LICENSE_EXPIRED_IN_PRESET',
              message:
                'Bộ phối mẫu chứa sản phẩm có bản quyền đã hết hạn, không thể xuất bản.',
              details: {
                expiredProductIds: [dressId],
                ...POISONED_COST_FIELDS,
              },
            },
            ...POISONED_COST_FIELDS,
          }),
          { status: 422, headers: { 'content-type': 'application/json' } },
        );
      }

      if (
        method === 'POST' &&
        url.endsWith(`/internal/admin/model-styling/presets/${presetOkId}/unpublish`)
      ) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              preset: {
                id: presetOkId,
                status: LookbookPresetStatus.DRAFT,
                ...POISONED_COST_FIELDS,
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (
        method === 'DELETE' &&
        url.endsWith(`/internal/admin/model-styling/presets/${presetOkId}`)
      ) {
        return new Response(
          JSON.stringify({
            success: true,
            data: { deleted: true, id: presetOkId, ...POISONED_COST_FIELDS },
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
                { skuId: 'sku-clutch-os', availableQty: 0 },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      throw new Error(`Unexpected upstream call: ${method} ${url}`);
    });

    // 1. GET presets enriches live stock + lowOrZeroStockWarnings
    const listCap = createCaptureRes();
    await controller.listPresets(
      { status: 'DRAFT' },
      createMockReq() as unknown as Request,
      listCap.res,
      operator,
    );
    expect(listCap.getStatus()).toBe(200);
    expect(findForbiddenCostKeys(listCap.getBody())).toEqual([]);
    const listPreset = (listCap.getBody() as {
      data: {
        presets: Array<{
          resolvedProducts: Array<{ productId: string; availableQty: number; inStock: boolean }>;
          lowOrZeroStockWarnings: Array<{
            slot: string;
            productId: string;
            title: string;
            availableQty: number;
          }>;
        }>;
      };
    }).data.presets[0];
    expect(listPreset?.resolvedProducts[0]).toMatchObject({
      productId: dressId,
      availableQty: 9,
      inStock: true,
    });
    expect(listPreset?.resolvedProducts[1]).toMatchObject({
      productId: clutchId,
      availableQty: 0,
      inStock: false,
    });
    expect(listPreset?.lowOrZeroStockWarnings).toEqual([
      {
        slot: OutfitSlot.ACCESSORY,
        productId: clutchId,
        title: 'Ví Cầm Tay Da Nappa',
        availableQty: 0,
      },
    ]);

    // 2(a). POST presets/:id/publish -> 200 with lowOrZeroStockWarnings + audit MODEL_STYLING_PRESET_PUBLISH
    const pubCap = createCaptureRes();
    await controller.publishPreset(
      presetOkId,
      {},
      createMockReq() as unknown as Request,
      pubCap.res,
      operator,
    );
    expect(pubCap.getStatus()).toBe(200);
    expect(findForbiddenCostKeys(pubCap.getBody())).toEqual([]);
    const pubData = (pubCap.getBody() as {
      data: {
        lowOrZeroStockWarnings: Array<{
          slot: string;
          productId: string;
          title: string;
          availableQty: number;
        }>;
        preset: {
          status: string;
          lowOrZeroStockWarnings: Array<{ slot: string; productId: string; availableQty: number }>;
        };
      };
    }).data;
    expect(pubData.preset.status).toBe(LookbookPresetStatus.PUBLISHED);
    expect(pubData.lowOrZeroStockWarnings).toEqual([
      {
        slot: OutfitSlot.ACCESSORY,
        productId: clutchId,
        title: 'Ví Cầm Tay Da Nappa',
        availableQty: 0,
      },
    ]);
    expect(pubData.preset.lowOrZeroStockWarnings).toEqual(pubData.lowOrZeroStockWarnings);
    expect(invalidateSpy).toHaveBeenCalled();
    expect(auditRecordSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: operator.sub,
        action: 'MODEL_STYLING_PRESET_PUBLISH',
        resourceType: 'lookbook_preset',
        resourceId: presetOkId,
        extraMetadata: expect.objectContaining({
          lowOrZeroStockWarningCount: 1,
        }),
      }),
    );

    // 2(b). POST presets/:id/publish with expired copyright license -> 422 LICENSE_EXPIRED_IN_PRESET
    auditRecordSpy.mockClear();
    const expiredCap = createCaptureRes();
    await controller.publishPreset(
      presetExpiredId,
      {},
      createMockReq() as unknown as Request,
      expiredCap.res,
      operator,
    );
    expect(expiredCap.getStatus()).toBe(422);
    expect(findForbiddenCostKeys(expiredCap.getBody())).toEqual([]);
    expect(
      (expiredCap.getBody() as { error: { code: string } }).error.code,
    ).toBe('LICENSE_EXPIRED_IN_PRESET');
    expect(auditRecordSpy).not.toHaveBeenCalled();

    // 3. POST presets/:id/unpublish -> 200 + audit MODEL_STYLING_PRESET_UNPUBLISH
    const unpubCap = createCaptureRes();
    await controller.unpublishPreset(
      presetOkId,
      {},
      createMockReq() as unknown as Request,
      unpubCap.res,
      operator,
    );
    expect(unpubCap.getStatus()).toBe(200);
    expect(findForbiddenCostKeys(unpubCap.getBody())).toEqual([]);
    expect(auditRecordSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'MODEL_STYLING_PRESET_UNPUBLISH',
        resourceId: presetOkId,
      }),
    );

    // 4. DELETE presets/:id -> 200 + audit MODEL_STYLING_PRESET_DELETE
    const delCap = createCaptureRes();
    await controller.deletePreset(
      presetOkId,
      createMockReq() as unknown as Request,
      delCap.res,
      operator,
    );
    expect(delCap.getStatus()).toBe(200);
    expect(findForbiddenCostKeys(delCap.getBody())).toEqual([]);
    expect(auditRecordSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'MODEL_STYLING_PRESET_DELETE',
        resourceId: presetOkId,
      }),
    );
  });

  // ============================================================================
  // DoD #4 & #5: Combos update/promote, render-preview (P3), prebake-batches suggestedSwaps, assets/upload
  // ============================================================================
  it('DoD #4 & #5: supports PATCH combos/:id, POST combos/:id/promote-to-preset, POST render-preview (P3_ADMIN_PREBAKE_BATCH), POST assets/upload (atelier-assets), and POST prebake-batches syncing preset suggestedSwaps', async () => {
    const { controller, invalidateSpy, auditRecordSpy } = createControllerHarness();
    const operator = makeUser(Role.CATALOG_AI_OPERATOR);
    const modelId = '11111111-1111-4111-8111-111111111111';
    const topId = '22222222-2222-4222-8222-222222222222';
    const bottomId = '33333333-3333-4333-8333-333333333333';
    const outerwearId = '44444444-4444-4444-8444-444444444444';
    const comboId = 'combo-user-cache-01';
    const presetId = 'preset-promoted-01';

    let failSuggestedSwapsPatch = false;
    const capturedCalls: Array<{
      method: string;
      url: string;
      headers: Headers;
      body?: Record<string, unknown>;
    }> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = String(init?.method ?? 'GET');
      const headers = new Headers(init?.headers);
      const body =
        typeof init?.body === 'string'
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined;
      capturedCalls.push({ method, url, headers, body });

      if (
        method === 'PATCH' &&
        url.endsWith(`/internal/admin/model-styling/combos/${comboId}`)
      ) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              combo: {
                id: comboId,
                isVerified: false,
                renderSource: ModelComboRenderSource.USER_ONDEMAND_CACHE,
                ...POISONED_COST_FIELDS,
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (
        method === 'POST' &&
        url.endsWith(`/internal/admin/model-styling/combos/${comboId}/promote-to-preset`)
      ) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              preset: {
                id: presetId,
                titleVi: 'Set Công Sở Kem Ngà',
                occasion: OutfitOccasion.CONG_SO,
                status: LookbookPresetStatus.DRAFT,
                ...POISONED_COST_FIELDS,
              },
            },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }

      if (method === 'POST' && url.endsWith('/v1/model-styling/render-combo')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              jobId: 'job-admin-p3-01',
              comboHash: 'a'.repeat(64),
              studioModelId: modelId,
              priorityClass: VtonQueuePriority.P3_ADMIN_PREBAKE_BATCH,
              status: ModelComboRenderStatus.QUEUED,
              renderTier: ModelRenderTier.TIER2_ONDEMAND_AI,
              queuePosition: 1,
              resultImageUrl: null,
              createdAt: '2026-12-19T10:00:00.000Z',
              ...POISONED_COST_FIELDS,
            },
          }),
          { status: 202, headers: { 'content-type': 'application/json' } },
        );
      }

      if (method === 'POST' && url.endsWith('/internal/media/studio-uploads')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              assetId: 'asset-studio-01',
              bucket: 'atelier-assets',
              objectKey: 'studio-assets/fabric_closeup/silk-01.webp',
              url: '/atelier-assets/studio-assets/fabric_closeup/silk-01.webp',
              width: 1200,
              height: 1600,
              hasAlpha: false,
              byteSize: 82_400,
              contentType: 'image/webp',
              ...POISONED_COST_FIELDS,
            },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }

      if (method === 'POST' && url.endsWith('/v1/model-styling/prebake-batches')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              batchId: 'batch-p3-001',
              presetId,
              studioModelId: modelId,
              totalCombos: 2,
              completedCombos: 0,
              cachedSkippedCombos: 0,
              failedCombos: 0,
              status: AdminPrebakeBatchStatus.QUEUED,
              createdAt: '2026-12-19T10:05:00.000Z',
              updatedAt: '2026-12-19T10:05:00.000Z',
              ...POISONED_COST_FIELDS,
            },
          }),
          { status: 202, headers: { 'content-type': 'application/json' } },
        );
      }

      if (
        method === 'PATCH' &&
        url.endsWith(`/internal/admin/model-styling/presets/${presetId}`)
      ) {
        if (failSuggestedSwapsPatch) {
          throw new Error('Catalog temporarily unavailable');
        }
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              preset: {
                id: presetId,
                suggestedSwaps: body?.suggestedSwaps ?? [],
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      throw new Error(`Unexpected upstream call: ${method} ${url}`);
    });

    // 1. PATCH combos/:id
    const updateComboCap = createCaptureRes();
    await controller.updateCombo(
      comboId,
      { isVerified: false },
      createMockReq() as unknown as Request,
      updateComboCap.res,
      operator,
    );
    expect(updateComboCap.getStatus()).toBe(200);
    expect(findForbiddenCostKeys(updateComboCap.getBody())).toEqual([]);
    expect(auditRecordSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'MODEL_STYLING_COMBO_UPDATE',
        resourceType: 'model_outfit_combo',
        resourceId: comboId,
      }),
    );

    // 2. POST combos/:id/promote-to-preset
    const promoteCap = createCaptureRes();
    await controller.promoteComboToPreset(
      comboId,
      {
        titleVi: 'Set Công Sở Kem Ngà',
        occasionTag: OutfitOccasion.CONG_SO,
        publishImmediately: false,
      },
      createMockReq() as unknown as Request,
      promoteCap.res,
      operator,
    );
    expect(promoteCap.getStatus()).toBe(201);
    expect(findForbiddenCostKeys(promoteCap.getBody())).toEqual([]);
    const promoteCall = capturedCalls.find((c) => c.url.includes('/promote-to-preset'));
    expect(promoteCall?.body).toMatchObject({
      titleVi: 'Set Công Sở Kem Ngà',
      occasionTag: OutfitOccasion.CONG_SO,
      occasion: OutfitOccasion.CONG_SO,
      createdBy: operator.sub,
    });
    expect(auditRecordSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'MODEL_STYLING_COMBO_PROMOTE_PRESET',
        resourceType: 'lookbook_preset',
        resourceId: presetId,
        extraMetadata: expect.objectContaining({ sourceComboId: comboId }),
      }),
    );

    // 3. POST render-preview (enforces P3_ADMIN_PREBAKE_BATCH & blocks accessory-only with 422)
    const accessoryOnlyCap = createCaptureRes();
    await controller.renderPreview(
      {
        studioModelId: modelId,
        accessoryProductId: '55555555-5555-4555-8555-555555555555',
      },
      createMockReq() as unknown as Request,
      accessoryOnlyCap.res,
      operator,
    );
    expect(accessoryOnlyCap.getStatus()).toBe(422);
    expect(
      (accessoryOnlyCap.getBody() as { error: { code: string } }).error.code,
    ).toBe(GpuRenderValidationErrorCode.ACCESSORY_NOT_ALLOWED_ON_GPU);

    const renderCap = createCaptureRes();
    await controller.renderPreview(
      {
        studioModelId: modelId,
        topProductId: topId,
        bottomProductId: bottomId,
        qualityMode: 'hd',
      },
      createMockReq() as unknown as Request,
      renderCap.res,
      operator,
    );
    expect(renderCap.getStatus()).toBe(202);
    expect(findForbiddenCostKeys(renderCap.getBody())).toEqual([]);
    const renderCall = capturedCalls.find((c) => c.url.endsWith('/v1/model-styling/render-combo'));
    expect(renderCall?.body).toMatchObject({
      studioModelId: modelId,
      topProductId: topId,
      bottomProductId: bottomId,
      priorityClass: VtonQueuePriority.P3_ADMIN_PREBAKE_BATCH,
      requestedByUserId: operator.sub,
    });
    expect(renderCall?.headers.get('x-vton-priority-class')).toBe(
      VtonQueuePriority.P3_ADMIN_PREBAKE_BATCH,
    );
    expect(auditRecordSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'MODEL_STYLING_ADMIN_RENDER_TRIGGER',
        resourceId: 'job-admin-p3-01',
        extraMetadata: expect.objectContaining({
          priorityClass: VtonQueuePriority.P3_ADMIN_PREBAKE_BATCH,
        }),
      }),
    );

    // 4. POST assets/upload -> media-pipeline /internal/media/studio-uploads (atelier-assets)
    const uploadCap = createCaptureRes();
    await controller.uploadStudioAsset(
      {
        assetPurpose: 'fabric_closeup',
        fileName: 'silk-01.png',
        imageBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      },
      createMockReq() as unknown as Request,
      uploadCap.res,
      operator,
    );
    expect(uploadCap.getStatus()).toBe(201);
    expect(findForbiddenCostKeys(uploadCap.getBody())).toEqual([]);
    expect((uploadCap.getBody() as { data: Record<string, unknown> }).data).toMatchObject({
      assetId: 'asset-studio-01',
      bucket: 'atelier-assets',
      objectKey: 'studio-assets/fabric_closeup/silk-01.webp',
      url: '/atelier-assets/studio-assets/fabric_closeup/silk-01.webp',
      width: 1200,
      height: 1600,
      hasAlpha: false,
    });
    expect(auditRecordSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'MODEL_STYLING_ASSET_UPLOAD',
        resourceType: 'studio_media_asset',
        resourceId: 'asset-studio-01',
        extraMetadata: expect.objectContaining({
          assetPurpose: 'fabric_closeup',
          bucket: 'atelier-assets',
        }),
      }),
    );

    // 5. POST prebake-batches -> 202 + best-effort PATCH presets/:presetId updating suggestedSwaps
    invalidateSpy.mockClear();
    const prebakeCap = createCaptureRes();
    await controller.createPrebakeBatch(
      {
        presetId,
        studioModelId: modelId,
        candidateTopIds: [topId],
        candidateOuterwearIds: [outerwearId],
        maxCombos: 12,
        qualityMode: 'hd',
      },
      createMockReq() as unknown as Request,
      prebakeCap.res,
      operator,
    );
    expect(prebakeCap.getStatus()).toBe(202);
    expect(findForbiddenCostKeys(prebakeCap.getBody())).toEqual([]);
    const swapsPatchCall = capturedCalls.find(
      (c) =>
        c.method === 'PATCH' &&
        c.url.endsWith(`/internal/admin/model-styling/presets/${presetId}`),
    );
    expect(swapsPatchCall).toBeDefined();
    expect(swapsPatchCall?.body?.suggestedSwaps).toEqual([
      {
        slot: OutfitSlot.TOP,
        productId: topId,
        reasonVi: 'Đã Pre-bake sẵn trên mẫu Studio',
      },
      {
        slot: OutfitSlot.OUTERWEAR,
        productId: outerwearId,
        reasonVi: 'Đã Pre-bake sẵn trên mẫu Studio',
      },
    ]);
    expect(invalidateSpy).toHaveBeenCalled();

    // 5(b). Best-effort guarantee: if catalog PATCH fails, POST prebake-batches STILL returns 202
    failSuggestedSwapsPatch = true;
    const prebakeResilientCap = createCaptureRes();
    await controller.createPrebakeBatch(
      {
        presetId,
        studioModelId: modelId,
        candidateBottomIds: [bottomId],
        maxCombos: 6,
      },
      createMockReq() as unknown as Request,
      prebakeResilientCap.res,
      operator,
    );
    expect(prebakeResilientCap.getStatus()).toBe(202);
  });

  // ============================================================================
  // DoD #5: Zero-Trust RBAC (403 Forbidden for ORDER_STAFF / WAREHOUSE_MANAGER / CUSTOMER)
  // ============================================================================
  it('DoD #5: hard-blocks ORDER_STAFF, WAREHOUSE_MANAGER & CUSTOMER with 403 Forbidden across all Stage 3.1b endpoints (guard + controller defense-in-depth)', async () => {
    const { config, controller, auditRecordSpy } = createControllerHarness();
    const reflector = new Reflector();
    const adminGuard = new AdminPortalGuard(reflector, config);

    const stage3Methods = [
      'updateProductStylingMeta',
      'listStudioModels',
      'createStudioModel',
      'updateStudioModel',
      'previewStudioModelAccessory',
      'deletePreset',
      'publishPreset',
      'unpublishPreset',
      'updateCombo',
      'promoteComboToPreset',
      'renderPreview',
      'uploadStudioAsset',
    ] as const;

    // 1. AdminPortalGuard rejects ORDER_STAFF, WAREHOUSE_MANAGER & CUSTOMER with 403
    for (const deniedRole of [Role.ORDER_STAFF, Role.WAREHOUSE_MANAGER, Role.CUSTOMER]) {
      const deniedUser = makeUser(deniedRole);
      for (const method of stage3Methods) {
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

    // 2. AdminPortalGuard allows SUPER_ADMIN & CATALOG_AI_OPERATOR
    for (const allowedRole of [Role.SUPER_ADMIN, Role.CATALOG_AI_OPERATOR]) {
      const allowedUser = makeUser(allowedRole);
      for (const method of stage3Methods) {
        expect(
          adminGuard.canActivate(
            createAdminGuardContext(
              allowedUser,
              AdminModelStylingController.prototype[method] as (
                ...args: unknown[]
              ) => unknown,
              AdminModelStylingController as unknown as new (...args: never[]) => unknown,
            ),
          ),
        ).toBe(true);
      }
    }

    // 3. Controller defense-in-depth rejects ORDER_STAFF & WAREHOUSE_MANAGER with 403 and 0 upstream calls
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    for (const deniedRole of [Role.ORDER_STAFF, Role.WAREHOUSE_MANAGER]) {
      const deniedUser = makeUser(deniedRole);
      const req = createMockReq() as unknown as Request;

      const caps = [
        createCaptureRes(),
        createCaptureRes(),
        createCaptureRes(),
        createCaptureRes(),
        createCaptureRes(),
        createCaptureRes(),
        createCaptureRes(),
        createCaptureRes(),
        createCaptureRes(),
      ];

      await controller.updateProductStylingMeta('prod-1', { outfitSlot: OutfitSlot.TOP }, req, caps[0]!.res, deniedUser);
      await controller.updateStudioModel('model-1', { displayNameVi: 'Blocked' }, req, caps[1]!.res, deniedUser);
      await controller.previewStudioModelAccessory('model-1', {}, req, caps[2]!.res, deniedUser);
      await controller.deletePreset('preset-1', req, caps[3]!.res, deniedUser);
      await controller.publishPreset('preset-1', {}, req, caps[4]!.res, deniedUser);
      await controller.unpublishPreset('preset-1', {}, req, caps[5]!.res, deniedUser);
      await controller.updateCombo('combo-1', { isVerified: false }, req, caps[6]!.res, deniedUser);
      await controller.promoteComboToPreset('combo-1', { titleVi: 'Blocked', occasionTag: OutfitOccasion.CONG_SO }, req, caps[7]!.res, deniedUser);
      await controller.renderPreview({ studioModelId: 'model-1', topProductId: 'prod-1' }, req, caps[8]!.res, deniedUser);

      const uploadCap = createCaptureRes();
      await controller.uploadStudioAsset(
        { assetPurpose: 'fabric_closeup', imageBase64: 'AAAA' },
        req,
        uploadCap.res,
        deniedUser,
      );

      for (const cap of [...caps, uploadCap]) {
        expect(cap.getStatus()).toBe(403);
      }
    }

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(auditRecordSpy).not.toHaveBeenCalled();
  });
});
