import 'reflect-metadata';
import fs from 'node:fs';
import path from 'node:path';
import { HttpException, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ACTIVE_PORTALS,
  ChatMessageVisibility,
  ChatSenderType,
  MediaAssetType,
  PARTNER_PORTAL_ROLES,
  Portal,
  redactRestrictedFields,
  Role,
  ROLE_PERMISSIONS,
  type JwtAccessPayload,
} from '@atelier/contracts';
import type { Request, Response } from 'express';
import { AdminBffController } from '../admin/admin-bff.controller';
import { AdminP2Controller } from '../admin/admin-p2.controller';
import { AdminStage6Controller } from '../admin/admin-stage6.controller';
import { isInternalWhisperCommandText } from '../admin/admin-stage9a-chatbot.controller';
import type { CacheInvalidationService } from '../common/cache-invalidation.service';
import { HttpProxyService } from '../common/http-proxy.service';
import type { BffRedisService } from '../common/redis.service';
import { redactBffLayer5Fields } from '../common/sanitize';
import { DEFAULT_CSRF_ORIGINS, type BffConfig } from '../config/env';
import { isInternalWhisperChatPayload } from '../realtime/realtime.gateway';
import { stripInternalWhisperMessagesForStorefront } from '../storefront/storefront-stage9a-chat.controller';
import type { AuditLoggerService } from './audit-logger.service';
import type { AuthenticatedRequest } from './auth-types';
import { AdminPortalGuard } from './guards';

const PNG_MAGIC_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const FORBIDDEN_LAYER5_COST_KEYS =
  /wac|cogs|weighted_?avg_?cost|landed_?cost|landed_?unit_?cost|allocated_?landed_?cost|seeding_?cogs|applied_?unit_?cost|cost_?price|unit_?cost|gross_?profit|net_?profit|gross_?margin|contribution_?margin|supplier_?payable|gateway_?fee|net_?settled|gianhap|gia_nhap/i;

function findMatchingKeys(value: unknown, pattern: RegExp, trail = ''): string[] {
  if (value === null || value === undefined || typeof value !== 'object') {
    return [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item, idx) =>
      findMatchingKeys(item, pattern, `${trail}[${idx}]`),
    );
  }
  const hits: string[] = [];
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const nextTrail = trail ? `${trail}.${key}` : key;
    if (pattern.test(key)) {
      hits.push(nextTrail);
    }
    hits.push(...findMatchingKeys(entry, pattern, nextTrail));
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
    email: `${role.toLowerCase()}@tryvibe.local`,
    roles: [role],
    permissions: [...(ROLE_PERMISSIONS[role] ?? [])],
    supplierId: role === Role.SUPPLIER ? 'sup-silk-001' : null,
    loyaltyTier: 'GOLD',
    mfaVerified: true,
    permissionVersion: 1,
    jti: `jti-${role}`,
    iat: now - 10,
    exp: now + 900,
    ...overrides,
  };
}

function createCaptureRes() {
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
      headers['content-type'] = ct;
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
    getContentType: () => contentType ?? (headers['content-type'] as string | null) ?? null,
  };
}

function createMockReq(
  headers: Record<string, string> = {},
  extra: Partial<Request> = {},
): AuthenticatedRequest {
  return {
    headers: { ...headers },
    ip: '127.0.0.1',
    socket: { remoteAddress: '127.0.0.1' },
    ...extra,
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

function createMockCacheInvalidation(): CacheInvalidationService {
  return {
    invalidateAndRevalidate: vi.fn(async () => ({
      deletedKeys: 1,
      revalidated: true,
      tags: ['storefront'],
      paths: ['/'],
    })),
    invalidatePromotionsAndRevalidate: vi.fn(async () => ({
      deletedKeys: 1,
      revalidated: true,
      tags: ['promotions'],
      paths: ['/'],
    })),
  } as unknown as CacheInvalidationService;
}

function createMockRedis(): BffRedisService {
  const store = new Map<string, string>();
  return {
    getSafe: vi.fn(async (key: string) => store.get(key) ?? null),
    setSafe: vi.fn(async (key: string, val: string) => {
      store.set(key, val);
      return true;
    }),
    delSafe: vi.fn(async () => 0),
    delByPatternSafe: vi.fn(async () => 0),
    incrWithTtlSafe: vi.fn(async () => null),
  } as unknown as BffRedisService;
}

describe('Swarm Wave 2 Cross-Domain Integration — Zalo PNG Binary Passthrough, VietQR Proof RBAC, Zero-limit=200 O(1) Lookups, Layer-5 Redaction & Wave 1 Non-Regression', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('streams ?format=png Zalo PO Sheet & Internal Statement (including /internal-statement alias) with 89 50 4E 47 PNG header, image/png Content-Type & .png Content-Disposition', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const cacheInvalidation = createMockCacheInvalidation();
    const audit = { record: vi.fn(async () => undefined) } as unknown as AuditLoggerService;
    const ctrl = new AdminStage6Controller(config, proxy, cacheInvalidation, audit);
    const warehouseMgr = makeUser(Role.WAREHOUSE_MANAGER);

    const syntheticPng = Buffer.concat([
      PNG_MAGIC_SIGNATURE,
      Buffer.from('IHDR-TRYVIBE-FASHION-STORE-ZALO-SHEET-960x1280-IEND', 'ascii'),
    ]);
    const syntheticPdf = Buffer.from('%PDF-1.4\n%TRYVIBE FASHION STORE ZALO SHEET\n%%EOF', 'ascii');
    const requestedUrls: string[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      requestedUrls.push(url);

      if (url.includes('/v1/procurement/purchase-orders/po-silk-01/zalo-sheet?format=png')) {
        return new Response(syntheticPng, {
          status: 200,
          headers: {
            'content-type': 'image/png',
            'content-disposition': 'inline; filename="PO-2026-001-zalo-sheet.png"',
          },
        });
      }

      if (url.includes('/v1/procurement/purchase-orders/po-silk-01/zalo-sheet?format=pdf')) {
        return new Response(syntheticPdf, {
          status: 200,
          headers: {
            'content-type': 'application/pdf',
            'content-disposition': 'inline; filename="PO-2026-001-zalo-sheet.pdf"',
          },
        });
      }

      if (url.includes('/v1/procurement/invoices/inv-stmt-09/statement-pdf?format=png')) {
        return new Response(syntheticPng, {
          status: 200,
          headers: {
            'content-type': 'image/png',
            'content-disposition': 'inline; filename="BK-2026-009-bang-ke-doi-soat.png"',
          },
        });
      }

      return new Response(JSON.stringify({ success: false }), { status: 404 });
    });

    // 1. PO Zalo Sheet ?format=png -> exact PNG binary buffer (89 50 4E 47), image/png, .png filename
    const poPngCap = createCaptureRes();
    await ctrl.getPurchaseOrderZaloSheet(
      'po-silk-01',
      { format: 'png' },
      createMockReq(),
      poPngCap.res,
      warehouseMgr,
    );
    expect(poPngCap.getStatus()).toBe(200);
    expect(poPngCap.getContentType()).toBe('image/png');
    expect(String(poPngCap.getHeaders()['content-disposition'])).toContain(
      'PO-2026-001-zalo-sheet.png',
    );
    expect(poPngCap.getHeaders()['cache-control']).toBe('no-store');
    const poPngBuf = poPngCap.getBody() as Buffer;
    expect(Buffer.isBuffer(poPngBuf)).toBe(true);
    expect(poPngBuf.subarray(0, 8).equals(PNG_MAGIC_SIGNATURE)).toBe(true);

    // 2. Default format (no query param) -> defaults cleanly to ?format=pdf & application/pdf
    const poPdfCap = createCaptureRes();
    await ctrl.getPurchaseOrderZaloSheet(
      'po-silk-01',
      {},
      createMockReq(),
      poPdfCap.res,
      warehouseMgr,
    );
    expect(poPdfCap.getStatus()).toBe(200);
    expect(poPdfCap.getContentType()).toBe('application/pdf');
    expect(String(poPdfCap.getHeaders()['content-disposition'])).toContain('.pdf');
    expect((poPdfCap.getBody() as Buffer).subarray(0, 5).toString('ascii')).toBe('%PDF-');

    // 3. Internal Statement ?format=png (handles both /statement-pdf and /internal-statement routes)
    const stmtPngCap = createCaptureRes();
    await ctrl.getInternalStatementPdf(
      'inv-stmt-09',
      { format: 'PNG' },
      createMockReq({}, { url: '/api/v1/admin/procurement/invoices/inv-stmt-09/internal-statement?format=PNG' }),
      stmtPngCap.res,
      warehouseMgr,
    );
    expect(stmtPngCap.getStatus()).toBe(200);
    expect(stmtPngCap.getContentType()).toBe('image/png');
    expect(String(stmtPngCap.getHeaders()['content-disposition'])).toContain(
      'BK-2026-009-bang-ke-doi-soat.png',
    );
    const stmtBuf = stmtPngCap.getBody() as Buffer;
    expect(Buffer.isBuffer(stmtBuf)).toBe(true);
    expect(stmtBuf.subarray(0, 8).equals(PNG_MAGIC_SIGNATURE)).toBe(true);

    // Verify route decorator exposes both statement-pdf and internal-statement alias
    const routePaths = Reflect.getMetadata(
      'path',
      AdminStage6Controller.prototype.getInternalStatementPdf,
    ) as string[];
    expect(routePaths).toEqual([
      'procurement/invoices/:id/statement-pdf',
      'procurement/invoices/:id/internal-statement',
    ]);

    // 4. Invalid ?format=exe rejected fail-closed with 400 VALIDATION_ERROR before upstream fetch
    const callCountBeforeInvalid = requestedUrls.length;
    const badFmtCap = createCaptureRes();
    await ctrl.getPurchaseOrderZaloSheet(
      'po-silk-01',
      { format: 'exe' },
      createMockReq(),
      badFmtCap.res,
      warehouseMgr,
    );
    expect(badFmtCap.getStatus()).toBe(400);
    expect(requestedUrls).toHaveLength(callCountBeforeInvalid);
  });

  it('authorizes WAREHOUSE_MANAGER to upload MediaAssetType.PAYMENT_ADVICE to MinIO while blocking ORDER_STAFF, and forwards VietQR paymentProofImageUrl + paymentProofObjectKey with audit_logs', async () => {
    const config = createMockBffConfig();
    const reflector = new Reflector();
    const adminGuard = new AdminPortalGuard(reflector, config);
    const proxy = new HttpProxyService(config);
    const cacheInvalidation = createMockCacheInvalidation();
    const redis = createMockRedis();
    const auditRecord = vi.fn(async () => undefined);
    const audit = { record: auditRecord } as unknown as AuditLoggerService;

    const adminBffCtrl = new AdminBffController(
      config,
      proxy,
      cacheInvalidation,
      redis,
      audit,
    );
    const stage6Ctrl = new AdminStage6Controller(
      config,
      proxy,
      cacheInvalidation,
      audit,
    );

    const warehouseMgr = makeUser(Role.WAREHOUSE_MANAGER, { mfaVerified: true });
    const superAdmin = makeUser(Role.SUPER_ADMIN, { mfaVerified: true });
    const orderStaff = makeUser(Role.ORDER_STAFF, { mfaVerified: false });
    const blockedSupplier = makeUser(Role.SUPPLIER, { mfaVerified: true });

    const uploadHandler = AdminBffController.prototype.uploadMedia as (
      ...args: unknown[]
    ) => unknown;

    // 1. WAREHOUSE_MANAGER & SUPER_ADMIN pass AdminPortalGuard on POST /api/v1/admin/media/upload
    expect(
      adminGuard.canActivate(
        createGuardContext(warehouseMgr, uploadHandler, AdminBffController),
      ),
    ).toBe(true);
    expect(
      adminGuard.canActivate(
        createGuardContext(superAdmin, uploadHandler, AdminBffController),
      ),
    ).toBe(true);

    // 2. ORDER_STAFF and retired SUPPLIER role are strictly blocked with 403 Forbidden
    for (const deniedUser of [orderStaff, blockedSupplier]) {
      let caught: unknown = null;
      try {
        adminGuard.canActivate(
          createGuardContext(deniedUser, uploadHandler, AdminBffController),
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(HttpException);
      expect((caught as HttpException).getStatus()).toBe(403);
    }

    // 3. Upload PAYMENT_ADVICE JSON metadata & pay supplier payable with MinIO proof fields
    let capturedPayPayload: Record<string, unknown> | null = null;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/v1/media/upload')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              assetId: 'asset-unc-001',
              assetType: MediaAssetType.PAYMENT_ADVICE,
              objectKey: 'atelier-documents/payment-advice/2026-12/unc-vietqr-001.png',
              url: 'http://127.0.0.1:9000/atelier-documents/payment-advice/2026-12/unc-vietqr-001.png',
            },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.includes('/v1/procurement/payables/pay-silk-88/pay')) {
        capturedPayPayload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              installment: {
                id: 'inst-001',
                payableId: 'pay-silk-88',
                amountVnd: 18_500_000,
                paymentMethod: 'VIETQR_TRANSFER',
                bankReference: 'FT26355998811',
                paymentProofImageUrl: capturedPayPayload.paymentProofImageUrl,
                paymentAdviceUrl: capturedPayPayload.paymentAdviceUrl,
                paymentProofObjectKey: capturedPayPayload.paymentProofObjectKey,
              },
              payable: {
                id: 'pay-silk-88',
                status: 'PAID',
                balanceDueVnd: 0,
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      return new Response(JSON.stringify({ success: false }), { status: 404 });
    });

    const uploadCap = createCaptureRes();
    await adminBffCtrl.uploadMedia(
      createMockReq(
        { 'content-type': 'application/json' },
        {
          body: {
            assetType: MediaAssetType.PAYMENT_ADVICE,
            filename: 'unc-vietqr-001.png',
          },
        },
      ),
      uploadCap.res,
      warehouseMgr,
    );
    expect(uploadCap.getStatus()).toBe(201);

    const proofUrl =
      'http://127.0.0.1:9000/atelier-documents/payment-advice/2026-12/unc-vietqr-001.png';
    const proofKey = 'atelier-documents/payment-advice/2026-12/unc-vietqr-001.png';

    const payCap = createCaptureRes();
    await stage6Ctrl.paySupplierPayable(
      'pay-silk-88',
      {
        amountVnd: 18_500_000,
        paymentType: 'FINAL_SETTLEMENT',
        paymentMethod: 'VIETQR_TRANSFER',
        bankReference: 'FT26355998811',
        paymentProofImageUrl: proofUrl,
        paymentAdviceUrl: proofUrl,
        paymentProofObjectKey: proofKey,
      },
      createMockReq(),
      payCap.res,
      warehouseMgr,
    );

    expect(payCap.getStatus()).toBe(200);
    expect(capturedPayPayload).toMatchObject({
      amountVnd: 18_500_000,
      paymentProofImageUrl: proofUrl,
      paymentAdviceUrl: proofUrl,
      paymentProofObjectKey: proofKey,
      actorId: warehouseMgr.sub,
      actorEmail: warehouseMgr.email,
    });
    expect(auditRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: warehouseMgr.sub,
        action: 'PROCUREMENT_PAYABLE_PAID',
        resourceType: 'supplier_payable',
        resourceId: 'pay-silk-88',
      }),
    );
  });

  it('uses O(1) /v1/admin/kpi-counts, /v1/promotions/admin/:id & /v1/admin/rma/:id with ZERO ?limit=200 or ?limit=1000 requests across overview, promotions & RMA mutations', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const cacheInvalidation = createMockCacheInvalidation();
    const redis = createMockRedis();
    const auditEntries: Array<Record<string, unknown>> = [];
    const audit = {
      record: vi.fn(async (entry: Record<string, unknown>) => {
        auditEntries.push(entry);
      }),
    } as unknown as AuditLoggerService;

    const adminBffCtrl = new AdminBffController(
      config,
      proxy,
      cacheInvalidation,
      redis,
      audit,
    );
    const adminP2Ctrl = new AdminP2Controller(
      config,
      proxy,
      cacheInvalidation,
      redis,
      audit,
    );
    const superAdmin = makeUser(Role.SUPER_ADMIN, { mfaVerified: true });
    const orderStaff = makeUser(Role.ORDER_STAFF, { mfaVerified: false });

    const calledUrls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      calledUrls.push(`${method} ${url}`);

      if (url.endsWith('/v1/admin/kpi-counts')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              totalOrders: 345,
              pendingOrders: 52,
              shippingOrders: 63,
              completedOrders: 205,
              cancelledOrders: 25,
              totalRmas: 240,
              pendingRmas: 78,
              approvedRmas: 62,
              latePaymentAlerts: 7,
              completedRmas: 80,
              rejectedRmas: 20,
              totalRevenueVnd: 685_000_000,
              generatedAt: new Date().toISOString(),
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (method === 'GET' && url.endsWith('/v1/promotions/admin/promo-deep-250')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              id: 'promo-deep-250',
              code: 'VIPDEEP250',
              status: 'ACTIVE',
              discountValue: 15,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (
        (method === 'PATCH' || method === 'DELETE') &&
        url.endsWith('/v1/promotions/promo-deep-250')
      ) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              id: 'promo-deep-250',
              code: 'VIPDEEP250',
              status: method === 'DELETE' ? 'ARCHIVED' : 'ACTIVE',
              discountValue: 20,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (method === 'POST' && url.endsWith('/v1/promotions/promo-deep-250/approve-draft')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              id: 'promo-deep-250',
              code: 'VIPDEEP250',
              status: 'ACTIVE',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (method === 'GET' && url.endsWith('/v1/admin/rma/rma-deep-225')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              id: 'rma-deep-225',
              rmaCode: 'RMA-2026-0225',
              status: 'RMA_REQUESTED',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (method === 'POST' && url.endsWith('/v1/admin/rma/rma-deep-225/reject')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              id: 'rma-deep-225',
              rmaCode: 'RMA-2026-0225',
              status: 'REJECTED',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      return new Response(
        JSON.stringify({ success: true, data: {} }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    // 1. Admin Overview reads unbounded SQL KPI counts (>200 orders & >200 RMAs)
    const overviewRes = await adminBffCtrl.getOverview(createMockReq(), superAdmin);
    expect(overviewRes.success).toBe(true);
    expect(overviewRes.data?.liveMetrics.totalOrders).toBe(345);
    expect(overviewRes.data?.liveMetrics.pendingOrders).toBe(52);
    expect(overviewRes.data?.liveMetrics.pendingRmas).toBe(78);
    expect(overviewRes.data?.liveMetrics.latePaymentAlerts).toBe(7);

    // 2. Promotion update, archive, and HITL draft approval each look up /v1/promotions/admin/:id in O(1)
    await adminP2Ctrl.updatePromotion(
      'promo-deep-250',
      { discountValue: 20 },
      createMockReq(),
      createCaptureRes().res,
      superAdmin,
    );
    await adminP2Ctrl.archivePromotion(
      'promo-deep-250',
      createMockReq(),
      createCaptureRes().res,
      superAdmin,
    );
    await adminP2Ctrl.approvePromotionDraft(
      'promo-deep-250',
      { note: 'Approved' },
      createMockReq(),
      createCaptureRes().res,
      superAdmin,
    );

    // 3. RMA reject looks up /v1/admin/rma/:id in O(1) even for RMA #225 (>200)
    const rmaCap = createCaptureRes();
    await adminP2Ctrl.rejectRmaAdmin(
      'rma-deep-225',
      { reason: 'Tag removed after wear' },
      createMockReq(),
      rmaCap.res,
      orderStaff,
    );
    expect(rmaCap.getStatus()).toBe(200);

    // Assert audit_logs captured beforeJsonb from direct O(1) lookups
    const promoUpdateAudit = auditEntries.find((e) => e.action === 'ADMIN_PROMOTION_UPDATED');
    expect(promoUpdateAudit?.beforeJsonb).toMatchObject({
      id: 'promo-deep-250',
      code: 'VIPDEEP250',
    });

    // Assert ZERO limit=200 or limit=1000 URLs were called anywhere!
    expect(calledUrls.some((u) => /limit=(?:200|1000)\b/.test(u))).toBe(false);
    expect(
      calledUrls.some((u) => u === 'GET http://127.0.0.1:4006/v1/admin/kpi-counts'),
    ).toBe(true);
    expect(
      calledUrls.filter(
        (u) => u === 'GET http://127.0.0.1:4007/v1/promotions/admin/promo-deep-250',
      ),
    ).toHaveLength(3);
    expect(
      calledUrls.some(
        (u) => u === 'GET http://127.0.0.1:4006/v1/admin/rma/rma-deep-225',
      ),
    ).toBe(true);
  });

  it('enforces Layer-5 redactRestrictedFields() & redactBffLayer5Fields() hiding 100% of WAC/COGS/LandedCost/seedingCogsVnd from ORDER_STAFF & CATALOG_AI_OPERATOR', () => {
    const erpPayload = {
      orderCode: 'ORD-20261221-9001',
      retailTotalVnd: 4_200_000,
      weightedAvgCostVnd: 1_350_000,
      realizedCogsVnd: 1_350_000,
      landedUnitCostVnd: 1_310_000,
      appliedUnitCostVnd: 1_350_000,
      seedingCogsVnd: 450_000,
      internalCostVnd: 1_280_000,
      supplierGrossProfitVnd: 420_000,
      supplierGrossMarginPct: 24.5,
      grossMarginPct: 67.86,
      grossProfitVnd: 2_850_000,
      supplierPayable: 18_500_000,
      items: [
        {
          skuCode: 'TV-SILK-KEM-M',
          salePriceVnd: 4_200_000,
          wacVnd: 1_350_000,
          unitCostVnd: 1_290_000,
          cogsVnd: 1_350_000,
        },
      ],
    };

    for (const restrictedRole of [Role.ORDER_STAFF, Role.CATALOG_AI_OPERATOR]) {
      const contractsRedacted = redactRestrictedFields(erpPayload, [restrictedRole]);
      expect(findMatchingKeys(contractsRedacted, FORBIDDEN_LAYER5_COST_KEYS)).toEqual([]);

      const bffRedacted = redactBffLayer5Fields(
        { ...erpPayload, supplierPayableVnd: 18_500_000 },
        [restrictedRole],
      );
      expect(findMatchingKeys(bffRedacted, FORBIDDEN_LAYER5_COST_KEYS)).toEqual([]);
      expect((bffRedacted as Record<string, unknown>).orderCode).toBe('ORD-20261221-9001');
      expect((bffRedacted as Record<string, unknown>).retailTotalVnd).toBe(4_200_000);
    }

    // SUPER_ADMIN & WAREHOUSE_MANAGER retain ERP cost visibility
    const adminVisible = redactBffLayer5Fields(erpPayload, [Role.SUPER_ADMIN]);
    expect(adminVisible.weightedAvgCostVnd).toBe(1_350_000);
    const warehouseVisible = redactBffLayer5Fields(erpPayload, [Role.WAREHOUSE_MANAGER]);
    expect(warehouseVisible.weightedAvgCostVnd).toBe(1_350_000);

    // 2-Portal Architecture invariant
    expect(ACTIVE_PORTALS).toEqual([Portal.STOREFRONT, Portal.ADMIN_PORTAL]);
    expect(PARTNER_PORTAL_ROLES).toEqual([]);
  });

  it('preserves Wave 1 @TryVibe AI INTERNAL_WHISPER isolation, zero BFF pg imports, and zero non-test limit=200/1000 or TryVibe Atelier leaks', () => {
    // 1. Wave 1 @TryVibe AI whisper command detection & Storefront stripping
    expect(isInternalWhisperCommandText('@TryVibe AI kiểm tra đơn #ORD-2026-01')).toBe(true);
    expect(isInternalWhisperCommandText('Dạ shop hỗ trợ anh/chị đổi size ạ')).toBe(false);

    const mixedThread = {
      sessionId: 'sess-wave1-check',
      messages: [
        {
          id: 'msg-public-1',
          senderType: ChatSenderType.USER,
          visibility: ChatMessageVisibility.PUBLIC,
          content: 'Cho mình hỏi đơn #ORD-2026-01 giao tới đâu rồi ạ?',
        },
        {
          id: 'msg-whisper-2',
          senderType: ChatSenderType.HUMAN_AGENT,
          visibility: ChatMessageVisibility.INTERNAL_WHISPER,
          isInternalWhisper: true,
          content: '@TryVibe AI đối soát trạng thái thanh toán đơn #ORD-2026-01',
        },
        {
          id: 'msg-whisper-reply-3',
          senderType: ChatSenderType.AI_ASSISTANT,
          visibility: ChatMessageVisibility.INTERNAL_WHISPER,
          isInternalWhisper: true,
          content: '[Nội bộ CSKH] Đơn đã thanh toán đủ qua SePay, đang giao GHN.',
        },
      ],
    };

    expect(
      isInternalWhisperChatPayload(
        'chat:message',
        mixedThread.messages[1] as unknown as Record<string, unknown>,
      ),
    ).toBe(true);
    expect(
      isInternalWhisperChatPayload(
        'chat:message',
        mixedThread.messages[0] as unknown as Record<string, unknown>,
      ),
    ).toBe(false);

    const sanitizedForCustomer = stripInternalWhisperMessagesForStorefront(mixedThread) as {
      messages: Array<{ id: string }>;
    };
    expect(sanitizedForCustomer.messages).toHaveLength(1);
    expect(sanitizedForCustomer.messages[0]?.id).toBe('msg-public-1');

    // 2. Static BFF source hygiene: 0 non-test limit=200/1000, 0 TryVibe Atelier, 0 /api/v1/partner routes, 0 pg imports
    const bffSrcRoot = path.resolve(__dirname, '..');
    const nonTestFiles: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(abs);
        } else if (
          entry.isFile() &&
          entry.name.endsWith('.ts') &&
          !entry.name.endsWith('.spec.ts')
        ) {
          nonTestFiles.push(abs);
        }
      }
    };
    walk(bffSrcRoot);

    const limitLeaks: string[] = [];
    const brandLeaks: string[] = [];
    const partnerRouteLeaks: string[] = [];
    const pgImportLeaks: string[] = [];
    const pgPattern =
      /(?:import\s+[^;]*from\s+['"](?:pg|pg-pool|postgres)['"]|require\(\s*['"](?:pg|pg-pool|postgres)['"]\s*\)|\bcreatePgPool\b|\bnew\s+Pool\s*\()/;

    for (const file of nonTestFiles) {
      const content = fs.readFileSync(file, 'utf8');
      const rel = path.relative(bffSrcRoot, file);
      if (/limit=(?:200|1000)\b/.test(content)) {
        limitLeaks.push(rel);
      }
      if (/TryVibe Atelier/i.test(content)) {
        brandLeaks.push(rel);
      }
      if (/['"`]\/?api\/v1\/partner\b/i.test(content)) {
        partnerRouteLeaks.push(rel);
      }
      if (pgPattern.test(content)) {
        pgImportLeaks.push(rel);
      }
    }

    expect(limitLeaks).toEqual([]);
    expect(brandLeaks).toEqual([]);
    expect(partnerRouteLeaks).toEqual([]);
    expect(pgImportLeaks).toEqual([]);
  });
});
