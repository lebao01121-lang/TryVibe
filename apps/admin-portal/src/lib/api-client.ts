import {
  ADMIN_PORTAL_ROLES,
  HTTP_HEADERS,
  Portal,
  canAccessPortal,
  isMfaRequiredForRoles,
  type ApiError,
  type ApiResponse,
  type RefreshResponse,
  type UserSummaryDto,
} from '@atelier/contracts';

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

const STORAGE_KEY = 'atelier_admin_session_v1';
const REFRESH_ENDPOINT = '/api/v1/auth/refresh';
const JWT_EXPIRY_SKEW_SECONDS = 15;
const SESSION_EXPIRED_MESSAGE_VI =
  'Phiên đăng nhập quản trị đã hết hạn hoặc thiếu mã xác thực. Vui lòng đăng nhập lại.';

let memorySession: AdminStoredSession | null = null;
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
    pathname.endsWith('/auth/change-password')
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

export function getBffBaseUrl(): string {
  const configured = process.env.NEXT_PUBLIC_BFF_URL?.trim().replace(/\/+$/, '');
  if (typeof window !== 'undefined') {
    const host = window.location.hostname;
    const isLocalBrowser = host === 'localhost' || host === '127.0.0.1';
    if (!configured) {
      return isLocalBrowser ? `http://${host}:4000` : 'http://localhost:4000';
    }
    if (isLocalBrowser) {
      try {
        const parsed = new URL(configured);
        if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') {
          parsed.hostname = host;
          return parsed.toString().replace(/\/+$/, '');
        }
      } catch {
        // Keep configured URL as-is
      }
    }
    return configured;
  }
  return configured || 'http://localhost:4000';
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

export function getAdminSession(): AdminStoredSession | null {
  if (memorySession) {
    const validMemory = normalizeStoredSession(memorySession);
    if (validMemory) {
      memorySession = validMemory;
      return memorySession;
    }
    memorySession = null;
  }
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    const normalized = normalizeStoredSession(parsed);
    if (normalized) {
      memorySession = normalized;
      return memorySession;
    }
    // Remove corrupted or empty-token session artifacts so protected routes never send headerless requests
    window.sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    return null;
  }
  return null;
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
      if (normalized) {
        window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(normalized));
      } else {
        window.sessionStorage.removeItem(STORAGE_KEY);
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
  setAdminSession(null, reason);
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

      const response = await fetch(`${getBffBaseUrl()}${REFRESH_ENDPOINT}`, {
        method: 'POST',
        credentials: 'include',
        headers,
        signal: AbortSignal.timeout(10000),
      });

      if (response.status === 401 || response.status === 403) {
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

      // Guard against cross-portal cookie collision (e.g. Storefront customer session on localhost)
      if (!isValidAdminPortalUser(refreshedUser)) {
        clearAdminSession('expired');
        return null;
      }

      const mfaRequiredByRole = isMfaRequiredForRoles(refreshedUser.roles);
      const mfaVerified =
        typeof refreshedUser.mfaVerified === 'boolean'
          ? refreshedUser.mfaVerified
          : (current?.mfaVerified ?? !mfaRequiredByRole);

      const updated: AdminStoredSession = {
        accessToken: refreshedToken,
        csrfToken:
          payload.data?.csrfToken || current?.csrfToken || csrfToken || '',
        mfaRequired: mfaRequiredByRole && !mfaVerified,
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

  return { response, sessionExpired: false };
}

export async function adminFetch<T>(
  path: string,
  options: AdminFetchOptions = {},
): Promise<ApiFetchResult<T>> {
  const {
    headers: customHeaders,
    skipAuthRefresh = false,
    timeoutMs = 12000,
    ...rest
  } = options;

  const url = path.startsWith('http')
    ? path
    : `${getBffBaseUrl()}${path.startsWith('/') ? path : `/${path}`}`;

  const execute = async (overrideToken?: string): Promise<Response> => {
    const session = getAdminSession();
    const token = (overrideToken ?? session?.accessToken)?.trim();
    const csrfToken = getEffectiveCsrfToken();

    const reqHeaders = new Headers({
      Accept: 'application/json',
      [HTTP_HEADERS.CORRELATION_ID]: generateCorrelationId(),
      traceparent: generateW3cTraceparent(),
    });

    if (rest.body && !(rest.body instanceof FormData)) {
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

    return fetch(url, {
      ...rest,
      credentials: 'include',
      headers: reqHeaders,
      signal: rest.signal ?? AbortSignal.timeout(timeoutMs),
    });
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

    const { response } = outcome;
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

function escapeCsvCell(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return '';
  let str = String(value);
  if (typeof value === 'string' && /^[=@+\t\r]/.test(str)) {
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
  const {
    headers: customHeaders,
    skipAuthRefresh = false,
    timeoutMs = 15000,
    ...rest
  } = options;

  const url = path.startsWith('http')
    ? path
    : `${getBffBaseUrl()}${path.startsWith('/') ? path : `/${path}`}`;

  const execute = async (overrideToken?: string): Promise<Response> => {
    const session = getAdminSession();
    const token = (overrideToken ?? session?.accessToken)?.trim();
    const csrfToken = getEffectiveCsrfToken();

    const reqHeaders = new Headers({
      Accept: 'image/svg+xml, text/plain, */*',
      [HTTP_HEADERS.CORRELATION_ID]: generateCorrelationId(),
      traceparent: generateW3cTraceparent(),
    });
    if (token) {
      reqHeaders.set(HTTP_HEADERS.AUTHORIZATION, `Bearer ${token}`);
    }
    if (csrfToken) {
      reqHeaders.set(HTTP_HEADERS.CSRF_TOKEN, csrfToken);
    }
    if (customHeaders) {
      Object.entries(customHeaders).forEach(([k, v]) => reqHeaders.set(k, v));
    }

    return fetch(url, {
      ...rest,
      credentials: 'include',
      headers: reqHeaders,
      signal: rest.signal ?? AbortSignal.timeout(timeoutMs),
    });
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

    const { response } = outcome;
    const text = await response.text();
    if (!response.ok) {
      let parsedErr: ApiError | null = null;
      try {
        const json = JSON.parse(text) as ApiResponse<unknown>;
        parsedErr = json?.error ?? null;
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

export async function adminFetchBlob(
  path: string,
  options: AdminFetchOptions = {},
): Promise<ApiFetchResult<Blob>> {
  const {
    headers: customHeaders,
    skipAuthRefresh = false,
    timeoutMs = 20000,
    ...rest
  } = options;

  const url = path.startsWith('http')
    ? path
    : `${getBffBaseUrl()}${path.startsWith('/') ? path : `/${path}`}`;

  const execute = async (overrideToken?: string): Promise<Response> => {
    const session = getAdminSession();
    const token = (overrideToken ?? session?.accessToken)?.trim();
    const csrfToken = getEffectiveCsrfToken();

    const reqHeaders = new Headers({
      Accept: 'application/pdf, application/octet-stream, */*',
      [HTTP_HEADERS.CORRELATION_ID]: generateCorrelationId(),
      traceparent: generateW3cTraceparent(),
    });
    if (token) {
      reqHeaders.set(HTTP_HEADERS.AUTHORIZATION, `Bearer ${token}`);
    }
    if (csrfToken) {
      reqHeaders.set(HTTP_HEADERS.CSRF_TOKEN, csrfToken);
    }
    if (customHeaders) {
      Object.entries(customHeaders).forEach(([k, v]) => reqHeaders.set(k, v));
    }

    return fetch(url, {
      ...rest,
      credentials: 'include',
      headers: reqHeaders,
      signal: rest.signal ?? AbortSignal.timeout(timeoutMs),
    });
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

    const { response } = outcome;
    if (!response.ok) {
      let parsedErr: ApiError | null = null;
      try {
        const json = (await response.json()) as ApiResponse<unknown>;
        parsedErr = json?.error ?? null;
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
    const blob = await response.blob();
    return {
      ok: true,
      status: response.status,
      data: blob,
      error: null,
      headers: response.headers,
    };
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
