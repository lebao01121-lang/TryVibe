import 'reflect-metadata';
import { EventEmitter } from 'node:events';
import { HttpException, HttpStatus } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CHAT_ADMIN_QUEUE_ROOM,
  CHAT_SOCKET_EVENTS,
  ChatChannel,
  ChatSessionStatus,
  ErrorCode,
  HTTP_HEADERS,
  Role,
  type JwtAccessPayload,
} from '@atelier/contracts';
import type { Request, Response } from 'express';
import type { Server, Socket } from 'socket.io';
import { AdminBffController } from '../admin/admin-bff.controller';
import { AdminStage9aChatbotController } from '../admin/admin-stage9a-chatbot.controller';
import type { CacheInvalidationService } from '../common/cache-invalidation.service';
import type { HttpProxyService, ProxyRequestOptions, ProxyResponseResult } from '../common/http-proxy.service';
import type { BffRedisService } from '../common/redis.service';
import {
  assertProductionBffSecrets,
  DEFAULT_CSRF_ORIGINS,
  DEV_DEFAULT_INTERNAL_SERVICE_SECRET,
  type BffConfig,
} from '../config/env';
import { RealtimeGateway, RootRealtimeGateway } from '../realtime/realtime.gateway';
import {
  signGuestSessionId,
  StorefrontStage9aChatController,
} from '../storefront/storefront-stage9a-chat.controller';
import type { AuditLoggerService } from './audit-logger.service';
import type { AuthenticatedRequest } from './auth-types';
import { CustomerAuthGuard, JwtAuthGuard } from './guards';
import { GuestOrderTokenService } from './guest-order-token.service';
import type { JwtVerifierService } from './jwt-verifier.service';

const VALID_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

function createMockConfig(overrides: Partial<BffConfig> = {}): BffConfig {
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
    rabbitmqPassword: 'secret-password-strong',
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
    revalidateSecret: 'test-revalidate-secret-strong-2026',
    internalServiceSecret: 'test-internal-secret-strong-2026',
    guestOrderTokenSecret: 'test-guest-order-hmac-secret-2026',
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
    permissions: [],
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

function createCaptureRes() {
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

function createMockReq(
  headers: Record<string, string> = {},
  body?: unknown,
): AuthenticatedRequest {
  return {
    headers: { ...headers },
    body,
    ip: '127.0.0.1',
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as AuthenticatedRequest;
}

function createStatefulMockRedis() {
  const store = new Map<string, string>();
  const counters = new Map<string, number>();

  const redis = {
    getSafe: vi.fn(async (key: string) => store.get(key) ?? null),
    setSafe: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
      return true;
    }),
    delSafe: vi.fn(async (...keys: string[]) => {
      let deleted = 0;
      for (const k of keys) {
        if (store.delete(k)) deleted += 1;
        counters.delete(k);
      }
      return deleted;
    }),
    incrWithTtlSafe: vi.fn(async (key: string, ttlSeconds: number) => {
      const next = (counters.get(key) ?? 0) + 1;
      counters.set(key, next);
      return { count: next, ttlSeconds };
    }),
    pushReplayEventSafe: vi.fn(async () => true),
    getReplayEventsSafe: vi.fn(async () => []),
    delByPatternSafe: vi.fn(async () => 0),
    ping: vi.fn(async () => true),
    isConnected: vi.fn(() => true),
  } as unknown as BffRedisService;

  return { redis, store, counters };
}

function createStubProxy(
  handler: (opts: ProxyRequestOptions) => Promise<ProxyResponseResult>,
) {
  const calls: ProxyRequestOptions[] = [];
  const proxy = {
    extractClientIp: vi.fn(() => '127.0.0.1'),
    request: vi.fn(async (opts: ProxyRequestOptions) => {
      calls.push(opts);
      const res = await handler(opts);
      if (opts.url.includes('/internal/media/chat-sanitize') && res.status === 404) {
        const reqBody = (opts.body ?? {}) as Record<string, unknown>;
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: {
              sanitizedImageBase64: String(reqBody.imageBase64 ?? ''),
              mimeType: 'image/png',
              piiRedacted: true,
            },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      return res;
    }),
    sendProxyResponse: vi.fn(
      (res: Response, upstream: ProxyResponseResult, transform?: (p: unknown) => unknown) => {
        const finalBody = transform ? transform(upstream.body) : upstream.body;
        if (Buffer.isBuffer(finalBody)) {
          res.status(upstream.status).send(finalBody);
          return;
        }
        res.status(upstream.status).json(finalBody);
      },
    ),
  } as unknown as HttpProxyService;
  return { proxy, calls };
}

function createMockIoServer() {
  const emitted: Array<{ rooms: string[]; event: string; data: unknown }> = [];
  const makeBroadcaster = (rooms: string[]) => ({
    to(nextRoom: string) {
      return makeBroadcaster([...rooms, nextRoom]);
    },
    emit(event: string, data: unknown) {
      emitted.push({ rooms, event, data });
    },
  });
  const server = {
    to: vi.fn((room: string) => makeBroadcaster([room])),
  } as unknown as Server;
  return { server, emitted };
}

describe('SafeCSKH Phase 3B — BFF Guest Order Token, OTP, Reconcile, Receipt Proxy & Crypto-Shred', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('GuestOrderTokenService issues/verifies HMAC-SHA256 scoped tokens and rejects expired, tampered, and mismatched claims', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-17T09:00:00.000Z'));

    const config = createMockConfig();
    const svc = new GuestOrderTokenService(config);

    const { token, expiresAt } = svc.issue({
      guestSessionId: 'guest-alice-01',
      sessionId: 'sess-chat-01',
      orderCode: 'ord-2026-0042',
      maskedEmail: 'a***e@example.com',
      ttlSeconds: 900,
    });
    expect(token.split('.')).toHaveLength(2);
    expect(expiresAt).toBe('2026-12-17T09:15:00.000Z');

    // Valid match
    const ok = svc.verify(token, {
      guestSessionId: 'guest-alice-01',
      sessionId: 'sess-chat-01',
      orderCode: 'ORD-2026-0042',
    });
    expect(ok).toMatchObject({
      typ: 'guest_order_scope',
      sub: 'guest-alice-01',
      sid: 'sess-chat-01',
      ord: 'ORD-2026-0042',
      emailMasked: 'a***e@example.com',
    });

    // Mismatched orderCode, guestSessionId, or sessionId -> null
    expect(svc.verify(token, { orderCode: 'ORD-2026-9999' })).toBeNull();
    expect(svc.verify(token, { guestSessionId: 'guest-bob-99' })).toBeNull();
    expect(svc.verify(token, { sessionId: 'sess-other-02' })).toBeNull();

    // Tampered payload or signature -> null
    const [payloadB64, sigB64] = token.split('.');
    const tamperedPayload = Buffer.from(
      JSON.stringify({
        typ: 'guest_order_scope',
        sub: 'guest-alice-01',
        sid: 'sess-chat-01',
        ord: 'ORD-2026-9999',
        emailMasked: 'a***e@example.com',
        iat: ok!.iat,
        exp: ok!.exp,
      }),
      'utf8',
    ).toString('base64url');
    expect(svc.verify(`${tamperedPayload}.${sigB64}`)).toBeNull();
    expect(svc.verify(`${payloadB64}.${sigB64.slice(0, -1)}X`)).toBeNull();

    // Expired token -> null
    vi.advanceTimersByTime(901 * 1000);
    expect(svc.verify(token)).toBeNull();

    // Production secret guard rejects weak/default GUEST_ORDER_TOKEN_SECRET
    expect(() =>
      assertProductionBffSecrets({
        nodeEnv: 'production',
        internalServiceSecret: 'prod-internal-secret-strong-value-2026',
        revalidateSecret: 'prod-revalidate-secret-strong-value-2026',
        rabbitmqPassword: 'prod-mq-password-2026',
        guestOrderTokenSecret: DEV_DEFAULT_INTERNAL_SERVICE_SECRET,
        rawGuestOrderTokenSecret: DEV_DEFAULT_INTERNAL_SERVICE_SECRET,
      }),
    ).toThrow(/GUEST_ORDER_TOKEN_SECRET/);
  });

  it('unlocks Guest Chat while keeping claim-guest JWT-locked, strips spoofed x-verified-order-code, and forwards verified guest order scope', async () => {
    const classGuards =
      (Reflect.getMetadata('__guards__', StorefrontStage9aChatController) as unknown[]) ?? [];
    const claimGuards =
      (Reflect.getMetadata(
        '__guards__',
        StorefrontStage9aChatController.prototype.claimGuestSessions,
      ) as unknown[]) ?? [];
    expect(classGuards).not.toContain(CustomerAuthGuard);
    expect(claimGuards).toContain(JwtAuthGuard);

    const config = createMockConfig();
    const { redis } = createStatefulMockRedis();
    const tokenSvc = new GuestOrderTokenService(config);
    const jwtVerifier = {
      verifyRequestOptional: vi.fn(async () => null),
    } as unknown as JwtVerifierService;
    const { proxy, calls } = createStubProxy(async () => ({
      status: 200,
      ok: true,
      body: { success: true, data: { reply: 'OK' } },
      rawText: '{}',
      contentType: 'application/json',
      setCookies: [],
    }));
    const gw = new RealtimeGateway(config, jwtVerifier, proxy, redis);
    const rootGw = new RootRealtimeGateway(config, jwtVerifier, proxy, redis);

    const ctrl = new StorefrontStage9aChatController(
      config,
      proxy,
      redis,
      jwtVerifier,
      gw,
      rootGw,
      tokenSvc,
    );

    // 1. Spoofed x-verified-order-code without valid token MUST be stripped
    const res1 = createCaptureRes();
    await ctrl.sendMessage(
      'sess-guest-1',
      { message: 'Kiểm tra đơn ORD-FAKE-999' },
      createMockReq({
        'x-guest-session-id': 'guest-spoof-01',
        'x-verified-order-code': 'ORD-FAKE-999',
      }),
      res1.res,
    );
    expect(res1.getStatus()).toBe(200);
    const postCallsAfterRes1 = calls.filter(
      (c) => c.method === 'POST' && c.url.includes('/messages'),
    );
    expect(postCallsAfterRes1).toHaveLength(1);
    expect(
      postCallsAfterRes1[0]?.extraHeaders?.[HTTP_HEADERS.VERIFIED_ORDER_CODE],
    ).toBeUndefined();
    expect(
      postCallsAfterRes1[0]?.extraHeaders?.[HTTP_HEADERS.GUEST_ORDER_TOKEN],
    ).toBeUndefined();
    for (const c of calls) {
      expect(c.extraHeaders?.[HTTP_HEADERS.VERIFIED_ORDER_CODE]).toBeUndefined();
      expect(c.extraHeaders?.[HTTP_HEADERS.GUEST_ORDER_TOKEN]).toBeUndefined();
    }

    // 2. Valid scoped x-guest-order-token forwards verified order code cleanly
    const signedSpoofGuest = signGuestSessionId('guest-spoof-01', config.guestOrderTokenSecret!);
    const { token } = tokenSvc.issue({
      guestSessionId: 'guest-spoof-01',
      sessionId: 'sess-guest-1',
      orderCode: 'ORD-2026-0042',
      maskedEmail: 'k***@example.com',
    });
    const res2 = createCaptureRes();
    await ctrl.sendMessage(
      'sess-guest-1',
      { message: 'Đối soát thanh toán đơn của tôi' },
      createMockReq({
        'x-guest-session-id': signedSpoofGuest,
        [HTTP_HEADERS.GUEST_ORDER_TOKEN]: token,
        [HTTP_HEADERS.VERIFIED_ORDER_CODE]: 'ORD-FAKE-INJECTED',
      }),
      res2.res,
    );
    expect(res2.getStatus()).toBe(200);
    const postCallsAfterRes2 = calls.filter(
      (c) => c.method === 'POST' && c.url.includes('/messages'),
    );
    expect(postCallsAfterRes2).toHaveLength(2);
    expect(postCallsAfterRes2[1]?.extraHeaders?.[HTTP_HEADERS.VERIFIED_ORDER_CODE]).toBe(
      'ORD-2026-0042',
    );
    expect(postCallsAfterRes2[1]?.extraHeaders?.[HTTP_HEADERS.GUEST_ORDER_TOKEN]).toBe(token);
  });

  it('enforces Guest 6-digit OTP send/verify lifecycle: anti-enumeration 400, cooldown & 5/15m rate limit, 5-attempt lockout, and single-use token', async () => {
    const config = createMockConfig();
    const { redis, store } = createStatefulMockRedis();
    const tokenSvc = new GuestOrderTokenService(config);
    const jwtVerifier = {
      verifyRequestOptional: vi.fn(async () => null),
    } as unknown as JwtVerifierService;

    let capturedOtp = '';
    const { proxy } = createStubProxy(async (opts) => {
      if (opts.url.includes('/v1/orders/public/lookup')) {
        if (opts.url.includes('ORD-WRONG-0000')) {
          return {
            status: 404,
            ok: false,
            body: { success: false },
            rawText: '{}',
            contentType: 'application/json',
            setCookies: [],
          };
        }
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: { orderCode: 'ORD-2026-0042', maskedEmail: 'n***@example.com' },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      if (opts.url.includes('/einvoice-payload')) {
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: { orderCode: 'ORD-2026-0042', buyerEmail: 'ngoc@example.com', grandTotalVnd: 1_250_000 },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      if (opts.url.includes('/internal/auth/guest-order-otp-email')) {
        capturedOtp = String((opts.body as Record<string, unknown>)?.otp ?? '');
        return {
          status: 200,
          ok: true,
          body: { success: true, data: { sent: true } },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      return {
        status: 404,
        ok: false,
        body: { success: false },
        rawText: '{}',
        contentType: 'application/json',
        setCookies: [],
      };
    });

    const gw = new RealtimeGateway(config, jwtVerifier, proxy, redis);
    const rootGw = new RootRealtimeGateway(config, jwtVerifier, proxy, redis);
    const ctrl = new StorefrontStage9aChatController(
      config,
      proxy,
      redis,
      jwtVerifier,
      gw,
      rootGw,
      tokenSvc,
    );

    // 1. Anti-enumeration: non-matching order/contact -> neutral 400 ORDER_VERIFICATION_FAILED
    const signedOtpGuest = signGuestSessionId('guest-otp-1', config.guestOrderTokenSecret!);
    const badLookup = createCaptureRes();
    await ctrl.sendGuestOrderOtp(
      { sessionId: 'sess-1', orderCode: 'ORD-WRONG-0000', contact: '0901234567' },
      createMockReq({ 'x-guest-session-id': signedOtpGuest }),
      badLookup.res,
    );
    expect(badLookup.getStatus()).toBe(400);
    expect((badLookup.getBody() as Record<string, unknown>).code).toBe('ORDER_VERIFICATION_FAILED');

    // 2. Valid OTP send
    const sendOk = createCaptureRes();
    await ctrl.sendGuestOrderOtp(
      { sessionId: 'sess-1', orderCode: 'ORD-2026-0042', contact: '0901234567' },
      createMockReq({ 'x-guest-session-id': signedOtpGuest }),
      sendOk.res,
    );
    expect(sendOk.getStatus()).toBe(200);
    expect(capturedOtp).toMatch(/^\d{6}$/);
    const storedJson = store.get('guest_order_otp:guest-otp-1:ORD-2026-0042');
    expect(storedJson).toBeDefined();
    expect(storedJson).not.toContain(capturedOtp); // Only SHA-256 hash stored

    // 3. Immediate resend blocked by 60s cooldown
    const cooldownRes = createCaptureRes();
    await ctrl.sendGuestOrderOtp(
      { sessionId: 'sess-1', orderCode: 'ORD-2026-0042', contact: '0901234567' },
      createMockReq({ 'x-guest-session-id': signedOtpGuest }),
      cooldownRes.res,
    );
    expect(cooldownRes.getStatus()).toBe(429);

    // 4. Wrong OTP 5 times -> 5th returns 429 OTP_MAX_ATTEMPTS_EXCEEDED and burns OTP key
    const wrongOtp = capturedOtp === '000000' ? '111111' : '000000';
    for (let i = 1; i <= 4; i += 1) {
      const r = createCaptureRes();
      await ctrl.verifyGuestOrderOtp(
        { sessionId: 'sess-1', orderCode: 'ORD-2026-0042', otp: wrongOtp },
        createMockReq({ 'x-guest-session-id': signedOtpGuest }),
        r.res,
      );
      expect(r.getStatus()).toBe(400);
    }
    const lockoutRes = createCaptureRes();
    await ctrl.verifyGuestOrderOtp(
      { sessionId: 'sess-1', orderCode: 'ORD-2026-0042', otp: wrongOtp },
      createMockReq({ 'x-guest-session-id': signedOtpGuest }),
      lockoutRes.res,
    );
    expect(lockoutRes.getStatus()).toBe(429);
    expect((lockoutRes.getBody() as Record<string, unknown>).code).toBe('OTP_MAX_ATTEMPTS_EXCEEDED');
    expect(store.has('guest_order_otp:guest-otp-1:ORD-2026-0042')).toBe(false);

    // 5. Re-send (after clearing cooldown), verify with real OTP -> single-use token issued
    store.delete('guest_order_otp_cd:guest-otp-1:ORD-2026-0042');
    const resendOk = createCaptureRes();
    await ctrl.sendGuestOrderOtp(
      { sessionId: 'sess-1', orderCode: 'ORD-2026-0042', contact: '0901234567' },
      createMockReq({ 'x-guest-session-id': signedOtpGuest }),
      resendOk.res,
    );
    expect(resendOk.getStatus()).toBe(200);

    const verifyOk = createCaptureRes();
    await ctrl.verifyGuestOrderOtp(
      { sessionId: 'sess-1', orderCode: 'ORD-2026-0042', otp: capturedOtp },
      createMockReq({ 'x-guest-session-id': signedOtpGuest }),
      verifyOk.res,
    );
    expect(verifyOk.getStatus()).toBe(200);
    const verifyData = (verifyOk.getBody() as { data: { verified: boolean; guestOrderToken: string; orderCode: string } }).data;
    expect(verifyData.verified).toBe(true);
    expect(verifyData.orderCode).toBe('ORD-2026-0042');
    expect(tokenSvc.verify(verifyData.guestOrderToken, { orderCode: 'ORD-2026-0042' })).not.toBeNull();

    // 6. Replay same OTP -> 400 OTP_EXPIRED_OR_INVALID (single-use!)
    const replayRes = createCaptureRes();
    await ctrl.verifyGuestOrderOtp(
      { sessionId: 'sess-1', orderCode: 'ORD-2026-0042', otp: capturedOtp },
      createMockReq({ 'x-guest-session-id': signedOtpGuest }),
      replayRes.res,
    );
    expect(replayRes.getStatus()).toBe(400);
    expect((replayRes.getBody() as Record<string, unknown>).code).toBe('OTP_EXPIRED_OR_INVALID');
  });

  it('reconcile enforces 403 GUEST_ORDER_SCOPE_MISMATCH for cross-order attempts and returns OrderPaymentReconciliation for matching verified order', async () => {
    const config = createMockConfig();
    const { redis } = createStatefulMockRedis();
    const tokenSvc = new GuestOrderTokenService(config);
    const jwtVerifier = {
      verifyRequestOptional: vi.fn(async () => null),
    } as unknown as JwtVerifierService;

    const { proxy } = createStubProxy(async (opts) => {
      if (opts.url.includes('/einvoice-payload')) {
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: {
              orderCode: 'ORD-2026-0042',
              status: 'LATE_PAYMENT_NEEDS_REFUND',
              paymentMethod: 'VIETQR',
              grandTotalVnd: 1_250_000,
            },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      if (opts.url.includes('/v1/payments/sepay/status/')) {
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: {
              orderCode: 'ORD-2026-0042',
              paid: true,
              status: 'LATE_SUCCEEDED',
              amountVnd: 1_250_000,
              provider: 'VIETQR',
              sepaySyncedNow: true,
            },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      if (opts.url.includes('/v1/payments/transactions/')) {
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: [{ txType: 'CHARGE', status: 'LATE_SUCCEEDED', amountVnd: 1_250_000 }],
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      return { status: 404, ok: false, body: {}, rawText: '{}', contentType: 'application/json', setCookies: [] };
    });

    const gw = new RealtimeGateway(config, jwtVerifier, proxy, redis);
    const rootGw = new RootRealtimeGateway(config, jwtVerifier, proxy, redis);
    const ctrl = new StorefrontStage9aChatController(
      config,
      proxy,
      redis,
      jwtVerifier,
      gw,
      rootGw,
      tokenSvc,
    );

    const signedRecGuest = signGuestSessionId('guest-rec-01', config.guestOrderTokenSecret!);
    const { token } = tokenSvc.issue({
      guestSessionId: 'guest-rec-01',
      sessionId: 'sess-rec-01',
      orderCode: 'ORD-2026-0042',
      maskedEmail: 'g***@example.com',
    });

    // Cross-order attempt -> 403 GUEST_ORDER_SCOPE_MISMATCH
    const mismatchRes = createCaptureRes();
    await ctrl.reconcileOrderPayment(
      'ORD-OTHER-9999',
      createMockReq({
        'x-guest-session-id': signedRecGuest,
        [HTTP_HEADERS.GUEST_ORDER_TOKEN]: token,
      }),
      mismatchRes.res,
    );
    expect(mismatchRes.getStatus()).toBe(403);
    expect((mismatchRes.getBody() as Record<string, unknown>).code).toBe('GUEST_ORDER_SCOPE_MISMATCH');

    // Matching verified order -> 200 OK with OrderPaymentReconciliation
    const okRes = createCaptureRes();
    await ctrl.reconcileOrderPayment(
      'ORD-2026-0042',
      createMockReq({
        'x-guest-session-id': signedRecGuest,
        [HTTP_HEADERS.GUEST_ORDER_TOKEN]: token,
      }),
      okRes.res,
    );
    expect(okRes.getStatus()).toBe(200);
    expect((okRes.getBody() as { data: Record<string, unknown> }).data).toMatchObject({
      orderCode: 'ORD-2026-0042',
      orderStatus: 'LATE_PAYMENT_NEEDS_REFUND',
      paymentStatus: 'LATE_SUCCEEDED',
      expectedAmountVnd: 1_250_000,
      paidAmountVnd: 1_250_000,
      discrepancyVnd: 0,
      isLatePaymentNeedsRefund: true,
      sepaySyncedNow: true,
      recommendedAction: 'ESCALATE_REFUND_REVIEW',
    });
  });

  it('rejects fake Magic Bytes on attachment upload, proxies valid receipts privately with Socket.io broadcast, and allows owner Guest Socket.io join', async () => {
    const config = createMockConfig();
    const { redis } = createStatefulMockRedis();
    const tokenSvc = new GuestOrderTokenService(config);
    const jwtVerifier = {
      verifyRequestOptional: vi.fn(async () => null),
      verifyAccessToken: vi.fn(async () => {
        throw new Error('no jwt');
      }),
    } as unknown as JwtVerifierService;

    const { proxy, calls } = createStubProxy(async (opts) => {
      if (opts.url.includes('/internal/forensics/receipt-object')) {
        return {
          status: 200,
          ok: true,
          body: VALID_PNG_BYTES,
          rawBuffer: VALID_PNG_BYTES,
          rawText: '',
          contentType: 'image/png',
          setCookies: [],
        };
      }
      if (opts.url.includes('/internal/forensics/receipt')) {
        const body = opts.body as Record<string, unknown>;
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: {
              minioBucket: 'atelier-private-tryon',
              minioObjectKey: body.storeObjectKey,
              mimeType: 'image/png',
              byteSize: VALID_PNG_BYTES.length,
              phashHex: 'a1b2c3d4e5f60718',
              exifSuspicious: false,
              exifFlags: [],
              ocrMode: 'RAPIDOCR_ONNX_CPU',
              ocrExtracted: {
                detectedAmountVnd: 1_250_000,
                detectedOrderCode: 'ORD-2026-0042',
                detectedBankName: 'MB Bank',
                detectedTxRef: 'FT12345678',
                maskedAccountHints: ['****5678'],
              },
              redactedBoxCount: 2,
            },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      if (opts.url.includes('/einvoice-payload')) {
        return {
          status: 200,
          ok: true,
          body: { success: true, data: { grandTotalVnd: 1_250_000 } },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      if (opts.method === 'POST' && opts.url.includes('/internal/chat/sessions/sess-att-1/attachments')) {
        return {
          status: 201,
          ok: true,
          body: {
            success: true,
            data: {
              attachment: { id: 'att-99', imageUrl: 'raw-key' },
              message: { id: 'msg-att-1', contentRedacted: 'Đã gửi biên lai', attachments: [{ id: 'att-99', imageUrl: 'raw-key' }] },
              handoverEvent: { reason: 'Phát hiện chênh lệch số tiền chuyển khoản' },
              session: { handoverLockReason: 'Tranh chấp biên lai chuyển khoản', aiMuted: true },
              autoEscalated: true,
              status: ChatSessionStatus.ESCALATED_TO_HUMAN,
            },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      if (opts.method === 'GET' && opts.url.includes('/internal/chat/sessions/sess-att-1/attachments/att-99')) {
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: {
              attachment: { id: 'att-99', sessionId: 'sess-att-1', imageUrl: '' },
              minioBucket: 'atelier-private-tryon',
              minioObjectKey: 'chat-receipts/sess-att-1/att-99.png',
            },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      if (opts.method === 'POST' && opts.url.includes('/internal/chatbot/storefront/sessions/sess-att-1/handover')) {
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: {
              session: { id: 'sess-att-1', status: ChatSessionStatus.ESCALATED_TO_HUMAN, aiMuted: true },
              realtimeBroadcasted: false,
            },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      if (opts.url.includes('/internal/chatbot/sessions/sess-att-1/access-check')) {
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: {
              exists: true,
              authorized: true,
              allowed: true,
              sessionId: 'sess-att-1',
              channel: ChatChannel.STOREFRONT,
              ownerUserId: null,
              ownerGuestSessionId: 'guest-alice-01',
            },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      if (opts.url.includes('/internal/chatbot/sessions/sess-guest-own/access-check')) {
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: {
              exists: true,
              authorized: true,
              sessionId: 'sess-guest-own',
              channel: ChatChannel.STOREFRONT,
              ownerUserId: null,
              ownerGuestSessionId: 'guest-alice-01',
            },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      return { status: 404, ok: false, body: {}, rawText: '{}', contentType: 'application/json', setCookies: [] };
    });

    const io = createMockIoServer();
    const gw = new RealtimeGateway(config, jwtVerifier, proxy, redis);
    const rootGw = new RootRealtimeGateway(config, jwtVerifier, proxy, redis);
    gw.server = io.server;
    rootGw.server = io.server;

    const ctrl = new StorefrontStage9aChatController(
      config,
      proxy,
      redis,
      jwtVerifier,
      gw,
      rootGw,
      tokenSvc,
    );

    // 1. Fake Magic Bytes -> 400 INVALID_MAGIC_BYTES (never hits ai-tryon)
    const badMagic = createCaptureRes();
    await ctrl.uploadSessionAttachment(
      'sess-att-1',
      createMockReq(
        { 'content-type': 'application/json', 'x-guest-session-id': 'guest-alice-01' },
        { fileBase64: Buffer.from('not-an-image-at-all').toString('base64'), attachmentType: 'BANK_RECEIPT' },
      ),
      badMagic.res,
    );
    expect(badMagic.getStatus()).toBe(400);
    expect((badMagic.getBody() as { error: { code: string } }).error.code).toBe(
      ErrorCode.INVALID_MAGIC_BYTES,
    );
    expect(calls).toHaveLength(0);

    // 2. Valid PNG BANK_RECEIPT with verified guest order token -> 201, private imageUrl rewritten, Socket.io broadcast
    const signedAliceGuest = signGuestSessionId('guest-alice-01', config.guestOrderTokenSecret!);
    const { token } = tokenSvc.issue({
      guestSessionId: 'guest-alice-01',
      sessionId: 'sess-att-1',
      orderCode: 'ORD-2026-0042',
      maskedEmail: 'a***@example.com',
    });
    const uploadOk = createCaptureRes();
    await ctrl.uploadSessionAttachment(
      'sess-att-1',
      createMockReq(
        {
          'content-type': 'application/json',
          'x-guest-session-id': signedAliceGuest,
          [HTTP_HEADERS.GUEST_ORDER_TOKEN]: token,
        },
        {
          fileBase64: VALID_PNG_BYTES.toString('base64'),
          attachmentType: 'BANK_RECEIPT',
          orderCode: 'ORD-2026-0042',
        },
      ),
      uploadOk.res,
    );
    expect(uploadOk.getStatus()).toBe(201);
    const uploadedData = (uploadOk.getBody() as { data: { attachment: { imageUrl: string } } }).data;
    expect(uploadedData.attachment.imageUrl).toBe(
      '/bff/v1/storefront/chat/sessions/sess-att-1/attachments/att-99/image',
    );
    expect(io.emitted.some((e) => e.event === CHAT_SOCKET_EVENTS.MESSAGE)).toBe(true);
    const attHandoverEmit = io.emitted.find(
      (e) => e.event === CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED,
    );
    expect(attHandoverEmit).toBeDefined();
    expect((attHandoverEmit?.data as Record<string, unknown>)?.aiMuted).toBe(true);
    expect((attHandoverEmit?.data as Record<string, unknown>)?.reason).toBe(
      'Phát hiện chênh lệch số tiền chuyển khoản',
    );

    // 2b. Manual handover fallback Socket.io event broadcasts aiMuted: true
    const handoverRes = createCaptureRes();
    await ctrl.requestHandover(
      'sess-att-1',
      { reason: 'Cần nhân viên hỗ trợ hoàn tiền' },
      createMockReq({ 'x-guest-session-id': signedAliceGuest }),
      handoverRes.res,
    );
    expect(handoverRes.getStatus()).toBe(200);
    const manualHandoverEmits = io.emitted.filter(
      (e) =>
        e.event === CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED &&
        (e.data as Record<string, unknown>)?.reason === 'Cần nhân viên hỗ trợ hoàn tiền',
    );
    expect(manualHandoverEmits.length).toBeGreaterThan(0);
    expect((manualHandoverEmits[0]?.data as Record<string, unknown>)?.aiMuted).toBe(true);

    // 3. Private image proxy returns PNG with private, no-store headers
    const imgRes = createCaptureRes();
    await ctrl.getSessionAttachmentImage(
      'sess-att-1',
      'att-99',
      {},
      createMockReq({ 'x-guest-session-id': signedAliceGuest }),
      imgRes.res,
    );
    expect(imgRes.getStatus()).toBe(200);
    expect(imgRes.getHeaders()['content-type']).toBe('image/png');
    expect(imgRes.getHeaders()['cache-control']).toBe('private, no-store');
    expect(imgRes.getHeaders()['x-content-type-options']).toBe('nosniff');
    expect(Buffer.isBuffer(imgRes.getBody())).toBe(true);

    // 4. Guest Socket.io join succeeds for own STOREFRONT session and rejects admin:chat-queue
    const guestSock = {
      id: 'sock-guest-alice',
      data: {},
      handshake: { auth: { guestSessionId: signedAliceGuest }, headers: {}, address: '127.0.0.1' },
      join: vi.fn(async () => undefined),
      emit: vi.fn(),
    } as unknown as Socket;

    const ownJoin = await gw.handleChatSubscribe(guestSock, { sessionId: 'sess-guest-own' });
    expect(ownJoin.ok).toBe(true);
    expect(ownJoin.room).toBe('chat:sess-guest-own');

    const adminQueueJoin = await gw.handleChatSubscribe(guestSock, { room: CHAT_ADMIN_QUEUE_ROOM });
    expect(adminQueueJoin.ok).toBe(false);
    expect(adminQueueJoin.error).toContain('FORBIDDEN');
  });

  it('enforces SUPER_ADMIN + 2FA + audit-first on crypto-shred, purges receipt objects, rewrites admin attachment URLs, and proxies audit verify-chain', async () => {
    const config = createMockConfig();
    const { redis } = createStatefulMockRedis();
    const jwtVerifier = {} as unknown as JwtVerifierService;
    const { proxy, calls } = createStubProxy(async (opts) => {
      if (opts.url.includes('/crypto-shred')) {
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: {
              sessionId: 'sess-shred-1',
              shredded: true,
              dekStatus: 'SHREDDED',
              shreddedAt: '2026-12-17T09:10:00.000Z',
              attachmentObjectKeys: [
                'chat-receipts/sess-shred-1/att-1.png',
                'chat-receipts/sess-shred-1/att-2.png',
              ],
            },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      if (opts.method === 'GET' && opts.url.includes('/internal/chat/sessions/sess-shred-1/attachments/att-1')) {
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: {
              attachment: { id: 'att-1', sessionId: 'sess-shred-1', imageUrl: '' },
              minioBucket: 'atelier-private-tryon',
              minioObjectKey: 'chat-receipts/sess-shred-1/att-1.png',
            },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      if (opts.method === 'GET' && opts.url.includes('/internal/forensics/receipt-object')) {
        return {
          status: 200,
          ok: true,
          body: VALID_PNG_BYTES,
          rawBuffer: VALID_PNG_BYTES,
          rawText: '',
          contentType: 'image/png',
          setCookies: [],
        };
      }
      if (opts.method === 'DELETE' && opts.url.includes('/internal/forensics/receipt-object')) {
        return {
          status: 200,
          ok: true,
          body: { success: true, data: { deleted: true } },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      if (opts.url.includes('/internal/chatbot/admin/sessions/sess-shred-1')) {
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: {
              session: { id: 'sess-shred-1', channel: ChatChannel.STOREFRONT },
              messages: [{ id: 'm1', attachments: [{ id: 'att-1', imageUrl: 'raw' }] }],
              attachments: [{ id: 'att-1', imageUrl: 'raw' }],
            },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      if (opts.url.includes('/v1/audit-logs/verify-chain')) {
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: { valid: true, checkedCount: 15, headSeq: 15 },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      return { status: 200, ok: true, body: { success: true, data: {} }, rawText: '{}', contentType: 'application/json', setCookies: [] };
    });

    const auditRecordMock = vi.fn(async () => 'audit-shred-001');
    const audit = { record: auditRecordMock } as unknown as AuditLoggerService;
    const gw = new RealtimeGateway(config, jwtVerifier, proxy, redis);
    const rootGw = new RootRealtimeGateway(config, jwtVerifier, proxy, redis);
    const adminChatCtrl = new AdminStage9aChatbotController(config, proxy, redis, audit, gw, rootGw);

    const orderStaff = makeUser(Role.ORDER_STAFF, { mfaVerified: true });
    const unverifiedSuperAdmin = makeUser(Role.SUPER_ADMIN, { mfaVerified: false });
    const superAdmin = makeUser(Role.SUPER_ADMIN, { mfaVerified: true });

    // 1. ORDER_STAFF blocked (403)
    await expect(
      adminChatCtrl.cryptoShredSessionPii(
        'sess-shred-1',
        { reason: 'Xóa dữ liệu PII theo yêu cầu khách hàng' },
        createMockReq() as unknown as Request,
        createCaptureRes().res,
        orderStaff,
      ),
    ).rejects.toBeInstanceOf(HttpException);

    // 2. SUPER_ADMIN without 2FA blocked (403 MFA_REQUIRED)
    await expect(
      adminChatCtrl.cryptoShredSessionPii(
        'sess-shred-1',
        { reason: 'Xóa dữ liệu PII theo yêu cầu khách hàng' },
        createMockReq() as unknown as Request,
        createCaptureRes().res,
        unverifiedSuperAdmin,
      ),
    ).rejects.toBeInstanceOf(HttpException);

    // 3. Audit log failure aborts crypto-shred BEFORE calling mcp-copilot (503)
    auditRecordMock.mockRejectedValueOnce(new Error('auth_db down'));
    const auditFailRes = createCaptureRes();
    await adminChatCtrl.cryptoShredSessionPii(
      'sess-shred-1',
      { reason: 'Xóa dữ liệu PII theo yêu cầu khách hàng', purgeReceiptImages: true },
      createMockReq() as unknown as Request,
      auditFailRes.res,
      superAdmin,
    );
    expect(auditFailRes.getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
    expect(calls).toHaveLength(0);

    // 4. SUPER_ADMIN + 2FA succeeds: writes audit first, shreds DEK, purges 2 receipt images
    const shredOkRes = createCaptureRes();
    await adminChatCtrl.cryptoShredSessionPii(
      'sess-shred-1',
      { reason: 'Xóa dữ liệu PII theo yêu cầu khách hàng', purgeReceiptImages: true },
      createMockReq() as unknown as Request,
      shredOkRes.res,
      superAdmin,
    );
    expect(shredOkRes.getStatus()).toBe(200);
    expect(auditRecordMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: 'CHATBOT_PII_CRYPTO_SHREDDED',
        throwOnError: true,
      }),
    );
    expect((shredOkRes.getBody() as { data: Record<string, unknown> }).data).toMatchObject({
      sessionId: 'sess-shred-1',
      shredded: true,
      dekStatus: 'SHREDDED',
      purgedAttachmentCount: 2,
      auditLogId: 'audit-shred-001',
    });
    const deleteCalls = calls.filter((c) => c.method === 'DELETE' && c.url.includes('/internal/forensics/receipt-object'));
    expect(deleteCalls).toHaveLength(2);

    // 5. GET admin chatbot session detail rewrites attachment URLs to admin proxy
    const detailRes = createCaptureRes();
    await adminChatCtrl.getChatbotSessionDetail(
      'sess-shred-1',
      createMockReq() as unknown as Request,
      detailRes.res,
      superAdmin,
    );
    expect(detailRes.getStatus()).toBe(200);
    const detailData = (detailRes.getBody() as { data: { attachments: Array<{ imageUrl: string }> } }).data;
    expect(detailData.attachments[0]?.imageUrl).toBe(
      '/api/v1/admin/chatbot/sessions/sess-shred-1/attachments/att-1/image',
    );

    // 5b. GET admin attachment image proxy handles nested { attachment, minioBucket, minioObjectKey }
    const adminImgRes = createCaptureRes();
    await adminChatCtrl.getChatbotAttachmentImage(
      'sess-shred-1',
      'att-1',
      createMockReq() as unknown as Request,
      adminImgRes.res,
      superAdmin,
    );
    expect(adminImgRes.getStatus()).toBe(200);
    expect(adminImgRes.getHeaders()['content-type']).toBe('image/png');
    expect(adminImgRes.getHeaders()['cache-control']).toBe('private, no-store');
    expect(adminImgRes.getHeaders()['x-content-type-options']).toBe('nosniff');
    expect(Buffer.isBuffer(adminImgRes.getBody())).toBe(true);

    // 6. AdminBffController verify-chain proxies cleanly with ?limit=500
    const adminBffCtrl = new AdminBffController(
      config,
      proxy,
      {} as unknown as CacheInvalidationService,
      redis,
      audit,
    );
    const verifyChainRes = createCaptureRes();
    await adminBffCtrl.verifyAuditLogChain(
      '500',
      createMockReq({ authorization: 'Bearer admin-jwt' }) as unknown as Request,
      verifyChainRes.res,
    );
    expect(verifyChainRes.getStatus()).toBe(200);
    const verifyCall = calls.find((c) => c.url.includes('/v1/audit-logs/verify-chain'));
    expect(verifyCall?.url).toBe(`${config.upstreams.authCustomerUrl}/v1/audit-logs/verify-chain?limit=500`);
  });

  it('[B3] prevents order total IDOR on attachment upload for both authenticated customers and unverified guest DAMAGE_PROOF', async () => {
    const config = createMockConfig();
    const { redis } = createStatefulMockRedis();
    const tokenSvc = new GuestOrderTokenService(config);

    // --- (a) Authenticated CUSTOMER cannot disclose another user's order total ---
    const customerUser = makeUser(Role.CUSTOMER, { sub: 'cust-alice', email: 'alice@tryvibe.vn' });
    const customerJwtVerifier = {
      verifyRequestOptional: vi.fn(async () => customerUser),
    } as unknown as JwtVerifierService;

    const { proxy: custProxy, calls: custCalls } = createStubProxy(async (opts) => {
      if (opts.url.includes('/access-check')) {
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: {
              exists: true,
              authorized: true,
              allowed: true,
              sessionId: 'sess-cust-1',
              channel: ChatChannel.STOREFRONT,
              ownerUserId: 'cust-alice',
            },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      if (opts.url.includes('/internal/forensics/receipt')) {
        const body = opts.body as Record<string, unknown>;
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: {
              minioBucket: 'atelier-private-tryon',
              minioObjectKey: body.storeObjectKey,
              mimeType: 'image/png',
              byteSize: VALID_PNG_BYTES.length,
              phashHex: '1122334455667788',
              exifSuspicious: false,
              exifFlags: [],
              ocrMode: 'SKIPPED',
              ocrExtracted: {
                detectedAmountVnd: null,
                detectedOrderCode: null,
                detectedBankName: null,
                detectedTxRef: null,
                maskedAccountHints: [],
              },
              redactedBoxCount: 0,
            },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      if (opts.url.includes('/v1/orders/ORD-VICTIM-9999')) {
        // order-rma enforces ownership and rejects with 403
        return {
          status: 403,
          ok: false,
          body: { success: false, error: { code: 'FORBIDDEN', message: 'Not owner' } },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      if (opts.url.includes('/v1/orders/ORD-ALICE-0001')) {
        return {
          status: 200,
          ok: true,
          body: { success: true, data: { orderCode: 'ORD-ALICE-0001', grandTotalVnd: 1_990_000 } },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      if (opts.method === 'POST' && opts.url.includes('/internal/chat/sessions/sess-cust-1/attachments')) {
        return {
          status: 201,
          ok: true,
          body: {
            success: true,
            data: {
              attachment: { id: 'att-cust-1', imageUrl: 'raw' },
              message: { id: 'msg-cust-1', attachments: [{ id: 'att-cust-1', imageUrl: 'raw' }] },
              realtimeBroadcasted: true,
            },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      return { status: 404, ok: false, body: {}, rawText: '{}', contentType: 'application/json', setCookies: [] };
    });

    const custCtrl = new StorefrontStage9aChatController(
      config,
      custProxy,
      redis,
      customerJwtVerifier,
      new RealtimeGateway(config, customerJwtVerifier, custProxy, redis),
      new RootRealtimeGateway(config, customerJwtVerifier, custProxy, redis),
      tokenSvc,
    );

    // 1. Own order succeeds via /v1/orders/ORD-ALICE-0001 BEFORE the cross-account IDOR probe
    const ownOrderRes = createCaptureRes();
    await custCtrl.uploadSessionAttachment(
      'sess-cust-1',
      createMockReq(
        {
          'content-type': 'application/json',
          authorization: 'Bearer customer-alice-jwt',
        },
        {
          fileBase64: VALID_PNG_BYTES.toString('base64'),
          attachmentType: 'BANK_RECEIPT',
          orderCode: 'ORD-ALICE-0001',
        },
      ),
      ownOrderRes.res,
    );
    expect(ownOrderRes.getStatus()).toBe(201);
    expect(custCalls.some((c) => c.url.includes('/einvoice-payload'))).toBe(false);
    const ownPersistCall = custCalls.find(
      (c) => c.method === 'POST' && c.url.includes('/internal/chat/sessions/sess-cust-1/attachments'),
    );
    expect((ownPersistCall?.body as Record<string, unknown>)?.expectedAmountVnd).toBe(1_990_000);

    // 2. Victim cross-account probe -> ZERO IDOR disclosure + Stage-2 FORGED_OR_REUSED_RECEIPT cooldown!
    const victimRes = createCaptureRes();
    await custCtrl.uploadSessionAttachment(
      'sess-cust-1',
      createMockReq(
        {
          'content-type': 'application/json',
          authorization: 'Bearer customer-alice-jwt',
        },
        {
          fileBase64: VALID_PNG_BYTES.toString('base64'),
          attachmentType: 'BANK_RECEIPT',
          orderCode: 'ORD-VICTIM-9999',
        },
      ),
      victimRes.res,
    );
    expect(victimRes.getStatus()).toBe(201);
    // MUST NEVER call internal einvoice-payload for customer uploads
    expect(custCalls.some((c) => c.url.includes('/einvoice-payload'))).toBe(false);
    // MUST call /v1/orders/:code with customer req + x-user-id
    const victimOrderCall = custCalls.find((c) => c.url.includes('/v1/orders/ORD-VICTIM-9999'));
    expect(victimOrderCall).toBeDefined();
    expect(victimOrderCall?.req?.headers?.authorization).toBe('Bearer customer-alice-jwt');
    expect(victimOrderCall?.extraHeaders?.['x-user-id']).toBe('cust-alice');
    // MUST NOT disclose victim's order total to mcp-copilot
    const persistCalls = custCalls.filter(
      (c) => c.method === 'POST' && c.url.includes('/internal/chat/sessions/sess-cust-1/attachments'),
    );
    expect((persistCalls[1]?.body as Record<string, unknown>)?.expectedAmountVnd).toBeNull();

    // --- (b) Unverified GUEST uploading DAMAGE_PROOF with arbitrary orderCode NEVER calls einvoice-payload ---
    const guestJwtVerifier = {
      verifyRequestOptional: vi.fn(async () => null),
    } as unknown as JwtVerifierService;

    const { proxy: guestProxy, calls: guestCalls } = createStubProxy(async (opts) => {
      if (opts.url.includes('/access-check')) {
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: {
              exists: true,
              authorized: true,
              allowed: true,
              sessionId: 'sess-guest-dmg',
              channel: ChatChannel.STOREFRONT,
              ownerGuestSessionId: 'guest-unverified',
            },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      if (opts.url.includes('/internal/forensics/receipt')) {
        const body = opts.body as Record<string, unknown>;
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: {
              minioBucket: 'atelier-private-tryon',
              minioObjectKey: body.storeObjectKey,
              mimeType: 'image/png',
              byteSize: VALID_PNG_BYTES.length,
              phashHex: 'aabbccddeeff0011',
              exifSuspicious: false,
              exifFlags: [],
              ocrMode: 'SKIPPED',
              ocrExtracted: {
                detectedAmountVnd: null,
                detectedOrderCode: null,
                detectedBankName: null,
                detectedTxRef: null,
                maskedAccountHints: [],
              },
              redactedBoxCount: 0,
            },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      if (opts.method === 'POST' && opts.url.includes('/internal/chat/sessions/sess-guest-dmg/attachments')) {
        return {
          status: 201,
          ok: true,
          body: {
            success: true,
            data: {
              attachment: { id: 'att-dmg-1', imageUrl: 'raw' },
              realtimeBroadcasted: true,
            },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      return { status: 404, ok: false, body: {}, rawText: '{}', contentType: 'application/json', setCookies: [] };
    });

    const guestCtrl = new StorefrontStage9aChatController(
      config,
      guestProxy,
      redis,
      guestJwtVerifier,
      new RealtimeGateway(config, guestJwtVerifier, guestProxy, redis),
      new RootRealtimeGateway(config, guestJwtVerifier, guestProxy, redis),
      tokenSvc,
    );

    const unverifiedDmgRes = createCaptureRes();
    await guestCtrl.uploadSessionAttachment(
      'sess-guest-dmg',
      createMockReq(
        {
          'content-type': 'application/json',
          'x-guest-session-id': 'guest-unverified',
        },
        {
          fileBase64: VALID_PNG_BYTES.toString('base64'),
          attachmentType: 'DAMAGE_PROOF',
          orderCode: 'ORD-OTHER-USER-8888',
        },
      ),
      unverifiedDmgRes.res,
    );
    expect(unverifiedDmgRes.getStatus()).toBe(201);
    expect(guestCalls.some((c) => c.url.includes('/einvoice-payload'))).toBe(false);
    expect(guestCalls.some((c) => c.url.includes('/v1/orders/'))).toBe(false);
    const dmgPersist = guestCalls.find(
      (c) => c.method === 'POST' && c.url.includes('/internal/chat/sessions/sess-guest-dmg/attachments'),
    );
    expect((dmgPersist?.body as Record<string, unknown>)?.expectedAmountVnd).toBeNull();
  });

  it('[M1] enforces pre-auth session ownership BEFORE ai-tryon (0 calls on 403/404) and cleans up orphaned MinIO object on mcp-copilot failure', async () => {
    const config = createMockConfig();
    const { redis } = createStatefulMockRedis();
    const tokenSvc = new GuestOrderTokenService(config);
    const jwtVerifier = {
      verifyRequestOptional: vi.fn(async () => null),
    } as unknown as JwtVerifierService;

    // 1. Pre-auth rejection (unauthorized session owner -> 403, missing session -> 404): 0 calls to ai-tryon!
    let accessScenario: 'FORBIDDEN' | 'NOT_FOUND' | 'OK_PERSIST_500' | 'OK_PERSIST_THROW' = 'FORBIDDEN';
    let storedKeySentToAiTryon = '';

    const { proxy, calls } = createStubProxy(async (opts) => {
      if (opts.url.includes('/access-check')) {
        if (accessScenario === 'FORBIDDEN') {
          return {
            status: 200,
            ok: true,
            body: {
              success: true,
              data: {
                exists: true,
                authorized: false,
                allowed: false,
                sessionId: 'sess-victim',
                channel: ChatChannel.STOREFRONT,
                ownerGuestSessionId: 'guest-victim',
              },
            },
            rawText: '{}',
            contentType: 'application/json',
            setCookies: [],
          };
        }
        if (accessScenario === 'NOT_FOUND') {
          return {
            status: 200,
            ok: true,
            body: {
              success: true,
              data: { exists: false, authorized: false, allowed: false, sessionId: 'sess-missing' },
            },
            rawText: '{}',
            contentType: 'application/json',
            setCookies: [],
          };
        }
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: {
              exists: true,
              authorized: true,
              allowed: true,
              sessionId: 'sess-owned',
              channel: ChatChannel.STOREFRONT,
              ownerGuestSessionId: 'guest-attacker',
            },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      if (opts.method === 'POST' && opts.url.includes('/internal/forensics/receipt')) {
        const body = opts.body as Record<string, unknown>;
        storedKeySentToAiTryon = String(body.storeObjectKey ?? '');
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: {
              minioBucket: 'atelier-private-tryon',
              minioObjectKey: storedKeySentToAiTryon,
              mimeType: 'image/png',
              byteSize: VALID_PNG_BYTES.length,
              phashHex: '0011223344556677',
              exifSuspicious: false,
              exifFlags: [],
              ocrMode: 'SKIPPED',
              ocrExtracted: {
                detectedAmountVnd: null,
                detectedOrderCode: null,
                detectedBankName: null,
                detectedTxRef: null,
                maskedAccountHints: [],
              },
              redactedBoxCount: 0,
            },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      if (opts.method === 'POST' && opts.url.includes('/internal/chat/sessions/sess-owned/attachments')) {
        if (accessScenario === 'OK_PERSIST_THROW') {
          throw new Error('mcp-copilot connection reset');
        }
        return {
          status: 500,
          ok: false,
          body: { success: false, error: { code: 'INTERNAL_ERROR', message: 'DB error' } },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      if (opts.method === 'DELETE' && opts.url.includes('/internal/forensics/receipt-object')) {
        return {
          status: 200,
          ok: true,
          body: { success: true, data: { deleted: true } },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      return { status: 404, ok: false, body: {}, rawText: '{}', contentType: 'application/json', setCookies: [] };
    });

    const ctrl = new StorefrontStage9aChatController(
      config,
      proxy,
      redis,
      jwtVerifier,
      new RealtimeGateway(config, jwtVerifier, proxy, redis),
      new RootRealtimeGateway(config, jwtVerifier, proxy, redis),
      tokenSvc,
    );

    // 1a. Non-owner rejected with 403, ZERO calls to ai-tryon
    const forbiddenRes = createCaptureRes();
    await ctrl.uploadSessionAttachment(
      'sess-victim',
      createMockReq(
        { 'content-type': 'application/json', 'x-guest-session-id': 'guest-attacker' },
        { fileBase64: VALID_PNG_BYTES.toString('base64'), attachmentType: 'DAMAGE_PROOF' },
      ),
      forbiddenRes.res,
    );
    expect(forbiddenRes.getStatus()).toBe(403);
    expect(calls.some((c) => c.url.includes('/internal/forensics/receipt'))).toBe(false);

    // 1b. Non-existent session rejected with 404, ZERO calls to ai-tryon
    accessScenario = 'NOT_FOUND';
    const notFoundRes = createCaptureRes();
    await ctrl.uploadSessionAttachment(
      'sess-missing',
      createMockReq(
        { 'content-type': 'application/json', 'x-guest-session-id': 'guest-attacker' },
        { fileBase64: VALID_PNG_BYTES.toString('base64'), attachmentType: 'DAMAGE_PROOF' },
      ),
      notFoundRes.res,
    );
    expect(notFoundRes.getStatus()).toBe(404);
    expect(calls.some((c) => c.url.includes('/internal/forensics/receipt'))).toBe(false);

    // 2a. mcp-copilot returns 500 AFTER ai-tryon wrote MinIO -> immediate DELETE cleanup called!
    accessScenario = 'OK_PERSIST_500';
    const persistFailRes = createCaptureRes();
    await ctrl.uploadSessionAttachment(
      'sess-owned',
      createMockReq(
        { 'content-type': 'application/json', 'x-guest-session-id': 'guest-attacker' },
        { fileBase64: VALID_PNG_BYTES.toString('base64'), attachmentType: 'DAMAGE_PROOF' },
      ),
      persistFailRes.res,
    );
    expect(persistFailRes.getStatus()).toBe(500);
    const deleteAfter500 = calls.filter(
      (c) =>
        c.method === 'DELETE' &&
        c.url.includes('/internal/forensics/receipt-object?key=') &&
        c.url.includes(encodeURIComponent(storedKeySentToAiTryon)),
    );
    expect(deleteAfter500).toHaveLength(1);
    expect(deleteAfter500[0]?.extraHeaders?.['x-internal-secret']).toBe(config.internalServiceSecret);

    // 2b. mcp-copilot throws AFTER ai-tryon wrote MinIO -> immediate DELETE cleanup called before rethrow!
    accessScenario = 'OK_PERSIST_THROW';
    const persistThrowRes = createCaptureRes();
    await expect(
      ctrl.uploadSessionAttachment(
        'sess-owned',
        createMockReq(
          { 'content-type': 'application/json', 'x-guest-session-id': 'guest-attacker' },
          { fileBase64: VALID_PNG_BYTES.toString('base64'), attachmentType: 'DAMAGE_PROOF' },
        ),
        persistThrowRes.res,
      ),
    ).rejects.toThrow(/mcp-copilot connection reset/);
    const deleteAfterThrow = calls.filter(
      (c) =>
        c.method === 'DELETE' &&
        c.url.includes('/internal/forensics/receipt-object?key=') &&
        c.url.includes(encodeURIComponent(storedKeySentToAiTryon)),
    );
    expect(deleteAfterThrow).toHaveLength(1);
  });

  it('[M4] skips __SHREDDED__/empty keys during crypto-shred MinIO purge, counts 2xx/404 only, logs structured warning on failure, and preserves shredded imageUrl', async () => {
    const config = createMockConfig();
    const { redis } = createStatefulMockRedis();
    const jwtVerifier = {} as unknown as JwtVerifierService;

    const { proxy, calls } = createStubProxy(async (opts) => {
      if (opts.url.includes('/crypto-shred')) {
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: {
              sessionId: 'sess-shred-partial',
              shredded: true,
              dekStatus: 'SHREDDED',
              shreddedAt: '2026-12-17T10:00:00.000Z',
              attachmentObjectKeys: [
                '__SHREDDED__',
                '',
                'chat-receipts/sess-shred-partial/ok.png',
                'chat-receipts/sess-shred-partial/gone.png',
                'chat-receipts/sess-shred-partial/fail500.png',
                'chat-receipts/sess-shred-partial/throws.png',
              ],
            },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      if (opts.method === 'DELETE' && opts.url.includes('/internal/forensics/receipt-object')) {
        if (opts.url.includes('ok.png')) {
          return { status: 200, ok: true, body: { deleted: true }, rawText: '{}', contentType: 'application/json', setCookies: [] };
        }
        if (opts.url.includes('gone.png')) {
          return { status: 404, ok: false, body: { code: 'NOT_FOUND' }, rawText: '{}', contentType: 'application/json', setCookies: [] };
        }
        if (opts.url.includes('fail500.png')) {
          return { status: 500, ok: false, body: { code: 'INTERNAL_ERROR' }, rawText: '{}', contentType: 'application/json', setCookies: [] };
        }
        if (opts.url.includes('throws.png')) {
          throw new Error('minio socket hang up');
        }
      }
      if (opts.url.includes('/internal/chatbot/admin/sessions/sess-shred-partial')) {
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: {
              session: { id: 'sess-shred-partial', channel: ChatChannel.STOREFRONT },
              messages: [
                {
                  id: 'm1',
                  attachments: [
                    { id: 'att-shredded', imageUrl: '' },
                    { id: 'att-live', imageUrl: 'raw-key' },
                  ],
                },
              ],
              attachments: [
                { id: 'att-shredded', imageUrl: '' },
                { id: 'att-live', imageUrl: 'raw-key' },
              ],
            },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      return { status: 200, ok: true, body: { success: true, data: {} }, rawText: '{}', contentType: 'application/json', setCookies: [] };
    });

    const audit = { record: vi.fn(async () => 'audit-shred-partial') } as unknown as AuditLoggerService;
    const gw = new RealtimeGateway(config, jwtVerifier, proxy, redis);
    const rootGw = new RootRealtimeGateway(config, jwtVerifier, proxy, redis);
    const adminChatCtrl = new AdminStage9aChatbotController(config, proxy, redis, audit, gw, rootGw);

    const warnSpy = vi.spyOn(
      (adminChatCtrl as unknown as { logger: { warn: (...args: unknown[]) => void } }).logger,
      'warn',
    );
    const superAdmin = makeUser(Role.SUPER_ADMIN, { mfaVerified: true });

    const shredRes = createCaptureRes();
    await adminChatCtrl.cryptoShredSessionPii(
      'sess-shred-partial',
      { reason: 'Kiểm tra xóa ảnh MinIO có lỗi một phần', purgeReceiptImages: true },
      createMockReq() as unknown as Request,
      shredRes.res,
      superAdmin,
    );
    expect(shredRes.getStatus()).toBe(200);
    // Only 2xx (ok.png) + 404 (gone.png) counted = 2; __SHREDDED__ and '' skipped!
    expect((shredRes.getBody() as { data: { purgedAttachmentCount: number } }).data.purgedAttachmentCount).toBe(2);
    const delCalls = calls.filter((c) => c.method === 'DELETE');
    expect(delCalls).toHaveLength(4);
    expect(delCalls.some((c) => c.url.includes('__SHREDDED__'))).toBe(false);
    // Structured warning logged with failed keys
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const warnMeta = warnSpy.mock.calls[0]?.[0] as { failedKeys: Array<{ objectKey: string }> };
    expect(warnMeta.failedKeys.map((f) => f.objectKey)).toEqual([
      'chat-receipts/sess-shred-partial/fail500.png',
      'chat-receipts/sess-shred-partial/throws.png',
    ]);

    // Shredded attachment imageUrl: '' MUST be preserved (not rewritten to proxy URL)
    const detailRes = createCaptureRes();
    await adminChatCtrl.getChatbotSessionDetail(
      'sess-shred-partial',
      createMockReq() as unknown as Request,
      detailRes.res,
      superAdmin,
    );
    const detailAttachments = (detailRes.getBody() as { data: { attachments: Array<{ id: string; imageUrl: string }> } }).data.attachments;
    expect(detailAttachments.find((a) => a.id === 'att-shredded')?.imageUrl).toBe('');
    expect(detailAttachments.find((a) => a.id === 'att-live')?.imageUrl).toBe(
      '/api/v1/admin/chatbot/sessions/sess-shred-partial/attachments/att-live/image',
    );
  });

  it('[M5] returns 413 PAYLOAD_TOO_LARGE only for size overflow and 400 UPLOAD_STREAM_ABORTED for aborted/closed multipart streams', async () => {
    const config = createMockConfig();
    const { redis } = createStatefulMockRedis();
    const tokenSvc = new GuestOrderTokenService(config);
    const jwtVerifier = {
      verifyRequestOptional: vi.fn(async () => null),
    } as unknown as JwtVerifierService;
    const { proxy } = createStubProxy(async () => ({
      status: 200,
      ok: true,
      body: { success: true, data: {} },
      rawText: '{}',
      contentType: 'application/json',
      setCookies: [],
    }));
    const ctrl = new StorefrontStage9aChatController(
      config,
      proxy,
      redis,
      jwtVerifier,
      new RealtimeGateway(config, jwtVerifier, proxy, redis),
      new RootRealtimeGateway(config, jwtVerifier, proxy, redis),
      tokenSvc,
    );

    // 1. Aborted multipart upload -> 400 UPLOAD_STREAM_ABORTED
    const abortedStream = Object.assign(new EventEmitter(), {
      headers: {
        'content-type': 'multipart/form-data; boundary=---test',
        'x-guest-session-id': 'guest-stream-1',
      },
      ip: '127.0.0.1',
      socket: { remoteAddress: '127.0.0.1' },
      pause: vi.fn(),
    }) as unknown as AuthenticatedRequest;
    const abortedRes = createCaptureRes();
    const abortedPromise = ctrl.uploadSessionAttachment('sess-stream-1', abortedStream, abortedRes.res);
    setTimeout(() => {
      abortedStream.emit('aborted');
    }, 5);
    await abortedPromise;
    expect(abortedRes.getStatus()).toBe(HttpStatus.BAD_REQUEST);
    expect((abortedRes.getBody() as { code: string }).code).toBe('UPLOAD_STREAM_ABORTED');

    // 2. Oversized multipart upload (> 5MB + 256KB) -> 413 PAYLOAD_TOO_LARGE
    const oversizedStream = Object.assign(new EventEmitter(), {
      headers: {
        'content-type': 'multipart/form-data; boundary=---test',
        'x-guest-session-id': 'guest-stream-2',
      },
      ip: '127.0.0.1',
      socket: { remoteAddress: '127.0.0.1' },
      pause: vi.fn(),
    }) as unknown as AuthenticatedRequest;
    const oversizedRes = createCaptureRes();
    const oversizedPromise = ctrl.uploadSessionAttachment('sess-stream-2', oversizedStream, oversizedRes.res);
    setTimeout(() => {
      oversizedStream.emit('data', Buffer.alloc(6 * 1024 * 1024));
    }, 5);
    await oversizedPromise;
    expect(oversizedRes.getStatus()).toBe(HttpStatus.PAYLOAD_TOO_LARGE);
    expect((oversizedRes.getBody() as { code: string }).code).toBe('PAYLOAD_TOO_LARGE');
  });
});
