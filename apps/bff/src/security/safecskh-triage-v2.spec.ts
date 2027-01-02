import 'reflect-metadata';
import { HttpException, HttpStatus } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CHAT_ADMIN_QUEUE_ROOM,
  CHAT_SOCKET_EVENTS,
  ChatChannel,
  ChatCompensationActionType,
  ChatComplaintCategory,
  ChatErpVerificationStatus,
  ChatPriorityTier,
  ChatRiskLevel,
  ChatSessionStatus,
  CreatePromotionDtoSchema,
  ErrorCode,
  HTTP_HEADERS,
  ReceiptDocumentClass,
  ReceiptForensicsVerdict,
  ReceiptMissingRequiredField,
  Role,
  ROLE_PERMISSIONS,
  type JwtAccessPayload,
  type ReceiptSemanticExtraction,
} from '@atelier/contracts';
import type { Request, Response } from 'express';
import type { Server } from 'socket.io';
import { AdminStage9aChatbotController } from '../admin/admin-stage9a-chatbot.controller';
import type {
  HttpProxyService,
  ProxyRequestOptions,
  ProxyResponseResult,
} from '../common/http-proxy.service';
import type { BffRedisService } from '../common/redis.service';
import { DEFAULT_CSRF_ORIGINS, type BffConfig } from '../config/env';
import {
  clearChatReplayMemoryForTests,
  RealtimeGateway,
  RootRealtimeGateway,
} from '../realtime/realtime.gateway';
import {
  signGuestSessionId,
  StorefrontStage9aChatController,
} from '../storefront/storefront-stage9a-chat.controller';
import type { AuditLoggerService } from './audit-logger.service';
import type { AuthenticatedRequest } from './auth-types';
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
  handler: (opts: ProxyRequestOptions) => Promise<ProxyResponseResult> | ProxyResponseResult,
) {
  const calls: ProxyRequestOptions[] = [];
  const proxy = {
    extractClientIp: vi.fn(() => '127.0.0.1'),
    request: vi.fn(async (opts: ProxyRequestOptions) => {
      calls.push(opts);
      const res = await handler(opts);
      if (opts.url.includes('/internal/media/chat-sanitize') && res.ok) {
        const bodyObj = (res.body ?? {}) as { data?: Record<string, unknown> };
        if (typeof bodyObj.data?.sanitizedImageBase64 !== 'string') {
          const reqBody = (opts.body ?? {}) as Record<string, unknown>;
          return {
            ...res,
            body: {
              success: true,
              data: {
                sanitizedImageBase64: String(reqBody.imageBase64 ?? ''),
                mimeType: 'image/png',
                piiRedacted: true,
              },
            },
          };
        }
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

describe('SafeCSKH Triage v2 (Wave 2b) — Admin 1-Tap Compensation, Queue Filters & Storefront Anti-Flood / Silent ERP', () => {
  afterEach(() => {
    clearChatReplayMemoryForTests();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // ==========================================================================
  // 1. Admin 1-Tap Execute Compensation: RBAC, Idempotency, HITL Guard & Flow
  // ==========================================================================

  it('execute-compensation enforces RBAC, channel isolation, Idempotency-Key (400), and High-Value 2FA HITL Guard (403 / MFA_REQUIRED)', async () => {
    const config = createMockConfig();
    const { redis } = createStatefulMockRedis();
    const jwtVerifier = {} as unknown as JwtVerifierService;
    let mockSessionDetail: Record<string, unknown> = {
      session: {
        id: 'sess-comp-1',
        channel: ChatChannel.STOREFRONT,
        status: ChatSessionStatus.ESCALATED_TO_HUMAN,
        orderTotalVnd: 2_500_000,
        handoverSummary: {
          orderCode: 'ORD-8821',
          orderStatus: 'CANCELLED',
          paymentStatus: 'PAID',
          orderTotalVnd: 2_500_000,
        },
        compensationResult: null,
      },
      messages: [],
    };

    const { proxy, calls } = createStubProxy(async (opts) => {
      if (opts.method === 'GET' && opts.url.includes('/v1/chatbot/sessions/')) {
        return okJson({ success: true, data: mockSessionDetail });
      }
      if (opts.method === 'GET' && opts.url.includes('/v1/orders/ORD-8821')) {
        return okJson({
          success: true,
          data: {
            orderCode: 'ORD-8821',
            status: 'LATE_PAYMENT_NEEDS_REFUND',
            paymentMethod: 'VIETQR',
            grandTotalVnd: 2_500_000,
          },
        });
      }
      return okJson({ success: true, data: {} });
    });

    const auditRecord = vi.fn(async () => 'audit-comp-001');
    const audit = { record: auditRecord } as unknown as AuditLoggerService;
    const gw = new RealtimeGateway(config, jwtVerifier, proxy, redis);
    const rootGw = new RootRealtimeGateway(config, jwtVerifier, proxy, redis);
    const ctrl = new AdminStage9aChatbotController(config, proxy, redis, audit, gw, rootGw);

    const warehouseMgr = makeUser(Role.WAREHOUSE_MANAGER);
    const catalogOp = makeUser(Role.CATALOG_AI_OPERATOR);
    const orderStaff = makeUser(Role.ORDER_STAFF, { mfaVerified: true });
    const superAdminNoMfa = makeUser(Role.SUPER_ADMIN, { mfaVerified: false });

    // 1. WAREHOUSE_MANAGER & CATALOG_AI_OPERATOR blocked with 403
    await expect(
      ctrl.executeCompensation(
        'sess-comp-1',
        { actionType: ChatCompensationActionType.VOUCHER_ONLY, voucherAmountVnd: 50_000 },
        createMockReq({ 'idempotency-key': 'comp-key-0001' }) as unknown as Request,
        createCaptureRes().res,
        warehouseMgr,
      ),
    ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });

    await expect(
      ctrl.executeCompensation(
        'sess-comp-1',
        { actionType: ChatCompensationActionType.VOUCHER_ONLY, voucherAmountVnd: 50_000 },
        createMockReq({ 'idempotency-key': 'comp-key-0002' }) as unknown as Request,
        createCaptureRes().res,
        catalogOp,
      ),
    ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });

    // 2. Missing or short Idempotency-Key -> 400 VALIDATION_ERROR (0 downstream calls)
    const missingKeyRes = createCaptureRes();
    await ctrl.executeCompensation(
      'sess-comp-1',
      { actionType: ChatCompensationActionType.RESTORE_ORDER_AND_VOUCHER, voucherAmountVnd: 50_000 },
      createMockReq({}) as unknown as Request,
      missingKeyRes.res,
      orderStaff,
    );
    expect(missingKeyRes.getStatus()).toBe(HttpStatus.BAD_REQUEST);
    expect((missingKeyRes.getBody() as { error: { code: string } }).error.code).toBe(
      ErrorCode.VALIDATION_ERROR,
    );

    const shortKeyRes = createCaptureRes();
    await ctrl.executeCompensation(
      'sess-comp-1',
      { actionType: ChatCompensationActionType.RESTORE_ORDER_AND_VOUCHER, voucherAmountVnd: 50_000 },
      createMockReq({ 'idempotency-key': 'short' }) as unknown as Request,
      shortKeyRes.res,
      orderStaff,
    );
    expect(shortKeyRes.getStatus()).toBe(HttpStatus.BAD_REQUEST);
    expect(calls).toHaveLength(0);

    // 3. ORDER_STAFF blocked on ADMIN_MCP channel session (storefront-only isolation)
    mockSessionDetail = {
      session: {
        id: 'sess-admin-mcp-1',
        channel: ChatChannel.ADMIN_MCP,
        status: ChatSessionStatus.ESCALATED_TO_HUMAN,
      },
      messages: [],
    };
    await expect(
      ctrl.executeCompensation(
        'sess-admin-mcp-1',
        { actionType: ChatCompensationActionType.VOUCHER_ONLY, voucherAmountVnd: 50_000 },
        createMockReq({ 'idempotency-key': 'comp-key-admin-ch' }) as unknown as Request,
        createCaptureRes().res,
        orderStaff,
      ),
    ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });

    // Restore storefront high-value session
    mockSessionDetail = {
      session: {
        id: 'sess-comp-1',
        channel: ChatChannel.STOREFRONT,
        status: ChatSessionStatus.ESCALATED_TO_HUMAN,
        orderTotalVnd: 2_500_000,
        handoverSummary: {
          orderCode: 'ORD-8821',
          orderStatus: 'CANCELLED',
          paymentStatus: 'PAID',
          orderTotalVnd: 2_500_000,
        },
        compensationResult: null,
      },
      messages: [],
    };

    // 4. High voucher > 100k blocked for ORDER_STAFF (403 FORBIDDEN)
    await expect(
      ctrl.executeCompensation(
        'sess-comp-1',
        { actionType: ChatCompensationActionType.VOUCHER_ONLY, voucherAmountVnd: 150_000 },
        createMockReq({ 'idempotency-key': 'comp-key-high-1' }) as unknown as Request,
        createCaptureRes().res,
        orderStaff,
      ),
    ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });

    // 5. High voucher > 100k blocked for SUPER_ADMIN without 2FA (403 MFA_REQUIRED)
    let mfaErr: HttpException | null = null;
    try {
      await ctrl.executeCompensation(
        'sess-comp-1',
        { actionType: ChatCompensationActionType.VOUCHER_ONLY, voucherAmountVnd: 150_000 },
        createMockReq({ 'idempotency-key': 'comp-key-high-2' }) as unknown as Request,
        createCaptureRes().res,
        superAdminNoMfa,
      );
    } catch (err) {
      mfaErr = err as HttpException;
    }
    expect(mfaErr).toBeInstanceOf(HttpException);
    expect(mfaErr?.getStatus()).toBe(HttpStatus.FORBIDDEN);
    expect((mfaErr?.getResponse() as { error: { code: string } }).error.code).toBe(
      ErrorCode.MFA_REQUIRED,
    );

    // 6. REFUND_LATE_PAYMENT_AND_VOUCHER on order > 2M blocked for ORDER_STAFF & SUPER_ADMIN without 2FA
    await expect(
      ctrl.executeCompensation(
        'sess-comp-1',
        {
          actionType: ChatCompensationActionType.REFUND_LATE_PAYMENT_AND_VOUCHER,
          orderCode: 'ORD-8821',
          voucherAmountVnd: 50_000,
        },
        createMockReq({ 'idempotency-key': 'comp-key-refund-1' }) as unknown as Request,
        createCaptureRes().res,
        orderStaff,
      ),
    ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });

    await expect(
      ctrl.executeCompensation(
        'sess-comp-1',
        {
          actionType: ChatCompensationActionType.REFUND_LATE_PAYMENT_AND_VOUCHER,
          orderCode: 'ORD-8821',
          voucherAmountVnd: 50_000,
        },
        createMockReq({ 'idempotency-key': 'comp-key-refund-2' }) as unknown as Request,
        createCaptureRes().res,
        superAdminNoMfa,
      ),
    ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });

    // Zero order/promo/audit mutations executed across all blocked attempts
    expect(
      calls.some(
        (c) =>
          (c.method !== 'GET' && c.url.includes('/v1/orders/')) ||
          c.url.includes('/internal/events/payment-succeeded') ||
          c.url.includes('/refund-late-payment') ||
          c.url.includes('/v1/promotions'),
      ),
    ).toBe(false);
    expect(auditRecord).not.toHaveBeenCalled();
  });

  it('execute-compensation fails closed on authoritative order total (modal orderCode override to 3.5M or missing total -> 403 for ORDER_STAFF / non-2FA SUPER_ADMIN; 200 for SUPER_ADMIN + 2FA)', async () => {
    const config = createMockConfig();
    const { redis } = createStatefulMockRedis();
    const jwtVerifier = {} as unknown as JwtVerifierService;
    const orderStaff = makeUser(Role.ORDER_STAFF, { mfaVerified: true });
    const superAdminNoMfa = makeUser(Role.SUPER_ADMIN, { mfaVerified: false });
    const superAdminMfa = makeUser(Role.SUPER_ADMIN, { mfaVerified: true });

    const { proxy, calls } = createStubProxy(async (opts) => {
      if (opts.method === 'GET' && opts.url.includes('/v1/chatbot/sessions/sess-override-1')) {
        // Session has NO cached orderTotalVnd (null!) and no handoverSummary total
        return okJson({
          success: true,
          data: {
            session: {
              id: 'sess-override-1',
              channel: ChatChannel.STOREFRONT,
              status: ChatSessionStatus.ESCALATED_TO_HUMAN,
              orderTotalVnd: null,
              handoverSummary: null,
              compensationResult: null,
            },
            messages: [],
          },
        });
      }
      if (opts.method === 'GET' && opts.url.includes('/v1/orders/ORD-VIP-3500K')) {
        return okJson({
          success: true,
          data: {
            orderCode: 'ORD-VIP-3500K',
            status: 'CANCELLED',
            paymentMethod: 'VIETQR',
            grandTotalVnd: 3_500_000,
            latePaymentRefunded: false,
          },
        });
      }
      if (opts.method === 'GET' && opts.url.includes('/v1/orders/ORD-NO-TOTAL')) {
        return okJson({
          success: true,
          data: {
            orderCode: 'ORD-NO-TOTAL',
            status: 'LATE_PAYMENT_NEEDS_REFUND',
            paymentMethod: 'VIETQR',
            grandTotalVnd: 0,
          },
        });
      }
      if (opts.method === 'POST' && opts.url.includes('/internal/events/payment-succeeded')) {
        return okJson({
          success: true,
          data: {
            processed: true,
            latePayment: true,
            orderCode: 'ORD-VIP-3500K',
            status: 'LATE_PAYMENT_NEEDS_REFUND',
          },
        });
      }
      if (
        opts.method === 'POST' &&
        opts.url.includes('/v1/admin/orders/ORD-VIP-3500K/refund-late-payment')
      ) {
        return okJson({
          success: true,
          data: { orderCode: 'ORD-VIP-3500K', status: 'CANCELLED', refund: { refundId: 'ref-vip' } },
        });
      }
      if (opts.method === 'POST' && opts.url.includes('/v1/promotions')) {
        const promoBody = opts.body as Record<string, unknown>;
        return okJson(
          { success: true, data: { id: 'promo-vip', code: promoBody.code, endsAt: promoBody.endsAt } },
          201,
        );
      }
      if (opts.method === 'POST' && opts.url.includes('/record-compensation')) {
        const reqBody = opts.body as { compensationResult: Record<string, unknown> };
        return okJson({
          success: true,
          data: {
            session: {
              id: 'sess-override-1',
              channel: ChatChannel.STOREFRONT,
              status: ChatSessionStatus.RESOLVED,
              compensationResult: reqBody.compensationResult,
            },
            systemMessage: { id: 'sys-vip', senderType: 'SYSTEM', contentRedacted: '✓ ĐÃ GIẢI QUYẾT' },
            realtimeBroadcasted: true,
          },
        });
      }
      return okJson({ success: false }, 404);
    });

    const auditRecord = vi.fn(async () => 'audit-override');
    const audit = { record: auditRecord } as unknown as AuditLoggerService;
    const ctrl = new AdminStage9aChatbotController(
      config,
      proxy,
      redis,
      audit,
      new RealtimeGateway(config, jwtVerifier, proxy, redis),
      new RootRealtimeGateway(config, jwtVerifier, proxy, redis),
    );

    // 1. ORDER_STAFF overrides modal orderCode to 3.5M order on null-total session -> 403 FORBIDDEN!
    await expect(
      ctrl.executeCompensation(
        'sess-override-1',
        {
          actionType: ChatCompensationActionType.REFUND_LATE_PAYMENT_AND_VOUCHER,
          orderCode: 'ORD-VIP-3500K',
          voucherAmountVnd: 50_000,
        },
        createMockReq({ 'idempotency-key': 'comp-override-staff' }) as unknown as Request,
        createCaptureRes().res,
        orderStaff,
      ),
    ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });

    // 2. Non-2FA SUPER_ADMIN overrides modal orderCode to 3.5M order -> 403 MFA_REQUIRED!
    let noMfaErr: HttpException | null = null;
    try {
      await ctrl.executeCompensation(
        'sess-override-1',
        {
          actionType: ChatCompensationActionType.REFUND_LATE_PAYMENT_AND_VOUCHER,
          orderCode: 'ORD-VIP-3500K',
          voucherAmountVnd: 50_000,
        },
        createMockReq({ 'idempotency-key': 'comp-override-nomfa' }) as unknown as Request,
        createCaptureRes().res,
        superAdminNoMfa,
      );
    } catch (err) {
      noMfaErr = err as HttpException;
    }
    expect(noMfaErr).toBeInstanceOf(HttpException);
    expect(noMfaErr?.getStatus()).toBe(HttpStatus.FORBIDDEN);
    expect((noMfaErr?.getResponse() as { error: { code: string } }).error.code).toBe(
      ErrorCode.MFA_REQUIRED,
    );

    // 3. Fail-closed when authoritative grandTotalVnd <= 0 -> blocked for ORDER_STAFF & non-2FA SUPER_ADMIN!
    await expect(
      ctrl.executeCompensation(
        'sess-override-1',
        {
          actionType: ChatCompensationActionType.REFUND_LATE_PAYMENT_AND_VOUCHER,
          orderCode: 'ORD-NO-TOTAL',
          voucherAmountVnd: 50_000,
        },
        createMockReq({ 'idempotency-key': 'comp-nototal-staff' }) as unknown as Request,
        createCaptureRes().res,
        orderStaff,
      ),
    ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });

    // ZERO mutating calls happened while blocked
    expect(
      calls.some(
        (c) =>
          c.url.includes('/internal/events/payment-succeeded') ||
          c.url.includes('/refund-late-payment') ||
          c.url.includes('/v1/promotions'),
      ),
    ).toBe(false);

    // 4. SUPER_ADMIN + mfaVerified: true SUCCEEDS on 3.5M CANCELLED order (payment-succeeded -> refund-late-payment -> voucher)
    const okRes = createCaptureRes();
    await ctrl.executeCompensation(
      'sess-override-1',
      {
        actionType: ChatCompensationActionType.REFUND_LATE_PAYMENT_AND_VOUCHER,
        orderCode: 'ORD-VIP-3500K',
        voucherAmountVnd: 50_000,
        minOrderVnd: 300_000,
      },
      createMockReq({ 'idempotency-key': 'comp-override-mfa-ok' }) as unknown as Request,
      okRes.res,
      superAdminMfa,
    );
    expect(okRes.getStatus()).toBe(HttpStatus.OK);
    expect(
      calls.some((c) => c.method === 'POST' && c.url.includes('/internal/events/payment-succeeded')),
    ).toBe(true);
    expect(
      calls.some(
        (c) =>
          c.method === 'POST' &&
          c.url.includes('/v1/admin/orders/ORD-VIP-3500K/refund-late-payment'),
      ),
    ).toBe(true);
    expect(calls.some((c) => c.method === 'POST' && c.url.includes('/v1/promotions'))).toBe(true);
  });

  it('execute-compensation handles idempotent replay (200), duplicate conflict (409 ALREADY_COMPENSATED), and aborts cleanly with 409 + 0 orphan vouchers for invalid order-rma state transitions', async () => {
    const config = createMockConfig();
    const { redis } = createStatefulMockRedis();
    const jwtVerifier = {} as unknown as JwtVerifierService;
    const orderStaff = makeUser(Role.ORDER_STAFF, { mfaVerified: true });

    let mode:
      | 'ALREADY_DONE'
      | 'CANCELLED_RESTORE'
      | 'EXPIRED_HOLD_RESTORE'
      | 'PACKING_RESTORE'
      | 'NOT_FOUND_ORDER'
      | 'CONFIRMED_LATE_REFUND' = 'ALREADY_DONE';
    const existingComp = {
      actionType: ChatCompensationActionType.RESTORE_ORDER_AND_VOUCHER,
      orderCode: 'ORD-8821',
      orderActionSummary: 'Đã xác nhận đơn hàng #ORD-8821 sang trạng thái CONFIRMED',
      voucherCode: 'CSKH50KABCD',
      voucherAmountVnd: 50_000,
      minOrderVnd: 300_000,
      voucherExpiresAt: '2027-01-17T08:00:00.000Z',
      executedBy: 'order_staff@tryvibe.vn',
      executedAt: '2026-12-18T08:00:00.000Z',
      idempotencyKey: 'comp-idemp-exact-1',
    };

    const { proxy, calls } = createStubProxy(async (opts) => {
      if (opts.method === 'GET' && opts.url.includes('/v1/chatbot/sessions/sess-comp-dup')) {
        return okJson({
          success: true,
          data: {
            session: {
              id: 'sess-comp-dup',
              channel: ChatChannel.STOREFRONT,
              status:
                mode === 'ALREADY_DONE'
                  ? ChatSessionStatus.RESOLVED
                  : ChatSessionStatus.ESCALATED_TO_HUMAN,
              handoverSummary: { orderCode: 'ORD-8821', orderTotalVnd: 1_200_000 },
              compensationResult: mode === 'ALREADY_DONE' ? existingComp : null,
            },
            messages: [
              {
                id: 'sys-msg-1',
                senderType: 'SYSTEM',
                contentRedacted: '✓ ĐÃ GIẢI QUYẾT — Voucher CSKH50KABCD',
              },
            ],
          },
        });
      }
      if (opts.method === 'GET' && opts.url.includes('/v1/orders/ORD-8821')) {
        if (mode === 'NOT_FOUND_ORDER') {
          return okJson(
            { success: false, error: { code: ErrorCode.NOT_FOUND, message: 'Not found' } },
            HttpStatus.NOT_FOUND,
          );
        }
        const statusMap: Record<string, string> = {
          CANCELLED_RESTORE: 'CANCELLED',
          EXPIRED_HOLD_RESTORE: 'AWAITING_PAYMENT',
          PACKING_RESTORE: 'PACKING',
          CONFIRMED_LATE_REFUND: 'CONFIRMED',
        };
        return okJson({
          success: true,
          data: {
            orderCode: 'ORD-8821',
            status: statusMap[mode] ?? 'CANCELLED',
            paymentMethod: 'VIETQR',
            grandTotalVnd: 1_200_000,
            latePaymentRefunded: false,
          },
        });
      }
      if (opts.method === 'POST' && opts.url.includes('/internal/events/payment-succeeded')) {
        // Reservation expired right before confirmation -> order-rma returns LATE_PAYMENT_NEEDS_REFUND
        return okJson({
          success: true,
          data: {
            processed: true,
            latePayment: true,
            orderCode: 'ORD-8821',
            status: 'LATE_PAYMENT_NEEDS_REFUND',
          },
        });
      }
      return okJson({ success: true, data: {} });
    });

    const audit = { record: vi.fn(async () => 'audit-dup') } as unknown as AuditLoggerService;
    const ctrl = new AdminStage9aChatbotController(
      config,
      proxy,
      redis,
      audit,
      new RealtimeGateway(config, jwtVerifier, proxy, redis),
      new RootRealtimeGateway(config, jwtVerifier, proxy, redis),
    );

    // 1. Same Idempotency-Key -> 200 idempotent replay (0 downstream writes!)
    const replayRes = createCaptureRes();
    await ctrl.executeCompensation(
      'sess-comp-dup',
      {
        actionType: ChatCompensationActionType.RESTORE_ORDER_AND_VOUCHER,
        orderCode: 'ORD-8821',
        voucherAmountVnd: 50_000,
      },
      createMockReq({ 'idempotency-key': 'comp-idemp-exact-1' }) as unknown as Request,
      replayRes.res,
      orderStaff,
    );
    expect(replayRes.getStatus()).toBe(HttpStatus.OK);
    const replayData = (replayRes.getBody() as { data: Record<string, unknown> }).data;
    expect(replayData.idempotentReplay).toBe(true);
    expect((replayData.compensationResult as Record<string, unknown>).voucherCode).toBe(
      'CSKH50KABCD',
    );
    expect(calls.some((c) => c.url.includes('/v1/promotions'))).toBe(false);

    // 2. Different Idempotency-Key -> 409 CONFLICT ALREADY_COMPENSATED
    const conflictRes = createCaptureRes();
    await ctrl.executeCompensation(
      'sess-comp-dup',
      {
        actionType: ChatCompensationActionType.RESTORE_ORDER_AND_VOUCHER,
        orderCode: 'ORD-8821',
        voucherAmountVnd: 50_000,
      },
      createMockReq({ 'idempotency-key': 'comp-idemp-other-2' }) as unknown as Request,
      conflictRes.res,
      orderStaff,
    );
    expect(conflictRes.getStatus()).toBe(HttpStatus.CONFLICT);
    expect((conflictRes.getBody() as Record<string, unknown>).code).toBe('ALREADY_COMPENSATED');

    // 3a. RESTORE_ORDER_AND_VOUCHER on CANCELLED order -> 409 ORDER_CANCELLED_REQUIRES_LATE_REFUND (0 vouchers!)
    mode = 'CANCELLED_RESTORE';
    const cancelledRes = createCaptureRes();
    await ctrl.executeCompensation(
      'sess-comp-dup',
      {
        actionType: ChatCompensationActionType.RESTORE_ORDER_AND_VOUCHER,
        orderCode: 'ORD-8821',
        voucherAmountVnd: 50_000,
      },
      createMockReq({ 'idempotency-key': 'comp-cancel-restore' }) as unknown as Request,
      cancelledRes.res,
      orderStaff,
    );
    expect(cancelledRes.getStatus()).toBe(HttpStatus.CONFLICT);
    expect((cancelledRes.getBody() as Record<string, unknown>).code).toBe(
      'ORDER_CANCELLED_REQUIRES_LATE_REFUND',
    );

    // 3b. RESTORE_ORDER_AND_VOUCHER on AWAITING_PAYMENT whose hold expired -> 409 ORDER_EXPIRED_REQUIRES_LATE_REFUND (0 vouchers!)
    mode = 'EXPIRED_HOLD_RESTORE';
    const expiredRes = createCaptureRes();
    await ctrl.executeCompensation(
      'sess-comp-dup',
      {
        actionType: ChatCompensationActionType.RESTORE_ORDER_AND_VOUCHER,
        orderCode: 'ORD-8821',
        voucherAmountVnd: 50_000,
      },
      createMockReq({ 'idempotency-key': 'comp-expired-restore' }) as unknown as Request,
      expiredRes.res,
      orderStaff,
    );
    expect(expiredRes.getStatus()).toBe(HttpStatus.CONFLICT);
    expect((expiredRes.getBody() as Record<string, unknown>).code).toBe(
      'ORDER_EXPIRED_REQUIRES_LATE_REFUND',
    );

    // 3c. RESTORE_ORDER_AND_VOUCHER on PACKING order -> 409 ORDER_ALREADY_FULFILLING_USE_VOUCHER_ONLY
    mode = 'PACKING_RESTORE';
    const packingRes = createCaptureRes();
    await ctrl.executeCompensation(
      'sess-comp-dup',
      {
        actionType: ChatCompensationActionType.RESTORE_ORDER_AND_VOUCHER,
        orderCode: 'ORD-8821',
        voucherAmountVnd: 50_000,
      },
      createMockReq({ 'idempotency-key': 'comp-packing-restore' }) as unknown as Request,
      packingRes.res,
      orderStaff,
    );
    expect(packingRes.getStatus()).toBe(HttpStatus.CONFLICT);
    expect((packingRes.getBody() as Record<string, unknown>).code).toBe(
      'ORDER_ALREADY_FULFILLING_USE_VOUCHER_ONLY',
    );

    // 3d. Missing order (404) -> 404 NOT_FOUND
    mode = 'NOT_FOUND_ORDER';
    const notFoundRes = createCaptureRes();
    await ctrl.executeCompensation(
      'sess-comp-dup',
      {
        actionType: ChatCompensationActionType.RESTORE_ORDER_AND_VOUCHER,
        orderCode: 'ORD-8821',
        voucherAmountVnd: 50_000,
      },
      createMockReq({ 'idempotency-key': 'comp-notfound-restore' }) as unknown as Request,
      notFoundRes.res,
      orderStaff,
    );
    expect(notFoundRes.getStatus()).toBe(HttpStatus.NOT_FOUND);

    // 3e. REFUND_LATE_PAYMENT_AND_VOUCHER on CONFIRMED order -> 409 ORDER_STATUS_NOT_ELIGIBLE_FOR_LATE_REFUND
    mode = 'CONFIRMED_LATE_REFUND';
    const badRefundRes = createCaptureRes();
    await ctrl.executeCompensation(
      'sess-comp-dup',
      {
        actionType: ChatCompensationActionType.REFUND_LATE_PAYMENT_AND_VOUCHER,
        orderCode: 'ORD-8821',
        voucherAmountVnd: 50_000,
      },
      createMockReq({ 'idempotency-key': 'comp-bad-late-refund' }) as unknown as Request,
      badRefundRes.res,
      orderStaff,
    );
    expect(badRefundRes.getStatus()).toBe(HttpStatus.CONFLICT);
    expect((badRefundRes.getBody() as Record<string, unknown>).code).toBe(
      'ORDER_STATUS_NOT_ELIGIBLE_FOR_LATE_REFUND',
    );

    // ZERO orphan vouchers or PATCH calls across ALL blocked/conflict branches
    expect(calls.some((c) => c.method === 'PATCH' && c.url.includes('/v1/orders/admin/'))).toBe(false);
    expect(calls.some((c) => c.url.includes('/v1/promotions'))).toBe(false);
    expect(calls.some((c) => c.url.includes('/record-compensation'))).toBe(false);
  });

  it('execute-compensation succeeds end-to-end via real order-rma state machine (AWAITING_PAYMENT -> payment-succeeded -> CONFIRMED; CANCELLED -> payment-succeeded -> refund-late-payment; LATE_PAYMENT_NEEDS_REFUND -> refund-late-payment) with CreatePromotionDtoSchema, Audit Log, MCP record & Socket.io broadcast', async () => {
    const config = createMockConfig();
    const { redis } = createStatefulMockRedis();
    const jwtVerifier = {} as unknown as JwtVerifierService;
    const io = createMockIoServer();
    const gw = new RealtimeGateway(config, jwtVerifier, {} as HttpProxyService, redis);
    const rootGw = new RootRealtimeGateway(config, jwtVerifier, {} as HttpProxyService, redis);
    gw.server = io.server;
    rootGw.server = io.server;

    const { proxy, calls } = createStubProxy(async (opts) => {
      if (opts.method === 'GET' && opts.url.includes('/v1/chatbot/sessions/sess-restore-1')) {
        return okJson({
          success: true,
          data: {
            session: {
              id: 'sess-restore-1',
              channel: ChatChannel.STOREFRONT,
              status: ChatSessionStatus.ESCALATED_TO_HUMAN,
              orderTotalVnd: 1_250_000,
              handoverSummary: {
                orderCode: 'ORD-8821',
                orderStatus: 'AWAITING_PAYMENT',
                paymentStatus: 'PAID',
                orderTotalVnd: 1_250_000,
              },
              compensationResult: null,
            },
            messages: [],
          },
        });
      }
      if (opts.method === 'GET' && opts.url.includes('/v1/chatbot/sessions/sess-cancel-refund')) {
        return okJson({
          success: true,
          data: {
            session: {
              id: 'sess-cancel-refund',
              channel: ChatChannel.STOREFRONT,
              status: ChatSessionStatus.ESCALATED_TO_HUMAN,
              orderTotalVnd: 1_500_000,
              handoverSummary: {
                orderCode: 'ORD-CANCEL-77',
                orderStatus: 'CANCELLED',
                paymentStatus: 'PAID',
                orderTotalVnd: 1_500_000,
              },
              compensationResult: null,
            },
            messages: [],
          },
        });
      }
      if (opts.method === 'GET' && opts.url.includes('/v1/chatbot/sessions/sess-refund-2')) {
        return okJson({
          success: true,
          data: {
            session: {
              id: 'sess-refund-2',
              channel: ChatChannel.STOREFRONT,
              status: ChatSessionStatus.AGENT_HANDLING,
              orderTotalVnd: 2_800_000,
              handoverSummary: {
                orderCode: 'ORD-LATE-99',
                orderStatus: 'LATE_PAYMENT_NEEDS_REFUND',
                paymentStatus: 'LATE_SUCCEEDED',
                orderTotalVnd: 2_800_000,
              },
              compensationResult: null,
            },
            messages: [],
          },
        });
      }
      if (opts.method === 'GET' && opts.url.includes('/v1/orders/ORD-8821')) {
        return okJson({
          success: true,
          data: {
            orderCode: 'ORD-8821',
            status: 'AWAITING_PAYMENT',
            paymentMethod: 'VIETQR',
            grandTotalVnd: 1_250_000,
            latePaymentRefunded: false,
          },
        });
      }
      if (opts.method === 'GET' && opts.url.includes('/v1/orders/ORD-CANCEL-77')) {
        return okJson({
          success: true,
          data: {
            orderCode: 'ORD-CANCEL-77',
            status: 'CANCELLED',
            paymentMethod: 'VIETQR',
            grandTotalVnd: 1_500_000,
            latePaymentRefunded: false,
          },
        });
      }
      if (opts.method === 'GET' && opts.url.includes('/v1/orders/ORD-LATE-99')) {
        return okJson({
          success: true,
          data: {
            orderCode: 'ORD-LATE-99',
            status: 'LATE_PAYMENT_NEEDS_REFUND',
            paymentMethod: 'VIETQR',
            grandTotalVnd: 2_800_000,
            latePaymentRefunded: false,
          },
        });
      }
      if (opts.method === 'POST' && opts.url.includes('/internal/events/payment-succeeded')) {
        const body = opts.body as Record<string, unknown>;
        if (body.orderCode === 'ORD-8821') {
          return okJson({
            success: true,
            data: { processed: true, orderCode: 'ORD-8821', status: 'CONFIRMED' },
          });
        }
        return okJson({
          success: true,
          data: {
            processed: true,
            latePayment: true,
            orderCode: body.orderCode,
            status: 'LATE_PAYMENT_NEEDS_REFUND',
          },
        });
      }
      if (
        opts.method === 'POST' &&
        (opts.url.includes('/v1/admin/orders/ORD-CANCEL-77/refund-late-payment') ||
          opts.url.includes('/v1/admin/orders/ORD-LATE-99/refund-late-payment'))
      ) {
        return okJson({
          success: true,
          data: { status: 'CANCELLED', refund: { refundId: 'ref-1' } },
        });
      }
      if (opts.method === 'POST' && opts.url.includes('/v1/promotions')) {
        const promoBody = opts.body as Record<string, unknown>;
        return okJson(
          {
            success: true,
            data: {
              id: 'promo-cskh-1',
              code: promoBody.code,
              status: 'ACTIVE',
              endsAt: promoBody.endsAt,
            },
          },
          201,
        );
      }
      if (opts.method === 'POST' && opts.url.includes('/record-compensation')) {
        const reqBody = opts.body as { compensationResult: Record<string, unknown> };
        const sid = opts.url.includes('sess-restore-1')
          ? 'sess-restore-1'
          : opts.url.includes('sess-cancel-refund')
            ? 'sess-cancel-refund'
            : 'sess-refund-2';
        return okJson({
          success: true,
          data: {
            session: {
              id: sid,
              channel: ChatChannel.STOREFRONT,
              status: ChatSessionStatus.RESOLVED,
              compensationResult: reqBody.compensationResult,
              costPriceVnd: 400_000, // Should be stripped by Layer 5 redaction for ORDER_STAFF
            },
            systemMessage: {
              id: 'msg-sys-comp-1',
              senderType: 'SYSTEM',
              contentRedacted: `✓ ĐÃ GIẢI QUYẾT — Mã voucher ${String(reqBody.compensationResult.voucherCode)}`,
            },
            realtimeBroadcasted: false,
          },
        });
      }
      return okJson({ success: false }, 404);
    });

    const auditRecord = vi.fn(async () => 'audit-comp-ok-1');
    const audit = { record: auditRecord } as unknown as AuditLoggerService;
    const ctrl = new AdminStage9aChatbotController(config, proxy, redis, audit, gw, rootGw);

    const orderStaff = makeUser(Role.ORDER_STAFF, { mfaVerified: true });
    const superAdmin = makeUser(Role.SUPER_ADMIN, { mfaVerified: true });

    // Case A: RESTORE_ORDER_AND_VOUCHER on AWAITING_PAYMENT by ORDER_STAFF (50k voucher, 1.25M order)
    const restoreRes = createCaptureRes();
    await ctrl.executeCompensation(
      'sess-restore-1',
      {
        actionType: ChatCompensationActionType.RESTORE_ORDER_AND_VOUCHER,
        voucherAmountVnd: 50_000,
        minOrderVnd: 300_000,
        note: 'Xác nhận đơn sang CONFIRMED sau đối soát SePay',
      },
      createMockReq({
        'idempotency-key': 'comp-restore-8821',
        authorization: 'Bearer staff-jwt',
      }) as unknown as Request,
      restoreRes.res,
      orderStaff,
    );
    expect(restoreRes.getStatus()).toBe(HttpStatus.OK);

    // Must use POST /internal/events/payment-succeeded (NEVER PATCH /v1/orders/admin/)
    expect(calls.some((c) => c.method === 'PATCH' && c.url.includes('/v1/orders/admin/'))).toBe(false);
    const restorePayCall = calls.find(
      (c) =>
        c.method === 'POST' &&
        c.url.includes('/internal/events/payment-succeeded') &&
        (c.body as Record<string, unknown>).orderCode === 'ORD-8821',
    );
    expect(restorePayCall).toBeDefined();
    expect(restorePayCall?.body).toMatchObject({
      orderCode: 'ORD-8821',
      eventId: 'cskh-restore:comp-restore-8821',
      provider: 'VIETQR',
      amountVnd: 1_250_000,
    });
    expect(restorePayCall?.extraHeaders?.['x-internal-secret']).toBe(config.internalServiceSecret);

    const promoCallA = calls.find(
      (c) => c.method === 'POST' && c.url.includes('/v1/promotions'),
    );
    expect(promoCallA).toBeDefined();
    const promoParsedA = CreatePromotionDtoSchema.safeParse(promoCallA?.body);
    expect(promoParsedA.success).toBe(true);
    expect(promoCallA?.body).toMatchObject({
      type: 'FIXED',
      discountAmountVnd: 50_000,
      minOrderVnd: 300_000,
      usageLimit: 1,
      perUserLimit: 1,
      isPrivate: true,
      status: 'ACTIVE',
    });
    expect(String((promoCallA?.body as Record<string, unknown>).code)).toMatch(
      /^CSKH50K[A-Z0-9]{4}$/,
    );

    expect(auditRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'CHATBOT_COMPENSATION_EXECUTED',
        resourceType: 'chat_session',
        resourceId: 'sess-restore-1',
        actorId: orderStaff.sub,
      }),
    );

    expect(
      calls.some((c) => c.url.includes('/v1/chatbot/sessions/sess-restore-1/record-compensation')),
    ).toBe(true);

    // Verify Socket.io broadcast emitted BOTH chat:message and chat:session:closed to chat:<id> + admin:chat-queue
    expect(
      io.emitted.some(
        (e) =>
          e.event === CHAT_SOCKET_EVENTS.MESSAGE &&
          e.rooms.includes('chat:sess-restore-1') &&
          e.rooms.includes(CHAT_ADMIN_QUEUE_ROOM),
      ),
    ).toBe(true);
    expect(
      io.emitted.some(
        (e) =>
          e.event === CHAT_SOCKET_EVENTS.SESSION_CLOSED &&
          e.rooms.includes('chat:sess-restore-1') &&
          e.rooms.includes(CHAT_ADMIN_QUEUE_ROOM),
      ),
    ).toBe(true);

    // Layer 5 cost field stripped for ORDER_STAFF
    const restoreBody = restoreRes.getBody() as {
      data: { session: Record<string, unknown>; compensationResult: Record<string, unknown> };
    };
    expect(restoreBody.data.session.costPriceVnd).toBeUndefined();
    expect(restoreBody.data.compensationResult.orderCode).toBe('ORD-8821');

    // Case B: REFUND_LATE_PAYMENT_AND_VOUCHER on CANCELLED order (1.5M <= 2M, ORDER_STAFF allowed)
    // Must execute 2-step state machine: POST /internal/events/payment-succeeded -> POST /v1/admin/orders/:code/refund-late-payment -> POST /v1/promotions
    const cancelRefundRes = createCaptureRes();
    await ctrl.executeCompensation(
      'sess-cancel-refund',
      {
        actionType: ChatCompensationActionType.REFUND_LATE_PAYMENT_AND_VOUCHER,
        orderCode: 'ORD-CANCEL-77',
        voucherAmountVnd: 50_000,
        minOrderVnd: 300_000,
      },
      createMockReq({ 'idempotency-key': 'comp-cancel-77-refund' }) as unknown as Request,
      cancelRefundRes.res,
      orderStaff,
    );
    expect(cancelRefundRes.getStatus()).toBe(HttpStatus.OK);
    const lateStep1Idx = calls.findIndex(
      (c) =>
        c.method === 'POST' &&
        c.url.includes('/internal/events/payment-succeeded') &&
        (c.body as Record<string, unknown>).orderCode === 'ORD-CANCEL-77',
    );
    const lateStep2Idx = calls.findIndex(
      (c) =>
        c.method === 'POST' &&
        c.url.includes('/v1/admin/orders/ORD-CANCEL-77/refund-late-payment'),
    );
    expect(lateStep1Idx).toBeGreaterThan(-1);
    expect(lateStep2Idx).toBeGreaterThan(lateStep1Idx);
    expect(calls[lateStep1Idx]?.body).toMatchObject({
      orderCode: 'ORD-CANCEL-77',
      eventId: 'cskh-late-pay:comp-cancel-77-refund',
      amountVnd: 1_500_000,
    });

    // Case C: REFUND_LATE_PAYMENT_AND_VOUCHER on 2.8M LATE_PAYMENT_NEEDS_REFUND order + 150k voucher by SUPER_ADMIN + 2FA
    const refundRes = createCaptureRes();
    await ctrl.executeCompensation(
      'sess-refund-2',
      {
        actionType: ChatCompensationActionType.REFUND_LATE_PAYMENT_AND_VOUCHER,
        orderCode: 'ORD-LATE-99',
        voucherAmountVnd: 150_000,
        minOrderVnd: 500_000,
        note: 'Hoàn tiền thanh toán trễ VIP + voucher 150k',
      },
      createMockReq({ 'idempotency-key': 'comp-refund-late-99' }) as unknown as Request,
      refundRes.res,
      superAdmin,
    );
    expect(refundRes.getStatus()).toBe(HttpStatus.OK);
    expect(
      calls.some(
        (c) =>
          c.method === 'POST' &&
          c.url.includes('/v1/admin/orders/ORD-LATE-99/refund-late-payment'),
      ),
    ).toBe(true);
    const promoCalls = calls.filter(
      (c) => c.method === 'POST' && c.url.includes('/v1/promotions'),
    );
    expect(promoCalls).toHaveLength(3);
    expect(String((promoCalls[2]?.body as Record<string, unknown>).code)).toMatch(
      /^CSKH150K[A-Z0-9]{4}$/,
    );
    expect(
      calls.some((c) => c.url.includes('/v1/chatbot/sessions/sess-refund-2/record-compensation')),
    ).toBe(true);
  });

  it('GET /api/v1/admin/chatbot/sessions forwards priority/SLA/risk/unassigned/sortBy queue filters cleanly', async () => {
    const config = createMockConfig();
    const { redis } = createStatefulMockRedis();
    const jwtVerifier = {} as unknown as JwtVerifierService;
    const { proxy, calls } = createStubProxy(async () =>
      okJson({ success: true, data: { sessions: [], items: [], total: 0 } }),
    );
    const audit = { record: vi.fn(async () => null) } as unknown as AuditLoggerService;
    const ctrl = new AdminStage9aChatbotController(
      config,
      proxy,
      redis,
      audit,
      new RealtimeGateway(config, jwtVerifier, proxy, redis),
      new RootRealtimeGateway(config, jwtVerifier, proxy, redis),
    );

    const res = createCaptureRes();
    await ctrl.listChatbotSessions(
      {
        riskLevel: ChatRiskLevel.HIGH,
        priorityTier: ChatPriorityTier.URGENT,
        issueCategory: ChatComplaintCategory.PAID_BUT_CANCELLED,
        slaBreached: 'true',
        unassignedOnly: 'true',
        sortBy: 'priority_sla_fifo',
      },
      createMockReq() as unknown as Request,
      res.res,
      makeUser(Role.ORDER_STAFF),
    );
    expect(res.getStatus()).toBe(HttpStatus.OK);
    const url = new URL(calls[0]!.url);
    expect(url.searchParams.get('riskLevel')).toBe('HIGH');
    expect(url.searchParams.get('priorityTier')).toBe('URGENT');
    expect(url.searchParams.get('issueCategory')).toBe('PAID_BUT_CANCELLED');
    expect(url.searchParams.get('slaBreached')).toBe('true');
    expect(url.searchParams.get('unassignedOnly')).toBe('true');
    expect(url.searchParams.get('sortBy')).toBe('priority_sla_fifo');
    expect(url.searchParams.get('channel')).toBe(ChatChannel.STOREFRONT);
  });

  // ==========================================================================
  // 2. Storefront Split Rate Limits, Session Reuse & Max 6 Attachments Guard
  // ==========================================================================

  it('enforces split storefront rate limits (POST /sessions 5/5m + orderCode reuse, POST /attachments 5/60s + max 6/session, POST /handover 60s cooldown)', async () => {
    const config = createMockConfig();
    const { redis } = createStatefulMockRedis();
    const tokenSvc = new GuestOrderTokenService(config);
    const jwtVerifier = {
      verifyRequestOptional: vi.fn(async () => null),
    } as unknown as JwtVerifierService;

    let accessAttachmentCount = 0;
    const { proxy, calls } = createStubProxy(async (opts) => {
      if (opts.method === 'GET' && opts.url.includes('/internal/chatbot/storefront/sessions')) {
        return okJson({
          success: true,
          data: {
            sessions: [
              {
                id: 'sess-reused-8821',
                status: ChatSessionStatus.WAITING_EVIDENCE,
                attributedOrderCode: 'ORD-8821',
              },
            ],
          },
        });
      }
      if (opts.method === 'POST' && opts.url.includes('/internal/chatbot/storefront/sessions')) {
        if (opts.url.endsWith('/handover')) {
          return okJson({
            success: true,
            data: {
              session: { id: 'sess-ho', status: ChatSessionStatus.ESCALATED_TO_HUMAN, aiMuted: true },
              realtimeBroadcasted: true,
            },
          });
        }
        return okJson({ success: true, data: { session: { id: 'sess-new' }, id: 'sess-new' } }, 201);
      }
      if (opts.url.includes('/access-check')) {
        return okJson({
          success: true,
          data: {
            exists: true,
            authorized: true,
            allowed: true,
            channel: ChatChannel.STOREFRONT,
            attachmentCount: accessAttachmentCount,
          },
        });
      }
      if (opts.url.includes('/internal/forensics/receipt')) {
        const body = opts.body as Record<string, unknown>;
        return okJson({
          success: true,
          data: {
            minioBucket: 'atelier-private-tryon',
            minioObjectKey: body.storeObjectKey,
            mimeType: 'image/png',
            byteSize: VALID_PNG_BYTES.length,
            phashHex: 'a1b2c3d4e5f60718',
            exifSuspicious: false,
            exifFlags: [],
            qualityIssue: null,
            qualityScore: 88.5,
            forensicsVerdict: ReceiptForensicsVerdict.CLEAN,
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
        });
      }
      if (opts.method === 'POST' && opts.url.includes('/attachments')) {
        return okJson(
          {
            success: true,
            data: {
              attachment: { id: 'att-ok', imageUrl: 'raw' },
              realtimeBroadcasted: true,
            },
          },
          201,
        );
      }
      return okJson({ success: true, data: {} });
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

    // 2a. POST /sessions with matching orderCode reuses open WAITING_EVIDENCE session!
    const reuseRes = createCaptureRes();
    await ctrl.createSession(
      { attributedOrderCode: 'ORD-8821' },
      createMockReq({ 'x-guest-session-id': 'guest-reuse-1' }),
      reuseRes.res,
    );
    expect(reuseRes.getStatus()).toBe(HttpStatus.OK);
    expect((reuseRes.getBody() as { data: { id: string; reused: boolean } }).data).toMatchObject({
      id: 'sess-reused-8821',
      reused: true,
    });
    expect(
      calls.some(
        (c) => c.method === 'POST' && c.url.endsWith('/internal/chatbot/storefront/sessions'),
      ),
    ).toBe(false);

    // 2b. POST /sessions rate limit: 5 req / 5 min (6th -> 429)
    const signedCreateRlGuest = signGuestSessionId('guest-create-rl', config.guestOrderTokenSecret!);
    for (let i = 1; i <= 5; i += 1) {
      const r = createCaptureRes();
      await ctrl.createSession(
        { title: `Phiên ${i}` },
        createMockReq({ 'x-guest-session-id': signedCreateRlGuest }),
        r.res,
      );
      expect(r.getStatus()).toBe(HttpStatus.CREATED);
    }
    const r6Create = createCaptureRes();
    await ctrl.createSession(
      { title: 'Phiên vượt giới hạn 6' },
      createMockReq({ 'x-guest-session-id': signedCreateRlGuest }),
      r6Create.res,
    );
    expect(r6Create.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);

    // 2c. POST /sessions/:id/attachments max 6 per session BEFORE OCR!
    accessAttachmentCount = 6;
    const beforeOcrCalls = calls.filter((c) => c.url.includes('/internal/forensics/receipt')).length;
    const maxAttRes = createCaptureRes();
    await ctrl.uploadSessionAttachment(
      'sess-full-6',
      createMockReq(
        { 'content-type': 'application/json', 'x-guest-session-id': 'guest-att-cap' },
        { fileBase64: VALID_PNG_BYTES.toString('base64'), attachmentType: 'DAMAGE_PROOF' },
      ),
      maxAttRes.res,
    );
    expect(maxAttRes.getStatus()).toBe(HttpStatus.BAD_REQUEST);
    expect((maxAttRes.getBody() as Record<string, unknown>).code).toBe(
      'MAX_SESSION_ATTACHMENTS_EXCEEDED',
    );
    expect(calls.filter((c) => c.url.includes('/internal/forensics/receipt')).length).toBe(
      beforeOcrCalls,
    );

    // 2d. POST /sessions/:id/attachments rate limit: 5 req / 60s (6th -> 429)
    accessAttachmentCount = 1;
    const signedAttRlGuest = signGuestSessionId('guest-att-rl', config.guestOrderTokenSecret!);
    for (let i = 1; i <= 5; i += 1) {
      const r = createCaptureRes();
      await ctrl.uploadSessionAttachment(
        'sess-att-rl',
        createMockReq(
          { 'content-type': 'application/json', 'x-guest-session-id': signedAttRlGuest },
          { fileBase64: VALID_PNG_BYTES.toString('base64'), attachmentType: 'DAMAGE_PROOF' },
        ),
        r.res,
      );
      expect(r.getStatus()).toBe(HttpStatus.CREATED);
    }
    const r6Att = createCaptureRes();
    await ctrl.uploadSessionAttachment(
      'sess-att-rl',
      createMockReq(
        { 'content-type': 'application/json', 'x-guest-session-id': signedAttRlGuest },
        { fileBase64: VALID_PNG_BYTES.toString('base64'), attachmentType: 'DAMAGE_PROOF' },
      ),
      r6Att.res,
    );
    expect(r6Att.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);

    // 2e. POST /sessions/:id/handover 60s cooldown per (actor, sessionId)
    const signedHoSpamGuest = signGuestSessionId('guest-ho-spam', config.guestOrderTokenSecret!);
    const ho1 = createCaptureRes();
    await ctrl.requestHandover(
      'sess-ho-1',
      { reason: 'Cần nhân viên hỗ trợ' },
      createMockReq({ 'x-guest-session-id': signedHoSpamGuest }),
      ho1.res,
    );
    expect(ho1.getStatus()).toBe(HttpStatus.OK);

    const ho2 = createCaptureRes();
    await ctrl.requestHandover(
      'sess-ho-1',
      { reason: 'Spam bấm nút lần 2' },
      createMockReq({ 'x-guest-session-id': signedHoSpamGuest }),
      ho2.res,
    );
    expect(ho2.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect(ho2.getHeaders()['retry-after']).toBe('60');

    // Different sessionId for same actor is NOT blocked by sess-ho-1 cooldown
    const hoOtherSession = createCaptureRes();
    await ctrl.requestHandover(
      'sess-ho-2',
      { reason: 'Phiên khác hợp lệ' },
      createMockReq({ 'x-guest-session-id': signedHoSpamGuest }),
      hoOtherSession.res,
    );
    expect(hoOtherSession.getStatus()).toBe(HttpStatus.OK);
  });

  // ==========================================================================
  // 3. Silent ERP PAID_BUT_CANCELLED Enrichment, Guest IDOR Lock, Quality Gate & Confirm-Resolved
  // ==========================================================================

  it('performs Silent ERP PAID_BUT_CANCELLED cross-check for owner JWT & OTP guest, blocks unverified guest IDOR, suppresses escalation on IMAGE_QUALITY_POOR, and proxies confirm-resolved', async () => {
    const config = createMockConfig();
    const { redis } = createStatefulMockRedis();
    const tokenSvc = new GuestOrderTokenService(config);
    const customerUser = makeUser(Role.CUSTOMER, { sub: 'cust-linh', email: 'linh@tryvibe.vn' });

    let activeUser: JwtAccessPayload | null = customerUser;
    const jwtVerifier = {
      verifyRequestOptional: vi.fn(async () => activeUser),
    } as unknown as JwtVerifierService;

    const io = createMockIoServer();
    const { proxy, calls } = createStubProxy(async (opts) => {
      if (opts.url.includes('/v1/orders/ORD-8821') || opts.url.includes('/einvoice-payload')) {
        return okJson({
          success: true,
          data: {
            orderCode: 'ORD-8821',
            status: 'CANCELLED',
            paymentMethod: 'VIETQR',
            grandTotalVnd: 1_550_000,
          },
        });
      }
      if (opts.url.includes('/v1/payments/sepay/status/ORD-8821')) {
        return okJson({
          success: true,
          data: {
            orderCode: 'ORD-8821',
            paid: true,
            status: 'PAID',
            amountVnd: 1_550_000,
            provider: 'VIETQR',
            sepaySyncedNow: true,
          },
        });
      }
      if (opts.url.includes('/v1/payments/transactions/ORD-8821')) {
        return okJson({
          success: true,
          data: [{ txType: 'CHARGE', status: 'SUCCEEDED', amountVnd: 1_550_000 }],
        });
      }
      if (opts.url.includes('/access-check')) {
        return okJson({
          success: true,
          data: {
            exists: true,
            authorized: true,
            allowed: true,
            channel: ChatChannel.STOREFRONT,
            attachmentCount: 0,
          },
        });
      }
      if (opts.url.includes('/internal/forensics/receipt')) {
        const body = opts.body as Record<string, unknown>;
        return okJson({
          success: true,
          data: {
            minioBucket: 'atelier-private-tryon',
            minioObjectKey: body.storeObjectKey,
            mimeType: 'image/png',
            byteSize: VALID_PNG_BYTES.length,
            phashHex: 'a1b2c3d4e5f60718',
            exifSuspicious: false,
            exifFlags: ['QUALITY_BLURRY: Ảnh bị mờ/nhòe'],
            qualityIssue: 'BLURRY',
            qualityScore: 8.2,
            forensicsVerdict: ReceiptForensicsVerdict.IMAGE_QUALITY_POOR,
            ocrMode: 'FALLBACK_OFFLINE',
            ocrExtracted: {
              detectedAmountVnd: null,
              detectedOrderCode: null,
              detectedBankName: null,
              detectedTxRef: null,
              maskedAccountHints: [],
            },
            redactedBoxCount: 0,
          },
        });
      }
      if (opts.method === 'POST' && opts.url.includes('/attachments')) {
        return okJson(
          {
            success: true,
            data: {
              attachment: {
                id: 'att-blur-1',
                imageUrl: 'raw',
                forensicsVerdict: ReceiptForensicsVerdict.IMAGE_QUALITY_POOR,
                qualityIssue: 'BLURRY',
                qualityScore: 8.2,
              },
              message: {
                id: 'msg-blur-1',
                senderType: 'AI_ASSISTANT',
                contentRedacted: 'Ảnh hơi mờ, vui lòng chụp lại rõ nét giúp em nhé.',
              },
              status: ChatSessionStatus.WAITING_EVIDENCE,
              autoEscalated: false,
              realtimeBroadcasted: false,
            },
          },
          201,
        );
      }
      if (opts.method === 'POST' && opts.url.includes('/v1/chatbot/sessions/sess-erp-1/confirm-resolved')) {
        return okJson({
          success: true,
          data: {
            session: {
              id: 'sess-erp-1',
              channel: ChatChannel.STOREFRONT,
              status: ChatSessionStatus.AUTO_RESOLVED,
            },
            realtimeBroadcasted: false,
          },
        });
      }
      return okJson({
        success: true,
        data: {
          session: { id: 'sess-erp-1', status: ChatSessionStatus.ESCALATED_TO_HUMAN, aiMuted: true },
          realtimeBroadcasted: true,
        },
      });
    });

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

    // 1. Authenticated customer mentions ORD-8821 -> silent ERP PAID_BUT_CANCELLED forwarded to mcp-copilot!
    const msgRes = createCaptureRes();
    await ctrl.sendMessage(
      'sess-erp-1',
      {
        message: 'Tôi đã chuyển khoản đơn ORD-8821 nhưng hệ thống báo hủy!',
        complaintCategory: ChatComplaintCategory.PAID_BUT_CANCELLED,
      },
      createMockReq({ authorization: 'Bearer customer-linh-jwt' }),
      msgRes.res,
    );
    expect(msgRes.getStatus()).toBe(HttpStatus.OK);
    const mcpMsgCall = calls.find(
      (c) => c.method === 'POST' && c.url.includes('/internal/chatbot/storefront/sessions/sess-erp-1/messages'),
    );
    expect(mcpMsgCall?.body).toMatchObject({
      orderCode: 'ORD-8821',
      complaintCategory: ChatComplaintCategory.PAID_BUT_CANCELLED,
      orderStatus: 'CANCELLED',
      paymentStatus: 'PAID',
      orderTotalVnd: 1_550_000,
      erpVerificationStatus: ChatErpVerificationStatus.PAID_BUT_CANCELLED,
      erpContext: expect.objectContaining({
        orderCode: 'ORD-8821',
        orderStatus: 'CANCELLED',
        paymentStatus: 'PAID',
        orderTotalVnd: 1_550_000,
        erpVerificationStatus: ChatErpVerificationStatus.PAID_BUT_CANCELLED,
        verifiedBy: 'AUTHENTICATED_USER',
      }),
    });

    // 2. IMAGE_QUALITY_POOR attachment forwards qualityIssue/qualityScore/erpContext & emits ZERO escalation alerts!
    const blurRes = createCaptureRes();
    await ctrl.uploadSessionAttachment(
      'sess-erp-1',
      createMockReq(
        { 'content-type': 'application/json', authorization: 'Bearer customer-linh-jwt' },
        {
          fileBase64: VALID_PNG_BYTES.toString('base64'),
          attachmentType: 'BANK_RECEIPT',
          orderCode: 'ORD-8821',
        },
      ),
      blurRes.res,
    );
    expect(blurRes.getStatus()).toBe(HttpStatus.CREATED);
    const mcpAttCall = calls.find(
      (c) => c.method === 'POST' && c.url.includes('/internal/chat/sessions/sess-erp-1/attachments'),
    );
    expect(mcpAttCall?.body).toMatchObject({
      qualityIssue: 'BLURRY',
      qualityScore: 8.2,
      forensicsVerdict: ReceiptForensicsVerdict.IMAGE_QUALITY_POOR,
      expectedAmountVnd: 1_550_000,
      erpVerificationStatus: ChatErpVerificationStatus.PAID_BUT_CANCELLED,
    });
    expect(io.emitted.some((e) => e.event === CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED)).toBe(false);
    const blurMsgEmit = io.emitted.find((e) => e.event === CHAT_SOCKET_EVENTS.MESSAGE);
    expect(blurMsgEmit?.rooms).not.toContain(CHAT_ADMIN_QUEUE_ROOM);
    expect((blurMsgEmit?.data as Record<string, unknown>)?.status).toBe(
      ChatSessionStatus.WAITING_EVIDENCE,
    );

    // 3. Unverified Guest mentioning ORD-8821 AND attempting to forge erpContext -> ZERO ERP calls & forged fields stripped!
    activeUser = null;
    const prevOrderCalls = calls.filter(
      (c) => c.url.includes('/v1/orders/') || c.url.includes('/einvoice-payload'),
    ).length;
    const guestSpoofRes = createCaptureRes();
    await ctrl.sendMessage(
      'sess-guest-idor',
      {
        message: 'Đơn ORD-8821 bị hủy',
        orderCode: 'ORD-8821',
        orderStatus: 'CANCELLED',
        paymentStatus: 'PAID',
        orderTotalVnd: 99_000_000,
        erpVerificationStatus: ChatErpVerificationStatus.PAID_BUT_CANCELLED,
        erpContext: {
          orderCode: 'ORD-8821',
          erpVerificationStatus: ChatErpVerificationStatus.PAID_BUT_CANCELLED,
        },
      },
      createMockReq({ 'x-guest-session-id': 'guest-idor-attacker' }),
      guestSpoofRes.res,
    );
    expect(guestSpoofRes.getStatus()).toBe(HttpStatus.OK);
    const afterOrderCalls = calls.filter(
      (c) => c.url.includes('/v1/orders/') || c.url.includes('/einvoice-payload'),
    ).length;
    expect(afterOrderCalls).toBe(prevOrderCalls);
    const guestMcpCall = calls.find((c) =>
      c.url.includes('/internal/chatbot/storefront/sessions/sess-guest-idor/messages'),
    );
    expect((guestMcpCall?.body as Record<string, unknown>).erpContext).toBeUndefined();
    expect((guestMcpCall?.body as Record<string, unknown>).erpVerificationStatus).toBeUndefined();
    expect((guestMcpCall?.body as Record<string, unknown>).orderTotalVnd).toBeUndefined();

    // 4. OTP-Verified Guest with matching x-guest-order-token gets silent ERP PAID_BUT_CANCELLED enrichment on handover!
    const { token: guestToken } = tokenSvc.issue({
      guestSessionId: 'guest-otp-ok',
      sessionId: 'sess-guest-ok',
      orderCode: 'ORD-8821',
      maskedEmail: 'l***@tryvibe.vn',
    });
    const guestHandoverRes = createCaptureRes();
    await ctrl.requestHandover(
      'sess-guest-ok',
      {
        reason: 'Đã trừ tiền đơn ORD-8821 nhưng bị hủy',
        complaintCategory: ChatComplaintCategory.PAID_BUT_CANCELLED,
        orderCode: 'ORD-8821',
      },
      createMockReq({
        'x-guest-session-id': signGuestSessionId('guest-otp-ok', config.guestOrderTokenSecret!),
        [HTTP_HEADERS.GUEST_ORDER_TOKEN]: guestToken,
      }),
      guestHandoverRes.res,
    );
    expect(guestHandoverRes.getStatus()).toBe(HttpStatus.OK);
    const guestHoCall = calls.find((c) =>
      c.url.includes('/internal/chatbot/storefront/sessions/sess-guest-ok/handover'),
    );
    expect(guestHoCall?.body).toMatchObject({
      orderCode: 'ORD-8821',
      complaintCategory: ChatComplaintCategory.PAID_BUT_CANCELLED,
      erpVerificationStatus: ChatErpVerificationStatus.PAID_BUT_CANCELLED,
      orderTotalVnd: 1_550_000,
    });

    // 5. Customer confirm-resolved proxies to mcp-copilot and emits CHAT_SOCKET_EVENTS.SESSION_CLOSED
    activeUser = customerUser;
    const confirmRes = createCaptureRes();
    await ctrl.confirmSessionResolved(
      'sess-erp-1',
      { satisfied: true, note: 'Cảm ơn AI đã hỗ trợ rất rõ ràng!' },
      createMockReq({ authorization: 'Bearer customer-linh-jwt' }),
      confirmRes.res,
    );
    expect(confirmRes.getStatus()).toBe(HttpStatus.OK);
    expect(
      calls.some(
        (c) =>
          c.method === 'POST' &&
          c.url.includes('/v1/chatbot/sessions/sess-erp-1/confirm-resolved'),
      ),
    ).toBe(true);
    expect(
      io.emitted.some(
        (e) =>
          e.event === CHAT_SOCKET_EVENTS.SESSION_CLOSED &&
          e.rooms.includes('chat:sess-erp-1') &&
          e.rooms.includes(CHAT_ADMIN_QUEUE_ROOM) &&
          (e.data as Record<string, unknown>)?.status === ChatSessionStatus.AUTO_RESOLVED,
      ),
    ).toBe(true);
  });

  // ==========================================================================
  // 4. Giai đoạn 1: Receipt Semantic Passthrough & Anti-Escalation Guard
  //    (NON_RECEIPT_IMAGE / AMBIGUOUS_RECEIPT -> WAITING_EVIDENCE, ZERO Handover)
  // ==========================================================================

  it('passes validated receiptExtraction through, syncs missing legacy OCR fields, blocks full-STK leakage, and suppresses escalation for NON_RECEIPT_IMAGE & AMBIGUOUS_RECEIPT', async () => {
    const config = createMockConfig();
    const { redis } = createStatefulMockRedis();
    const tokenSvc = new GuestOrderTokenService(config);
    const customerUser = makeUser(Role.CUSTOMER, { sub: 'cust-g1', email: 'g1@tryvibe.vn' });
    const jwtVerifier = {
      verifyRequestOptional: vi.fn(async () => customerUser),
    } as unknown as JwtVerifierService;

    const nonReceiptExtraction: ReceiptSemanticExtraction = {
      isFinancialReceipt: false,
      documentClass: ReceiptDocumentClass.NON_RECEIPT_IMAGE,
      receiptConfidence: 0.08,
      semanticSignals: ['NON_FINANCIAL_SCREENSHOT'],
      extractedAmountVnd: null,
      amountRawText: null,
      currency: 'UNKNOWN',
      extractedOrderCode: null,
      transactionRef: null,
      bankOrWalletName: null,
      receiverNameHint: null,
      receiverAccountLast4: null,
      transactionTimestampText: null,
      missingRequiredFields: [
        ReceiptMissingRequiredField.FINANCIAL_LAYOUT,
        ReceiptMissingRequiredField.AMOUNT,
        ReceiptMissingRequiredField.TRANSACTION_STATUS,
      ],
    };

    const ambiguousExtraction: ReceiptSemanticExtraction = {
      isFinancialReceipt: false,
      documentClass: ReceiptDocumentClass.AMBIGUOUS_DOCUMENT,
      receiptConfidence: 0.38,
      semanticSignals: ['VN_BANK_BRAND', 'TX_SUCCESS_PHRASE'],
      extractedAmountVnd: null,
      amountRawText: null,
      currency: 'UNKNOWN',
      extractedOrderCode: 'ORD-G1-AMB',
      transactionRef: 'FT26352991822',
      bankOrWalletName: 'VietinBank iPay',
      receiverNameHint: 'CONG TY TRYVIBE',
      receiverAccountLast4: '9999',
      transactionTimestampText: '18/12/2026 14:35',
      missingRequiredFields: [ReceiptMissingRequiredField.AMOUNT],
    };

    const cleanExtraction: ReceiptSemanticExtraction = {
      isFinancialReceipt: true,
      documentClass: ReceiptDocumentClass.BANK_TRANSFER_RECEIPT,
      receiptConfidence: 0.94,
      semanticSignals: ['VN_BANK_BRAND', 'TX_SUCCESS_PHRASE', 'VND_AMOUNT', 'ORDER_CODE'],
      extractedAmountVnd: 1_450_000,
      amountRawText: '1.450.000 VND',
      currency: 'VND',
      extractedOrderCode: 'ORD-2026-8821',
      transactionRef: 'FT26352110022',
      bankOrWalletName: 'Vietcombank',
      receiverNameHint: 'TRYVIBE ATELIER',
      receiverAccountLast4: '8821',
      transactionTimestampText: '18/12/2026 15:10',
      missingRequiredFields: [],
    };

    let scenario: 'NON_RECEIPT' | 'AMBIGUOUS' | 'CLEAN_SYNC' | 'INVALID_FULL_STK' = 'NON_RECEIPT';
    const io = createMockIoServer();

    const { proxy, calls } = createStubProxy(async (opts) => {
      if (opts.url.includes('/access-check')) {
        return okJson({
          success: true,
          data: {
            exists: true,
            authorized: true,
            allowed: true,
            channel: ChatChannel.STOREFRONT,
            attachmentCount: 0,
          },
        });
      }
      if (opts.url.includes('/v1/orders/')) {
        return okJson({
          success: true,
          data: {
            orderCode: 'ORD-2026-8821',
            status: 'AWAITING_PAYMENT',
            paymentMethod: 'VIETQR',
            grandTotalVnd: 1_450_000,
          },
        });
      }
      if (opts.url.includes('/v1/payments/')) {
        return okJson({ success: true, data: {} });
      }
      if (opts.url.includes('/internal/forensics/receipt')) {
        const body = opts.body as Record<string, unknown>;
        if (scenario === 'NON_RECEIPT') {
          return okJson({
            success: true,
            data: {
              minioBucket: 'atelier-private-tryon',
              minioObjectKey: body.storeObjectKey,
              mimeType: 'image/png',
              byteSize: VALID_PNG_BYTES.length,
              phashHex: '1122334455667788',
              exifSuspicious: false,
              exifFlags: [],
              qualityIssue: null,
              qualityScore: 91.2,
              forensicsVerdict: ReceiptForensicsVerdict.NON_RECEIPT_IMAGE,
              ocrMode: 'RAPIDOCR_ONNX_CPU',
              ocrExtracted: {
                detectedAmountVnd: null,
                detectedOrderCode: null,
                detectedBankName: null,
                detectedTxRef: null,
                maskedAccountHints: [],
              },
              receiptExtraction: nonReceiptExtraction,
              redactedBoxCount: 0,
            },
          });
        }
        if (scenario === 'AMBIGUOUS') {
          return okJson({
            success: true,
            data: {
              minioBucket: 'atelier-private-tryon',
              minioObjectKey: body.storeObjectKey,
              mimeType: 'image/png',
              byteSize: VALID_PNG_BYTES.length,
              phashHex: '2233445566778899',
              exifSuspicious: false,
              exifFlags: [],
              qualityIssue: null,
              qualityScore: 86.4,
              forensicsVerdict: ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT,
              ocrMode: 'RAPIDOCR_ONNX_CPU',
              ocrExtracted: {
                detectedAmountVnd: null,
                detectedOrderCode: null,
                detectedBankName: null,
                detectedTxRef: null,
                maskedAccountHints: [],
              },
              receiptExtraction: ambiguousExtraction,
              redactedBoxCount: 1,
            },
          });
        }
        if (scenario === 'CLEAN_SYNC') {
          return okJson({
            success: true,
            data: {
              minioBucket: 'atelier-private-tryon',
              minioObjectKey: body.storeObjectKey,
              mimeType: 'image/png',
              byteSize: VALID_PNG_BYTES.length,
              phashHex: '33445566778899aa',
              exifSuspicious: false,
              exifFlags: [],
              qualityIssue: null,
              qualityScore: 95.0,
              forensicsVerdict: ReceiptForensicsVerdict.CLEAN,
              ocrMode: 'RAPIDOCR_ONNX_CPU',
              // Legacy ocrExtracted intentionally missing fields to prove sync from receiptExtraction!
              ocrExtracted: {
                detectedAmountVnd: null,
                detectedOrderCode: null,
                detectedBankName: null,
                detectedTxRef: null,
                maskedAccountHints: [],
              },
              receiptExtraction: cleanExtraction,
              redactedBoxCount: 2,
            },
          });
        }
        // INVALID_FULL_STK: malicious/buggy upstream puts full 12-digit STK into receiverAccountLast4
        return okJson({
          success: true,
          data: {
            minioBucket: 'atelier-private-tryon',
            minioObjectKey: body.storeObjectKey,
            mimeType: 'image/png',
            byteSize: VALID_PNG_BYTES.length,
            phashHex: '445566778899aabb',
            exifSuspicious: false,
            exifFlags: [],
            qualityIssue: null,
            qualityScore: 92.0,
            forensicsVerdict: ReceiptForensicsVerdict.NON_RECEIPT_IMAGE,
            ocrMode: 'RAPIDOCR_ONNX_CPU',
            ocrExtracted: {
              detectedAmountVnd: null,
              detectedOrderCode: null,
              detectedBankName: null,
              detectedTxRef: null,
              maskedAccountHints: [],
            },
            receiptExtraction: {
              ...cleanExtraction,
              receiverAccountLast4: '190388889999', // MUST fail Zod safeParse!
            },
            redactedBoxCount: 1,
          },
        });
      }
      if (opts.method === 'POST' && opts.url.includes('/attachments')) {
        const reqBody = opts.body as Record<string, unknown>;
        const verdict = String(reqBody.forensicsVerdict ?? ReceiptForensicsVerdict.CLEAN);
        const isNonEsc =
          verdict === ReceiptForensicsVerdict.NON_RECEIPT_IMAGE ||
          verdict === ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT;
        return okJson(
          {
            success: true,
            data: {
              attachment: {
                id: `att-${scenario.toLowerCase()}`,
                imageUrl: 'raw',
                forensicsVerdict: verdict,
                // Omit receiptExtraction on NON_RECEIPT stub to prove BFF preserves it on response!
                ...(scenario === 'NON_RECEIPT' ? {} : { receiptExtraction: reqBody.receiptExtraction ?? null }),
              },
              message: {
                id: `msg-${scenario.toLowerCase()}`,
                senderType: 'USER',
                contentRedacted: 'Ảnh đính kèm của khách hàng',
                attachments: [{ id: `att-${scenario.toLowerCase()}`, imageUrl: 'raw' }],
              },
              status: isNonEsc
                ? ChatSessionStatus.WAITING_EVIDENCE
                : ChatSessionStatus.ESCALATED_TO_HUMAN,
              // Even if upstream mistakenly flagged autoEscalated: true on NON_RECEIPT/AMBIGUOUS,
              // BFF MUST enforce shouldEscalateToAgents = false!
              autoEscalated: scenario === 'AMBIGUOUS' ? true : !isNonEsc,
              realtimeBroadcasted: false,
            },
          },
          201,
        );
      }
      return okJson({ success: true, data: {} });
    });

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

    // 4A. NON_RECEIPT_IMAGE: forwards receiptExtraction, preserves on response, WAITING_EVIDENCE, aiMuted: false, notifyAdminQueue: false, ZERO handover!
    scenario = 'NON_RECEIPT';
    const nonReceiptRes = createCaptureRes();
    await ctrl.uploadSessionAttachment(
      'sess-g1-non-receipt',
      createMockReq(
        { 'content-type': 'application/json', authorization: 'Bearer customer-g1-jwt' },
        {
          fileBase64: VALID_PNG_BYTES.toString('base64'),
          attachmentType: 'BANK_RECEIPT',
          orderCode: 'ORD-2026-8821',
        },
      ),
      nonReceiptRes.res,
    );
    expect(nonReceiptRes.getStatus()).toBe(HttpStatus.CREATED);
    const mcpNonReceiptCall = calls.find(
      (c) =>
        c.method === 'POST' &&
        c.url.includes('/internal/chat/sessions/sess-g1-non-receipt/attachments'),
    );
    expect(mcpNonReceiptCall?.body).toMatchObject({
      forensicsVerdict: ReceiptForensicsVerdict.NON_RECEIPT_IMAGE,
      receiptExtraction: nonReceiptExtraction,
    });
    const nonReceiptRespData = (nonReceiptRes.getBody() as { data: Record<string, unknown> }).data;
    expect(
      (nonReceiptRespData.attachment as Record<string, unknown>).receiptExtraction,
    ).toEqual(nonReceiptExtraction);
    expect(io.emitted.some((e) => e.event === CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED)).toBe(false);
    const nonReceiptMsgEmits = io.emitted.filter(
      (e) => e.event === CHAT_SOCKET_EVENTS.MESSAGE && e.rooms.includes('chat:sess-g1-non-receipt'),
    );
    expect(nonReceiptMsgEmits.length).toBeGreaterThan(0);
    for (const emit of nonReceiptMsgEmits) {
      expect(emit.rooms).not.toContain(CHAT_ADMIN_QUEUE_ROOM);
      expect((emit.data as Record<string, unknown>).status).toBe(
        ChatSessionStatus.WAITING_EVIDENCE,
      );
      expect((emit.data as Record<string, unknown>).aiMuted).toBe(false);
    }

    // 4B. AMBIGUOUS_RECEIPT: even when upstream stub flags autoEscalated=true, BFF enforces WAITING_EVIDENCE, aiMuted=false, ZERO handover, and syncs extractedOrderCode/extractedTxRef!
    io.emitted.length = 0;
    scenario = 'AMBIGUOUS';
    const ambiguousRes = createCaptureRes();
    await ctrl.uploadSessionAttachment(
      'sess-g1-ambiguous',
      createMockReq(
        { 'content-type': 'application/json', authorization: 'Bearer customer-g1-jwt' },
        {
          fileBase64: VALID_PNG_BYTES.toString('base64'),
          attachmentType: 'BANK_RECEIPT',
        },
      ),
      ambiguousRes.res,
    );
    expect(ambiguousRes.getStatus()).toBe(HttpStatus.CREATED);
    const mcpAmbCall = calls.find(
      (c) =>
        c.method === 'POST' &&
        c.url.includes('/internal/chat/sessions/sess-g1-ambiguous/attachments'),
    );
    expect(mcpAmbCall?.body).toMatchObject({
      forensicsVerdict: ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT,
      receiptExtraction: ambiguousExtraction,
      extractedOrderCode: 'ORD-G1-AMB',
      extractedTxRef: 'FT26352991822',
      ocrExtracted: expect.objectContaining({
        detectedOrderCode: 'ORD-G1-AMB',
        detectedTxRef: 'FT26352991822',
        detectedBankName: 'VietinBank iPay',
      }),
    });
    const ambRespData = (ambiguousRes.getBody() as { data: Record<string, unknown> }).data;
    expect((ambRespData.attachment as Record<string, unknown>).receiptExtraction).toEqual(
      ambiguousExtraction,
    );
    expect(ambRespData.extractedOrderCode).toBe('ORD-G1-AMB');
    expect(ambRespData.extractedTxRef).toBe('FT26352991822');
    expect(io.emitted.some((e) => e.event === CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED)).toBe(false);
    const ambMsgEmits = io.emitted.filter(
      (e) => e.event === CHAT_SOCKET_EVENTS.MESSAGE && e.rooms.includes('chat:sess-g1-ambiguous'),
    );
    expect(ambMsgEmits.length).toBeGreaterThan(0);
    for (const emit of ambMsgEmits) {
      expect(emit.rooms).not.toContain(CHAT_ADMIN_QUEUE_ROOM);
      expect((emit.data as Record<string, unknown>).status).toBe(
        ChatSessionStatus.WAITING_EVIDENCE,
      );
      expect((emit.data as Record<string, unknown>).aiMuted).toBe(false);
    }

    // 4C. CLEAN receipt with missing legacy OCR fields syncs extractedAmountVnd / extractedOrderCode / extractedTxRef from receiptExtraction!
    io.emitted.length = 0;
    scenario = 'CLEAN_SYNC';
    const cleanRes = createCaptureRes();
    await ctrl.uploadSessionAttachment(
      'sess-g1-clean-sync',
      createMockReq(
        { 'content-type': 'application/json', authorization: 'Bearer customer-g1-jwt' },
        {
          fileBase64: VALID_PNG_BYTES.toString('base64'),
          attachmentType: 'BANK_RECEIPT',
          orderCode: 'ORD-2026-8821',
        },
      ),
      cleanRes.res,
    );
    expect(cleanRes.getStatus()).toBe(HttpStatus.CREATED);
    const mcpCleanCall = calls.find(
      (c) =>
        c.method === 'POST' &&
        c.url.includes('/internal/chat/sessions/sess-g1-clean-sync/attachments'),
    );
    expect(mcpCleanCall?.body).toMatchObject({
      forensicsVerdict: ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH,
      receiptExtraction: cleanExtraction,
      extractedAmountVnd: 1_450_000,
      extractedOrderCode: 'ORD-2026-8821',
      extractedTxRef: 'FT26352110022',
      ocrExtracted: expect.objectContaining({
        detectedAmountVnd: 1_450_000,
        detectedOrderCode: 'ORD-2026-8821',
        detectedTxRef: 'FT26352110022',
        detectedBankName: 'Vietcombank',
      }),
    });
    const cleanRespData = (cleanRes.getBody() as { data: Record<string, unknown> }).data;
    expect(cleanRespData.extractedAmountVnd).toBe(1_450_000);
    expect(cleanRespData.extractedOrderCode).toBe('ORD-2026-8821');
    expect(cleanRespData.extractedTxRef).toBe('FT26352110022');
    expect((cleanRespData.attachment as Record<string, unknown>).receiptExtraction).toEqual(
      cleanExtraction,
    );

    // 4D. Invalid receiptExtraction containing a full bank account number is rejected by safeParse & NEVER forwarded/leaked!
    io.emitted.length = 0;
    scenario = 'INVALID_FULL_STK';
    const invalidStkRes = createCaptureRes();
    await ctrl.uploadSessionAttachment(
      'sess-g1-invalid-stk',
      createMockReq(
        { 'content-type': 'application/json', authorization: 'Bearer customer-g1-jwt' },
        {
          fileBase64: VALID_PNG_BYTES.toString('base64'),
          attachmentType: 'BANK_RECEIPT',
        },
      ),
      invalidStkRes.res,
    );
    expect(invalidStkRes.getStatus()).toBe(HttpStatus.CREATED);
    const mcpInvalidCall = calls.find(
      (c) =>
        c.method === 'POST' &&
        c.url.includes('/internal/chat/sessions/sess-g1-invalid-stk/attachments'),
    );
    expect(JSON.stringify(mcpInvalidCall?.body ?? {})).not.toContain('190388889999');
    expect(JSON.stringify(invalidStkRes.getBody() ?? {})).not.toContain('190388889999');
    expect((mcpInvalidCall?.body as Record<string, unknown>).receiptExtraction).toBeUndefined();
  });
});
