import 'reflect-metadata';
import { HttpException, HttpStatus, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CHAT_ADMIN_QUEUE_ROOM,
  CHAT_SOCKET_EVENTS,
  ChatChannel,
  ChatImageProofCategory,
  ChatSessionStatus,
  getChatSessionRoom,
  isAuthGateWhitelistedPath,
  ReceiptForensicsVerdict,
  ReceiptType,
  Role,
  ROLE_PERMISSIONS,
  type JwtAccessPayload,
} from '@atelier/contracts';
import type { Request, Response } from 'express';
import type { Server, Socket } from 'socket.io';
import { AdminBffController } from '../admin/admin-bff.controller';
import {
  AdminStage9aChatbotController,
  projectChatProofAndOrderByRole,
} from '../admin/admin-stage9a-chatbot.controller';
import type { CacheInvalidationService } from '../common/cache-invalidation.service';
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
  recordChatEventForReplay,
  RootRealtimeGateway,
} from '../realtime/realtime.gateway';
import { OrderProofVerificationService } from '../storefront/order-proof-verification.service';
import { ReceiptErpCrossCheckService } from '../storefront/receipt-erp-crosscheck.service';
import {
  CustomerStage7TaxController,
  StorefrontStage7TaxController,
} from '../storefront/storefront-stage7-tax.controller';
import { StorefrontStage9aChatController } from '../storefront/storefront-stage9a-chat.controller';
import type { AuditLoggerService } from './audit-logger.service';
import type { AuthenticatedRequest } from './auth-types';
import { AdminPortalGuard } from './guards';
import { GuestOrderTokenService } from './guest-order-token.service';
import type { JwtVerifierService } from './jwt-verifier.service';
import { ProgressiveAbuseGuardService } from './progressive-abuse-guard.service';

const VALID_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const CRISP_ORIGINAL_WEBP_BYTES = Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 ', 'binary');
const SAMPLE_PDF_BYTES = Buffer.from('%PDF-1.4\n%TRYVIBE FASHION STORE UNICODE PDF\n%%EOF\n', 'binary');

const FORBIDDEN_LAYER5_COST_KEY_RE =
  /wac|cogs|landed_?cost|gross_?margin|margin_?pct|margin_?vnd|cost_?price|unit_?cost|gateway_?fee|net_?settled|profit_?vnd|gianhap|gia_nhap/i;

const FORBIDDEN_STORAGE_KEY_RE =
  /^(?:originalPrivateObjectKey|original_private_object_key|originalPrivateBucket|original_private_bucket|minioObjectKey|minio_object_key|minioBucket|minio_bucket)$/i;

function findMatchingKeys(value: unknown, pattern: RegExp, path = ''): string[] {
  if (value === null || value === undefined || typeof value !== 'object') {
    return [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item, idx) => findMatchingKeys(item, pattern, `${path}[${idx}]`));
  }
  const hits: string[] = [];
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const nextPath = path ? `${path}.${key}` : key;
    if (pattern.test(key)) {
      hits.push(nextPath);
    }
    hits.push(...findMatchingKeys(entry, pattern, nextPath));
  }
  return hits;
}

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
  let contentType: string | null = null;
  const headers: Record<string, string> = {};

  const res = {
    setHeader: vi.fn((key: string, val: unknown) => {
      headers[key.toLowerCase()] = String(val);
      if (key.toLowerCase() === 'content-type') {
        contentType = String(val);
      }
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
    getContentType: () => contentType ?? headers['content-type'] ?? null,
  };
}

function createMockReq(
  headers: Record<string, string> = {},
  body?: unknown,
  ip = '127.0.0.1',
): AuthenticatedRequest {
  return {
    headers: { 'user-agent': 'TryVibe-DualTier-Spec/1.0', ...headers },
    body,
    ip,
    socket: { remoteAddress: ip },
  } as unknown as AuthenticatedRequest;
}

function createStatefulRedis(): BffRedisService {
  const entries = new Map<string, string>();
  const counters = new Map<string, number>();

  return {
    getSafe: vi.fn(async (key: string) => entries.get(key) ?? null),
    setSafe: vi.fn(async (key: string, value: string) => {
      entries.set(key, value);
      return true;
    }),
    delSafe: vi.fn(async (...keys: string[]) => {
      let deleted = 0;
      for (const k of keys) {
        if (entries.delete(k)) deleted += 1;
        counters.delete(k);
      }
      return deleted;
    }),
    incrWithTtlSafe: vi.fn(async (key: string, ttlSeconds: number) => {
      const next = (counters.get(key) ?? 0) + 1;
      counters.set(key, next);
      return { count: next, ttlSeconds };
    }),
    incrByWithTtlSafe: vi.fn(async (key: string, delta: number) => {
      const next = (counters.get(key) ?? 0) + Math.trunc(delta);
      counters.set(key, next);
      return next;
    }),
    setNxWithTtlSafe: vi.fn(async (key: string, value: string) => {
      if (entries.has(key)) return false;
      entries.set(key, value);
      return true;
    }),
    getTtlSecondsSafe: vi.fn(async () => -2),
    pushReplayEventSafe: vi.fn(async () => false),
    getReplayEventsSafe: vi.fn(async () => []),
    delByPatternSafe: vi.fn(async () => 0),
    ping: vi.fn(async () => true),
    isConnected: vi.fn(() => true),
  } as unknown as BffRedisService;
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

function okBinary(
  buffer: Buffer,
  contentType: string,
  contentDisposition?: string,
): ProxyResponseResult {
  return {
    status: 200,
    ok: true,
    body: buffer,
    rawBuffer: buffer,
    rawText: '',
    contentType,
    ...(contentDisposition ? { contentDisposition } : {}),
    setCookies: [],
  };
}

function createStubProxy(
  handler: (opts: ProxyRequestOptions) => Promise<ProxyResponseResult> | ProxyResponseResult,
) {
  const calls: ProxyRequestOptions[] = [];
  const proxy = {
    extractClientIp: vi.fn(() => '127.0.0.1'),
    request: vi.fn(async (opts: ProxyRequestOptions) => {
      calls.push(opts);
      return handler(opts);
    }),
    sendProxyResponse: vi.fn(
      (res: Response, upstream: ProxyResponseResult, transform?: (p: unknown) => unknown) => {
        if (upstream.contentType) {
          res.type(upstream.contentType);
        }
        if (upstream.contentDisposition) {
          res.setHeader('Content-Disposition', upstream.contentDisposition);
        }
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

describe('Stage 4 & 5 DoD 2, DoD 4 & DoD 6 — Retail Receipts & Dual-Tier Order Proof RBAC Projection', () => {
  afterEach(() => {
    clearChatReplayMemoryForTests();
    vi.restoreAllMocks();
  });

  // ==========================================================================
  // DoD 2: Customer Receipt Endpoints, Sanitized Snapshot & Cross-Customer 403/404
  // ==========================================================================

  it('DoD 2: owner downloads Bien-lai-TryVibe-<receiptNumber>.pdf and receives sanitized receipt snapshot; non-owners get hard 403/404', async () => {
    const config = createMockConfig();
    const owner = makeUser(Role.CUSTOMER, { sub: 'cust-owner-01', mfaVerified: false });
    const attacker = makeUser(Role.CUSTOMER, { sub: 'cust-attacker-99', mfaVerified: false });

    const { proxy, calls } = createStubProxy(async (opts) => {
      if (opts.url.endsWith('/v1/orders/ORD-2026-000188')) {
        const callerId = opts.extraHeaders?.['x-user-id'];
        if (callerId === attacker.sub) {
          return okJson(
            {
              success: true,
              // Even if upstream returned order JSON, owner check user_id !== attacker.sub MUST return 403!
              data: {
                id: 'ord-188',
                orderCode: 'ORD-2026-000188',
                user_id: owner.sub,
                vatInvoiceRequested: false,
                vatRequestDeadlineAt: '2026-12-21T10:00:00.000Z',
              },
            },
            200,
          );
        }
        return okJson({
          success: true,
          data: {
            id: 'ord-188',
            orderCode: 'ORD-2026-000188',
            userId: owner.sub,
            vatInvoiceRequested: true,
            vatRequestDeadlineAt: '2026-12-21T10:00:00.000Z',
          },
        });
      }
      if (opts.url.endsWith('/v1/orders/ORD-NOT-FOUND')) {
        return okJson(
          { success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } },
          404,
        );
      }
      if (opts.url.endsWith('/v1/receipts/by-order/ORD-2026-000188')) {
        return okJson({
          success: true,
          data: [
            {
              id: '550e8400-e29b-41d4-a716-446655440188',
              receiptNumber: 'BL-2026-000188',
              orderId: 'ord-188',
              orderCode: 'ORD-2026-000188',
              receiptType: ReceiptType.PAYMENT,
              amountVnd: 2_850_000,
              paymentMethod: 'VIETQR',
              paidAt: '2026-12-20T09:00:00.000Z',
              verificationShortCode: 'TV-HMAC-9A8B7-4C3D-2026',
              cashierDisplayName: 'Hệ thống TryVibe Online',
              publicVerifyToken:
                '550e8400-e29b-41d4-a716-446655440188.aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899',
              // Synthetic Layer-5 keys that MUST be stripped from customer response
              weightedAvgCostVnd: 920_000,
              cogsTotalVnd: 920_000,
              grossMarginVnd: 1_930_000,
              snapshot: {
                brandDisplayName: 'TRYVIBE FASHION STORE',
                orderCode: 'ORD-2026-000188',
                receiptNumber: 'BL-2026-000188',
                buyerName: 'Nguyễn Minh Anh',
                buyerPhone: '0901234345',
                buyerAddress: 'Số 18 Đường Đồng Khởi, Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
                grandTotalVnd: 2_850_000,
                cost_price_vnd: 920_000,
                supplierName: 'Xưởng Lụa Nội Bộ',
                items: [
                  {
                    skuCode: 'TV-SILK-M',
                    productName: 'Đầm Lụa Mulberry TryVibe',
                    qty: 1,
                    unitPriceVnd: 2_850_000,
                    lineTotalVnd: 2_850_000,
                  },
                ],
              },
            },
          ],
        });
      }
      if (opts.url.endsWith('/v1/einvoices/by-order/ORD-2026-000188')) {
        return okJson({ success: true, data: [] });
      }
      if (opts.url.endsWith('/v1/receipts/550e8400-e29b-41d4-a716-446655440188/pdf')) {
        return okBinary(SAMPLE_PDF_BYTES, 'application/pdf');
      }
      return okJson({ success: false }, 404);
    });

    const ctrl = new CustomerStage7TaxController(config, proxy);

    // 1. Cross-customer trying to read receipts or download PDF -> hard 403 Forbidden, ZERO payment-promo calls
    const attackerListCap = createCaptureRes();
    await ctrl.listMyOrderReceipts(
      'ORD-2026-000188',
      createMockReq(),
      attackerListCap.res,
      attacker,
    );
    expect(attackerListCap.getStatus()).toBe(HttpStatus.FORBIDDEN);

    const attackerPdfCap = createCaptureRes();
    await ctrl.downloadMyOrderReceiptPdfByNumber(
      'ORD-2026-000188',
      'BL-2026-000188',
      createMockReq(),
      attackerPdfCap.res,
      attacker,
    );
    expect(attackerPdfCap.getStatus()).toBe(HttpStatus.FORBIDDEN);
    expect(calls.some((c) => c.url.includes('/v1/receipts/'))).toBe(false);

    // 2. Non-existent order -> 404 Not Found
    const notFoundCap = createCaptureRes();
    await ctrl.downloadMyOrderReceiptPdfByNumber(
      'ORD-NOT-FOUND',
      'BL-2026-000188',
      createMockReq(),
      notFoundCap.res,
      owner,
    );
    expect(notFoundCap.getStatus()).toBe(HttpStatus.NOT_FOUND);

    // 3. Owner gets `{ receipts, einvoices, vatInvoiceRequested, vatRequestDeadlineAt }` + full sanitized snapshot
    const ownerListCap = createCaptureRes();
    await ctrl.listMyOrderReceipts('ORD-2026-000188', createMockReq(), ownerListCap.res, owner);
    expect(ownerListCap.getStatus()).toBe(HttpStatus.OK);
    const listEnvelope = ownerListCap.getBody() as {
      success: boolean;
      data: {
        receipts: Array<Record<string, unknown>>;
        items: Array<Record<string, unknown>>;
        einvoices: unknown[];
        vatInvoiceRequested: boolean;
        vatRequestDeadlineAt: string | null;
      };
    };
    expect(listEnvelope.success).toBe(true);
    expect(listEnvelope.data.vatInvoiceRequested).toBe(true);
    expect(listEnvelope.data.vatRequestDeadlineAt).toBe('2026-12-21T10:00:00.000Z');
    expect(listEnvelope.data.receipts).toHaveLength(1);
    expect(listEnvelope.data.items).toHaveLength(1);
    const firstReceipt = listEnvelope.data.receipts[0]!;
    expect(firstReceipt.receiptNumber).toBe('BL-2026-000188');
    expect((firstReceipt.snapshot as Record<string, unknown>)?.brandDisplayName).toBe(
      'TRYVIBE FASHION STORE',
    );
    expect((firstReceipt.snapshot as Record<string, unknown>)?.supplierName).toBeUndefined();
    expect(findMatchingKeys(ownerListCap.getBody(), FORBIDDEN_LAYER5_COST_KEY_RE)).toEqual([]);

    // 4. Owner downloads PDF by receiptNumber -> `Bien-lai-TryVibe-BL-2026-000188.pdf`
    const ownerPdfCap = createCaptureRes();
    await ctrl.downloadMyOrderReceiptPdfByNumber(
      'ORD-2026-000188',
      'BL-2026-000188',
      createMockReq(),
      ownerPdfCap.res,
      owner,
    );
    expect(ownerPdfCap.getStatus()).toBe(HttpStatus.OK);
    expect(ownerPdfCap.getContentType()).toBe('application/pdf');
    expect(ownerPdfCap.getHeaders()['content-disposition']).toBe(
      'attachment; filename="Bien-lai-TryVibe-BL-2026-000188.pdf"',
    );
    expect(Buffer.isBuffer(ownerPdfCap.getBody())).toBe(true);

    // 5. Cross-order receiptNumber probe by owner -> 404 Not Found
    const foreignReceiptCap = createCaptureRes();
    await ctrl.downloadMyOrderReceiptPdfByNumber(
      'ORD-2026-000188',
      'BL-2026-999999',
      createMockReq(),
      foreignReceiptCap.res,
      owner,
    );
    expect(foreignReceiptCap.getStatus()).toBe(HttpStatus.NOT_FOUND);
  });

  // ==========================================================================
  // DoD 4: Public `/bien-lai/<valid_token>` 200 OK (Middle-Masked Phone) vs 1-Char Tamper 400
  // ==========================================================================

  it('DoD 4: unauthenticated public verify returns 200 OK with 090****345 & street-masked address (whitelisted from 90s Auth Gate), while any 1-char mutation returns 400 Bad Request', async () => {
    const config = createMockConfig();
    const validToken =
      '550e8400-e29b-41d4-a716-446655440188.9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c5b4a39281706f5e4d3c2b1a0';
    const tamperedLastChar = `${validToken.slice(0, -1)}1`;
    const tamperedFirstChar = `4${validToken.slice(1)}`;

    // Confirm 90s Auth Gate public whitelist covers /bien-lai/<token> and /tra-cuu-don-hang
    expect(isAuthGateWhitelistedPath(`/bien-lai/${validToken}`)).toBe(true);
    expect(isAuthGateWhitelistedPath('/tra-cuu-don-hang')).toBe(true);

    const { proxy } = createStubProxy(async (opts) => {
      if (opts.url.endsWith(`/v1/receipts/verify/${encodeURIComponent(validToken)}`)) {
        return okJson({
          success: true,
          data: {
            valid: true,
            signatureVerified: true,
            receiptNumber: 'BL-2026-000188',
            receiptType: ReceiptType.PAYMENT,
            orderCode: 'ORD-2026-000188',
            verificationShortCode: 'TV-HMAC-9A8B7-4C3D-2026',
            cashierDisplayName: 'Hệ thống TryVibe Online',
            amountVnd: 2_850_000,
            paymentMethod: 'VIETQR',
            paidAt: '2026-12-20T09:00:00.000Z',
            sellerName: 'CÔNG TY TNHH THỜI TRANG TRYVIBE FASHION STORE',
            sellerTaxCode: '0109998888',
            sellerAddress: '88 Đồng Khởi, Quận 1, TP. Hồ Chí Minh',
            // Even if upstream included raw phone/address, BFF enforces middle-masked phone & street-masked address!
            phone: '0901234345',
            shippingAddress: 'Số 18 Đường Đồng Khởi, Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
            weightedAvgCostVnd: 920_000,
            verifiedAt: '2026-12-20T09:10:00.000Z',
          },
        });
      }
      if (opts.url.includes('/v1/receipts/verify/')) {
        return okJson(
          {
            success: false,
            error: {
              code: 'PAYMENT_SIGNATURE_INVALID',
              message: 'Chữ ký số HMAC-SHA256 không khớp.',
            },
          },
          400,
        );
      }
      if (opts.url.includes('/v1/orders/public/lookup') && opts.url.includes('0901234345')) {
        return okJson({
          success: true,
          data: { orderCode: 'ORD-2026-000188', status: 'CONFIRMED' },
        });
      }
      if (opts.url.endsWith('/v1/receipts/by-order/ORD-2026-000188')) {
        return okJson({
          success: true,
          data: [
            {
              id: '550e8400-e29b-41d4-a716-446655440188',
              receiptNumber: 'BL-2026-000188',
              orderCode: 'ORD-2026-000188',
              receiptType: ReceiptType.PAYMENT,
              amountVnd: 2_850_000,
              snapshot: {
                brandDisplayName: 'TRYVIBE FASHION STORE',
                buyerPhone: '0901234345',
                buyerAddress: 'Số 18 Đường Đồng Khởi, Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
                cost_price_vnd: 920_000,
              },
            },
          ],
        });
      }
      return okJson({ success: false }, 404);
    });

    const jwtVerifier = {
      verifyRequestOptional: vi.fn(async () => null),
    } as unknown as JwtVerifierService;
    const ctrl = new StorefrontStage7TaxController(config, proxy, jwtVerifier);

    // 1. Valid token -> 200 OK, middle-masked phone `090****345`, street-masked address, 0 raw PII, 0 cost fields
    const okCap = createCaptureRes();
    await ctrl.verifyPublicReceipt(validToken, createMockReq(), okCap.res);
    expect(okCap.getStatus()).toBe(HttpStatus.OK);
    const verifiedData = (okCap.getBody() as { data: Record<string, unknown> }).data;
    expect(verifiedData.valid).toBe(true);
    expect(verifiedData.maskedPhone).toBe('090****345');
    expect(verifiedData.maskedAddress).toBe('Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh');
    expect(String(verifiedData.maskedAddress)).not.toContain('Số 18');
    expect(verifiedData.phone).toBeUndefined();
    expect(verifiedData.shippingAddress).toBeUndefined();
    expect(findMatchingKeys(okCap.getBody(), FORBIDDEN_LAYER5_COST_KEY_RE)).toEqual([]);

    // 2. Any 1-char mutation (last char, first char, missing dot) -> hard 400 Bad Request
    for (const badToken of [tamperedLastChar, tamperedFirstChar, 'nodottoken123456789']) {
      const badJsonCap = createCaptureRes();
      await ctrl.verifyPublicReceipt(badToken, createMockReq(), badJsonCap.res);
      expect(badJsonCap.getStatus()).toBe(HttpStatus.BAD_REQUEST);

      const badPdfCap = createCaptureRes();
      await ctrl.downloadPublicVerifiedReceiptPdf(badToken, createMockReq(), badPdfCap.res);
      expect(badPdfCap.getStatus()).toBe(HttpStatus.BAD_REQUEST);
    }

    // 3. Verified `/tra-cuu-don-hang` lookup receipts masks phone & street address on snapshot too
    const lookupCap = createCaptureRes();
    await ctrl.listLookupReceipts(
      { orderCode: 'ORD-2026-000188', phone: '0901234345' },
      createMockReq(),
      lookupCap.res,
    );
    expect(lookupCap.getStatus()).toBe(HttpStatus.OK);
    const lookupReceipts = (
      lookupCap.getBody() as { data: { receipts: Array<{ snapshot: Record<string, unknown> }> } }
    ).data.receipts;
    expect(lookupReceipts[0]?.snapshot.buyerPhone).toBe('090****345');
    expect(lookupReceipts[0]?.snapshot.buyerAddress).toBe(
      'Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
    );
    expect(findMatchingKeys(lookupCap.getBody(), FORBIDDEN_LAYER5_COST_KEY_RE)).toEqual([]);
  });

  // ==========================================================================
  // DoD 5 & Inbound Chat Dual-Storage: `reconciliationDiffVnd === 0`, CCCD `null` Original & Storefront Key Stripping
  // ==========================================================================

  it('Inbound Chat Dual-Storage: passes storeOriginalObjectKey to :4009, computes reconciliationDiffVnd === 0 & isIncompleteOrCropped === false, forces originalPrivateObjectKey === null on SENSITIVE_ID_CARD, and strips original keys from Storefront response', async () => {
    const config = createMockConfig();
    const redis = createStatefulRedis();
    const tokenSvc = new GuestOrderTokenService(config);
    const customer = makeUser(Role.CUSTOMER, { sub: 'cust-chat-01', mfaVerified: false });
    const jwtVerifier = {
      verifyRequestOptional: vi.fn(async () => customer),
      verifyRequest: vi.fn(async () => customer),
    } as unknown as JwtVerifierService;

    let nextForensicsMode: 'RECEIPT_PROOF' | 'CCCD_180' = 'RECEIPT_PROOF';

    const { proxy, calls } = createStubProxy(async (opts) => {
      if (opts.url.includes('/access-check')) {
        return okJson({
          success: true,
          data: {
            exists: true,
            authorized: true,
            allowed: true,
            sessionId: 'sess-dual-01',
            channel: ChatChannel.STOREFRONT,
            ownerUserId: customer.sub,
          },
        });
      }
      if (opts.url.includes('/v1/orders/me')) {
        return okJson({
          success: true,
          data: [
            {
              id: 'ord-188',
              orderCode: 'ORD-2026-000188',
              userId: customer.sub,
              status: 'DELIVERED',
              paymentStatus: 'PAID',
              grandTotalVnd: 2_850_000,
              paidAmountVnd: 2_850_000,
              paidAt: '2026-12-18T09:00:00.000Z',
              deliveredAt: '2026-12-19T09:00:00.000Z',
              items: [
                {
                  id: 'oi-1',
                  productName: 'Đầm Lụa Mulberry TryVibe',
                  skuCode: 'TV-SILK-M',
                  qty: 1,
                  unitPriceVnd: 2_850_000,
                  isReturnable: true,
                },
              ],
            },
          ],
        });
      }
      if (opts.url.includes('/v1/orders/ORD-2026-000188/rma')) {
        return okJson({ success: true, data: [] });
      }
      if (opts.url.includes('/v1/orders/ORD-2026-000188')) {
        return okJson({
          success: true,
          data: {
            orderCode: 'ORD-2026-000188',
            userId: customer.sub,
            status: 'DELIVERED',
            paymentStatus: 'PAID',
            grandTotalVnd: 2_850_000,
            paidAmountVnd: 2_850_000,
          },
        });
      }
      if (opts.url.includes('/v1/receipts/by-order/ORD-2026-000188')) {
        return okJson({
          success: true,
          data: [
            {
              id: 'rcpt-188',
              receiptNumber: 'BL-2026-000188',
              orderCode: 'ORD-2026-000188',
              receiptType: 'PAYMENT',
              amountVnd: 2_850_000,
            },
          ],
        });
      }
      if (opts.url.includes('/internal/media/chat-sanitize')) {
        return okJson({
          success: true,
          data: {
            sanitizedImageBase64: VALID_PNG_BYTES.toString('base64'),
            mimeType: 'image/png',
            imageCategory:
              nextForensicsMode === 'CCCD_180'
                ? ChatImageProofCategory.SENSITIVE_ID_CARD
                : ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF,
            piiRedacted: nextForensicsMode === 'CCCD_180',
            detectedRotationDeg: nextForensicsMode === 'CCCD_180' ? 180 : 0,
            detectedQrPayloads: [],
            receiptVerifyTokens:
              nextForensicsMode === 'RECEIPT_PROOF'
                ? ['550e8400-e29b-41d4-a716-446655440188.9f8e7d6c5b4a3928']
                : [],
            redactedRegions: nextForensicsMode === 'CCCD_180' ? ['CARD_SURFACE'] : [],
          },
        });
      }
      if (opts.url.includes('/internal/forensics/receipt')) {
        const body = opts.body as Record<string, unknown>;
        if (nextForensicsMode === 'CCCD_180') {
          return okJson({
            success: true,
            data: {
              minioBucket: 'atelier-private-tryon',
              minioObjectKey: body.storeObjectKey,
              // Even if an upstream bug returned an original key for CCCD, BFF MUST force it to null & delete it!
              originalPrivateObjectKey: body.storeOriginalObjectKey,
              originalPrivateBucket: 'atelier-documents',
              mimeType: 'image/png',
              byteSize: VALID_PNG_BYTES.length,
              phashHex: 'aabbccddeeff0011',
              forensicsVerdict: ReceiptForensicsVerdict.SENSITIVE_ID_REDACTED,
              imageCategory: ChatImageProofCategory.SENSITIVE_ID_CARD,
              piiRedacted: true,
              redactedRegions: ['CARD_SURFACE'],
              detectedRotationDeg: 180,
              ocrMode: 'RAPIDOCR_ONNX_CPU',
              ocrExtracted: {
                detectedAmountVnd: null,
                detectedOrderCode: null,
                detectedBankName: null,
                detectedTxRef: null,
                maskedAccountHints: [],
              },
            },
          });
        }
        return okJson({
          success: true,
          data: {
            minioBucket: 'atelier-private-tryon',
            minioObjectKey: body.storeObjectKey,
            originalPrivateObjectKey: body.storeOriginalObjectKey,
            originalPrivateBucket: 'atelier-documents',
            mimeType: 'image/png',
            byteSize: VALID_PNG_BYTES.length,
            phashHex: '1122334455667788',
            forensicsVerdict: ReceiptForensicsVerdict.CLEAN,
            imageCategory: ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF,
            piiRedacted: true,
            redactedRegions: ['PHONE', 'ADDRESS', 'BANK_ACCOUNT_PREFIX'],
            redactedFields: ['PHONE', 'ADDRESS', 'BANK_ACCOUNT_PREFIX'],
            isIncompleteOrCropped: false,
            ocrMode: 'RAPIDOCR_ONNX_CPU',
            ocrExtracted: {
              detectedAmountVnd: 2_850_000,
              detectedOrderCode: 'ORD-2026-000188',
              detectedBankName: 'Vietcombank',
              detectedTxRef: 'FT2635412345',
              maskedAccountHints: ['****1234'],
            },
            extractedReferences: {
              orderCodes: ['ORD-2026-000188'],
              compactOrderCodes: ['ORD2026000188'],
              receiptNumbers: ['BL-2026-000188'],
              compactReceiptNumbers: ['BL2026000188'],
              einvoiceNumbers: [],
              compactEinvoiceNumbers: [],
              receiptVerifyTokens: ['550e8400-e29b-41d4-a716-446655440188.9f8e7d6c5b4a3928'],
              verificationShortCodes: ['TV-HMAC-9A8B7-4C3D-2026'],
              transferContentSnippet: 'THANH TOAN ORD-2026-000188',
              extractedAmountVnd: 2_850_000,
            },
          },
        });
      }
      if (opts.method === 'DELETE' && opts.url.includes('/internal/forensics/original-proof-object')) {
        return okJson({ success: true, deleted: true });
      }
      if (opts.method === 'POST' && opts.url.includes('/internal/chat/sessions/sess-dual-01/attachments')) {
        const body = opts.body as Record<string, unknown>;
        return okJson(
          {
            success: true,
            data: {
              attachment: {
                id: String(body.attachmentId),
                sessionId: 'sess-dual-01',
                imageUrl: 'raw-internal',
                minioObjectKey: body.minioObjectKey,
                originalPrivateObjectKey: body.originalPrivateObjectKey,
                originalPrivateBucket: body.originalPrivateBucket,
                originalImageUrl: '/api/v1/admin/should-never-leak-to-storefront',
                hasOriginalProof: body.hasOriginalProof,
                imageCategory: body.imageCategory,
                isIncompleteOrCropped: body.isIncompleteOrCropped,
                reconciliationDiffVnd: body.reconciliationDiffVnd,
              },
              message: {
                id: 'msg-01',
                attachments: [
                  {
                    id: String(body.attachmentId),
                    imageUrl: 'raw-internal',
                    originalPrivateObjectKey: body.originalPrivateObjectKey,
                    originalImageUrl: '/api/v1/admin/should-never-leak-to-storefront',
                  },
                ],
              },
              realtimeBroadcasted: true,
            },
          },
          201,
        );
      }
      return okJson({ success: false }, 404);
    });

    const gw = new RealtimeGateway(config, jwtVerifier, proxy, redis);
    const rootGw = new RootRealtimeGateway(config, jwtVerifier, proxy, redis);
    const crossCheck = new ReceiptErpCrossCheckService(config, proxy, redis, tokenSvc);
    const abuseGuard = new ProgressiveAbuseGuardService(config, redis);
    const proofSvc = new OrderProofVerificationService(config, proxy);
    const chatCtrl = new StorefrontStage9aChatController(
      config,
      proxy,
      redis,
      jwtVerifier,
      gw,
      rootGw,
      tokenSvc,
      crossCheck,
      abuseGuard,
      proofSvc,
    );

    // 1. Valid PAYMENT_OR_RECEIPT_PROOF upload
    const proofCap = createCaptureRes();
    await chatCtrl.uploadSessionAttachment(
      'sess-dual-01',
      createMockReq(
        { 'content-type': 'application/json', authorization: 'Bearer cust-jwt' },
        { fileBase64: VALID_PNG_BYTES.toString('base64'), attachmentType: 'AUTO' },
      ),
      proofCap.res,
    );
    expect(proofCap.getStatus()).toBe(HttpStatus.CREATED);

    const forensicsCall = calls.find((c) => c.url.includes('/internal/forensics/receipt'));
    const forensicsBody = forensicsCall?.body as Record<string, unknown>;
    expect(String(forensicsBody.storeObjectKey)).toMatch(
      /^chat-receipts\/sess-dual-01\/[0-9a-f-]+\.png$/,
    );
    expect(String(forensicsBody.storeOriginalObjectKey)).toMatch(
      /^chat-proofs\/original\/sess-dual-01\/[0-9a-f-]+\.webp$/,
    );

    const mcpPersistCall = calls.find(
      (c) => c.method === 'POST' && c.url.includes('/internal/chat/sessions/sess-dual-01/attachments'),
    );
    const persistedBody = mcpPersistCall?.body as Record<string, unknown>;
    expect(persistedBody.originalPrivateObjectKey).toBe(forensicsBody.storeOriginalObjectKey);
    expect(persistedBody.originalPrivateBucket).toBe('atelier-documents');
    expect(persistedBody.isIncompleteOrCropped).toBe(false);
    expect(persistedBody.reconciliationDiffVnd).toBe(0);
    expect(persistedBody.matchedOrderCode).toBe('ORD-2026-000188');

    // Storefront customer response MUST NEVER contain originalPrivateObjectKey, originalPrivateBucket, or originalImageUrl!
    const sfBody = proofCap.getBody() as {
      data: { attachment: Record<string, unknown>; message: { attachments: Array<Record<string, unknown>> } };
    };
    expect(findMatchingKeys(sfBody, FORBIDDEN_STORAGE_KEY_RE)).toEqual([]);
    expect(sfBody.data.attachment.originalImageUrl).toBeUndefined();
    expect(sfBody.data.attachment.hasOriginalProof).toBeUndefined();
    expect(String(sfBody.data.attachment.imageUrl)).toMatch(
      /^\/bff\/v1\/storefront\/chat\/sessions\/sess-dual-01\/attachments\/[0-9a-f-]+\/image$/,
    );

    // 2. 180-degree rotated CCCD (SENSITIVE_ID_CARD) -> originalPrivateObjectKey MUST be null!
    nextForensicsMode = 'CCCD_180';
    const cccdCap = createCaptureRes();
    await chatCtrl.uploadSessionAttachment(
      'sess-dual-01',
      createMockReq(
        { 'content-type': 'application/json', authorization: 'Bearer cust-jwt' },
        { fileBase64: VALID_PNG_BYTES.toString('base64'), attachmentType: 'AUTO' },
      ),
      cccdCap.res,
    );
    expect(cccdCap.getStatus()).toBe(HttpStatus.CREATED);
    const mcpPersistCalls = calls.filter(
      (c) => c.method === 'POST' && c.url.includes('/internal/chat/sessions/sess-dual-01/attachments'),
    );
    const cccdPersistBody = mcpPersistCalls[1]?.body as Record<string, unknown>;
    expect(cccdPersistBody.imageCategory).toBe(ChatImageProofCategory.SENSITIVE_ID_CARD);
    expect(cccdPersistBody.originalPrivateObjectKey).toBeNull();
    expect(cccdPersistBody.originalPrivateBucket).toBeNull();
    expect(cccdPersistBody.hasOriginalProof).toBe(false);
  });

  // ==========================================================================
  // DoD 6: SUPER_ADMIN vs ORDER_STAFF Dual-Tier RBAC Projection, 403 Guard,
  //        Debounced Audit Log, Realtime Shared-Room Isolation & Crypto-Shred Dual Delete
  // ==========================================================================

  it('DoD 6: SUPER_ADMIN gets FULL_UNREDACTED + unmasked PII/cost + debounced ADMIN_VIEW_UNREDACTED_ORDER_PROOF audit log, while ORDER_STAFF gets PARTIAL_STAFF_REDACTED + 090****345 + street-hidden address + 0 WAC/COGS + hard 403 on /original-image, and Crypto-Shred purges both objects', async () => {
    const config = createMockConfig();
    const redis = createStatefulRedis();
    const superAdmin = makeUser(Role.SUPER_ADMIN, { sub: 'admin-super-01', mfaVerified: true });
    const orderStaff = makeUser(Role.ORDER_STAFF, { sub: 'staff-cskh-01', mfaVerified: false });
    const catalogOp = makeUser(Role.CATALOG_AI_OPERATOR, { sub: 'op-cat-01', mfaVerified: false });
    const warehouseMgr = makeUser(Role.WAREHOUSE_MANAGER, { sub: 'wh-mgr-01', mfaVerified: true });

    const proofOriginalKey = 'chat-proofs/original/sess-rbac-01/att-proof-01.webp';
    const proofRedactedKey = 'chat-receipts/sess-rbac-01/att-proof-01.png';

    const sessionPayloadFromMcp = {
      session: {
        id: 'sess-rbac-01',
        sessionCode: 'CSKH-RBAC-01',
        channel: ChatChannel.STOREFRONT,
        status: ChatSessionStatus.ESCALATED_TO_HUMAN,
        attributedOrderCode: 'ORD-2026-000188',
        createdAt: '2026-12-20T09:00:00.000Z',
        updatedAt: '2026-12-20T09:05:00.000Z',
      },
      messages: [
        {
          id: 'msg-proof-01',
          sessionId: 'sess-rbac-01',
          seqNo: 1,
          senderType: 'USER',
          contentRedacted: 'Shop kiểm tra giúp mình biên lai chuyển khoản đơn ORD-2026-000188',
          attachments: [
            {
              id: 'att-proof-01',
              sessionId: 'sess-rbac-01',
              messageId: 'msg-proof-01',
              attachmentType: 'BANK_RECEIPT',
              imageCategory: ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF,
              imageUrl: 'internal-raw',
              minioObjectKey: proofRedactedKey,
              originalPrivateObjectKey: proofOriginalKey,
              originalPrivateBucket: 'atelier-documents',
              redactedFields: ['PHONE', 'ADDRESS', 'BANK_ACCOUNT_PREFIX'],
              isIncompleteOrCropped: false,
              ocrAmountVnd: 2_850_000,
              matchedOrderCode: 'ORD-2026-000188',
              reconciliationDiffVnd: 0,
            },
            {
              id: 'att-legacy-02',
              sessionId: 'sess-rbac-01',
              messageId: 'msg-proof-01',
              attachmentType: 'BANK_RECEIPT',
              imageCategory: ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF,
              imageUrl: 'internal-legacy',
              minioObjectKey: 'chat-receipts/sess-rbac-01/att-legacy-02.png',
              originalPrivateObjectKey: null,
            },
          ],
          createdAt: '2026-12-20T09:01:00.000Z',
        },
      ],
      attachments: [
        {
          id: 'att-proof-01',
          sessionId: 'sess-rbac-01',
          messageId: 'msg-proof-01',
          attachmentType: 'BANK_RECEIPT',
          imageCategory: ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF,
          imageUrl: 'internal-raw',
          minioObjectKey: proofRedactedKey,
          originalPrivateObjectKey: proofOriginalKey,
          originalPrivateBucket: 'atelier-documents',
          redactedFields: ['PHONE', 'ADDRESS', 'BANK_ACCOUNT_PREFIX'],
          isIncompleteOrCropped: false,
          ocrAmountVnd: 2_850_000,
          matchedOrderCode: 'ORD-2026-000188',
          reconciliationDiffVnd: 0,
        },
        {
          id: 'att-legacy-02',
          sessionId: 'sess-rbac-01',
          messageId: 'msg-proof-01',
          attachmentType: 'BANK_RECEIPT',
          imageCategory: ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF,
          imageUrl: 'internal-legacy',
          minioObjectKey: 'chat-receipts/sess-rbac-01/att-legacy-02.png',
          originalPrivateObjectKey: null,
        },
      ],
      verifiedOrderContext: {
        matched: true,
        matchedBy: 'ORDER_CODE',
        matchedReference: 'ORD-2026-000188',
        orderCode: 'ORD-2026-000188',
        receiptNumber: 'BL-2026-000188',
        orderStatus: 'DELIVERED',
        paymentStatus: 'PAID',
        grandTotalVnd: 2_850_000,
        extractedAmountVnd: 2_850_000,
        amountMatched: true,
        amountDiffVnd: 0,
        paidAt: '2026-12-18T09:00:00.000Z',
        deliveredAt: '2026-12-19T09:00:00.000Z',
        loyaltyTier: 'GOLD',
        returnPolicy: {
          windowDays: 14,
          daysSinceDelivery: 1,
          remainingReturnDays: 13,
          eligible: true,
          reasonCode: 'ELIGIBLE',
          eligibleItemCount: 1,
          totalRemainingReturnableQty: 1,
          summaryVi: 'Đủ điều kiện đổi trả trong 14 ngày.',
        },
        items: [
          {
            orderItemId: 'oi-1',
            productName: 'Đầm Lụa Mulberry TryVibe',
            skuCode: 'TV-SILK-M',
            qty: 1,
            cancelledQty: 0,
            existingRmaQty: 0,
            remainingReturnableQty: 1,
            isReturnable: true,
            unitPriceVnd: 2_850_000,
          },
        ],
        checkedAt: '2026-12-20T09:01:00.000Z',
      },
    };

    const { proxy, calls } = createStubProxy(async (opts) => {
      if (opts.url.endsWith('/internal/chatbot/admin/sessions/sess-rbac-01')) {
        return okJson({ success: true, data: sessionPayloadFromMcp });
      }
      if (opts.url.endsWith('/v1/orders/ORD-2026-000188')) {
        return okJson({
          success: true,
          data: {
            id: 'ord-188',
            orderCode: 'ORD-2026-000188',
            customerName: 'Nguyễn Minh Anh',
            customerPhone: '0901234345',
            customerEmail: 'minhanh@tryvibe.vn',
            shippingAddress: 'Số 18 Đường Đồng Khởi, Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
            bankAccount: '190367891234',
            providerTxId: 'FT2635412345',
            grandTotalVnd: 2_850_000,
            paidAmountVnd: 2_850_000,
            weightedAvgCostVnd: 920_000,
            cogsTotalVnd: 920_000,
            grossMarginVnd: 1_930_000,
            grossMarginPct: 67.7,
          },
        });
      }
      if (opts.url.endsWith('/v1/receipts/by-order/ORD-2026-000188')) {
        return okJson({
          success: true,
          data: [
            {
              id: 'rcpt-188',
              receiptNumber: 'BL-2026-000188',
              orderCode: 'ORD-2026-000188',
              receiptType: ReceiptType.PAYMENT,
              amountVnd: 2_850_000,
              weightedAvgCostVnd: 920_000,
              snapshot: {
                brandDisplayName: 'TRYVIBE FASHION STORE',
                buyerName: 'Nguyễn Minh Anh',
                buyerPhone: '0901234345',
                buyerAddress: 'Số 18 Đường Đồng Khởi, Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
                bankAccount: '190367891234',
                cost_price_vnd: 920_000,
              },
            },
          ],
        });
      }
      if (opts.url.endsWith('/v1/payments/transactions/ORD-2026-000188')) {
        return okJson({
          success: true,
          data: [
            {
              id: 'tx-188',
              amountVnd: 2_850_000,
              status: 'SUCCEEDED',
              senderAccount: '190367891234',
              providerTxId: 'FT2635412345',
            },
          ],
        });
      }
      if (opts.url.endsWith('/internal/chat/sessions/sess-rbac-01/attachments/att-proof-01')) {
        return okJson({
          success: true,
          data: {
            attachment: {
              id: 'att-proof-01',
              sessionId: 'sess-rbac-01',
              imageCategory: ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF,
              minioObjectKey: proofRedactedKey,
              originalPrivateObjectKey: proofOriginalKey,
              originalPrivateBucket: 'atelier-documents',
            },
          },
        });
      }
      if (
        opts.method === 'GET' &&
        opts.url.includes('/internal/forensics/original-proof-object')
      ) {
        return okBinary(CRISP_ORIGINAL_WEBP_BYTES, 'image/webp');
      }
      if (opts.method === 'POST' && opts.url.endsWith('/internal/chat/sessions/sess-rbac-01/crypto-shred')) {
        return okJson({
          success: true,
          data: {
            shredded: true,
            dekStatus: 'SHREDDED',
            shreddedAt: '2026-12-20T09:30:00.000Z',
            attachmentObjectKeys: [
              proofRedactedKey,
              'chat-receipts/sess-rbac-01/att-legacy-02.png',
            ],
            originalPrivateObjectKeys: [proofOriginalKey],
          },
        });
      }
      if (
        opts.method === 'DELETE' &&
        (opts.url.includes('/internal/forensics/receipt-object') ||
          opts.url.includes('/internal/forensics/original-proof-object'))
      ) {
        return okJson({ success: true, deleted: true });
      }
      if (opts.url.endsWith('/v1/receipts/rcpt-188/pdf')) {
        return okBinary(SAMPLE_PDF_BYTES, 'application/pdf');
      }
      if (opts.method === 'POST' && opts.url.endsWith('/v1/receipts/rcpt-188/resend-email')) {
        return okJson({
          success: true,
          data: {
            id: 'rcpt-188',
            receiptNumber: 'BL-2026-000188',
            buyerPhone: '0901234345',
            buyerAddress: 'Số 18 Đường Đồng Khởi, Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
            weightedAvgCostVnd: 920_000,
            sent: true,
          },
        });
      }
      return okJson({ success: false }, 404);
    });

    const auditRecordMock = vi.fn(async () => 'audit-rbac-001');
    const audit = { record: auditRecordMock } as unknown as AuditLoggerService;
    const jwtVerifier = {
      verifyRequestOptional: vi.fn(async () => null),
    } as unknown as JwtVerifierService;
    const io = createMockIoServer();
    const gw = new RealtimeGateway(config, jwtVerifier, proxy, redis);
    const rootGw = new RootRealtimeGateway(config, jwtVerifier, proxy, redis);
    gw.server = io.server;
    rootGw.server = io.server;

    const adminChatCtrl = new AdminStage9aChatbotController(
      config,
      proxy,
      redis,
      audit,
      gw,
      rootGw,
    );
    const adminBffCtrl = new AdminBffController(
      config,
      proxy,
      {} as unknown as CacheInvalidationService,
      redis,
      audit,
    );
    const adminGuard = new AdminPortalGuard(new Reflector(), config);

    // ------------------------------------------------------------------------
    // 1. SUPER_ADMIN Session Detail: FULL_UNREDACTED + unmasked phone/address/cost + debounced audit
    // ------------------------------------------------------------------------
    const superDetailCap = createCaptureRes();
    await adminChatCtrl.getChatbotSessionDetail(
      'sess-rbac-01',
      createMockReq() as unknown as Request,
      superDetailCap.res,
      superAdmin,
    );
    expect(superDetailCap.getStatus()).toBe(HttpStatus.OK);
    const superData = (
      superDetailCap.getBody() as {
        data: {
          attachments: Array<Record<string, unknown>>;
          orderDossier: Record<string, unknown>;
          verifiedOrderContext: Record<string, unknown>;
        };
      }
    ).data;

    expect(superData.attachments[0]).toMatchObject({
      id: 'att-proof-01',
      viewLevel: 'FULL_UNREDACTED',
      isRedactedForViewer: false,
      hasOriginalProof: true,
      imageUrl: '/api/v1/admin/chatbot/sessions/sess-rbac-01/attachments/att-proof-01/original-image',
      originalImageUrl:
        '/api/v1/admin/chatbot/sessions/sess-rbac-01/attachments/att-proof-01/original-image',
    });
    // Legacy attachment without originalPrivateObjectKey -> LEGACY_REDACTED_ONLY
    expect(superData.attachments[1]).toMatchObject({
      id: 'att-legacy-02',
      viewLevel: 'LEGACY_REDACTED_ONLY',
      isRedactedForViewer: true,
      originalImageUrl: null,
      imageUrl: '/api/v1/admin/chatbot/sessions/sess-rbac-01/attachments/att-legacy-02/image',
    });
    // Raw bucket object keys MUST be stripped even for SUPER_ADMIN
    expect(findMatchingKeys(superDetailCap.getBody(), FORBIDDEN_STORAGE_KEY_RE)).toEqual([]);

    // 100% UNMASKED PII & full cost/margin for SUPER_ADMIN
    expect(superData.orderDossier.customerPhone).toBe('0901234345');
    expect(superData.orderDossier.shippingAddress).toBe(
      'Số 18 Đường Đồng Khởi, Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
    );
    expect(superData.orderDossier.bankAccount).toBe('190367891234');
    expect(superData.orderDossier.providerTxId).toBe('FT2635412345');
    expect(superData.orderDossier.reconciliationDiffVnd).toBe(0);
    expect(superData.orderDossier.reconciliationLabelVi).toBe('Khớp 0₫ (Hợp lệ)');
    expect(superData.orderDossier.weightedAvgCostVnd).toBe(920_000);
    expect(superData.orderDossier.grossMarginVnd).toBe(1_930_000);

    // Audit log recorded once, and debounced on immediate second view + stream within 5 minutes!
    expect(auditRecordMock).toHaveBeenCalledTimes(1);
    expect(auditRecordMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        actorId: superAdmin.sub,
        action: 'ADMIN_VIEW_UNREDACTED_ORDER_PROOF',
        resourceId: 'sess-rbac-01',
      }),
    );

    // Both original-image routes stream crisp WebP for SUPER_ADMIN with Cache-Control: private, no-store
    const origBySessionCap = createCaptureRes();
    await adminChatCtrl.getChatbotAttachmentOriginalImage(
      'sess-rbac-01',
      'att-proof-01',
      createMockReq() as unknown as Request,
      origBySessionCap.res,
      superAdmin,
    );
    expect(origBySessionCap.getStatus()).toBe(HttpStatus.OK);
    expect(origBySessionCap.getContentType()).toBe('image/webp');
    expect(origBySessionCap.getHeaders()['cache-control']).toBe('private, no-store');
    expect(Buffer.isBuffer(origBySessionCap.getBody())).toBe(true);

    const origByMessageCap = createCaptureRes();
    await adminChatCtrl.getChatMessageAttachmentOriginalImage(
      'msg-proof-01',
      '0',
      'sess-rbac-01',
      createMockReq() as unknown as Request,
      origByMessageCap.res,
      superAdmin,
    );
    expect(origByMessageCap.getStatus()).toBe(HttpStatus.OK);
    expect(origByMessageCap.getContentType()).toBe('image/webp');
    expect(origByMessageCap.getHeaders()['cache-control']).toBe('private, no-store');
    // Still 1 audit call due to 5-minute `(user.sub, sessionId)` debounce!
    expect(auditRecordMock).toHaveBeenCalledTimes(1);

    // ------------------------------------------------------------------------
    // 2. ORDER_STAFF Session Detail & /original-image 403 Forbidden
    // ------------------------------------------------------------------------
    const staffDetailCap = createCaptureRes();
    await adminChatCtrl.getChatbotSessionDetail(
      'sess-rbac-01',
      createMockReq() as unknown as Request,
      staffDetailCap.res,
      orderStaff,
    );
    expect(staffDetailCap.getStatus()).toBe(HttpStatus.OK);
    const staffData = (
      staffDetailCap.getBody() as {
        data: {
          attachments: Array<Record<string, unknown>>;
          orderDossier: Record<string, unknown>;
          verifiedOrderContext: Record<string, unknown>;
        };
      }
    ).data;

    expect(staffData.attachments[0]).toMatchObject({
      id: 'att-proof-01',
      viewLevel: 'PARTIAL_STAFF_REDACTED',
      isRedactedForViewer: true,
      originalImageUrl: null,
      hasOriginalProof: false,
      imageUrl: '/api/v1/admin/chatbot/sessions/sess-rbac-01/attachments/att-proof-01/image',
    });
    expect(findMatchingKeys(staffDetailCap.getBody(), FORBIDDEN_STORAGE_KEY_RE)).toEqual([]);
    expect(findMatchingKeys(staffDetailCap.getBody(), FORBIDDEN_LAYER5_COST_KEY_RE)).toEqual([]);

    // Partial PII masking on ORDER_STAFF dossier while preserving orderCode, receiptNumber, SKUs, return window & diff
    expect(staffData.orderDossier.customerPhone).toBe('090****345');
    expect(staffData.orderDossier.shippingAddress).toBe(
      'Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
    );
    expect(String(staffData.orderDossier.shippingAddress)).not.toContain('Số 18');
    expect(staffData.orderDossier.bankAccount).toBe('****1234');
    expect(staffData.orderDossier.orderCode).toBe('ORD-2026-000188');
    expect(staffData.orderDossier.receiptNumber).toBe('BL-2026-000188');
    expect(staffData.orderDossier.reconciliationDiffVnd).toBe(0);
    expect(staffData.verifiedOrderContext.returnPolicy).toMatchObject({
      windowDays: 14,
      eligible: true,
    });

    // Hard 403 Forbidden for ORDER_STAFF, CATALOG_AI_OPERATOR, WAREHOUSE_MANAGER on BOTH /original-image routes!
    const forensicsOrigCallsBefore = calls.filter((c) =>
      c.url.includes('/internal/forensics/original-proof-object'),
    ).length;

    for (const nonSuperUser of [orderStaff, catalogOp, warehouseMgr]) {
      expect(() =>
        adminGuard.canActivate(
          createGuardContext(
            nonSuperUser,
            AdminStage9aChatbotController.prototype
              .getChatbotAttachmentOriginalImage as (...args: unknown[]) => unknown,
            AdminStage9aChatbotController,
          ),
        ),
      ).toThrow(HttpException);

      expect(() =>
        adminGuard.canActivate(
          createGuardContext(
            nonSuperUser,
            AdminStage9aChatbotController.prototype
              .getChatMessageAttachmentOriginalImage as (...args: unknown[]) => unknown,
            AdminStage9aChatbotController,
          ),
        ),
      ).toThrow(HttpException);

      await expect(
        adminChatCtrl.getChatbotAttachmentOriginalImage(
          'sess-rbac-01',
          'att-proof-01',
          createMockReq() as unknown as Request,
          createCaptureRes().res,
          nonSuperUser,
        ),
      ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });

      await expect(
        adminChatCtrl.getChatMessageAttachmentOriginalImage(
          'msg-proof-01',
          '0',
          'sess-rbac-01',
          createMockReq() as unknown as Request,
          createCaptureRes().res,
          nonSuperUser,
        ),
      ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });
    }

    const forensicsOrigCallsAfter = calls.filter((c) =>
      c.url.includes('/internal/forensics/original-proof-object'),
    ).length;
    expect(forensicsOrigCallsAfter).toBe(forensicsOrigCallsBefore);

    // ------------------------------------------------------------------------
    // 3. Admin Receipt Endpoints (`AdminBffController`: orders/:code/receipts, receipts/:id/pdf, receipts/:id/resend-email)
    // ------------------------------------------------------------------------
    const staffReceiptsCap = createCaptureRes();
    await adminBffCtrl.getAdminOrderReceipts(
      'ORD-2026-000188',
      createMockReq() as unknown as Request,
      staffReceiptsCap.res,
      orderStaff,
    );
    expect(staffReceiptsCap.getStatus()).toBe(HttpStatus.OK);
    const staffReceiptItem = (
      staffReceiptsCap.getBody() as { data: Array<{ snapshot: Record<string, unknown> }> }
    ).data[0]!;
    expect(staffReceiptItem.snapshot.buyerPhone).toBe('090****345');
    expect(staffReceiptItem.snapshot.buyerAddress).toBe(
      'Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
    );
    expect(staffReceiptItem.snapshot.bankAccount).toBe('****1234');
    expect(findMatchingKeys(staffReceiptsCap.getBody(), FORBIDDEN_LAYER5_COST_KEY_RE)).toEqual([]);

    const superReceiptsCap = createCaptureRes();
    await adminBffCtrl.getAdminOrderReceipts(
      'ORD-2026-000188',
      createMockReq() as unknown as Request,
      superReceiptsCap.res,
      superAdmin,
    );
    const superReceiptItem = (
      superReceiptsCap.getBody() as { data: Array<{ snapshot: Record<string, unknown> }> }
    ).data[0]!;
    expect(superReceiptItem.snapshot.buyerPhone).toBe('0901234345');
    expect(superReceiptItem.snapshot.buyerAddress).toBe(
      'Số 18 Đường Đồng Khởi, Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
    );

    const adminPdfCap = createCaptureRes();
    await adminBffCtrl.getAdminReceiptPdf(
      'rcpt-188',
      createMockReq() as unknown as Request,
      adminPdfCap.res,
      orderStaff,
    );
    expect(adminPdfCap.getStatus()).toBe(HttpStatus.OK);
    expect(adminPdfCap.getContentType()).toBe('application/pdf');

    const resendCap = createCaptureRes();
    await adminBffCtrl.resendAdminReceiptEmail(
      'rcpt-188',
      { email: 'minhanh@tryvibe.vn' },
      createMockReq() as unknown as Request,
      resendCap.res,
      orderStaff,
    );
    expect(resendCap.getStatus()).toBe(HttpStatus.OK);
    expect(findMatchingKeys(resendCap.getBody(), FORBIDDEN_LAYER5_COST_KEY_RE)).toEqual([]);

    // ------------------------------------------------------------------------
    // 4. Socket.io Shared-Room Broadcast Safety (`hasOriginalProof: true`, 0 raw keys/PII) & INTERNAL_WHISPER Isolation
    // ------------------------------------------------------------------------
    const replayedMsg = await recordChatEventForReplay(
      'sess-rbac-01',
      CHAT_SOCKET_EVENTS.MESSAGE,
      {
        channel: ChatChannel.STOREFRONT,
        customerPhone: '0901234345',
        shippingAddress: 'Số 18 Đường Đồng Khởi, Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
        weightedAvgCostVnd: 920_000,
        message: {
          id: 'msg-live-01',
          internalNote: 'Ghi chú nội bộ CSKH không lộ cho khách',
          attachments: [
            {
              id: 'att-proof-01',
              imageCategory: ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF,
              imageUrl: '/api/v1/admin/chatbot/sessions/sess-rbac-01/attachments/att-proof-01/image',
              originalPrivateObjectKey: proofOriginalKey,
              originalPrivateBucket: 'atelier-documents',
            },
          ],
        },
      },
      { notifyAdminQueue: true },
    );
    gw.emitChatEvent('sess-rbac-01', CHAT_SOCKET_EVENTS.MESSAGE, replayedMsg, {
      notifyAdminQueue: true,
    });

    const broadcasted = io.emitted[0]!;
    expect(broadcasted.rooms).toEqual([
      getChatSessionRoom('sess-rbac-01'),
      CHAT_ADMIN_QUEUE_ROOM,
    ]);
    expect(findMatchingKeys(broadcasted.data, FORBIDDEN_STORAGE_KEY_RE)).toEqual([]);
    expect(findMatchingKeys(broadcasted.data, FORBIDDEN_LAYER5_COST_KEY_RE)).toEqual([]);
    const bData = broadcasted.data as Record<string, unknown>;
    expect(bData.customerPhone).toBe('090****345');
    expect(bData.shippingAddress).toBe('Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh');
    const bMsg = bData.message as {
      internalNote?: unknown;
      attachments: Array<Record<string, unknown>>;
    };
    expect(bMsg.internalNote).toBeUndefined();
    expect(bMsg.attachments[0]?.hasOriginalProof).toBe(true);
    expect(bMsg.attachments[0]?.originalPrivateObjectKey).toBeUndefined();

    // INTERNAL_WHISPER event NEVER broadcasts to customer `chat:<sessionId>` room!
    gw.emitChatEvent(
      'sess-rbac-01',
      CHAT_SOCKET_EVENTS.MESSAGE,
      {
        channel: ChatChannel.STOREFRONT,
        visibility: 'INTERNAL_WHISPER',
        message: {
          id: 'msg-whisper-01',
          visibility: 'INTERNAL_WHISPER',
          contentRedacted: 'Whisper nội bộ giữa CSKH và Admin',
        },
      },
      { notifyAdminQueue: true },
    );
    const whisperEmit = io.emitted[1]!;
    expect(whisperEmit.rooms).toEqual([CHAT_ADMIN_QUEUE_ROOM]);
    expect(whisperEmit.rooms).not.toContain(getChatSessionRoom('sess-rbac-01'));

    // Also verify non-admin customer socket subscribing to `chat:sess-rbac-01` never replays INTERNAL_WHISPER
    await recordChatEventForReplay(
      'sess-rbac-01',
      CHAT_SOCKET_EVENTS.MESSAGE,
      {
        channel: ChatChannel.STOREFRONT,
        visibility: 'INTERNAL_WHISPER',
        message: { id: 'msg-whisper-02', visibility: 'INTERNAL_WHISPER' },
      },
      { notifyAdminQueue: true },
    );
    const replayedToCustomer: Array<{ event: string; data: unknown }> = [];
    const fakeCustomerSocket = {
      id: 'sock-cust-1',
      handshake: { headers: {}, auth: { guestSessionId: 'guest-sess-01' }, address: '127.0.0.1' },
      data: {},
      join: vi.fn(async () => undefined),
      emit: vi.fn((ev: string, dt: unknown) => {
        replayedToCustomer.push({ event: ev, data: dt });
      }),
    } as unknown as Socket;
    vi.spyOn(
      gw as unknown as {
        verifyChatSessionAccess: () => Promise<{ authorized: boolean; channel: string }>;
      },
      'verifyChatSessionAccess',
    ).mockResolvedValue({ authorized: true, channel: ChatChannel.STOREFRONT });
    await gw.handleChatSubscribe(fakeCustomerSocket, {
      sessionId: 'sess-rbac-01',
      guestSessionId: 'guest-sess-01',
    });
    expect(
      replayedToCustomer.some(
        (item) => (item.data as Record<string, unknown>)?.visibility === 'INTERNAL_WHISPER',
      ),
    ).toBe(false);

    // ------------------------------------------------------------------------
    // 5. Crypto-Shred Dual Purge: deletes BOTH redacted PNG & original WebP
    // ------------------------------------------------------------------------
    const shredCap = createCaptureRes();
    await adminChatCtrl.cryptoShredChatbotSession(
      'sess-rbac-01',
      {
        reason: 'Xóa vĩnh viễn dữ liệu PII & chứng từ theo yêu cầu khách hàng',
        purgeReceiptImages: true,
      },
      createMockReq() as unknown as Request,
      shredCap.res,
      superAdmin,
    );
    expect(shredCap.getStatus()).toBe(HttpStatus.OK);
    const shredData = (shredCap.getBody() as { data: { purgedAttachmentCount: number } }).data;
    expect(shredData.purgedAttachmentCount).toBe(3); // 2 redacted PNGs + 1 original WebP

    const deletedRedactedCalls = calls.filter(
      (c) => c.method === 'DELETE' && c.url.includes('/internal/forensics/receipt-object'),
    );
    const deletedOriginalCalls = calls.filter(
      (c) => c.method === 'DELETE' && c.url.includes('/internal/forensics/original-proof-object'),
    );
    expect(deletedRedactedCalls).toHaveLength(2);
    expect(deletedOriginalCalls).toHaveLength(1);
    expect(deletedOriginalCalls[0]?.url).toContain(encodeURIComponent(proofOriginalKey));

    // Direct helper check on `projectChatProofAndOrderByRole`
    const projectedForStaff = projectChatProofAndOrderByRole(
      {
        customerPhone: '+84 901 234 345',
        shippingAddress: '45A Lý Thường Kiệt, Phường Trần Hưng Đạo, Quận Hoàn Kiếm, Hà Nội',
        bankAccount: '9704366899998888',
        costPriceVnd: 500_000,
      },
      [Role.ORDER_STAFF],
    );
    expect(projectedForStaff.customerPhone).toBe('090****345');
    expect(projectedForStaff.shippingAddress).toBe(
      'Phường Trần Hưng Đạo, Quận Hoàn Kiếm, Hà Nội',
    );
    expect(projectedForStaff.bankAccount).toBe('****8888');
    expect((projectedForStaff as Record<string, unknown>).costPriceVnd).toBeUndefined();
  });
});
