import 'reflect-metadata';
import { HttpStatus } from '@nestjs/common';
import type { Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import {
  ChatChannel,
  ChatSessionStatus,
  ErrorCode,
  Role,
  ROLE_PERMISSIONS,
  VerifiedOrderProofItemSchema,
  normalizeVerifiedOrderProofContext,
  type JwtAccessPayload,
} from '@atelier/contracts';
import { AgencyConfigSyncService } from '../admin/agency-config-sync.service';
import {
  enrichSessionDetailWithOrderDossier,
  filterOutAdminMcpFromSessionsPayload,
  handleBindOrderToSession,
  type AdminChatbotDossierContext,
} from '../admin/admin-chatbot-dossier.helper';
import {
  AdminStage9aChatbotController,
  isSandboxSimulationSessionItem,
  normalizeAdminSessionsListPayload,
} from '../admin/admin-stage9a-chatbot.controller';
import {
  buildMentionableOrdersResponse,
  MentionableOrdersLruCache,
} from '../admin/whisper-mentionable-orders.helper';
import type {
  HttpProxyService,
  ProxyRequestOptions,
  ProxyResponseResult,
} from '../common/http-proxy.service';
import type { BffRedisService } from '../common/redis.service';
import { DEFAULT_CSRF_ORIGINS, type BffConfig } from '../config/env';
import type { RealtimeGateway, RootRealtimeGateway } from '../realtime/realtime.gateway';
import { OrderProofVerificationService } from '../storefront/order-proof-verification.service';
import type { AuditLoggerService } from './audit-logger.service';
import type { AuthenticatedRequest } from './auth-types';

function createMockConfig(): BffConfig {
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
    revalidateSecret: 'reval-cskh-real-data',
    internalServiceSecret: 'internal-secret-cskh-real-data-2026',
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

function makeUser(
  role: Role,
  overrides: Partial<JwtAccessPayload> = {},
): JwtAccessPayload {
  const now = Math.floor(Date.now() / 1000);
  return {
    sub: `user-${role.toLowerCase()}`,
    email: `${role.toLowerCase()}@tryvibe.vn`,
    roles: [role],
    permissions: [...(ROLE_PERMISSIONS[role] ?? [])],
    supplierId: null,
    loyaltyTier: 'MEMBER',
    mfaVerified: role === Role.SUPER_ADMIN,
    permissionVersion: 1,
    jti: `jti-${role.toLowerCase()}`,
    iat: now - 30,
    exp: now + 900,
    ...overrides,
  };
}

function createDossierCtx(
  config: BffConfig,
  proxy: HttpProxyService,
): AdminChatbotDossierContext {
  return {
    config,
    proxy,
    redis: {} as unknown as BffRedisService,
    audit: { record: vi.fn() } as unknown as AuditLoggerService,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
    realtimeGateway: {} as unknown as RealtimeGateway,
    rootRealtimeGateway: {} as unknown as RootRealtimeGateway,
    mentionableOrdersCache: new MentionableOrdersLruCache(),
    externalSnapshotCardCache: new MentionableOrdersLruCache(),
    fallbackProofAuditDebounce: new Map(),
    buildInternalAdminHeaders: (u) => ({
      'x-internal-secret': config.internalServiceSecret,
      'x-user-id': u.sub,
      'x-actor-roles': u.roles.join(','),
    }),
    assertWhisperAgentAccess: () => undefined,
    assertSuperAdmin: () => undefined,
    assertSuperAdminWithMfa: () => undefined,
    assertSessionChannelPermittedForMutation: async () => undefined,
  };
}

describe('CSKH Real-Data-Only Guarantees (Real Product Photos, Deleted Demo Snapshot Eviction & sbx-* Exclusion)', () => {
  it('1. Contracts & OrderProofVerificationService preserve real imageUrl + productSlug while stripping 100% of Layer-5 cost fields', async () => {
    const parsedItem = VerifiedOrderProofItemSchema.parse({
      orderItemId: 'oi-men-01',
      productId: 'prod-men-jacket-01',
      productName: 'Áo Khoác Dù Nam CloudTouch',
      productSlug: 'ao-khoac-du-nam-cloudtouch',
      imageUrl: '/storage/atelier-public/products/ao-khoac-du-cloudtouch.webp',
      skuCode: 'TV-CTJ-NVY-L',
      variantLabel: 'Xanh Navy / L',
      size: 'L',
      color: 'Xanh Navy',
      qty: 1,
      cancelledQty: 0,
      existingRmaQty: 0,
      remainingReturnableQty: 1,
      isReturnable: true,
      unitPriceVnd: 690_000,
    });
    expect(parsedItem.imageUrl).toBe(
      '/storage/atelier-public/products/ao-khoac-du-cloudtouch.webp',
    );
    expect(parsedItem.productSlug).toBe('ao-khoac-du-nam-cloudtouch');

    const normalizedCtx = normalizeVerifiedOrderProofContext({
      matched: true,
      matchedBy: 'ORDER_CODE',
      orderCode: 'TV-20261227-MEN01',
      items: [
        {
          order_item_id: 'oi-men-01',
          product_id: 'prod-men-jacket-01',
          product_name: 'Áo Khoác Dù Nam CloudTouch',
          product_slug: 'ao-khoac-du-nam-cloudtouch',
          thumbnail_url: 'http://127.0.0.1:9000/atelier-public/products/cloudtouch.webp',
          cost_price_vnd: 250_000,
          qty: 1,
          remaining_returnable_qty: 1,
          is_returnable: true,
          unit_price_vnd: 690_000,
        },
      ],
    });
    expect(normalizedCtx?.items[0]?.imageUrl).toBe(
      'http://127.0.0.1:9000/atelier-public/products/cloudtouch.webp',
    );
    expect(normalizedCtx?.items[0]?.productSlug).toBe('ao-khoac-du-nam-cloudtouch');
    expect(JSON.stringify(normalizedCtx)).not.toContain('cost_price_vnd');
    expect(JSON.stringify(normalizedCtx)).not.toContain('costPriceVnd');

    const config = createMockConfig();
    const customer = makeUser(Role.CUSTOMER, { sub: 'cust-men-01' });
    const mockOrderPayload = {
      id: 'ord-men-01',
      orderCode: 'ORD-20261227-MEN01',
      userId: 'cust-men-01',
      status: 'DELIVERED',
      deliveredAt: new Date(Date.now() - 2 * 86_400_000).toISOString(),
      grandTotalVnd: 690_000,
      items: [
        {
          id: 'oi-men-01',
          productId: 'prod-men-jacket-01',
          productName: 'Áo Khoác Dù Nam CloudTouch',
          productSlug: 'ao-khoac-du-nam-cloudtouch',
          imageUrl: 'http://127.0.0.1:9000/atelier-public/products/cloudtouch.webp',
          skuCode: 'TV-CTJ-NVY-L',
          colorName: 'Xanh Navy',
          sizeCode: 'L',
          qty: 1,
          unitPriceVnd: 690_000,
          costPriceVnd: 260_000,
        },
      ],
    };
    const proxy = {
      extractClientIp: () => '127.0.0.1',
      request: vi.fn(async (opts: ProxyRequestOptions): Promise<ProxyResponseResult> => {
        if (opts.url.endsWith('/v1/orders/me')) {
          return {
            status: 200,
            ok: true,
            contentType: 'application/json',
            setCookies: [],
            rawText: '{}',
            body: { success: true, data: [mockOrderPayload] },
          };
        }
        if (opts.url.includes('/v1/orders/ORD-20261227-MEN01') || opts.url.includes('/v1/orders/ord-men-01')) {
          return {
            status: 200,
            ok: true,
            contentType: 'application/json',
            setCookies: [],
            rawText: '{}',
            body: { success: true, data: mockOrderPayload },
          };
        }
        return {
          status: 200,
          ok: true,
          contentType: 'application/json',
          setCookies: [],
          rawText: '{}',
          body: { success: true, data: [] },
        };
      }),
    } as unknown as HttpProxyService;

    const svc = new OrderProofVerificationService(config, proxy);
    const verified = await svc.verifyOrderProof({
      actor: {
        userId: customer.sub,
        email: customer.email,
        loyaltyTier: customer.loyaltyTier,
        roles: customer.roles,
      },
      orderCodeHint: 'ORD-20261227-MEN01',
      rawText: 'Kiểm tra đơn #ORD-20261227-MEN01',
      req: { headers: {} } as unknown as AuthenticatedRequest,
      correlationId: 'corr-real-img-01',
    });

    expect(verified.verifiedOrderContext.matched).toBe(true);
    expect(verified.verifiedOrderContext.items[0]).toMatchObject({
      orderItemId: 'oi-men-01',
      productName: 'Áo Khoác Dù Nam CloudTouch',
      productSlug: 'ao-khoac-du-nam-cloudtouch',
      imageUrl: 'http://127.0.0.1:9000/atelier-public/products/cloudtouch.webp',
    });
    expect(JSON.stringify(verified)).not.toContain('costPriceVnd');
  });

  it('2. enrichSessionDetailWithOrderDossier hydrates missing item imageUrl from catalog-lookbook and evicts deleted 404 demo order snapshots (while keeping transient 503 non-destructive)', async () => {
    const config = createMockConfig();
    const staff = makeUser(Role.ORDER_STAFF);

    const proxy = {
      extractClientIp: () => '127.0.0.1',
      request: vi.fn(async (opts: ProxyRequestOptions): Promise<ProxyResponseResult> => {
        // Deleted legacy demo order #TX-202659401F -> explicit 404 from order-rma
        if (opts.url.includes('/v1/orders/TX-202659401F')) {
          return {
            status: HttpStatus.NOT_FOUND,
            ok: false,
            contentType: 'application/json',
            setCookies: [],
            rawText: '{}',
            body: { success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } },
          };
        }
        // Transient 503 network outage on live order -> must NOT wipe existing verifiedOrderContext
        if (opts.url.includes('/v1/orders/TV-20261227-NET503')) {
          return {
            status: HttpStatus.SERVICE_UNAVAILABLE,
            ok: false,
            contentType: 'application/json',
            setCookies: [],
            rawText: '{}',
            body: { success: false },
          };
        }
        // Real order whose order_items row had null imageUrl -> fallback to catalog-lookbook
        if (opts.url.includes('/v1/orders/TV-20261227-REAL02')) {
          return {
            status: 200,
            ok: true,
            contentType: 'application/json',
            setCookies: [],
            rawText: '{}',
            body: {
              success: true,
              data: {
                id: 'ord-real-02',
                orderCode: 'TV-20261227-REAL02',
                status: 'DELIVERED',
                grandTotalVnd: 450_000,
                items: [
                  {
                    id: 'oi-shirt-01',
                    productId: 'prod-easycare-shirt',
                    productName: 'Áo Sơ Mi Nam EasyCare',
                    imageUrl: null,
                    skuCode: 'TV-ECS-WHT-M',
                    colorName: 'Trắng',
                    sizeCode: 'M',
                    qty: 1,
                    unitPriceVnd: 450_000,
                  },
                ],
              },
            },
          };
        }
        if (opts.url.includes('/v1/catalog/admin/products/prod-easycare-shirt')) {
          return {
            status: 200,
            ok: true,
            contentType: 'application/json',
            setCookies: [],
            rawText: '{}',
            body: {
              success: true,
              data: {
                id: 'prod-easycare-shirt',
                slug: 'ao-so-mi-nam-easycare',
                galleryImages: [
                  { url: 'http://127.0.0.1:9000/atelier-public/men/easycare-white.webp' },
                ],
              },
            },
          };
        }
        return {
          status: 200,
          ok: true,
          contentType: 'application/json',
          setCookies: [],
          rawText: '{}',
          body: { success: true, data: [] },
        };
      }),
    } as unknown as HttpProxyService;

    const ctx = createDossierCtx(config, proxy);

    // (a) Deleted demo order (#TX-202659401F Đầm Midi) -> stale snapshot evicted cleanly!
    const evicted = (await enrichSessionDetailWithOrderDossier(
      ctx,
      {
        success: true,
        data: {
          session: {
            id: 'sess-stale-dress',
            attributedOrderCode: 'TX-202659401F',
            verifiedOrderContext: {
              matched: true,
              orderCode: 'TX-202659401F',
              items: [{ orderItemId: 'oi-old', productName: 'Đầm Midi Cổ Vuông Chiết Eo' }],
            },
            handoverSummary: {
              orderCode: 'TX-202659401F',
              verifiedOrderContext: { matched: true, orderCode: 'TX-202659401F' },
            },
          },
          verifiedOrderContext: {
            matched: true,
            orderCode: 'TX-202659401F',
            items: [{ orderItemId: 'oi-old', productName: 'Đầm Midi Cổ Vuông Chiết Eo' }],
          },
        },
      },
      'TX-202659401F',
      null,
      staff,
      { headers: {} } as unknown as Request,
      'corr-evict-404',
    )) as { data: Record<string, unknown> };

    expect(evicted.data.verifiedOrderContext).toBeNull();
    expect(evicted.data.orderDossier).toBeNull();
    expect((evicted.data.session as Record<string, unknown>).verifiedOrderContext).toBeNull();
    expect((evicted.data.session as Record<string, unknown>).attributedOrderCode).toBeNull();

    // (b) Transient 503 outage -> preserves existing verifiedOrderContext (non-destructive)
    const transient = (await enrichSessionDetailWithOrderDossier(
      ctx,
      {
        success: true,
        data: {
          verifiedOrderContext: { matched: true, orderCode: 'TV-20261227-NET503' },
        },
      },
      'TV-20261227-NET503',
      null,
      staff,
      { headers: {} } as unknown as Request,
      'corr-503',
    )) as { data: { verifiedOrderContext: { orderCode: string } } };
    expect(transient.data.verifiedOrderContext?.orderCode).toBe('TV-20261227-NET503');

    // (c) Real order missing item imageUrl -> enriched from catalog-lookbook!
    const hydrated = (await enrichSessionDetailWithOrderDossier(
      ctx,
      {
        success: true,
        data: {
          session: { id: 'sess-real-shirt', attributedOrderCode: 'TV-20261227-REAL02' },
          verifiedOrderContext: {
            matched: true,
            orderCode: 'TV-20261227-REAL02',
            items: [
              {
                orderItemId: 'oi-shirt-01',
                productId: 'prod-easycare-shirt',
                productName: 'Áo Sơ Mi Nam EasyCare',
                qty: 1,
                remainingReturnableQty: 1,
                isReturnable: true,
                unitPriceVnd: 450_000,
              },
            ],
          },
        },
      },
      'TV-20261227-REAL02',
      null,
      staff,
      { headers: {} } as unknown as Request,
      'corr-hydrate-cat',
    )) as {
      data: {
        verifiedOrderContext: { items: Array<Record<string, unknown>> };
        orderDossier: { items: Array<Record<string, unknown>> };
      };
    };

    expect(hydrated.data.verifiedOrderContext.items[0]?.imageUrl).toBe(
      'http://127.0.0.1:9000/atelier-public/men/easycare-white.webp',
    );
    expect(hydrated.data.verifiedOrderContext.items[0]?.productSlug).toBe(
      'ao-so-mi-nam-easycare',
    );
    expect(hydrated.data.orderDossier.items[0]?.imageUrl).toBe(
      'http://127.0.0.1:9000/atelier-public/men/easycare-white.webp',
    );
  });

  it('3. Sandbox exclusion filters sbx-*, sandbox-*, and isSandboxSimulation=true while keeping real Storefront & live webhook sessions', () => {
    expect(isSandboxSimulationSessionItem({ externalThreadId: 'sbx-fbm-hoang-nam' })).toBe(true);
    expect(isSandboxSimulationSessionItem({ external_thread_id: 'sandbox-shp-01' })).toBe(true);
    expect(isSandboxSimulationSessionItem({ isSandboxSimulation: true })).toBe(true);
    expect(isSandboxSimulationSessionItem({ externalThreadId: 'fbm_angry_buyer_04' })).toBe(false);
    expect(isSandboxSimulationSessionItem({ externalThreadId: 'zalo_buyer_e2e_03' })).toBe(false);

    const normalized = normalizeAdminSessionsListPayload({
      success: true,
      data: {
        total: 4,
        escalatedCount: 3,
        sessions: [
          {
            id: 's-real-sf',
            channel: ChatChannel.STOREFRONT,
            status: ChatSessionStatus.ESCALATED_TO_HUMAN,
            sourcePlatform: 'WEB_STOREFRONT',
            externalThreadId: null,
          },
          {
            id: 's-real-fbm',
            channel: ChatChannel.STOREFRONT,
            status: ChatSessionStatus.ESCALATED_TO_HUMAN,
            sourcePlatform: 'FACEBOOK_MESSENGER',
            externalThreadId: 'fbm_angry_buyer_04',
          },
          {
            id: 's-sbx-1',
            channel: ChatChannel.STOREFRONT,
            status: ChatSessionStatus.ESCALATED_TO_HUMAN,
            sourcePlatform: 'SHOPEE_SHOP',
            external_thread_id: 'sbx-shp-minh-anh',
          },
          {
            id: 's-sbx-2',
            channel: ChatChannel.STOREFRONT,
            status: ChatSessionStatus.ACTIVE,
            sourcePlatform: 'ZALO_OA',
            is_sandbox_simulation: true,
          },
        ],
      },
    });

    expect(normalized.data.sessions.map((s) => (s as { id: string }).id)).toEqual([
      's-real-sf',
      's-real-fbm',
    ]);
    expect(normalized.data.total).toBe(2);
    expect(normalized.data.escalatedCount).toBe(2);
  });

  it('4. Guest @phone / @email / @name lookup preserves order-rma matches & default CSKH inbox excludes ADMIN_MCP even for SUPER_ADMIN', async () => {
    const rawGuestOrders = [
      {
        orderCode: 'ORD-20261227-GUEST99',
        status: 'DELIVERED',
        createdAt: '2026-12-25T10:00:00.000Z',
        deliveredAt: '2026-12-26T10:00:00.000Z',
        grandTotalVnd: 590_000,
        shippingAddress: {
          recipientName: 'Nguyễn Hoàng Nam',
          phone: '0908 123 456',
          email: 'hoangnam.guest@gmail.com',
        },
        items: [{ productName: 'Áo Polo Nam Pique', qty: 1 }],
      },
    ];

    // Phone lookup (stripped digits match spaced shipping phone!)
    const byPhone = buildMentionableOrdersResponse({
      sessionId: 'sess-guest-01',
      rawOrders: rawGuestOrders,
      activeOrderCodes: [],
      query: '0908123456',
    });
    expect(byPhone.orders).toHaveLength(1);
    expect(byPhone.orders[0]?.orderCode).toBe('ORD-20261227-GUEST99');
    expect(byPhone.orders[0]?.customerName).toBe('Nguyễn Hoàng Nam');

    // Recipient name & email lookup
    expect(
      buildMentionableOrdersResponse({
        sessionId: 'sess-guest-01',
        rawOrders: rawGuestOrders,
        activeOrderCodes: [],
        query: 'hoàng nam',
      }).orders,
    ).toHaveLength(1);
    expect(
      buildMentionableOrdersResponse({
        sessionId: 'sess-guest-01',
        rawOrders: rawGuestOrders,
        activeOrderCodes: [],
        query: 'hoangnam.guest@gmail.com',
      }).orders,
    ).toHaveLength(1);

    // filterOutAdminMcpFromSessionsPayload adjusts total and escalatedCount accurately
    const filtered = filterOutAdminMcpFromSessionsPayload({
      success: true,
      data: {
        total: 3,
        escalatedCount: 2,
        sessions: [
          { id: 's-sf-1', channel: ChatChannel.STOREFRONT, status: 'ESCALATED_TO_HUMAN' },
          { id: 's-mcp-1', channel: ChatChannel.ADMIN_MCP, status: 'ESCALATED_TO_HUMAN' },
          { id: 's-mcp-2', channel: ChatChannel.ADMIN_MCP, status: 'ACTIVE' },
        ],
      },
    });
    expect(filtered.data.sessions).toHaveLength(1);
    expect(filtered.data.total).toBe(1);
    expect(filtered.data.escalatedCount).toBe(1);

    // AdminStage9aChatbotController excludes ADMIN_MCP by default for SUPER_ADMIN unless channel=ADMIN_MCP
    const config = createMockConfig();
    const superAdmin = makeUser(Role.SUPER_ADMIN, { mfaVerified: true });
    const capturedUrls: string[] = [];
    const proxy = {
      extractClientIp: () => '127.0.0.1',
      request: vi.fn(async (opts: ProxyRequestOptions): Promise<ProxyResponseResult> => {
        capturedUrls.push(opts.url);
        return {
          status: 200,
          ok: true,
          contentType: 'application/json',
          setCookies: [],
          rawText: '{}',
          body: {
            success: true,
            data: {
              total: 2,
              escalatedCount: 1,
              sessions: [
                { id: 's-cust-1', channel: ChatChannel.STOREFRONT, status: 'ESCALATED_TO_HUMAN' },
                { id: 's-internal-mcp', channel: ChatChannel.ADMIN_MCP, status: 'ACTIVE' },
              ],
            },
          },
        };
      }),
      sendProxyResponse: (
        res: Response,
        upstream: ProxyResponseResult,
        transform?: (body: unknown) => unknown,
      ) => {
        res.status(upstream.status).json(transform ? transform(upstream.body) : upstream.body);
      },
    } as unknown as HttpProxyService;

    const ctrl = new AdminStage9aChatbotController(
      config,
      proxy,
      {} as BffRedisService,
      { record: vi.fn() } as unknown as AuditLoggerService,
      {} as RealtimeGateway,
      {} as RootRealtimeGateway,
    );

    let defaultResBody: unknown = null;
    const mockRes = {
      setHeader: vi.fn(),
      status: vi.fn().mockReturnThis(),
      json: vi.fn((b: unknown) => {
        defaultResBody = b;
      }),
    } as unknown as Response;

    await ctrl.listChatbotSessions(
      {},
      { headers: {} } as unknown as Request,
      mockRes,
      superAdmin,
    );
    expect(capturedUrls[0]).toContain('allowedChannels=STOREFRONT%2CPARTNER');
    expect(
      ((defaultResBody as { data: { sessions: Array<{ id: string }>; total: number } }).data
        .sessions).map((s) => s.id),
    ).toEqual(['s-cust-1']);
    expect((defaultResBody as { data: { total: number } }).data.total).toBe(1);
  });

  it('5. POST /api/v1/admin/chatbot/sessions/:id/bind-order binds authoritative guest order in 1 click and returns 404 on unknown order', async () => {
    const config = createMockConfig();
    const staff = makeUser(Role.ORDER_STAFF);
    const savedPayloads: unknown[] = [];

    const proxy = {
      extractClientIp: () => '127.0.0.1',
      request: vi.fn(async (opts: ProxyRequestOptions): Promise<ProxyResponseResult> => {
        if (opts.url.includes('/v1/orders/ORD-20261227-BIND01')) {
          return {
            status: 200,
            ok: true,
            contentType: 'application/json',
            setCookies: [],
            rawText: '{}',
            body: {
              success: true,
              data: {
                id: 'ord-bind-01',
                orderCode: 'ORD-20261227-BIND01',
                status: 'DELIVERED',
                deliveredAt: new Date(Date.now() - 86_400_000).toISOString(),
                grandTotalVnd: 520_000,
                shippingAddress: { recipientName: 'Lê Minh Tuấn', phone: '0912345678' },
                items: [
                  {
                    id: 'oi-bind-1',
                    productId: 'prod-chino-01',
                    productName: 'Quần Tây Nam The CEO',
                    productSlug: 'quan-tay-nam-the-ceo',
                    imageUrl: '/storage/atelier-public/products/quan-tay-ceo.webp',
                    skuCode: 'TV-CEO-BLK-32',
                    qty: 1,
                    unitPriceVnd: 520_000,
                  },
                ],
              },
            },
          };
        }
        if (opts.url.includes('/verified-order-context')) {
          savedPayloads.push(opts.body);
          return {
            status: 200,
            ok: true,
            contentType: 'application/json',
            setCookies: [],
            rawText: '{}',
            body: { success: true, data: { session: { id: 'sess-unlinked-01' } } },
          };
        }
        if (opts.url.includes('/internal/chatbot/admin/sessions/sess-unlinked-01')) {
          return {
            status: 200,
            ok: true,
            contentType: 'application/json',
            setCookies: [],
            rawText: '{}',
            body: {
              success: true,
              data: {
                session: {
                  id: 'sess-unlinked-01',
                  channel: ChatChannel.STOREFRONT,
                  attributedOrderCode: 'ORD-20261227-BIND01',
                },
              },
            },
          };
        }
        return {
          status: 404,
          ok: false,
          contentType: 'application/json',
          setCookies: [],
          rawText: '{}',
          body: { success: false, error: { code: 'NOT_FOUND', message: 'Not found' } },
        };
      }),
      sendProxyResponse: (
        res: Response,
        upstream: ProxyResponseResult,
        transform?: (body: unknown) => unknown,
      ) => {
        res.status(upstream.status).json(transform ? transform(upstream.body) : upstream.body);
      },
    } as unknown as HttpProxyService;

    const ctx = createDossierCtx(config, proxy);
    let capturedStatus = 200;
    let capturedBody: Record<string, unknown> | null = null;
    const makeRes = () =>
      ({
        setHeader: vi.fn(),
        status: vi.fn((code: number) => {
          capturedStatus = code;
          return {
            json: (b: Record<string, unknown>) => {
              capturedBody = b;
            },
          };
        }),
      }) as unknown as Response;

    await handleBindOrderToSession(
      ctx,
      'sess-unlinked-01',
      { orderCode: '#ord-20261227-bind01' },
      { headers: {} } as unknown as Request,
      makeRes(),
      staff,
    );
    expect(capturedStatus).toBe(200);
    expect(savedPayloads).toHaveLength(1);
    const detailData = (capturedBody as unknown as { data: Record<string, unknown> }).data;
    expect(
      (detailData.verifiedOrderContext as { orderCode: string }).orderCode,
    ).toBe('ORD-20261227-BIND01');

    // Unknown order -> 404
    await handleBindOrderToSession(
      ctx,
      'sess-unlinked-01',
      { orderCode: 'ORD-DOES-NOT-EXIST' },
      { headers: {} } as unknown as Request,
      makeRes(),
      staff,
    );
    expect(capturedStatus).toBe(404);
  });

  it('6. OAuth2 Owner 2FA Step-Up verifies 6-digit EMAIL_OTP / TOTP before saving sensitive agency settings without local password', async () => {
    const config = createMockConfig();
    const oauthOwner = makeUser(Role.SUPER_ADMIN, { mfaVerified: true });
    let otpValid = false;
    let vaultPutHeaders: Record<string, string | undefined> | undefined;
    let vaultPutBody: unknown = null;

    const proxy = {
      extractClientIp: () => '127.0.0.1',
      request: vi.fn(async (opts: ProxyRequestOptions): Promise<ProxyResponseResult> => {
        if (opts.url.endsWith('/v1/auth/2fa/email-otp/verify')) {
          return {
            status: otpValid ? 200 : 401,
            ok: otpValid,
            contentType: 'application/json',
            setCookies: [],
            rawText: '{}',
            body: otpValid
              ? { success: true, data: { verified: true } }
              : { success: false, error: { code: 'INVALID_OTP', message: 'Invalid OTP' } },
          };
        }
        if (opts.url.endsWith('/v1/admin/agency-settings/payment_banking')) {
          vaultPutHeaders = opts.extraHeaders;
          vaultPutBody = opts.body;
          return {
            status: 200,
            ok: true,
            contentType: 'application/json',
            setCookies: [],
            rawText: '{}',
            body: {
              success: true,
              data: {
                group: 'payment_banking',
                configured: true,
                verified: true,
                updatedAt: new Date().toISOString(),
                updatedByEmail: oauthOwner.email,
                display: { bankCode: 'VCB', bankAccountNo: '1029384756' },
                maskedHints: {},
              },
            },
          };
        }
        return {
          status: 200,
          ok: true,
          contentType: 'application/json',
          setCookies: [],
          rawText: '{}',
          body: { success: true, data: {} },
        };
      }),
    } as unknown as HttpProxyService;

    const svc = new AgencyConfigSyncService(config, proxy);
    vi.spyOn(svc, 'broadcastRuntimeSnapshot').mockResolvedValue({
      snapshotFetched: true,
      pushedAt: new Date().toISOString(),
      results: [],
    });

    // Invalid OTP -> 403 MFA_REQUIRED, 0 vault writes
    await expect(
      svc.updateAgencySettingsGroup(
        'payment_banking',
        {
          otpCode: '000000',
          otpMethod: 'EMAIL_OTP',
          payload: { bankCode: 'VCB', bankAccountNo: '1029384756' },
        },
        { headers: { authorization: 'Bearer oauth-owner-jwt' } } as unknown as Request,
        oauthOwner,
        'corr-oauth-otp-bad',
      ),
    ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });
    expect(vaultPutBody).toBeNull();

    // Valid 6-digit OTP -> verifies 2FA, attaches x-internal-secret for trusted internal step-up, strips otpCode
    otpValid = true;
    const saved = await svc.updateAgencySettingsGroup(
      'payment_banking',
      {
        otpCode: '482910',
        otpMethod: 'EMAIL_OTP',
        payload: { bankCode: 'VCB', bankAccountNo: '1029384756' },
      },
      { headers: { authorization: 'Bearer oauth-owner-jwt' } } as unknown as Request,
      oauthOwner,
      'corr-oauth-otp-ok',
    );
    expect(saved.group).toBe('payment_banking');
    expect(vaultPutHeaders?.['x-internal-secret']).toBe(config.internalServiceSecret);
    expect((vaultPutBody as Record<string, unknown>)?.otpCode).toBeUndefined();
    expect((vaultPutBody as Record<string, unknown>)?.errorCode).toBeUndefined();
    expect(ErrorCode.MFA_REQUIRED).toBe('MFA_REQUIRED');
  });
});
