import 'reflect-metadata';
import { HttpStatus } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CHAT_ADMIN_QUEUE_ROOM,
  CHAT_SOCKET_EVENTS,
  ChatChannel,
  ChatSessionStatus,
  getChatSessionRoom,
  Role,
  type JwtAccessPayload,
} from '@atelier/contracts';
import type { Response } from 'express';
import type { Server } from 'socket.io';
import { AdminStage9aChatbotController } from '../admin/admin-stage9a-chatbot.controller';
import {
  HttpProxyService,
  type ProxyRequestOptions,
  type ProxyResponseResult,
} from '../common/http-proxy.service';
import type { BffRedisService } from '../common/redis.service';
import { DEFAULT_CSRF_ORIGINS, type BffConfig } from '../config/env';
import {
  CHAT_ADMIN_QUEUE_REPLAY_KEY,
  CHAT_REPLAY_KEY_PREFIX,
  clearChatReplayMemoryForTests,
  RealtimeGateway,
  recordChatEventForReplay,
  RootRealtimeGateway,
} from '../realtime/realtime.gateway';
import { StorefrontStage9aChatController } from '../storefront/storefront-stage9a-chat.controller';
import type { AuditLoggerService } from './audit-logger.service';
import type { AuthenticatedRequest } from './auth-types';
import type { JwtVerifierService } from './jwt-verifier.service';

const SAMPLE_INTERNAL_CITATIONS = [
  {
    sourceId: 'RULE_RETURN_EXCHANGE_POLICY',
    title: 'RULE_RETURN_EXCHANGE_POLICY — Nội bộ đổi trả 7–14 ngày',
    snippet: 'Kiểm tra cột delivered_at trong bảng orders trước khi duyệt RMA tự động.',
    score: 0.94,
  },
  {
    sourceId: 'RULE_PROOF_VALIDATION',
    title: 'RULE_PROOF_VALIDATION — Đối soát chứng từ thanh toán',
    snippet: 'Đối chiếu receipt_verify_token và order_payment_status.',
    score: 0.91,
  },
];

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
    revalidateSecret: 'reval-secret',
    internalServiceSecret: 'internal-secret-citations-test',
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

function makeUser(role: Role): JwtAccessPayload {
  const now = Math.floor(Date.now() / 1000);
  return {
    sub: `user-${role.toLowerCase()}`,
    email: `${role.toLowerCase()}@tryvibe.local`,
    roles: [role],
    permissions: [],
    permissionVersion: 1,
    loyaltyTier: 'GOLD',
    supplierId: null,
    mfaVerified: true,
    jti: `jti-${role.toLowerCase()}`,
    iat: now,
    exp: now + 3600,
  };
}

function createMockRedis(): {
  redis: BffRedisService;
  replayLists: Map<string, string[]>;
} {
  const kv = new Map<string, string>();
  const replayLists = new Map<string, string[]>();
  const redis = {
    getSafe: vi.fn(async (key: string) => kv.get(key) ?? null),
    setSafe: vi.fn(async (key: string, value: string) => {
      kv.set(key, value);
      return true;
    }),
    delSafe: vi.fn(async (key: string) => {
      kv.delete(key);
      return true;
    }),
    incrWithTtlSafe: vi.fn(async (key: string) => {
      const next = (Number(kv.get(key) ?? '0') || 0) + 1;
      kv.set(key, String(next));
      return { count: next, ttlSeconds: 60 };
    }),
    pushReplayEventSafe: vi.fn(async (key: string, entry: string) => {
      const list = replayLists.get(key) ?? [];
      list.push(entry);
      replayLists.set(key, list);
      return true;
    }),
    getReplayEventsSafe: vi.fn(async (key: string) => replayLists.get(key) ?? []),
  } as unknown as BffRedisService;
  return { redis, replayLists };
}

function createStubProxy(
  handler: (opts: ProxyRequestOptions) => Promise<ProxyResponseResult> | ProxyResponseResult,
): { proxy: HttpProxyService; calls: ProxyRequestOptions[] } {
  const calls: ProxyRequestOptions[] = [];
  const realProxy = new HttpProxyService(createMockBffConfig());
  const proxy = {
    request: vi.fn(async (opts: ProxyRequestOptions) => {
      calls.push(opts);
      return handler(opts);
    }),
    sendProxyResponse: (
      res: Response,
      result: ProxyResponseResult,
      transform?: (payload: unknown) => unknown,
    ) => realProxy.sendProxyResponse(res, result, transform),
    extractClientIp: () => '127.0.0.1',
  } as unknown as HttpProxyService;
  return { proxy, calls };
}

function createCaptureRes(): {
  res: Response;
  getStatus: () => number;
  getBody: () => unknown;
} {
  let statusCode = 200;
  let body: unknown = null;
  const headers = new Map<string, string>();
  const res = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(payload: unknown) {
      body = payload;
      return this;
    },
    send(payload: unknown) {
      body = payload;
      return this;
    },
    setHeader(name: string, val: string) {
      headers.set(name.toLowerCase(), String(val));
      return this;
    },
    getHeader(name: string) {
      return headers.get(name.toLowerCase());
    },
  } as unknown as Response;
  return {
    res,
    getStatus: () => statusCode,
    getBody: () => body,
  };
}

function createMockReq(
  headers: Record<string, string> = {},
  user: JwtAccessPayload | null = null,
  body?: unknown,
): AuthenticatedRequest {
  return {
    headers: { ...headers },
    cookies: {},
    socket: { remoteAddress: '127.0.0.1' },
    user: user ?? undefined,
    body,
  } as unknown as AuthenticatedRequest;
}

describe('Storefront Chat Citation Stripping & Redacted Receipt Image BFF Guarantees', () => {
  afterEach(() => {
    clearChatReplayMemoryForTests();
  });

  it('strips ragCitations, rag_citations, rag_citations_jsonb, and citations across sendMessage, getSessionDetail, and listSessions on Storefront while keeping Admin Portal intact', async () => {
    const config = createMockBffConfig();
    const { redis } = createMockRedis();
    const customer = makeUser(Role.CUSTOMER);
    const superAdmin = makeUser(Role.SUPER_ADMIN);

    const { proxy } = createStubProxy(async (opts) => {
      if (opts.url.includes('/internal/chatbot/storefront/sessions/sess-cit-1/messages')) {
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: {
              session: { id: 'sess-cit-1', status: ChatSessionStatus.ACTIVE },
              message: {
                id: 'msg-asst-1',
                senderType: 'AI_BOT',
                content: 'Đơn hàng của Quý khách đủ điều kiện đổi size trong 14 ngày.',
                ragCitations: SAMPLE_INTERNAL_CITATIONS,
                rag_citations: SAMPLE_INTERNAL_CITATIONS,
                rag_citations_jsonb: SAMPLE_INTERNAL_CITATIONS,
                citations: SAMPLE_INTERNAL_CITATIONS,
              },
              assistantMessage: {
                id: 'msg-asst-1',
                content: 'Đơn hàng của Quý khách đủ điều kiện đổi size trong 14 ngày.',
                ragCitations: SAMPLE_INTERNAL_CITATIONS,
              },
            },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      if (opts.url.includes('/internal/chatbot/storefront/sessions/sess-cit-1')) {
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: {
              session: { id: 'sess-cit-1', status: ChatSessionStatus.ACTIVE },
              messages: [
                {
                  id: 'msg-1',
                  senderType: 'AI_BOT',
                  content: 'Xin chào Quý khách.',
                  ragCitations: SAMPLE_INTERNAL_CITATIONS,
                  citations: SAMPLE_INTERNAL_CITATIONS,
                },
              ],
            },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      if (opts.url.includes('/internal/chatbot/storefront/sessions')) {
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: {
              sessions: [
                {
                  id: 'sess-cit-1',
                  lastMessage: {
                    id: 'msg-1',
                    ragCitations: SAMPLE_INTERNAL_CITATIONS,
                  },
                },
              ],
            },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      if (opts.url.includes('/internal/chatbot/admin/sessions/sess-cit-1')) {
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: {
              session: { id: 'sess-cit-1', status: ChatSessionStatus.ACTIVE },
              messages: [
                {
                  id: 'msg-1',
                  senderType: 'AI_BOT',
                  content: 'Đơn hàng đủ điều kiện.',
                  ragCitations: SAMPLE_INTERNAL_CITATIONS,
                },
              ],
            },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      // Customer orders profile lookup (empty list for clean customer)
      return {
        status: 200,
        ok: true,
        body: { success: true, data: { orders: [], total: 0 } },
        rawText: '{}',
        contentType: 'application/json',
        setCookies: [],
      };
    });

    const jwtVerifier = {
      verifyRequestOptional: vi.fn(async () => customer),
      verifyAccessToken: vi.fn(async () => customer),
    } as unknown as JwtVerifierService;

    const realtimeGateway = new RealtimeGateway(config, jwtVerifier, proxy, redis);
    const rootGateway = new RootRealtimeGateway(config, jwtVerifier, proxy, redis);
    const sfCtrl = new StorefrontStage9aChatController(
      config,
      proxy,
      redis,
      jwtVerifier,
      realtimeGateway,
      rootGateway,
    );

    // 1. sendMessage -> ragCitations / rag_citations / citations MUST be [] and ZERO RULE_* / delivered_at!
    const sendRes = createCaptureRes();
    await sfCtrl.sendMessage(
      'sess-cit-1',
      { message: 'Chính sách đổi size thế nào?' },
      createMockReq({ authorization: 'Bearer tok' }, customer),
      sendRes.res,
    );
    expect(sendRes.getStatus()).toBe(HttpStatus.OK);
    const sendJson = JSON.stringify(sendRes.getBody());
    expect(sendJson).not.toContain('RULE_RETURN_EXCHANGE_POLICY');
    expect(sendJson).not.toContain('RULE_PROOF_VALIDATION');
    expect(sendJson).not.toContain('delivered_at');
    expect(sendJson).not.toContain('rag_citations_jsonb');
    const sendData = (sendRes.getBody() as { data: Record<string, unknown> }).data;
    expect((sendData.message as { ragCitations: unknown[] }).ragCitations).toEqual([]);
    expect((sendData.message as { rag_citations: unknown[] }).rag_citations).toEqual([]);
    expect((sendData.message as { citations: unknown[] }).citations).toEqual([]);
    expect((sendData.assistantMessage as { ragCitations: unknown[] }).ragCitations).toEqual([]);

    // 2. getSessionById -> ragCitations stripped across messages
    const detailRes = createCaptureRes();
    await sfCtrl.getSessionById(
      'sess-cit-1',
      createMockReq({ authorization: 'Bearer tok' }, customer),
      detailRes.res,
    );
    expect(detailRes.getStatus()).toBe(HttpStatus.OK);
    const detailJson = JSON.stringify(detailRes.getBody());
    expect(detailJson).not.toContain('RULE_RETURN_EXCHANGE_POLICY');
    expect(detailJson).not.toContain('delivered_at');
    const detailData = (detailRes.getBody() as { data: { messages: Array<{ ragCitations: unknown[] }> } }).data;
    expect(detailData.messages[0]?.ragCitations).toEqual([]);

    // 3. listSessions -> ragCitations stripped across session previews
    const listRes = createCaptureRes();
    await sfCtrl.listSessions(
      {},
      createMockReq({ authorization: 'Bearer tok' }, customer),
      listRes.res,
    );
    expect(listRes.getStatus()).toBe(HttpStatus.OK);
    expect(JSON.stringify(listRes.getBody())).not.toContain('RULE_RETURN_EXCHANGE_POLICY');

    // 4. Admin Portal (:3001) STILL preserves full RAG citations for SUPER_ADMIN QA!
    const auditLogger = { record: vi.fn(async () => 'audit-1') } as unknown as AuditLoggerService;
    const adminCtrl = new AdminStage9aChatbotController(
      config,
      proxy,
      redis,
      auditLogger,
      realtimeGateway,
      rootGateway,
    );
    const adminRes = createCaptureRes();
    await adminCtrl.getChatbotSessionDetail(
      'sess-cit-1',
      createMockReq({}, superAdmin),
      adminRes.res,
      superAdmin,
    );
    expect(adminRes.getStatus()).toBe(HttpStatus.OK);
    const adminData = (adminRes.getBody() as { data: { messages: Array<{ ragCitations: unknown[] }> } }).data;
    expect(adminData.messages[0]?.ragCitations).toHaveLength(2);
    expect(JSON.stringify(adminRes.getBody())).toContain('RULE_RETURN_EXCHANGE_POLICY');
  });

  it('strips ragCitations from Socket.io customer session room and customer replay buffer while preserving citations for admin:chat-queue', async () => {
    const config = createMockBffConfig();
    const { redis, replayLists } = createMockRedis();
    const { proxy } = createStubProxy(async () => ({
      status: 200,
      ok: true,
      body: { success: true, data: {} },
      rawText: '{}',
      contentType: 'application/json',
      setCookies: [],
    }));
    const jwtVerifier = {
      verifyRequestOptional: vi.fn(async () => null),
      verifyAccessToken: vi.fn(),
    } as unknown as JwtVerifierService;

    const gateway = new RealtimeGateway(config, jwtVerifier, proxy, redis);
    const emittedByRoom: Array<{ rooms: string[]; event: string; payload: unknown }> = [];

    const makeRoomEmitter = (rooms: string[]) => ({
      to(nextRoom: string) {
        return makeRoomEmitter([...rooms, nextRoom]);
      },
      emit(event: string, payload: unknown) {
        emittedByRoom.push({ rooms, event, payload });
      },
    });
    (gateway as unknown as { server: Server }).server = {
      to(room: string) {
        return makeRoomEmitter([room]);
      },
    } as unknown as Server;

    const sessionId = 'sess-ws-cit-01';
    const rawEvent = {
      channel: ChatChannel.STOREFRONT,
      status: ChatSessionStatus.ACTIVE,
      message: {
        id: 'msg-ws-1',
        senderType: 'AI_BOT',
        content: 'TryVibe đã tiếp nhận yêu cầu của Quý khách.',
        ragCitations: SAMPLE_INTERNAL_CITATIONS,
        rag_citations_jsonb: SAMPLE_INTERNAL_CITATIONS,
        citations: SAMPLE_INTERNAL_CITATIONS,
      },
    };

    const recorded = await recordChatEventForReplay(
      sessionId,
      CHAT_SOCKET_EVENTS.MESSAGE,
      rawEvent,
      { notifyAdminQueue: true, redisOverride: redis },
    );

    gateway.emitChatEvent(sessionId, CHAT_SOCKET_EVENTS.MESSAGE, recorded, {
      notifyAdminQueue: true,
    });

    const customerRoom = getChatSessionRoom(sessionId);
    const customerEmission = emittedByRoom.find((e) => e.rooms.includes(customerRoom));
    const adminEmission = emittedByRoom.find((e) => e.rooms.includes(CHAT_ADMIN_QUEUE_ROOM));

    expect(customerEmission).toBeDefined();
    expect(adminEmission).toBeDefined();

    // Customer room MUST NEVER see internal RULE_* citations or delivered_at
    const customerJson = JSON.stringify(customerEmission?.payload);
    expect(customerJson).not.toContain('RULE_RETURN_EXCHANGE_POLICY');
    expect(customerJson).not.toContain('delivered_at');
    expect(customerJson).not.toContain('rag_citations_jsonb');
    const customerMsg = (customerEmission?.payload as { message: { ragCitations: unknown[]; citations: unknown[] } }).message;
    expect(customerMsg.ragCitations).toEqual([]);
    expect(customerMsg.citations).toEqual([]);

    // Admin queue room MUST STILL preserve full RAG citations
    const adminJson = JSON.stringify(adminEmission?.payload);
    expect(adminJson).toContain('RULE_RETURN_EXCHANGE_POLICY');

    // Customer session replay buffer MUST strip citations; Admin queue replay buffer preserves them
    const sessionReplayRaw = replayLists.get(`${CHAT_REPLAY_KEY_PREFIX}${sessionId}`) ?? [];
    const adminReplayRaw = replayLists.get(CHAT_ADMIN_QUEUE_REPLAY_KEY) ?? [];
    expect(sessionReplayRaw.length).toBeGreaterThan(0);
    expect(adminReplayRaw.length).toBeGreaterThan(0);
    expect(sessionReplayRaw.join(' ')).not.toContain('RULE_RETURN_EXCHANGE_POLICY');
    expect(adminReplayRaw.join(' ')).toContain('RULE_RETURN_EXCHANGE_POLICY');
  });

  it('uploadAttachment returns redacted Storefront imageUrl + piiRedacted metadata and strips ragCitations & originalPrivateObjectKey', async () => {
    const config = createMockBffConfig();
    const { redis } = createMockRedis();
    const customer = makeUser(Role.CUSTOMER);

    // Valid minimal 1x1 PNG bytes (passes magic bytes validation)
    const tinyPngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

    const { proxy, calls } = createStubProxy(async (opts) => {
      if (opts.url.includes('/access-check')) {
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: {
              exists: true,
              authorized: true,
              channel: ChatChannel.STOREFRONT,
              ownerUserId: customer.sub,
            },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      if (opts.url.includes('/internal/orders/')) {
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: {
              orders: [
                {
                  id: 'ord-1',
                  orderCode: 'TX-2026AD4E8F',
                  status: 'PAID',
                  paymentStatus: 'PAID',
                  totalAmountVnd: 3_490_000,
                  createdAt: new Date().toISOString(),
                },
              ],
              total: 1,
            },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      if (opts.url.includes('/internal/media/chat-sanitize')) {
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: {
              sanitizedImageBase64: tinyPngBase64,
              mimeType: 'image/png',
              piiRedacted: false,
              imageCategory: 'PAYMENT_OR_RECEIPT_PROOF',
              detectedRotationDeg: 0,
              detectedQrPayloads: [],
              receiptVerifyTokens: [],
              redactedRegions: [],
            },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      if (opts.url.includes('/internal/forensics/receipt')) {
        const bodyObj = (opts.body ?? {}) as Record<string, unknown>;
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: {
              minioBucket: 'atelier-private-tryon',
              minioObjectKey: bodyObj.storeObjectKey,
              originalPrivateBucket: 'atelier-documents',
              originalPrivateObjectKey: bodyObj.storeOriginalObjectKey,
              mimeType: 'image/png',
              byteSize: 1200,
              phashHex: 'a1b2c3d4e5f60708',
              exifSuspicious: false,
              exifFlags: [],
              qualityIssue: null,
              qualityScore: 99,
              forensicsVerdict: 'CLEAN',
              imageCategory: 'PAYMENT_OR_RECEIPT_PROOF',
              isIncompleteOrCropped: false,
              piiRedacted: true,
              redactedRegions: ['PHONE', 'ADDRESS', 'EMAIL'],
              redactedFields: ['PHONE', 'ADDRESS', 'EMAIL'],
              redactedBoxCount: 3,
              detectedRotationDeg: 0,
              detectedQrPayloads: [],
              ocrMode: 'RAPIDOCR_ONNX_CPU',
              ocrExtracted: {
                detectedAmountVnd: 3_490_000,
                detectedOrderCode: 'TX-2026AD4E8F',
                detectedBankName: null,
                detectedTxRef: null,
                maskedAccountHints: [],
              },
              receiptExtraction: {
                isFinancialReceipt: true,
                documentClass: 'BANK_TRANSFER_RECEIPT',
                receiptConfidence: 0.96,
                semanticSignals: ['SALES_OR_VAT_INVOICE', 'VND_AMOUNT', 'RECEIPT_NUMBER'],
                extractedAmountVnd: 3_490_000,
                amountRawText: '3.490.000đ',
                currency: 'VND',
                extractedOrderCode: 'TX-2026AD4E8F',
                transactionRef: null,
                bankOrWalletName: null,
                receiverNameHint: null,
                receiverAccountLast4: null,
                transactionTimestampText: null,
                missingRequiredFields: [],
              },
            },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      if (opts.url.includes('/internal/chat/sessions/sess-att-1/attachments')) {
        const bodyObj = (opts.body ?? {}) as Record<string, unknown>;
        return {
          status: 201,
          ok: true,
          body: {
            success: true,
            data: {
              attachment: {
                id: 'att-redacted-1',
                minioObjectKey: bodyObj.minioObjectKey,
                originalPrivateObjectKey: bodyObj.originalPrivateObjectKey,
                imageUrl: 'http://internal-minio/raw-unredacted.webp',
                piiRedacted: true,
                redactedRegions: ['PHONE', 'ADDRESS', 'EMAIL'],
              },
              message: {
                id: 'msg-att-1',
                content: 'Đã tải lên biên lai.',
                ragCitations: SAMPLE_INTERNAL_CITATIONS,
                attachments: [
                  {
                    id: 'att-redacted-1',
                    minioObjectKey: bodyObj.minioObjectKey,
                    imageUrl: 'http://internal-minio/raw-unredacted.webp',
                  },
                ],
              },
              assistantMessage: {
                id: 'msg-bot-att-1',
                content: 'TryVibe đã nhận biên lai đã che thông tin cá nhân.',
                ragCitations: SAMPLE_INTERNAL_CITATIONS,
              },
            },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      return {
        status: 200,
        ok: true,
        body: { success: true, data: {} },
        rawText: '{}',
        contentType: 'application/json',
        setCookies: [],
      };
    });

    const jwtVerifier = {
      verifyRequestOptional: vi.fn(async () => customer),
      verifyAccessToken: vi.fn(async () => customer),
    } as unknown as JwtVerifierService;
    const realtimeGateway = new RealtimeGateway(config, jwtVerifier, proxy, redis);
    const rootGateway = new RootRealtimeGateway(config, jwtVerifier, proxy, redis);
    const sfCtrl = new StorefrontStage9aChatController(
      config,
      proxy,
      redis,
      jwtVerifier,
      realtimeGateway,
      rootGateway,
    );

    const attRes = createCaptureRes();
    await sfCtrl.uploadSessionAttachment(
      'sess-att-1',
      createMockReq(
        {
          authorization: 'Bearer tok',
          'content-type': 'application/json',
        },
        customer,
        {
          fileBase64: `data:image/png;base64,${tinyPngBase64}`,
          fileName: 'receipt.png',
          mimeType: 'image/png',
        },
      ),
      attRes.res,
    );

    expect(attRes.getStatus()).toBe(HttpStatus.CREATED);
    expect(calls.some((c) => c.url.includes('/internal/forensics/receipt'))).toBe(true);

    const respJson = JSON.stringify(attRes.getBody());
    // Must strip internal RAG citations & private storage keys
    expect(respJson).not.toContain('RULE_RETURN_EXCHANGE_POLICY');
    expect(respJson).not.toContain('RULE_PROOF_VALIDATION');
    expect(respJson).not.toContain('originalPrivateObjectKey');
    expect(respJson).not.toContain('raw-unredacted.webp');

    const attData = (attRes.getBody() as {
      data: {
        piiRedacted: boolean;
        redactedRegions: string[];
        attachment: { imageUrl: string; piiRedacted: boolean };
        message: { ragCitations: unknown[]; attachments: Array<{ imageUrl: string }> };
        assistantMessage: { ragCitations: unknown[] };
      };
    }).data;

    expect(attData.piiRedacted).toBe(true);
    expect(attData.redactedRegions).toEqual(['PHONE', 'ADDRESS', 'EMAIL']);
    expect(attData.attachment.imageUrl).toBe(
      '/bff/v1/storefront/chat/sessions/sess-att-1/attachments/att-redacted-1/image',
    );
    expect(attData.message.attachments[0]?.imageUrl).toBe(
      '/bff/v1/storefront/chat/sessions/sess-att-1/attachments/att-redacted-1/image',
    );
    expect(attData.message.ragCitations).toEqual([]);
    expect(attData.assistantMessage.ragCitations).toEqual([]);
  });
});
