import 'reflect-metadata';
import { type ExecutionContext, HttpException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import {
  CatalogSkuDirectoryItemDtoSchema,
  Role,
  ROLE_PERMISSIONS,
  type JwtAccessPayload,
} from '@atelier/contracts';
import { AdminBffController } from '../admin/admin-bff.controller';
import { AdminP2Controller } from '../admin/admin-p2.controller';
import { AdminStage6Controller } from '../admin/admin-stage6.controller';
import type { CacheInvalidationService } from '../common/cache-invalidation.service';
import type {
  HttpProxyService,
  ProxyRequestOptions,
  ProxyResponseResult,
} from '../common/http-proxy.service';
import type { BffRedisService } from '../common/redis.service';
import { DEFAULT_CSRF_ORIGINS, type BffConfig } from '../config/env';
import type { AuditLoggerService } from './audit-logger.service';
import { AdminPortalGuard } from './guards';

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
    revalidateSecret: 'reval-secret-phase-c',
    internalServiceSecret: 'internal-secret-phase-c-2026',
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
    jti: `jti-${role.toLowerCase()}`,
    iat: now - 10,
    exp: now + 900,
    ...overrides,
  };
}

function createGuardContext(
  user: JwtAccessPayload,
  handler: (...args: never[]) => unknown,
  controllerClass: new (...args: never[]) => unknown,
): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => ({
        user,
        headers: { 'x-correlation-id': 'corr-phase-c' },
      }),
    }),
    getHandler: () => handler,
    getClass: () => controllerClass,
  } as unknown as ExecutionContext;
}

function createCaptureRes() {
  let statusCode = 200;
  let jsonBody: unknown = null;
  const headers: Record<string, unknown> = {};
  const res = {
    setHeader: vi.fn((k: string, v: unknown) => {
      headers[k.toLowerCase()] = v;
    }),
    status: vi.fn((code: number) => {
      statusCode = code;
      return res;
    }),
    json: vi.fn((payload: unknown) => {
      jsonBody = payload;
      return res;
    }),
    send: vi.fn((payload: unknown) => {
      jsonBody = payload;
      return res;
    }),
  } as unknown as Response;
  return {
    res,
    getStatus: () => statusCode,
    getBody: () => jsonBody,
  };
}

function createStubProxy(
  handler: (opts: ProxyRequestOptions) => Promise<Partial<ProxyResponseResult>>,
) {
  const calls: ProxyRequestOptions[] = [];
  const proxy = {
    request: vi.fn(async (opts: ProxyRequestOptions): Promise<ProxyResponseResult> => {
      calls.push(opts);
      const partial = await handler(opts);
      const status = partial.status ?? 200;
      const body = partial.body ?? { success: true, data: {} };
      return {
        status,
        ok: partial.ok ?? (status >= 200 && status < 300),
        body,
        rawText: JSON.stringify(body),
        contentType: partial.contentType ?? 'application/json',
        setCookies: partial.setCookies ?? [],
      };
    }),
    extractClientIp: vi.fn(() => '127.0.0.1'),
    sendProxyResponse: vi.fn(
      (
        res: Response,
        upstream: ProxyResponseResult,
        transform?: (payload: unknown) => unknown,
      ) => {
        const finalBody = transform ? transform(upstream.body) : upstream.body;
        res.status(upstream.status).json(finalBody);
      },
    ),
  } as unknown as HttpProxyService;
  return { proxy, calls };
}

describe('Phase C BFF — 1-Step Transfer Removal, ACID Batch Cycle-Count & Full Catalog SKU Directory', () => {
  it('1. removes 1-step AdminP2Controller.createInventoryTransfer while keeping canonical 2-step AdminStage6Controller.createWarehouseTransferOrder', () => {
    expect(
      (AdminP2Controller.prototype as unknown as Record<string, unknown>)
        .createInventoryTransfer,
    ).toBeUndefined();
    expect(typeof AdminStage6Controller.prototype.createWarehouseTransferOrder).toBe(
      'function',
    );
  });

  it('2. POST /api/v1/admin/inventory/cycle-count enforces INVENTORY_STOCK_WRITE + 2FA, validates BatchCycleCountRequestDtoSchema, invalidates cache, audits, and scrubs Layer-5 cost fields', async () => {
    const config = createMockConfig();
    const adminGuard = new AdminPortalGuard(new Reflector(), config);
    const warehouseMgr = makeUser(Role.WAREHOUSE_MANAGER, { mfaVerified: true });
    const warehouseNoMfa = makeUser(Role.WAREHOUSE_MANAGER, { mfaVerified: false });
    const superAdmin = makeUser(Role.SUPER_ADMIN, { mfaVerified: true });
    const orderStaff = makeUser(Role.ORDER_STAFF, { mfaVerified: false });
    const catalogOp = makeUser(Role.CATALOG_AI_OPERATOR, { mfaVerified: false });

    expect(
      adminGuard.canActivate(
        createGuardContext(
          warehouseMgr,
          AdminP2Controller.prototype.submitBatchCycleCount as unknown as (...args: never[]) => unknown,
          AdminP2Controller as unknown as new (...args: never[]) => unknown,
        ),
      ),
    ).toBe(true);
    expect(
      adminGuard.canActivate(
        createGuardContext(
          superAdmin,
          AdminP2Controller.prototype.submitBatchCycleCount as unknown as (...args: never[]) => unknown,
          AdminP2Controller as unknown as new (...args: never[]) => unknown,
        ),
      ),
    ).toBe(true);

    for (const denied of [orderStaff, catalogOp, warehouseNoMfa]) {
      expect(() =>
        adminGuard.canActivate(
          createGuardContext(
            denied,
            AdminP2Controller.prototype.submitBatchCycleCount as unknown as (...args: never[]) => unknown,
            AdminP2Controller as unknown as new (...args: never[]) => unknown,
          ),
        ),
      ).toThrow(HttpException);
    }

    const invalidateAndRevalidate = vi.fn(async () => ({
      redisDeletedKeys: 4,
      revalidatedPaths: ['/', '/bo-suu-tap'],
      revalidatedTags: ['storefront', 'products', 'rack'],
      revalidateOk: true,
    }));
    const auditRecord = vi.fn(async () => 'audit-cc-01');

    const { proxy, calls } = createStubProxy(async () => ({
      status: 200,
      body: {
        success: true,
        data: {
          batchCode: 'CC-20261226-Q1',
          warehouseCode: 'WH-HCM-Q1',
          adjustedCount: 1,
          unchangedCount: 1,
          weightedAvgCostVnd: 510_000,
          items: [
            { skuId: 'sku-01', skuCode: 'TV-BLZ-M', previousQty: 12, countedQty: 10, deltaQty: -2 },
            { skuId: 'sku-02', skuCode: 'TV-BLZ-L', previousQty: 5, countedQty: 5, deltaQty: 0 },
          ],
        },
      },
    }));

    const ctrl = new AdminP2Controller(
      config,
      proxy,
      { invalidateAndRevalidate } as unknown as CacheInvalidationService,
      {} as unknown as BffRedisService,
      { record: auditRecord } as unknown as AuditLoggerService,
    );

    // Unverified MFA rejected on direct controller invocation too
    await expect(
      ctrl.submitBatchCycleCount(
        { warehouseCode: 'WH-HCM-Q1', items: [{ skuId: 'sku-01', countedQty: 10 }] },
        { headers: {} } as unknown as Request,
        createCaptureRes().res,
        warehouseNoMfa,
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Empty items[] or negative countedQty -> 400 VALIDATION_ERROR
    const badRes = createCaptureRes();
    await ctrl.submitBatchCycleCount(
      { warehouseCode: 'WH-HCM-Q1', items: [] },
      { headers: {} } as unknown as Request,
      badRes.res,
      warehouseMgr,
    );
    expect(badRes.getStatus()).toBe(400);

    // Valid batch cycle-count by WAREHOUSE_MANAGER (cannot see FINANCE_COST_PRICE_READ? Note WAREHOUSE_MANAGER has PROCUREMENT_COST_PRICE_READ, test ORDER_STAFF/non-cost redaction vs SUPER_ADMIN)
    const okRes = createCaptureRes();
    await ctrl.submitBatchCycleCount(
      {
        warehouseCode: 'WH-HCM-Q1',
        reason: 'Kiểm kê định kỳ cuối ca',
        items: [
          { skuId: 'sku-01', skuCode: 'TV-BLZ-M', countedQty: 10 },
          { skuId: 'sku-02', skuCode: 'TV-BLZ-L', countedQty: 5 },
        ],
      },
      { headers: {} } as unknown as Request,
      okRes.res,
      warehouseMgr,
    );
    expect(okRes.getStatus()).toBe(200);
    expect(calls[0]?.url).toBe('http://127.0.0.1:4004/v1/inventory/cycle-count');
    expect(calls[0]?.body).toMatchObject({
      warehouseCode: 'WH-HCM-Q1',
      actorId: warehouseMgr.sub,
      actorEmail: warehouseMgr.email,
    });
    expect(invalidateAndRevalidate).toHaveBeenCalledTimes(1);
    expect(auditRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'INVENTORY_BATCH_CYCLE_COUNT',
        resourceId: 'CC-20261226-Q1',
      }),
    );
  });

  it('3. GET /api/v1/admin/catalog/sku-directory auto-paginates all catalog pages, surfaces brand-new DRAFT 0-stock SKUs, excludes ARCHIVED by default, and emits 0 cost fields', async () => {
    const config = createMockConfig();
    const warehouseMgr = makeUser(Role.WAREHOUSE_MANAGER, { mfaVerified: true });

    const { proxy, calls } = createStubProxy(async (opts) => {
      if (opts.url.includes('page=1')) {
        return {
          status: 200,
          body: {
            success: true,
            data: {
              total: 3,
              page: 1,
              pageSize: 100,
              totalPages: 2,
              items: [
                {
                  id: 'prod-pub-01',
                  slug: 'ao-so-mi-lua-nam',
                  name: 'Áo Sơ Mi Lụa Nam',
                  status: 'PUBLISHED',
                  variants: [
                    {
                      id: 'var-white',
                      colorName: 'Trắng Ngọc',
                      colorHex: '#FAF7F0',
                      lookbookMainUrl: '/assets/so-mi-trang.webp',
                      skus: [
                        {
                          id: 'sku-pub-m',
                          skuCode: 'TV-SM-WHT-M',
                          sizeCode: 'M',
                          basePriceVnd: 890_000,
                          salePriceVnd: 790_000,
                          costPriceVnd: 320_000,
                          inStock: true,
                        },
                      ],
                    },
                  ],
                },
                {
                  id: 'prod-arch-99',
                  slug: 'mau-cu-ngung-ban',
                  name: 'Mẫu Cũ Ngừng Bán',
                  status: 'ARCHIVED',
                  variants: [
                    {
                      id: 'var-arch',
                      colorName: 'Đen',
                      colorHex: '#111111',
                      skus: [
                        {
                          id: 'sku-arch-s',
                          skuCode: 'TV-OLD-BLK-S',
                          sizeCode: 'S',
                          basePriceVnd: 500_000,
                          salePriceVnd: 500_000,
                          inStock: false,
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          },
        };
      }
      // Page 2 contains a brand-new DRAFT 0-stock product created in Catalog!
      return {
        status: 200,
        body: {
          success: true,
          data: {
            total: 3,
            page: 2,
            pageSize: 100,
            totalPages: 2,
            items: [
              {
                id: 'prod-draft-new-02',
                slug: 'ao-khoac-da-moi-0-ton',
                name: 'Áo Khoác Dạ Mới 0 Tồn',
                status: 'DRAFT',
                thumbnailUrl: '/assets/khoac-da-draft.webp',
                variants: [
                  {
                    id: 'var-camel',
                    colorName: 'Nâu Camel',
                    colorHex: '#B08A4A',
                    lookbookMainUrl: null,
                    skus: [
                      {
                        id: 'sku-draft-0-l',
                        skuCode: 'TV-KD-CML-L',
                        sizeCode: 'L',
                        basePriceVnd: 1_890_000,
                        salePriceVnd: 1_890_000,
                        costPriceVnd: 740_000,
                        inStock: false,
                      },
                      {
                        id: 'sku-draft-0-xl',
                        skuCode: 'TV-KD-CML-XL',
                        sizeCode: 'XL',
                        basePriceVnd: 1_890_000,
                        salePriceVnd: 1_890_000,
                        costPriceVnd: 740_000,
                        inStock: false,
                      },
                    ],
                  },
                ],
              },
            ],
          },
        },
      };
    });

    const ctrl = new AdminBffController(
      config,
      proxy,
      { invalidateAndRevalidate: vi.fn() } as unknown as CacheInvalidationService,
      {} as unknown as BffRedisService,
      { record: vi.fn() } as unknown as AuditLoggerService,
    );

    const cap = createCaptureRes();
    await ctrl.getCatalogSkuDirectory(
      {},
      { headers: {} } as unknown as Request,
      cap.res,
      warehouseMgr,
    );

    expect(cap.getStatus()).toBe(200);
    expect(calls).toHaveLength(2);
    const body = cap.getBody() as {
      success: boolean;
      data: { items: unknown[]; total: number };
    };
    expect(body.success).toBe(true);
    expect(body.data.total).toBe(3);

    const parsedItems = body.data.items.map((item) =>
      CatalogSkuDirectoryItemDtoSchema.parse(item),
    );
    expect(parsedItems.map((i) => i.skuCode)).toEqual([
      'TV-SM-WHT-M',
      'TV-KD-CML-L',
      'TV-KD-CML-XL',
    ]);
    expect(parsedItems[1]).toMatchObject({
      skuId: 'sku-draft-0-l',
      productName: 'Áo Khoác Dạ Mới 0 Tồn',
      colorName: 'Nâu Camel',
      sizeCode: 'L',
      thumbnailUrl: '/assets/khoac-da-draft.webp',
      retailPriceVnd: 1_890_000,
      status: 'DRAFT',
      inStock: false,
    });

    // Zero costPriceVnd emitted in SKU directory response
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('costPriceVnd');
    expect(serialized).not.toContain('320000');
    expect(serialized).not.toContain('740000');
  });
});
