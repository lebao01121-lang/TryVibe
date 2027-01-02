import 'reflect-metadata';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket as NetSocket } from 'node:net';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { HttpException, HttpStatus, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BuyerVatType,
  ChatChannel,
  ChatCompensationActionType,
  ChatSessionStatus,
  EInvoiceKind,
  EInvoiceStatus,
  ErrorCode,
  PromoStatus,
  PromoType,
  ReceiptType,
  Role,
  ROLE_PERMISSIONS,
  type JwtAccessPayload,
} from '@atelier/contracts';
import type { Request, Response } from 'express';
import { AdminAiProposalsController } from '../admin/admin-ai-proposals.controller';
import { AdminBffController } from '../admin/admin-bff.controller';
import { AdminOpsController } from '../admin/admin-ops.controller';
import { AdminP2Controller } from '../admin/admin-p2.controller';
import { AdminPhase5Controller } from '../admin/admin-phase5.controller';
import { AdminStage6Controller } from '../admin/admin-stage6.controller';
import { AdminStage7TaxController } from '../admin/admin-stage7-tax.controller';
import { AdminStage8MarketingController } from '../admin/admin-stage8-marketing.controller';
import { AdminStage9aChatbotController } from '../admin/admin-stage9a-chatbot.controller';
import { AdminStage9bBiController } from '../admin/admin-stage9b-bi.controller';
import { escapeCsvCell, escapeXmlText } from '../admin/bi-export.util';
import { StorefrontCheckoutController } from '../storefront/storefront-checkout.controller';
import { escapeCsvField } from '../storefront/storefront-stage8-growth.controller';
import type { CacheInvalidationService } from '../common/cache-invalidation.service';
import {
  HttpProxyService,
  type ProxyRequestOptions,
  type ProxyResponseResult,
} from '../common/http-proxy.service';
import type { BffRedisService } from '../common/redis.service';
import { DEFAULT_CSRF_ORIGINS, type BffConfig } from '../config/env';
import { RealtimeGateway, RootRealtimeGateway } from '../realtime/realtime.gateway';
import type { AuditLoggerService } from './audit-logger.service';
import type { AuthenticatedRequest } from './auth-types';
import { AdminPortalGuard } from './guards';
import type { JwtVerifierService } from './jwt-verifier.service';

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
    internalServiceSecret: 'internal-secret-sec-remediation',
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

function makeUser(role: Role, overrides: Partial<JwtAccessPayload> = {}): JwtAccessPayload {
  const now = Math.floor(Date.now() / 1000);
  return {
    sub: `user-${role.toLowerCase()}`,
    email: `${role.toLowerCase()}@atelier.local`,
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
  const headers: Record<string, string> = {};

  const res = {
    setHeader: vi.fn((key: string, val: unknown) => {
      headers[key.toLowerCase()] = String(val);
    }),
    status: vi.fn((code: number) => {
      statusCode = code;
      return res;
    }),
    type: vi.fn((ct: string) => {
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
  };
}

function createMockReq(headers: Record<string, string> = {}): AuthenticatedRequest & Request {
  return {
    headers: { ...headers },
    ip: '127.0.0.1',
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as AuthenticatedRequest & Request;
}

function createGuardContext(
  user: JwtAccessPayload,
  handler: (...args: never[]) => unknown,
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

function createMockCacheInvalidation(): CacheInvalidationService {
  return {
    invalidateAndRevalidate: vi.fn(async () => ({
      invalidatedKeys: 1,
      revalidatedPaths: [],
      ok: true,
    })),
    invalidatePromotionsAndRevalidate: vi.fn(async () => ({
      invalidatedKeys: 1,
      revalidatedPaths: [],
      ok: true,
    })),
    invalidateHomeStageAndRevalidate: vi.fn(async () => ({
      invalidatedKeys: 1,
      revalidatedPaths: [],
      ok: true,
    })),
  } as unknown as CacheInvalidationService;
}

function createMockRedis(): BffRedisService {
  return {
    getSafe: vi.fn(async () => null),
    setSafe: vi.fn(async () => true),
    delSafe: vi.fn(async () => 0),
    delByPatternSafe: vi.fn(async () => 0),
    incrWithTtlSafe: vi.fn(async () => null),
    pushReplayEventSafe: vi.fn(async () => true),
    getReplayEventsSafe: vi.fn(async () => []),
    ping: vi.fn(async () => true),
    isConnected: vi.fn(() => true),
  } as unknown as BffRedisService;
}

function createStubProxy(
  handler: (opts: ProxyRequestOptions) => Promise<ProxyResponseResult> | ProxyResponseResult,
): { proxy: HttpProxyService; calls: ProxyRequestOptions[] } {
  const calls: ProxyRequestOptions[] = [];
  const proxy = new HttpProxyService(createMockBffConfig());
  vi.spyOn(proxy, 'request').mockImplementation(async (opts) => {
    calls.push(opts);
    return (await handler(opts)) as ProxyResponseResult<never>;
  });
  return { proxy, calls };
}

describe('Wave 1 Security Remediation — SEC-09, SEC-07 & SEC-05', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ==========================================================================
  // SEC-09: Parallel Promotion Approval Route `approve-draft` -> SUPER_ADMIN + 2FA
  // ==========================================================================

  it('SEC-09: locks POST /api/v1/admin/promotions/:id/approve-draft and PromotionsService.approveDraftPromotion to SUPER_ADMIN + 2FA (MARKETING_HITL_APPROVE)', async () => {
    const config = createMockBffConfig();
    const guard = new AdminPortalGuard(new Reflector(), config);
    const audit = { record: vi.fn(async () => 'aud-promo-1') } as unknown as AuditLoggerService;
    const { proxy, calls } = createStubProxy(async (opts) => {
      if (opts.method === 'GET' && opts.url.includes('/v1/promotions/admin/promo-ai-01')) {
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: { id: 'promo-ai-01', code: 'AI25', status: PromoStatus.NHAP_AI },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      return {
        status: 200,
        ok: true,
        body: {
          success: true,
          data: {
            id: 'promo-ai-01',
            code: 'AI25',
            status: PromoStatus.ACTIVE,
            activated: true,
          },
        },
        rawText: '{}',
        contentType: 'application/json',
        setCookies: [],
      };
    });

    const p2Ctrl = new AdminP2Controller(
      config,
      proxy,
      createMockCacheInvalidation(),
      createMockRedis(),
      audit,
    );

    const catalogOp = makeUser(Role.CATALOG_AI_OPERATOR, { mfaVerified: true });
    const orderStaff = makeUser(Role.ORDER_STAFF, { mfaVerified: true });
    const warehouseMgr = makeUser(Role.WAREHOUSE_MANAGER, { mfaVerified: true });
    const superAdminNoMfa = makeUser(Role.SUPER_ADMIN, {
      sub: 'user-super_admin_unverified',
      mfaVerified: false,
    });
    const superAdminMfa = makeUser(Role.SUPER_ADMIN, {
      sub: 'user-super_admin_auditor',
      mfaVerified: true,
    });

    const handler = AdminP2Controller.prototype
      .approvePromotionDraft as unknown as (...args: never[]) => unknown;

    // 1. AdminPortalGuard & direct controller calls reject non-SUPER_ADMIN roles -> 403 FORBIDDEN
    for (const nonSuper of [catalogOp, orderStaff, warehouseMgr]) {
      expect(() =>
        guard.canActivate(
          createGuardContext(
            nonSuper,
            handler,
            AdminP2Controller as unknown as new (...args: never[]) => unknown,
          ),
        ),
      ).toThrow(HttpException);

      await expect(
        p2Ctrl.approvePromotionDraft(
          'promo-ai-01',
          { note: 'Attempt bypass' },
          createMockReq(),
          createCaptureRes().res,
          nonSuper,
        ),
      ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });
    }

    // 2. SUPER_ADMIN without 2FA -> 403 MFA_REQUIRED
    let mfaErr: HttpException | null = null;
    try {
      await p2Ctrl.approvePromotionDraft(
        'promo-ai-01',
        { note: 'No 2FA' },
        createMockReq(),
        createCaptureRes().res,
        superAdminNoMfa,
      );
    } catch (err) {
      mfaErr = err as HttpException;
    }
    expect(mfaErr).toBeInstanceOf(HttpException);
    expect(mfaErr?.getStatus()).toBe(HttpStatus.FORBIDDEN);
    expect(
      (mfaErr?.getResponse() as { error?: { code?: string } })?.error?.code,
    ).toBe(ErrorCode.MFA_REQUIRED);
    expect(calls).toHaveLength(0);

    // 3. SUPER_ADMIN with 2FA -> 200 OK
    expect(
      guard.canActivate(
        createGuardContext(
          superAdminMfa,
          handler,
          AdminP2Controller as unknown as new (...args: never[]) => unknown,
        ),
      ),
    ).toBe(true);
    const okCap = createCaptureRes();
    await p2Ctrl.approvePromotionDraft(
      'promo-ai-01',
      { note: 'Approved with 2FA' },
      createMockReq(),
      okCap.res,
      superAdminMfa,
    );
    expect(okCap.getStatus()).toBe(200);
    const postCall = calls.find((c) => c.method === 'POST');
    expect(postCall?.body).toMatchObject({
      approvedBy: superAdminMfa.sub,
      actorRole: Role.SUPER_ADMIN,
    });

    // 4. Downstream PromotionsService.approveDraftPromotion enforces SUPER_ADMIN when explicit actor roles are provided
    const promoModUrl = pathToFileURL(
      path.resolve(
        __dirname,
        '../../../../services/payment-promo/src/promotions/promotions.service.ts',
      ),
    ).href;
    const { PromotionsService } = (await import(promoModUrl)) as {
      PromotionsService: new (db: unknown, redis: unknown) => {
        approveDraftPromotion: (
          id: string,
          body: unknown,
          actor?: unknown,
          role?: unknown,
        ) => Promise<{ after: { status: string } }>;
      };
    };

    const sampleDraftRow = {
      id: '11111111-1111-4111-8111-111111111111',
      code: 'NHAP25',
      name: 'Khuyến mãi nháp AI',
      description: null,
      promo_type: PromoType.PERCENT,
      discount_value: 25,
      max_discount_vnd: 0,
      min_order_vnd: 0,
      target_sizes_jsonb: [],
      target_product_ids_jsonb: [],
      target_sku_codes_jsonb: [],
      bonus_tryon_credits: 0,
      usage_limit: 50,
      used_count: 0,
      per_user_limit: 1,
      status: PromoStatus.NHAP_AI,
      created_by_actor_type: 'AI_COPILOT',
      start_at: new Date().toISOString(),
      end_at: new Date(Date.now() + 86_400_000).toISOString(),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    const fakeDb = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('UPDATE promotions')) {
          return { rows: [{ ...sampleDraftRow, status: PromoStatus.ACTIVE }] };
        }
        return { rows: [sampleDraftRow] };
      }),
    };
    const fakePromoRedis = { clearPromotionCaches: vi.fn(async () => undefined) };
    const promoSvc = new PromotionsService(fakeDb, fakePromoRedis);

    for (const forbiddenActor of [
      { role: Role.CATALOG_AI_OPERATOR },
      { roles: [Role.ORDER_STAFF] },
      { roles: [Role.WAREHOUSE_MANAGER] },
    ]) {
      await expect(
        promoSvc.approveDraftPromotion(sampleDraftRow.id, {}, forbiddenActor),
      ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });
    }

    const approvedBySuperObj = await promoSvc.approveDraftPromotion(
      sampleDraftRow.id,
      {},
      { roles: [Role.SUPER_ADMIN], email: 'boss@atelier.local' },
    );
    expect(approvedBySuperObj.after.status).toBe(PromoStatus.ACTIVE);
  });

  // ==========================================================================
  // SEC-07: Isolate `ADMIN_MCP` Copilot Sessions & Fail-Closed Proposal Redaction
  // ==========================================================================

  it('SEC-07: blocks non-owner non-SUPER_ADMIN roles from listing or reading another user ADMIN_MCP Copilot session on BFF and mcp-copilot, and fails closed on /internal/admin/ai-proposals', async () => {
    const config = createMockBffConfig();
    const redis = createMockRedis();
    const audit = { record: vi.fn(async () => 'aud-chat-1') } as unknown as AuditLoggerService;

    const { proxy, calls } = createStubProxy(async (opts) => {
      if (opts.url.includes('/internal/chatbot/admin/sessions/sess-boss-mcp')) {
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: {
              session: {
                id: 'sess-boss-mcp',
                channel: ChatChannel.ADMIN_MCP,
                userId: 'user-super_admin',
                status: ChatSessionStatus.ACTIVE,
              },
              messages: [
                {
                  id: 'm1',
                  senderType: 'AI_ASSISTANT',
                  contentRedacted: 'Báo cáo WAC 890.000₫, COGS 38.765.432₫',
                  weightedAvgCostVnd: 890_000,
                  realizedCogsVnd: 38_765_432,
                },
              ],
            },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      if (opts.url.includes('/internal/chatbot/admin/sessions/sess-cat-own-mcp')) {
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: {
              session: {
                id: 'sess-cat-own-mcp',
                channel: ChatChannel.ADMIN_MCP,
                userId: 'user-catalog_ai_operator',
                status: ChatSessionStatus.ACTIVE,
              },
              messages: [
                {
                  id: 'm2',
                  senderType: 'AI_ASSISTANT',
                  contentRedacted: 'Phiên cá nhân của Catalog AI Operator',
                  weightedAvgCostVnd: 890_000,
                },
              ],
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
        body: {
          success: true,
          data: {
            sessions: [
              { id: 'sess-sf-1', channel: ChatChannel.STOREFRONT, status: 'ACTIVE' },
              { id: 'sess-leak-mcp', channel: ChatChannel.ADMIN_MCP, userId: 'user-super_admin', status: 'ACTIVE' },
            ],
            total: 2,
          },
        },
        rawText: '{}',
        contentType: 'application/json',
        setCookies: [],
      };
    });

    const jwtVerifier = { verifyAccessToken: vi.fn() } as unknown as JwtVerifierService;
    const gw = new RealtimeGateway(config, jwtVerifier, proxy, redis);
    const rootGw = new RootRealtimeGateway(config, jwtVerifier, proxy, redis);
    const chatCtrl = new AdminStage9aChatbotController(config, proxy, redis, audit, gw, rootGw);

    const catalogOp = makeUser(Role.CATALOG_AI_OPERATOR);
    const warehouseMgr = makeUser(Role.WAREHOUSE_MANAGER);
    const orderStaff = makeUser(Role.ORDER_STAFF);
    const superAdminNoMfa = makeUser(Role.SUPER_ADMIN, {
      sub: 'user-super_admin_unverified',
      mfaVerified: false,
    });
    const superAdminMfa = makeUser(Role.SUPER_ADMIN, {
      sub: 'user-super_admin_auditor',
      mfaVerified: true,
    });

    // 1. BFF listChatbotSessions rejects channel=ADMIN_MCP and allowedChannels=ADMIN_MCP for non-SUPER_ADMIN(+2FA)
    for (const user of [catalogOp, warehouseMgr, orderStaff, superAdminNoMfa]) {
      await expect(
        chatCtrl.listChatbotSessions(
          { channel: ChatChannel.ADMIN_MCP },
          createMockReq(),
          createCaptureRes().res,
          user,
        ),
      ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });
    }
    await expect(
      chatCtrl.listChatbotSessions(
        { allowedChannels: ChatChannel.ADMIN_MCP },
        createMockReq(),
        createCaptureRes().res,
        catalogOp,
      ),
    ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });

    // 2. BFF listChatbotSessions clamps allowedChannels to STOREFRONT,PARTNER for CATALOG_AI_OPERATOR & strips any ADMIN_MCP item
    calls.length = 0;
    const catListCap = createCaptureRes();
    await chatCtrl.listChatbotSessions({}, createMockReq(), catListCap.res, catalogOp);
    expect(catListCap.getStatus()).toBe(200);
    expect(calls[0]?.url).toContain('allowedChannels=STOREFRONT%2CPARTNER');
    const catListedSessions = (
      catListCap.getBody() as { data: { sessions: Array<{ id: string; channel: string }> } }
    ).data.sessions;
    expect(catListedSessions.map((s) => s.channel)).toEqual([ChatChannel.STOREFRONT]);

    // 3. BFF getChatbotSessionDetail blocks CATALOG_AI_OPERATOR, WAREHOUSE_MANAGER, ORDER_STAFF & unverified-2FA SUPER_ADMIN from reading another user's ADMIN_MCP session
    for (const user of [catalogOp, warehouseMgr, orderStaff, superAdminNoMfa]) {
      const cap = createCaptureRes();
      await chatCtrl.getChatbotSessionDetail('sess-boss-mcp', createMockReq(), cap.res, user);
      expect(cap.getStatus()).toBe(HttpStatus.FORBIDDEN);
    }

    // Owner CATALOG_AI_OPERATOR can read OWN session with Layer-5 cost keys stripped; SUPER_ADMIN+2FA can read any ADMIN_MCP session
    const ownCap = createCaptureRes();
    await chatCtrl.getChatbotSessionDetail('sess-cat-own-mcp', createMockReq(), ownCap.res, catalogOp);
    expect(ownCap.getStatus()).toBe(200);
    expect(JSON.stringify(ownCap.getBody())).not.toContain('weightedAvgCostVnd');

    const bossCap = createCaptureRes();
    await chatCtrl.getChatbotSessionDetail('sess-boss-mcp', createMockReq(), bossCap.res, superAdminMfa);
    expect(bossCap.getStatus()).toBe(200);

    // 4. mcp-copilot chatbot-routes: ?allowedChannels=ADMIN_MCP NEVER overrides role ceiling, non-owner ADMIN_MCP detail -> 403, and /internal/admin/ai-proposals fails closed to [Role.CUSTOMER]
    const routesModUrl = pathToFileURL(
      path.resolve(
        __dirname,
        '../../../../apps/mcp-copilot/src/chatbot-routes.ts',
      ),
    ).href;
    const { handleStage9aChatbotRoutes } = (await import(routesModUrl)) as {
      handleStage9aChatbotRoutes: (ctx: Record<string, unknown>) => Promise<boolean>;
    };

    let capturedListAllowedChannels: readonly string[] | undefined;
    let capturedProposalRedactionRoles: readonly Role[] | undefined;

    const invokeMcpRoute = async (params: {
      method: string;
      urlPath: string;
      roles: Role[];
      userId?: string;
      bearerToken?: string;
      headers?: Record<string, string>;
    }) => {
      const req = new IncomingMessage(new NetSocket());
      req.method = params.method;
      req.url = params.urlPath;
      req.headers = {
        'x-internal-secret': config.internalServiceSecret,
        ...(params.headers ?? {}),
      };
      const res = new ServerResponse(req);
      let status = 200;
      let payload: unknown = null;

      await handleStage9aChatbotRoutes({
        req,
        res,
        method: params.method,
        pathname: new URL(params.urlPath, 'http://127.0.0.1:4010').pathname,
        requestUrl: new URL(params.urlPath, 'http://127.0.0.1:4010'),
        correlationId: 'corr-sec-07',
        traceparent: '00-00000000000000000000000000000001-0000000000000001-01',
        config: {
          serviceName: '@atelier/mcp-copilot',
          internalServiceSecret: config.internalServiceSecret,
          bffUrl: 'http://127.0.0.1:4000',
        },
        harness: { jwtContext: {} },
        ragService: {},
        opsMetrics: { recordRbacDenial: vi.fn(), recordChatTurn: vi.fn() },
        chatSessionService: {
          listSessions: vi.fn(async (q: { allowedChannels?: readonly string[] }) => {
            capturedListAllowedChannels = q.allowedChannels;
            return { sessions: [], items: [], total: 0, escalatedCount: 0, tabCounts: {} };
          }),
          getSessionDetail: vi.fn(async (id: string) => ({
            session: {
              id,
              channel: ChatChannel.ADMIN_MCP,
              userId: 'user-super_admin',
              status: ChatSessionStatus.ACTIVE,
            },
            messages: [],
            feedbackAnnotations: [],
          })),
        },
        adminBiHitlService: {
          listAdminAiProposals: vi.fn(async (_filter: unknown, roles?: readonly Role[]) => {
            capturedProposalRedactionRoles = roles;
            return { items: [], total: 0 };
          }),
          getAdminAiProposalById: vi.fn(async (_id: string, roles?: readonly Role[]) => {
            capturedProposalRedactionRoles = roles;
            return { proposalId: 'prop_1', status: 'PENDING_ADMIN_APPROVAL' };
          }),
        },
        chatLifecycleScheduler: {},
        ensureHydrated: async () => undefined,
        hasValidInternalSecret: (r: IncomingMessage, expected: string) =>
          r.headers['x-internal-secret'] === expected,
        getSingleHeader: (r: IncomingMessage, name: string) => {
          const val = r.headers[name.toLowerCase()];
          return Array.isArray(val) ? val[0] : val;
        },
        readJsonBody: async () => ({}),
        sendJson: (_r: ServerResponse, code: number, body: unknown) => {
          status = code;
          payload = body;
        },
        extractCallerFromRequest: () => ({
          bearerToken: params.bearerToken ?? '',
          userId: params.userId ?? 'anonymous-caller',
          roles: params.roles,
          correlationId: 'corr-sec-07',
          traceparent: '00-1-1-01',
        }),
      });

      return { status, payload };
    };

    // ?allowedChannels=ADMIN_MCP override attempt by CATALOG_AI_OPERATOR -> 403 FORBIDDEN
    const overrideAttempt = await invokeMcpRoute({
      method: 'GET',
      urlPath: '/internal/chatbot/admin/sessions?allowedChannels=ADMIN_MCP',
      roles: [Role.CATALOG_AI_OPERATOR],
      userId: 'user-catalog_ai_operator',
      headers: { 'x-actor-id': 'user-catalog_ai_operator', 'x-actor-roles': Role.CATALOG_AI_OPERATOR },
    });
    expect(overrideAttempt.status).toBe(403);

    // General listing for CATALOG_AI_OPERATOR excludes ADMIN_MCP
    const catGeneralList = await invokeMcpRoute({
      method: 'GET',
      urlPath: '/internal/chatbot/admin/sessions',
      roles: [Role.CATALOG_AI_OPERATOR],
      userId: 'user-catalog_ai_operator',
      headers: { 'x-actor-id': 'user-catalog_ai_operator', 'x-actor-roles': Role.CATALOG_AI_OPERATOR },
    });
    expect(catGeneralList.status).toBe(200);
    expect(capturedListAllowedChannels).toEqual([ChatChannel.STOREFRONT, ChatChannel.PARTNER]);

    // Non-owner CATALOG_AI_OPERATOR calling GET /internal/chatbot/admin/sessions/:id on SUPER_ADMIN's ADMIN_MCP session -> 403 FORBIDDEN
    const nonOwnerDetail = await invokeMcpRoute({
      method: 'GET',
      urlPath: '/internal/chatbot/admin/sessions/sess-boss-mcp',
      roles: [Role.CATALOG_AI_OPERATOR],
      userId: 'user-catalog_ai_operator',
      headers: { 'x-actor-id': 'user-catalog_ai_operator', 'x-actor-roles': Role.CATALOG_AI_OPERATOR },
    });
    expect(nonOwnerDetail.status).toBe(403);

    // /internal/admin/ai-proposals without JWT or role headers fails closed to [Role.CUSTOMER]
    const unverifiedProposals = await invokeMcpRoute({
      method: 'GET',
      urlPath: '/internal/admin/ai-proposals',
      roles: [Role.CUSTOMER],
    });
    expect(unverifiedProposals.status).toBe(200);
    expect(capturedProposalRedactionRoles).toEqual([Role.CUSTOMER]);
  });

  // ==========================================================================
  // SEC-05: Dual-Tier PII Masking Parity & CATALOG_PRODUCT_READ Tightening
  // ==========================================================================

  it('SEC-05: applies Dual-Tier PII masking on Tax, Orders, Customers, CRM & BI Export routes for non-SUPER_ADMIN and removes CATALOG_PRODUCT_READ over-grants', async () => {
    const config = createMockBffConfig();
    const guard = new AdminPortalGuard(new Reflector(), config);
    const audit = { record: vi.fn(async () => 'aud-sec05') } as unknown as AuditLoggerService;

    const { proxy } = createStubProxy(async (opts) => {
      if (opts.url.includes('/v1/receipts')) {
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: [
              {
                id: 'rcpt-01',
                receiptNumber: 'BL-2026-000501',
                orderCode: 'ORD-2026-501',
                receiptType: ReceiptType.PAYMENT,
                buyerName: 'Trần Thu Hà',
                buyerPhone: '0901234567',
                buyerEmail: 'thuha@atelier.vn',
                buyerAddress: 'Số 25 Bà Triệu, Phường Hàng Bài, Quận Hoàn Kiếm, Hà Nội',
                buyerTaxCode: '0108889999',
                amountVnd: 3_200_000,
              },
            ],
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      if (opts.url.includes('/v1/einvoices')) {
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: [
              {
                id: 'einv-501',
                invoiceNumber: '00000501',
                seriesSymbol: '1C26TTR',
                orderCode: 'ORD-2026-501',
                invoiceKind: EInvoiceKind.ORIGINAL,
                status: EInvoiceStatus.CQT_SIGNED,
                buyerType: BuyerVatType.CORPORATE,
                buyerName: 'Công ty TNHH Lụa Việt',
                buyerTaxCode: '0108889999',
                buyerPhone: '0901234567',
                buyerEmail: 'ketoan@luaviet.vn',
                buyerAddress: 'Số 88 Đồng Khởi, Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
                subtotalVnd: 3_000_000,
                vatAmountVnd: 240_000,
                totalAmountVnd: 3_240_000,
              },
            ],
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      if (opts.url.includes('/v1/admin/orders')) {
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: {
              items: [
                {
                  id: 'ord-501',
                  orderCode: 'ORD-2026-501',
                  customerName: 'Trần Thu Hà',
                  customerPhone: '0901234567',
                  customerEmail: 'thuha@atelier.vn',
                  shippingAddress: 'Số 25 Bà Triệu, Phường Hàng Bài, Quận Hoàn Kiếm, Hà Nội',
                  totalVnd: 3_200_000,
                  status: 'CONFIRMED',
                },
              ],
            },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      if (opts.url.includes('/v1/customers')) {
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: {
              items: [
                {
                  id: 'cust-501',
                  fullName: 'Trần Thu Hà',
                  email: 'thuha@atelier.vn',
                  phone: '0901234567',
                  address: 'Số 25 Bà Triệu, Phường Hàng Bài, Quận Hoàn Kiếm, Hà Nội',
                },
              ],
              pagination: { page: 1, limit: 20, total: 1, totalPages: 1 },
            },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      if (opts.url.includes('/v1/admin/crm/rfm-segments')) {
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: {
              segments: [{ segment: 'CHAMPIONS', customerCount: 12 }],
              items: [
                {
                  customerId: 'cust-501',
                  email: 'thuha@atelier.vn',
                  phone: '0901234567',
                  rfmSegment: 'CHAMPIONS',
                },
              ],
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
        body: { success: true, data: [] },
        rawText: '{}',
        contentType: 'application/json',
        setCookies: [],
      };
    });

    const taxCtrl = new AdminStage7TaxController(config, proxy, audit);
    const phase5Ctrl = new AdminPhase5Controller(
      config,
      proxy,
      createMockCacheInvalidation(),
      createMockRedis(),
      audit,
    );
    const p2Ctrl = new AdminP2Controller(
      config,
      proxy,
      createMockCacheInvalidation(),
      createMockRedis(),
      audit,
    );
    const mktCtrl = new AdminStage8MarketingController(
      config,
      proxy,
      createMockCacheInvalidation(),
      audit,
    );
    const biCtrl = new AdminStage9bBiController(config, proxy, audit);

    const orderStaff = makeUser(Role.ORDER_STAFF);
    const warehouseMgr = makeUser(Role.WAREHOUSE_MANAGER);
    const catalogOp = makeUser(Role.CATALOG_AI_OPERATOR);
    const superAdmin = makeUser(Role.SUPER_ADMIN);

    // 1. AdminStage7TaxController: ORDER_STAFF & WAREHOUSE_MANAGER receive masked PII; SUPER_ADMIN receives raw PII
    for (const staff of [orderStaff, warehouseMgr]) {
      const rcptCap = createCaptureRes();
      await taxCtrl.listReceipts({}, createMockReq(), rcptCap.res, staff);
      const rcptRow = (rcptCap.getBody() as { data: Array<Record<string, unknown>> }).data[0]!;
      expect(rcptRow.buyerPhone).toBe('090****567');
      expect(rcptRow.buyerEmail).toBe('th***@atelier.vn');
      expect(rcptRow.buyerAddress).toBe('Phường Hàng Bài, Quận Hoàn Kiếm, Hà Nội');
      expect(rcptRow.buyerTaxCode).toBe('010****999');

      const einvCap = createCaptureRes();
      await taxCtrl.listEInvoices({}, createMockReq(), einvCap.res, staff);
      const einvRow = (einvCap.getBody() as { data: Array<Record<string, unknown>> }).data[0]!;
      expect(einvRow.buyerTaxCode).toBe('010****999');
      expect(einvRow.buyerPhone).toBe('090****567');
      expect(einvRow.buyerEmail).toBe('ke***@luaviet.vn');
      expect(einvRow.buyerAddress).toBe('Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh');
    }

    const superEinvCap = createCaptureRes();
    await taxCtrl.listEInvoices({}, createMockReq(), superEinvCap.res, superAdmin);
    const superEinvRow = (
      superEinvCap.getBody() as { data: Array<Record<string, unknown>> }
    ).data[0]!;
    expect(superEinvRow.buyerTaxCode).toBe('0108889999');
    expect(superEinvRow.buyerPhone).toBe('0901234567');

    // 2. AdminPhase5Controller.listOrders: ORDER_STAFF receives masked phone/email/shippingAddress
    const ordersCap = createCaptureRes();
    await phase5Ctrl.listOrders({}, createMockReq(), ordersCap.res, orderStaff);
    const orderRow = (
      ordersCap.getBody() as { data: { items: Array<Record<string, unknown>> } }
    ).data.items[0]!;
    expect(orderRow.customerPhone).toBe('090****567');
    expect(orderRow.customerEmail).toBe('th***@atelier.vn');
    expect(orderRow.shippingAddress).toBe('Phường Hàng Bài, Quận Hoàn Kiếm, Hà Nội');

    // 3. GET /api/v1/admin/customers: CATALOG_AI_OPERATOR & WAREHOUSE_MANAGER blocked (CATALOG_PRODUCT_READ removed); ORDER_STAFF masked
    for (const blockedUser of [catalogOp, warehouseMgr]) {
      expect(() =>
        guard.canActivate(
          createGuardContext(
            blockedUser,
            AdminP2Controller.prototype.listCustomersCrm as unknown as (...args: never[]) => unknown,
            AdminP2Controller as unknown as new (...args: never[]) => unknown,
          ),
        ),
      ).toThrow(HttpException);

      await expect(
        p2Ctrl.listCustomersCrm({}, createMockReq(), createCaptureRes().res, blockedUser),
      ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });
    }

    const staffCustCap = createCaptureRes();
    await p2Ctrl.listCustomersCrm({}, createMockReq(), staffCustCap.res, orderStaff);
    expect(staffCustCap.getStatus()).toBe(200);
    const staffCust = (
      staffCustCap.getBody() as { data: { items: Array<Record<string, unknown>> } }
    ).data.items[0]!;
    expect(staffCust.phone).toBe('090****567');
    expect(staffCust.email).toBe('th***@atelier.vn');
    expect(staffCust.address).toBe('Phường Hàng Bài, Quận Hoàn Kiếm, Hà Nội');

    // 4. GET /api/v1/admin/crm/*: WAREHOUSE_MANAGER (who only had CATALOG_PRODUCT_READ) blocked -> 403; CATALOG_AI_OPERATOR & ORDER_STAFF get masked PII
    expect(() =>
      guard.canActivate(
        createGuardContext(
          warehouseMgr,
          AdminStage8MarketingController.prototype
            .listCrmRfmSegments as unknown as (...args: never[]) => unknown,
          AdminStage8MarketingController as unknown as new (...args: never[]) => unknown,
        ),
      ),
    ).toThrow(HttpException);
    await expect(
      mktCtrl.listCrmRfmSegments({}, createMockReq(), createCaptureRes().res, warehouseMgr),
    ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });
    await expect(
      mktCtrl.getAdminCustomerLoyalty('cust-501', createMockReq(), createCaptureRes().res, warehouseMgr),
    ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });

    const catRfmCap = createCaptureRes();
    await mktCtrl.listCrmRfmSegments({}, createMockReq(), catRfmCap.res, catalogOp);
    expect(catRfmCap.getStatus()).toBe(200);
    const rfmItem = (
      catRfmCap.getBody() as { data: { items: Array<Record<string, unknown>> } }
    ).data.items[0]!;
    expect(rfmItem.email).toBe('th***@atelier.vn');
    expect(rfmItem.phone).toBe('090****567');

    // 5. AdminStage9bBiController.exportBiReport: scope-specific permission checks & Dual-Tier PII masking on exported rows
    const catEinvExportCap = createCaptureRes();
    await biCtrl.exportBiReport(
      { scope: 'einvoices', format: 'csv' },
      createMockReq(),
      catEinvExportCap.res,
      catalogOp,
    );
    expect(catEinvExportCap.getStatus()).toBe(HttpStatus.FORBIDDEN);

    const staffPoExportCap = createCaptureRes();
    await biCtrl.exportBiReport(
      { scope: 'po', format: 'csv' },
      createMockReq(),
      staffPoExportCap.res,
      orderStaff,
    );
    expect(staffPoExportCap.getStatus()).toBe(HttpStatus.FORBIDDEN);

    const whOrdersExportCap = createCaptureRes();
    await biCtrl.exportBiReport(
      { scope: 'orders', format: 'csv' },
      createMockReq(),
      whOrdersExportCap.res,
      warehouseMgr,
    );
    expect(whOrdersExportCap.getStatus()).toBe(HttpStatus.FORBIDDEN);

    const staffEinvExportCap = createCaptureRes();
    await biCtrl.exportBiReport(
      { scope: 'einvoices', format: 'csv' },
      createMockReq(),
      staffEinvExportCap.res,
      orderStaff,
    );
    expect(staffEinvExportCap.getStatus()).toBe(200);
    const staffExportCsv = (staffEinvExportCap.getBody() as Buffer).toString('utf8');
    expect(staffExportCsv).toContain('010****999');
    expect(staffExportCsv).not.toContain('0108889999');

    const superEinvExportCap = createCaptureRes();
    await biCtrl.exportBiReport(
      { scope: 'einvoices', format: 'csv' },
      createMockReq(),
      superEinvExportCap.res,
      superAdmin,
    );
    expect(superEinvExportCap.getStatus()).toBe(200);
    expect((superEinvExportCap.getBody() as Buffer).toString('utf8')).toContain('0108889999');
  });

  it('Phase 3D: enforces RFM body.metrics stripping, non-destructive DLQ replay, HITL/compensation concurrency locks + honest x-mfa-verified, write RBAC guards, ORDER_STAFF streetAddress masking, /payments/return identity forwarding, and CSV \\r / XML control-char escaping', async () => {
    const config = createMockBffConfig();
    const guard = new AdminPortalGuard(new Reflector(), config);
    const audit = { record: vi.fn(async () => 'aud-p3d-1') } as unknown as AuditLoggerService;
    const cacheInv = createMockCacheInvalidation();
    const redis = createMockRedis();

    // 1. RFM recompute ignores client body.metrics & enforces MARKETING_CAMPAIGN_MANAGE
    const orderStaff = makeUser(Role.ORDER_STAFF);
    const catalogOp = makeUser(Role.CATALOG_AI_OPERATOR);
    const superAdmin = makeUser(Role.SUPER_ADMIN, { mfaVerified: true });
    const { proxy: rfmProxy, calls: rfmCalls } = createStubProxy(async (opts) => {
      if (opts.url.includes('/v1/orders/internal/rfm-metrics')) {
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: { items: [{ userId: 'u-legit', paidOrderCount: 2, totalSpentVnd: 1_500_000 }] },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      return {
        status: 200,
        ok: true,
        body: { success: true, data: { updatedCount: 1 } },
        rawText: '{}',
        contentType: 'application/json',
        setCookies: [],
      };
    });
    const mktCtrl = new AdminStage8MarketingController(config, rfmProxy, cacheInv, audit);
    expect(() =>
      guard.canActivate(
        createGuardContext(orderStaff, mktCtrl.recomputeCrmRfmSegments, AdminStage8MarketingController),
      ),
    ).toThrow(HttpException);

    const rfmCap = createCaptureRes();
    await mktCtrl.recomputeCrmRfmSegments(
      {
        metrics: [{ userId: 'u-attacker', paidOrderCount: 99, totalSpentVnd: 999_000_000 }],
        items: [{ userId: 'u-attacker-2' }],
      },
      createMockReq(),
      rfmCap.res,
      catalogOp,
    );
    expect(rfmCap.getStatus()).toBe(200);
    const authRfmCall = rfmCalls.find((c) => c.url.includes('/v1/admin/crm/rfm-segments/recompute'));
    expect((authRfmCall?.body as Record<string, unknown>)?.metrics).toEqual([
      { userId: 'u-legit', paidOrderCount: 2, totalSpentVnd: 1_500_000 },
    ]);
    expect((authRfmCall?.body as Record<string, unknown>)?.items).toBeUndefined();

    // 2. DLQ replay pops 1-by-1 and re-enqueues failed message without losing remaining messages
    const opsCtrl = new AdminOpsController(
      config,
      redis,
      audit,
      {} as unknown as RealtimeGateway,
    );
    const dlqQueue: Array<{
      payload: string;
      payload_encoding: string;
      properties: Record<string, unknown>;
    }> = [
      { payload: '{"id":1}', payload_encoding: 'string', properties: { correlation_id: 'cid-1' } },
      { payload: '{"id":2}', payload_encoding: 'string', properties: { correlation_id: 'cid-2' } },
      { payload: '{"id":3}', payload_encoding: 'string', properties: { correlation_id: 'cid-3' } },
    ];
    const publishedToTarget: string[] = [];
    vi.spyOn(
      opsCtrl as unknown as {
        rabbitRequest: (method: string, urlPath: string, body?: unknown) => Promise<unknown>;
      },
      'rabbitRequest',
    ).mockImplementation(async (_method: string, urlPath: string, body?: unknown) => {
      if (urlPath.endsWith('/get')) {
        expect((body as { count: number }).count).toBe(1);
        const next = dlqQueue.shift();
        return next ? [next] : [];
      }
      const pub = body as { routing_key: string; payload: string };
      if (pub.routing_key === 'orders.events') {
        if (pub.payload.includes('"id":2')) {
          return { routed: false };
        }
        publishedToTarget.push(pub.payload);
        return { routed: true };
      }
      if (pub.routing_key === 'orders.events.dlq') {
        dlqQueue.unshift({ payload: pub.payload, payload_encoding: 'string', properties: {} });
        return { routed: true };
      }
      return {};
    });
    const dlqRes = await opsCtrl.replayDlqQueue(
      'orders.events.dlq',
      { maxCount: 10 },
      createMockReq({ 'x-real-ip': '10.10.0.5' }),
      superAdmin,
    );
    expect(dlqRes.data).toMatchObject({
      poppedCount: 2,
      replayedCount: 1,
      failedCount: 1,
      requeuedCount: 1,
    });
    expect(publishedToTarget).toEqual(['{"id":1}']);
    // Message 2 was re-enqueued and Message 3 was never popped/lost!
    expect(dlqQueue).toHaveLength(2);

    // 3. AdminAiProposalsController: honest x-mfa-verified header + 409 concurrency lock
    let releaseProposalFetch!: () => void;
    const proposalFetchGate = new Promise<void>((resolve) => {
      releaseProposalFetch = resolve;
    });
    const { proxy: propProxy, calls: propCalls } = createStubProxy(async (opts) => {
      if (opts.method === 'GET' && opts.url.includes('/internal/admin/ai-proposals/prop-lock-1')) {
        await proposalFetchGate;
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: {
              proposalId: 'prop-lock-1',
              proposalCode: 'AIP-01',
              proposalType: 'INVENTORY_TRANSFER',
              status: 'PENDING_ADMIN_APPROVAL',
              requires2fa: false,
              title: 'Transfer stock',
              executionPayload: {
                fromWarehouseId: '11111111-1111-4111-8111-111111111111',
                toWarehouseId: '22222222-2222-4222-8222-222222222222',
                items: [{ skuId: '33333333-3333-4333-8333-333333333333', qty: 2 }],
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
        body: { success: true, data: { id: 'trf-1', transferCode: 'TRF-01' } },
        rawText: '{}',
        contentType: 'application/json',
        setCookies: [],
      };
    });
    const propCtrl = new AdminAiProposalsController(config, propProxy, audit, cacheInv, redis);
    const whNoMfa = makeUser(Role.WAREHOUSE_MANAGER, { mfaVerified: false });
    const propCap1 = createCaptureRes();
    const propCap2 = createCaptureRes();
    const p1 = propCtrl.approveProposal('prop-lock-1', {}, createMockReq(), propCap1.res, whNoMfa);
    const p2 = propCtrl.approveProposal('prop-lock-1', {}, createMockReq(), propCap2.res, whNoMfa);
    expect(propCap2.getStatus()).toBe(HttpStatus.CONFLICT);
    releaseProposalFetch();
    await p1;
    await p2;
    expect(propCap1.getStatus()).toBe(HttpStatus.OK);
    expect(propCalls[0]?.extraHeaders?.['x-mfa-verified']).toBe('false');

    // 4. executeCompensation 409 concurrency lock + reconciled-order ?orderCode= requires ORDER_READ
    let releaseSessionFetch!: () => void;
    const sessionFetchGate = new Promise<void>((resolve) => {
      releaseSessionFetch = resolve;
    });
    const { proxy: chatProxy } = createStubProxy(async (opts) => {
      if (opts.url.includes('/v1/chatbot/sessions/sess-comp-1')) {
        await sessionFetchGate;
        return {
          status: 404,
          ok: false,
          body: { success: false },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      return {
        status: 200,
        ok: true,
        body: { success: true, data: { session: { id: 'sess-1', channel: 'STOREFRONT' } } },
        rawText: '{}',
        contentType: 'application/json',
        setCookies: [],
      };
    });
    const chatCtrl = new AdminStage9aChatbotController(
      config,
      chatProxy,
      redis,
      audit,
      {} as unknown as RealtimeGateway,
      {} as unknown as RootRealtimeGateway,
    );
    await expect(
      chatCtrl.getChatbotReconciledOrder(
        'sess-1',
        'ORD-20261226-0001',
        createMockReq(),
        createCaptureRes().res,
        catalogOp,
      ),
    ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });

    const compBody = {
      actionType: ChatCompensationActionType.RESTORE_ORDER_AND_VOUCHER,
      orderCode: 'ORD-20261226-0001',
      voucherAmountVnd: 50_000,
      minOrderVnd: 200_000,
      note: 'TryVibe xin lỗi quý khách và gửi tặng voucher 50.000đ cho đơn kế tiếp.',
    };
    const compCap1 = createCaptureRes();
    const compCap2 = createCaptureRes();
    const compReq = () => createMockReq({ 'idempotency-key': 'idem-comp-lock-123456' });
    const c1 = chatCtrl.executeCompensation('sess-comp-1', compBody, compReq(), compCap1.res, orderStaff);
    const c2 = chatCtrl.executeCompensation('sess-comp-1', compBody, compReq(), compCap2.res, orderStaff);
    expect(compCap2.getStatus()).toBe(HttpStatus.CONFLICT);
    releaseSessionFetch();
    await c1;
    await c2;

    // 5. Mutation POST routes reject read-only FINANCE_COST_PRICE_READ / ORDER_READ roles
    const p2Ctrl = new AdminP2Controller(config, rfmProxy, cacheInv, redis, audit);
    const s6Ctrl = new AdminStage6Controller(config, rfmProxy, cacheInv, audit);
    const bffCtrl = new AdminBffController(config, rfmProxy, cacheInv, redis, audit);
    const readOnlyFinanceCaller = makeUser(Role.CUSTOMER, {
      roles: [Role.ORDER_STAFF],
      permissions: [],
    });
    expect(() =>
      guard.canActivate(
        createGuardContext(readOnlyFinanceCaller, p2Ctrl.markPayablePaid, AdminP2Controller),
      ),
    ).toThrow(HttpException);
    expect(() =>
      guard.canActivate(
        createGuardContext(readOnlyFinanceCaller, s6Ctrl.recordPayableInstallment, AdminStage6Controller),
      ),
    ).toThrow(HttpException);
    expect(() =>
      guard.canActivate(
        createGuardContext(readOnlyFinanceCaller, s6Ctrl.paySupplierPayable, AdminStage6Controller),
      ),
    ).toThrow(HttpException);
    expect(() =>
      guard.canActivate(
        createGuardContext(readOnlyFinanceCaller, bffCtrl.uploadMedia, AdminBffController),
      ),
    ).toThrow(HttpException);

    // 6. ORDER_STAFF shippingAddress phone & streetAddress masking on AdminPhase5Controller
    const { proxy: p5Proxy } = createStubProxy(async () => ({
      status: 200,
      ok: true,
      body: {
        success: true,
        data: {
          items: [
            {
              orderCode: 'ORD-P5-01',
              shippingAddress: {
                fullName: 'Nguyễn Minh Thư',
                phone: '0909123345',
                streetAddress: '123 Lê Lợi',
                ward: 'Phường Bến Nghé',
                district: 'Quận 1',
                province: 'TP. Hồ Chí Minh',
              },
            },
          ],
        },
      },
      rawText: '{}',
      contentType: 'application/json',
      setCookies: [],
    }));
    const p5Ctrl = new AdminPhase5Controller(config, p5Proxy, cacheInv, redis, audit);
    const p5StaffCap = createCaptureRes();
    await p5Ctrl.listOrders({}, createMockReq(), p5StaffCap.res, makeUser(Role.ORDER_STAFF, { mfaVerified: false }));
    const maskedOrder = (
      p5StaffCap.getBody() as { data: { items: Array<{ shippingAddress: Record<string, string> }> } }
    ).data.items[0]!;
    expect(maskedOrder.shippingAddress.phone).toBe('090****345');
    expect(maskedOrder.shippingAddress.streetAddress).toBe('*** (Đã ẩn số nhà/đường)');
    expect(maskedOrder.shippingAddress.ward).toBe('Phường Bến Nghé');

    // 7. Storefront /payments/return forwards verified x-user-id, cookie/header x-guest-session-id & x-internal-secret
    const { proxy: sfProxy, calls: sfCalls } = createStubProxy(async () => ({
      status: 200,
      ok: true,
      body: { success: true, data: { verified: true } },
      rawText: '{}',
      contentType: 'application/json',
      setCookies: [],
    }));
    const jwtVerifier = {
      verifyRequestOptional: vi.fn(async () => makeUser(Role.CUSTOMER, { sub: 'cust-ret-99' })),
    } as unknown as JwtVerifierService;
    const sfCheckoutCtrl = new StorefrontCheckoutController(config, sfProxy, jwtVerifier);
    const sfReq = Object.assign(
      createMockReq({
        cookie: 'atelier_guest_session_id=guest_sess_abc123',
        'x-user-id': 'spoofed-victim',
      }),
      { originalUrl: '/api/v1/payments/return?vnp_TxnRef=ORD1&vnp_SecureHash=deadbeef' },
    );
    const sfCap = createCaptureRes();
    await sfCheckoutCtrl.verifyPaymentReturn(sfReq, sfCap.res);
    expect(sfCap.getStatus()).toBe(200);
    expect(sfCalls[0]?.url).toContain('?vnp_TxnRef=ORD1&vnp_SecureHash=deadbeef');
    expect(sfCalls[0]?.extraHeaders).toMatchObject({
      'x-user-id': 'cust-ret-99',
      'x-guest-session-id': 'guest_sess_abc123',
      'x-internal-secret': config.internalServiceSecret,
    });

    // 8. CSV bare \r formula neutralization & XML 1.0 illegal control-char stripping
    expect(escapeCsvCell('\r=CMD()')).toBe("' =CMD()");
    expect(escapeCsvCell('note\r=CMD()')).toBe('note =CMD()');
    expect(escapeCsvCell('|calc')).toBe("'|calc");
    expect(escapeCsvField('\r=CMD()')).toBe(`"'\r=CMD()"`);
    expect(escapeCsvField('|calc')).toBe("'|calc");
    expect(escapeXmlText('Hóa đơn\x00\x0b\x1f <hợp lệ>\t\n')).toBe(
      'Hóa đơn &lt;hợp lệ&gt;\t\n',
    );
  });
});
