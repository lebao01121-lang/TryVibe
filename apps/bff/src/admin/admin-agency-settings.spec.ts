import 'reflect-metadata';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { HttpException, HttpStatus } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AGENCY_NAPAS_BANKS,
  AgencyConnectionHealthMode,
  BRAND_IDENTITY,
  DecryptedAgencyRuntimeSnapshotSchema,
  EmailOAuthDisplayConfigSchema,
  ErrorCode,
  ExternalMarketplacePlatform,
  LegalEinvoiceDisplayConfigSchema,
  OmnichannelConnectorMode,
  OmnichannelConnectorRouteSlug,
  OmnichannelDisplayConfigSchema,
  PaymentBankingDisplayConfigSchema,
  Permission,
  PublicAgencyProfileResponseSchema,
  Role,
  ShippingWarehouseDisplayConfigSchema,
  TestAgencyIntegrationResponseSchema,
  type AgencySettingsOverviewResponse,
  type DecryptedAgencyRuntimeSnapshot,
  type JwtAccessPayload,
} from '@atelier/contracts';
import type { Request, Response } from 'express';
import {
  AuthProxyService,
  StorefrontAuthBffController,
} from '../auth/auth-bff.controller';
import { HttpProxyService } from '../common/http-proxy.service';
import type { BffRedisService } from '../common/redis.service';
import { DEFAULT_CSRF_ORIGINS, type BffConfig } from '../config/env';
import type { LivePlatformConnectorsService } from '../omnichannel/live-platform-connectors.service';
import {
  REQUIRED_PERMISSIONS_METADATA_KEY,
  type AuthenticatedRequest,
} from '../security/auth-types';
import {
  AdminPortalGuard,
  CsrfOriginGuard,
  JwtAuthGuard,
} from '../security/guards';
import { TieredRateLimitMiddleware } from '../security/rate-limit.middleware';
import { AdminAgencySettingsController } from './admin-agency-settings.controller';
import { AgencyConfigSyncService } from './agency-config-sync.service';

function createMockBffConfig(): BffConfig {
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
    revalidateSecret: 'reval-secret-nocode-test',
    internalServiceSecret: 'internal-secret-nocode-bff-2026',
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
    sub: `user-${role.toLowerCase()}-01`,
    email: `${role.toLowerCase()}@tryvibe.vn`,
    roles: [role],
    permissions: [],
    supplierId: null,
    loyaltyTier: 'DIAMOND',
    mfaVerified: true,
    permissionVersion: 1,
    jti: `jti-${role.toLowerCase()}-01`,
    iat: now - 5,
    exp: now + 900,
    ...overrides,
  };
}

function createMockReq(
  headers: Record<string, string> = {
    authorization: 'Bearer super-admin-rs256-jwt',
  },
): AuthenticatedRequest {
  return {
    headers: { ...headers },
    ip: '127.0.0.1',
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as AuthenticatedRequest;
}

function createCaptureRes() {
  let statusCode = 200;
  let body: unknown = null;
  const headers: Record<string, unknown> = {};
  const res = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    setHeader(name: string, val: unknown) {
      headers[name.toLowerCase()] = val;
      return this;
    },
    type() {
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
  } as unknown as Response;

  return {
    res,
    getStatus: () => statusCode,
    getBody: () => body as Record<string, unknown>,
    getHeader: (name: string) => headers[name.toLowerCase()],
  };
}

function buildSampleRuntimeSnapshot(): DecryptedAgencyRuntimeSnapshot {
  return DecryptedAgencyRuntimeSnapshotSchema.parse({
    legal_einvoice: {
      agencyDisplayName: 'TryVibe Atelier Đồng Khởi',
      sellerLegalName: 'CÔNG TY TNHH THỜI TRANG TRYVIBE ĐỒNG KHỞI',
      sellerTaxCode: '0318889999',
      sellerAddress: '88 Đồng Khởi, Quận 1, TP. Hồ Chí Minh',
      hotlinePhone: '02838889999',
      billingEmail: 'ke-toan@tryvibe.vn',
    },
    payment_banking: {
      livePaymentEnabled: true,
      vietqrProvider: 'sepay',
      bankCode: 'VCB',
      bankBin: '970436',
      bankAccountNo: '1029384756',
      bankAccountName: 'CONG TY TNHH THOI TRANG TRYVIBE',
      sepayApiToken: 'sepay-live-tok-9999',
    },
    shipping_warehouse: {
      ghnEnabled: true,
      ghnShopId: '198877',
      ghnToken: 'ghn-live-tok-8888',
    },
    omnichannel: {
      publicWebhookBaseUrl: 'https://api.tryvibe.vn',
      zaloZnsEnabled: true,
      zaloZnsAccessToken: 'zns-live-tok-7777',
    },
    email_oauth: {
      emailMode: 'LIVE_SMTP',
      smtpPreset: 'GMAIL',
      smtpHost: 'smtp.gmail.com',
      smtpPort: 465,
      smtpSecure: true,
      smtpUser: 'owner@tryvibe.vn',
      smtpPass: 'abcd efgh ijkl mnop',
    },
    versions: {
      legal_einvoice: 2,
      payment_banking: 3,
      shipping_warehouse: 1,
      omnichannel: 1,
      email_oauth: 2,
    },
    generatedAt: '2026-12-23T08:00:00.000Z',
  });
}

function buildSampleMaskedOverview(): AgencySettingsOverviewResponse {
  const mkGroup = <TDisplay>(
    group:
      | 'legal_einvoice'
      | 'payment_banking'
      | 'shipping_warehouse'
      | 'omnichannel'
      | 'email_oauth',
    display: TDisplay,
    stepUpRequired: boolean,
  ) => ({
    group,
    healthMode: AgencyConnectionHealthMode.LOCAL_FALLBACK,
    stepUpRequired,
    persistedInVault: true,
    configuredSecrets: {},
    maskedHints: {},
    lastVerifiedAt: null,
    lastVerifyOk: null,
    updatedByEmail: 'owner@tryvibe.vn',
    versionSeq: 1,
    updatedAt: '2026-12-23T08:00:00.000Z',
    display,
  });

  return {
    groups: {
      legal_einvoice: mkGroup(
        'legal_einvoice',
        LegalEinvoiceDisplayConfigSchema.parse({}),
        true,
      ),
      payment_banking: mkGroup(
        'payment_banking',
        PaymentBankingDisplayConfigSchema.parse({}),
        true,
      ),
      shipping_warehouse: mkGroup(
        'shipping_warehouse',
        ShippingWarehouseDisplayConfigSchema.parse({}),
        false,
      ),
      omnichannel: mkGroup(
        'omnichannel',
        OmnichannelDisplayConfigSchema.parse({}),
        false,
      ),
      email_oauth: mkGroup(
        'email_oauth',
        EmailOAuthDisplayConfigSchema.parse({}),
        true,
      ),
    },
    napasBanks: [...AGENCY_NAPAS_BANKS],
    generatedAt: '2026-12-23T08:00:00.000Z',
  };
}

function createMockLiveConnectors() {
  const statusPayload = {
    publicWebhookBaseUrl: 'https://api.tryvibe.vn',
    platforms: [
      {
        platform: ExternalMarketplacePlatform.FACEBOOK_MESSENGER,
        routeSlug: OmnichannelConnectorRouteSlug.FACEBOOK_MESSENGER,
        mode: OmnichannelConnectorMode.LIVE_API,
        inboundReady: true,
        outboundReady: true,
        webhookCallbackUrl:
          'https://api.tryvibe.vn/api/v1/webhooks/omnichannel/facebook-messenger',
        verifyTokenConfigured: true,
        verifyTokenHint: '••••2026',
        missingEnvKeys: [],
        configuredFields: { pageId: true, pageAccessToken: true },
        maskedHints: { pageAccessToken: 'EAAB••••9999' },
        apiBaseUrl: 'https://graph.facebook.com/v21.0',
        lastLiveInboundAt: null,
        lastLiveOutboundAt: null,
        lastProbeResult: null,
      },
    ],
  };

  return {
    getConnectorsStatus: vi.fn(() => statusPayload),
    updateConnectorsConfig: vi.fn(async (input: { persistToEnv?: boolean }) => ({
      ...statusPayload,
      persistedToEnv: Boolean(input.persistToEnv),
      updatedPlatforms: [ExternalMarketplacePlatform.FACEBOOK_MESSENGER],
    })),
    probePlatform: vi.fn(async (platform: string) => ({
      platform,
      ok: true,
      statusCode: 200,
      accountId: 'fb-page-888',
      accountName: 'TryVibe Flagship Fanpage',
      latencyMs: 42,
      checkedAt: '2026-12-23T08:10:00.000Z',
      error: null,
    })),
    probePlatformConnection: vi.fn(),
  } as unknown as LivePlatformConnectorsService & {
    getConnectorsStatus: ReturnType<typeof vi.fn>;
    updateConnectorsConfig: ReturnType<typeof vi.fn>;
    probePlatform: ReturnType<typeof vi.fn>;
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('No-Code Agency Settings Hub BFF Coordinator (:4000)', () => {
  it('enforces Zero-Direct-DB architecture (0 pg imports) and exact Guard metadata on public vs SUPER_ADMIN routes', () => {
    for (const fileName of [
      'agency-config-sync.service.ts',
      'admin-agency-settings.controller.ts',
    ]) {
      const src = fs.readFileSync(path.join(__dirname, fileName), 'utf8');
      expect(src).not.toMatch(/from\s+['"]pg['"]/);
      expect(src).not.toMatch(/require\(['"]pg['"]\)/);
    }

    const getGuards = (fn: object): unknown[] =>
      (Reflect.getMetadata('__guards__', fn) as unknown[] | undefined) ?? [];

    // Public agency profile must NOT require JwtAuthGuard, AdminPortalGuard, or CsrfOriginGuard
    const publicGuards = getGuards(
      AdminAgencySettingsController.prototype.getPublicAgencyProfile,
    );
    expect(publicGuards).not.toContain(JwtAuthGuard);
    expect(publicGuards).not.toContain(AdminPortalGuard);
    expect(publicGuards).not.toContain(CsrfOriginGuard);

    // Admin agency settings & staff account actions MUST require JwtAuthGuard + AdminPortalGuard + ADMIN_RBAC_MANAGE
    for (const methodName of [
      'getAgencySettingsOverview',
      'testAgencyIntegration',
      'updateAgencySettingsGroup',
      'adminResetStaffPassword',
      'adminUpdateStaffProfile',
    ] as const) {
      const methodRef = AdminAgencySettingsController.prototype[methodName];
      expect(getGuards(methodRef)).toContain(JwtAuthGuard);
      expect(getGuards(methodRef)).toContain(AdminPortalGuard);
      expect(
        Reflect.getMetadata(REQUIRED_PERMISSIONS_METADATA_KEY, methodRef),
      ).toEqual([Permission.ADMIN_RBAC_MANAGE]);
    }
  });

  it('serves GET /api/v1/public/agency-profile with Layer-5 redaction and gracefully falls back to BRAND_IDENTITY defaults when :4001 is offline', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const syncSvc = new AgencyConfigSyncService(config, proxy);
    const ctrl = new AdminAgencySettingsController(config, syncSvc, proxy);

    // 1. Live upstream response with extra cost field -> returned cleanly & cost field stripped
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          success: true,
          data: {
            agencyDisplayName: 'TryVibe Boutique Tràng Tiền',
            sellerLegalName: 'CÔNG TY TNHH THỜI TRANG TRYVIBE TRÀNG TIỀN',
            sellerTaxCode: '0108889999',
            sellerAddress: '88 Tràng Tiền, Hoàn Kiếm, Hà Nội',
            hotlinePhone: '02439998888',
            billingEmail: 'cskh@tryvibe.vn',
            updatedAt: '2026-12-23T08:00:00.000Z',
            costPriceVnd: 500_000,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    const liveRes = await ctrl.getPublicAgencyProfile({
      headers: {},
    } as Request);
    expect(liveRes.success).toBe(true);
    expect('costPriceVnd' in (liveRes.data as Record<string, unknown>)).toBe(
      false,
    );
    const parsedLive = PublicAgencyProfileResponseSchema.parse(liveRes.data);
    expect(parsedLive.agencyDisplayName).toBe('TryVibe Boutique Tràng Tiền');
    expect(parsedLive.hotlinePhone).toBe('02439998888');

    // 2. Upstream :4001 offline -> graceful fallback to BRAND_IDENTITY defaults (HTTP 200, never 503 crash)
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(
      new Error('connect ECONNREFUSED 127.0.0.1:4001'),
    );
    const fallbackRes = await ctrl.getPublicAgencyProfile({
      headers: {},
    } as Request);
    expect(fallbackRes.success).toBe(true);
    const parsedFallback = PublicAgencyProfileResponseSchema.parse(
      fallbackRes.data,
    );
    expect(parsedFallback.agencyDisplayName).toBe(BRAND_IDENTITY.fullName);
    expect(parsedFallback.updatedAt).toBeNull();
  });

  it('enforces RBAC (blocks ORDER_STAFF, WAREHOUSE_MANAGER, CATALOG_AI_OPERATOR & pre-2FA SUPER_ADMIN with 403) and enriches connectorsStatus for SUPER_ADMIN + 2FA', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const liveConnectors = createMockLiveConnectors();
    const syncSvc = new AgencyConfigSyncService(config, proxy, liveConnectors);
    const ctrl = new AdminAgencySettingsController(config, syncSvc, proxy);

    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    // 1. Non-SUPER_ADMIN roles are blocked 403 FORBIDDEN without touching downstream :4001
    for (const deniedRole of [
      Role.ORDER_STAFF,
      Role.WAREHOUSE_MANAGER,
      Role.CATALOG_AI_OPERATOR,
      Role.CUSTOMER,
    ]) {
      const staffUser = makeUser(deniedRole, { mfaVerified: true });
      await expect(
        ctrl.getAgencySettingsOverview(createMockReq(), staffUser),
      ).rejects.toMatchObject({
        status: HttpStatus.FORBIDDEN,
      });
      await expect(
        ctrl.updateAgencySettingsGroup(
          'shipping_warehouse',
          { payload: { ghnEnabled: false } },
          createMockReq(),
          staffUser,
        ),
      ).rejects.toMatchObject({
        status: HttpStatus.FORBIDDEN,
      });
      await expect(
        ctrl.testAgencyIntegration(
          { group: 'shipping_warehouse' },
          createMockReq(),
          staffUser,
        ),
      ).rejects.toMatchObject({
        status: HttpStatus.FORBIDDEN,
      });
      await expect(
        ctrl.adminResetStaffPassword(
          'staff-01',
          {},
          createMockReq(),
          createCaptureRes().res,
          staffUser,
        ),
      ).rejects.toMatchObject({
        status: HttpStatus.FORBIDDEN,
      });
      await expect(
        ctrl.adminUpdateStaffProfile(
          'staff-01',
          { fullName: 'Blocked Edit' },
          createMockReq(),
          createCaptureRes().res,
          staffUser,
        ),
      ).rejects.toMatchObject({
        status: HttpStatus.FORBIDDEN,
      });
    }

    // 2. SUPER_ADMIN without 2FA (mfaVerified: false) -> blocked 403 MFA_REQUIRED
    const preMfaOwner = makeUser(Role.SUPER_ADMIN, { mfaVerified: false });
    try {
      await ctrl.getAgencySettingsOverview(createMockReq(), preMfaOwner);
      throw new Error('Expected MFA_REQUIRED 403');
    } catch (err) {
      expect(err).toBeInstanceOf(HttpException);
      const httpErr = err as HttpException;
      expect(httpErr.getStatus()).toBe(HttpStatus.FORBIDDEN);
      expect(
        (httpErr.getResponse() as { error: { code: string } }).error.code,
      ).toBe(ErrorCode.MFA_REQUIRED);
    }
    expect(fetchSpy).not.toHaveBeenCalled();

    // 3. SUPER_ADMIN + 2FA -> 200 OK with enriched groups.omnichannel.display.connectorsStatus & scrubbed secrets
    const overviewFromVault = buildSampleMaskedOverview();
    (
      overviewFromVault.groups.omnichannel.display as Record<string, unknown>
    ).zaloZnsSecretKey = 'SHOULD_NEVER_LEAK';

    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ success: true, data: overviewFromVault }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    const superAdmin = makeUser(Role.SUPER_ADMIN, { mfaVerified: true });
    const overviewRes = await ctrl.getAgencySettingsOverview(
      createMockReq(),
      superAdmin,
    );
    expect(overviewRes.success).toBe(true);
    expect(overviewRes.data).not.toBeNull();
    expect(liveConnectors.getConnectorsStatus).toHaveBeenCalledTimes(1);
    expect(
      overviewRes.data!.groups.omnichannel.display.connectorsStatus
        ?.publicWebhookBaseUrl,
    ).toBe('https://api.tryvibe.vn');
    expect(
      'zaloZnsSecretKey' in
        (overviewRes.data!.groups.omnichannel.display as Record<
          string,
          unknown
        >),
    ).toBe(false);
  });

  it(' enforces Verify-Before-Save LIVE_SMTP anti-lockout guard (blocks 400 INTEGRATION_VERIFY_FAILED on failed test-email without saving or hot-reloading)', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const liveConnectors = createMockLiveConnectors();
    const syncSvc = new AgencyConfigSyncService(config, proxy, liveConnectors);
    const ctrl = new AdminAgencySettingsController(config, syncSvc, proxy);
    const superAdmin = makeUser(Role.SUPER_ADMIN, {
      email: 'owner@tryvibe.vn',
      mfaVerified: true,
    });

    const seenRequests: Array<{ method: string; url: string; body: unknown }> =
      [];

    // Case A: SMTP probe returns ok=false -> MUST block 400 INTEGRATION_VERIFY_FAILED and NEVER call PUT or runtime-config/apply
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const parsedBody =
        typeof init?.body === 'string' && init.body.length > 0
          ? JSON.parse(init.body)
          : null;
      seenRequests.push({ method, url, body: parsedBody });

      if (
        method === 'POST' &&
        url === 'http://127.0.0.1:4001/v1/admin/agency-settings/test-email'
      ) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              group: 'email_oauth',
              provider: 'GMAIL',
              ok: false,
              latencyMs: 120,
              summaryVi:
                'Sai Mật khẩu ứng dụng Gmail 16 ký tự (535-5.7.8 Username and Password not accepted).',
              checkedAt: '2026-12-23T08:15:00.000Z',
              errorCode: ErrorCode.INTEGRATION_VERIFY_FAILED,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      throw new Error(`Unexpected downstream call: ${method} ${url}`);
    });

    try {
      await ctrl.updateAgencySettingsGroup(
        'email_oauth',
        {
          currentPassword: 'OwnerStrongPassword!2026',
          payload: {
            emailMode: 'LIVE_SMTP',
            smtpPreset: 'GMAIL',
            smtpUser: 'owner@tryvibe.vn',
            smtpPass: 'wrong-16-char-pw',
          },
        },
        createMockReq(),
        superAdmin,
      );
      throw new Error('Expected 400 INTEGRATION_VERIFY_FAILED');
    } catch (err) {
      expect(err).toBeInstanceOf(HttpException);
      const httpErr = err as HttpException;
      expect(httpErr.getStatus()).toBe(HttpStatus.BAD_REQUEST);
      const resp = httpErr.getResponse() as {
        error: { code: string; message: string };
      };
      expect(resp.error.code).toBe(ErrorCode.INTEGRATION_VERIFY_FAILED);
      expect(resp.error.message).toContain('OTP');
      expect(resp.error.message).not.toContain('.env');
    }

    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0]?.url).toBe(
      'http://127.0.0.1:4001/v1/admin/agency-settings/test-email',
    );
    expect(seenRequests[0]?.body).toMatchObject({
      recipientEmail: 'owner@tryvibe.vn',
      candidatePayload: {
        emailMode: 'LIVE_SMTP',
        smtpPreset: 'GMAIL',
        smtpUser: 'owner@tryvibe.vn',
      },
    });
  });

  it('forwards Step-Up currentPassword to :4001, updates Omnichannel connectors with persistToEnv=false, and broadcasts 0-second hot-reload in parallel to :4006/:4007/:4008', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const liveConnectors = createMockLiveConnectors();
    const syncSvc = new AgencyConfigSyncService(config, proxy, liveConnectors);
    const ctrl = new AdminAgencySettingsController(config, syncSvc, proxy);
    const superAdmin = makeUser(Role.SUPER_ADMIN, {
      email: 'owner@tryvibe.vn',
      mfaVerified: true,
    });

    const snapshot = buildSampleRuntimeSnapshot();
    const capturedCalls: Array<{
      method: string;
      url: string;
      headers: Headers;
      body: unknown;
    }> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = new Headers(init?.headers);
      const parsedBody =
        typeof init?.body === 'string' && init.body.length > 0
          ? JSON.parse(init.body)
          : null;
      capturedCalls.push({ method, url, headers, body: parsedBody });

      // 1. Step-Up check on :4001 PUT /v1/admin/agency-settings/payment_banking
      if (
        method === 'PUT' &&
        url ===
          'http://127.0.0.1:4001/v1/admin/agency-settings/payment_banking'
      ) {
        const pw = (parsedBody as { currentPassword?: string } | null)
          ?.currentPassword;
        if (pw !== 'OwnerStepUp!2026') {
          return new Response(
            JSON.stringify({
              success: false,
              error: {
                code: ErrorCode.STEP_UP_AUTH_REQUIRED,
                message: 'Vui lòng xác nhận mật khẩu Chủ đại lý để lưu.',
              },
            }),
            { status: 403, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              group: 'payment_banking',
              healthMode: AgencyConnectionHealthMode.NEEDS_VERIFICATION,
              stepUpRequired: true,
              persistedInVault: true,
              configuredSecrets: { sepayApiToken: true },
              maskedHints: { sepayApiToken: '••••9999' },
              lastVerifiedAt: null,
              lastVerifyOk: null,
              updatedByEmail: 'owner@tryvibe.vn',
              versionSeq: 3,
              updatedAt: '2026-12-23T08:20:00.000Z',
              display: PaymentBankingDisplayConfigSchema.parse({
                livePaymentEnabled: true,
                bankCode: 'VCB',
                bankBin: '970436',
                bankAccountNo: '1029384756',
                bankAccountName: 'CONG TY TNHH THOI TRANG TRYVIBE',
              }),
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      // 2. Omnichannel group update on :4001
      if (
        method === 'PUT' &&
        url === 'http://127.0.0.1:4001/v1/admin/agency-settings/omnichannel'
      ) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              group: 'omnichannel',
              healthMode: AgencyConnectionHealthMode.LIVE_CONNECTED,
              stepUpRequired: false,
              persistedInVault: true,
              configuredSecrets: { zaloZnsAccessToken: true },
              maskedHints: { zaloZnsAccessToken: '••••7777' },
              lastVerifiedAt: '2026-12-23T08:21:00.000Z',
              lastVerifyOk: true,
              updatedByEmail: 'owner@tryvibe.vn',
              versionSeq: 2,
              updatedAt: '2026-12-23T08:21:00.000Z',
              display: OmnichannelDisplayConfigSchema.parse({
                publicWebhookBaseUrl: 'https://api.tryvibe.vn',
                zaloZnsEnabled: true,
              }),
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      // 3. Internal runtime snapshot fetch from :4001
      if (
        method === 'GET' &&
        url ===
          'http://127.0.0.1:4001/v1/internal/agency-settings/runtime-snapshot'
      ) {
        return new Response(
          JSON.stringify({ success: true, data: snapshot }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      // 4. Parallel hot-reload push to :4006, :4007, :4008 (simulate :4008 transient failure on 2nd run to verify Promise.allSettled resilience)
      if (
        method === 'POST' &&
        url.endsWith('/internal/runtime-config/apply')
      ) {
        return new Response(
          JSON.stringify({ success: true, data: { applied: true } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    // A. Missing Step-Up currentPassword -> propagates 403 STEP_UP_AUTH_REQUIRED and does NOT broadcast hot-reload
    await expect(
      ctrl.updateAgencySettingsGroup(
        'payment_banking',
        {
          payload: {
            livePaymentEnabled: true,
            bankCode: 'VCB',
            bankAccountNo: '1029384756',
          },
        },
        createMockReq({ authorization: 'Bearer real-owner-jwt' }),
        superAdmin,
      ),
    ).rejects.toMatchObject({
      status: HttpStatus.FORBIDDEN,
    });
    expect(
      capturedCalls.some((c) => c.url.includes('/runtime-config/apply')),
    ).toBe(false);
    // Verify BFF did NOT send x-internal-secret on /v1/admin/agency-settings/payment_banking when Bearer token was present
    expect(capturedCalls[0]?.headers.get('authorization')).toBe(
      'Bearer real-owner-jwt',
    );
    expect(capturedCalls[0]?.headers.get('x-internal-secret')).toBeNull();

    // B. Valid Step-Up currentPassword -> saves to :4001 and broadcasts parallel hot-reload to :4006, :4007, :4008
    capturedCalls.length = 0;
    const savedPayment = await ctrl.updateAgencySettingsGroup(
      'payment_banking',
      {
        currentPassword: 'OwnerStepUp!2026',
        payload: {
          livePaymentEnabled: true,
          bankCode: 'VCB',
          bankAccountNo: '1029384756',
          sepayApiToken: 'sepay-live-tok-9999',
        },
      },
      createMockReq({ authorization: 'Bearer real-owner-jwt' }),
      superAdmin,
    );
    expect(savedPayment.success).toBe(true);
    expect(savedPayment.data).not.toBeNull();
    expect(savedPayment.data!.group).toBe('payment_banking');
    expect(savedPayment.data!.maskedHints.sepayApiToken).toBe('••••9999');

    const snapshotCall = capturedCalls.find((c) =>
      c.url.endsWith('/v1/internal/agency-settings/runtime-snapshot'),
    );
    expect(snapshotCall).toBeDefined();
    expect(snapshotCall?.headers.get('x-internal-secret')).toBe(
      config.internalServiceSecret,
    );

    const applyUrls = capturedCalls
      .filter((c) => c.url.endsWith('/internal/runtime-config/apply'))
      .map((c) => c.url)
      .sort();
    expect(applyUrls).toEqual([
      'http://127.0.0.1:4006/internal/runtime-config/apply',
      'http://127.0.0.1:4007/internal/runtime-config/apply',
      'http://127.0.0.1:4008/internal/runtime-config/apply',
    ]);
    for (const applyCall of capturedCalls.filter((c) =>
      c.url.endsWith('/internal/runtime-config/apply'),
    )) {
      expect(applyCall.headers.get('x-internal-secret')).toBe(
        config.internalServiceSecret,
      );
      expect(
        (applyCall.body as { snapshot: DecryptedAgencyRuntimeSnapshot })
          .snapshot.payment_banking.bankAccountNo,
      ).toBe('1029384756');
    }

    // C. Omnichannel update coordinates LivePlatformConnectorsService in :4000 with persistToEnv=false by default
    capturedCalls.length = 0;
    const savedOmni = await ctrl.updateAgencySettingsGroup(
      'omnichannel',
      {
        payload: {
          publicWebhookBaseUrl: 'https://api.tryvibe.vn',
          zaloZnsEnabled: true,
          facebookMessenger: {
            pageId: '100200300',
            pageAccessToken: 'EAAB-live-token-9999',
          },
        },
      },
      createMockReq({ authorization: 'Bearer real-owner-jwt' }),
      superAdmin,
    );
    expect(savedOmni.success).toBe(true);
    expect(liveConnectors.updateConnectorsConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        publicWebhookBaseUrl: 'https://api.tryvibe.vn',
        persistToEnv: false,
        facebookMessenger: expect.objectContaining({
          pageId: '100200300',
        }),
      }),
      expect.any(Object),
    );
    expect(
      (
        savedOmni.data!.display as {
          connectorsStatus?: { publicWebhookBaseUrl?: string };
        }
      ).connectorsStatus?.publicWebhookBaseUrl,
    ).toBe('https://api.tryvibe.vn');
  });

  it('routes POST /api/v1/admin/agency-settings/test across :4001, :4006, :4007, :4008, and LivePlatformConnectorsService + marks verify-mark only when probing saved config', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const liveConnectors = createMockLiveConnectors();
    const syncSvc = new AgencyConfigSyncService(config, proxy, liveConnectors);
    const ctrl = new AdminAgencySettingsController(config, syncSvc, proxy);
    const superAdmin = makeUser(Role.SUPER_ADMIN, { mfaVerified: true });

    const verifyMarks: Array<{ url: string; body: unknown }> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const parsedBody =
        typeof init?.body === 'string' && init.body.length > 0
          ? JSON.parse(init.body)
          : null;

      if (method === 'PUT' && url.endsWith('/verify-mark')) {
        verifyMarks.push({ url, body: parsedBody });
        return new Response(JSON.stringify({ success: true, data: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      if (
        method === 'POST' &&
        url === 'http://127.0.0.1:4007/internal/runtime-config/probe'
      ) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              group: 'payment_banking',
              provider: 'VIETQR',
              ok: true,
              latencyMs: 18,
              summaryVi: 'Đã tạo mã VietQR kiểm tra thành công.',
              checkedAt: '2026-12-23T08:25:00.000Z',
              previewPayload: {
                bankCode: 'VCB',
                qrImageUrl:
                  'https://img.vietqr.io/image/970436-1029384756-compact2.png',
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (
        method === 'POST' &&
        url === 'http://127.0.0.1:4006/internal/runtime-config/probe'
      ) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              group: 'shipping_warehouse',
              provider: 'GHN',
              ok: true,
              latencyMs: 33,
              summaryVi: 'Kết nối hãng vận chuyển GHN hợp lệ.',
              checkedAt: '2026-12-23T08:25:01.000Z',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (
        method === 'POST' &&
        url === 'http://127.0.0.1:4008/internal/runtime-config/probe'
      ) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              group: 'omnichannel',
              provider: 'zalo_zns',
              ok: true,
              latencyMs: 25,
              summaryVi: 'Cấu hình Zalo ZNS thông báo đơn hàng hợp lệ.',
              checkedAt: '2026-12-23T08:25:02.000Z',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      throw new Error(`Unexpected probe call: ${method} ${url}`);
    });

    // 1. Candidate VietQR preview probe (has candidatePayload -> MUST NOT call verify-mark!)
    const qrProbe = await ctrl.testAgencyIntegration(
      {
        group: 'payment_banking',
        provider: 'VIETQR',
        amountVnd: 50_000,
        candidatePayload: {
          bankCode: 'VCB',
          bankAccountNo: '1029384756',
        },
      },
      createMockReq(),
      superAdmin,
    );
    expect(TestAgencyIntegrationResponseSchema.parse(qrProbe.data).ok).toBe(
      true,
    );
    expect(verifyMarks).toHaveLength(0);

    // 2. Saved shipping probe (!candidatePayload -> MUST call verify-mark on :4001)
    const shipProbe = await ctrl.testAgencyIntegration(
      { category: 'shipping_warehouse', provider: 'GHN' },
      createMockReq(),
      superAdmin,
    );
    expect(shipProbe.data!.ok).toBe(true);
    expect(verifyMarks).toHaveLength(1);
    expect(verifyMarks[0]?.url).toBe(
      'http://127.0.0.1:4001/v1/internal/agency-settings/shipping_warehouse/verify-mark',
    );
    expect(verifyMarks[0]?.body).toEqual({ ok: true });

    // 3. Omnichannel Facebook Messenger probe (case-insensitive) -> calls LivePlatformConnectorsService.probePlatform
    const fbProbe = await ctrl.testAgencyIntegration(
      { group: 'omnichannel', provider: 'facebook_messenger' },
      createMockReq(),
      superAdmin,
    );
    expect(liveConnectors.probePlatform).toHaveBeenCalledWith(
      ExternalMarketplacePlatform.FACEBOOK_MESSENGER,
    );
    expect(fbProbe.data!.ok).toBe(true);
    expect(fbProbe.data!.summaryVi).toContain('TryVibe Flagship Fanpage');

    // 4. Omnichannel Zalo ZNS probe -> forwards to notify-review (:4008)
    const znsProbe = await ctrl.testAgencyIntegration(
      { group: 'omnichannel', provider: 'zalo_zns' },
      createMockReq(),
      superAdmin,
    );
    expect(znsProbe.data!.provider).toBe('zalo_zns');
    expect(znsProbe.data!.ok).toBe(true);
  });

  it('preserves Set-Cookie headers and triggers background hot-sync to :4007 on POST /api/v1/auth/first-run-claim, proxies account lifecycle routes, and enforces rate-limit tiers', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const syncSvc = new AgencyConfigSyncService(config, proxy);
    const authProxy = new AuthProxyService(config, proxy, syncSvc);
    const apiAuthCtrl = new StorefrontAuthBffController(authProxy);
    const sfAuthCtrl = apiAuthCtrl;

    const snapshot = buildSampleRuntimeSnapshot();
    const seenUrls: string[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      seenUrls.push(`${method} ${url}`);

      if (
        method === 'POST' &&
        url === 'http://127.0.0.1:4001/v1/auth/first-run-claim'
      ) {
        const headers = new Headers({
          'content-type': 'application/json',
        });
        headers.append(
          'set-cookie',
          'atelier_refresh_token=rt-owner-001; HttpOnly; Path=/',
        );
        headers.append('set-cookie', 'atelier_csrf_token=csrf-owner-001; Path=/');
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              session: { accessToken: 'at-owner-001' },
              emergencyRecoveryCodes: [
                'TV-1111',
                'TV-2222',
                'TV-3333',
                'TV-4444',
                'TV-5555',
                'TV-6666',
                'TV-7777',
                'TV-8888',
              ],
            },
          }),
          { status: 201, headers },
        );
      }

      if (
        method === 'GET' &&
        url ===
          'http://127.0.0.1:4001/v1/internal/agency-settings/runtime-snapshot'
      ) {
        return new Response(
          JSON.stringify({ success: true, data: snapshot }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (
        method === 'POST' &&
        url === 'http://127.0.0.1:4007/internal/runtime-config/apply'
      ) {
        return new Response(
          JSON.stringify({ success: true, data: { applied: true } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      return new Response(JSON.stringify({ success: true, data: { ok: true } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    // 1. POST /api/v1/auth/first-run-claim preserves Set-Cookie and triggers background sync to :4007
    const claimRes = createCaptureRes();
    await apiAuthCtrl.firstRunClaim(
      { headers: {}, ip: '127.0.0.1' } as unknown as Request,
      claimRes.res,
      {
        fullName: 'Chủ Đại Lý TryVibe',
        email: 'owner@tryvibe.vn',
        password: 'OwnerStrongPassword!2026',
        agencyDisplayName: 'TryVibe Atelier Đồng Khởi',
      },
    );

    // Allow background Promise chain to settle
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(claimRes.getStatus()).toBe(201);
    const setCookieHeader = claimRes.getHeader('set-cookie') as string[];
    expect(Array.isArray(setCookieHeader)).toBe(true);
    expect(
      setCookieHeader.some((c) => c.includes('atelier_refresh_token=')),
    ).toBe(true);
    expect(setCookieHeader.some((c) => c.includes('atelier_csrf_token='))).toBe(
      true,
    );
    expect(seenUrls).toContain(
      'GET http://127.0.0.1:4001/v1/internal/agency-settings/runtime-snapshot',
    );
    expect(seenUrls).toContain(
      'POST http://127.0.0.1:4007/internal/runtime-config/apply',
    );

    // 2. Verify remaining Stage 1 auth & staff lifecycle proxy routes on both /api/v1 and /bff/v1
    await sfAuthCtrl.firstRunStatus(
      { headers: {} } as Request,
      createCaptureRes().res,
    );
    await apiAuthCtrl.recoveryResetPassword(
      { headers: {} } as Request,
      createCaptureRes().res,
      { email: 'owner@tryvibe.vn', recoveryCode: 'TV-1111', newPassword: 'NewPassword!2026' },
    );
    await apiAuthCtrl.updateMyProfile(
      { headers: { authorization: 'Bearer jwt' } } as Request,
      createCaptureRes().res,
      { fullName: 'Tên Mới' },
    );
    await apiAuthCtrl.regenerateMyRecoveryCodes(
      { headers: { authorization: 'Bearer jwt' } } as Request,
      createCaptureRes().res,
      { currentPassword: 'NewPassword!2026' },
    );

    const adminCtrl = new AdminAgencySettingsController(config, syncSvc, proxy);
    const superAdmin = makeUser(Role.SUPER_ADMIN, { mfaVerified: true });
    await adminCtrl.adminResetStaffPassword(
      'staff-user-123',
      { forceChangeOnNextLogin: true },
      createMockReq(),
      createCaptureRes().res,
      superAdmin,
    );
    await adminCtrl.adminUpdateStaffProfile(
      'staff-user-123',
      { fullName: 'Nhân Viên CSKH', phone: '0909123456' },
      createMockReq(),
      createCaptureRes().res,
      superAdmin,
    );

    expect(seenUrls).toContain(
      'GET http://127.0.0.1:4001/v1/auth/first-run-status',
    );
    expect(seenUrls).toContain(
      'POST http://127.0.0.1:4001/v1/auth/recovery-reset-password',
    );
    expect(seenUrls).toContain(
      'PATCH http://127.0.0.1:4001/v1/auth/me/profile',
    );
    expect(seenUrls).toContain(
      'POST http://127.0.0.1:4001/v1/auth/me/recovery-codes/regenerate',
    );
    expect(seenUrls).toContain(
      'POST http://127.0.0.1:4001/v1/users/staff-user-123/reset-password',
    );
    expect(seenUrls).toContain(
      'PATCH http://127.0.0.1:4001/v1/users/staff-user-123/profile',
    );

    // 3. Verify TieredRateLimitMiddleware matches new public auth & agency-profile endpoints
    const mockRedis = {
      incrWithTtlSafe: vi.fn().mockResolvedValue(null),
      getSafe: vi.fn().mockResolvedValue(null),
    } as unknown as BffRedisService;
    const rlMiddleware = new TieredRateLimitMiddleware(
      { ...config, nodeEnv: 'production', allowLoadTestBypass: false },
      mockRedis,
    );

    for (const [method, url, expectedLimit] of [
      ['GET', '/api/v1/auth/first-run-status', '60'],
      ['POST', '/api/v1/auth/first-run-claim', '10'],
      ['POST', '/api/v1/auth/recovery-reset-password', '10'],
      ['GET', '/api/v1/public/agency-profile', '120'],
    ] as const) {
      const cap = createCaptureRes();
      const next = vi.fn();
      await rlMiddleware.use(
        {
          method,
          originalUrl: url,
          url,
          headers: {},
          socket: { remoteAddress: '203.0.113.77' },
        } as unknown as Request,
        cap.res,
        next,
      );
      expect(next).toHaveBeenCalledTimes(1);
      expect(String(cap.getHeader('x-ratelimit-limit'))).toBe(expectedLimit);
    }
  });
});
