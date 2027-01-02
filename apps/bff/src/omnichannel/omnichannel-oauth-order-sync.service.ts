import * as crypto from 'node:crypto';
import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Optional,
} from '@nestjs/common';
import {
  createApiErrorResponse,
  ErrorCode,
  ExternalMarketplacePlatform,
  MirroredExternalOrderSummarySchema,
  MirrorExternalOrderRequestSchema,
  OmnichannelConnectorRouteSlug,
  OmnichannelOAuthCallbackResultSchema,
  OmnichannelOAuthStartResponseSchema,
  OrderStatus,
  PaymentMethod,
  ShippingMethod,
  SyncMarketplaceOrdersRequestSchema,
  SyncMarketplaceOrdersResponseSchema,
  type ExternalMarketplacePlatform as ExternalMarketplacePlatformValue,
  type JwtAccessPayload,
  type MirroredExternalOrderItemInput,
  type MirroredExternalOrderSummary,
  type MirrorExternalOrderRequest,
  type OmnichannelConnectorRouteSlug as OmnichannelConnectorRouteSlugValue,
  type OmnichannelOAuthCallbackResult,
  type OmnichannelOAuthStartResponse,
  type SyncMarketplaceOrdersResponse,
} from '@atelier/contracts';
import type { Request } from 'express';
import { isAllowedNonProdRemotePortalOrigin } from '../common/http-compression.middleware';
import { HttpProxyService } from '../common/http-proxy.service';
import { BffRedisService } from '../common/redis.service';
import {
  BFF_CONFIG_TOKEN,
  DEV_DEFAULT_INTERNAL_SERVICE_SECRET,
  type BffConfig,
} from '../config/env';
import {
  computeShopeeV2Sign,
  computeTikTokShop202309Sign,
  LivePlatformConnectorsService,
} from './live-platform-connectors.service';
import { OmnichannelSignatureService } from './omnichannel-signature.service';

const OAUTH_STATE_TTL_SECONDS = 600; // 10 minutes
const MAX_RAM_OAUTH_STATES = 500;

interface SignedOAuthStateEnvelope {
  p: ExternalMarketplacePlatformValue;
  n: string;
  exp: number;
}

interface StoredOAuthNonceRecord {
  codeVerifier: string;
  portalOrigin: string | null;
  redirectUri: string;
  actorId: string;
  actorEmail: string;
  expiresAtMs: number;
}

const PLATFORM_TO_SLUG: Readonly<
  Record<ExternalMarketplacePlatformValue, OmnichannelConnectorRouteSlugValue>
> = {
  [ExternalMarketplacePlatform.FACEBOOK_MESSENGER]:
    OmnichannelConnectorRouteSlug.FACEBOOK_MESSENGER,
  [ExternalMarketplacePlatform.ZALO_OA]: OmnichannelConnectorRouteSlug.ZALO_OA,
  [ExternalMarketplacePlatform.SHOPEE_SHOP]:
    OmnichannelConnectorRouteSlug.SHOPEE_SHOP,
  [ExternalMarketplacePlatform.TIKTOK_SHOP]:
    OmnichannelConnectorRouteSlug.TIKTOK_SHOP,
};

const PLATFORM_LABELS_VI: Readonly<
  Record<ExternalMarketplacePlatformValue, string>
> = {
  FACEBOOK_MESSENGER: 'Facebook Messenger',
  ZALO_OA: 'Zalo Official Account',
  SHOPEE_SHOP: 'Shopee Shop',
  TIKTOK_SHOP: 'TikTok Shop',
};

function asPlainObj(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function toNonNegInt(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : fallback;
}

function parseStrictOrigin(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function mapMarketplaceOrderStatus(rawStatus: unknown): OrderStatus {
  const s = typeof rawStatus === 'string' ? rawStatus.trim().toUpperCase() : String(rawStatus ?? '');
  if (
    s === 'UNPAID' ||
    s === '100' ||
    s === 'ON_HOLD' ||
    s === 'AWAITING_PAYMENT' ||
    s === 'PENDING'
  ) {
    return OrderStatus.AWAITING_PAYMENT;
  }
  if (
    s === 'CANCELLED' ||
    s === 'CANCELED' ||
    s === 'IN_CANCEL' ||
    s === '140'
  ) {
    return OrderStatus.CANCELLED;
  }
  if (s === 'SHIPPED' || s === 'IN_TRANSIT' || s === '121' || s === 'TO_CONFIRM_RECEIVE') {
    return OrderStatus.SHIPPED;
  }
  if (s === 'COMPLETED' || s === '130') {
    return OrderStatus.COMPLETED;
  }
  if (s === 'DELIVERED' || s === '122') {
    return OrderStatus.DELIVERED;
  }
  if (s === 'PACKING' || s === 'PROCESSED' || s === '112') {
    return OrderStatus.PACKING;
  }
  return OrderStatus.CONFIRMED;
}

function toIsoFromEpochOrString(raw: unknown): string | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    const ms = raw < 10_000_000_000 ? raw * 1000 : raw;
    return new Date(ms).toISOString();
  }
  if (typeof raw === 'string' && raw.trim()) {
    const t = raw.trim();
    if (/^\d{9,16}$/.test(t)) {
      const n = Number.parseInt(t, 10);
      return new Date(n < 10_000_000_000 ? n * 1000 : n).toISOString();
    }
    const parsed = Date.parse(t);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return null;
}

@Injectable()
export class OmnichannelOAuthAndOrderSyncService {
  private readonly ramNonces = new Map<string, StoredOAuthNonceRecord>();

  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(BffRedisService) private readonly redis: BffRedisService,
    @Inject(OmnichannelSignatureService)
    private readonly signatureService: OmnichannelSignatureService,
    @Inject(LivePlatformConnectorsService)
    private readonly connectors: LivePlatformConnectorsService,
    @Optional()
    @Inject(HttpProxyService)
    private readonly proxy?: HttpProxyService,
  ) {}

  private deriveOAuthStateKey(): Buffer {
    const secret =
      (this.config.internalServiceSecret ?? '').trim() ||
      DEV_DEFAULT_INTERNAL_SERVICE_SECRET;
    return Buffer.from(
      crypto.hkdfSync(
        'sha256',
        Buffer.from(secret, 'utf8'),
        Buffer.from('tryvibe-omni-oauth-state-v1', 'utf8'),
        Buffer.from('hmac-sha256', 'utf8'),
        32,
      ),
    );
  }

  private signStateEnvelope(env: SignedOAuthStateEnvelope): string {
    const payloadB64 = Buffer.from(JSON.stringify(env), 'utf8').toString(
      'base64url',
    );
    const sig = crypto
      .createHmac('sha256', this.deriveOAuthStateKey())
      .update(payloadB64, 'ascii')
      .digest('base64url');
    return `${payloadB64}.${sig}`;
  }

  private verifyStateEnvelope(rawState: string): SignedOAuthStateEnvelope | null {
    if (typeof rawState !== 'string' || !rawState.includes('.')) return null;
    const [payloadB64, providedSig] = rawState.trim().split('.');
    if (!payloadB64 || !providedSig) return null;
    const expectedSig = crypto
      .createHmac('sha256', this.deriveOAuthStateKey())
      .update(payloadB64, 'ascii')
      .digest('base64url');
    const bufA = Buffer.from(providedSig, 'utf8');
    const bufB = Buffer.from(expectedSig, 'utf8');
    if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
      return null;
    }
    try {
      const parsed = JSON.parse(
        Buffer.from(payloadB64, 'base64url').toString('utf8'),
      ) as SignedOAuthStateEnvelope;
      if (!parsed || typeof parsed.exp !== 'number' || parsed.exp < Date.now()) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  private isTrustedPortalOrigin(origin: string): boolean {
    const norm = origin.replace(/\/+$/, '').toLowerCase();
    const allowedConfigured = [
      ...(this.config.corsAllowedOrigins ?? []),
      this.config.storefrontUrl,
    ]
      .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      .map((v) => v.trim().replace(/\/+$/, '').toLowerCase());
    if (allowedConfigured.includes(norm)) return true;
    if (/^https?:\/\/(?:localhost|127\.0\.0\.1):(3000|3001|4000)$/.test(norm)) {
      return true;
    }
    return isAllowedNonProdRemotePortalOrigin(norm, this.config.nodeEnv);
  }

  private resolveValidatedPortalOrigin(
    req: Request,
    queryOrigin?: unknown,
  ): string | null {
    const candidates = [
      parseStrictOrigin(queryOrigin),
      parseStrictOrigin(req.headers?.origin),
      parseStrictOrigin(req.headers?.referer),
    ];
    const fwdProto = (
      Array.isArray(req.headers?.['x-forwarded-proto'])
        ? req.headers['x-forwarded-proto'][0]
        : req.headers?.['x-forwarded-proto']
    )
      ?.split(',')[0]
      ?.trim()
      .toLowerCase();
    const fwdHost = (
      Array.isArray(req.headers?.['x-forwarded-host'])
        ? req.headers['x-forwarded-host'][0]
        : req.headers?.['x-forwarded-host']
    )
      ?.split(',')[0]
      ?.trim();
    if (fwdHost && !/[\s/@\\]/.test(fwdHost)) {
      candidates.push(
        parseStrictOrigin(`${fwdProto === 'https' ? 'https' : 'http'}://${fwdHost}`),
      );
    }
    for (const c of candidates) {
      if (c && this.isTrustedPortalOrigin(c)) {
        return c;
      }
    }
    return null;
  }

  // ==========================================================================
  // 1. Popup OAuth2 Start & Callback (4 Platforms)
  // ==========================================================================

  async startPlatformOAuth(params: {
    platformSlug: string;
    query: Record<string, unknown>;
    req: Request;
    actor: JwtAccessPayload;
    correlationId: string;
  }): Promise<
    OmnichannelOAuthStartResponse & {
      authorizeUrl: string;
      callbackUrl: string;
    }
  > {
    const platform = this.signatureService.resolveExternalPlatformSlug(
      params.platformSlug,
    );
    const routeSlug = PLATFORM_TO_SLUG[platform];
    const snap = this.connectors.getInternalCredentialsSnapshot();
    const portalOrigin = this.resolveValidatedPortalOrigin(
      params.req,
      params.query.portalOrigin,
    );

    const detectedBase =
      portalOrigin && portalOrigin.startsWith('https://')
        ? portalOrigin
        : this.connectors.detectPublicWebhookBaseUrl(params.req);
    const callbackUrl = `${detectedBase.replace(/\/+$/, '')}/api/v1/admin/omnichannel/oauth/${routeSlug}/callback`;

    const nonce = crypto.randomBytes(16).toString('hex');
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto
      .createHash('sha256')
      .update(codeVerifier, 'ascii')
      .digest('base64url');
    const expMs = Date.now() + OAUTH_STATE_TTL_SECONDS * 1000;
    const expiresAt = new Date(expMs).toISOString();

    const state = this.signStateEnvelope({
      p: platform,
      n: nonce,
      exp: expMs,
    });

    const throwMissingAppId = (fieldLabelVi: string): never => {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          `Vui lòng nhập và lưu ${fieldLabelVi} của kênh ${PLATFORM_LABELS_VI[platform]} trong ngăn Cấu hình trước khi bấm Kết nối nhanh OAuth.`,
          { platform, routeSlug, setupRequired: true },
          { correlationId: params.correlationId, service: this.config.serviceName },
        ),
        HttpStatus.BAD_REQUEST,
      );
    };

    let authorizationUrl = '';
    switch (platform) {
      case ExternalMarketplacePlatform.FACEBOOK_MESSENGER: {
        const appId = snap.facebookMessenger.appId.trim();
        if (!appId) throwMissingAppId('Mã ứng dụng (App ID)');
        const ver = snap.facebookMessenger.graphApiVersion || 'v21.0';
        const u = new URL(`https://www.facebook.com/${ver}/dialog/oauth`);
        u.searchParams.set('client_id', appId);
        u.searchParams.set('redirect_uri', callbackUrl);
        u.searchParams.set('state', state);
        u.searchParams.set('response_type', 'code');
        u.searchParams.set(
          'scope',
          'pages_show_list,pages_messaging,pages_manage_metadata',
        );
        authorizationUrl = u.toString();
        break;
      }
      case ExternalMarketplacePlatform.ZALO_OA: {
        const appId = snap.zaloOa.appId.trim();
        if (!appId) throwMissingAppId('Mã ứng dụng Zalo (App ID)');
        const u = new URL('https://oauth.zaloapp.com/v4/oa/permission');
        u.searchParams.set('app_id', appId);
        u.searchParams.set('redirect_uri', callbackUrl);
        u.searchParams.set('state', state);
        u.searchParams.set('code_challenge', codeChallenge);
        authorizationUrl = u.toString();
        break;
      }
      case ExternalMarketplacePlatform.SHOPEE_SHOP: {
        const partnerId = snap.shopeeShop.partnerId.trim();
        const partnerKey = snap.shopeeShop.partnerKey.trim();
        if (!partnerId) throwMissingAppId('Mã đối tác Shopee (Partner ID)');
        if (!partnerKey) {
          throwMissingAppId('Khóa bí mật đối tác Shopee (Partner Key)');
        }
        const apiPath = '/api/v2/shop/auth_partner';
        const ts = Math.floor(Date.now() / 1000);
        const sign = crypto
          .createHmac('sha256', Buffer.from(partnerKey, 'utf8'))
          .update(`${partnerId}${apiPath}${ts}`, 'utf8')
          .digest('hex');
        const baseUrls = this.connectors.getPlatformApiBaseUrls();
        const redirectWithState = `${callbackUrl}?state=${encodeURIComponent(state)}`;
        authorizationUrl = `${baseUrls.shopeeBaseUrl}${apiPath}?partner_id=${encodeURIComponent(partnerId)}&timestamp=${ts}&sign=${sign}&redirect=${encodeURIComponent(redirectWithState)}`;
        break;
      }
      case ExternalMarketplacePlatform.TIKTOK_SHOP: {
        const appKey = snap.tiktokShop.appKey.trim();
        if (!appKey) throwMissingAppId('Mã ứng dụng TikTok Shop (App Key)');
        const u = new URL('https://services.tiktokshop.com/open/authorize');
        u.searchParams.set('service_id', appKey);
        u.searchParams.set('state', state);
        u.searchParams.set('redirect_uri', callbackUrl);
        authorizationUrl = u.toString();
        break;
      }
    }

    const noncePayload: StoredOAuthNonceRecord = {
      codeVerifier,
      portalOrigin,
      redirectUri: callbackUrl,
      actorId: params.actor.sub,
      actorEmail: params.actor.email,
      expiresAtMs: expMs,
    };
    if (this.ramNonces.size >= MAX_RAM_OAUTH_STATES) {
      const oldest = this.ramNonces.keys().next().value;
      if (oldest) this.ramNonces.delete(oldest);
    }
    this.ramNonces.set(nonce, noncePayload);
    await this.redis
      .setSafe(
        `omni:oauth:state:${nonce}`,
        JSON.stringify(noncePayload),
        OAUTH_STATE_TTL_SECONDS,
      )
      .catch(() => false);

    const parsed = OmnichannelOAuthStartResponseSchema.parse({
      platform,
      routeSlug,
      authorizationUrl,
      state,
      redirectUri: callbackUrl,
      expiresAt,
    });

    return {
      ...parsed,
      authorizeUrl: parsed.authorizationUrl,
      callbackUrl: parsed.redirectUri,
    };
  }

  private async consumeNonceRecord(
    nonce: string,
  ): Promise<StoredOAuthNonceRecord | null> {
    const redisKey = `omni:oauth:state:${nonce}`;
    const raw = await this.redis.getSafe(redisKey).catch(() => null);
    await this.redis.delSafe(redisKey).catch(() => undefined);
    const ram = this.ramNonces.get(nonce) ?? null;
    this.ramNonces.delete(nonce);

    if (raw) {
      try {
        const parsed = JSON.parse(raw) as StoredOAuthNonceRecord;
        if (parsed.expiresAtMs >= Date.now()) return parsed;
      } catch {
        // Fall through to RAM
      }
    }
    if (ram && ram.expiresAtMs >= Date.now()) {
      return ram;
    }
    return null;
  }

  async handlePlatformOAuthCallback(params: {
    platformSlug: string;
    query: Record<string, unknown>;
    correlationId: string;
  }): Promise<{
    result: OmnichannelOAuthCallbackResult;
    portalOrigin: string | null;
    html: string;
  }> {
    const platform = this.signatureService.resolveExternalPlatformSlug(
      params.platformSlug,
    );
    const routeSlug = PLATFORM_TO_SLUG[platform];
    const labelVi = PLATFORM_LABELS_VI[platform];
    const rawState =
      typeof params.query.state === 'string' ? params.query.state.trim() : '';
    const stateEnv = this.verifyStateEnvelope(rawState);

    const finish = (
      partial: Omit<OmnichannelOAuthCallbackResult, 'platform' | 'routeSlug'>,
      origin: string | null,
    ) => {
      const result = OmnichannelOAuthCallbackResultSchema.parse({
        platform,
        routeSlug,
        ...partial,
      });
      return {
        result,
        portalOrigin: origin,
        html: this.renderOAuthPopupResultHtml(result, origin),
      };
    };

    if (!stateEnv || stateEnv.p !== platform) {
      return finish(
        {
          ok: false,
          connectedAccountId: null,
          connectedAccountName: null,
          oauthConnectedAt: null,
          tokenExpiresAt: null,
          messageVi: `Phiên ủy quyền ${labelVi} không hợp lệ hoặc đã hết hạn (quá 10 phút). Vui lòng thử lại.`,
          error: 'OAUTH_STATE_INVALID',
        },
        null,
      );
    }

    const nonceRec = await this.consumeNonceRecord(stateEnv.n);
    if (!nonceRec) {
      return finish(
        {
          ok: false,
          connectedAccountId: null,
          connectedAccountName: null,
          oauthConnectedAt: null,
          tokenExpiresAt: null,
          messageVi: `Phiên ủy quyền ${labelVi} đã được sử dụng hoặc hết hạn. Vui lòng khởi tạo lại từ Trung tâm Cài đặt Đại lý.`,
          error: 'OAUTH_STATE_REPLAYED',
        },
        null,
      );
    }
    const portalOrigin =
      nonceRec.portalOrigin && this.isTrustedPortalOrigin(nonceRec.portalOrigin)
        ? nonceRec.portalOrigin
        : null;

    const rawErr =
      typeof params.query.error === 'string' ? params.query.error.trim() : '';
    if (rawErr) {
      return finish(
        {
          ok: false,
          connectedAccountId: null,
          connectedAccountName: null,
          oauthConnectedAt: null,
          tokenExpiresAt: null,
          messageVi: `Quá trình cấp quyền trên ${labelVi} đã bị hủy hoặc từ chối.`,
          error: 'OAUTH_ACCESS_DENIED',
        },
        portalOrigin,
      );
    }

    const code =
      typeof params.query.code === 'string' ? params.query.code.trim() : '';
    if (!code) {
      return finish(
        {
          ok: false,
          connectedAccountId: null,
          connectedAccountName: null,
          oauthConnectedAt: null,
          tokenExpiresAt: null,
          messageVi: `Không nhận được mã ủy quyền từ ${labelVi}. Vui lòng thử lại.`,
          error: 'OAUTH_MISSING_CODE',
        },
        portalOrigin,
      );
    }

    const snap = this.connectors.getInternalCredentialsSnapshot();
    const baseUrls = this.connectors.getPlatformApiBaseUrls();
    const nowIso = new Date().toISOString();

    if (platform === ExternalMarketplacePlatform.FACEBOOK_MESSENGER) {
      const fb = snap.facebookMessenger;
      if (!fb.appId || !fb.appSecret) {
        return finish(
          {
            ok: false,
            connectedAccountId: null,
            connectedAccountName: null,
            oauthConnectedAt: null,
            tokenExpiresAt: null,
            messageVi:
              'Vui lòng lưu Mã ứng dụng và Khóa bí mật ứng dụng Facebook trước khi hoàn tất kết nối.',
            error: 'MISSING_APP_CREDENTIALS',
          },
          portalOrigin,
        );
      }
      const ver = fb.graphApiVersion || 'v21.0';
      const tokenQs = new URLSearchParams({
        client_id: fb.appId,
        client_secret: fb.appSecret,
        redirect_uri: nonceRec.redirectUri,
        code,
      }).toString();
      const shortRes = await this.connectors.performAllowedPlatformFetch({
        url: `${baseUrls.metaGraphBaseUrl}/${ver}/oauth/access_token?${tokenQs}`,
        method: 'GET',
        headers: { Accept: 'application/json' },
        secretsToScrub: [fb.appSecret, code],
      });
      const shortUserToken =
        shortRes.networkOk && typeof shortRes.json?.access_token === 'string'
          ? shortRes.json.access_token.trim()
          : '';
      if (!shortUserToken) {
        return finish(
          {
            ok: false,
            connectedAccountId: null,
            connectedAccountName: null,
            oauthConnectedAt: null,
            tokenExpiresAt: null,
            messageVi: 'Không thể đổi mã ủy quyền Facebook Messenger. Vui lòng kiểm tra Khóa bí mật ứng dụng.',
            error: 'TOKEN_EXCHANGE_FAILED',
          },
          portalOrigin,
        );
      }

      // Exchange for 60-day long-lived token & resolve Fanpage token
      const exchangeQs = new URLSearchParams({
        grant_type: 'fb_exchange_token',
        client_id: fb.appId,
        client_secret: fb.appSecret,
        fb_exchange_token: shortUserToken,
      }).toString();
      const longRes = await this.connectors.performAllowedPlatformFetch({
        url: `${baseUrls.metaGraphBaseUrl}/${ver}/oauth/access_token?${exchangeQs}`,
        method: 'GET',
        headers: { Accept: 'application/json' },
        secretsToScrub: [fb.appSecret, shortUserToken],
      });
      const userAccessToken =
        longRes.networkOk && typeof longRes.json?.access_token === 'string'
          ? longRes.json.access_token.trim()
          : shortUserToken;
      const expiresIn = Math.max(
        3600,
        Number(
          (longRes.networkOk ? longRes.json?.expires_in : undefined) ??
            (shortRes.networkOk ? shortRes.json?.expires_in : undefined) ??
            5_184_000,
        ),
      );
      const tokenExpiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();

      const pagesRes = await this.connectors.performAllowedPlatformFetch({
        url: `${baseUrls.metaGraphBaseUrl}/${ver}/me/accounts?fields=id,name,access_token`,
        method: 'GET',
        headers: {
          Authorization: `Bearer ${userAccessToken}`,
          Accept: 'application/json',
        },
        secretsToScrub: [userAccessToken, fb.appSecret],
      });
      const pages =
        pagesRes.networkOk && Array.isArray(pagesRes.json?.data)
          ? (pagesRes.json.data as unknown[])
          : [];
      const chosenPage =
        pages
          .map((p) => asPlainObj(p))
          .find((p) => p && (!fb.pageId || String(p.id) === fb.pageId)) ??
        asPlainObj(pages[0]);

      const pageId =
        chosenPage?.id !== undefined ? String(chosenPage.id) : fb.pageId || null;
      const pageName =
        typeof chosenPage?.name === 'string'
          ? chosenPage.name
          : fb.connectedAccountName;
      const pageAccessToken =
        typeof chosenPage?.access_token === 'string' &&
        chosenPage.access_token.trim()
          ? chosenPage.access_token.trim()
          : userAccessToken;

      await this.connectors.updateConnectorsConfig(
        {
          persistToEnv: false,
          persistToVault: true,
          facebookMessenger: {
            enabled: true,
            ...(pageId ? { pageId } : {}),
            pageAccessToken,
            accessToken: userAccessToken,
            tokenExpiresAt,
            connectedAccountName: pageName ?? null,
            oauthConnectedAt: nowIso,
          },
        },
        {
          correlationId: params.correlationId,
          actorId: nonceRec.actorId,
          actorEmail: nonceRec.actorEmail,
        },
      );

      return finish(
        {
          ok: true,
          connectedAccountId: pageId,
          connectedAccountName: pageName ?? null,
          oauthConnectedAt: nowIso,
          tokenExpiresAt,
          messageVi: `Đã kết nối thành công ${labelVi}${pageName ? ` (${pageName})` : ''}.`,
          error: null,
        },
        portalOrigin,
      );
    }

    if (platform === ExternalMarketplacePlatform.ZALO_OA) {
      const z = snap.zaloOa;
      if (!z.appId || !z.appSecret) {
        return finish(
          {
            ok: false,
            connectedAccountId: null,
            connectedAccountName: null,
            oauthConnectedAt: null,
            tokenExpiresAt: null,
            messageVi:
              'Vui lòng lưu Mã ứng dụng và Khóa bí mật ứng dụng Zalo OA trước khi hoàn tất kết nối.',
            error: 'MISSING_APP_CREDENTIALS',
          },
          portalOrigin,
        );
      }
      const body = new URLSearchParams({
        code,
        app_id: z.appId,
        grant_type: 'authorization_code',
        code_verifier: nonceRec.codeVerifier,
      }).toString();
      const tokRes = await this.connectors.performAllowedPlatformFetch({
        url: `${baseUrls.zaloOauthBaseUrl}/v4/oa/access_token`,
        method: 'POST',
        headers: {
          secret_key: z.appSecret,
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body,
        secretsToScrub: [z.appSecret, code],
      });
      const accessToken =
        tokRes.networkOk && typeof tokRes.json?.access_token === 'string'
          ? tokRes.json.access_token.trim()
          : '';
      const refreshToken =
        tokRes.networkOk && typeof tokRes.json?.refresh_token === 'string'
          ? tokRes.json.refresh_token.trim()
          : '';
      if (!accessToken) {
        return finish(
          {
            ok: false,
            connectedAccountId: null,
            connectedAccountName: null,
            oauthConnectedAt: null,
            tokenExpiresAt: null,
            messageVi: 'Không thể đổi mã ủy quyền Zalo Official Account. Vui lòng thử lại.',
            error: 'TOKEN_EXCHANGE_FAILED',
          },
          portalOrigin,
        );
      }
      const expiresIn = Math.max(
        3600,
        Number((tokRes.networkOk ? tokRes.json?.expires_in : undefined) ?? 90_000),
      );
      const tokenExpiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();
      const queryOaId =
        typeof params.query.oa_id === 'string' ? params.query.oa_id.trim() : '';

      const oaRes = await this.connectors.performAllowedPlatformFetch({
        url: `${baseUrls.zaloOpenApiBaseUrl}/v2.0/oa/getoa`,
        method: 'GET',
        headers: { access_token: accessToken, Accept: 'application/json' },
        secretsToScrub: [accessToken],
      });
      const oaData = oaRes.networkOk ? asPlainObj(oaRes.json?.data) : null;
      const oaId =
        (oaData?.oa_id !== undefined ? String(oaData.oa_id) : '') ||
        queryOaId ||
        z.oaId ||
        null;
      const oaName =
        typeof oaData?.name === 'string' ? oaData.name : z.connectedAccountName;

      await this.connectors.updateConnectorsConfig(
        {
          persistToEnv: false,
          persistToVault: true,
          zaloOa: {
            enabled: true,
            ...(oaId ? { oaId } : {}),
            accessToken,
            ...(refreshToken ? { refreshToken } : {}),
            tokenExpiresAt,
            connectedAccountName: oaName ?? null,
            oauthConnectedAt: nowIso,
          },
        },
        {
          correlationId: params.correlationId,
          actorId: nonceRec.actorId,
          actorEmail: nonceRec.actorEmail,
        },
      );

      return finish(
        {
          ok: true,
          connectedAccountId: oaId,
          connectedAccountName: oaName ?? null,
          oauthConnectedAt: nowIso,
          tokenExpiresAt,
          messageVi: `Đã kết nối thành công ${labelVi}${oaName ? ` (${oaName})` : ''}.`,
          error: null,
        },
        portalOrigin,
      );
    }

    if (platform === ExternalMarketplacePlatform.SHOPEE_SHOP) {
      const shp = snap.shopeeShop;
      const shopId =
        (typeof params.query.shop_id === 'string' && params.query.shop_id.trim()) ||
        shp.shopId;
      if (!shp.partnerId || !shp.partnerKey || !shopId) {
        return finish(
          {
            ok: false,
            connectedAccountId: null,
            connectedAccountName: null,
            oauthConnectedAt: null,
            tokenExpiresAt: null,
            messageVi:
              'Thiếu Mã đối tác, Khóa bí mật hoặc Mã gian hàng Shopee để hoàn tất ủy quyền.',
            error: 'MISSING_APP_CREDENTIALS',
          },
          portalOrigin,
        );
      }
      const apiPath = '/api/v2/auth/token/get';
      const ts = Math.floor(Date.now() / 1000);
      const sign = crypto
        .createHmac('sha256', Buffer.from(shp.partnerKey, 'utf8'))
        .update(`${shp.partnerId}${apiPath}${ts}`, 'utf8')
        .digest('hex');
      const tokRes = await this.connectors.performAllowedPlatformFetch({
        url: `${baseUrls.shopeeBaseUrl}${apiPath}?partner_id=${encodeURIComponent(shp.partnerId)}&timestamp=${ts}&sign=${sign}`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          code,
          partner_id: /^\d+$/.test(shp.partnerId)
            ? Number(shp.partnerId)
            : shp.partnerId,
          shop_id: /^\d+$/.test(shopId) ? Number(shopId) : shopId,
        }),
        secretsToScrub: [shp.partnerKey, code],
      });
      const accessToken =
        tokRes.networkOk && typeof tokRes.json?.access_token === 'string'
          ? tokRes.json.access_token.trim()
          : '';
      const refreshToken =
        tokRes.networkOk && typeof tokRes.json?.refresh_token === 'string'
          ? tokRes.json.refresh_token.trim()
          : '';
      if (!accessToken) {
        return finish(
          {
            ok: false,
            connectedAccountId: null,
            connectedAccountName: null,
            oauthConnectedAt: null,
            tokenExpiresAt: null,
            messageVi: 'Không thể đổi mã ủy quyền Shopee Shop. Vui lòng thử lại.',
            error: 'TOKEN_EXCHANGE_FAILED',
          },
          portalOrigin,
        );
      }
      const expireIn = Math.max(
        300,
        Number((tokRes.networkOk ? tokRes.json?.expire_in : undefined) ?? 14_400),
      );
      const tokenExpiresAt = new Date(Date.now() + expireIn * 1000).toISOString();

      await this.connectors.updateConnectorsConfig(
        {
          persistToEnv: false,
          persistToVault: true,
          shopeeShop: {
            enabled: true,
            shopId,
            accessToken,
            ...(refreshToken ? { refreshToken } : {}),
            tokenExpiresAt,
            oauthConnectedAt: nowIso,
          },
        },
        {
          correlationId: params.correlationId,
          actorId: nonceRec.actorId,
          actorEmail: nonceRec.actorEmail,
        },
      );
      const probe = await this.connectors.probePlatformConnection(
        ExternalMarketplacePlatform.SHOPEE_SHOP,
      );

      return finish(
        {
          ok: true,
          connectedAccountId: shopId,
          connectedAccountName: probe.accountName ?? null,
          oauthConnectedAt: nowIso,
          tokenExpiresAt,
          messageVi: `Đã kết nối thành công ${labelVi}${probe.accountName ? ` (${probe.accountName})` : ''}.`,
          error: null,
        },
        portalOrigin,
      );
    }

    // TIKTOK_SHOP
    const tts = snap.tiktokShop;
    if (!tts.appKey || !tts.appSecret) {
      return finish(
        {
          ok: false,
          connectedAccountId: null,
          connectedAccountName: null,
          oauthConnectedAt: null,
          tokenExpiresAt: null,
          messageVi:
            'Vui lòng lưu Mã ứng dụng và Khóa bí mật TikTok Shop trước khi hoàn tất kết nối.',
          error: 'MISSING_APP_CREDENTIALS',
        },
        portalOrigin,
      );
    }
    const qs = new URLSearchParams({
      app_key: tts.appKey,
      app_secret: tts.appSecret,
      auth_code: code,
      grant_type: 'authorized_code',
    }).toString();
    const tokRes = await this.connectors.performAllowedPlatformFetch({
      url: `${baseUrls.tiktokBaseUrl}/api/v2/token/get?${qs}`,
      method: 'GET',
      headers: { Accept: 'application/json' },
      secretsToScrub: [tts.appSecret, code],
    });
    const dataObj = tokRes.networkOk
      ? (asPlainObj(tokRes.json?.data) ?? tokRes.json)
      : null;
    const accessToken =
      typeof dataObj?.access_token === 'string'
        ? dataObj.access_token.trim()
        : '';
    const refreshToken =
      typeof dataObj?.refresh_token === 'string'
        ? dataObj.refresh_token.trim()
        : '';
    if (!accessToken) {
      return finish(
        {
          ok: false,
          connectedAccountId: null,
          connectedAccountName: null,
          oauthConnectedAt: null,
          tokenExpiresAt: null,
          messageVi: 'Không thể đổi mã ủy quyền TikTok Shop. Vui lòng thử lại.',
          error: 'TOKEN_EXCHANGE_FAILED',
        },
        portalOrigin,
      );
    }
    const rawExp = Number(dataObj?.access_token_expire_in ?? 0);
    const expMs =
      rawExp > 1_000_000_000
        ? rawExp * 1000
        : Date.now() + Math.max(3600, rawExp || 86_400) * 1000;
    const tokenExpiresAt = new Date(expMs).toISOString();

    // Resolve authorized shop cipher & name
    const shopsPath = '/authorization/202309/shops';
    const ts = String(Math.floor(Date.now() / 1000));
    const shopsQuery = { app_key: tts.appKey, timestamp: ts };
    const shopsSign = computeTikTokShop202309Sign(
      tts.appSecret,
      shopsPath,
      shopsQuery,
      '',
    );
    const shopsRes = await this.connectors.performAllowedPlatformFetch({
      url: `${baseUrls.tiktokBaseUrl}${shopsPath}?app_key=${encodeURIComponent(tts.appKey)}&timestamp=${ts}&sign=${shopsSign}`,
      method: 'GET',
      headers: { 'x-tts-access-token': accessToken, Accept: 'application/json' },
      secretsToScrub: [tts.appSecret, accessToken],
    });
    const shopsData = shopsRes.networkOk ? asPlainObj(shopsRes.json?.data) : null;
    const firstShop = Array.isArray(shopsData?.shops)
      ? asPlainObj(shopsData.shops[0])
      : null;
    const shopCipher =
      (typeof firstShop?.cipher === 'string' && firstShop.cipher.trim()) ||
      tts.shopCipher ||
      '';
    const shopId =
      firstShop?.id !== undefined && firstShop?.id !== null
        ? String(firstShop.id)
        : tts.shopId || null;
    const shopName =
      typeof firstShop?.name === 'string'
        ? firstShop.name
        : typeof dataObj?.seller_name === 'string'
          ? dataObj.seller_name
          : tts.connectedAccountName;

    await this.connectors.updateConnectorsConfig(
      {
        persistToEnv: false,
        persistToVault: true,
        tiktokShop: {
          enabled: true,
          ...(shopId ? { shopId } : {}),
          ...(shopCipher ? { shopCipher } : {}),
          accessToken,
          ...(refreshToken ? { refreshToken } : {}),
          tokenExpiresAt,
          connectedAccountName: shopName ?? null,
          oauthConnectedAt: nowIso,
        },
      },
      {
        correlationId: params.correlationId,
        actorId: nonceRec.actorId,
        actorEmail: nonceRec.actorEmail,
      },
    );

    return finish(
      {
        ok: true,
        connectedAccountId: shopId ?? (shopCipher || null),
        connectedAccountName: shopName ?? null,
        oauthConnectedAt: nowIso,
        tokenExpiresAt,
        messageVi: `Đã kết nối thành công ${labelVi}${shopName ? ` (${shopName})` : ''}.`,
        error: null,
      },
      portalOrigin,
    );
  }

  renderOAuthPopupResultHtml(
    result: OmnichannelOAuthCallbackResult,
    validatedPortalOrigin: string | null,
  ): string {
    const payloadJson = JSON.stringify({
      type: 'TRYVIBE_OMNICHANNEL_OAUTH_RESULT',
      ok: result.ok,
      platform: result.platform,
      routeSlug: result.routeSlug,
      connectedAccountId: result.connectedAccountId,
      connectedAccountName: result.connectedAccountName,
      tokenExpiresAt: result.tokenExpiresAt,
      messageVi: result.messageVi,
    })
      .replace(/</g, '\\u003c')
      .replace(/>/g, '\\u003e')
      .replace(/&/g, '\\u0026');

    const originJson = JSON.stringify(validatedPortalOrigin).replace(
      /</g,
      '\\u003c',
    );
    const escapedText = result.messageVi
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');

    return `<!doctype html>
<html lang="vi">
<head><meta charset="utf-8"><title>Kết nối Đa Kênh TryVibe</title></head>
<body style="font-family:system-ui,sans-serif;padding:24px;text-align:center;color:#1C1410;background:#FBF7EF">
  <p>${escapedText}</p>
  <script>
    (function(){
      var msg = ${payloadJson};
      var targetOrigin = ${originJson};
      try {
        if (window.opener && !window.opener.closed && typeof targetOrigin === 'string' && targetOrigin.length > 0) {
          window.opener.postMessage(msg, targetOrigin);
        }
      } catch (e) {}
      setTimeout(function(){ window.close(); }, 120);
    })();
  </script>
</body>
</html>`;
  }

  // ==========================================================================
  // 2. Marketplace Order Webhook Auto-Mirror & Manual Live Order Sync
  // ==========================================================================

  private isMarketplaceOrderWebhook(
    platform: ExternalMarketplacePlatformValue,
    root: Record<string, unknown>,
  ): boolean {
    const data = asPlainObj(root.data) ?? root;
    const hasChatConv = Boolean(data.conversation_id || data.message_id);
    if (hasChatConv) return false;

    if (platform === ExternalMarketplacePlatform.SHOPEE_SHOP) {
      return Boolean(
        Number(root.code) === 3 ||
          String(root.event ?? '').toLowerCase() === 'order_status_push' ||
          typeof data.ordersn === 'string' ||
          typeof data.order_sn === 'string',
      );
    }
    if (platform === ExternalMarketplacePlatform.TIKTOK_SHOP) {
      const typeStr = String(root.type ?? '').toUpperCase();
      return Boolean(
        Number(root.type) === 1 ||
          typeStr === 'ORDER_STATUS_CHANGE' ||
          typeof data.order_id === 'string',
      );
    }
    return false;
  }

  private normalizeShopeeOrderRecord(
    ord: Record<string, unknown>,
  ): MirrorExternalOrderRequest | null {
    const externalOrderSn = String(
      ord.order_sn ?? ord.ordersn ?? ord.externalOrderSn ?? '',
    ).trim();
    if (externalOrderSn.length < 3) return null;

    const rawItems = Array.isArray(ord.item_list)
      ? ord.item_list
      : Array.isArray(ord.items)
        ? ord.items
        : [];
    const items: MirroredExternalOrderItemInput[] = [];
    for (const rawIt of rawItems) {
      const it = asPlainObj(rawIt);
      if (!it) continue;
      const shopeeItemId =
        it.item_id !== undefined && it.item_id !== null
          ? String(it.item_id)
          : typeof it.shopeeItemId === 'string'
            ? it.shopeeItemId
            : null;
      const shopeeModelId =
        it.model_id !== undefined && it.model_id !== null && String(it.model_id) !== '0'
          ? String(it.model_id)
          : typeof it.shopeeModelId === 'string'
            ? it.shopeeModelId
            : null;
      const skuCode = String(
        it.model_sku ||
          it.item_sku ||
          it.skuCode ||
          (shopeeItemId ? `SHP-ITEM-${shopeeItemId}` : 'SHP-SKU'),
      )
        .trim()
        .slice(0, 64);
      const modelName = String(it.model_name ?? '').trim();
      const [parsedColor, parsedSize] = modelName.includes(',')
        ? modelName.split(',').map((s) => s.trim())
        : [modelName, ''];
      const unitPriceVnd = toNonNegInt(
        it.model_discounted_price ??
          it.model_original_price ??
          it.unitPriceVnd ??
          0,
      );
      const qty = Math.max(
        1,
        toNonNegInt(it.model_quantity_purchased ?? it.qty ?? it.quantity ?? 1, 1),
      );
      const imgInfo = asPlainObj(it.image_info);
      const imageUrl =
        typeof imgInfo?.image_url === 'string'
          ? imgInfo.image_url
          : typeof it.imageUrl === 'string'
            ? it.imageUrl
            : null;

      items.push({
        skuCode,
        shopeeItemId,
        shopeeModelId,
        productName: String(it.item_name ?? it.productName ?? 'Sản phẩm Shopee')
          .trim()
          .slice(0, 255),
        colorName: (String(it.colorName ?? parsedColor).trim() || 'Tiêu chuẩn').slice(0, 64),
        sizeCode: (String(it.sizeCode ?? parsedSize).trim() || 'FREESIZE').slice(0, 32),
        imageUrl,
        unitPriceVnd,
        allocatedDiscountVnd: toNonNegInt(it.allocatedDiscountVnd, 0),
        qty,
      });
    }
    if (items.length === 0) return null;

    const computedSubtotal = items.reduce((s, i) => s + i.unitPriceVnd * i.qty, 0);
    const subtotalVnd = toNonNegInt(ord.subtotalVnd ?? computedSubtotal, computedSubtotal);
    const shippingFeeVnd = toNonNegInt(
      ord.actual_shipping_fee ?? ord.estimated_shipping_fee ?? ord.shippingFeeVnd ?? 0,
    );
    const voucherDiscountVnd = toNonNegInt(
      ord.voucher_from_seller ?? ord.seller_discount ?? ord.voucherDiscountVnd ?? 0,
    );
    const platformFeeVnd = toNonNegInt(
      ord.commission_fee ??
        ord.service_fee ??
        ord.platform_fee_vnd ??
        ord.platformFeeVnd ??
        0,
    );
    const grandTotalVnd = toNonNegInt(
      ord.total_amount ??
        ord.grandTotalVnd ??
        Math.max(0, subtotalVnd + shippingFeeVnd - voucherDiscountVnd),
    );
    const addr = asPlainObj(ord.recipient_address ?? ord.shippingAddress);
    const creatorHandle =
      typeof ord.creator_username === 'string'
        ? ord.creator_username.trim()
        : typeof ord.affiliate_username === 'string'
          ? ord.affiliate_username.trim()
          : typeof ord.externalCreatorHandle === 'string'
            ? ord.externalCreatorHandle.trim()
            : null;
    const affiliateCode =
      typeof ord.affiliate_code === 'string'
        ? ord.affiliate_code.trim()
        : typeof ord.affiliateCode === 'string'
          ? ord.affiliateCode.trim()
          : null;
    const status = mapMarketplaceOrderStatus(ord.order_status ?? ord.status);

    return MirrorExternalOrderRequestSchema.parse({
      orderChannel: ExternalMarketplacePlatform.SHOPEE_SHOP,
      externalOrderSn,
      status,
      paymentMethod:
        String(ord.payment_method ?? '').toUpperCase().includes('COD') || ord.cod === true
          ? PaymentMethod.COD
          : PaymentMethod.VIETQR,
      shippingMethod: ShippingMethod.GHN,
      subtotalVnd,
      shippingFeeVnd,
      voucherDiscountVnd,
      platformFeeVnd,
      grandTotalVnd,
      externalCreatorHandle: creatorHandle || null,
      affiliateCode: affiliateCode || null,
      paidAt: toIsoFromEpochOrString(ord.pay_time ?? ord.paidAt),
      deliveredAt:
        status === OrderStatus.DELIVERED || status === OrderStatus.COMPLETED
          ? (toIsoFromEpochOrString(ord.delivered_at ?? ord.update_time ?? ord.deliveredAt) ??
            new Date().toISOString())
          : null,
      ...(addr
        ? {
            shippingAddress: {
              ...(typeof addr.name === 'string' && addr.name.trim()
                ? { recipientName: addr.name.trim() }
                : {}),
              ...(typeof addr.phone === 'string' && addr.phone.trim()
                ? { phone: addr.phone.trim() }
                : {}),
              ...(typeof addr.state === 'string' && addr.state.trim()
                ? { provinceName: addr.state.trim() }
                : {}),
              ...(typeof addr.city === 'string' && addr.city.trim()
                ? { districtName: addr.city.trim() }
                : {}),
              ...(typeof addr.town === 'string' && addr.town.trim()
                ? { wardName: addr.town.trim() }
                : {}),
              ...(typeof addr.full_address === 'string' && addr.full_address.trim()
                ? { streetLine: addr.full_address.trim() }
                : {}),
            },
          }
        : {}),
      items,
      externalMetadata: {
        platformFeeVnd,
        ...(creatorHandle ? { externalCreatorHandle: creatorHandle } : {}),
      },
    });
  }

  private normalizeTiktokOrderRecord(
    ord: Record<string, unknown>,
  ): MirrorExternalOrderRequest | null {
    const externalOrderSn = String(
      ord.id ?? ord.order_id ?? ord.externalOrderSn ?? '',
    ).trim();
    if (externalOrderSn.length < 3) return null;

    const rawItems = Array.isArray(ord.line_items)
      ? ord.line_items
      : Array.isArray(ord.item_list)
        ? ord.item_list
        : Array.isArray(ord.items)
          ? ord.items
          : [];

    const grouped = new Map<string, MirroredExternalOrderItemInput>();
    for (const rawIt of rawItems) {
      const it = asPlainObj(rawIt);
      if (!it) continue;
      const tiktokShopProductId =
        it.product_id !== undefined && it.product_id !== null
          ? String(it.product_id)
          : typeof it.tiktokShopProductId === 'string'
            ? it.tiktokShopProductId
            : null;
      const tiktokShopSkuId =
        it.sku_id !== undefined && it.sku_id !== null
          ? String(it.sku_id)
          : typeof it.tiktokShopSkuId === 'string'
            ? it.tiktokShopSkuId
            : null;
      const skuCode = String(
        it.seller_sku ||
          it.sku_code ||
          it.skuCode ||
          (tiktokShopSkuId ? `TTS-SKU-${tiktokShopSkuId}` : 'TTS-SKU'),
      )
        .trim()
        .slice(0, 64);
      const skuName = String(it.sku_name ?? '').trim();
      const [parsedColor, parsedSize] = skuName.includes(',')
        ? skuName.split(',').map((s) => s.trim())
        : [skuName, ''];
      const unitPriceVnd = toNonNegInt(
        it.sale_price ?? it.original_price ?? it.unitPriceVnd ?? 0,
      );
      const qty = Math.max(1, toNonNegInt(it.quantity ?? it.qty ?? 1, 1));
      const key = `${skuCode}::${tiktokShopSkuId ?? ''}`;
      const existing = grouped.get(key);
      if (existing) {
        existing.qty += qty;
      } else {
        grouped.set(key, {
          skuCode,
          tiktokShopProductId,
          tiktokShopSkuId,
          productName: String(
            it.product_name ?? it.productName ?? 'Sản phẩm TikTok Shop',
          )
            .trim()
            .slice(0, 255),
          colorName: (String(it.colorName ?? parsedColor).trim() || 'Tiêu chuẩn').slice(0, 64),
          sizeCode: (String(it.sizeCode ?? parsedSize).trim() || 'FREESIZE').slice(0, 32),
          imageUrl:
            typeof it.sku_image === 'string'
              ? it.sku_image
              : typeof it.imageUrl === 'string'
                ? it.imageUrl
                : null,
          unitPriceVnd,
          allocatedDiscountVnd: toNonNegInt(
            it.seller_discount ?? it.allocatedDiscountVnd ?? 0,
          ),
          qty,
        });
      }
    }
    const items = Array.from(grouped.values());
    if (items.length === 0) return null;

    const pay = asPlainObj(ord.payment) ?? {};
    const computedSubtotal = items.reduce((s, i) => s + i.unitPriceVnd * i.qty, 0);
    const subtotalVnd = toNonNegInt(
      pay.sub_total ?? pay.original_total_product_price ?? ord.subtotalVnd ?? computedSubtotal,
      computedSubtotal,
    );
    const shippingFeeVnd = toNonNegInt(pay.shipping_fee ?? ord.shippingFeeVnd ?? 0);
    const voucherDiscountVnd = toNonNegInt(
      pay.seller_discount ?? ord.voucherDiscountVnd ?? 0,
    );
    const platformFeeVnd = toNonNegInt(
      pay.platform_commission ??
        pay.transaction_fee ??
        ord.platform_fee_vnd ??
        ord.platformFeeVnd ??
        0,
    );
    const grandTotalVnd = toNonNegInt(
      pay.total_amount ??
        ord.grandTotalVnd ??
        Math.max(0, subtotalVnd + shippingFeeVnd - voucherDiscountVnd),
    );
    const creatorHandle =
      typeof ord.creator_username === 'string'
        ? ord.creator_username.trim()
        : typeof ord.creator_handle === 'string'
          ? ord.creator_handle.trim()
          : typeof ord.externalCreatorHandle === 'string'
            ? ord.externalCreatorHandle.trim()
            : null;
    const affiliateCode =
      typeof ord.affiliate_code === 'string'
        ? ord.affiliate_code.trim()
        : typeof ord.affiliateCode === 'string'
          ? ord.affiliateCode.trim()
          : null;
    const status = mapMarketplaceOrderStatus(ord.status ?? ord.order_status);

    return MirrorExternalOrderRequestSchema.parse({
      orderChannel: ExternalMarketplacePlatform.TIKTOK_SHOP,
      externalOrderSn,
      status,
      paymentMethod:
        ord.is_cod === true ||
        String(ord.payment_method_name ?? '').toUpperCase().includes('COD')
          ? PaymentMethod.COD
          : PaymentMethod.VIETQR,
      shippingMethod: ShippingMethod.GHN,
      subtotalVnd,
      shippingFeeVnd,
      voucherDiscountVnd,
      platformFeeVnd,
      grandTotalVnd,
      externalCreatorHandle: creatorHandle || null,
      affiliateCode: affiliateCode || null,
      paidAt: toIsoFromEpochOrString(ord.paid_time ?? ord.paidAt),
      deliveredAt:
        status === OrderStatus.DELIVERED || status === OrderStatus.COMPLETED
          ? (toIsoFromEpochOrString(
              ord.delivery_time ?? ord.update_time ?? ord.deliveredAt,
            ) ?? new Date().toISOString())
          : null,
      items,
      externalMetadata: {
        platformFeeVnd,
        ...(creatorHandle ? { externalCreatorHandle: creatorHandle } : {}),
      },
    });
  }

  private async fetchShopeeOrderDetailsBySnList(
    orderSnList: readonly string[],
  ): Promise<Record<string, unknown>[]> {
    if (orderSnList.length === 0) return [];
    await this.connectors.ensureFreshPlatformToken(
      ExternalMarketplacePlatform.SHOPEE_SHOP,
    );
    const snap = this.connectors.getInternalCredentialsSnapshot();
    const shp = snap.shopeeShop;
    if (!shp.partnerId || !shp.partnerKey || !shp.shopId || !shp.accessToken) {
      return [];
    }
    const apiPath = '/api/v2/order/get_order_detail';
    const ts = Math.floor(Date.now() / 1000);
    const sign = computeShopeeV2Sign(
      shp.partnerKey,
      shp.partnerId,
      apiPath,
      ts,
      shp.accessToken,
      shp.shopId,
    );
    const qs = new URLSearchParams({
      partner_id: shp.partnerId,
      timestamp: String(ts),
      access_token: shp.accessToken,
      shop_id: shp.shopId,
      sign,
      order_sn_list: orderSnList.slice(0, 50).join(','),
      response_optional_fields:
        'item_list,recipient_address,pay_time,total_amount,actual_shipping_fee,payment_method,buyer_username',
    }).toString();
    const baseUrls = this.connectors.getPlatformApiBaseUrls();
    const res = await this.connectors.performAllowedPlatformFetch({
      url: `${baseUrls.shopeeBaseUrl}${apiPath}?${qs}`,
      method: 'GET',
      headers: { Accept: 'application/json' },
      secretsToScrub: [shp.partnerKey, shp.accessToken],
    });
    if (!res.networkOk || res.statusCode < 200 || res.statusCode >= 300) {
      return [];
    }
    const respObj = asPlainObj(res.json?.response) ?? res.json;
    const list = Array.isArray(respObj?.order_list) ? respObj.order_list : [];
    return list
      .map((entry) => asPlainObj(entry))
      .filter((entry): entry is Record<string, unknown> => entry !== null);
  }

  private async fetchTiktokOrderDetailsByIds(
    ids: readonly string[],
  ): Promise<Record<string, unknown>[]> {
    if (ids.length === 0) return [];
    await this.connectors.ensureFreshPlatformToken(
      ExternalMarketplacePlatform.TIKTOK_SHOP,
    );
    const snap = this.connectors.getInternalCredentialsSnapshot();
    const tts = snap.tiktokShop;
    if (!tts.appKey || !tts.appSecret || !tts.shopCipher || !tts.accessToken) {
      return [];
    }
    const apiPath = '/order/202309/orders';
    const ts = String(Math.floor(Date.now() / 1000));
    const query: Record<string, string> = {
      app_key: tts.appKey,
      ids: ids.slice(0, 50).join(','),
      shop_cipher: tts.shopCipher,
      timestamp: ts,
    };
    const sign = computeTikTokShop202309Sign(tts.appSecret, apiPath, query, '');
    const qs = new URLSearchParams({ ...query, sign }).toString();
    const baseUrls = this.connectors.getPlatformApiBaseUrls();
    const res = await this.connectors.performAllowedPlatformFetch({
      url: `${baseUrls.tiktokBaseUrl}${apiPath}?${qs}`,
      method: 'GET',
      headers: { 'x-tts-access-token': tts.accessToken, Accept: 'application/json' },
      secretsToScrub: [tts.appSecret, tts.accessToken, tts.shopCipher],
    });
    if (!res.networkOk || res.statusCode < 200 || res.statusCode >= 300) {
      return [];
    }
    const dataObj = asPlainObj(res.json?.data) ?? res.json;
    const list = Array.isArray(dataObj?.orders) ? dataObj.orders : [];
    return list
      .map((entry) => asPlainObj(entry))
      .filter((entry): entry is Record<string, unknown> => entry !== null);
  }

  private async forwardMirrorOrderToOrderService(
    payload: MirrorExternalOrderRequest,
    correlationId: string,
  ): Promise<MirroredExternalOrderSummary | null> {
    if (!this.proxy) return null;
    const orderBase = (
      this.config.orderRmaServiceUrl ||
      this.config.upstreams?.orderRmaUrl ||
      'http://127.0.0.1:4006'
    ).replace(/\/+$/, '');
    const res = await this.proxy.request({
      method: 'POST',
      url: `${orderBase}/internal/orders/mirror-external`,
      body: payload,
      correlationId,
      timeoutMs: 10_000,
      extraHeaders: {
        'x-internal-secret': this.config.internalServiceSecret,
      },
    });
    if (!res?.ok) return null;
    const root = asPlainObj(res.body);
    const data = asPlainObj(root?.data) ?? root;
    const parsed = MirroredExternalOrderSummarySchema.safeParse(data);
    return parsed.success ? parsed.data : null;
  }

  async tryHandleOrderWebhookPayload(params: {
    platform: ExternalMarketplacePlatformValue;
    parsedJson: unknown;
    correlationId: string;
  }): Promise<{
    handledAsOrderWebhook: boolean;
    mirroredOrders: MirroredExternalOrderSummary[];
  }> {
    const root = asPlainObj(params.parsedJson);
    if (!root || !this.isMarketplaceOrderWebhook(params.platform, root)) {
      return { handledAsOrderWebhook: false, mirroredOrders: [] };
    }

    const data = asPlainObj(root.data) ?? root;
    const normalizedPayloads: MirrorExternalOrderRequest[] = [];

    if (params.platform === ExternalMarketplacePlatform.SHOPEE_SHOP) {
      const direct = this.normalizeShopeeOrderRecord(data);
      if (direct) {
        normalizedPayloads.push(direct);
      } else {
        const sn = String(data.ordersn ?? data.order_sn ?? '').trim();
        if (sn) {
          const details = await this.fetchShopeeOrderDetailsBySnList([sn]);
          for (const d of details) {
            const norm = this.normalizeShopeeOrderRecord(d);
            if (norm) normalizedPayloads.push(norm);
          }
        }
      }
    } else if (params.platform === ExternalMarketplacePlatform.TIKTOK_SHOP) {
      const direct = this.normalizeTiktokOrderRecord(data);
      if (direct) {
        normalizedPayloads.push(direct);
      } else {
        const orderId = String(data.order_id ?? data.id ?? '').trim();
        if (orderId) {
          const details = await this.fetchTiktokOrderDetailsByIds([orderId]);
          for (const d of details) {
            const norm = this.normalizeTiktokOrderRecord(d);
            if (norm) normalizedPayloads.push(norm);
          }
        }
      }
    }

    const mirroredOrders: MirroredExternalOrderSummary[] = [];
    for (const payload of normalizedPayloads) {
      const summary = await this.forwardMirrorOrderToOrderService(
        payload,
        params.correlationId,
      );
      if (summary) mirroredOrders.push(summary);
    }

    return { handledAsOrderWebhook: true, mirroredOrders };
  }

  async syncMarketplaceOrders(params: {
    platformSlug?: string;
    rawBody?: unknown;
    correlationId: string;
  }): Promise<SyncMarketplaceOrdersResponse & { messageVi: string }> {
    const parsedReq = SyncMarketplaceOrdersRequestSchema.safeParse(
      params.rawBody ?? {},
    );
    const reqData = parsedReq.success
      ? parsedReq.data
      : { sinceHours: 72, limitPerPlatform: 50 };

    const targetPlatforms: ExternalMarketplacePlatformValue[] = params.platformSlug
      ? [this.signatureService.resolveExternalPlatformSlug(params.platformSlug)]
      : (reqData.platforms ?? [
          ExternalMarketplacePlatform.SHOPEE_SHOP,
          ExternalMarketplacePlatform.TIKTOK_SHOP,
        ]);

    const byPlatform: SyncMarketplaceOrdersResponse['byPlatform'] = [];
    const orders: MirroredExternalOrderSummary[] = [];
    let createdCount = 0;
    let updatedCount = 0;
    let skippedCount = 0;

    const nowSec = Math.floor(Date.now() / 1000);
    const fromSec = nowSec - reqData.sinceHours * 3600;

    for (const platform of targetPlatforms) {
      await this.connectors.ensureFreshPlatformToken(platform);
      const snap = this.connectors.getInternalCredentialsSnapshot();
      const baseUrls = this.connectors.getPlatformApiBaseUrls();

      if (platform === ExternalMarketplacePlatform.SHOPEE_SHOP) {
        const shp = snap.shopeeShop;
        if (!shp.partnerId || !shp.partnerKey || !shp.shopId || !shp.accessToken) {
          byPlatform.push({
            platform,
            attempted: false,
            ok: false,
            fetchedCount: 0,
            createdCount: 0,
            updatedCount: 0,
            skippedCount: 0,
            error:
              'Chưa kết nối tài khoản Shopee Shop trong Trung tâm Cài đặt Đại lý. Vui lòng hoàn tất kết nối trước khi đồng bộ đơn hàng.',
          });
          continue;
        }

        const listPath = '/api/v2/order/get_order_list';
        const ts = Math.floor(Date.now() / 1000);
        const sign = computeShopeeV2Sign(
          shp.partnerKey,
          shp.partnerId,
          listPath,
          ts,
          shp.accessToken,
          shp.shopId,
        );
        const qs = new URLSearchParams({
          partner_id: shp.partnerId,
          timestamp: String(ts),
          access_token: shp.accessToken,
          shop_id: shp.shopId,
          sign,
          time_range_field: 'update_time',
          time_from: String(Math.max(fromSec, nowSec - 14 * 86_400)),
          time_to: String(nowSec),
          page_size: String(Math.min(50, reqData.limitPerPlatform)),
        }).toString();

        const listRes = await this.connectors.performAllowedPlatformFetch({
          url: `${baseUrls.shopeeBaseUrl}${listPath}?${qs}`,
          method: 'GET',
          headers: { Accept: 'application/json' },
          secretsToScrub: [shp.partnerKey, shp.accessToken],
        });

        if (!listRes.networkOk || listRes.statusCode < 200 || listRes.statusCode >= 300) {
          byPlatform.push({
            platform,
            attempted: true,
            ok: false,
            fetchedCount: 0,
            createdCount: 0,
            updatedCount: 0,
            skippedCount: 0,
            error: 'Không thể tải danh sách đơn hàng từ Shopee Shop lúc này.',
          });
          continue;
        }

        const respObj = asPlainObj(listRes.json?.response) ?? listRes.json;
        const rawOrderList = Array.isArray(respObj?.order_list)
          ? respObj.order_list
          : [];
        const snList = rawOrderList
          .map((o) => String(asPlainObj(o)?.order_sn ?? '').trim())
          .filter(Boolean);

        const details =
          snList.length > 0
            ? await this.fetchShopeeOrderDetailsBySnList(snList)
            : [];
        let pCreated = 0;
        let pUpdated = 0;
        let pSkipped = 0;

        for (const detail of details) {
          const norm = this.normalizeShopeeOrderRecord(detail);
          if (!norm) {
            pSkipped += 1;
            continue;
          }
          const summary = await this.forwardMirrorOrderToOrderService(
            norm,
            params.correlationId,
          );
          if (!summary) {
            pSkipped += 1;
            continue;
          }
          orders.push(summary);
          if (summary.wasCreated) pCreated += 1;
          else pUpdated += 1;
        }

        createdCount += pCreated;
        updatedCount += pUpdated;
        skippedCount += pSkipped;
        byPlatform.push({
          platform,
          attempted: true,
          ok: true,
          fetchedCount: details.length,
          createdCount: pCreated,
          updatedCount: pUpdated,
          skippedCount: pSkipped,
          error: null,
        });
        continue;
      }

      if (platform === ExternalMarketplacePlatform.TIKTOK_SHOP) {
        const tts = snap.tiktokShop;
        if (!tts.appKey || !tts.appSecret || !tts.shopCipher || !tts.accessToken) {
          byPlatform.push({
            platform,
            attempted: false,
            ok: false,
            fetchedCount: 0,
            createdCount: 0,
            updatedCount: 0,
            skippedCount: 0,
            error:
              'Chưa kết nối tài khoản TikTok Shop trong Trung tâm Cài đặt Đại lý. Vui lòng hoàn tất kết nối trước khi đồng bộ đơn hàng.',
          });
          continue;
        }

        const searchPath = '/order/202309/orders/search';
        const ts = String(Math.floor(Date.now() / 1000));
        const query: Record<string, string> = {
          app_key: tts.appKey,
          page_size: String(Math.min(50, reqData.limitPerPlatform)),
          shop_cipher: tts.shopCipher,
          timestamp: ts,
        };
        const bodyJson = JSON.stringify({ update_time_ge: fromSec });
        const sign = computeTikTokShop202309Sign(
          tts.appSecret,
          searchPath,
          query,
          bodyJson,
        );
        const qs = new URLSearchParams({ ...query, sign }).toString();
        const searchRes = await this.connectors.performAllowedPlatformFetch({
          url: `${baseUrls.tiktokBaseUrl}${searchPath}?${qs}`,
          method: 'POST',
          headers: {
            'x-tts-access-token': tts.accessToken,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: bodyJson,
          secretsToScrub: [tts.appSecret, tts.accessToken, tts.shopCipher],
        });

        if (
          !searchRes.networkOk ||
          searchRes.statusCode < 200 ||
          searchRes.statusCode >= 300 ||
          Number(searchRes.json?.code ?? 0) !== 0
        ) {
          byPlatform.push({
            platform,
            attempted: true,
            ok: false,
            fetchedCount: 0,
            createdCount: 0,
            updatedCount: 0,
            skippedCount: 0,
            error: 'Không thể tải danh sách đơn hàng từ TikTok Shop lúc này.',
          });
          continue;
        }

        const dataObj = asPlainObj(searchRes.json?.data) ?? searchRes.json;
        const rawOrders = Array.isArray(dataObj?.orders) ? dataObj.orders : [];
        let pCreated = 0;
        let pUpdated = 0;
        let pSkipped = 0;

        for (const rawOrd of rawOrders) {
          const ordObj = asPlainObj(rawOrd);
          if (!ordObj) continue;
          const norm = this.normalizeTiktokOrderRecord(ordObj);
          if (!norm) {
            pSkipped += 1;
            continue;
          }
          const summary = await this.forwardMirrorOrderToOrderService(
            norm,
            params.correlationId,
          );
          if (!summary) {
            pSkipped += 1;
            continue;
          }
          orders.push(summary);
          if (summary.wasCreated) pCreated += 1;
          else pUpdated += 1;
        }

        createdCount += pCreated;
        updatedCount += pUpdated;
        skippedCount += pSkipped;
        byPlatform.push({
          platform,
          attempted: true,
          ok: true,
          fetchedCount: rawOrders.length,
          createdCount: pCreated,
          updatedCount: pUpdated,
          skippedCount: pSkipped,
          error: null,
        });
        continue;
      }

      // FACEBOOK_MESSENGER / ZALO_OA: chat channels (orders created via CSKH conversation)
      byPlatform.push({
        platform,
        attempted: false,
        ok: true,
        fetchedCount: 0,
        createdCount: 0,
        updatedCount: 0,
        skippedCount: 0,
        error: null,
      });
    }

    const syncedCount = createdCount + updatedCount;
    const unconfiguredErrors = byPlatform
      .filter((p) => !p.ok && p.error)
      .map((p) => p.error!);
    const messageVi =
      syncedCount > 0
        ? `Đã đồng bộ thành công ${syncedCount} đơn hàng sàn (${createdCount} đơn mới, ${updatedCount} đơn cập nhật).`
        : unconfiguredErrors.length > 0 && byPlatform.every((p) => !p.attempted)
          ? unconfiguredErrors[0]!
          : 'Chưa có đơn hàng mới phát sinh trên các kênh đã kết nối.';

    const validated = SyncMarketplaceOrdersResponseSchema.parse({
      syncedCount,
      createdCount,
      updatedCount,
      skippedCount,
      byPlatform,
      orders,
      syncedAt: new Date().toISOString(),
    });

    return {
      ...validated,
      messageVi,
    };
  }
}
