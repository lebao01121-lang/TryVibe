import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { HttpException } from '@nestjs/common';
import {
  ExternalMarketplacePlatform,
  LoyaltyTier,
  OrderStatus,
  Role,
  type JwtAccessPayload,
} from '@atelier/contracts';
import type { Request, Response } from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type {
  HttpProxyService,
  ProxyRequestOptions,
  ProxyResponseResult,
} from '../common/http-proxy.service';
import type { BffRedisService } from '../common/redis.service';
import type { BffConfig } from '../config/env';
import type { AuthenticatedRequest } from '../security/auth-types';
import { DamageProofOrchestratorService } from './damage-proof-orchestrator.service';
import { InboundCoalescerService } from './inbound-coalescer.service';
import { LivePlatformConnectorsService } from './live-platform-connectors.service';
import { OmnichannelMediaIngestorService } from './omnichannel-media-ingestor.service';
import { OmnichannelOAuthAndOrderSyncService } from './omnichannel-oauth-order-sync.service';
import { OmnichannelSignatureService } from './omnichannel-signature.service';
import { OmnichannelTrafficFunnelService } from './omnichannel-traffic-funnel.service';
import {
  AdminOmnichannelController,
  OmnichannelOAuthCallbackController,
  OmnichannelWebhooksController,
} from './omnichannel-webhooks.controller';
import { OutboundDeliveryService } from './outbound-delivery.service';

function makeSuperAdmin(): JwtAccessPayload {
  return {
    sub: '00000000-0000-4000-8000-000000000001',
    email: 'owner@tryvibe.vn',
    roles: [Role.SUPER_ADMIN],
    permissions: [],
    permissionVersion: 1,
    mfaVerified: true,
    supplierId: null,
    loyaltyTier: LoyaltyTier.DIAMOND,
    jti: 'jti-omni-oauth-1',
    iat: 1_798_000_000,
    exp: 1_798_086_400,
  };
}

function createRedisStub(): BffRedisService {
  const store = new Map<string, string>();
  return {
    getSafe: vi.fn(async (k: string) => store.get(k) ?? null),
    setSafe: vi.fn(async (k: string, v: string) => {
      store.set(k, v);
      return true;
    }),
    delSafe: vi.fn(async (k: string) => {
      store.delete(k);
      return 1;
    }),
    incrWithTtlSafe: vi.fn(async () => 1),
  } as unknown as BffRedisService;
}

function makeConfig(): BffConfig {
  return {
    serviceName: '@atelier/bff',
    nodeEnv: 'test',
    appEnv: 'test',
    port: 4000,
    internalServiceSecret: 'test-omni-secret-2026',
    storefrontUrl: 'http://localhost:3000',
    adminPortalUrl: 'http://localhost:3001',
    corsAllowedOrigins: ['http://localhost:3000', 'http://localhost:3001'],
    orderRmaServiceUrl: 'http://127.0.0.1:4006',
    upstreams: {
      authCustomerUrl: 'http://127.0.0.1:4001',
      orderRmaUrl: 'http://127.0.0.1:4006',
    },
  } as unknown as BffConfig;
}

describe('Zero-.env Omnichannel Vault, Popup OAuth, Auto-Refresh & Marketplace Order Sync', () => {
  let mockServer: http.Server;
  let mockBaseUrl = '';
  let routeHandler: (
    req: http.IncomingMessage,
    body: string,
    res: http.ServerResponse,
  ) => void = (_req, _body, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  };

  beforeAll(async () => {
    mockServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        routeHandler(req, Buffer.concat(chunks).toString('utf8'), res);
      });
    });
    await new Promise<void>((resolve) => {
      mockServer.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = mockServer.address() as AddressInfo;
    mockBaseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  });

  it('1. Hydrates from Vault snapshot on startup, auto-detects HTTPS Dev Tunnel webhook URLs, and returns 100% natural Vietnamese probe messages (0 OMNICHANNEL_* / 0 .env)', async () => {
    const config = makeConfig();
    const redis = createRedisStub();
    const vaultPuts: unknown[] = [];

    const proxy = {
      request: vi.fn(async (opts: ProxyRequestOptions): Promise<ProxyResponseResult> => {
        if (opts.url.endsWith('/v1/internal/agency-settings/runtime-snapshot')) {
          return {
            status: 200,
            ok: true,
            body: {
              success: true,
              data: {
                versions: { omnichannel: 3 },
                omnichannel: {
                  facebookMessenger: {
                    enabled: true,
                    appId: 'FB_APP_101',
                    appSecret: 'FB_SECRET_202',
                    pageId: 'FB_PAGE_303',
                    pageAccessToken: 'EAAB_VAULT_HYDRATED_TOKEN_8899',
                    verifyToken: 'FB_VERIFY_404',
                    connectedAccountName: 'TryVibe Flagship Fanpage',
                  },
                },
              },
            },
            rawText: '{}',
            contentType: 'application/json',
            setCookies: [],
          };
        }
        if (opts.method === 'PUT' && opts.url.endsWith('/v1/admin/agency-settings/omnichannel')) {
          vaultPuts.push(opts.body);
          return {
            status: 200,
            ok: true,
            body: { success: true, data: {} },
            rawText: '{}',
            contentType: 'application/json',
            setCookies: [],
          };
        }
        throw new Error(`Unexpected URL ${opts.url}`);
      }),
    } as unknown as HttpProxyService;

    const connectors = new LivePlatformConnectorsService(
      config,
      redis,
      undefined,
      proxy,
    );
    await connectors.hydrateFromVaultSnapshot('test-hydrate');

    const tunnelReq = {
      headers: {
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'wvb8pqpr-3001.asse.devtunnels.ms',
      },
    } as unknown as Request;

    const status = connectors.getConnectorsStatus(tunnelReq);
    expect(status.persistedInVault).toBe(true);
    expect(status.publicWebhookBaseUrl).toBe(
      'https://wvb8pqpr-3001.asse.devtunnels.ms',
    );
    const fb = status.platforms.find(
      (p) => p.platform === ExternalMarketplacePlatform.FACEBOOK_MESSENGER,
    )!;
    expect(fb.webhookCallbackUrl).toBe(
      'https://wvb8pqpr-3001.asse.devtunnels.ms/api/v1/webhooks/omnichannel/facebook-messenger',
    );
    expect(fb.connectedAccountName).toBe('TryVibe Flagship Fanpage');
    expect(JSON.stringify(status)).not.toContain('EAAB_VAULT_HYDRATED_TOKEN_8899');
    expect(JSON.stringify(status)).not.toContain('OMNICHANNEL_');

    // Unconfigured Shopee probe returns 100% Vietnamese guidance (0 MISSING_LIVE_API_CREDENTIALS, 0 .env)
    const unconfProbe = await connectors.probePlatformConnection(
      ExternalMarketplacePlatform.SHOPEE_SHOP,
    );
    expect(unconfProbe.ok).toBe(false);
    expect(unconfProbe.error).toContain('Shopee Shop');
    expect(unconfProbe.error).not.toContain('MISSING_LIVE_API_CREDENTIALS');
    expect(unconfProbe.error).not.toContain('OMNICHANNEL_');
    expect(unconfProbe.error).not.toContain('.env');

    // PUT write-through writes to Vault with persistToEnv = false
    const updated = await connectors.updateConnectorsConfig(
      {
        zaloOa: {
          appId: 'ZALO_APP_99',
          appSecret: 'ZALO_SEC_88',
        },
      },
      { actorId: 'owner-1', actorEmail: 'owner@tryvibe.vn' },
    );
    expect(updated.persistedToEnv).toBe(false);
    expect(updated.persistedInVault).toBe(true);
    expect(vaultPuts).toHaveLength(1);
  });

  it('2. Popup OAuth2 start + callback + replay guard + background auto-refresh (< 5 min expiry)', async () => {
    const config = makeConfig();
    const redis = createRedisStub();
    const vaultPuts: unknown[] = [];

    const proxy = {
      request: vi.fn(async (opts: ProxyRequestOptions): Promise<ProxyResponseResult> => {
        if (opts.method === 'PUT' && opts.url.endsWith('/v1/admin/agency-settings/omnichannel')) {
          vaultPuts.push(opts.body);
          return {
            status: 200,
            ok: true,
            body: { success: true, data: {} },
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
      }),
    } as unknown as HttpProxyService;

    const signatureService = new OmnichannelSignatureService(config);
    const connectors = new LivePlatformConnectorsService(
      config,
      redis,
      undefined,
      proxy,
    );
    connectors.setTestBaseUrlOverrides({
      metaGraphBaseUrl: mockBaseUrl,
      zaloOpenApiBaseUrl: mockBaseUrl,
      zaloOauthBaseUrl: mockBaseUrl,
      shopeeApiBaseUrl: mockBaseUrl,
      tiktokApiBaseUrl: mockBaseUrl,
    });
    const oauthSync = new OmnichannelOAuthAndOrderSyncService(
      config,
      redis,
      signatureService,
      connectors,
      proxy,
    );

    const mediaIngestor = new OmnichannelMediaIngestorService(config, proxy);
    const damageProof = new DamageProofOrchestratorService(config, proxy, mediaIngestor);
    const funnel = new OmnichannelTrafficFunnelService(config, proxy);
    const outbound = new OutboundDeliveryService(config, redis, connectors);
    const coalescer = new InboundCoalescerService(
      config,
      redis,
      proxy,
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
      undefined,
      connectors,
      undefined,
      oauthSync,
    );
    const callbackCtrl = new OmnichannelOAuthCallbackController(config, oauthSync);

    const actor = makeSuperAdmin();
    const req = {
      headers: {
        origin: 'https://wvb8pqpr-3001.asse.devtunnels.ms',
      },
    } as unknown as AuthenticatedRequest;

    // Missing App ID -> 400 with 100% Vietnamese guidance
    await expect(
      oauthSync.startPlatformOAuth({
        platformSlug: 'tiktok-shop',
        query: {},
        req,
        actor,
        correlationId: 'corr-oauth-missing',
      }),
    ).rejects.toThrow(HttpException);

    // Save TikTok App Key + App Secret, then run full Popup OAuth start -> callback -> Vault save -> postMessage HTML
    await connectors.updateConnectorsConfig({
      tiktokShop: {
        appKey: 'TTS_APP_KEY_2026',
        appSecret: 'TTS_APP_SECRET_2026',
      },
    });

    routeHandler = (inReq, _body, res) => {
      const url = inReq.url || '';
      res.writeHead(200, { 'content-type': 'application/json' });
      if (url.startsWith('/api/v2/token/get')) {
        res.end(
          JSON.stringify({
            code: 0,
            data: {
              access_token: 'TTS_OAUTH_ACCESS_1111',
              refresh_token: 'TTS_OAUTH_REFRESH_2222',
              access_token_expire_in: Math.floor(Date.now() / 1000) + 120, // Expiring in 2 min (< 5 min threshold!)
            },
          }),
        );
        return;
      }
      if (url.startsWith('/authorization/202309/shops')) {
        res.end(
          JSON.stringify({
            code: 0,
            data: {
              shops: [
                {
                  id: '7499008811',
                  name: 'TryVibe TikTok Official',
                  cipher: 'CIPHER_TTS_LIVE_99',
                },
              ],
            },
          }),
        );
        return;
      }
      if (url.startsWith('/api/v2/token/refresh')) {
        res.end(
          JSON.stringify({
            code: 0,
            data: {
              access_token: 'TTS_ROTATED_ACCESS_9999',
              refresh_token: 'TTS_ROTATED_REFRESH_8888',
              access_token_expire_in: Math.floor(Date.now() / 1000) + 86_400,
            },
          }),
        );
        return;
      }
      res.end('{}');
    };

    let startBody: Record<string, unknown> = {};
    const startRes = {
      setHeader: () => undefined,
      status: () => startRes,
      json: (b: Record<string, unknown>) => {
        startBody = b;
        return startRes;
      },
    } as unknown as Response;

    await adminCtrl.startOmnichannelOAuth('tiktok-shop', {}, req, startRes, actor);
    const startData = startBody.data as { authorizeUrl: string; state: string; callbackUrl: string };
    expect(startData.authorizeUrl).toContain('services.tiktokshop.com/open/authorize');
    expect(startData.callbackUrl).toBe(
      'https://wvb8pqpr-3001.asse.devtunnels.ms/api/v1/admin/omnichannel/oauth/tiktok-shop/callback',
    );

    let htmlOut = '';
    const cbRes = {
      setHeader: () => cbRes,
      status: () => cbRes,
      send: (s: string) => {
        htmlOut = s;
        return cbRes;
      },
    } as unknown as Response;

    await callbackCtrl.handleOmnichannelOAuthCallback(
      'tiktok-shop',
      { code: 'AUTH_CODE_TTS_777', state: startData.state },
      { headers: {} } as Request,
      cbRes,
    );

    expect(htmlOut).toContain('TRYVIBE_OMNICHANNEL_OAUTH_RESULT');
    expect(htmlOut).toContain('TryVibe TikTok Official');
    expect(htmlOut).toContain('https://wvb8pqpr-3001.asse.devtunnels.ms');
    expect(htmlOut).toContain('window.close()');

    // Replaying the exact same state MUST fail single-use nonce consumption
    const replay = await oauthSync.handlePlatformOAuthCallback({
      platformSlug: 'tiktok-shop',
      query: { code: 'AUTH_CODE_TTS_777', state: startData.state },
      correlationId: 'corr-replay',
    });
    expect(replay.result.ok).toBe(false);
    expect(replay.result.error).toBe('OAUTH_STATE_REPLAYED');

    // Since token expires in 2 minutes (< 5 min threshold), ensureFreshPlatformToken auto-rotates & persists to Vault!
    const refreshed = await connectors.ensureFreshPlatformToken(
      ExternalMarketplacePlatform.TIKTOK_SHOP,
    );
    expect(refreshed).toBe(true);
    expect(connectors.getInternalCredentialsSnapshot().tiktokShop.accessToken).toBe(
      'TTS_ROTATED_ACCESS_9999',
    );
    expect(vaultPuts.length).toBeGreaterThanOrEqual(3);

    coalescer.onModuleDestroy();
    outbound.onModuleDestroy();
    mediaIngestor.onModuleDestroy();
    connectors.onModuleDestroy();
  });

  it('3. Marketplace Order Webhook Auto-Mirror & Manual Sync Endpoint (0 fake orders when unconfigured)', async () => {
    const config = makeConfig();
    const redis = createRedisStub();
    const mirroredCalls: unknown[] = [];

    const proxy = {
      request: vi.fn(async (opts: ProxyRequestOptions): Promise<ProxyResponseResult> => {
        if (opts.url.endsWith('/internal/orders/mirror-external')) {
          mirroredCalls.push(opts.body);
          const b = opts.body as { orderChannel: string; externalOrderSn: string; grandTotalVnd: number; items: unknown[] };
          return {
            status: 200,
            ok: true,
            body: {
              success: true,
              data: {
                orderId: '00000000-0000-4000-8000-000000000099',
                orderCode: `SHP-${b.externalOrderSn}`,
                orderChannel: b.orderChannel,
                externalOrderSn: b.externalOrderSn,
                status: OrderStatus.CONFIRMED,
                grandTotalVnd: b.grandTotalVnd,
                paidAt: '2026-12-28T08:00:00.000Z',
                deliveredAt: null,
                itemCount: b.items.length,
                mirroredAt: '2026-12-28T08:01:00.000Z',
                wasCreated: true,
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
      }),
    } as unknown as HttpProxyService;

    const signatureService = new OmnichannelSignatureService(config);
    const connectors = new LivePlatformConnectorsService(
      config,
      redis,
      undefined,
      proxy,
    );
    connectors.setTestBaseUrlOverrides({
      shopeeApiBaseUrl: mockBaseUrl,
      tiktokApiBaseUrl: mockBaseUrl,
    });
    const oauthSync = new OmnichannelOAuthAndOrderSyncService(
      config,
      redis,
      signatureService,
      connectors,
      proxy,
    );

    // Unconfigured sync returns honest Vietnamese message & 0 fake orders
    const unconfSync = await oauthSync.syncMarketplaceOrders({
      platformSlug: 'shopee',
      correlationId: 'corr-sync-unconf',
    });
    expect(unconfSync.syncedCount).toBe(0);
    expect(unconfSync.orders).toHaveLength(0);
    expect(unconfSync.messageVi).toContain('Chưa kết nối tài khoản Shopee Shop');

    // Configure Shopee & verify Shopee code:3 order webhook auto-mirrors to order-rma with platformFeeVnd + externalCreatorHandle
    await connectors.updateConnectorsConfig({
      shopeeShop: {
        partnerId: '2008899',
        partnerKey: 'SHP_PARTNER_KEY_WEBHOOK_2026',
        shopId: '550011',
        accessToken: 'SHP_LIVE_ACCESS_2026',
      },
    });

    const mediaIngestor = new OmnichannelMediaIngestorService(config, proxy);
    const damageProof = new DamageProofOrchestratorService(config, proxy, mediaIngestor);
    const funnel = new OmnichannelTrafficFunnelService(config, proxy);
    const outbound = new OutboundDeliveryService(config, redis, connectors);
    const coalescer = new InboundCoalescerService(
      config,
      redis,
      proxy,
      mediaIngestor,
      damageProof,
      funnel,
      outbound,
      undefined,
      undefined,
      connectors,
    );
    const webhooksCtrl = new OmnichannelWebhooksController(
      config,
      signatureService,
      coalescer,
      undefined,
      oauthSync,
    );

    const shopeeOrderPush = {
      code: 3,
      shop_id: 550011,
      timestamp: Math.floor(Date.now() / 1000),
      data: {
        ordersn: '261228SHP99001',
        status: 'READY_TO_SHIP',
        total_amount: 880_000,
        commission_fee: 64_000,
        creator_username: '@linh.atelier',
        item_list: [
          {
            item_id: 991122,
            model_id: 334455,
            model_sku: 'TV-BLZ-01-L',
            item_name: 'Áo Blazer Linen TryVibe',
            model_name: 'Kem Ngà,L',
            model_discounted_price: 880_000,
            model_quantity_purchased: 1,
          },
        ],
      },
    };
    const rawBuf = Buffer.from(JSON.stringify(shopeeOrderPush), 'utf8');
    const signed = signatureService.signPlatformWebhookPayload('shopee', rawBuf);

    const webhookAck = await webhooksCtrl.handlePlatformWebhook('shopee', {
      headers: signed.headers,
      rawBody: rawBuf,
      originalUrl: '/api/v1/webhooks/omnichannel/shopee',
      protocol: 'https',
    } as unknown as Request & { rawBody: Buffer });

    expect(webhookAck.success).toBe(true);
    expect(webhookAck.data?.mirroredOrders).toHaveLength(1);
    expect(mirroredCalls).toHaveLength(1);
    expect(mirroredCalls[0]).toMatchObject({
      orderChannel: 'SHOPEE_SHOP',
      externalOrderSn: '261228SHP99001',
      platformFeeVnd: 64_000,
      externalCreatorHandle: '@linh.atelier',
    });

    coalescer.onModuleDestroy();
    outbound.onModuleDestroy();
    mediaIngestor.onModuleDestroy();
    connectors.onModuleDestroy();
  });
});
