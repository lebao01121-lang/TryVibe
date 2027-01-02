import * as crypto from 'node:crypto';
import * as net from 'node:net';
import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  AuditActorType,
  AuthProvider,
  canAccessPortal,
  ErrorCode,
  isLoginAllowedForRoles,
  isMfaRequiredForRoles,
  LoyaltyTier,
  OAuthPortal,
  OAuthProvider,
  Portal,
  Role,
  UserStatus,
  type LoginResponse,
  type OAuthPortal as OAuthPortalValue,
  type OAuthProvider as OAuthProviderValue,
  type OAuthProvidersStatusResponse,
} from '@atelier/contracts';
import { createLogger } from '@atelier/observability';
import {
  ApiDomainException,
  extractClientIp,
  extractCookieFromRequest,
  getCorrelationIdFromRequest,
  isHttpsRequest,
  isTrustedProxyIp,
  normalizeIpAddress,
  type AuthDomainErrorCode,
} from '../common/api-exception';
import {
  AUTH_CONFIG_TOKEN,
  isProductionRuntime,
  type AuthCustomerConfig,
} from '../config/env';
import { constantTimeEqualString, sha256Hex } from '../crypto/jwks.service';
import { deterministicReferralCode, getDailyTryOnLimitForTier } from '../db/auth-helpers';
import { DatabaseService } from '../infra/database.service';
import { AuthRedisService } from '../infra/redis.service';
import { AuditService } from './audit.service';
import { AuthService, type UserDbRow } from './auth.service';

export const OAUTH_STATE_COOKIE_NAME = 'atelier_oauth_state';

const OAUTH_STATE_TTL_SECONDS = 600;
const OAUTH_TICKET_TTL_SECONDS = 120;
const OAUTH_HTTP_TIMEOUT_MS = 12_000;

export type OAuthRedirectErrorCode = AuthDomainErrorCode | 'OAUTH_RAW_IP_ORIGIN_UNSUPPORTED';

interface StoredOAuthState {
  provider: OAuthProviderValue;
  portal: OAuthPortalValue;
  returnTo: string;
  portalOrigin?: string;
  callbackUrl?: string;
  codeVerifier: string;
  stateCookieHash: string;
  createdAt: string;
}

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '0.0.0.0'
  );
}

function pointsToLocalhost(rawUrl: string): boolean {
  try {
    return isLoopbackHost(new URL(rawUrl).hostname);
  } catch {
    return /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(?::\d+)?(?:\/|$)/i.test(
      rawUrl.trim(),
    );
  }
}

function isRawNonLoopbackIpOrigin(origin: string): boolean {
  try {
    const host = new URL(origin).hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
    return Boolean(host && !isLoopbackHost(host) && net.isIP(host) !== 0);
  } catch {
    return false;
  }
}

function parseStrictPortalOrigin(raw: string | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\\') || /[\r\n\0]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (
      parsed.username ||
      parsed.password ||
      (parsed.pathname !== '/' && parsed.pathname !== '') ||
      parsed.search ||
      parsed.hash
    ) {
      return null;
    }
    const normalizedInput = trimmed.replace(/\/+$/, '');
    return parsed.origin.toLowerCase() === normalizedInput.toLowerCase() ? parsed.origin : null;
  } catch {
    return null;
  }
}

function generatePkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto
    .createHash('sha256')
    .update(codeVerifier, 'ascii')
    .digest('base64url');
  return { codeVerifier, codeChallenge };
}

interface StoredOAuthTicketPayload {
  userId: string;
  sessionId: string;
  refreshToken: string;
  csrfToken: string;
  loginResponse: LoginResponse;
  createdAt: string;
}

export interface ResolveOAuthProfileInput {
  provider: OAuthProviderValue;
  providerAccountId: string;
  email: string;
  emailVerified: boolean;
  fullName: string;
  avatarUrl?: string | null;
  portal: OAuthPortalValue;
  ipAddress?: string | null;
  userAgent?: string | null;
  correlationId?: string | null;
}

export interface ResolveOAuthProfileResult {
  outcome: 'ADMIN_EXCEPTION_LOGIN' | 'OAUTH_LOGIN' | 'OAUTH_REGISTER';
  sessionId: string;
  refreshToken: string;
  csrfToken: string;
  loginResponse: LoginResponse;
}

interface VerifiedOAuthProfile {
  providerAccountId: string;
  email: string;
  emailVerified: boolean;
  fullName: string;
  avatarUrl: string | null;
}

export const MOBILE_OAUTH_CALLBACK_URI = 'tryvibe://auth/callback';

/**
 * Strict exact-match allowlist for native mobile OAuth2 callback deep link.
 * Blocks all arbitrary custom schemes (`javascript:`, `data:`, etc.), external hosts,
 * userinfo/port smuggling, and unexpected paths (anti-Open-Redirect).
 */
export function isAllowedMobileOAuthCallbackUri(raw: string | undefined): boolean {
  if (!raw || typeof raw !== 'string') {
    return false;
  }
  const trimmed = raw.trim();
  if (trimmed !== MOBILE_OAUTH_CALLBACK_URI) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return (
      parsed.protocol === 'tryvibe:' &&
      parsed.hostname === 'auth' &&
      parsed.pathname === '/callback' &&
      parsed.username === '' &&
      parsed.password === '' &&
      parsed.port === '' &&
      parsed.search === '' &&
      parsed.hash === ''
    );
  } catch {
    return false;
  }
}

export function sanitizeOAuthReturnTo(
  raw: string | undefined,
  portal: OAuthPortalValue,
): string {
  const fallback =
    portal === OAuthPortal.ADMIN || portal === OAuthPortal.PARTNER ? '/' : '/tai-khoan';
  if (!raw || typeof raw !== 'string') {
    return fallback;
  }
  const trimmed = raw.trim();
  if (portal === OAuthPortal.STOREFRONT && isAllowedMobileOAuthCallbackUri(trimmed)) {
    return MOBILE_OAUTH_CALLBACK_URI;
  }
  if (
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.includes('\\') ||
    /[\r\n]/.test(trimmed)
  ) {
    return fallback;
  }
  return trimmed.slice(0, 256);
}

@Injectable()
export class OAuthService {
  private readonly logger = createLogger('@atelier/auth-customer:oauth');

  constructor(
    @Inject(AUTH_CONFIG_TOKEN) private readonly config: AuthCustomerConfig,
    private readonly db: DatabaseService,
    private readonly redis: AuthRedisService,
    private readonly authService: AuthService,
    private readonly audit: AuditService,
  ) {}

  getProvidersStatus(): OAuthProvidersStatusResponse {
    return {
      google: {
        enabled: this.config.oauth.google.enabled,
        callbackUrl: this.config.oauth.google.callbackUrl,
      },
      github: {
        enabled: this.config.oauth.github.enabled,
        callbackUrl: this.config.oauth.github.callbackUrl,
      },
      adminExceptionConfigured: this.config.oauth.adminExceptionEmails.length > 0,
      partnerExceptionConfigured: false,
    };
  }

  /**
   * Hot-updates Google/GitHub OAuth2 credentials and Admin exception allowlist in memory (0ms restart).
   */
  applyRuntimeOAuthConfig(input: {
    googleOAuthEnabled: boolean;
    googleClientId: string;
    googleClientSecret: string;
    githubOAuthEnabled: boolean;
    githubClientId: string;
    githubClientSecret: string;
    oauthAdminExceptionEmails: readonly string[];
  }): void {
    const googleId = input.googleClientId.trim();
    const googleSecret = input.googleClientSecret.trim();
    this.config.oauth.google.clientId = googleId;
    this.config.oauth.google.clientSecret = googleSecret;
    this.config.oauth.google.enabled = Boolean(
      input.googleOAuthEnabled && googleId && googleSecret,
    );

    const githubId = input.githubClientId.trim();
    const githubSecret = input.githubClientSecret.trim();
    this.config.oauth.github.clientId = githubId;
    this.config.oauth.github.clientSecret = githubSecret;
    this.config.oauth.github.enabled = Boolean(
      input.githubOAuthEnabled && githubId && githubSecret,
    );

    const uniqueAdminEmails = new Set<string>();
    for (const rawEmail of input.oauthAdminExceptionEmails) {
      const normalized = rawEmail.trim().toLowerCase();
      if (normalized) {
        uniqueAdminEmails.add(normalized);
      }
    }
    this.config.oauth.adminExceptionEmails = [...uniqueAdminEmails];

    this.logger.info(
      {
        googleEnabled: this.config.oauth.google.enabled,
        githubEnabled: this.config.oauth.github.enabled,
        adminExceptionCount: this.config.oauth.adminExceptionEmails.length,
      },
      'Hot-applied runtime OAuth2 configuration (0ms restart)',
    );
  }

  parseProvider(raw: string | undefined): OAuthProviderValue | null {
    const normalized = (raw ?? '').trim().toUpperCase();
    if (normalized === OAuthProvider.GOOGLE) {
      return OAuthProvider.GOOGLE;
    }
    if (normalized === OAuthProvider.GITHUB) {
      return OAuthProvider.GITHUB;
    }
    return null;
  }

  parsePortal(raw: unknown): OAuthPortalValue {
    const normalized = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (normalized === OAuthPortal.ADMIN) {
      return OAuthPortal.ADMIN;
    }
    if (normalized === OAuthPortal.PARTNER) {
      return OAuthPortal.PARTNER;
    }
    return OAuthPortal.STOREFRONT;
  }

  private resolveTrustedInitiatorPortalOrigin(
    req?: Request,
    portalOriginRaw?: string,
  ): string | undefined {
    const explicitOrigin = parseStrictPortalOrigin(portalOriginRaw);
    if (explicitOrigin && this.authService.isOriginAllowed(explicitOrigin)) {
      return explicitOrigin;
    }
    if (!req) return undefined;
    const candidates: string[] = [];
    const rawOrigin = req.headers.origin;
    if (typeof rawOrigin === 'string' && rawOrigin.trim()) {
      const parsedOrigin = parseStrictPortalOrigin(rawOrigin);
      if (parsedOrigin) candidates.push(parsedOrigin);
    }
    const rawReferer = req.headers.referer;
    if (typeof rawReferer === 'string' && rawReferer.trim()) {
      try {
        const refUrl = new URL(rawReferer.trim());
        if (
          (refUrl.protocol === 'http:' || refUrl.protocol === 'https:') &&
          !refUrl.username &&
          !refUrl.password
        ) {
          candidates.push(refUrl.origin);
        }
      } catch {
        // ignore malformed referer
      }
    }
    const rawPeer = req.socket?.remoteAddress || req.ip || '';
    const trustForwarded =
      !rawPeer ||
      isTrustedProxyIp(normalizeIpAddress(rawPeer), this.config.security.trustedProxyCidrs);
    if (trustForwarded) {
      const fwdHost = req.headers['x-forwarded-host'];
      const hostVal = (Array.isArray(fwdHost) ? fwdHost[0] : fwdHost)?.split(',')[0]?.trim();
      if (hostVal && !/[\s/@\\]/.test(hostVal)) {
        const fwdProto = req.headers['x-forwarded-proto'];
        const protoVal = (Array.isArray(fwdProto) ? fwdProto[0] : fwdProto)
          ?.split(',')[0]
          ?.trim()
          .toLowerCase();
        const proto = protoVal === 'https' ? 'https' : 'http';
        const parsedFwd = parseStrictPortalOrigin(`${proto}://${hostVal}`);
        if (parsedFwd) candidates.push(parsedFwd);
      }
    }
    for (const candidate of candidates) {
      if (this.authService.isOriginAllowed(candidate)) {
        return candidate;
      }
    }
    return undefined;
  }

  resolveDynamicOAuthCallbackUrl(
    provider: OAuthProviderValue,
    providerCfg: { callbackUrl: string },
    portalOrigin?: string,
  ): string {
    if (!portalOrigin) {
      return providerCfg.callbackUrl;
    }
    const normalizedOrigin = portalOrigin.replace(/\/+$/, '');
    if (provider === OAuthProvider.GOOGLE && isRawNonLoopbackIpOrigin(normalizedOrigin)) {
      return providerCfg.callbackUrl;
    }
    const isExplicitDev =
      this.config.nodeEnv.trim().toLowerCase() === 'development' &&
      !this.isProductionEnv() &&
      (this.config.appEnv ?? process.env.APP_ENV ?? '').trim().toLowerCase() !== 'staging';
    if (isExplicitDev || pointsToLocalhost(providerCfg.callbackUrl)) {
      return `${normalizedOrigin}/api/v1/auth/oauth/${provider.toLowerCase()}/callback`;
    }
    return providerCfg.callbackUrl;
  }

  buildPortalErrorRedirectUrl(
    portal: OAuthPortalValue,
    code: OAuthRedirectErrorCode,
    message: string,
    returnTo?: string,
    portalOrigin?: string,
  ): string {
    if (portal === OAuthPortal.STOREFRONT && isAllowedMobileOAuthCallbackUri(returnTo)) {
      const mobileUrl = new URL(MOBILE_OAUTH_CALLBACK_URI);
      mobileUrl.searchParams.set('oauthErrorCode', code);
      mobileUrl.searchParams.set('oauthError', message);
      return mobileUrl.toString();
    }
    const safeOrigin =
      portalOrigin && this.authService.isOriginAllowed(portalOrigin)
        ? portalOrigin.replace(/\/+$/, '')
        : undefined;
    const base =
      portal === OAuthPortal.ADMIN
        ? `${safeOrigin ?? this.config.oauth.adminRedirectBase}/`
        : `${safeOrigin ?? this.config.oauth.storefrontRedirectBase}/dang-nhap`;
    const url = new URL(base);
    url.searchParams.set('oauthErrorCode', code);
    url.searchParams.set('oauthError', message);
    return url.toString();
  }

  buildPortalTicketRedirectUrl(
    portal: OAuthPortalValue,
    ticket: string,
    returnTo?: string,
    portalOrigin?: string,
  ): string {
    if (portal === OAuthPortal.STOREFRONT && isAllowedMobileOAuthCallbackUri(returnTo)) {
      const mobileUrl = new URL(MOBILE_OAUTH_CALLBACK_URI);
      mobileUrl.searchParams.set('oauthTicket', ticket);
      return mobileUrl.toString();
    }
    const safeOrigin =
      portalOrigin && this.authService.isOriginAllowed(portalOrigin)
        ? portalOrigin.replace(/\/+$/, '')
        : undefined;
    const base =
      portal === OAuthPortal.ADMIN
        ? `${safeOrigin ?? this.config.oauth.adminRedirectBase}/`
        : `${safeOrigin ?? this.config.oauth.storefrontRedirectBase}/dang-nhap`;
    const url = new URL(base);
    url.searchParams.set('oauthTicket', ticket);
    if (portal === OAuthPortal.STOREFRONT) {
      const safeReturnTo = sanitizeOAuthReturnTo(returnTo, portal);
      url.searchParams.set('returnTo', safeReturnTo);
    }
    return url.toString();
  }

  async startOAuth(params: {
    providerRaw: string;
    portalRaw?: string;
    returnToRaw?: string;
    portalOriginRaw?: string;
    req?: Request;
    res?: Response;
  }): Promise<{ redirectUrl: string; stateCookieToken?: string }> {
    const portal = this.parsePortal(params.portalRaw);
    const portalOrigin = this.resolveTrustedInitiatorPortalOrigin(
      params.req,
      params.portalOriginRaw,
    );
    if (portal === OAuthPortal.PARTNER) {
      return {
        redirectUrl: this.buildPortalErrorRedirectUrl(
          OAuthPortal.STOREFRONT,
          ErrorCode.PARTNER_OAUTH_FORBIDDEN,
          'Partner Portal (:3002) đã ngừng hoạt động theo Kiến trúc 2 Portals. Đăng nhập Đối tác không còn được hỗ trợ.',
          undefined,
          portalOrigin,
        ),
      };
    }
    const returnTo = sanitizeOAuthReturnTo(params.returnToRaw, portal);
    const provider = this.parseProvider(params.providerRaw);

    if (!provider) {
      return {
        redirectUrl: this.buildPortalErrorRedirectUrl(
          portal,
          ErrorCode.OAUTH_PROVIDER_ERROR,
          'Nhà cung cấp đăng nhập nhanh không được hỗ trợ.',
          returnTo,
          portalOrigin,
        ),
      };
    }

    const providerCfg =
      provider === OAuthProvider.GOOGLE ? this.config.oauth.google : this.config.oauth.github;

    if (!providerCfg.enabled) {
      const label = provider === OAuthProvider.GOOGLE ? 'Google' : 'GitHub';
      const friendlyMessage =
        portal === OAuthPortal.ADMIN
          ? `Đăng nhập nhanh ${label} chưa được bật. Chủ đại lý có thể bật trong mục Cài đặt & Kết nối Đại lý → Email & Đăng nhập nhanh.`
          : `Đăng nhập nhanh bằng ${label} hiện chưa được bật trên cửa hàng. Vui lòng đăng nhập bằng Email & Mật khẩu.`;
      return {
        redirectUrl: this.buildPortalErrorRedirectUrl(
          portal,
          ErrorCode.OAUTH_NOT_CONFIGURED,
          friendlyMessage,
          returnTo,
          portalOrigin,
        ),
      };
    }

    if (
      provider === OAuthProvider.GOOGLE &&
      portalOrigin &&
      isRawNonLoopbackIpOrigin(portalOrigin) &&
      pointsToLocalhost(providerCfg.callbackUrl)
    ) {
      return {
        redirectUrl: this.buildPortalErrorRedirectUrl(
          portal,
          'OAUTH_RAW_IP_ORIGIN_UNSUPPORTED',
          'Google OAuth2 không cho phép đăng nhập trực tiếp trên IP nội bộ trần. Hãy mở qua localhost:3000/3001 (VS Code Port Forwarding), link HTTPS Dev Tunnel (*.devtunnels.ms), hoặc <ip>.nip.io.',
          returnTo,
          portalOrigin,
        ),
      };
    }

    const callbackUrl = this.resolveDynamicOAuthCallbackUrl(provider, providerCfg, portalOrigin);
    const state = crypto.randomBytes(24).toString('hex');
    const stateCookieToken = crypto.randomBytes(24).toString('hex');
    const { codeVerifier, codeChallenge } = generatePkcePair();
    const statePayload: StoredOAuthState = {
      provider,
      portal,
      returnTo,
      ...(portalOrigin ? { portalOrigin } : {}),
      callbackUrl,
      codeVerifier,
      stateCookieHash: sha256Hex(stateCookieToken),
      createdAt: new Date().toISOString(),
    };
    await this.redis.setOAuthState(state, JSON.stringify(statePayload), OAUTH_STATE_TTL_SECONDS);

    if (params.res) {
      params.res.cookie(OAUTH_STATE_COOKIE_NAME, stateCookieToken, {
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
        secure:
          Boolean(portalOrigin?.toLowerCase().startsWith('https://')) ||
          this.isCookieSecure(params.req),
        maxAge: OAUTH_STATE_TTL_SECONDS * 1000,
      });
    }

    if (provider === OAuthProvider.GOOGLE) {
      const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      authUrl.searchParams.set('client_id', providerCfg.clientId);
      authUrl.searchParams.set('redirect_uri', callbackUrl);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('scope', 'openid email profile');
      authUrl.searchParams.set('prompt', 'select_account');
      authUrl.searchParams.set('state', state);
      authUrl.searchParams.set('code_challenge', codeChallenge);
      authUrl.searchParams.set('code_challenge_method', 'S256');
      return { redirectUrl: authUrl.toString(), stateCookieToken };
    }

    const authUrl = new URL('https://github.com/login/oauth/authorize');
    authUrl.searchParams.set('client_id', providerCfg.clientId);
    authUrl.searchParams.set('redirect_uri', callbackUrl);
    authUrl.searchParams.set('scope', 'read:user user:email');
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('code_challenge', codeChallenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    return { redirectUrl: authUrl.toString(), stateCookieToken };
  }

  async handleOAuthCallback(params: {
    providerRaw: string;
    code?: string;
    state?: string;
    error?: string;
    errorDescription?: string;
    req: Request;
    res?: Response;
  }): Promise<{ redirectUrl: string }> {
    const provider = this.parseProvider(params.providerRaw);
    const correlationId = getCorrelationIdFromRequest(params.req);
    const ipAddress = extractClientIp(params.req, this.config.security.trustedProxyCidrs);
    const userAgent =
      typeof params.req.headers['user-agent'] === 'string'
        ? params.req.headers['user-agent'].slice(0, 255)
        : null;

    let storedState: StoredOAuthState | null = null;
    if (params.state && params.state.trim().length > 0) {
      const rawState = await this.redis.consumeOAuthState(params.state.trim());
      if (rawState) {
        try {
          storedState = JSON.parse(rawState) as StoredOAuthState;
        } catch {
          storedState = null;
        }
      }
    }

    const portal = storedState?.portal ?? OAuthPortal.STOREFRONT;
    const portalOrigin = storedState?.portalOrigin;
    const returnTo =
      storedState?.returnTo ??
      (portal === OAuthPortal.ADMIN || portal === OAuthPortal.PARTNER ? '/' : '/tai-khoan');

    if (params.res) {
      params.res.clearCookie(OAUTH_STATE_COOKIE_NAME, {
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
        secure:
          Boolean(portalOrigin?.toLowerCase().startsWith('https://')) ||
          this.isCookieSecure(params.req),
      });
    }

    if (params.error && params.error.trim().length > 0) {
      const normalizedErr = params.error.trim().toLowerCase();
      if (normalizedErr === 'access_denied' || normalizedErr === 'user_cancelled') {
        return {
          redirectUrl: this.buildPortalErrorRedirectUrl(
            portal,
            ErrorCode.OAUTH_CANCELLED,
            'Bạn đã hủy quá trình đăng nhập nhanh.',
            returnTo,
            portalOrigin,
          ),
        };
      }
      return {
        redirectUrl: this.buildPortalErrorRedirectUrl(
          portal,
          ErrorCode.OAUTH_PROVIDER_ERROR,
          'Nhà cung cấp OAuth2 trả về lỗi xác thực. Vui lòng thử lại.',
          returnTo,
          portalOrigin,
        ),
      };
    }

    if (!provider) {
      return {
        redirectUrl: this.buildPortalErrorRedirectUrl(
          portal,
          ErrorCode.OAUTH_PROVIDER_ERROR,
          'Nhà cung cấp đăng nhập nhanh không hợp lệ.',
          returnTo,
          portalOrigin,
        ),
      };
    }

    const stateCookieToken = extractCookieFromRequest(params.req, OAUTH_STATE_COOKIE_NAME);
    const stateCookieValid = Boolean(
      storedState &&
        stateCookieToken &&
        storedState.stateCookieHash &&
        constantTimeEqualString(sha256Hex(stateCookieToken), storedState.stateCookieHash),
    );

    if (
      !storedState ||
      storedState.provider !== provider ||
      !params.code?.trim() ||
      !stateCookieValid
    ) {
      return {
        redirectUrl: this.buildPortalErrorRedirectUrl(
          portal,
          ErrorCode.OAUTH_STATE_INVALID,
          'Phiên xác thực OAuth2 không hợp lệ hoặc đã hết hạn. Vui lòng thử lại.',
          returnTo,
          portalOrigin,
        ),
      };
    }

    const providerCfg =
      provider === OAuthProvider.GOOGLE ? this.config.oauth.google : this.config.oauth.github;
    if (!providerCfg.enabled) {
      const label = provider === OAuthProvider.GOOGLE ? 'Google' : 'GitHub';
      return {
        redirectUrl: this.buildPortalErrorRedirectUrl(
          portal,
          ErrorCode.OAUTH_NOT_CONFIGURED,
          `Đăng nhập nhanh bằng ${label} chưa được cấu hình.`,
          returnTo,
          portalOrigin,
        ),
      };
    }

    const callbackUrl = storedState.callbackUrl ?? providerCfg.callbackUrl;

    try {
      const profile =
        provider === OAuthProvider.GOOGLE
          ? await this.exchangeGoogleCodeForProfile(
              params.code.trim(),
              storedState.codeVerifier,
              callbackUrl,
            )
          : await this.exchangeGitHubCodeForProfile(
              params.code.trim(),
              storedState.codeVerifier,
              callbackUrl,
            );

      const resolved = await this.resolveOAuthProfileLogin({
        provider,
        providerAccountId: profile.providerAccountId,
        email: profile.email,
        emailVerified: profile.emailVerified,
        fullName: profile.fullName,
        avatarUrl: profile.avatarUrl,
        portal,
        ipAddress,
        userAgent,
        correlationId,
      });

      const ticket = await this.createOneTimeTicket(resolved);
      return {
        redirectUrl: this.buildPortalTicketRedirectUrl(portal, ticket, returnTo, portalOrigin),
      };
    } catch (error) {
      if (error instanceof ApiDomainException) {
        return {
          redirectUrl: this.buildPortalErrorRedirectUrl(
            portal,
            error.code,
            error.message,
            returnTo,
            portalOrigin,
          ),
        };
      }

      this.logger.warn(
        {
          err: error instanceof Error ? error.message : String(error),
          provider,
          portal,
          correlationId,
        },
        'OAuth2 callback exchange failed unexpectedly',
      );
      return {
        redirectUrl: this.buildPortalErrorRedirectUrl(
          portal,
          ErrorCode.OAUTH_PROVIDER_ERROR,
          'Không thể xác thực với nhà cung cấp Google/GitHub lúc này. Vui lòng thử lại.',
          returnTo,
          portalOrigin,
        ),
      };
    }
  }

  async createOneTimeTicket(resolved: ResolveOAuthProfileResult): Promise<string> {
    const ticket = crypto.randomBytes(32).toString('hex');
    const payload: StoredOAuthTicketPayload = {
      userId: resolved.loginResponse.user.id,
      sessionId: resolved.sessionId,
      refreshToken: resolved.refreshToken,
      csrfToken: resolved.csrfToken,
      loginResponse: resolved.loginResponse,
      createdAt: new Date().toISOString(),
    };
    await this.redis.setOAuthTicket(
      ticket,
      JSON.stringify(payload),
      OAUTH_TICKET_TTL_SECONDS,
    );
    return ticket;
  }

  async exchangeOAuthTicket(
    ticket: string,
    req: Request,
    res: Response,
  ): Promise<LoginResponse> {
    const normalizedTicket = ticket.trim();
    const raw = await this.redis.consumeOAuthTicket(normalizedTicket);
    if (!raw) {
      throw new ApiDomainException(
        HttpStatus.UNAUTHORIZED,
        ErrorCode.OAUTH_TICKET_INVALID,
        'Mã phiên đăng nhập nhanh không hợp lệ, đã được sử dụng hoặc đã hết hạn. Vui lòng đăng nhập lại.',
      );
    }

    let payload: StoredOAuthTicketPayload;
    try {
      payload = JSON.parse(raw) as StoredOAuthTicketPayload;
    } catch {
      throw new ApiDomainException(
        HttpStatus.UNAUTHORIZED,
        ErrorCode.OAUTH_TICKET_INVALID,
        'Dữ liệu phiên đăng nhập nhanh không hợp lệ.',
      );
    }

    if (!payload.refreshToken || !payload.csrfToken || !payload.loginResponse) {
      throw new ApiDomainException(
        HttpStatus.UNAUTHORIZED,
        ErrorCode.OAUTH_TICKET_INVALID,
        'Phiên đăng nhập nhanh không đầy đủ thông tin.',
      );
    }

    this.authService.applyOAuthCookies(req, res, payload.refreshToken, payload.csrfToken);
    if (this.authService.isMobileClientRequest(req)) {
      return {
        ...payload.loginResponse,
        refreshToken: payload.refreshToken,
      };
    }
    return payload.loginResponse;
  }

  /**
   * Core OAuth2 account-separation policy engine.
   * Extracted as a directly testable method so automated suites can verify
   * every policy branch deterministically without live Google/GitHub tokens.
   */
  async resolveOAuthProfileLogin(
    input: ResolveOAuthProfileInput,
  ): Promise<ResolveOAuthProfileResult> {
    const email = input.email.trim().toLowerCase();
    const providerAccountId = input.providerAccountId.trim();
    const avatarUrl = input.avatarUrl?.trim() || null;
    const provider = input.provider;
    const portal = input.portal;
    const correlationId = input.correlationId ?? null;
    const ipAddress = input.ipAddress ?? '127.0.0.1';
    const userAgent = input.userAgent ?? null;

    if (!email || !providerAccountId || !input.emailVerified) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.OAUTH_EMAIL_UNVERIFIED,
        'Tài khoản Google/GitHub của bạn chưa xác minh địa chỉ email nên không thể đăng nhập nhanh.',
      );
    }

    if (portal === OAuthPortal.PARTNER) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.PARTNER_OAUTH_FORBIDDEN,
        'Partner Portal (:3002) đã ngừng hoạt động theo Kiến trúc 2 Portals. Tài khoản SUPPLIER không được phép đăng nhập.',
      );
    }

    const isAdminOAuthException =
      (provider === OAuthProvider.GOOGLE || provider === OAuthProvider.GITHUB) &&
      this.config.oauth.adminExceptionEmails.includes(email);

    // Look up existing user by email first, or by linked (provider, provider_account_id)
    let userRow: UserDbRow | null = null;
    const byEmailRes = await this.db.query<UserDbRow>(
      'SELECT * FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1',
      [email],
    );
    if (byEmailRes.rows.length > 0) {
      userRow = byEmailRes.rows[0];
    } else {
      const byLinkRes = await this.db.query<UserDbRow>(
        `SELECT u.*
         FROM users u
         INNER JOIN user_oauth_accounts oa ON oa.user_id = u.id
         WHERE oa.provider = $1 AND oa.provider_account_id = $2
         LIMIT 1`,
        [provider, providerAccountId],
      );
      if (byLinkRes.rows.length > 0) {
        userRow = byLinkRes.rows[0];
      }
    }

    // -------------------------------------------------------------------------
    // POLICY A: Admin Exception (explicitly configured via OAUTH_ADMIN_EXCEPTION_EMAILS)
    // Preserves auth_provider='LOCAL' (password + 2FA still work) and ALL roles.
    // SECURITY: NEVER auto-mint mfaVerified=true from OAuth login in ANY environment;
    // roles requiring 2FA (SUPER_ADMIN / WAREHOUSE_MANAGER) or MFA-enabled accounts
    // MUST complete 2FA verification (mfaVerified=false, mfaRequired=true).
    // -------------------------------------------------------------------------
    if (isAdminOAuthException) {
      if (!userRow) {
        throw new ApiDomainException(
          HttpStatus.FORBIDDEN,
          ErrorCode.ADMIN_OAUTH_FORBIDDEN,
          'Không tìm thấy tài khoản quản trị ngoại lệ trong hệ thống.',
        );
      }
      this.assertUserActiveForOAuth(userRow);

      const { adminUserSummary, mfaRequired } = await this.db.transaction(
        async (tx) => {
          await this.upsertOAuthAccountLink(tx, {
            userId: userRow.id,
            provider,
            providerAccountId,
            email,
            avatarUrl,
          });

          if (avatarUrl && !userRow.avatar_url) {
            await tx.query(
              `UPDATE users
               SET avatar_url = $1, updated_at = NOW()
               WHERE id = $2 AND (avatar_url IS NULL OR avatar_url = '')`,
              [avatarUrl, userRow.id],
            );
          }

          const loaded = await this.authService.loadUserSummaryById(userRow.id, tx, false);
          if (!loaded) {
            throw new Error('Failed to load admin exception user summary.');
          }

          if (!isLoginAllowedForRoles(loaded.roles)) {
            throw new ApiDomainException(
              HttpStatus.FORBIDDEN,
              ErrorCode.FORBIDDEN,
              'Tài khoản mang vai trò SUPPLIER không được phép đăng nhập theo Kiến trúc 2 Portals.',
              { roles: loaded.roles },
            );
          }

          if (portal === OAuthPortal.ADMIN && !canAccessPortal(loaded.roles, Portal.ADMIN_PORTAL)) {
            throw new ApiDomainException(
              HttpStatus.FORBIDDEN,
              ErrorCode.ADMIN_OAUTH_FORBIDDEN,
              'Tài khoản này không có quyền quản trị trên TryVibe Admin Portal.',
            );
          }

          const requiresMfa = isMfaRequiredForRoles(loaded.roles) || Boolean(userRow.mfa_enabled);
          const summary = {
            ...loaded,
            mfaVerified: false,
          };

          await this.audit.record(
            {
              actorId: summary.id,
              actorEmail: summary.email,
              actorType: AuditActorType.USER,
              action: 'AUTH_OAUTH_ADMIN_EXCEPTION_LOGIN',
              resourceType: 'auth_session',
              resourceId: summary.id,
              afterJsonb: {
                provider,
                portal,
                roles: summary.roles,
                authProviderPreserved: summary.authProvider ?? AuthProvider.LOCAL,
                mfaVerified: false,
                mfaRequired: requiresMfa,
              },
              correlationId,
              ipAddress,
            },
            tx,
          );

          return {
            adminUserSummary: summary,
            mfaRequired: requiresMfa,
          };
        },
      );

      await this.redis.setUserPermissionVersion(
        adminUserSummary.id,
        adminUserSummary.permissionVersion,
      );
      await this.redis.setUserLocked(adminUserSummary.id, false);

      const sessionPayload = await this.authService.createOAuthSessionPayload({
        user: adminUserSummary,
        mfaVerified: false,
        mfaRequired,
        ipAddress,
        userAgent,
      });

      return {
        outcome: 'ADMIN_EXCEPTION_LOGIN',
        ...sessionPayload,
      };
    }

    // -------------------------------------------------------------------------
    // POLICY B: Existing User Found
    // - On Admin Portal (:3001) with Google OAuth: ACTIVE internal staff accounts
    //   holding ADMIN_PORTAL_ROLES with a matching verified email may link Google
    //   (preserving auth_provider='LOCAL' so password login keeps working) and
    //   MUST complete 2FA whenever isMfaRequiredForRoles(roles) || mfa_enabled.
    //   Non-admin accounts on :3001 are rejected with 403 ADMIN_OAUTH_FORBIDDEN.
    // - On Storefront (:3000) & GitHub: strict LOCAL vs OAuth separation remains.
    // -------------------------------------------------------------------------
    if (userRow) {
      const existingAuthProvider = (userRow.auth_provider ?? AuthProvider.LOCAL).toUpperCase();
      const existingSummary = await this.authService.buildUserSummary(userRow);
      const isMatchingEmail = userRow.email.trim().toLowerCase() === email;
      const hasAdminPortalAccess = canAccessPortal(existingSummary.roles, Portal.ADMIN_PORTAL);
      const isEligibleInternalAdminGoogleLogin =
        portal === OAuthPortal.ADMIN &&
        provider === OAuthProvider.GOOGLE &&
        isMatchingEmail &&
        hasAdminPortalAccess;

      if (!isEligibleInternalAdminGoogleLogin) {
        if (portal === OAuthPortal.ADMIN && !hasAdminPortalAccess && provider === OAuthProvider.GOOGLE) {
          throw new ApiDomainException(
            HttpStatus.FORBIDDEN,
            ErrorCode.ADMIN_OAUTH_FORBIDDEN,
            'Tài khoản này không có quyền quản trị trên TryVibe Admin Portal.',
          );
        }

        if (existingAuthProvider === AuthProvider.LOCAL) {
          throw new ApiDomainException(
            HttpStatus.CONFLICT,
            ErrorCode.OAUTH_LOCAL_ACCOUNT_CONFLICT,
            'Email này đã được đăng ký tài khoản trên website. Không thể đăng nhập nhanh bằng Google/GitHub — vui lòng đăng nhập bằng Email & Mật khẩu.',
            { authProvider: AuthProvider.LOCAL, attemptedProvider: provider },
          );
        }

        if (existingAuthProvider !== provider) {
          const boundLabel = existingAuthProvider === AuthProvider.GOOGLE ? 'Google' : 'GitHub';
          const attemptedLabel = provider === OAuthProvider.GOOGLE ? 'Google' : 'GitHub';
          throw new ApiDomainException(
            HttpStatus.CONFLICT,
            ErrorCode.OAUTH_PROVIDER_MISMATCH,
            `Email này đã được tạo qua đăng nhập nhanh ${boundLabel} nên không thể đăng nhập bằng ${attemptedLabel}. Vui lòng tiếp tục đăng nhập bằng ${boundLabel}.`,
            { authProvider: existingAuthProvider, attemptedProvider: provider },
          );
        }
      }

      this.assertUserActiveForOAuth(userRow);

      if (!isLoginAllowedForRoles(existingSummary.roles)) {
        throw new ApiDomainException(
          HttpStatus.FORBIDDEN,
          ErrorCode.FORBIDDEN,
          'Tài khoản mang vai trò SUPPLIER không được phép đăng nhập theo Kiến trúc 2 Portals.',
          { roles: existingSummary.roles },
        );
      }
      if (portal === OAuthPortal.ADMIN && !hasAdminPortalAccess) {
        throw new ApiDomainException(
          HttpStatus.FORBIDDEN,
          ErrorCode.ADMIN_OAUTH_FORBIDDEN,
          'Tài khoản này không có quyền quản trị trên TryVibe Admin Portal.',
        );
      }

      const refreshedSummary = await this.db.transaction(async (tx) => {
        await this.upsertOAuthAccountLink(tx, {
          userId: userRow.id,
          provider,
          providerAccountId,
          email,
          avatarUrl,
        });

        if (avatarUrl && !userRow.avatar_url) {
          await tx.query(
            `UPDATE users
             SET avatar_url = $1, updated_at = NOW()
             WHERE id = $2 AND (avatar_url IS NULL OR avatar_url = '')`,
            [avatarUrl, userRow.id],
          );
        }

        const loaded = await this.authService.loadUserSummaryById(userRow.id, tx, false);
        if (!loaded) {
          throw new Error('Failed to reload OAuth user summary.');
        }

        const requiresMfaInTx = isMfaRequiredForRoles(loaded.roles) || Boolean(userRow.mfa_enabled);
        await this.audit.record(
          {
            actorId: loaded.id,
            actorEmail: loaded.email,
            actorType: AuditActorType.USER,
            action: 'AUTH_OAUTH_LOGIN',
            resourceType: 'auth_session',
            resourceId: loaded.id,
            afterJsonb: {
              provider,
              portal,
              roles: loaded.roles,
              authProviderPreserved: loaded.authProvider ?? existingAuthProvider,
              mfaVerified: false,
              mfaRequired: requiresMfaInTx,
            },
            correlationId,
            ipAddress,
          },
          tx,
        );

        return {
          ...loaded,
          mfaVerified: false,
        };
      });

      await this.redis.setUserPermissionVersion(
        refreshedSummary.id,
        refreshedSummary.permissionVersion,
      );
      await this.redis.setUserLocked(refreshedSummary.id, false);

      const mfaRequired =
        isMfaRequiredForRoles(refreshedSummary.roles) || Boolean(userRow.mfa_enabled);
      const sessionPayload = await this.authService.createOAuthSessionPayload({
        user: refreshedSummary,
        mfaVerified: false,
        mfaRequired,
        ipAddress,
        userAgent,
      });

      return {
        outcome: 'OAUTH_LOGIN',
        ...sessionPayload,
      };
    }

    // -------------------------------------------------------------------------
    // POLICY C: Brand-New Email (not in `users`)
    // NEVER auto-create a user from Admin or Partner Portal. On Storefront,
    // create an isolated OAuth-only CUSTOMER account (`auth_provider = 'GOOGLE' | 'GITHUB'`).
    // -------------------------------------------------------------------------
    if (portal === OAuthPortal.ADMIN) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.ADMIN_OAUTH_FORBIDDEN,
        'Tài khoản này không có quyền quản trị trên TryVibe Admin Portal.',
      );
    }

    const userId = crypto.randomUUID();
    const oauthOnlyPasswordHash = `__OAUTH_ONLY__${crypto.randomBytes(32).toString('hex')}`;
    const referralCode = deterministicReferralCode(`${userId}:${email}`);
    const displayName = (
      input.fullName?.trim() ||
      email.split('@')[0] ||
      'Khách hàng TryVibe'
    ).slice(0, 160);

    const createdSummary = await this.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO users (
          id, email, phone, password_hash, full_name, avatar_url, auth_provider,
          status, is_active, mfa_enabled, permission_version, loyalty_tier,
          cod_trust_score, supplier_id, referral_code
        ) VALUES ($1, $2, NULL, $3, $4, $5, $6, $7, TRUE, FALSE, 1, $8, 100, NULL, $9)`,
        [
          userId,
          email,
          oauthOnlyPasswordHash,
          displayName,
          avatarUrl,
          provider,
          UserStatus.ACTIVE,
          LoyaltyTier.BRONZE,
          referralCode,
        ],
      );

      const customerRole = await tx.query<{ id: string }>(
        'SELECT id FROM roles WHERE code = $1',
        [Role.CUSTOMER],
      );
      if (customerRole.rows.length > 0) {
        await tx.query(
          `INSERT INTO user_roles (user_id, role_id)
           VALUES ($1, $2)
           ON CONFLICT (user_id, role_id) DO NOTHING`,
          [userId, customerRole.rows[0].id],
        );
      }

      await tx.query(
        `INSERT INTO tryon_quotas (user_id, daily_limit, used_today, reset_at)
         VALUES ($1, $2, 0, NOW() + INTERVAL '1 day')
         ON CONFLICT (user_id) DO NOTHING`,
        [userId, getDailyTryOnLimitForTier(LoyaltyTier.BRONZE)],
      );

      await tx.query(
        `INSERT INTO loyalty_wallets (
           user_id, available_points, pending_points, lifetime_earned_points,
           lifetime_spent_points, lifetime_spend_vnd, current_tier, tier_updated_at
         ) VALUES ($1, 0, 0, 0, 0, 0, $2, NOW())
         ON CONFLICT (user_id) DO NOTHING`,
        [userId, LoyaltyTier.BRONZE],
      );

      await this.upsertOAuthAccountLink(tx, {
        userId,
        provider,
        providerAccountId,
        email,
        avatarUrl,
      });

      await this.audit.record(
        {
          actorId: userId,
          actorEmail: email,
          actorType: AuditActorType.USER,
          action: 'AUTH_OAUTH_REGISTER',
          resourceType: 'user',
          resourceId: userId,
          afterJsonb: {
            email,
            fullName: displayName,
            authProvider: provider,
            role: Role.CUSTOMER,
            portal,
          },
          correlationId,
          ipAddress,
        },
        tx,
      );

      const summary = await this.authService.loadUserSummaryById(userId, tx, false);
      if (!summary) {
        throw new Error('Failed to load newly created OAuth user.');
      }
      return summary;
    });

    await this.redis.setUserPermissionVersion(createdSummary.id, createdSummary.permissionVersion);
    await this.redis.setUserLocked(createdSummary.id, false);

    const sessionPayload = await this.authService.createOAuthSessionPayload({
      user: createdSummary,
      mfaVerified: false,
      mfaRequired: false,
      ipAddress,
      userAgent,
    });

    return {
      outcome: 'OAUTH_REGISTER',
      ...sessionPayload,
    };
  }

  private assertUserActiveForOAuth(userRow: UserDbRow): void {
    if (
      userRow.status === UserStatus.LOCKED ||
      userRow.is_active === false ||
      Boolean(userRow.deleted_at)
    ) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.PERMISSION_REVOKED,
        'Tài khoản đã bị khóa hoặc vô hiệu hóa. Vui lòng liên hệ quản trị viên.',
      );
    }
    if (userRow.status !== UserStatus.ACTIVE) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        'Tài khoản chưa được kích hoạt.',
      );
    }
  }

  private async upsertOAuthAccountLink(
    tx: Pick<DatabaseService, 'query'>,
    params: {
      userId: string;
      provider: OAuthProviderValue;
      providerAccountId: string;
      email: string;
      avatarUrl: string | null;
    },
  ): Promise<void> {
    await tx.query(
      `INSERT INTO user_oauth_accounts (
        id, user_id, provider, provider_account_id, email, avatar_url, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW())
      ON CONFLICT (user_id, provider) DO UPDATE
      SET provider_account_id = EXCLUDED.provider_account_id,
          email = EXCLUDED.email,
          avatar_url = COALESCE(EXCLUDED.avatar_url, user_oauth_accounts.avatar_url),
          updated_at = NOW()`,
      [
        crypto.randomUUID(),
        params.userId,
        params.provider,
        params.providerAccountId,
        params.email,
        params.avatarUrl,
      ],
    );
  }

  private isProductionEnv(): boolean {
    return (
      isProductionRuntime(this.config.nodeEnv, this.config.appEnv ?? '') ||
      isProductionRuntime('', process.env.APP_ENV)
    );
  }

  private isCookieSecure(req?: Request): boolean {
    if (this.isProductionEnv()) {
      return true;
    }
    if (!req) {
      return false;
    }
    return isHttpsRequest(req, this.config.security.trustedProxyCidrs);
  }

  private async exchangeGoogleCodeForProfile(
    code: string,
    codeVerifier?: string,
    callbackUrl?: string,
  ): Promise<VerifiedOAuthProfile> {
    const cfg = this.config.oauth.google;
    const tokenBody = new URLSearchParams({
      code,
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      redirect_uri: callbackUrl ?? cfg.callbackUrl,
      grant_type: 'authorization_code',
      ...(codeVerifier ? { code_verifier: codeVerifier } : {}),
    });

    const tokenRes = await this.fetchWithTimeout('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: tokenBody.toString(),
    });

    if (!tokenRes.ok) {
      throw new ApiDomainException(
        HttpStatus.BAD_GATEWAY,
        ErrorCode.OAUTH_PROVIDER_ERROR,
        'Không thể trao đổi mã xác thực với Google OAuth2. Vui lòng thử lại.',
      );
    }

    const tokenJson = (await tokenRes.json()) as { access_token?: string };
    if (!tokenJson.access_token) {
      throw new ApiDomainException(
        HttpStatus.BAD_GATEWAY,
        ErrorCode.OAUTH_PROVIDER_ERROR,
        'Google OAuth2 không trả về access token hợp lệ.',
      );
    }

    const userInfoRes = await this.fetchWithTimeout(
      'https://openidconnect.googleapis.com/v1/userinfo',
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${tokenJson.access_token}`,
          Accept: 'application/json',
        },
      },
    );

    if (!userInfoRes.ok) {
      throw new ApiDomainException(
        HttpStatus.BAD_GATEWAY,
        ErrorCode.OAUTH_PROVIDER_ERROR,
        'Không thể lấy thông tin tài khoản từ Google.',
      );
    }

    const profile = (await userInfoRes.json()) as {
      sub?: string;
      email?: string;
      email_verified?: boolean;
      name?: string;
      picture?: string;
    };

    if (!profile.sub || !profile.email) {
      throw new ApiDomainException(
        HttpStatus.BAD_GATEWAY,
        ErrorCode.OAUTH_PROVIDER_ERROR,
        'Hồ sơ Google không chứa đầy đủ định danh email.',
      );
    }

    if (profile.email_verified !== true) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.OAUTH_EMAIL_UNVERIFIED,
        'Email trên tài khoản Google của bạn chưa được xác minh nên không thể đăng nhập nhanh.',
      );
    }

    return {
      providerAccountId: String(profile.sub),
      email: profile.email.trim().toLowerCase(),
      emailVerified: true,
      fullName: profile.name?.trim() || profile.email.split('@')[0] || 'Khách hàng TryVibe',
      avatarUrl: profile.picture?.trim() || null,
    };
  }

  private async exchangeGitHubCodeForProfile(
    code: string,
    codeVerifier?: string,
    callbackUrl?: string,
  ): Promise<VerifiedOAuthProfile> {
    const cfg = this.config.oauth.github;
    const tokenRes = await this.fetchWithTimeout('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret,
        code,
        redirect_uri: callbackUrl ?? cfg.callbackUrl,
        ...(codeVerifier ? { code_verifier: codeVerifier } : {}),
      }),
    });

    if (!tokenRes.ok) {
      throw new ApiDomainException(
        HttpStatus.BAD_GATEWAY,
        ErrorCode.OAUTH_PROVIDER_ERROR,
        'Không thể trao đổi mã xác thực với GitHub OAuth2. Vui lòng thử lại.',
      );
    }

    const tokenJson = (await tokenRes.json()) as {
      access_token?: string;
      error?: string;
    };
    if (!tokenJson.access_token || tokenJson.error) {
      throw new ApiDomainException(
        HttpStatus.BAD_GATEWAY,
        ErrorCode.OAUTH_PROVIDER_ERROR,
        'GitHub OAuth2 không trả về access token hợp lệ.',
      );
    }

    const ghHeaders = {
      Authorization: `Bearer ${tokenJson.access_token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'TryVibe-Fashion-Atelier',
    };

    const [userRes, emailsRes] = await Promise.all([
      this.fetchWithTimeout('https://api.github.com/user', {
        method: 'GET',
        headers: ghHeaders,
      }),
      this.fetchWithTimeout('https://api.github.com/user/emails', {
        method: 'GET',
        headers: ghHeaders,
      }),
    ]);

    if (!userRes.ok) {
      throw new ApiDomainException(
        HttpStatus.BAD_GATEWAY,
        ErrorCode.OAUTH_PROVIDER_ERROR,
        'Không thể lấy thông tin hồ sơ từ GitHub.',
      );
    }

    const ghUser = (await userRes.json()) as {
      id?: number | string;
      login?: string;
      name?: string | null;
      email?: string | null;
      avatar_url?: string | null;
    };

    let verifiedEmail: string | null = null;
    if (emailsRes.ok) {
      const emails = (await emailsRes.json()) as Array<{
        email?: string;
        primary?: boolean;
        verified?: boolean;
      }>;
      if (Array.isArray(emails)) {
        const primaryVerified = emails.find((e) => e.primary && e.verified && e.email);
        const anyVerified = emails.find((e) => e.verified && e.email);
        verifiedEmail = (primaryVerified?.email ?? anyVerified?.email ?? null)?.trim().toLowerCase() || null;
      }
    }

    if (!ghUser.id) {
      throw new ApiDomainException(
        HttpStatus.BAD_GATEWAY,
        ErrorCode.OAUTH_PROVIDER_ERROR,
        'Hồ sơ GitHub không trả về định danh hợp lệ.',
      );
    }

    if (!verifiedEmail) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.OAUTH_EMAIL_UNVERIFIED,
        'Tài khoản GitHub của bạn chưa có email chính đã xác minh (verified primary email).',
      );
    }

    return {
      providerAccountId: String(ghUser.id),
      email: verifiedEmail,
      emailVerified: true,
      fullName:
        ghUser.name?.trim() ||
        ghUser.login?.trim() ||
        verifiedEmail.split('@')[0] ||
        'Khách hàng TryVibe',
      avatarUrl: ghUser.avatar_url?.trim() || null,
    };
  }

  private async fetchWithTimeout(url: string, init: RequestInit): Promise<globalThis.Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), OAUTH_HTTP_TIMEOUT_MS);
    try {
      return await fetch(url, {
        ...init,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }
}
