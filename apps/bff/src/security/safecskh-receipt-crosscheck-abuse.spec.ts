import 'reflect-metadata';
import { HttpException, HttpStatus } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AbuseRestrictionLevel,
  CHAT_ADMIN_QUEUE_ROOM,
  CHAT_SOCKET_EVENTS,
  ChatChannel,
  ChatSessionStatus,
  ErpReceiptCrossCheckMatchStatus,
  FollowUpReceiptReconciliationSchema,
  HTTP_HEADERS,
  ReceiptDocumentClass,
  ReceiptForensicsVerdict,
  ReceiptMissingRequiredField,
  ReceiptVerificationOutcome,
  Role,
  type AbuseStrikeSnapshot,
  type ErpReceiptCrossCheck,
  type FollowUpReceiptReconciliation,
  type JwtAccessPayload,
  type ReceiptSemanticExtraction,
} from '@atelier/contracts';
import type { Response } from 'express';
import type { Server } from 'socket.io';
import type {
  HttpProxyService,
  ProxyRequestOptions,
  ProxyResponseResult,
} from '../common/http-proxy.service';
import type { BffRedisService } from '../common/redis.service';
import {
  DEFAULT_CHAT_ABUSE_COOLDOWN_SEC,
  DEFAULT_CHAT_ABUSE_FRAUD_LOCK_SEC,
  DEFAULT_CHAT_ABUSE_LOCK_SEC,
  DEFAULT_CHAT_ABUSE_STRIKE_WINDOW_SEC,
  DEFAULT_CSRF_ORIGINS,
  DEFAULT_MERCHANT_RECEIVER_NAME_KEYWORDS,
  DEFAULT_RECEIPT_AMOUNT_TOLERANCE_VND,
  type BffConfig,
} from '../config/env';
import {
  clearChatReplayMemoryForTests,
  RealtimeGateway,
  RootRealtimeGateway,
} from '../realtime/realtime.gateway';
import { ReceiptErpCrossCheckService } from '../storefront/receipt-erp-crosscheck.service';
import {
  signGuestSessionId,
  StorefrontStage9aChatController,
} from '../storefront/storefront-stage9a-chat.controller';
import type { AuditLoggerService } from './audit-logger.service';
import type { AuthenticatedRequest } from './auth-types';
import { GuestOrderTokenService } from './guest-order-token.service';
import type { JwtVerifierService } from './jwt-verifier.service';
import { ProgressiveAbuseGuardService } from './progressive-abuse-guard.service';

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
    merchantReceiverAccountLast4Allowlist: [],
    merchantReceiverNameKeywords: [...DEFAULT_MERCHANT_RECEIVER_NAME_KEYWORDS],
    merchantReceiverNameStrictCheck: false,
    receiptAmountToleranceVnd: DEFAULT_RECEIPT_AMOUNT_TOLERANCE_VND,
    chatAbuseStrikeWindowSec: DEFAULT_CHAT_ABUSE_STRIKE_WINDOW_SEC,
    chatAbuseCooldownSec: DEFAULT_CHAT_ABUSE_COOLDOWN_SEC,
    chatAbuseLockSec: DEFAULT_CHAT_ABUSE_LOCK_SEC,
    chatAbuseFraudLockSec: DEFAULT_CHAT_ABUSE_FRAUD_LOCK_SEC,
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

function makeCustomer(sub: string, email = `${sub}@tryvibe.vn`): JwtAccessPayload {
  const now = Math.floor(Date.now() / 1000);
  return {
    sub,
    email,
    roles: [Role.CUSTOMER],
    permissions: [],
    supplierId: null,
    loyaltyTier: 'GOLD',
    mfaVerified: false,
    permissionVersion: 1,
    jti: `jti-${sub}`,
    iat: now - 10,
    exp: now + 900,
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
  ip = '127.0.0.1',
): AuthenticatedRequest {
  return {
    headers: { 'user-agent': 'TryVibe-Test-Agent/2.0', ...headers },
    body,
    ip,
    socket: { remoteAddress: ip },
  } as unknown as AuthenticatedRequest;
}

/**
 * TTL-aware in-memory Redis mock supporting all atomic Stage-2 methods
 * (`incrByWithTtlSafe`, `setNxWithTtlSafe`, `getTtlSecondsSafe`) AND `vi.useFakeTimers()`.
 */
function createTtlStatefulMockRedis() {
  const entries = new Map<string, { value: string; expiresAtMs: number | null }>();

  const readLive = (key: string): { value: string; expiresAtMs: number | null } | null => {
    const item = entries.get(key);
    if (!item) return null;
    if (item.expiresAtMs !== null && item.expiresAtMs <= Date.now()) {
      entries.delete(key);
      return null;
    }
    return item;
  };

  const redis = {
    getSafe: vi.fn(async (key: string) => readLive(key)?.value ?? null),
    setSafe: vi.fn(async (key: string, value: string, ttlSeconds?: number) => {
      entries.set(key, {
        value,
        expiresAtMs:
          typeof ttlSeconds === 'number' && ttlSeconds > 0 ? Date.now() + ttlSeconds * 1000 : null,
      });
      return true;
    }),
    delSafe: vi.fn(async (...keys: string[]) => {
      let deleted = 0;
      for (const k of keys) {
        if (entries.delete(k)) deleted += 1;
      }
      return deleted;
    }),
    incrWithTtlSafe: vi.fn(async (key: string, ttlSeconds: number) => {
      const live = readLive(key);
      const current = live ? Number.parseInt(live.value, 10) || 0 : 0;
      const next = current + 1;
      const expiresAtMs = live?.expiresAtMs ?? Date.now() + ttlSeconds * 1000;
      entries.set(key, { value: String(next), expiresAtMs });
      return {
        count: next,
        ttlSeconds: Math.max(1, Math.ceil((expiresAtMs - Date.now()) / 1000)),
      };
    }),
    incrByWithTtlSafe: vi.fn(async (key: string, delta: number, ttlSeconds: number) => {
      const live = readLive(key);
      const current = live ? Number.parseInt(live.value, 10) || 0 : 0;
      const next = current + Math.trunc(delta);
      const expiresAtMs = live?.expiresAtMs ?? Date.now() + ttlSeconds * 1000;
      entries.set(key, { value: String(next), expiresAtMs });
      return next;
    }),
    setNxWithTtlSafe: vi.fn(async (key: string, value: string, ttlSeconds: number) => {
      if (readLive(key) !== null) {
        return false;
      }
      entries.set(key, {
        value,
        expiresAtMs: Date.now() + ttlSeconds * 1000,
      });
      return true;
    }),
    getTtlSecondsSafe: vi.fn(async (key: string) => {
      const live = readLive(key);
      if (!live) return -2;
      if (live.expiresAtMs === null) return -1;
      return Math.max(0, Math.ceil((live.expiresAtMs - Date.now()) / 1000));
    }),
    pushReplayEventSafe: vi.fn(async () => true),
    getReplayEventsSafe: vi.fn(async () => []),
    delByPatternSafe: vi.fn(async () => 0),
    ping: vi.fn(async () => true),
    isConnected: vi.fn(() => true),
  } as unknown as BffRedisService;

  return { redis, entries };
}

function createStubProxy(
  handler: (opts: ProxyRequestOptions) => Promise<ProxyResponseResult> | ProxyResponseResult,
  clientIp = '127.0.0.1',
) {
  const calls: ProxyRequestOptions[] = [];
  const proxy = {
    extractClientIp: vi.fn(() => clientIp),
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

function makeReceiptExtraction(
  overrides: Partial<ReceiptSemanticExtraction> = {},
): ReceiptSemanticExtraction {
  return {
    isFinancialReceipt: true,
    documentClass: ReceiptDocumentClass.BANK_TRANSFER_RECEIPT,
    receiptConfidence: 0.96,
    semanticSignals: ['VN_BANK_BRAND', 'TX_SUCCESS_PHRASE', 'VND_AMOUNT', 'ORDER_CODE'],
    extractedAmountVnd: 1_450_000,
    amountRawText: '1.450.000 VND',
    currency: 'VND',
    extractedOrderCode: 'ORD-2026-8821',
    transactionRef: 'FT26350998877',
    bankOrWalletName: 'Vietcombank',
    receiverNameHint: 'CONG TY TRYVIBE ATELIER',
    receiverAccountLast4: '8899',
    transactionTimestampText: '18/12/2026 16:30',
    missingRequiredFields: [],
    ...overrides,
  };
}

function buildTestHarness(options: {
  configOverrides?: Partial<BffConfig>;
  user: JwtAccessPayload | null;
  clientIp?: string;
  proxyHandler: (opts: ProxyRequestOptions) => Promise<ProxyResponseResult> | ProxyResponseResult;
}) {
  const config = createMockConfig(options.configOverrides);
  const { redis, entries } = createTtlStatefulMockRedis();
  const tokenSvc = new GuestOrderTokenService(config);
  const jwtVerifier = {
    verifyRequestOptional: vi.fn(async () => options.user),
  } as unknown as JwtVerifierService;
  const { proxy, calls } = createStubProxy(options.proxyHandler, options.clientIp ?? '127.0.0.1');
  const auditRecord = vi.fn(async () => 'audit-stage2-001');
  const auditLogger = { record: auditRecord } as unknown as AuditLoggerService;

  const crossCheck = new ReceiptErpCrossCheckService(config, proxy, redis, tokenSvc);
  const abuseGuard = new ProgressiveAbuseGuardService(config, redis, auditLogger);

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
    crossCheck,
    abuseGuard,
  );

  return {
    config,
    redis,
    entries,
    tokenSvc,
    proxy,
    calls,
    auditRecord,
    crossCheck,
    abuseGuard,
    io,
    ctrl,
  };
}

function defaultAccessCheckResponse(ownerUserId: string | null) {
  return okJson({
    success: true,
    data: {
      exists: true,
      authorized: true,
      allowed: true,
      channel: ChatChannel.STOREFRONT,
      ownerUserId,
      attachmentCount: 0,
    },
  });
}

function defaultMcpAttachEcho(
  reqBody: Record<string, unknown>,
  overrides: {
    attachmentId?: string;
    persistedVerdict?: ReceiptForensicsVerdict;
    autoEscalated?: boolean;
  } = {},
) {
  const verdict =
    overrides.persistedVerdict ??
    (typeof reqBody.forensicsVerdict === 'string'
      ? (reqBody.forensicsVerdict as ReceiptForensicsVerdict)
      : ReceiptForensicsVerdict.CLEAN);
  const suppress = reqBody.suppressAdminEscalation === true;
  const autoEscalated = overrides.autoEscalated ?? !suppress;
  return okJson(
    {
      success: true,
      data: {
        attachment: {
          id: overrides.attachmentId ?? 'att-stage2-1',
          imageUrl: 'raw',
          forensicsVerdict: verdict,
          receiptExtraction: reqBody.receiptExtraction ?? null,
          erpReceiptCrossCheck: reqBody.erpReceiptCrossCheck ?? null,
        },
        message: {
          id: 'msg-stage2-1',
          senderType: 'USER',
          contentRedacted: 'Biên lai khách hàng tải lên',
          attachments: [{ id: overrides.attachmentId ?? 'att-stage2-1', imageUrl: 'raw' }],
        },
        session: {
          id: 'sess-stage2',
          status: suppress ? ChatSessionStatus.WAITING_EVIDENCE : ChatSessionStatus.ESCALATED_TO_HUMAN,
          aiMuted: !suppress,
        },
        status: suppress ? ChatSessionStatus.WAITING_EVIDENCE : ChatSessionStatus.ESCALATED_TO_HUMAN,
        autoEscalated,
        realtimeBroadcasted: false,
      },
    },
    201,
  );
}

describe('SafeCSKH Stage-2 — Zero-Trust ERP Receipt Cross-Check & Progressive Abuse Guard', () => {
  afterEach(() => {
    clearChatReplayMemoryForTests();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // ==========================================================================
  // Scenario 1: VERIFIED_RECEIPT_MATCH (EXACT_MATCH on cancelled/awaiting order)
  // ==========================================================================
  it('1. VERIFIED_RECEIPT_MATCH: exact 1.450.000₫ match on cancelled/awaiting order escalates with strikeCount=0 and notifyAdminQueue=true', async () => {
    const customer = makeCustomer('cust-match-01');
    const extraction = makeReceiptExtraction({
      extractedAmountVnd: 1_450_000,
      extractedOrderCode: 'ORD-2026-8821',
      transactionRef: 'FT26350100001',
      receiverAccountLast4: '8899',
    });

    const { ctrl, calls, io } = buildTestHarness({
      configOverrides: { merchantReceiverAccountLast4Allowlist: ['8899'] },
      user: customer,
      proxyHandler: async (opts) => {
        if (opts.url.includes('/access-check')) return defaultAccessCheckResponse(customer.sub);
        if (opts.url.includes('/internal/forensics/receipt')) {
          return okJson({
            success: true,
            data: {
              minioObjectKey: (opts.body as Record<string, unknown>).storeObjectKey,
              forensicsVerdict: ReceiptForensicsVerdict.CLEAN,
              ocrMode: 'RAPIDOCR_ONNX_CPU',
              ocrExtracted: {
                detectedAmountVnd: 1_450_000,
                detectedOrderCode: 'ORD-2026-8821',
                detectedBankName: 'Vietcombank',
                detectedTxRef: 'FT26350100001',
                maskedAccountHints: ['****8899'],
              },
              receiptExtraction: extraction,
            },
          });
        }
        if (opts.url.includes('/v1/orders/ORD-2026-8821')) {
          return okJson({
            success: true,
            data: {
              orderCode: 'ORD-2026-8821',
              userId: customer.sub,
              status: 'CANCELLED',
              grandTotalVnd: 1_450_000,
              createdAt: '2026-12-18T08:00:00.000Z',
            },
          });
        }
        if (opts.url.includes('/v1/payments/sepay/status/ORD-2026-8821')) {
          return okJson({ success: true, data: { paid: false, status: 'UNPAID' } });
        }
        if (opts.url.includes('/v1/payments/transactions/ORD-2026-8821')) {
          return okJson({ success: true, data: [] });
        }
        if (opts.method === 'POST' && opts.url.includes('/attachments')) {
          return defaultMcpAttachEcho(opts.body as Record<string, unknown>);
        }
        return okJson({ success: true, data: {} });
      },
    });

    const cap = createCaptureRes();
    await ctrl.uploadSessionAttachment(
      'sess-match-1',
      createMockReq(
        { 'content-type': 'application/json', authorization: 'Bearer jwt-cust-match-01' },
        {
          fileBase64: VALID_PNG_BYTES.toString('base64'),
          attachmentType: 'BANK_RECEIPT',
          orderCode: 'ORD-2026-8821',
        },
      ),
      cap.res,
    );

    expect(cap.getStatus()).toBe(HttpStatus.CREATED);
    const mcpCall = calls.find((c) => c.method === 'POST' && c.url.includes('/attachments'));
    expect(mcpCall?.body).toMatchObject({
      forensicsVerdict: ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH,
      suppressAdminEscalation: false,
      closeSessionAsAbuse: false,
      stage2AbuseProtection: true,
      erpReceiptCrossCheck: expect.objectContaining({
        matchedOrderCode: 'ORD-2026-8821',
        expectedOrderTotalVnd: 1_450_000,
        extractedAmountVnd: 1_450_000,
        amountDeltaVnd: 0,
        orderStatus: 'CANCELLED',
        receiverVerified: true,
        matchStatus: ErpReceiptCrossCheckMatchStatus.EXACT_MATCH,
        reasonCode: 'VERIFIED_EXACT_MATCH',
      }),
      abuseStrikeSnapshot: expect.objectContaining({
        strikeCount: 0,
        restrictionLevel: AbuseRestrictionLevel.NONE,
      }),
    });

    const respData = (cap.getBody() as { data: Record<string, unknown> }).data;
    expect((respData.erpReceiptCrossCheck as ErpReceiptCrossCheck).matchStatus).toBe(
      ErpReceiptCrossCheckMatchStatus.EXACT_MATCH,
    );
    expect((respData.abuseStrikeSnapshot as AbuseStrikeSnapshot).strikeCount).toBe(0);

    // Admin queue notified via BOTH MESSAGE and HANDOVER_REQUESTED
    const handoverEmit = io.emitted.find((e) => e.event === CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED);
    expect(handoverEmit).toBeDefined();
    expect(handoverEmit?.rooms).toContain(CHAT_ADMIN_QUEUE_ROOM);
    const msgEmit = io.emitted.find((e) => e.event === CHAT_SOCKET_EVENTS.MESSAGE);
    expect(msgEmit?.rooms).toContain(CHAT_ADMIN_QUEUE_ROOM);
  });

  // ==========================================================================
  // Scenario 2: AMOUNT_MISMATCH (1.400.000₫ vs 1.450.000₫)
  // ==========================================================================
  it('2. AMOUNT_MISMATCH: 1.400.000₫ vs 1.450.000₫ sets amountDeltaVnd=-50000, strikeCount=0, notifyAdminQueue=false, WAITING_EVIDENCE', async () => {
    const customer = makeCustomer('cust-mismatch-02');
    const extraction = makeReceiptExtraction({
      extractedAmountVnd: 1_400_000,
      extractedOrderCode: 'ORD-2026-8822',
      transactionRef: 'FT26350200002',
    });

    const { ctrl, calls, io } = buildTestHarness({
      user: customer,
      proxyHandler: async (opts) => {
        if (opts.url.includes('/access-check')) return defaultAccessCheckResponse(customer.sub);
        if (opts.url.includes('/internal/forensics/receipt')) {
          return okJson({
            success: true,
            data: {
              minioObjectKey: (opts.body as Record<string, unknown>).storeObjectKey,
              forensicsVerdict: ReceiptForensicsVerdict.CLEAN,
              ocrMode: 'RAPIDOCR_ONNX_CPU',
              ocrExtracted: {
                detectedAmountVnd: 1_400_000,
                detectedOrderCode: 'ORD-2026-8822',
                detectedBankName: 'Vietcombank',
                detectedTxRef: 'FT26350200002',
                maskedAccountHints: [],
              },
              receiptExtraction: extraction,
            },
          });
        }
        if (opts.url.includes('/v1/orders/ORD-2026-8822')) {
          return okJson({
            success: true,
            data: {
              orderCode: 'ORD-2026-8822',
              userId: customer.sub,
              status: 'AWAITING_PAYMENT',
              grandTotalVnd: 1_450_000,
              createdAt: '2026-12-18T08:00:00.000Z',
            },
          });
        }
        if (opts.url.includes('/v1/payments/')) return okJson({ success: true, data: {} });
        if (opts.method === 'POST' && opts.url.includes('/attachments')) {
          return defaultMcpAttachEcho(opts.body as Record<string, unknown>, {
            // Even if MCP stub tries autoEscalated: true, BFF MUST suppress!
            autoEscalated: true,
          });
        }
        return okJson({ success: true, data: {} });
      },
    });

    const cap = createCaptureRes();
    await ctrl.uploadSessionAttachment(
      'sess-mismatch-2',
      createMockReq(
        { 'content-type': 'application/json', authorization: 'Bearer jwt-cust-mismatch-02' },
        {
          fileBase64: VALID_PNG_BYTES.toString('base64'),
          attachmentType: 'BANK_RECEIPT',
          orderCode: 'ORD-2026-8822',
        },
      ),
      cap.res,
    );

    expect(cap.getStatus()).toBe(HttpStatus.CREATED);
    const mcpCall = calls.find((c) => c.method === 'POST' && c.url.includes('/attachments'));
    expect(mcpCall?.body).toMatchObject({
      forensicsVerdict: ReceiptForensicsVerdict.AMOUNT_MISMATCH,
      suppressAdminEscalation: true,
      erpReceiptCrossCheck: expect.objectContaining({
        matchedOrderCode: 'ORD-2026-8822',
        expectedOrderTotalVnd: 1_450_000,
        extractedAmountVnd: 1_400_000,
        amountDeltaVnd: -50_000,
        matchStatus: ErpReceiptCrossCheckMatchStatus.AMOUNT_DISCREPANCY,
        reasonCode: 'RECEIPT_AMOUNT_MISMATCH',
      }),
      abuseStrikeSnapshot: expect.objectContaining({
        strikeCount: 0,
        restrictionLevel: AbuseRestrictionLevel.NONE,
      }),
    });

    expect(io.emitted.some((e) => e.event === CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED)).toBe(false);
    const msgEmit = io.emitted.find((e) => e.event === CHAT_SOCKET_EVENTS.MESSAGE);
    expect(msgEmit?.rooms).not.toContain(CHAT_ADMIN_QUEUE_ROOM);
    expect((msgEmit?.data as Record<string, unknown>).status).toBe(
      ChatSessionStatus.WAITING_EVIDENCE,
    );
    expect((msgEmit?.data as Record<string, unknown>).aiMuted).toBe(false);
  });

  // ==========================================================================
  // Scenario 3: ALREADY_PAID_IN_ERP (PAID + CONFIRMED/SHIPPING -> 0 escalation)
  // ==========================================================================
  it('3. ALREADY_PAID_IN_ERP: PAID + SHIPPING order returns VERIFIED_RECEIPT_MATCH with notifyAdminQueue=false and zero human escalation', async () => {
    const customer = makeCustomer('cust-paid-03');
    const extraction = makeReceiptExtraction({
      extractedAmountVnd: 1_450_000,
      extractedOrderCode: 'ORD-2026-8823',
      transactionRef: 'FT26350300003',
    });

    const { ctrl, calls, io } = buildTestHarness({
      user: customer,
      proxyHandler: async (opts) => {
        if (opts.url.includes('/access-check')) return defaultAccessCheckResponse(customer.sub);
        if (opts.url.includes('/internal/forensics/receipt')) {
          return okJson({
            success: true,
            data: {
              minioObjectKey: (opts.body as Record<string, unknown>).storeObjectKey,
              forensicsVerdict: ReceiptForensicsVerdict.CLEAN,
              ocrMode: 'RAPIDOCR_ONNX_CPU',
              ocrExtracted: {
                detectedAmountVnd: 1_450_000,
                detectedOrderCode: 'ORD-2026-8823',
                detectedBankName: 'Vietcombank',
                detectedTxRef: 'FT26350300003',
                maskedAccountHints: [],
              },
              receiptExtraction: extraction,
            },
          });
        }
        if (opts.url.includes('/v1/orders/ORD-2026-8823')) {
          return okJson({
            success: true,
            data: {
              orderCode: 'ORD-2026-8823',
              userId: customer.sub,
              status: 'SHIPPING',
              grandTotalVnd: 1_450_000,
              createdAt: '2026-12-18T08:00:00.000Z',
            },
          });
        }
        if (opts.url.includes('/v1/payments/sepay/status/ORD-2026-8823')) {
          return okJson({
            success: true,
            data: { paid: true, status: 'PAID', amountVnd: 1_450_000 },
          });
        }
        if (opts.url.includes('/v1/payments/transactions/ORD-2026-8823')) {
          return okJson({
            success: true,
            data: [{ txType: 'CHARGE', status: 'SUCCEEDED', amountVnd: 1_450_000 }],
          });
        }
        if (opts.method === 'POST' && opts.url.includes('/attachments')) {
          return defaultMcpAttachEcho(opts.body as Record<string, unknown>);
        }
        return okJson({ success: true, data: {} });
      },
    });

    const cap = createCaptureRes();
    await ctrl.uploadSessionAttachment(
      'sess-paid-3',
      createMockReq(
        { 'content-type': 'application/json', authorization: 'Bearer jwt-cust-paid-03' },
        {
          fileBase64: VALID_PNG_BYTES.toString('base64'),
          attachmentType: 'BANK_RECEIPT',
          orderCode: 'ORD-2026-8823',
        },
      ),
      cap.res,
    );

    expect(cap.getStatus()).toBe(HttpStatus.CREATED);
    const mcpCall = calls.find((c) => c.method === 'POST' && c.url.includes('/attachments'));
    expect(mcpCall?.body).toMatchObject({
      forensicsVerdict: ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH,
      suppressAdminEscalation: true,
      erpReceiptCrossCheck: expect.objectContaining({
        matchedOrderCode: 'ORD-2026-8823',
        expectedOrderTotalVnd: 1_450_000,
        orderStatus: 'SHIPPING',
        matchStatus: ErpReceiptCrossCheckMatchStatus.ALREADY_PAID_IN_ERP,
        reasonCode: 'ORDER_ALREADY_PAID_NO_ESC_NEEDED',
      }),
      abuseStrikeSnapshot: expect.objectContaining({
        strikeCount: 0,
        restrictionLevel: AbuseRestrictionLevel.NONE,
      }),
    });

    expect(io.emitted.some((e) => e.event === CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED)).toBe(false);
    const msgEmit = io.emitted.find((e) => e.event === CHAT_SOCKET_EVENTS.MESSAGE);
    expect(msgEmit?.rooms).not.toContain(CHAT_ADMIN_QUEUE_ROOM);
    expect((msgEmit?.data as Record<string, unknown>).status).toBe(
      ChatSessionStatus.AUTO_RESOLVED,
    );
  });

  // ==========================================================================
  // Scenario 4: Zero-IDOR Cross-Account (403 AND 200-with-foreign-customerId)
  // ==========================================================================
  it('4. Zero-IDOR Cross-Account: 403 or mismatched ownerId yields CROSS_ACCOUNT_ORDER_CODE -> FORGED_OR_REUSED_RECEIPT with expectedOrderTotalVnd===null and 0 leakage', async () => {
    // 4A. order-rma returns 403 Forbidden
    const attackerA = makeCustomer('cust-idor-a');
    const harnessA = buildTestHarness({
      user: attackerA,
      proxyHandler: async (opts) => {
        if (opts.url.includes('/access-check')) return defaultAccessCheckResponse(attackerA.sub);
        if (opts.url.includes('/internal/forensics/receipt')) {
          return okJson({
            success: true,
            data: {
              minioObjectKey: (opts.body as Record<string, unknown>).storeObjectKey,
              forensicsVerdict: ReceiptForensicsVerdict.CLEAN,
              ocrMode: 'RAPIDOCR_ONNX_CPU',
              ocrExtracted: {
                detectedAmountVnd: 2_500_000,
                detectedOrderCode: 'ORD-VICTIM-403',
                detectedBankName: 'MB Bank',
                detectedTxRef: 'FT26350400001',
                maskedAccountHints: [],
              },
              receiptExtraction: makeReceiptExtraction({
                extractedAmountVnd: 2_500_000,
                extractedOrderCode: 'ORD-VICTIM-403',
                transactionRef: 'FT26350400001',
              }),
            },
          });
        }
        if (opts.url.includes('/v1/orders/ORD-VICTIM-403')) {
          return okJson(
            { success: false, error: { code: 'FORBIDDEN', message: 'Order belongs to another user' } },
            403,
          );
        }
        if (opts.method === 'POST' && opts.url.includes('/attachments')) {
          return defaultMcpAttachEcho(opts.body as Record<string, unknown>);
        }
        return okJson({ success: true, data: {} });
      },
    });

    const capA = createCaptureRes();
    await harnessA.ctrl.uploadSessionAttachment(
      'sess-idor-a',
      createMockReq(
        { 'content-type': 'application/json', authorization: 'Bearer jwt-idor-a' },
        {
          fileBase64: VALID_PNG_BYTES.toString('base64'),
          attachmentType: 'BANK_RECEIPT',
          orderCode: 'ORD-VICTIM-403',
        },
      ),
      capA.res,
    );
    expect(capA.getStatus()).toBe(HttpStatus.CREATED);
    const mcpCallA = harnessA.calls.find(
      (c) => c.method === 'POST' && c.url.includes('/attachments'),
    );
    expect(mcpCallA?.body).toMatchObject({
      forensicsVerdict: ReceiptForensicsVerdict.FORGED_OR_REUSED_RECEIPT,
      suppressAdminEscalation: true,
      expectedAmountVnd: null,
      erpReceiptCrossCheck: expect.objectContaining({
        matchStatus: ErpReceiptCrossCheckMatchStatus.UNVERIFIED_ORDER_OWNERSHIP,
        reasonCode: 'CROSS_ACCOUNT_ORDER_CODE',
        expectedOrderTotalVnd: null,
        orderStatus: null,
        matchedOrderCode: null,
      }),
    });
    // NEVER called payment-promo for unauthorized order!
    expect(harnessA.calls.some((c) => c.url.includes('/v1/payments/'))).toBe(false);

    // 4B. Defense-in-depth: even if order-rma erroneously returns HTTP 200 with a DIFFERENT customerId!
    const attackerB = makeCustomer('cust-idor-b');
    const harnessB = buildTestHarness({
      user: attackerB,
      proxyHandler: async (opts) => {
        if (opts.url.includes('/access-check')) return defaultAccessCheckResponse(attackerB.sub);
        if (opts.url.includes('/internal/forensics/receipt')) {
          return okJson({
            success: true,
            data: {
              minioObjectKey: (opts.body as Record<string, unknown>).storeObjectKey,
              forensicsVerdict: ReceiptForensicsVerdict.CLEAN,
              ocrMode: 'RAPIDOCR_ONNX_CPU',
              ocrExtracted: {
                detectedAmountVnd: 1_234_000,
                detectedOrderCode: 'ORD-VICTIM-200',
                detectedBankName: 'MB Bank',
                detectedTxRef: 'FT26350400002',
                maskedAccountHints: [],
              },
              receiptExtraction: makeReceiptExtraction({
                extractedAmountVnd: 1_234_000,
                extractedOrderCode: 'ORD-VICTIM-200',
                transactionRef: 'FT26350400002',
              }),
            },
          });
        }
        if (opts.url.includes('/v1/orders/ORD-VICTIM-200')) {
          return okJson({
            success: true,
            data: {
              orderCode: 'ORD-VICTIM-200',
              customerId: 'victim-owner-999', // MISMATCHED OWNER!
              status: 'SHIPPING',
              grandTotalVnd: 9_999_000,
            },
          });
        }
        if (opts.method === 'POST' && opts.url.includes('/attachments')) {
          return defaultMcpAttachEcho(opts.body as Record<string, unknown>);
        }
        return okJson({ success: true, data: {} });
      },
    });

    const capB = createCaptureRes();
    await harnessB.ctrl.uploadSessionAttachment(
      'sess-idor-b',
      createMockReq(
        { 'content-type': 'application/json', authorization: 'Bearer jwt-idor-b' },
        {
          fileBase64: VALID_PNG_BYTES.toString('base64'),
          attachmentType: 'BANK_RECEIPT',
          orderCode: 'ORD-VICTIM-200',
        },
      ),
      capB.res,
    );
    expect(capB.getStatus()).toBe(HttpStatus.CREATED);
    const respB = (capB.getBody() as { data: Record<string, unknown> }).data;
    const ccB = respB.erpReceiptCrossCheck as ErpReceiptCrossCheck;
    expect(ccB.matchStatus).toBe(ErpReceiptCrossCheckMatchStatus.UNVERIFIED_ORDER_OWNERSHIP);
    expect(ccB.reasonCode).toBe('CROSS_ACCOUNT_ORDER_CODE');
    expect(ccB.expectedOrderTotalVnd).toBeNull();
    expect(ccB.orderStatus).toBeNull();
    expect(JSON.stringify(respB)).not.toContain('9999000');
    expect(JSON.stringify(respB)).not.toContain('SHIPPING');
    expect(JSON.stringify(respB)).not.toContain('victim-owner-999');
    expect(harnessB.calls.some((c) => c.url.includes('/v1/payments/'))).toBe(false);
  });

  // ==========================================================================
  // Scenario 5: Cross-Order DUPLICATE_TX_REF Replay Guard
  // ==========================================================================
  it('5. Cross-Order DUPLICATE_TX_REF: FT26350111222 claimed on ORD-001 then replayed on ORD-002 -> FORGED_OR_REUSED_RECEIPT, +2 strikes UPLOAD_COOLDOWN, notifyAdminQueue=false', async () => {
    const customer = makeCustomer('cust-replay-05');
    let currentOrderCode = 'ORD-001';

    const { ctrl, calls, io, auditRecord } = buildTestHarness({
      user: customer,
      clientIp: '198.51.100.42',
      proxyHandler: async (opts) => {
        if (opts.url.includes('/access-check')) return defaultAccessCheckResponse(customer.sub);
        if (opts.url.includes('/internal/forensics/receipt')) {
          return okJson({
            success: true,
            data: {
              minioObjectKey: (opts.body as Record<string, unknown>).storeObjectKey,
              forensicsVerdict: ReceiptForensicsVerdict.CLEAN,
              ocrMode: 'RAPIDOCR_ONNX_CPU',
              ocrExtracted: {
                detectedAmountVnd: 1_450_000,
                detectedOrderCode: currentOrderCode,
                detectedBankName: 'Vietcombank',
                detectedTxRef: 'FT26350111222',
                maskedAccountHints: [],
              },
              receiptExtraction: makeReceiptExtraction({
                extractedAmountVnd: 1_450_000,
                extractedOrderCode: currentOrderCode,
                transactionRef: 'FT26350111222',
              }),
            },
          });
        }
        if (opts.url.includes('/v1/orders/ORD-001') || opts.url.includes('/v1/orders/ORD-002')) {
          return okJson({
            success: true,
            data: {
              orderCode: currentOrderCode,
              userId: customer.sub,
              status: 'AWAITING_PAYMENT',
              grandTotalVnd: 1_450_000,
              createdAt: '2026-12-18T08:00:00.000Z',
            },
          });
        }
        if (opts.url.includes('/v1/payments/')) return okJson({ success: true, data: {} });
        if (opts.method === 'POST' && opts.url.includes('/attachments')) {
          return defaultMcpAttachEcho(opts.body as Record<string, unknown>);
        }
        return okJson({ success: true, data: {} });
      },
    });

    // 1st upload on ORD-001 -> legitimately verified & claims FT26350111222!
    const cap1 = createCaptureRes();
    await ctrl.uploadSessionAttachment(
      'sess-replay-1',
      createMockReq(
        { 'content-type': 'application/json', authorization: 'Bearer jwt-replay-05' },
        {
          fileBase64: VALID_PNG_BYTES.toString('base64'),
          attachmentType: 'BANK_RECEIPT',
          orderCode: 'ORD-001',
        },
        '198.51.100.42',
      ),
      cap1.res,
    );
    expect(cap1.getStatus()).toBe(HttpStatus.CREATED);
    const resp1 = (cap1.getBody() as { data: Record<string, unknown> }).data;
    expect((resp1.erpReceiptCrossCheck as ErpReceiptCrossCheck).matchStatus).toBe(
      ErpReceiptCrossCheckMatchStatus.EXACT_MATCH,
    );
    expect((resp1.abuseStrikeSnapshot as AbuseStrikeSnapshot).strikeCount).toBe(0);

    // 2nd upload replaying SAME FT26350111222 on ORD-002 -> DUPLICATE_TX_REF + FORGED_OR_REUSED_RECEIPT + 2 strikes!
    io.emitted.length = 0;
    currentOrderCode = 'ORD-002';
    const cap2 = createCaptureRes();
    await ctrl.uploadSessionAttachment(
      'sess-replay-2',
      createMockReq(
        { 'content-type': 'application/json', authorization: 'Bearer jwt-replay-05' },
        {
          fileBase64: VALID_PNG_BYTES.toString('base64'),
          attachmentType: 'BANK_RECEIPT',
          orderCode: 'ORD-002',
        },
        '198.51.100.42',
      ),
      cap2.res,
    );

    expect(cap2.getStatus()).toBe(HttpStatus.CREATED);
    const mcpCalls = calls.filter((c) => c.method === 'POST' && c.url.includes('/attachments'));
    expect(mcpCalls[1]?.body).toMatchObject({
      forensicsVerdict: ReceiptForensicsVerdict.FORGED_OR_REUSED_RECEIPT,
      suppressAdminEscalation: true,
      erpReceiptCrossCheck: expect.objectContaining({
        matchStatus: ErpReceiptCrossCheckMatchStatus.DUPLICATE_TX_REF,
        reasonCode: 'DUPLICATE_TX_REF_ACROSS_ORDERS',
        expectedOrderTotalVnd: null,
      }),
      abuseStrikeSnapshot: expect.objectContaining({
        strikeCount: 2,
        restrictionLevel: AbuseRestrictionLevel.UPLOAD_COOLDOWN,
        remainingUploadsBeforeCooldown: 0,
      }),
    });

    // Zero admin queue notification
    expect(io.emitted.some((e) => e.event === CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED)).toBe(false);
    expect(io.emitted.every((e) => !e.rooms.includes(CHAT_ADMIN_QUEUE_ROOM))).toBe(true);

    // Audit log recorded on fraud cooldown with ZERO raw IP leakage!
    expect(auditRecord).toHaveBeenCalledTimes(1);
    const serializedAudit = JSON.stringify(auditRecord.mock.calls);
    expect(serializedAudit).not.toContain('198.51.100.42');
    expect(serializedAudit).not.toContain('FT26350111222');
  });

  // ==========================================================================
  // Scenario 6: WRONG_RECEIVER (last4 allowlist & strict receiver name check)
  // ==========================================================================
  it('6. WRONG_RECEIVER: allowlist [8899] rejects last4=1122 (and strict name check rejects unknown receiver) as FORGED_OR_REUSED_RECEIPT with receiverVerified=false', async () => {
    const customer = makeCustomer('cust-wrong-rcv-06');

    const { ctrl, calls } = buildTestHarness({
      configOverrides: { merchantReceiverAccountLast4Allowlist: ['8899'] },
      user: customer,
      proxyHandler: async (opts) => {
        if (opts.url.includes('/access-check')) return defaultAccessCheckResponse(customer.sub);
        if (opts.url.includes('/internal/forensics/receipt')) {
          return okJson({
            success: true,
            data: {
              minioObjectKey: (opts.body as Record<string, unknown>).storeObjectKey,
              forensicsVerdict: ReceiptForensicsVerdict.CLEAN,
              ocrMode: 'RAPIDOCR_ONNX_CPU',
              ocrExtracted: {
                detectedAmountVnd: 1_450_000,
                detectedOrderCode: 'ORD-2026-8821',
                detectedBankName: 'Vietcombank',
                detectedTxRef: 'FT26350600001',
                maskedAccountHints: ['****1122'],
              },
              receiptExtraction: makeReceiptExtraction({
                receiverAccountLast4: '1122',
                transactionRef: 'FT26350600001',
              }),
            },
          });
        }
        if (opts.method === 'POST' && opts.url.includes('/attachments')) {
          return defaultMcpAttachEcho(opts.body as Record<string, unknown>);
        }
        return okJson({ success: true, data: {} });
      },
    });

    const cap = createCaptureRes();
    await ctrl.uploadSessionAttachment(
      'sess-wrong-rcv',
      createMockReq(
        { 'content-type': 'application/json', authorization: 'Bearer jwt-wrong-rcv-06' },
        {
          fileBase64: VALID_PNG_BYTES.toString('base64'),
          attachmentType: 'BANK_RECEIPT',
          orderCode: 'ORD-2026-8821',
        },
      ),
      cap.res,
    );

    expect(cap.getStatus()).toBe(HttpStatus.CREATED);
    // Receipt cross-check short-circuits BEFORE querying individual order detail in order-rma!
    expect(
      calls.some((c) => c.url.includes('/v1/orders/') && !c.url.endsWith('/v1/orders/me')),
    ).toBe(false);
    const mcpCall = calls.find((c) => c.method === 'POST' && c.url.includes('/attachments'));
    expect(mcpCall?.body).toMatchObject({
      forensicsVerdict: ReceiptForensicsVerdict.FORGED_OR_REUSED_RECEIPT,
      suppressAdminEscalation: true,
      erpReceiptCrossCheck: expect.objectContaining({
        matchStatus: ErpReceiptCrossCheckMatchStatus.WRONG_RECEIVER,
        receiverVerified: false,
        reasonCode: 'RECEIPT_WRONG_MERCHANT_ACCOUNT',
        expectedOrderTotalVnd: null,
      }),
      abuseStrikeSnapshot: expect.objectContaining({
        strikeCount: 2,
        restrictionLevel: AbuseRestrictionLevel.UPLOAD_COOLDOWN,
      }),
    });

    // Strict receiver name check when last4 is absent
    const customerNameCheck = makeCustomer('cust-wrong-name-06b');
    const harnessName = buildTestHarness({
      configOverrides: {
        merchantReceiverAccountLast4Allowlist: [],
        merchantReceiverNameStrictCheck: true,
        merchantReceiverNameKeywords: ['TRYVIBE', 'ATELIER'],
      },
      user: customerNameCheck,
      proxyHandler: async (opts) => {
        if (opts.url.includes('/access-check')) {
          return defaultAccessCheckResponse(customerNameCheck.sub);
        }
        if (opts.url.includes('/internal/forensics/receipt')) {
          return okJson({
            success: true,
            data: {
              minioObjectKey: (opts.body as Record<string, unknown>).storeObjectKey,
              forensicsVerdict: ReceiptForensicsVerdict.CLEAN,
              ocrMode: 'RAPIDOCR_ONNX_CPU',
              ocrExtracted: {
                detectedAmountVnd: 1_450_000,
                detectedOrderCode: 'ORD-2026-8821',
                detectedBankName: 'Vietcombank',
                detectedTxRef: 'FT26350600002',
                maskedAccountHints: [],
              },
              receiptExtraction: makeReceiptExtraction({
                receiverAccountLast4: null,
                receiverNameHint: 'NGUYỄN VĂN LỪA ĐẢO',
                transactionRef: 'FT26350600002',
              }),
            },
          });
        }
        if (opts.method === 'POST' && opts.url.includes('/attachments')) {
          return defaultMcpAttachEcho(opts.body as Record<string, unknown>);
        }
        return okJson({ success: true, data: {} });
      },
    });

    const capName = createCaptureRes();
    await harnessName.ctrl.uploadSessionAttachment(
      'sess-wrong-name',
      createMockReq(
        { 'content-type': 'application/json', authorization: 'Bearer jwt-wrong-name' },
        {
          fileBase64: VALID_PNG_BYTES.toString('base64'),
          attachmentType: 'BANK_RECEIPT',
          orderCode: 'ORD-2026-8821',
        },
      ),
      capName.res,
    );
    const respName = (capName.getBody() as { data: Record<string, unknown> }).data;
    expect(respName.erpReceiptCrossCheck).toMatchObject({
      matchStatus: ErpReceiptCrossCheckMatchStatus.WRONG_RECEIVER,
      receiverVerified: false,
      reasonCode: 'RECEIPT_WRONG_MERCHANT_NAME',
      expectedOrderTotalVnd: null,
    });
  });

  // ==========================================================================
  // Scenario 7: 3-tier Escalation for NON_RECEIPT_IMAGE Spam (+ Fake Timers + ZERO-PII)
  // ==========================================================================
  it('7. 3-tier NON_RECEIPT_IMAGE escalation: Strike 1 WARN -> Strike 2 UPLOAD_COOLDOWN -> mid-cooldown 429 (0 forensics calls) -> post-cooldown Strike 3 SESSION_LOCKED -> blocks createSession 429', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-18T10:00:00.000Z'));

    const rawGuestIp = '203.0.113.77';
    const rawGuestUa = 'SpamBot/9.9';
    const forensicsSpy = vi.fn();

    const nonReceiptExtraction = makeReceiptExtraction({
      isFinancialReceipt: false,
      documentClass: ReceiptDocumentClass.NON_RECEIPT_IMAGE,
      receiptConfidence: 0.04,
      extractedAmountVnd: null,
      amountRawText: null,
      currency: 'UNKNOWN',
      extractedOrderCode: null,
      transactionRef: null,
      receiverNameHint: null,
      receiverAccountLast4: null,
      missingRequiredFields: [
        ReceiptMissingRequiredField.FINANCIAL_LAYOUT,
        ReceiptMissingRequiredField.AMOUNT,
      ],
    });

    const { ctrl, tokenSvc, auditRecord, calls } = buildTestHarness({
      user: null,
      clientIp: rawGuestIp,
      proxyHandler: async (opts) => {
        if (opts.url.includes('/access-check')) return defaultAccessCheckResponse(null);
        if (opts.url.includes('/internal/forensics/receipt')) {
          forensicsSpy(opts.body);
          return okJson({
            success: true,
            data: {
              minioObjectKey: (opts.body as Record<string, unknown>).storeObjectKey,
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
            },
          });
        }
        if (opts.method === 'POST' && opts.url.includes('/attachments')) {
          return defaultMcpAttachEcho(opts.body as Record<string, unknown>);
        }
        return okJson({ success: true, data: { session: { id: 'sess-new' } } }, 201);
      },
    });

    const { token } = tokenSvc.issue({
      guestSessionId: 'guest-spam-07',
      sessionId: 'sess-spam-07',
      orderCode: 'ORD-SPAM-07',
      maskedEmail: 's***@tryvibe.vn',
      ttlSeconds: 3600,
    });

    const makeSpamUploadReq = () =>
      createMockReq(
        {
          'content-type': 'application/json',
          'user-agent': rawGuestUa,
          'x-guest-session-id': signGuestSessionId(
            'guest-spam-07',
            'test-guest-order-hmac-secret-2026',
          ),
          'x-guest-order-token': token,
        },
        {
          fileBase64: VALID_PNG_BYTES.toString('base64'),
          attachmentType: 'BANK_RECEIPT',
          orderCode: 'ORD-SPAM-07',
        },
        rawGuestIp,
      );

    // Strike 1 -> WARN (remainingUploadsBeforeCooldown = 1)
    const r1 = createCaptureRes();
    await ctrl.uploadSessionAttachment('sess-spam-07', makeSpamUploadReq(), r1.res);
    expect(r1.getStatus()).toBe(HttpStatus.CREATED);
    const snap1 = (r1.getBody() as { data: { abuseStrikeSnapshot: AbuseStrikeSnapshot } }).data
      .abuseStrikeSnapshot;
    expect(snap1).toMatchObject({
      strikeCount: 1,
      restrictionLevel: AbuseRestrictionLevel.WARN,
      cooldownUntil: null,
      remainingUploadsBeforeCooldown: 1,
    });
    expect(forensicsSpy).toHaveBeenCalledTimes(1);

    // Strike 2 -> UPLOAD_COOLDOWN (remainingUploadsBeforeCooldown = 0)
    const r2 = createCaptureRes();
    await ctrl.uploadSessionAttachment('sess-spam-07', makeSpamUploadReq(), r2.res);
    expect(r2.getStatus()).toBe(HttpStatus.CREATED);
    const snap2 = (r2.getBody() as { data: { abuseStrikeSnapshot: AbuseStrikeSnapshot } }).data
      .abuseStrikeSnapshot;
    expect(snap2.strikeCount).toBe(2);
    expect(snap2.restrictionLevel).toBe(AbuseRestrictionLevel.UPLOAD_COOLDOWN);
    expect(snap2.cooldownUntil).toBeTruthy();
    expect(snap2.remainingUploadsBeforeCooldown).toBe(0);
    expect(forensicsSpy).toHaveBeenCalledTimes(2);

    // Mid-cooldown upload -> blocked with 429 CHAT_ABUSE_COOLDOWN_ACTIVE, forensicsSpy NOT called!
    forensicsSpy.mockClear();
    let midCooldownErr: HttpException | null = null;
    try {
      await ctrl.uploadSessionAttachment('sess-spam-07', makeSpamUploadReq(), createCaptureRes().res);
    } catch (err) {
      midCooldownErr = err as HttpException;
    }
    expect(midCooldownErr).toBeInstanceOf(HttpException);
    expect(midCooldownErr?.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect((midCooldownErr?.getResponse() as { error: { code: string } }).error.code).toBe(
      'CHAT_ABUSE_COOLDOWN_ACTIVE',
    );
    expect(forensicsSpy).not.toHaveBeenCalled();

    // Mid-cooldown requestHandover -> ALSO blocked with 429 CHAT_ABUSE_COOLDOWN_ACTIVE!
    await expect(
      ctrl.requestHandover(
        'sess-spam-07',
        { reason: 'Cố spam gặp nhân viên' },
        createMockReq(
          { 'user-agent': rawGuestUa, 'x-guest-session-id': 'guest-spam-07' },
          undefined,
          rawGuestIp,
        ),
        createCaptureRes().res,
      ),
    ).rejects.toMatchObject({ status: HttpStatus.TOO_MANY_REQUESTS });

    // Advance time past 900s cooldown (within 1800s strike window) -> Strike 3 triggers SESSION_LOCKED!
    vi.advanceTimersByTime((DEFAULT_CHAT_ABUSE_COOLDOWN_SEC + 5) * 1000);
    const r3 = createCaptureRes();
    await ctrl.uploadSessionAttachment('sess-spam-07', makeSpamUploadReq(), r3.res);
    expect(r3.getStatus()).toBe(HttpStatus.CREATED);
    const snap3 = (r3.getBody() as { data: { abuseStrikeSnapshot: AbuseStrikeSnapshot } }).data
      .abuseStrikeSnapshot;
    expect(snap3.strikeCount).toBe(3);
    expect(snap3.restrictionLevel).toBe(AbuseRestrictionLevel.SESSION_LOCKED);
    expect(snap3.cooldownUntil).toBeTruthy();

    const mcpLockCall = calls
      .filter((c) => c.method === 'POST' && c.url.includes('/attachments'))
      .at(-1);
    expect(mcpLockCall?.body).toMatchObject({
      closeSessionAsAbuse: true,
      suppressAdminEscalation: true,
    });

    // Subsequent createSession -> blocked with 429 CHAT_ABUSE_SESSION_LOCKED!
    let lockedSessionErr: HttpException | null = null;
    try {
      await ctrl.createSession(
        { title: 'Cố tạo phiên mới để né khóa' },
        createMockReq(
          { 'user-agent': rawGuestUa, 'x-guest-session-id': 'guest-spam-07-new' },
          undefined,
          rawGuestIp,
        ),
        createCaptureRes().res,
      );
    } catch (err) {
      lockedSessionErr = err as HttpException;
    }
    expect(lockedSessionErr).toBeInstanceOf(HttpException);
    expect(lockedSessionErr?.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect((lockedSessionErr?.getResponse() as { error: { code: string } }).error.code).toBe(
      'CHAT_ABUSE_SESSION_LOCKED',
    );

    // ZERO-PII check: raw IP address MUST NOT appear in AuditLoggerService payload!
    expect(auditRecord).toHaveBeenCalledTimes(1);
    const auditSerialized = JSON.stringify(auditRecord.mock.calls);
    expect(auditSerialized).not.toContain(rawGuestIp);
    expect(auditSerialized).not.toContain(rawGuestUa);
  });

  // ==========================================================================
  // Scenario 8: Zero False Penalty on IMAGE_QUALITY_POOR & AMBIGUOUS_RECEIPT
  // ==========================================================================
  it('8. Zero false penalty: 3 consecutive IMAGE_QUALITY_POOR / AMBIGUOUS_RECEIPT uploads keep strikeCount===0 and restrictionLevel===NONE', async () => {
    const customer = makeCustomer('cust-poor-08');
    let uploadIndex = 0;

    const { ctrl, io } = buildTestHarness({
      user: customer,
      proxyHandler: async (opts) => {
        if (opts.url.includes('/access-check')) return defaultAccessCheckResponse(customer.sub);
        if (opts.url.includes('/internal/forensics/receipt')) {
          uploadIndex += 1;
          const isPoor = uploadIndex !== 2;
          return okJson({
            success: true,
            data: {
              minioObjectKey: (opts.body as Record<string, unknown>).storeObjectKey,
              qualityIssue: isPoor ? 'BLURRY' : null,
              qualityScore: isPoor ? 7.5 : 85.0,
              forensicsVerdict: isPoor
                ? ReceiptForensicsVerdict.IMAGE_QUALITY_POOR
                : ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT,
              ocrMode: 'RAPIDOCR_ONNX_CPU',
              ocrExtracted: {
                detectedAmountVnd: null,
                detectedOrderCode: null,
                detectedBankName: null,
                detectedTxRef: null,
                maskedAccountHints: [],
              },
              receiptExtraction: makeReceiptExtraction({
                isFinancialReceipt: false,
                documentClass: ReceiptDocumentClass.AMBIGUOUS_DOCUMENT,
                extractedAmountVnd: null,
                extractedOrderCode: null,
                transactionRef: null,
                missingRequiredFields: [ReceiptMissingRequiredField.AMOUNT],
              }),
            },
          });
        }
        if (opts.method === 'POST' && opts.url.includes('/attachments')) {
          return defaultMcpAttachEcho(opts.body as Record<string, unknown>);
        }
        return okJson({ success: true, data: {} });
      },
    });

    for (let i = 1; i <= 3; i += 1) {
      const cap = createCaptureRes();
      await ctrl.uploadSessionAttachment(
        'sess-poor-08',
        createMockReq(
          { 'content-type': 'application/json', authorization: 'Bearer jwt-poor-08' },
          {
            fileBase64: VALID_PNG_BYTES.toString('base64'),
            attachmentType: 'BANK_RECEIPT',
          },
        ),
        cap.res,
      );
      expect(cap.getStatus()).toBe(HttpStatus.CREATED);
      const snap = (cap.getBody() as { data: { abuseStrikeSnapshot: AbuseStrikeSnapshot } }).data
        .abuseStrikeSnapshot;
      expect(snap.strikeCount).toBe(0);
      expect(snap.restrictionLevel).toBe(AbuseRestrictionLevel.NONE);
    }

    expect(io.emitted.some((e) => e.event === CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED)).toBe(false);
    expect(io.emitted.every((e) => !e.rooms.includes(CHAT_ADMIN_QUEUE_ROOM))).toBe(true);
  });

  // ==========================================================================
  // Scenario 9: ERP_UNAVAILABLE + Concurrent Promise.all Burst + Post-MCP pHash Duplicate
  // ==========================================================================
  it('9. ERP_UNAVAILABLE (503/timeout -> AMBIGUOUS_RECEIPT, 0 strikes) + Concurrent Promise.all spam burst blocked atomically BEFORE ai-tryon + Post-MCP pHash DUPLICATE_RECEIPT strike & sync', async () => {
    // 9A. ERP_UNAVAILABLE (order-rma 503 AND thrown timeout -> 0 strikes!)
    const custErp = makeCustomer('cust-erp-down-09');
    let failMode: 'HTTP_503' | 'TIMEOUT_THROW' = 'HTTP_503';

    const harnessErp = buildTestHarness({
      user: custErp,
      proxyHandler: async (opts) => {
        if (opts.url.includes('/access-check')) return defaultAccessCheckResponse(custErp.sub);
        if (opts.url.includes('/internal/forensics/receipt')) {
          return okJson({
            success: true,
            data: {
              minioObjectKey: (opts.body as Record<string, unknown>).storeObjectKey,
              forensicsVerdict: ReceiptForensicsVerdict.CLEAN,
              ocrMode: 'RAPIDOCR_ONNX_CPU',
              ocrExtracted: {
                detectedAmountVnd: 1_450_000,
                detectedOrderCode: 'ORD-ERP-503',
                detectedBankName: 'Vietcombank',
                detectedTxRef: 'FT26350900001',
                maskedAccountHints: [],
              },
              receiptExtraction: makeReceiptExtraction({
                extractedOrderCode: 'ORD-ERP-503',
                transactionRef: 'FT26350900001',
              }),
            },
          });
        }
        if (opts.url.includes('/v1/orders/ORD-ERP-503')) {
          if (failMode === 'TIMEOUT_THROW') {
            throw new Error('Upstream order-rma request timed out');
          }
          return okJson({ success: false, error: { code: 'DEPENDENCY_UNAVAILABLE' } }, 503);
        }
        if (opts.method === 'POST' && opts.url.includes('/attachments')) {
          return defaultMcpAttachEcho(opts.body as Record<string, unknown>);
        }
        return okJson({ success: true, data: {} });
      },
    });

    for (const mode of ['HTTP_503', 'TIMEOUT_THROW'] as const) {
      failMode = mode;
      const cap = createCaptureRes();
      await harnessErp.ctrl.uploadSessionAttachment(
        'sess-erp-down',
        createMockReq(
          { 'content-type': 'application/json', authorization: 'Bearer jwt-erp-down' },
          {
            fileBase64: VALID_PNG_BYTES.toString('base64'),
            attachmentType: 'BANK_RECEIPT',
            orderCode: 'ORD-ERP-503',
          },
        ),
        cap.res,
      );
      expect(cap.getStatus()).toBe(HttpStatus.CREATED);
      const data = (cap.getBody() as { data: Record<string, unknown> }).data;
      expect(data.erpReceiptCrossCheck).toMatchObject({
        matchStatus: ErpReceiptCrossCheckMatchStatus.ERP_UNAVAILABLE,
        reasonCode: 'ERP_UPSTREAM_UNAVAILABLE',
        expectedOrderTotalVnd: null,
      });
      expect(data.abuseStrikeSnapshot).toMatchObject({
        strikeCount: 0,
        restrictionLevel: AbuseRestrictionLevel.NONE,
      });
    }

    // 9B. Concurrent Promise.all burst of 5 non-receipt images -> atomic guard blocks excess BEFORE ai-tryon!
    const custBurst = makeCustomer('cust-burst-09');
    let burstForensicsCalls = 0;
    const harnessBurst = buildTestHarness({
      user: custBurst,
      proxyHandler: async (opts) => {
        if (opts.url.includes('/access-check')) return defaultAccessCheckResponse(custBurst.sub);
        if (opts.url.includes('/internal/forensics/receipt')) {
          burstForensicsCalls += 1;
          await new Promise<void>((resolve) => setTimeout(resolve, 10));
          return okJson({
            success: true,
            data: {
              minioObjectKey: (opts.body as Record<string, unknown>).storeObjectKey,
              forensicsVerdict: ReceiptForensicsVerdict.NON_RECEIPT_IMAGE,
              ocrMode: 'RAPIDOCR_ONNX_CPU',
              ocrExtracted: {
                detectedAmountVnd: null,
                detectedOrderCode: null,
                detectedBankName: null,
                detectedTxRef: null,
                maskedAccountHints: [],
              },
              receiptExtraction: makeReceiptExtraction({
                isFinancialReceipt: false,
                documentClass: ReceiptDocumentClass.NON_RECEIPT_IMAGE,
                extractedAmountVnd: null,
                extractedOrderCode: null,
                transactionRef: null,
              }),
            },
          });
        }
        if (opts.method === 'POST' && opts.url.includes('/attachments')) {
          return defaultMcpAttachEcho(opts.body as Record<string, unknown>);
        }
        return okJson({ success: true, data: {} });
      },
    });

    const burstOutcomes = await Promise.allSettled(
      Array.from({ length: 5 }, (_, idx) => {
        const cap = createCaptureRes();
        return harnessBurst.ctrl
          .uploadSessionAttachment(
            'sess-burst-09',
            createMockReq(
              { 'content-type': 'application/json', authorization: 'Bearer jwt-burst-09' },
              {
                fileBase64: VALID_PNG_BYTES.toString('base64'),
                attachmentType: 'BANK_RECEIPT',
                fileName: `spam-${idx}.png`,
              },
            ),
            cap.res,
          )
          .then(() => ({ status: cap.getStatus() }));
      }),
    );

    const fulfilledBurst = burstOutcomes.filter((o) => o.status === 'fulfilled');
    const rejectedBurst = burstOutcomes.filter(
      (o): o is PromiseRejectedResult => o.status === 'rejected',
    );
    expect(fulfilledBurst).toHaveLength(2);
    expect(rejectedBurst).toHaveLength(3);
    for (const rej of rejectedBurst) {
      expect(rej.reason).toBeInstanceOf(HttpException);
      expect((rej.reason as HttpException).getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
      expect(
        ((rej.reason as HttpException).getResponse() as { error: { code: string } }).error.code,
      ).toBe('CHAT_ABUSE_COOLDOWN_ACTIVE');
    }
    // CRITICAL: Only the first 2 spam images ever reached CPU-bound ai-tryon forensics!
    expect(burstForensicsCalls).toBe(2);

    // 9C. Post-MCP pHash DUPLICATE_RECEIPT (<= 6) records +2 strikes, suppresses admin queue & syncs /abuse-state!
    const custPhash = makeCustomer('cust-phash-09');
    const harnessPhash = buildTestHarness({
      user: custPhash,
      proxyHandler: async (opts) => {
        if (opts.url.includes('/access-check')) return defaultAccessCheckResponse(custPhash.sub);
        if (opts.url.includes('/internal/forensics/receipt')) {
          return okJson({
            success: true,
            data: {
              minioObjectKey: (opts.body as Record<string, unknown>).storeObjectKey,
              forensicsVerdict: ReceiptForensicsVerdict.CLEAN,
              phashHex: 'deadbeef00112233',
              ocrMode: 'RAPIDOCR_ONNX_CPU',
              ocrExtracted: {
                detectedAmountVnd: 1_450_000,
                detectedOrderCode: 'ORD-PHASH-09',
                detectedBankName: 'Vietcombank',
                detectedTxRef: 'FT26350999999',
                maskedAccountHints: [],
              },
              receiptExtraction: makeReceiptExtraction({
                extractedOrderCode: 'ORD-PHASH-09',
                transactionRef: 'FT26350999999',
              }),
            },
          });
        }
        if (opts.url.includes('/v1/orders/ORD-PHASH-09')) {
          return okJson({
            success: true,
            data: {
              orderCode: 'ORD-PHASH-09',
              userId: custPhash.sub,
              status: 'AWAITING_PAYMENT',
              grandTotalVnd: 1_450_000,
              createdAt: '2026-12-18T08:00:00.000Z',
            },
          });
        }
        if (opts.url.includes('/v1/payments/')) return okJson({ success: true, data: {} });
        if (opts.method === 'POST' && opts.url.includes('/attachments')) {
          // MCP discovers pHash Hamming distance <= 6 -> persists verdict as DUPLICATE_RECEIPT!
          return defaultMcpAttachEcho(opts.body as Record<string, unknown>, {
            persistedVerdict: ReceiptForensicsVerdict.DUPLICATE_RECEIPT,
            autoEscalated: true,
          });
        }
        if (opts.method === 'POST' && opts.url.includes('/abuse-state')) {
          return okJson({ success: true, data: { updated: true } });
        }
        return okJson({ success: true, data: {} });
      },
    });

    const capPhash = createCaptureRes();
    await harnessPhash.ctrl.uploadSessionAttachment(
      'sess-phash-09',
      createMockReq(
        { 'content-type': 'application/json', authorization: 'Bearer jwt-phash-09' },
        {
          fileBase64: VALID_PNG_BYTES.toString('base64'),
          attachmentType: 'BANK_RECEIPT',
          orderCode: 'ORD-PHASH-09',
        },
      ),
      capPhash.res,
    );

    expect(capPhash.getStatus()).toBe(HttpStatus.CREATED);
    // Synced updated abuseStrikeSnapshot to mcp-copilot /abuse-state
    const abuseSyncCall = harnessPhash.calls.find(
      (c) =>
        c.method === 'POST' && c.url.includes('/internal/chat/sessions/sess-phash-09/abuse-state'),
    );
    expect(abuseSyncCall).toBeDefined();
    expect(abuseSyncCall?.body).toMatchObject({
      abuseStrikeSnapshot: expect.objectContaining({
        strikeCount: 2,
        restrictionLevel: AbuseRestrictionLevel.UPLOAD_COOLDOWN,
      }),
      reason: 'PHASH_DUPLICATE_RECEIPT',
    });
    // HTTP response includes updated +2 strike snapshot
    const respPhash = (capPhash.getBody() as { data: Record<string, unknown> }).data;
    expect(respPhash.abuseStrikeSnapshot).toMatchObject({
      strikeCount: 2,
      restrictionLevel: AbuseRestrictionLevel.UPLOAD_COOLDOWN,
    });
    // ZERO admin queue notification on pHash duplicate!
    expect(
      harnessPhash.io.emitted.some((e) => e.event === CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED),
    ).toBe(false);
    expect(harnessPhash.io.emitted.every((e) => !e.rooms.includes(CHAT_ADMIN_QUEUE_ROOM))).toBe(
      true,
    );
  });

  // ==========================================================================
  // Extra Unit Check: STALE_RECEIPT (>24h older than order.createdAt)
  // ==========================================================================
  it('detects STALE_RECEIPT when receipt transactionTimestampText is older than order.createdAt by >24h', async () => {
    const customer = makeCustomer('cust-stale-10');
    const { ctrl } = buildTestHarness({
      user: customer,
      proxyHandler: async (opts) => {
        if (opts.url.includes('/access-check')) return defaultAccessCheckResponse(customer.sub);
        if (opts.url.includes('/internal/forensics/receipt')) {
          return okJson({
            success: true,
            data: {
              minioObjectKey: (opts.body as Record<string, unknown>).storeObjectKey,
              forensicsVerdict: ReceiptForensicsVerdict.CLEAN,
              ocrMode: 'RAPIDOCR_ONNX_CPU',
              ocrExtracted: {
                detectedAmountVnd: 1_450_000,
                detectedOrderCode: 'ORD-STALE-10',
                detectedBankName: 'Vietcombank',
                detectedTxRef: 'FT26350101010',
                maskedAccountHints: [],
              },
              receiptExtraction: makeReceiptExtraction({
                extractedOrderCode: 'ORD-STALE-10',
                transactionRef: 'FT26350101010',
                transactionTimestampText: '15/12/2026 09:00', // 3+ days BEFORE order creation!
              }),
            },
          });
        }
        if (opts.url.includes('/v1/orders/ORD-STALE-10')) {
          return okJson({
            success: true,
            data: {
              orderCode: 'ORD-STALE-10',
              userId: customer.sub,
              status: 'AWAITING_PAYMENT',
              grandTotalVnd: 1_450_000,
              createdAt: '2026-12-18T10:00:00.000Z',
            },
          });
        }
        if (opts.url.includes('/v1/payments/')) return okJson({ success: true, data: {} });
        if (opts.method === 'POST' && opts.url.includes('/attachments')) {
          return defaultMcpAttachEcho(opts.body as Record<string, unknown>);
        }
        return okJson({ success: true, data: {} });
      },
    });

    const cap = createCaptureRes();
    await ctrl.uploadSessionAttachment(
      'sess-stale-10',
      createMockReq(
        { 'content-type': 'application/json', authorization: 'Bearer jwt-stale-10' },
        {
          fileBase64: VALID_PNG_BYTES.toString('base64'),
          attachmentType: 'BANK_RECEIPT',
          orderCode: 'ORD-STALE-10',
        },
      ),
      cap.res,
    );

    expect(cap.getStatus()).toBe(HttpStatus.CREATED);
    const data = (cap.getBody() as { data: Record<string, unknown> }).data;
    expect(data.erpReceiptCrossCheck).toMatchObject({
      matchStatus: ErpReceiptCrossCheckMatchStatus.STALE_RECEIPT,
      reasonCode: 'RECEIPT_OLDER_THAN_ORDER',
    });
    expect(data.abuseStrikeSnapshot).toMatchObject({
      strikeCount: 2,
      restrictionLevel: AbuseRestrictionLevel.UPLOAD_COOLDOWN,
    });
  });
});

describe('SafeCSKH Stage-3 — Text Follow-Up Reconciliation (#ORD-...), Zero-IDOR & Anti-Bypass Guard', () => {
  afterEach(() => {
    clearChatReplayMemoryForTests();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // ==========================================================================
  // Stage-3 Scenario 1 (Kịch bản #4): Text Follow-Up #ORD-2026-8821 Reconciliation
  // ==========================================================================
  it('11. Text Follow-Up #ORD-2026-8821: reconciles prior AMBIGUOUS_RECEIPT in WAITING_EVIDENCE -> VERIFIED_RECEIPT_MATCH (EXACT_MATCH) and preserves Stage-3 fields while stripping contentUnmasked', async () => {
    const customer = makeCustomer('cust-stage3-followup-01');
    const priorExtraction = makeReceiptExtraction({
      extractedAmountVnd: 1_450_000,
      extractedOrderCode: null,
      transactionRef: 'FT26350300401',
      bankOrWalletName: 'Vietcombank',
      receiverNameHint: 'CONG TY TRYVIBE ATELIER',
      receiverAccountLast4: '8899',
      missingRequiredFields: [ReceiptMissingRequiredField.ORDER_OR_TX_REF],
    });

    const { ctrl, calls } = buildTestHarness({
      configOverrides: { merchantReceiverAccountLast4Allowlist: ['8899'] },
      user: customer,
      proxyHandler: async (opts) => {
        if (
          opts.method === 'GET' &&
          opts.url.includes('/internal/chatbot/storefront/sessions/sess-s3-followup-1')
        ) {
          return okJson({
            success: true,
            data: {
              session: {
                id: 'sess-s3-followup-1',
                status: ChatSessionStatus.WAITING_EVIDENCE,
                abuseRestrictionLevel: AbuseRestrictionLevel.NONE,
                evidenceClarificationTurns: 1,
              },
              attachments: [
                {
                  id: 'att-prior-ambig-1',
                  sessionId: 'sess-s3-followup-1',
                  attachmentType: 'BANK_RECEIPT',
                  forensicsVerdict: ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT,
                  exifSuspicious: false,
                  duplicateOfAttachmentId: null,
                  ocrExtracted: {
                    detectedAmountVnd: 1_450_000,
                    detectedOrderCode: null,
                    detectedBankName: 'Vietcombank',
                    detectedTxRef: 'FT26350300401',
                    maskedAccountHints: ['****8899'],
                  },
                  receiptExtraction: priorExtraction,
                  createdAt: '2026-12-18T16:31:00.000Z',
                },
              ],
              messages: [],
            },
          });
        }
        if (opts.url.includes('/v1/orders/ORD-2026-8821')) {
          return okJson({
            success: true,
            data: {
              orderCode: 'ORD-2026-8821',
              userId: customer.sub,
              status: 'CANCELLED',
              grandTotalVnd: 1_450_000,
              createdAt: '2026-12-18T08:00:00.000Z',
            },
          });
        }
        if (opts.url.includes('/v1/payments/sepay/status/ORD-2026-8821')) {
          return okJson({ success: true, data: { paid: false, status: 'UNPAID' } });
        }
        if (opts.url.includes('/v1/payments/transactions/ORD-2026-8821')) {
          return okJson({ success: true, data: [] });
        }
        if (
          opts.method === 'POST' &&
          opts.url.includes('/internal/chatbot/storefront/sessions/sess-s3-followup-1/messages')
        ) {
          return okJson({
            success: true,
            data: {
              session: {
                id: 'sess-s3-followup-1',
                status: ChatSessionStatus.ESCALATED_TO_HUMAN,
                aiMuted: true,
                evidenceClarificationTurns: 1,
                receiptVerificationOutcome: ReceiptVerificationOutcome.VERIFIED_MATCH,
                abuseRestrictionLevel: AbuseRestrictionLevel.NONE,
                abuseCooldownUntil: null,
                receiptVerificationSummary: {
                  outcome: ReceiptVerificationOutcome.VERIFIED_MATCH,
                  latestVerdict: ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH,
                  matchStatus: ErpReceiptCrossCheckMatchStatus.EXACT_MATCH,
                  extractedAmountVnd: 1_450_000,
                  expectedOrderTotalVnd: 1_450_000,
                  amountDeltaVnd: 0,
                  matchedOrderCode: 'ORD-2026-8821',
                  bankOrWalletName: 'Vietcombank',
                  receiverAccountLast4: '8899',
                  transactionRef: 'FT26350300401',
                  clarificationTurnsUsed: 1,
                  maxClarificationTurns: 3,
                  abuseRestrictionLevel: AbuseRestrictionLevel.NONE,
                  cooldownUntil: null,
                  summaryTextVi: 'Biên lai khớp chính xác 1.450.000₫ với đơn #ORD-2026-8821.',
                },
              },
              userMessage: {
                id: 'msg-user-s3-1',
                contentRedacted: 'Mã đơn của tôi là #ORD-2026-8821',
                contentUnmasked: 'RAW PII SECRET DO NOT LEAK',
                contentEncryptedRef: 'enc-ref-secret',
              },
              assistantMessage: {
                id: 'msg-ai-s3-1',
                contentRedacted:
                  'Đã đối soát khớp biên lai 1.450.000₫ với đơn #ORD-2026-8821 và chuyển chuyên viên.',
                contentUnmasked: 'RAW ASSISTANT UNMASKED SECRET',
              },
            },
          });
        }
        return okJson({ success: true, data: {} });
      },
    });

    const cap = createCaptureRes();
    await ctrl.sendMessage(
      'sess-s3-followup-1',
      { message: 'Mã đơn của tôi là #ORD-2026-8821' },
      createMockReq({ authorization: 'Bearer jwt-s3-followup-01' }),
      cap.res,
    );

    expect(cap.getStatus()).toBe(HttpStatus.OK);

    const postMsgCall = calls.find(
      (c) =>
        c.method === 'POST' &&
        c.url.includes('/internal/chatbot/storefront/sessions/sess-s3-followup-1/messages'),
    );
    expect(postMsgCall).toBeDefined();

    const forwardedBody = postMsgCall?.body as Record<string, unknown>;
    expect(forwardedBody.orderCode).toBe('ORD-2026-8821');
    expect(forwardedBody.orderTotalVnd).toBe(1_450_000);
    expect(forwardedBody.erpContext).toMatchObject({
      orderCode: 'ORD-2026-8821',
      orderTotalVnd: 1_450_000,
      orderStatus: 'CANCELLED',
      verifiedBy: 'AUTHENTICATED_USER',
    });

    const parsedRecon = FollowUpReceiptReconciliationSchema.safeParse(
      forwardedBody.followUpReceiptReconciliation,
    );
    expect(parsedRecon.success).toBe(true);
    const recon = forwardedBody.followUpReceiptReconciliation as FollowUpReceiptReconciliation;
    expect(recon).toMatchObject({
      attachmentId: 'att-prior-ambig-1',
      finalVerdict: ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH,
      suppressAdminEscalation: false,
      closeSessionAsAbuse: false,
      extractedOrderCode: 'ORD-2026-8821',
      erpReceiptCrossCheck: expect.objectContaining({
        matchedOrderCode: 'ORD-2026-8821',
        expectedOrderTotalVnd: 1_450_000,
        extractedAmountVnd: 1_450_000,
        amountDeltaVnd: 0,
        orderStatus: 'CANCELLED',
        receiverVerified: true,
        matchStatus: ErpReceiptCrossCheckMatchStatus.EXACT_MATCH,
        reasonCode: 'VERIFIED_EXACT_MATCH',
      }),
    });

    // Response preserves ALL Stage-3 fields while stripping contentUnmasked / contentEncryptedRef
    const respBody = cap.getBody() as { data: Record<string, unknown> };
    const respSession = respBody.data.session as Record<string, unknown>;
    expect(respSession.evidenceClarificationTurns).toBe(1);
    expect(respSession.receiptVerificationOutcome).toBe(ReceiptVerificationOutcome.VERIFIED_MATCH);
    expect(respSession.abuseRestrictionLevel).toBe(AbuseRestrictionLevel.NONE);
    expect(respSession.abuseCooldownUntil).toBeNull();
    expect(respSession.receiptVerificationSummary).toMatchObject({
      outcome: ReceiptVerificationOutcome.VERIFIED_MATCH,
      matchedOrderCode: 'ORD-2026-8821',
      extractedAmountVnd: 1_450_000,
      expectedOrderTotalVnd: 1_450_000,
    });
    const serializedResp = JSON.stringify(respBody);
    expect(serializedResp).not.toContain('contentUnmasked');
    expect(serializedResp).not.toContain('contentEncryptedRef');
    expect(serializedResp).not.toContain('RAW PII SECRET DO NOT LEAK');

    // Only 1 order-rma lookup (reused for silentErpContext without duplicate upstream call)
    const orderLookupCalls = calls.filter((c) => c.url.includes('/v1/orders/ORD-2026-8821'));
    expect(orderLookupCalls).toHaveLength(1);
  });

  // ==========================================================================
  // Stage-3 Scenario 2: Zero-IDOR Cross-Account via Text Follow-Up (#ORD-VICTIM-999)
  // ==========================================================================
  it('12. Zero-IDOR Text Follow-Up: Customer A texting foreign #ORD-VICTIM-999 yields CROSS_ACCOUNT_ORDER_CODE -> FORGED_OR_REUSED_RECEIPT, expectedOrderTotalVnd===null, UPLOAD_COOLDOWN & suppressAdminEscalation===true', async () => {
    const attackerA = makeCustomer('cust-stage3-idor-a');
    const attackerIp = '198.51.100.88';

    const { ctrl, calls, auditRecord } = buildTestHarness({
      user: attackerA,
      clientIp: attackerIp,
      proxyHandler: async (opts) => {
        if (
          opts.method === 'GET' &&
          opts.url.includes('/internal/chatbot/storefront/sessions/sess-s3-idor-1')
        ) {
          return okJson({
            success: true,
            data: {
              session: {
                id: 'sess-s3-idor-1',
                status: ChatSessionStatus.WAITING_EVIDENCE,
                abuseRestrictionLevel: AbuseRestrictionLevel.NONE,
              },
              messages: [
                {
                  id: 'msg-att-idor-1',
                  senderType: 'USER',
                  attachments: [
                    {
                      id: 'att-idor-prior-1',
                      attachmentType: 'BANK_RECEIPT',
                      forensicsVerdict: ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT,
                      exifSuspicious: false,
                      duplicateOfAttachmentId: null,
                      ocrExtracted: {
                        detectedAmountVnd: 1_450_000,
                        detectedOrderCode: null,
                        detectedBankName: 'MB Bank',
                        detectedTxRef: 'FT26350999111',
                        maskedAccountHints: [],
                      },
                      receiptExtraction: makeReceiptExtraction({
                        extractedAmountVnd: 1_450_000,
                        extractedOrderCode: null,
                        transactionRef: 'FT26350999111',
                      }),
                      createdAt: '2026-12-18T16:40:00.000Z',
                    },
                  ],
                },
              ],
            },
          });
        }
        if (opts.url.includes('/v1/orders/ORD-VICTIM-999')) {
          return okJson(
            {
              success: false,
              error: { code: 'FORBIDDEN', message: 'Order belongs to Customer B' },
            },
            403,
          );
        }
        if (
          opts.method === 'POST' &&
          opts.url.includes('/internal/chatbot/storefront/sessions/sess-s3-idor-1/messages')
        ) {
          return okJson({
            success: true,
            data: {
              session: {
                id: 'sess-s3-idor-1',
                status: ChatSessionStatus.WAITING_EVIDENCE,
                abuseRestrictionLevel: AbuseRestrictionLevel.UPLOAD_COOLDOWN,
              },
              reply: 'Mã đơn không thuộc tài khoản của bạn.',
            },
          });
        }
        return okJson({ success: true, data: {} });
      },
    });

    const cap = createCaptureRes();
    await ctrl.sendMessage(
      'sess-s3-idor-1',
      { message: 'Mã đơn của tôi là #ORD-VICTIM-999' },
      createMockReq({ authorization: 'Bearer jwt-s3-idor-a' }, undefined, attackerIp),
      cap.res,
    );

    expect(cap.getStatus()).toBe(HttpStatus.OK);

    // NEVER queried payment-promo for victim's order!
    expect(calls.some((c) => c.url.includes('/v1/payments/'))).toBe(false);

    const postMsgCall = calls.find(
      (c) =>
        c.method === 'POST' &&
        c.url.includes('/internal/chatbot/storefront/sessions/sess-s3-idor-1/messages'),
    );
    expect(postMsgCall).toBeDefined();
    const forwardedBody = postMsgCall?.body as Record<string, unknown>;

    // ZERO victim ERP data leakage
    expect(forwardedBody.erpContext).toBeUndefined();
    expect(forwardedBody.orderTotalVnd).toBeUndefined();

    const parsedRecon = FollowUpReceiptReconciliationSchema.safeParse(
      forwardedBody.followUpReceiptReconciliation,
    );
    expect(parsedRecon.success).toBe(true);
    expect(forwardedBody.followUpReceiptReconciliation).toMatchObject({
      attachmentId: 'att-idor-prior-1',
      finalVerdict: ReceiptForensicsVerdict.FORGED_OR_REUSED_RECEIPT,
      suppressAdminEscalation: true,
      closeSessionAsAbuse: false,
      extractedOrderCode: 'ORD-VICTIM-999',
      erpReceiptCrossCheck: expect.objectContaining({
        matchedOrderCode: null,
        expectedOrderTotalVnd: null,
        orderStatus: null,
        matchStatus: ErpReceiptCrossCheckMatchStatus.UNVERIFIED_ORDER_OWNERSHIP,
        reasonCode: 'CROSS_ACCOUNT_ORDER_CODE',
      }),
      abuseStrikeSnapshot: expect.objectContaining({
        strikeCount: 2,
        restrictionLevel: AbuseRestrictionLevel.UPLOAD_COOLDOWN,
        remainingUploadsBeforeCooldown: 0,
      }),
    });

    // Audit log recorded on fraud cooldown with ZERO raw IP / ZERO raw PII!
    expect(auditRecord).toHaveBeenCalledTimes(1);
    const auditSerialized = JSON.stringify(auditRecord.mock.calls);
    expect(auditSerialized).not.toContain(attackerIp);
    expect(auditSerialized).not.toContain('FT26350999111');
  });

  // ==========================================================================
  // Stage-3 Scenario 3: Anti-Bypass Guard (SESSION_LOCKED blocks sendMessage 429)
  //                     + Zero-Trust strip of forged followUpReceiptReconciliation
  // ==========================================================================
  it('13. Anti-Bypass Guard & Zero-Trust Strip: SESSION_LOCKED blocks sendMessage 429 CHAT_ABUSE_SESSION_LOCKED (0 MCP calls), UPLOAD_COOLDOWN allows normal chat, and client-forged followUpReceiptReconciliation is stripped', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-18T12:00:00.000Z'));

    const customer = makeCustomer('cust-stage3-bypass-13');
    const mcpSendSpy = vi.fn();

    const nonReceiptExtraction = makeReceiptExtraction({
      isFinancialReceipt: false,
      documentClass: ReceiptDocumentClass.NON_RECEIPT_IMAGE,
      receiptConfidence: 0.03,
      extractedAmountVnd: null,
      amountRawText: null,
      currency: 'UNKNOWN',
      extractedOrderCode: null,
      transactionRef: null,
      receiverNameHint: null,
      receiverAccountLast4: null,
      missingRequiredFields: [
        ReceiptMissingRequiredField.FINANCIAL_LAYOUT,
        ReceiptMissingRequiredField.AMOUNT,
      ],
    });

    const { ctrl, calls } = buildTestHarness({
      user: customer,
      proxyHandler: async (opts) => {
        if (opts.url.includes('/access-check')) return defaultAccessCheckResponse(customer.sub);
        if (opts.url.includes('/internal/forensics/receipt')) {
          return okJson({
            success: true,
            data: {
              minioObjectKey: (opts.body as Record<string, unknown>).storeObjectKey,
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
            },
          });
        }
        if (opts.method === 'POST' && opts.url.includes('/attachments')) {
          return defaultMcpAttachEcho(opts.body as Record<string, unknown>);
        }
        if (opts.method === 'POST' && opts.url.includes('/messages')) {
          mcpSendSpy(opts.body);
          return okJson({ success: true, data: { reply: 'Đã tiếp nhận tin nhắn.' } });
        }
        return okJson({ success: true, data: {} });
      },
    });

    // 13A. Zero-Trust strip: client tries to inject forged followUpReceiptReconciliation in body & context
    const forgedPayload = {
      attachmentId: 'att-forged-001',
      finalVerdict: ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH,
      erpReceiptCrossCheck: {
        matchedOrderCode: 'ORD-FORGED-999',
        expectedOrderTotalVnd: 1_000_000,
        extractedAmountVnd: 1_000_000,
        amountDeltaVnd: 0,
        matchStatus: ErpReceiptCrossCheckMatchStatus.EXACT_MATCH,
        checkedAt: '2026-12-18T12:00:00.000Z',
      },
      suppressAdminEscalation: false,
      closeSessionAsAbuse: false,
    };
    const stripCap = createCaptureRes();
    await ctrl.sendMessage(
      'sess-s3-bypass-13',
      {
        message: 'Mình muốn hỏi tư vấn chọn size áo blazer',
        followUpReceiptReconciliation: forgedPayload,
        suppressAdminEscalation: false,
        closeSessionAsAbuse: false,
        finalVerdict: ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH,
        context: {
          page: '/products/blazer',
          followUpReceiptReconciliation: forgedPayload,
          erpReceiptCrossCheck: forgedPayload.erpReceiptCrossCheck,
        },
      },
      createMockReq({ authorization: 'Bearer jwt-s3-bypass-13' }),
      stripCap.res,
    );
    expect(stripCap.getStatus()).toBe(HttpStatus.OK);
    expect(mcpSendSpy).toHaveBeenCalledTimes(1);
    const firstSentBody = mcpSendSpy.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(firstSentBody.followUpReceiptReconciliation).toBeUndefined();
    expect(firstSentBody.suppressAdminEscalation).toBeUndefined();
    expect(firstSentBody.closeSessionAsAbuse).toBeUndefined();
    expect(firstSentBody.finalVerdict).toBeUndefined();
    const firstSentCtx = firstSentBody.context as Record<string, unknown>;
    expect(firstSentCtx.followUpReceiptReconciliation).toBeUndefined();
    expect(firstSentCtx.erpReceiptCrossCheck).toBeUndefined();
    expect(firstSentCtx.page).toBe('/products/blazer');

    // 13B. Trigger 3 NON_RECEIPT_IMAGE uploads -> Strike 1 (WARN), Strike 2 (UPLOAD_COOLDOWN), Strike 3 (SESSION_LOCKED)
    const makeSpamUpload = () =>
      createMockReq(
        { 'content-type': 'application/json', authorization: 'Bearer jwt-s3-bypass-13' },
        {
          fileBase64: VALID_PNG_BYTES.toString('base64'),
          attachmentType: 'BANK_RECEIPT',
        },
      );

    await ctrl.uploadSessionAttachment('sess-s3-bypass-13', makeSpamUpload(), createCaptureRes().res);
    await ctrl.uploadSessionAttachment('sess-s3-bypass-13', makeSpamUpload(), createCaptureRes().res);

    // During UPLOAD_COOLDOWN (strike 2), normal SEND_MESSAGE is STILL ALLOWED!
    const cooldownChatCap = createCaptureRes();
    await ctrl.sendMessage(
      'sess-s3-bypass-13',
      { message: 'Em ơi anh gửi nhầm ảnh, cho anh hỏi chính sách đổi trả nhé' },
      createMockReq({ authorization: 'Bearer jwt-s3-bypass-13' }),
      cooldownChatCap.res,
    );
    expect(cooldownChatCap.getStatus()).toBe(HttpStatus.OK);
    expect(mcpSendSpy).toHaveBeenCalledTimes(2);

    // Advance past cooldown window -> Strike 3 triggers SESSION_LOCKED!
    vi.advanceTimersByTime((DEFAULT_CHAT_ABUSE_COOLDOWN_SEC + 5) * 1000);
    const lockUploadCap = createCaptureRes();
    await ctrl.uploadSessionAttachment('sess-s3-bypass-13', makeSpamUpload(), lockUploadCap.res);
    expect(lockUploadCap.getStatus()).toBe(HttpStatus.CREATED);
    const lockSnap = (
      lockUploadCap.getBody() as { data: { abuseStrikeSnapshot: AbuseStrikeSnapshot } }
    ).data.abuseStrikeSnapshot;
    expect(lockSnap.restrictionLevel).toBe(AbuseRestrictionLevel.SESSION_LOCKED);

    // Now attempting frustrated escape hatch message MUST be blocked at BFF 429 CHAT_ABUSE_SESSION_LOCKED (0 MCP calls!)
    mcpSendSpy.mockClear();
    const callsCountBeforeBlockedSend = calls.length;
    let blockedErr: HttpException | null = null;
    try {
      await ctrl.sendMessage(
        'sess-s3-bypass-13',
        { message: 'Cho tôi gặp quản lý ngay!' },
        createMockReq({ authorization: 'Bearer jwt-s3-bypass-13' }),
        createCaptureRes().res,
      );
    } catch (err) {
      blockedErr = err as HttpException;
    }

    expect(blockedErr).toBeInstanceOf(HttpException);
    expect(blockedErr?.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    const errResponse = blockedErr?.getResponse() as {
      code: string;
      error: { code: string; message: string; details: { abuseStrikeSnapshot: AbuseStrikeSnapshot } };
    };
    expect(errResponse.code).toBe('CHAT_ABUSE_SESSION_LOCKED');
    expect(errResponse.error.code).toBe('CHAT_ABUSE_SESSION_LOCKED');
    expect(errResponse.error.message).toContain('tạm khóa');
    expect(errResponse.error.details.abuseStrikeSnapshot.restrictionLevel).toBe(
      AbuseRestrictionLevel.SESSION_LOCKED,
    );
    expect(mcpSendSpy).not.toHaveBeenCalled();
    expect(calls.length).toBe(callsCountBeforeBlockedSend);
  });

  // ==========================================================================
  // Stage-3 Scenario 4: Guest WITHOUT OTP texting #ORD-2026-8821 in WAITING_EVIDENCE
  // ==========================================================================
  it('14. Guest Follow-Up WITHOUT OTP: texting #ORD-2026-8821 on WAITING_EVIDENCE receipt yields UNVERIFIED_ORDER_OWNERSHIP / GUEST_OTP_REQUIRED_FOR_ORDER with expectedOrderTotalVnd===null and 0 ERP calls', async () => {
    const guestSessionId = 'guest-s3-no-otp-14';
    const priorExtraction = makeReceiptExtraction({
      extractedAmountVnd: 1_450_000,
      extractedOrderCode: null,
      transactionRef: 'FT26350400014',
      bankOrWalletName: 'Vietcombank',
      receiverNameHint: 'CONG TY TRYVIBE ATELIER',
      receiverAccountLast4: '8899',
      missingRequiredFields: [ReceiptMissingRequiredField.ORDER_OR_TX_REF],
    });

    const { ctrl, calls } = buildTestHarness({
      configOverrides: { merchantReceiverAccountLast4Allowlist: ['8899'] },
      user: null,
      proxyHandler: async (opts) => {
        if (
          opts.method === 'GET' &&
          opts.url.includes('/internal/chatbot/storefront/sessions/sess-s3-guest-no-otp-14')
        ) {
          return okJson({
            success: true,
            data: {
              session: {
                id: 'sess-s3-guest-no-otp-14',
                status: ChatSessionStatus.WAITING_EVIDENCE,
                abuseRestrictionLevel: AbuseRestrictionLevel.NONE,
                evidenceClarificationTurns: 1,
              },
              attachments: [
                {
                  id: 'att-guest-ambig-14',
                  sessionId: 'sess-s3-guest-no-otp-14',
                  attachmentType: 'BANK_RECEIPT',
                  forensicsVerdict: ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT,
                  exifSuspicious: false,
                  duplicateOfAttachmentId: null,
                  ocrExtracted: {
                    detectedAmountVnd: 1_450_000,
                    detectedOrderCode: null,
                    detectedBankName: 'Vietcombank',
                    detectedTxRef: 'FT26350400014',
                    maskedAccountHints: ['****8899'],
                  },
                  receiptExtraction: priorExtraction,
                  createdAt: '2026-12-18T17:00:00.000Z',
                },
              ],
              messages: [],
            },
          });
        }
        if (
          opts.method === 'POST' &&
          opts.url.includes('/internal/chatbot/storefront/sessions/sess-s3-guest-no-otp-14/messages')
        ) {
          return okJson({
            success: true,
            data: {
              session: {
                id: 'sess-s3-guest-no-otp-14',
                status: ChatSessionStatus.WAITING_EVIDENCE,
                aiMuted: false,
                evidenceClarificationTurns: 2,
                abuseRestrictionLevel: AbuseRestrictionLevel.NONE,
              },
              assistantMessage: {
                id: 'msg-ai-otp-14',
                contentRedacted:
                  'Để bảo mật thông tin đơn hàng, quý khách vui lòng xác thực mã OTP 6 số của đơn hàng trước khi đối soát biên lai (lượt xác minh 2/3).',
              },
            },
          });
        }
        return okJson({ success: true, data: {} });
      },
    });

    const cap = createCaptureRes();
    await ctrl.sendMessage(
      'sess-s3-guest-no-otp-14',
      { message: 'Mã đơn của tôi là #ORD-2026-8821' },
      createMockReq({ 'x-guest-session-id': guestSessionId }),
      cap.res,
    );

    expect(cap.getStatus()).toBe(HttpStatus.OK);

    // CRITICAL ZERO-IDOR: 0 ERP / OMS / Payment calls for unverified guest!
    expect(calls.some((c) => c.url.includes('/v1/orders/'))).toBe(false);
    expect(calls.some((c) => c.url.includes('/v1/payments/'))).toBe(false);

    const postMsgCall = calls.find(
      (c) =>
        c.method === 'POST' &&
        c.url.includes('/internal/chatbot/storefront/sessions/sess-s3-guest-no-otp-14/messages'),
    );
    expect(postMsgCall).toBeDefined();

    const forwardedBody = postMsgCall?.body as Record<string, unknown>;
    expect(forwardedBody.erpContext).toBeUndefined();
    expect(forwardedBody.orderTotalVnd).toBeUndefined();

    const parsedRecon = FollowUpReceiptReconciliationSchema.safeParse(
      forwardedBody.followUpReceiptReconciliation,
    );
    expect(parsedRecon.success).toBe(true);
    expect(forwardedBody.followUpReceiptReconciliation).toMatchObject({
      attachmentId: 'att-guest-ambig-14',
      finalVerdict: ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT,
      suppressAdminEscalation: true,
      closeSessionAsAbuse: false,
      extractedOrderCode: 'ORD-2026-8821',
      erpReceiptCrossCheck: expect.objectContaining({
        matchedOrderCode: null,
        expectedOrderTotalVnd: null,
        extractedAmountVnd: 1_450_000,
        amountDeltaVnd: null,
        orderStatus: null,
        receiverVerified: true,
        matchStatus: ErpReceiptCrossCheckMatchStatus.UNVERIFIED_ORDER_OWNERSHIP,
        reasonCode: 'GUEST_OTP_REQUIRED_FOR_ORDER',
      }),
    });
  });

  // ==========================================================================
  // Stage-3 Scenario 5: Guest WITH verified x-guest-order-token texting #ORD-2026-8821
  // ==========================================================================
  it('15. Guest Follow-Up WITH verified x-guest-order-token: reconciles #ORD-2026-8821 to VERIFIED_RECEIPT_MATCH / EXACT_MATCH via internal einvoice-payload', async () => {
    const guestSessionId = 'guest-s3-verified-otp-15';
    const sessionId = 'sess-s3-guest-otp-15';
    const priorExtraction = makeReceiptExtraction({
      extractedAmountVnd: 1_450_000,
      extractedOrderCode: null,
      transactionRef: 'FT26350500015',
      bankOrWalletName: 'Vietcombank',
      receiverNameHint: 'CONG TY TRYVIBE ATELIER',
      receiverAccountLast4: '8899',
      missingRequiredFields: [ReceiptMissingRequiredField.ORDER_OR_TX_REF],
    });

    const { ctrl, calls, tokenSvc } = buildTestHarness({
      configOverrides: { merchantReceiverAccountLast4Allowlist: ['8899'] },
      user: null,
      proxyHandler: async (opts) => {
        if (
          opts.method === 'GET' &&
          opts.url.includes(`/internal/chatbot/storefront/sessions/${sessionId}`)
        ) {
          return okJson({
            success: true,
            data: {
              session: {
                id: sessionId,
                status: ChatSessionStatus.WAITING_EVIDENCE,
                abuseRestrictionLevel: AbuseRestrictionLevel.NONE,
                evidenceClarificationTurns: 1,
              },
              attachments: [
                {
                  id: 'att-guest-ambig-15',
                  sessionId,
                  attachmentType: 'BANK_RECEIPT',
                  forensicsVerdict: ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT,
                  exifSuspicious: false,
                  duplicateOfAttachmentId: null,
                  ocrExtracted: {
                    detectedAmountVnd: 1_450_000,
                    detectedOrderCode: null,
                    detectedBankName: 'Vietcombank',
                    detectedTxRef: 'FT26350500015',
                    maskedAccountHints: ['****8899'],
                  },
                  receiptExtraction: priorExtraction,
                  createdAt: '2026-12-18T17:10:00.000Z',
                },
              ],
              messages: [],
            },
          });
        }
        if (opts.url.includes('/v1/orders/internal/ORD-2026-8821/einvoice-payload')) {
          return okJson({
            success: true,
            data: {
              orderCode: 'ORD-2026-8821',
              status: 'CANCELLED',
              grandTotalVnd: 1_450_000,
              createdAt: '2026-12-18T08:00:00.000Z',
            },
          });
        }
        if (opts.url.includes('/v1/payments/sepay/status/ORD-2026-8821')) {
          return okJson({ success: true, data: { paid: false, status: 'UNPAID' } });
        }
        if (opts.url.includes('/v1/payments/transactions/ORD-2026-8821')) {
          return okJson({ success: true, data: [] });
        }
        if (
          opts.method === 'POST' &&
          opts.url.includes(`/internal/chatbot/storefront/sessions/${sessionId}/messages`)
        ) {
          return okJson({
            success: true,
            data: {
              session: {
                id: sessionId,
                status: ChatSessionStatus.ESCALATED_TO_HUMAN,
                aiMuted: true,
                receiptVerificationOutcome: ReceiptVerificationOutcome.VERIFIED_MATCH,
                abuseRestrictionLevel: AbuseRestrictionLevel.NONE,
              },
              assistantMessage: {
                id: 'msg-ai-verified-15',
                contentRedacted:
                  'Đã đối soát khớp biên lai 1.450.000₫ với đơn #ORD-2026-8821 và chuyển chuyên viên.',
              },
            },
          });
        }
        return okJson({ success: true, data: {} });
      },
    });

    const { token } = tokenSvc.issue({
      guestSessionId,
      sessionId,
      orderCode: 'ORD-2026-8821',
      maskedEmail: 'g***@example.com',
    });

    const cap = createCaptureRes();
    await ctrl.sendMessage(
      sessionId,
      { message: 'Đã xác thực OTP rồi, mã đơn là #ORD-2026-8821' },
      createMockReq({
        'x-guest-session-id': signGuestSessionId(
          guestSessionId,
          'test-guest-order-hmac-secret-2026',
        ),
        [HTTP_HEADERS.GUEST_ORDER_TOKEN]: token,
      }),
      cap.res,
    );

    expect(cap.getStatus()).toBe(HttpStatus.OK);

    const postMsgCall = calls.find(
      (c) =>
        c.method === 'POST' &&
        c.url.includes(`/internal/chatbot/storefront/sessions/${sessionId}/messages`),
    );
    expect(postMsgCall).toBeDefined();
    expect(postMsgCall?.extraHeaders?.[HTTP_HEADERS.VERIFIED_ORDER_CODE]).toBe('ORD-2026-8821');
    expect(postMsgCall?.extraHeaders?.[HTTP_HEADERS.GUEST_ORDER_TOKEN]).toBe(token);

    const forwardedBody = postMsgCall?.body as Record<string, unknown>;
    expect(forwardedBody.orderCode).toBe('ORD-2026-8821');
    expect(forwardedBody.orderTotalVnd).toBe(1_450_000);
    expect(forwardedBody.erpContext).toMatchObject({
      orderCode: 'ORD-2026-8821',
      orderTotalVnd: 1_450_000,
      orderStatus: 'CANCELLED',
      verifiedBy: 'GUEST_OTP_TOKEN',
    });

    const parsedRecon = FollowUpReceiptReconciliationSchema.safeParse(
      forwardedBody.followUpReceiptReconciliation,
    );
    expect(parsedRecon.success).toBe(true);
    expect(forwardedBody.followUpReceiptReconciliation).toMatchObject({
      attachmentId: 'att-guest-ambig-15',
      finalVerdict: ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH,
      suppressAdminEscalation: false,
      closeSessionAsAbuse: false,
      extractedOrderCode: 'ORD-2026-8821',
      erpReceiptCrossCheck: expect.objectContaining({
        matchedOrderCode: 'ORD-2026-8821',
        expectedOrderTotalVnd: 1_450_000,
        extractedAmountVnd: 1_450_000,
        amountDeltaVnd: 0,
        orderStatus: 'CANCELLED',
        receiverVerified: true,
        matchStatus: ErpReceiptCrossCheckMatchStatus.EXACT_MATCH,
        reasonCode: 'VERIFIED_EXACT_MATCH',
      }),
    });

    // Only 1 einvoice-payload lookup (no duplicate upstream ERP lookup)
    expect(
      calls.filter((c) => c.url.includes('/v1/orders/internal/ORD-2026-8821/einvoice-payload')),
    ).toHaveLength(1);
  });

  // ==========================================================================
  // Stage-3 Scenario 6: Fallback Broadcast (!alreadyBroadcasted) respects legitimate
  //                     MCP turn-3 ESCALATED_TO_HUMAN when abuseRestrictionLevel === NONE
  // ==========================================================================
  it('16. Fallback broadcast (!alreadyBroadcasted) respects legitimate MCP ESCALATED_TO_HUMAN (turn-3 MANUAL_VERIFY_NEEDED, abuse===NONE) instead of downgrading to WAITING_EVIDENCE', async () => {
    const customer = makeCustomer('cust-fallback-esc-16');
    const ambigExtraction = makeReceiptExtraction({
      extractedOrderCode: null,
      transactionRef: 'FT26350600016',
      missingRequiredFields: [ReceiptMissingRequiredField.ORDER_OR_TX_REF],
    });

    const { ctrl, io } = buildTestHarness({
      user: customer,
      proxyHandler: async (opts) => {
        if (opts.url.includes('/access-check')) return defaultAccessCheckResponse(customer.sub);
        if (opts.url.includes('/internal/forensics/receipt')) {
          return okJson({
            success: true,
            data: {
              minioObjectKey: (opts.body as Record<string, unknown>).storeObjectKey,
              forensicsVerdict: ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT,
              ocrMode: 'RAPIDOCR_ONNX_CPU',
              ocrExtracted: {
                detectedAmountVnd: 1_450_000,
                detectedOrderCode: null,
                detectedBankName: 'Vietcombank',
                detectedTxRef: 'FT26350600016',
                maskedAccountHints: [],
              },
              receiptExtraction: ambigExtraction,
            },
          });
        }
        if (opts.method === 'POST' && opts.url.includes('/attachments')) {
          return okJson(
            {
              success: true,
              data: {
                attachment: {
                  id: 'att-turn3-esc-16',
                  imageUrl: 'raw',
                  forensicsVerdict: ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT,
                  receiptExtraction: ambigExtraction,
                },
                message: {
                  id: 'msg-turn3-esc-16',
                  senderType: 'USER',
                  contentRedacted: 'Biên lai lượt 3',
                },
                session: {
                  id: 'sess-turn3-esc-16',
                  status: ChatSessionStatus.ESCALATED_TO_HUMAN,
                  aiMuted: true,
                  abuseRestrictionLevel: AbuseRestrictionLevel.NONE,
                  receiptVerificationOutcome: ReceiptVerificationOutcome.MANUAL_VERIFY_NEEDED,
                },
                status: ChatSessionStatus.ESCALATED_TO_HUMAN,
                autoEscalated: true,
                realtimeBroadcasted: false,
              },
            },
            201,
          );
        }
        return okJson({ success: true, data: {} });
      },
    });

    const cap = createCaptureRes();
    await ctrl.uploadSessionAttachment(
      'sess-turn3-esc-16',
      createMockReq(
        { 'content-type': 'application/json', authorization: 'Bearer jwt-fallback-esc-16' },
        {
          fileBase64: VALID_PNG_BYTES.toString('base64'),
          attachmentType: 'BANK_RECEIPT',
        },
      ),
      cap.res,
    );

    expect(cap.getStatus()).toBe(HttpStatus.CREATED);
    const msgEmit = io.emitted.find((e) => e.event === CHAT_SOCKET_EVENTS.MESSAGE);
    expect(msgEmit).toBeDefined();
    expect((msgEmit?.data as Record<string, unknown>).status).toBe(
      ChatSessionStatus.ESCALATED_TO_HUMAN,
    );
    expect((msgEmit?.data as Record<string, unknown>).aiMuted).toBe(true);
    expect(msgEmit?.rooms).toContain(CHAT_ADMIN_QUEUE_ROOM);
    expect(io.emitted.some((e) => e.event === CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED)).toBe(true);
  });
});
