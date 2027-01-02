import 'reflect-metadata';
import * as crypto from 'node:crypto';
import { HttpException } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AUTH_PERMISSIONS_UPDATED_EVENT,
  CHAT_ADMIN_QUEUE_ROOM,
  ErrorCode,
  getAdminUserRealtimeRoom,
  LoyaltyTier,
  Permission,
  Role,
  type JwtAccessPayload,
} from '@atelier/contracts';
import type { Request, Response } from 'express';
import type { Server, Socket } from 'socket.io';
import { AdminBffController } from '../admin/admin-bff.controller';
import { AppModule } from '../app.module';
import type { CacheInvalidationService } from '../common/cache-invalidation.service';
import type { HttpProxyService, ProxyRequestOptions } from '../common/http-proxy.service';
import type { BffRedisService } from '../common/redis.service';
import { DEFAULT_CSRF_ORIGINS, type BffConfig } from '../config/env';
import {
  getUserRealtimeRoom,
  RealtimeGateway,
  RootRealtimeGateway,
} from '../realtime/realtime.gateway';
import type { AuditLoggerService } from './audit-logger.service';
import { JwtVerifierService } from './jwt-verifier.service';

function createTestConfig(): BffConfig {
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
    internalServiceSecret: 'internal-test-secret',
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

function createCaptureBroadcastServer(connectedSockets: Socket[] = []) {
  const emissions: Array<{ rooms: string[]; event: string; payload: unknown }> = [];
  const socketMap = new Map<string, Socket>(connectedSockets.map((s) => [s.id, s]));

  const createOperator = (rooms: string[]) => ({
    to(nextRoom: string) {
      if (!rooms.includes(nextRoom)) {
        rooms.push(nextRoom);
      }
      return createOperator(rooms);
    },
    emit(event: string, payload: unknown) {
      emissions.push({ rooms: [...rooms], event, payload });
    },
  });

  const server = {
    sockets: socketMap,
    to(room: string) {
      return createOperator([room]);
    },
  } as unknown as Server;

  return { server, emissions };
}

function makeUser(sub: string, roles: Role[], overrides: Partial<JwtAccessPayload> = {}): JwtAccessPayload {
  return {
    sub,
    email: `${sub}@tryvibe.vn`,
    roles,
    permissions: [Permission.ADMIN_RBAC_MANAGE],
    permissionVersion: 2,
    supplierId: null,
    loyaltyTier: LoyaltyTier.MEMBER,
    mfaVerified: true,
    jti: `jti-${sub}`,
    iat: Math.floor(Date.now() / 1000) - 30,
    exp: Math.floor(Date.now() / 1000) + 900,
    ...overrides,
  };
}

describe('BFF Realtime Socket.io auth:permissions_updated & 403 PERMISSION_REVOKED sync', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('auto-joins authenticated Storefront & Admin sockets to user:<id> (plus admin:user:<id>) and registers RealtimeGateway in AppModule', async () => {
    const config = createTestConfig();
    const moduleProviders: unknown[] = Reflect.getMetadata('providers', AppModule) ?? [];
    expect(moduleProviders).toContain(RealtimeGateway);
    expect(moduleProviders).toContain(RootRealtimeGateway);

    const custUser = makeUser('cust-001', [Role.CUSTOMER], { mfaVerified: false, permissions: [] });
    const staffUser = makeUser('staff-001', [Role.ORDER_STAFF], { mfaVerified: false });

    const jwtVerifier = {
      verifyAccessToken: vi.fn(async (token: string) =>
        token === 'cust-token' ? custUser : staffUser,
      ),
    } as unknown as JwtVerifierService;
    const proxy = { request: vi.fn().mockResolvedValue({ ok: true, status: 200, body: {} }) } as unknown as HttpProxyService;
    const redis = { getSafe: vi.fn().mockResolvedValue(null) } as unknown as BffRedisService;

    const gateway = new RealtimeGateway(config, jwtVerifier, proxy, redis);

    const custJoined: string[] = [];
    const custSocket = {
      id: 'sock-cust-1',
      data: {},
      handshake: { auth: { token: 'cust-token' }, headers: {} },
      join: vi.fn(async (room: string) => {
        custJoined.push(room);
      }),
      once: vi.fn(),
    } as unknown as Socket;

    const staffJoined: string[] = [];
    const staffSocket = {
      id: 'sock-staff-1',
      data: {},
      handshake: { auth: { token: 'staff-token' }, headers: {} },
      join: vi.fn(async (room: string) => {
        staffJoined.push(room);
      }),
      once: vi.fn(),
    } as unknown as Socket;

    gateway.handleConnection(custSocket);
    gateway.handleConnection(staffSocket);
    await new Promise((r) => setTimeout(r, 25));

    expect(custJoined).toEqual([getUserRealtimeRoom('cust-001')]);
    expect(custJoined).not.toContain(getAdminUserRealtimeRoom('cust-001'));

    expect(staffJoined).toContain(getUserRealtimeRoom('staff-001'));
    expect(staffJoined).toContain(getAdminUserRealtimeRoom('staff-001'));
    gateway.handleDisconnect(custSocket);
    gateway.handleDisconnect(staffSocket);
  });

  it('emits auth:permissions_updated from AdminBffController on PATCH /users/:id/roles, PATCH /users/:id/status, and PUT /roles/:id/permissions only when upstream.ok', async () => {
    const config = createTestConfig();
    const redis = { getSafe: vi.fn().mockResolvedValue(null) } as unknown as BffRedisService;
    const jwtVerifier = {} as JwtVerifierService;

    let nextUpstream = { ok: true, status: 200, body: {} as unknown };
    const proxy = {
      request: vi.fn(async (_opts: ProxyRequestOptions) => nextUpstream),
      sendProxyResponse: vi.fn(),
    } as unknown as HttpProxyService;

    const authStaffSocket = {
      id: 'sock-live-staff',
      data: {
        isAuthenticated: true,
        isAdmin: true,
        user: { sub: 'staff-77' },
      },
    } as unknown as Socket;

    const realtimeGateway = new RealtimeGateway(config, jwtVerifier, proxy, redis);
    const rootRealtimeGateway = new RootRealtimeGateway(config, jwtVerifier, proxy, redis);
    const rtCapture = createCaptureBroadcastServer([authStaffSocket]);
    const rootCapture = createCaptureBroadcastServer();
    realtimeGateway.server = rtCapture.server;
    rootRealtimeGateway.server = rootCapture.server;

    const controller = new AdminBffController(
      config,
      proxy,
      {} as CacheInvalidationService,
      redis,
      { record: vi.fn() } as unknown as AuditLoggerService,
      realtimeGateway,
      rootRealtimeGateway,
    );

    const dummyReq = { headers: {} } as Request;
    const dummyRes = {} as Response;

    // 1. PATCH /users/:id/roles -> ROLES_UPDATED to user:<id> & admin:user:<id>
    nextUpstream = {
      ok: true,
      status: 200,
      body: {
        data: {
          id: 'user-promote-99',
          roles: [Role.WAREHOUSE_MANAGER],
          permissionVersion: 5,
        },
      },
    };
    await controller.updateUserRoles(
      'user-promote-99',
      { roles: [Role.WAREHOUSE_MANAGER] },
      dummyReq,
      dummyRes,
    );

    expect(rtCapture.emissions).toHaveLength(1);
    expect(rtCapture.emissions[0]?.event).toBe(AUTH_PERMISSIONS_UPDATED_EVENT);
    expect(rtCapture.emissions[0]?.rooms).toEqual([
      getUserRealtimeRoom('user-promote-99'),
      getAdminUserRealtimeRoom('user-promote-99'),
    ]);
    expect(rtCapture.emissions[0]?.payload).toMatchObject({
      userId: 'user-promote-99',
      roles: [Role.WAREHOUSE_MANAGER],
      permissionVersion: 5,
      reason: 'ROLES_UPDATED',
    });
    expect(rootCapture.emissions).toHaveLength(1);

    // 2. PATCH /users/:id/status -> STATUS_UPDATED to user:<id> & admin:user:<id>
    nextUpstream = {
      ok: true,
      status: 200,
      body: {
        data: {
          id: 'user-lock-88',
          status: 'LOCKED',
          permissionVersion: 6,
        },
      },
    };
    await controller.updateUserStatus(
      'user-lock-88',
      { status: 'LOCKED' },
      dummyReq,
      dummyRes,
    );

    expect(rtCapture.emissions).toHaveLength(2);
    expect(rtCapture.emissions[1]?.rooms).toEqual([
      getUserRealtimeRoom('user-lock-88'),
      getAdminUserRealtimeRoom('user-lock-88'),
    ]);
    expect(rtCapture.emissions[1]?.payload).toMatchObject({
      userId: 'user-lock-88',
      status: 'LOCKED',
      permissionVersion: 6,
      reason: 'STATUS_UPDATED',
    });

    // 3. PUT /roles/:id/permissions -> ROLE_PERMISSIONS_UPDATED to CHAT_ADMIN_QUEUE_ROOM & authenticated sockets
    nextUpstream = {
      ok: true,
      status: 200,
      body: { data: { id: 'role-order-staff', code: Role.ORDER_STAFF } },
    };
    await controller.updateRolePermissions(
      'role-order-staff',
      { permissions: [Permission.ORDER_READ] },
      dummyReq,
      dummyRes,
    );

    expect(rtCapture.emissions).toHaveLength(3);
    expect(rtCapture.emissions[2]?.rooms).toEqual(
      expect.arrayContaining([
        CHAT_ADMIN_QUEUE_ROOM,
        getUserRealtimeRoom('staff-77'),
        getAdminUserRealtimeRoom('staff-77'),
      ]),
    );
    expect(rtCapture.emissions[2]?.payload).toMatchObject({
      roleId: 'role-order-staff',
      reason: 'ROLE_PERMISSIONS_UPDATED',
    });

    // 4. Failed upstream (e.g. 400 rejecting Role.SUPPLIER) -> MUST NOT emit any socket event
    nextUpstream = {
      ok: false,
      status: 400,
      body: { success: false, error: { code: ErrorCode.VALIDATION_ERROR } },
    };
    await controller.updateUserRoles('user-bad', { roles: [Role.SUPPLIER] }, dummyReq, dummyRes);
    await controller.updateUserStatus('user-bad', { status: 'LOCKED' }, dummyReq, dummyRes);
    await controller.updateRolePermissions('role-bad', { permissions: [] }, dummyReq, dummyRes);

    expect(rtCapture.emissions).toHaveLength(3);
    expect(rootCapture.emissions).toHaveLength(3);
  });

  it('returns HTTP 403 with error.code === PERMISSION_REVOKED when JWT permissionVersion differs from Redis user:perm_ver', async () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
    });
    const publicJwk = publicKey.export({ format: 'jwk' });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new globalThis.Response(
        JSON.stringify({ keys: [{ ...publicJwk, kid: 'k-perm-test', alg: 'RS256', use: 'sig' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    const redisMap = new Map<string, string>();
    const redis = {
      getSafe: vi.fn(async (k: string) => redisMap.get(k) ?? null),
    } as unknown as BffRedisService;
    const verifier = new JwtVerifierService(createTestConfig(), redis);

    const claims = makeUser('user-stale-jwt', [Role.ORDER_STAFF], { permissionVersion: 2 });
    const headerB64 = Buffer.from(
      JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'k-perm-test' }),
    ).toString('base64url');
    const payloadB64 = Buffer.from(JSON.stringify(claims)).toString('base64url');
    const sigB64 = crypto
      .sign('RSA-SHA256', Buffer.from(`${headerB64}.${payloadB64}`), privateKey)
      .toString('base64url');
    const token = `${headerB64}.${payloadB64}.${sigB64}`;

    redisMap.set('user:perm_ver:user-stale-jwt', '3');
    let caught: HttpException | null = null;
    try {
      await verifier.verifyAccessToken(token, 'corr-perm-revoked');
    } catch (err) {
      caught = err as HttpException;
    }

    expect(caught).toBeInstanceOf(HttpException);
    expect(caught?.getStatus()).toBe(403);
    const body = caught?.getResponse() as { error?: { code?: string } };
    expect(body?.error?.code).toBe('PERMISSION_REVOKED');
  });
});
