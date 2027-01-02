import 'reflect-metadata';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import {
  createServer,
  type IncomingMessage,
  type Server as NodeHttpServer,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { HttpException, HttpStatus, type ExecutionContext } from '@nestjs/common';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ExternalMarketplacePlatform,
  OmnichannelConnectorMode,
  OmnichannelPlatform,
  OutboundDeliveryStatus,
  Role,
  type JwtAccessPayload,
} from '@atelier/contracts';
import type { Request, Response } from 'express';
import type { BffRedisService } from '../common/redis.service';
import {
  DEFAULT_CHAT_ABUSE_COOLDOWN_SEC,
  DEFAULT_CHAT_ABUSE_FRAUD_LOCK_SEC,
  DEFAULT_CHAT_ABUSE_LOCK_SEC,
  DEFAULT_CHAT_ABUSE_STRIKE_WINDOW_SEC,
  DEFAULT_CSRF_ORIGINS,
  DEFAULT_MERCHANT_RECEIVER_NAME_KEYWORDS,
  DEFAULT_OMNICHANNEL_DEBOUNCE_MS,
  DEFAULT_OMNICHANNEL_MAX_COALESCE_WAIT_MS,
  DEFAULT_OMNICHANNEL_MAX_CONCURRENT_LLM_STREAMS,
  DEFAULT_OMNICHANNEL_META_GRAPH_API_VERSION,
  DEFAULT_OMNICHANNEL_SHOPEE_API_BASE_URL,
  DEFAULT_OMNICHANNEL_TIKTOK_API_BASE_URL,
  DEFAULT_RECEIPT_AMOUNT_TOLERANCE_VND,
  DEV_DEFAULT_OMNICHANNEL_META_APP_SECRET,
  DEV_DEFAULT_OMNICHANNEL_META_VERIFY_TOKEN,
  DEV_DEFAULT_OMNICHANNEL_SHOPEE_PARTNER_KEY,
  DEV_DEFAULT_OMNICHANNEL_TIKTOK_APP_KEY,
  DEV_DEFAULT_OMNICHANNEL_TIKTOK_APP_SECRET,
  DEV_DEFAULT_OMNICHANNEL_ZALO_APP_ID,
  DEV_DEFAULT_OMNICHANNEL_ZALO_OA_SECRET,
  type BffConfig,
} from '../config/env';
import type { AuditLoggerService } from '../security/audit-logger.service';
import type { AuthenticatedRequest } from '../security/auth-types';
import { CsrfOriginGuard } from '../security/guards';
import { TieredRateLimitMiddleware } from '../security/rate-limit.middleware';
import { DamageProofOrchestratorService } from './damage-proof-orchestrator.service';
import { InboundCoalescerService } from './inbound-coalescer.service';
import {
  computeShopeeV2Sign,
  computeTikTokShop202309Sign,
  LivePlatformConnectorsService,
} from './live-platform-connectors.service';
import { OmnichannelMediaIngestorService } from './omnichannel-media-ingestor.service';
import { OmnichannelSignatureService } from './omnichannel-signature.service';
import { OmnichannelTrafficFunnelService } from './omnichannel-traffic-funnel.service';
import {
  AdminOmnichannelController,
  OmnichannelWebhooksController,
} from './omnichannel-webhooks.controller';
import { OutboundDeliveryService } from './outbound-delivery.service';

interface CapturedWireRequest {
  method: string;
  pathname: string;
  query: Record<string, string>;
  headers: Record<string, string | string[] | undefined>;
  rawBody: string;
  parsedJson: Record<string, unknown> | null;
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
    storefrontUrl: 'https://tryvibe.vn',
    revalidateSecret: 'test-revalidate-secret-strong-2026',
    internalServiceSecret: 'test-internal-secret-strong-hkdf-2026',
    guestOrderTokenSecret: 'test-guest-order-hmac-secret-2026',
    merchantReceiverAccountLast4Allowlist: [],
    merchantReceiverNameKeywords: [...DEFAULT_MERCHANT_RECEIVER_NAME_KEYWORDS],
    merchantReceiverNameStrictCheck: false,
    receiptAmountToleranceVnd: DEFAULT_RECEIPT_AMOUNT_TOLERANCE_VND,
    chatAbuseStrikeWindowSec: DEFAULT_CHAT_ABUSE_STRIKE_WINDOW_SEC,
    chatAbuseCooldownSec: DEFAULT_CHAT_ABUSE_COOLDOWN_SEC,
    chatAbuseLockSec: DEFAULT_CHAT_ABUSE_LOCK_SEC,
    chatAbuseFraudLockSec: DEFAULT_CHAT_ABUSE_FRAUD_LOCK_SEC,
    omnichannelPublicWebhookBaseUrl: '',
    omnichannelMetaPageId: '',
    omnichannelMetaPageAccessToken: '',
    omnichannelMetaAppSecret: DEV_DEFAULT_OMNICHANNEL_META_APP_SECRET,
    omnichannelMetaVerifyToken: DEV_DEFAULT_OMNICHANNEL_META_VERIFY_TOKEN,
    omnichannelMetaGraphApiVersion: DEFAULT_OMNICHANNEL_META_GRAPH_API_VERSION,
    omnichannelZaloOaId: '',
    omnichannelZaloOaSecret: DEV_DEFAULT_OMNICHANNEL_ZALO_OA_SECRET,
    omnichannelZaloAppId: DEV_DEFAULT_OMNICHANNEL_ZALO_APP_ID,
    omnichannelZaloAppSecret: '',
    omnichannelZaloAccessToken: '',
    omnichannelZaloRefreshToken: '',
    omnichannelShopeePartnerId: '',
    omnichannelShopeePartnerKey: DEV_DEFAULT_OMNICHANNEL_SHOPEE_PARTNER_KEY,
    omnichannelShopeeShopId: '',
    omnichannelShopeeAccessToken: '',
    omnichannelShopeeRefreshToken: '',
    omnichannelShopeeApiBaseUrl: DEFAULT_OMNICHANNEL_SHOPEE_API_BASE_URL,
    omnichannelTiktokAppSecret: DEV_DEFAULT_OMNICHANNEL_TIKTOK_APP_SECRET,
    omnichannelTiktokAppKey: DEV_DEFAULT_OMNICHANNEL_TIKTOK_APP_KEY,
    omnichannelTiktokShopCipher: '',
    omnichannelTiktokAccessToken: '',
    omnichannelTiktokApiBaseUrl: DEFAULT_OMNICHANNEL_TIKTOK_API_BASE_URL,
    omnichannelDebounceMs: DEFAULT_OMNICHANNEL_DEBOUNCE_MS,
    omnichannelMaxCoalesceWaitMs: DEFAULT_OMNICHANNEL_MAX_COALESCE_WAIT_MS,
    omnichannelMaxConcurrentLlmStreams: DEFAULT_OMNICHANNEL_MAX_CONCURRENT_LLM_STREAMS,
    omnichannelAllowZeroPiiCloudSpillover: false,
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

function createStatefulRedis(): {
  redis: BffRedisService;
  store: Map<string, string>;
} {
  const store = new Map<string, string>();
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
      }
      return deleted;
    }),
    incrWithTtlSafe: vi.fn(async (key: string) => {
      const next = Number(store.get(key) ?? '0') + 1;
      store.set(key, String(next));
      return { count: next, ttlSeconds: 60 };
    }),
    incrByWithTtlSafe: vi.fn(async (key: string, delta: number) => {
      const next = Number(store.get(key) ?? '0') + delta;
      store.set(key, String(next));
      return next;
    }),
    setNxWithTtlSafe: vi.fn(async (key: string, value: string) => {
      if (store.has(key)) return false;
      store.set(key, value);
      return true;
    }),
    getTtlSecondsSafe: vi.fn(async () => 604_800),
    pushReplayEventSafe: vi.fn(async () => false),
    getReplayEventsSafe: vi.fn(async () => null),
    delByPatternSafe: vi.fn(async () => 0),
    ping: vi.fn(async () => true),
    isConnected: vi.fn(() => true),
  } as unknown as BffRedisService;

  return { redis, store };
}

function makeUser(
  role: Role,
  overrides: Partial<JwtAccessPayload> = {},
): JwtAccessPayload {
  const now = Math.floor(Date.now() / 1000);
  return {
    sub: `actor-${role.toLowerCase()}`,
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
  let capturedBody: unknown;
  const headers: Record<string, string> = {};
  const res = {
    setHeader: vi.fn((k: string, v: unknown) => {
      headers[k.toLowerCase()] = String(v);
    }),
    status: vi.fn((code: number) => {
      statusCode = code;
      return res;
    }),
    type: vi.fn((ct: string) => {
      headers['content-type'] = ct;
      return res;
    }),
    send: vi.fn((payload?: unknown) => {
      capturedBody = payload;
      return res;
    }),
    json: vi.fn((payload?: unknown) => {
      capturedBody = payload;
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

describe('LivePlatformConnectorsService & Real .env Omnichannel API Station', () => {
  let mockPlatformServer: NodeHttpServer;
  let mockPlatformBaseUrl = '';
  let serverHandler: (
    captured: CapturedWireRequest,
    res: ServerResponse,
  ) => void = (_req, res) => {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'unhandled_mock_route' }));
  };
  const capturedWireRequests: CapturedWireRequest[] = [];
  const tempEnvDirs: string[] = [];

  beforeAll(async () => {
    mockPlatformServer = createServer(
      async (req: IncomingMessage, res: ServerResponse) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const rawBody = Buffer.concat(chunks).toString('utf8');
        const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        const query: Record<string, string> = {};
        parsedUrl.searchParams.forEach((val, key) => {
          query[key] = val;
        });
        let parsedJson: Record<string, unknown> | null = null;
        if (rawBody.trim().startsWith('{')) {
          try {
            parsedJson = JSON.parse(rawBody) as Record<string, unknown>;
          } catch {
            parsedJson = null;
          }
        }
        const captured: CapturedWireRequest = {
          method: (req.method ?? 'GET').toUpperCase(),
          pathname: parsedUrl.pathname,
          query,
          headers: req.headers,
          rawBody,
          parsedJson,
        };
        capturedWireRequests.push(captured);
        serverHandler(captured, res);
      },
    );

    await new Promise<void>((resolveListen) => {
      mockPlatformServer.listen(0, '127.0.0.1', () => resolveListen());
    });
    const addr = mockPlatformServer.address() as AddressInfo;
    mockPlatformBaseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    capturedWireRequests.length = 0;
    while (tempEnvDirs.length > 0) {
      const dir = tempEnvDirs.pop();
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  });

  afterAll(async () => {
    await new Promise<void>((resolveClose) => {
      mockPlatformServer.close(() => resolveClose());
    });
  });

  it('1. Meta Graph API v21.0: sends real POST /v21.0/{pageId}/messages, executes GET /v21.0/me probe, retries 429 -> 200 with exponential backoff, and fails non-retryably on 401 while scrubbing raw tokens', async () => {
    const rawPageToken = 'EAAB_LIVE_META_TOKEN_9876543210_XYZ';
    const config = createMockConfig({
      omnichannelMetaPageId: '108899223344',
      omnichannelMetaPageAccessToken: rawPageToken,
      omnichannelMetaAppSecret: 'meta_live_app_secret_2026_real',
      omnichannelMetaVerifyToken: 'meta_live_verify_token_2026',
    });
    const { redis } = createStatefulRedis();
    const connectors = new LivePlatformConnectorsService(config, redis);
    connectors.setTestBaseUrlOverrides({ metaGraphBaseUrl: mockPlatformBaseUrl });
    const outbound = new OutboundDeliveryService(config, redis, connectors);

    let sendCounter = 0;
    serverHandler = (req, res) => {
      if (req.method === 'GET' && req.pathname === '/v21.0/me') {
        expect(req.query.fields).toBe('id,name');
        expect(req.headers.authorization).toBe(`Bearer ${rawPageToken}`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: '108899223344',
            name: 'TryVibe Fashion Atelier Official',
          }),
        );
        return;
      }

      if (
        req.method === 'POST' &&
        req.pathname === '/v21.0/108899223344/messages'
      ) {
        sendCounter += 1;
        expect(req.headers.authorization).toBe(`Bearer ${rawPageToken}`);
        if (sendCounter === 1) {
          res.writeHead(429, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              error: { message: ' (#4) Application request limit reached' },
            }),
          );
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            recipient_id: 'psid_778899',
            message_id: 'm_meta_live_msg_001',
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    };

    // 1a. Live connection probe
    const probe = await connectors.probePlatformConnection(
      ExternalMarketplacePlatform.FACEBOOK_MESSENGER,
    );
    expect(probe.ok).toBe(true);
    expect(probe.statusCode).toBe(200);
    expect(probe.accountId).toBe('108899223344');
    expect(probe.accountName).toBe('TryVibe Fashion Atelier Official');

    // 1b. Outbound message with 429 -> 200 exponential backoff retry
    const delivery = await outbound.deliverOutboundReply({
      sessionId: 'sess-meta-01',
      platform: OmnichannelPlatform.FACEBOOK_MESSENGER,
      externalThreadId: 'fbm:108899223344:psid_778899',
      text: 'Dạ mẫu Áo Blazer Lụa size M hiện còn hàng tại showroom Quận 1 ạ!',
      isSandboxSimulation: false,
      baseDelayMs: 5,
    });

    expect(delivery.delivered).toBe(true);
    expect(delivery.status).toBe(OutboundDeliveryStatus.DELIVERED);
    expect(delivery.attemptCount).toBe(2);
    expect(delivery.providerMessageId).toBe('m_meta_live_msg_001');

    const sentReq = capturedWireRequests.find(
      (r) => r.pathname === '/v21.0/108899223344/messages',
    );
    expect(sentReq?.parsedJson).toEqual({
      recipient: { id: 'psid_778899' },
      messaging_type: 'RESPONSE',
      message: {
        text: 'Dạ mẫu Áo Blazer Lụa size M hiện còn hàng tại showroom Quận 1 ạ!',
      },
    });

    // 1c. Permanent 401 failure (0 retries, raw token scrubbed from error)
    serverHandler = (_req, res) => {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: `Invalid OAuth access token ${rawPageToken} cannot be parsed.`,
          },
        }),
      );
    };

    const failed401 = await outbound.deliverOutboundReply({
      sessionId: 'sess-meta-401',
      platform: OmnichannelPlatform.FACEBOOK_MESSENGER,
      externalThreadId: 'fbm:108899223344:psid_778899',
      text: 'Kiểm tra lỗi token hết hạn',
      isSandboxSimulation: false,
      baseDelayMs: 5,
    });

    expect(failed401.delivered).toBe(false);
    expect(failed401.status).toBe(OutboundDeliveryStatus.FAILED_PERMANENT);
    expect(failed401.attemptCount).toBe(1);
    expect(failed401.lastError).not.toContain(rawPageToken);
    expect(failed401.lastError).toContain('[REDACTED]');

    outbound.onModuleDestroy();
  });

  it('2. Zalo OA OpenAPI v3.0 + OAuth v4 Single-Flight Auto-Refresh: refreshes expired -216 token via /v4/oa/access_token, persists rotated tokens to temp .env, and immediately resends CS message', async () => {
    const tmpDir = await fs.mkdtemp(
      path.join(process.env.TEMP || process.cwd(), 'zalo-env-'),
    );
    tempEnvDirs.push(tmpDir);
    const tempEnvFile = path.join(tmpDir, '.env');
    await fs.writeFile(
      tempEnvFile,
      'NODE_ENV=development\nOMNICHANNEL_ZALO_ACCESS_TOKEN=expired_zalo_at_001\nOMNICHANNEL_ZALO_REFRESH_TOKEN=initial_zalo_rt_001\n',
      'utf8',
    );

    const config = createMockConfig({
      omnichannelZaloOaId: '445566778899',
      omnichannelZaloAppId: '9911223344',
      omnichannelZaloAppSecret: 'zalo_app_secret_live_xyz',
      omnichannelZaloOaSecret: 'zalo_oa_webhook_secret_live',
      omnichannelZaloAccessToken: 'expired_zalo_at_001',
      omnichannelZaloRefreshToken: 'initial_zalo_rt_001',
    });
    const { redis } = createStatefulRedis();
    const connectors = new LivePlatformConnectorsService(
      config,
      redis,
      tempEnvFile,
    );
    connectors.setTestBaseUrlOverrides({
      zaloOpenApiBaseUrl: mockPlatformBaseUrl,
      zaloOauthBaseUrl: mockPlatformBaseUrl,
    });
    const outbound = new OutboundDeliveryService(config, redis, connectors);

    let oauthRefreshCount = 0;
    serverHandler = (req, res) => {
      if (req.method === 'POST' && req.pathname === '/v3.0/oa/message/cs') {
        const token = req.headers.access_token;
        if (token === 'expired_zalo_at_001') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              error: -216,
              message: 'Access token has expired',
            }),
          );
          return;
        }
        if (token === 'fresh_zalo_at_002') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              error: 0,
              message: 'Success',
              data: { message_id: 'zalo_msg_live_999' },
            }),
          );
          return;
        }
      }

      if (req.method === 'POST' && req.pathname === '/v4/oa/access_token') {
        oauthRefreshCount += 1;
        expect(req.headers.secret_key).toBe('zalo_app_secret_live_xyz');
        expect(req.headers['content-type']).toContain(
          'application/x-www-form-urlencoded',
        );
        const params = new URLSearchParams(req.rawBody);
        expect(params.get('refresh_token')).toBe('initial_zalo_rt_001');
        expect(params.get('app_id')).toBe('9911223344');
        expect(params.get('grant_type')).toBe('refresh_token');

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: 'fresh_zalo_at_002',
            refresh_token: 'rotated_zalo_rt_002',
            expires_in: '90000',
          }),
        );
        return;
      }

      if (req.method === 'GET' && req.pathname === '/v2.0/oa/getoa') {
        expect(req.headers.access_token).toBe('fresh_zalo_at_002');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: 0,
            message: 'Success',
            data: { oa_id: '445566778899', name: 'TryVibe Zalo Official' },
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    };

    const outcome = await outbound.deliverOutboundReply({
      sessionId: 'sess-zalo-refresh',
      platform: OmnichannelPlatform.ZALO_OA,
      externalThreadId: 'zlo:445566778899:zalo_uid_881122',
      text: 'Cảm ơn quý khách đã liên hệ Zalo OA TryVibe!',
      isSandboxSimulation: false,
      baseDelayMs: 5,
    });

    expect(outcome.delivered).toBe(true);
    expect(outcome.status).toBe(OutboundDeliveryStatus.DELIVERED);
    expect(outcome.attemptCount).toBe(1);
    expect(outcome.providerMessageId).toBe('zalo_msg_live_999');
    expect(oauthRefreshCount).toBe(1);

    const updatedEnvText = await fs.readFile(tempEnvFile, 'utf8');
    expect(updatedEnvText).toContain('OMNICHANNEL_ZALO_ACCESS_TOKEN=fresh_zalo_at_002');
    expect(updatedEnvText).toContain('OMNICHANNEL_ZALO_REFRESH_TOKEN=rotated_zalo_rt_002');
    expect(updatedEnvText).toContain('NODE_ENV=development');

    const csCalls = capturedWireRequests.filter(
      (r) => r.pathname === '/v3.0/oa/message/cs',
    );
    expect(csCalls).toHaveLength(2);
    expect(csCalls[1]?.parsedJson).toEqual({
      recipient: { user_id: 'zalo_uid_881122' },
      message: { text: 'Cảm ơn quý khách đã liên hệ Zalo OA TryVibe!' },
    });

    const probe = await connectors.probePlatformConnection(
      ExternalMarketplacePlatform.ZALO_OA,
    );
    expect(probe.ok).toBe(true);
    expect(probe.accountId).toBe('445566778899');
    expect(probe.accountName).toBe('TryVibe Zalo Official');

    outbound.onModuleDestroy();
  });

  it('3. Shopee Open Platform v2 SellerChat: encrypts inbound buyerId with HKDF + AES-256-GCM in Redis, resolves delayed CSKH reply without externalRecipientId, and signs HMAC-SHA256 accurately', async () => {
    const partnerId = '2009988';
    const partnerKey = 'shp_live_partner_key_hmac_2026_secret';
    const shopId = '88112233';
    const accessToken = 'shp_live_access_token_abcdef123456';

    const config = createMockConfig({
      omnichannelShopeePartnerId: partnerId,
      omnichannelShopeePartnerKey: partnerKey,
      omnichannelShopeeShopId: shopId,
      omnichannelShopeeAccessToken: accessToken,
      omnichannelShopeeApiBaseUrl: mockPlatformBaseUrl,
    });
    const { redis, store } = createStatefulRedis();
    const connectors = new LivePlatformConnectorsService(config, redis);
    const outbound = new OutboundDeliveryService(config, redis, connectors);

    // Simulate inbound webhook saving buyerId for an opaque Shopee conversation_id
    const opaqueConvId = 'conv_opaque_9911002233';
    const rawBuyerId = '66554433';
    await connectors.rememberInboundRecipient(
      OmnichannelPlatform.SHOPEE_SHOP,
      opaqueConvId,
      rawBuyerId,
    );

    // Verify Redis stores AES-256-GCM ciphertext (`v1:<iv>:<tag>:<cipher>`), 0% plaintext buyerId
    const redisKey = `omni:recipient:v1:SHOPEE_SHOP:${opaqueConvId}`;
    const storedCipher = store.get(redisKey);
    expect(storedCipher).toBeDefined();
    expect(storedCipher?.startsWith('v1:')).toBe(true);
    expect(storedCipher).not.toContain(rawBuyerId);

    serverHandler = (req, res) => {
      if (
        req.method === 'POST' &&
        req.pathname === '/api/v2/sellerchat/send_message'
      ) {
        const ts = Number(req.query.timestamp);
        const expectedSign = computeShopeeV2Sign(
          partnerKey,
          partnerId,
          '/api/v2/sellerchat/send_message',
          ts,
          accessToken,
          shopId,
        );
        expect(req.query.partner_id).toBe(partnerId);
        expect(req.query.shop_id).toBe(shopId);
        expect(req.query.access_token).toBe(accessToken);
        expect(req.query.sign).toBe(expectedSign);

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: '',
            message: '',
            response: { message_id: 'shp_msg_776655' },
          }),
        );
        return;
      }

      if (req.method === 'GET' && req.pathname === '/api/v2/shop/get_shop_info') {
        const ts = Number(req.query.timestamp);
        const expectedSign = computeShopeeV2Sign(
          partnerKey,
          partnerId,
          '/api/v2/shop/get_shop_info',
          ts,
          accessToken,
          shopId,
        );
        expect(req.query.sign).toBe(expectedSign);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: '',
            shop_name: 'TryVibe Flagship Shopee Mall',
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    };

    // Delayed CSKH human reply omits externalRecipientId -> resolved from AES-256-GCM map!
    // Also includes an external URL to verify Shopee anti-ban stripping before live wire send!
    const outcome = await outbound.deliverReply({
      sessionId: 'sess-shopee-cskh-01',
      platform: OmnichannelPlatform.SHOPEE_SHOP,
      externalThreadId: opaqueConvId,
      text: 'Dạ shop gửi bạn thông tin mẫu Đầm Lụa https://tryvibe.vn/products/dam-lua nhé!',
      isSandboxSimulation: false,
    });

    expect(outcome.delivered).toBe(true);
    expect(outcome.status).toBe(OutboundDeliveryStatus.DELIVERED);
    expect(outcome.providerMessageId).toBe('shp_msg_776655');

    const sentReq = capturedWireRequests.find(
      (r) => r.pathname === '/api/v2/sellerchat/send_message',
    );
    expect(sentReq?.parsedJson?.to_id).toBe(66554433);
    expect(sentReq?.parsedJson?.message_type).toBe('text');
    const contentText = (
      sentReq?.parsedJson?.content as { text?: string } | undefined
    )?.text;
    expect(contentText).not.toContain('https://tryvibe.vn');

    const probe = await connectors.probePlatformConnection(
      ExternalMarketplacePlatform.SHOPEE_SHOP,
    );
    expect(probe.ok).toBe(true);
    expect(probe.accountId).toBe(shopId);
    expect(probe.accountName).toBe('TryVibe Flagship Shopee Mall');

    outbound.onModuleDestroy();
  });

  it('4. TikTok Shop Partner 202309: signs sorted query + JSON body with canonical appSecretbookended HMAC-SHA256 for customer_service messages and /authorization/202309/shops probe', async () => {
    const appKey = 'tts_live_app_key_654321';
    const appSecret = 'tts_live_app_secret_9988776655443322';
    const shopCipher = 'TTP_SHOP_CIPHER_VN_001';
    const accessToken = 'TTP_ACCESS_TOKEN_LIVE_2026';

    const config = createMockConfig({
      omnichannelTiktokAppKey: appKey,
      omnichannelTiktokAppSecret: appSecret,
      omnichannelTiktokShopCipher: shopCipher,
      omnichannelTiktokAccessToken: accessToken,
      omnichannelTiktokApiBaseUrl: mockPlatformBaseUrl,
    });
    const { redis } = createStatefulRedis();
    const connectors = new LivePlatformConnectorsService(config, redis);
    const outbound = new OutboundDeliveryService(config, redis, connectors);

    serverHandler = (req, res) => {
      if (
        req.method === 'POST' &&
        req.pathname ===
          '/customer_service/202309/conversations/tts_conv_7788/messages'
      ) {
        expect(req.headers['x-tts-access-token']).toBe(accessToken);
        const expectedSign = computeTikTokShop202309Sign(
          appSecret,
          req.pathname,
          req.query,
          req.rawBody,
        );
        expect(req.query.sign).toBe(expectedSign);
        expect(req.query.app_key).toBe(appKey);
        expect(req.query.shop_cipher).toBe(shopCipher);

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            code: 0,
            message: 'Success',
            data: { msg_id: 'tts_msg_202309_001' },
          }),
        );
        return;
      }

      if (req.method === 'GET' && req.pathname === '/authorization/202309/shops') {
        expect(req.headers['x-tts-access-token']).toBe(accessToken);
        const expectedSign = computeTikTokShop202309Sign(
          appSecret,
          req.pathname,
          req.query,
          '',
        );
        expect(req.query.sign).toBe(expectedSign);

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            code: 0,
            message: 'Success',
            data: {
              shops: [{ id: '7495001122', name: 'TryVibe TikTok Boutique' }],
            },
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    };

    const outcome = await outbound.deliverOutboundReply({
      sessionId: 'sess-tts-01',
      platform: OmnichannelPlatform.TIKTOK_SHOP,
      externalThreadId: 'tts_conv_7788',
      text: 'Shop xác nhận đơn hàng TikTok của bạn đang được đóng gói ạ!',
      isSandboxSimulation: false,
    });

    expect(outcome.delivered).toBe(true);
    expect(outcome.status).toBe(OutboundDeliveryStatus.DELIVERED);
    expect(outcome.providerMessageId).toBe('tts_msg_202309_001');

    const sentReq = capturedWireRequests.find(
      (r) =>
        r.pathname ===
        '/customer_service/202309/conversations/tts_conv_7788/messages',
    );
    expect(sentReq?.parsedJson?.type).toBe('TEXT');
    expect(JSON.parse(String(sentReq?.parsedJson?.content))).toEqual({
      content: 'Shop xác nhận đơn hàng TikTok của bạn đang được đóng gói ạ!',
    });

    const probe = await connectors.probePlatformConnection(
      ExternalMarketplacePlatform.TIKTOK_SHOP,
    );
    expect(probe.ok).toBe(true);
    expect(probe.accountId).toBe('7495001122');
    expect(probe.accountName).toBe('TryVibe TikTok Boutique');

    outbound.onModuleDestroy();
  });

  it('5. Fail-Closed Live Delivery Guard: returns 503 MISSING_LIVE_API_CREDENTIALS (FAILED_PERMANENT, 0 fake demo stubs) when .env tokens are empty on real traffic, while preserving diagnostic sandbox acks', async () => {
    const config = createMockConfig(); // All outbound .env tokens empty ''
    const { redis } = createStatefulRedis();
    const connectors = new LivePlatformConnectorsService(config, redis);
    const outbound = new OutboundDeliveryService(config, redis, connectors);

    for (const platform of [
      OmnichannelPlatform.FACEBOOK_MESSENGER,
      OmnichannelPlatform.ZALO_OA,
      OmnichannelPlatform.SHOPEE_SHOP,
      OmnichannelPlatform.TIKTOK_SHOP,
    ]) {
      const liveAttempt = await outbound.deliverOutboundReply({
        sessionId: `sess-unconf-${platform}`,
        platform,
        externalThreadId: `live-thread-${platform}`,
        externalRecipientId: 'buyer-001',
        text: 'Phản hồi trên luồng thật khi chưa điền khóa .env',
        isSandboxSimulation: false,
      });

      expect(liveAttempt.delivered).toBe(false);
      expect(liveAttempt.status).toBe(OutboundDeliveryStatus.FAILED_PERMANENT);
      expect(liveAttempt.attemptCount).toBe(1);
      expect(liveAttempt.providerMessageId).toBeNull();
      expect(liveAttempt.lastError).toContain('MISSING_LIVE_API_CREDENTIALS:');
    }

    // Diagnostic sandbox simulation still cleanly returns sandbox-ack-* without hitting external APIs
    const sandboxAttempt = await outbound.deliverOutboundReply({
      sessionId: 'sess-diag-sandbox',
      platform: OmnichannelPlatform.FACEBOOK_MESSENGER,
      externalThreadId: 'sandbox-fbm-01',
      externalRecipientId: 'sandbox-buyer',
      text: 'Kiểm định chữ ký HMAC chẩn đoán nội bộ',
      isSandboxSimulation: true,
    });
    expect(sandboxAttempt.delivered).toBe(true);
    expect(sandboxAttempt.providerMessageId).toContain('sandbox-ack-');
    expect(capturedWireRequests).toHaveLength(0);

    outbound.onModuleDestroy();
  });

  it('6. AdminOmnichannelController + Hot .env Reload + Security Guards: enforces SUPER_ADMIN + 2FA on PUT/probe, persists safely to temp .env, hot-reloads OmnichannelSignatureService, masks 100% of secrets in GET, and exempts webhook routes from browser CSRF', async () => {
    const tmpDir = await fs.mkdtemp(
      path.join(process.env.TEMP || process.cwd(), 'omni-admin-env-'),
    );
    tempEnvDirs.push(tmpDir);
    const tempEnvFile = path.join(tmpDir, '.env');
    await fs.writeFile(
      tempEnvFile,
      '# Existing workspace config\nSTOREFRONT_PORT=3000\nBFF_PORT=4000\n',
      'utf8',
    );

    const config = createMockConfig();
    const { redis } = createStatefulRedis();
    const auditEntries: Record<string, unknown>[] = [];
    const auditLogger = {
      record: vi.fn(async (entry: Record<string, unknown>) => {
        auditEntries.push(entry);
        return 'audit-1';
      }),
    } as unknown as AuditLoggerService;

    const stubProxy = {
      extractClientIp: vi.fn(() => '127.0.0.1'),
      request: vi.fn(),
      sendProxyResponse: vi.fn(),
    } as never;

    const signatureService = new OmnichannelSignatureService(config);
    const mediaIngestor = new OmnichannelMediaIngestorService(config, stubProxy);
    const damageProof = new DamageProofOrchestratorService(
      config,
      stubProxy,
      mediaIngestor,
    );
    const funnel = new OmnichannelTrafficFunnelService(config, stubProxy);
    const connectors = new LivePlatformConnectorsService(
      config,
      redis,
      tempEnvFile,
    );
    connectors.setTestBaseUrlOverrides({ metaGraphBaseUrl: mockPlatformBaseUrl });
    const outbound = new OutboundDeliveryService(config, redis, connectors);
    const coalescer = new InboundCoalescerService(
      config,
      redis,
      stubProxy,
      mediaIngestor,
      damageProof,
      funnel,
      outbound,
      undefined,
      undefined,
      connectors,
    );

    const adminCtrl = new AdminOmnichannelController(
      config,
      signatureService,
      coalescer,
      damageProof,
      funnel,
      outbound,
      auditLogger,
      connectors,
    );
    const webhooksCtrl = new OmnichannelWebhooksController(
      config,
      signatureService,
      coalescer,
    );

    const mockReq = { headers: {} } as unknown as AuthenticatedRequest;
    const orderStaff = makeUser(Role.ORDER_STAFF);
    const superAdminNoMfa = makeUser(Role.SUPER_ADMIN, { mfaVerified: false });
    const superAdminMfa = makeUser(Role.SUPER_ADMIN, { mfaVerified: true });

    // 6a. Initial GET /connectors allowed for ORDER_STAFF, all platforms UNCONFIGURED
    const initialGet = adminCtrl.getOmnichannelConnectorsStatus(
      mockReq,
      orderStaff,
    );
    expect(initialGet.success).toBe(true);
    expect(initialGet.data?.platforms).toHaveLength(4);
    expect(
      initialGet.data?.platforms.every(
        (p) => p.mode === OmnichannelConnectorMode.UNCONFIGURED,
      ),
    ).toBe(true);

    // 6b. PUT /connectors rejects ORDER_STAFF (403) and SUPER_ADMIN without 2FA (403 MFA_REQUIRED)
    await expect(
      adminCtrl.updateOmnichannelConnectors(
        { publicWebhookBaseUrl: 'https://api.tryvibe.vn' },
        mockReq,
        orderStaff,
      ),
    ).rejects.toThrow(HttpException);

    try {
      await adminCtrl.updateOmnichannelConnectors(
        { publicWebhookBaseUrl: 'https://api.tryvibe.vn' },
        mockReq,
        superAdminNoMfa,
      );
      expect.unreachable('Should require MFA');
    } catch (err) {
      expect(err).toBeInstanceOf(HttpException);
      expect((err as HttpException).getStatus()).toBe(HttpStatus.FORBIDDEN);
      expect(JSON.stringify((err as HttpException).getResponse())).toContain(
        'MFA_REQUIRED',
      );
    }

    // 6c. Anti-SSRF rejects private IP in publicWebhookBaseUrl & untrusted host in shopeeShop.apiBaseUrl
    await expect(
      adminCtrl.updateOmnichannelConnectors(
        { publicWebhookBaseUrl: 'https://169.254.169.254' },
        mockReq,
        superAdminMfa,
      ),
    ).rejects.toThrow(HttpException);

    await expect(
      adminCtrl.updateOmnichannelConnectors(
        { shopeeShop: { apiBaseUrl: 'https://evil.attacker.example' } },
        mockReq,
        superAdminMfa,
      ),
    ).rejects.toThrow(HttpException);

    // 6d. SUPER_ADMIN + 2FA updates credentials + persists to temp .env + hot-reloads signature verifier
    const secretMetaToken = 'EAAB_SUPER_SECRET_META_PAGE_TOKEN_2026_LIVE';
    const secretMetaAppSecret = 'META_APP_SECRET_HOT_RELOAD_99887766';
    const secretMetaVerify = 'META_VERIFY_TOKEN_HOT_2026_SECRET';
    const secretShopeeKey = 'SHOPEE_PARTNER_KEY_HOT_RELOAD_554433';

    const putResp = await adminCtrl.updateOmnichannelConnectors(
      {
        publicWebhookBaseUrl: 'https://omni-webhook.tryvibe.vn/',
        persistToEnv: true,
        facebookMessenger: {
          pageId: '1122334455',
          pageAccessToken: secretMetaToken,
          appSecret: secretMetaAppSecret,
          verifyToken: secretMetaVerify,
          graphApiVersion: 'v21.0',
        },
        shopeeShop: {
          partnerId: '778899',
          partnerKey: secretShopeeKey,
          shopId: '334455',
          accessToken: 'SHP_AT_SUPER_SECRET_11223344',
        },
      },
      mockReq,
      superAdminMfa,
    );

    expect(putResp.success).toBe(true);
    expect(putResp.data?.persistedToEnv).toBe(true);
    expect(putResp.data?.publicWebhookBaseUrl).toBe(
      'https://omni-webhook.tryvibe.vn',
    );

    // Verify 0% raw secret leakage anywhere in PUT or GET JSON payload or audit logs!
    const getAfterPut = adminCtrl.getOmnichannelConnectorsStatus(
      mockReq,
      orderStaff,
    );
    const serializedStatus = JSON.stringify(getAfterPut);
    const serializedAudit = JSON.stringify(auditEntries);
    for (const rawSecret of [
      secretMetaToken,
      secretMetaAppSecret,
      secretMetaVerify,
      secretShopeeKey,
      'SHP_AT_SUPER_SECRET_11223344',
    ]) {
      expect(serializedStatus).not.toContain(rawSecret);
      expect(serializedAudit).not.toContain(rawSecret);
    }

    const fbPlatform = getAfterPut.data?.platforms.find(
      (p) => p.platform === ExternalMarketplacePlatform.FACEBOOK_MESSENGER,
    );
    expect(fbPlatform?.mode).toBe(OmnichannelConnectorMode.LIVE_API);
    expect(fbPlatform?.inboundReady).toBe(true);
    expect(fbPlatform?.outboundReady).toBe(true);
    expect(fbPlatform?.webhookCallbackUrl).toBe(
      'https://omni-webhook.tryvibe.vn/api/v1/webhooks/omnichannel/facebook-messenger',
    );
    expect(fbPlatform?.maskedHints.pageAccessToken).toContain('••••');

    // Verify temp .env preserved existing keys and wrote new OMNICHANNEL_* keys
    const persistedEnvContent = await fs.readFile(tempEnvFile, 'utf8');
    expect(persistedEnvContent).toContain('STOREFRONT_PORT=3000');
    expect(persistedEnvContent).toContain(
      `OMNICHANNEL_META_PAGE_ACCESS_TOKEN=${secretMetaToken}`,
    );
    expect(persistedEnvContent).toContain(
      `OMNICHANNEL_META_APP_SECRET=${secretMetaAppSecret}`,
    );
    expect(persistedEnvContent).toContain(
      'OMNICHANNEL_PUBLIC_WEBHOOK_BASE_URL=https://omni-webhook.tryvibe.vn',
    );

    // Verify OmnichannelSignatureService immediately uses hot-reloaded verifyToken & appSecret without restart!
    const metaChallengeCapture = createCaptureRes();
    webhooksCtrl.verifyPlatformWebhook(
      'facebook-messenger',
      {
        'hub.mode': 'subscribe',
        'hub.verify_token': secretMetaVerify,
        'hub.challenge': 'challenge_hot_reload_ok_777',
      },
      { headers: {} } as Request,
      metaChallengeCapture.res,
    );
    expect(metaChallengeCapture.getStatus()).toBe(200);
    expect(metaChallengeCapture.getBody()).toBe('challenge_hot_reload_ok_777');

    const zaloUrlCheckCapture = createCaptureRes();
    webhooksCtrl.verifyPlatformWebhook(
      'zalo-oa',
      { challenge: 'zalo_console_ping_123' },
      { headers: {} } as Request,
      zaloUrlCheckCapture.res,
    );
    expect(zaloUrlCheckCapture.getStatus()).toBe(200);
    expect(zaloUrlCheckCapture.getBody()).toBe('zalo_console_ping_123');

    const rawMetaWebhook = Buffer.from(
      JSON.stringify({
        object: 'page',
        entry: [
          {
            id: '1122334455',
            time: Date.now(),
            messaging: [
              {
                sender: { id: 'psid_hot_1' },
                timestamp: Date.now(),
                message: { mid: 'mid_hot_1', text: 'Xin chào shop' },
              },
            ],
          },
        ],
      }),
      'utf8',
    );
    const hotHmac = crypto
      .createHmac('sha256', secretMetaAppSecret)
      .update(rawMetaWebhook)
      .digest('hex');

    const verifiedPlatform = signatureService.verifyPlatformWebhookSignature({
      platformSlug: 'facebook-messenger',
      rawBody: rawMetaWebhook,
      headers: { 'x-hub-signature-256': `sha256=${hotHmac}` },
    });
    expect(verifiedPlatform).toBe(ExternalMarketplacePlatform.FACEBOOK_MESSENGER);

    // 6e. Verify CsrfOriginGuard exempts external webhook prefixes & TieredRateLimitMiddleware assigns 600/min bucket
    const csrfGuard = new CsrfOriginGuard(config);
    for (const webhookUrl of [
      '/webhooks/omnichannel/facebook-messenger',
      '/api/v1/webhooks/omnichannel/shopee',
      '/bff/v1/webhooks/omnichannel/tiktok-shop',
    ]) {
      const ctx = {
        switchToHttp: () => ({
          getRequest: () => ({
            method: 'POST',
            originalUrl: webhookUrl,
            url: webhookUrl,
            headers: {}, // No Origin, no X-CSRF-Token, no cookie!
          }),
        }),
      } as unknown as ExecutionContext;
      expect(csrfGuard.canActivate(ctx)).toBe(true);
    }

    const rateLimiter = new TieredRateLimitMiddleware(config, redis);
    const rlHeaders: Record<string, string> = {};
    let nextCalled = false;
    await rateLimiter.use(
      {
        method: 'POST',
        originalUrl: '/api/v1/webhooks/omnichannel/shopee',
        url: '/api/v1/webhooks/omnichannel/shopee',
        headers: {},
        socket: { remoteAddress: '203.0.113.10' },
      } as unknown as Request,
      {
        setHeader: (k: string, v: string) => {
          rlHeaders[k.toLowerCase()] = v;
        },
      } as unknown as Response,
      () => {
        nextCalled = true;
      },
    );
    expect(nextCalled).toBe(true);
    expect(rlHeaders['x-ratelimit-limit']).toBe('600');

    coalescer.onModuleDestroy();
    outbound.onModuleDestroy();
    mediaIngestor.onModuleDestroy();
  });
});
