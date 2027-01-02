import * as crypto from 'node:crypto';
import { HttpException, HttpStatus } from '@nestjs/common';
import type { ArgumentsHost } from '@nestjs/common';
import {
  canReadCostPrice,
  ErrorCode,
  Permission,
  redactRestrictedFields,
  Role,
  type JwtAccessPayload,
} from '@atelier/contracts';
import type { Request, Response } from 'express';
import type { Socket } from 'socket.io';
import { describe, expect, it, vi } from 'vitest';
import { BffGlobalExceptionFilter } from '../common/bff-exception.filter';
import { AdminOpsController } from '../admin/admin-ops.controller';
import { AgencyConfigSyncService } from '../admin/agency-config-sync.service';
import { prepareRedactedExportDataset } from '../admin/bi-export.util';
import { HttpProxyService } from '../common/http-proxy.service';
import { BffRedisService } from '../common/redis.service';
import { redactBffLayer5Fields } from '../common/sanitize';
import type { BffConfig } from '../config/env';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { AuditLoggerService } from './audit-logger.service';
import type { AuthenticatedRequest } from './auth-types';
import { JwtVerifierService } from './jwt-verifier.service';
import { TieredRateLimitMiddleware } from './rate-limit.middleware';
import { isSafeSupplierPortalAssetUrl } from '../storefront/public-supplier-portal.controller';
import { StorefrontBffService } from '../storefront/storefront-bff.controller';
import { StorefrontStage8GrowthController } from '../storefront/storefront-stage8-growth.controller';

function makeBffConfig(overrides: Partial<BffConfig> = {}): BffConfig {
  const authUrl = 'http://127.0.0.1:4001';
  const catalogUrl = 'http://127.0.0.1:4002';
  const invUrl = 'http://127.0.0.1:4003';
  const cartUrl = 'http://127.0.0.1:4005';
  const orderUrl = 'http://127.0.0.1:4006';
  const paymentUrl = 'http://127.0.0.1:4007';
  const notifyUrl = 'http://127.0.0.1:4008';
  const tryonUrl = 'http://127.0.0.1:4009';
  const copilotUrl = 'http://127.0.0.1:4010';
  const mediaUrl = 'http://127.0.0.1:4004';
  return {
    serviceName: '@atelier/bff',
    port: 4000,
    nodeEnv: 'production',
    appEnv: 'production',
    internalServiceSecret: 'round2-test-internal-secret-0123456789',
    guestOrderTokenSecret: 'round2-test-guest-secret-0123456789',
    revalidateSecret: 'round2-test-revalidate-secret-0123456789',
    storefrontUrl: 'https://tryvibe.vn',
    corsAllowedOrigins: ['https://tryvibe.vn', 'https://admin.tryvibe.vn'],
    trustProxyCidrs: ['127.0.0.1/32'],
    redisUrl: 'redis://127.0.0.1:6379',
    rabbitmqManagementUrl: 'http://127.0.0.1:15672',
    rabbitmqManagementUser: 'guest',
    rabbitmqManagementPass: 'guest',
    catalogServiceUrl: catalogUrl,
    inventoryServiceUrl: invUrl,
    cartOutfitServiceUrl: cartUrl,
    orderRmaServiceUrl: orderUrl,
    paymentPromoServiceUrl: paymentUrl,
    notifyReviewServiceUrl: notifyUrl,
    aiTryonServiceUrl: tryonUrl,
    mcpCopilotServiceUrl: copilotUrl,
    mediaPipelineServiceUrl: mediaUrl,
    upstreams: {
      authCustomerUrl: authUrl,
      catalogLookbookUrl: catalogUrl,
      inventoryUrl: invUrl,
      mediaPipelineUrl: mediaUrl,
      cartOutfitUrl: cartUrl,
      orderRmaUrl: orderUrl,
      paymentPromoUrl: paymentUrl,
      notifyReviewUrl: notifyUrl,
      aiTryOnUrl: tryonUrl,
      mcpCopilotUrl: copilotUrl,
    },
    ...overrides,
  } as BffConfig;
}

function signRs256Jwt(privateKey: crypto.KeyObject, payload: Record<string, unknown>): string {
  const headerB64 = Buffer.from(
    JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'r2-kid' }),
  ).toString('base64url');
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto
    .sign('RSA-SHA256', Buffer.from(`${headerB64}.${payloadB64}`, 'utf8'), privateKey)
    .toString('base64url');
  return `${headerB64}.${payloadB64}.${sig}`;
}

describe('Round 2 Security & Hardening Regressions (@atelier/bff)', () => {
  it('R2-H01 (V-02 + V-26a/b): verifyRequestOptional rejects Step-1 Pre-2FA JWTs with 403 MFA_REQUIRED unless allowPendingMfa=true', async () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = publicKey.export({ format: 'jwk' });
    const config = makeBffConfig({ nodeEnv: 'test', appEnv: 'test' });
    const redis = {
      getSafe: vi.fn(async () => null),
      getStrict: vi.fn(async () => null),
      isConnected: () => true,
    } as unknown as BffRedisService;

    const verifier = new JwtVerifierService(config, redis);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ keys: [{ ...jwk, kid: 'r2-kid', alg: 'RS256', use: 'sig' }] }), {
        status: 200,
      }),
    );

    const nowSec = Math.floor(Date.now() / 1000);
    const step1Customer2faJwt = signRs256Jwt(privateKey, {
      sub: '11111111-1111-4111-8111-111111111111',
      email: 'customer2fa@tryvibe.vn',
      roles: [Role.CUSTOMER],
      permissions: [],
      permissionVersion: 1,
      supplierId: null,
      loyaltyTier: 'MEMBER',
      mfaRequired: true,
      mfaVerified: false,
      jti: 'jti-step1-cust',
      iat: nowSec,
      exp: nowSec + 900,
    });
    const step1SuperAdminJwt = signRs256Jwt(privateKey, {
      sub: '22222222-2222-4222-8222-222222222222',
      email: 'admin@tryvibe.vn',
      roles: [Role.SUPER_ADMIN],
      permissions: [],
      permissionVersion: 1,
      supplierId: null,
      loyaltyTier: 'MEMBER',
      mfaRequired: false,
      mfaVerified: false,
      jti: 'jti-step1-admin',
      iat: nowSec,
      exp: nowSec + 900,
    });

    await expect(
      verifier.verifyRequestOptional({
        headers: { authorization: `Bearer ${step1Customer2faJwt}` },
      } as AuthenticatedRequest),
    ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });

    await expect(
      verifier.verifyRequestOptional({
        headers: { authorization: `Bearer ${step1SuperAdminJwt}` },
      } as AuthenticatedRequest),
    ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });

    // Logout explicitly passes { allowPendingMfa: true } so user can abort a pending 2FA session
    const logoutPayload = await verifier.verifyRequestOptional(
      { headers: { authorization: `Bearer ${step1Customer2faJwt}` } } as AuthenticatedRequest,
      { allowPendingMfa: true },
    );
    expect(logoutPayload?.sub).toBe('11111111-1111-4111-8111-111111111111');

    // Defense-in-depth V-26a/b: pre-2FA admin object cannot unlock bootstrap topology or hero previewMode
    const mockPre2faVerifier = {
      verifyRequestOptional: vi.fn(async () => ({
        sub: '22222222-2222-4222-8222-222222222222',
        email: 'admin@tryvibe.vn',
        roles: [Role.SUPER_ADMIN],
        mfaRequired: true,
        mfaVerified: false,
      })),
    } as unknown as JwtVerifierService;
    const proxyCalls: string[] = [];
    const mockProxy = {
      request: vi.fn(async (opts: { url: string }) => {
        proxyCalls.push(opts.url);
        return { ok: true, status: 200, body: { data: {} }, headers: {} };
      }),
      sendProxyResponse: vi.fn(),
    } as unknown as HttpProxyService;
    const mockCacheRedis = {
      getSafe: vi.fn(async () => JSON.stringify({ data: { activeSlot: null } })),
      setSafe: vi.fn(async () => true),
    } as unknown as BffRedisService;

    const sfSvc = new StorefrontBffService(
      config,
      mockCacheRedis,
      mockProxy,
      undefined as never,
      mockPre2faVerifier,
    );
    const authorized = await (
      sfSvc as unknown as { isAuthorizedBootstrapTopologyCaller(r: Request): Promise<boolean> }
    ).isAuthorizedBootstrapTopologyCaller({ headers: {} } as Request);
    expect(authorized).toBe(false);

    const growthCtrl = new StorefrontStage8GrowthController(
      config,
      mockProxy,
      mockCacheRedis,
      mockPre2faVerifier,
    );
    const resHeaders: Record<string, string> = {};
    const mockRes = {
      setHeader: (k: string, v: string) => {
        resHeaders[k.toLowerCase()] = v;
      },
      status: vi.fn().mockReturnThis(),
      type: vi.fn().mockReturnThis(),
      send: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    } as unknown as Response;
    await growthCtrl.getStorefrontHomeStage(
      { preview: 'true', at: '2099-01-01T00:00:00Z' },
      { headers: {} } as AuthenticatedRequest,
      mockRes,
    );
    expect(resHeaders['x-cache']).not.toBe('BYPASS');
    expect(proxyCalls.some((u) => u.includes('/internal/marketing/home-stage'))).toBe(false);

    vi.restoreAllMocks();
  });

  it('R2-H02: strips Layer-5 WAC/COGS/unitCost fields when WAREHOUSE_MANAGER has PROCUREMENT_COST_PRICE_READ revoked in JWT permissions', () => {
    const revokedWarehouseUser: JwtAccessPayload = {
      sub: '33333333-3333-4333-8333-333333333333',
      email: 'wh@tryvibe.vn',
      roles: [Role.WAREHOUSE_MANAGER],
      permissions: [Permission.INVENTORY_STOCK_READ],
      permissionVersion: 3,
      supplierId: null,
      loyaltyTier: 'MEMBER' as never,
      mfaVerified: true,
      jti: 'jti-wh-revoked',
      iat: 1,
      exp: 9999999999,
    };

    expect(canReadCostPrice(revokedWarehouseUser.roles, revokedWarehouseUser.permissions)).toBe(
      false,
    );

    const samplePayload = {
      skuCode: 'TV-POLO-BLK-L',
      retailPriceVnd: 399_000,
      wacVnd: 145_000,
      cogsVnd: 145_000,
      unitCostVnd: 140_000,
    };
    const bffRedacted = redactBffLayer5Fields(
      samplePayload,
      revokedWarehouseUser.roles,
      revokedWarehouseUser.permissions,
    );
    expect(bffRedacted).toEqual({
      skuCode: 'TV-POLO-BLK-L',
      retailPriceVnd: 399_000,
    });

    const contractsRedacted = redactRestrictedFields(
      samplePayload,
      revokedWarehouseUser.roles,
      revokedWarehouseUser.permissions,
    );
    expect('wacVnd' in contractsRedacted).toBe(false);
    expect('cogsVnd' in contractsRedacted).toBe(false);
    expect('unitCostVnd' in contractsRedacted).toBe(false);

    const exportPrepared = prepareRedactedExportDataset(
      {
        scope: 'inventory_health',
        title: 'Tồn kho',
        subtitle: 'Kiểm thử Layer-5',
        filenamePrefix: 'inv',
        sheetName: 'Inventory',
        columns: [
          { key: 'skuCode', label: 'SKU' },
          { key: 'wacVnd', label: 'Giá vốn WAC', costRestricted: true },
        ],
        rows: [samplePayload],
      },
      revokedWarehouseUser.roles,
      revokedWarehouseUser.permissions,
    );
    expect(exportPrepared.canReadCosts).toBe(false);
    expect(exportPrepared.columns.map((c) => c.key)).toEqual(['skuCode']);
    expect(exportPrepared.rows[0]).toEqual({ skuCode: 'TV-POLO-BLK-L' });
  });

  it('R2-M01: ignores skipLiveVerify=true in production when saving LIVE_SMTP in AgencyConfigSyncService', async () => {
    const prodConfig = makeBffConfig({ nodeEnv: 'production', appEnv: 'production' });
    const calledUrls: string[] = [];
    const proxy = {
      request: vi.fn(async (opts: { url: string }) => {
        calledUrls.push(opts.url);
        if (opts.url.endsWith('/v1/admin/agency-settings/test-email')) {
          return {
            ok: true,
            status: 200,
            body: {
              data: {
                group: 'email_oauth',
                provider: 'SMTP',
                ok: false,
                latencyMs: 3,
                summaryVi: 'SSRF blocked',
                checkedAt: new Date().toISOString(),
                errorCode: 'VALIDATION_ERROR',
                errorDetail: 'SSRF_BLOCKED_SMTP_IP',
              },
            },
            headers: {},
          };
        }
        return { ok: true, status: 200, body: { data: {} }, headers: {} };
      }),
      extractClientIp: () => '127.0.0.1',
    } as unknown as HttpProxyService;

    const svc = new AgencyConfigSyncService(prodConfig, proxy);
    const superAdmin: JwtAccessPayload = {
      sub: '44444444-4444-4444-8444-444444444444',
      email: 'owner@tryvibe.vn',
      roles: [Role.SUPER_ADMIN],
      permissions: Object.values(Permission),
      permissionVersion: 1,
      supplierId: null,
      loyaltyTier: 'MEMBER' as never,
      mfaVerified: true,
      jti: 'jti-owner',
      iat: 1,
      exp: 9999999999,
    };

    await expect(
      svc.updateAgencySettingsGroup(
        'email_oauth',
        {
          skipLiveVerify: true,
          currentPassword: 'OwnerStrongPassword!2026',
          payload: {
            emailMode: 'LIVE_SMTP',
            smtpPreset: 'CUSTOM',
            smtpHost: '127.0.0.1',
            smtpPort: 587,
            smtpSecure: false,
            smtpUser: 'owner@tryvibe.vn',
            smtpPass: 'app-pass-1234',
            smtpFromName: 'TryVibe',
            smtpFromEmail: 'no-reply@tryvibe.local',
          },
        },
        { headers: {} } as Request,
        superAdmin,
        'corr-r2-m01',
      ),
    ).rejects.toBeInstanceOf(HttpException);

    expect(calledUrls).toEqual([
      'http://127.0.0.1:4001/v1/admin/agency-settings/test-email',
    ]);
  });

  it('R2-M03 (V-27a): order:subscribe rejects unsigned guestSessionId and accepts HMAC-signed guest cookie token', async () => {
    const config = makeBffConfig({ nodeEnv: 'test', appEnv: 'test' });
    const redis = {
      getSafe: vi.fn(async () => null),
      getReplayEventsSafe: vi.fn(async () => []),
    } as unknown as BffRedisService;
    const jwtVerifier = {
      verifyAccessToken: vi.fn(),
    } as unknown as JwtVerifierService;
    const gateway = new RealtimeGateway(
      config,
      jwtVerifier,
      {} as unknown as HttpProxyService,
      redis,
    );

    vi.spyOn(
      gateway as unknown as {
        fetchOrderForAuthorization: () => Promise<Record<string, unknown>>;
      },
      'fetchOrderForAuthorization',
    ).mockResolvedValue({
      orderCode: 'TV-GUEST-01',
      guestSessionId: 'guest_sess_abc12345',
    });

    const unsignedClient = {
      id: 'sock-unsigned',
      handshake: {
        headers: {},
        auth: { guestSessionId: 'guest_sess_abc12345' },
        address: '203.0.113.50',
      },
      data: {},
      join: vi.fn(),
      emit: vi.fn(),
    } as unknown as Socket;

    const denied = await gateway.handleOrderSubscribe(unsignedClient, {
      orderCode: 'TV-GUEST-01',
      guestSessionId: 'guest_sess_abc12345',
    } as never);
    expect(denied.ok).toBe(false);
    expect(unsignedClient.join).not.toHaveBeenCalled();

    const sig = crypto
      .createHmac('sha256', config.guestOrderTokenSecret!)
      .update('atelier:guest_session:v1:guest_sess_abc12345', 'utf8')
      .digest('base64url');
    const signedToken = `guest_sess_abc12345.${sig}`;

    const signedClient = {
      id: 'sock-signed',
      handshake: {
        headers: {},
        auth: {},
        address: '203.0.113.50',
      },
      data: {},
      join: vi.fn(),
      emit: vi.fn(),
    } as unknown as Socket;

    const allowed = await gateway.handleOrderSubscribe(signedClient, {
      orderCode: 'TV-GUEST-01',
      guestSessionId: signedToken,
    } as never);
    expect(allowed.ok).toBe(true);
    expect(signedClient.join).toHaveBeenCalledWith('order:TV-GUEST-01');
  });

  it('R2-M04c + R2-L04b + R2-L05c/d: enforces webhook/einvoice rate-limits, supplier asset URL safety, trusted DLQ client IP, and BffGlobalExceptionFilter 5xx masking', async () => {
    const config = makeBffConfig();
    const redis = {
      incrWithTtlSafe: vi.fn(async () => null),
      getSafe: vi.fn(async () => null),
    } as unknown as BffRedisService;
    const rl = new TieredRateLimitMiddleware(config, redis);

    const makeRlRes = () => {
      const headers: Record<string, string> = {};
      let statusCode = 200;
      return {
        headers,
        getStatus: () => statusCode,
        res: {
          setHeader: (k: string, v: string) => {
            headers[k.toLowerCase()] = v;
          },
          status: (s: number) => {
            statusCode = s;
            return { json: () => undefined };
          },
        } as unknown as Response,
      };
    };

    const whCapture = makeRlRes();
    let nextCalled = false;
    await rl.use(
      {
        method: 'POST',
        originalUrl: '/api/v1/payments/sepay/webhook',
        headers: {},
        socket: { remoteAddress: '198.51.100.12' },
      } as unknown as Request,
      whCapture.res,
      () => {
        nextCalled = true;
      },
    );
    expect(nextCalled).toBe(true);
    expect(whCapture.headers['x-ratelimit-limit']).toBe('600');

    const einvCapture = makeRlRes();
    await rl.use(
      {
        method: 'POST',
        originalUrl: '/bff/v1/storefront/orders/TV-99/einvoice-request',
        headers: {},
        socket: { remoteAddress: '198.51.100.12' },
      } as unknown as Request,
      einvCapture.res,
      () => undefined,
    );
    expect(einvCapture.headers['x-ratelimit-limit']).toBe('15');

    // R2-L04b supplier portal primaryImageUrl scheme safety
    expect(isSafeSupplierPortalAssetUrl('/storage/atelier-public/sample.webp', true)).toBe(true);
    expect(isSafeSupplierPortalAssetUrl('/products/sample.webp', true)).toBe(true);
    expect(isSafeSupplierPortalAssetUrl('/models/sample.glb', true)).toBe(true);
    expect(isSafeSupplierPortalAssetUrl('javascript:alert(1)', false)).toBe(false);
    expect(isSafeSupplierPortalAssetUrl('http://169.254.169.254/meta', false)).toBe(false);

    // R2-L05c AdminOpsController DLQ replay ignores spoofed x-real-ip from untrusted peer
    const recordedAuditIps: Array<string | undefined> = [];
    const audit = {
      record: vi.fn(async (entry: { ipAddress?: string }) => {
        recordedAuditIps.push(entry.ipAddress);
      }),
    } as unknown as AuditLoggerService;
    const opsCtrl = new AdminOpsController(
      config,
      redis,
      audit,
      {} as unknown as RealtimeGateway,
    );
    vi.spyOn(
      opsCtrl as unknown as { rabbitRequest: () => Promise<unknown[]> },
      'rabbitRequest',
    ).mockResolvedValue([]);
    await opsCtrl.replayDlqQueue(
      'atelier.dlq',
      { count: 1 },
      {
        headers: { 'x-real-ip': '1.2.3.4', 'x-forwarded-for': '5.6.7.8' },
        socket: { remoteAddress: '203.0.113.77' },
      } as unknown as Request,
      {
        sub: '55555555-5555-4555-8555-555555555555',
        email: 'owner@tryvibe.vn',
        roles: [Role.SUPER_ADMIN],
        permissions: Object.values(Permission),
        permissionVersion: 1,
        supplierId: null,
        loyaltyTier: 'MEMBER' as never,
        mfaVerified: true,
        jti: 'jti-ops',
        iat: 1,
        exp: 9999999999,
      },
    );
    expect(recordedAuditIps[0]).toBe('203.0.113.77');

    // R2-L05d BffGlobalExceptionFilter masks raw 5xx Error.message in prod & preserves HttpException
    const prodFilter = new BffGlobalExceptionFilter('@atelier/bff', true);
    let capturedStatus = 0;
    let capturedBody: unknown = null;
    const makeHost = (headers: Record<string, string> = {}) =>
      ({
        switchToHttp: () => ({
          getRequest: () => ({ headers, originalUrl: '/bff/v1/test' }),
          getResponse: () => ({
            headersSent: false,
            status: (code: number) => {
              capturedStatus = code;
              return {
                json: (b: unknown) => {
                  capturedBody = b;
                },
                send: (b: unknown) => {
                  capturedBody = b;
                },
              };
            },
          }),
        }),
      }) as unknown as ArgumentsHost;

    prodFilter.catch(
      new Error('FATAL: relation "secret_ledger_table" does not exist at 10.0.1.9:5432'),
      makeHost({ 'x-correlation-id': 'corr-5xx-mask' }),
    );
    expect(capturedStatus).toBe(500);
    expect(JSON.stringify(capturedBody)).not.toContain('secret_ledger_table');
    expect(capturedBody).toMatchObject({
      error: { code: ErrorCode.INTERNAL_ERROR },
      meta: { correlationId: 'corr-5xx-mask' },
    });

    const http403 = new HttpException({ error: { code: 'FORBIDDEN' } }, HttpStatus.FORBIDDEN);
    prodFilter.catch(http403, makeHost());
    expect(capturedStatus).toBe(403);
    expect(capturedBody).toEqual({ error: { code: 'FORBIDDEN' } });
  });
});
