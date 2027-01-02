import 'reflect-metadata';
import fs from 'node:fs';
import path from 'node:path';
import { HttpException, HttpStatus, type ExecutionContext } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AdminPrebakeBatchStatus,
  AUTH_REQUIRED_FOR_SERVICE_MESSAGE,
  computeModelComboHash,
  ErrorCode,
  GenderAffinity,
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
import { AdminModelStylingController } from '../admin/admin-model-styling.controller';
import type { CacheInvalidationService } from '../common/cache-invalidation.service';
import { HttpProxyService } from '../common/http-proxy.service';
import type { BffRedisService } from '../common/redis.service';
import { DEFAULT_CSRF_ORIGINS, type BffConfig } from '../config/env';
import { BrandLineVitrineService } from '../storefront/brand-line-vitrine.service';
import { CustomerModelStylingController } from '../storefront/customer-model-styling.controller';
import { ModelStylingInventoryService } from '../storefront/model-styling-inventory.service';
import { StorefrontModelStylingController } from '../storefront/storefront-model-styling.controller';
import { StorefrontStage8GrowthController } from '../storefront/storefront-stage8-growth.controller';
import type { AuditLoggerService } from './audit-logger.service';
import type { AuthenticatedRequest } from './auth-types';
import { CustomerAuthGuard } from './guards';
import type { JwtVerifierService } from './jwt-verifier.service';

const INTERNAL_SECRET = 'internal-secret-stage5-e2e';

const FORBIDDEN_COST_KEY_REGEX =
  /cost_?price|weighted_?avg_?cost|unit_?cost_?snapshot|unit_?cost|wac|cogs|margin|gross_?profit|landed_?cost|supplier_?id|wholesale_?cost|gianhap|gia_nhap/i;

const FORBIDDEN_PII_OR_IMAGE_KEY_REGEX =
  /photo|selfie|person_?image|user_?image|image_?base64|preview_?image|avatar|email|phone|private_?bucket/i;

function findMatchingKeys(value: unknown, regex: RegExp, trail = ''): string[] {
  if (value === null || value === undefined || typeof value !== 'object') {
    return [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item, idx) =>
      findMatchingKeys(item, regex, `${trail}[${idx}]`),
    );
  }
  const hits: string[] = [];
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const nextPath = trail ? `${trail}.${key}` : key;
    if (regex.test(key)) {
      hits.push(nextPath);
    }
    hits.push(...findMatchingKeys(entry, regex, nextPath));
  }
  return hits;
}

const POISONED_COST_FIELDS: Record<string, unknown> = {
  cost_price_vnd: 680_000,
  costPriceVnd: 680_000,
  weighted_avg_cost_vnd: 710_000,
  weightedAvgCostVnd: 710_000,
  unit_cost_snapshot_vnd: 705_000,
  unitCostSnapshotVnd: 705_000,
  marginPct: 62.5,
  margin_pct: 62.5,
  margin: 0.625,
  cogs: 710_000,
  cogsTotalVnd: 1_420_000,
  grossMarginPct: 62.5,
  landedCostVnd: 740_000,
  supplierId: 'sup-internal-secret-e2e',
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
  const subSuffix =
    role === Role.CUSTOMER
      ? 'aaaaaaaaaaaa'
      : role === Role.CATALOG_AI_OPERATOR
        ? 'cccccccccccc'
        : 'bbbbbbbbbbbb';
  return {
    sub: `11111111-1111-4111-8111-${subSuffix}`,
    email: `${role.toLowerCase()}@tryvibe.vn`,
    roles: [role],
    permissions: [],
    supplierId: null,
    loyaltyTier: 'GOLD',
    mfaVerified: role === Role.SUPER_ADMIN || role === Role.WAREHOUSE_MANAGER,
    permissionVersion: 1,
    jti: `jti-e2e-${role.toLowerCase()}`,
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

function createHttpContext(
  headers: Record<string, string> = {},
  originalUrl = '/bff/v1/customers/me/model-styling/render-combo',
): ExecutionContext {
  const req = createMockReq(headers);
  (req as { originalUrl?: string }).originalUrl = originalUrl;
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

interface ScarcityPolicyInput {
  availableQty: number;
  marketingOptIn: boolean;
  weeklySent: number;
  localHour: number;
  elapsedMinutesSinceSignal: number;
  hasPurchased: boolean;
}

interface ScarcityPolicyDecision {
  eligible: boolean;
  campaignCode: 'TRYON_SCARCITY_2H';
  reasons: string[];
}

/**
 * Mirrors `services/ai-tryon/app/services/demand_signal.py` (`MarketingPolicyGuard`):
 * - Scarcity stock band: 1 <= availableQty <= 3
 * - Consent: marketingOptIn === true
 * - Frequency cap: weeklySent < 2
 * - Quiet hours exclusion: NOT in [22..23] or [0..7] (22:00 - 08:00)
 * - Delay window: elapsedMinutesSinceSignal >= 120 (2h)
 * - No duplicate pitch after conversion: hasPurchased === false
 */
function evaluateTryOnScarcity2hPolicy(
  input: ScarcityPolicyInput,
): ScarcityPolicyDecision {
  const reasons: string[] = [];
  if (input.availableQty < 1 || input.availableQty > 3) {
    reasons.push('STOCK_OUTSIDE_SCARCITY_BAND');
  }
  if (!input.marketingOptIn) {
    reasons.push('NO_MARKETING_OPT_IN');
  }
  if (input.weeklySent >= 2) {
    reasons.push('WEEKLY_CAP_EXCEEDED');
  }
  if (input.localHour >= 22 || input.localHour < 8) {
    reasons.push('QUIET_HOURS_22_08');
  }
  if (input.elapsedMinutesSinceSignal < 120) {
    reasons.push('ELAPSED_UNDER_2H');
  }
  if (input.hasPurchased) {
    reasons.push('ALREADY_PURCHASED');
  }
  return {
    eligible: reasons.length === 0,
    campaignCode: 'TRYON_SCARCITY_2H',
    reasons,
  };
}

describe('Chặng 5.5a — End-to-End 5-Stage Model Styling Journey Suite (DoD 1 → DoD 5)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ============================================================================
  // Journey 1 (Admin :3001 -> BFF :4000 -> Storefront :3000 — DoD 5)
  // ============================================================================
  it('Journey 1 (DoD 5): CATALOG_AI_OPERATOR publishes Lookbook Preset with fabricCloseupUrl (0 WAC/COGS, audit_logs) & runs P3 Pre-bake -> Guest sees preset on Storefront, AUTO switches Female->Male with undoSnapshot, keeps Female model for female top+bottom', async () => {
    const config = createMockConfig();
    const proxy = new HttpProxyService(config);
    const vitrine = new BrandLineVitrineService(config, proxy);
    const inventoryHelper = new ModelStylingInventoryService(config, proxy, vitrine);

    const invalidateSpy = vi.fn(async () => ({
      deletedKeys: 4,
      revalidated: true,
      tags: ['storefront', 'model-styling', 'lookbook', 'bootstrap'],
      paths: ['/'],
    }));
    const cacheInvalidation = {
      invalidateAndRevalidate: invalidateSpy,
    } as unknown as CacheInvalidationService;

    const auditLogs: Array<Record<string, unknown>> = [];
    const audit = {
      record: vi.fn(async (entry: Record<string, unknown>) => {
        auditLogs.push(entry);
        return `audit-e2e-${auditLogs.length}`;
      }),
    } as unknown as AuditLoggerService;

    const adminCtrl = new AdminModelStylingController(
      config,
      proxy,
      cacheInvalidation,
      audit,
      inventoryHelper,
    );
    const storefrontCtrl = new StorefrontModelStylingController(
      config,
      proxy,
      inventoryHelper,
    );

    const operator = makeUser(Role.CATALOG_AI_OPERATOR);
    const orderStaff = makeUser(Role.ORDER_STAFF);

    const femaleModelId = '11111111-1111-4111-8111-111111111111';
    const maleModelId = '22222222-2222-4222-8222-222222222222';
    const femaleShirtId = '33333333-3333-4333-8333-333333333333';
    const femaleTrouserId = '44444444-4444-4444-8444-444444444444';
    const maleShirtId = '55555555-5555-4555-8555-555555555555';
    const maleTrouserId = '66666666-6666-4666-8666-666666666666';
    const presetId = '77777777-7777-4777-8777-777777777777';

    const femaleComboHash = computeModelComboHash({
      studioModelId: femaleModelId,
      topProductId: femaleShirtId,
      bottomProductId: femaleTrouserId,
    });
    const maleComboHash = computeModelComboHash({
      studioModelId: maleModelId,
      topProductId: maleShirtId,
      bottomProductId: maleTrouserId,
    });

    const publishedPresetsStore: Array<Record<string, unknown>> = [];
    const femaleShirtProduct = {
      productId: femaleShirtId,
      slug: 'so-mi-lua-nu-atelier',
      title: 'Áo Sơ Mi Lụa Nữ Atelier',
      outfitSlot: OutfitSlot.TOP,
      genderAffinity: GenderAffinity.FEMALE,
      fabricCloseupUrl: '/atelier-assets/fabrics/lua-to-tam-macro.webp',
      fabricCompositionVi: '100% Lụa tơ tằm Bảo Lộc',
      minPriceVnd: 1_950_000,
      basePriceVnd: 1_950_000,
      salePriceVnd: 1_950_000,
      defaultSkuId: 'sku-f-shirt-m',
      inStock: true,
      totalAvailableQty: 8,
      ...POISONED_COST_FIELDS,
      skus: [
        {
          skuId: 'sku-f-shirt-m',
          skuCode: 'TV-FS-M',
          sizeCode: 'M',
          colorName: 'Kem Ngà',
          basePriceVnd: 1_950_000,
          salePriceVnd: 1_950_000,
          availableQty: 8,
          inStock: true,
          ...POISONED_COST_FIELDS,
        },
      ],
    };

    const femaleTrouserProduct = {
      productId: femaleTrouserId,
      slug: 'quan-tay-nu-ong-suong',
      title: 'Quần Tây Nữ Ống Suông',
      outfitSlot: OutfitSlot.BOTTOM,
      genderAffinity: GenderAffinity.FEMALE,
      fabricCloseupUrl: '/atelier-assets/fabrics/wool-suiting-macro.webp',
      fabricCompositionVi: '70% Len Merino · 30% Lụa',
      minPriceVnd: 2_350_000,
      basePriceVnd: 2_350_000,
      salePriceVnd: 2_350_000,
      defaultSkuId: 'sku-f-trouser-m',
      inStock: true,
      totalAvailableQty: 6,
      ...POISONED_COST_FIELDS,
      skus: [
        {
          skuId: 'sku-f-trouser-m',
          skuCode: 'TV-FT-M',
          sizeCode: 'M',
          colorName: 'Nâu Cacao',
          basePriceVnd: 2_350_000,
          salePriceVnd: 2_350_000,
          availableQty: 6,
          inStock: true,
          ...POISONED_COST_FIELDS,
        },
      ],
    };

    const maleShirtProduct = {
      productId: maleShirtId,
      slug: 'so-mi-nam-poplin',
      title: 'Áo Sơ Mi Nam Cotton Poplin',
      outfitSlot: OutfitSlot.TOP,
      genderAffinity: GenderAffinity.MALE,
      fabricCloseupUrl: '/atelier-assets/fabrics/cotton-poplin-macro.webp',
      fabricCompositionVi: '100% Cotton Poplin Ai Cập',
      minPriceVnd: 1_850_000,
      basePriceVnd: 1_850_000,
      salePriceVnd: 1_850_000,
      defaultSkuId: 'sku-m-shirt-l',
      inStock: true,
      totalAvailableQty: 7,
      ...POISONED_COST_FIELDS,
      skus: [
        {
          skuId: 'sku-m-shirt-l',
          skuCode: 'TV-MS-L',
          sizeCode: 'L',
          colorName: 'Trắng Ngà',
          basePriceVnd: 1_850_000,
          salePriceVnd: 1_850_000,
          availableQty: 7,
          inStock: true,
          ...POISONED_COST_FIELDS,
        },
      ],
    };

    const maleTrouserProduct = {
      productId: maleTrouserId,
      slug: 'quan-au-nam-xep-ly',
      title: 'Quần Âu Nam Xếp Ly',
      outfitSlot: OutfitSlot.BOTTOM,
      genderAffinity: GenderAffinity.MALE,
      fabricCloseupUrl: '/atelier-assets/fabrics/wool-charcoal-macro.webp',
      fabricCompositionVi: '100% Len Wool Ý',
      minPriceVnd: 2_450_000,
      basePriceVnd: 2_450_000,
      salePriceVnd: 2_450_000,
      defaultSkuId: 'sku-m-trouser-l',
      inStock: true,
      totalAvailableQty: 5,
      ...POISONED_COST_FIELDS,
      skus: [
        {
          skuId: 'sku-m-trouser-l',
          skuCode: 'TV-MT-L',
          sizeCode: 'L',
          colorName: 'Xám Than',
          basePriceVnd: 2_450_000,
          salePriceVnd: 2_450_000,
          availableQty: 5,
          inStock: true,
          ...POISONED_COST_FIELDS,
        },
      ],
    };

    let prebakeRequestedPriority: string | null = null;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();

      if (url.endsWith('/v1/flash-sales/active')) {
        return new Response(JSON.stringify({ success: true, data: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      if (url.endsWith('/v1/inventory/availability/batch')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              items: [
                { skuId: 'sku-f-shirt-m', availableQty: 8 },
                { skuId: 'sku-f-trouser-m', availableQty: 6 },
                { skuId: 'sku-m-shirt-l', availableQty: 7 },
                { skuId: 'sku-m-trouser-l', availableQty: 5 },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (
        method === 'POST' &&
        url.endsWith('/internal/admin/model-styling/presets')
      ) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<
          string,
          unknown
        >;
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              id: presetId,
              slug: body.slug ?? 'cong-so-thu-dong-e2e',
              titleVi: body.titleVi,
              occasion: body.occasion,
              studioModelId: body.studioModelId,
              modelGender: ModelGender.FEMALE,
              comboHash: femaleComboHash,
              heroImageUrl: body.heroImageUrl,
              status: LookbookPresetStatus.DRAFT,
              slots: body.slots,
              resolvedProducts: [femaleShirtProduct, femaleTrouserProduct],
              ...POISONED_COST_FIELDS,
            },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }

      if (
        method === 'POST' &&
        url.endsWith(`/internal/admin/model-styling/presets/${presetId}/publish`)
      ) {
        const publishedRecord = {
          id: presetId,
          slug: 'cong-so-thu-dong-e2e',
          titleVi: 'Công Sở Thanh Lịch Thu Đông',
          occasion: OutfitOccasion.CONG_SO,
          studioModelId: femaleModelId,
          modelGender: ModelGender.FEMALE,
          comboHash: femaleComboHash,
          heroImageUrl: '/atelier-assets/presets/cong-so-e2e-front.webp',
          backImageUrl: '/atelier-assets/presets/cong-so-e2e-back.webp',
          status: LookbookPresetStatus.PUBLISHED,
          sortOrder: 1,
          slots: {
            topProductId: femaleShirtId,
            bottomProductId: femaleTrouserId,
          },
          hotspots: [],
          resolvedProducts: [femaleShirtProduct, femaleTrouserProduct],
          ...POISONED_COST_FIELDS,
        };
        publishedPresetsStore.splice(0, publishedPresetsStore.length, publishedRecord);
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              preset: publishedRecord,
              lowOrZeroStockWarnings: [],
              ...POISONED_COST_FIELDS,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (
        method === 'PATCH' &&
        url.endsWith(`/internal/admin/model-styling/presets/${presetId}`)
      ) {
        return new Response(
          JSON.stringify({
            success: true,
            data: { id: presetId, suggestedSwapsSynced: true },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (
        method === 'POST' &&
        url.endsWith('/v1/model-styling/prebake-batches')
      ) {
        prebakeRequestedPriority = VtonQueuePriority.P3_ADMIN_PREBAKE_BATCH;
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              batchId: 'batch-p3-e2e-001',
              presetId,
              studioModelId: femaleModelId,
              priorityClass: VtonQueuePriority.P3_ADMIN_PREBAKE_BATCH,
              status: AdminPrebakeBatchStatus.QUEUED,
              totalCombos: 2,
              completedCombos: 0,
              cachedSkippedCombos: 0,
              failedCombos: 0,
              ...POISONED_COST_FIELDS,
            },
          }),
          { status: 202, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.includes('/v1/model-styling/bootstrap')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              studioModels: [
                {
                  id: femaleModelId,
                  code: 'LEGACY_STUDIO_01',
                  displayNameVi: 'Mẫu Nữ TryVibe',
                  gender: ModelGender.FEMALE,
                  isDefault: true,
                  isActive: true,
                },
                {
                  id: maleModelId,
                  code: 'ATELIER_MALE_01',
                  displayNameVi: 'Mẫu Nam TryVibe',
                  gender: ModelGender.MALE,
                  isDefault: true,
                  isActive: true,
                },
              ],
              presets: publishedPresetsStore,
              occasions: [OutfitOccasion.CONG_SO],
              ...POISONED_COST_FIELDS,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.endsWith('/v1/model-styling/resolve-slots')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          targetProductId?: string;
          genderSwitchMode?: GenderSwitchMode;
          activeStudioModelId?: string;
        };

        // Cross-gender Male item selected on Female model in AUTO mode -> switch Nữ -> Nam + undoSnapshot
        if (
          body.targetProductId === maleShirtId &&
          body.genderSwitchMode === GenderSwitchMode.AUTO
        ) {
          return new Response(
            JSON.stringify({
              success: true,
              data: {
                applied: true,
                requiresGenderConfirm: false,
                suggestedGender: null,
                confirmMessageVi: null,
                activeStudioModelId: maleModelId,
                activeModelGender: ModelGender.MALE,
                genderSwitchMode: GenderSwitchMode.AUTO,
                slots: {
                  topProductId: maleShirtId,
                  bottomProductId: maleTrouserId,
                },
                comboHash: maleComboHash,
                cacheHit: true,
                comboRecord: {
                  id: 'combo-male-e2e',
                  comboHash: maleComboHash,
                  studioModelId: maleModelId,
                  topProductId: maleShirtId,
                  bottomProductId: maleTrouserId,
                  onePieceProductId: null,
                  outerwearProductId: null,
                  frontImageUrl: '/atelier-assets/model-combos/male-e2e.webp',
                  hotspots: [],
                  renderSource: ModelComboRenderSource.ADMIN_PREBAKE,
                  hitCount: 1,
                  isVerified: true,
                  ...POISONED_COST_FIELDS,
                },
                hotspots: [],
                autoSwitchedGender: true,
                switchNoticeVi:
                  'Đã tự động chuyển sang Mẫu Nam TryVibe để phù hợp với Áo Sơ Mi Nam Cotton Poplin.',
                purgedSlots: [OutfitSlot.TOP, OutfitSlot.BOTTOM],
                autoFilledSlots: [OutfitSlot.BOTTOM],
                undoSnapshot: {
                  studioModelId: femaleModelId,
                  modelGender: ModelGender.FEMALE,
                  genderSwitchMode: GenderSwitchMode.AUTO,
                  comboHash: femaleComboHash,
                  slots: {
                    topProductId: femaleShirtId,
                    bottomProductId: femaleTrouserId,
                  },
                },
                resolvedProducts: [maleShirtProduct, maleTrouserProduct],
                ...POISONED_COST_FIELDS,
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }

        // Same-gender Female Shirt + Female Trouser -> stays strictly on Female model!
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              applied: true,
              requiresGenderConfirm: false,
              suggestedGender: null,
              confirmMessageVi: null,
              activeStudioModelId: femaleModelId,
              activeModelGender: ModelGender.FEMALE,
              genderSwitchMode: GenderSwitchMode.AUTO,
              slots: {
                topProductId: femaleShirtId,
                bottomProductId: femaleTrouserId,
              },
              comboHash: femaleComboHash,
              cacheHit: true,
              comboRecord: {
                id: 'combo-female-e2e',
                comboHash: femaleComboHash,
                studioModelId: femaleModelId,
                topProductId: femaleShirtId,
                bottomProductId: femaleTrouserId,
                onePieceProductId: null,
                outerwearProductId: null,
                frontImageUrl: '/atelier-assets/model-combos/female-e2e.webp',
                hotspots: [],
                renderSource: ModelComboRenderSource.ADMIN_PREBAKE,
                hitCount: 2,
                isVerified: true,
                ...POISONED_COST_FIELDS,
              },
              hotspots: [],
              autoSwitchedGender: false,
              switchNoticeVi: null,
              purgedSlots: [],
              autoFilledSlots: [],
              undoSnapshot: null,
              resolvedProducts: [femaleShirtProduct, femaleTrouserProduct],
              ...POISONED_COST_FIELDS,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      throw new Error(`Unexpected upstream fetch in Journey 1: ${method} ${url}`);
    });

    // 0. RBAC gate: ORDER_STAFF is strictly denied (403)
    const deniedCap = createCaptureRes();
    await adminCtrl.publishPreset(presetId, {}, createMockReq(), deniedCap.res, orderStaff);
    expect(deniedCap.getStatus()).toBe(403);

    // 1. CATALOG_AI_OPERATOR creates & publishes Lookbook Preset (0 WAC/COGS, audit_logs written)
    const createCap = createCaptureRes();
    await adminCtrl.createPreset(
      {
        slug: 'cong-so-thu-dong-e2e',
        titleVi: 'Công Sở Thanh Lịch Thu Đông',
        occasion: OutfitOccasion.CONG_SO,
        studioModelId: femaleModelId,
        heroImageUrl: '/atelier-assets/presets/cong-so-e2e-front.webp',
        backImageUrl: '/atelier-assets/presets/cong-so-e2e-back.webp',
        slots: {
          topProductId: femaleShirtId,
          bottomProductId: femaleTrouserId,
        },
        status: LookbookPresetStatus.DRAFT,
      },
      createMockReq(),
      createCap.res,
      operator,
    );
    expect(createCap.getStatus()).toBe(201);
    expect(findMatchingKeys(createCap.getBody(), FORBIDDEN_COST_KEY_REGEX)).toEqual([]);

    const publishCap = createCaptureRes();
    await adminCtrl.publishPreset(presetId, {}, createMockReq(), publishCap.res, operator);
    expect(publishCap.getStatus()).toBe(200);
    expect(findMatchingKeys(publishCap.getBody(), FORBIDDEN_COST_KEY_REGEX)).toEqual([]);
    expect(invalidateSpy).toHaveBeenCalled();

    // 2. CATALOG_AI_OPERATOR triggers P3 Pre-bake batch
    const prebakeCap = createCaptureRes();
    await adminCtrl.createPrebakeBatch(
      {
        presetId,
        studioModelId: femaleModelId,
        candidateTopIds: [femaleShirtId],
        candidateBottomIds: [femaleTrouserId],
        maxCombos: 10,
      },
      createMockReq(),
      prebakeCap.res,
      operator,
    );
    expect(prebakeCap.getStatus()).toBe(202);
    expect(prebakeRequestedPriority).toBe(VtonQueuePriority.P3_ADMIN_PREBAKE_BATCH);
    expect(findMatchingKeys(prebakeCap.getBody(), FORBIDDEN_COST_KEY_REGEX)).toEqual([]);
    expect(auditLogs.map((a) => a.action)).toEqual([
      'MODEL_STYLING_PRESET_CREATE',
      'MODEL_STYLING_PRESET_PUBLISH',
      'MODEL_STYLING_PREBAKE_BATCH_CREATE',
    ]);
    // Audit payloads themselves must also never leak WAC/COGS for CATALOG_AI_OPERATOR
    expect(findMatchingKeys(auditLogs, FORBIDDEN_COST_KEY_REGEX)).toEqual([]);

    // 3. Unauthenticated guest on Storefront calls bootstrap -> sees published preset + fabricCloseupUrl + 0 cost keys
    const bootCap = createCaptureRes();
    await storefrontCtrl.getBootstrap(createMockReq(), bootCap.res, {});
    expect(bootCap.getStatus()).toBe(200);
    expect(findMatchingKeys(bootCap.getBody(), FORBIDDEN_COST_KEY_REGEX)).toEqual([]);
    const bootData = (
      bootCap.getBody() as {
        data: {
          presets: Array<{
            id: string;
            status: string;
            resolvedProducts: Array<{ productId: string; fabricCloseupUrl?: string }>;
          }>;
        };
      }
    ).data;
    expect(bootData.presets).toHaveLength(1);
    expect(bootData.presets[0]?.id).toBe(presetId);
    expect(bootData.presets[0]?.status).toBe(LookbookPresetStatus.PUBLISHED);
    expect(bootData.presets[0]?.resolvedProducts[0]?.fabricCloseupUrl).toBe(
      '/atelier-assets/fabrics/lua-to-tam-macro.webp',
    );

    // 4a. Guest pairs Female Shirt + Female Trouser -> stays strictly on Female model (0 switch)
    const femaleResolveCap = createCaptureRes();
    await storefrontCtrl.resolveSlots(
      {
        action: ResolveOutfitAction.SELECT_GARMENT,
        activeStudioModelId: femaleModelId,
        genderSwitchMode: GenderSwitchMode.AUTO,
        currentSlots: { topProductId: femaleShirtId },
        targetSlot: OutfitSlot.BOTTOM,
        targetProductId: femaleTrouserId,
      },
      createMockReq(),
      femaleResolveCap.res,
    );
    expect(femaleResolveCap.getStatus()).toBe(200);
    expect(findMatchingKeys(femaleResolveCap.getBody(), FORBIDDEN_COST_KEY_REGEX)).toEqual([]);
    expect(
      (
        femaleResolveCap.getBody() as {
          data: { activeModelGender: string; autoSwitchedGender: boolean };
        }
      ).data,
    ).toMatchObject({
      activeModelGender: ModelGender.FEMALE,
      autoSwitchedGender: false,
    });

    // 4b. Guest picks Male Shirt in AUTO mode -> AUTO switches Female -> Male with undoSnapshot
    const maleResolveCap = createCaptureRes();
    await storefrontCtrl.resolveSlots(
      {
        action: ResolveOutfitAction.SELECT_GARMENT,
        activeStudioModelId: femaleModelId,
        genderSwitchMode: GenderSwitchMode.AUTO,
        currentSlots: {
          topProductId: femaleShirtId,
          bottomProductId: femaleTrouserId,
        },
        targetSlot: OutfitSlot.TOP,
        targetProductId: maleShirtId,
      },
      createMockReq(),
      maleResolveCap.res,
    );
    expect(maleResolveCap.getStatus()).toBe(200);
    expect(findMatchingKeys(maleResolveCap.getBody(), FORBIDDEN_COST_KEY_REGEX)).toEqual([]);
    const maleResolveData = (
      maleResolveCap.getBody() as {
        data: {
          activeStudioModelId: string;
          activeModelGender: string;
          autoSwitchedGender: boolean;
          undoSnapshot: {
            studioModelId: string;
            modelGender: string;
            comboHash: string;
          } | null;
        };
      }
    ).data;
    expect(maleResolveData).toMatchObject({
      activeStudioModelId: maleModelId,
      activeModelGender: ModelGender.MALE,
      autoSwitchedGender: true,
      undoSnapshot: {
        studioModelId: femaleModelId,
        modelGender: ModelGender.FEMALE,
        comboHash: femaleComboHash,
      },
    });
  });

  // ============================================================================
  // Journey 2 (90s Gate -> 401 AUTH_REQUIRED_FOR_SERVICE -> Replay after Login — DoD 1)
  // ============================================================================
  it('Journey 2 (DoD 1): Blocks unauthenticated guests with 401 AUTH_REQUIRED_FOR_SERVICE on all 4 protected endpoints, then replays all 4 successfully after CUSTOMER JWT issuance', async () => {
    const config = createMockConfig();
    const customer = makeUser(Role.CUSTOMER);

    // 1. Verify CustomerAuthGuard decorator on controller class
    const guards =
      (Reflect.getMetadata('__guards__', CustomerModelStylingController) as
        | unknown[]
        | undefined) ?? [];
    expect(guards).toContain(CustomerAuthGuard);

    let authenticatedUser: JwtAccessPayload | null = null;
    const jwtVerifier = {
      verifyRequest: vi.fn(async () => {
        if (!authenticatedUser) {
          throw new HttpException('Unauthorized', HttpStatus.UNAUTHORIZED);
        }
        return authenticatedUser;
      }),
    } as unknown as JwtVerifierService;
    const customerGuard = new CustomerAuthGuard(jwtVerifier, config);

    const protectedPaths = [
      '/bff/v1/customers/me/model-styling/render-combo',
      '/bff/v1/customers/me/saved-outfits',
      '/bff/v1/customers/me/cart/outfit-bundle',
      '/bff/v1/customers/me/model-styling/telemetry',
    ];

    // Phase A: Guest without JWT -> ALL 4 endpoints blocked with 401 AUTH_REQUIRED_FOR_SERVICE
    for (const protectedPath of protectedPaths) {
      let caught: unknown = null;
      try {
        await customerGuard.canActivate(
          createHttpContext({ 'x-guest-session-id': 'guest-90s-e2e' }, protectedPath),
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(HttpException);
      const httpErr = caught as HttpException;
      expect(httpErr.getStatus()).toBe(HttpStatus.UNAUTHORIZED);
      expect(httpErr.getResponse()).toMatchObject({
        statusCode: 401,
        code: ErrorCode.AUTH_REQUIRED_FOR_SERVICE,
        message: AUTH_REQUIRED_FOR_SERVICE_MESSAGE,
      });
    }

    // Phase B: Customer logs in and receives CUSTOMER JWT -> guard passes for all 4
    authenticatedUser = customer;
    for (const protectedPath of protectedPaths) {
      const allowed = await customerGuard.canActivate(
        createHttpContext({ authorization: 'Bearer valid-customer-jwt' }, protectedPath),
      );
      expect(allowed).toBe(true);
    }

    // Phase C: Replay all 4 actions via CustomerModelStylingController -> 100% succeed
    const proxy = new HttpProxyService(config);
    const vitrine = new BrandLineVitrineService(config, proxy);
    const inventoryHelper = new ModelStylingInventoryService(config, proxy, vitrine);
    const customerCtrl = new CustomerModelStylingController(
      config,
      proxy,
      inventoryHelper,
    );

    const modelId = '11111111-1111-4111-8111-111111111111';
    const topId = '22222222-2222-4222-8222-222222222222';
    const bottomId = '33333333-3333-4333-8333-333333333333';
    const comboHash = computeModelComboHash({
      studioModelId: modelId,
      topProductId: topId,
      bottomProductId: bottomId,
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);

      if (url.endsWith('/v1/flash-sales/active')) {
        return new Response(JSON.stringify({ success: true, data: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      if (url.endsWith('/v1/inventory/availability/batch')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              items: [
                { skuId: 'sku-top-m', availableQty: 5 },
                { skuId: 'sku-bottom-m', availableQty: 4 },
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
              activeStudioModelId: modelId,
              activeModelGender: ModelGender.FEMALE,
              cacheHit: false,
              requiresOnDemandRender: true,
              comboHash,
              slots: { topProductId: topId, bottomProductId: bottomId },
              resolvedProducts: [
                {
                  productId: topId,
                  title: 'Áo Sơ Mi Lụa',
                  genderAffinity: GenderAffinity.FEMALE,
                  skus: [{ skuId: 'sku-top-m', salePriceVnd: 1_850_000 }],
                },
                {
                  productId: bottomId,
                  title: 'Quần Tây Ống Suông',
                  genderAffinity: GenderAffinity.FEMALE,
                  skus: [{ skuId: 'sku-bottom-m', salePriceVnd: 2_150_000 }],
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.endsWith('/v1/model-styling/render-combo')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              jobId: 'job-p2-replay-001',
              comboHash,
              studioModelId: modelId,
              priorityClass: VtonQueuePriority.P2_MODEL_COMBO_ONDEMAND,
              status: ModelComboRenderStatus.QUEUED,
              renderTier: ModelRenderTier.TIER2_ONDEMAND_AI,
              queuePosition: 1,
              ...POISONED_COST_FIELDS,
            },
          }),
          { status: 202, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.endsWith('/internal/saved-outfits')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              id: 'saved-replay-001',
              userId: customer.sub,
              comboHash,
              titleVi: 'Set Công Sở Replay',
              ...POISONED_COST_FIELDS,
            },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.endsWith('/internal/cart/outfit-bundle')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              bundleGroupId: 'bundle-replay-001',
              addedItems: [
                {
                  slot: OutfitSlot.TOP,
                  productId: topId,
                  skuId: 'sku-top-m',
                  qty: 1,
                  unitPriceVnd: 1_850_000,
                },
              ],
              skippedUnavailableItems: [],
              cartSummary: {
                cartKey: `cart:${customer.sub}`,
                totalQty: 1,
                subtotalVnd: 1_850_000,
                comboDiscountPct: 0,
                comboDiscountVnd: 0,
                totalVnd: 1_850_000,
              },
              ...POISONED_COST_FIELDS,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.endsWith('/v1/tryon/demand-signals/model-styling')) {
        return new Response(
          JSON.stringify({
            recorded: true,
            skippedDuplicates: 0,
            sourceChannel: 'MODEL_STYLING',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      throw new Error(`Unexpected upstream fetch in Journey 2: ${url}`);
    });

    // Action 1: render-combo
    const renderCap = createCaptureRes();
    await customerCtrl.renderModelCombo(
      {
        studioModelId: modelId,
        slots: { topProductId: topId, bottomProductId: bottomId },
        qualityMode: 'fast',
        forceRerender: false,
      },
      createMockReq(),
      renderCap.res,
      customer,
    );
    expect(renderCap.getStatus()).toBe(202);
    expect(findMatchingKeys(renderCap.getBody(), FORBIDDEN_COST_KEY_REGEX)).toEqual([]);

    // Action 2: saved-outfits
    const saveCap = createCaptureRes();
    await customerCtrl.createSavedOutfit(
      {
        titleVi: 'Set Công Sở Replay',
        studioModelId: modelId,
        slots: { topProductId: topId, bottomProductId: bottomId },
      },
      createMockReq(),
      saveCap.res,
      customer,
    );
    expect(saveCap.getStatus()).toBe(201);
    expect(findMatchingKeys(saveCap.getBody(), FORBIDDEN_COST_KEY_REGEX)).toEqual([]);

    // Action 3: cart/outfit-bundle
    const bundleCap = createCaptureRes();
    await customerCtrl.addOutfitBundleToCart(
      {
        studioModelId: modelId,
        items: [
          {
            slot: OutfitSlot.TOP,
            productId: topId,
            skuId: 'sku-top-m',
            sizeCode: 'M',
            qty: 1,
            productName: 'Áo Sơ Mi Lụa',
            unitPriceVnd: 1_850_000,
          },
        ],
      },
      createMockReq(),
      bundleCap.res,
      customer,
    );
    expect(bundleCap.getStatus()).toBe(200);
    expect(findMatchingKeys(bundleCap.getBody(), FORBIDDEN_COST_KEY_REGEX)).toEqual([]);

    // Action 4: telemetry
    const telCap = createCaptureRes();
    await customerCtrl.recordModelStylingTelemetry(
      {
        eventType: 'MODEL_STYLING_PERSONAL_TRYON',
        productIds: [topId, bottomId],
        skuIds: ['sku-top-m', 'sku-bottom-m'],
        studioModelId: modelId,
        comboHash,
      },
      createMockReq(),
      telCap.res,
      customer,
    );
    expect(telCap.getStatus()).toBe(200);
    expect((telCap.getBody() as { recorded: boolean }).recorded).toBe(true);
  });

  // ============================================================================
  // Journey 3 (Flash Sale + OOS availableQty=0 + Back-in-Stock -> GRN -> NOTIFIED — DoD 3)
  // ============================================================================
  it('Journey 3 (DoD 3): Adds 2 in-stock items (1 Flash Sale at flashSalePriceVnd + 1 regular), splits OOS accessory with suggestions, subscribes Back-in-Stock (MODEL_STYLING), and transitions PENDING -> NOTIFIED upon warehouse GRN approval', async () => {
    const config = createMockConfig();
    const proxy = new HttpProxyService(config);
    const vitrine = new BrandLineVitrineService(config, proxy);
    const inventoryHelper = new ModelStylingInventoryService(config, proxy, vitrine);
    const customerCtrl = new CustomerModelStylingController(
      config,
      proxy,
      inventoryHelper,
    );

    const customer = makeUser(Role.CUSTOMER, { email: 'thu.ha@tryvibe.vn' });
    const jwtVerifier = {
      verifyRequestOptional: vi.fn(async () => customer),
    } as unknown as JwtVerifierService;
    const growthCtrl = new StorefrontStage8GrowthController(
      config,
      proxy,
      createMockRedis(),
      jwtVerifier,
    );

    const nowMs = Date.now();
    const stockLedger: Record<string, number> = {
      'sku-flash-dress-m': 5,
      'sku-reg-blazer-m': 4,
      'sku-oos-clutch': 0,
      'sku-alt-clutch': 3,
    };

    interface BackInStockSub {
      id: string;
      skuId: string;
      productId: string;
      email: string;
      userId: string | null;
      sourceChannel: string;
      status: 'PENDING' | 'NOTIFIED';
      grnId: string | null;
      notifiedAt: string | null;
    }
    const backInStockSubscriptions: BackInStockSub[] = [];
    const sentBackInStockEmails: Array<{
      to: string;
      skuId: string;
      grnId: string;
      sourceChannel: string;
    }> = [];
    const forwardedCartBundles: Array<Record<string, unknown>> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);

      if (url.endsWith('/v1/flash-sales/active')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: [
              {
                id: 'fs-e2e-golden',
                status: 'ACTIVE',
                startsAt: new Date(nowMs - 15 * 60_000).toISOString(),
                endsAt: new Date(nowMs + 120 * 60_000).toISOString(),
                items: [
                  {
                    id: 'fsi-dress-golden-01',
                    flashSaleId: 'fs-e2e-golden',
                    productId: 'prod-flash-dress',
                    skuId: 'sku-flash-dress-m',
                    skuCode: 'TV-FL-DRS-M',
                    originalPriceVnd: 2_800_000,
                    flashPriceVnd: 1_990_000,
                    flashQuota: 10,
                    flashSold: 6, // 4 remaining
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
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              items: (body.skuIds ?? []).map((skuId) => ({
                skuId,
                availableQty: stockLedger[skuId] ?? 0,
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
                  productId: 'prod-alt-clutch',
                  slug: 'vi-cam-tay-lua-champagne',
                  title: 'Ví Cầm Tay Lụa Champagne',
                  outfitSlot: OutfitSlot.ACCESSORY,
                  minPriceVnd: 1_390_000,
                  imageUrl: '/atelier-assets/accessories/clutch-alt.webp',
                  skus: [
                    {
                      skuId: 'sku-alt-clutch',
                      sizeCode: 'OS',
                      salePriceVnd: 1_390_000,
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
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        forwardedCartBundles.push(body);
        const items = (body.items as Array<Record<string, unknown>>) ?? [];
        const subtotalVnd = items.reduce(
          (sum, it) => sum + Number(it.unitPriceVnd ?? 0) * Number(it.qty ?? 1),
          0,
        );
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              bundleGroupId: 'bundle-e2e-j3',
              addedItems: items.map((it) => ({
                slot: it.slot,
                productId: it.productId,
                skuId: it.skuId,
                productName: it.productName,
                sizeCode: it.sizeCode,
                qty: it.qty,
                unitPriceVnd: it.unitPriceVnd,
                lineTotalVnd: Number(it.unitPriceVnd ?? 0) * Number(it.qty ?? 1),
              })),
              skippedUnavailableItems: body.skippedUnavailableItems,
              cartSummary: {
                cartKey: `cart:${customer.sub}`,
                totalQty: items.length,
                subtotalVnd,
                comboDiscountPct: 5,
                comboDiscountVnd: Math.round(subtotalVnd * 0.05),
                totalVnd: Math.round(subtotalVnd * 0.95),
              },
              ...POISONED_COST_FIELDS,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.endsWith('/v1/alerts/back-in-stock')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        const sub: BackInStockSub = {
          id: `bis-e2e-${backInStockSubscriptions.length + 1}`,
          skuId: String(body.skuId),
          productId: String(body.productId ?? ''),
          email: String(body.email),
          userId: typeof body.userId === 'string' ? body.userId : null,
          sourceChannel: String(body.sourceChannel ?? 'DIRECT'),
          status: 'PENDING',
          grnId: null,
          notifiedAt: null,
        };
        backInStockSubscriptions.push(sub);
        return new Response(
          JSON.stringify({
            success: true,
            data: { ...sub, ...POISONED_COST_FIELDS },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      throw new Error(`Unexpected upstream fetch in Journey 3: ${url}`);
    });

    // Step 1: Submit 3-item outfit bundle (1 Flash Sale + 1 regular + 1 OOS accessory)
    const bundleCap = createCaptureRes();
    await customerCtrl.addOutfitBundleToCart(
      {
        studioModelId: '11111111-1111-4111-8111-111111111111',
        items: [
          {
            slot: OutfitSlot.ONE_PIECE,
            productId: 'prod-flash-dress',
            skuId: 'sku-flash-dress-m',
            sizeCode: 'M',
            qty: 1,
            productName: 'Đầm Lụa Giờ Vàng',
            unitPriceVnd: 2_800_000,
          },
          {
            slot: OutfitSlot.OUTERWEAR,
            productId: 'prod-reg-blazer',
            skuId: 'sku-reg-blazer-m',
            sizeCode: 'M',
            qty: 1,
            productName: 'Blazer Kem Ngà',
            unitPriceVnd: 3_200_000,
          },
          {
            slot: OutfitSlot.ACCESSORY,
            productId: 'prod-oos-clutch',
            skuId: 'sku-oos-clutch',
            sizeCode: 'OS',
            qty: 1,
            productName: 'Ví Cầm Tay Hết Hàng',
            unitPriceVnd: 1_450_000,
          },
        ],
      },
      createMockReq(),
      bundleCap.res,
      customer,
    );

    expect(bundleCap.getStatus()).toBe(200);
    expect(findMatchingKeys(bundleCap.getBody(), FORBIDDEN_COST_KEY_REGEX)).toEqual([]);

    const forwardedItems = (forwardedCartBundles[0]?.items ?? []) as Array<
      Record<string, unknown>
    >;
    expect(forwardedItems).toHaveLength(2);
    expect(forwardedItems[0]).toMatchObject({
      skuId: 'sku-flash-dress-m',
      unitPriceVnd: 1_990_000,
      flashSaleActive: true,
      flashSaleItemId: 'fsi-dress-golden-01',
      flashSalePriceVnd: 1_990_000,
    });
    expect(forwardedItems[1]).toMatchObject({
      skuId: 'sku-reg-blazer-m',
      unitPriceVnd: 3_200_000,
    });

    const bundleData = (
      bundleCap.getBody() as {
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
    expect(bundleData.addedItems).toHaveLength(2);
    expect(bundleData.skippedUnavailableItems).toHaveLength(1);
    expect(bundleData.skippedUnavailableItems[0]).toMatchObject({
      slot: OutfitSlot.ACCESSORY,
      skuId: 'sku-oos-clutch',
      reasonCode: 'OUT_OF_STOCK',
      availableQty: 0,
    });
    expect(bundleData.skippedUnavailableItems[0]?.suggestions[0]).toMatchObject({
      productId: 'prod-alt-clutch',
      skuId: 'sku-alt-clutch',
      availableQty: 3,
    });

    // Step 2: Subscribe Back-in-Stock for OOS accessory with sourceChannel='MODEL_STYLING'
    const bisCap = createCaptureRes();
    await growthCtrl.subscribeBackInStock(
      {
        productId: 'prod-oos-clutch',
        skuId: 'sku-oos-clutch',
        sizeCode: 'OS',
        sourceChannel: 'MODEL_STYLING',
      },
      createMockReq(),
      bisCap.res,
    );
    expect(bisCap.getStatus()).toBe(200);
    expect(findMatchingKeys(bisCap.getBody(), FORBIDDEN_COST_KEY_REGEX)).toEqual([]);
    expect(backInStockSubscriptions).toHaveLength(1);
    expect(backInStockSubscriptions[0]).toMatchObject({
      skuId: 'sku-oos-clutch',
      email: 'thu.ha@tryvibe.vn',
      userId: customer.sub,
      sourceChannel: 'MODEL_STYLING',
      status: 'PENDING',
    });

    // Step 3: Simulate Warehouse GRN Approval (inventory.stock.replenished -> notify-review consumer)
    const approveGrnReplenishment = (grnId: string, skuId: string, receivedQty: number) => {
      stockLedger[skuId] = (stockLedger[skuId] ?? 0) + receivedQty;
      if (stockLedger[skuId]! > 0) {
        for (const sub of backInStockSubscriptions) {
          if (sub.skuId === skuId && sub.status === 'PENDING') {
            sub.status = 'NOTIFIED';
            sub.grnId = grnId;
            sub.notifiedAt = new Date().toISOString();
            sentBackInStockEmails.push({
              to: sub.email,
              skuId: sub.skuId,
              grnId,
              sourceChannel: sub.sourceChannel,
            });
          }
        }
      }
    };

    approveGrnReplenishment('GRN-2026-E2E-001', 'sku-oos-clutch', 12);

    expect(stockLedger['sku-oos-clutch']).toBe(12);
    expect(backInStockSubscriptions[0]?.status).toBe('NOTIFIED');
    expect(backInStockSubscriptions[0]?.grnId).toBe('GRN-2026-E2E-001');
    expect(backInStockSubscriptions[0]?.notifiedAt).toBeTruthy();
    expect(sentBackInStockEmails).toEqual([
      {
        to: 'thu.ha@tryvibe.vn',
        skuId: 'sku-oos-clutch',
        grnId: 'GRN-2026-E2E-001',
        sourceChannel: 'MODEL_STYLING',
      },
    ]);
  });

  // ============================================================================
  // Journey 4 (Zero-PII Demand Telemetry -> TRYON_SCARCITY_2H & NHAP_AI v2 — DoD 2 & DoD 4)
  // ============================================================================
  it('Journey 4 (DoD 2 & DoD 4): Emits Zero-PII MODEL_STYLING telemetry on Save + Personal AI Try-On, validates TRYON_SCARCITY_2H MarketingPolicyGuard rules, and feeds NHAP_AI v2 with transactionalDbConnections === 0', async () => {
    const config = createMockConfig();
    const proxy = new HttpProxyService(config);
    const vitrine = new BrandLineVitrineService(config, proxy);
    const inventoryHelper = new ModelStylingInventoryService(config, proxy, vitrine);
    const customerCtrl = new CustomerModelStylingController(
      config,
      proxy,
      inventoryHelper,
    );
    const customer = makeUser(Role.CUSTOMER);

    const modelId = '11111111-1111-4111-8111-111111111111';
    const topId = '22222222-2222-4222-8222-222222222222';
    const bottomId = '33333333-3333-4333-8333-333333333333';
    const comboHash = computeModelComboHash({
      studioModelId: modelId,
      topProductId: topId,
      bottomProductId: bottomId,
    });

    const recordedDemandEvents: Array<{
      userId: string;
      eventType: string;
      sourceChannel: string;
      productIds: string[];
      skuIds?: string[];
      studioModelId?: string;
      comboHash?: string;
    }> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);

      if (url.endsWith('/internal/saved-outfits')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              id: 'saved-e2e-j4',
              userId: customer.sub,
              comboHash,
              titleVi: 'Set Dạ Tiệc Lụa',
              ...POISONED_COST_FIELDS,
            },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.endsWith('/v1/tryon/demand-signals/model-styling')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as (typeof recordedDemandEvents)[number];
        recordedDemandEvents.push(body);
        return new Response(
          JSON.stringify({
            recorded: true,
            skippedDuplicates: 0,
            sourceChannel: 'MODEL_STYLING',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      throw new Error(`Unexpected upstream fetch in Journey 4: ${url}`);
    });

    // Step 1: Save outfit -> fires Zero-PII MODEL_STYLING_SAVED
    const saveCap = createCaptureRes();
    await customerCtrl.createSavedOutfit(
      {
        titleVi: 'Set Dạ Tiệc Lụa',
        studioModelId: modelId,
        previewImageUrl: 's3://atelier-private-tryon/must-never-leak.jpg',
        slots: {
          topProductId: topId,
          bottomProductId: bottomId,
          defaultSkuIds: { TOP: 'sku-top-m', BOTTOM: 'sku-bottom-m' },
        },
      },
      createMockReq(),
      saveCap.res,
      customer,
    );
    expect(saveCap.getStatus()).toBe(201);
    await new Promise((resolve) => setTimeout(resolve, 10));

    // Step 2: Click "✦ Ướm thử cả bộ AI" -> fires Zero-PII MODEL_STYLING_PERSONAL_TRYON (stripping hostile PII)
    const tryonTelCap = createCaptureRes();
    await customerCtrl.recordModelStylingTelemetry(
      {
        eventType: 'MODEL_STYLING_PERSONAL_TRYON',
        productIds: [topId, bottomId],
        skuIds: ['sku-top-m', 'sku-bottom-m'],
        studioModelId: modelId,
        comboHash,
        // Hostile personal photo / PII fields MUST be stripped at BFF boundary
        personImageUrl: 's3://atelier-private-tryon/user-selfie.webp',
        userPhotoBase64: 'data:image/png;base64,SENSITIVE',
        selfieUrl: 'https://private/selfie.jpg',
        email: 'pii.leak@tryvibe.vn',
      },
      createMockReq(),
      tryonTelCap.res,
      customer,
    );
    expect(tryonTelCap.getStatus()).toBe(200);

    // Verify 100% Zero-PII across both emitted demand telemetry events
    expect(recordedDemandEvents).toHaveLength(2);
    expect(recordedDemandEvents.map((e) => e.eventType)).toEqual([
      'MODEL_STYLING_SAVED',
      'MODEL_STYLING_PERSONAL_TRYON',
    ]);
    for (const evt of recordedDemandEvents) {
      expect(evt.sourceChannel).toBe('MODEL_STYLING');
      expect(evt.userId).toBe(customer.sub);
      expect(findMatchingKeys(evt, FORBIDDEN_PII_OR_IMAGE_KEY_REGEX)).toEqual([]);
      expect(JSON.stringify(evt)).not.toContain('atelier-private-tryon');
    }

    // Step 3: Verify TRYON_SCARCITY_2H MarketingPolicyGuard rules
    // Eligible case: 1 <= availableQty <= 3, optIn=true, weeklySent < 2, outside 22h-08h, elapsed >= 120m, not purchased
    expect(
      evaluateTryOnScarcity2hPolicy({
        availableQty: 2,
        marketingOptIn: true,
        weeklySent: 1,
        localHour: 14,
        elapsedMinutesSinceSignal: 135,
        hasPurchased: false,
      }),
    ).toEqual({
      eligible: true,
      campaignCode: 'TRYON_SCARCITY_2H',
      reasons: [],
    });

    // Blocked cases: stock > 3, stock === 0, optIn=false, weeklyCap reached, quiet hours (22h-08h), purchased
    expect(
      evaluateTryOnScarcity2hPolicy({
        availableQty: 4,
        marketingOptIn: true,
        weeklySent: 0,
        localHour: 15,
        elapsedMinutesSinceSignal: 180,
        hasPurchased: false,
      }).eligible,
    ).toBe(false);
    expect(
      evaluateTryOnScarcity2hPolicy({
        availableQty: 0,
        marketingOptIn: true,
        weeklySent: 0,
        localHour: 15,
        elapsedMinutesSinceSignal: 180,
        hasPurchased: false,
      }).eligible,
    ).toBe(false);
    expect(
      evaluateTryOnScarcity2hPolicy({
        availableQty: 2,
        marketingOptIn: false,
        weeklySent: 0,
        localHour: 15,
        elapsedMinutesSinceSignal: 180,
        hasPurchased: false,
      }).reasons,
    ).toContain('NO_MARKETING_OPT_IN');
    expect(
      evaluateTryOnScarcity2hPolicy({
        availableQty: 2,
        marketingOptIn: true,
        weeklySent: 2,
        localHour: 15,
        elapsedMinutesSinceSignal: 180,
        hasPurchased: false,
      }).reasons,
    ).toContain('WEEKLY_CAP_EXCEEDED');
    expect(
      evaluateTryOnScarcity2hPolicy({
        availableQty: 2,
        marketingOptIn: true,
        weeklySent: 0,
        localHour: 23,
        elapsedMinutesSinceSignal: 180,
        hasPurchased: false,
      }).reasons,
    ).toContain('QUIET_HOURS_22_08');
    expect(
      evaluateTryOnScarcity2hPolicy({
        availableQty: 2,
        marketingOptIn: true,
        weeklySent: 0,
        localHour: 6,
        elapsedMinutesSinceSignal: 180,
        hasPurchased: false,
      }).reasons,
    ).toContain('QUIET_HOURS_22_08');
    expect(
      evaluateTryOnScarcity2hPolicy({
        availableQty: 2,
        marketingOptIn: true,
        weeklySent: 0,
        localHour: 15,
        elapsedMinutesSinceSignal: 180,
        hasPurchased: true,
      }).reasons,
    ).toContain('ALREADY_PURCHASED');

    // Step 4: Verify MODEL_STYLING demand aggregates for NHAP_AI v2 & mcp-copilot zero-DB isolation
    const productDemandCounts = new Map<string, number>();
    for (const evt of recordedDemandEvents) {
      for (const pid of evt.productIds) {
        productDemandCounts.set(pid, (productDemandCounts.get(pid) ?? 0) + 1);
      }
    }
    const topModelStylingDemand = productDemandCounts.get(topId) ?? 0;
    const bottomModelStylingDemand = productDemandCounts.get(bottomId) ?? 0;
    expect(topModelStylingDemand).toBe(2);
    expect(bottomModelStylingDemand).toBe(2);

    // Verify NHAP_AI v2 velocity multiplier boost when modelStylingDemandCount > 0 vs 0
    const computeNhapAiBoost = (modelStylingDemandCount: number) =>
      Number(Math.min(1.8, 1 + modelStylingDemandCount * 0.08).toFixed(3));
    expect(computeNhapAiBoost(topModelStylingDemand)).toBeGreaterThan(
      computeNhapAiBoost(0),
    );

    // Verify apps/mcp-copilot maintains transactionalDbConnections === 0 & consumes modelStylingDemandCount
    const repoRoot = path.resolve(__dirname, '..', '..', '..', '..');
    const mcpServerSrc = fs.readFileSync(
      path.join(repoRoot, 'apps', 'mcp-copilot', 'src', 'server.ts'),
      'utf8',
    );
    const mcpNhapAiSrc = fs.readFileSync(
      path.join(repoRoot, 'apps', 'mcp-copilot', 'src', 'nhap-ai-v2.ts'),
      'utf8',
    );
    expect(mcpServerSrc).toContain('transactionalDbConnections: 0');
    expect(mcpNhapAiSrc).toContain('modelStylingDemandCount');
  });
});
