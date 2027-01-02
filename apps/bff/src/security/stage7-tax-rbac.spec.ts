import { HttpException, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BuyerVatType,
  EInvoiceKind,
  EInvoiceStatus,
  Permission,
  ReceiptType,
  Role,
  ROLE_PERMISSIONS,
  type JwtAccessPayload,
} from '@atelier/contracts';
import type { Request, Response } from 'express';
import { AdminStage7TaxController } from '../admin/admin-stage7-tax.controller';
import { HttpProxyService } from '../common/http-proxy.service';
import type { BffRedisService } from '../common/redis.service';
import { DEFAULT_CSRF_ORIGINS, type BffConfig } from '../config/env';
import type { AuditLoggerService } from './audit-logger.service';
import type { AuthenticatedRequest } from './auth-types';
import { AdminPortalGuard } from './guards';
import type { JwtVerifierService } from './jwt-verifier.service';
import { TieredRateLimitMiddleware } from './rate-limit.middleware';
import {
  CustomerStage7TaxController,
  StorefrontStage7TaxController,
} from '../storefront/storefront-stage7-tax.controller';

const FORBIDDEN_LAYER5_KEY_PATTERN =
  /wac|cogs|landed_?cost|landed_?unit_?cost|allocated_?landed_?cost|margin|gateway_?fee|net_?settled|cost_?price|unit_?cost|gross_?profit|import_?duty|shrinkage_?loss|shipping_?subsidy|inventory_?value|carrier_?fee_?variance|gianhap|gia_nhap/i;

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
    permissions: [...(ROLE_PERMISSIONS[role] ?? [])],
    supplierId: null,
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

function createMockReq(headers: Record<string, string> = {}): AuthenticatedRequest {
  return {
    headers: { ...headers },
    ip: '127.0.0.1',
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as AuthenticatedRequest;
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

const LEAKY_EINVOICE_ROW = {
  id: 'einv-001',
  orderId: 'ord-001',
  orderCode: 'TX-20261201-001',
  invoiceKind: EInvoiceKind.ORIGINAL,
  formCode: '1',
  symbol: '1C26TTR',
  invoiceNumber: '00000001',
  status: EInvoiceStatus.CQT_SIGNED,
  buyerType: BuyerVatType.CORPORATE,
  buyerTaxCode: '0109998888',
  buyerCompanyName: 'Công ty TNHH Thời Trang Việt Nam',
  subtotalBeforeVatVnd: 2_500_000,
  vatRatePct: 8,
  vatAmountVnd: 200_000,
  grandTotalVnd: 2_700_000,
  cqtCode: 'M1-26-ABCD1234-00000001',
  lookupCode: 'TV26LOOKUP01',
  // Synthetic Layer-5 restricted keys that MUST be redacted for ORDER_STAFF!
  weightedAvgCostVnd: 890_000,
  weighted_avg_cost_vnd: 890_000,
  cogsTotalVnd: 890_000,
  grossMarginPct: 67.0,
  gross_margin_vnd: 1_610_000,
  gatewayFeeVnd: 27_000,
  netSettledVnd: 2_673_000,
  unitCostSnapshotVnd: 890_000,
};

const LEAKY_RECEIPT_ROW = {
  id: 'rcpt-001',
  receiptNumber: 'BL-2026-000001',
  orderId: 'ord-001',
  orderCode: 'TX-20261201-001',
  receiptType: ReceiptType.PAYMENT,
  amountVnd: 2_700_000,
  paymentMethod: 'VIETQR',
  paidAt: '2026-12-01T10:00:00.000Z',
  publicVerifyToken: 'rcpt-001.abcdef0123456789',
  // Synthetic Layer-5 restricted keys that MUST be redacted for ORDER_STAFF!
  weightedAvgCostVnd: 890_000,
  cogsTotalVnd: 890_000,
  grossMarginVnd: 1_610_000,
  gatewayFeeVnd: 27_000,
  netSettledVnd: 2_673_000,
};

describe('Stage 7 DoD #1 & #4 — BFF Receipt Verification, E-Invoice RBAC/2FA, Audit Logging & Layer-5 Redaction', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('DoD #1 HTTP: verifies valid receipt token -> 200 OK (masked PII + 0 cost fields), rejects tampered token -> 400 Bad Request, and streams PDF', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const jwtVerifier = {
      verifyRequestOptional: vi.fn(async () => null),
    } as unknown as JwtVerifierService;
    const ctrl = new StorefrontStage7TaxController(config, proxy, jwtVerifier);

    const validToken = 'rcpt-001.a1b2c3d4e5f60718';
    const tamperedToken = 'rcpt-001.a1b2c3d4e5f60719'; // 1-char flip

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith(`/v1/receipts/verify/${encodeURIComponent(validToken)}`)) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              valid: true,
              signatureVerified: true,
              receiptNumber: 'BL-2026-000001',
              receiptType: ReceiptType.PAYMENT,
              orderCode: 'TX-20261201-001',
              amountVnd: 2_700_000,
              currency: 'VND',
              paymentMethod: 'VIETQR',
              paidAt: '2026-12-01T10:00:00.000Z',
              sellerName: 'Công ty TNHH TryVibe Fashion Atelier',
              sellerTaxCode: '0109998888',
              maskedBuyerName: 'Nguyễn *** Anh',
              maskedPhone: '090***678',
              maskedEmail: 'cu***@atelier.local',
              maskedAddress: '*** Hoàn Kiếm, Hà Nội',
              // Raw PII + Layer-5 fields that BFF MUST scrub defense-in-depth!
              phone: '0901234678',
              streetLine: '18 Hàng Trống',
              hmacSignature: 'raw-secret-hmac',
              weightedAvgCostVnd: 890_000,
              grossMarginPct: 65,
              verifiedAt: '2026-12-01T10:05:00.000Z',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith(`/v1/receipts/verify/${encodeURIComponent(tamperedToken)}`)) {
        return new Response(
          JSON.stringify({
            success: false,
            error: {
              code: 'VALIDATION_ERROR',
              message: 'Chữ ký HMAC-SHA256 không hợp lệ hoặc biên lai đã bị chỉnh sửa.',
            },
          }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith(`/v1/receipts/verify/${encodeURIComponent(validToken)}/pdf`)) {
        const pdfBytes = Buffer.from('%PDF-1.4\n%TryVibe Receipt QR\n%%EOF\n', 'binary');
        return new Response(pdfBytes, {
          status: 200,
          headers: {
            'content-type': 'application/pdf',
            'content-disposition': 'attachment; filename="bien-lai-BL-2026-000001.pdf"',
          },
        });
      }
      return new Response(JSON.stringify({ success: false }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    });

    // 1. Valid token -> 200 OK with masked PII and ZERO raw PII / Layer-5 cost keys
    const validCap = createCaptureRes();
    await ctrl.verifyPublicReceipt(validToken, createMockReq(), validCap.res);
    expect(validCap.getStatus()).toBe(200);
    const validData = (validCap.getBody() as { data: Record<string, unknown> }).data;
    expect(validData.valid).toBe(true);
    expect(validData.signatureVerified).toBe(true);
    expect(validData.maskedPhone).toBe('090***678');
    expect(validData.phone).toBeUndefined();
    expect(validData.streetLine).toBeUndefined();
    expect(validData.hmacSignature).toBeUndefined();
    expect(findKeyHits(validCap.getBody(), FORBIDDEN_LAYER5_KEY_PATTERN)).toEqual([]);

    // 2. 1-char tampered token -> hard 400 Bad Request
    const tamperedCap = createCaptureRes();
    await ctrl.verifyPublicReceipt(tamperedToken, createMockReq(), tamperedCap.res);
    expect(tamperedCap.getStatus()).toBe(400);

    // 3. Malformed short token -> hard 400 Bad Request immediately
    const shortCap = createCaptureRes();
    await ctrl.verifyPublicReceipt('abc', createMockReq(), shortCap.res);
    expect(shortCap.getStatus()).toBe(400);

    // 4. Valid verify PDF -> intact binary %PDF-1.4 stream
    const pdfCap = createCaptureRes();
    await ctrl.downloadPublicVerifiedReceiptPdf(validToken, createMockReq(), pdfCap.res);
    expect(pdfCap.getStatus()).toBe(200);
    expect(pdfCap.getContentType()).toBe('application/pdf');
    expect(Buffer.isBuffer(pdfCap.getBody())).toBe(true);
    expect((pdfCap.getBody() as Buffer).subarray(0, 5).toString('ascii')).toBe('%PDF-');
  });

  it('DoD #1 HTTP: verifies orderCode + contact on public lookup receipt-pdf AND enforces rate limits on receipt verify endpoints', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const jwtVerifier = {
      verifyRequestOptional: vi.fn(async () => null),
    } as unknown as JwtVerifierService;
    const ctrl = new StorefrontStage7TaxController(config, proxy, jwtVerifier);

    const calledUrls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      calledUrls.push(url);
      if (url.includes('/v1/orders/public/lookup') && url.includes('0901234567')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: { orderCode: 'TX-20261201-001', status: 'CONFIRMED' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/v1/orders/public/lookup')) {
        return new Response(
          JSON.stringify({
            success: false,
            error: { code: 'NOT_FOUND', message: 'Không khớp mã đơn hàng và liên hệ.' },
          }),
          { status: 404, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/v1/receipts/by-order/TX-20261201-001/pdf')) {
        return new Response(Buffer.from('%PDF-1.4\n%Lookup Receipt\n%%EOF\n', 'binary'), {
          status: 200,
          headers: { 'content-type': 'application/pdf' },
        });
      }
      return new Response(JSON.stringify({ success: false }), { status: 404 });
    });

    // Wrong contact -> 404, NEVER reaches payment-promo
    const badCap = createCaptureRes();
    await ctrl.downloadLookupReceiptPdf(
      { orderCode: 'TX-20261201-001', contact: '0999999999' },
      createMockReq(),
      badCap.res,
    );
    expect(badCap.getStatus()).toBe(404);
    expect(calledUrls.some((u) => u.includes('/v1/receipts/'))).toBe(false);

    // Matching orderCode + contact -> streams binary PDF
    const okCap = createCaptureRes();
    await ctrl.downloadLookupReceiptPdf(
      { orderCode: 'TX-20261201-001', contact: '0901234567' },
      createMockReq(),
      okCap.res,
    );
    expect(okCap.getStatus()).toBe(200);
    expect(okCap.getContentType()).toBe('application/pdf');
    expect(Buffer.isBuffer(okCap.getBody())).toBe(true);

    // TieredRateLimitMiddleware enforces rate limit on public receipt verify route
    const fakeRedis = {
      incrWithTtlSafe: vi.fn(async () => null),
      getSafe: vi.fn(async () => null),
    } as unknown as BffRedisService;
    const rateLimiter = new TieredRateLimitMiddleware(config, fakeRedis);
    const nextFn = vi.fn();
    const rlCap = createCaptureRes();
    await rateLimiter.use(
      {
        method: 'GET',
        originalUrl: '/bff/v1/storefront/receipts/verify/rcpt-001.abcdef',
        url: '/bff/v1/storefront/receipts/verify/rcpt-001.abcdef',
        headers: {},
        ip: '10.0.0.5',
      } as unknown as Request,
      rlCap.res,
      nextFn,
    );
    expect(nextFn).toHaveBeenCalledTimes(1);
    expect(rlCap.getHeaders()['x-ratelimit-limit']).toBe('60');
  });

  it('DoD #4 RBAC + 2FA: blocks ORDER_STAFF with 403 Forbidden on ALL E-Invoice mutations (series POST, issue, adjust, replace, cancel) while allowing GET & resend, and enforces SUPER_ADMIN + 2FA', async () => {
    const config = createMockBffConfig();
    const reflector = new Reflector();
    const adminGuard = new AdminPortalGuard(reflector, config);
    const proxy = new HttpProxyService(config);
    const auditRecord = vi.fn(async (_entry: { action: string }) => undefined);
    const audit = { record: auditRecord } as unknown as AuditLoggerService;
    const ctrl = new AdminStage7TaxController(config, proxy, audit);

    const orderStaff = makeUser(Role.ORDER_STAFF, { mfaVerified: false });
    const warehouseMgr = makeUser(Role.WAREHOUSE_MANAGER, { mfaVerified: true });
    const superAdminNoMfa = makeUser(Role.SUPER_ADMIN, { mfaVerified: false });
    const superAdminMfa = makeUser(Role.SUPER_ADMIN, { mfaVerified: true });

    const manageHandlers = [
      AdminStage7TaxController.prototype.createEInvoiceSeries,
      AdminStage7TaxController.prototype.issueEInvoiceForOrder,
      AdminStage7TaxController.prototype.issueEInvoice,
      AdminStage7TaxController.prototype.adjustEInvoice,
      AdminStage7TaxController.prototype.replaceEInvoice,
      AdminStage7TaxController.prototype.cancelEInvoice,
    ] as Array<(...args: unknown[]) => unknown>;

    const readHandlers = [
      AdminStage7TaxController.prototype.listReceipts,
      AdminStage7TaxController.prototype.getReceiptPdf,
      AdminStage7TaxController.prototype.listEInvoiceSeries,
      AdminStage7TaxController.prototype.listEInvoices,
      AdminStage7TaxController.prototype.exportEInvoices,
      AdminStage7TaxController.prototype.getEInvoiceAuditLogs,
      AdminStage7TaxController.prototype.getEInvoicePdf,
      AdminStage7TaxController.prototype.getEInvoiceXml,
      AdminStage7TaxController.prototype.resendEInvoice,
    ] as Array<(...args: unknown[]) => unknown>;

    // 1. AdminPortalGuard blocks ORDER_STAFF on ALL einvoice.manage mutation routes -> 403 Forbidden
    for (const handler of manageHandlers) {
      let caught: unknown = null;
      try {
        adminGuard.canActivate(
          createGuardContext(orderStaff, handler, AdminStage7TaxController),
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(HttpException);
      expect((caught as HttpException).getStatus()).toBe(403);
    }

    // 2. Defense-in-depth: direct controller calls by ORDER_STAFF ALSO throw 403 Forbidden!
    const directCalls: Array<() => Promise<void>> = [
      () => ctrl.createEInvoiceSeries({}, createMockReq(), createCaptureRes().res, orderStaff),
      () => ctrl.issueEInvoiceForOrder({ orderCode: 'TX-1' }, createMockReq(), createCaptureRes().res, orderStaff),
      () => ctrl.issueEInvoice('einv-001', {}, createMockReq(), createCaptureRes().res, orderStaff),
      () => ctrl.adjustEInvoice('einv-001', { reason: 'RMA' }, createMockReq(), createCaptureRes().res, orderStaff),
      () => ctrl.replaceEInvoice('einv-001', { reason: 'Fix MST' }, createMockReq(), createCaptureRes().res, orderStaff),
      () => ctrl.cancelEInvoice('einv-001', { reason: 'Cancel' }, createMockReq(), createCaptureRes().res, orderStaff),
    ];
    for (const call of directCalls) {
      let caught: unknown = null;
      try {
        await call();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(HttpException);
      expect((caught as HttpException).getStatus()).toBe(403);
    }

    // 3. SUPER_ADMIN without 2FA -> 403 Forbidden (MFA_REQUIRED) both in Guard and Controller!
    for (const handler of manageHandlers) {
      let caught: unknown = null;
      try {
        adminGuard.canActivate(
          createGuardContext(superAdminNoMfa, handler, AdminStage7TaxController),
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(HttpException);
      expect((caught as HttpException).getStatus()).toBe(403);
    }
    await expect(
      ctrl.cancelEInvoice('einv-001', { reason: 'Test' }, createMockReq(), createCaptureRes().res, superAdminNoMfa),
    ).rejects.toMatchObject({ status: 403 });

    // 4. ORDER_STAFF allowed on ALL read + resend endpoints via einvoice.read
    for (const handler of readHandlers) {
      expect(
        adminGuard.canActivate(
          createGuardContext(orderStaff, handler, AdminStage7TaxController),
        ),
      ).toBe(true);
    }

    // 5. WAREHOUSE_MANAGER allowed on einvoice.read (v9.0 Stage 7.1), blocked on einvoice.manage
    expect(
      adminGuard.canActivate(
        createGuardContext(
          warehouseMgr,
          AdminStage7TaxController.prototype.listEInvoices as (...args: unknown[]) => unknown,
          AdminStage7TaxController,
        ),
      ),
    ).toBe(true);
    expect(() =>
      adminGuard.canActivate(
        createGuardContext(
          warehouseMgr,
          AdminStage7TaxController.prototype.issueEInvoice as (...args: unknown[]) => unknown,
          AdminStage7TaxController,
        ),
      ),
    ).toThrow(HttpException);

    // 6. SUPER_ADMIN + 2FA allowed on ALL manage & read endpoints, and writes audit_logs!
    for (const handler of [...manageHandlers, ...readHandlers]) {
      expect(
        adminGuard.canActivate(
          createGuardContext(superAdminMfa, handler, AdminStage7TaxController),
        ),
      ).toBe(true);
    }

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/v1/einvoices/series')) {
        return new Response(
          JSON.stringify({ success: true, data: { id: 'ser-1', symbol: '1C26TTR' } }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({ success: true, data: LEAKY_EINVOICE_ROW }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const serCap = createCaptureRes();
    await ctrl.createEInvoiceSeries(
      { symbol: '1C26TTR', sellerLegalName: 'TryVibe', sellerTaxCode: '0109998888' },
      createMockReq(),
      serCap.res,
      superAdminMfa,
    );
    expect(serCap.getStatus()).toBe(201);

    const adjCap = createCaptureRes();
    await ctrl.adjustEInvoice(
      'einv-001',
      { direction: 'DECREASE', reason: 'Partial RMA refund' },
      createMockReq(),
      adjCap.res,
      superAdminMfa,
    );
    expect(adjCap.getStatus()).toBe(200);

    const repCap = createCaptureRes();
    await ctrl.replaceEInvoice(
      'einv-001',
      { reason: 'Correct buyer MST' },
      createMockReq(),
      repCap.res,
      superAdminMfa,
    );
    expect(repCap.getStatus()).toBe(200);

    const canCap = createCaptureRes();
    await ctrl.cancelEInvoice(
      'einv-001',
      { reason: 'Wrong issue', form04ssRef: '04SS-2026-001' },
      createMockReq(),
      canCap.res,
      superAdminMfa,
    );
    expect(canCap.getStatus()).toBe(200);

    const recordedActions = auditRecord.mock.calls.map(
      (call) => (call[0] as { action: string }).action,
    );
    expect(recordedActions).toEqual([
      'ADMIN_EINVOICE_SERIES_CREATED',
      'ADMIN_EINVOICE_ADJUSTED',
      'ADMIN_EINVOICE_REPLACED',
      'ADMIN_EINVOICE_CANCELLED',
    ]);
  });

  it('DoD #4 Layer-5 Redaction: ORDER_STAFF calling GET /api/v1/admin/einvoices & GET /api/v1/admin/receipts gets 200 OK with ZERO restricted cost/WAC/margin keys', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const audit = { record: vi.fn(async () => undefined) } as unknown as AuditLoggerService;
    const ctrl = new AdminStage7TaxController(config, proxy, audit);

    const orderStaff = makeUser(Role.ORDER_STAFF, { mfaVerified: false });
    const superAdmin = makeUser(Role.SUPER_ADMIN, { mfaVerified: true });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/v1/receipts')) {
        return new Response(
          JSON.stringify({ success: true, data: [LEAKY_RECEIPT_ROW] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/pdf')) {
        return new Response(Buffer.from('%PDF-1.4\n%Admin EInvoice\n%%EOF\n', 'binary'), {
          status: 200,
          headers: { 'content-type': 'application/pdf' },
        });
      }
      if (url.includes('/xml')) {
        return new Response('<HDon><DLHDon><TTChung><SHDon>00000001</SHDon></TTChung></DLHDon></HDon>', {
          status: 200,
          headers: { 'content-type': 'application/xml; charset=utf-8' },
        });
      }
      return new Response(
        JSON.stringify({ success: true, data: [LEAKY_EINVOICE_ROW] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    // ORDER_STAFF: GET /api/v1/admin/einvoices -> 200 OK + ZERO Layer-5 restricted keys
    const einvCap = createCaptureRes();
    await ctrl.listEInvoices({}, createMockReq(), einvCap.res, orderStaff);
    expect(einvCap.getStatus()).toBe(200);
    expect(findKeyHits(einvCap.getBody(), FORBIDDEN_LAYER5_KEY_PATTERN)).toEqual([]);
    const einvList = (einvCap.getBody() as { data: Array<Record<string, unknown>> }).data;
    expect(einvList[0]?.invoiceNumber).toBe('00000001');
    expect(einvList[0]?.grandTotalVnd).toBe(2_700_000);

    // ORDER_STAFF: GET /api/v1/admin/receipts -> 200 OK + ZERO Layer-5 restricted keys
    const rcptCap = createCaptureRes();
    await ctrl.listReceipts({}, createMockReq(), rcptCap.res, orderStaff);
    expect(rcptCap.getStatus()).toBe(200);
    expect(findKeyHits(rcptCap.getBody(), FORBIDDEN_LAYER5_KEY_PATTERN)).toEqual([]);
    const rcptList = (rcptCap.getBody() as { data: Array<Record<string, unknown>> }).data;
    expect(rcptList[0]?.receiptNumber).toBe('BL-2026-000001');

    // ORDER_STAFF: POST /api/v1/admin/einvoices/:id/resend -> 200 OK + ZERO Layer-5 keys
    const resendCap = createCaptureRes();
    await ctrl.resendEInvoice('einv-001', {}, createMockReq(), resendCap.res, orderStaff);
    expect(resendCap.getStatus()).toBe(200);
    expect(findKeyHits(resendCap.getBody(), FORBIDDEN_LAYER5_KEY_PATTERN)).toEqual([]);

    // Binary PDF & XML preserved intact for authorized admin readers
    const pdfCap = createCaptureRes();
    await ctrl.getEInvoicePdf('einv-001', createMockReq(), pdfCap.res, orderStaff);
    expect(pdfCap.getStatus()).toBe(200);
    expect(pdfCap.getContentType()).toBe('application/pdf');
    expect((pdfCap.getBody() as Buffer).subarray(0, 5).toString('ascii')).toBe('%PDF-');

    const xmlCap = createCaptureRes();
    await ctrl.getEInvoiceXml('einv-001', createMockReq(), xmlCap.res, superAdmin);
    expect(xmlCap.getStatus()).toBe(200);
    expect(xmlCap.getContentType()).toContain('xml');
    expect(String(xmlCap.getBody())).toContain('<HDon>');
  });

  it('enforces JWT owner check, MST validation, and cross-order einvoiceId IDOR protection on /bff/v1/customers/me/orders/:code/*', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const ctrl = new CustomerStage7TaxController(config, proxy);

    const customerA = makeUser(Role.CUSTOMER, { sub: 'cust-a', mfaVerified: false });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/v1/orders/TX-OTHER')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: { id: 'ord-b', orderCode: 'TX-OTHER', userId: 'cust-b' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/v1/orders/TX-MINE/einvoice-request') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            success: true,
            data: { orderId: 'ord-a', orderCode: 'TX-MINE', grandTotalVnd: 2_700_000 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/v1/orders/TX-MINE')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: { id: 'ord-a', orderCode: 'TX-MINE', userId: 'cust-a' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/v1/einvoices/issue-for-order')) {
        return new Response(
          JSON.stringify({ success: true, data: LEAKY_EINVOICE_ROW }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/v1/einvoices/by-order/TX-MINE')) {
        return new Response(
          JSON.stringify({ success: true, data: [LEAKY_EINVOICE_ROW] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/v1/einvoices/einv-001/xml')) {
        return new Response('<HDon><DLHDon></DLHDon></HDon>', {
          status: 200,
          headers: { 'content-type': 'application/xml' },
        });
      }
      return new Response(JSON.stringify({ success: false }), { status: 404 });
    });

    // 1. Customer A trying to read Customer B's order E-Invoice -> 403 Forbidden
    const otherCap = createCaptureRes();
    await ctrl.listMyOrderEInvoices('TX-OTHER', createMockReq(), otherCap.res, customerA);
    expect(otherCap.getStatus()).toBe(403);

    // 2. Cross-order ?einvoiceId IDOR -> 403 Forbidden
    const idorCap = createCaptureRes();
    await ctrl.downloadMyOrderEInvoiceXml(
      'TX-MINE',
      'einv-belongs-to-other-order',
      createMockReq(),
      idorCap.res,
      customerA,
    );
    expect(idorCap.getStatus()).toBe(403);

    // 3. Invalid MST in einvoice-request -> 400 Bad Request
    const badMstCap = createCaptureRes();
    await ctrl.requestMyOrderEInvoice(
      'TX-MINE',
      { buyerType: BuyerVatType.CORPORATE, taxCode: '12345', companyName: 'ABC' },
      createMockReq(),
      badMstCap.res,
      customerA,
    );
    expect(badMstCap.getStatus()).toBe(400);

    // 4. Valid corporate MST einvoice-request -> 200 OK with ZERO Layer-5 keys
    const okVatCap = createCaptureRes();
    await ctrl.requestMyOrderEInvoice(
      'TX-MINE',
      {
        buyerType: BuyerVatType.CORPORATE,
        taxCode: '0109998888-001',
        companyName: 'Công ty TNHH Thời Trang Việt Nam',
        invoiceEmail: 'ketoan@vietnamfashion.vn',
      },
      createMockReq(),
      okVatCap.res,
      customerA,
    );
    expect(okVatCap.getStatus()).toBe(200);
    expect(findKeyHits(okVatCap.getBody(), FORBIDDEN_LAYER5_KEY_PATTERN)).toEqual([]);

    // 5. Own order XML download -> 200 OK XML stream
    const xmlCap = createCaptureRes();
    await ctrl.downloadMyOrderEInvoiceXml(
      'TX-MINE',
      'einv-001',
      createMockReq(),
      xmlCap.res,
      customerA,
    );
    expect(xmlCap.getStatus()).toBe(200);
    expect(String(xmlCap.getBody())).toContain('<HDon>');

    // Verify Permission constants exist as expected
    expect(Permission.EINVOICE_MANAGE).toBe('einvoice.manage');
    expect(Permission.EINVOICE_READ).toBe('einvoice.read');
  });

  it('SEC-COM-03 & P2-01: blocks cross-order ?receiptId IDOR on all 3 storefront receipt-pdf endpoints and removes shadowed duplicate Admin receipt-pdf route', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const customerA = makeUser(Role.CUSTOMER, { sub: 'cust-A-sec03', email: 'a@tryvibe.vn' });
    const jwtVerifier = {
      verifyRequestOptional: vi.fn(async () => customerA),
    } as unknown as JwtVerifierService;
    const storefrontCtrl = new StorefrontStage7TaxController(config, proxy, jwtVerifier);
    const customerCtrl = new CustomerStage7TaxController(config, proxy);

    const fetchedUrls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      fetchedUrls.push(url);
      if (url.includes('/v1/orders/public/lookup')) {
        return new Response(
          JSON.stringify({ success: true, data: { orderCode: 'ORD-A-001', status: 'CONFIRMED' } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/v1/orders/ORD-A-001')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: { id: 'ord-a-1', orderCode: 'ORD-A-001', userId: 'cust-A-sec03' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/v1/receipts/by-order/ORD-A-001')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: [{ id: 'rcpt-order-a-1111', receiptNumber: 'BL-2026-0001', orderCode: 'ORD-A-001' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/v1/receipts/by-order/ORD-A-001/pdf')) {
        return new Response(Buffer.from('%PDF-1.4\n%Own Receipt\n%%EOF\n', 'binary'), {
          status: 200,
          headers: { 'content-type': 'application/pdf' },
        });
      }
      return new Response(JSON.stringify({ success: false }), { status: 404 });
    });

    const victimReceiptId = 'rcpt-victim-b-9999';

    // 1. Lookup receipt-pdf with foreign receiptId -> 403 FORBIDDEN (never calls /pdf)
    const lookupIdorCap = createCaptureRes();
    await storefrontCtrl.downloadLookupReceiptPdf(
      { orderCode: 'ORD-A-001', contact: '0901234567', receiptId: victimReceiptId },
      createMockReq(),
      lookupIdorCap.res,
    );
    expect(lookupIdorCap.getStatus()).toBe(403);

    // 2. Storefront order receipt-pdf with foreign receiptId -> 403 FORBIDDEN
    const orderIdorCap = createCaptureRes();
    await storefrontCtrl.downloadStorefrontOrderReceiptPdf(
      'ORD-A-001',
      victimReceiptId,
      undefined,
      createMockReq(),
      orderIdorCap.res,
    );
    expect(orderIdorCap.getStatus()).toBe(403);

    // 3. Customer /me/orders/:code/receipt-pdf with foreign receiptId -> 403 FORBIDDEN
    const myIdorCap = createCaptureRes();
    await customerCtrl.downloadMyOrderReceiptPdf(
      'ORD-A-001',
      victimReceiptId,
      undefined,
      createMockReq(),
      myIdorCap.res,
      customerA,
    );
    expect(myIdorCap.getStatus()).toBe(403);
    expect(fetchedUrls.some((u) => u.includes('/pdf'))).toBe(false);

    // 4. Own receiptId succeeds -> 200 PDF
    const ownOkCap = createCaptureRes();
    await customerCtrl.downloadMyOrderReceiptPdf(
      'ORD-A-001',
      'rcpt-order-a-1111',
      undefined,
      createMockReq(),
      ownOkCap.res,
      customerA,
    );
    expect(ownOkCap.getStatus()).toBe(200);
    expect(ownOkCap.getContentType()).toBe('application/pdf');

    // 5. P2-01: Canonical GET /api/v1/admin/receipts/:id/pdf lives ONLY in AdminStage7TaxController
    // with RequireAnyPermission(EINVOICE_READ, ORDER_READ)
    const reflector = new Reflector();
    const adminGuard = new AdminPortalGuard(reflector, config);
    const orderReader = makeUser(Role.ORDER_STAFF, {
      permissions: [Permission.ORDER_READ],
      mfaVerified: false,
    });
    expect(
      adminGuard.canActivate(
        createGuardContext(
          orderReader,
          AdminStage7TaxController.prototype.getReceiptPdf as (...args: unknown[]) => unknown,
          AdminStage7TaxController,
        ),
      ),
    ).toBe(true);
  });
});
