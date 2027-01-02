import {
  DEFAULT_CSRF_COOKIE_NAME,
  WebBrowserTokenStorageAdapter,
  createAtelierClient,
  generateCorrelationId,
  generateW3CTraceparent,
  type AtelierClient,
  type ClientPlatform,
  type HttpMethod,
  type StoredAuthTokens,
  type TokenStorageAdapter,
} from '@atelier/api-sdk';
import {
  AUTH_PERMISSIONS_UPDATED_EVENT,
  HTTP_HEADERS,
  PENDING_INTENT_STORAGE_KEY,
  hasControlChars,
  type ApiError,
  type ApiResponse,
  type AuthPermissionsUpdatedEventPayload,
  type UserSummaryDto,
} from '@atelier/contracts';
import { pipMirrorStore } from '../features/virtual-tryon/vton/pipMirrorStore';
import {
  TRYON_SESSION_STORAGE_KEY,
  sessionPersonStore,
} from '../features/virtual-tryon/vton/sessionPersonStore';
import {
  getOrCreateGuestSessionId,
  resetGuestSessionId,
} from './guest-session';
import { rewriteMinioUrlsDeep } from './media-url';
import { isNativeCapacitorApp } from './native-bridge';

export { generateW3CTraceparent };

export interface StoredSession {
  accessToken: string;
  csrfToken: string;
  refreshToken?: string;
  user: UserSummaryDto | null;
}

export interface ApiFetchResult<T> {
  ok: boolean;
  status: number;
  data: T | null;
  error: ApiError | null;
  headers: Headers | null;
}

const STORAGE_KEY = 'atelier_storefront_session_v1';
const WEB_SESSION_HINT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

interface WebSessionMetadataHint {
  hasActiveSession: true;
  expiresAt: number;
}
const CACHED_CART_KEY = 'atelier_cached_cart_v1';
const MODEL_STYLING_DRAFT_KEY = 'tv_model_styling_draft_v1';
const PENDING_INTENT_CONSUMED_KEY = 'tv_pending_intent_consumed_v1';
const PENDING_PAYMENT_STORAGE_KEY = 'atelier_pending_payment_v1';
const LAST_RECOMMENDED_SIZE_KEY = 'atelier_last_recommended_size';
const VERIFIED_GUEST_ORDER_PREFIX = 'atelier_storefront_chat_verified_order_v1:';
const ACTIVE_CHAT_SESSION_POINTER_KEY = 'atelier_storefront_chat_active_session_id';
const BODY_PROFILE_STORAGE_KEY = 'atelier_body_profile_v1';
const STUDIO_SIZE_PROFILE_STORAGE_KEY = 'atelier_studio_size_profile_v1';
const ACTIVE_STUDIO_OUTFIT_STORAGE_KEY = 'atelier_active_studio_outfit_v1';
const RECENTLY_VIEWED_STORAGE_KEY = 'tv_recently_viewed_v1';
export const STOREFRONT_LOGOUT_BROADCAST_KEY =
  'atelier_storefront_logout_broadcast_v1';

let memorySession: StoredSession | null = null;
let pendingNativeRefreshToken: string | null = null;
let logoutBroadcastSeq = 0;
let crossTabListenerWindow: Window | null = null;
let inFlightSilentRoleSync: Promise<StoredSession | null> | null = null;
let lastSilentRoleSyncAt = 0;
const sessionListeners = new Set<() => void>();

function notifySessionListeners(): void {
  sessionListeners.forEach((listener) => {
    try {
      listener();
    } catch {
      // Isolate listener exceptions so all Storefront subscribers receive updated roles
    }
  });
}

const webTokenStorage = new WebBrowserTokenStorageAdapter({
  storageKey: STORAGE_KEY,
  csrfCookieName: DEFAULT_CSRF_COOKIE_NAME,
  syncCsrfCookie: false,
});

const sdkClientCache = new Map<string, AtelierClient>();

export function getBffBaseUrl(): string {
  if (typeof window !== 'undefined') {
    return '';
  }
  return (process.env.BFF_INTERNAL_URL || 'http://127.0.0.1:4000').replace(
    /\/+$/,
    '',
  );
}

export function getClientPlatform(): ClientPlatform {
  return isNativeCapacitorApp() ? 'mobile-capacitor' : 'web';
}

function resolveTrustedStorefrontRequestUrl(path: string): string | null {
  if (typeof path !== 'string') return null;
  const trimmed = path.trim();
  if (!trimmed) return null;
  if (hasControlChars(trimmed)) return null;
  if (
    trimmed.startsWith('//') ||
    trimmed.includes('\\') ||
    /%5c/i.test(trimmed)
  ) {
    return null;
  }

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
    const expectedOriginBase =
      typeof window !== 'undefined' &&
      typeof window.location?.origin === 'string' &&
      /^https?:\/\//i.test(window.location.origin)
        ? window.location.origin
        : getBffBaseUrl();
    if (!expectedOriginBase) {
      return null;
    }
    try {
      if (parsed.origin !== new URL(expectedOriginBase).origin) {
        return null;
      }
    } catch {
      return null;
    }
    return parsed.toString();
  }

  const normalizedPath = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  if (typeof window !== 'undefined') {
    const originBase =
      typeof window.location?.origin === 'string' &&
      /^https?:\/\//i.test(window.location.origin)
        ? window.location.origin
        : 'http://localhost';
    try {
      const parsed = new URL(normalizedPath, originBase);
      if (parsed.origin !== new URL(originBase).origin) {
        return null;
      }
      return normalizedPath;
    } catch {
      return null;
    }
  }
  const base = getBffBaseUrl();
  try {
    const candidate = `${base}${normalizedPath}`;
    const parsed = new URL(candidate);
    if (parsed.origin !== new URL(base).origin) {
      return null;
    }
    return candidate;
  } catch {
    return null;
  }
}

function readCookie(name: string): string | null {
  if (typeof document === 'undefined' || typeof document.cookie !== 'string') {
    return null;
  }
  try {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = document.cookie.match(
      new RegExp(`(?:^|;\\s*)${escaped}=([^;]*)`),
    );
    return match?.[1] ? decodeURIComponent(match[1]) : null;
  } catch {
    return null;
  }
}

function sanitizeStoredSession(
  raw: Partial<StoredSession> | StoredAuthTokens | null | undefined,
): StoredSession | null {
  if (!raw || typeof raw.accessToken !== 'string' || !raw.accessToken.trim()) {
    return null;
  }

  const nativeApp = isNativeCapacitorApp();
  const refreshToken =
    nativeApp &&
    typeof raw.refreshToken === 'string' &&
    raw.refreshToken.trim().length > 0
      ? raw.refreshToken.trim()
      : undefined;

  return {
    accessToken: raw.accessToken.trim(),
    csrfToken: typeof raw.csrfToken === 'string' ? raw.csrfToken : '',
    ...(refreshToken ? { refreshToken } : {}),
    user: raw.user ?? null,
  };
}

function isValidWebSessionHint(parsed: unknown): boolean {
  if (!parsed || typeof parsed !== 'object') return false;
  const rec = parsed as { hasActiveSession?: unknown; expiresAt?: unknown };
  return (
    rec.hasActiveSession === true &&
    typeof rec.expiresAt === 'number' &&
    Number.isFinite(rec.expiresAt) &&
    rec.expiresAt > Date.now()
  );
}

export function hasStorefrontSessionHint(): boolean {
  if (typeof window === 'undefined') return false;
  for (const storage of [window.sessionStorage, window.localStorage]) {
    try {
      const raw = storage?.getItem(STORAGE_KEY);
      if (!raw) continue;
      if (isValidWebSessionHint(JSON.parse(raw))) {
        return true;
      }
    } catch {
      // Ignore storage read restrictions
    }
  }
  return false;
}

export function getStoredSession(): StoredSession | null {
  ensureCrossTabLogoutListener();
  if (memorySession) {
    return memorySession;
  }
  if (typeof window === 'undefined') {
    return null;
  }
  if (!isNativeCapacitorApp()) {
    // R2-L01 (V-27c): Never hydrate accessToken/csrfToken from Web Storage on browser;
    // scrub any legacy token entry down to a non-sensitive boolean hint for F5 cookie refresh.
    for (const storage of [window.sessionStorage, window.localStorage]) {
      try {
        const raw = storage?.getItem(STORAGE_KEY);
        if (!raw) continue;
        const parsed = JSON.parse(raw) as Record<string, unknown> | null;
        if (
          parsed &&
          typeof parsed === 'object' &&
          ('accessToken' in parsed || 'csrfToken' in parsed || 'refreshToken' in parsed)
        ) {
          const hasToken =
            typeof parsed.accessToken === 'string' && parsed.accessToken.trim().length > 0;
          if (hasToken) {
            storage?.setItem(
              STORAGE_KEY,
              JSON.stringify({
                hasActiveSession: true,
                expiresAt: Date.now() + WEB_SESSION_HINT_TTL_MS,
              } satisfies WebSessionMetadataHint),
            );
          } else {
            storage?.removeItem(STORAGE_KEY);
          }
        }
      } catch {
        // Ignore storage scrub restrictions
      }
    }
    return null;
  }

  try {
    const raw = window.sessionStorage?.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = sanitizeStoredSession(
        JSON.parse(raw) as Partial<StoredSession>,
      );
      if (parsed) {
        memorySession = parsed;
        return memorySession;
      }
    }
  } catch {
    // Ignore storage read restrictions and try adapter fallback
  }

  // Fallback to shared WebBrowserTokenStorageAdapter (Capacitor native bridge)
  const fallbackTokens = webTokenStorage.getTokens();
  const normalized = sanitizeStoredSession(fallbackTokens);
  if (normalized) {
    memorySession = normalized;
    return memorySession;
  }

  return null;
}

export function setStoredSession(session: StoredSession | null): void {
  ensureCrossTabLogoutListener();
  const nativeApp = isNativeCapacitorApp();

  let normalized: StoredSession | null = null;
  if (session) {
    const inheritedRefresh =
      nativeApp && !session.refreshToken
        ? (pendingNativeRefreshToken ?? memorySession?.refreshToken)
        : session.refreshToken;
    normalized = sanitizeStoredSession({
      ...session,
      ...(nativeApp && inheritedRefresh ? { refreshToken: inheritedRefresh } : {}),
    });
    if (nativeApp && normalized?.refreshToken) {
      pendingNativeRefreshToken = null;
    }
  } else {
    pendingNativeRefreshToken = null;
  }

  memorySession = normalized;

  if (typeof window !== 'undefined') {
    if (nativeApp) {
      try {
        if (normalized) {
          window.sessionStorage?.setItem(STORAGE_KEY, JSON.stringify(normalized));
        } else {
          window.sessionStorage?.removeItem(STORAGE_KEY);
        }
      } catch {
        // Ignore storage quota errors in private mode
      }

      if (normalized) {
        webTokenStorage.setTokens({
          accessToken: normalized.accessToken,
          ...(normalized.csrfToken ? { csrfToken: normalized.csrfToken } : {}),
          ...(normalized.refreshToken
            ? { refreshToken: normalized.refreshToken }
            : {}),
          user: normalized.user,
        });
      } else {
        webTokenStorage.clearTokens();
      }
    } else if (normalized) {
      const hintPayload = JSON.stringify({
        hasActiveSession: true,
        expiresAt: Date.now() + WEB_SESSION_HINT_TTL_MS,
      } satisfies WebSessionMetadataHint);
      try {
        window.sessionStorage?.setItem(STORAGE_KEY, hintPayload);
      } catch {
        // Ignore sessionStorage quota errors
      }
      try {
        window.localStorage?.setItem(STORAGE_KEY, hintPayload);
      } catch {
        // Ignore localStorage quota errors
      }
    } else {
      try {
        window.sessionStorage?.removeItem(STORAGE_KEY);
      } catch {
        // Ignore sessionStorage restrictions
      }
      webTokenStorage.clearTokens();
    }
  }

  notifySessionListeners();
}

function hasStoredAuthenticatedSession(): boolean {
  if (memorySession?.accessToken || memorySession?.user) {
    return true;
  }
  if (typeof window === 'undefined') {
    return false;
  }
  if (hasStorefrontSessionHint()) {
    return true;
  }
  try {
    const raw = window.sessionStorage?.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<StoredSession> | null;
      if (
        parsed &&
        typeof parsed === 'object' &&
        ((typeof parsed.accessToken === 'string' &&
          parsed.accessToken.trim().length > 0) ||
          Boolean(parsed.user))
      ) {
        return true;
      }
    }
  } catch {
    // Ignore storage read errors and check adapter fallback
  }
  try {
    const fallbackTokens = webTokenStorage.getTokens();
    if (
      (typeof fallbackTokens?.accessToken === 'string' &&
        fallbackTokens.accessToken.trim().length > 0) ||
      Boolean(fallbackTokens?.user)
    ) {
      return true;
    }
  } catch {
    // Ignore adapter storage errors
  }
  return false;
}

function teardownPersonalTryOnRamStores(): void {
  try {
    sessionPersonStore.clearFrame(true);
  } catch {
    // Isolate store listener errors during session teardown
  }
  try {
    pipMirrorStore.clearSavedLooks();
    pipMirrorStore.patch({
      isOpen: false,
      isMinimized: false,
      liveActive: false,
      activeGarment: null,
      personFrame: null,
      privacyConsent: false,
      resultDataUrl: null,
      providerBadge: null,
      synthesizing: false,
      progressPct: 0,
      stageLabel: '',
      errorMessage: null,
      savedLooks: [],
    });
  } catch {
    // Isolate PiP mirror listener errors during session teardown
  }
}

function purgeSessionStorageKeysByPrefix(prefix: string): void {
  if (typeof window === 'undefined' || !window.sessionStorage) {
    return;
  }
  try {
    const storage = window.sessionStorage;
    const keysToRemove: string[] = [];
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (typeof key === 'string' && key.startsWith(prefix)) {
        keysToRemove.push(key);
      }
    }
    for (const key of keysToRemove) {
      storage.removeItem(key);
    }
  } catch {
    // Ignore sessionStorage restrictions
  }
}

function broadcastCrossTabLogout(): void {
  if (typeof window === 'undefined' || !window.localStorage) {
    return;
  }
  try {
    logoutBroadcastSeq += 1;
    window.localStorage.setItem(
      STOREFRONT_LOGOUT_BROADCAST_KEY,
      `${Date.now()}:${logoutBroadcastSeq}`,
    );
  } catch {
    // Ignore localStorage restrictions
  }
}

function clearStoredSessionInternal(options: {
  broadcast: boolean;
  forceAuthenticatedPurge?: boolean;
}): void {
  const hadAuthenticatedSession =
    Boolean(options.forceAuthenticatedPurge) || hasStoredAuthenticatedSession();
  setStoredSession(null);
  teardownPersonalTryOnRamStores();

  if (hadAuthenticatedSession) {
    resetGuestSessionId();
  }

  if (typeof window !== 'undefined') {
    try {
      window.localStorage?.removeItem(CACHED_CART_KEY);
    } catch {
      // Ignore localStorage restrictions
    }

    if (hadAuthenticatedSession) {
      try {
        window.sessionStorage?.removeItem(PENDING_INTENT_STORAGE_KEY);
        window.sessionStorage?.removeItem(MODEL_STYLING_DRAFT_KEY);
        window.sessionStorage?.removeItem(PENDING_INTENT_CONSUMED_KEY);
        window.sessionStorage?.removeItem(TRYON_SESSION_STORAGE_KEY);
        window.sessionStorage?.removeItem(PENDING_PAYMENT_STORAGE_KEY);
        window.sessionStorage?.removeItem(LAST_RECOMMENDED_SIZE_KEY);
      } catch {
        // Ignore sessionStorage restrictions
      }
      purgeSessionStorageKeysByPrefix(VERIFIED_GUEST_ORDER_PREFIX);

      try {
        window.localStorage?.removeItem(ACTIVE_CHAT_SESSION_POINTER_KEY);
        window.localStorage?.removeItem(BODY_PROFILE_STORAGE_KEY);
        window.localStorage?.removeItem(STUDIO_SIZE_PROFILE_STORAGE_KEY);
        window.localStorage?.removeItem(ACTIVE_STUDIO_OUTFIT_STORAGE_KEY);
        window.localStorage?.removeItem(RECENTLY_VIEWED_STORAGE_KEY);
      } catch {
        // Ignore localStorage restrictions
      }

      if (options.broadcast) {
        broadcastCrossTabLogout();
      }
    }
  }
}

export function handleCrossTabLogoutStorageEvent(event: StorageEvent): void {
  if (event.key !== STOREFRONT_LOGOUT_BROADCAST_KEY || !event.newValue) {
    return;
  }
  clearStoredSessionInternal({
    broadcast: false,
    forceAuthenticatedPurge: true,
  });
}

function ensureCrossTabLogoutListener(): void {
  if (
    typeof window === 'undefined' ||
    typeof window.addEventListener !== 'function' ||
    crossTabListenerWindow === window
  ) {
    return;
  }
  crossTabListenerWindow = window;
  window.addEventListener('storage', handleCrossTabLogoutStorageEvent);
}

if (typeof window !== 'undefined') {
  ensureCrossTabLogoutListener();
}

export function clearStoredSession(): void {
  clearStoredSessionInternal({ broadcast: true });
}

export async function logoutCustomer(): Promise<void> {
  try {
    await apiFetch('/bff/v1/auth/logout', {
      method: 'POST',
      skipAuthRefresh: true,
    });
  } catch {
    // Best-effort server revocation; always perform complete local teardown
  }
  clearStoredSession();
}

export function subscribeSession(listener: () => void): () => void {
  ensureCrossTabLogoutListener();
  sessionListeners.add(listener);
  return () => {
    sessionListeners.delete(listener);
  };
}

function getEffectiveCsrfToken(): string | null {
  const cookieToken = readCookie(DEFAULT_CSRF_COOKIE_NAME);
  if (cookieToken) {
    return cookieToken;
  }
  const session = getStoredSession();
  return session?.csrfToken || null;
}

const storefrontTokenStore: TokenStorageAdapter = {
  getTokens(): StoredAuthTokens | null {
    const session = memorySession ?? getStoredSession();
    if (!session) {
      return null;
    }
    const effectiveCsrf = getEffectiveCsrfToken() ?? session.csrfToken;
    return {
      accessToken: session.accessToken,
      ...(effectiveCsrf ? { csrfToken: effectiveCsrf } : {}),
      ...(isNativeCapacitorApp() && session.refreshToken
        ? { refreshToken: session.refreshToken }
        : {}),
      user: session.user,
    };
  },

  setTokens(tokens: StoredAuthTokens): void {
    const current = memorySession ?? getStoredSession();
    setStoredSession({
      accessToken: tokens.accessToken,
      csrfToken: tokens.csrfToken ?? current?.csrfToken ?? '',
      ...(isNativeCapacitorApp() && (tokens.refreshToken ?? current?.refreshToken)
        ? { refreshToken: tokens.refreshToken ?? current?.refreshToken }
        : {}),
      user: tokens.user ?? current?.user ?? null,
    });
  },

  clearTokens(): void {
    clearStoredSession();
  },
};

function getStorefrontSdkClient(): AtelierClient {
  const baseUrl = getBffBaseUrl();
  const platform = getClientPlatform();
  const cacheKey = `${platform}::${baseUrl}`;

  const existing = sdkClientCache.get(cacheKey);
  if (existing) {
    return existing;
  }

  const client = createAtelierClient({
    baseUrl,
    platform,
    tokenStore: storefrontTokenStore,
    defaultTimeoutMs: 8000,
    onAuthCleared: () => {
      if (hasStoredAuthenticatedSession()) {
        clearStoredSession();
      }
    },
    getGuestSessionId: () =>
      typeof window !== 'undefined' ? getOrCreateGuestSessionId() : null,
  });

  sdkClientCache.set(cacheKey, client);
  return client;
}

export async function restoreSessionFromRefreshCookie(options?: {
  preserveOnTransientError?: boolean;
}): Promise<StoredSession | null> {
  const snapshotBefore = options?.preserveOnTransientError
    ? getStoredSession()
    : null;
  const client = getStorefrontSdkClient();
  const result = await client.auth.refresh();
  if (!result.ok || !result.data?.accessToken) {
    if (
      options?.preserveOnTransientError &&
      snapshotBefore &&
      (result.status === 0 || result.status >= 500)
    ) {
      setStoredSession(snapshotBefore);
      return snapshotBefore;
    }
    return null;
  }
  const latest = getStoredSession();
  if (
    !latest ||
    latest.accessToken !== result.data.accessToken ||
    (result.data.user && latest.user !== result.data.user)
  ) {
    setStoredSession({
      accessToken: result.data.accessToken,
      csrfToken: result.data.csrfToken ?? latest?.csrfToken ?? '',
      ...(isNativeCapacitorApp() &&
      (result.data.refreshToken ?? latest?.refreshToken)
        ? { refreshToken: result.data.refreshToken ?? latest?.refreshToken }
        : {}),
      user: result.data.user ?? latest?.user ?? null,
    });
  }
  return getStoredSession();
}

export async function syncStorefrontSessionSilently(): Promise<StoredSession | null> {
  const current = getStoredSession();
  if (!current?.accessToken) {
    return null;
  }
  if (inFlightSilentRoleSync) {
    return inFlightSilentRoleSync;
  }
  lastSilentRoleSyncAt = Date.now();
  const task = restoreSessionFromRefreshCookie({
    preserveOnTransientError: true,
  }).finally(() => {
    inFlightSilentRoleSync = null;
  });
  inFlightSilentRoleSync = task;
  return task;
}

export async function handleStorefrontPermissionsUpdatedEvent(
  payload?: Partial<AuthPermissionsUpdatedEventPayload> | null,
): Promise<StoredSession | null> {
  const current = getStoredSession();
  if (!current?.accessToken) {
    return null;
  }
  if (
    payload?.userId &&
    current.user?.id &&
    payload.userId !== current.user.id
  ) {
    return current;
  }
  if (
    !inFlightSilentRoleSync &&
    typeof payload?.permissionVersion === 'number' &&
    current.user?.permissionVersion === payload.permissionVersion &&
    Date.now() - lastSilentRoleSyncAt < 600
  ) {
    return current;
  }
  return syncStorefrontSessionSilently();
}

export { AUTH_PERMISSIONS_UPDATED_EVENT };

export interface ApiFetchOptions extends Omit<RequestInit, 'headers'> {
  headers?: Record<string, string>;
  skipAuthRefresh?: boolean;
  timeoutMs?: number;
}

function hasHeaderCaseInsensitive(
  headers: Record<string, string>,
  target: string,
): boolean {
  const lower = target.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === lower);
}

function extractOptionalRefreshToken(data: unknown): string | null {
  if (!data || typeof data !== 'object' || !('refreshToken' in data)) {
    return null;
  }
  const value = (data as { refreshToken?: unknown }).refreshToken;
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : null;
}

export async function apiFetch<T>(
  path: string,
  options: ApiFetchOptions = {},
): Promise<ApiFetchResult<T>> {
  const {
    headers: customHeaders,
    skipAuthRefresh = false,
    timeoutMs = 8000,
    method: rawMethod,
    body: rawBody,
    signal,
  } = options;

  const method = (rawMethod ? rawMethod.toUpperCase() : 'GET') as HttpMethod;
  const mergedHeaders: Record<string, string> = customHeaders
    ? { ...customHeaders }
    : {};

  if (
    method !== 'GET' &&
    method !== 'HEAD' &&
    getClientPlatform() === 'web' &&
    !hasHeaderCaseInsensitive(mergedHeaders, HTTP_HEADERS.CSRF_TOKEN)
  ) {
    const csrfToken = getEffectiveCsrfToken();
    if (csrfToken) {
      mergedHeaders[HTTP_HEADERS.CSRF_TOKEN] = csrfToken;
    }
  }

  // Preserve legacy apiFetch Content-Type: application/json for pre-stringified bodies
  const isFormData =
    typeof FormData !== 'undefined' && rawBody instanceof FormData;
  if (
    rawBody !== undefined &&
    rawBody !== null &&
    !isFormData &&
    !hasHeaderCaseInsensitive(mergedHeaders, 'Content-Type')
  ) {
    mergedHeaders['Content-Type'] = 'application/json';
  }

  // On native Capacitor logout without explicit body, include stored refreshToken for revocation
  let effectiveBody: unknown = rawBody;
  if (
    isNativeCapacitorApp() &&
    method === 'POST' &&
    path.includes('/auth/logout') &&
    effectiveBody === undefined
  ) {
    const refreshToken = getStoredSession()?.refreshToken;
    if (refreshToken) {
      effectiveBody = { refreshToken };
    }
  }

  const client = getStorefrontSdkClient();
  const result = await client.request<T>(path, {
    method,
    headers: mergedHeaders,
    ...(effectiveBody !== undefined ? { body: effectiveBody } : {}),
    skipAuthRefresh,
    timeoutMs,
    ...(signal ? { signal } : {}),
  });

  // Capture mobile refreshToken on auth responses so callers invoking setStoredSession() seamlessly retain it
  if (
    result.ok &&
    isNativeCapacitorApp() &&
    (path.includes('/auth/login') ||
      path.includes('/auth/register') ||
      path.includes('/auth/oauth'))
  ) {
    const returnedRefreshToken = extractOptionalRefreshToken(result.data);
    if (returnedRefreshToken) {
      pendingNativeRefreshToken = returnedRefreshToken;
    }
  }

  if (result.data !== null && result.data !== undefined) {
    const normalizedData = rewriteMinioUrlsDeep(result.data);
    if (normalizedData !== result.data) {
      return {
        ...result,
        data: normalizedData,
      };
    }
  }

  return result;
}

export interface ApiDownloadResult {
  ok: boolean;
  status: number;
  filename: string | null;
  error: ApiError | null;
}

function parseFilenameFromDisposition(
  headerValue: string | null,
  fallbackFilename: string,
): string {
  if (!headerValue) return fallbackFilename;
  const utf8Match = /filename\*=UTF-8''([^;]+)/i.exec(headerValue);
  if (utf8Match?.[1]) {
    try {
      return decodeURIComponent(utf8Match[1].trim());
    } catch {
      return utf8Match[1].trim();
    }
  }
  const plainMatch = /filename="?([^";]+)"?/i.exec(headerValue);
  if (plainMatch?.[1]) {
    return plainMatch[1].trim();
  }
  return fallbackFilename;
}

/**
 * Fetches a binary or XML document (e.g. Receipt PDF, E-Invoice PDF/XML) from BFF
 * with full JWT/Guest-Session/Platform headers and triggers a browser download.
 */
export async function apiDownloadFile(
  path: string,
  fallbackFilename: string,
  options: { skipAuthRefresh?: boolean; timeoutMs?: number } = {},
): Promise<ApiDownloadResult> {
  const { skipAuthRefresh = false, timeoutMs = 20_000 } = options;
  const url = resolveTrustedStorefrontRequestUrl(path);
  if (!url) {
    return {
      ok: false,
      status: 403,
      filename: null,
      error: {
        code: 'FORBIDDEN',
        message: 'Đã chặn yêu cầu tải chứng từ ngoài phạm vi hệ thống.',
      },
    };
  }
  const platform = getClientPlatform();

  const execute = async (overrideToken?: string): Promise<Response> => {
    const session = getStoredSession();
    const token = overrideToken ?? session?.accessToken;
    const csrfToken = getEffectiveCsrfToken();

    const reqHeaders = new Headers({
      [HTTP_HEADERS.CORRELATION_ID]: generateCorrelationId(),
      [HTTP_HEADERS.CLIENT_PLATFORM]: platform,
      traceparent: generateW3CTraceparent(),
    });

    if (typeof window !== 'undefined') {
      reqHeaders.set(HTTP_HEADERS.GUEST_SESSION_ID, getOrCreateGuestSessionId());
    }
    if (token) {
      reqHeaders.set(HTTP_HEADERS.AUTHORIZATION, `Bearer ${token}`);
    }
    if (csrfToken && platform === 'web') {
      reqHeaders.set(HTTP_HEADERS.CSRF_TOKEN, csrfToken);
    }

    return fetch(url, {
      method: 'GET',
      ...(platform === 'web' ? { credentials: 'include' } : {}),
      headers: reqHeaders,
      signal: AbortSignal.timeout(timeoutMs),
    });
  };

  try {
    let response = await execute();
    if (!skipAuthRefresh) {
      let shouldRefresh = response.status === 401;
      if (!shouldRefresh && response.status === 403) {
        const clonedPayload = (await response
          .clone()
          .json()
          .catch(() => null)) as ApiResponse<unknown> | null;
        shouldRefresh = clonedPayload?.error?.code === 'PERMISSION_REVOKED';
      }
      if (shouldRefresh) {
        const refreshed = await restoreSessionFromRefreshCookie();
        if (refreshed?.accessToken) {
          response = await execute(refreshed.accessToken);
        }
      }
    }

    if (!response.ok) {
      let errPayload: ApiError | null = null;
      try {
        const json = (await response.json()) as ApiResponse<unknown>;
        errPayload = json?.error ?? null;
      } catch {
        errPayload = null;
      }
      return {
        ok: false,
        status: response.status,
        filename: null,
        error: errPayload ?? {
          code: 'INTERNAL_ERROR',
          message: `Không thể tải chứng từ (HTTP ${response.status}).`,
        },
      };
    }

    const blob = await response.blob();
    const filename = parseFilenameFromDisposition(
      response.headers.get('content-disposition'),
      fallbackFilename,
    );

    if (typeof window !== 'undefined' && typeof document !== 'undefined') {
      const objectUrl = window.URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = objectUrl;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => {
        window.URL.revokeObjectURL(objectUrl);
      }, 2000);
    }

    return {
      ok: true,
      status: response.status,
      filename,
      error: null,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      filename: null,
      error: {
        code: 'DEPENDENCY_UNAVAILABLE',
        message:
          err instanceof Error
            ? `Không thể kết nối tải chứng từ: ${err.message}`
            : 'Không thể kết nối tải chứng từ từ BFF.',
      },
    };
  }
}
