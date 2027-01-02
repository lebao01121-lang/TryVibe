import 'reflect-metadata';
import { ForbiddenException, HttpException, HttpStatus, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  getAdminUserRealtimeRoom,
  LoyaltyTier,
  Permission,
  Role,
  ROLE_PERMISSIONS,
  type JwtAccessPayload,
} from '@atelier/contracts';
import type { NextFunction, Request, Response } from 'express';
import type { Server, Socket } from 'socket.io';
import { describe, expect, it, vi } from 'vitest';
import { AdminFinancialReportsController } from '../admin/admin-financial-reports.controller';
import type { AdminFinancialReportsService } from '../admin/admin-financial-reports.service';
import { AdminP2Controller } from '../admin/admin-p2.controller';
import { AuthProxyService, StorefrontAuthBffController } from '../auth/auth-bff.controller';
import type { CacheInvalidationService } from '../common/cache-invalidation.service';
import type { HttpProxyService, ProxyRequestOptions } from '../common/http-proxy.service';
import { PublicOriginLearnerService } from '../common/public-origin-learner.service';
import type { BffRedisService } from '../common/redis.service';
import { DEFAULT_CSRF_ORIGINS, type BffConfig } from '../config/env';
import {
  createRealtimeCorsOriginValidator,
  getUserRealtimeRoom,
  isChatAdminUser,
  RealtimeGateway,
} from '../realtime/realtime.gateway';
import type { AuditLoggerService } from './audit-logger.service';
import { RequirePermissions, type AuthenticatedRequest } from './auth-types';
import {
  AdminPortalGuard,
  CsrfOriginGuard,
  CustomerAuthGuard,
  isAllowedCsrfOrigin,
  JwtAuthGuard,
} from './guards';
import type { JwtVerifierService } from './jwt-verifier.service';
import { TieredRateLimitMiddleware } from './rate-limit.middleware';

function makeConfig(overrides: Partial<BffConfig> = {}): BffConfig {
  return {
    serviceName: '@atelier/bff',
    port: 4000,
    nodeEnv: 'development',
    appEnv: '',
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
    revalidateSecret: 'rev-secret',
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
    ...overrides,
  };
}

function makeUser(role: Role, overrides: Partial<JwtAccessPayload> = {}): JwtAccessPayload {
  const now = Math.floor(Date.now() / 1000);
  return {
    sub: `user-${role.toLowerCase()}`,
    email: `${role.toLowerCase()}@tryvibe.vn`,
    roles: [role],
    permissions: [...(ROLE_PERMISSIONS[role] ?? [])],
    permissionVersion: 1,
    mfaVerified: role === Role.SUPER_ADMIN || role === Role.WAREHOUSE_MANAGER,
    mfaRequired: false,
    supplierId: null,
    loyaltyTier: LoyaltyTier.MEMBER,
    jti: `jti-${role.toLowerCase()}`,
    iat: now - 10,
    exp: now + 900,
    ...overrides,
  };
}

class DummyProtectedController {
  @RequirePermissions(Permission.ORDER_MANAGE)
  manageOrders(): void {}
}

function createExecContext(
  req: Partial<AuthenticatedRequest>,
  handler: (...args: never[]) => unknown = DummyProtectedController.prototype.manageOrders,
  cls: new (...args: never[]) => unknown = DummyProtectedController,
): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => req,
      getResponse: () => ({}),
      getNext: () => undefined,
    }),
    getHandler: () => handler,
    getClass: () => cls,
  } as unknown as ExecutionContext;
}

describe('Security Remediation Wave 2 (BFF): V-02, V-03, V-08, V-14, V-15 & V-17', () => {
  it('V-02: blocks opt-in 2FA users (mfaRequired=true, mfaVerified=false) across JwtAuthGuard, CustomerAuthGuard, AdminPortalGuard & Socket.io while allowing /auth/2fa/* and /auth/logout', async () => {
    const preMfaStaff = makeUser(Role.ORDER_STAFF, { mfaRequired: true, mfaVerified: false });
    const preMfaCustomer = makeUser(Role.CUSTOMER, { mfaRequired: true, mfaVerified: false });
    const config = makeConfig();

    const makeVerifier = (u: JwtAccessPayload) =>
      ({
        verifyRequest: vi.fn(async (req: AuthenticatedRequest) => {
          req.user = u;
          return u;
        }),
        verifyAccessToken: vi.fn(async () => u),
      }) as unknown as JwtVerifierService;

    // 1. JwtAuthGuard blocks regular endpoints, allows /auth/2fa/* and /auth/logout
    const jwtGuard = new JwtAuthGuard(makeVerifier(preMfaStaff));
    await expect(
      jwtGuard.canActivate(createExecContext({ originalUrl: '/api/v1/admin/orders', headers: {} })),
    ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });
    await expect(
      jwtGuard.canActivate(createExecContext({ originalUrl: '/api/v1/auth/2fa/totp/verify', headers: {} })),
    ).resolves.toBe(true);
    await expect(
      jwtGuard.canActivate(createExecContext({ originalUrl: '/api/v1/auth/logout', headers: {} })),
    ).resolves.toBe(true);

    // 2. CustomerAuthGuard blocks pre-MFA customer
    const custGuard = new CustomerAuthGuard(makeVerifier(preMfaCustomer), config);
    await expect(
      custGuard.canActivate(createExecContext({ originalUrl: '/bff/v1/storefront/orders', headers: {} })),
    ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });

    // 3. AdminPortalGuard blocks pre-MFA ORDER_STAFF even though ORDER_STAFF is not in MFA_REQUIRED_ROLES
    const adminGuard = new AdminPortalGuard(new Reflector(), config);
    expect(() =>
      adminGuard.canActivate(createExecContext({ user: preMfaStaff, headers: {} })),
    ).toThrow(HttpException);

    // 4. Socket.io handshake rejects pre-MFA token
    const gateway = new RealtimeGateway(
      config,
      makeVerifier(preMfaStaff),
      {} as HttpProxyService,
      { getSafe: vi.fn().mockResolvedValue(null) } as unknown as BffRedisService,
    );
    const sock = {
      id: 'sock-premfa',
      data: {},
      handshake: { auth: { token: 'pre-mfa-jwt' }, headers: {} },
    } as unknown as Socket;
    const auth = await (gateway as unknown as { resolveSocketAuth: (s: Socket) => Promise<{ isAuthenticated: boolean; isAdmin: boolean } | null> }).resolveSocketAuth(sock);
    expect(auth?.isAuthenticated).toBe(false);
    expect(auth?.isAdmin).toBe(false);
  });

  it('V-03: enforces dynamic JWT permissions strictly without static ROLE_PERMISSIONS fallback', async () => {
    const config = makeConfig();
    const adminGuard = new AdminPortalGuard(new Reflector(), config);

    // ORDER_STAFF with ORDER_MANAGE revoked via IAM matrix -> 403 Forbidden
    const revokedOrderStaff = makeUser(Role.ORDER_STAFF, {
      permissions: [Permission.ORDER_READ],
    });
    expect(() =>
      adminGuard.canActivate(createExecContext({ user: revokedOrderStaff, headers: {} })),
    ).toThrow(HttpException);

    // ORDER_STAFF retaining ORDER_MANAGE -> allowed
    const validOrderStaff = makeUser(Role.ORDER_STAFF, {
      permissions: [Permission.ORDER_MANAGE],
    });
    expect(adminGuard.canActivate(createExecContext({ user: validOrderStaff, headers: {} }))).toBe(
      true,
    );

    // Socket.io isChatAdminUser rejects ORDER_STAFF when chatbot permissions were revoked
    expect(isChatAdminUser(revokedOrderStaff)).toBe(false);
    expect(
      isChatAdminUser(
        makeUser(Role.ORDER_STAFF, { permissions: [Permission.CHATBOT_SESSION_READ] }),
      ),
    ).toBe(true);

    // AdminFinancialReportsController rejects WAREHOUSE_MANAGER whose INVENTORY_PO_READ was revoked
    const reportsCtrl = new AdminFinancialReportsController(
      config,
      {} as AdminFinancialReportsService,
    );
    const revokedWh = makeUser(Role.WAREHOUSE_MANAGER, { permissions: [] });
    await expect(
      reportsCtrl.getInboundTimeline(
        {},
        { headers: {} } as Request,
        {} as Response,
        revokedWh,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('V-08: PublicOriginLearnerService disables learning in production and never trusts loopback X-Forwarded-Host outside allowlist', async () => {
    const calls: ProxyRequestOptions[] = [];
    const proxy = {
      request: vi.fn(async (opts: ProxyRequestOptions) => {
        calls.push(opts);
        return { ok: true, status: 200, body: { ok: true } };
      }),
    } as unknown as HttpProxyService;

    // 1. Production: completely disabled even for allowlisted or loopback X-Forwarded-Host
    const prodLearner = new PublicOriginLearnerService(
      makeConfig({ nodeEnv: 'production', corsAllowedOrigins: ['https://shop.tryvibe.vn'] }),
      proxy,
    );
    prodLearner.observeRequest({
      headers: {
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'attacker.evil.example',
      },
      socket: { remoteAddress: '127.0.0.1' },
    } as unknown as Request);
    prodLearner.observeRequest({
      headers: { origin: 'https://shop.tryvibe.vn' },
      socket: { remoteAddress: '127.0.0.1' },
    } as unknown as Request);

    // 2. Development: loopback peer with spoofed X-Forwarded-Host MUST be ignored (no trustedLocalReverseProxy)
    const devLearner = new PublicOriginLearnerService(makeConfig({ nodeEnv: 'development' }), proxy);
    devLearner.observeRequest({
      headers: {
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'attacker.evil.example',
      },
      socket: { remoteAddress: '127.0.0.1' },
    } as unknown as Request);

    await new Promise((r) => setTimeout(r, 15));
    expect(calls).toHaveLength(0);
  });

  it('V-14: disconnects active Socket.io sessions on lock/delete/logout and fails closed via getStrict for Admin sockets in production', async () => {
    const disconnectCalls: Array<{ rooms: unknown; close: unknown }> = [];
    const mockServer = {
      to: vi.fn(() => ({ to: vi.fn(() => ({ emit: vi.fn() })), emit: vi.fn() })),
      in: vi.fn((rooms: unknown) => ({
        disconnectSockets: vi.fn((close?: boolean) => {
          disconnectCalls.push({ rooms, close });
        }),
      })),
    } as unknown as Server;

    const prodConfig = makeConfig({ nodeEnv: 'production' });
    const failingRedis = {
      getStrict: vi.fn(async () => {
        throw new Error('Redis unavailable');
      }),
      getSafe: vi.fn(async () => null),
    } as unknown as BffRedisService;

    const gateway = new RealtimeGateway(
      prodConfig,
      { verifyAccessToken: vi.fn(async () => makeUser(Role.SUPER_ADMIN)) } as unknown as JwtVerifierService,
      {} as HttpProxyService,
      failingRedis,
    );
    gateway.server = mockServer;

    // 1. STATUS_UPDATED (LOCKED) immediately disconnects user & admin rooms
    gateway.emitAuthPermissionsUpdated({
      userId: 'locked-staff-1',
      reason: 'STATUS_UPDATED',
      status: 'LOCKED',
      updatedAt: new Date().toISOString(),
    } as never);
    expect(disconnectCalls).toContainEqual({
      rooms: [getUserRealtimeRoom('locked-staff-1'), getAdminUserRealtimeRoom('locked-staff-1')],
      close: true,
    });

    // 2. Logout disconnects active sockets for the authenticated user
    const proxyStub = {
      request: vi.fn(async () => ({ ok: true, status: 200, body: { loggedOut: true }, rawText: '', contentType: 'application/json', setCookies: [] })),
      sendProxyResponse: vi.fn(),
      extractClientIp: () => '127.0.0.1',
    } as unknown as HttpProxyService;
    const authProxy = new AuthProxyService(prodConfig, proxyStub);
    const authCtrl = new StorefrontAuthBffController(
      authProxy,
      { verifyRequestOptional: vi.fn(async () => makeUser(Role.ORDER_STAFF, { sub: 'logout-u1' })) } as unknown as JwtVerifierService,
      gateway,
    );
    await authCtrl.logout({ headers: {} } as Request, {} as Response, {});
    expect(disconnectCalls).toContainEqual({
      rooms: [getUserRealtimeRoom('logout-u1'), getAdminUserRealtimeRoom('logout-u1')],
      close: true,
    });

    // 3. DELETE /users/:id disconnects active sockets
    const p2Ctrl = new AdminP2Controller(
      prodConfig,
      proxyStub,
      {} as CacheInvalidationService,
      failingRedis,
      { record: vi.fn() } as unknown as AuditLoggerService,
      undefined,
      gateway,
    );
    await p2Ctrl.deleteUser(
      'deleted-staff-9',
      { headers: {} } as Request,
      {} as Response,
      makeUser(Role.SUPER_ADMIN),
    );
    expect(disconnectCalls).toContainEqual({
      rooms: [getUserRealtimeRoom('deleted-staff-9'), getAdminUserRealtimeRoom('deleted-staff-9')],
      close: true,
    });

    // 4. Admin socket fails closed in production when Redis getStrict throws
    const adminSock = {
      id: 'sock-admin-failclosed',
      data: {},
      handshake: { auth: { token: 'valid-admin-jwt' }, headers: {} },
      disconnect: vi.fn(),
    } as unknown as Socket;
    const authResult = await (gateway as unknown as { resolveSocketAuth: (s: Socket) => Promise<unknown> }).resolveSocketAuth(adminSock);
    expect(authResult).toBeNull();
    expect(adminSock.disconnect).toHaveBeenCalledWith(true);
    expect(failingRedis.getStrict).toHaveBeenCalled();
  });

  it('V-15: rate limits oauth/:provider/start, change-password, me/profile, refresh, agency-settings & /api/v1/storefront/orders/lookup', async () => {
    const config = makeConfig({ trustProxyCidrs: [] });
    const redis = {
      incrWithTtlSafe: vi.fn().mockResolvedValue(null),
      getSafe: vi.fn().mockResolvedValue(null),
    } as unknown as BffRedisService;
    const middleware = new TieredRateLimitMiddleware(config, redis);

    const runHit = async (method: string, url: string) => {
      const headers = new Map<string, string>();
      let status = 200;
      const res = {
        setHeader: (k: string, v: string) => headers.set(k.toLowerCase(), v),
        status: (code: number) => {
          status = code;
          return res;
        },
        json: vi.fn(),
      } as unknown as Response;
      const next: NextFunction = vi.fn();
      await middleware.use(
        { method, originalUrl: url, url, headers: {}, socket: { remoteAddress: '203.0.113.55' } } as unknown as Request,
        res,
        next,
      );
      return { status, limit: headers.get('x-ratelimit-limit'), next };
    };

    expect((await runHit('GET', '/api/v1/auth/oauth/google/start')).limit).toBe('30');
    expect((await runHit('POST', '/api/v1/auth/refresh')).limit).toBe('60');
    expect((await runHit('POST', '/api/v1/auth/change-password')).limit).toBe('10');
    expect((await runHit('PATCH', '/api/v1/auth/me/profile')).limit).toBe('10');
    expect((await runHit('PUT', '/api/v1/admin/agency-settings/banking')).limit).toBe('10');
    expect((await runHit('POST', '/api/v1/storefront/orders/lookup/rma')).limit).toBe('30');
  });

  it('V-17: rejects Dev Tunnels & LAN origins in staging on CsrfOriginGuard and Socket.io CORS validator', () => {
    const tunnelOrigin = 'https://evil-3000.asse.devtunnels.ms';
    const lanOrigin = 'http://192.168.1.50:3000';

    expect(isAllowedCsrfOrigin(tunnelOrigin, DEFAULT_CSRF_ORIGINS, 'development')).toBe(true);
    expect(isAllowedCsrfOrigin(tunnelOrigin, DEFAULT_CSRF_ORIGINS, 'staging')).toBe(false);
    expect(isAllowedCsrfOrigin(lanOrigin, DEFAULT_CSRF_ORIGINS, 'staging')).toBe(false);

    const stagingCsrfGuard = new CsrfOriginGuard(makeConfig({ nodeEnv: 'staging' }));
    expect(() =>
      stagingCsrfGuard.canActivate(
        createExecContext({
          originalUrl: '/bff/v1/auth/refresh',
          headers: {
            origin: tunnelOrigin,
            'x-csrf-token': 'tok-123',
            cookie: 'atelier_csrf_token=tok-123',
          },
        }),
      ),
    ).toThrow(HttpException);

    const prevNodeEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = 'staging';
      const validator = createRealtimeCorsOriginValidator(() => ['https://staging.tryvibe.vn']);
      let allowedResult: boolean | undefined;
      validator(tunnelOrigin, (_err, allow) => {
        allowedResult = allow;
      });
      expect(allowedResult).toBe(false);
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
    }
  });
});
