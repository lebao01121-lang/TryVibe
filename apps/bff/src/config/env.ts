import { loadRootEnv } from '@atelier/db-client';
import { parseTrustProxyCidrs } from '../security/client-ip';

export const BFF_SERVICE_NAME = '@atelier/bff';
export const DEFAULT_BFF_PORT = 4000;

export const DEV_DEFAULT_RABBITMQ_PASSWORD = 'Atelier_Mq2026!';
export const DEV_DEFAULT_REVALIDATE_SECRET = 'Atelier_Isr_Revalidate_2026!';
export const DEV_DEFAULT_INTERNAL_SERVICE_SECRET = 'Atelier_Internal_Svc_2026!';

export const DEFAULT_MERCHANT_RECEIVER_NAME_KEYWORDS: readonly string[] = [
  'TRYVIBE',
  'ATELIER',
  'SEPAY',
  'PAYOS',
];
export const DEFAULT_RECEIPT_AMOUNT_TOLERANCE_VND = 1000;
export const DEFAULT_CHAT_ABUSE_STRIKE_WINDOW_SEC = 1800;
export const DEFAULT_CHAT_ABUSE_COOLDOWN_SEC = 900;
export const DEFAULT_CHAT_ABUSE_LOCK_SEC = 3600;
export const DEFAULT_CHAT_ABUSE_FRAUD_LOCK_SEC = 86400;

export const DEV_DEFAULT_OMNICHANNEL_META_APP_SECRET =
  'Atelier_Omni_Meta_App_Secret_2026!';
export const DEV_DEFAULT_OMNICHANNEL_META_VERIFY_TOKEN =
  'Atelier_Omni_Meta_Verify_2026!';
export const DEV_DEFAULT_OMNICHANNEL_ZALO_OA_SECRET =
  'Atelier_Omni_Zalo_Oa_Secret_2026!';
export const DEV_DEFAULT_OMNICHANNEL_ZALO_APP_ID = 'atelier-zalo-oa-dev-2026';
export const DEV_DEFAULT_OMNICHANNEL_SHOPEE_PARTNER_KEY =
  'Atelier_Omni_Shopee_Partner_Key_2026!';
export const DEV_DEFAULT_OMNICHANNEL_TIKTOK_APP_SECRET =
  'Atelier_Omni_Tiktok_App_Secret_2026!';
export const DEV_DEFAULT_OMNICHANNEL_TIKTOK_APP_KEY =
  'atelier-tiktok-shop-dev-2026';

export const DEFAULT_OMNICHANNEL_META_GRAPH_API_VERSION = 'v21.0';
export const DEFAULT_OMNICHANNEL_SHOPEE_API_BASE_URL =
  'https://partner.shopeemobile.com';
export const DEFAULT_OMNICHANNEL_TIKTOK_API_BASE_URL =
  'https://open-api.tiktokglobalshop.com';

export const DEFAULT_OMNICHANNEL_DEBOUNCE_MS = 1800;
export const DEFAULT_OMNICHANNEL_MAX_COALESCE_WAIT_MS = 5000;
export const DEFAULT_OMNICHANNEL_MAX_CONCURRENT_LLM_STREAMS = 6;
export const DEFAULT_OMNICHANNEL_ALLOW_ZERO_PII_CLOUD_SPILLOVER = false;

export const DEFAULT_MOBILE_ORIGINS: string[] = [
  'capacitor://localhost',
  'ionic://localhost',
  'http://localhost',
];

export const DEFAULT_CORS_ORIGINS: string[] = [
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:3001',
  'http://127.0.0.1:3001',
  'https://localhost',
  'https://admin.localhost',
  ...DEFAULT_MOBILE_ORIGINS,
];

export const DEFAULT_CSRF_ORIGINS: string[] = [
  ...DEFAULT_CORS_ORIGINS,
  'http://localhost:4000',
  'http://127.0.0.1:4000',
];

export type BffVtonProviderMode = 'mock' | 'fal' | 'auto' | 'pose_warp' | 'hf_gradio';

const VALID_VTON_PROVIDERS: ReadonlySet<BffVtonProviderMode> = new Set([
  'mock',
  'fal',
  'auto',
  'pose_warp',
  'hf_gradio',
]);

export function parseVtonProvider(
  tryonProviderRaw: string | undefined,
  vtonProviderRaw: string | undefined,
): BffVtonProviderMode {
  const candidate = (tryonProviderRaw?.trim() || vtonProviderRaw?.trim() || '').toLowerCase();
  if (VALID_VTON_PROVIDERS.has(candidate as BffVtonProviderMode)) {
    return candidate as BffVtonProviderMode;
  }
  return 'auto';
}

export interface BffConfig {
  serviceName: string;
  port: number;
  nodeEnv: string;
  corsAllowedOrigins: string[];
  csrfAllowedOrigins: string[];
  vtonProvider: BffVtonProviderMode;
  redisUrl: string;
  redisConfigured: boolean;
  socketIoRedisEnabled: boolean;
  rabbitmqConfigured: boolean;
  meilisearchHost: string;
  minioPublicUrl: string;
  mailpitUiUrl: string;
  rabbitmqMgmtUrl: string;
  rabbitmqUser: string;
  rabbitmqPassword: string;
  ollamaBaseUrl: string;
  ollamaMainModel: string;
  ollamaFastModel: string;
  ollamaEmbedModel: string;
  ollamaEmbedDim: number;
  inventoryServiceUrl: string;
  cartOutfitServiceUrl: string;
  orderRmaServiceUrl: string;
  paymentPromoServiceUrl: string;
  notifyReviewServiceUrl: string;
  aiTryonServiceUrl: string;
  mcpCopilotUrl: string;
  storefrontUrl: string;
  revalidateSecret: string;
  internalServiceSecret: string;
  guestOrderTokenSecret?: string;
  trustProxyCidrs?: string[];
  allowLoadTestBypass?: boolean;
  appEnv?: string;
  allowPaymentSimulation?: boolean;
  merchantReceiverAccountLast4Allowlist?: string[];
  merchantReceiverNameKeywords?: string[];
  merchantReceiverNameStrictCheck?: boolean;
  receiptAmountToleranceVnd?: number;
  chatAbuseStrikeWindowSec?: number;
  chatAbuseCooldownSec?: number;
  chatAbuseLockSec?: number;
  chatAbuseFraudLockSec?: number;
  omnichannelPublicWebhookBaseUrl?: string;
  omnichannelMetaPageId?: string;
  omnichannelMetaPageAccessToken?: string;
  omnichannelMetaAppSecret?: string;
  omnichannelMetaVerifyToken?: string;
  omnichannelMetaGraphApiVersion?: string;
  omnichannelZaloOaId?: string;
  omnichannelZaloOaSecret?: string;
  omnichannelZaloAppId?: string;
  omnichannelZaloAppSecret?: string;
  omnichannelZaloAccessToken?: string;
  omnichannelZaloRefreshToken?: string;
  omnichannelShopeePartnerId?: string;
  omnichannelShopeePartnerKey?: string;
  omnichannelShopeeShopId?: string;
  omnichannelShopeeAccessToken?: string;
  omnichannelShopeeRefreshToken?: string;
  omnichannelShopeeApiBaseUrl?: string;
  omnichannelTiktokAppSecret?: string;
  omnichannelTiktokAppKey?: string;
  omnichannelTiktokShopCipher?: string;
  omnichannelTiktokAccessToken?: string;
  omnichannelTiktokApiBaseUrl?: string;
  omnichannelDebounceMs?: number;
  omnichannelMaxCoalesceWaitMs?: number;
  omnichannelMaxConcurrentLlmStreams?: number;
  omnichannelAllowZeroPiiCloudSpillover?: boolean;
  upstreams: {
    authCustomerUrl: string;
    catalogLookbookUrl: string;
    mediaPipelineUrl: string;
    inventoryUrl: string;
    cartOutfitUrl: string;
    orderRmaUrl: string;
    paymentPromoUrl: string;
    notifyReviewUrl: string;
    aiTryOnUrl: string;
    mcpCopilotUrl: string;
  };
}

let envLoaded = false;

function ensureRootEnv(): void {
  if (envLoaded) {
    return;
  }
  envLoaded = true;
  loadRootEnv(__dirname);
}

export function parsePort(raw: string | undefined, fallback: number): number {
  if (!raw || raw.trim() === '') {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`Invalid port value "${raw}"; expected integer between 1 and 65535.`);
  }
  return parsed;
}

export function parseOrigins(
  raw: string | undefined,
  defaults: readonly string[],
  options: { includeDefaults?: boolean } = {},
): string[] {
  const includeDefaults = options.includeDefaults ?? true;
  const originSet = new Set<string>(
    includeDefaults
      ? defaults.map((item) => item.trim().replace(/\/+$/, ''))
      : [],
  );
  if (raw) {
    for (const item of raw.split(',')) {
      const trimmed = item.trim().replace(/\/+$/, '');
      if (trimmed.length > 0 && trimmed !== '*') {
        originSet.add(trimmed);
      }
    }
  }
  return Array.from(originSet);
}

export function isProductionRuntime(
  nodeEnv: string | undefined = process.env.NODE_ENV,
  appEnv: string | undefined = process.env.APP_ENV,
): boolean {
  return (
    (nodeEnv ?? '').trim().toLowerCase() === 'production' ||
    (appEnv ?? '').trim().toLowerCase() === 'production'
  );
}

/**
 * Strictly fail-closed payment simulation toggle (P0.5):
 * - ALWAYS returns `false` when `NODE_ENV === 'production'` OR `APP_ENV === 'production'`,
 *   ignoring any `ALLOW_PAYMENT_SIMULATION` or client/UI flags.
 * - In `development` / `test`, defaults to `true` unless `ALLOW_PAYMENT_SIMULATION === 'false'`.
 * - Any other/unknown environment fails closed (`false`).
 */
export function resolveAllowPaymentSimulation(
  params: {
    nodeEnv?: string;
    appEnv?: string;
    allowPaymentSimulationRaw?: string;
  } = {},
): boolean {
  const nodeEnv = params.nodeEnv ?? process.env.NODE_ENV ?? 'development';
  const appEnv = params.appEnv ?? process.env.APP_ENV ?? '';

  if (isProductionRuntime(nodeEnv, appEnv)) {
    return false;
  }

  const normalizedNodeEnv = nodeEnv.trim().toLowerCase();
  if (normalizedNodeEnv !== 'development' && normalizedNodeEnv !== 'test') {
    return false;
  }

  const rawFlag = (
    params.allowPaymentSimulationRaw ??
    process.env.ALLOW_PAYMENT_SIMULATION ??
    ''
  )
    .trim()
    .toLowerCase();

  if (rawFlag === 'false' || rawFlag === '0') {
    return false;
  }

  return true;
}

/**
 * Runtime defense-in-depth check combining loaded BffConfig and live process.env.
 * Always fails closed (`false`) if either config or runtime environment is production,
 * or if `config.allowPaymentSimulation !== true`.
 */
export function isPaymentSimulationEnabled(
  config: Pick<BffConfig, 'nodeEnv' | 'appEnv' | 'allowPaymentSimulation'>,
): boolean {
  if (
    isProductionRuntime(config.nodeEnv, config.appEnv) ||
    isProductionRuntime(process.env.NODE_ENV, process.env.APP_ENV)
  ) {
    return false;
  }
  return config.allowPaymentSimulation === true;
}

export function resolveCorsAllowedOrigins(
  raw: string | undefined = process.env.CORS_ALLOWED_ORIGINS,
  nodeEnv: string = process.env.NODE_ENV ?? 'development',
  defaults: readonly string[] = DEFAULT_CORS_ORIGINS,
  appEnv: string | undefined = process.env.APP_ENV,
): string[] {
  const isProdOrStaging =
    isProductionRuntime(nodeEnv, appEnv) ||
    nodeEnv.trim().toLowerCase() === 'staging' ||
    (appEnv ?? '').trim().toLowerCase() === 'staging';
  return parseOrigins(raw, defaults, { includeDefaults: !isProdOrStaging });
}

export function assertProductionBffSecrets(params: {
  nodeEnv: string;
  appEnv?: string;
  internalServiceSecret: string;
  revalidateSecret: string;
  rabbitmqPassword: string;
  guestOrderTokenSecret?: string;
  rawInternalServiceSecret?: string;
  rawRevalidateSecret?: string;
  rawRabbitmqPassword?: string;
  rawGuestOrderTokenSecret?: string;
  rawRedisUrl?: string;
  omnichannelMetaAppSecret?: string;
  omnichannelMetaVerifyToken?: string;
  omnichannelZaloOaSecret?: string;
  omnichannelShopeePartnerKey?: string;
  omnichannelTiktokAppSecret?: string;
  omnichannelMetaLiveConfigured?: boolean;
  omnichannelZaloLiveConfigured?: boolean;
  omnichannelShopeeLiveConfigured?: boolean;
  omnichannelTiktokLiveConfigured?: boolean;
}): void {
  if (!isProductionRuntime(params.nodeEnv, params.appEnv ?? process.env.APP_ENV)) {
    return;
  }

  const invalid: string[] = [];
  const internalRaw = (params.rawInternalServiceSecret ?? params.internalServiceSecret).trim();
  const revalidateRaw = (params.rawRevalidateSecret ?? params.revalidateSecret).trim();
  const rabbitRaw = (params.rawRabbitmqPassword ?? params.rabbitmqPassword).trim();
  const guestTokenRaw = (
    params.rawGuestOrderTokenSecret ??
    params.guestOrderTokenSecret ??
    internalRaw
  ).trim();

  if (
    !internalRaw ||
    internalRaw === DEV_DEFAULT_INTERNAL_SERVICE_SECRET ||
    internalRaw.length < 16
  ) {
    invalid.push('INTERNAL_SERVICE_SECRET');
  }

  if (
    !guestTokenRaw ||
    guestTokenRaw === DEV_DEFAULT_INTERNAL_SERVICE_SECRET ||
    guestTokenRaw.length < 16
  ) {
    invalid.push('GUEST_ORDER_TOKEN_SECRET');
  }

  if (
    !revalidateRaw ||
    revalidateRaw === DEV_DEFAULT_REVALIDATE_SECRET ||
    revalidateRaw.length < 16
  ) {
    invalid.push('REVALIDATE_SECRET');
  }

  if (
    !rabbitRaw ||
    rabbitRaw === DEV_DEFAULT_RABBITMQ_PASSWORD ||
    rabbitRaw.length < 8
  ) {
    invalid.push('RABBITMQ_PASSWORD');
  }

  if (
    params.rawRedisUrl !== undefined &&
    params.rawRedisUrl.trim().includes('Atelier_Redis2026!')
  ) {
    invalid.push('REDIS_URL');
  }

  const omnichannelChecks: readonly [string, string | undefined, string, boolean | undefined][] = [
    [
      'OMNICHANNEL_META_APP_SECRET',
      params.omnichannelMetaAppSecret,
      DEV_DEFAULT_OMNICHANNEL_META_APP_SECRET,
      params.omnichannelMetaLiveConfigured,
    ],
    [
      'OMNICHANNEL_META_VERIFY_TOKEN',
      params.omnichannelMetaVerifyToken,
      DEV_DEFAULT_OMNICHANNEL_META_VERIFY_TOKEN,
      params.omnichannelMetaLiveConfigured,
    ],
    [
      'OMNICHANNEL_ZALO_OA_SECRET',
      params.omnichannelZaloOaSecret,
      DEV_DEFAULT_OMNICHANNEL_ZALO_OA_SECRET,
      params.omnichannelZaloLiveConfigured,
    ],
    [
      'OMNICHANNEL_SHOPEE_PARTNER_KEY',
      params.omnichannelShopeePartnerKey,
      DEV_DEFAULT_OMNICHANNEL_SHOPEE_PARTNER_KEY,
      params.omnichannelShopeeLiveConfigured,
    ],
    [
      'OMNICHANNEL_TIKTOK_APP_SECRET',
      params.omnichannelTiktokAppSecret,
      DEV_DEFAULT_OMNICHANNEL_TIKTOK_APP_SECRET,
      params.omnichannelTiktokLiveConfigured,
    ],
  ];

  for (const [envName, rawValue, devDefault, requiredForLive] of omnichannelChecks) {
    const val = (rawValue ?? '').trim();
    if (val.length > 0) {
      if (val === devDefault || val.length < 16) {
        invalid.push(envName);
      }
    } else if (requiredForLive) {
      invalid.push(envName);
    }
  }

  if (invalid.length > 0) {
    throw new Error(
      `Refusing to start @atelier/bff in production with missing, weak, or default dev secrets: ${invalid.join(', ')}. Configure strong unique secrets in environment variables.`,
    );
  }
}

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

export function parseMerchantReceiverAccountLast4Allowlist(raw: string | undefined): string[] {
  if (!raw || raw.trim() === '') {
    return [];
  }
  const seen = new Set<string>();
  for (const part of raw.split(',')) {
    const cleaned = part.trim();
    if (/^\d{4}$/.test(cleaned)) {
      seen.add(cleaned);
    }
  }
  return Array.from(seen);
}

export function parseMerchantReceiverNameKeywords(raw: string | undefined): {
  keywords: string[];
  explicitlyConfigured: boolean;
} {
  if (raw && raw.trim().length > 0) {
    const seen = new Set<string>();
    for (const part of raw.split(',')) {
      const cleaned = part.trim().toUpperCase();
      if (cleaned.length > 0) {
        seen.add(cleaned);
      }
    }
    if (seen.size > 0) {
      return {
        keywords: Array.from(seen),
        explicitlyConfigured: true,
      };
    }
  }
  return {
    keywords: [...DEFAULT_MERCHANT_RECEIVER_NAME_KEYWORDS],
    explicitlyConfigured: false,
  };
}

export function parseNonNegativeIntEnv(raw: string | undefined, fallback: number): number {
  if (!raw || raw.trim() === '') {
    return fallback;
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isInteger(parsed) || parsed < 0) {
    return fallback;
  }
  return parsed;
}

export function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  if (!raw || raw.trim() === '') {
    return fallback;
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return fallback;
  }
  return parsed;
}

export function loadBffConfig(): BffConfig {
  ensureRootEnv();

  const port = parsePort(process.env.BFF_PORT ?? process.env.PORT, DEFAULT_BFF_PORT);
  const vtonProvider = parseVtonProvider(process.env.TRYON_PROVIDER, process.env.VTON_PROVIDER);
  const redisUrl = process.env.REDIS_URL?.trim() || 'redis://127.0.0.1:6379';

  const meilisearchHost = trimTrailingSlash(
    process.env.MEILISEARCH_HOST?.trim() ||
      `http://127.0.0.1:${parsePort(process.env.MEILISEARCH_PORT, 7700)}`,
  );

  const minioPublicUrl = trimTrailingSlash(
    process.env.MINIO_PUBLIC_URL?.trim() ||
      `http://${process.env.MINIO_ENDPOINT?.trim() || '127.0.0.1'}:${parsePort(process.env.MINIO_PORT, 9000)}`,
  );

  const mailpitHost = process.env.MAILPIT_HOST?.trim() || '127.0.0.1';
  const mailpitUiUrl = trimTrailingSlash(
    `http://${mailpitHost}:${parsePort(process.env.MAILPIT_UI_PORT, 8025)}`,
  );

  const rabbitmqMgmtUrl = trimTrailingSlash(
    process.env.RABBITMQ_MGMT_URL?.trim() ||
      `http://${process.env.RABBITMQ_HOST?.trim() || '127.0.0.1'}:${parsePort(process.env.RABBITMQ_MGMT_PORT, 15672)}`,
  );

  const nodeEnv = (process.env.NODE_ENV ?? 'development').trim() || 'development';
  const appEnv = (process.env.APP_ENV ?? '').trim();
  const isProd = isProductionRuntime(nodeEnv, appEnv);
  const allowPaymentSimulation = resolveAllowPaymentSimulation({
    nodeEnv,
    appEnv,
    allowPaymentSimulationRaw: process.env.ALLOW_PAYMENT_SIMULATION,
  });

  const rawRabbitmqPassword = process.env.RABBITMQ_PASSWORD?.trim() || '';
  const rabbitmqUser = process.env.RABBITMQ_USER?.trim() || 'atelier_mq';
  const rabbitmqPassword = rawRabbitmqPassword || DEV_DEFAULT_RABBITMQ_PASSWORD;

  const ollamaBaseUrl = trimTrailingSlash(
    process.env.OLLAMA_BASE_URL?.trim() || 'http://127.0.0.1:11434',
  );
  const ollamaMainModel = process.env.OLLAMA_MAIN_MODEL?.trim() || 'qwen3.5:4b';
  const ollamaFastModel = process.env.OLLAMA_FAST_MODEL?.trim() || 'qwen3.5:4b';
  const ollamaEmbedModel = process.env.OLLAMA_EMBED_MODEL?.trim() || 'nomic-embed-text';
  const parsedEmbedDim = Number.parseInt(process.env.OLLAMA_EMBED_DIM?.trim() || '768', 10);
  const ollamaEmbedDim =
    Number.isInteger(parsedEmbedDim) && parsedEmbedDim > 0 ? parsedEmbedDim : 768;

  const inventoryServiceUrl = trimTrailingSlash(
    process.env.INVENTORY_SERVICE_URL?.trim() ||
      `http://127.0.0.1:${parsePort(process.env.INVENTORY_PORT, 4004)}`,
  );

  const cartOutfitServiceUrl = trimTrailingSlash(
    process.env.CART_OUTFIT_SERVICE_URL?.trim() ||
      process.env.CART_SERVICE_URL?.trim() ||
      `http://127.0.0.1:${parsePort(process.env.CART_OUTFIT_PORT, 4005)}`,
  );

  const orderRmaServiceUrl = trimTrailingSlash(
    process.env.ORDER_RMA_SERVICE_URL?.trim() ||
      process.env.ORDER_SERVICE_URL?.trim() ||
      `http://127.0.0.1:${parsePort(process.env.ORDER_RMA_PORT, 4006)}`,
  );

  const paymentPromoServiceUrl = trimTrailingSlash(
    process.env.PAYMENT_PROMO_SERVICE_URL?.trim() ||
      process.env.PAYMENT_SERVICE_URL?.trim() ||
      `http://127.0.0.1:${parsePort(process.env.PAYMENT_PROMO_PORT, 4007)}`,
  );

  const notifyReviewServiceUrl = trimTrailingSlash(
    process.env.NOTIFY_REVIEW_SERVICE_URL?.trim() ||
      process.env.NOTIFY_SERVICE_URL?.trim() ||
      `http://127.0.0.1:${parsePort(process.env.NOTIFY_REVIEW_PORT, 4008)}`,
  );

  const aiTryonServiceUrl = trimTrailingSlash(
    process.env.AI_TRYON_SERVICE_URL?.trim() ||
      `http://127.0.0.1:${parsePort(process.env.AI_TRYON_PORT, 4009)}`,
  );

  const mcpCopilotUrl = trimTrailingSlash(
    process.env.MCP_COPILOT_URL?.trim() ||
      `http://127.0.0.1:${parsePort(process.env.MCP_COPILOT_PORT, 4010)}`,
  );

  const storefrontUrl = trimTrailingSlash(
    process.env.STOREFRONT_URL?.trim() ||
      process.env.NEXT_PUBLIC_STOREFRONT_URL?.trim() ||
      `http://127.0.0.1:${parsePort(process.env.STOREFRONT_PORT, 3000)}`,
  );

  const rawRevalidateSecret = process.env.REVALIDATE_SECRET?.trim() || '';
  const revalidateSecret = rawRevalidateSecret || DEV_DEFAULT_REVALIDATE_SECRET;

  const rawInternalServiceSecret = process.env.INTERNAL_SERVICE_SECRET?.trim() || '';
  const internalServiceSecret =
    rawInternalServiceSecret || DEV_DEFAULT_INTERNAL_SERVICE_SECRET;

  const rawGuestOrderTokenSecret = process.env.GUEST_ORDER_TOKEN_SECRET?.trim() || '';
  const guestOrderTokenSecret = rawGuestOrderTokenSecret || internalServiceSecret;

  const trustProxyCidrs = parseTrustProxyCidrs(process.env.TRUST_PROXY_CIDRS);
  const allowLoadTestBypass =
    !isProd &&
    (nodeEnv.toLowerCase() === 'test' ||
      (process.env.ALLOW_LOAD_TEST_BYPASS ?? '').trim().toLowerCase() === 'true');

  const merchantReceiverAccountLast4Allowlist = parseMerchantReceiverAccountLast4Allowlist(
    process.env.MERCHANT_RECEIVER_ACCOUNT_LAST4_ALLOWLIST,
  );
  const parsedReceiverNameKeywords = parseMerchantReceiverNameKeywords(
    process.env.MERCHANT_RECEIVER_NAME_KEYWORDS,
  );
  const rawStrictReceiverNameCheck = (process.env.MERCHANT_RECEIVER_NAME_STRICT_CHECK ?? '')
    .trim()
    .toLowerCase();
  const merchantReceiverNameStrictCheck =
    rawStrictReceiverNameCheck === 'true' ||
    (rawStrictReceiverNameCheck !== 'false' && parsedReceiverNameKeywords.explicitlyConfigured);
  const receiptAmountToleranceVnd = parseNonNegativeIntEnv(
    process.env.RECEIPT_AMOUNT_TOLERANCE_VND,
    DEFAULT_RECEIPT_AMOUNT_TOLERANCE_VND,
  );
  const chatAbuseStrikeWindowSec = parsePositiveIntEnv(
    process.env.CHAT_ABUSE_STRIKE_WINDOW_SEC,
    DEFAULT_CHAT_ABUSE_STRIKE_WINDOW_SEC,
  );
  const chatAbuseCooldownSec = parsePositiveIntEnv(
    process.env.CHAT_ABUSE_COOLDOWN_SEC,
    DEFAULT_CHAT_ABUSE_COOLDOWN_SEC,
  );
  const chatAbuseLockSec = parsePositiveIntEnv(
    process.env.CHAT_ABUSE_LOCK_SEC,
    DEFAULT_CHAT_ABUSE_LOCK_SEC,
  );
  const chatAbuseFraudLockSec = parsePositiveIntEnv(
    process.env.CHAT_ABUSE_FRAUD_LOCK_SEC,
    DEFAULT_CHAT_ABUSE_FRAUD_LOCK_SEC,
  );

  const isProdRuntime = isProductionRuntime(nodeEnv, appEnv);
  const omnichannelPublicWebhookBaseUrl = trimTrailingSlash(
    process.env.OMNICHANNEL_PUBLIC_WEBHOOK_BASE_URL?.trim() || '',
  );
  const omnichannelMetaPageId =
    process.env.OMNICHANNEL_META_PAGE_ID?.trim() ||
    process.env.META_PAGE_ID?.trim() ||
    '';
  const omnichannelMetaPageAccessToken =
    process.env.OMNICHANNEL_META_PAGE_ACCESS_TOKEN?.trim() ||
    process.env.META_PAGE_ACCESS_TOKEN?.trim() ||
    '';
  const omnichannelMetaAppSecret =
    process.env.OMNICHANNEL_META_APP_SECRET?.trim() ||
    process.env.META_APP_SECRET?.trim() ||
    (isProdRuntime ? '' : DEV_DEFAULT_OMNICHANNEL_META_APP_SECRET);
  const omnichannelMetaVerifyToken =
    process.env.OMNICHANNEL_META_VERIFY_TOKEN?.trim() ||
    process.env.META_VERIFY_TOKEN?.trim() ||
    (isProdRuntime ? '' : DEV_DEFAULT_OMNICHANNEL_META_VERIFY_TOKEN);
  const omnichannelMetaGraphApiVersion =
    process.env.OMNICHANNEL_META_GRAPH_API_VERSION?.trim() ||
    process.env.META_GRAPH_API_VERSION?.trim() ||
    DEFAULT_OMNICHANNEL_META_GRAPH_API_VERSION;

  const omnichannelZaloOaId =
    process.env.OMNICHANNEL_ZALO_OA_ID?.trim() ||
    process.env.ZALO_OA_ID?.trim() ||
    '';
  const omnichannelZaloOaSecret =
    process.env.OMNICHANNEL_ZALO_OA_SECRET?.trim() ||
    process.env.ZALO_OA_SECRET?.trim() ||
    (isProdRuntime ? '' : DEV_DEFAULT_OMNICHANNEL_ZALO_OA_SECRET);
  const omnichannelZaloAppId =
    process.env.OMNICHANNEL_ZALO_APP_ID?.trim() ||
    process.env.ZALO_APP_ID?.trim() ||
    (isProdRuntime ? '' : DEV_DEFAULT_OMNICHANNEL_ZALO_APP_ID);
  const omnichannelZaloAppSecret =
    process.env.OMNICHANNEL_ZALO_APP_SECRET?.trim() ||
    process.env.ZALO_APP_SECRET?.trim() ||
    '';
  const omnichannelZaloAccessToken =
    process.env.OMNICHANNEL_ZALO_ACCESS_TOKEN?.trim() ||
    process.env.ZALO_OA_ACCESS_TOKEN?.trim() ||
    '';
  const omnichannelZaloRefreshToken =
    process.env.OMNICHANNEL_ZALO_REFRESH_TOKEN?.trim() || '';

  const omnichannelShopeePartnerId =
    process.env.OMNICHANNEL_SHOPEE_PARTNER_ID?.trim() ||
    process.env.SHOPEE_PARTNER_ID?.trim() ||
    '';
  const omnichannelShopeePartnerKey =
    process.env.OMNICHANNEL_SHOPEE_PARTNER_KEY?.trim() ||
    process.env.SHOPEE_PARTNER_KEY?.trim() ||
    (isProdRuntime ? '' : DEV_DEFAULT_OMNICHANNEL_SHOPEE_PARTNER_KEY);
  const omnichannelShopeeShopId =
    process.env.OMNICHANNEL_SHOPEE_SHOP_ID?.trim() ||
    process.env.SHOPEE_SHOP_ID?.trim() ||
    '';
  const omnichannelShopeeAccessToken =
    process.env.OMNICHANNEL_SHOPEE_ACCESS_TOKEN?.trim() ||
    process.env.SHOPEE_ACCESS_TOKEN?.trim() ||
    '';
  const omnichannelShopeeRefreshToken =
    process.env.OMNICHANNEL_SHOPEE_REFRESH_TOKEN?.trim() ||
    process.env.SHOPEE_REFRESH_TOKEN?.trim() ||
    '';
  const omnichannelShopeeApiBaseUrl = trimTrailingSlash(
    process.env.OMNICHANNEL_SHOPEE_API_BASE_URL?.trim() ||
      process.env.SHOPEE_API_BASE_URL?.trim() ||
      DEFAULT_OMNICHANNEL_SHOPEE_API_BASE_URL,
  );

  const omnichannelTiktokAppSecret =
    process.env.OMNICHANNEL_TIKTOK_APP_SECRET?.trim() ||
    process.env.TIKTOK_APP_SECRET?.trim() ||
    (isProdRuntime ? '' : DEV_DEFAULT_OMNICHANNEL_TIKTOK_APP_SECRET);
  const omnichannelTiktokAppKey =
    process.env.OMNICHANNEL_TIKTOK_APP_KEY?.trim() ||
    process.env.TIKTOK_APP_KEY?.trim() ||
    (isProdRuntime ? '' : DEV_DEFAULT_OMNICHANNEL_TIKTOK_APP_KEY);
  const omnichannelTiktokShopCipher =
    process.env.OMNICHANNEL_TIKTOK_SHOP_CIPHER?.trim() ||
    process.env.TIKTOK_SHOP_CIPHER?.trim() ||
    '';
  const omnichannelTiktokAccessToken =
    process.env.OMNICHANNEL_TIKTOK_ACCESS_TOKEN?.trim() ||
    process.env.TIKTOK_ACCESS_TOKEN?.trim() ||
    '';
  const omnichannelTiktokApiBaseUrl = trimTrailingSlash(
    process.env.OMNICHANNEL_TIKTOK_API_BASE_URL?.trim() ||
      process.env.TIKTOK_API_BASE_URL?.trim() ||
      DEFAULT_OMNICHANNEL_TIKTOK_API_BASE_URL,
  );
  const omnichannelDebounceMs = parsePositiveIntEnv(
    process.env.OMNICHANNEL_DEBOUNCE_MS,
    DEFAULT_OMNICHANNEL_DEBOUNCE_MS,
  );
  const omnichannelMaxCoalesceWaitMs = parsePositiveIntEnv(
    process.env.OMNICHANNEL_MAX_COALESCE_WAIT_MS,
    DEFAULT_OMNICHANNEL_MAX_COALESCE_WAIT_MS,
  );
  const omnichannelMaxConcurrentLlmStreams = parsePositiveIntEnv(
    process.env.OMNICHANNEL_MAX_CONCURRENT_LLM_STREAMS,
    DEFAULT_OMNICHANNEL_MAX_CONCURRENT_LLM_STREAMS,
  );
  const rawCloudSpillover = (
    process.env.OMNICHANNEL_ALLOW_ZERO_PII_CLOUD_SPILLOVER ?? ''
  )
    .trim()
    .toLowerCase();
  const omnichannelAllowZeroPiiCloudSpillover =
    rawCloudSpillover === 'true' || rawCloudSpillover === '1'
      ? true
      : DEFAULT_OMNICHANNEL_ALLOW_ZERO_PII_CLOUD_SPILLOVER;

  assertProductionBffSecrets({
    nodeEnv,
    appEnv,
    internalServiceSecret,
    revalidateSecret,
    rabbitmqPassword,
    guestOrderTokenSecret,
    rawInternalServiceSecret,
    rawRevalidateSecret,
    rawRabbitmqPassword,
    rawGuestOrderTokenSecret: rawGuestOrderTokenSecret || undefined,
    rawRedisUrl: process.env.REDIS_URL,
    omnichannelMetaAppSecret,
    omnichannelMetaVerifyToken,
    omnichannelZaloOaSecret,
    omnichannelShopeePartnerKey,
    omnichannelTiktokAppSecret,
    omnichannelMetaLiveConfigured: Boolean(omnichannelMetaPageAccessToken),
    omnichannelZaloLiveConfigured: Boolean(
      omnichannelZaloAccessToken || omnichannelZaloRefreshToken || omnichannelZaloAppSecret,
    ),
    omnichannelShopeeLiveConfigured: Boolean(
      omnichannelShopeeAccessToken || omnichannelShopeeRefreshToken,
    ),
    omnichannelTiktokLiveConfigured: Boolean(omnichannelTiktokAccessToken),
  });

  return {
    serviceName: BFF_SERVICE_NAME,
    port,
    nodeEnv,
    appEnv,
    allowPaymentSimulation,
    merchantReceiverAccountLast4Allowlist,
    merchantReceiverNameKeywords: parsedReceiverNameKeywords.keywords,
    merchantReceiverNameStrictCheck,
    receiptAmountToleranceVnd,
    chatAbuseStrikeWindowSec,
    chatAbuseCooldownSec,
    chatAbuseLockSec,
    chatAbuseFraudLockSec,
    omnichannelPublicWebhookBaseUrl,
    omnichannelMetaPageId,
    omnichannelMetaPageAccessToken,
    omnichannelMetaAppSecret,
    omnichannelMetaVerifyToken,
    omnichannelMetaGraphApiVersion,
    omnichannelZaloOaId,
    omnichannelZaloOaSecret,
    omnichannelZaloAppId,
    omnichannelZaloAppSecret,
    omnichannelZaloAccessToken,
    omnichannelZaloRefreshToken,
    omnichannelShopeePartnerId,
    omnichannelShopeePartnerKey,
    omnichannelShopeeShopId,
    omnichannelShopeeAccessToken,
    omnichannelShopeeRefreshToken,
    omnichannelShopeeApiBaseUrl,
    omnichannelTiktokAppSecret,
    omnichannelTiktokAppKey,
    omnichannelTiktokShopCipher,
    omnichannelTiktokAccessToken,
    omnichannelTiktokApiBaseUrl,
    omnichannelDebounceMs,
    omnichannelMaxCoalesceWaitMs,
    omnichannelMaxConcurrentLlmStreams,
    omnichannelAllowZeroPiiCloudSpillover,
    corsAllowedOrigins: parseOrigins(process.env.CORS_ALLOWED_ORIGINS, DEFAULT_CORS_ORIGINS, {
      includeDefaults:
        !isProd &&
        nodeEnv.toLowerCase() !== 'staging' &&
        appEnv.toLowerCase() !== 'staging',
    }),
    csrfAllowedOrigins: parseOrigins(process.env.CORS_ALLOWED_ORIGINS, DEFAULT_CSRF_ORIGINS, {
      includeDefaults:
        !isProd &&
        nodeEnv.toLowerCase() !== 'staging' &&
        appEnv.toLowerCase() !== 'staging',
    }),
    trustProxyCidrs,
    allowLoadTestBypass,
    vtonProvider,
    redisUrl,
    redisConfigured: Boolean(process.env.REDIS_URL && process.env.REDIS_URL.trim().length > 0),
    socketIoRedisEnabled:
      (process.env.SOCKET_IO_REDIS_ENABLED ?? 'true').trim().toLowerCase() !== 'false',
    rabbitmqConfigured: Boolean(
      process.env.RABBITMQ_URL && process.env.RABBITMQ_URL.trim().length > 0,
    ),
    meilisearchHost,
    minioPublicUrl,
    mailpitUiUrl,
    rabbitmqMgmtUrl,
    rabbitmqUser,
    rabbitmqPassword,
    ollamaBaseUrl,
    ollamaMainModel,
    ollamaFastModel,
    ollamaEmbedModel,
    ollamaEmbedDim,
    inventoryServiceUrl,
    cartOutfitServiceUrl,
    orderRmaServiceUrl,
    paymentPromoServiceUrl,
    notifyReviewServiceUrl,
    aiTryonServiceUrl,
    mcpCopilotUrl,
    storefrontUrl,
    revalidateSecret,
    internalServiceSecret,
    guestOrderTokenSecret,
    upstreams: {
      authCustomerUrl: trimTrailingSlash(
        process.env.AUTH_SERVICE_URL?.trim() ||
          `http://127.0.0.1:${parsePort(process.env.AUTH_CUSTOMER_PORT, 4001)}`,
      ),
      catalogLookbookUrl: trimTrailingSlash(
        process.env.CATALOG_SERVICE_URL?.trim() ||
          `http://127.0.0.1:${parsePort(process.env.CATALOG_LOOKBOOK_PORT, 4002)}`,
      ),
      mediaPipelineUrl: trimTrailingSlash(
        process.env.MEDIA_SERVICE_URL?.trim() ||
          `http://127.0.0.1:${parsePort(process.env.MEDIA_PIPELINE_PORT, 4003)}`,
      ),
      inventoryUrl: inventoryServiceUrl,
      cartOutfitUrl: cartOutfitServiceUrl,
      orderRmaUrl: orderRmaServiceUrl,
      paymentPromoUrl: paymentPromoServiceUrl,
      notifyReviewUrl: notifyReviewServiceUrl,
      aiTryOnUrl: aiTryonServiceUrl,
      mcpCopilotUrl,
    },
  };
}

export const BFF_CONFIG_TOKEN = 'BFF_CONFIG_TOKEN';
