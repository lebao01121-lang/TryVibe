import 'reflect-metadata';
import { createHmac } from 'node:crypto';
import type { Request, Response } from 'express';
import type { Socket } from 'socket.io';
import { describe, expect, it, vi } from 'vitest';
import {
  AdminAiProposalStatus,
  AdminAiProposalType,
  ChatChannel,
  ChatCompensationActionType,
  ChatSessionStatus,
  GenderAffinity,
  OutfitSlot,
  Role,
  ROLE_PERMISSIONS,
  type JwtAccessPayload,
} from '@atelier/contracts';
import { AdminAiProposalsController } from '../admin/admin-ai-proposals.controller';
import { AdminBffController } from '../admin/admin-bff.controller';
import { executeAdminChatbotCompensation } from '../admin/admin-chatbot-compensation.helper';
import { AdminModelStylingController } from '../admin/admin-model-styling.controller';
import { AdminPhase5Controller } from '../admin/admin-phase5.controller';
import { AdminStage7TaxController } from '../admin/admin-stage7-tax.controller';
import { AdminStage8MarketingController } from '../admin/admin-stage8-marketing.controller';
import { AgencyConfigSyncService } from '../admin/agency-config-sync.service';
import type { CacheInvalidationService } from '../common/cache-invalidation.service';
import type {
  HttpProxyService,
  ProxyRequestOptions,
  ProxyResponseResult,
} from '../common/http-proxy.service';
import type { BffRedisService } from '../common/redis.service';
import { DEFAULT_CSRF_ORIGINS, type BffConfig } from '../config/env';
import { resolveLiveCustomerLoyaltyTier } from '../realtime/order-realtime-broadcaster.helper';
import { RealtimeGateway, type RootRealtimeGateway } from '../realtime/realtime.gateway';
import { O2OShowroomBffController } from '../storefront/o2o-showroom-bff.controller';
import { StorefrontCheckoutController } from '../storefront/storefront-checkout.controller';
import type { AuthenticatedRequest } from './auth-types';
import type { AuditLoggerService } from './audit-logger.service';
import type { JwtVerifierService } from './jwt-verifier.service';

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
    revalidateSecret: 'reval-secret-phase-d',
    internalServiceSecret: 'internal-secret-phase-d-2026',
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
    mfaVerified: role === Role.SUPER_ADMIN || role === Role.WAREHOUSE_MANAGER,
    permissionVersion: 1,
    jti: `jti-${role.toLowerCase()}`,
    iat: now - 30,
    exp: now + 900,
    ...overrides,
  };
}

function createCaptureRes() {
  let statusCode = 200;
  let jsonBody: unknown = null;
  const res = {
    setHeader: vi.fn(),
    status: vi.fn((code: number) => {
      statusCode = code;
      return res;
    }),
    json: vi.fn((body: unknown) => {
      jsonBody = body;
      return res;
    }),
  } as unknown as Response;
  return {
    res,
    getStatus: () => statusCode,
    getBody: () => jsonBody,
  };
}

function createMockProxy(
  handler: (opts: ProxyRequestOptions) => Promise<Partial<ProxyResponseResult>> | Partial<ProxyResponseResult>,
) {
  const calls: ProxyRequestOptions[] = [];
  const proxy = {
    extractClientIp: () => '127.0.0.1',
    request: vi.fn(async (opts: ProxyRequestOptions): Promise<ProxyResponseResult> => {
      calls.push(opts);
      const partial = await handler(opts);
      const status = partial.status ?? 200;
      const body = partial.body ?? { success: true, data: {} };
      return {
        status,
        ok: partial.ok ?? (status >= 200 && status < 300),
        contentType: partial.contentType ?? 'application/json',
        setCookies: partial.setCookies ?? [],
        body,
        rawText: JSON.stringify(body),
      };
    }),
    sendProxyResponse: vi.fn(
      (
        res: Response,
        upstream: ProxyResponseResult,
        transform?: (payload: unknown) => unknown,
      ) => {
        const out = transform ? transform(upstream.body) : upstream.body;
        res.status(upstream.status).json(out);
      },
    ),
  } as unknown as HttpProxyService;
  return { proxy, calls };
}

describe('Phase D — < 1s Admin <-> BFF <-> Storefront Realtime & Cache Synchronization (GAP-01..18)', () => {
  it('1. GAP-09: Guest handleOrderSubscribe authorizes matching guestSessionId (>= 8 chars, !order.userId) and blocks short/mismatched/registered-user IDOR attempts', async () => {
    const config = createMockConfig();
    let upstreamOrder: Record<string, unknown> = {
      id: 'ord-guest-01',
      orderCode: 'TV-20261226-GUEST1',
      userId: null,
      guestSessionId: 'guest-sess-valid-1234',
      status: 'PENDING_PAYMENT',
    };

    const { proxy } = createMockProxy(() => ({
      status: 200,
      body: { success: true, data: upstreamOrder },
    }));
    const redis = {
      getReplayEventsSafe: vi.fn().mockResolvedValue([]),
      pushReplayEventSafe: vi.fn().mockResolvedValue(false),
    } as unknown as BffRedisService;
    const verifier = {
      verifyAccessToken: vi.fn().mockRejectedValue(new Error('guest-no-jwt')),
    } as unknown as JwtVerifierService;

    const gateway = new RealtimeGateway(config, verifier, proxy, redis);

    const signGuestCookie = (guestId: string) => {
      const secret = config.guestOrderTokenSecret?.trim() || config.internalServiceSecret;
      const sig = createHmac('sha256', secret)
        .update(`atelier:guest_session:v1:${guestId}`, 'utf8')
        .digest('base64url');
      return `${guestId}.${sig}`;
    };

    const makeGuestSocket = (guestSessionId?: string | null, sign = true) => {
      const authVal =
        guestSessionId && sign ? signGuestCookie(guestSessionId) : guestSessionId;
      return {
        id: `sock-${guestSessionId ?? 'empty'}`,
        data: {},
        handshake: {
          auth: authVal !== undefined ? { guestSessionId: authVal } : {},
          headers: {},
          address: '127.0.0.1',
        },
        join: vi.fn(),
        emit: vi.fn(),
      } as unknown as Socket;
    };

    // (a0) Raw unsigned guestSessionId -> DENIED (V-27a / R2-M03)
    const unsignedGuest = makeGuestSocket('guest-sess-valid-1234', false);
    const unsignedSub = await gateway.handleOrderSubscribe(unsignedGuest, {
      orderCode: 'TV-20261226-GUEST1',
    });
    expect(unsignedSub.ok).toBe(false);
    expect(unsignedGuest.join).not.toHaveBeenCalled();

    // (a) Valid HMAC-signed guest owning the guest order -> authorized & joins order room
    const validGuest = makeGuestSocket('guest-sess-valid-1234');
    const okSub = await gateway.handleOrderSubscribe(validGuest, {
      orderCode: 'TV-20261226-GUEST1',
    });
    expect(okSub).toMatchObject({ ok: true, room: 'order:TV-20261226-GUEST1' });
    expect(validGuest.join).toHaveBeenCalledWith('order:TV-20261226-GUEST1');

    // (b) Cross-guest IDOR attempt with different guestSessionId -> DENIED
    const attackerGuest = makeGuestSocket('guest-sess-attacker-9999');
    const mismatchSub = await gateway.handleOrderSubscribe(attackerGuest, {
      orderCode: 'TV-20261226-GUEST1',
    });
    expect(mismatchSub.ok).toBe(false);
    expect(attackerGuest.join).not.toHaveBeenCalled();

    // (c) Short / empty guestSessionId (< 8 chars) -> DENIED even if order had short guestSessionId
    upstreamOrder = {
      id: 'ord-short',
      orderCode: 'TV-20261226-SHORT',
      userId: null,
      guestSessionId: 'g-12345',
    };
    const shortGuest = makeGuestSocket('g-12345');
    const shortSub = await gateway.handleOrderSubscribe(shortGuest, {
      orderCode: 'TV-20261226-SHORT',
    });
    expect(shortSub.ok).toBe(false);
    expect(shortGuest.join).not.toHaveBeenCalled();

    // (d) Registered customer order (order.userId present) -> unauthenticated guest socket DENIED even if guestSessionId matches
    upstreamOrder = {
      id: 'ord-reg-01',
      orderCode: 'TV-20261226-REG01',
      userId: 'cust-owner-01',
      guestSessionId: 'guest-sess-valid-1234',
    };
    const spoofedGuest = makeGuestSocket('guest-sess-valid-1234');
    const regOrderSub = await gateway.handleOrderSubscribe(spoofedGuest, {
      orderCode: 'TV-20261226-REG01',
    });
    expect(regOrderSub.ok).toBe(false);
    expect(spoofedGuest.join).not.toHaveBeenCalled();
  });

  it('2. GAP-01, GAP-02 & GAP-03: SKU #125 (page 2) PATCH, spatial-metadata, SKU_QC_VISIBILITY, and styling-meta always revalidate product:<slug> & /san-pham/<slug>', async () => {
    const config = createMockConfig();
    const superAdmin = makeUser(Role.SUPER_ADMIN);
    const catalogOp = makeUser(Role.CATALOG_AI_OPERATOR);
    const invalidateAndRevalidate = vi.fn().mockResolvedValue({
      tags: [],
      paths: [],
      deletedKeys: 1,
      revalidated: true,
    });
    const auditRecord = vi.fn().mockResolvedValue('audit-phase-d-01');

    const { proxy } = createMockProxy((opts) => {
      // Paginated admin catalog products: page 1 has 100 other items, page 2 has SKU #125 & asset #125
      if (opts.method === 'GET' && opts.url.includes('/v1/catalog/admin/products?')) {
        if (opts.url.includes('page=1&')) {
          return {
            status: 200,
            body: {
              success: true,
              data: {
                page: 1,
                pageSize: 100,
                totalPages: 2,
                items: [
                  {
                    id: 'prod-page-1',
                    slug: 'san-pham-trang-1',
                    variants: [{ id: 'var-1', rackAssetId: 'asset-001', skus: [{ id: 'sku-001' }] }],
                  },
                ],
              },
            },
          };
        }
        return {
          status: 200,
          body: {
            success: true,
            data: {
              page: 2,
              pageSize: 100,
              totalPages: 2,
              items: [
                {
                  id: 'prod-page-2',
                  slug: 'dam-lua-trang-2',
                  variants: [
                    {
                      id: 'var-125',
                      rackAssetId: 'asset-125',
                      skus: [{ id: 'sku-125', skuCode: 'TV-DL2-M', salePriceVnd: 1_590_000 }],
                    },
                  ],
                },
              ],
            },
          },
        };
      }
      if (opts.method === 'PATCH' && opts.url.includes('/v1/catalog/admin/skus/sku-125')) {
        return {
          status: 200,
          body: {
            success: true,
            data: { id: 'sku-125', salePriceVnd: 1_390_000, productSlug: 'dam-lua-trang-2' },
          },
        };
      }
      if (opts.method === 'GET' && opts.url.includes('/internal/admin/ai-proposals/prop-qc-01')) {
        return {
          status: 200,
          body: {
            success: true,
            data: {
              proposalId: 'prop-qc-01',
              proposalCode: 'PROP-QC-01',
              proposalType: AdminAiProposalType.CATALOG_OR_RAG_GOVERNANCE,
              status: AdminAiProposalStatus.PENDING_ADMIN_APPROVAL,
              requires2fa: false,
              title: 'Ẩn SKU lỗi QC',
              summary: 'Ẩn SKU lỗi đường may',
              editableParams: [],
              executionPayload: {
                governanceTarget: 'SKU_QC_VISIBILITY',
                skuId: 'sku-125',
                targetVisibilityStatus: 'HIDDEN_QC_HOLD',
                rationale: 'Lỗi chỉ viền cổ áo cần kiểm tra lại',
              },
              impactSimulation: {},
            },
          },
        };
      }
      if (opts.method === 'PATCH' && opts.url.includes('/qc-visibility')) {
        return {
          status: 200,
          body: {
            success: true,
            data: { skuId: 'sku-125', productSlug: 'dam-lua-trang-2', status: 'HIDDEN' },
          },
        };
      }
      if (opts.method === 'PATCH' && opts.url.includes('/styling-meta')) {
        return {
          status: 200,
          body: {
            success: true,
            data: { productId: 'prod-page-2', slug: 'dam-lua-trang-2' },
          },
        };
      }
      return { status: 200, body: { success: true, data: {} } };
    });

    const cacheSvc = { invalidateAndRevalidate } as unknown as CacheInvalidationService;
    const auditSvc = { record: auditRecord } as unknown as AuditLoggerService;

    // GAP-02: SKU #125 on page 2 -> beforeJsonb captured + /san-pham/dam-lua-trang-2 revalidated
    const mockRedis = {
      delByPatternSafe: vi.fn().mockResolvedValue(1),
    } as unknown as BffRedisService;
    const adminBff = new AdminBffController(
      config,
      proxy,
      cacheSvc,
      mockRedis,
      auditSvc,
    );
    await adminBff.updateSku(
      'sku-125',
      { salePriceVnd: 1_390_000 },
      { headers: {} } as unknown as Request,
      createCaptureRes().res,
      superAdmin,
    );
    expect(invalidateAndRevalidate).toHaveBeenCalledWith(
      expect.arrayContaining(['products', 'product:dam-lua-trang-2']),
      expect.arrayContaining(['/san-pham/dam-lua-trang-2']),
      expect.any(String),
    );
    expect(auditRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'ADMIN_SKU_UPDATED',
        beforeJsonb: expect.objectContaining({ id: 'sku-125', salePriceVnd: 1_590_000 }),
      }),
    );

    // GAP-02b: Spatial metadata on asset #125 (page 2) -> /san-pham/dam-lua-trang-2 revalidated
    invalidateAndRevalidate.mockClear();
    await adminBff.updateSpatialMetadata(
      'asset-125',
      { rackPosition: 4 },
      { headers: {} } as unknown as Request,
      createCaptureRes().res,
      catalogOp,
    );
    expect(invalidateAndRevalidate).toHaveBeenCalledWith(
      expect.arrayContaining(['products', 'rack', 'product:dam-lua-trang-2']),
      expect.arrayContaining(['/bo-suu-tap', '/san-pham/dam-lua-trang-2']),
      expect.any(String),
    );

    // GAP-01: SKU_QC_VISIBILITY proposal approval -> revalidates product:dam-lua-trang-2 & /san-pham/dam-lua-trang-2
    invalidateAndRevalidate.mockClear();
    const proposalsCtrl = new AdminAiProposalsController(
      config,
      proxy,
      auditSvc,
      cacheSvc,
      {} as unknown as BffRedisService,
    );
    const qcCap = createCaptureRes();
    await proposalsCtrl.approveProposal(
      'prop-qc-01',
      {},
      { headers: {} } as unknown as Request,
      qcCap.res,
      catalogOp,
    );
    expect(qcCap.getStatus()).toBe(200);
    expect(invalidateAndRevalidate).toHaveBeenCalledWith(
      expect.arrayContaining(['products', 'product:dam-lua-trang-2']),
      expect.arrayContaining(['/san-pham/dam-lua-trang-2']),
      expect.any(String),
    );

    // GAP-03: Model Styling updateProductStylingMeta -> revalidates 'products', product:dam-lua-trang-2 & /san-pham/dam-lua-trang-2
    invalidateAndRevalidate.mockClear();
    const stylingCtrl = new AdminModelStylingController(config, proxy, cacheSvc, auditSvc);
    const styleCap = createCaptureRes();
    await stylingCtrl.updateProductStylingMeta(
      'prod-page-2',
      { outfitSlot: OutfitSlot.ONE_PIECE, genderAffinity: GenderAffinity.FEMALE },
      { headers: {} } as unknown as Request,
      styleCap.res,
      catalogOp,
    );
    expect(styleCap.getStatus()).toBe(200);
    expect(invalidateAndRevalidate).toHaveBeenCalledWith(
      expect.arrayContaining(['model-styling', 'products', 'product:dam-lua-trang-2']),
      expect.arrayContaining(['/phoi-do', '/bo-suu-tap', '/san-pham/dam-lua-trang-2']),
      expect.any(String),
      expect.any(Array),
    );
  });

  it('3. GAP-13 & GAP-15: Flash Sale unified tag/Redis flush and voucher code batch generation revalidation', async () => {
    const config = createMockConfig();
    const superAdmin = makeUser(Role.SUPER_ADMIN);
    const invalidateAndRevalidate = vi.fn().mockResolvedValue({
      tags: [],
      paths: [],
      deletedKeys: 1,
      revalidated: true,
    });
    const invalidatePromotionsAndRevalidate = vi.fn().mockResolvedValue({
      tags: ['promotions'],
      paths: ['/khuyen-mai'],
      revalidated: true,
    });

    const { proxy } = createMockProxy((opts) => ({
      status: opts.url.includes('/generate-codes') ? 200 : 201,
      body: {
        success: true,
        data: {
          id: 'fs-tet-01',
          items: [{ skuId: 'sku-01', productSlug: 'ao-dai-tet-2027' }],
        },
      },
    }));

    const mktCtrl = new AdminStage8MarketingController(
      config,
      proxy,
      {
        invalidateAndRevalidate,
        invalidatePromotionsAndRevalidate,
      } as unknown as CacheInvalidationService,
      { record: vi.fn() } as unknown as AuditLoggerService,
    );

    await mktCtrl.createFlashSale(
      { name: 'Flash Sale Tết', items: [{ skuId: 'sku-01', productSlug: 'ao-dai-tet-2027' }] },
      { headers: {} } as unknown as Request,
      createCaptureRes().res,
      superAdmin,
    );

    expect(invalidateAndRevalidate).toHaveBeenCalledWith(
      expect.arrayContaining([
        'storefront',
        'promotions',
        'flash-sales',
        'products',
        'bootstrap',
        'home-stage',
        'product:ao-dai-tet-2027',
      ]),
      expect.arrayContaining(['/', '/khuyen-mai', '/bo-suu-tap', '/san-pham/ao-dai-tet-2027']),
      expect.any(String),
      expect.arrayContaining(['promotions:*', 'promo:active*', 'bff:storefront:promotions*']),
    );

    await mktCtrl.generatePromotionVoucherCodes(
      'promo-batch-01',
      { count: 50, prefix: 'VIP' },
      { headers: {} } as unknown as Request,
      createCaptureRes().res,
      superAdmin,
    );
    expect(invalidatePromotionsAndRevalidate).toHaveBeenCalledTimes(1);
  });

  it('4. GAP-04, GAP-07 & GAP-11: Tax E-Invoice, Payment Refund, and O2O Showroom mutations emit order:updated realtime & invalidate showroom caches', async () => {
    const config = createMockConfig();
    const superAdmin = makeUser(Role.SUPER_ADMIN);
    const emitRealtime = vi.fn();
    const emitRootRealtime = vi.fn();
    const invalidateAndRevalidate = vi.fn().mockResolvedValue({
      tags: ['showrooms'],
      paths: ['/cua-hang'],
      revalidated: true,
    });

    const { proxy } = createMockProxy((opts) => ({
      status: 200,
      body: {
        success: true,
        data: {
          id: 'doc-01',
          orderCode: opts.url.includes('O2O') ? 'TV-20261226-O2O01' : 'TV-20261226-TAX01',
          status: 'ISSUED',
          invoiceNumber: '0000128',
        },
      },
    }));

    const realtimeGw = { emitOrderEvent: emitRealtime } as unknown as RealtimeGateway;
    const rootRealtimeGw = { emitOrderEvent: emitRootRealtime } as unknown as RootRealtimeGateway;
    const redis = {
      pushReplayEventSafe: vi.fn().mockResolvedValue(true),
    } as unknown as BffRedisService;
    const auditSvc = { record: vi.fn() } as unknown as AuditLoggerService;
    const cacheSvc = { invalidateAndRevalidate } as unknown as CacheInvalidationService;

    // GAP-11a: E-Invoice issue-for-order emits order:updated
    const taxCtrl = new AdminStage7TaxController(
      config,
      proxy,
      auditSvc,
      redis,
      realtimeGw,
      rootRealtimeGw,
    );
    await taxCtrl.issueEInvoiceForOrder(
      { orderCode: 'TV-20261226-TAX01' },
      { headers: {} } as unknown as Request,
      createCaptureRes().res,
      superAdmin,
    );
    expect(emitRealtime).toHaveBeenCalledWith(
      expect.arrayContaining(['TV-20261226-TAX01']),
      'order:updated',
      expect.objectContaining({ orderCode: 'TV-20261226-TAX01', taxAction: 'EINVOICE_ISSUED' }),
    );
    expect(emitRootRealtime).toHaveBeenCalledTimes(1);

    // GAP-11b: Admin refund emits order:updated
    emitRealtime.mockClear();
    const phase5Ctrl = new AdminPhase5Controller(
      config,
      proxy,
      cacheSvc,
      redis,
      auditSvc,
      realtimeGw,
      rootRealtimeGw,
    );
    await phase5Ctrl.createRefund(
      { orderCode: 'TV-20261226-TAX01', amountVnd: 450_000, reason: 'Hoàn tiền chênh lệch' },
      { headers: {} } as unknown as Request,
      createCaptureRes().res,
      superAdmin,
    );
    expect(emitRealtime).toHaveBeenCalledWith(
      expect.arrayContaining(['TV-20261226-TAX01']),
      'order:updated',
      expect.objectContaining({ source: 'payment-refund', orderCode: 'TV-20261226-TAX01' }),
    );

    // GAP-04 & GAP-07: O2O showroom geo + check-in invalidate showrooms cache & emit order:updated
    emitRealtime.mockClear();
    invalidateAndRevalidate.mockClear();
    const o2oCtrl = new O2OShowroomBffController(
      config,
      proxy,
      {} as unknown as JwtVerifierService,
      auditSvc,
      cacheSvc,
      redis,
      realtimeGw,
      rootRealtimeGw,
    );
    await o2oCtrl.checkInAdminReservation(
      'TV-20261226-O2O01',
      { note: 'Khách đã tới quầy thử mẫu' },
      { headers: {}, user: superAdmin } as unknown as Request & { user: JwtAccessPayload },
      createCaptureRes().res,
      superAdmin,
    );
    expect(invalidateAndRevalidate).toHaveBeenCalledWith(
      expect.arrayContaining(['storefront', 'products', 'rack', 'showrooms']),
      expect.arrayContaining(['/', '/bo-suu-tap', '/cua-hang']),
      expect.any(String),
      expect.arrayContaining(['storefront:showrooms*']),
    );
    expect(emitRealtime).toHaveBeenCalledWith(
      expect.arrayContaining(['TV-20261226-O2O01']),
      'order:updated',
      expect.objectContaining({
        orderCode: 'TV-20261226-O2O01',
        source: 'o2o-check-in',
        reservationStatus: 'CHECKED_IN',
      }),
    );
  });

  it('5. GAP-14, GAP-16 & GAP-18: Live loyaltyTier Redis sync, Agency profile revalidation, and 1-tap CSKH compensation offer-wallet bind', async () => {
    const config = createMockConfig();
    const superAdmin = makeUser(Role.SUPER_ADMIN);
    const kv = new Map<string, string>();
    const deletedPatterns: string[] = [];

    const redis = {
      getSafe: vi.fn(async (k: string) => kv.get(k) ?? null),
      setSafe: vi.fn(async (k: string, v: string) => {
        kv.set(k, v);
        return true;
      }),
      delSafe: vi.fn(async (k: string) => {
        kv.delete(k);
        return 1;
      }),
      delByPatternSafe: vi.fn(async (p: string) => {
        deletedPatterns.push(p);
        return 1;
      }),
      setNxWithTtlSafe: vi.fn().mockResolvedValue(true),
    } as unknown as BffRedisService;

    const invalidateAndRevalidate = vi.fn().mockResolvedValue({
      tags: [],
      paths: [],
      deletedKeys: 1,
      revalidated: true,
    });
    const invalidatePromotionsAndRevalidate = vi.fn().mockResolvedValue({
      tags: ['promotions'],
      paths: ['/khuyen-mai'],
      revalidated: true,
    });

    const { proxy, calls } = createMockProxy((opts) => {
      if (opts.url.includes('/kol-vip-perk')) {
        return {
          status: 200,
          body: { success: true, data: { userId: 'cust-vip-01', loyaltyTier: 'DIAMOND' } },
        };
      }
      if (opts.url.includes('/v1/admin/agency-settings/legal_einvoice')) {
        return {
          status: 200,
          body: {
            success: true,
            data: {
              group: 'legal_einvoice',
              configured: true,
              verified: true,
              updatedAt: new Date().toISOString(),
              display: { hotlinePhone: '1900 6868' },
            },
          },
        };
      }
      if (opts.method === 'GET' && opts.url.includes('/v1/chatbot/sessions/sess-comp-01')) {
        return {
          status: 200,
          body: {
            success: true,
            data: {
              id: 'sess-comp-01',
              channel: ChatChannel.STOREFRONT,
              status: ChatSessionStatus.AGENT_HANDLING,
              userId: 'cust-vip-01',
            },
          },
        };
      }
      if (opts.method === 'POST' && opts.url.includes('/v1/promotions')) {
        return {
          status: 201,
          body: { success: true, data: { id: 'promo-cskh-01', walletEntryId: 'wal-01' } },
        };
      }
      return { status: 200, body: { success: true, data: {} } };
    });

    // GAP-14: Admin upgrades customer to DIAMOND -> stale 'BRONZE' JWT immediately resolves to 'DIAMOND'
    const mktCtrl = new AdminStage8MarketingController(
      config,
      proxy,
      { invalidateAndRevalidate } as unknown as CacheInvalidationService,
      { record: vi.fn() } as unknown as AuditLoggerService,
      undefined,
      redis,
    );
    await mktCtrl.grantCustomerKolDiamondVipPerk(
      'cust-vip-01',
      { reason: 'Nâng hạng VIP KOL chiến dịch Đông Xuân' },
      { headers: {} } as unknown as Request,
      createCaptureRes().res,
      superAdmin,
    );

    const staleCustomerJwt = makeUser(Role.CUSTOMER, {
      sub: 'cust-vip-01',
      loyaltyTier: 'MEMBER',
    });
    const liveTier = await resolveLiveCustomerLoyaltyTier({
      user: staleCustomerJwt,
      redis,
      proxy,
      authCustomerUrl: config.upstreams.authCustomerUrl,
      internalServiceSecret: config.internalServiceSecret,
    });
    expect(liveTier).toBe('DIAMOND');

    // GAP-16: AgencyConfigSyncService revalidates 'agency-profile' + legal/storefront routes
    const agencySvc = new AgencyConfigSyncService(
      config,
      proxy,
      undefined,
      { invalidateAndRevalidate } as unknown as CacheInvalidationService,
    );
    vi.spyOn(agencySvc, 'broadcastRuntimeSnapshot').mockResolvedValue({
      snapshotFetched: true,
      pushedAt: new Date().toISOString(),
      results: [],
    });
    await agencySvc.updateAgencySettingsGroup(
      'legal_einvoice',
      {
        payload: { hotlinePhone: '1900 6868', agencyDisplayName: 'TryVibe Flagship' },
      },
      { headers: {} } as unknown as Request,
      superAdmin,
      'corr-gap-16',
    );
    expect(invalidateAndRevalidate).toHaveBeenCalledWith(
      expect.arrayContaining(['storefront', 'agency-profile', 'bootstrap']),
      expect.arrayContaining(['/', '/cua-hang', '/chinh-sach-bao-hanh', '/chinh-sach-doi-tra']),
      'corr-gap-16',
      expect.arrayContaining(['agency-profile*']),
    );

    // GAP-18: 1-tap CSKH compensation binds voucher to logged-in customer's offer-wallet & flushes promotions cache
    const compCap = createCaptureRes();
    await executeAdminChatbotCompensation(
      {
        config,
        proxy,
        redis,
        audit: { record: vi.fn() } as unknown as AuditLoggerService,
        cacheInvalidation: {
          invalidatePromotionsAndRevalidate,
        } as unknown as CacheInvalidationService,
        inFlightCompensations: new Set<string>(),
        userHasPermission: () => true,
        buildInternalAdminHeaders: () => ({ 'x-internal-secret': config.internalServiceSecret }),
        assertSuperAdminWithMfa: () => undefined,
        emitChatFallbackIfNeeded: async () => undefined,
      },
      {
        id: 'sess-comp-01',
        body: {
          actionType: ChatCompensationActionType.VOUCHER_ONLY,
          voucherAmountVnd: 50_000,
          reason: 'Xin lỗi giao trễ đơn hàng mưa bão',
        },
        req: {
          headers: { 'idempotency-key': 'idem-phase-d-comp-001' },
        } as unknown as Request,
        res: compCap.res,
        user: superAdmin,
      },
    );

    expect(compCap.getStatus()).toBe(200);
    const promoCreateCall = calls.find(
      (c) => c.method === 'POST' && c.url.includes('/v1/promotions'),
    );
    expect(promoCreateCall?.body).toMatchObject({
      userId: 'cust-vip-01',
      assignedUserId: 'cust-vip-01',
      bindToOfferWallet: true,
    });
    expect(invalidatePromotionsAndRevalidate).toHaveBeenCalledTimes(1);
    expect(deletedPatterns).toEqual(
      expect.arrayContaining(['bff:storefront:promotions*', 'promotions:*']),
    );
  });

  it('6. Phase E: SKU_QC_VISIBILITY maps PUBLISHED/INACTIVE, Flash Sale resolves productSlug from productId, affiliate vip-perk flushes loyalty cache, and Guest lookup/rma forwards WARRANTY_REPAIR with STANDARD_QC', async () => {
    const config = createMockConfig();
    const superAdmin = makeUser(Role.SUPER_ADMIN);
    const catalogOp = makeUser(Role.CATALOG_AI_OPERATOR);
    const kv = new Map<string, string>();

    const redis = {
      getSafe: vi.fn(async (k: string) => kv.get(k) ?? null),
      setSafe: vi.fn(async (k: string, v: string) => {
        kv.set(k, v);
        return true;
      }),
      delSafe: vi.fn(async (k: string) => {
        kv.delete(k);
        return 1;
      }),
      delByPatternSafe: vi.fn(async () => 1),
      setNxWithTtlSafe: vi.fn().mockResolvedValue(true),
    } as unknown as BffRedisService;

    const invalidateAndRevalidate = vi.fn().mockResolvedValue({
      tags: [],
      paths: [],
      deletedKeys: 1,
      revalidated: true,
    });

    const { proxy, calls } = createMockProxy((opts) => {
      if (opts.method === 'GET' && opts.url.includes('/internal/admin/ai-proposals/prop-restore-prod')) {
        return {
          status: 200,
          body: {
            success: true,
            data: {
              proposalId: 'prop-restore-prod',
              proposalCode: 'PROP-QC-RESTORE',
              proposalType: AdminAiProposalType.CATALOG_OR_RAG_GOVERNANCE,
              status: AdminAiProposalStatus.PENDING_ADMIN_APPROVAL,
              requires2fa: false,
              title: 'Mở lại hiển thị sản phẩm sau QC',
              summary: 'Khôi phục hiển thị sản phẩm',
              editableParams: [],
              executionPayload: {
                governanceTarget: 'SKU_QC_VISIBILITY',
                productId: 'prod-restore-01',
                targetVisibilityStatus: 'ACTIVE',
                rationale: 'Đạt QC hoàn tất',
              },
              impactSimulation: {},
            },
          },
        };
      }
      if (opts.method === 'PATCH' && opts.url.includes('/v1/catalog/admin/products/prod-restore-01')) {
        return {
          status: 200,
          body: { success: true, data: { id: 'prod-restore-01', slug: 'ao-blazer-qc-ok', status: 'PUBLISHED' } },
        };
      }
      if (opts.method === 'GET' && opts.url.includes('/v1/catalog/admin/products/prod-fs-only-id')) {
        return {
          status: 200,
          body: { success: true, data: { id: 'prod-fs-only-id', slug: 'chan-vay-xep-ly-fs' } },
        };
      }
      if (opts.method === 'POST' && opts.url.includes('/internal/marketing/kols/kol-01/vip-perk')) {
        return {
          status: 200,
          body: { success: true, data: { affiliateId: 'kol-01', userId: 'cust-kol-99', loyaltyTier: 'DIAMOND' } },
        };
      }
      if (opts.method === 'POST' && opts.url.includes('/v1/orders/public-lookup/rma')) {
        return {
          status: 201,
          body: { success: true, data: { id: 'rma-guest-365', rmaCode: 'RMA-20261226-365', status: 'RMA_REQUESTED' } },
        };
      }
      return { status: 200, body: { success: true, data: {} } };
    });

    const cacheSvc = { invalidateAndRevalidate } as unknown as CacheInvalidationService;
    const auditSvc = { record: vi.fn() } as unknown as AuditLoggerService;

    // (a) SKU_QC_VISIBILITY product restore maps 'ACTIVE' -> ProductStatus 'PUBLISHED' (not invalid 'ACTIVE')
    const proposalsCtrl = new AdminAiProposalsController(config, proxy, auditSvc, cacheSvc, redis);
    const propRes = createCaptureRes();
    await proposalsCtrl.approveProposal(
      'prop-restore-prod',
      {},
      { headers: {} } as unknown as Request,
      propRes.res,
      catalogOp,
    );
    expect(propRes.getStatus()).toBe(200);
    const prodPatchCall = calls.find(
      (c) => c.method === 'PATCH' && c.url.includes('/v1/catalog/admin/products/prod-restore-01'),
    );
    expect(prodPatchCall?.body).toEqual({ status: 'PUBLISHED' });

    // (b) GAP-13: Flash Sale with only productId (no productSlug) resolves slug & revalidates /san-pham/<slug>
    invalidateAndRevalidate.mockClear();
    const mktCtrl = new AdminStage8MarketingController(config, proxy, cacheSvc, auditSvc, undefined, redis);
    await mktCtrl.createFlashSale(
      { name: 'Flash Sale Cuối Tuần', items: [{ productId: 'prod-fs-only-id', skuId: 'sku-fs-01' }] },
      { headers: {} } as unknown as Request,
      createCaptureRes().res,
      superAdmin,
    );
    expect(invalidateAndRevalidate).toHaveBeenCalledWith(
      expect.arrayContaining(['product:chan-vay-xep-ly-fs']),
      expect.arrayContaining(['/san-pham/chan-vay-xep-ly-fs']),
      expect.any(String),
      expect.any(Array),
    );

    // (c) GAP-14: POST affiliates/:id/vip-perk caches DIAMOND in Redis immediately
    await mktCtrl.grantAffiliateDiamondVipPerk(
      'kol-01',
      { userId: 'cust-kol-99' },
      { headers: {} } as unknown as Request,
      createCaptureRes().res,
      superAdmin,
    );
    const kolLiveTier = await resolveLiveCustomerLoyaltyTier({
      user: makeUser(Role.CUSTOMER, { sub: 'cust-kol-99', loyaltyTier: 'MEMBER' }),
      redis,
      proxy,
    });
    expect(kolLiveTier).toBe('DIAMOND');

    // (d) Contact-verified Guest WARRANTY_REPAIR lookup RMA proxy enforces contact & forces STANDARD_QC
    const checkoutCtrl = new StorefrontCheckoutController(
      config,
      proxy,
      {} as unknown as JwtVerifierService,
    );
    const badGuestCap = createCaptureRes();
    await checkoutCtrl.createPublicLookupOrderRma(
      { orderCode: 'ORD-GUEST-365', type: 'WARRANTY_REPAIR' },
      {},
      { headers: {} } as unknown as AuthenticatedRequest,
      badGuestCap.res,
    );
    expect(badGuestCap.getStatus()).toBe(400);

    const okGuestCap = createCaptureRes();
    await checkoutCtrl.createPublicLookupOrderRma(
      {
        orderCode: 'ORD-GUEST-365',
        contact: '0901234567',
        type: 'WARRANTY_REPAIR',
        exchangeMode: 'INSTANT_2WAY',
        items: [{ orderItemId: 'item-01', skuId: 'sku-01', qty: 1, reasonCode: 'LOI_SAN_XUAT' }],
      },
      {},
      { headers: {} } as unknown as AuthenticatedRequest,
      okGuestCap.res,
    );
    expect(okGuestCap.getStatus()).toBe(201);
    const guestRmaCall = calls.find(
      (c) => c.method === 'POST' && c.url.includes('/v1/orders/public-lookup/rma'),
    );
    expect(guestRmaCall?.body).toMatchObject({
      orderCode: 'ORD-GUEST-365',
      contact: '0901234567',
      phone: '0901234567',
      type: 'WARRANTY_REPAIR',
      rmaType: 'WARRANTY_REPAIR',
      exchangeMode: 'STANDARD_QC',
    });
  });
});
