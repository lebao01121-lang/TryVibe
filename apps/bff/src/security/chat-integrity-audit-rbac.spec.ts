import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { HttpException, HttpStatus } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ChatChannel,
  ChatIntegrityChainReason,
  ChatMessageVisibility,
  ChatSenderType,
  ChatSessionIntegrityAuditDtoSchema,
  ChatSessionStatus,
  Permission,
  Role,
  type ChatSessionIntegrityAuditDto,
  type JwtAccessPayload,
} from '@atelier/contracts';
import type { Request, Response } from 'express';
import { AdminStage9aChatbotController } from '../admin/admin-stage9a-chatbot.controller';
import type {
  HttpProxyService,
  ProxyRequestOptions,
  ProxyResponseResult,
} from '../common/http-proxy.service';
import type { BffRedisService } from '../common/redis.service';
import { DEFAULT_CSRF_ORIGINS, type BffConfig } from '../config/env';
import type { RealtimeGateway, RootRealtimeGateway } from '../realtime/realtime.gateway';
import {
  StorefrontStage9aChatController,
  stripInternalWhisperMessagesForStorefront,
} from '../storefront/storefront-stage9a-chat.controller';
import { sanitizeStorefrontChatPayload } from '../storefront/storefront-bff.controller';
import type { AuditLoggerService } from './audit-logger.service';
import {
  REQUIRED_PERMISSIONS_METADATA_KEY,
  type AuthenticatedRequest,
} from './auth-types';
import type { JwtVerifierService } from './jwt-verifier.service';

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

function createStubProxy(
  handler: (opts: ProxyRequestOptions) => Promise<ProxyResponseResult>,
) {
  const calls: ProxyRequestOptions[] = [];
  const proxy = {
    extractClientIp: vi.fn(() => '127.0.0.1'),
    request: vi.fn(async (opts: ProxyRequestOptions) => {
      calls.push(opts);
      return handler(opts);
    }),
    sendProxyResponse: vi.fn(
      (
        res: Response,
        upstream: ProxyResponseResult,
        transform?: (p: unknown) => unknown,
      ) => {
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

function createMockRedis(): BffRedisService {
  return {
    getSafe: vi.fn(async () => null),
    setSafe: vi.fn(async () => true),
    delSafe: vi.fn(async () => 0),
    incrWithTtlSafe: vi.fn(async () => null),
    pushReplayEventSafe: vi.fn(async () => true),
    getReplayEventsSafe: vi.fn(async () => []),
    delByPatternSafe: vi.fn(async () => 0),
    ping: vi.fn(async () => true),
    isConnected: vi.fn(() => false),
  } as unknown as BffRedisService;
}

function createMockAudit(): AuditLoggerService {
  return {
    record: vi.fn(async () => undefined),
  } as unknown as AuditLoggerService;
}

function createMockGateways() {
  const realtimeGateway = {
    emitChatEvent: vi.fn(),
  } as unknown as RealtimeGateway;
  const rootRealtimeGateway = {
    emitChatEvent: vi.fn(),
  } as unknown as RootRealtimeGateway;
  return { realtimeGateway, rootRealtimeGateway };
}

describe('Stage 3 — Chat Integrity Audit RBAC & Storefront Crypto Zero-Leak Guard', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('SUPER_ADMIN receives HTTP 200 + valid ChatSessionIntegrityAuditDto on both /chat/sessions/:sessionId/integrity-audit and /chatbot/sessions/:sessionId/integrity-audit', async () => {
    const config = createMockConfig();
    const superAdmin = makeUser(Role.SUPER_ADMIN);
    const validAudit: ChatSessionIntegrityAuditDto = {
      sessionId: 'sess-crypto-001',
      sessionCode: 'SF-2026-001',
      encryptionVersion: 1,
      storageEncrypted: true,
      cryptoShredded: false,
      cryptoShreddedAt: null,
      keyVersion: 1,
      valid: true,
      totalMessages: 6,
      verifiedMessages: 6,
      legacyUnchainedMessages: 0,
      brokenAtMessageId: null,
      brokenAtSeqNo: null,
      reason: ChatIntegrityChainReason.VALID,
      checkedAt: '2026-12-20T16:40:00.000Z',
    };

    const { proxy, calls } = createStubProxy(async () => ({
      status: HttpStatus.OK,
      ok: true,
      body: {
        success: true,
        data: {
          ...validAudit,
          // Simulate accidental upstream leakage of raw ciphertext/salt/unmasked PII fields
          sessionKeySalt: 'a'.repeat(64),
          contentEnc: 'enc:v1:deadbeef:cafebabe:c2VjcmV0',
          contentUnmasked: '0901234567',
          searchBlindHashes: ['deadbeef0123456789abcdef01234567'],
        },
      },
      rawText: '{}',
      contentType: 'application/json',
      setCookies: [],
    }));

    const { realtimeGateway, rootRealtimeGateway } = createMockGateways();
    const controller = new AdminStage9aChatbotController(
      config,
      proxy,
      createMockRedis(),
      createMockAudit(),
      realtimeGateway,
      rootRealtimeGateway,
    );

    // 1. Primary route: GET /api/v1/admin/chat/sessions/:sessionId/integrity-audit
    const cap1 = createCaptureRes();
    await controller.getChatSessionIntegrityAudit(
      'sess-crypto-001',
      createMockReq() as unknown as Request,
      cap1.res,
      superAdmin,
    );

    expect(cap1.getStatus()).toBe(HttpStatus.OK);
    expect(cap1.getHeaders()['cache-control']).toBe('no-store');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe('GET');
    expect(calls[0]?.url).toBe(
      'http://127.0.0.1:4010/internal/chatbot/admin/sessions/sess-crypto-001/integrity-audit',
    );
    expect(calls[0]?.extraHeaders?.['x-internal-secret']).toBe(
      config.internalServiceSecret,
    );
    expect(calls[0]?.extraHeaders?.['x-actor-id']).toBe(superAdmin.sub);
    expect(calls[0]?.extraHeaders?.['x-actor-roles']).toBe(Role.SUPER_ADMIN);

    const envelope1 = cap1.getBody() as { success: boolean; data: Record<string, unknown> };
    expect(envelope1.success).toBe(true);
    const parsed1 = ChatSessionIntegrityAuditDtoSchema.parse(envelope1.data);
    expect(parsed1).toEqual(validAudit);
    // Raw salt / ciphertext / unmasked PII / blind hashes must be stripped
    expect(envelope1.data.sessionKeySalt).toBeUndefined();
    expect(envelope1.data.contentEnc).toBeUndefined();
    expect(envelope1.data.contentUnmasked).toBeUndefined();
    expect(envelope1.data.searchBlindHashes).toBeUndefined();

    // 2. Alias route: GET /api/v1/admin/chatbot/sessions/:sessionId/integrity-audit
    const cap2 = createCaptureRes();
    await controller.getChatbotSessionIntegrityAuditAlias(
      'sess-crypto-001',
      createMockReq() as unknown as Request,
      cap2.res,
      superAdmin,
    );

    expect(cap2.getStatus()).toBe(HttpStatus.OK);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.url).toBe(
      'http://127.0.0.1:4010/internal/chatbot/admin/sessions/sess-crypto-001/integrity-audit',
    );
    const envelope2 = cap2.getBody() as { success: boolean; data: Record<string, unknown> };
    expect(ChatSessionIntegrityAuditDtoSchema.parse(envelope2.data)).toEqual(validAudit);
  });

  it('rejects non-SUPER_ADMIN roles (ORDER_STAFF, WAREHOUSE_MANAGER, CATALOG_AI_OPERATOR) with 403 Forbidden and makes zero upstream calls', async () => {
    const config = createMockConfig();
    const { proxy, calls } = createStubProxy(async () => ({
      status: HttpStatus.OK,
      ok: true,
      body: { success: true, data: {} },
      rawText: '{}',
      contentType: 'application/json',
      setCookies: [],
    }));
    const { realtimeGateway, rootRealtimeGateway } = createMockGateways();
    const controller = new AdminStage9aChatbotController(
      config,
      proxy,
      createMockRedis(),
      createMockAudit(),
      realtimeGateway,
      rootRealtimeGateway,
    );

    const deniedRoles: readonly Role[] = [
      Role.ORDER_STAFF,
      Role.WAREHOUSE_MANAGER,
      Role.CATALOG_AI_OPERATOR,
    ];

    for (const role of deniedRoles) {
      const actor = makeUser(role);

      for (const methodName of [
        'getChatSessionIntegrityAudit',
        'getChatbotSessionIntegrityAuditAlias',
      ] as const) {
        const cap = createCaptureRes();
        let caught: unknown;
        try {
          await controller[methodName](
            'sess-crypto-002',
            createMockReq() as unknown as Request,
            cap.res,
            actor,
          );
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(HttpException);
        expect((caught as HttpException).getStatus()).toBe(HttpStatus.FORBIDDEN);
      }
    }

    expect(calls).toHaveLength(0);

    // Verify NestJS RBAC decorator metadata enforces Permission.CHATBOT_SESSION_MODERATE (SUPER_ADMIN only)
    const primaryPerms = Reflect.getMetadata(
      REQUIRED_PERMISSIONS_METADATA_KEY,
      AdminStage9aChatbotController.prototype.getChatSessionIntegrityAudit,
    );
    const aliasPerms = Reflect.getMetadata(
      REQUIRED_PERMISSIONS_METADATA_KEY,
      AdminStage9aChatbotController.prototype.getChatbotSessionIntegrityAuditAlias,
    );
    expect(primaryPerms).toEqual([Permission.CHATBOT_SESSION_MODERATE]);
    expect(aliasPerms).toEqual([Permission.CHATBOT_SESSION_MODERATE]);
  });

  it('Storefront payload scrubber strips ALL internal storage/crypto keys while preserving decrypted customer chat fields', async () => {
    const dirtySessionPayload = {
      success: true,
      data: {
        session: {
          id: 'sess-sf-crypto-1',
          sessionCode: 'SF-2026-777',
          channel: ChatChannel.STOREFRONT,
          status: ChatSessionStatus.ACTIVE,
          title: 'Tư vấn Áo Sơ Mi Lụa',
          lastMessagePreview: 'Shop có size M không ạ?',
          // Forbidden crypto / storage fields (camelCase + snake_case)
          sessionKeySalt: 'ab'.repeat(32),
          session_key_salt: 'cd'.repeat(32),
          titleEnc: 'enc:v1:11223344556677889900aabb:ccddeeff00112233445566778899aabb:dGl0bGU=',
          title_enc: 'enc:v1:11223344556677889900aabb:ccddeeff00112233445566778899aabb:dGl0bGU=',
          lastMessagePreviewEnc: 'enc:v1:00112233445566778899aabb:11223344556677889900aabbccddeeff:cHJldmlldw==',
          last_message_preview_enc: 'enc:v1:00112233445566778899aabb:11223344556677889900aabbccddeeff:cHJldmlldw==',
          sessionBlindHashes: ['0123456789abcdef0123456789abcdef'],
          session_blind_hashes: ['fedcba9876543210fedcba9876543210'],
          encryptionVersion: 1,
          encryption_version: 1,
          cryptoShredded: false,
          crypto_shredded: false,
          cryptoShreddedAt: null,
          crypto_shredded_at: null,
          storageEncrypted: true,
          storage_encrypted: true,
          dekStatus: 'ACTIVE',
          dek_status: 'ACTIVE',
          dekShreddedAt: null,
          dek_shredded_at: null,
          keyVersion: 1,
          key_version: 1,
        },
        messages: [
          {
            id: 'msg-pub-1',
            sessionId: 'sess-sf-crypto-1',
            seqNo: 1,
            senderType: ChatSenderType.USER,
            visibility: ChatMessageVisibility.PUBLIC,
            content: 'Shop có áo sơ mi lụa size M không ạ?',
            contentRedacted: 'Shop có áo sơ mi lụa size M không ạ?',
            contentEnc: 'enc:v1:aabbccddeeff001122334455:00112233445566778899aabbccddeeff:Y2lwaGVydGV4dA==',
            content_enc: 'enc:v1:aabbccddeeff001122334455:00112233445566778899aabbccddeeff:Y2lwaGVydGV4dA==',
            prevIntegrityHash: 'GENESIS',
            prev_integrity_hash: 'GENESIS',
            integrityHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
            integrity_hash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
            searchBlindHashes: ['aaaabbbbccccddddeeeeffff00001111'],
            search_blind_hashes: ['11110000ffffeeeeddddccccbbbbaaaa'],
            encryptionVersion: 1,
            encryption_version: 1,
            whisperMetadataEnc: 'enc:v1:ffeeddccbbaa998877665544:00112233445566778899aabbccddeeff:d2hpc3Blcg==',
            whisper_metadata_enc: 'enc:v1:ffeeddccbbaa998877665544:00112233445566778899aabbccddeeff:d2hpc3Blcg==',
          },
          {
            id: 'msg-whisper-secret',
            sessionId: 'sess-sf-crypto-1',
            seqNo: 2,
            senderType: ChatSenderType.HUMAN_AGENT,
            visibility: ChatMessageVisibility.INTERNAL_WHISPER,
            contentRedacted: 'Ghi chú nội bộ CSKH tuyệt đối không lộ',
            whisperMetadataEnc: 'enc:v1:1234',
          },
        ],
      },
    };

    // 1. Direct scrubber test
    const scrubbed = sanitizeStorefrontChatPayload(
      stripInternalWhisperMessagesForStorefront(dirtySessionPayload),
    );
    const serialized = JSON.stringify(scrubbed);

    const forbiddenKeys = [
      'sessionKeySalt',
      'session_key_salt',
      'contentEnc',
      'content_enc',
      'titleEnc',
      'title_enc',
      'lastMessagePreviewEnc',
      'last_message_preview_enc',
      'prevIntegrityHash',
      'prev_integrity_hash',
      'integrityHash',
      'integrity_hash',
      'searchBlindHashes',
      'search_blind_hashes',
      'sessionBlindHashes',
      'session_blind_hashes',
      'encryptionVersion',
      'encryption_version',
      'cryptoShredded',
      'crypto_shredded',
      'cryptoShreddedAt',
      'crypto_shredded_at',
      'storageEncrypted',
      'storage_encrypted',
      'whisperMetadataEnc',
      'whisper_metadata_enc',
      'dekStatus',
      'dek_status',
      'dekShreddedAt',
      'dek_shredded_at',
    ];

    for (const key of forbiddenKeys) {
      expect(serialized, `Storefront payload must NOT contain "${key}"`).not.toContain(
        `"${key}"`,
      );
    }
    expect(serialized).not.toContain('enc:v1:');
    expect(serialized).not.toContain('e3b0c44298fc1c149afbf4c8996fb924');
    expect(serialized).not.toContain('Ghi chú nội bộ CSKH');

    // Public decrypted customer fields stay intact
    expect(scrubbed.data.session.sessionCode).toBe('SF-2026-777');
    expect(scrubbed.data.session.title).toBe('Tư vấn Áo Sơ Mi Lụa');
    expect(scrubbed.data.session.lastMessagePreview).toBe('Shop có size M không ạ?');
    expect(scrubbed.data.messages).toHaveLength(1);
    expect(scrubbed.data.messages[0]?.content).toBe('Shop có áo sơ mi lụa size M không ạ?');

    // 2. End-to-end StorefrontStage9aChatController.getSessionDetail strips all crypto fields
    const config = createMockConfig();
    const { proxy } = createStubProxy(async () => ({
      status: HttpStatus.OK,
      ok: true,
      body: dirtySessionPayload,
      rawText: '{}',
      contentType: 'application/json',
      setCookies: [],
    }));
    const jwtVerifier = {
      verifyRequestOptional: vi.fn(async () => makeUser(Role.CUSTOMER)),
    } as unknown as JwtVerifierService;
    const { realtimeGateway, rootRealtimeGateway } = createMockGateways();
    const storefrontController = new StorefrontStage9aChatController(
      config,
      proxy,
      createMockRedis(),
      jwtVerifier,
      realtimeGateway,
      rootRealtimeGateway,
    );

    const sfCap = createCaptureRes();
    await storefrontController.getSessionById(
      'sess-sf-crypto-1',
      createMockReq({ 'x-guest-session-id': 'guest-1' }),
      sfCap.res,
    );
    expect(sfCap.getStatus()).toBe(HttpStatus.OK);
    const sfSerialized = JSON.stringify(sfCap.getBody());
    for (const key of forbiddenKeys) {
      expect(sfSerialized).not.toContain(`"${key}"`);
    }
    expect(sfSerialized).not.toContain('enc:v1:');
    expect(sfSerialized).toContain('Shop có áo sơ mi lụa size M không ạ?');
  });

  it('maintains BFF zero-DB invariant (0 `pg` imports in modified controllers)', () => {
    const adminCtrlSrc = readFileSync(
      resolve(__dirname, '..', 'admin', 'admin-stage9a-chatbot.controller.ts'),
      'utf8',
    );
    const storefrontCtrlSrc = readFileSync(
      resolve(__dirname, '..', 'storefront', 'storefront-stage9a-chat.controller.ts'),
      'utf8',
    );

    expect(adminCtrlSrc).not.toMatch(/from\s+['"]pg['"]/);
    expect(storefrontCtrlSrc).not.toMatch(/from\s+['"]pg['"]/);
    expect(adminCtrlSrc).toContain("@Get('chat/sessions/:sessionId/integrity-audit')");
    expect(adminCtrlSrc).toContain("@Get('chatbot/sessions/:sessionId/integrity-audit')");
  });
});
