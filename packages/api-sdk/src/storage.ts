import type { AsyncKeyValueStore, StoredAuthTokens, TokenStorageAdapter } from './types';

export const DEFAULT_TOKEN_STORAGE_KEY = 'atelier_auth_tokens_v1';
export const DEFAULT_CSRF_COOKIE_NAME = 'atelier_csrf_token';

function cloneTokens(tokens: StoredAuthTokens): StoredAuthTokens {
  return {
    accessToken: tokens.accessToken,
    ...(tokens.csrfToken !== undefined ? { csrfToken: tokens.csrfToken } : {}),
    ...(tokens.refreshToken !== undefined ? { refreshToken: tokens.refreshToken } : {}),
    ...(tokens.user !== undefined ? { user: tokens.user } : {}),
  };
}

function parseStoredTokens(raw: string | null | undefined): StoredAuthTokens | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<StoredAuthTokens> | null;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.accessToken !== 'string') {
      return null;
    }
    const accessToken = parsed.accessToken.trim();
    if (accessToken.length === 0) {
      return null;
    }
    return {
      accessToken,
      ...(typeof parsed.csrfToken === 'string' && parsed.csrfToken.trim().length > 0
        ? { csrfToken: parsed.csrfToken.trim() }
        : {}),
      ...(typeof parsed.refreshToken === 'string' && parsed.refreshToken.trim().length > 0
        ? { refreshToken: parsed.refreshToken.trim() }
        : {}),
      ...(parsed.user !== undefined ? { user: parsed.user } : {}),
    };
  } catch {
    return null;
  }
}

function readBrowserCookie(cookieName: string): string | undefined {
  if (typeof document === 'undefined' || typeof document.cookie !== 'string') {
    return undefined;
  }
  try {
    const escaped = cookieName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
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

function writeBrowserCookie(cookieName: string, value: string): void {
  if (typeof document === 'undefined') {
    return;
  }
  try {
    const isHttps =
      typeof window !== 'undefined' &&
      typeof window.location?.protocol === 'string' &&
      window.location.protocol === 'https:';
    const secureAttr = isHttps ? '; Secure' : '';
    document.cookie = `${cookieName}=${encodeURIComponent(value)}; Path=/; SameSite=Lax${secureAttr}`;
  } catch {
    // Ignore cookie write restrictions (e.g., sandboxed iframe or non-cookie origin)
  }
}

function clearBrowserCookie(cookieName: string): void {
  if (typeof document === 'undefined') {
    return;
  }
  try {
    document.cookie = `${cookieName}=; Path=/; Max-Age=0; SameSite=Lax`;
  } catch {
    // Ignore cookie clear errors
  }
}

/**
 * In-memory token store for SSR, Node scripts, and deterministic unit tests.
 */
export class MemoryTokenStorageAdapter implements TokenStorageAdapter {
  private tokens: StoredAuthTokens | null;

  constructor(initialTokens: StoredAuthTokens | null = null) {
    this.tokens = initialTokens ? cloneTokens(initialTokens) : null;
  }

  getTokens(): StoredAuthTokens | null {
    return this.tokens ? cloneTokens(this.tokens) : null;
  }

  setTokens(tokens: StoredAuthTokens): void {
    this.tokens = cloneTokens(tokens);
  }

  clearTokens(): void {
    this.tokens = null;
  }
}

/**
 * Wraps any async key-value store such as Capacitor `Preferences` or Expo `SecureStore`.
 */
export class AsyncKeyValueTokenStorageAdapter implements TokenStorageAdapter {
  private readonly store: AsyncKeyValueStore;
  private readonly storageKey: string;

  constructor(store: AsyncKeyValueStore, storageKey: string = DEFAULT_TOKEN_STORAGE_KEY) {
    this.store = store;
    this.storageKey = storageKey;
  }

  async getTokens(): Promise<StoredAuthTokens | null> {
    const raw = await this.store.get(this.storageKey);
    return parseStoredTokens(raw);
  }

  async setTokens(tokens: StoredAuthTokens): Promise<void> {
    await this.store.set(this.storageKey, JSON.stringify(cloneTokens(tokens)));
  }

  async clearTokens(): Promise<void> {
    await this.store.remove(this.storageKey);
  }
}

export interface WebBrowserTokenStorageOptions {
  storageKey?: string;
  csrfCookieName?: string;
  syncCsrfCookie?: boolean;
}

/**
 * Browser storage adapter that safely persists tokens in `localStorage` and
 * coordinates with the `atelier_csrf_token` cookie when running in a browser
 * (`typeof window !== 'undefined'`). Safe no-op / in-memory fallback during SSR.
 */
export class WebBrowserTokenStorageAdapter implements TokenStorageAdapter {
  private readonly storageKey: string;
  private readonly csrfCookieName: string;
  private readonly syncCsrfCookie: boolean;
  private memoryFallback: StoredAuthTokens | null = null;

  constructor(options: WebBrowserTokenStorageOptions = {}) {
    this.storageKey = options.storageKey ?? DEFAULT_TOKEN_STORAGE_KEY;
    this.csrfCookieName = options.csrfCookieName ?? DEFAULT_CSRF_COOKIE_NAME;
    this.syncCsrfCookie = options.syncCsrfCookie ?? true;
  }

  getTokens(): StoredAuthTokens | null {
    const cookieCsrf = readBrowserCookie(this.csrfCookieName);

    if (typeof window === 'undefined') {
      if (!this.memoryFallback) {
        return null;
      }
      return {
        ...cloneTokens(this.memoryFallback),
        ...(cookieCsrf ? { csrfToken: cookieCsrf } : {}),
      };
    }

    let stored: StoredAuthTokens | null = null;
    try {
      const raw = window.localStorage?.getItem(this.storageKey);
      stored = parseStoredTokens(raw);
    } catch {
      stored = this.memoryFallback ? cloneTokens(this.memoryFallback) : null;
    }

    if (!stored) {
      return null;
    }

    const effectiveCsrf = cookieCsrf ?? stored.csrfToken;
    return {
      ...stored,
      ...(effectiveCsrf ? { csrfToken: effectiveCsrf } : {}),
    };
  }

  setTokens(tokens: StoredAuthTokens): void {
    // Web sessions keep refresh tokens in HttpOnly cookies, never persist refreshToken in localStorage.
    const webSafeTokens: StoredAuthTokens = {
      accessToken: tokens.accessToken,
      ...(tokens.csrfToken !== undefined ? { csrfToken: tokens.csrfToken } : {}),
      ...(tokens.user !== undefined ? { user: tokens.user } : {}),
    };
    this.memoryFallback = cloneTokens(webSafeTokens);

    if (typeof window !== 'undefined') {
      try {
        window.localStorage?.setItem(this.storageKey, JSON.stringify(webSafeTokens));
      } catch {
        // Ignore private browsing / storage quota errors
      }
      if (this.syncCsrfCookie && webSafeTokens.csrfToken && !readBrowserCookie(this.csrfCookieName)) {
        writeBrowserCookie(this.csrfCookieName, webSafeTokens.csrfToken);
      }
    }
  }

  clearTokens(): void {
    this.memoryFallback = null;
    if (typeof window !== 'undefined') {
      try {
        window.localStorage?.removeItem(this.storageKey);
      } catch {
        // Ignore storage errors
      }
      if (this.syncCsrfCookie) {
        clearBrowserCookie(this.csrfCookieName);
      }
    }
  }
}
