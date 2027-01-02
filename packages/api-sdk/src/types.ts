import type {
  ApiError,
  ClientPlatform,
  LoginRequest,
  LoginResponse,
  RefreshResponse,
  RegisterRequest,
  TryOnQuotaDto,
  UserSummaryDto,
} from '@atelier/contracts';

export type { ClientPlatform };

export interface StoredAuthTokens {
  accessToken: string;
  csrfToken?: string;
  refreshToken?: string;
  user?: UserSummaryDto | null;
}

export interface TokenStorageAdapter {
  getTokens(): StoredAuthTokens | null | Promise<StoredAuthTokens | null>;
  setTokens(tokens: StoredAuthTokens): void | Promise<void>;
  clearTokens(): void | Promise<void>;
}

/**
 * Minimal async key-value contract compatible with Capacitor Preferences,
 * Expo SecureStore, React Native AsyncStorage, and custom encrypted vaults.
 */
export interface AsyncKeyValueStore {
  get(key: string): Promise<string | null | undefined>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

export interface AtelierApiResult<T> {
  ok: boolean;
  status: number;
  data: T | null;
  error: ApiError | null;
  headers: Headers | null;
}

export type HttpMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export type QueryParamValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | ReadonlyArray<string | number | boolean>;

export interface AtelierRequestOptions {
  method?: HttpMethod;
  headers?: Record<string, string>;
  query?: Record<string, QueryParamValue>;
  body?: unknown;
  skipAuthRefresh?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  idempotencyKey?: string;
}

export interface CreateAtelierClientOptions {
  baseUrl: string;
  platform: ClientPlatform;
  tokenStore: TokenStorageAdapter;
  fetchImpl?: typeof fetch;
  getGuestSessionId?: () => string | null;
  defaultTimeoutMs?: number;
  onAuthCleared?: () => void;
}

export type AuthMeResponse = UserSummaryDto & {
  tryonQuota?: TryOnQuotaDto;
};

export interface AtelierClient {
  readonly platform: ClientPlatform;
  readonly baseUrl: string;
  request<T>(path: string, options?: AtelierRequestOptions): Promise<AtelierApiResult<T>>;
  auth: {
    login(input: LoginRequest): Promise<AtelierApiResult<LoginResponse>>;
    register(input: RegisterRequest): Promise<AtelierApiResult<LoginResponse>>;
    refresh(): Promise<AtelierApiResult<RefreshResponse>>;
    logout(): Promise<AtelierApiResult<{ loggedOut: boolean }>>;
    me(): Promise<AtelierApiResult<AuthMeResponse>>;
  };
}
