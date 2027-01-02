import 'reflect-metadata';
import { type ExecutionContext, HttpException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import {
  PaymentMethod,
  RmaReasonCode,
  RmaType,
  Role,
  ROLE_PERMISSIONS,
  type JwtAccessPayload,
} from '@atelier/contracts';
import { AdminBffController } from '../admin/admin-bff.controller';
import { AdminPhase5Controller } from '../admin/admin-phase5.controller';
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
import type { AuthenticatedRequest } from './auth-types';
import { AdminPortalGuard } from './guards';
import type { JwtVerifierService } from './jwt-verifier.service';
import { O2OShowroomBffController } from '../storefront/o2o-showroom-bff.controller';
import { StorefrontCheckoutController } from '../storefront/storefront-checkout.controller';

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
    revalidateSecret: 'reval-secret-phase-b',
    internalServiceSecret: 'internal-secret-phase-b-2026',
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
        headers: { 'x-correlation-id': 'corr-phase-b' },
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
    type: vi.fn().mockReturnThis(),
  } as unknown as Response;
  return {
    res,
    getStatus: () => statusCode,
    getBody: () => jsonBody,
    getHeader: (k: string) => headers[k.toLowerCase()],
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

describe('Phase B BFF — OMS COD Confirm, O2O POS Loop-Closure, 365d WARRANTY_REPAIR & >200 Tax Badge Enrichment', () => {
  it('1. POST /api/v1/admin/orders/:code/confirm-cod enforces ORDER_MANAGE RBAC, validates schema, audits, masks ORDER_STAFF PII & scrubs Layer-5 cost fields', async () => {
    const config = createMockConfig();
    const adminGuard = new AdminPortalGuard(new Reflector(), config);
    const orderStaff = makeUser(Role.ORDER_STAFF, { mfaVerified: false });
    const superAdmin = makeUser(Role.SUPER_ADMIN, { mfaVerified: true });
    const catalogOp = makeUser(Role.CATALOG_AI_OPERATOR, { mfaVerified: false });
    const warehouseMgr = makeUser(Role.WAREHOUSE_MANAGER, { mfaVerified: true });

    expect(
      adminGuard.canActivate(
        createGuardContext(
          orderStaff,
          AdminStage6Controller.prototype.confirmCodOrder as unknown as (...args: never[]) => unknown,
          AdminStage6Controller as unknown as new (...args: never[]) => unknown,
        ),
      ),
    ).toBe(true);
    expect(
      adminGuard.canActivate(
        createGuardContext(
          superAdmin,
          AdminStage6Controller.prototype.confirmCodOrder as unknown as (...args: never[]) => unknown,
          AdminStage6Controller as unknown as new (...args: never[]) => unknown,
        ),
      ),
    ).toBe(true);
    for (const blocked of [catalogOp, warehouseMgr]) {
      expect(() =>
        adminGuard.canActivate(
          createGuardContext(
            blocked,
            AdminStage6Controller.prototype.confirmCodOrder as unknown as (...args: never[]) => unknown,
            AdminStage6Controller as unknown as new (...args: never[]) => unknown,
          ),
        ),
      ).toThrow(HttpException);
    }

    const auditRecord = vi.fn(async () => 'audit-cod-1');
    const { proxy, calls } = createStubProxy(async () => ({
      status: 200,
      body: {
        success: true,
        data: {
          id: 'ord-cod-01',
          orderCode: 'ORD-2026-COD01',
          status: 'CONFIRMED',
          paymentMethod: 'COD',
          codConfirmedAt: '2026-12-26T13:00:00.000Z',
          codConfirmedBy: orderStaff.email,
          customerPhone: '0912345678',
          unitCostSnapshotVnd: 450_000,
          weightedAvgCostVnd: 450_000,
        },
      },
    }));
    const ctrl = new AdminStage6Controller(
      config,
      proxy,
      { invalidateAndRevalidate: vi.fn() } as unknown as CacheInvalidationService,
      { record: auditRecord } as unknown as AuditLoggerService,
    );

    // Invalid schema (note > 500 chars) -> 400
    const badRes = createCaptureRes();
    await ctrl.confirmCodOrder(
      'ORD-2026-COD01',
      { note: 'x'.repeat(505) },
      { headers: {} } as unknown as Request,
      badRes.res,
      orderStaff,
    );
    expect(badRes.getStatus()).toBe(400);

    // Valid COD confirmation
    const okRes = createCaptureRes();
    await ctrl.confirmCodOrder(
      'ORD-2026-COD01',
      { note: 'Đã gọi khách xác nhận địa chỉ giao hàng' },
      { headers: {} } as unknown as Request,
      okRes.res,
      orderStaff,
    );
    expect(okRes.getStatus()).toBe(200);
    expect(calls[0]?.url).toBe(
      'http://127.0.0.1:4006/v1/orders/admin/ORD-2026-COD01/confirm-cod',
    );
    expect(auditRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'ADMIN_ORDER_COD_CONFIRMED',
        resourceId: 'ORD-2026-COD01',
      }),
    );

    const bodyData = (okRes.getBody() as { data: Record<string, unknown> }).data;
    expect(bodyData.codConfirmedAt).toBe('2026-12-26T13:00:00.000Z');
    expect(bodyData.customerPhone).toBe('091****678');
    expect(JSON.stringify(bodyData)).not.toContain('450000');
  });

  it('2. POST /api/v1/admin/o2o/reservations/:orderCode/complete-pos & /release enforce RBAC+2FA, validate paymentMethod, invalidate cache, audit, and fallback across internal O2O paths', async () => {
    const config = createMockConfig();
    const orderStaff = makeUser(Role.ORDER_STAFF, { mfaVerified: false });
    const catalogOp = makeUser(Role.CATALOG_AI_OPERATOR, { mfaVerified: false });
    const superAdminNoMfa = makeUser(Role.SUPER_ADMIN, { mfaVerified: false });

    const invalidateAndRevalidate = vi.fn(async () => ({
      redisDeletedKeys: 3,
      revalidatedPaths: ['/', '/bo-suu-tap'],
      revalidatedTags: ['storefront', 'products', 'rack'],
      revalidateOk: true,
    }));
    const auditRecord = vi.fn(async () => 'audit-o2o-1');

    const { proxy, calls } = createStubProxy(async (opts) => {
      // Simulate order-rma mounting under /internal/reservations/in-store/* while /internal/showrooms/* returns Nest route-404
      if (opts.url.includes('/internal/showrooms/reservations/')) {
        return {
          status: 404,
          ok: false,
          body: { statusCode: 404, message: 'Cannot POST /internal/showrooms/...', error: 'Not Found' },
        };
      }
      return {
        status: 200,
        body: {
          success: true,
          data: {
            orderCode: 'O2O-20261226-001',
            status: opts.url.endsWith('/complete-pos') ? 'COMPLETED' : 'CANCELLED',
            unitCostSnapshotVnd: 390_000,
          },
        },
      };
    });

    const ctrl = new O2OShowroomBffController(
      config,
      proxy,
      { verifyRequestOptional: vi.fn() } as unknown as JwtVerifierService,
      { record: auditRecord } as unknown as AuditLoggerService,
      { invalidateAndRevalidate } as unknown as CacheInvalidationService,
    );

    // RBAC & 2FA rejection for CATALOG_AI_OPERATOR and SUPER_ADMIN without MFA
    for (const denied of [catalogOp, superAdminNoMfa]) {
      await expect(
        ctrl.completePosAdminReservation(
          'O2O-20261226-001',
          { paymentMethod: PaymentMethod.CASH },
          { headers: {} } as unknown as AuthenticatedRequest,
          createCaptureRes().res,
          denied,
        ),
      ).rejects.toMatchObject({ status: 403 });
    }

    // Invalid paymentMethod (COD not allowed for counter POS!) -> 400
    const badPosRes = createCaptureRes();
    await ctrl.completePosAdminReservation(
      'O2O-20261226-001',
      { paymentMethod: 'COD' },
      { headers: {} } as unknown as AuthenticatedRequest,
      badPosRes.res,
      orderStaff,
    );
    expect(badPosRes.getStatus()).toBe(400);

    // Valid complete-pos (VIETQR) -> route-404 fallback succeeds, cache invalidated, audit recorded, Layer-5 scrubbed
    const posRes = createCaptureRes();
    await ctrl.completePosAdminReservation(
      'O2O-20261226-001',
      { paymentMethod: PaymentMethod.VIETQR, note: 'Khách thanh toán QR tại quầy Q1' },
      { headers: {} } as unknown as AuthenticatedRequest,
      posRes.res,
      orderStaff,
    );
    expect(posRes.getStatus()).toBe(200);
    expect(calls.some((c) => c.url.endsWith('/internal/reservations/in-store/O2O-20261226-001/complete-pos'))).toBe(true);
    expect(invalidateAndRevalidate).toHaveBeenCalledTimes(1);
    expect(auditRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'O2O_RESERVATION_COMPLETED_POS',
        resourceId: 'O2O-20261226-001',
      }),
    );
    expect(JSON.stringify(posRes.getBody())).not.toContain('390000');

    // Valid release -> cache invalidated, audit recorded
    const relRes = createCaptureRes();
    await ctrl.releaseAdminReservation(
      'O2O-20261226-001',
      { reason: 'Khách đã thử đồ tại phòng thử nhưng không lấy' },
      { headers: {} } as unknown as AuthenticatedRequest,
      relRes.res,
      orderStaff,
    );
    expect(relRes.getStatus()).toBe(200);
    expect(invalidateAndRevalidate).toHaveBeenCalledTimes(2);
    expect(auditRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'O2O_RESERVATION_RELEASED',
        resourceId: 'O2O-20261226-001',
      }),
    );
  });

  it('3. forwards WARRANTY_REPAIR, returnTrackingNumber & returnCarrierCode cleanly across Admin & Storefront RMA endpoints', async () => {
    const config = createMockConfig();
    const orderStaff = makeUser(Role.ORDER_STAFF, { mfaVerified: false });
    const customer = makeUser(Role.CUSTOMER, { sub: '11111111-1111-4111-8111-111111111111', mfaVerified: false });

    const { proxy, calls } = createStubProxy(async (opts) => ({
      status: opts.method === 'POST' && opts.url.endsWith('/rma') ? 201 : 200,
      body: {
        success: true,
        data: {
          id: 'rma-war-01',
          rmaCode: 'RMA-2026-WAR01',
          type: RmaType.WARRANTY_REPAIR,
          returnTrackingNumber: 'GHN-RET-8899',
          returnCarrierCode: 'GHN',
        },
      },
    }));

    const phase5Ctrl = new AdminPhase5Controller(
      config,
      proxy,
      { invalidateAndRevalidate: vi.fn() } as unknown as CacheInvalidationService,
      {} as unknown as BffRedisService,
      { record: vi.fn() } as unknown as AuditLoggerService,
    );

    // Admin listRmas maps ?type=WARRANTY_REPAIR -> ?rmaType=WARRANTY_REPAIR
    await phase5Ctrl.listRmas(
      { type: RmaType.WARRANTY_REPAIR },
      { headers: {} } as unknown as Request,
      createCaptureRes().res,
      orderStaff,
    );
    expect(calls[0]?.url).toContain('rmaType=WARRANTY_REPAIR');

    // Admin createAdminOrderRma with WARRANTY_REPAIR + returnTrackingNumber + returnCarrierCode
    const createAdminRes = createCaptureRes();
    await phase5Ctrl.createAdminOrderRma(
      'ORD-2026-0055',
      {
        orderItemId: 'oi-55-1',
        qty: 1,
        type: RmaType.WARRANTY_REPAIR,
        reasonCode: RmaReasonCode.LOI_SAN_XUAT,
        customerNote: 'Bảo hành đường khóa kéo trong hạn 365 ngày',
        returnTrackingNumber: 'GHN-RET-8899',
        returnCarrierCode: 'GHN',
      },
      { headers: {} } as unknown as Request,
      createAdminRes.res,
      orderStaff,
    );
    expect(createAdminRes.getStatus()).toBe(201);
    expect(calls[1]?.extraHeaders?.['x-portal-scope']).toBe('ADMIN_PORTAL');
    expect(calls[1]?.body).toMatchObject({
      type: RmaType.WARRANTY_REPAIR,
      returnTrackingNumber: 'GHN-RET-8899',
      returnTrackingCode: 'GHN-RET-8899',
      returnCarrierCode: 'GHN',
    });

    // Admin approveRma & completeRmaQc forward returnTrackingNumber + returnCarrierCode
    await phase5Ctrl.approveRma(
      'rma-war-01',
      { returnTrackingNumber: 'GHTK-RET-1122', returnCarrierCode: 'GHTK' },
      { headers: {} } as unknown as Request,
      createCaptureRes().res,
      orderStaff,
    );
    expect(calls[2]?.body).toMatchObject({
      returnTrackingNumber: 'GHTK-RET-1122',
      returnTrackingCode: 'GHTK-RET-1122',
      returnCarrierCode: 'GHTK',
    });

    // Storefront createOrderRma accepts WARRANTY_REPAIR & rejects unknown RmaType with 400
    const sfCtrl = new StorefrontCheckoutController(
      config,
      proxy,
      { verifyRequestOptional: vi.fn(async () => customer) } as unknown as JwtVerifierService,
    );
    const badSfRes = createCaptureRes();
    await sfCtrl.createOrderRma(
      'ORD-2026-0055',
      { type: 'INVALID_RMA_KIND' },
      { headers: {} } as unknown as AuthenticatedRequest,
      badSfRes.res,
      customer,
    );
    expect(badSfRes.getStatus()).toBe(400);

    const okSfRes = createCaptureRes();
    await sfCtrl.createOrderRma(
      'ORD-2026-0055',
      {
        orderItemId: 'oi-55-1',
        type: RmaType.WARRANTY_REPAIR,
        reasonCode: RmaReasonCode.LOI_SAN_XUAT,
        returnTrackingNumber: 'VTP-RET-7788',
        returnCarrierCode: 'VIETTEL_POST',
      },
      { headers: {} } as unknown as AuthenticatedRequest,
      okSfRes.res,
      customer,
    );
    expect(okSfRes.getStatus()).toBe(201);
    expect(calls[3]?.body).toMatchObject({
      type: RmaType.WARRANTY_REPAIR,
      returnTrackingNumber: 'VTP-RET-7788',
      returnCarrierCode: 'VIETTEL_POST',
    });
  });

  it('4. enriches GET /api/v1/admin/orders & GET /api/v1/admin/orders/:code with hasSoftReceipt & einvoiceStatus via O(1) /by-order/:code lookups (0 limit=200 truncation even on orders #205+)', async () => {
    const config = createMockConfig();
    const superAdmin = makeUser(Role.SUPER_ADMIN, { mfaVerified: true });

    const { proxy } = createStubProxy(async (opts) => {
      if (opts.url.includes('/v1/admin/orders')) {
        return {
          status: 200,
          body: {
            success: true,
            data: {
              items: [
                {
                  id: 'ord-001',
                  orderCode: 'ORD-2026-0001',
                  status: 'COMPLETED',
                  createdAt: '2026-12-20T08:00:00.000Z',
                  items: [{ id: 'oi-1', supplierBatchCode: 'LOT-SILK-2612A' }],
                },
                {
                  id: 'ord-205',
                  orderCode: 'ORD-2026-0205',
                  status: 'DELIVERED',
                  createdAt: '2026-11-01T08:00:00.000Z',
                  items: [{ id: 'oi-205', supplierBatchCode: 'LOT-WOOL-2611B' }],
                },
              ],
              total: 250,
            },
          },
        };
      }
      if (opts.url.includes('/v1/orders/ORD-2026-0205')) {
        return {
          status: 200,
          body: {
            success: true,
            data: {
              id: 'ord-205',
              orderCode: 'ORD-2026-0205',
              status: 'DELIVERED',
            },
          },
        };
      }
      if (opts.url.endsWith('/v1/receipts/by-order/ORD-2026-0001')) {
        return {
          status: 200,
          body: {
            success: true,
            data: [{ id: 'rcp-001', orderCode: 'ORD-2026-0001', receiptNumber: 'BL-2026-0001' }],
          },
        };
      }
      if (opts.url.endsWith('/v1/einvoices/by-order/ORD-2026-0001')) {
        return {
          status: 200,
          body: {
            success: true,
            data: [
              {
                id: 'einv-001',
                orderCode: 'ORD-2026-0001',
                symbol: '1C26TTR',
                invoiceNumber: '0000001',
                status: 'ISSUED_CQT_GRANTED',
              },
            ],
          },
        };
      }
      if (opts.url.endsWith('/v1/receipts/by-order/ORD-2026-0205')) {
        return {
          status: 200,
          body: {
            success: true,
            data: [{ id: 'rcp-205', orderCode: 'ORD-2026-0205', receiptNumber: 'BL-2026-0205' }],
          },
        };
      }
      if (opts.url.endsWith('/v1/einvoices/by-order/ORD-2026-0205')) {
        return {
          status: 200,
          body: {
            success: true,
            data: [
              {
                id: 'einv-205-cancelled',
                orderCode: 'ORD-2026-0205',
                symbol: '1C26TTR',
                invoiceNumber: '0000204',
                status: 'CANCELLED',
              },
              {
                id: 'einv-205-active',
                orderCode: 'ORD-2026-0205',
                symbol: '1C26TTR',
                invoiceNumber: '0000205',
                status: 'ISSUED_CQT_GRANTED',
              },
            ],
          },
        };
      }
      return { status: 404, ok: false, body: { success: false } };
    });

    const phase5Ctrl = new AdminPhase5Controller(
      config,
      proxy,
      { invalidateAndRevalidate: vi.fn() } as unknown as CacheInvalidationService,
      {} as unknown as BffRedisService,
      { record: vi.fn() } as unknown as AuditLoggerService,
    );

    const listCap = createCaptureRes();
    await phase5Ctrl.listOrders({}, { headers: {} } as unknown as Request, listCap.res, superAdmin);
    const rows = (
      listCap.getBody() as { data: { items: Array<Record<string, unknown>> } }
    ).data.items;
    expect(rows[0]).toMatchObject({
      orderCode: 'ORD-2026-0001',
      hasSoftReceipt: true,
      receiptNumber: 'BL-2026-0001',
      einvoiceStatus: 'ISSUED_CQT_GRANTED',
      einvoiceNumber: '1C26TTR-0000001',
    });
    // Order #205 (>200 cap) STILL gets exact soft receipt + active e-invoice badge & preserves supplierBatchCode!
    expect(rows[1]).toMatchObject({
      orderCode: 'ORD-2026-0205',
      hasSoftReceipt: true,
      receiptNumber: 'BL-2026-0205',
      einvoiceStatus: 'ISSUED_CQT_GRANTED',
      einvoiceNumber: '1C26TTR-0000205',
    });
    expect((rows[1]?.items as Array<Record<string, unknown>>)[0]?.supplierBatchCode).toBe(
      'LOT-WOOL-2611B',
    );

    // Single order detail GET /api/v1/admin/orders/:code also enriches tax badges
    const adminBffCtrl = new AdminBffController(
      config,
      proxy,
      { invalidateAndRevalidate: vi.fn() } as unknown as CacheInvalidationService,
      {} as unknown as BffRedisService,
      { record: vi.fn() } as unknown as AuditLoggerService,
    );
    const detailCap = createCaptureRes();
    await adminBffCtrl.getAdminOrderDetail(
      'ORD-2026-0205',
      { headers: {} } as unknown as Request,
      detailCap.res,
      superAdmin,
    );
    expect((detailCap.getBody() as { data: Record<string, unknown> }).data).toMatchObject({
      orderCode: 'ORD-2026-0205',
      hasSoftReceipt: true,
      receiptNumber: 'BL-2026-0205',
      einvoiceStatus: 'ISSUED_CQT_GRANTED',
      einvoiceNumber: '1C26TTR-0000205',
    });
  });
});
