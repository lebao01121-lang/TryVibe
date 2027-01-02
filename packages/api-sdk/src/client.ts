import {
  ErrorCode,
  HTTP_HEADERS,
  hasControlChars,
  isMobileClientPlatform,
  type ApiError,
  type ApiResponse,
  type LoginRequest,
  type LoginResponse,
  type RefreshResponse,
  type RegisterRequest,
} from '@atelier/contracts';
import { DEFAULT_CSRF_COOKIE_NAME } from './storage';
import type {
  AtelierApiResult,
  AtelierClient,
  AtelierRequestOptions,
  AuthMeResponse,
  CreateAtelierClientOptions,
  HttpMethod,
  QueryParamValue,
  StoredAuthTokens,
} from './types';

const AUTH_LOGIN_PATH = '/bff/v1/auth/login';
const AUTH_REGISTER_PATH = '/bff/v1/auth/register';
const AUTH_REFRESH_PATH = '/bff/v1/auth/refresh';
const AUTH_LOGOUT_PATH = '/bff/v1/auth/logout';
const AUTH_ME_PATH = '/bff/v1/auth/me';

const STATE_CHANGING_METHODS: ReadonlySet<HttpMethod> = new Set([
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
]);

const DEFAULT_TIMEOUT_MS = 10_000;

function generateRandomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  if (
    typeof globalThis.crypto !== 'undefined' &&
    typeof globalThis.crypto.getRandomValues === 'function'
  ) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < byteLength; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  // W3C Trace Context v00 forbids all-zero trace-id and parent-id
  if (bytes.every((b) => b === 0)) {
    bytes[byteLength - 1] = 1;
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Generates a valid W3C Trace Context v00 `traceparent` header:
 * `00-<32 lowercase hex trace-id>-<16 lowercase hex span-id>-01`
 */
export function generateW3CTraceparent(): string {
  return `00-${generateRandomHex(16)}-${generateRandomHex(8)}-01`;
}

/**
 * Generates a unique request correlation ID across Node, Browser, Capacitor, and React Native.
 */
export function generateCorrelationId(): string {
  if (
    typeof globalThis.crypto !== 'undefined' &&
    typeof globalThis.crypto.randomUUID === 'function'
  ) {
    return globalThis.crypto.randomUUID();
  }
  return `sdk-${Date.now()}-${generateRandomHex(6)}`;
}

function readDocumentCsrfCookie(): string | undefined {
  if (typeof document === 'undefined' || typeof document.cookie !== 'string') {
    return undefined;
  }
  try {
    const escaped = DEFAULT_CSRF_COOKIE_NAME.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = document.cookie.match(new RegExp(`(?:^|;\\s*)${escaped}=([^;]*)`));
    if (!match?.[1]) {
      return undefined;
    }
    const decoded = decodeURIComponent(match[1]).trim();
    return decoded.length > 0 ? decoded : undefined;
  } catch {
    return undefined;
  }
}

export class OffOriginRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OffOriginRequestError';
  }
}

function resolveTrustedOrigin(baseUrl: string): string | null {
  if (baseUrl) {
    try {
      return new URL(baseUrl).origin;
    } catch {
      return null;
    }
  }
  if (
    typeof window !== 'undefined' &&
    typeof window.location?.origin === 'string' &&
    /^https?:\/\//i.test(window.location.origin)
  ) {
    try {
      return new URL(window.location.origin).origin;
    } catch {
      return null;
    }
  }
  return null;
}

export function buildRequestUrl(
  baseUrl: string,
  path: string,
  query?: Record<string, QueryParamValue>,
): string {
  const trimmedPath = typeof path === 'string' ? path.trim() : '';
  if (
    !trimmedPath ||
    hasControlChars(trimmedPath) ||
    trimmedPath.startsWith('//') ||
    trimmedPath.includes('\\') ||
    /%5c/i.test(trimmedPath)
  ) {
    throw new OffOriginRequestError('Blocked unsafe or protocol-relative request path.');
  }

  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmedPath);
  let rawUrl: string;

  if (hasScheme) {
    let parsed: URL;
    try {
      parsed = new URL(trimmedPath);
    } catch {
      throw new OffOriginRequestError('Invalid request URL.');
    }
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) {
      throw new OffOriginRequestError('Blocked unsupported protocol or embedded URL credentials.');
    }
    const trustedOrigin = resolveTrustedOrigin(baseUrl);
    if (!trustedOrigin || parsed.origin !== trustedOrigin) {
      throw new OffOriginRequestError('Blocked cross-origin authenticated SDK request.');
    }
    rawUrl = trimmedPath;
  } else {
    const normalizedPath = trimmedPath.startsWith('/') ? trimmedPath : `/${trimmedPath}`;
    if (normalizedPath.startsWith('//')) {
      throw new OffOriginRequestError('Blocked protocol-relative request path.');
    }
    try {
      if (new URL(normalizedPath, 'http://atelier.internal').origin !== 'http://atelier.internal') {
        throw new OffOriginRequestError('Blocked off-origin request path.');
      }
    } catch {
      throw new OffOriginRequestError('Invalid relative request path.');
    }
    rawUrl = `${baseUrl}${normalizedPath}`;
  }

  if (!query) {
    return rawUrl;
  }

  const params = new URLSearchParams();
  for (const [key, val] of Object.entries(query)) {
    if (val === undefined || val === null) {
      continue;
    }
    if (Array.isArray(val)) {
      for (const item of val) {
        if (item !== undefined && item !== null && String(item).trim().length > 0) {
          params.append(key, String(item));
        }
      }
      continue;
    }
    const str = String(val);
    if (str.trim().length > 0) {
      params.set(key, str);
    }
  }

  const qs = params.toString();
  if (!qs) {
    return rawUrl;
  }
  return rawUrl.includes('?') ? `${rawUrl}&${qs}` : `${rawUrl}?${qs}`;
}

function isAuthLifecyclePath(path: string): boolean {
  const clean = (path.split('?')[0] ?? '').replace(/\/+$/, '');
  return (
    clean.endsWith('/auth/login') ||
    clean.endsWith('/auth/register') ||
    clean.endsWith('/auth/refresh') ||
    clean.endsWith('/auth/logout')
  );
}

function isBodyBinaryOrFormData(body: unknown): boolean {
  if (typeof FormData !== 'undefined' && body instanceof FormData) {
    return true;
  }
  if (typeof Blob !== 'undefined' && body instanceof Blob) {
    return true;
  }
  if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
    return true;
  }
  return body instanceof ArrayBuffer || ArrayBuffer.isView(body);
}

async function parseJsonSafe<T>(response: Response): Promise<ApiResponse<T> | T | null> {
  try {
    const text = await response.text();
    if (!text) {
      return null;
    }
    return JSON.parse(text) as ApiResponse<T> | T;
  } catch {
    return null;
  }
}

function isApiEnvelope<T>(payload: unknown): payload is ApiResponse<T> {
  return (
    typeof payload === 'object' &&
    payload !== null &&
    'success' in payload &&
    typeof (payload as { success?: unknown }).success === 'boolean' &&
    'data' in payload
  );
}

function toAtelierResult<T>(
  response: Response,
  parsed: ApiResponse<T> | T | null,
): AtelierApiResult<T> {
  if (isApiEnvelope<T>(parsed)) {
    if (!response.ok || !parsed.success) {
      return {
        ok: false,
        status: response.status,
        data: null,
        error: parsed.error ?? {
          code: ErrorCode.INTERNAL_ERROR,
          message: `Request failed (HTTP ${response.status})`,
        },
        headers: response.headers,
      };
    }
    return {
      ok: true,
      status: response.status,
      data: parsed.data,
      error: null,
      headers: response.headers,
    };
  }

  if (!response.ok) {
    const fallbackError: ApiError =
      parsed &&
      typeof parsed === 'object' &&
      'error' in parsed &&
      parsed.error &&
      typeof parsed.error === 'object'
        ? (parsed.error as ApiError)
        : {
            code: ErrorCode.INTERNAL_ERROR,
            message: `Request failed (HTTP ${response.status})`,
          };
    return {
      ok: false,
      status: response.status,
      data: null,
      error: fallbackError,
      headers: response.headers,
    };
  }

  return {
    ok: true,
    status: response.status,
    data: (parsed as T) ?? null,
    error: null,
    headers: response.headers,
  };
}

export function createAtelierClient(options: CreateAtelierClientOptions): AtelierClient {
  const baseUrl = options.baseUrl.trim().replace(/\/+$/, '');
  const platform = options.platform;
  const isMobile = isMobileClientPlatform(platform);
  const tokenStore = options.tokenStore;
  const defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;

  const resolveFetch = (): typeof fetch => {
    const fn = options.fetchImpl ?? globalThis.fetch;
    if (typeof fn !== 'function') {
      throw new Error(
        '@atelier/api-sdk requires a global fetch implementation or an explicit fetchImpl option.',
      );
    }
    return fn;
  };

  let inFlightRefresh: Promise<AtelierApiResult<RefreshResponse>> | null = null;

  const clearSessionState = async (): Promise<void> => {
    await tokenStore.clearTokens();
    options.onAuthCleared?.();
  };

  const executeRawFetch = async (
    path: string,
    reqOptions: AtelierRequestOptions = {},
    overrideAccessToken?: string,
  ): Promise<Response> => {
    const method: HttpMethod = reqOptions.method ?? 'GET';
    const url = buildRequestUrl(baseUrl, path, reqOptions.query);
    const stored = await tokenStore.getTokens();
    const accessToken = overrideAccessToken ?? stored?.accessToken;

    const headers = new Headers({
      Accept: 'application/json',
      [HTTP_HEADERS.CORRELATION_ID]: generateCorrelationId(),
      traceparent: generateW3CTraceparent(),
      [HTTP_HEADERS.CLIENT_PLATFORM]: platform,
    });

    const guestSessionId = options.getGuestSessionId?.();
    if (guestSessionId && guestSessionId.trim().length > 0) {
      headers.set(HTTP_HEADERS.GUEST_SESSION_ID, guestSessionId.trim());
    }

    if (accessToken && accessToken.trim().length > 0) {
      headers.set(HTTP_HEADERS.AUTHORIZATION, `Bearer ${accessToken.trim()}`);
    }

    if (reqOptions.idempotencyKey && reqOptions.idempotencyKey.trim().length > 0) {
      headers.set(HTTP_HEADERS.IDEMPOTENCY_KEY, reqOptions.idempotencyKey.trim());
    }

    // Web (cookie-authenticated) sends X-CSRF-Token on state-changing requests
    if (!isMobile && STATE_CHANGING_METHODS.has(method)) {
      const csrfToken = stored?.csrfToken || readDocumentCsrfCookie();
      if (csrfToken && csrfToken.trim().length > 0) {
        headers.set(HTTP_HEADERS.CSRF_TOKEN, csrfToken.trim());
      }
    }

    let requestBody: RequestInit['body'];
    if (reqOptions.body !== undefined && method !== 'GET' && method !== 'HEAD') {
      if (typeof reqOptions.body === 'string' || isBodyBinaryOrFormData(reqOptions.body)) {
        requestBody = reqOptions.body as RequestInit['body'];
      } else {
        headers.set('Content-Type', 'application/json');
        requestBody = JSON.stringify(reqOptions.body);
      }
    }

    if (reqOptions.headers) {
      for (const [key, value] of Object.entries(reqOptions.headers)) {
        headers.set(key, value);
      }
    }

    const timeoutMs = reqOptions.timeoutMs ?? defaultTimeoutMs;
    const controller = new AbortController();
    const externalSignal = reqOptions.signal;
    const onExternalAbort = (): void => controller.abort();

    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort();
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null;

    try {
      const fetchFn = resolveFetch();
      const init: RequestInit = {
        method,
        headers,
        signal: controller.signal,
        ...(requestBody !== undefined ? { body: requestBody } : {}),
        ...(platform === 'web' ? { credentials: 'include' } : {}),
      };
      return await fetchFn(url, init);
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
  };

  const performSingleFlightRefresh = (): Promise<AtelierApiResult<RefreshResponse>> => {
    if (inFlightRefresh) {
      return inFlightRefresh;
    }

    const task = (async (): Promise<AtelierApiResult<RefreshResponse>> => {
      try {
        const currentTokens = await tokenStore.getTokens();

        if (isMobile) {
          const refreshToken = currentTokens?.refreshToken?.trim();
          if (!refreshToken) {
            await clearSessionState();
            return {
              ok: false,
              status: 401,
              data: null,
              error: {
                code: ErrorCode.UNAUTHORIZED,
                message: 'Missing refresh token for mobile session refresh.',
              },
              headers: null,
            };
          }

          const response = await executeRawFetch(AUTH_REFRESH_PATH, {
            method: 'POST',
            body: { refreshToken },
            skipAuthRefresh: true,
          });
          const parsed = await parseJsonSafe<RefreshResponse>(response);
          const result = toAtelierResult<RefreshResponse>(response, parsed);

          if (!result.ok || !result.data?.accessToken) {
            await clearSessionState();
            return result;
          }

          const nextTokens: StoredAuthTokens = {
            accessToken: result.data.accessToken,
            csrfToken: result.data.csrfToken ?? currentTokens?.csrfToken,
            refreshToken: result.data.refreshToken ?? refreshToken,
            user: result.data.user ?? currentTokens?.user ?? null,
          };
          await tokenStore.setTokens(nextTokens);
          return result;
        }

        // Web Cookie + Double-Submit CSRF refresh flow
        const response = await executeRawFetch(AUTH_REFRESH_PATH, {
          method: 'POST',
          skipAuthRefresh: true,
        });
        const parsed = await parseJsonSafe<RefreshResponse>(response);
        const result = toAtelierResult<RefreshResponse>(response, parsed);

        if (!result.ok || !result.data?.accessToken) {
          await clearSessionState();
          return result;
        }

        const nextTokens: StoredAuthTokens = {
          accessToken: result.data.accessToken,
          csrfToken: result.data.csrfToken ?? currentTokens?.csrfToken,
          user: result.data.user ?? currentTokens?.user ?? null,
        };
        await tokenStore.setTokens(nextTokens);
        return result;
      } catch (err) {
        await clearSessionState();
        return {
          ok: false,
          status: 0,
          data: null,
          error: {
            code: ErrorCode.DEPENDENCY_UNAVAILABLE,
            message:
              err instanceof Error ? err.message : 'Unable to refresh authentication session.',
          },
          headers: null,
        };
      } finally {
        inFlightRefresh = null;
      }
    })();

    inFlightRefresh = task;
    return task;
  };

  const request = async <T>(
    path: string,
    reqOptions: AtelierRequestOptions = {},
  ): Promise<AtelierApiResult<T>> => {
    try {
      let response = await executeRawFetch(path, reqOptions);

      if (!reqOptions.skipAuthRefresh && !isAuthLifecyclePath(path)) {
        let shouldRefresh = response.status === 401;
        if (!shouldRefresh && response.status === 403) {
          const cloned = (await response.clone().json().catch(() => null)) as
            | { error?: { code?: unknown }; code?: unknown }
            | null;
          const errCode = cloned?.error?.code ?? cloned?.code;
          shouldRefresh = errCode === ErrorCode.PERMISSION_REVOKED;
        }
        if (shouldRefresh) {
          const refreshRes = await performSingleFlightRefresh();
          if (refreshRes.ok && refreshRes.data?.accessToken) {
            response = await executeRawFetch(path, reqOptions, refreshRes.data.accessToken);
          }
        }
      }

      const parsed = await parseJsonSafe<T>(response);
      return toAtelierResult<T>(response, parsed);
    } catch (err) {
      if (err instanceof OffOriginRequestError) {
        return {
          ok: false,
          status: 403,
          data: null,
          error: {
            code: ErrorCode.FORBIDDEN,
            message: err.message,
          },
          headers: null,
        };
      }
      return {
        ok: false,
        status: 0,
        data: null,
        error: {
          code: ErrorCode.DEPENDENCY_UNAVAILABLE,
          message:
            err instanceof Error ? err.message : 'Unable to reach TryVibe BFF endpoint.',
        },
        headers: null,
      };
    }
  };

  const persistLoginResponse = async (data: LoginResponse): Promise<void> => {
    const tokens: StoredAuthTokens = {
      accessToken: data.accessToken,
      csrfToken: data.csrfToken,
      ...(isMobile && data.refreshToken ? { refreshToken: data.refreshToken } : {}),
      user: data.user,
    };
    await tokenStore.setTokens(tokens);
  };

  return {
    platform,
    baseUrl,
    request,
    auth: {
      async login(input: LoginRequest): Promise<AtelierApiResult<LoginResponse>> {
        const res = await request<LoginResponse>(AUTH_LOGIN_PATH, {
          method: 'POST',
          body: input,
          skipAuthRefresh: true,
        });
        if (res.ok && res.data?.accessToken) {
          await persistLoginResponse(res.data);
        }
        return res;
      },

      async register(input: RegisterRequest): Promise<AtelierApiResult<LoginResponse>> {
        const res = await request<LoginResponse>(AUTH_REGISTER_PATH, {
          method: 'POST',
          body: input,
          skipAuthRefresh: true,
        });
        if (res.ok && res.data?.accessToken) {
          await persistLoginResponse(res.data);
        }
        return res;
      },

      async refresh(): Promise<AtelierApiResult<RefreshResponse>> {
        return performSingleFlightRefresh();
      },

      async logout(): Promise<AtelierApiResult<{ loggedOut: boolean }>> {
        try {
          const stored = await tokenStore.getTokens();
          const body =
            isMobile && stored?.refreshToken
              ? { refreshToken: stored.refreshToken }
              : undefined;
          return await request<{ loggedOut: boolean }>(AUTH_LOGOUT_PATH, {
            method: 'POST',
            ...(body ? { body } : {}),
            skipAuthRefresh: true,
          });
        } finally {
          await clearSessionState();
        }
      },

      async me(): Promise<AtelierApiResult<AuthMeResponse>> {
        return request<AuthMeResponse>(AUTH_ME_PATH, { method: 'GET' });
      },
    },
  };
}

export { createAtelierClient as AtelierApiClient };
