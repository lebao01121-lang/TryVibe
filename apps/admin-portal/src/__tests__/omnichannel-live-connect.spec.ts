import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { LoyaltyTier, Permission, Role, UserStatus } from '@atelier/contracts';
import { clearAdminSession, setAdminSession } from '@/lib/api-client';
import {
  OMNICHANNEL_LIVE_PLATFORM_TABS,
  PLATFORM_CREDENTIAL_FIELDS,
  buildOmnichannelEnvPlaceholderVi,
  buildUpdateOmnichannelConnectorsPayload,
  computeCanonicalOmnichannelWebhookUrl,
  createEmptyOmnichannelLiveFormState,
  detectEffectivePublicWebhookBaseUrl,
  fetchAdminOmnichannelConnectors,
  formatOmnichannelProbeBannerVi,
  maskOmnichannelAccountIdVi,
  normalizeOmnichannelConnectorsResponse,
  normalizeOmnichannelProbeResponse,
  probeAdminOmnichannelConnector,
  resolveConnectorFieldHint,
  resolveExternalSessionLiveOriginBadge,
  resolveOmnichannelPlatformStatusVi,
  startAdminOmnichannelOAuth,
  syncAdminPlatformMarketplaceOrders,
  updateAdminOmnichannelConnectors,
} from '@/components/tabs/chatbot/OmnichannelLiveConnectModal';

describe('Omnichannel 4-Card Hub & Zero-.env AES-256-GCM Vault Slide-Over Drawer (:3001)', () => {
  it('defaults to AES-256-GCM DB Vault (persistToVault: true, persistToEnv: false) and omits blank or masked •••• inputs', () => {
    const emptyForm = createEmptyOmnichannelLiveFormState('   ');
    const minimalPayload = buildUpdateOmnichannelConnectorsPayload(emptyForm);

    assert.deepEqual(minimalPayload, {
      persistToVault: true,
      persistToEnv: false,
    });
    assert.equal('publicWebhookBaseUrl' in minimalPayload, false);
    assert.equal('facebookMessenger' in minimalPayload, false);
    assert.equal('zaloOa' in minimalPayload, false);
    assert.equal('shopeeShop' in minimalPayload, false);
    assert.equal('tiktokShop' in minimalPayload, false);

    // Partial update: admin rotates Meta Page Access Token + Shopee Partner Key, leaves masked or blank inputs untouched
    const partialForm = createEmptyOmnichannelLiveFormState(
      'https://api.tryvibe.vn///',
    );
    partialForm.facebookMessenger.pageAccessToken = '  EAAB_NEW_LIVE_TOKEN  ';
    partialForm.facebookMessenger.appSecret = '••••c402'; // masked -> MUST be omitted
    partialForm.facebookMessenger.verifyToken = ''; // blank -> MUST be omitted
    partialForm.shopeeShop.partnerKey = 'shpk_live_991122';
    partialForm.shopeeShop.accessToken = '   '; // blank -> MUST be omitted

    const partialPayload = buildUpdateOmnichannelConnectorsPayload(partialForm);
    assert.deepEqual(partialPayload, {
      publicWebhookBaseUrl: 'https://api.tryvibe.vn',
      persistToVault: true,
      persistToEnv: false,
      facebookMessenger: {
        pageAccessToken: 'EAAB_NEW_LIVE_TOKEN',
      },
      shopeeShop: {
        partnerKey: 'shpk_live_991122',
      },
    });
    assert.equal('zaloOa' in partialPayload, false);
    assert.equal('tiktokShop' in partialPayload, false);
  });

  it('auto-detects public HTTPS Webhook domain from Vault or active HTTPS tunnel origin and normalizes 4 platform callback URLs', () => {
    const fromVault = detectEffectivePublicWebhookBaseUrl(
      'https://api.tryvibe.vn/',
      'http://localhost:3001',
    );
    assert.equal(fromVault.baseUrl, 'https://api.tryvibe.vn');
    assert.equal(fromVault.isHttpsPublic, true);

    const fromDevTunnel = detectEffectivePublicWebhookBaseUrl(
      '',
      'https://tryvibe-3001.asse.devtunnels.ms/',
    );
    assert.equal(
      fromDevTunnel.baseUrl,
      'https://tryvibe-3001.asse.devtunnels.ms',
    );
    assert.equal(fromDevTunnel.isHttpsPublic, true);

    const fromLocalhost = detectEffectivePublicWebhookBaseUrl(
      '',
      'http://localhost:3001',
    );
    assert.equal(fromLocalhost.isHttpsPublic, false);

    assert.equal(
      computeCanonicalOmnichannelWebhookUrl(
        'https://api.tryvibe.vn/',
        'facebook-messenger',
      ),
      'https://api.tryvibe.vn/api/v1/webhooks/omnichannel/facebook-messenger',
    );
    assert.equal(
      computeCanonicalOmnichannelWebhookUrl(
        'https://tryvibe-3001.asse.devtunnels.ms///',
        'zalo-oa',
      ),
      'https://tryvibe-3001.asse.devtunnels.ms/api/v1/webhooks/omnichannel/zalo-oa',
    );
    assert.equal(
      computeCanonicalOmnichannelWebhookUrl('https://api.tryvibe.vn', 'shopee'),
      'https://api.tryvibe.vn/api/v1/webhooks/omnichannel/shopee',
    );
    assert.equal(
      computeCanonicalOmnichannelWebhookUrl(
        'https://api.tryvibe.vn',
        'tiktok-shop',
      ),
      'https://api.tryvibe.vn/api/v1/webhooks/omnichannel/tiktok-shop',
    );
  });

  it('normalizes Vault connector payloads, 3-state Vietnamese connection badges, account masking, and masked field hints', () => {
    const enveloped = {
      success: true,
      data: {
        publicWebhookBaseUrl: 'https://api.tryvibe.vn/',
        persistedInVault: true,
        platforms: [
          {
            platform: 'FACEBOOK_MESSENGER',
            routeSlug: 'facebook-messenger',
            mode: 'LIVE_API',
            inboundReady: true,
            outboundReady: true,
            webhookCallbackUrl:
              'https://api.tryvibe.vn/api/v1/webhooks/omnichannel/facebook-messenger',
            verifyTokenConfigured: true,
            verifyTokenHint: '••••99a1',
            missingEnvKeys: [],
            configuredFields: {
              pageId: true,
              pageAccessToken: true,
              appSecret: true,
            },
            maskedHints: {
              pageAccessToken: 'EAAB••••9x2Z',
              appSecret: '8f1a••••c402',
            },
            connectedAccountId: '108294719283',
            connectedAccountName: 'TryVibe Fashion Store Official',
            tokenExpiresAt: '2026-12-30T08:00:00.000Z',
            apiBaseUrl: 'https://graph.facebook.com/v21.0',
            lastLiveInboundAt: '2026-12-28T02:00:00.000Z',
            lastLiveOutboundAt: '2026-12-28T02:01:00.000Z',
            lastProbeResult: {
              ok: true,
              checkedAt: '2026-12-28T02:02:00.000Z',
              accountId: '108294719283',
              accountName: 'TryVibe Fashion Store Official',
              latencyMs: 138,
              error: null,
            },
          },
          {
            platform: 'SHOPEE_SHOP',
            routeSlug: 'shopee',
            mode: 'UNCONFIGURED',
            inboundReady: true,
            outboundReady: false,
            webhookCallbackUrl:
              'https://api.tryvibe.vn/api/v1/webhooks/omnichannel/shopee',
            verifyTokenConfigured: false,
            verifyTokenHint: null,
            missingEnvKeys: [],
            configuredFields: { partnerId: true, partnerKey: true },
            maskedHints: { partnerKey: 'shpk••••1122' },
            apiBaseUrl: 'https://partner.shopeemobile.com',
            lastLiveInboundAt: null,
            lastLiveOutboundAt: null,
            lastProbeResult: null,
          },
        ],
      },
    };

    const normalized = normalizeOmnichannelConnectorsResponse(enveloped);
    assert.equal(normalized.publicWebhookBaseUrl, 'https://api.tryvibe.vn');
    assert.equal(normalized.persistedInVault, true);
    assert.equal(normalized.platforms.length, 4);

    const fb = normalized.platforms.find(
      (p) => p.platform === 'FACEBOOK_MESSENGER',
    );
    assert.ok(fb);
    assert.equal(
      resolveOmnichannelPlatformStatusVi(fb).labelVi,
      'Đã kết nối trực tuyến',
    );
    assert.equal(
      maskOmnichannelAccountIdVi(fb.connectedAccountId),
      '#••••9283',
    );

    const shopee = normalized.platforms.find(
      (p) => p.platform === 'SHOPEE_SHOP',
    );
    assert.ok(shopee);
    assert.equal(
      resolveOmnichannelPlatformStatusVi(shopee).labelVi,
      'Chờ hoàn tất khóa',
    );

    const tiktok = normalized.platforms.find(
      (p) => p.platform === 'TIKTOK_SHOP',
    );
    assert.equal(
      resolveOmnichannelPlatformStatusVi(tiktok).labelVi,
      'Chưa kết nối',
    );

    const tokenHint = resolveConnectorFieldHint(fb, 'pageAccessToken', [
      'pageAccessToken',
      'accessToken',
    ]);
    assert.deepEqual(tokenHint, {
      configured: true,
      maskedHint: 'EAAB••••9x2Z',
    });
    assert.equal(
      buildOmnichannelEnvPlaceholderVi({
        ...tokenHint,
        fallbackPlaceholder: 'Nhập khóa',
      }),
      'Đã lưu trong Két sắt bảo mật: EAAB••••9x2Z — để trống nếu giữ nguyên',
    );
  });

  it('formats live probe verification banners and pure Vietnamese origin badges without emojis or raw error codes', () => {
    const okProbe = normalizeOmnichannelProbeResponse({
      platform: 'ZALO_OA',
      ok: true,
      statusCode: 200,
      accountId: '4029183746501928374',
      accountName: 'TryVibe Fashion OA',
      latencyMs: 164.4,
      checkedAt: '2026-12-28T03:00:00.000Z',
      error: null,
    });
    const okBanner = formatOmnichannelProbeBannerVi(okProbe);
    assert.equal(okBanner.visible, true);
    assert.equal(okBanner.ok, true);
    assert.match(okBanner.messageVi, /TryVibe Fashion OA/);
    assert.doesNotMatch(okBanner.messageVi, /\p{Extended_Pictographic}/u);

    assert.deepEqual(
      resolveExternalSessionLiveOriginBadge({
        sourcePlatform: 'WEB_STOREFRONT',
      }),
      {
        visible: false,
        mode: null,
        label: '',
        titleVi: '',
      },
    );

    for (const platform of [
      'FACEBOOK_MESSENGER',
      'ZALO_OA',
      'SHOPEE_SHOP',
      'TIKTOK_SHOP',
    ]) {
      const liveDefault = resolveExternalSessionLiveOriginBadge({
        sourcePlatform: platform,
      });
      assert.equal(liveDefault.visible, true);
      assert.equal(liveDefault.mode, 'LIVE');
      assert.equal(liveDefault.label, 'Trực tuyến');

      const sandboxSim = resolveExternalSessionLiveOriginBadge({
        sourcePlatform: platform,
        isSandboxSimulation: true,
      });
      assert.equal(sandboxSim.visible, true);
      assert.equal(sandboxSim.mode, 'TEST');
      assert.equal(sandboxSim.label, 'Mô phỏng');
    }
  });

  it('wires Vault GET/PUT, live probe, Popup OAuth start, and marketplace order sync via adminFetch and enforces 0 raw OMNICHANNEL_* or emoji leaks', async () => {
    const originalFetch = globalThis.fetch;
    const futureExp = Math.floor(Date.now() / 1000) + 3600;
    const fakePayload = Buffer.from(
      JSON.stringify({ sub: 'admin-1', exp: futureExp }),
    ).toString('base64url');
    const fakeJwt = `eyJhbGciOiJSUzI1NiJ9.${fakePayload}.sig`;

    setAdminSession({
      accessToken: fakeJwt,
      csrfToken: 'csrf-live-omni-test',
      mfaRequired: true,
      mfaVerified: true,
      user: {
        id: '00000000-0000-4000-8000-000000000001',
        email: 'admin@tryvibe.vn',
        fullName: 'Super Admin',
        phone: null,
        status: UserStatus.ACTIVE,
        roles: [Role.SUPER_ADMIN],
        permissions: [
          Permission.CHATBOT_SESSION_READ,
          Permission.CHATBOT_SESSION_HANDOVER,
        ],
        permissionVersion: 1,
        mfaEnabled: true,
        mfaVerified: true,
        supplierId: null,
        loyaltyTier: LoyaltyTier.DIAMOND,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    });

    const recordedCalls: Array<{
      method: string;
      url: string;
      body: string | null;
    }> = [];

    try {
      globalThis.fetch = (async (
        input: RequestInfo | URL,
        init?: RequestInit,
      ) => {
        const url = typeof input === 'string' ? input : input.toString();
        const method = (init?.method ?? 'GET').toUpperCase();
        const body = typeof init?.body === 'string' ? init.body : null;
        recordedCalls.push({ method, url, body });

        if (
          method === 'GET' &&
          url.includes('/api/v1/admin/omnichannel/oauth/shopee/start')
        ) {
          return new Response(
            JSON.stringify({
              success: true,
              data: {
                platform: 'SHOPEE_SHOP',
                routeSlug: 'shopee',
                authorizationUrl:
                  'https://partner.shopeemobile.com/api/v2/shop/auth_partner?partner_id=2008419&state=signed-state',
                redirectUri:
                  'https://api.tryvibe.vn/api/v1/admin/omnichannel/oauth/shopee/callback',
                state: 'signed-state-token-12345',
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }

        if (
          method === 'POST' &&
          url.endsWith('/api/v1/admin/omnichannel/connectors/shopee/sync-orders')
        ) {
          return new Response(
            JSON.stringify({
              success: true,
              data: {
                syncedCount: 4,
                createdCount: 3,
                updatedCount: 1,
                skippedCount: 0,
                messageVi:
                  'Đã đồng bộ 4 đơn hàng Shopee về sổ đơn (3 đơn mới, 1 đơn cập nhật).',
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }

        if (
          method === 'POST' &&
          url.endsWith('/api/v1/admin/omnichannel/connectors/shopee/probe')
        ) {
          return new Response(
            JSON.stringify({
              success: true,
              data: {
                platform: 'SHOPEE_SHOP',
                ok: true,
                statusCode: 200,
                accountId: '819204712',
                accountName: 'TryVibe Official Mall',
                latencyMs: 118,
                checkedAt: '2026-12-28T03:10:00.000Z',
                error: null,
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }

        return new Response(
          JSON.stringify({
            success: true,
            data: {
              publicWebhookBaseUrl: 'https://api.tryvibe.vn',
              persistedInVault: true,
              platforms: [
                {
                  platform: 'SHOPEE_SHOP',
                  routeSlug: 'shopee',
                  mode: 'LIVE_API',
                  inboundReady: true,
                  outboundReady: true,
                  webhookCallbackUrl:
                    'https://api.tryvibe.vn/api/v1/webhooks/omnichannel/shopee',
                  verifyTokenConfigured: false,
                  verifyTokenHint: null,
                  missingEnvKeys: [],
                  configuredFields: { partnerKey: true, accessToken: true },
                  maskedHints: {
                    partnerKey: 'shpk••••1122',
                    accessToken: 'eyJh••••99aa',
                  },
                  apiBaseUrl: 'https://partner.shopeemobile.com',
                  lastLiveInboundAt: null,
                  lastLiveOutboundAt: null,
                  lastProbeResult: null,
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch;

      const getRes = await fetchAdminOmnichannelConnectors();
      assert.equal(getRes.ok, true);

      const putRes = await updateAdminOmnichannelConnectors({
        publicWebhookBaseUrl: 'https://api.tryvibe.vn',
        persistToVault: true,
        persistToEnv: false,
        shopeeShop: { partnerKey: 'shpk_live_updated' },
      });
      assert.equal(putRes.ok, true);

      const oauthRes = await startAdminOmnichannelOAuth(
        'shopee',
        'https://quan-tri.tryvibe.vn',
      );
      assert.equal(oauthRes.ok, true);
      assert.match(
        oauthRes.data?.authorizationUrl ?? '',
        /partner\.shopeemobile\.com/,
      );

      const syncRes = await syncAdminPlatformMarketplaceOrders('shopee');
      assert.equal(syncRes.ok, true);
      assert.equal(syncRes.data?.syncedCount, 4);

      const probeRes = await probeAdminOmnichannelConnector(
        'shopee',
        'SHOPEE_SHOP',
      );
      assert.equal(probeRes.ok, true);
      assert.equal(probeRes.data?.accountName, 'TryVibe Official Mall');
    } finally {
      globalThis.fetch = originalFetch;
      clearAdminSession('logout');
    }

    // Source Contract DoD: Slide-Over Drawer + 4-Card Hub + ZERO raw OMNICHANNEL_* / .env / emojis
    assert.equal(OMNICHANNEL_LIVE_PLATFORM_TABS.length, 4);
    assert.equal(
      Object.values(PLATFORM_CREDENTIAL_FIELDS).flat().length,
      24,
    );

    const specDir = dirname(fileURLToPath(import.meta.url));
    const drawerSrc = readFileSync(
      resolve(
        specDir,
        '../components/tabs/chatbot/OmnichannelLiveConnectModal.tsx',
      ),
      'utf8',
    );
    const hubSrc = readFileSync(
      resolve(specDir, '../components/tabs/AgencySettingsHubTab.tsx'),
      'utf8',
    );
    const sessionsTabSrc = readFileSync(
      resolve(specDir, '../components/tabs/ChatbotSessionsTab.tsx'),
      'utf8',
    );

    assert.doesNotMatch(drawerSrc, /Math\.random\s*\(/);
    assert.doesNotMatch(drawerSrc, /\p{Extended_Pictographic}/u);
    assert.ok(drawerSrc.includes('AdminModalShell'));
    assert.ok(drawerSrc.includes('layout="drawer"'));
    assert.ok(drawerSrc.includes('maxWidthClassName="max-w-3xl"'));
    assert.ok(drawerSrc.includes('TRYVIBE_OMNICHANNEL_OAUTH_RESULT'));
    assert.ok(
      drawerSrc.includes('Đăng nhập nhanh & Cấp quyền tự động (OAuth)'),
    );
    assert.ok(drawerSrc.includes('Kiểm tra & Lưu ngay'));
    assert.ok(drawerSrc.includes('Sao chép đường dẫn'));
    assert.ok(drawerSrc.includes('Đồng bộ đơn sàn ngay'));

    for (const forbiddenLeak of [
      'OMNICHANNEL_META_',
      'OMNICHANNEL_ZALO_',
      'OMNICHANNEL_SHOPEE_',
      'OMNICHANNEL_TIKTOK_',
      'OMNICHANNEL_PUBLIC_WEBHOOK_BASE_URL',
      'MISSING_LIVE_API_CREDENTIALS',
      '.env',
    ]) {
      assert.equal(
        drawerSrc.includes(forbiddenLeak),
        false,
        `OmnichannelLiveConnectModal.tsx must not leak "${forbiddenLeak}"`,
      );
    }

    assert.ok(hubSrc.includes('<OmnichannelLiveConnectModal'));
    assert.ok(hubSrc.includes('initialPlatform={selectedOmnichannelPlatform}'));
    assert.ok(hubSrc.includes('Kết nối / Cấu hình'));
    assert.ok(hubSrc.includes('omnichannel-hub-card-'));
    assert.equal(
      sessionsTabSrc.includes('<OmnichannelLiveConnectModal'),
      false,
    );
  });
});
