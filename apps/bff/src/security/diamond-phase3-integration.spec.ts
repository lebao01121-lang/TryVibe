import 'reflect-metadata';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { HttpException, HttpStatus, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CHAT_PRIVATE_DOCUMENTS_BUCKET,
  CHAT_SOCKET_EVENTS,
  ChatChannel,
  ChatImageProofCategory,
  ChatMessageVisibility,
  ChatProofViewLevel,
  ChatSessionStatus,
  ErpReceiptCrossCheckMatchStatus,
  getChatSessionRoom,
  ReceiptDocumentClass,
  ReceiptForensicsVerdict,
  Role,
  VerifiedOrderProofMatchedBy,
  type JwtAccessPayload,
} from '@atelier/contracts';
import type { Request, Response } from 'express';
import type { Server, Socket } from 'socket.io';
import { AdminStage9aChatbotController } from '../admin/admin-stage9a-chatbot.controller';
import type {
  HttpProxyService,
  ProxyRequestOptions,
  ProxyResponseResult,
} from '../common/http-proxy.service';
import type { BffRedisService } from '../common/redis.service';
import { redactBffLayer5Fields } from '../common/sanitize';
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
import { sanitizeStorefrontChatPayload } from '../storefront/storefront-bff.controller';
import {
  StorefrontStage9aChatController,
  stripInternalWhisperMessagesForStorefront,
} from '../storefront/storefront-stage9a-chat.controller';
import type { AuditLoggerService } from './audit-logger.service';
import type { AuthenticatedRequest } from './auth-types';
import { AdminPortalGuard, CustomerAuthGuard } from './guards';
import { GuestOrderTokenService } from './guest-order-token.service';
import type { JwtVerifierService } from './jwt-verifier.service';
import { ProgressiveAbuseGuardService } from './progressive-abuse-guard.service';

const VALID_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const ORIGINAL_PROOF_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xde, 0xad, 0xbe, 0xef, 0x49, 0x48, 0x44, 0x52,
]);

const FORBIDDEN_LAYER5_COST_KEY_RE =
  /wac|cogs|landed_?cost|gross_?margin|margin_?pct|margin_?vnd|cost_?price|unit_?cost|gateway_?fee|net_?settled|profit_?vnd|gianhap|gia_nhap/i;

const FORBIDDEN_STOREFRONT_PRIVATE_PROOF_KEY_RE =
  /^(?:originalPrivateObjectKey|original_private_object_key|originalPrivateBucket|original_private_bucket|originalImageUrl|original_image_url|hasOriginalProof|has_original_proof|viewLevel|view_level|minioObjectKey|minio_object_key|minioBucket|minio_bucket)$/i;

function findMatchingKeys(value: unknown, pattern: RegExp, currentPath = ''): string[] {
  if (value === null || value === undefined || typeof value !== 'object') {
    return [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item, idx) => findMatchingKeys(item, pattern, `${currentPath}[${idx}]`));
  }
  const hits: string[] = [];
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const nextPath = currentPath ? `${currentPath}.${key}` : key;
    if (pattern.test(key)) {
      hits.push(nextPath);
    }
    hits.push(...findMatchingKeys(entry, pattern, nextPath));
  }
  return hits;
}

function collectTypeScriptFiles(dirPath: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTypeScriptFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')) {
      results.push(full);
    }
  }
  return results;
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
    headers: { 'user-agent': 'TryVibe-DiamondPhase3-Spec/1.0', ...headers },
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

function okBinary(buffer: Buffer, contentType: string): ProxyResponseResult {
  return {
    status: 200,
    ok: true,
    body: buffer,
    rawBuffer: buffer,
    rawText: '',
    contentType,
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
  user: JwtAccessPayload | undefined,
  handler: (...args: unknown[]) => unknown,
  controllerClass: new (...args: never[]) => unknown,
): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => ({ headers: {}, ...(user ? { user } : {}) }),
      getResponse: () => ({}),
      getNext: () => undefined,
    }),
    getHandler: () => handler,
    getClass: () => controllerClass,
  } as unknown as ExecutionContext;
}

describe('Diamond Swarm Phase 3 — Cross-Branch End-to-End BFF Integration Spec', () => {
  afterEach(() => {
    clearChatReplayMemoryForTests();
    vi.restoreAllMocks();
  });

  it('1) Dual-Tier atelier-documents Proof Storage: 180° upside-down CCCD stores 0 original, while PAYMENT_OR_RECEIPT_PROOF stores private original in atelier-documents + passes redactedUrl & viewLevel to :4010 and strips private keys/viewLevel from Storefront :3000', async () => {
    const config = createMockConfig();
    const redis = createStatefulRedis();
    const tokenSvc = new GuestOrderTokenService(config);
    const customer = makeUser(Role.CUSTOMER, { sub: 'cust-diamond-01', mfaVerified: false });
    const jwtVerifier = {
      verifyRequestOptional: vi.fn(async () => customer),
      verifyRequest: vi.fn(async () => customer),
    } as unknown as JwtVerifierService;

    let uploadMode: 'CCCD_180' | 'RECEIPT_PROOF' = 'CCCD_180';

    const { proxy, calls } = createStubProxy(async (opts) => {
      if (opts.url.includes('/access-check')) {
        return okJson({
          success: true,
          data: {
            exists: true,
            authorized: true,
            allowed: true,
            sessionId: 'sess-diamond-p3',
            channel: ChatChannel.STOREFRONT,
            ownerUserId: customer.sub,
            attachmentCount: 0,
          },
        });
      }
      if (opts.url.includes('/v1/orders/me')) {
        return okJson({
          success: true,
          data: [
            {
              id: 'ord-777',
              orderCode: 'ORD-2026-000777',
              userId: customer.sub,
              status: 'DELIVERED',
              paymentStatus: 'PAID',
              grandTotalVnd: 1_950_000,
              paidAmountVnd: 1_950_000,
              paidAt: '2026-12-19T08:00:00.000Z',
              deliveredAt: '2026-12-20T08:00:00.000Z',
              items: [
                {
                  id: 'oi-777',
                  productName: 'Áo Blazer Tweed TryVibe',
                  skuCode: 'TV-TWEED-M',
                  qty: 1,
                  unitPriceVnd: 1_950_000,
                  isReturnable: true,
                },
              ],
            },
          ],
        });
      }
      if (opts.url.includes('/v1/orders/ORD-2026-000777/rma')) {
        return okJson({ success: true, data: [] });
      }
      if (opts.url.includes('/v1/receipts/by-order/ORD-2026-000777')) {
        return okJson({
          success: true,
          data: [
            {
              id: 'rcpt-777',
              receiptNumber: 'BL-2026-000777',
              orderCode: 'ORD-2026-000777',
              receiptType: 'PAYMENT',
              amountVnd: 1_950_000,
            },
          ],
        });
      }
      if (opts.url.includes('/internal/media/chat-sanitize')) {
        if (uploadMode === 'CCCD_180') {
          return okJson({
            success: true,
            data: {
              sanitizedImageBase64: VALID_PNG_BYTES.toString('base64'),
              mimeType: 'image/png',
              byteSize: VALID_PNG_BYTES.length,
              width: 1200,
              height: 800,
              exifStripped: true,
              piiRedacted: true,
              imageCategory: ChatImageProofCategory.SENSITIVE_ID_CARD,
              detectedRotationDeg: 180,
              detectedQrPayloads: ['VIETNAM_CCCD_QR_REDACTED'],
              receiptVerifyTokens: [],
              extractedOrderCodes: [],
              extractedReceiptNumbers: [],
              redactedRegions: ['QR_ID', 'CARD_SURFACE'],
              qrBoxes: [],
            },
          });
        }
        return okJson({
          success: true,
          data: {
            sanitizedImageBase64: VALID_PNG_BYTES.toString('base64'),
            mimeType: 'image/png',
            byteSize: VALID_PNG_BYTES.length,
            width: 1080,
            height: 1920,
            exifStripped: true,
            piiRedacted: true,
            imageCategory: ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF,
            detectedRotationDeg: 0,
            detectedQrPayloads: [],
            receiptVerifyTokens: [],
            extractedOrderCodes: ['ORD-2026-000777'],
            extractedReceiptNumbers: ['BL-2026-000777'],
            redactedRegions: ['PHONE', 'ADDRESS'],
            qrBoxes: [],
          },
        });
      }
      if (opts.url.includes('/internal/forensics/receipt')) {
        const body = opts.body as Record<string, unknown>;
        if (uploadMode === 'CCCD_180') {
          return okJson({
            success: true,
            data: {
              minioBucket: 'atelier-private-tryon',
              minioObjectKey: body.storeObjectKey,
              originalPrivateObjectKey: null,
              originalPrivateBucket: null,
              mimeType: 'image/png',
              byteSize: VALID_PNG_BYTES.length,
              phashHex: 'cccd180000001111',
              forensicsVerdict: ReceiptForensicsVerdict.SENSITIVE_ID_REDACTED,
              imageCategory: ChatImageProofCategory.SENSITIVE_ID_CARD,
              piiRedacted: true,
              redactedRegions: ['QR_ID', 'CARD_SURFACE'],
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
            mimeType: 'image/png',
            byteSize: VALID_PNG_BYTES.length,
            phashHex: 'rcpt777788889999',
            forensicsVerdict: ReceiptForensicsVerdict.CLEAN,
            imageCategory: ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF,
            piiRedacted: true,
            redactedRegions: ['PHONE', 'ADDRESS', 'BANK_ACCOUNT_PREFIX'],
            isIncompleteOrCropped: false,
            ocrMode: 'RAPIDOCR_ONNX_CPU',
            ocrExtracted: {
              detectedAmountVnd: 1_950_000,
              detectedOrderCode: 'ORD-2026-000777',
              detectedBankName: 'Techcombank',
              detectedTxRef: 'FT2635577777',
              maskedAccountHints: ['****5678'],
            },
          },
        });
      }
      if (opts.url.includes('/internal/media/chat-dual-store')) {
        const body = opts.body as Record<string, unknown>;
        const attId = String(body.attachmentId ?? 'att-01');
        if (uploadMode === 'CCCD_180') {
          return okJson({
            success: true,
            data: {
              imageCategory: ChatImageProofCategory.SENSITIVE_ID_CARD,
              piiRedacted: true,
              exifStripped: true,
              detectedRotationDeg: 180,
              redactedBucket: 'atelier-private-tryon',
              redactedObjectKey: `chat-proofs/redacted/sess-diamond-p3/${attId}.png`,
              redactedUrl: null,
              originalPrivateBucket: null,
              originalPrivateObjectKey: null,
              viewLevel: ChatProofViewLevel.PARTIAL_STAFF_REDACTED,
              redactedRegions: ['QR_ID', 'CARD_SURFACE'],
              detectedQrPayloads: ['VIETNAM_CCCD_QR_REDACTED'],
              receiptVerifyTokens: [],
              extractedOrderCodes: [],
              extractedReceiptNumbers: [],
              width: 1200,
              height: 800,
              byteSize: VALID_PNG_BYTES.length,
              mimeType: 'image/png',
            },
          });
        }
        return okJson({
          success: true,
          data: {
            imageCategory: ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF,
            piiRedacted: true,
            exifStripped: true,
            detectedRotationDeg: 0,
            redactedBucket: 'atelier-private-tryon',
            redactedObjectKey: `chat-proofs/redacted/sess-diamond-p3/${attId}.png`,
            redactedUrl: `/internal/media/private-documents?bucket=atelier-private-tryon&objectKey=chat-proofs/redacted/sess-diamond-p3/${attId}.png`,
            originalPrivateBucket: CHAT_PRIVATE_DOCUMENTS_BUCKET,
            originalPrivateObjectKey: `chat-proofs/original/sess-diamond-p3/${attId}.png`,
            viewLevel: ChatProofViewLevel.PARTIAL_STAFF_REDACTED,
            redactedRegions: ['PHONE', 'ADDRESS', 'BANK_ACCOUNT_PREFIX'],
            detectedQrPayloads: [],
            receiptVerifyTokens: [],
            extractedOrderCodes: ['ORD-2026-000777'],
            extractedReceiptNumbers: ['BL-2026-000777'],
            width: 1080,
            height: 1920,
            byteSize: VALID_PNG_BYTES.length,
            mimeType: 'image/png',
          },
        });
      }
      if (
        opts.method === 'POST' &&
        opts.url.includes('/internal/chat/sessions/sess-diamond-p3/attachments')
      ) {
        const body = opts.body as Record<string, unknown>;
        return okJson(
          {
            success: true,
            data: {
              attachment: {
                id: String(body.attachmentId),
                sessionId: 'sess-diamond-p3',
                imageUrl: String(body.redactedUrl ?? ''),
                redactedUrl: String(body.redactedUrl ?? ''),
                minioBucket: body.minioBucket,
                minioObjectKey: body.minioObjectKey,
                originalPrivateBucket: body.originalPrivateBucket,
                originalPrivateObjectKey: body.originalPrivateObjectKey,
                viewLevel: body.viewLevel,
                hasOriginalProof: body.hasOriginalProof,
                imageCategory: body.imageCategory,
                piiRedacted: body.piiRedacted,
              },
              message: {
                id: 'msg-p3-01',
                attachments: [
                  {
                    id: String(body.attachmentId),
                    imageUrl: String(body.redactedUrl ?? ''),
                    redactedUrl: String(body.redactedUrl ?? ''),
                    originalPrivateBucket: body.originalPrivateBucket,
                    originalPrivateObjectKey: body.originalPrivateObjectKey,
                    viewLevel: body.viewLevel,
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

    // 1A. 180-degree upside-down CCCD (SENSITIVE_ID_CARD) -> 0 original stored
    uploadMode = 'CCCD_180';
    const cccdCap = createCaptureRes();
    await chatCtrl.uploadSessionAttachment(
      'sess-diamond-p3',
      createMockReq(
        { 'content-type': 'application/json', authorization: 'Bearer cust-jwt' },
        { fileBase64: VALID_PNG_BYTES.toString('base64'), attachmentType: 'AUTO' },
      ),
      cccdCap.res,
    );
    expect(cccdCap.getStatus()).toBe(HttpStatus.CREATED);

    const dualStoreCalls = calls.filter((c) => c.url.includes('/internal/media/chat-dual-store'));
    expect(dualStoreCalls).toHaveLength(1);
    expect((dualStoreCalls[0]?.body as Record<string, unknown>).storeDualOriginal).toBe(false);

    const mcpPersistCalls = calls.filter(
      (c) =>
        c.method === 'POST' &&
        c.url.includes('/internal/chat/sessions/sess-diamond-p3/attachments'),
    );
    const cccdPersisted = mcpPersistCalls[0]?.body as Record<string, unknown>;
    expect(cccdPersisted.imageCategory).toBe(ChatImageProofCategory.SENSITIVE_ID_CARD);
    expect(cccdPersisted.originalPrivateObjectKey).toBeNull();
    expect(cccdPersisted.originalPrivateBucket).toBeNull();
    expect(cccdPersisted.hasOriginalProof).toBe(false);
    expect(cccdPersisted.viewLevel).toBe(ChatProofViewLevel.PARTIAL_STAFF_REDACTED);
    expect(String(cccdPersisted.redactedUrl)).toMatch(
      /^\/bff\/v1\/storefront\/chat\/sessions\/sess-diamond-p3\/attachments\/[0-9a-f-]+\/image$/,
    );
    expect(
      findMatchingKeys(cccdCap.getBody(), FORBIDDEN_STOREFRONT_PRIVATE_PROOF_KEY_RE),
    ).toEqual([]);

    // 1B. PAYMENT_OR_RECEIPT_PROOF -> stores private original in `atelier-documents`, forwards redactedUrl + viewLevel, strips private keys from Storefront :3000
    uploadMode = 'RECEIPT_PROOF';
    const proofCap = createCaptureRes();
    await chatCtrl.uploadSessionAttachment(
      'sess-diamond-p3',
      createMockReq(
        { 'content-type': 'application/json', authorization: 'Bearer cust-jwt' },
        { fileBase64: VALID_PNG_BYTES.toString('base64'), attachmentType: 'AUTO' },
      ),
      proofCap.res,
    );
    expect(proofCap.getStatus()).toBe(HttpStatus.CREATED);

    const secondDualStore = calls.filter((c) =>
      c.url.includes('/internal/media/chat-dual-store'),
    )[1];
    expect((secondDualStore?.body as Record<string, unknown>).storeDualOriginal).toBe(true);

    const receiptPersisted = calls.filter(
      (c) =>
        c.method === 'POST' &&
        c.url.includes('/internal/chat/sessions/sess-diamond-p3/attachments'),
    )[1]?.body as Record<string, unknown>;
    expect(receiptPersisted.originalPrivateBucket).toBe(CHAT_PRIVATE_DOCUMENTS_BUCKET);
    expect(String(receiptPersisted.originalPrivateObjectKey)).toMatch(
      /^chat-proofs\/original\/sess-diamond-p3\/[0-9a-f-]+\.png$/,
    );
    expect(receiptPersisted.viewLevel).toBe(ChatProofViewLevel.PARTIAL_STAFF_REDACTED);
    expect(String(receiptPersisted.redactedUrl)).toMatch(
      /^\/bff\/v1\/storefront\/chat\/sessions\/sess-diamond-p3\/attachments\/[0-9a-f-]+\/image$/,
    );

    const sfBody = proofCap.getBody() as {
      data: {
        attachment: Record<string, unknown>;
        message: { attachments: Array<Record<string, unknown>> };
      };
    };
    expect(findMatchingKeys(sfBody, FORBIDDEN_STOREFRONT_PRIVATE_PROOF_KEY_RE)).toEqual([]);
    expect(String(sfBody.data.attachment.redactedUrl)).toMatch(
      /^\/bff\/v1\/storefront\/chat\/sessions\/sess-diamond-p3\/attachments\/[0-9a-f-]+\/image$/,
    );
    expect(sfBody.data.attachment.imageUrl).toBe(sfBody.data.attachment.redactedUrl);
  });

  it('2) SUPER_ADMIN streams /original-image from atelier-documents (:4003) with 200 + audit log + Crypto-Shred purge, while ORDER_STAFF receives hard 403 Forbidden', async () => {
    const config = createMockConfig();
    const redis = createStatefulRedis();
    const superAdmin = makeUser(Role.SUPER_ADMIN, { sub: 'super-admin-p3', mfaVerified: true });
    const orderStaff = makeUser(Role.ORDER_STAFF, { sub: 'order-staff-p3', mfaVerified: true });

    const origKey = 'chat-proofs/original/sess-stream-p3/att-orig-01.png';
    const redactedKey = 'chat-proofs/redacted/sess-stream-p3/att-orig-01.png';

    const { proxy, calls } = createStubProxy(async (opts) => {
      if (opts.url.endsWith('/internal/chat/sessions/sess-stream-p3/attachments/att-orig-01')) {
        return okJson({
          success: true,
          data: {
            attachment: {
              id: 'att-orig-01',
              sessionId: 'sess-stream-p3',
              imageCategory: ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF,
              minioBucket: 'atelier-private-tryon',
              minioObjectKey: redactedKey,
              originalPrivateBucket: CHAT_PRIVATE_DOCUMENTS_BUCKET,
              originalPrivateObjectKey: origKey,
            },
          },
        });
      }
      if (opts.url.endsWith('/internal/chat/messages/msg-stream-01/attachments/0')) {
        return okJson({
          success: true,
          data: {
            sessionId: 'sess-stream-p3',
            attachment: {
              id: 'att-orig-01',
              sessionId: 'sess-stream-p3',
              imageCategory: ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF,
              originalPrivateBucket: CHAT_PRIVATE_DOCUMENTS_BUCKET,
              originalPrivateObjectKey: origKey,
            },
          },
        });
      }
      if (
        opts.method === 'GET' &&
        opts.url.includes('/internal/media/private-documents') &&
        opts.url.includes('bucket=atelier-documents') &&
        opts.url.includes(encodeURIComponent(origKey))
      ) {
        return okBinary(ORIGINAL_PROOF_PNG_BYTES, 'image/png');
      }
      if (
        opts.method === 'POST' &&
        opts.url.endsWith('/internal/chat/sessions/sess-stream-p3/crypto-shred')
      ) {
        return okJson({
          success: true,
          data: {
            shredded: true,
            dekStatus: 'SHREDDED',
            shreddedAt: '2026-12-21T03:00:00.000Z',
            attachmentObjectKeys: [redactedKey],
            originalPrivateObjectKeys: [origKey],
          },
        });
      }
      if (opts.method === 'DELETE' && opts.url.includes('/internal/media/private-documents')) {
        return okJson({ success: true, data: { deleted: true } });
      }
      if (
        opts.method === 'DELETE' &&
        (opts.url.includes('/internal/forensics/receipt-object') ||
          opts.url.includes('/internal/forensics/original-proof-object'))
      ) {
        return okJson({ success: true, deleted: true });
      }
      return okJson({ success: false }, 404);
    });

    const auditRecordMock = vi.fn(async () => 'audit-diamond-p3-01');
    const audit = { record: auditRecordMock } as unknown as AuditLoggerService;
    const jwtVerifier = {
      verifyRequestOptional: vi.fn(async () => null),
    } as unknown as JwtVerifierService;
    const gw = new RealtimeGateway(config, jwtVerifier, proxy, redis);
    const rootGw = new RootRealtimeGateway(config, jwtVerifier, proxy, redis);
    const adminCtrl = new AdminStage9aChatbotController(config, proxy, redis, audit, gw, rootGw);
    const adminGuard = new AdminPortalGuard(new Reflector(), config);

    // 2A. ORDER_STAFF blocked with 403 Forbidden at BOTH AdminPortalGuard and controller assertSuperAdmin
    expect(() =>
      adminGuard.canActivate(
        createGuardContext(
          orderStaff,
          AdminStage9aChatbotController.prototype
            .getChatbotAttachmentOriginalImage as (...args: unknown[]) => unknown,
          AdminStage9aChatbotController,
        ),
      ),
    ).toThrow(HttpException);

    await expect(
      adminCtrl.getChatbotAttachmentOriginalImage(
        'sess-stream-p3',
        'att-orig-01',
        createMockReq() as unknown as Request,
        createCaptureRes().res,
        orderStaff,
      ),
    ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });

    await expect(
      adminCtrl.getChatMessageAttachmentOriginalImage(
        'msg-stream-01',
        '0',
        'sess-stream-p3',
        createMockReq() as unknown as Request,
        createCaptureRes().res,
        orderStaff,
      ),
    ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });

    expect(calls.filter((c) => c.url.includes('/internal/media/private-documents'))).toHaveLength(
      0,
    );

    // 2B. SUPER_ADMIN streams original image from `atelier-documents` (:4003) -> 200 OK + audit log
    const superCap1 = createCaptureRes();
    await adminCtrl.getChatbotAttachmentOriginalImage(
      'sess-stream-p3',
      'att-orig-01',
      createMockReq() as unknown as Request,
      superCap1.res,
      superAdmin,
    );
    expect(superCap1.getStatus()).toBe(HttpStatus.OK);
    expect(superCap1.getContentType()).toBe('image/png');
    expect(superCap1.getHeaders()['cache-control']).toBe('private, no-store');
    expect(Buffer.compare(superCap1.getBody() as Buffer, ORIGINAL_PROOF_PNG_BYTES)).toBe(0);
    expect(auditRecordMock).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: superAdmin.sub,
        action: 'ADMIN_VIEW_UNREDACTED_ORDER_PROOF',
        resourceId: 'sess-stream-p3',
      }),
    );

    const superCap2 = createCaptureRes();
    await adminCtrl.getChatMessageAttachmentOriginalImage(
      'msg-stream-01',
      '0',
      'sess-stream-p3',
      createMockReq() as unknown as Request,
      superCap2.res,
      superAdmin,
    );
    expect(superCap2.getStatus()).toBe(HttpStatus.OK);
    expect(superCap2.getContentType()).toBe('image/png');

    // 2C. Crypto-Shred deletes private original in `atelier-documents` via :4003 DELETE /internal/media/private-documents
    const shredCap = createCaptureRes();
    await adminCtrl.cryptoShredSessionPii(
      'sess-stream-p3',
      {
        reason: 'Yêu cầu xóa dữ liệu cá nhân & chứng từ gốc theo chuẩn GDPR/NĐ13',
        purgeReceiptImages: true,
      },
      createMockReq() as unknown as Request,
      shredCap.res,
      superAdmin,
    );
    expect(shredCap.getStatus()).toBe(HttpStatus.OK);
    const mediaOrigDeletes = calls.filter(
      (c) =>
        c.method === 'DELETE' &&
        c.url.includes('/internal/media/private-documents') &&
        c.url.includes('bucket=atelier-documents') &&
        c.url.includes(encodeURIComponent(origKey)),
    );
    expect(mediaOrigDeletes).toHaveLength(1);
  });

  it('3) Dashless Transfer & Receipt Reference Resolution (:4006 & :4007): resolves ORD2026... and BL2026... for rightful owner and enforces strict Zero-IDOR against cross-customer probing', async () => {
    const config = createMockConfig();
    const redis = createStatefulRedis();
    const tokenSvc = new GuestOrderTokenService(config);
    const owner = makeUser(Role.CUSTOMER, { sub: 'cust-owner-dashless', mfaVerified: false });
    const attacker = makeUser(Role.CUSTOMER, { sub: 'cust-attacker-dashless', mfaVerified: false });

    const { proxy } = createStubProxy(async (opts) => {
      // Simulate paginated /v1/orders/me not containing historical archived order ORD-202612-8899
      if (opts.url.endsWith('/v1/orders/me')) {
        return okJson({ success: true, data: [] });
      }
      if (
        opts.url.includes('/v1/orders/me/resolve-reference') ||
        opts.url.includes('/internal/orders/resolve-reference')
      ) {
        if (opts.url.includes('/v1/orders/me/resolve-reference')) {
          expect(opts.extraHeaders?.['x-internal-secret']).toBeUndefined();
          if (opts.extraHeaders?.['x-user-id'] !== owner.sub) {
            return okJson({
              success: true,
              data: { matched: false, matchedBy: null, normalizedQuery: '', orderCode: null },
            });
          }
        }
        if (opts.url.includes('ORD2026128899') || opts.url.includes('TX2026128899')) {
          return okJson({
            success: true,
            data: {
              matched: true,
              matchedBy: 'COMPACT_ORDER_CODE',
              normalizedQuery: 'ORD2026128899',
              orderCode: 'ORD-202612-8899',
              orderId: 'ord-8899',
              customerId: owner.sub,
              orderStatus: 'DELIVERED',
              paymentStatus: 'PAID',
              grandTotalVnd: 3_200_000,
            },
          });
        }
        return okJson({
          success: true,
          data: { matched: false, matchedBy: null, normalizedQuery: '', orderCode: null },
        });
      }
      if (opts.url.includes('/v1/receipts/internal/resolve-reference')) {
        if (opts.url.includes('BL2026128899')) {
          return okJson({
            success: true,
            data: {
              matched: true,
              matchedBy: 'COMPACT_RECEIPT_NUMBER',
              normalizedQuery: 'BL2026128899',
              orderCode: 'ORD-202612-8899',
              orderId: 'ord-8899',
              receiptNumber: 'BL-202612-8899',
              receiptType: 'PAYMENT',
              receiptAmountVnd: 3_200_000,
            },
          });
        }
        return okJson({
          success: true,
          data: { matched: false, matchedBy: null, normalizedQuery: '', orderCode: null },
        });
      }
      if (opts.url.endsWith('/v1/orders/ORD-202612-8899')) {
        const callerId = opts.extraHeaders?.['x-user-id'];
        if (callerId !== owner.sub) {
          return okJson({ success: false, error: { code: 'FORBIDDEN' } }, 403);
        }
        return okJson({
          success: true,
          data: {
            id: 'ord-8899',
            orderCode: 'ORD-202612-8899',
            userId: owner.sub,
            status: 'DELIVERED',
            paymentStatus: 'PAID',
            grandTotalVnd: 3_200_000,
            paidAmountVnd: 3_200_000,
            paidAt: '2026-12-18T10:00:00.000Z',
            deliveredAt: '2026-12-19T10:00:00.000Z',
            weightedAvgCostVnd: 1_100_000,
            cogsTotalVnd: 1_100_000,
            items: [
              {
                id: 'oi-8899',
                productName: 'Đầm Dạ Hội Lụa TryVibe',
                skuCode: 'TV-GOWN-S',
                qty: 1,
                unitPriceVnd: 3_200_000,
                cost_price_vnd: 1_100_000,
                isReturnable: true,
              },
            ],
          },
        });
      }
      if (opts.url.endsWith('/v1/orders/ORD-202612-8899/rma')) {
        return okJson({ success: true, data: [] });
      }
      if (opts.url.endsWith('/v1/receipts/by-order/ORD-202612-8899')) {
        return okJson({
          success: true,
          data: [
            {
              id: 'rcpt-8899',
              receiptNumber: 'BL-202612-8899',
              orderCode: 'ORD-202612-8899',
              receiptType: 'PAYMENT',
              amountVnd: 3_200_000,
            },
          ],
        });
      }
      if (opts.url.endsWith('/v1/payments/sepay/status/ORD-202612-8899')) {
        return okJson({
          success: true,
          data: { paid: true, status: 'PAID', amountVnd: 3_200_000 },
        });
      }
      if (opts.url.endsWith('/v1/payments/transactions/ORD-202612-8899')) {
        return okJson({
          success: true,
          data: [{ id: 'tx-8899', txType: 'CHARGE', status: 'PAID', amountVnd: 3_200_000 }],
        });
      }
      return okJson({ success: false }, 404);
    });

    const proofSvc = new OrderProofVerificationService(config, proxy);
    const crossCheckSvc = new ReceiptErpCrossCheckService(config, proxy, redis, tokenSvc);

    // 3A. Owner resolves dashless transfer memo `CK ORD2026128899` via :4006 resolve-reference
    const ownerOrdRes = await proofSvc.verifyOrderProof({
      actor: { userId: owner.sub, email: owner.email, loyaltyTier: 'GOLD', roles: owner.roles },
      rawText: 'IBFT NGUYEN MINH ANH CK ORD2026128899',
      extractedAmountVnd: 3_200_000,
      now: Date.parse('2026-12-21T03:00:00.000Z'),
    });
    expect(ownerOrdRes.verified).toBe(true);
    expect(ownerOrdRes.verifiedOrderContext.orderCode).toBe('ORD-202612-8899');
    expect(ownerOrdRes.verifiedOrderContext.matchedBy).toBe(
      VerifiedOrderProofMatchedBy.TRANSFER_MEMO,
    );
    expect(ownerOrdRes.reconciliationDiffVnd).toBe(0);
    expect(findMatchingKeys(ownerOrdRes, FORBIDDEN_LAYER5_COST_KEY_RE)).toEqual([]);

    // 3B. Owner resolves dashless receipt reference `BL2026128899` via :4007 resolve-reference
    const ownerReceiptRes = await proofSvc.verifyOrderProof({
      actor: { userId: owner.sub, email: owner.email, loyaltyTier: 'GOLD', roles: owner.roles },
      rawText: 'THANH TOAN BIEN LAI BL2026128899',
      extractedAmountVnd: 3_200_000,
      now: Date.parse('2026-12-21T03:00:00.000Z'),
    });
    expect(ownerReceiptRes.verified).toBe(true);
    expect(ownerReceiptRes.verifiedOrderContext.orderCode).toBe('ORD-202612-8899');
    expect(ownerReceiptRes.verifiedOrderContext.receiptNumber).toBe('BL-202612-8899');

    // 3C. ReceiptErpCrossCheckService resolves dashless `ORD2026128899` for owner
    const ownerCrossCheck = await crossCheckSvc.evaluateBankReceiptCrossCheck({
      attachmentType: 'BANK_RECEIPT',
      aiVerdict: ReceiptForensicsVerdict.CLEAN,
      receiptExtraction: {
        isFinancialReceipt: true,
        documentClass: ReceiptDocumentClass.BANK_TRANSFER_RECEIPT,
        receiptConfidence: 0.95,
        semanticSignals: ['TRANSFER_SUCCESS'],
        extractedAmountVnd: 3_200_000,
        amountRawText: '3.200.000 VND',
        currency: 'VND',
        extractedOrderCode: 'ORD2026128899',
        transactionRef: 'FT2635588990',
        bankOrWalletName: 'Vietcombank',
        receiverNameHint: 'TRYVIBE FASHION',
        receiverAccountLast4: null,
        transactionTimestampText: '18/12/2026 17:00',
        missingRequiredFields: [],
      },
      transferContentHint: 'CK ORD2026128899',
      sessionId: 'sess-dashless-01',
      req: createMockReq(),
      user: owner,
      guestSessionId: 'guest-01',
      actorKeyHash: 'hash-owner',
      clientIp: '127.0.0.1',
      correlationId: 'corr-owner-dashless',
    });
    expect(ownerCrossCheck.finalVerdict).toBe(ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH);
    expect(ownerCrossCheck.erpReceiptCrossCheck.matchedOrderCode).toBe('ORD-202612-8899');

    // 3D. ZERO-IDOR: Foreign authenticated attacker probing `ORD2026128899` & `BL2026128899` gets 0 order details!
    const attackerOrdRes = await proofSvc.verifyOrderProof({
      actor: {
        userId: attacker.sub,
        email: attacker.email,
        loyaltyTier: 'BRONZE',
        roles: attacker.roles,
      },
      rawText: 'CK ORD2026128899 BL2026128899',
      extractedAmountVnd: 3_200_000,
      now: Date.parse('2026-12-21T03:00:00.000Z'),
    });
    expect(attackerOrdRes.verified).toBe(false);
    expect(attackerOrdRes.verifiedOrderContext.orderCode).toBeNull();
    expect(attackerOrdRes.verifiedOrderContext.grandTotalVnd).toBeNull();
    expect(attackerOrdRes.verifiedOrderContext.items).toEqual([]);

    const attackerCrossCheck = await crossCheckSvc.evaluateBankReceiptCrossCheck({
      attachmentType: 'BANK_RECEIPT',
      aiVerdict: ReceiptForensicsVerdict.CLEAN,
      receiptExtraction: {
        isFinancialReceipt: true,
        documentClass: ReceiptDocumentClass.BANK_TRANSFER_RECEIPT,
        receiptConfidence: 0.95,
        semanticSignals: ['TRANSFER_SUCCESS'],
        extractedAmountVnd: 3_200_000,
        amountRawText: '3.200.000 VND',
        currency: 'VND',
        extractedOrderCode: 'ORD2026128899',
        transactionRef: 'FT2635588991',
        bankOrWalletName: 'Vietcombank',
        receiverNameHint: 'TRYVIBE FASHION',
        receiverAccountLast4: null,
        transactionTimestampText: '18/12/2026 17:00',
        missingRequiredFields: [],
      },
      sessionId: 'sess-dashless-02',
      req: createMockReq(),
      user: attacker,
      guestSessionId: 'guest-02',
      actorKeyHash: 'hash-attacker',
      clientIp: '127.0.0.1',
      correlationId: 'corr-attacker-dashless',
    });
    expect(attackerCrossCheck.finalVerdict).toBe(
      ReceiptForensicsVerdict.FORGED_OR_REUSED_RECEIPT,
    );
    expect(attackerCrossCheck.erpReceiptCrossCheck.matchStatus).toBe(
      ErpReceiptCrossCheckMatchStatus.UNVERIFIED_ORDER_OWNERSHIP,
    );
    expect(attackerCrossCheck.erpReceiptCrossCheck.matchedOrderCode).toBeNull();
    expect(attackerCrossCheck.erpReceiptCrossCheck.expectedOrderTotalVnd).toBeNull();
  });

  it('4) Security & Isolation Locks: CustomerAuthGuard (401 AUTH_REQUIRED_FOR_SERVICE), 0 INTERNAL_WHISPER / SESSION_AUTO_ASSIGNED / ragCitations on Storefront REST & Socket.io, Layer-5 WAC/COGS Redaction, and BFF_PG_IMPORTS === 0', async () => {
    const config = createMockConfig();
    const redis = createStatefulRedis();
    const jwtVerifier = {
      verifyRequestOptional: vi.fn(async () => null),
      verifyRequest: vi.fn(async () => {
        throw new Error('Unauthenticated');
      }),
    } as unknown as JwtVerifierService;
    const { proxy } = createStubProxy(async () => okJson({ success: true }));

    // 4A. CustomerAuthGuard blocks unauthenticated submit-size-exchange with 401 AUTH_REQUIRED_FOR_SERVICE
    const customerGuard = new CustomerAuthGuard(jwtVerifier, config);
    await expect(
      customerGuard.canActivate(
        createGuardContext(
          undefined,
          StorefrontStage9aChatController.prototype.submitSizeExchange as (
            ...args: unknown[]
          ) => unknown,
          StorefrontStage9aChatController,
        ),
      ),
    ).rejects.toMatchObject({
      status: HttpStatus.UNAUTHORIZED,
      response: expect.objectContaining({
        code: 'AUTH_REQUIRED_FOR_SERVICE',
      }),
    });

    // 4B. Storefront REST sanitizer strips INTERNAL_WHISPER (@TryVibe AI), ragCitations, and WAC/COGS
    const rawSessionPayload = {
      session: {
        id: 'sess-iso-01',
        lastMessageVisibility: ChatMessageVisibility.INTERNAL_WHISPER,
        lastMessagePreview: '@TryVibe AI kiểm tra biên lợi nhuận nội bộ',
        unreadStaffCount: 3,
      },
      messages: [
        {
          id: 'm-public-1',
          visibility: ChatMessageVisibility.PUBLIC,
          contentRedacted: 'Dạ TryVibe AI xin chào Quý khách!',
          ragCitations: [{ docId: 'RULE_SIZE_EXCHANGE_POLICY', score: 0.96 }],
          appliedRuleIds: ['RULE_SIZE_EXCHANGE_POLICY'],
          weightedAvgCostVnd: 450_000,
          cogsTotalVnd: 450_000,
        },
        {
          id: 'm-whisper-2',
          visibility: ChatMessageVisibility.INTERNAL_WHISPER,
          contentRedacted: '@TryVibe AI kiểm tra đơn #ORD-2026-000777',
          whisperMetadata: { suggestedCustomerReplyVi: 'Dạ đơn đang giao ạ.' },
        },
      ],
      messageCount: 2,
    };

    const sfClean = sanitizeStorefrontChatPayload(
      stripInternalWhisperMessagesForStorefront(rawSessionPayload),
    );
    expect(sfClean.messages).toHaveLength(1);
    expect(sfClean.messages[0]?.id).toBe('m-public-1');
    expect(sfClean.messages[0]?.ragCitations).toEqual([]);
    expect(sfClean.messages[0]?.appliedRuleIds).toEqual([]);
    expect(sfClean.session.lastMessagePreview).toBeNull();
    expect((sfClean.session as Record<string, unknown>).unreadStaffCount).toBeUndefined();
    expect(sfClean.messageCount).toBe(1);
    expect(findMatchingKeys(sfClean, FORBIDDEN_LAYER5_COST_KEY_RE)).toEqual([]);

    // Layer-5 cost redaction across CUSTOMER, ORDER_STAFF, CATALOG_AI_OPERATOR
    const sampleCostPayload = {
      skuCode: 'TV-SILK-M',
      retailPriceVnd: 2_850_000,
      costPriceVnd: 910_000,
      weightedAvgCostVnd: 910_000,
      cogsVnd: 910_000,
      grossMarginPct: 68.07,
    };
    for (const restrictedRole of [Role.CUSTOMER, Role.ORDER_STAFF, Role.CATALOG_AI_OPERATOR]) {
      const redacted = redactBffLayer5Fields(sampleCostPayload, [restrictedRole]);
      expect(findMatchingKeys(redacted, FORBIDDEN_LAYER5_COST_KEY_RE)).toEqual([]);
      expect(redacted.retailPriceVnd).toBe(2_850_000);
    }

    // 4C. Socket.io 2-Layer Isolation: INTERNAL_WHISPER & SESSION_AUTO_ASSIGNED NEVER hit customer room or customer replay
    const io = createMockIoServer();
    const gw = new RealtimeGateway(config, jwtVerifier, proxy, redis);
    gw.server = io.server;

    gw.emitAdminInternalWhisper(
      'staff-01',
      'sess-iso-01',
      {
        sessionId: 'sess-iso-01',
        visibility: ChatMessageVisibility.INTERNAL_WHISPER,
        whisperMessage: {
          id: 'm-whisper-direct',
          visibility: ChatMessageVisibility.INTERNAL_WHISPER,
          contentRedacted: 'Tham mưu nội bộ CSKH — Khách không thấy',
        },
      },
      {
        sessionId: 'sess-iso-01',
        visibility: ChatMessageVisibility.INTERNAL_WHISPER,
        notificationOnly: true,
      },
      { channel: ChatChannel.STOREFRONT, notifyAdminQueue: true },
    );

    const whisperRecorded = await recordChatEventForReplay(
      'sess-iso-01',
      CHAT_SOCKET_EVENTS.MESSAGE,
      {
        channel: ChatChannel.STOREFRONT,
        visibility: ChatMessageVisibility.INTERNAL_WHISPER,
        message: {
          id: 'm-whisper-live',
          visibility: ChatMessageVisibility.INTERNAL_WHISPER,
          contentRedacted: 'Tham mưu nội bộ CSKH — Khách không thấy',
        },
      },
      { notifyAdminQueue: true },
    );
    gw.emitChatEvent('sess-iso-01', CHAT_SOCKET_EVENTS.MESSAGE, whisperRecorded, {
      notifyAdminQueue: true,
    });

    const autoAssignRecorded = await recordChatEventForReplay(
      'sess-iso-01',
      CHAT_SOCKET_EVENTS.SESSION_AUTO_ASSIGNED,
      {
        channel: ChatChannel.STOREFRONT,
        status: ChatSessionStatus.AGENT_HANDLING,
        assignedAgentId: 'staff-01',
        rmaCode: 'RMA-2026-0001',
      },
      { notifyAdminQueue: true },
    );
    gw.emitChatEvent(
      'sess-iso-01',
      CHAT_SOCKET_EVENTS.SESSION_AUTO_ASSIGNED,
      autoAssignRecorded,
      { notifyAdminQueue: true },
    );

    const customerRoom = getChatSessionRoom('sess-iso-01');
    expect(io.emitted.length).toBeGreaterThanOrEqual(3);
    for (const emission of io.emitted) {
      expect(emission.rooms).not.toContain(customerRoom);
      expect(emission.rooms.every((room) => room.startsWith('admin:'))).toBe(true);
    }

    const replayedToCustomer: Array<{ event: string; data: unknown }> = [];
    const fakeCustomerSocket = {
      id: 'sock-customer-iso',
      handshake: { headers: {}, auth: { guestSessionId: 'guest-iso-01' }, address: '127.0.0.1' },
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
      sessionId: 'sess-iso-01',
      guestSessionId: 'guest-iso-01',
    });
    expect(replayedToCustomer).toEqual([]);

    // 4D. Architectural Invariant: BFF_PG_IMPORTS === 0 across all non-test source files in apps/bff/src
    const bffSrcDir = path.resolve(__dirname, '..');
    const sourceFiles = collectTypeScriptFiles(bffSrcDir);
    expect(sourceFiles.length).toBeGreaterThan(10);

    const pgImportViolations: string[] = [];
    const rawDriverTokens = ['p' + 'g', 'p' + 'g-pool', '@electric-sql/' + 'pglite'].join('|');
    const forbiddenPgModuleRe = new RegExp(
      `(?:from\\s+['"](?:${rawDriverTokens})['"]|require\\(\\s*['"](?:${rawDriverTokens})['"]\\s*\\))`,
    );
    const poolSymbolTokens = [
      'create' + 'PgPool',
      'create' + 'PostgresPool',
      'create' + 'DbClient',
      'openRawPglite' + 'Directory',
      'Atelier' + 'PgClient',
    ].join('|');
    const forbiddenDbClientPgSymbolRe = new RegExp(`\\b(?:${poolSymbolTokens})\\b`);
    for (const file of sourceFiles) {
      const content = fs.readFileSync(file, 'utf8');
      if (forbiddenPgModuleRe.test(content) || forbiddenDbClientPgSymbolRe.test(content)) {
        pgImportViolations.push(path.relative(bffSrcDir, file));
      }
    }
    expect(pgImportViolations).toEqual([]);
  });
});
