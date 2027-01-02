import {
  ADMIN_PORTAL_ROLES,
  HTTP_HEADERS,
  Permission,
  Portal,
  Role,
  canAccessPortal,
  hasPermission,
  isMfaRequiredForRoles,
  type ApiError,
  type ApiResponse,
  type RefreshResponse,
  type UserSummaryDto,
} from '@atelier/contracts';
import { hasControlChars } from './admin-format';

export interface AdminStoredSession {
  accessToken: string;
  csrfToken: string;
  mfaRequired: boolean;
  mfaVerified: boolean;
  user: UserSummaryDto;
}

export type AdminSessionChangeReason =
  | 'updated'
  | 'refreshed'
  | 'logout'
  | 'expired';

export type AdminSessionListener = (
  session: AdminStoredSession | null,
  reason: AdminSessionChangeReason,
) => void;

export interface ApiFetchResult<T> {
  ok: boolean;
  status: number;
  data: T | null;
  error: ApiError | null;
  headers: Headers | null;
}

const LEGACY_STORAGE_KEY = 'atelier_admin_session_v1';
const SESSION_HINT_KEY = 'atelier_admin_has_session';
const REVOKED_NOTICE_KEY = 'atelier_admin_revoked_notice_vi';
const REFRESH_ENDPOINT = '/api/v1/auth/refresh';
const JWT_EXPIRY_SKEW_SECONDS = 15;
const SESSION_EXPIRED_MESSAGE_VI =
  'Phiên đăng nhập quản trị đã hết hạn hoặc thiếu mã xác thực. Vui lòng đăng nhập lại.';

let memorySession: AdminStoredSession | null = null;
let memoryRevokedNoticeVi: string | null = null;
let activeRefreshPromise: Promise<string | null> | null = null;
const sessionListeners = new Set<AdminSessionListener>();

function notifySessionListeners(
  session: AdminStoredSession | null,
  reason: AdminSessionChangeReason,
): void {
  sessionListeners.forEach((listener) => {
    try {
      listener(session, reason);
    } catch {
      // Isolate individual subscriber errors
    }
  });
}

export function subscribeAdminSession(
  listener: AdminSessionListener,
): () => void {
  sessionListeners.add(listener);
  return () => {
    sessionListeners.delete(listener);
  };
}

function isValidAdminPortalUser(
  user: UserSummaryDto | null | undefined,
): user is UserSummaryDto {
  if (!user || !Array.isArray(user.roles) || user.roles.length === 0) {
    return false;
  }
  const hasInternalRole = user.roles.some((role) =>
    ADMIN_PORTAL_ROLES.includes(role),
  );
  return hasInternalRole && canAccessPortal(user.roles, Portal.ADMIN_PORTAL);
}

function normalizeStoredSession(raw: unknown): AdminStoredSession | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Partial<AdminStoredSession>;
  const accessToken =
    typeof candidate.accessToken === 'string'
      ? candidate.accessToken.trim()
      : '';
  if (!accessToken || !candidate.user || !Array.isArray(candidate.user.roles)) {
    return null;
  }
  return {
    accessToken,
    csrfToken:
      typeof candidate.csrfToken === 'string' ? candidate.csrfToken : '',
    mfaRequired: Boolean(candidate.mfaRequired),
    mfaVerified: Boolean(candidate.mfaVerified),
    user: candidate.user,
  };
}

function decodeBase64UrlToUtf8(segment: string): string | null {
  try {
    const base64 = segment.replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=');
    if (typeof atob === 'function') {
      const binary = atob(padded);
      const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
      if (typeof TextDecoder !== 'undefined') {
        return new TextDecoder().decode(bytes);
      }
      return binary;
    }
    if (typeof Buffer !== 'undefined') {
      return Buffer.from(padded, 'base64').toString('utf8');
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Client-side optimization to detect an expired or about-to-expire RS256 JWT
 * before dispatching a protected Admin request. Never replaces server RS256 verification.
 */
export function isJwtExpiringSoon(
  token: string | null | undefined,
  skewSeconds = JWT_EXPIRY_SKEW_SECONDS,
): boolean {
  if (!token) return false;
  const trimmed = token.trim();
  const segments = trimmed.split('.');
  if (segments.length !== 3 || !segments[1]) {
    return false;
  }
  const decoded = decodeBase64UrlToUtf8(segments[1]);
  if (!decoded) return false;
  try {
    const payload = JSON.parse(decoded) as { exp?: unknown };
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
      return false;
    }
    const nowSeconds = Math.floor(Date.now() / 1000);
    return nowSeconds + skewSeconds >= payload.exp;
  } catch {
    return false;
  }
}

function extractNormalizedPathname(path: string): string {
  try {
    const parsed = path.startsWith('http')
      ? new URL(path)
      : new URL(path.startsWith('/') ? path : `/${path}`, 'http://localhost');
    return parsed.pathname.toLowerCase();
  } catch {
    return (path.split('?')[0] ?? path).toLowerCase();
  }
}

function isPublicAuthPath(path: string): boolean {
  const pathname = extractNormalizedPathname(path);
  return (
    pathname.endsWith('/auth/login') ||
    pathname.endsWith('/auth/refresh') ||
    pathname.endsWith('/auth/logout') ||
    pathname.endsWith('/auth/register') ||
    pathname.endsWith('/auth/forgot-password') ||
    pathname.endsWith('/auth/reset-password') ||
    pathname.endsWith('/auth/first-run-status') ||
    pathname.endsWith('/auth/first-run-claim') ||
    pathname.endsWith('/auth/recovery-reset-password') ||
    pathname.endsWith('/public/agency-profile') ||
    pathname.includes('/auth/oauth/') ||
    pathname === '/health' ||
    pathname === '/ready'
  );
}

function isCredentialVerifyPath(path: string): boolean {
  const pathname = extractNormalizedPathname(path);
  return (
    pathname.endsWith('/auth/2fa/totp/verify') ||
    pathname.endsWith('/auth/2fa/email-otp/verify') ||
    pathname.endsWith('/auth/change-password') ||
    pathname.endsWith('/auth/me/profile') ||
    pathname.endsWith('/auth/me/recovery-codes/regenerate') ||
    pathname.includes('/admin/agency-settings')
  );
}

function hasCustomAuthorizationHeader(
  customHeaders?: Record<string, string>,
): boolean {
  if (!customHeaders) return false;
  return Object.entries(customHeaders).some(
    ([k, v]) => k.toLowerCase() === 'authorization' && v.trim().length > 0,
  );
}

function isTokenLevelAuthFailureMessage(message: string | undefined): boolean {
  if (!message) return false;
  const lower = message.toLowerCase();
  return (
    lower.includes('missing or malformed authorization bearer token') ||
    lower.includes('empty bearer token') ||
    lower.includes('access token has expired') ||
    lower.includes('access token has been revoked') ||
    lower.includes('invalid rs256 jwt signature') ||
    lower.includes('malformed jwt') ||
    lower.includes('thiếu authorization bearer token') ||
    lower.includes('access token không hợp lệ hoặc đã hết hạn')
  );
}

function normalizeUnauthorizedError(
  err: ApiError | null,
  status: number,
  fallbackMessage: string,
): ApiError {
  if (
    status === 401 &&
    (!err?.message || isTokenLevelAuthFailureMessage(err.message))
  ) {
    return {
      code: err?.code || 'UNAUTHORIZED',
      message: SESSION_EXPIRED_MESSAGE_VI,
      ...(err?.details !== undefined ? { details: err.details } : {}),
    };
  }
  return (
    err ?? {
      code: 'INTERNAL_ERROR',
      message: fallbackMessage,
    }
  );
}

function isLocalHostname(hostname: string): boolean {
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
    const parsed = new URL(rawUrl);
    return isLocalHostname(parsed.hostname);
  } catch {
    return /^(?:https?|wss?):\/\/(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(?::\d+)?(?:\/|$)/i.test(
      rawUrl,
    );
  }
}

let latchedSameOriginProxyBrowserOrigin: string | null = null;

function getBrowserLocationPort(): string {
  if (typeof window === 'undefined' || !window.location) return '';
  if (typeof window.location.port === 'string' && window.location.port) {
    return window.location.port;
  }
  const host = window.location.host || '';
  const colonIdx = host.lastIndexOf(':');
  return colonIdx > 0 && !host.endsWith(']') ? host.slice(colonIdx + 1) : '';
}

function isSameOriginProxyLatchedForBrowser(): boolean {
  if (typeof window === 'undefined' || !window.location) return false;
  return latchedSameOriginProxyBrowserOrigin === (window.location.origin || '');
}

export function latchSameOriginBffProxyForBrowser(): boolean {
  if (
    typeof window !== 'undefined' &&
    window.location?.origin &&
    getBrowserLocationPort() !== '4000'
  ) {
    latchedSameOriginProxyBrowserOrigin = window.location.origin;
    return true;
  }
  return false;
}

function shouldFallbackLocalBffToSameOriginProxy(targetUrl: string): boolean {
  if (typeof window === 'undefined' || !window.location) return false;
  if (getBrowserLocationPort() === '4000') return false;
  return pointsToLocalhost(targetUrl);
}

export function resetSameOriginBffProxyLatch(): void {
  latchedSameOriginProxyBrowserOrigin = null;
}

export function resolveAdminOAuthStartBaseUrl(): string {
  const configured = process.env.NEXT_PUBLIC_BFF_URL?.trim().replace(/\/+$/, '');
  if (configured && !pointsToLocalhost(configured)) {
    return configured;
  }
  return '';
}

export function getBffBaseUrl(): string {
  const configured = process.env.NEXT_PUBLIC_BFF_URL?.trim().replace(/\/+$/, '');
  if (typeof window !== 'undefined') {
    if (isSameOriginProxyLatchedForBrowser()) {
      return '';
    }
    const host = window.location?.hostname || '';
    const isLocalBrowser = isLocalHostname(host);
    if (!isLocalBrowser) {
      if (!configured || pointsToLocalhost(configured)) {
        return '';
      }
      return configured;
    }
    if (!configured) {
      return `http://${host}:4000`;
    }
    try {
      const parsed = new URL(configured);
      if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') {
        parsed.hostname = host;
        return parsed.toString().replace(/\/+$/, '');
      }
    } catch {
      // Keep configured URL as-is
    }
    return configured;
  }
  return (
    configured ||
    process.env.BFF_INTERNAL_URL?.trim().replace(/\/+$/, '') ||
    'http://localhost:4000'
  );
}

export function getStorefrontBaseUrl(): string {
  const configured = process.env.NEXT_PUBLIC_STOREFRONT_URL?.trim().replace(/\/+$/, '');
  if (typeof window !== 'undefined') {
    const host = window.location?.hostname || '';
    if (isLocalHostname(host)) {
      if (!configured) return `http://${host}:3000`;
      try {
        const parsed = new URL(configured);
        if (isLocalHostname(parsed.hostname)) {
          parsed.hostname = host;
          return parsed.toString().replace(/\/+$/, '');
        }
      } catch {
        // Keep configured URL as-is
      }
      return configured;
    }
    if (configured && !pointsToLocalhost(configured)) return configured;
    const proto = window.location.protocol || 'https:';
    const rawPort = window.location.port || '';
    if (host.includes('-3001.')) {
      return `${proto}//${host.replace('-3001.', '-3000.')}`;
    }
    if (host.startsWith('admin.') && host.length > 6) {
      const portPart = rawPort ? `:${rawPort === '3001' ? '3000' : rawPort}` : '';
      return `${proto}//${host.slice(6)}${portPart}`;
    }
    if (host) {
      const portPart =
        !rawPort || rawPort === '80' || rawPort === '443'
          ? ''
          : `:${rawPort === '3001' ? '3000' : rawPort}`;
      return `${proto}//${host}${portPart}`;
    }
  }
  return configured || 'http://127.0.0.1:3000';
}

export function buildStorefrontLiveUrl(pathname = '/'): string {
  const envOrigin = (
    process.env.NEXT_PUBLIC_STOREFRONT_URL || 'http://localhost:3000'
  )
    .trim()
    .replace(/\/+$/, '');
  const base =
    typeof window !== 'undefined' ? getStorefrontBaseUrl() : envOrigin;
  const normalizedPath = pathname.startsWith('/') ? pathname : `/${pathname}`;
  return `${base}${normalizedPath}`;
}

/**
 * Validates and normalizes an Admin media URL (`https?://`, relative `/storage/`,
 * or verified Storefront static WebP paths `/campaigns/`, `/products/`, `/studio-looks/`).
 * Rejects dangerous schemes (`data:`, `javascript:`, `vbscript:`, `blob:`) and
 * backslash / protocol-relative authority bypasses (`//`, `\\`, `%5c`).
 * Rewrites internal MinIO (:9000) and BFF (:4000) URLs to same-origin proxy paths
 * (`/storage/...`, `/api/...`, `/bff/...`) when the Admin Portal runs on a non-localhost
 * origin (e.g. VS Code Dev Tunnels `*.devtunnels.ms`, LAN IP, or production domain).
 */
export function normalizeAdminMediaUrl(
  url: string | null | undefined,
): string {
  if (!url) return '';
  const trimmed = url.trim();
  if (!trimmed) return '';
  if (
    hasControlChars(trimmed) ||
    trimmed.startsWith('//') ||
    trimmed.includes('\\') ||
    /%5c/i.test(trimmed)
  ) {
    return '';
  }

  if (trimmed.startsWith('/storage/')) {
    try {
      const parsed = new URL(trimmed, 'http://localhost');
      if (
        parsed.origin !== 'http://localhost' ||
        !parsed.pathname.startsWith('/storage/')
      ) {
        return '';
      }
      return trimmed;
    } catch {
      return '';
    }
  }

  if (
    trimmed.startsWith('/atelier-public/') ||
    trimmed.startsWith('/atelier-garments/') ||
    trimmed.startsWith('/atelier-assets/')
  ) {
    try {
      const rewritten = `/storage${trimmed}`;
      const parsed = new URL(rewritten, 'http://localhost');
      if (
        parsed.origin !== 'http://localhost' ||
        !parsed.pathname.startsWith('/storage/')
      ) {
        return '';
      }
      return rewritten;
    } catch {
      return '';
    }
  }

  if (
    trimmed.startsWith('/campaigns/') ||
    trimmed.startsWith('/products/') ||
    trimmed.startsWith('/studio-looks/')
  ) {
    try {
      const parsed = new URL(trimmed, 'http://localhost');
      if (
        parsed.origin !== 'http://localhost' ||
        (!parsed.pathname.startsWith('/campaigns/') &&
          !parsed.pathname.startsWith('/products/') &&
          !parsed.pathname.startsWith('/studio-looks/'))
      ) {
        return '';
      }
      return `${getStorefrontBaseUrl()}${parsed.pathname}${parsed.search}${parsed.hash}`;
    } catch {
      return '';
    }
  }

  if (!/^https?:\/\//i.test(trimmed)) {
    return '';
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return '';
  }

  const isRemoteBrowser =
    typeof window !== 'undefined' &&
    !isLocalHostname(window.location?.hostname || '');

  if (!isRemoteBrowser) {
    return trimmed;
  }

  const hostname = parsed.hostname.toLowerCase();
  const isInternalMinio =
    (isLocalHostname(hostname) ||
      hostname === 'atelier-minio' ||
      hostname === 'minio') &&
    (parsed.port === '9000' || (!parsed.port && hostname === 'atelier-minio'));
  if (isInternalMinio) {
    const cleanPath = parsed.pathname.startsWith('/')
      ? parsed.pathname
      : `/${parsed.pathname}`;
    return `/storage${cleanPath}${parsed.search}${parsed.hash}`;
  }

  const isInternalBff =
    (isLocalHostname(hostname) || hostname === 'bff') &&
    parsed.port === '4000';
  if (isInternalBff) {
    const cleanPath = parsed.pathname.startsWith('/')
      ? parsed.pathname
      : `/${parsed.pathname}`;
    return `${cleanPath}${parsed.search}${parsed.hash}`;
  }

  return trimmed;
}

function getTrustedBrowserOriginFallback(): string {
  if (typeof window !== 'undefined' && window.location) {
    if (
      typeof window.location.origin === 'string' &&
      /^https?:\/\//i.test(window.location.origin)
    ) {
      return window.location.origin;
    }
    const proto = window.location.protocol || 'http:';
    const host = window.location.host || window.location.hostname || 'localhost';
    if (proto === 'http:' || proto === 'https:') {
      return `${proto}//${host}`;
    }
  }
  return 'http://localhost';
}

/**
 * Resolves a request path/URL strictly within the trusted Admin BFF origin
 * (`getBffBaseUrl()` or same-origin proxy when `getBffBaseUrl()` is empty).
 * Returns `null` for any cross-origin, protocol-relative, backslash, or
 * non-HTTP(S) target so `Authorization` and `X-CSRF-Token` can NEVER leak.
 */
export function resolveTrustedAdminBffUrl(pathOrUrl: string): string | null {
  if (typeof pathOrUrl !== 'string') return null;
  const trimmed = pathOrUrl.trim();
  if (!trimmed) return null;
  if (hasControlChars(trimmed)) return null;
  if (
    trimmed.startsWith('//') ||
    trimmed.includes('\\') ||
    /%5c/i.test(trimmed)
  ) {
    return null;
  }

  const bffBase = getBffBaseUrl();
  const isAbsolute = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed);

  if (isAbsolute) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    const expectedBase = bffBase || getTrustedBrowserOriginFallback();
    let expectedOrigin: string;
    try {
      expectedOrigin = new URL(expectedBase).origin;
    } catch {
      return null;
    }
    if (parsed.origin !== expectedOrigin) {
      return null;
    }
    return parsed.toString();
  }

  const normalizedPath = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  const candidate = `${bffBase}${normalizedPath}`;
  try {
    const originBase = bffBase || getTrustedBrowserOriginFallback();
    const parsed = new URL(candidate, originBase);
    if (parsed.origin !== new URL(originBase).origin) {
      return null;
    }
    return candidate;
  } catch {
    return null;
  }
}

function generateCorrelationId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `adm-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function randomHex(byteLength: number): string {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(byteLength);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  let out = '';
  for (let i = 0; i < byteLength; i += 1) {
    out += Math.floor(Math.random() * 256)
      .toString(16)
      .padStart(2, '0');
  }
  return out;
}

export function generateW3cTraceparent(): string {
  return `00-${randomHex(16)}-${randomHex(8)}-01`;
}

function readCookie(name: string): string | null {
  if (typeof document === 'undefined') return null;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = document.cookie.match(new RegExp(`(?:^|;\\s*)${escaped}=([^;]*)`));
  return match?.[1] ? decodeURIComponent(match[1]) : null;
}

function purgeLegacySessionStorage(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(LEGACY_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

export function hasAdminSessionHint(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.sessionStorage.getItem(SESSION_HINT_KEY) === '1';
  } catch {
    return false;
  }
}

export function getAdminSession(): AdminStoredSession | null {
  // Never read tokens from sessionStorage; purge any legacy pre-hardening entry
  purgeLegacySessionStorage();
  if (!memorySession) return null;
  const validMemory = normalizeStoredSession(memorySession);
  memorySession = validMemory;
  return memorySession;
}

export function hasAdminPermission(
  roles: readonly Role[],
  permission: Permission,
  grantedPermissions?: readonly Permission[] | null,
): boolean {
  if (!roles || roles.length === 0) return false;
  if (roles.includes(Role.SUPER_ADMIN)) return true;
  if (Array.isArray(grantedPermissions)) {
    return grantedPermissions.includes(permission);
  }
  const sessionUser = getAdminSession()?.user;
  const sessionMatchesRoles =
    Boolean(sessionUser) &&
    Array.isArray(sessionUser?.permissions) &&
    sessionUser!.roles.length === roles.length &&
    roles.every((r) => sessionUser!.roles.includes(r));
  if (sessionMatchesRoles) {
    return sessionUser!.permissions.includes(permission);
  }
  return hasPermission(roles, permission);
}

export function hasAnyAdminPermission(
  roles: readonly Role[],
  permissions: readonly Permission[],
  grantedPermissions?: readonly Permission[] | null,
): boolean {
  return permissions.some((perm) =>
    hasAdminPermission(roles, perm, grantedPermissions),
  );
}

export function setAdminSession(
  session: AdminStoredSession | null,
  reason?: AdminSessionChangeReason,
): void {
  const normalized = session ? normalizeStoredSession(session) : null;
  const previous = memorySession;
  memorySession = normalized;
  if (typeof window !== 'undefined') {
    try {
      window.sessionStorage.removeItem(LEGACY_STORAGE_KEY);
      if (normalized) {
        // Store only a non-secret boolean hint for F5 silent refresh via HttpOnly cookie
        window.sessionStorage.setItem(SESSION_HINT_KEY, '1');
      } else {
        window.sessionStorage.removeItem(SESSION_HINT_KEY);
      }
    } catch {
      // Ignore storage errors
    }
  }
  const effectiveReason: AdminSessionChangeReason =
    reason ?? (normalized ? 'updated' : 'logout');
  if (
    previous !== null ||
    normalized !== null ||
    effectiveReason === 'expired'
  ) {
    notifySessionListeners(normalized, effectiveReason);
  }
}

export function clearAdminSession(
  reason: 'logout' | 'expired' = 'logout',
): void {
  if (reason === 'logout') {
    memoryRevokedNoticeVi = null;
    try {
      if (typeof window !== 'undefined' && window.sessionStorage) {
        window.sessionStorage.removeItem(REVOKED_NOTICE_KEY);
      }
    } catch {
      // Ignore storage errors
    }
  }
  setAdminSession(null, reason);
}

export function recordAdminSessionRevokedNoticeVi(messageVi: string): void {
  const clean = messageVi.trim();
  if (!clean) return;
  memoryRevokedNoticeVi = clean;
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      window.sessionStorage.setItem(REVOKED_NOTICE_KEY, clean);
    }
  } catch {
    // Ignore storage errors
  }
}

export function consumeAdminSessionRevokedNoticeVi(): string | null {
  let msg = memoryRevokedNoticeVi;
  memoryRevokedNoticeVi = null;
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      const stored = window.sessionStorage.getItem(REVOKED_NOTICE_KEY);
      if (stored) {
        window.sessionStorage.removeItem(REVOKED_NOTICE_KEY);
        if (!msg) msg = stored;
      }
    }
  } catch {
    // Ignore storage errors
  }
  return msg;
}

export function enforceAdminMfaStepUpOnSession(): void {
  const current = getAdminSession();
  if (!current || current.mfaVerified || current.mfaRequired) return;
  setAdminSession(
    {
      ...current,
      mfaRequired: true,
      mfaVerified: false,
    },
    'updated',
  );
}

function getEffectiveCsrfToken(): string | null {
  const cookieToken = readCookie('atelier_csrf_token');
  if (cookieToken) {
    return cookieToken;
  }
  const session = getAdminSession();
  return session?.csrfToken || null;
}

async function performSilentRefresh(): Promise<string | null> {
  if (activeRefreshPromise) {
    return activeRefreshPromise;
  }

  activeRefreshPromise = (async () => {
    try {
      const csrfToken = getEffectiveCsrfToken();
      const headers = new Headers({
        Accept: 'application/json',
        [HTTP_HEADERS.CORRELATION_ID]: generateCorrelationId(),
        traceparent: generateW3cTraceparent(),
      });
      if (csrfToken) {
        headers.set(HTTP_HEADERS.CSRF_TOKEN, csrfToken);
      }

      const refreshTarget = `${getBffBaseUrl()}${REFRESH_ENDPOINT}`;
      let response: Response;
      try {
        response = await fetch(refreshTarget, {
          method: 'POST',
          credentials: 'include',
          headers,
          signal: AbortSignal.timeout(10000),
        });
      } catch (err) {
        if (
          err instanceof TypeError &&
          shouldFallbackLocalBffToSameOriginProxy(refreshTarget)
        ) {
          latchedSameOriginProxyBrowserOrigin = window.location.origin || '';
          response = await fetch(REFRESH_ENDPOINT, {
            method: 'POST',
            credentials: 'include',
            headers,
            signal: AbortSignal.timeout(10000),
          });
        } else {
          throw err;
        }
      }

      if (response.status === 401 || response.status === 403) {
        if (response.status === 403) {
          const errJson = (await response
            .clone()
            .json()
            .catch(() => null)) as ApiResponse<unknown> | null;
          if (String(errJson?.error?.code ?? '') === 'ACCOUNT_LOCKED') {
            recordAdminSessionRevokedNoticeVi(
              'Tài khoản quản trị của bạn đã bị tạm khóa. Vui lòng liên hệ Quản trị viên.',
            );
          }
        }
        clearAdminSession('expired');
        return null;
      }

      if (!response.ok) {
        // Preserve session across transient 5xx restarts instead of wiping valid local state
        return null;
      }

      const payload = (await response.json()) as ApiResponse<RefreshResponse>;
      const refreshedToken = payload?.data?.accessToken?.trim() ?? '';
      if (!payload?.success || !refreshedToken) {
        clearAdminSession('expired');
        return null;
      }

      const current = getAdminSession();
      const refreshedUser = payload.data?.user ?? current?.user ?? null;
      const hasRolesList = Boolean(
        refreshedUser && Array.isArray(refreshedUser.roles),
      );

      // Guard against cross-portal cookie collision or demotion from staff to CUSTOMER
      if (!isValidAdminPortalUser(refreshedUser)) {
        if (hasRolesList) {
          recordAdminSessionRevokedNoticeVi(
            'Quyền truy cập Cổng Quản Trị của tài khoản đã được thu hồi (chuyển về vai trò Khách hàng).',
          );
        }
        clearAdminSession('expired');
        return null;
      }

      const mfaRequiredByRole = isMfaRequiredForRoles(refreshedUser.roles);
      const mfaVerified =
        typeof refreshedUser.mfaVerified === 'boolean'
          ? refreshedUser.mfaVerified
          : payload.data?.mfaRequired === true
            ? false
            : (current?.mfaVerified ?? !mfaRequiredByRole);
      const mfaRequired =
        typeof payload.data?.mfaRequired === 'boolean'
          ? payload.data.mfaRequired
          : mfaRequiredByRole && !mfaVerified;

      const updated: AdminStoredSession = {
        accessToken: refreshedToken,
        csrfToken:
          payload.data?.csrfToken || current?.csrfToken || csrfToken || '',
        mfaRequired,
        mfaVerified,
        user: {
          ...refreshedUser,
          mfaVerified,
        },
      };
      setAdminSession(updated, 'refreshed');
      return updated.accessToken;
    } catch {
      return null;
    } finally {
      activeRefreshPromise = null;
    }
  })();

  return activeRefreshPromise;
}

export async function refreshAdminSession(): Promise<AdminStoredSession | null> {
  const token = await performSilentRefresh();
  return token ? getAdminSession() : null;
}

export interface AdminFetchOptions extends Omit<RequestInit, 'headers'> {
  headers?: Record<string, string>;
  skipAuthRefresh?: boolean;
  timeoutMs?: number;
}

type AuthExecutionResult =
  | { response: Response; sessionExpired: false }
  | { response: null; sessionExpired: true };

async function executeWithAuthRecovery(
  path: string,
  options: {
    customHeaders?: Record<string, string>;
    skipAuthRefresh: boolean;
    execute: (overrideToken?: string) => Promise<Response>;
  },
): Promise<AuthExecutionResult> {
  const { customHeaders, skipAuthRefresh, execute } = options;
  const requiresBearer =
    !isPublicAuthPath(path) && !hasCustomAuthorizationHeader(customHeaders);

  let tokenToUse: string | null =
    getAdminSession()?.accessToken?.trim() || null;

  if (requiresBearer) {
    if (!tokenToUse) {
      if (!skipAuthRefresh) {
        tokenToUse = await performSilentRefresh();
      }
      if (!tokenToUse) {
        clearAdminSession('expired');
        return { response: null, sessionExpired: true };
      }
    } else if (!skipAuthRefresh && isJwtExpiringSoon(tokenToUse)) {
      const strictlyExpired = isJwtExpiringSoon(tokenToUse, 0);
      const refreshed = await performSilentRefresh();
      if (refreshed) {
        tokenToUse = refreshed;
      } else if (strictlyExpired && !getAdminSession()) {
        return { response: null, sessionExpired: true };
      }
    }
  }

  let response = await execute(tokenToUse ?? undefined);

  if (response.status === 401 && !skipAuthRefresh && requiresBearer) {
    let shouldAttemptRefresh = true;
    if (isCredentialVerifyPath(path)) {
      try {
        const cloned = (await response
          .clone()
          .json()) as ApiResponse<unknown> | null;
        const msg = cloned?.error?.message;
        shouldAttemptRefresh =
          isTokenLevelAuthFailureMessage(msg) ||
          (Boolean(tokenToUse) && isJwtExpiringSoon(tokenToUse, 0));
      } catch {
        shouldAttemptRefresh =
          Boolean(tokenToUse) && isJwtExpiringSoon(tokenToUse, 0);
      }
    }

    if (shouldAttemptRefresh) {
      // If another parallel request already refreshed the token while we were in-flight,
      // reuse it directly without triggering a duplicate refresh rotation.
      const latestToken = getAdminSession()?.accessToken?.trim() || null;
      if (
        latestToken &&
        latestToken !== tokenToUse &&
        !isJwtExpiringSoon(latestToken, 0)
      ) {
        response = await execute(latestToken);
      } else {
        const refreshed = await performSilentRefresh();
        if (refreshed) {
          response = await execute(refreshed);
        }
      }

      if (response.status === 401) {
        try {
          const clonedAfter = (await response
            .clone()
            .json()) as ApiResponse<unknown> | null;
          if (
            !isCredentialVerifyPath(path) &&
            isTokenLevelAuthFailureMessage(clonedAfter?.error?.message)
          ) {
            clearAdminSession('expired');
          }
        } catch {
          // Ignore non-JSON body inspection failures
        }
      }
    }
  }

  if (response.status === 403 && !skipAuthRefresh && requiresBearer) {
    const cloned = (await response
      .clone()
      .json()
      .catch(() => null)) as ApiResponse<unknown> | null;
    const errCode = cloned?.error?.code;

    if (errCode === 'PERMISSION_REVOKED') {
      const latestToken = getAdminSession()?.accessToken?.trim() || null;
      if (
        latestToken &&
        latestToken !== tokenToUse &&
        !isJwtExpiringSoon(latestToken, 0)
      ) {
        response = await execute(latestToken);
      } else {
        const refreshed = await performSilentRefresh();
        if (refreshed) {
          response = await execute(refreshed);
        } else if (!getAdminSession()) {
          return { response: null, sessionExpired: true };
        }
      }
    }

    if (response.status === 403) {
      const after403 =
        errCode === 'PERMISSION_REVOKED'
          ? ((await response
              .clone()
              .json()
              .catch(() => null)) as ApiResponse<unknown> | null)
          : cloned;
      if (after403?.error?.code === 'MFA_REQUIRED') {
        enforceAdminMfaStepUpOnSession();
      }
    }
  }

  return { response, sessionExpired: false };
}

async function adminFetchCore<T>(
  path: string,
  options: AdminFetchOptions,
  config: {
    accept: string;
    defaultTimeoutMs: number;
    jsonContentType?: boolean;
    decode: (response: Response) => Promise<ApiFetchResult<T>>;
  },
): Promise<ApiFetchResult<T>> {
  const {
    headers: customHeaders,
    skipAuthRefresh = false,
    timeoutMs = config.defaultTimeoutMs,
    ...rest
  } = options;

  const url = resolveTrustedAdminBffUrl(path);
  if (!url) {
    return {
      ok: false,
      status: 403,
      data: null,
      error: {
        code: 'FORBIDDEN',
        message: 'Đã chặn yêu cầu tới địa chỉ ngoài phạm vi máy chủ quản trị.',
      },
      headers: null,
    };
  }

  const execute = async (overrideToken?: string): Promise<Response> => {
    const session = getAdminSession();
    const token = (overrideToken ?? session?.accessToken)?.trim();
    const csrfToken = getEffectiveCsrfToken();

    const reqHeaders = new Headers({
      Accept: config.accept,
      [HTTP_HEADERS.CORRELATION_ID]: generateCorrelationId(),
      traceparent: generateW3cTraceparent(),
    });

    if (
      config.jsonContentType &&
      rest.body &&
      !(rest.body instanceof FormData)
    ) {
      reqHeaders.set('Content-Type', 'application/json');
    }
    if (token) {
      reqHeaders.set(HTTP_HEADERS.AUTHORIZATION, `Bearer ${token}`);
    }
    if (csrfToken) {
      reqHeaders.set(HTTP_HEADERS.CSRF_TOKEN, csrfToken);
    }
    if (customHeaders) {
      Object.entries(customHeaders).forEach(([k, v]) => reqHeaders.set(k, v));
    }

    const reqInit: RequestInit = {
      ...rest,
      credentials: 'include',
      headers: reqHeaders,
      signal: rest.signal ?? AbortSignal.timeout(timeoutMs),
    };
    try {
      return await fetch(url, reqInit);
    } catch (err) {
      if (
        err instanceof TypeError &&
        !rest.signal?.aborted &&
        path.trim().startsWith('/') &&
        shouldFallbackLocalBffToSameOriginProxy(url)
      ) {
        latchSameOriginBffProxyForBrowser();
        return fetch(path.trim(), reqInit);
      }
      throw err;
    }
  };

  try {
    const outcome = await executeWithAuthRecovery(path, {
      customHeaders,
      skipAuthRefresh,
      execute,
    });
    if (outcome.sessionExpired) {
      return {
        ok: false,
        status: 401,
        data: null,
        error: {
          code: 'UNAUTHORIZED',
          message: SESSION_EXPIRED_MESSAGE_VI,
        },
        headers: null,
      };
    }
    return await config.decode(outcome.response);
  } catch (err) {
    return {
      ok: false,
      status: 0,
      data: null,
      error: {
        code: 'DEPENDENCY_UNAVAILABLE',
        message:
          err instanceof Error
            ? `Không thể kết nối BFF: ${err.message}`
            : 'Không thể kết nối BFF.',
      },
      headers: null,
    };
  }
}

export async function adminFetch<T>(
  path: string,
  options: AdminFetchOptions = {},
): Promise<ApiFetchResult<T>> {
  return adminFetchCore<T>(path, options, {
    accept: 'application/json',
    defaultTimeoutMs: 12000,
    jsonContentType: true,
    decode: async (response) => {
      let json: ApiResponse<T> | null = null;
      try {
        json = (await response.json()) as ApiResponse<T>;
      } catch {
        json = null;
      }
      if (!response.ok || (json && !json.success)) {
        return {
          ok: false,
          status: response.status,
          data: null,
          error: normalizeUnauthorizedError(
            json?.error ?? null,
            response.status,
            `Yêu cầu thất bại (HTTP ${response.status})`,
          ),
          headers: response.headers,
        };
      }
      const extracted =
        json && 'data' in json ? json.data : ((json as unknown as T) ?? null);
      return {
        ok: true,
        status: response.status,
        data: extracted,
        error: null,
        headers: response.headers,
      };
    },
  });
}

export interface PaginationMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

export interface PaginatedResult<T> {
  items: T[];
  pagination: PaginationMeta;
}

export function buildQueryString(
  params: Record<string, string | number | boolean | null | undefined>,
): string {
  const search = new URLSearchParams();
  for (const [key, raw] of Object.entries(params)) {
    if (raw === undefined || raw === null) continue;
    const str = typeof raw === 'string' ? raw.trim() : String(raw);
    if (str.length === 0) continue;
    search.set(key, str);
  }
  const qs = search.toString();
  return qs ? `?${qs}` : '';
}

const DEFAULT_LIST_KEYS = [
  'items',
  'list',
  'rows',
  'records',
  'logs',
  'data',
] as const;

export function extractList<T>(
  data: unknown,
  fallbackKeys: readonly string[] = DEFAULT_LIST_KEYS,
): T[] {
  if (Array.isArray(data)) return data as T[];
  if (data && typeof data === 'object') {
    const rec = data as Record<string, unknown>;
    for (const key of [...fallbackKeys, ...DEFAULT_LIST_KEYS]) {
      if (Array.isArray(rec[key])) {
        return rec[key] as T[];
      }
    }
  }
  return [];
}

export function extractPaginatedList<T>(
  data: unknown,
  fallbackKeys: readonly string[] = DEFAULT_LIST_KEYS,
  defaultLimit = 20,
): PaginatedResult<T> {
  const items = extractList<T>(data, fallbackKeys);
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const rec = data as Record<string, unknown>;
    const rawPag =
      rec.pagination && typeof rec.pagination === 'object' && !Array.isArray(rec.pagination)
        ? (rec.pagination as Record<string, unknown>)
        : rec;

    const page = Math.max(1, Number(rawPag.page ?? 1) || 1);
    const limit = Math.max(1, Number(rawPag.limit ?? rawPag.pageSize ?? defaultLimit) || defaultLimit);
    const total = Math.max(
      items.length,
      Number(rawPag.total ?? rawPag.totalCount ?? items.length) || items.length,
    );
    const totalPages = Math.max(
      1,
      Number(rawPag.totalPages ?? Math.ceil(total / limit)) || 1,
    );
    return {
      items,
      pagination: { page, limit, total, totalPages },
    };
  }
  return {
    items,
    pagination: {
      page: 1,
      limit: defaultLimit,
      total: items.length,
      totalPages: Math.max(1, Math.ceil(items.length / defaultLimit)),
    },
  };
}

function startsWithCsvFormulaTrigger(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!;
    const code = value.charCodeAt(i);
    if (code === 0x09 || code === 0x0d) return true;
    if (code <= 0x20 || /\s/.test(ch)) continue;
    return '=+-@'.includes(ch);
  }
  return false;
}

export function isSafeExternalHttpUrl(
  rawUrl: string | null | undefined,
): rawUrl is string {
  if (typeof rawUrl !== 'string' || hasControlChars(rawUrl)) {
    return false;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('/')) {
    return (
      !trimmed.startsWith('//') &&
      !trimmed.startsWith('/\\') &&
      !trimmed.includes('\\') &&
      !/%5c/i.test(trimmed)
    );
  }
  try {
    const parsed = new URL(trimmed);
    return (
      (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
}

export function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : '';
  }
  let str = String(value);
  if (typeof value !== 'boolean' && startsWithCsvFormulaTrigger(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function adminFetchText(
  path: string,
  options: AdminFetchOptions = {},
): Promise<ApiFetchResult<string>> {
  return adminFetchCore<string>(path, options, {
    accept: 'image/svg+xml, text/plain, */*',
    defaultTimeoutMs: 15000,
    decode: async (response) => {
      const text = await response.text();
      if (!response.ok) {
        let parsedErr: ApiError | null = null;
        try {
          parsedErr = (JSON.parse(text) as ApiResponse<unknown>)?.error ?? null;
        } catch {
          parsedErr = null;
        }
        return {
          ok: false,
          status: response.status,
          data: null,
          error: normalizeUnauthorizedError(
            parsedErr,
            response.status,
            `Yêu cầu thất bại (HTTP ${response.status})`,
          ),
          headers: response.headers,
        };
      }
      return {
        ok: true,
        status: response.status,
        data: text,
        error: null,
        headers: response.headers,
      };
    },
  });
}

export async function adminFetchBlob(
  path: string,
  options: AdminFetchOptions = {},
): Promise<ApiFetchResult<Blob>> {
  return adminFetchCore<Blob>(path, options, {
    accept: 'application/pdf, application/octet-stream, */*',
    defaultTimeoutMs: 20000,
    decode: async (response) => {
      if (!response.ok) {
        let parsedErr: ApiError | null = null;
        try {
          parsedErr =
            ((await response.json()) as ApiResponse<unknown>)?.error ?? null;
        } catch {
          parsedErr = null;
        }
        return {
          ok: false,
          status: response.status,
          data: null,
          error: normalizeUnauthorizedError(
            parsedErr,
            response.status,
            `Tải tệp thất bại (HTTP ${response.status})`,
          ),
          headers: response.headers,
        };
      }
      return {
        ok: true,
        status: response.status,
        data: await response.blob(),
        error: null,
        headers: response.headers,
      };
    },
  });
}

export function downloadUtf8BomCsv(
  filename: string,
  headers: readonly string[],
  rows: ReadonlyArray<ReadonlyArray<string | number | boolean | null | undefined>>,
): void {
  const csvLines = [
    headers.map((h) => escapeCsvCell(h)).join(','),
    ...rows.map((row) => row.map((cell) => escapeCsvCell(cell)).join(',')),
  ];
  const bomCsv = `\uFEFF${csvLines.join('\r\n')}`;
  const blob = new Blob([bomCsv], { type: 'text/csv;charset=utf-8;' });
  triggerBlobDownload(blob, filename);
}
