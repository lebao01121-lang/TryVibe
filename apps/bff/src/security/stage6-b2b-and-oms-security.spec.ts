import { HttpException, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  Role,
  STAGE6_RESTRICTED_FIELD_KEYS,
  type JwtAccessPayload,
} from '@atelier/contracts';
import type { Request, Response } from 'express';
import { AdminStage6Controller } from '../admin/admin-stage6.controller';
import type { CacheInvalidationService } from '../common/cache-invalidation.service';
import { HttpProxyService } from '../common/http-proxy.service';
import type { BffRedisService } from '../common/redis.service';
import {
  redactBffLayer5Fields,
  stripPartnerRestrictedFields,
  stripStorefrontSensitiveFields,
} from '../common/sanitize';
import { DEFAULT_CSRF_ORIGINS, type BffConfig } from '../config/env';
import type { AuditLoggerService } from '../security/audit-logger.service';
import type { AuthenticatedRequest } from '../security/auth-types';
import { AdminPortalGuard } from '../security/guards';
import type { JwtVerifierService } from '../security/jwt-verifier.service';
import { TieredRateLimitMiddleware } from '../security/rate-limit.middleware';
import { StorefrontCheckoutController } from '../storefront/storefront-checkout.controller';

const FORBIDDEN_NON_COST_ADMIN_KEY_PATTERN =
  /wac|cogs|landed_?cost|landed_?unit_?cost|allocated_?landed_?cost|margin|gateway_?fee|net_?settled|cost|gross_?profit|import_?duty|shrinkage_?loss|shipping_?subsidy|inventory_?value|total_?value|opening_?value|closing_?value|running_?value|remaining_?value|aging_?value|value_?variance|debit_?offset|balance_?due|total_?return_?value|carrier_?fee_?variance|expected_?fee|actual_?fee|gianhap|gia_nhap/i;

const FORBIDDEN_PARTNER_INTERNAL_KEY_PATTERN =
  /wac|cogs|landed_?cost|landed_?unit_?cost|allocated_?landed_?cost|margin|gateway_?fee|net_?settled|cost_?price|wholesale_?cost|wholesale_?price|unit_?cost_?snapshot|last_?grn_?unit_?cost|effective_?unit_?cost|freight_?cost|packaging_?cost|other_?landed_?cost|gross_?profit|import_?duty|shrinkage_?loss|shipping_?subsidy|inventory_?value|total_?value|opening_?value|closing_?value|running_?value|remaining_?value|aging_?value|value_?variance|carrier_?fee_?variance|expected_?fee|actual_?fee|sale_?price|retail_?price|gianhap|gia_nhap/i;

function findKeyHits(value: unknown, pattern: RegExp, path = ''): string[] {
  if (value === null || value === undefined || typeof value !== 'object') {
    return [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item, idx) => findKeyHits(item, pattern, `${path}[${idx}]`));
  }
  const hits: string[] = [];
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const nextPath = path ? `${path}.${key}` : key;
    if (pattern.test(key)) {
      hits.push(nextPath);
    }
    hits.push(...findKeyHits(entry, pattern, nextPath));
  }
  return hits;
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
    permissions: [],
    supplierId: role === Role.SUPPLIER ? 'sup-alpha' : null,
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

function createMockReq(headers: Record<string, string> = {}): Request {
  return {
    headers,
    ip: '127.0.0.1',
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as Request;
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

const STAGE6_LEAKY_PAYLOAD: Record<string, unknown> = {
  id: 'rec-s6-001',
  orderCode: 'TX-20261201-S6',
  status: 'SHIPPED',
  warehouseCode: 'HN_ATELIER',
  carrier: 'VIETTEL_POST',
  trackingCode: 'VTP-2026-9988',
  // Stage 5 + Stage 6 restricted fields (both snake_case and camelCase)
  weightedAvgCostVnd: 820_000,
  weighted_avg_cost_vnd: 820_000,
  landedUnitCostVnd: 845_000,
  allocatedLandedCostVnd: 25_000,
  allocated_landed_cost_vnd: 25_000,
  unitCostSnapshotVnd: 845_000,
  cogsTotalVnd: 1_690_000,
  grossMarginPct: 54.2,
  contributionMarginVnd: 1_900_000,
  gatewayFeeVnd: 32_000,
  netSettledVnd: 3_568_000,
  debitOffsetVnd: 450_000,
  debit_offset_vnd: 450_000,
  balanceDueVnd: 7_550_000,
  balance_due_vnd: 7_550_000,
  baseUnitCostVnd: 790_000,
  base_unit_cost_vnd: 790_000,
  totalReturnValueVnd: 450_000,
  total_return_value_vnd: 450_000,
  carrierFeeVarianceVnd: -12_000,
  carrier_fee_variance_vnd: -12_000,
  expectedFeeVnd: 35_000,
  expected_fee_vnd: 35_000,
  actualFeeVnd: 47_000,
  actual_fee_vnd: 47_000,
};

describe('Stage 6 DoD #5 — BFF Security, OMS RBAC & Layer-5 Redaction', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('enforces Stage 6 Layer-5 redaction (0 cost/WAC/margin/carrier_fee_variance fields) for ORDER_STAFF on OMS & Transfer routes, and preserves binary AWB PDF & QR SVG', async () => {
    expect(STAGE6_RESTRICTED_FIELD_KEYS.length).toBeGreaterThanOrEqual(14);

    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const cacheInv = {
      invalidateAndRevalidate: vi.fn(async () => ({
        revalidated: true,
        deletedKeys: 1,
        tags: [],
        paths: [],
      })),
    } as unknown as CacheInvalidationService;
    const audit = { record: vi.fn() } as unknown as AuditLoggerService;

    const adminS6Ctrl = new AdminStage6Controller(config, proxy, cacheInv, audit);

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/label-pdf')) {
        const pdfBuf = Buffer.from('%PDF-1.4\n%Atelier AWB\n%%EOF\n', 'binary');
        return new Response(pdfBuf, {
          status: 200,
          headers: {
            'content-type': 'application/pdf',
            'content-disposition': 'inline; filename="awb-VTP-2026.pdf"',
          },
        });
      }
      if (url.includes('/qr-svg')) {
        return new Response('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 29 29"></svg>', {
          status: 200,
          headers: { 'content-type': 'image/svg+xml' },
        });
      }
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            ...STAGE6_LEAKY_PAYLOAD,
            items: [{ ...STAGE6_LEAKY_PAYLOAD }],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const orderStaff = makeUser(Role.ORDER_STAFF, { mfaVerified: false });
    const superAdmin = makeUser(Role.SUPER_ADMIN, { mfaVerified: true });

    // All OMS & Warehouse Transfer routes for ORDER_STAFF -> ZERO restricted fields!
    const checks: Array<() => Promise<{ getStatus: () => number; getBody: () => unknown }>> = [
      async () => {
        const cap = createCaptureRes();
        await adminS6Ctrl.createAdminOrder({ orderChannel: 'SHOWROOM_POS' }, createMockReq(), cap.res, orderStaff);
        return cap;
      },
      async () => {
        const cap = createCaptureRes();
        await adminS6Ctrl.editAdminOrder('TX-20261201-S6', { reason: 'Fix phone' }, createMockReq(), cap.res, orderStaff);
        return cap;
      },
      async () => {
        const cap = createCaptureRes();
        await adminS6Ctrl.getOrderEditHistory('TX-20261201-S6', createMockReq(), cap.res, orderStaff);
        return cap;
      },
      async () => {
        const cap = createCaptureRes();
        await adminS6Ctrl.cancelOrderItemAdmin('TX-20261201-S6', 'item-1', { reason: 'Out of size' }, createMockReq(), cap.res, orderStaff);
        return cap;
      },
      async () => {
        const cap = createCaptureRes();
        await adminS6Ctrl.splitOrderShipments('TX-20261201-S6', { autoSplitByWarehouse: true }, createMockReq(), cap.res, orderStaff);
        return cap;
      },
      async () => {
        const cap = createCaptureRes();
        await adminS6Ctrl.getOrderPickingList('TX-20261201-S6', createMockReq(), cap.res, orderStaff);
        return cap;
      },
      async () => {
        const cap = createCaptureRes();
        await adminS6Ctrl.createRmaReplacementOrder('rma-1', {}, createMockReq(), cap.res, orderStaff);
        return cap;
      },
      async () => {
        const cap = createCaptureRes();
        await adminS6Ctrl.listWarehouseTransferOrders({}, createMockReq(), cap.res, orderStaff);
        return cap;
      },
      async () => {
        const cap = createCaptureRes();
        await adminS6Ctrl.getWarehouseTransferOrderById('trf-1', createMockReq(), cap.res, orderStaff);
        return cap;
      },
    ];

    for (const runCheck of checks) {
      const cap = await runCheck();
      expect(cap.getStatus()).toBe(200);
      expect(findKeyHits(cap.getBody(), FORBIDDEN_NON_COST_ADMIN_KEY_PATTERN)).toEqual([]);
      expect((cap.getBody() as { data: { orderCode: string } }).data.orderCode).toBe('TX-20261201-S6');
    }

    // SUPER_ADMIN calling COD settlements & Transfer orders retains authorized financial fields
    const adminCodCap = createCaptureRes();
    await adminS6Ctrl.listCodSettlements({}, createMockReq(), adminCodCap.res, superAdmin);
    expect(adminCodCap.getStatus()).toBe(200);
    const adminCodData = (adminCodCap.getBody() as { data: Record<string, unknown> }).data;
    expect(adminCodData.carrierFeeVarianceVnd).toBe(-12_000);
    expect(adminCodData.expectedFeeVnd).toBe(35_000);
    expect(adminCodData.actualFeeVnd).toBe(47_000);

    // Binary AWB PDF & QR SVG stream intact
    const pdfCap = createCaptureRes();
    await adminS6Ctrl.getShipmentLabelPdf('ship-1', createMockReq(), pdfCap.res, orderStaff);
    expect(pdfCap.getStatus()).toBe(200);
    expect(pdfCap.getContentType()).toBe('application/pdf');
    expect(Buffer.isBuffer(pdfCap.getBody())).toBe(true);
    expect((pdfCap.getBody() as Buffer).subarray(0, 5).toString('ascii')).toBe('%PDF-');

    const svgCap = createCaptureRes();
    await adminS6Ctrl.getShipmentQrSvg('ship-1', {}, createMockReq(), svgCap.res, orderStaff);
    expect(svgCap.getStatus()).toBe(200);
    expect(svgCap.getContentType()).toBe('image/svg+xml');
    expect(String(svgCap.getBody())).toContain('<svg');
  });

  it('enforces Stage 6 RBAC permissions on AdminPortalGuard via Reflector', () => {
    const config = createMockBffConfig();
    const reflector = new Reflector();
    const adminGuard = new AdminPortalGuard(reflector, config);

    const orderStaff = makeUser(Role.ORDER_STAFF, { mfaVerified: false });
    const warehouseMgr = makeUser(Role.WAREHOUSE_MANAGER, { mfaVerified: true });
    const superAdmin = makeUser(Role.SUPER_ADMIN, { mfaVerified: true });

    // ORDER_STAFF allowed POS create & pre-pack edit, blocked on COD reconcile & B2B RFQ/3-way/RTV
    expect(
      adminGuard.canActivate(
        createGuardContext(
          orderStaff,
          AdminStage6Controller.prototype.createAdminOrder as (...args: unknown[]) => unknown,
          AdminStage6Controller,
        ),
      ),
    ).toBe(true);
    expect(
      adminGuard.canActivate(
        createGuardContext(
          orderStaff,
          AdminStage6Controller.prototype.editAdminOrder as (...args: unknown[]) => unknown,
          AdminStage6Controller,
        ),
      ),
    ).toBe(true);
    expect(() =>
      adminGuard.canActivate(
        createGuardContext(
          orderStaff,
          AdminStage6Controller.prototype.importCodSettlement as (...args: unknown[]) => unknown,
          AdminStage6Controller,
        ),
      ),
    ).toThrow(HttpException);
    expect(() =>
      adminGuard.canActivate(
        createGuardContext(
          orderStaff,
          AdminStage6Controller.prototype.createRfq as (...args: unknown[]) => unknown,
          AdminStage6Controller,
        ),
      ),
    ).toThrow(HttpException);

    // WAREHOUSE_MANAGER allowed B2B RFQ / 3-Way Match / RTV, blocked on COD reconcile
    expect(
      adminGuard.canActivate(
        createGuardContext(
          warehouseMgr,
          AdminStage6Controller.prototype.createRfq as (...args: unknown[]) => unknown,
          AdminStage6Controller,
        ),
      ),
    ).toBe(true);
    expect(
      adminGuard.canActivate(
        createGuardContext(
          warehouseMgr,
          AdminStage6Controller.prototype.matchSupplierInvoice3Way as (...args: unknown[]) => unknown,
          AdminStage6Controller,
        ),
      ),
    ).toBe(true);
    expect(
      adminGuard.canActivate(
        createGuardContext(
          warehouseMgr,
          AdminStage6Controller.prototype.createRtv as (...args: unknown[]) => unknown,
          AdminStage6Controller,
        ),
      ),
    ).toBe(true);
    expect(() =>
      adminGuard.canActivate(
        createGuardContext(
          warehouseMgr,
          AdminStage6Controller.prototype.importCodSettlement as (...args: unknown[]) => unknown,
          AdminStage6Controller,
        ),
      ),
    ).toThrow(HttpException);

    // SUPER_ADMIN allowed COD reconcile
    expect(
      adminGuard.canActivate(
        createGuardContext(
          superAdmin,
          AdminStage6Controller.prototype.importCodSettlement as (...args: unknown[]) => unknown,
          AdminStage6Controller,
        ),
      ),
    ).toBe(true);
  });

  it('strips all cost/margin/supplier fields on Storefront public order lookup, preserves masked PII & split shipments, and enforces rate limit (429)', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const jwtVerifier = {
      verifyRequestOptional: vi.fn(async () => null),
    } as unknown as JwtVerifierService;
    const storefrontCtrl = new StorefrontCheckoutController(config, proxy, jwtVerifier);

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          success: true,
          data: {
            ...STAGE6_LEAKY_PAYLOAD,
            supplierId: 'sup-alpha',
            maskedRecipientName: 'Ng*** An',
            maskedPhone: '090***678',
            maskedEmail: 'cu***@atelier.local',
            maskedAddress: '18 H***, Hoàn Kiếm, Hà Nội',
            replacementOrderCode: 'ORD-EX-2026001',
            shipments: [
              {
                id: 'ship-hn',
                carrier: 'VIETTEL_POST',
                trackingCode: 'VTP-HN-001',
                status: 'IN_TRANSIT',
                warehouseLabel: 'HN_ATELIER',
                carrierFeeVarianceVnd: -8_000,
                trackingEvents: [
                  {
                    status: 'IN_TRANSIT',
                    description: 'Đang trung chuyển tại bưu cục Hà Nội',
                    occurredAt: '2026-12-01T12:00:00.000Z',
                  },
                ],
                updatedAt: '2026-12-01T12:00:00.000Z',
              },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    const lookupCap = createCaptureRes();
    await storefrontCtrl.lookupPublicOrder(
      { orderCode: 'TX-20261201-S6', phone: '0901234678' },
      createMockReq() as AuthenticatedRequest,
      lookupCap.res,
    );

    expect(lookupCap.getStatus()).toBe(200);
    expect(lookupCap.getHeaders()['cache-control']).toBe('no-store');
    expect(findKeyHits(lookupCap.getBody(), FORBIDDEN_NON_COST_ADMIN_KEY_PATTERN)).toEqual([]);

    const data = (lookupCap.getBody() as { data: Record<string, unknown> }).data;
    expect('supplierId' in data).toBe(false);
    expect(data.maskedPhone).toBe('090***678');
    expect(data.maskedEmail).toBe('cu***@atelier.local');
    expect(data.replacementOrderCode).toBe('ORD-EX-2026001');
    expect(Array.isArray(data.shipments)).toBe(true);

    // Confirm helpers directly strip Stage 6 fields for CUSTOMER / Storefront and allow own B2B commercial keys for Partner
    expect(
      findKeyHits(redactBffLayer5Fields(STAGE6_LEAKY_PAYLOAD, [Role.CUSTOMER]), FORBIDDEN_NON_COST_ADMIN_KEY_PATTERN),
    ).toEqual([]);
    expect(
      findKeyHits(stripStorefrontSensitiveFields(STAGE6_LEAKY_PAYLOAD), FORBIDDEN_NON_COST_ADMIN_KEY_PATTERN),
    ).toEqual([]);
    expect(
      findKeyHits(stripPartnerRestrictedFields(STAGE6_LEAKY_PAYLOAD), FORBIDDEN_PARTNER_INTERNAL_KEY_PATTERN),
    ).toEqual([]);

    // Verify public order lookup rate limit (30 req/min -> 31st returns 429)
    const mockRedis = {
      incrWithTtlSafe: vi.fn(async () => null),
      getSafe: vi.fn(async () => null),
    } as unknown as BffRedisService;
    const rateLimiter = new TieredRateLimitMiddleware(config, mockRedis);

    let lastStatus = 200;
    for (let i = 1; i <= 31; i += 1) {
      const cap = createCaptureRes();
      const next = vi.fn();
      await rateLimiter.use(
        {
          method: 'GET',
          originalUrl: '/bff/v1/storefront/orders/lookup?orderCode=TX-1&phone=0901234567',
          url: '/bff/v1/storefront/orders/lookup?orderCode=TX-1&phone=0901234567',
          headers: {},
          ip: '198.51.100.77',
        } as unknown as Request,
        cap.res,
        next,
      );
      lastStatus = cap.getStatus();
      if (i <= 30) {
        expect(next).toHaveBeenCalledTimes(1);
      } else {
        expect(next).not.toHaveBeenCalled();
      }
    }
    expect(lastStatus).toBe(429);
  });
});
