import { ConflictException, HttpStatus } from '@nestjs/common';
import { LoyaltyTier, Role, type JwtAccessPayload } from '@atelier/contracts';
import type { NextFunction, Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import type {
  HttpProxyService,
  ProxyRequestOptions,
  ProxyResponseResult,
} from '../../common/http-proxy.service';
import type { BffRedisService } from '../../common/redis.service';
import type { BffConfig } from '../../config/env';
import type { AuditLoggerService } from '../../security/audit-logger.service';
import { TieredRateLimitMiddleware } from '../../security/rate-limit.middleware';
import {
  detectPortalImageMagicBytes,
  PublicSupplierPortalController,
} from '../../storefront/public-supplier-portal.controller';
import { SupplierOnboardingController } from '../supplier-onboarding.controller';
import {
  normalizeCatalogSizeCode,
  redactRawTokenForAudit,
  SupplierOnboardingService,
} from '../supplier-onboarding.service';

const VALID_TOKEN =
  'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';

function makeUser(roles: Role[]): JwtAccessPayload {
  return {
    sub: '00000000-0000-4000-8000-000000000099',
    email: 'buyer.admin@tryvibe.local',
    roles,
    permissions: [],
    permissionVersion: 1,
    mfaVerified: true,
    supplierId: null,
    loyaltyTier: LoyaltyTier.MEMBER,
    jti: 'jti-supplier-onboarding-spec',
    iat: 1_798_000_000,
    exp: 1_798_086_400,
  };
}

function makeConfig(): BffConfig {
  return {
    serviceName: '@atelier/bff',
    nodeEnv: 'production',
    internalServiceSecret: 'test-internal-secret',
    minioPublicUrl: 'http://127.0.0.1:9000',
    trustProxyCidrs: [],
    inventoryServiceUrl: 'http://127.0.0.1:4004',
    upstreams: {
      inventoryUrl: 'http://127.0.0.1:4004',
      catalogLookbookUrl: 'http://127.0.0.1:4002',
      mediaPipelineUrl: 'http://127.0.0.1:4003',
    },
  } as unknown as BffConfig;
}

function okJson(body: unknown, status = 200): ProxyResponseResult {
  return {
    status,
    ok: status >= 200 && status < 300,
    body,
    rawText: JSON.stringify(body),
    contentType: 'application/json',
    setCookies: [],
  };
}

function createMockRes(): {
  res: Response;
  getStatus: () => number;
  getBody: () => Record<string, unknown>;
  headers: Record<string, string>;
} {
  let statusCode = 200;
  let jsonBody: Record<string, unknown> = {};
  const headers: Record<string, string> = {};
  const res = {
    setHeader: (k: string, v: string) => {
      headers[k.toLowerCase()] = v;
    },
    status: (code: number) => {
      statusCode = code;
      return res;
    },
    send: (raw: unknown) => {
      jsonBody =
        typeof raw === 'string'
          ? (JSON.parse(raw) as Record<string, unknown>)
          : (raw as Record<string, unknown>);
      return res;
    },
    json: (payload: Record<string, unknown>) => {
      jsonBody = payload;
      return res;
    },
  } as unknown as Response;
  return {
    res,
    getStatus: () => statusCode,
    getBody: () => jsonBody,
    headers,
  };
}

function makeProxyService(
  handler: (opts: ProxyRequestOptions) => Promise<ProxyResponseResult>,
): { proxy: HttpProxyService; request: ReturnType<typeof vi.fn> } {
  const request = vi.fn(handler);
  const sendProxyResponse = (
    res: Response,
    upstream: ProxyResponseResult,
    transform?: (payload: unknown) => unknown,
  ) => {
    const body = transform ? transform(upstream.body) : upstream.body;
    res.status(upstream.status).json(body as Record<string, unknown>);
  };
  return {
    proxy: { request, sendProxyResponse } as unknown as HttpProxyService,
    request,
  };
}

// 1x1 PNG valid binary header + payload
const VALID_PNG_BUFFER = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489',
  'hex',
);

describe('PublicSupplierPortalController, SupplierOnboardingService & Rate-Limit Rules', () => {
  it('enforces public_supplier_portal_read (60/60s) & public_supplier_portal_write (20/60s) rate limits', async () => {
    const redis = {
      incrWithTtlSafe: async () => null,
      getSafe: async () => null,
    } as unknown as BffRedisService;
    const mw = new TieredRateLimitMiddleware(makeConfig(), redis);

    const nextRead = vi.fn() as unknown as NextFunction;
    const readRes = createMockRes();
    await mw.use(
      {
        method: 'GET',
        originalUrl: `/api/v1/public/supplier-portal/${VALID_TOKEN}`,
        headers: {},
        socket: { remoteAddress: '203.0.113.10' },
      } as unknown as Request,
      readRes.res,
      nextRead,
    );
    expect(nextRead).toHaveBeenCalledTimes(1);
    expect(readRes.headers['x-ratelimit-limit']).toBe('60');

    for (let i = 0; i < 20; i += 1) {
      const nextWrite = vi.fn() as unknown as NextFunction;
      await mw.use(
        {
          method: 'POST',
          originalUrl: `/api/v1/public/supplier-portal/${VALID_TOKEN}/proposals`,
          headers: {},
          socket: { remoteAddress: '203.0.113.11' },
        } as unknown as Request,
        createMockRes().res,
        nextWrite,
      );
      expect(nextWrite).toHaveBeenCalledTimes(1);
    }

    const blockedRes = createMockRes();
    const blockedNext = vi.fn() as unknown as NextFunction;
    await mw.use(
      {
        method: 'POST',
        originalUrl: `/api/v1/public/supplier-portal/${VALID_TOKEN}/upload-image`,
        headers: {},
        socket: { remoteAddress: '203.0.113.11' },
      } as unknown as Request,
      blockedRes.res,
      blockedNext,
    );
    expect(blockedNext).not.toHaveBeenCalled();
    expect(blockedRes.getStatus()).toBe(429);
  });

  it('rejects malformed tokens at BFF boundary (0 upstream calls) and strips internal bank fields on GET :token', async () => {
    const { proxy, request } = makeProxyService(async (opts) => {
      if (opts.url.includes('/v1/procurement/public-portal/')) {
        return okJson({
          success: true,
          data: {
            supplier: {
              id: '11111111-1111-4111-8111-111111111101',
              code: 'SUP-A-SILK',
              name: 'Công ty TNHH Dệt Lụa Tơ Tằm Bảo Lộc Atelier',
              legalName: 'Công ty TNHH Dệt Lụa Tơ Tằm Bảo Lộc Atelier',
              contactName: 'Trần Minh Quân',
              leadTimeDays: 7,
              paymentTermCode: '30_70',
              // Simulate accidental extra field from upstream to verify BFF allowlist projection
              bankAccountNo: '0561000889911',
            },
            openRfqs: [{ id: 'rfq-1', rfqNumber: 'RFQ-2026-SEED01', title: 'Báo giá tái nhập' }],
            proposals: [],
          },
        });
      }
      if (opts.url.includes('/v1/catalog/categories')) {
        return okJson({
          success: true,
          data: [
            { id: 'cat-1', name: 'Áo Sơ Mi Nam', slug: 'ao-so-mi', isActive: true },
            { id: 'cat-arch', name: 'Cũ', slug: 'cu', isActive: false },
          ],
        });
      }
      return okJson({}, 404);
    });

    const ctrl = new PublicSupplierPortalController(makeConfig(), proxy);

    // Malformed token -> 400 with 0 upstream calls
    const badRes = createMockRes();
    await ctrl.getPublicSupplierPortal(
      'short-invalid-token!!',
      { headers: {} } as unknown as Request,
      badRes.res,
    );
    expect(badRes.getStatus()).toBe(HttpStatus.BAD_REQUEST);
    expect(request).not.toHaveBeenCalled();

    // Valid token -> merges real categories & strips bankAccountNo
    const goodRes = createMockRes();
    await ctrl.getPublicSupplierPortal(
      VALID_TOKEN,
      { headers: {} } as unknown as Request,
      goodRes.res,
    );
    expect(goodRes.getStatus()).toBe(HttpStatus.OK);
    expect(goodRes.headers['cache-control']).toBe('no-store');
    const data = goodRes.getBody().data as Record<string, unknown>;
    expect((data.supplier as Record<string, unknown>).bankAccountNo).toBeUndefined();
    expect((data.supplier as Record<string, unknown>).code).toBe('SUP-A-SILK');
    expect(data.categories).toEqual([
      { id: 'cat-1', name: 'Áo Sơ Mi Nam', slug: 'ao-so-mi' },
    ]);
  });

  it('guards upload-image behind active token check and strict PNG/JPEG/WEBP magic bytes (blocking SVG/HTML)', async () => {
    expect(detectPortalImageMagicBytes(VALID_PNG_BUFFER)).toEqual({
      valid: true,
      mimeType: 'image/png',
      ext: 'png',
    });
    expect(
      detectPortalImageMagicBytes(
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
      ),
    ).toEqual({ valid: false });

    let tokenValid = false;
    const { proxy, request } = makeProxyService(async (opts) => {
      if (opts.url.includes('/v1/procurement/public-portal/')) {
        return tokenValid
          ? okJson({
              success: true,
              data: { supplier: { id: '11111111-1111-4111-8111-111111111101' } },
            })
          : okJson({ message: 'Revoked' }, 403);
      }
      if (opts.url.includes('/v1/media/upload')) {
        return okJson({
          success: true,
          data: {
            id: 'asset-1',
            bucketName: 'atelier-public',
            originalKey: 'uploads/supplier-sample-1.png',
            publicUrl:
              'http://127.0.0.1:9000/atelier-public/uploads/supplier-sample-1.png',
          },
        });
      }
      return okJson({}, 404);
    });

    const ctrl = new PublicSupplierPortalController(makeConfig(), proxy);

    // Revoked token -> 403 BEFORE media upload is ever called
    const revokedRes = createMockRes();
    await ctrl.uploadPublicProposalImage(
      VALID_TOKEN,
      {
        fileName: 'mau-ao.png',
        mimeType: 'image/png',
        dataBase64: VALID_PNG_BUFFER.toString('base64'),
      },
      { headers: {} } as unknown as Request,
      revokedRes.res,
    );
    expect(revokedRes.getStatus()).toBe(HttpStatus.FORBIDDEN);
    expect(request).toHaveBeenCalledTimes(1);

    // Active token + SVG disguised as PNG -> 400 INVALID_MAGIC_BYTES
    tokenValid = true;
    const svgRes = createMockRes();
    await ctrl.uploadPublicProposalImage(
      VALID_TOKEN,
      {
        fileName: 'xss.png',
        mimeType: 'image/png',
        dataBase64: Buffer.from('<html><body><script>1</script></body></html>').toString(
          'base64',
        ),
      },
      { headers: {} } as unknown as Request,
      svgRes.res,
    );
    expect(svgRes.getStatus()).toBe(HttpStatus.BAD_REQUEST);

    // Active token + valid PNG -> 200 with real storage URL
    const okRes = createMockRes();
    await ctrl.uploadPublicProposalImage(
      VALID_TOKEN,
      {
        fileName: 'mau-so-mi-linen.png',
        mimeType: 'image/png',
        dataBase64: VALID_PNG_BUFFER.toString('base64'),
      },
      { headers: {} } as unknown as Request,
      okRes.res,
    );
    expect(okRes.getStatus()).toBe(HttpStatus.OK);
    const uploaded = okRes.getBody().data as Record<string, unknown>;
    expect(uploaded.url).toBe(
      'http://127.0.0.1:9000/atelier-public/uploads/supplier-sample-1.png',
    );
    expect(uploaded.mediaUrl).toBe(uploaded.url);
  });

  it('redacts rawToken from audit_logs, applies Layer-5 cost redaction, and executes atomic 2-service approve (:4002 DRAFT -> :4004 supplier_sku_catalog)', async () => {
    expect(normalizeCatalogSizeCode('2xl')).toBe('XXL');
    expect(normalizeCatalogSizeCode('Free Size')).toBe('FREESIZE');
    expect(
      redactRawTokenForAudit({
        tokenId: 'tok-1',
        rawToken: VALID_TOKEN,
        tokenPrefix: 'a1b2c3d4e5',
      }),
    ).toEqual({
      tokenId: 'tok-1',
      tokenPrefix: 'a1b2c3d4e5',
    });

    let proposalStatus = 'PENDING_REVIEW';
    const captured: {
      catalogCreateBody: Record<string, unknown> | null;
      inventoryApproveBody: Record<string, unknown> | null;
    } = {
      catalogCreateBody: null,
      inventoryApproveBody: null,
    };

    const { proxy } = makeProxyService(async (opts) => {
      if (
        opts.method === 'POST' &&
        opts.url.includes('/v1/procurement/suppliers/sup-1/portal-token')
      ) {
        return okJson(
          {
            success: true,
            data: {
              hasActiveToken: true,
              tokenId: 'tok-uuid-1',
              rawToken: VALID_TOKEN,
              tokenPrefix: VALID_TOKEN.slice(0, 10),
              supplierId: 'sup-1',
              supplierCode: 'SUP-A-SILK',
              supplierName: 'Xưởng Lụa Bảo Lộc',
              expiresAt: null,
              createdAt: '2026-12-28T04:00:00.000Z',
            },
          },
          201,
        );
      }
      if (opts.method === 'GET' && opts.url.endsWith('/v1/procurement/proposals')) {
        return okJson({
          success: true,
          data: {
            pendingCount: 1,
            totalCount: 1,
            openRfqs: [],
            items: [
              {
                id: 'prop-1',
                proposalCode: 'SPP-20261228-9A1B',
                productName: 'Áo Sơ Mi Linen Cổ Tàu',
                proposedUnitCostVnd: 245000,
                unitCostVnd: 245000,
                moq: 20,
              },
            ],
          },
        });
      }
      if (opts.method === 'GET' && opts.url.endsWith('/v1/procurement/proposals/prop-1')) {
        return okJson({
          success: true,
          data: {
            id: 'prop-1',
            proposalCode: 'SPP-20261228-9A1B',
            supplierId: '11111111-1111-4111-8111-111111111101',
            productName: 'Áo Sơ Mi Linen Cổ Tàu',
            categorySlug: 'ao-so-mi',
            fabricComposition: '100% Linen tưng 185gsm',
            proposedUnitCostVnd: 245000,
            moq: 20,
            leadTimeDays: 7,
            colors: [
              { name: 'Trắng Kem', hex: '#F5F2EB' },
              { name: 'Xanh Navy', hex: '#1B2A4A' },
            ],
            sizes: ['M', 'L', 'XL'],
            primaryImageUrl:
              'http://127.0.0.1:9000/atelier-public/uploads/supplier-sample-1.png',
            status: proposalStatus,
          },
        });
      }
      if (opts.method === 'POST' && opts.url.endsWith('/v1/catalog/admin/products')) {
        captured.catalogCreateBody = opts.body as Record<string, unknown>;
        const variants = (captured.catalogCreateBody.variants as Array<Record<string, unknown>>) ?? [];
        return okJson(
          {
            success: true,
            data: {
              id: '88888888-4444-4444-8888-121212121212',
              status: 'DRAFT',
              // Intentionally omit inline SKUs to also test Step C GET fallback!
              variants: variants.map((v, idx) => ({
                id: `var-${idx + 1}`,
                colorName: v.colorName,
              })),
            },
          },
          201,
        );
      }
      if (
        opts.method === 'GET' &&
        opts.url.endsWith(
          '/v1/catalog/admin/products/88888888-4444-4444-8888-121212121212',
        )
      ) {
        const variants =
          (captured.catalogCreateBody?.variants as Array<{
            colorName: string;
            skus: Array<{ skuCode: string; sizeCode: string }>;
          }>) ?? [];
        let seq = 1;
        return okJson({
          success: true,
          data: {
            id: '88888888-4444-4444-8888-121212121212',
            status: 'DRAFT',
            variants: variants.map((v, idx) => ({
              id: `var-${idx + 1}`,
              colorName: v.colorName,
              skus: v.skus.map((s) => ({
                id: `00000000-0000-4000-8000-${String(seq++).padStart(12, '0')}`,
                skuCode: s.skuCode,
                sizeCode: s.sizeCode,
              })),
            })),
          },
        });
      }
      if (
        opts.method === 'PATCH' &&
        opts.url.endsWith('/v1/procurement/proposals/prop-1/approve')
      ) {
        captured.inventoryApproveBody = opts.body as Record<string, unknown>;
        proposalStatus = 'APPROVED';
        return okJson({
          success: true,
          data: {
            id: 'prop-1',
            status: 'APPROVED',
            approvedProductId: '88888888-4444-4444-8888-121212121212',
          },
        });
      }
      return okJson({}, 404);
    });

    const auditCalls: Array<Record<string, unknown>> = [];
    const auditRecord = vi.fn(async (entry: Record<string, unknown>) => {
      auditCalls.push(entry);
      return 'audit-id-1';
    });
    const audit = { record: auditRecord } as unknown as AuditLoggerService;
    const config = makeConfig();
    const svc = new SupplierOnboardingService(config, proxy, audit);
    const ctrl = new SupplierOnboardingController(config, proxy, svc);

    // 1. Issue token -> returns rawToken to admin caller, but NEVER logs rawToken to audit_logs
    const issueRes = createMockRes();
    await ctrl.issueSupplierPortalToken(
      'sup-1',
      { expiresInDays: 30 },
      { headers: {}, socket: { remoteAddress: '127.0.0.1' } } as unknown as Request,
      issueRes.res,
      makeUser([Role.SUPER_ADMIN]),
    );
    expect(issueRes.getStatus()).toBe(HttpStatus.CREATED);
    const issuedData = issueRes.getBody().data as Record<string, unknown>;
    expect(issuedData.rawToken).toBe(VALID_TOKEN);
    const auditCallArg = auditCalls[0]!;
    expect(auditCallArg.action).toBe('SUPPLIER_PORTAL_TOKEN_ISSUED');
    expect(JSON.stringify(auditCallArg.afterJsonb)).not.toContain(VALID_TOKEN);

    // 2. Layer-5 redaction on GET proposals for non-cost role (ORDER_STAFF)
    const staffListRes = createMockRes();
    await ctrl.listProposals(
      {},
      { headers: {} } as unknown as Request,
      staffListRes.res,
      makeUser([Role.ORDER_STAFF]),
    );
    expect(JSON.stringify(staffListRes.getBody())).not.toMatch(/unitCostVnd/i);

    // 3. Approve proposal -> creates DRAFT product (2 colors x 3 sizes = 6 SKUs) on :4002 & links all 6 SKUs on :4004
    const approveRes = createMockRes();
    await ctrl.approveProposal(
      'prop-1',
      { retailPriceVnd: 589000, reviewNote: 'Chất vải linen đạt chuẩn phom mới' },
      { headers: {}, socket: { remoteAddress: '127.0.0.1' } } as unknown as Request,
      approveRes.res,
      makeUser([Role.SUPER_ADMIN]),
    );
    expect(approveRes.getStatus()).toBe(HttpStatus.OK);
    expect(captured.catalogCreateBody?.status).toBe('DRAFT');
    expect(captured.catalogCreateBody?.basePriceVnd).toBe(589000);
    expect(captured.catalogCreateBody?.costPriceVnd).toBe(245000);

    const approveData = approveRes.getBody().data as Record<string, unknown>;
    expect(approveData.productId).toBe('88888888-4444-4444-8888-121212121212');
    expect(approveData.createdSkusCount).toBe(6);
    expect(
      (captured.inventoryApproveBody?.skus as Array<Record<string, unknown>>)?.length,
    ).toBe(6);

    // Re-approving an already-APPROVED proposal throws 409 Conflict
    await expect(
      svc.approveProposal(
        'prop-1',
        { retailPriceVnd: 589000 },
        makeUser([Role.SUPER_ADMIN]),
        'corr-dup-approve',
      ),
    ).rejects.toBeInstanceOf(ConflictException);
  });
});
